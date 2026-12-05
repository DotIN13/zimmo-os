// The Core end to end, over its real doors: an agent signs in over MCP with a keypair, changes
// files and windows, is held and stopped, and its task is undone (spec §2, §5, §6.2, §10).
//
// The reference build's test/core.test.mjs, case for case. Where that file read the Core's memory,
// this one reads a door: the mirror for notifications, focus, windows and the cursor; window_get,
// task_get, file_meta and file_read for state; a restart of the process where it restarted the Core.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { desktop, Agent, approve, writeApp, sleep, contractsHeld } from "../lib/world.mjs";

let core, person, stream, scout, echo;
const plan = "/Users/ana/Documents/Trip/Plan.jui";
/** The plan's state, as the person's window on it shows. */
const planState = async () => (await person.call("window_get", { id: pageWindow.id })).state;
const pendingSignIn = () => person.notice((n) => n.kind === "sign-in" && !n.answer);

before(async () => {
	({ core, person, stream } = await desktop({ securityImage: "moon" }));
	scout = new Agent(core, "Scout");
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("first run makes the home folders, the shell's state and Zimmo, the default agent", async () => {
	for (const dir of ["Desktop", "Documents", "Pictures", "Apps", "Agents/zimmo", "Drafts", "Trash", "Settings/Shell.shell"]) assert.ok(fs.existsSync(path.join(core.root, "ana", dir)), dir);
	assert.equal((await person.mirror()).agents[0].name, "Zimmo");
	const wrong = await person.login("wrong");
	assert.equal(wrong.status, 401);
	assert.equal(wrong.body.error.code, "no_key");
	assert.match((await person.login("open sesame")).token, /^[a-f0-9]{48}$/);
});

test("with no key an agent can only ask to sign in", async () => {
	assert.deepEqual(await scout.tools(), ["session_login", "session_wait", "session_status"]);
	assert.deepEqual(await scout.call("session_status"), { signIn: "required" });
	assert.equal((await scout.call("desktop_get")).error.code, "no_key");
});

test("a sign-in waits for the person, who can switch capabilities off", async () => {
	const got = await scout.signIn({ purpose: "Plan the trip", capabilities: ["fs.read:~/Documents", "fs.write:~/Documents", "share.create", "made.up"] }, async (asked) => {
		const n = await pendingSignIn();
		assert.equal(n.data.request.code, asked.code, "the person sees the same code");
		assert.deepEqual(n.data.request.capabilities.map((c) => c.label), ["Read and write Documents", "Share files"]);
		assert.deepEqual(n.data.request.dropped, ["made.up"]);
		await person.call("notify_answer", { id: n.id, action: "approve", capabilities: ["fs.read:/Users/ana/Documents", "fs.write:/Users/ana/Documents"] });
	});
	assert.equal(got.status, "approved");
	assert.match(got.key, /^k_/);
	const caps = (await scout.call("session_capabilities")).capabilities;
	assert.ok(caps.includes("fs.write:/Users/ana/Documents") && !caps.includes("share.create"));
	assert.ok(caps.includes("fs.write:/Users/ana/Agents/scout"), "its own folder, always");
});

test("a call must be signed by the keypair that signed in", async () => {
	const thief = crypto.generateKeyPairSync("ed25519").privateKey;
	assert.equal((await scout.call("desktop_get", {}, { tamper: thief })).error.code, "no_key");
	assert.equal((await scout.call("desktop_get", {}, { sign: false })).error.code, "no_key");
	assert.equal((await scout.call("desktop_get")).home, "/Users/ana");
});

test("the MCP endpoint refuses browsers", async () => {
	const res = await fetch(core.url + "/mcp", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
	assert.equal(res.status, 403);
});

test("tools/list holds what the key may use; session_capabilities tells unsupported from not allowed", async () => {
	const tools = await scout.tools();
	const all = (await scout.call("session_capabilities")).tools;
	assert.equal(all.find((t) => t.name === "window_change").supported, true);
	assert.ok(tools.includes("window_change") && !tools.includes("window_focus"));
	// sharing is M7: a Core that has it lists share_create and makes an agent's ask wait for the person; one that has not says so
	const sharing = ((await person.boot()).core?.features ?? []).includes("sharing");
	const listed = all.find((t) => t.name === "share_create");
	if (sharing) {
		assert.ok(tools.includes("share_create"));
		assert.deepEqual(listed, { name: "share_create", supported: true, allowed: true, needs: "the person's press each time, or a standing grant" });
		assert.equal((await scout.call("share_create", { path: "~/Documents/Trip/Notes.md", role: "viewer" })).error.code, "needs_person");
	} else {
		assert.ok(!tools.includes("share_create"));
		assert.deepEqual(listed, { name: "share_create", supported: false, milestone: "M7", allowed: true, needs: "the person's press each time, or a standing grant" });
		assert.equal((await scout.call("share_create", { path: "~/Documents", with: "bo", role: "Viewer" }, { offContract: "share_create is listed for M7 on this Core" })).error.code, "not_supported");
	}
});

test("files: write, read, replace with exact matching, and no way out of the root", async () => {
	const file = "~/Documents/Trip/Notes.md";
	assert.equal((await scout.call("file_write", { path: file, content: "Lisbon\nBook tram\nBook tram tickets\n" })).created, true);
	assert.equal((await scout.call("file_replace", { path: file, old: "Book tram", new: "x" })).error.code, "many_matches");
	assert.equal((await scout.call("file_replace", { path: file, old: "Porto", new: "x" })).error.code, "no_match");
	assert.equal((await scout.call("file_replace", { path: file, old: "Lisbon", new: "Lisbon, May" })).replaced, 1);
	assert.equal((await scout.call("file_read", { path: file })).content, "Lisbon, May\nBook tram\nBook tram tickets\n");
	assert.equal((await scout.call("file_write", { path: file, content: "x", baseVersion: 1 })).error.code, "stale_version");
	assert.equal((await scout.call("file_read", { path: "~/../../etc/passwd" })).error.code, "not_found");
	assert.equal((await scout.call("file_read", { path: "~/Desktop/secret.md" })).error.code, "no_capability");
	assert.equal(core.read("~/Documents/Trip/Notes.md").split("\n")[0], "Lisbon, May", "a real file on disk");
	const history = (await scout.call("file_history", { path: file })).history;
	assert.deepEqual(history.map((h) => [h.version, h.by]), [[1, "Scout"], [2, "Scout"]]);
});

test("an edit made outside ZimmoOS becomes an operation credited to disk", async () => {
	core.write("~/Documents/Trip/Notes.md", core.read("~/Documents/Trip/Notes.md") + "Added in another editor\n");
	const history = (await scout.call("file_history", { path: "~/Documents/Trip/Notes.md" })).history;
	assert.equal(history.at(-1).actor, "disk");
});

let pageWindow;
test("a window opens behind the person's, and its state is the file's", async () => {
	const mine = await person.call("window_create", { app: "zimmo.doc", title: "Mine" });
	assert.equal((await person.mirror()).desktop.focus, mine.id);
	pageWindow = await scout.call("window_create", { file: "~/Documents/Trip/Plan.jui", app: "zimmo.page", state: { catalog: "zimmo/basic@1", spec: { type: "Checklist", items: { $bind: "/items" } }, data: { items: [{ label: "Flights", done: false }] } } });
	assert.ok(pageWindow.z < (await person.window(mine.id)).z, "behind the focused window");
	assert.equal((await person.mirror()).desktop.focus, mine.id, "and focus did not move");
	const got = await scout.call("window_get", { id: pageWindow.id, include: ["actions"] });
	assert.equal(got.state.data.items[0].label, "Flights");
	assert.ok(got.actions.check);
});

test("a window not in focus changes live; a clash returns the current state", async () => {
	const a = await scout.call("window_change", { id: pageWindow.id, baseRev: 1, ops: [{ op: "replace", path: "/data/items/0/done", value: true }] });
	assert.equal(a.rev, 2);
	await person.call("window_change", { id: pageWindow.id, baseRev: 2, ops: [{ op: "replace", path: "/data/items/0/label", value: "Flights, booked" }] });
	const clash = await scout.call("window_change", { id: pageWindow.id, baseRev: 2, ops: [{ op: "replace", path: "/data/items/0/label", value: "Flight" }] });
	assert.equal(clash.error.code, "stale_rev");
	assert.equal(clash.error.current.state.data.items[0].label, "Flights, booked");
	const bad = await scout.call("window_change", { id: pageWindow.id, ops: [{ op: "replace", path: "/spec", value: "not a spec" }] });
	assert.equal(bad.error.code, "invalid_state");
});

test("the focused window is held: the agent's change waits until the person applies it", async () => {
	await person.call("window_focus", { id: pageWindow.id });
	const held = await scout.call("window_act", { id: pageWindow.id, action: "add_item", input: { list: "/items", item: { label: "Hotel", done: false } } });
	assert.equal(held.error.code, "held");
	assert.equal(held.error.position, 1);
	assert.equal((await planState()).data.items.length, 1, "nothing changed yet");
	assert.equal((await person.call("window_held", { id: pageWindow.id, do: "show" })).changes[0].actor.name, "Scout");
	const applied = await person.call("window_held", { id: pageWindow.id, do: "apply" });
	assert.equal(applied.applied[0].actor, "scout");
	assert.equal((await planState()).data.items[1].label, "Hotel");
	await person.call("window_held", { id: pageWindow.id, do: "live", agent: "scout", on: true });
	assert.ok((await scout.call("window_act", { id: pageWindow.id, action: "check", input: { list: "/items", index: 1, done: true } })).rev, "let Scout edit live here");
});

test("what the person presses comes back to the opener as an event, and only to it", async () => {
	const cursor = (await scout.call("event_wait", { wait: 0 })).cursor;
	await person.call("window_report", { id: pageWindow.id, action: "book", input: { flight: "08:10" } });
	const heard = await scout.call("event_wait", { cursor, types: ["ui.action"], wait: 2 });
	assert.deepEqual([heard.events[0].action, heard.events[0].input.flight, heard.events[0].to], ["book", "08:10", "scout"]);
	echo = new Agent(core, "Echo");
	await echo.signIn({}, (asked) => approve(person, asked));
	assert.equal((await echo.call("event_wait", { cursor, types: ["ui.action", "state.changed"], wait: 0 })).events.length, 0, "Echo hears nothing of Scout's window");
});

test("agents ask with question; asks of the Core's kinds are refused", async () => {
	assert.equal((await scout.call("notify_send", { kind: "confirm", title: "Pay?" }, { offContract: "confirm is one of the Core's own kinds: the refusal is the test" })).error.code, "no_capability");
	const asked = await scout.call("notify_send", { kind: "question", title: "Two flights fit. Which one?", actions: [{ id: "a", label: "08:10" }, { id: "b", label: "11:40" }] });
	const waiting = scout.call("notify_wait", { id: asked.id, wait: 5 });
	await person.call("notify_answer", { id: asked.id, action: "b" });
	assert.deepEqual([(await waiting).answered, (await waiting).action], [true, "b"]);
});

test("sharing and publishing are listed as later milestones; binding to an agent's app needs the person", async () => {
	writeApp(core, "~/Agents/scout/tally.app", {
		"manifest.json": JSON.stringify({ id: "github.com/scout/tally", name: "Tally", opens: [{ ext: ".tally", role: "edit" }], capabilities: ["net:*", "fs.write:/Users/ana/Documents"] }),
		"index.html": "<button>Count</button><script>zimmo.expose({})</script>",
	});
	const installed = await scout.call("app_write", { folder: "~/Agents/scout/tally.app" });
	assert.equal(installed.app, "github.com/scout/tally");
	assert.match(installed.warnings.join(" "), /net:\* was left out/, "its capabilities are cut to its author's (S1)");
	assert.deepEqual((await person.app("github.com/scout/tally")).capabilities, ["fs.write:/Users/ana/Documents"]);
	const bind = await scout.call("file_bind", { path: "~/Documents/Trip/Notes.md", app: "github.com/scout/tally" });
	assert.equal(bind.error.code, "needs_person");
	const waiting = scout.call("notify_wait", { id: bind.error.notification, wait: 5 });
	await person.call("notify_answer", { id: bind.error.notification, action: "yes" });
	assert.equal((await waiting).action, "yes");
	assert.match((await person.call("file_meta", { path: "/Users/ana/Documents/Trip/Notes.md" })).app, /^github.com\/scout\/tally@[a-f0-9]{7}$/, "bound to the commit");
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout" })).error.code, "invalid_state");
});

test("Stop halts an agent's every call until Resume", async () => {
	await person.call("agent_manage", { do: "stop", id: "scout" });
	assert.equal((await scout.call("file_read", { path: "~/Documents/Trip/Notes.md" })).error.code, "stopped");
	assert.equal((await scout.call("session_status")).stopped, true);
	await person.call("agent_manage", { do: "resume", id: "scout" });
	assert.ok((await scout.call("file_read", { path: "~/Documents/Trip/Notes.md" })).content);
});

test("Undo a task: its files go back, what it made goes to the Trash, the person's later edits are kept", async () => {
	const made = await person.call("task_create", { text: "@scout tidy the trip folder" });
	assert.equal(made.worker, "scout");
	const t = made.task;
	assert.equal((await scout.call("session_status")).task, t, "the request is now the agent's current task");
	await person.call("window_create", { app: "zimmo.doc", title: "Elsewhere" });
	await scout.call("file_write", { path: "~/Documents/Trip/Budget.md", content: "Budget\n" });
	await scout.call("file_write", { path: "~/Documents/Trip/New.md", content: "made by the task\n" });
	await scout.call("window_change", { id: pageWindow.id, ops: [{ op: "add", path: "/data/items/-", value: { label: "From the task", done: false } }] });
	await scout.call("notify_send", { kind: "done", title: "Tidied." });
	assert.equal((await person.call("task_get", { id: t })).status, "done");
	// the person edits one of those files afterwards
	await person.call("file_write", { path: "~/Documents/Trip/Budget.md", content: "Budget\nMine\n" });
	const undone = await person.call("task_undo", { id: t });
	assert.deepEqual(undone.left.map((l) => l.path), ["/Users/ana/Documents/Trip/Budget.md"], "left for the person to choose");
	assert.deepEqual(undone.trashed.map((x) => x.from), ["/Users/ana/Documents/Trip/New.md"]);
	assert.deepEqual(undone.restored.map((x) => x.path), [plan]);
	const items = (await planState()).data.items.map((i) => i.label);
	assert.ok(!items.includes("From the task"));
	// undoing the undo puts the task's change back
	await person.call("task_undo", { id: undone.undo });
	assert.ok((await planState()).data.items.some((i) => i.label === "From the task"));
});

test("the shell is state: an agent needs shell.customize, and locked parts refuse it", async () => {
	const shell = "~/Settings/Shell.shell";
	assert.equal((await echo.call("file_read", { path: shell })).error.code, "no_capability");
	await person.call("agent_manage", { do: "update", id: "echo", capabilities: ["fs.read:~/Settings", "fs.write:~/Settings", "shell.customize:composer"] });
	const ok = await echo.call("app_call", { app: "zimmo.shell", action: "suggest", input: { suggestions: ["Plan my week"] }, file: shell });
	assert.equal(ok.error, undefined, JSON.stringify(ok.error));
	assert.equal((await echo.call("app_call", { app: "zimmo.shell", action: "set_accent", input: { accent: "#ff9500" }, file: shell })).error.capability, "shell.customize:theme");
	assert.equal((await echo.call("app_call", { app: "zimmo.shell", action: "set_dock", input: { items: [] }, file: shell })).error.code, "no_capability");
	assert.equal((await person.call("app_call", { app: "zimmo.shell", action: "set_dock", input: { items: [] }, file: shell })).error.code, "invalid_state", "an empty dock fails the Shell app's schema");
	assert.match((await person.notices()).at(-1).title, /Echo changed the composer/);
});

test("every call is in the call log, refusals too", async () => {
	const calls = (await scout.call("log_query", {})).calls;
	assert.ok(calls.every((c) => c.actor === "scout"), "an agent sees only its own");
	assert.ok(calls.some((c) => c.tool === "file_read" && c.code === "stopped"));
	assert.ok(calls.some((c) => c.tool === "file_write" && c.ok && c.produced.rev));
	const all = (await person.call("log_query", {})).calls;
	assert.ok(all.some((c) => c.actor === "ana") && all.some((c) => c.actor === "scout"));
});

test("event cursors survive a restart, and so does everything else", async () => {
	const before = (await person.mirror()).cursor;
	await core.restart();
	const mirror = await person.mirror();
	assert.equal(mirror.cursor, before);
	assert.equal((await planState()).data.items[0].label, "Flights, booked");
	assert.ok(mirror.desktop.windows.some((w) => w.id === pageWindow.id));
	assert.equal((await scout.call("desktop_get")).home, "/Users/ana", "the key still works");
});

test("the same keypair signs in again without a sheet, within the same capabilities", async () => {
	await scout.call("session_logout");
	const again = await scout.signIn({ capabilities: ["fs.read:~/Documents"] });
	assert.equal(again.status, "approved");
	assert.equal((await person.notices()).at(-1).title, "Scout signed in again");
	const more = scout.call("session_login", { name: "Scout", capabilities: ["fs.read:~/Pictures"], publicKey: scout.publicKey });
	assert.match((await more).code, /^[A-Z2-9]{4}$/);
	assert.ok(await pendingSignIn(), "more capabilities bring the sheet back");
});

test("a key is limited to 20 calls a second", async () => {
	// the suite's Cores are started with the limit raised; this one runs on the Core's own
	await core.restart({ env: { ZIMMO_CALLS_PER_SECOND: null } });
	await sleep(1050);
	const answers = await Promise.all(Array.from({ length: 30 }, () => scout.call("session_status")));
	assert.equal(answers.filter((a) => a.error?.code === "rate_limited").length, 10);
});

test("a file left alone by Undo can still be restored, as the person's choice", async () => {
	await core.restart({ env: { ZIMMO_CALLS_PER_SECOND: "10000" } });
	const made = await person.call("task_create", { text: "@scout rewrite the budget" });
	await scout.call("file_write", { path: "~/Documents/Trip/Budget.md", content: "Budget\nScout's version\n" });
	await person.call("file_write", { path: "~/Documents/Trip/Budget.md", content: "Budget\nScout's version\nand mine\n" });
	const first = await person.call("task_undo", { id: made.task });
	assert.equal(first.left.length, 1);
	assert.equal((await person.call("task_undo", { id: made.task })).error.code, "invalid_state", "already undone, and nothing forced");
	const second = await person.call("task_undo", { id: made.task, force: ["/Users/ana/Documents/Trip/Budget.md"] });
	assert.equal(second.restored.length, 1);
	assert.equal((await person.call("file_read", { path: "/Users/ana/Documents/Trip/Budget.md" })).content, "Budget\nMine\n");
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
