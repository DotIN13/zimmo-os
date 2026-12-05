// Apps in sync (spec §8.5): the apps a person or their agents made travel between the person's
// machines a version at a time. One Core is the cloud; the others are one person's machines.
// Rounds are run by hand (ZIMMO_SYNC_MANUAL) so that versions can be made apart.
//
// What is judged from outside: an app installed on one machine is installed on the other, the
// same version, and opens its files there; what it was built with stays behind; a new version
// follows and the earlier one stays in the app's history; of two versions made apart one stands
// everywhere; what an app may reach is each machine's own to say; an app deleted goes to the
// other machine's Trash; nobody else can fetch an app's bytes, and the cloud takes no version
// that climbs out of its folder. The reference build has no cloud; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Core, Person, signedIn, writeApp } from "../lib/world.mjs";
import { Browser } from "../lib/cloud.mjs";

let cloud, mac, linux, ana, tux, has;
const made = [];
const without = (t) => !has && (t.skip("this Core has no Zimmo Cloud"), true);
const EMAIL = "ana@example.com";
const PASS = "open sesame, slowly";

const now = async (...people) => {
	for (const p of people) {
		const out = await p.cloud({ do: "sync" });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		assert.equal(out.body.sync.last?.error, undefined, out.body.sync.last?.error);
	}
};
const settle = async (...people) => {
	await now(...people);
	await now(...people);
};
const syncOf = async (person) => (await person.cloud()).body.sync;
const appOf = async (person, id) => (await person.call("app_list", {})).apps.find((a) => a.id === id);
const versions = async (person, id) => (await person.call("app_rollback", { app: id, list: true })).versions.map((v) => v.commit);
/** Every file under an app's folder on a machine's disk, as "place" strings. */
function onDisk(core, folder) {
	const root = path.join(core.root, core.home.split("/").pop(), "Apps", folder);
	const walk = (dir, at) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), `${at}${e.name}/`) : [`${at}${e.name}`]));
	return fs.existsSync(root) ? walk(root, "").sort() : null;
}

const fitness = (more = {}, page = "<h1>Fitness</h1><button>Add</button><script>zimmo.expose({})</script>") => ({
	"manifest.json": JSON.stringify({ id: "you.fitness", name: "Fitness", opens: [{ ext: ".fitness", role: "edit" }], creates: { ext: ".fitness", state: { rows: [] } }, schema: "schema.json", actions: "actions.json", entry: "index.html", file: { codec: "json" }, capabilities: [], ...more }),
	"schema.json": JSON.stringify({ type: "object", required: ["rows"], properties: { rows: { type: "array", items: { type: "object", required: ["what", "km"], properties: { what: { type: "string" }, km: { type: "number" } } } } } }),
	"actions.json": JSON.stringify({ add_row: { description: "Add a workout.", input: { type: "object", properties: { what: { type: "string" }, km: { type: "number" } }, required: ["what", "km"] }, ops: [{ op: "add", path: "/rows/-", value: { what: { $input: "what" }, km: { $input: "km" } } }] } }),
	"index.html": page,
	"lib/draw.js": "export const draw = () => 1;\n",
});

async function machine(name, env = {}) {
	const core = await Core.start({ env: { ZIMMO_SYNC_MANUAL: "1", ...env } });
	made.push(core);
	const person = new Person(core, { device: "desktop" });
	const out = await person.setup({ name, email: EMAIL, password: PASS, cloud: cloud.url });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.equal((await person.cloud()).body.state, "registered");
	return [core, person];
}
const keys = new Map();
async function keyFor(email, password = PASS) {
	if (!keys.has(email)) {
		const out = await new Browser(cloud).login(email, password, { install: "The suite" });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		keys.set(email, out.body.install.token);
	}
	return keys.get(email);
}
const home = (key, door, init = {}) => fetch(`${cloud.url}/cloud/api/home/${door}`, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}) } });
const post = async (key, door, body) => {
	const res = await home(key, door, { method: "POST", body: JSON.stringify(body) });
	return { status: res.status, ...(await res.json()) };
};

