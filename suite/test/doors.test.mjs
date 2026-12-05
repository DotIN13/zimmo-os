// The person's doors themselves (docs/BUILD.md, "The doors"): first run, login and lock, the mirror,
// a window's state and frame, files in and out, and the event stream.
//
// The other suites lean on these doors for everything they check; this one checks the doors. It is
// not from the reference build's tests, which reached past the doors into the Core.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Core, Person, contractsHeld, until } from "../lib/world.mjs";

let core, person, stream;

before(async () => {
	core = await Core.start();
	person = new Person(core, { device: "desktop" });
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("boot tells a new Core from one with an account; setup makes the account once and logs in", async () => {
	const fresh = await person.boot();
	assert.deepEqual([fresh.setup, fresh.signedIn, fresh.person], [true, false, null]);
	assert.equal((await person.setup({ name: "Ana", password: "abc" })).status, 400, "a password needs at least 4 characters");
	const made = await person.setup({ name: "Ana", password: "open sesame", securityImage: "moon" });
	assert.equal(made.status, 200);
	assert.match(person.token, /^[a-f0-9]{48}$/, "setup logs this screen in");
	const again = await new Person(core).setup({ name: "Bo", password: "open sesame" });
	assert.deepEqual([again.status, again.body.error.code], [400, "invalid_state"], "there is one account");
	const now = await new Person(core).boot();
	assert.deepEqual([now.setup, now.signedIn, now.person.name, now.person.securityImage], [false, false, "Ana", "moon"]);
	assert.equal((await person.boot()).signedIn, true);
	stream = person.events();
});

test("the mirror holds what a shell draws: the person, the desktop, apps, agents, asks, tasks", async () => {
	const mirror = await person.mirror();
	assert.deepEqual([mirror.person.id, mirror.person.name, mirror.home, mirror.locked], ["ana", "Ana", "/Users/ana", false]);
	for (const key of ["cursor", "desktop", "shell", "apps", "agents", "notifications", "grants", "tasks", "dnd"]) assert.ok(key in mirror, key);
	assert.deepEqual(mirror.desktop.workspaces.map((w) => [w.name, w.creator]), [["Home", "ana"]]);
	assert.equal(mirror.desktop.current, mirror.desktop.workspaces[0].id);
	assert.ok(mirror.apps.some((a) => a.id === "zimmo.doc" && a.builtIn));
	assert.deepEqual(mirror.agents.map((a) => a.id), ["zimmo"]);
	assert.deepEqual(mirror.desktop.devices, ["desktop"]);
});

let note;
test("a window's state and its frame: what the page is handed, and the file itself", async () => {
	note = await person.call("window_create", { app: "zimmo.doc", title: "Hello", state: { text: "Hello there\n" } });
	assert.match(note.frame, /^\/frame\/win_[a-f0-9]+\.[a-f0-9]+\/$/);
	assert.equal(note.file, "/Users/ana/Drafts/Hello.md", "a new file starts as a draft");
	const state = await person.state(note.id);
	assert.deepEqual([state.rev, state.state, state.file, state.frame], [1, { text: "Hello there\n" }, note.file, note.frame]);
	assert.equal(state.madeBy.name, "Ana");
	assert.equal(await (await person.inFrame(note.id, "@file")).text(), "Hello there\n");
	const entry = await person.inFrame(note.id, "index.html");
	assert.equal(entry.status, 200);
	assert.match(entry.headers.get("content-security-policy"), /connect-src 'self'/, "a frame reaches nothing but its own address");
	assert.equal((await person.inFrame(note.id, "@lib/zimmo.js")).status, 200);
	// its first edit moves a draft out of Drafts, and the window follows
	assert.equal((await person.call("window_change", { id: note.id, ops: [{ op: "text", path: "/text", at: 0, del: 5, ins: "Hi" }] })).rev, 2);
	assert.equal((await person.window(note.id)).file, "/Users/ana/Desktop/Hello.md");
	assert.equal(core.read("~/Desktop/Hello.md"), "Hi there\n");
});

test("files come in by upload and go out by path; what is outside the home does not", async () => {
	const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const up = await person.upload("~/Pictures", "dot.png", bytes);
	assert.deepEqual([up.status, up.body.path], [200, "/Users/ana/Pictures/dot.png"]);
	const second = await person.upload("~/Pictures", "dot.png", bytes);
	assert.equal(second.body.path, "/Users/ana/Pictures/dot 2.png", "a taken name is not overwritten");
	const down = await person.file("~/Pictures/dot.png");
	assert.equal(down.status, 200);
	assert.equal(down.headers.get("content-type"), "image/png");
	assert.deepEqual(Buffer.from(await down.arrayBuffer()), bytes);
	assert.equal((await person.file("~/Pictures/none.png")).status, 404);
	assert.equal((await person.file("/etc/passwd")).status, 400);
	assert.equal((await person.call("file_meta", { path: "~/Pictures/dot.png" })).type, "image/png");
});

test("the event stream gives each event in turn, and from a cursor only what came after", async () => {
	const { cursor } = await person.mirror();
	assert.ok(await stream.reached(cursor));
	assert.deepEqual(stream.events.map((e) => e.cursor), Array.from({ length: stream.events.length }, (_, i) => i + 1), "cursors count up from 1, with no gap");
	// a second screen that asks from a cursor
	const late = person.events({ cursor });
	const ws = await person.call("workspace_create", { name: "Trip" });
	await person.call("workspace_switch", { id: ws.id });
	await person.call("window_arrange", { id: note.id, place: { x: 40, y: 50 }, workspace: ws.id });
	await person.call("file_move", { from: "~/Desktop/Hello.md", to: "~/Documents/Hello.md" });
	await person.call("notify_answer", { dnd: true });
	await person.call("window_close", { id: note.id });
	const seen = [];
	for await (const e of late) {
		seen.push(e);
		if (e.type === "window.closed") break;
	}
	late.close();
	assert.equal(late.closed, true);
	assert.ok(seen.every((e) => e.cursor > cursor));
	assert.deepEqual(seen.map((e) => e.type), ["workspace.changed", "workspace.switched", "window.arranged", "window.arranged", "file.changed", "shell.dnd", "window.closed"]);
	assert.deepEqual([seen[1].workspace, seen[2].window.place.desktop.x, seen[4].change, seen[4].from, seen[6].file], [ws.id, 40, "moved", "/Users/ana/Desktop/Hello.md", "/Users/ana/Documents/Hello.md"]);
	assert.equal((await person.mirror()).dnd, true);
});

test("files: list, search, copy, trash and put back, restore an earlier version", async () => {
	const call = async (tool, input) => {
		const out = await person.call(tool, input);
		assert.equal(out.error, undefined, `${tool}: ${JSON.stringify(out.error)}`);
		return out;
	};
	await call("file_mkdir", { path: "~/Documents/Trip" });
	await call("file_write", { path: "~/Documents/Trip/Plan.md", content: "Lisbon in May\n" });
	await call("file_write", { path: "~/Documents/Trip/Plan.md", content: "Porto in June\n" });
	const listed = await call("file_list", { path: "~/Documents" });
	assert.deepEqual(listed.items.map((i) => [i.name, i.kind]), [["Trip", "folder"], ["Hello.md", "file"]], "folders first, then files by name");
	assert.deepEqual((await call("file_search", { query: "porto", in: "~/Documents" })).matches.map((m) => [m.path, m.match]), [["/Users/ana/Documents/Trip/Plan.md", "content"]]);
	assert.deepEqual((await call("file_search", { query: "plan" })).matches.map((m) => [m.name, m.match]), [["Plan.md", "name"]]);
	assert.deepEqual(await call("file_copy", { from: "~/Documents/Trip", to: "~/Documents/Trip copy" }), { path: "/Users/ana/Documents/Trip copy", copied: 2 });
	assert.equal(core.read("~/Documents/Trip copy/Plan.md"), "Porto in June\n");
	assert.equal((await person.call("file_copy", { from: "~/Documents/Trip", to: "~/Documents/Trip/Inside" })).error.code, "invalid_state", "a folder is not copied into itself");
	const { trashed } = await call("file_delete", { path: "~/Documents/Trip/Plan.md" });
	assert.equal(trashed, "/Users/ana/Trash/Plan.md");
	assert.equal(core.exists("~/Documents/Trip/Plan.md"), false);
	assert.equal((await call("file_list", { path: "~/Trash" })).items[0].trashedFrom, "/Users/ana/Documents/Trip/Plan.md");
	assert.deepEqual(await call("file_putback", { path: trashed }), { path: "/Users/ana/Documents/Trip/Plan.md" });
	const restored = await call("file_restore", { path: "~/Documents/Trip/Plan.md", version: 1 });
	assert.equal(restored.version, 3, "restoring adds a version");
	assert.equal(core.read("~/Documents/Trip/Plan.md"), "Lisbon in May\n");
	assert.deepEqual((await call("file_history", { path: "~/Documents/Trip/Plan.md" })).history.map((h) => h.version), [1, 2, 3], "its history came back with it");
	// an icon on the Desktop is put at a place, and back in the grid
	await call("file_write", { path: "~/Desktop/Pinned.md", content: "x\n" });
	assert.deepEqual((await call("desktop_arrange", { path: "~/Desktop/Pinned.md", place: { x: 120.4, y: 80 } })).place, { x: 120, y: 80 });
	assert.deepEqual((await person.mirror()).shell.desktop.places, { "Pinned.md": { x: 120, y: 80 } });
	assert.equal((await call("desktop_arrange", { path: "~/Desktop/Pinned.md", place: null })).place, null);
	assert.equal((await person.call("desktop_arrange", { path: "~/Documents/Hello.md", place: { x: 1, y: 1 } })).error.code, "not_found", "only what is on the Desktop has an icon there");
});

test("the lists: apps and their actions, workspaces, tasks, notifications, agents, jobs", async () => {
	const apps = (await person.call("app_list")).apps;
	assert.deepEqual(apps.map((a) => a.id).sort(), (await person.mirror()).apps.map((a) => a.id).sort());
	const sticker = await person.call("app_actions", { app: "zimmo.sticker" });
	assert.match(sticker.app, /^zimmo\.sticker@[a-f0-9]{7}$/);
	assert.deepEqual(Object.keys(sticker.actions), apps.find((a) => a.id === "zimmo.sticker").actions);
	assert.equal(sticker.schema.type, "object");
	assert.equal((await person.call("app_actions", { app: "zimmo.nothing" })).error.code, "not_found");
	const spaces = await person.call("workspace_list");
	assert.deepEqual(spaces.workspaces.map((w) => w.name), ["Home", "Trip"]);
	assert.equal(spaces.current, spaces.workspaces[1].id);
	assert.deepEqual(await person.call("workspace_remove", { id: spaces.current }), { removed: spaces.current });
	const left = await person.call("workspace_list");
	assert.deepEqual([left.workspaces.length, left.current], [1, left.workspaces[0].id], "the view moves to the workspace beside it");
	assert.equal((await person.call("workspace_remove", { id: left.current })).error.code, "invalid_state", "the last workspace stays");
	const made = await person.call("task_create", { text: "tidy my desktop" });
	assert.deepEqual([made.worker, made.routed, made.waiting], ["zimmo", true, true], "with nobody else here Zimmo takes it, and it waits for something to run Zimmo");
	assert.deepEqual((await person.call("task_list", { status: "asked" })).tasks.map((t) => [t.id, t.title, t.worker]), [[made.task, "tidy my desktop", "zimmo"]]);
	assert.deepEqual((await person.call("task_list", { status: "done" })).tasks, []);
	const told = (await person.call("notify_list")).notifications;
	assert.match(told.at(-1).title, /^Zimmo took “tidy my desktop”$/);
	assert.ok(told.every((n) => !("data" in n)), "what an ask carries for the Core stays with the Core");
	assert.deepEqual((await person.call("agent_list")).agents.map((a) => [a.id, a.status, a.runs]), [["zimmo", "working", false]]);
	assert.deepEqual((await person.call("job_list")).jobs, []);
	assert.equal((await person.call("job_stop", { id: "j_none" })).error.code, "not_found");
});

test("locking ends every screen's session; logging in again unlocks", async () => {
	const other = new Person(core, { device: "phone" });
	assert.match((await other.login("open sesame")).token, /^[a-f0-9]{48}$/);
	assert.deepEqual((await person.mirror()).desktop.devices.sort(), ["desktop", "phone"]);
	assert.equal(await other.logout(), 200);
	assert.equal((await other.login("open sesame")).status, 200);
	const { cursor } = await person.mirror();
	assert.deepEqual(await person.call("agent_manage", { do: "lock" }), { locked: true });
	for (const screen of [person, other]) assert.equal((await fetch(core.url + "/api/mirror", { headers: { cookie: screen.cookie } })).status, 401);
	const boot = await person.boot();
	assert.deepEqual([boot.signedIn, boot.person.name], [false, "Ana"], "the lock screen still knows whose it is");
	assert.equal((await person.login("wrong")).status, 401);
	assert.equal((await person.login("open sesame")).status, 200);
	assert.equal((await person.mirror()).locked, false);
	// the stream came back by itself and missed nothing
	const types = async () => stream.events.filter((e) => e.cursor > cursor).map((e) => e.type);
	assert.ok(await until(async () => (await types()).includes("session.unlocked")));
	assert.deepEqual(await types(), ["session.locked", "session.unlocked"]);
});

test("a built-in app's first document opens fast: its small files inside it, its large ones through the shell's door", async (t) => {
	if (!((await person.boot()).core?.features ?? []).includes("fast-open")) return t.skip("this Core serves every app's page as it is written");
	const w = await person.call("window_create", { app: "zimmo.doc", title: "Fast" });
	const doc = await (await person.inFrame(w.id, "", { headers: { "accept-encoding": "identity" } })).text();
	// the bridge and the styles are in the page, the module waits for the script at the top
	assert.match(doc, /<script data-from="@lib\/zimmo\.js">/);
	assert.match(doc, /<style data-from="@lib\/frame\.css">/);
	assert.ok(!/<script[^>]*type="module"/.test(doc) && !/rel="stylesheet"/.test(doc), "nothing is left for the frame to fetch by itself");
	const entry = /<script type="zimmo\/module" data-src="([^"]+)">/.exec(doc)?.[1];
	assert.ok(entry, "the module the page starts with is named");
	assert.match(doc, /"family":"Inter","path":"@lib\/inter\.woff2"/, "the font is brought by name");
	// asked for plain, it is the page as written (what a page with no shell falls back on is still there)
	const plain = await (await person.inFrame(w.id, "?plain")).text();
	assert.match(plain, /<script type="module"[^>]*src=/);
	assert.equal((await person.inFrame(w.id, entry)).status, 200, "the frame's own address still serves the module");
	// the shell's door: the person's screen only, one app's files only, kept by the browser
	const app = (await person.window(w.id)).app;
	const door = (path, headers = {}, who = person) => fetch(`${core.url}/api/asset?app=${encodeURIComponent(app)}&path=${encodeURIComponent(path)}`, { headers: { ...(who ? { cookie: who.cookie } : {}), ...headers } });
	const first = await door(entry, { "accept-encoding": "gzip" });
	assert.deepEqual([first.status, first.headers.get("content-encoding"), first.headers.get("cache-control")], [200, "gzip", "private, no-cache"]);
	assert.ok((await first.text()).length > 10_000, "the module, whole (unpacked by fetch)");
	const again = await door(entry, { "accept-encoding": "gzip", "if-none-match": first.headers.get("etag") });
	assert.equal(again.status, 304, "asked about again, it is not sent again");
	assert.equal((await door("@lib/inter.woff2")).status, 200);
	assert.equal((await door(entry, {}, null)).status, 401, "nobody but the person's screen");
	for (const path of ["../canvas.app/manifest.json", "/etc/passwd", "nothing.js", "@lib/../../Cargo.toml"]) assert.equal((await (await door(path)).json()).error?.code, "not_found", path);
	// the mirror says what may be fetched ahead, and under which stamp
	const listed = (await person.mirror()).apps.find((a) => a.id === "zimmo.doc");
	assert.ok(listed.ahead.includes(entry) && typeof listed.stamp === "string" && listed.stamp.length > 4, JSON.stringify([listed.ahead, listed.stamp]));
	assert.ok(doc.includes(`"stamp":"${listed.stamp}"`), "the page asks under the same stamp");
	await person.call("window_close", { id: w.id });
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
