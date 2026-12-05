// Share by account (spec §8.5): a file of one person's home shared with another person's Zimmo
// Cloud account, named by its email or its handle, in a role. One Core is the cloud; Ana has two
// machines, Ben and Cy one each. Rounds are run by hand (ZIMMO_SYNC_MANUAL) so that changes can
// be made apart.
//
// What is judged from outside: the file is under "Shared with me" on every machine of whoever it
// was shared with, and stays in step both ways for an editor; one shared to look at cannot be
// changed, on the machine or at the cloud's door; taking it back, leaving it and deleting it each
// do what they say and nothing more; an address with no account yet gets the file when it has
// one; nobody else can read it. The reference build has no cloud; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Core, Person, signedIn } from "../lib/world.mjs";
import { Browser, derive } from "../lib/cloud.mjs";

let cloud, ana, ana2, ben, cy, has;
const made = [];
const without = (t) => !has && (t.skip("this Core has no Zimmo Cloud"), true);
const PASS = "open sesame, slowly";
const ANA = "ana@example.com";
const BEN = "ben@example.com";
const CY = "cy@example.com";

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
const read = async (person, file) => (await person.call("file_read", { path: file })).content;
const names = async (person, dir) => ((await person.call("file_list", { path: dir })).items ?? []).map((i) => i.name).sort();
const syncOf = async (person) => (await person.cloud()).body.sync;
const shares = (person, path) => person.call("share_list", path ? { path } : {});

async function machine(name, email) {
	const core = await Core.start({ env: { ZIMMO_SYNC_MANUAL: "1" } });
	made.push(core);
	const person = new Person(core, { device: "desktop" });
	const out = await person.setup({ name, email, password: PASS, cloud: cloud.url });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.equal((await person.cloud()).body.state, "registered");
	person.core = core;
	return person;
}
/** A key of the test's own for an account, to ask the home's doors directly. */
const keys = new Map();
async function keyFor(email) {
	if (!keys.has(email)) {
		const out = await new Browser(cloud).login(email, PASS, { install: "The suite" });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		keys.set(email, out.body.install.token);
	}
	return keys.get(email);
}
const home = (key, door, init = {}) => fetch(`${cloud.url}/cloud/api/home/${door}`, { ...init, headers: { authorization: `Bearer ${key}`, ...(init.body ? { "content-type": "application/json" } : {}) } });

before(async () => {
	cloud = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4646" } });
	made.push(cloud);
	has = ((await (await fetch(`${cloud.url}/api/boot`)).json()).core?.features ?? []).includes("cloud");
	if (!has) return;
	ana = await machine("Ana Reis", ANA);
	ana2 = await machine("Ana at work", ANA);
	ben = await machine("Ben Okoro", BEN);
});
after(async () => {
	for (const core of made) await core?.destroy();
});

test("a file shared with someone's email is under Shared with me on their machine, under its owner's name", async (t) => {
	if (without(t)) return;
	await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip\n\nFriday: arrive.\n" });
	// the file has not been to the cloud yet: sharing sends it first
	const out = await ana.call("share_create", { path: "~/Documents/Trip.md", people: [{ who: BEN, role: "viewer" }] });
	assert.equal(out.error, undefined, JSON.stringify(out.error));
	assert.deepEqual(out.people, [{ who: BEN, role: "viewer" }]);
	await now(ben);
	// the account's name on the cloud is the name its first machine gave
	assert.equal(await read(ben, "~/Shared with me/Ana Reis/Trip.md"), "# Trip\n\nFriday: arrive.\n");
	const his = await shares(ben);
	assert.deepEqual(his.withMe.map((s) => [s.path, s.role, s.owner.name]), [[`${ben.core.home}/Shared with me/Ana Reis/Trip.md`, "viewer", "Ana Reis"]]);
	assert.deepEqual(his.byAccount, []);
	// the owner sees who it is shared with, on the machine that shared it and on her other one
	await now(ana2);
	for (const hers of [ana, ana2]) {
		const mine = await shares(hers, "~/Documents/Trip.md");
		assert.deepEqual(mine.byAccount.map((s) => s.people), [[{ who: BEN, role: "viewer" }]]);
		assert.deepEqual(mine.withMe, []);
	}
	// it is one of Ben's shared files, not a file of his home: nothing of it is in his cloud home
	assert.equal((await syncOf(ben)).shared, 1);
	assert.equal((await syncOf(ben)).files, 0);
	assert.equal((await (await home(await keyFor(BEN), "usage")).json()).files, 0);
});

