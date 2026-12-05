// One account (spec §8.5): the account a ZimmoOS makes at first run is the person's Zimmo Cloud
// account. Several Cores stand for a person's machines and one is the cloud.
//
// What is judged from outside: with a cloud in reach first run registers the account, and a second
// machine with the same email and password is one more install of it; with no cloud, or none in
// reach, ZimmoOS works alone and registers when the cloud answers; an email that has an account
// under another password is not merged; a new password is the account's on every side. The
// password never reaches the cloud's disk. The reference build has none of this; every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Core, Person, until } from "../lib/world.mjs";
import { Browser, derive, mails } from "../lib/cloud.mjs";

let cloud, has;
const made = [];
const without = (t) => !has && (t.skip("this Core has no Zimmo Cloud"), true);
const EMAIL = "ana@example.com";
const PASS = "open sesame, slowly";

function onDisk(core, needle) {
	const bytes = Buffer.from(needle, "utf8");
	const walk = (dir) =>
		fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
			const at = path.join(dir, entry.name);
			return entry.isDirectory() ? walk(at) : entry.isFile() && fs.readFileSync(at).includes(bytes);
		});
	return walk(core.root);
}

/** A machine at first run: a Core, and the person who has just made its account. */
async function machine(setup, env = {}) {
	const core = await Core.start({ env: { ZIMMO_CLOUD_RETRY_MS: "300", ...env } });
	made.push(core);
	const person = new Person(core, { device: "desktop" });
	const out = await person.setup(setup);
	assert.equal(out.status, 200, JSON.stringify(out.body));
	return [core, person];
}
const standing = async (person) => (await person.cloud()).body;
const installsOf = async (email, password) => {
	const b = new Browser(cloud);
	assert.equal((await b.login(email, password)).status, 200);
	return (await b.get("installs")).body.installs;
};

before(async () => {
	cloud = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4645" } });
	made.push(cloud);
	has = ((await (await fetch(`${cloud.url}/api/boot`)).json()).core?.features ?? []).includes("cloud");
});
after(async () => {
	for (const core of made) await core?.destroy();
});

let mac, ana, linux, tux;

test("first run says which cloud the account will go to, and registers it there at once", async (t) => {
	if (without(t)) return;
	const core = await Core.start({ env: { ZIMMO_CLOUD: cloud.url } });
	made.push(core);
	const before = await (await fetch(`${core.url}/api/cloud`)).json();
	assert.deepEqual(before, { url: cloud.url, reach: true, name: "Zimmo Cloud", signup: "open" });
	assert.equal((await (await fetch(`${core.url}/api/boot`)).json()).cloud, cloud.url);
	ana = new Person(core, { device: "desktop" });
	mac = core;
	assert.equal((await ana.setup({ name: "Ana Reis", email: EMAIL, password: PASS })).status, 200);
	const now = await standing(ana);
	assert.deepEqual([now.state, now.url, now.email, now.user.email, now.user.handle, now.user.name], ["registered", cloud.url, EMAIL, EMAIL, "ana-reis", "Ana Reis"]);
	assert.match(now.install, /^ZimmoOS/);
	// once there is an account, a stranger is told nothing of the cloud it goes to
	assert.equal((await fetch(`${core.url}/api/cloud`)).status, 401);
	// on the cloud: the account, one install, and a mail to confirm the address
	const installs = await installsOf(EMAIL, PASS);
	assert.deepEqual(installs.map((i) => i.name), [now.install]);
	assert.ok(mails(cloud, EMAIL).some((m) => m.subject === "Confirm your Zimmo Cloud account"));
	// the password went nowhere: not to the cloud, and what was sent for it is kept by neither
	assert.equal(onDisk(cloud, PASS), false);
	assert.equal(onDisk(cloud, derive(PASS, EMAIL)), false);
	assert.equal(onDisk(mac, derive(PASS, EMAIL)), false, "the ZimmoOS keeps its own key, not a way to sign in again");
});

