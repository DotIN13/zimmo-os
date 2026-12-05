// A Core, a shell and a bridge to test against, each a small copy of how the reference build
// behaves towards a note's page, on a clock the test turns by hand so every order of events can
// be played.
//
//   FakeCore    one note's text and its log; merges a change made on an old revision the way
//               core/patch.mjs does (each splice moved past those applied since)
//   FakeShell   shell/js/frames.js: one message at a time per frame; a change is a call, a
//               state.changed event becomes a fetch of the state and a "sync" to the frame
//   FakeZimmo   system/lib/zimmo.js: the queue of changes, the revision each is stamped with,
//               and the state it hands to onChange (the Core's, with unanswered changes laid over)

import { shiftSplice, type Splice } from "../src/bridge/splice";
import type { ChangeInfo, Host, Op } from "../src/bridge/sync";

// ── a clock turned by hand ───────────────────────────────────────────────────

export class Clock {
	now = 0;
	private tasks: Array<{ at: number; n: number; run: () => void }> = [];
	private n = 0;
	seed = 1;

	rnd(n: number): number {
		this.seed = (this.seed + 0x6d2b79f5) | 0;
		let t = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return (((t ^ (t >>> 14)) >>> 0) % 1000003) % n;
	}

	at(delay: number, run: () => void): void {
		this.tasks.push({ at: this.now + delay, n: this.n++, run });
	}

	wait(delay: number): Promise<void> {
		return new Promise((resolve) => this.at(delay, resolve));
	}

