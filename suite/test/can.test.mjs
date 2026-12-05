// The permission table against its conformance cases (spec §9.3, §11.4), shown at a Core's doors.
//
// The reference build's test/can.test.mjs ran each case of the table against the function can().
// A function is not a door, so here a world is built to match the cases' own (Ana; Scout, who holds
// Documents/Trip and the menu bar; Echo, who holds the whole shell; Halted, who is stopped; an app
// Scout wrote, acting through its backend; the wallpaper locked), and for each case the tool that
// goes through that verb is called as that actor: the Core's answer must be the case's.
//
// The cases themselves are data, contracts/can-cases.json, and stay the conformance suite of the
// function: each Core also runs them against its own can(). A case no door can show is listed in
// NO_DOOR with the reason, and reported as skipped, not passed.
//
// Two things differ from the cases' world, because of what the doors are: Scout and Echo also hold
// ~/Settings (the door to the shell's state is its file), and no door gives an agent a standing
// grant on a folder or a share, so what a grant does is shown through the grants a person can give.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { scratch } from "../lib/core.mjs";
import { canCases, inputProblems, errorProblems } from "../lib/contracts.mjs";
import { desktop, signedIn, Agent, approve, writeApp, sleep, contractsHeld } from "../lib/world.mjs";

const repos = scratch("repos"); // publishing goes to bare folders here, never to GitHub
let core, person, stream, scout, echo, halted, reader;
let home, plan, mine, shell, trip, nets;
const planState = (label) => ({ catalog: "zimmo/basic@1", spec: { type: "Checklist", items: { $bind: "/items" } }, data: { items: [{ label, done: false }] } });
const page = (title) => `<h1>${title}</h1><button>Go</button><script>zimmo.expose({})</script>`;
const unfocus = () => person.call("window_focus", { id: null });

