// One log, revisions and merging (spec §2.1): the rules each schema field declares.
//
// The reference build's test/log.test.mjs, case for case. That file called the merge functions
// directly; here the same merges are made through a Core's doors. An app with the same schema is
// installed, and for each case a fresh file starts at the same state (revision 1): "theirs" is
// applied to it, then "mine" is sent against revision 1, as a change made on an old revision is.
// What came of it is read back as the window's state.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { desktop, signedIn, writeApp, textDiff, contractsHeld } from "../lib/world.mjs";

const schema = {
	type: "object",
	properties: {
		title: { type: "string", "x-merge": "text" },
		color: { enum: ["yellow", "mint"], "x-merge": "last" },
		catalog: { type: "string", "x-merge": "reject" },
		items: { type: "array", items: { type: "object", properties: { done: { type: "boolean", "x-merge": "last" } } } },
		meta: { type: "object" },
	},
};
const base = { title: "Trip plan", color: "yellow", catalog: "basic", items: [{ label: "a", done: false }, { label: "b", done: false }], meta: { owner: "ana", place: "Lisbon" } };
const APP = "github.com/ana/merge";

let core, person, stream, scout;
let made = 0;

/** A new file at the base state, revision 1, with a window on it. Nothing is focused afterwards. */
async function fresh() {
	const w = await person.call("window_create", { app: APP, file: `~/Documents/Merge/${++made}.merge`, state: base });
	assert.equal(w.error, undefined, JSON.stringify(w.error));
	assert.equal(w.rev, 1);
	await person.call("window_focus", { id: null });
	return w;
}
const stateOf = async (w) => (await person.call("window_get", { id: w.id })).state;

/**
 * Applies `theirs` first, then `mine` written against the revision before it, as the Core does for
 * a change on an old revision. Returns the state, or `{ error }` when the Core refused `mine`.
 */
async function merge(mine, theirs) {
	const w = await fresh();
	const first = await person.call("window_change", { id: w.id, baseRev: 1, ops: theirs });
	assert.equal(first.rev, 2, JSON.stringify(first.error));
	const second = await person.call("window_change", { id: w.id, baseRev: 1, ops: mine });
	const out = second.error ? { error: second.error } : await stateOf(w);
	await person.call("window_close", { id: w.id });
	return out;
}
const clash = async (mine, theirs) => (await merge(mine, theirs)).error?.code;