	/** Runs everything due, each task with all it sets off before the next, until nothing is left. */
	async run(limit = 200_000): Promise<void> {
		// what was set off just before, and has not reached the clock yet
		await new Promise<void>((resolve) => setImmediate(resolve));
		for (let i = 0; this.tasks.length; i++) {
			if (i > limit) throw new Error("the clock never came to rest");
			this.tasks.sort((a, b) => a.at - b.at || a.n - b.n);
			const task = this.tasks.shift()!;
			this.now = task.at;
			task.run();
			// everything the task set off that does not wait on the clock
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
}

// ── the Core ─────────────────────────────────────────────────────────────────

export interface CoreEvent {
	rev: number;
	ops: Op[];
	actor: string;
	origin: string | null;
}

export class FakeCore {
	rev = 1;
	private log: Splice[][] = [[]];
	private listeners: Array<(e: CoreEvent) => void> = [];
	/** Set to refuse the next change, as a Core that holds the file would. */
	refuseNext = false;

	constructor(public text: string) {}

	listen(fn: (e: CoreEvent) => void): void {
		this.listeners.push(fn);
	}

	/** window_change: a change written on `baseRev`, merged past what happened since. */
	commit(baseRev: number, ops: Op[], actor: string, origin: string | null = null): { rev: number; applied: number } {
		if (this.refuseNext) {
			this.refuseNext = false;
			throw Object.assign(new Error("The file is held"), { code: "held" });
		}
		// what was applied after the revision the change was written on
		const later: Splice[] = [];
		for (let r = baseRev + 1; r <= this.rev; r++) later.push(...this.log[r - 1]);
		const done: Splice[] = [];
		for (const raw of ops) {
			let op: Splice;
			if (raw.op === "text") op = { at: Number(raw.at), del: Number(raw.del ?? 0), ins: String(raw.ins ?? "") };
			else if (raw.op === "replace" && typeof raw.value === "string") {
				// a whole new text is the one splice between the two (core/patch.mjs, textDiff)
				const before = this.text;
				const after = raw.value;
				let a = 0;
				while (a < before.length && a < after.length && before[a] === after[a]) a++;
				let e = 0;
				while (e < before.length - a && e < after.length - a && before[before.length - 1 - e] === after[after.length - 1 - e]) e++;
				op = { at: a, del: before.length - a - e, ins: after.slice(a, after.length - e) };
			} else throw new Error("the fake Core takes text changes only");
			for (const other of later) op = shiftSplice(op, other);
			const at = Math.max(0, Math.min(op.at, this.text.length));
			const del = Math.max(0, Math.min(op.del, this.text.length - at));
			op = { at, del, ins: op.ins };
			this.text = this.text.slice(0, at) + op.ins + this.text.slice(at + del);
			done.push(op);
		}
		this.rev++;
		this.log.push(done);
		const event: CoreEvent = { rev: this.rev, ops: done.map((s) => ({ op: "text", path: "/text", at: s.at, del: s.del, ins: s.ins })), actor, origin };
		for (const fn of this.listeners) fn(event);
		return { rev: this.rev, applied: done.length };
	}
}

// ── the shell around one frame, and the bridge inside it ─────────────────────

type ToFrame = { type: "sync"; state: { text: string }; rev: number; ops: Op[]; actor: string | null; own: boolean } | { type: "result"; id: number; result?: { rev: number; applied: number }; error?: { code: string; message: string } };

export class FakeScreen implements Host {
	private chain: Promise<void> = Promise.resolve();
	private listeners = new Set<(ops: Op[] | null, info: ChangeInfo) => void>();
	// zimmo.js
	state: { text: string };
	rev: number;
	private ahead: Array<{ id: number; ops: Op[]; rev: number | null }> = [];
	private waiting: Array<{ id: number; ops: Op[] }> = [];
	private flying: { id: number; base: number; seen?: boolean } | null = null;
	private base: number;
	private hold = 0;
	private settledAnswers: Array<[number, () => void]> = [];
	private unseen = 0;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
	private seq = 0;

	/** `lag`: how long a call or a fetch takes each way, at most. */
	constructor(
		private core: FakeCore,
		private clock: Clock,
		readonly name: string,
		private lag = 20,
	) {
		this.state = { text: core.text };
		this.rev = this.base = core.rev;
		core.listen((e) => {
			// the event reaches the shell a little later, and queues behind what the frame is doing
			clock.at(1 + clock.rnd(this.lag), () => {
				this.queue(async () => {
					await clock.wait(1 + clock.rnd(this.lag));
					const fetched = { state: { text: core.text }, rev: core.rev };
					await clock.wait(1 + clock.rnd(this.lag));
					this.deliver({ type: "sync", ...fetched, ops: e.ops, actor: e.actor, own: !!e.origin?.startsWith(this.name + ":") });
				});
			});
		});
	}

	private queue(job: () => Promise<void>): void {
		this.chain = this.chain.then(job, job);
	}

	// frames.js, case "change"
	private post(m: { id: number; ops: Op[]; baseRev: number }): void {
		this.queue(async () => {
			await this.clock.wait(1 + this.clock.rnd(this.lag));
			let answer: ToFrame;
			let refused = false;
			try {
				answer = { type: "result", id: m.id, result: this.core.commit(m.baseRev, m.ops, "person:" + this.name, `${this.name}:${m.id}`) };
			} catch (err) {
				refused = true;
				answer = { type: "result", id: m.id, error: { code: (err as { code: string }).code, message: (err as Error).message } };
			}
			await this.clock.wait(1 + this.clock.rnd(this.lag));
			this.deliver(answer);
			if (refused) {
				await this.clock.wait(1 + this.clock.rnd(this.lag));
				this.deliver({ type: "sync", state: { text: this.core.text }, rev: this.core.rev, ops: [], actor: null, own: false });
			}
		});
	}

	/** A message reaches the frame: each is a task of its own, as postMessage makes them. */
	private deliver(m: ToFrame): void {
		this.clock.at(0, () => this.onMessage(m));
	}

	// ── zimmo.js, line for line where it matters ──

	onChange(fn: (ops: Op[] | null, info: ChangeInfo) => void): void {
		this.listeners.add(fn);
	}

	change(ops: Op[]): Promise<unknown> {
		if (!ops.length) return Promise.resolve({ rev: this.rev });
		const id = ++this.seq;
		this.state = applyOps(this.state, ops);
		this.ahead.push({ id, ops, rev: null });
		this.waiting.push({ id, ops });
		this.send();
		return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
	}

	private send(): void {
		if (this.flying || !this.waiting.length || this.rev < this.hold) return;
		const next = this.waiting.shift()!;
		this.flying = { id: next.id, base: Math.max(this.base, this.rev) };
		this.post({ id: next.id, ops: next.ops, baseRev: this.flying.base });
	}

	private onMessage(m: ToFrame): void {
		if (m.type === "sync") {
			const own = !!m.own && (this.unseen > 0 || (!!this.flying && !this.flying.seen));
			if (own && this.unseen > 0) this.unseen--;
			else if (own) this.flying!.seen = true;
			for (let i = this.ahead.length - 1; i >= 0; i--) if (this.ahead[i].rev !== null && this.ahead[i].rev! <= m.rev) this.ahead.splice(i, 1);
			let state = m.state;
			for (const mine of this.ahead) {
				try {
					state = applyOps(state, mine.ops);
				} catch {}
			}
			this.state = state;
			this.rev = m.rev;
			for (const fn of this.listeners) fn(m.ops, { actor: m.actor, rev: m.rev, own, state: this.state });
			const due = this.settledAnswers.filter(([rev]) => rev <= m.rev);
			this.settledAnswers = this.settledAnswers.filter(([rev]) => rev > m.rev);
			for (const [, run] of due) run();
			this.send();
		} else {
			const mine = this.ahead.find((a) => a.id === m.id);
			if (mine && m.error) this.ahead.splice(this.ahead.indexOf(mine), 1);
			else if (mine) mine.rev = m.result?.rev ?? 0;
			const waiter = this.pending.get(m.id);
			this.pending.delete(m.id);
			const answer = () => waiter && (m.error ? waiter.reject(Object.assign(new Error(m.error.message), m.error)) : waiter.resolve(m.result));
			if (this.flying?.id !== m.id) return void answer();
			const from = this.flying.base;
			const rev = m.result?.rev;
			if (!m.error && !this.flying.seen && m.result?.applied !== 0) this.unseen++;
			this.flying = null;
			if (rev !== undefined && Number.isInteger(rev) && rev > this.rev && rev !== from + 1) {
				this.hold = rev;
				this.settledAnswers.push([rev, answer]);
			} else {
				if (rev !== undefined && Number.isInteger(rev)) this.base = Math.max(this.base, rev);
				answer();
			}
			this.send();
		}
	}
}

function applyOps(state: { text: string }, ops: Op[]): { text: string } {
	let text = state.text;
	for (const op of ops) {
		if (op.op === "text") text = text.slice(0, Number(op.at)) + String(op.ins ?? "") + text.slice(Number(op.at) + Number(op.del ?? 0));
		else if (op.op === "replace") text = String(op.value);
	}
	return { text };
}
