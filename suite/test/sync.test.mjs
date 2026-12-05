// Sync (spec §8.5): the folders a person chose, kept in step between their ZimmoOS installs
// through their account's home on Zimmo Cloud. One Core is the cloud, the others are one person's
// machines (their local names differ, so nothing may rest on the home folder's name). Rounds are
// run by hand (ZIMMO_SYNC_MANUAL) so that two machines can change the same thing apart; the last
// test lets them run by themselves.
//
// What is judged from outside: what one machine does shows on the other; changes made apart come
// together; a deletion is said and never guessed; names are settled by the cloud; nothing is
// lost when the cloud is away, full, or put back from a backup; one account cannot read
// another's. The reference build has no sync; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Core, Person, writeApp, until } from "../lib/world.mjs";
import { Browser, derive } from "../lib/cloud.mjs";

let cloud, mac, linux, ana, tux, has;
const made = [];
const without = (t) => !has && (t.skip("this Core has no Zimmo Cloud"), true);
const EMAIL = "ana@example.com";
const PASS = "open sesame, slowly";
const MANUAL = { ZIMMO_SYNC_MANUAL: "1" };

const now = async (...people) => {
	for (const p of people) {
		const out = await p.cloud({ do: "sync" });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		assert.equal(out.body.sync.last?.error, undefined, out.body.sync.last?.error);
	}
};
/** Everyone has read what everyone wrote: two passes over the machines. */
const settle = async (...people) => {
	await now(...people);
	await now(...people);
};
const read = async (person, file) => (await person.call("file_read", { path: file })).content;
const names = async (person, dir) => ((await person.call("file_list", { path: dir })).items ?? []).map((i) => i.name).sort();
const syncOf = async (person) => (await person.cloud()).body.sync;

const fitness = {
	"manifest.json": JSON.stringify({ id: "you.fitness", name: "Fitness", opens: [{ ext: ".fitness", role: "edit" }], creates: { ext: ".fitness", state: { rows: [] } }, schema: "schema.json", actions: "actions.json", entry: "index.html", file: { codec: "json" }, capabilities: [] }),
	"schema.json": JSON.stringify({ type: "object", required: ["rows"], properties: { rows: { type: "array", items: { type: "object", required: ["what", "km"], properties: { what: { type: "string" }, km: { type: "number" } } } } } }),
	"actions.json": JSON.stringify({ add_row: { description: "Add a workout.", input: { type: "object", properties: { what: { type: "string" }, km: { type: "number" } }, required: ["what", "km"] }, ops: [{ op: "add", path: "/rows/-", value: { what: { $input: "what" }, km: { $input: "km" } } }] } }),
	"index.html": "<h1>Fitness</h1><script>zimmo.expose({})</script>",
};

async function machine(name, env = {}, cloudUrl = cloud.url, email = EMAIL, withApp = true) {
	const core = await Core.start({ env: { ...MANUAL, ...env } });
	made.push(core);
	const person = new Person(core, { device: "desktop" });
	const out = await person.setup({ name, email, password: PASS, cloud: cloudUrl });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.equal((await person.cloud()).body.state, "registered");
	if (withApp) {
		writeApp(core, "~/Apps/fitness.app", fitness);
		assert.equal((await person.call("app_write", { folder: "~/Apps/fitness.app" })).app, "you.fitness");
	}
	return [core, person];
}
/** A key of the test's own for an account, to ask the home's doors directly. */
async function keyFor(email, password, name = "The suite") {
	const out = await new Browser(cloud).login(email, password, { install: name });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	return out.body.install.token;
}
const home = (key, door, init = {}) => fetch(`${cloud.url}/cloud/api/home/${door}`, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.body ? { "content-type": "application/json" } : {}) } });
/** Where the cloud keeps an account's home, on its own disk. */
const homeOnCloud = (uid) => path.join(cloud.root, fs.readdirSync(cloud.root).find((n) => !n.startsWith(".")), "Homes", uid);

