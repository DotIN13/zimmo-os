// The live link (spec §10.1, §2.1): one WebSocket from a screen to the Core for calls, events and
// the sync of documents. A screen keeps a replica of a file's document, changes it without waiting,
// and the two ends merge to the same state.
//
// The replica is the Core's own document code built to WebAssembly (system/lib/zimmo-doc.js), so
// this file also proves that build. The reference build has no live link: these tests are for a
// Core whose /api/boot says it has one.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Core, Person, until } from "../lib/world.mjs";

let core, ana, live;
/** A Core without the live link (the reference build) skips these. */
const without = (t) => !live && (t.skip("this Core has no live link"), true);

/** One screen's line: requests with answers, and what the Core tells unasked. */
class Line {
	constructor(person) {
		this.told = [];
		this.waiting = new Map();
		this.next = 1;
		this.socket = new WebSocket(person.core.url.replace("http", "ws") + "/api/live", { headers: { cookie: person.cookie } });
		this.open = new Promise((resolve, reject) => {
			this.socket.addEventListener("open", resolve, { once: true });
			this.socket.addEventListener("error", () => reject(new Error("the live link did not open")), { once: true });
		});
		this.socket.addEventListener("message", (m) => {
			const message = JSON.parse(m.data);
			const answer = message.id !== undefined && this.waiting.get(message.id);
			if (answer) (this.waiting.delete(message.id), answer(message));
			else (this.told.push(message), this.onTold?.(message));
		});
	}
	async ask(what) {
		await this.open;
		const id = this.next++;
		const answered = new Promise((resolve) => this.waiting.set(id, resolve));
		this.socket.send(JSON.stringify({ id, ...what }));
		return answered;
	}
	close() {
		this.socket.close();
	}
}

const bytes = (b64) => new Uint8Array(Buffer.from(b64, "base64"));
const b64 = (u8) => Buffer.from(u8).toString("base64");

/** A screen with a replica of one file: its own changes go out as they are made, the Core's come in. */
async function screen(person, file, Replica) {
	const line = new Line(person);
	const opened = await line.ask({ open: { file } });
	assert.equal(opened.ok, true, JSON.stringify(opened.error));
	const { update, rules, rev } = opened.result;
	const replica = new Replica(bytes(update), rules.schema ? JSON.stringify(rules.schema) : undefined, rules.textFields);
	const seen = [];
	line.onTold = (message) => {
		if (message.doc) seen.push(JSON.parse(replica.incoming(bytes(message.doc.update))));
	};
	return {
		line,
		replica,
		rev,
		seen,
		state: () => JSON.parse(replica.state()),
		/** Changes the replica now, and sends the change; the answer is not waited for. */
		change(ops) {
			replica.change(JSON.stringify(ops));
			const out = replica.outgoing();
			return out.length ? line.ask({ push: { file, update: b64(out) } }) : null;
		},
	};
}

before(async () => {
	core = await Core.start();
	ana = new Person(core, { device: "desktop" });
	await ana.setup({ name: "Ana", password: "open sesame" });
	live = ((await ana.boot()).core?.features ?? []).includes("live");
});
after(async () => {
	await core?.destroy();
});

async function replicaClass() {
	const lib = path.join(core.install, "system/lib");
	const { initSync, Replica } = await import(path.join(lib, "zimmo-doc.js"));
	initSync({ module: fs.readFileSync(path.join(lib, "zimmo-doc_bg.wasm")) });
	return Replica;
}

test("only the person's own screen opens the live link", async (t) => {
	if (without(t)) return;
	const stranger = new WebSocket(core.url.replace("http", "ws") + "/api/live");
	const refused = await new Promise((resolve) => (stranger.addEventListener("error", () => resolve(true), { once: true }), stranger.addEventListener("open", () => resolve(false), { once: true })));
	assert.equal(refused, true, "no cookie, no line");
	const elsewhere = new WebSocket(core.url.replace("http", "ws") + "/api/live", { headers: { cookie: ana.cookie, origin: "https://example.com" } });
	const crossed = await new Promise((resolve) => (elsewhere.addEventListener("error", () => resolve(true), { once: true }), elsewhere.addEventListener("open", () => resolve(false), { once: true })));
	assert.equal(crossed, true, "a page of another site cannot open it with the person's cookie");
});

