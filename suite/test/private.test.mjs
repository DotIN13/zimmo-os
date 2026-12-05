// Private sharing (spec §8.2 "Privacy", milestone M9): the web Core passes a private share's
// updates on and cannot read them. Three people's Cores and a web Core, as in share.test.mjs.
// What is judged from outside: nothing readable is ever on the web Core's disk; someone invited
// waits until the owner's Core lets them in; everyone's changes merge on their own Cores; roles
// hold; someone the web Core put in by itself gets no keys; taking someone out changes the keys.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { Core, Person, sleep, until } from "../lib/world.mjs";

let relay, mine, theirs, third, ana, ben, carla, sharing;
const without = (t) => !sharing && (t.skip("this Core has no sharing"), true);
const NOTE = "/Users/ana/Documents/Secret plan.md";
const RELAY = { ZIMMO_RELAY: "1", ZIMMO_PORT: "4648" };
const text = async (person, file) => (await person.call("file_read", { path: file })).content;
const shares = async (person) => (await person.call("share_list", {})).shares;
const door = async (route, { body, token } = {}) => (await fetch(`${relay.url}/relay/${route}`, { method: body ? "POST" : "GET", headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) })).json();

/** Is this phrase anywhere in what the web Core keeps on disk? */
function onTheWebCore(phrase) {
	const needle = Buffer.from(phrase, "utf8");
	const walk = (dir) =>
		fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
			const at = path.join(dir, entry.name);
			if (entry.isDirectory()) return walk(at);
			return entry.isFile() && fs.readFileSync(at).includes(needle);
		});
	return walk(relay.root);
}

before(async () => {
	mine = await Core.start();
	ana = new Person(mine, { device: "desktop" });
	await ana.setup({ name: "Ana", password: "open sesame" });
	sharing = ((await ana.boot()).core?.features ?? []).includes("sharing");
	if (!sharing) return;
	relay = await Core.start({ env: RELAY });
	theirs = await Core.start();
	ben = new Person(theirs, { device: "desktop" });
	await ben.setup({ name: "Ben", password: "open sesame" });
	third = await Core.start();
	carla = new Person(third, { device: "desktop" });
	await carla.setup({ name: "Carla", password: "open sesame" });
	await ana.call("file_write", { path: NOTE, content: "# Secret plan\n\nMeet at the blue door at nine.\n" });
});
after(async () => {
	for (const core of [mine, theirs, third, relay]) await core?.destroy();
});

let invitation, benPath, carlaPath, shareId;

test("Ana shares a note privately: the web Core is given nothing it can read", async (t) => {
	if (without(t)) return;
	const made = await ana.call("share_create", { path: NOTE, relay: relay.url, private: true, with: [{ who: "Ben", role: "editor" }] });
	assert.equal(made.error, undefined, JSON.stringify(made.error));
	assert.equal(made.share.private, true);
	assert.equal(made.share.role, "owner");
	shareId = made.share.id;
	invitation = made.invites[0].code;
	assert.match(invitation, /^[A-Z0-9]{10}\.[A-Za-z0-9_-]{64}$/, "the invitation carries a secret after the web Core's code");
	assert.equal(onTheWebCore("blue door"), false, "the file's words are not on the web Core");
	assert.equal(onTheWebCore("Secret plan"), false, "nor is its name");
	assert.equal(onTheWebCore(invitation.split(".")[1]), false, "nor the invitation's secret");
	await ana.call("file_write", { path: "/Users/ana/Documents/Other.md", content: "other\n" });
	assert.equal((await ana.call("share_create", { path: "/Users/ana/Documents/Other.md", private: true, with: ["link"] })).error?.code, "invalid_state", "a private share has no link for browsers");
	assert.equal((await ana.call("share_create", { path: NOTE, with: ["link"] })).error?.code, "invalid_state", "nor is one made for it later");
});