before(async () => {
	cloud = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4643" } });
	made.push(cloud);
	has = ((await (await fetch(`${cloud.url}/api/boot`)).json()).core?.features ?? []).includes("cloud");
	if (!has) return;
	[mac, ana] = await machine("Ana Reis");
	[linux, tux] = await machine("Tux");
});
after(async () => {
	for (const core of made) await core?.destroy();
});

test("a file made on one machine is on the other, under its own home; the cloud keeps it as a file too", async (t) => {
	if (without(t)) return;
	assert.deepEqual((await syncOf(ana)).folders, ["Desktop", "Documents", "Pictures", "Apps"]);
	await ana.call("file_write", { path: "~/Documents/Notes.md", content: "# Notes\n\nSaw a blue heron at the weir.\n" });
	// a file of an app: made as a window makes one, then put where it belongs
	const w = await ana.call("window_create", { app: "you.fitness", title: "Log", state: { rows: [] } });
	assert.equal(w.error, undefined, JSON.stringify(w.error));
	assert.equal((await ana.call("window_arrange", { id: w.id, path: "~/Documents/Training/Log.fitness" })).error, undefined);
	await ana.call("window_close", { id: w.id });
	const walked = await ana.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Training/Log.fitness", input: { what: "Walk", km: 2 } });
	assert.equal(walked.error, undefined, JSON.stringify(walked.error));
	await settle(ana, tux);
	assert.deepEqual([mac.home, linux.home], ["/Users/ana-reis", "/Users/tux"]);
	assert.equal(await read(tux, "~/Documents/Notes.md"), "# Notes\n\nSaw a blue heron at the weir.\n");
	assert.deepEqual(JSON.parse(await read(tux, "~/Documents/Training/Log.fitness")), { rows: [{ what: "Walk", km: 2 }] });
	assert.equal((await syncOf(tux)).files, 2);
	// the cloud's own copy: a real file in the account's home, as Decks Studio keeps a canvas
	const uid = (await ana.cloud()).body.user.id;
	assert.equal(fs.readFileSync(path.join(homeOnCloud(uid), "Documents/Notes.md"), "utf8"), "# Notes\n\nSaw a blue heron at the weir.\n");
});

test("changes made apart come together, and a round with nothing to say says nothing", async (t) => {
	if (without(t)) return;
	// each adds a row without hearing of the other's
	await ana.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Training/Log.fitness", input: { what: "Run", km: 5 } });
	await tux.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Training/Log.fitness", input: { what: "Swim", km: 1 } });
	await settle(ana, tux);
	const [a, b] = [JSON.parse(await read(ana, "~/Documents/Training/Log.fitness")), JSON.parse(await read(tux, "~/Documents/Training/Log.fitness"))];
	assert.deepEqual(a, b, "both machines hold the same log");
	assert.deepEqual(a.rows.map((r) => r.what).sort(), ["Run", "Swim", "Walk"], "and both rows stayed");
	await tux.call("file_write", { path: "~/Documents/Notes.md", content: "# Notes\n\nSaw a blue heron at the weir.\n\nAnd a grebe.\n" });
	await settle(tux, ana);
	assert.match(await read(ana, "~/Documents/Notes.md"), /And a grebe\./);
	// nothing changed: the home's number stands still however often the machines ask
	const key = await keyFor(EMAIL, PASS);
	const seq = async () => (await (await home(key, "changes?since=0")).json()).seq;
	const before = await seq();
	await settle(ana, tux);
	await settle(tux, ana);
	assert.equal(await seq(), before, "no machine sent what the cloud already had");
});

test("a picture's bytes travel beside its file", async (t) => {
	if (without(t)) return;
	const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex"), Buffer.from("zimmo-sync-picture-7731"), Buffer.alloc(300, 7)]);
	assert.equal((await ana.upload("~/Pictures", "Heron.png", png)).status, 200);
	await settle(ana, tux);
	assert.ok(Buffer.from(await (await tux.file("~/Pictures/Heron.png")).arrayBuffer()).equals(png), "the same bytes on the other machine");
});