test("shared to look at, it cannot be changed: not on the machine, and not at the cloud's door", async (t) => {
	if (without(t)) return;
	const refused = await ben.call("file_write", { path: "~/Shared with me/Ana Reis/Trip.md", content: "# Trip\n\nBen was here.\n" });
	assert.equal(refused.error?.code, "no_capability", JSON.stringify(refused));
	assert.equal(await read(ben, "~/Shared with me/Ana Reis/Trip.md"), "# Trip\n\nFriday: arrive.\n");
	// the owner's change reaches the one who looks
	await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip\n\nFriday: arrive.\nSaturday: the market.\n" });
	await now(ana, ben);
	assert.equal(await read(ben, "~/Shared with me/Ana Reis/Trip.md"), "# Trip\n\nFriday: arrive.\nSaturday: the market.\n");
	// a ZimmoOS that did not keep to the rule is stopped by the cloud
	const key = await keyFor(BEN);
	const entry = (await (await home(key, "changes?since=0")).json()).entries.find((e) => e.path === "Documents/Trip.md");
	assert.equal(entry.theirs, true);
	assert.equal(entry.role, "viewer");
	const post = (door, body) => home(key, door, { method: "POST", body: JSON.stringify(body) });
	assert.equal((await post("push", { id: entry.id, update: "AAAA" })).status, 403);
	assert.equal((await post("move", { id: entry.id, path: "Documents/Mine.md" })).status, 404);
	assert.equal((await post("delete", { id: entry.id })).status, 404);
	// and he cannot pass it on
	assert.equal((await post("share", { id: entry.id, who: CY, role: "viewer" })).status, 404);
	const passed = await ben.call("share_create", { path: "~/Shared with me/Ana Reis/Trip.md", people: [{ who: CY, role: "viewer" }] });
	assert.equal(passed.error?.code, "no_capability", JSON.stringify(passed));
});

test("made an editor, what they change reaches the owner on every machine; changes made apart come together", async (t) => {
	if (without(t)) return;
	const out = await ana.call("share_create", { path: "~/Documents/Trip.md", people: [{ who: BEN, role: "editor" }] });
	assert.deepEqual(out.people, [{ who: BEN, role: "editor" }]);
	await now(ben);
	assert.equal((await shares(ben)).withMe[0].role, "editor");
	const file = "~/Shared with me/Ana Reis/Trip.md";
	const wrote = await ben.call("file_write", { path: file, content: "# Trip\n\nFriday: arrive.\nSaturday: the market.\nSunday: Ben cooks.\n" });
	assert.equal(wrote.error, undefined, JSON.stringify(wrote.error));
	await now(ben);
	await now(ana, ana2);
	for (const hers of [ana, ana2]) assert.equal(await read(hers, "~/Documents/Trip.md"), "# Trip\n\nFriday: arrive.\nSaturday: the market.\nSunday: Ben cooks.\n");
	// apart: Ana at the top, Ben at the foot
	await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip to Porto\n\nFriday: arrive.\nSaturday: the market.\nSunday: Ben cooks.\n" });
	await ben.call("file_write", { path: file, content: "# Trip\n\nFriday: arrive.\nSaturday: the market.\nSunday: Ben cooks.\nMonday: home.\n" });
	await settle(ana, ben, ana2);
	const together = "# Trip to Porto\n\nFriday: arrive.\nSaturday: the market.\nSunday: Ben cooks.\nMonday: home.\n";
	assert.equal(await read(ana, "~/Documents/Trip.md"), together);
	assert.equal(await read(ben, file), together);
	assert.equal(await read(ana2, "~/Documents/Trip.md"), together);
	// still one file everywhere: nothing was doubled by going round
	assert.deepEqual(await names(ana, "~/Documents"), ["Trip.md"]);
	assert.deepEqual(await names(ben, "~/Shared with me/Ana Reis"), ["Trip.md"]);
});

