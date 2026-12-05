// What an agent is given to make an app: the guide, the starter app, the kit's stylesheet.
//
// The starter is not a sketch: installed exactly as app_guide hands it over it is a working app,
// which this test does as an agent would (write the files, app_write, open a file, use an action).
// The reference build has no app_guide; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { desktop, signedIn, writeApp } from "../lib/world.mjs";

let core, person, scout, has;
const without = (t) => !has && (t.skip("this Core has no app_guide"), true);

before(async () => {
	({ core, person } = await desktop());
	has = ((await person.boot()).core?.features ?? []).includes("app-guide");
	if (has) scout = await signedIn(core, person, "Scout", { made: [] });
});
after(async () => {
	await core?.destroy();
});

test("app_guide gives an agent the guide and a starter app, whole", async (t) => {
	if (without(t)) return;
	const out = await scout.call("app_guide", {});
	// the guide is the skill app-creation: the folder, the bridge, the stylesheet to link
	assert.match(out.guide, /^# Making an app/);
	for (const words of ["zimmo.expose", "zimmo.change", "@lib/frame.css"]) assert.ok(out.guide.includes(words), words);
	// the kit, and how to override or leave it, is the skill ui-kit, named beside the guide
	assert.ok(out.skills.some((s) => s.name === "ui-kit"));
	const kit = (await scout.call("skill_read", { name: "ui-kit" })).text;
	for (const words of ["z-button", "cascade layer", "Leave it all out", "data-z-drag"]) assert.ok(kit.includes(words), words);
	assert.deepEqual(Object.keys(out.starter).sort(), ["actions.json", "index.html", "manifest.json", "schema.json"]);
	assert.equal(JSON.parse(out.starter["manifest.json"]).entry, "index.html");
	assert.match(out.next, /app_write/);
});

test("every piece the kit's skill names is in the stylesheet it says to link, in the layer a page overrides", async (t) => {
	if (without(t)) return;
	const guide = (await scout.call("skill_read", { name: "ui-kit" })).text;
	const { kit, from } = await scout.call("app_guide", { part: "kit" });
	assert.equal(from, "@lib/frame.css");
	assert.match(kit, /@layer zimmo \{/);
	const table = guide.slice(guide.indexOf("| Class |"), guide.indexOf("## The top of the window"));
	const named = [...new Set([...table.matchAll(/`(z-[a-z]+)`/g)].map((m) => m[1]))];
	assert.ok(named.length >= 20, `${named.length} classes named`);
	for (const name of named) assert.ok(new RegExp(`\\.${name}\\b`).test(kit), `${name} is in the kit`);
	// and each token it lists is one the stylesheet sets
	const tokens = [...new Set([...guide.matchAll(/`(--z-[a-z-]+)`/g)].map((m) => m[1]))];
	for (const token of tokens) assert.ok(kit.includes(`${token}:`), `${token} is set`);
	// nothing but the tokens and the fonts sits outside the layer: a page's own rule always wins
	const outside = kit.replace(/\/\*[\s\S]*?\*\//g, "").split("@layer zimmo {")[0];
	assert.deepEqual([...outside.matchAll(/^([^\s@}][^{]*)\{/gm)].map((m) => m[1].trim()), [":root", ':root[data-theme="dark"]']);
});

test("the starter, installed as it was handed over, is a working app", async (t) => {
	if (without(t)) return;
	const { starter } = await scout.call("app_guide", {});
	writeApp(core, "~/Agents/scout/starter.app", starter);
	const installed = await scout.call("app_write", { folder: "~/Agents/scout/starter.app" });
	assert.equal(installed.app, "you.starter", JSON.stringify(installed));
	assert.deepEqual(installed.warnings ?? [], []);
	const w = await person.call("window_create", { app: "you.starter", title: "Things" });
	assert.deepEqual((await person.call("window_get", { id: w.id })).state, { title: "A list", items: [] });
	// its actions are what an agent uses it by
	const actions = await scout.call("app_actions", { app: "you.starter" });
	assert.deepEqual(Object.keys(actions.actions).sort(), ["add", "rename"]);
	// (a new file is a draft until it is first changed, and then has a place of its own: its window says where)
	const file = async () => (await person.mirror()).desktop.windows.find((x) => x.id === w.id).file;
	const added = await person.call("app_call", { app: "you.starter", file: await file(), action: "add", input: { text: "Book the tram" } });
	assert.equal(added.error, undefined, JSON.stringify(added));
	const renamed = await person.call("app_call", { app: "you.starter", file: await file(), action: "rename", input: { title: "Lisbon" } });
	assert.equal(renamed.error, undefined, JSON.stringify(renamed));
	assert.deepEqual((await person.call("window_get", { id: w.id })).state, { title: "Lisbon", items: [{ text: "Book the tram", done: false }] });
	// the file on disk is the state
	const onDisk = JSON.parse(fs.readFileSync(path.join(core.root, "ana", (await file()).replace(/^\/Users\/ana\//, "")), "utf8"));
	assert.equal(onDisk.title, "Lisbon");
	// and a state that does not fit its schema is refused
	const bad = await person.call("window_change", { id: w.id, ops: [{ op: "add", path: "/items/-", value: { words: "no" } }] });
	assert.equal(bad.error?.code, "invalid_state");
});