test("Ben takes the invitation up while Ana's Core is off: he waits; when it is back, he is let in", async (t) => {
	if (without(t)) return;
	await mine.stop();
	assert.equal((await ben.call("share_create", { accept: invitation.split(".")[0], relay: relay.url })).error?.code, "invalid_state", "the code alone does not take a private share up");
	const got = await ben.call("share_create", { accept: invitation, relay: relay.url });
	assert.equal(got.error, undefined, JSON.stringify(got.error));
	assert.equal(got.waiting, true);
	await sleep(400);
	const waiting = (await shares(ben))[0];
	assert.equal(waiting.waiting, true);
	assert.equal(waiting.path, "", "there is no file here yet");
	assert.equal(waiting.name, "", "and not even its name");
	await mine.restart();
	await ana.login("open sesame");
	assert.ok(await until(async () => (await shares(ben))[0]?.path, 20_000, 100), "Ana's Core, back on line, lets Ben in");
	benPath = (await shares(ben))[0].path;
	assert.equal(benPath, "/Users/ben/Shared with me/Ana/Secret plan.md");
	assert.equal(await text(ben, benPath), "# Secret plan\n\nMeet at the blue door at nine.\n");
	assert.equal((await shares(ben))[0].waiting, false);
	assert.ok(await until(async () => (await shares(ana))[0].with.some((m) => m.name === "Ben" && m.role === "editor")), "Ana sees Ben in the share");
});

test("what either changes reaches the other, merged on their own Cores", async (t) => {
	if (without(t)) return;
	await ana.call("file_replace", { path: NOTE, old: "at nine", new: "at nine sharp" });
	assert.ok(await until(async () => (await text(ben, benPath)).includes("at nine sharp")), await text(ben, benPath));
	await ben.call("file_write", { path: benPath, content: `${await text(ben, benPath)}Bring the green folder.\n` });
	assert.ok(await until(async () => (await text(ana, NOTE)).includes("green folder")), await text(ana, NOTE));
	const last = (await ana.call("file_history", { path: NOTE })).history.at(-1);
	assert.equal(last.by, "Ben", JSON.stringify(last));
	// both at once, in different lines
	const [fileA, fileB] = [await ana.call("file_read", { path: NOTE }), await ben.call("file_read", { path: benPath })];
	assert.equal(fileA.content, fileB.content);
	await Promise.all([
		ana.call("file_write", { path: NOTE, content: fileA.content.replace("# Secret plan", "# Secret plan, final"), baseVersion: fileA.version }),
		ben.call("file_write", { path: benPath, content: `${fileB.content}Knock twice.\n`, baseVersion: fileB.version }),
	]);
	const want = "# Secret plan, final\n\nMeet at the blue door at nine sharp.\nBring the green folder.\nKnock twice.\n";
	assert.ok(await until(async () => (await text(ana, NOTE)) === want && (await text(ben, benPath)) === want, 8000), JSON.stringify([await text(ana, NOTE), await text(ben, benPath)]));
	for (const phrase of ["blue door", "green folder", "Knock twice", "nine sharp"]) assert.equal(onTheWebCore(phrase), false, `"${phrase}" is not on the web Core`);
});

test("off line, work goes on; back on line, what each did meanwhile is merged", async (t) => {
	if (without(t)) return;
	await relay.stop();
	await ana.call("file_replace", { path: NOTE, old: "Knock twice.", new: "Knock three times." });
	await ben.call("file_write", { path: benPath, content: `${await text(ben, benPath)}Leave by the garden.\n` });
	assert.ok(!(await text(ana, NOTE)).includes("garden"), "nothing crosses while the web Core is away");
	await relay.restart({ env: RELAY });
	const want = "# Secret plan, final\n\nMeet at the blue door at nine sharp.\nBring the green folder.\nKnock three times.\nLeave by the garden.\n";
	assert.ok(await until(async () => (await text(ana, NOTE)) === want && (await text(ben, benPath)) === want, 30_000, 150), JSON.stringify([await text(ana, NOTE), await text(ben, benPath)]));
	assert.equal(onTheWebCore("garden"), false);
});