/** A tool call made by the app itself: its backend relays it, signed with the app's own key. */
async function planner(tool, input = {}) {
	assert.deepEqual(inputProblems(tool, input), [], "the call does not fit contracts/tools.json");
	const res = await person.inFrame(trip.id, "backend/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool, input }) });
	const out = await res.json();
	if (out.error?.code) assert.deepEqual(errorProblems(out.error), []);
	return out.error ? { error: out.error } : out.result;
}

/**
 * Asks to write a /System file with the very content it has: a Core must refuse, and one that
 * wrongly allows it changes nothing (the install tree is also a copy of this run's own).
 */
async function writeBack(who, path) {
	const { content } = await who.call("file_read", { path });
	assert.ok(content, `${path} can be read`);
	return who.call("file_write", { path, content });
}

/** A change to one part of the shell's state, through the window on Settings/Shell.shell. */
const shellChange = (who, path, value) => who.call("window_change", { id: shell.id, ops: [{ op: "replace", path, value }] });

before(async () => {
	({ core, person, stream } = await desktop({ env: { ZIMMO_GIT_BASE: repos } }));
	core.extra.push(repos);
	home = core.home;
	assert.equal(home, canCases.world.home, "the cases are written for this home");

	// the actors, with the capabilities the cases give them
	scout = await signedIn(core, person, "Scout", { made: ["fs.read:~/Documents/Trip", "fs.write:~/Documents/Trip", "shell.customize:menubar", "fs.read:~/Settings", "fs.write:~/Settings"] });
	echo = await signedIn(core, person, "Echo", { made: ["shell.customize", "fs.read:~/Settings", "fs.write:~/Settings"] });
	halted = await signedIn(core, person, "Halted", { made: ["fs.read:~"] });
	await person.call("agent_manage", { do: "stop", id: "halted" });
	reader = await signedIn(core, person, "Reader", { made: ["fs.read:~/Documents"] });

	// the world: the wallpaper is locked; a window of the person's; Scout's plan in a window of Scout's
	shell = await person.call("window_create", { file: "~/Settings/Shell.shell" });
	assert.equal((await person.call("window_change", { id: shell.id, ops: [{ op: "replace", path: "/locked", value: canCases.world.locked }] })).error, undefined);
	mine = await person.call("window_create", { app: "zimmo.doc", title: "Mine" });
	await unfocus();
	assert.equal((await scout.call("file_write", { path: "~/Agents/scout/notes.md", content: "notes\n" })).created, true);
	assert.equal((await scout.call("file_write", { path: "~/Documents/Trip/bind.md", content: "to bind\n" })).created, true);
	plan = await scout.call("window_create", { file: "~/Documents/Trip/plan.jui", app: "zimmo.page", state: planState("Flights") });
	assert.equal(plan.error, undefined, JSON.stringify(plan.error));

	// the app Scout wrote ("planner" in the cases): it holds Documents/Trip, and its backend makes the calls asked of it
	writeApp(core, "~/Agents/scout/trip.app", {
		"manifest.json": { id: "github.com/scout/trip", name: "Trip planner", opens: [{ ext: ".trip", role: "edit" }], creates: { ext: ".trip", state: {} }, file: { codec: "json" }, backend: { run: "node main.mjs" }, capabilities: ["fs.write:/Users/ana/Documents/Trip"] },
		"index.html": page("Trip planner"),
		"main.mjs": `const { call, serve } = await import(process.env.ZIMMO_LIB);
serve({ "/call": (body) => call(body.tool, body.input ?? {}).then((result) => ({ result }), (err) => ({ error: { code: err.code, message: err.message, capability: err.capability } })) });
`,
	});
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout/trip.app" })).app, "github.com/scout/trip");
	trip = await person.call("window_create", { app: "github.com/scout/trip", title: "Planner" });
	assert.equal((await planner("session_status")).you, "app:github.com/scout/trip", "the backend acts as the app");

	// an app of Echo's, and one of Scout's to publish
	writeApp(core, "~/Agents/echo/note.app", { "manifest.json": { id: "github.com/echo/note", name: "Echo's note", opens: [{ ext: ".enote", role: "edit" }], capabilities: [] }, "index.html": page("Note") });
	assert.equal((await echo.call("app_write", { folder: "~/Agents/echo/note.app" })).app, "github.com/echo/note");
	writeApp(core, "~/Agents/scout/leaflet.app", { "manifest.json": { id: "github.com/scout/leaflet", name: "Leaflet", opens: [{ ext: ".leaflet", role: "edit" }], capabilities: [] }, "index.html": page("Leaflet") });
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout/leaflet.app" })).app, "github.com/scout/leaflet");

	// three apps that differ only in the net capability they hold, for how capabilities match
	const netty = await signedIn(core, person, "Netty", { made: ["net:*"] });
	nets = {};
	for (const [name, cap] of [["star", "net:*"], ["wild", "net:*.localhost"], ["other", "net:other.localhost"]]) {
		writeApp(core, `~/Agents/netty/${name}.app`, { "manifest.json": { id: `github.com/netty/${name}`, name, opens: [{ ext: `.${name}`, role: "edit" }], creates: { ext: `.${name}`, state: {} }, file: { codec: "json" }, capabilities: [cap] }, "index.html": page(name) });
		assert.deepEqual((await netty.call("app_write", { folder: `~/Agents/netty/${name}.app` })).warnings.filter((w) => /left out/.test(w)), []);
		nets[name] = await person.call("window_create", { app: `github.com/netty/${name}`, title: name });
	}
	await unfocus();
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

// ── the door for each case: the call that goes through its verb, as its actor ──

const PROBES = {
	// the person
	'ana file.write {"path":"/Users/ana/Desktop/a.md"}': () => person.call("file_write", { path: "/Users/ana/Desktop/a.md", content: "a\n" }),
	'ana file.read {"path":"/System/Apps/sticker.app/manifest.json"}': () => person.call("file_read", { path: "/System/Apps/sticker.app/manifest.json" }),
	'ana file.write {"path":"/System/Apps/sticker.app/manifest.json"}': () => writeBack(person, "/System/Apps/sticker.app/manifest.json"),
	'ana file.purge {"path":"/Users/ana/Trash/a.md"}': async () => {
		await person.call("file_write", { path: "/Users/ana/Desktop/a.md", content: "to purge\n" });
		const { trashed } = await person.call("file_delete", { path: "/Users/ana/Desktop/a.md" });
		assert.equal(trashed, "/Users/ana/Trash/a.md");
		return person.call("file_purge", { path: trashed });
	},
	// approving a sign-in is the person's answer to its sheet (notify_answer): no tool carries session.approve itself
	'ana session.approve {}': async () => {
		const guest = new Agent(core, "Guest");
		const got = await guest.signIn({}, (asked) => approve(person, asked));
		return got.status === "approved" ? {} : { error: { code: got.status } };
	},
	'ana notify.ask {}': () => person.call("notify_send", { kind: "confirm", title: "Pay?" }, { offContract: "confirm is one of the Core's own kinds: the refusal is the test" }),
	'ana window.change {"path":"/Users/ana/Documents/Trip/plan.jui","held":true}': async () => {
		await person.call("window_focus", { id: plan.id });
		const out = await person.call("window_change", { id: plan.id, ops: [{ op: "replace", path: "/data/items/0/label", value: "Flights, by Ana" }] });
		await unfocus();
		return out;
	},
	'ana shell.customize {"part":"wallpaper"}': () => shellChange(person, "/wallpaper", { image: "/System/Art/wallpaper.jpg" }),

	// Scout: files
	'scout file.read {"path":"/Users/ana/Agents/scout/notes.md"}': () => scout.call("file_read", { path: "/Users/ana/Agents/scout/notes.md" }),
	'scout file.write {"path":"/Users/ana/Agents/scout/notes.md"}': () => scout.call("file_write", { path: "/Users/ana/Agents/scout/notes.md", content: "more notes\n" }),
	'scout file.write {"path":"/Users/ana/Documents/Trip/plan.jui"}': () => scout.call("file_write", { path: "/Users/ana/Documents/Trip/plan.jui", content: JSON.stringify(planState("Flights, written")) }),
	'scout file.write {"path":"/Users/ana/Documents/Trip"}': () => scout.call("file_mkdir", { path: "/Users/ana/Documents/Trip" }),
	'scout file.write {"path":"/Users/ana/Documents/Tripwire/x.md"}': () => scout.call("file_write", { path: "/Users/ana/Documents/Tripwire/x.md", content: "x" }),
	'scout file.read {"path":"/Users/ana/Documents/Thesis/outline.md"}': () => scout.call("file_read", { path: "/Users/ana/Documents/Thesis/outline.md" }),
	'scout file.read {"path":"/Users/ana/Agents/echo/x.md"}': () => scout.call("file_read", { path: "/Users/ana/Agents/echo/x.md" }),
	'scout file.read {"path":"/System/Apps/doc.app/manifest.json"}': () => scout.call("file_read", { path: "/System/Apps/doc.app/manifest.json" }),
	'scout file.write {"path":"/System/Apps/doc.app/manifest.json"}': () => writeBack(scout, "/System/Apps/doc.app/manifest.json"),
	'scout file.delete {"path":"/Users/ana/Documents/Trip/old.md"}': async () => {
		await scout.call("file_write", { path: "/Users/ana/Documents/Trip/old.md", content: "old\n" });
		return scout.call("file_delete", { path: "/Users/ana/Documents/Trip/old.md" });
	},
	'scout file.purge {"path":"/Users/ana/Trash/old.md"}': () => scout.call("file_purge", { path: "/Users/ana/Trash/old.md" }),

	// Scout: windows and workspaces
	'scout window.change {"path":"/Users/ana/Documents/Trip/plan.jui"}': () => scout.call("window_change", { id: plan.id, ops: [{ op: "replace", path: "/data/items/0/done", value: true }] }),
	'scout window.change {"path":"/Users/ana/Documents/Trip/plan.jui","held":true}': async () => {
		await person.call("window_focus", { id: plan.id });
		const out = await scout.call("window_change", { id: plan.id, ops: [{ op: "replace", path: "/data/items/0/done", value: false }] });
		await person.call("window_held", { id: plan.id, do: "discard" });
		await unfocus();
		return out;
	},
	'scout window.focus {}': () => scout.call("window_focus", { id: plan.id }),
	'scout workspace.switch {}': async () => scout.call("workspace_switch", { id: (await person.mirror()).desktop.workspaces[0].id }),
	'scout workspace.create {}': () => scout.call("workspace_create", { name: "Scout's" }),
	'scout workspace.edit {"owner":"scout"}': async () => scout.call("workspace_rename", { id: (await scout.call("workspace_create", { name: "To rename" })).id, name: "Renamed" }),
	'scout workspace.edit {"owner":"ana"}': async () => scout.call("workspace_rename", { id: (await person.mirror()).desktop.workspaces[0].id, name: "Scout's now" }),
	'scout window.close {"owner":"ana"}': () => scout.call("window_close", { id: mine.id }),

	// Scout: what needs the person, and what is only its own
	'scout app.publish {}': () => scout.call("app_publish", { app: "github.com/scout/trip" }),
	'scout file.bind.agent-app {}': () => scout.call("file_bind", { path: "~/Documents/Trip/bind.md", app: "github.com/scout/trip" }),
	'scout app.disable {"owner":"scout"}': async () => {
		const out = await scout.call("app_disable", { app: "github.com/scout/trip" });
		await scout.call("app_disable", { app: "github.com/scout/trip", on: true });
		return out;
	},
	'scout app.disable {"owner":"echo"}': () => scout.call("app_disable", { app: "github.com/echo/note" }),
	// as for the person above: the door to approving is the sheet's answer
	'scout session.approve {}': async () => {
		const guest = new Agent(core, "Latecomer");
		const asked = await guest.call("session_login", { name: guest.name, publicKey: guest.publicKey });
		const sheet = await person.notice((n) => n.kind === "sign-in" && !n.answer && n.data.request.code === asked.code, { ms: 2000 });
		const out = await scout.call("notify_answer", { id: sheet.id, action: "approve" });
		await approve(person, asked);
		return out;
	},
	// chat_fork is the tool that goes through agent.create
	'scout agent.create {}': () => scout.call("chat_fork", { agent: "echo", item: 1 }),
	'scout agent.edit {}': () => scout.call("agent_manage", { do: "update", id: "scout", capabilities: ["fs.read:~", "fs.write:~"] }),
	'scout notify.ask {}': () => scout.call("notify_send", { kind: "confirm", title: "Pay?" }, { offContract: "confirm is one of the Core's own kinds: the refusal is the test" }),
	'scout notify.question {}': () => scout.call("notify_send", { kind: "question", title: "Which one?", actions: [{ id: "a", label: "This" }, { id: "b", label: "That" }] }),
	'scout notify.read {"owner":"scout"}': async () => scout.call("notify_wait", { id: (await scout.call("notify_send", { kind: "question", title: "Mine?", actions: [{ id: "y", label: "Yes" }] })).id, wait: 0 }),
	'scout notify.read {"owner":"echo"}': async () => scout.call("notify_wait", { id: (await echo.call("notify_send", { kind: "question", title: "Echo's?", actions: [{ id: "y", label: "Yes" }] })).id, wait: 0 }),
	'scout task.undo {"owner":"scout"}': async () => scout.call("task_undo", { id: (await person.call("task_create", { text: "@scout tidy the trip" })).task }),
	'scout task.undo {"owner":"echo"}': async () => scout.call("task_undo", { id: (await person.call("task_create", { text: "@echo tidy the notes" })).task }),

	// the shell's parts
	'scout shell.customize {"part":"menubar"}': () => shellChange(scout, "/menubar/right", ["zimmo.clock"]),
	'scout shell.customize {"part":"dock"}': () => shellChange(scout, "/dock/position", "left"),
	'echo shell.customize {"part":"dock"}': () => shellChange(echo, "/dock/position", "left"),
	'echo shell.customize {"part":"wallpaper"}': () => shellChange(echo, "/wallpaper", { image: "/System/Art/wallpaper.jpg" }),

	// a stopped agent
	'halted file.read {"path":"/Users/ana/Desktop/a.md"}': () => halted.call("file_read", { path: "/Users/ana/Desktop/a.md" }),
	'halted notify.tell {}': () => halted.call("notify_send", { kind: "info", title: "Still here" }),

	// the app, through its backend
	'planner file.write {"path":"/Users/ana/Documents/Trip/plan.jui"}': () => planner("file_write", { path: "/Users/ana/Documents/Trip/plan.jui", content: JSON.stringify(planState("Flights, by the app")) }),
	'planner file.write {"path":"/Users/ana/Desktop/a.md"}': () => planner("file_write", { path: "/Users/ana/Desktop/a.md", content: "x" }),
	'planner notify.tell {}': () => planner("notify_send", { kind: "info", title: "Planned" }),
	'planner notify.question {}': () => planner("notify_send", { kind: "question", title: "Which?", actions: [{ id: "a", label: "A" }] }),
	'planner app.write {}': () => planner("app_write", { folder: "~/Documents/Trip/x.app" }),
};

const NO_DOOR = {
	'scout file.write {"path":"/Users/ana/Documents/Notes/a.md"}': "no door gives an agent a standing grant on a folder; what a grant adds, and that it ends, is shown by the two grant tests below",
	'scout share.create {"task":"t2"}': "share_create waits for M7: it answers not_supported before the table is asked",
	'scout share.create {"task":"t1"}': "share_create waits for M7; a grant for one task is shown by the grant test below",
	'scout share.link {}': "no tool makes a link share",
	'scout key.create {}': "no tool makes a key",
	'scout session.unlock {}': "unlocking is the person's login; no tool goes through session.unlock",
	'planner share.create {}': "share_create waits for M7: it answers not_supported before the table is asked",
	'monitor file.read {"path":"/Users/ana/Documents/Thesis/outline.md"}': "the monitor acts inside the Core: it has no key and no door",
	'monitor file.write {"path":"/Users/ana/Documents/Thesis/outline.md"}': "the monitor acts inside the Core: it has no key and no door",
	'monitor notify.tell {}': "the monitor acts inside the Core: it has no key and no door",
	'monitor log.read {}': "the monitor acts inside the Core: it has no key and no door",
	'core notify.ask {}': "the Core itself has no door to itself",
	'scout made.up {}': "a door names tools, never verbs: a verb with no rule cannot be asked for",
};

const answerOf = (out) => (out?.error ? out.error.code : "ok");

for (const c of canCases.cases) {
	const key = `${c.actor} ${c.verb} ${JSON.stringify(c.resource)}`;
	const name = `${c.actor} ${c.verb} ${JSON.stringify(c.resource)} → ${c.expected}: ${c.why}`;
	if (c.world) continue; // judged in a world of its own: the ended grant, below
	if (NO_DOOR[key]) {
		test(name, { skip: `no door shows this: ${NO_DOOR[key]}` }, () => {});
		continue;
	}
	test(name, async () => {
		assert.ok(PROBES[key], `the case "${key}" has neither a door in PROBES nor a reason in NO_DOOR`);
		const out = await PROBES[key]();
		assert.equal(answerOf(out), c.expected, out?.error?.message);
		if (c.capability) assert.equal(out.error.capability, c.capability);
	});
}

test("a grant that has ended no longer counts", async () => {
	// the case is about a share; the door that takes a grant with an end is the answer to a publish ask
	const app = "github.com/scout/leaflet";
	const asked = await scout.call("app_publish", { app });
	assert.equal(asked.error.code, "needs_person");
	const until = Date.now() + 1200;
	const yes = await person.call("notify_answer", { id: asked.error.notification, action: "yes", grant: until });
	assert.equal(yes.error, undefined, JSON.stringify(yes.error));
	assert.match(yes.answer.result.commit, /^[a-f0-9]{7}$/, "the person's yes published it");
	assert.match((await scout.call("app_publish", { app })).commit ?? "", /^[a-f0-9]{7}$/, "while the grant lasts, publishing needs no ask");
	await sleep(until - Date.now() + 100);
	assert.equal((await scout.call("app_publish", { app })).error?.code, "needs_person", "once it has ended, it needs the person again");
});

test("a grant for one task adds reach for that task, and ends with it", async () => {
	const outline = "/Users/ana/Documents/Thesis/outline.md";
	await person.call("file_write", { path: outline, content: "1. Why\n" });
	assert.equal((await scout.call("file_read", { path: outline })).error.code, "no_capability");
	// a file sent along with a request may be read for that request
	const made = await person.call("task_create", { text: "@scout read my outline", files: [outline] });
	assert.equal((await scout.call("file_read", { path: outline })).content, "1. Why\n");
	assert.equal((await scout.call("file_write", { path: outline, content: "x" })).error.code, "no_capability", "the grant is to read");
	await scout.call("notify_send", { kind: "done", title: "Read it." });
	assert.equal((await person.call("task_get", { id: made.task })).status, "done");
	assert.equal((await scout.call("file_read", { path: outline })).error.code, "no_capability", "the task is over, and so is the grant");
});

test("capabilities match by name and argument", async () => {
	// a frame's request passes the capability check, or is refused naming the capability it lacks.
	// The hosts are names this machine answers by itself, so nothing here touches the network:
	// past the capability check the proxy refuses them as addresses of this machine.
	const covered = async (app) => {
		const res = await person.through(nets[app].id, "http://api.localhost:9/");
		const { error } = await res.json();
		assert.equal(error.code, "no_capability");
		if (error.capability) assert.equal(error.capability, "net:api.localhost");
		else assert.match(error.message, /this machine or the local network/);
		return !error.capability;
	};
	const DOORS = {
		"a star covers every argument": () => covered("star"),
		"a host pattern covers the hosts under it": () => covered("wild"),
		"another host is not covered": () => covered("other"),
		"a capability with no argument covers every argument": async () => !(await shellChange(echo, "/dock/position", "bottom")).error,
		"capabilities match by name first": async () => {
			await person.call("file_write", { path: "~/Documents/a.md", content: "a\n" });
			assert.equal((await reader.call("file_read", { path: "~/Documents/a.md" })).content, "a\n", "reading is covered");
			const out = await reader.call("file_write", { path: "~/Documents/a.md", content: "b\n" });
			if (out.error) assert.equal(out.error.capability, "fs.write:/Users/ana/Documents/a.md");
			return !out.error;
		},
	};
	for (const h of canCases.holds) {
		assert.ok(DOORS[h.why], `the case "${h.why}" has no door`);
		assert.equal(await DOORS[h.why](), h.expected, `${JSON.stringify(h.capabilities)} and ${h.need}: ${h.why}`);
	}
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
