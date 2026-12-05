// Modes, as the Core keeps them for its own tools (spec §6.8, §9.3): plan only, ask first, auto.
// They hold for agents from outside too, so no model and no stand-in for one is needed here.
//
// The last three cases of the reference build's test/agents.test.mjs, case for case; the rest of
// that file drives conversations with agents the Core runs, and waits for a stand-in for Claude
// that lives outside the Core (suite/README.md). The agents here are made by the person with their
// mode, as there, and then sign in over MCP.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { desktop, signedIn, contractsHeld } from "../lib/world.mjs";

let core, person, stream;

/** The person makes an agent with a mode and capabilities; it then signs in from outside. */
async function agentOn(name, mode, capabilities) {
	const made = await person.call("agent_manage", { do: "create", name, role: "Tests modes", model: null, mode, capabilities });
	assert.equal(made.error, undefined, JSON.stringify(made.error));
	return signedIn(core, person, name);
}

before(async () => {
	({ core, person, stream } = await desktop());
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("plan only: the agent looks and changes nothing", async () => {
	const plato = await agentOn("Plato", "plan", ["fs.read:~/Desktop", "fs.write:~/Desktop"]);
	await person.call("file_write", { path: "~/Desktop/List.md", content: "one\n" });
	assert.equal((await plato.call("file_read", { path: "~/Desktop/List.md" })).content, "one\n");
	for (const [tool, input] of [
		["file_write", { path: "~/Desktop/List.md", content: "two\n" }],
		["file_write", { path: "~/Agents/plato/notes.md", content: "mine\n" }],
		["window_create", { app: "zimmo.sticker", title: "Note" }],
		["workspace_create", { name: "Plans" }],
		["file_delete", { path: "~/Desktop/List.md" }],
		["agent_send", { to: "zimmo", text: "do it for me" }],
	])
		assert.equal((await plato.call(tool, input)).error?.code, "plan_only", tool);
	assert.equal((await person.call("file_read", { path: "~/Desktop/List.md" })).content, "one\n");
	assert.ok((await plato.call("notify_send", { kind: "done", title: "Plan: 1. Sort the list" })).id);
	assert.equal((await person.call("agent_manage", { do: "update", id: "plato", mode: "sideways" }, { offContract: "not a mode: the refusal is the test" })).error.code, "invalid_state");
});

test("ask first: one press lets the agent change things for that task, and its own folder needs none", async () => {
	const outsider = await agentOn("Outsider", "ask", ["fs.read:~/Desktop", "fs.write:~/Desktop"]);
	await person.call("task_create", { text: "add a line to my list", to: "outsider" });
	assert.ok((await outsider.call("file_write", { path: "~/Agents/outsider/draft.md", content: "mine\n" })).version, "its own folder");
	const refused = await outsider.call("file_write", { path: "~/Desktop/List.md", content: "one\ntwo\n" });
	assert.equal(refused.error.code, "needs_person");
	assert.match(refused.error.message, /notify_wait/);
	const ask = await person.notice((n) => n.id === refused.error.notification);
	assert.match(ask.title, /Let Outsider make changes for “add a line to my list”/);
	assert.equal((await outsider.call("window_create", { app: "zimmo.sticker", title: "Note" })).error.notification, ask.id, "asking again does not ask the person twice");
	await person.call("notify_answer", { id: ask.id, action: "yes" });
	assert.ok((await outsider.call("file_write", { path: "~/Desktop/List.md", content: "one\ntwo\n" })).version);
	// the agent ends its task, as an agent does: with a done
	await outsider.call("notify_send", { kind: "done", title: "Added the line." });
	await person.call("task_create", { text: "and another", to: "outsider" });
	const again = await outsider.call("file_write", { path: "~/Desktop/List.md", content: "three\n" });
	assert.equal(again.error.code, "needs_person", "the yes ended with the task");
	await person.call("notify_answer", { id: again.error.notification, action: "no" });
	assert.equal((await outsider.call("file_write", { path: "~/Desktop/List.md", content: "three\n" })).error.code, "needs_person");
	assert.equal((await person.call("file_read", { path: "~/Desktop/List.md" })).content, "one\ntwo\n");
});

test("auto: the agent reaches the whole home without asking, and nothing outside it or locked", async () => {
	const otto = await agentOn("Otto", "auto", []);
	assert.ok((await otto.call("file_write", { path: "~/Documents/From Otto.md", content: "hi\n" })).version);
	// asked to write a /System file with the content it has: a Core that wrongly allowed it would change nothing
	const page = (await otto.call("file_read", { path: "/System/Apps/doc.app/index.html" })).content;
	assert.equal((await otto.call("file_write", { path: "/System/Apps/doc.app/index.html", content: page })).error.code, "no_capability");
	assert.ok((await otto.call("file_write", { path: "~/Desktop/Icon.md", content: "x\n" })).version);
	assert.ok((await otto.call("desktop_arrange", { path: "~/Desktop/Icon.md", place: { x: 10, y: 10 } })).place);
	const shell = (await person.call("window_create", { file: "~/Settings/Shell.shell" })).id;
	await person.call("window_change", { id: shell, ops: [{ op: "add", path: "/locked", value: ["desktop"] }] });
	assert.equal((await otto.call("desktop_arrange", { path: "~/Desktop/Icon.md", place: { x: 20, y: 20 } })).error.code, "no_capability");
	await person.call("agent_manage", { do: "update", id: "otto", mode: "edit" });
	assert.equal((await otto.call("file_write", { path: "~/Documents/From Otto.md", content: "again\n" })).error.code, "no_capability");
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