before(async () => {
	cloud = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4649" } });
	made.push(cloud);
	has = ((await (await fetch(`${cloud.url}/api/boot`)).json()).core?.features ?? []).includes("cloud");
	if (!has) return;
	[mac, ana] = await machine("Ana Reis");
	[linux, tux] = await machine("Tux");
});
after(async () => {
	for (const core of made) await core?.destroy();
});

test("an app made on one machine is installed on the other, the same version, and opens its files there", async (t) => {
	if (without(t)) return;
	assert.deepEqual((await syncOf(ana)).folders, ["Desktop", "Documents", "Pictures", "Apps"]);
	writeApp(mac, "~/Drafts/fitness.app", fitness());
	const installed = await ana.call("app_write", { folder: "~/Drafts/fitness.app" });
	assert.equal(installed.app, "you.fitness");
	// a file of the app, made where the app is
	const w = await ana.call("window_create", { app: "you.fitness", title: "Log", state: { rows: [] } });
	assert.equal((await ana.call("window_arrange", { id: w.id, path: "~/Documents/Log.fitness" })).error, undefined);
	await ana.call("window_close", { id: w.id });
	await ana.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Log.fitness", input: { what: "Walk", km: 2 } });
	await settle(ana, tux);
	const there = await appOf(tux, "you.fitness");
	assert.equal(there?.commit, installed.commit, "the same version, by the same fingerprint");
	assert.equal(there.folder, `${linux.home}/Apps/fitness.app`);
	assert.deepEqual(onDisk(linux, "fitness.app"), ["actions.json", "index.html", "lib/draw.js", "manifest.json", "schema.json"]);
	assert.equal((await syncOf(tux)).apps, 1);
	// its file opens in it there: the app's own action runs on the other machine
	const more = await tux.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Log.fitness", input: { what: "Swim", km: 1 } });
	assert.equal(more.error, undefined, JSON.stringify(more.error));
	await settle(tux, ana);
	assert.deepEqual(JSON.parse((await ana.call("file_read", { path: "~/Documents/Log.fitness" })).content).rows.map((r) => r.what), ["Walk", "Swim"]);
	// in step, a round says nothing about the app
	const before = (await (await home(await keyFor(EMAIL), "changes?since=0")).json()).seq;
	await settle(ana, tux);
	assert.equal((await (await home(await keyFor(EMAIL), "changes?since=0")).json()).seq, before);
});

test("what an app was built with stays behind: packages folders, hidden files, and what its .gitignore and its manifest name", async (t) => {
	if (without(t)) return;
	writeApp(mac, "~/Drafts/built.app", {
		"manifest.json": JSON.stringify({ id: "you.built", name: "Built", entry: "index.html", capabilities: [], sync: { leave: ["cache/"] } }),
		"index.html": "<h1>Built</h1><button>Go</button><script>zimmo.expose({})</script>",
		"dist/app.js": "1",
		"src/app.ts": "let x: number = 1",
		"node_modules/left-pad/index.js": "module.exports = 1",
		"venv/bin/python": "#!",
		"cache/big.bin": "0".repeat(5000),
		".env": "TOKEN=not-for-anyone",
		".gitignore": "/src/\n*.map\n",
		"dist/app.js.map": "{}",
	});
	const out = await ana.call("app_write", { folder: "~/Drafts/built.app" });
	assert.equal(out.app, "you.built");
	const said = out.warnings.filter((w) => /was left out/.test(w)).map((w) => w.split(" was left out")[0]).sort();
	assert.deepEqual(said, ["cache", "dist/app.js.map", "node_modules", "src", "venv"], "install says what it left");
	assert.deepEqual(onDisk(mac, "built.app"), ["dist/app.js", "index.html", "manifest.json"], "and installs only the version");
	await settle(ana, tux);
	assert.deepEqual(onDisk(linux, "built.app"), ["dist/app.js", "index.html", "manifest.json"]);
	assert.equal((await appOf(tux, "you.built")).commit, out.commit);
	// nothing of what stayed behind is on the cloud's disk
	const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name)).includes("not-for-anyone") || fs.readFileSync(path.join(dir, e.name)).includes("left-pad")));
	assert.equal(walk(cloud.root), false);
});