test("a move follows, and a deletion puts the file in the other machine's Trash and in the cloud's", async (t) => {
	if (without(t)) return;
	await ana.call("file_move", { from: "~/Documents/Notes.md", to: "~/Documents/Field notes.md" });
	await settle(ana, tux);
	assert.deepEqual(await names(tux, "~/Documents"), ["Field notes.md", "Training"]);
	assert.match(await read(tux, "~/Documents/Field notes.md"), /grebe/);
	await tux.call("file_delete", { path: "~/Documents/Field notes.md" });
	await settle(tux, ana);
	assert.deepEqual(await names(ana, "~/Documents"), ["Training"]);
	assert.ok((await names(ana, "~/Trash")).some((n) => n.startsWith("Field notes")), "it can be put back");
	const uid = (await ana.cloud()).body.user.id;
	assert.equal(fs.existsSync(path.join(homeOnCloud(uid), "Documents/Field notes.md")), false, "gone from the cloud's home");
	// put back on the machine that has it in its Trash, it is a file again, everywhere
	const trashed = (await names(ana, "~/Trash")).find((n) => n.startsWith("Field notes"));
	const back = await ana.call("file_putback", { path: `~/Trash/${trashed}` });
	assert.equal(back.error, undefined, JSON.stringify(back.error));
	await settle(ana, tux);
	assert.match(await read(tux, "~/Documents/Field notes.md"), /grebe/);
});

test("a deletion is said, never guessed: a file removed by another program is left out, and deleted nowhere", async (t) => {
	if (without(t)) return;
	await ana.call("file_write", { path: "~/Documents/Kept.md", content: "must not be lost\n" });
	await settle(ana, tux);
	// removed behind ZimmoOS's back, as a shell command would
	fs.rmSync(path.join(linux.root, "tux/Documents/Kept.md"));
	await settle(tux, ana);
	assert.equal(await read(ana, "~/Documents/Kept.md"), "must not be lost\n", "the other machine still has it");
	const uid = (await ana.cloud()).body.user.id;
	assert.equal(fs.existsSync(path.join(homeOnCloud(uid), "Documents/Kept.md")), true, "and so does the cloud");
	const left = (await syncOf(tux)).left;
	assert.deepEqual(left.map((l) => l.path), ["Documents/Kept.md"]);
	assert.match(left[0].why, /not deleted through ZimmoOS/);
	// it is not brought back behind the person's back either, however the file changes elsewhere
	await ana.call("file_write", { path: "~/Documents/Kept.md", content: "must not be lost\n\nchanged since\n" });
	await settle(ana, tux);
	assert.equal(fs.existsSync(path.join(linux.root, "tux/Documents/Kept.md")), false);
});

test("two files given the same name apart are both kept, under the same names everywhere", async (t) => {
	if (without(t)) return;
	await ana.call("file_write", { path: "~/Documents/Same.md", content: "written on the Mac\n" });
	await tux.call("file_write", { path: "~/Documents/Same.md", content: "written on the Linux box\n" });
	await settle(ana, tux);
	await settle(ana, tux);
	const both = async (p) => [await read(p, "~/Documents/Same.md"), await read(p, "~/Documents/Same 2.md")];
	assert.deepEqual(await both(ana), ["written on the Mac\n", "written on the Linux box\n"], "the first to arrive kept the name");
	assert.deepEqual(await both(tux), await both(ana), "the same words under the same names on both");
	const uid = (await ana.cloud()).body.user.id;
	assert.equal(fs.readFileSync(path.join(homeOnCloud(uid), "Documents/Same 2.md"), "utf8"), "written on the Linux box\n");
});