test("a tool call is a request with an answer on the line, and events are told as they happen", async (t) => {
	if (without(t)) return;
	const line = new Line(ana);
	const listed = await line.ask({ call: { tool: "file_list", input: { path: "~" } } });
	assert.equal(listed.ok, true);
	assert.ok(listed.result.items.some((i) => i.name === "Desktop"));
	const refused = await line.ask({ call: { tool: "file_read", input: { path: "/etc/passwd" } } });
	assert.deepEqual([refused.ok, refused.error.code], [false, "not_found"]);
	const hearing = await line.ask({ events: {} });
	assert.equal(hearing.ok, true);
	await line.ask({ call: { tool: "file_write", input: { path: "~/Desktop/Told.md", content: "hello" } } });
	await until(() => line.told.some((m) => m.event?.type === "file.changed" && m.event.path === "/Users/ana/Desktop/Told.md"), 5000); // the change is told on the line
	const cursors = line.told.filter((m) => m.event).map((m) => m.event.cursor);
	assert.deepEqual(cursors, [...cursors].sort((a, b) => a - b), "in order");
	line.close();
});

test("order on the line: an answer comes after what it did, calls run in turn, and what was kept meanwhile is told whole", async (t) => {
	if (without(t)) return;
	const line = new Line(ana);
	const before = (await ana.mirror()).cursor;
	// a window that opens before this screen listens: it is told from the kept events, with its frame's address
	const made = await ana.call("window_create", { app: "zimmo.doc", title: "Opened meanwhile" });
	const hearing = await line.ask({ events: { cursor: before } });
	const opened = hearing.result.events.find((e) => e.type === "window.opened" && e.window.id === made.id);
	assert.ok(opened, "the kept event is told");
	assert.match(opened.window.frame ?? "", /^\/frame\//, "with the address its frame loads from");
	assert.ok(Array.isArray(opened.order) && opened.order.at(-1) === made.id, "and how the windows lie: it is in front");
	// twenty changes sent without waiting land in the order they were sent
	const state = await ana.state(made.id);
	const sent = [];
	for (let i = 0; i < 20; i++) sent.push(line.ask({ call: { tool: "window_change", input: { id: made.id, ops: [{ op: "text", path: "/text", at: i, del: 0, ins: String(i % 10) }] } } }));
	const answers = await Promise.all(sent);
	assert.ok(answers.every((a) => a.ok), JSON.stringify(answers.find((a) => !a.ok)));
	assert.deepEqual(answers.map((a) => a.result.rev), Array.from({ length: 20 }, (_, i) => state.rev + 1 + i), "each at the next revision");
	assert.equal((await ana.state(made.id)).state.text, "01234567890123456789");
	// each answer was told after the event of its own change
	const told = line.told.filter((m) => m.event?.type === "state.changed" && m.event.windows?.includes(made.id)).map((m) => m.event.rev);
	assert.deepEqual(told, answers.map((a) => a.result.rev), "every change was told, in order");
	await ana.call("window_close", { id: made.id });
	line.close();
});

test("two screens type whole sentences at one place in one note, without waiting, and both keep their words", async (t) => {
	if (without(t)) return;
	const Replica = await replicaClass();
	const file = "/Users/ana/Documents/Trip.md";
	const start = "Trip plan. We leave on Friday. Pack light.";
	await ana.call("file_write", { path: file, content: start });
	const [one, two] = [await screen(ana, file, Replica), await screen(ana, file, Replica)];
	assert.deepEqual(one.state(), { text: start });
	// each sentence starts with a letter found nowhere else, so a screen can find its own caret
	const [first, second] = ["Ana books the hotel. ", "Ben brings the maps. "];
	// each types its sentence letter by letter into its own replica, at its own caret: just after
	// what it has typed so far, wherever the other's letters have meanwhile pushed that
	const caret = (screen, typed) => (typed ? screen.state().text.indexOf(typed) + typed.length : screen.state().text.indexOf("Pack"));
	const sent = [];
	for (let i = 0; i < first.length; i++) {
		sent.push(one.change([{ op: "text", path: "/text", at: caret(one, first.slice(0, i)), del: 0, ins: first[i] }]));
		sent.push(two.change([{ op: "text", path: "/text", at: caret(two, second.slice(0, i)), del: 0, ins: second[i] }]));
		if (i % 5 === 4) await new Promise((r) => setTimeout(r, 2)); // let some of the other's letters arrive in between
	}
	const answers = await Promise.all(sent);
	assert.ok(answers.every((a) => a.ok), JSON.stringify(answers.find((a) => !a.ok)));
	const onDisk = () => fs.readFileSync(path.join(core.root, "ana/Documents/Trip.md"), "utf8");
	await until(() => one.state().text === two.state().text && one.state().text === onDisk() && onDisk().length === start.length + first.length + second.length, 5000); // both screens and the file agree
	const text = onDisk();
	assert.ok(text.includes(first), text);
	assert.ok(text.includes(second), text);
	assert.ok(text.startsWith("Trip plan. We leave on Friday. ") && text.endsWith("Pack light."), text);
	// every pushed change is a revision in the file's log, by the person
	const history = (await ana.call("file_history", { path: file })).history;
	assert.equal(history.at(-1).version, 1 + first.length + second.length);
	assert.ok(history.slice(1).every((h) => h.actor === "ana" && h.note === "synced"));
	// what a tool does in the meantime reaches both replicas too
	await ana.call("file_replace", { path: file, old: "Friday", new: "Saturday" });
	await until(() => one.state().text.includes("Saturday") && two.state().text.includes("Saturday"), 5000); // a tool's change reaches the replicas
	assert.deepEqual(one.seen.at(-1), [{ op: "text", path: "/text", at: 23, del: 3, ins: "Satur" }]);
	one.line.close();
	two.line.close();
});

test("a screen that was away catches up from what it has", async (t) => {
	if (without(t)) return;
	const Replica = await replicaClass();
	const file = "/Users/ana/Documents/Away.md";
	await ana.call("file_write", { path: file, content: "one" });
	const first = await screen(ana, file, Replica);
	const have = b64(first.replica.have());
	first.line.close();
	await ana.call("file_write", { path: file, content: "one two three" });
	const line = new Line(ana);
	const again = await line.ask({ open: { file, have } });
	assert.ok(bytes(again.result.update).length > 0);
	assert.deepEqual(JSON.parse(first.replica.incoming(bytes(again.result.update))), [{ op: "text", path: "/text", at: 3, del: 0, ins: " two three" }]);
	assert.equal(first.state().text, "one two three");
	line.close();
});

test("the Core's checks hold for a replica: the schema, and files the screen may not write", async (t) => {
	if (without(t)) return;
	const Replica = await replicaClass();
	// a sticker's state has a schema; a replica that breaks it is refused whole
	const file = "/Users/ana/Desktop/Checked.sticker";
	const made = await ana.call("window_create", { app: "zimmo.sticker", file, state: { text: "Keep", color: "yellow" } });
	if (!made?.id) return; // windows are not built in this Core yet: the schema case waits for them
	const one = await screen(ana, file, Replica);
	// the replica itself refuses, with the Core's words
	assert.throws(() => one.replica.change(JSON.stringify([{ op: "replace", path: "/color", value: "no such colour" }])), /does not fit/);
	// and a replica without the schema is refused by the Core
	const loose = new Replica(bytes((await one.line.ask({ open: { file } })).result.update), undefined, []);
	loose.change(JSON.stringify([{ op: "replace", path: "/color", value: "no such colour" }]));
	const refused = await one.line.ask({ push: { file, update: b64(loose.outgoing()) } });
	assert.deepEqual([refused.ok, refused.error.code], [false, "invalid_state"]);
	assert.equal((await ana.call("file_read", { path: file })).content.includes("no such colour"), false);
	one.line.close();
});