test("a new version follows, and the earlier one stays in the app's history on both machines", async (t) => {
	if (without(t)) return;
	const first = (await appOf(ana, "you.fitness")).commit;
	writeApp(mac, "~/Drafts/fitness.app", fitness({}, "<h1>Fitness 2</h1><button>Add</button><script>zimmo.expose({})</script>"));
	const second = (await ana.call("app_write", { folder: "~/Drafts/fitness.app" })).commit;
	assert.notEqual(second, first);
	// only what changed travels: the cloud is asked to take two files' bytes, not five
	const key = await keyFor(EMAIL);
	const have = async (text) => (await (await home(key, `blob?hash=${crypto.createHash("sha256").update(text).digest("hex")}&have=1`)).json()).have;
	assert.equal(await have("<h1>Fitness 2</h1><button>Add</button><script>zimmo.expose({})</script>"), false);
	assert.equal(await have("export const draw = () => 1;\n"), true);
	await settle(ana, tux);
	assert.equal((await appOf(tux, "you.fitness")).commit, second);
	assert.deepEqual(await versions(tux, "you.fitness"), [first, second]);
	assert.match(fs.readFileSync(path.join(linux.root, "tux/Apps/fitness.app/index.html"), "utf8"), /Fitness 2/);
	// going back on one machine is a version too: it stands on the other
	const back = await tux.call("app_rollback", { app: "you.fitness" });
	assert.equal(back.commit, first);
	await settle(tux, ana);
	assert.equal((await appOf(ana, "you.fitness")).commit, first);
	assert.match(fs.readFileSync(path.join(mac.root, "ana-reis/Apps/fitness.app/index.html"), "utf8"), /<h1>Fitness<\/h1>/);
});

test("of two versions made apart, the one that reaches the cloud last stands everywhere; the other is in its machine's history", async (t) => {
	if (without(t)) return;
	writeApp(mac, "~/Drafts/fitness.app", fitness({}, "<h1>Mac's</h1><button>Add</button><script>zimmo.expose({})</script>"));
	writeApp(linux, "~/Drafts/fitness.app", fitness({}, "<h1>Linux's</h1><button>Add</button><script>zimmo.expose({})</script>"));
	const hers = (await ana.call("app_write", { folder: "~/Drafts/fitness.app" })).commit;
	const his = (await tux.call("app_write", { folder: "~/Drafts/fitness.app" })).commit;
	assert.notEqual(hers, his);
	await now(ana);
	await now(tux);
	await settle(ana, tux);
	assert.equal((await appOf(ana, "you.fitness")).commit, his);
	assert.equal((await appOf(tux, "you.fitness")).commit, his);
	assert.ok((await versions(ana, "you.fitness")).includes(hers), "her version is still in her machine's history");
});

test("what an app may reach is each machine's own to say: a version that asks for more is asked about here", async (t) => {
	if (without(t)) return;
	writeApp(mac, "~/Drafts/tram.app", {
		"manifest.json": JSON.stringify({ id: "you.tram", name: "Tram", entry: "index.html", capabilities: ["net:tram.example.com"] }),
		"index.html": "<h1>Tram</h1><button>Go</button><script>zimmo.expose({})</script>",
	});
	assert.deepEqual((await ana.call("app_write", { folder: "~/Drafts/tram.app" })).warnings.filter((w) => /Capability/.test(w)), []);
	assert.deepEqual((await appOf(ana, "you.tram")).capabilities, ["net:tram.example.com"]);
	await settle(ana, tux);
	const there = await appOf(tux, "you.tram");
	assert.deepEqual(there.capabilities, [], "it arrived, and holds nothing here yet");
	const asked = (await tux.call("notify_list", {})).notifications.filter((n) => /Tram came from another of your machines/.test(n.title));
	assert.equal(asked.length, 1, "and the person is asked, once");
	assert.match(asked[0].body, /net:tram\.example\.com/);
	// rounds go by: no second ask, and nothing travels for it
	await settle(tux, ana);
	assert.equal((await tux.call("notify_list", {})).notifications.filter((n) => /Tram came/.test(n.title)).length, 1);
	await tux.call("notify_answer", { id: asked[0].id, action: "yes" });
	assert.deepEqual((await appOf(tux, "you.tram")).capabilities, ["net:tram.example.com"]);
	assert.equal((await appOf(tux, "you.tram")).commit, there.commit, "allowing it here changes nothing of the version");
	// a later version that asks for the same is not asked about again
	writeApp(mac, "~/Drafts/tram.app", { "index.html": "<h1>Tram 2</h1><button>Go</button><script>zimmo.expose({})</script>" });
	await ana.call("app_write", { folder: "~/Drafts/tram.app" });
	await settle(ana, tux);
	assert.deepEqual((await appOf(tux, "you.tram")).capabilities, ["net:tram.example.com"]);
	assert.equal((await tux.call("notify_list", {})).notifications.filter((n) => /Tram came/.test(n.title)).length, 1);
	// one that asks for more is: until the person says so it holds what it held
	writeApp(mac, "~/Drafts/tram.app", { "manifest.json": JSON.stringify({ id: "you.tram", name: "Tram", entry: "index.html", capabilities: ["net:tram.example.com", "net:maps.example.com"] }) });
	await ana.call("app_write", { folder: "~/Drafts/tram.app" });
	await settle(ana, tux);
	assert.deepEqual((await appOf(tux, "you.tram")).capabilities, ["net:tram.example.com"]);
	const again = (await tux.call("notify_list", {})).notifications.filter((n) => /Tram came/.test(n.title) && !n.answer);
	assert.equal(again.length, 1);
	assert.match(again[0].body, /net:maps\.example\.com/);
	assert.doesNotMatch(again[0].body, /net:tram\.example\.com/);
});