test("a file changed here and deleted there is not lost: it stays, as a file of its own", async (t) => {
	if (without(t)) return;
	await ana.call("file_write", { path: "~/Documents/Draft.md", content: "first\n" });
	await settle(ana, tux);
	await ana.call("file_delete", { path: "~/Documents/Draft.md" });
	await now(ana);
	// the other machine has not heard, and goes on writing
	await tux.call("file_write", { path: "~/Documents/Draft.md", content: "first\n\nand a second line written meanwhile\n" });
	await settle(tux, ana);
	await settle(tux, ana);
	assert.match(await read(tux, "~/Documents/Draft.md"), /second line written meanwhile/, "the machine that changed it kept it");
	assert.match(await read(ana, "~/Documents/Draft.md"), /second line written meanwhile/, "and it came to the other as a file again");
});

test("with the cloud away work goes on, and is sent when the cloud is back", async (t) => {
	if (without(t)) return;
	await cloud.stop();
	await ana.call("file_write", { path: "~/Desktop/Offline.md", content: "written with no cloud\n" });
	const out = await ana.cloud({ do: "sync" });
	assert.equal(out.body.sync.last.code, "offline");
	assert.equal(await read(ana, "~/Desktop/Offline.md"), "written with no cloud\n");
	await cloud.restart();
	await settle(ana, tux);
	assert.equal(await read(tux, "~/Desktop/Offline.md"), "written with no cloud\n");
});

test("a cloud put back from a backup is not taken as news: what the machines have goes up again, and nothing is deleted", async (t) => {
	if (without(t)) return;
	// the backup: the cloud's store as it is now
	await cloud.stop();
	const backup = `${cloud.root}.backup`;
	fs.cpSync(cloud.root, backup, { recursive: true });
	cloud.extra.push(backup);
	await cloud.restart();
	// after the backup: a file made, one deleted, one changed
	await ana.call("file_write", { path: "~/Documents/After the backup.md", content: "made after\n" });
	await ana.call("file_delete", { path: "~/Desktop/Offline.md" });
	await tux.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Training/Log.fitness", input: { what: "Row", km: 3 } });
	await settle(ana, tux);
	const [before, beforeThere] = [await names(ana, "~/Documents"), await names(tux, "~/Documents")];
	// the cloud loses its disk and comes back as it was at the backup
	await cloud.stop();
	fs.rmSync(cloud.root, { recursive: true, force: true });
	fs.cpSync(backup, cloud.root, { recursive: true });
	await cloud.restart();
	await settle(ana, tux);
	await settle(ana, tux);
	assert.deepEqual(await names(ana, "~/Documents"), before, "nothing was deleted on a machine for it");
	assert.deepEqual(await names(tux, "~/Documents"), beforeThere, "nor brought back that was left out there");
	assert.match(mac.output(), /the home is read again from the start/, "the machine saw that the cloud had gone back");
	const uid = (await ana.cloud()).body.user.id;
	assert.equal(fs.readFileSync(path.join(homeOnCloud(uid), "Documents/After the backup.md"), "utf8"), "made after\n", "what was made after the backup is on the cloud again");
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homeOnCloud(uid), "Documents/Training/Log.fitness"), "utf8")).rows.map((r) => r.what).sort(), ["Row", "Run", "Swim", "Walk"], "and so is what was changed after it");
	assert.equal((await syncOf(ana)).last.error, undefined);
});

test("a folder switched off on one machine is left alone there, and comes whole when switched on", async (t) => {
	if (without(t)) return;
	const off = await tux.cloud({ do: "folders", folders: ["Desktop", "Documents"] });
	assert.deepEqual(off.body.sync.folders, ["Desktop", "Documents"]);
	const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex"), Buffer.alloc(200, 9)]);
	await ana.upload("~/Pictures", "Later.png", png);
	await settle(ana, tux);
	assert.deepEqual(await names(tux, "~/Pictures"), ["Heron.png"], "nothing new arrives in a folder that does not sync here");
	await settle(tux, ana);
	assert.deepEqual(await names(ana, "~/Pictures"), ["Heron.png", "Later.png"], "and what is there is not taken for deleted");
	assert.equal((await tux.cloud({ do: "folders", folders: ["Nowhere"] })).body.error.code, "invalid_state");
	await tux.cloud({ do: "folders", folders: ["Desktop", "Documents", "Pictures", "Apps"] });
	await settle(tux, ana);
	assert.deepEqual(await names(tux, "~/Pictures"), ["Heron.png", "Later.png"]);
});

