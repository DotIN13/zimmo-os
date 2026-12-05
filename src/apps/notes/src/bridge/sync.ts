// A note and the Core: what the person does goes to the Core as the smallest text splices, and
// what anyone else does comes back and is laid into the page where it belongs.
//
// The Core holds the note's text and merges everyone's changes to it (spec §2.1). This page shows
// that text with the person's latest changes on top, some of which the Core has not seen yet. Three
// texts are kept apart:
//
//   core    the Core's text, as far as this page knows it
//   sent    the Core's text once the change now on its way has landed (the same as `core` when none is)
//   local   what the editor shows (asked of the page each time: it is the editor's Markdown)
//
// Changes leave one at a time: the difference between `sent` and `local`, as splices given the
// last place first, so each stands by itself and the Core can move each past another writer's.
// While one is on its way, what the person types waits and leaves as the next. This is how the
// bridge (system/lib/zimmo.js) wants it: a change is stamped with the revision the page's state
// stands on, which it only knows when the change before has been answered.
//
// When the Core's text moves, this page works out how (`theirs`), foresees what the Core will make
// of its own change still on its way (the Core's rule, in splice.ts), and carries the difference
// over the person's unsent typing into the editor. What it foresaw is checked against every state
// the Core sends afterwards, so a Core that merges by other rules (the Rust Core's are a CRDT's)
// only makes the page take one more small step, never drift.
//
// One care with the bridge: while a change is on its way, the state the bridge hands over is the
// Core's with that change laid on top as written, not as the Core would merge it. `recover` takes
// it off again to find the Core's own text.

import { applySplices, carryOver, diffSplices, shiftSplices, type Splice } from "./splice";

/** One operation on the note's state, as the Core takes and gives them. */
export type Op = { op: "text"; path: string; at: number; del?: number; ins?: string } | { op: "replace" | "add"; path: string; value: unknown } | { op: string; path: string; [key: string]: unknown };

/** What `onChange` of the bridge tells about a change. */
export interface ChangeInfo {
	actor?: string | null;
	rev: number;
	own: boolean;
	state: { text?: string } | null;
}

/** The bridge, as much of it as a note uses: window.zimmo in the page, a stand-in in the tests. */
export interface Host {
	change(ops: Op[]): Promise<unknown>;
	onChange(fn: (ops: Op[] | null, info: ChangeInfo) => void): unknown;
}

/** The editor, as much of it as this file needs. */
export interface Page {
	/** The Markdown of what the editor shows now. */
	text(): string;
	/** Makes the editor show `next` (the Markdown), changing in place only what differs. Not an edit of the person's. */
	show(next: string): void;
	/** False while a change to `next` would break what the person is in the middle of (composing a character there). */
	mayShow(next: string): boolean;
}

interface Flight {
	ops: Splice[]; // the change on its way, against `core`
}

interface Arrival {
	ops: Op[] | null;
	text: string;
	actor: string | null;
	own: boolean;
	/** The change that was on its way when this state arrived, and so is laid over it; null when none was. */
	flew: Flight | null;
	stamped: boolean;
}

export interface SyncEvents {
	/** Someone else changed the note. */
	onTheirs?: (actor: string | null) => void;
	/** The Core refused a change, and the page was put back on the Core's text. */
	onRefused?: (error: unknown) => void;
	/** Nothing is on its way and nothing waits. */
	onSettled?: () => void;
}

const toOp = (s: Splice): Op => ({ op: "text", path: "/text", at: s.at, del: s.del, ins: s.ins });

export class NoteSync {
	core: string;
	sent: string;
	private flying: Flight | null = null;
	private inbox: Arrival[] = [];
	private hints: Op[] = []; // what the Core did while its text could not be told apart from this page's change
	private refused = false;
	private scheduled = false;
	private waiters: Array<() => void> = [];

	constructor(
		private host: Host,
		private page: Page,
		text: string,
		private events: SyncEvents = {},
	) {
		this.core = this.sent = text;
		host.onChange((ops, info) => this.arrived(ops, info));
	}

	// ── out ──