test("an agent's app travels too, and is still an agent's app where it arrives", async (t) => {
	if (without(t)) return;
	const scout = await signedIn(mac, ana, "Scout", { made: ["net:*"] });
	writeApp(mac, "~/Agents/scout/weather.app", {
		"manifest.json": JSON.stringify({ id: "github.com/scout/weather", name: "Weather", entry: "index.html", capabilities: [] }),
		"index.html": "<h1>Weather</h1><button>Go</button><script>zimmo.expose({})</script>",
	});
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout/weather.app" })).app, "github.com/scout/weather");
	await settle(ana, tux);
	const there = await appOf(tux, "github.com/scout/weather");
	assert.equal(there?.author, "scout");
	assert.equal(there.folder, `${linux.home}/Apps/weather.app`);
});

test("an app put in the Trash goes to the other machine's Trash; put back, it is on both again", async (t) => {
	if (without(t)) return;
	assert.equal((await ana.call("file_delete", { path: "~/Apps/built.app" })).error, undefined);
	assert.equal(await appOf(ana, "you.built"), undefined, "trashed, it is no longer an installed app");
	await settle(ana, tux);
	assert.equal(await appOf(tux, "you.built"), undefined);
	assert.equal(onDisk(linux, "built.app"), null);
	const trashed = (await tux.call("file_list", { path: "~/Trash" })).items.find((i) => i.name.startsWith("built"));
	assert.ok(trashed, "in the Trash, to be put back");
	assert.equal((await tux.call("file_putback", { path: trashed.path })).error, undefined);
	assert.ok(await appOf(tux, "you.built"), "put back, it is installed again");
	await settle(tux, ana);
	assert.deepEqual(onDisk(mac, "built.app"), ["dist/app.js", "index.html", "manifest.json"]);
});

test("apps switched off on a machine: nothing arrives and nothing leaves, and what is there stays", async (t) => {
	if (without(t)) return;
	const off = await tux.cloud({ do: "folders", folders: ["Desktop", "Documents", "Pictures"] });
	assert.deepEqual(off.body.sync.folders, ["Desktop", "Documents", "Pictures"]);
	writeApp(mac, "~/Drafts/late.app", { "manifest.json": JSON.stringify({ id: "you.late", name: "Late", entry: "index.html", capabilities: [] }), "index.html": "<h1>Late</h1><button>Go</button><script>zimmo.expose({})</script>" });
	await ana.call("app_write", { folder: "~/Drafts/late.app" });
	await settle(ana, tux);
	assert.equal(await appOf(tux, "you.late"), undefined);
	assert.ok(await appOf(tux, "you.fitness"), "the apps that were here stay");
	await tux.cloud({ do: "folders", folders: ["Desktop", "Documents", "Pictures", "Apps"] });
	await settle(tux, ana);
	assert.ok(await appOf(tux, "you.late"), "switched on, it comes whole");
});