test("a second machine with the same email and password is one more install of the same account", async (t) => {
	if (without(t)) return;
	[linux, tux] = await machine({ name: "Ana", email: EMAIL, password: PASS, cloud: cloud.url });
	const [a, b] = [await standing(ana), await standing(tux)];
	assert.deepEqual([b.state, b.user.id, b.user.handle], ["registered", a.user.id, "ana-reis"], "the same account, by its id and its handle");
	assert.equal((await installsOf(EMAIL, PASS)).length, 2);
	// each install can be given a name of the person's own, which the account page shows
	assert.equal((await tux.cloud({ do: "rename", name: "Linux box" })).body.install, "Linux box");
	assert.deepEqual((await installsOf(EMAIL, PASS)).map((i) => i.name).slice(1), ["Linux box"]);
});

test("an email that has an account under another password is not merged: Settings signs in to it, and the password becomes one", async (t) => {
	if (without(t)) return;
	const [other, sam] = await machine({ name: "Sam", email: EMAIL, password: "a password of this machine" , cloud: cloud.url });
	const now = await standing(sam);
	assert.deepEqual([now.state, now.user], ["mismatch", null]);
	assert.match(now.message, /another password/);
	// the machine works all the same
	assert.equal((await sam.call("file_write", { path: "~/Documents/Here.md", content: "local\n" })).error, undefined);
	assert.equal((await installsOf(EMAIL, PASS)).length, 2, "nothing was added to the account");
	// signing in needs the account's password, and this machine's own since they differ
	assert.equal((await sam.cloud({ do: "signin", email: EMAIL, password: PASS })).body.error.code, "no_key");
	assert.equal((await sam.cloud({ do: "signin", email: EMAIL, password: PASS, local: "not this machine's" })).body.error.code, "no_key");
	assert.equal((await sam.cloud({ do: "signin", email: EMAIL, password: "neither one", local: "a password of this machine" })).body.state, "mismatch");
	const done = await sam.cloud({ do: "signin", email: EMAIL, password: PASS, local: "a password of this machine" });
	assert.deepEqual([done.body.state, done.body.user.handle], ["registered", "ana-reis"]);
	assert.equal((await installsOf(EMAIL, PASS)).length, 3);
	// one password: this machine now opens with the account's, and the person is still logged in
	assert.equal((await sam.mirror()).person.name, "Sam");
	assert.equal((await new Person(other).login("a password of this machine")).status, 401);
	assert.equal((await new Person(other).login(PASS)).status, 200);
	assert.equal((await sam.keys()).body.open, true, "and its key store followed to the new password");
	await sam.cloud({ do: "signout" });
});

test("with no cloud, or none in reach, ZimmoOS starts and works; it registers when the cloud answers", async (t) => {
	if (without(t)) return;
	// no cloud at all
	const [, solo] = await machine({ name: "Solo", email: "solo@example.com", password: PASS });
	assert.deepEqual([(await standing(solo)).state, (await standing(solo)).url], ["none", null]);
	assert.equal((await solo.call("file_write", { path: "~/Documents/Alone.md", content: "works\n" })).error, undefined);
	// a cloud that is not there yet
	const later = "http://127.0.0.1:4644";
	const [waitingCore, dana] = await machine({ name: "Dana", email: "dana@example.com", password: PASS, cloud: later });
	assert.deepEqual([(await standing(dana)).state, (await standing(dana)).url], ["waiting", later]);
	assert.equal((await dana.call("file_write", { path: "~/Documents/Meanwhile.md", content: "works\n" })).error, undefined);
	// a second one, restarted while it waits: what was made from its password is gone with the restart
	const [restarted, ed] = await machine({ name: "Ed", email: "ed@example.com", password: PASS, cloud: later });
	await restarted.restart();
	const second = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4644" } });
	made.push(second);
	assert.ok(await until(async () => (await standing(dana)).state === "registered", 8000, 150), "the one that waited registers by itself");
	assert.equal((await standing(dana)).user.handle, "dana");
	assert.equal(onDisk(waitingCore, derive(PASS, "dana@example.com")), false);
	assert.equal((await standing(ed)).state, "waiting", "the restarted one waits for its person");
	assert.equal((await ed.login(PASS)).status, 200);
	assert.ok(await until(async () => (await standing(ed)).state === "registered", 8000, 150), "and registers at the next login");
});