test("a file of an app a machine does not have is kept whole there, also across a restart", async (t) => {
	if (without(t)) return;
	const [third, cyd] = await machine("Cyd", {}, cloud.url, EMAIL, false);
	// (apps sync too, suite/test/appsync.test.mjs: switched off here, this machine stays without the app)
	await cyd.cloud({ do: "folders", folders: ["Desktop", "Documents", "Pictures"] });
	await settle(cyd, ana);
	const log = () => JSON.parse(fs.readFileSync(path.join(third.root, "cyd/Documents/Training/Log.fitness"), "utf8"));
	assert.deepEqual(log().rows.map((r) => r.what).sort(), ["Row", "Run", "Swim", "Walk"], "the file is written as its app writes it, with no app here to say how");
	await third.restart();
	assert.equal((await cyd.keys({ do: "open", password: PASS })).status, 200);
	await ana.call("app_call", { app: "you.fitness", action: "add_row", file: "~/Documents/Training/Log.fitness", input: { what: "Hike", km: 9 } });
	await settle(ana, cyd);
	assert.deepEqual(log().rows.map((r) => r.what).sort(), ["Hike", "Row", "Run", "Swim", "Walk"], "read again after a restart, it is still what it was, and still merges");
	// and nothing this machine did with it turned it into something else on the others
	await settle(cyd, ana, tux);
	assert.deepEqual(JSON.parse(await read(tux, "~/Documents/Training/Log.fitness")).rows.map((r) => r.what).sort(), ["Hike", "Row", "Run", "Swim", "Walk"]);
	await cyd.cloud({ do: "signout" });
});

test("one account's home is not another's to read, and what a ZimmoOS sends is checked", async (t) => {
	if (without(t)) return;
	const mine = await keyFor(EMAIL, PASS);
	const listed = (await (await home(mine, "changes?since=0")).json()).entries.filter((e) => !e.deleted);
	const picture = listed.find((e) => e.path === "Pictures/Heron.png");
	assert.ok(picture?.blob, "a picture's entry names its bytes");
	await new Browser(cloud).register("mallory@example.com", "mallory's pass phrase");
	const theirs = await keyFor("mallory@example.com", "mallory's pass phrase", "Mallory's machine");
	assert.deepEqual((await (await home(theirs, "changes?since=0")).json()).entries, [], "another account sees none of it");
	assert.equal((await home(theirs, `doc?id=${picture.id}`)).status, 404);
	assert.equal((await home(theirs, `blob?hash=${picture.blob}`)).status, 404, "bytes are handed only to the account whose file names them");
	assert.equal((await home(mine, `blob?hash=${picture.blob}`)).status, 200);
	const push = async (key, body) => {
		const res = await home(key, "push", { method: "POST", body: JSON.stringify(body) });
		return { status: res.status, ...(await res.json()) };
	};
	// someone else's file is not theirs to change, move or delete
	assert.equal((await push(theirs, { id: picture.id, update: "AAAA" })).status, 403);
	assert.equal((await home(theirs, "delete", { method: "POST", body: JSON.stringify({ id: picture.id }) })).status, 404);
	// a place outside the folders that sync, or one that climbs out, is refused
	for (const bad of ["Settings/Shell.shell", "Documents/../../etc/passwd", "Documents/.hidden", "/etc/passwd", "Agents/scout/x.md", "Documents"]) {
		const out = await push(mine, { id: "f_0123456789abcdef", path: bad, whole: true, update: "AAAA" });
		assert.equal(out.status, 400, bad);
	}
	assert.equal((await push(mine, { id: "not an id", path: "Documents/a.md", whole: true, update: "AAAA" })).status, 400);
	// no key, no home
	assert.equal((await fetch(`${cloud.url}/cloud/api/home/changes?since=0`)).status, 401);
	assert.equal((await home("zci_" + "0".repeat(48), "changes?since=0")).status, 401);
});