test("an app's bytes are its account's alone, and the cloud takes no version that is not one", async (t) => {
	if (without(t)) return;
	const mine = await keyFor(EMAIL);
	const app = (await (await home(mine, "changes?since=0")).json()).entries.find((e) => e.kind === "app" && e.id === "you.fitness");
	assert.ok(app.files.every((f) => /^[0-9a-f]{64}$/.test(f.hash)));
	const page = app.files.find((f) => f.path === "index.html");
	assert.equal((await home(mine, `blob?hash=${page.hash}`)).status, 200);
	await new Browser(cloud).register("mallory@example.com", "mallory's pass phrase");
	const theirs = await keyFor("mallory@example.com", "mallory's pass phrase");
	assert.equal((await home(theirs, `blob?hash=${page.hash}`)).status, 404, "another account is not handed them");
	assert.deepEqual((await (await home(theirs, "changes?since=0")).json()).entries, []);
	assert.equal((await post(theirs, "app-delete", { id: "you.fitness" })).status, 404);
	// what is not a version is refused: a place that climbs out, a hidden name, no manifest, bytes
	// the cloud does not have, a reserved id
	const good = { id: "you.x", commit: "0123abc", name: "X", folder: "x.app", files: [{ path: "manifest.json", hash: page.hash }] };
	for (const [why, bad] of [
		["climbs out", { ...good, files: [...good.files, { path: "../../etc/passwd", hash: page.hash }] }],
		["absolute", { ...good, files: [...good.files, { path: "/etc/passwd", hash: page.hash }] }],
		["hidden", { ...good, files: [...good.files, { path: ".git/config", hash: page.hash }] }],
		["no manifest", { ...good, files: [{ path: "index.html", hash: page.hash }] }],
		["folder", { ...good, folder: "../x.app" }],
		["reserved", { ...good, id: "zimmo.notes" }],
		["commit", { ...good, commit: "HEAD" }],
		["twice", { ...good, files: [...good.files, { path: "Manifest.json", hash: page.hash }] }],
	]) {
		assert.equal((await post(mine, "app", bad)).status, 400, why);
	}
	const lacking = await post(mine, "app", { ...good, files: [{ path: "manifest.json", hash: "0".repeat(64) }] });
	assert.deepEqual([lacking.status, lacking.error.missing], [400, ["0".repeat(64)]]);
	// and the same version named again says nothing new
	const seq = (await (await home(mine, "changes?since=0")).json()).seq;
	assert.equal((await post(mine, "app", { id: app.id, commit: app.commit, name: app.name, folder: app.folder, own: app.own, files: app.files })).status, 200);
	assert.equal((await (await home(mine, "changes?since=0")).json()).seq, seq);
});

test("a version the cloud names falsely is not installed: the app here stays as it was, and it is said", async (t) => {
	if (without(t)) return;
	// the cloud's own record is made to name other bytes for the app's page (as a cloud gone wrong would)
	const key = await keyFor(EMAIL);
	const blob = async (text) => {
		const hash = crypto.createHash("sha256").update(text).digest("hex");
		assert.equal((await home(key, `blob?hash=${hash}`, { method: "POST", body: Buffer.from(text) })).status, 200);
		return hash;
	};
	// a manifest that says it is another app than the one the cloud names
	const lie = await blob(JSON.stringify({ id: "you.other", name: "Other", entry: "index.html", capabilities: [] }));
	const page = await blob("<h1>Not Late</h1>");
	const was = (await appOf(tux, "you.late")).commit;
	assert.equal((await post(key, "app", { id: "you.late", commit: "abcdef0", name: "Late", folder: "late.app", own: true, files: [{ path: "manifest.json", hash: lie }, { path: "index.html", hash: page }] })).status, 200);
	await now(tux);
	assert.equal((await appOf(tux, "you.late")).commit, was);
	assert.match(fs.readFileSync(path.join(linux.root, "tux/Apps/late.app/index.html"), "utf8"), /<h1>Late<\/h1>/);
	const left = (await syncOf(tux)).left.find((l) => l.path === "Apps/late.app");
	assert.match(left?.why ?? "", /not the one the cloud named/);
});
