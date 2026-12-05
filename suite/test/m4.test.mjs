// Milestone M4: the pen canvas. Its actions find items by id anywhere in the tree, so they work on a closed file too.
//
// The reference build's test/m4.test.mjs, case for case. The board's state is read as its window
// shows it, and the file as it lies on disk.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { desktop, contractsHeld } from "../lib/world.mjs";

let core, person, stream, boardWindow;
const board = "~/Documents/Board.pen";
const act = (action, input) => person.call("app_call", { app: "zimmo.canvas", action, input, file: board });
const state = async () => (await person.call("window_get", { id: boardWindow.id })).state;

before(async () => {
	({ core, person, stream } = await desktop());
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("a .pen file opens in the canvas app, and stays a plain pen document on disk", async () => {
	await person.call("file_write", { path: board, content: JSON.stringify({ version: "2.14", children: [{ type: "frame", id: "plan", layout: "vertical", x: 0, y: 0, children: [{ type: "text", id: "plan-h", content: "Plan" }] }] }) });
	boardWindow = await person.call("window_create", { file: board });
	assert.equal(boardWindow.appName, "Canvas");
	assert.equal(JSON.parse(core.read(board)).$app, undefined, "nothing of ours is written into a format someone else owns");
});

test("insert, update, move and delete find their item by id, at any depth", async () => {
	assert.ok((await act("insert", { node: { type: "note", id: "todo", content: "Book the tram", x: 300, y: 40 } })).rev);
	assert.ok((await act("insert", { node: { type: "text", id: "plan-l", content: "Lisbon" }, parent: "plan" })).rev);
	assert.deepEqual((await state()).children[0].children.map((c) => c.id), ["plan-h", "plan-l"]);
	await act("update", { id: "plan-l", set: { content: "Lisbon, May", fontSize: 20 } });
	assert.deepEqual([(await state()).children[0].children[1].content, (await state()).children[0].children[1].fontSize], ["Lisbon, May", 20]);
	await act("move", { id: "todo", x: 500, y: 90 });
	assert.deepEqual([(await state()).children[1].x, (await state()).children[1].y], [500, 90]);
	await act("delete", { id: "plan-h" });
	assert.deepEqual((await state()).children[0].children.map((c) => c.id), ["plan-l"]);
	// and the file on disk is that state
	assert.deepEqual(JSON.parse(core.read(board)), await state());
});

test("what does not fit is refused in plain words", async () => {
	assert.match((await act("update", { id: "nope", set: { content: "x" } })).error.message, /Nothing here has the id "nope"/);
	assert.match((await act("insert", { node: { type: "note", content: "no id" } })).error.message, /node is missing "id"/);
	assert.equal((await act("insert", { node: { type: "sprocket", id: "s" } })).error.code, "invalid_state");
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