test("a new password is the account's on every side, and is changed on both or not at all", async (t) => {
	if (without(t)) return;
	const NEXT = "a second pass phrase";
	const changed = await ana.account({ password: { current: PASS, next: NEXT } });
	assert.equal(changed.status, 200, JSON.stringify(changed.body));
	assert.equal((await new Browser(cloud).login(EMAIL, PASS)).status, 401, "the cloud no longer takes the old one");
	assert.equal((await new Browser(cloud).login(EMAIL, NEXT)).status, 200);
	assert.equal((await standing(ana)).state, "registered", "the machine it was changed on stays signed in");
	assert.equal((await new Person(mac).login(NEXT)).status, 200);
	// the other machine is signed out by it, and signs in again with the new password
	assert.equal((await tux.cloud({ do: "check" })).body.state, "signedout");
	const back = await tux.cloud({ do: "signin", email: EMAIL, password: NEXT, local: PASS });
	assert.equal(back.body.state, "registered");
	assert.equal((await new Person(linux).login(NEXT)).status, 200, "and opens with it from then on");
	// a wrong current password changes nothing anywhere
	assert.equal((await ana.account({ password: { current: "not it", next: "whatever else" } })).body.error.code, "no_key");
	assert.equal((await new Browser(cloud).login(EMAIL, NEXT)).status, 200);
	// with the cloud out of reach, the password is not changed here either
	await cloud.stop();
	const refused = await ana.account({ password: { current: NEXT, next: "a third pass phrase" } });
	assert.equal(refused.body.error.code, "offline");
	assert.match(refused.body.error.message, /on both sides or not at all/);
	assert.equal((await new Person(mac).login(NEXT)).status, 200, "the old one still opens this machine");
	await cloud.restart();
	assert.equal((await ana.account({ password: { current: NEXT, next: "a third pass phrase" } })).status, 200);
	assert.equal((await new Browser(cloud).login(EMAIL, "a third pass phrase")).status, 200);
});

test("an install removed on the account page, or signed out from its ZimmoOS, holds a key no more", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	await b.login(EMAIL, "a third pass phrase");
	const installs = (await b.get("installs")).body.installs;
	const mine = (await standing(ana)).install;
	assert.equal((await b.del(`installs/${installs.find((i) => i.name === mine).id}`)).status, 200);
	const told = await ana.cloud({ do: "check" });
	assert.equal(told.body.state, "signedout");
	assert.match(told.body.message, /removed on your account page/);
	// its files and its login are as they were
	assert.equal((await ana.mirror()).person.name, "Ana Reis");
	// and it signs in again like any machine
	assert.equal((await ana.cloud({ do: "signin", email: EMAIL, password: "a third pass phrase" })).body.state, "registered");
	const count = (await b.get("installs")).body.installs.length;
	assert.equal((await ana.cloud({ do: "signout" })).body.state, "signedout");
	assert.equal((await b.get("installs")).body.installs.length, count - 1, "signing out from the ZimmoOS ends its key on the cloud");
});

test("a cloud that takes accounts by invitation: first run carries the code, and without one says why not", async (t) => {
	if (without(t)) return;
	const invited = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_CLOUD_SIGNUP: "invite", ZIMMO_CLOUD_INVITES: "GOLD" } });
	made.push(invited);
	const [, no] = await machine({ name: "No", email: "no@example.com", password: PASS, cloud: invited.url });
	const refused = await standing(no);
	assert.deepEqual([refused.state, refused.message], ["refused", "Sign-up here is by invitation: enter your invitation code"]);
	assert.equal((await no.cloud({ do: "signin", email: "no@example.com", password: PASS, invite: "GOLD" })).body.state, "registered");
	const [, yes] = await machine({ name: "Yes", email: "yes@example.com", password: PASS, cloud: invited.url, invite: "GOLD" });
	assert.equal((await standing(yes)).state, "registered");
});
