// Skills (spec §10.5): what an agent reads to work well on this desktop. One index, `desktop`,
// and a skill for each kind of work. Every agent gets the same ones: an agent at the Core's door
// by the tools `skill_list` and `skill_read`, by resources, and named in what it is told when it
// connects; a worker (a Claude session the Core runs) as a plugin of its session, read with its
// own Skill tool. The agents run on the stand-in for the SDK: no model is called.
//
// The reference build has no skills; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { desktop, signedIn, until } from "../lib/world.mjs";
import { PROJECT, scratch } from "../lib/core.mjs";

let core, person, stream, has, script, log;
const without = (t) => !has && (t.skip("this Core has no skills"), true);
const NAMES = ["desktop", "app-creation", "files-and-windows", "network-and-keys", "page-bridge", "pages", "ui-kit", "workers"];
const logged = (event) =>
	fs.existsSync(log)
		? fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
				.filter((e) => e.event === event)
		: [];

before(async () => {
	const dir = scratch("skills");
	script = path.join(dir, "script.json");
	log = `${script}.log`;
	fs.writeFileSync(script, JSON.stringify({ rules: [], do: [{ say: "Done." }] }));
	({ core, person, stream } = await desktop({
		env: {
			ZIMMO_NO_WORKERS: null,
			CLAUDE_CONFIG_DIR: null,
			CLAUDE_SECURESTORAGE_CONFIG_DIR: null,
			ANTHROPIC_API_KEY: null,
			ZIMMO_SIDECAR_CMD: `node ${JSON.stringify(path.join(PROJECT, "suite/fake/sidecar.mjs"))}`,
			ZIMMO_FAKE_SCRIPT: script,
			ZIMMO_CLAUDE_PATH: path.join(PROJECT, "suite/fake/claude.mjs"),
			ZIMMO_RELAY_CMD: process.env.ZIMMO_RELAY_CMD ?? null,
			ZIMMO_WAKE_DELAY_MS: "20",
		},
	}));
	has = ((await person.boot()).core?.features ?? []).includes("skills");
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("the skills are listed with when to read each, the index first", async (t) => {
	if (without(t)) return;
	const out = await person.call("skill_list", {});
	assert.deepEqual(out.skills.filter((s) => !s.app).map((s) => s.name), NAMES, "the system's own, the index first");
	assert.deepEqual(out.skills.slice(0, NAMES.length).map((s) => s.name), NAMES, "before any app's");
	assert.equal(out.first, "desktop");
	for (const s of out.skills) assert.ok(s.description.length > 60, `${s.name} says when to read it`);
	assert.match(out.skills[0].description, /Start here/);
});

test("apps bring skills: the Canvas's are listed with their app, read whole, with their pages, and named by the app", async (t) => {
	if (without(t)) return;
	const out = await person.call("skill_list", {});
	const canvas = out.skills.filter((s) => s.app === "Canvas").map((s) => s.name);
	assert.deepEqual(canvas, ["canvas-design", "canvas-tools"]);
	for (const s of out.skills.filter((s) => s.app)) assert.ok(s.madeBy && s.description.length > 60, `${s.name} says its maker and when to read it`);
	const design = await person.call("skill_read", { name: "canvas-design" });
	assert.equal(design.app, "Canvas");
	assert.match(design.text, /^# Designing in Canvas/);
	assert.ok(design.pages.includes("format.md") && design.pages.includes("guide/screens.md"), "it lists the pages beside it");
	const page = await person.call("skill_read", { name: "canvas-design", page: "guide/screens.md" });
	assert.match(page.text, /^# Screens/);
	for (const file of ["../canvas-tools/SKILL.md", "SKILL.md", "/etc/passwd", "guide/../format.md", "missing.md"]) {
		assert.equal((await person.call("skill_read", { name: "canvas-design", page: file })).error?.code, "not_found", file);
	}
	const actions = await person.call("app_actions", { app: "zimmo.canvas" });
	assert.deepEqual(actions.skills, ["canvas-design", "canvas-tools"], "an app's actions point at its skills");
	const index = await person.call("skill_read", {});
	assert.match(index.text, /canvas-design/, "the index says apps bring skills");
});

test("the index says how to help, and names every other skill; each skill reads whole", async (t) => {
	if (without(t)) return;
	const index = await person.call("skill_read", {});
	assert.equal(index.name, "desktop", "with no name, the index");
	assert.match(index.text, /^# Helping on this desktop/);
	assert.match(index.text, /Answer where they can see it and use it/);
	for (const name of NAMES.slice(1)) {
		assert.ok(index.text.includes(`| ${name} |`), `the index names ${name}`);
		const skill = await person.call("skill_read", { name });
		assert.equal(skill.name, name);
		assert.ok(skill.text.startsWith("# ") && skill.text.length > 1500, `${name} is a guide, not a stub`);
		assert.ok(!skill.text.startsWith("---"), "the lines at its head are not part of the guide");
	}
	// a worker's name for a skill is taken too
	assert.equal((await person.call("skill_read", { name: "zimmo:pages" })).name, "pages");
	// what is not a skill is said, with what there is; and a name is only a name
	const none = await person.call("skill_read", { name: "cooking" });
	assert.equal(none.error?.code, "not_found");
	assert.match(none.error.message, /There are: desktop, app-creation/);
	for (const bad of ["../../contracts/tools", "desktop/SKILL.md", "/etc/passwd", ".."]) assert.equal((await person.call("skill_read", { name: bad })).error?.code, "not_found", bad);
});

test("the references say what the system has: the kit's classes, the bridge's members, the workers' calls", async (t) => {
	if (without(t)) return;
	const read = async (name) => (await person.call("skill_read", { name })).text;
	const kit = await read("ui-kit");
	const sheet = (await person.call("app_guide", { part: "kit" })).kit;
	for (const piece of [...kit.matchAll(/`(z-[a-z-]+)`/g)].map((m) => m[1])) assert.ok(sheet.includes(`.${piece}`), `the kit has .${piece}`);
	for (const token of [...kit.matchAll(/`(--z-[a-z-]+)`/g)].map((m) => m[1])) assert.ok(sheet.includes(token), `the kit has ${token}`);
	const bridge = await read("page-bridge");
	const lib = fs.readFileSync(path.join(PROJECT, "system/lib/zimmo.js"), "utf8");
	for (const member of [...new Set([...bridge.matchAll(/`zimmo\.([a-zA-Z]+)/g)].map((m) => m[1]))]) assert.ok(new RegExp(`\\b${member}\\b`).test(lib), `zimmo.${member} is in the bridge`);
	const workers = await read("workers");
	for (const call of ["list", "ensure", "send", "chat", "stop", "fresh", "on"]) assert.ok(workers.includes(`zimmo.workers.${call}(`) && lib.includes(`${call}`), `zimmo.workers.${call}`);
});

test("app_guide answers the skill for making an app, with the starter beside it", async (t) => {
	if (without(t)) return;
	const guide = await person.call("app_guide", {});
	assert.equal(guide.guide, (await person.call("skill_read", { name: "app-creation" })).text);
	assert.deepEqual(Object.keys(guide.starter), ["manifest.json", "index.html", "schema.json", "actions.json"]);
	assert.deepEqual(guide.skills.map((s) => s.name).sort(), ["network-and-keys", "page-bridge", "pages", "ui-kit", "workers"]);
});

test("an agent at the door is told of the index when it connects, and reads the skills by tool or as resources", async (t) => {
	if (without(t)) return;
	const scout = await signedIn(core, person, "Scout", { made: [] });
	const { result } = await scout.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "suite", version: "0" } });
	assert.match(result.instructions, /Read the skill "desktop" before your first piece of work \(skill_read \{ name: "desktop" \}\)/);
	for (const name of NAMES) assert.ok(result.instructions.includes(`- ${name}: `), `it is told of ${name}`);
	assert.ok((await scout.tools()).includes("skill_read"));
	assert.equal((await scout.call("skill_read", { name: "workers" })).name, "workers", "an agent that holds nothing may still read how to work");
	const listed = (await scout.rpc("resources/list", {})).result.resources.filter((r) => r.uri.startsWith("zimmo://skill/"));
	assert.deepEqual(listed.map((r) => r.uri), [...NAMES, "canvas-design", "canvas-tools"].map((n) => `zimmo://skill/${n}`), "the system's, then the apps'");
	const got = (await scout.rpc("resources/read", { uri: "zimmo://skill/pages" })).result.contents[0];
	assert.deepEqual([got.mimeType, got.text.startsWith("# Stateful pages")], ["text/markdown", true]);
	assert.ok((await scout.rpc("resources/read", { uri: "zimmo://skill/../../contracts" })).error, "a resource is a skill's name and nothing else");
});

test("a worker's session is given the skills as its own, and is told to read the index first", async (t) => {
	if (without(t)) return;
	const made = await person.call("task_create", { text: "hello", to: "zimmo" });
	assert.equal(made.error, undefined, JSON.stringify(made.error));
	assert.ok(await until(() => logged("open").length > 0, 10_000), "a session was opened");
	const q = logged("open")[0].options;
	// the system's plugin, and only its skills; nothing of the person's own Claude set-up
	assert.equal(q.plugins.length, 1);
	assert.deepEqual([q.plugins[0].type, path.basename(q.plugins[0].path)], ["local", "plugin"]);
	assert.ok(fs.existsSync(path.join(q.plugins[0].path, "skills/desktop/SKILL.md")), "the plugin is there to read");
	assert.ok(fs.existsSync(path.join(q.plugins[0].path, ".claude-plugin/plugin.json")), "and says what it is");
	assert.deepEqual(q.skills, NAMES.map((n) => `zimmo:${n}`));
	assert.deepEqual(q.settingSources, []);
	assert.ok(q.tools.includes("Skill"), "it has the tool that reads a skill");
	assert.match(q.systemPrompt.append, /Read zimmo:desktop with the Skill tool before your first piece of work here/);
	assert.match(q.systemPrompt.append, /read the skill zimmo:app-creation first/);
});

test("every skill file is one a Claude session can load: a name that is its folder's, and a description", async (t) => {
	if (without(t)) return;
	const dir = path.join(PROJECT, "system/plugin/skills");
	assert.deepEqual(fs.readdirSync(dir).filter((n) => !n.startsWith(".")).sort(), [...NAMES].sort());
	for (const name of NAMES) {
		const head = /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(path.join(dir, name, "SKILL.md"), "utf8"))?.[1] ?? "";
		assert.match(head, new RegExp(`^name: ${name}$`, "m"));
		assert.match(head, /^description: .{60,}$/m);
	}
	assert.equal(JSON.parse(fs.readFileSync(path.join(PROJECT, "system/plugin/.claude-plugin/plugin.json"), "utf8")).name, "zimmo");
});