test("where they keep it is their own: renamed and moved there, it still follows, and nothing moves for its owner", async (t) => {
	if (without(t)) return;
	const moved = await ben.call("file_move", { from: "~/Shared with me/Ana Reis/Trip.md", to: "~/Desktop/Porto with Ana.md" });
	assert.equal(moved.error, undefined, JSON.stringify(moved.error));
	await settle(ben, ana);
	assert.deepEqual(await names(ana, "~/Documents"), ["Trip.md"]);
	// in a folder of his that syncs, it is still Ana's file and not one of his home's
	assert.equal((await syncOf(ben)).files, 0);
	assert.equal((await (await home(await keyFor(BEN), "usage")).json()).files, 0);
	await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip to Porto\n\nBooked.\n" });
	await now(ana, ben);
	assert.equal(await read(ben, "~/Desktop/Porto with Ana.md"), "# Trip to Porto\n\nBooked.\n");
	await ben.call("file_write", { path: "~/Desktop/Porto with Ana.md", content: "# Trip to Porto\n\nBooked. Thanks!\n" });
	await now(ben, ana);
	assert.equal(await read(ana, "~/Documents/Trip.md"), "# Trip to Porto\n\nBooked. Thanks!\n");
	// the owner renames it: it is the same file for Ben, where he keeps it
	await ana.call("file_move", { from: "~/Documents/Trip.md", to: "~/Documents/Porto.md" });
	await ana.call("file_write", { path: "~/Documents/Porto.md", content: "# Porto\n\nBooked. Thanks!\n" });
	await settle(ana, ben);
	assert.equal(await read(ben, "~/Desktop/Porto with Ana.md"), "# Porto\n\nBooked. Thanks!\n");
	// a copy he makes is a file of his own
	const copy = await ben.call("file_copy", { from: "~/Desktop/Porto with Ana.md", to: "~/Documents/My copy.md" });
	assert.equal(copy.error, undefined, JSON.stringify(copy.error));
	await settle(ben, ana);
	assert.equal((await syncOf(ben)).files, 1);
	await ben.call("file_write", { path: "~/Documents/My copy.md", content: "# Mine\n" });
	await settle(ben, ana);
	assert.equal(await read(ana, "~/Documents/Porto.md"), "# Porto\n\nBooked. Thanks!\n");
	assert.deepEqual(await names(ana, "~/Documents"), ["Porto.md"]);
});

test("shared by handle, and with an address that has no account yet: theirs when the account is made", async (t) => {
	if (without(t)) return;
	const handle = (await ben.cloud()).body.user.handle;
	assert.match(handle, /^[a-z0-9-]+$/);
	await ana.call("file_write", { path: "~/Documents/Packing.md", content: "- socks\n" });
	const out = await ana.call("share_create", { path: "~/Documents/Packing.md", people: [{ who: `@${handle}`, role: "editor" }, { who: CY, role: "viewer" }] });
	assert.equal(out.error, undefined, JSON.stringify(out.error));
	// one answer whether an address has an account or not; a handle is shown as it was given, not as an email
	assert.deepEqual(out.people, [{ who: `@${handle}`, role: "editor" }, { who: CY, role: "viewer" }]);
	assert.ok(!JSON.stringify(out.people).includes(BEN), "sharing by handle does not tell the handle's email");
	await now(ben);
	assert.equal(await read(ben, "~/Shared with me/Ana Reis/Packing.md"), "- socks\n");
	// nobody on the cloud has this handle: said, since handles are public names
	const nobody = await ana.call("share_create", { path: "~/Documents/Packing.md", people: [{ who: "@nobody-here", role: "viewer" }] });
	assert.equal(nobody.error?.code, "not_found", JSON.stringify(nobody));
	// Cy makes an account with that address: the file is there
	cy = await machine("Cy Tan", CY);
	await now(cy);
	assert.equal(await read(cy, "~/Shared with me/Ana Reis/Packing.md"), "- socks\n");
	assert.equal((await shares(cy)).withMe[0].role, "viewer");
	// and Trip, never shared with Cy, is not
	assert.deepEqual(await names(cy, "~/Shared with me/Ana Reis"), ["Packing.md"]);
	const key = await keyFor(CY);
	const all = (await (await home(key, "changes?since=0")).json()).entries;
	assert.deepEqual(all.map((e) => e.path), ["Documents/Packing.md"]);
	const porto = (await (await home(await keyFor(ANA), "changes?since=0")).json()).entries.find((e) => e.path === "Documents/Porto.md");
	assert.equal((await home(key, `doc?id=${porto.id}`)).status, 404);
});