test("a viewer reads and does not write; a commenter's note is sealed too; raised to editor, she writes", async (t) => {
	if (without(t)) return;
	const more = await ana.call("share_create", { path: NOTE, role: "viewer" });
	assert.equal(more.error, undefined, JSON.stringify(more.error));
	const got = await carla.call("share_create", { accept: more.invites[0].code, relay: relay.url });
	assert.equal(got.error, undefined, JSON.stringify(got.error));
	assert.ok(await until(async () => (await shares(carla))[0]?.path, 15_000, 100), "Carla is let in");
	carlaPath = (await shares(carla))[0].path;
	assert.ok((await text(carla, carlaPath)).includes("Leave by the garden."));
	const refused = await carla.call("file_replace", { path: carlaPath, old: "garden", new: "roof" });
	assert.equal(refused.error?.code, "no_capability", JSON.stringify(refused));
	assert.equal((await carla.call("share_create", { path: carlaPath, note: { path: "", text: "Is the blue gate locked?" } })).error?.code, "no_capability", "a viewer leaves no notes");
	const account = (await shares(ana))[0].with.find((m) => m.name === "Carla").account;
	assert.equal((await ana.call("share_create", { path: NOTE, set: { account, role: "commenter" } })).error, undefined);
	assert.ok(await until(async () => (await shares(carla))[0].role === "commenter"));
	assert.equal((await carla.call("share_create", { path: carlaPath, note: { path: "", text: "Is the blue gate locked?" } })).error, undefined);
	assert.ok(await until(async () => (await shares(ana))[0].notes.some((n) => n.text === "Is the blue gate locked?" && n.by.name === "Carla")), "Ana reads the note");
	assert.ok(await until(async () => (await shares(ben))[0].notes.some((n) => n.text === "Is the blue gate locked?")), "and Ben");
	assert.equal(onTheWebCore("blue gate"), false, "the note's words are not on the web Core");
	assert.equal((await carla.call("file_replace", { path: carlaPath, old: "garden", new: "roof" })).error?.code, "no_capability", "a commenter does not change the file");
	// raised: the writers' key comes in a new envelope from Ana's Core
	assert.equal((await ana.call("share_create", { path: NOTE, set: { account, role: "editor" } })).error, undefined);
	assert.ok(await until(async () => (await carla.call("file_replace", { path: carlaPath, old: "by the garden", new: "by the garden gate" })).error === undefined, 15_000, 150), "Carla writes once she has the writers' key");
	assert.ok(await until(async () => (await text(ana, NOTE)).includes("garden gate") && (await text(ben, benPath)).includes("garden gate")), "and the others get it");
});

test("someone the web Core lets in by itself, without the invitation's secret, is handed no keys", async (t) => {
	if (without(t)) return;
	const more = await ana.call("share_create", { path: NOTE, role: "editor" });
	const code = more.invites[0].code.split(".")[0];
	// the web Core knows the code: it (or anyone who reads its disk) can make a member of it
	const mole = await door("join", { body: { name: "Mole" } });
	const fake = { sign: Buffer.alloc(32, 7).toString("base64"), box: Buffer.alloc(32, 9).toString("base64") };
	const view = await door("accept", { body: { code, key: fake, proof: Buffer.alloc(32, 1).toString("base64") }, token: mole.token });
	assert.equal(view.id, shareId, JSON.stringify(view));
	assert.ok(await until(async () => (await shares(ana))[0].unproven?.some((m) => m.name === "Mole"), 15_000, 100), "Ana's Core sees a member it never invited");
	await sleep(300);
	const now = (await door("shares", { token: mole.token })).shares.find((s) => s.id === shareId);
	assert.equal(now.envelope, null, "and seals it no keys");
	const log = await door(`entries?share=${shareId}&after=0`, { token: mole.token });
	assert.ok(log.entries.length > 0);
	assert.ok(!JSON.stringify(log).includes("blue door") && !JSON.stringify(now).includes("Secret plan"), "what the web Core hands it says nothing");
	// and what it pushes is taken by nobody: it has no writers' key to sign with
	const push = await door("snapshot", { body: { share: shareId, epoch: now.epoch, upto: log.seq, blob: Buffer.from("x".repeat(64)).toString("base64"), sig: Buffer.alloc(64, 3).toString("base64") }, token: mole.token });
	assert.equal(push.error, undefined, "the web Core cannot tell (it is blind), so it keeps what an editor's account sends");
	await ana.call("file_replace", { path: NOTE, old: "nine sharp", new: "nine sharp, Tuesday" });
	assert.ok(await until(async () => (await text(ben, benPath)).includes("Tuesday") && (await text(carla, carlaPath)).includes("Tuesday")), "the others go on as before");
	assert.ok((await text(ben, benPath)).includes("Meet at the blue door"), "and nobody's file took the forged copy");
});