	/** The person changed the note: the change leaves when the line is free. */
	changed(): void {
		if (this.scheduled) return;
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			this.push();
		});
	}

	private push(): void {
		// one at a time; behind what has arrived; and not while a refusal waits for the Core's text to put the page back
		if (this.flying || this.inbox.length || this.refused) return;
		const local = this.page.text();
		if (local === this.sent) return this.settle();
		const ops = diffSplices(this.sent, local);
		const flight: Flight = { ops };
		this.flying = flight;
		this.sent = local;
		this.host.change(ops.map(toOp)).then(
			() => {
				if (this.flying !== flight) return;
				// the Core took it: its text is now what was foreseen, until a state says otherwise
				this.flying = null;
				this.core = this.sent;
				this.next();
			},
			(error) => {
				if (this.flying !== flight) return;
				// the Core refused it: the state it sends next puts the page back
				this.flying = null;
				this.sent = this.core;
				this.refused = true;
				this.events.onRefused?.(error);
				this.next();
				// should that state never come, the page goes back to the Core's text as last known
				setTimeout(() => {
					if (!this.refused || this.flying) return;
					this.refused = false;
					if (this.page.text() !== this.core && this.page.mayShow(this.core)) this.page.show(this.core);
					this.push();
				}, 1500);
			},
		);
	}

	private next(): void {
		// states that arrived with the answer are taken in first; they queue themselves
		queueMicrotask(() => {
			this.take();
			this.push();
		});
	}

	// ── in ──

	private arrived(ops: Op[] | null, info: ChangeInfo): void {
		const arrival: Arrival = { ops, text: String(info.state?.text ?? ""), actor: info.actor ?? null, own: !!info.own, flew: null, stamped: false };
		this.inbox.push(arrival);
		// Whether this state has the page's own change laid over it depends on whether the change was
		// answered before the state came, and the bridge gives the answer just after this call. A few
		// turns of the microtask queue later the answer has been heard, and no other message has come.
		const stamp = () => {
			arrival.flew = this.flying;
			arrival.stamped = true;
			this.take();
			this.push();
		};
		Promise.resolve()
			.then(() => undefined)
			.then(() => undefined)
			.then(stamp);
	}

	/** Takes in the states that have arrived, in order. Stops where the page cannot show one yet. */
	private take(): void {
		while (this.inbox.length && this.inbox[0].stamped) {
			if (!this.one(this.inbox[0])) return;
			this.inbox.shift();
		}
	}

	/** Called by the page when it can take changes again (a composition ended). */
	resume(): void {
		this.take();
		this.push();
	}

	/** One state from the Core. Answers false when the page cannot show it now. */
	private one(a: Arrival): boolean {
		let core: string;
		if (!a.flew) core = a.text;
		else if (a.flew !== this.flying) {
			// it was sent before this page's change landed, and that change has landed since: the state
			// that follows the landing says everything this one does
			return true;
		} else {
			const found = this.recover(a.text, a.flew.ops, a.ops);
			if (found === null) {
				// not to be told apart for now: what the Core did is kept, and the next state is tried with it
				if (a.ops) this.hints.push(...a.ops);
				return true;
			}
			core = found;
		}
		this.hints = [];
		if (this.refused && !a.flew) {
			// a change was refused: the page goes back to what the Core holds
			if (!this.page.mayShow(core)) return false;
			this.refused = false;
			this.core = this.sent = core;
			if (this.page.text() !== core) this.page.show(core);
			return true;
		}
		if (core === this.core) return true;
		// the Core's text moved, by another hand or not as foreseen
		const theirs = diffSplices(this.core, core);
		let sent = core;
		let flown: Splice[] | null = null;
		if (this.flying) {
			flown = shiftSplices(this.flying.ops, theirs);
			sent = applySplices(core, flown);
		}
		const local = this.page.text();
		let next = sent;
		if (local !== this.sent) {
			// what the person typed and has not sent stays, with their change carried under it
			next = applySplices(local, carryOver(diffSplices(this.sent, sent), diffSplices(this.sent, local)));
		}
		if (next !== local && !this.page.mayShow(next)) return false;
		this.core = core;
		this.sent = sent;
		if (this.flying && flown) this.flying.ops = flown;
		if (next !== local) this.page.show(next);
		if (!a.own) this.events.onTheirs?.(a.actor);
		return true;
	}

	/**
	 * The Core's own text, from a state that has this page's change `mine` laid over it as written.
	 * What the Core did (`ops`) says it when that accounts for the state; a change that only added
	 * words can be lifted off again; otherwise it cannot be known, and null is answered.
	 */
	private recover(laid: string, mine: Splice[], ops: Op[] | null): string | null {
		const tried = this.follow(this.core, [...this.hints, ...(ops ?? [])]);
		if (tried !== null && applySplices(tried, mine) === laid) return tried;
		if (applySplices(this.core, mine) === laid) return this.core;
		if (mine.every((m) => m.del === 0)) {
			let text = laid;
			for (let i = mine.length - 1; i >= 0; i--) {
				const at = Math.min(mine[i].at, text.length - mine[i].ins.length);
				if (at < 0 || text.slice(at, at + mine[i].ins.length) !== mine[i].ins) return null;
				text = text.slice(0, at) + text.slice(at + mine[i].ins.length);
			}
			return text;
		}
		return null;
	}

	/** A text after the Core's operations, where they are ones on the note's text; null when they are not. */
	private follow(text: string, ops: Op[]): string | null {
		for (const op of ops) {
			if (op.op === "text" && op.path === "/text") {
				const at = Math.max(0, Math.min(Number(op.at ?? 0), text.length));
				const del = Math.max(0, Math.min(Number(op.del ?? 0), text.length - at));
				text = text.slice(0, at) + String(op.ins ?? "") + text.slice(at + del);
			} else if (op.op === "replace" && op.path === "/text" && typeof op.value === "string") text = op.value;
			else if (op.op === "replace" && op.path === "" && typeof (op.value as { text?: unknown })?.text === "string") text = (op.value as { text: string }).text;
			else return null;
		}
		return text;
	}

	// ── at rest ──

	/** True when the Core holds everything this page shows, as far as this page knows. */
	get atRest(): boolean {
		return !this.flying && !this.inbox.length && this.page.text() === this.sent;
	}

	private settle(): void {
		if (!this.atRest) return;
		this.events.onSettled?.();
		for (const run of this.waiters.splice(0)) run();
	}

	/** Resolves when nothing typed here is still on its way to the Core. */
	settled(timeout = 3000): Promise<void> {
		if (this.atRest) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, timeout);
			this.waiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
			this.changed();
		});
	}
}