test("a cloud that is full says so: the file is left out and listed, and the rest goes on", async (t) => {
	if (without(t)) return;
	const small = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_CLOUD_QUOTA_MB: "1" } });
	made.push(small);
	const [, bo] = await machine("Bo", {}, small.url, "bo@example.com");
	await bo.upload("~/Pictures", "Big.png", Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(1_400_000, 3)]));
	await bo.call("file_write", { path: "~/Documents/Small.md", content: "fits\n" });
	const out = (await bo.cloud({ do: "sync" })).body.sync;
	assert.equal(out.last.error, undefined, "a full cloud does not stop the round");
	assert.deepEqual(out.left.map((l) => l.path), ["Pictures/Big.png"]);
	assert.match(out.left[0].why, /full/);
	assert.equal(out.files >= 1, true);
	const usage = await (await fetch(`${small.url}/cloud/api/home/usage`, { headers: { authorization: `Bearer ${(await new Browser(small).login("bo@example.com", PASS, { install: "x" })).body.install.token}` } })).json();
	assert.equal(usage.quota, 1_000_000);
	assert.ok(usage.bytes < 1_000_000 && usage.files >= 1);
});

test("signed out, a ZimmoOS stops syncing and keeps its files; signed in again, it goes on without doubling anything", async (t) => {
	if (without(t)) return;
	const before = await names(tux, "~/Documents");
	assert.equal((await tux.cloud({ do: "signout" })).body.state, "signedout");
	await ana.call("file_write", { path: "~/Documents/While signed out.md", content: "made meanwhile\n" });
	await now(ana);
	assert.deepEqual(await names(tux, "~/Documents"), before, "its files are as they were");
	assert.equal((await tux.cloud({ do: "signin", email: EMAIL, password: PASS })).body.state, "registered");
	await settle(tux, ana);
	assert.deepEqual(await names(tux, "~/Documents"), [...before, "While signed out.md"].sort());
	// (Kept.md is the file this machine left out: it is on the other, and still not brought back here)
	assert.deepEqual((await names(ana, "~/Documents")).filter((n) => n !== "Kept.md"), await names(tux, "~/Documents"), "nothing was made twice");
});

test("left to themselves, the machines keep each other in step within a few seconds", async (t) => {
	if (without(t)) return;
	await mac.restart({ env: { ZIMMO_SYNC_MANUAL: null } });
	await linux.restart({ env: { ZIMMO_SYNC_MANUAL: null } });
	await ana.call("file_write", { path: "~/Desktop/By itself.md", content: "nobody pressed anything\n" });
	assert.ok(await until(async () => (await tux.call("file_read", { path: "~/Desktop/By itself.md" })).content === "nobody pressed anything\n", 12_000, 200), "the file arrived on the other machine");
	await tux.call("file_write", { path: "~/Desktop/By itself.md", content: "nobody pressed anything\n\nnor here\n" });
	assert.ok(await until(async () => /nor here/.test((await ana.call("file_read", { path: "~/Desktop/By itself.md" })).content ?? ""), 12_000, 200), "and the change came back");
	await tux.call("file_delete", { path: "~/Desktop/By itself.md" });
	assert.ok(await until(async () => (await ana.call("file_read", { path: "~/Desktop/By itself.md" })).error?.code === "not_found", 12_000, 200), "and so did its deletion");
});

test("deleting the account takes its home from the cloud; each machine keeps its files", async (t) => {
	if (without(t)) return;
	const uid = (await ana.cloud()).body.user.id;
	const dir = homeOnCloud(uid);
	assert.equal(fs.existsSync(dir), true);
	const b = new Browser(cloud);
	await b.login(EMAIL, PASS);
	assert.equal((await b.del("me", { auth: derive(PASS, EMAIL) })).status, 200);
	assert.equal(fs.existsSync(dir), false);
	assert.match(await read(ana, "~/Documents/Training/Log.fitness"), /Walk/);
	assert.equal((await ana.cloud({ do: "check" })).body.state, "signedout");
});