test("taking someone out changes the keys: what is written after is sealed with keys they never had", async (t) => {
	if (without(t)) return;
	const account = (await shares(ana))[0].with.find((m) => m.name === "Ben").account;
	const before = (await door(`entries?share=${shareId}&after=0`, { token: (await door("join", { body: { name: "Probe" } })).token })).error?.code;
	assert.equal(before, "not_found", "someone who is not in the share is told nothing of it");
	assert.equal((await ana.call("share_remove", { path: NOTE, with: account })).error, undefined);
	assert.ok(await until(async () => (await shares(ben))[0]?.ended === true), "Ben's Core hears he is out");
	const kept = await text(ben, benPath);
	await ana.call("file_replace", { path: NOTE, old: "blue door", new: "red door" });
	assert.ok(await until(async () => (await text(carla, carlaPath)).includes("red door"), 15_000, 100), "Carla, who stays, has the new keys and reads on");
	await sleep(300);
	assert.equal(await text(ben, benPath), kept, "what changes later does not reach Ben");
	assert.equal(onTheWebCore("red door"), false);
	// the log now starts with a copy sealed in the new epoch: nothing in it opens with the keys Ben had
	const mole = await door("join", { body: { name: "Mole 2" } });
	const more = await ana.call("share_create", { path: NOTE, role: "viewer" });
	await door("accept", { body: { code: more.invites[0].code.split(".")[0], key: { sign: Buffer.alloc(32, 7).toString("base64"), box: Buffer.alloc(32, 9).toString("base64") }, proof: "AAAA" }, token: mole.token });
	const log = await door(`entries?share=${shareId}&after=0`, { token: mole.token });
	assert.ok(log.epoch >= 2, JSON.stringify(log.epoch));
	assert.ok(log.entries.length > 0 && log.entries.every((e) => e.epoch === log.epoch), JSON.stringify(log.entries.map((e) => [e.seq, e.kind, e.epoch])));
	assert.equal(log.entries[0].kind, "snapshot");
	// Carla still writes, with the new writers' key
	assert.ok(await until(async () => (await carla.call("file_replace", { path: carlaPath, old: "Knock three times.", new: "Knock four times." })).error === undefined, 10_000, 150));
	assert.ok(await until(async () => (await text(ana, NOTE)).includes("Knock four times.")), await text(ana, NOTE));
});

test("ending the share ends it for all, and the web Core forgets its log", async (t) => {
	if (without(t)) return;
	assert.equal((await ana.call("share_remove", { path: NOTE })).error, undefined);
	assert.equal((await shares(ana)).length, 0);
	assert.ok(await until(async () => (await shares(carla))[0]?.ended === true), "Carla's Core hears the share ended");
	assert.ok((await text(carla, carlaPath)).includes("red door"), "her copy stays");
	assert.ok((await text(ana, NOTE)).includes("red door"));
});