before(async () => {
	({ core, person, stream } = await desktop());
	writeApp(core, "~/Apps/merge.app", {
		"manifest.json": { id: APP, name: "Merge", opens: [{ ext: ".merge", role: "edit" }], creates: { ext: ".merge", state: base }, file: { codec: "json" }, capabilities: [] },
		"schema.json": schema,
		"index.html": "<h1>Merge</h1><button>Change</button><script>zimmo.expose({})</script>",
	});
	const installed = await person.call("app_write", { folder: "~/Apps/merge.app" });
	assert.equal(installed.app, APP, JSON.stringify(installed.error));
	scout = await signedIn(core, person, "Scout", { made: ["fs.read:~/Documents", "fs.write:~/Documents"] });
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("a field's rule is the nearest one declared at or above it", async () => {
	// a rule shows in what becomes of two changes to one path made on the same revision
	const both = (path, mine, theirs) => merge([{ op: "replace", path, value: mine }], [{ op: "replace", path, value: theirs }]);
	assert.equal((await both("/title", "Trip plan!", "The Trip plan")).title, "The Trip plan!", "/title is text: both edits stay");
	assert.equal((await both("/items/0/done", false, true)).items[0].done, false, "/items/0/done is last: the later one wins");
	assert.equal((await both("/items/0/label", "mine", "theirs")).error?.code, "stale_rev", "/items/0/label is path: the same path clashes");
	assert.equal((await both("/meta/owner", "scout", "echo")).error?.code, "stale_rev", "/meta/owner is path");
	// and the schema the Core holds for the app is the one that declares them
	const w = await fresh();
	assert.deepEqual((await person.call("window_get", { id: w.id, include: ["schema"] })).schema, schema);
});

test("path: changes to different paths both apply", async () => {
	const out = await merge([{ op: "replace", path: "/meta/owner", value: "scout" }], [{ op: "replace", path: "/meta/place", value: "Porto" }]);
	assert.deepEqual(out.meta, { owner: "scout", place: "Porto" });
});

test("path: the same path changed by both is a true clash", async () => {
	const out = await merge([{ op: "replace", path: "/meta/owner", value: "scout" }], [{ op: "replace", path: "/meta/owner", value: "echo" }]);
	assert.equal(out.error?.code, "stale_rev");
	assert.equal(out.error.current.state.meta.owner, "echo", "and the clash carries the current state");
	assert.equal(out.error.current.rev, 2);
});

test("last: the later change wins", async () => {
	const out = await merge([{ op: "replace", path: "/color", value: "mint" }], [{ op: "replace", path: "/color", value: "yellow" }]);
	assert.equal(out.color, "mint");
});

test("reject: a change made on an old revision is refused", async () => {
	assert.equal(await clash([{ op: "replace", path: "/catalog", value: "other" }], [{ op: "replace", path: "/color", value: "mint" }]), "stale_rev");
	// made on the current revision, the same change applies
	const w = await fresh();
	assert.equal((await person.call("window_change", { id: w.id, baseRev: 1, ops: [{ op: "replace", path: "/catalog", value: "other" }] })).rev, 2);
	assert.equal((await stateOf(w)).catalog, "other");
});

test("text: two people typing in one string both keep their words", async () => {
	const mine = [textDiff("/title", "Trip plan", "Trip plan, Lisbon")];
	const theirs = [textDiff("/title", "Trip plan", "Our trip plan")];
	assert.equal((await merge(mine, theirs)).title, "Our trip plan, Lisbon");
});

test("text: a whole-string replace on an old revision is merged as the splice it is", async () => {
	const out = await merge([{ op: "replace", path: "/title", value: "Trip plan!" }], [textDiff("/title", "Trip plan", "The Trip plan")]);
	assert.equal(out.title, "The Trip plan!");
});

test("lists: an index follows the item when someone inserted before it", async () => {
	const out = await merge([{ op: "replace", path: "/items/1/done", value: true }], [{ op: "add", path: "/items/0", value: { label: "new", done: false } }]);
	assert.deepEqual(out.items.map((i) => [i.label, i.done]), [["new", false], ["a", false], ["b", true]]);
});

test("lists: two appends are two items, not a clash", async () => {
	const out = await merge([{ op: "add", path: "/items/-", value: { label: "mine" } }], [{ op: "add", path: "/items/-", value: { label: "theirs" } }]);
	assert.deepEqual(out.items.map((i) => i.label), ["a", "b", "theirs", "mine"]);
});

test("lists: changing an item someone removed is a clash; removing it twice is not", async () => {
	assert.equal(await clash([{ op: "replace", path: "/items/0/done", value: true }], [{ op: "remove", path: "/items/0" }]), "stale_rev");
	assert.equal((await merge([{ op: "remove", path: "/items/0" }], [{ op: "remove", path: "/items/0" }])).items.length, 1);
});

test("a change inside something that was replaced whole is a clash", async () => {
	assert.equal(await clash([{ op: "replace", path: "/meta/owner", value: "scout" }], [{ op: "replace", path: "/meta", value: {} }]), "stale_rev");
});

test("the schema refuses a state that does not fit, in plain words", async () => {
	const w = await fresh(); // the base state fits: the file was made
	const red = await person.call("window_change", { id: w.id, ops: [{ op: "replace", path: "/color", value: "red" }] });
	assert.equal(red.error.code, "invalid_state");
	assert.match(red.error.message, /\/color should be one of/);
	const none = await person.call("window_change", { id: w.id, ops: [{ op: "replace", path: "/items", value: "none" }] });
	assert.match(none.error.message, /\/items should be array/);
	assert.deepEqual(await stateOf(w), base, "and nothing was changed");
	// a state that does not fit cannot start a file either
	const bad = await person.call("window_create", { app: APP, file: "~/Documents/Merge/bad.merge", state: { ...base, color: "red" } });
	assert.equal(bad.error.code, "invalid_state");
	assert.equal(core.exists("~/Documents/Merge/bad.merge"), false);
});

test("undo of one change: its opposite, carried past what happened since", async () => {
	// the door to "undo this one change" is the Undo on the tell that follows an agent's change
	const undoLast = async (title) => {
		const told = await scout.call("notify_send", { kind: "info", title });
		const n = await person.notice((x) => x.id === told.id);
		assert.deepEqual(n.actions.map((a) => a.id), ["undo"], "a tell that follows the agent's own change offers Undo");
		const answered = await person.call("notify_answer", { id: n.id, action: "undo" });
		assert.equal(answered.error, undefined, JSON.stringify(answered.error));
		return n;
	};
	const mine = [{ op: "replace", path: "/items/1/done", value: true }, { op: "add", path: "/items/-", value: { label: "c" } }, { op: "text", path: "/title", at: 0, del: 4, ins: "Journey" }];
	const w = await fresh();
	assert.equal((await scout.call("window_change", { id: w.id, baseRev: 1, ops: mine })).rev, 2);
	assert.equal((await stateOf(w)).title, "Journey plan");
	await undoLast("Changed the plan");
	assert.deepEqual(await stateOf(w), base);
	// someone inserts at the front afterwards; the undo still finds the right item
	const v = await fresh();
	assert.equal((await scout.call("window_change", { id: v.id, baseRev: 1, ops: [mine[0]] })).rev, 2);
	assert.equal((await person.call("window_change", { id: v.id, baseRev: 2, ops: [{ op: "add", path: "/items/0", value: { label: "first" } }] })).rev, 3);
	await undoLast("Ticked b");
	assert.deepEqual((await stateOf(v)).items, [{ label: "first" }, { label: "a", done: false }, { label: "b", done: false }]);
	const last = (await person.call("file_history", { path: v.file })).history.at(-1);
	assert.deepEqual([last.version, last.by, last.summary], [4, "Ana", "replace /items/2/done"], "the undo is the opposite change, moved to where the item is now");
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