test("what cannot be shared this way says why", async (t) => {
	if (without(t)) return;
	const share = (path, who = BEN, role = "viewer") => ana.call("share_create", { path, people: [{ who, role }] });
	await ana.call("file_write", { path: "~/Drafts/Loose.md", content: "x\n" });
	assert.match((await share("~/Drafts/Loose.md")).error?.message ?? "", /folder that syncs/);
	assert.equal((await share("~/Documents/None.md")).error?.code, "not_found");
	assert.match((await share("~/Documents/Packing.md", ANA)).error?.message ?? "", /That is you/);
	assert.match((await share("~/Documents/Packing.md", "not an address@")).error?.message ?? "", /not an email/);
	// a role the cloud does not know is refused at its door too
	const key = await keyFor(ANA);
	const packing = (await (await home(key, "changes?since=0")).json()).entries.find((e) => e.path === "Documents/Packing.md");
	assert.equal((await home(key, "share", { method: "POST", body: JSON.stringify({ id: packing.id, who: BEN, role: "owner" }) })).status, 400);
	// an agent does not share the person's file with an account
	const scout = await signedIn(ana.core, ana, "Scout", { made: ["fs.read:~/Documents", "fs.write:~/Documents"] });
	const tried = await scout.call("share_create", { path: "~/Documents/Packing.md", people: [{ who: "mallory@example.com", role: "editor" }] });
	assert.equal(tried.error?.code, "needs_person", JSON.stringify(tried));
	assert.deepEqual((await shares(ana, "~/Documents/Packing.md")).byAccount[0].people.map((p) => p.role), ["editor", "viewer"]);
});

test("taken back, it goes to their Trash and is theirs to read no more; what they had not sent stays with them", async (t) => {
	if (without(t)) return;
	const key = await keyFor(BEN);
	const packing = (await (await home(key, "changes?since=0")).json()).entries.find((e) => e.path === "Documents/Packing.md");
	assert.equal((await home(key, `doc?id=${packing.id}`)).status, 200);
	const out = await ana.call("share_remove", { path: "~/Documents/Packing.md", person: `@${(await ben.cloud()).body.user.handle}` });
	assert.equal(out.error, undefined, JSON.stringify(out.error));
	assert.deepEqual(out.people, [{ who: CY, role: "viewer" }]);
	await now(ben);
	assert.deepEqual(await names(ben, "~/Shared with me/Ana Reis"), []);
	assert.ok((await names(ben, "~/Trash")).some((n) => n.startsWith("Packing")), "it can be put back from the Trash, as a file of his own");
	assert.equal((await home(key, `doc?id=${packing.id}`)).status, 404);
	assert.equal((await home(key, "push", { method: "POST", body: JSON.stringify({ id: packing.id, update: "AAAA" }) })).status, 403);
	// Cy still has it
	await ana.call("file_write", { path: "~/Documents/Packing.md", content: "- socks\n- a hat\n" });
	await now(ana, cy);
	assert.equal(await read(cy, "~/Shared with me/Ana Reis/Packing.md"), "- socks\n- a hat\n");
	// Porto, taken back while Ben holds a change he has not sent: his copy stays where he keeps it
	await ben.call("file_write", { path: "~/Desktop/Porto with Ana.md", content: "# Porto\n\nBooked. Thanks!\nBen's own notes.\n" });
	assert.equal((await ana.call("share_remove", { path: "~/Documents/Porto.md" })).error, undefined);
	await settle(ben, ana);
	assert.equal(await read(ben, "~/Desktop/Porto with Ana.md"), "# Porto\n\nBooked. Thanks!\nBen's own notes.\n");
	assert.equal(await read(ana, "~/Documents/Porto.md"), "# Porto\n\nBooked. Thanks!\n", "and it does not reach the owner");
	assert.deepEqual((await shares(ana, "~/Documents/Porto.md")).byAccount, []);
	assert.deepEqual((await shares(ben)).withMe, []);
	// it is his own file now, in a folder of his that syncs
	assert.equal((await syncOf(ben)).files, 2);
});

test("deleting a shared file on their machine leaves it: it stays its owner's, and whole", async (t) => {
	if (without(t)) return;
	const gone = await cy.call("file_delete", { path: "~/Shared with me/Ana Reis/Packing.md" });
	assert.equal(gone.error, undefined, JSON.stringify(gone.error));
	await now(cy, ana, ana2);
	for (const hers of [ana, ana2]) assert.equal(await read(hers, "~/Documents/Packing.md"), "- socks\n- a hat\n");
	assert.deepEqual((await shares(ana, "~/Documents/Packing.md")).byAccount, []);
	assert.deepEqual((await shares(cy)).withMe, []);
	// shared again, it is back
	await ana.call("share_create", { path: "~/Documents/Packing.md", people: [{ who: CY, role: "editor" }] });
	await now(cy);
	assert.equal(await read(cy, "~/Shared with me/Ana Reis/Packing.md"), "- socks\n- a hat\n");
	// leaving through the share's own door does the same
	const left = await cy.call("share_remove", { path: "~/Shared with me/Ana Reis/Packing.md" });
	assert.equal(left.left, true, JSON.stringify(left));
	await now(ana);
	assert.deepEqual((await shares(ana, "~/Documents/Packing.md")).byAccount, []);
});

test("the owner deletes it: it goes to the Trash of everyone it was shared with", async (t) => {
	if (without(t)) return;
	await ana.call("share_create", { path: "~/Documents/Packing.md", people: [{ who: CY, role: "viewer" }, { who: BEN, role: "editor" }] });
	await now(cy, ben);
	assert.equal(await read(cy, "~/Shared with me/Ana Reis/Packing.md"), "- socks\n- a hat\n");
	assert.equal(await read(ben, "~/Shared with me/Ana Reis/Packing.md"), "- socks\n- a hat\n");
	await ana.call("file_delete", { path: "~/Documents/Packing.md" });
	await now(ana, cy, ben, ana2);
	assert.deepEqual(await names(cy, "~/Shared with me/Ana Reis"), []);
	assert.deepEqual(await names(ben, "~/Shared with me/Ana Reis"), []);
	assert.deepEqual(await names(ana2, "~/Documents"), ["Porto.md"]);
	assert.deepEqual((await shares(cy)).withMe, []);
});

test("an account deleted takes its shares with it, both ways", async (t) => {
	if (without(t)) return;
	// Ben shares one of his with Ana, Ana one of hers with Ben
	await ben.call("file_write", { path: "~/Documents/Recipes.md", content: "Soup.\n" });
	assert.equal((await ben.call("share_create", { path: "~/Documents/Recipes.md", people: [{ who: ANA, role: "viewer" }] })).error, undefined);
	assert.equal((await ana.call("share_create", { path: "~/Documents/Porto.md", people: [{ who: BEN, role: "viewer" }] })).error, undefined);
	await now(ana, ben);
	assert.equal(await read(ana, "~/Shared with me/Ben Okoro/Recipes.md"), "Soup.\n");
	assert.equal(await read(ben, "~/Shared with me/Ana Reis/Porto.md"), "# Porto\n\nBooked. Thanks!\n");
	const browser = new Browser(cloud);
	assert.equal((await browser.login(BEN, PASS)).status, 200);
	const deleted = await browser.del("me", { auth: derive(PASS, BEN) });
	assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
	await now(ana);
	// his file is gone from her machine (to the Trash), and hers is shared with nobody
	assert.deepEqual(await names(ana, "~/Shared with me/Ben Okoro"), []);
	assert.deepEqual((await shares(ana)).byAccount, []);
	assert.deepEqual((await shares(ana)).withMe, []);
	assert.equal(await read(ana, "~/Documents/Porto.md"), "# Porto\n\nBooked. Thanks!\n");
});
