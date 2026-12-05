// Zimmo Cloud's accounts (spec §8.5): the web Core as a cloud a person has an account on.
//
// What is judged from outside, door by door: an account is made, confirmed by a mail, signed in
// to and out of; guessing is slowed; nothing tells a stranger whether an email has an account;
// a reset link is good once; the password never reaches the cloud, and what does is kept only as
// a hash; a ZimmoOS that registers gets a key of its own; whoever runs the cloud says who may
// sign up. The reference build is no cloud; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Core } from "../lib/world.mjs";
import { Browser, derive, mails, tokenFor } from "../lib/cloud.mjs";

let cloud, has;
const without = (t) => !has && (t.skip("this Core is no Zimmo Cloud"), true);
const ANA = "ana@example.com";

/** Is this anywhere in what the cloud keeps on disk? */
function onDisk(core, needle) {
	const bytes = Buffer.from(needle, "utf8");
	const walk = (dir) =>
		fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
			const at = path.join(dir, entry.name);
			return entry.isDirectory() ? walk(at) : entry.isFile() && fs.readFileSync(at).includes(bytes);
		});
	return walk(core.root);
}

before(async () => {
	cloud = await Core.start({ env: { ZIMMO_RELAY: "1" } });
	has = ((await (await fetch(`${cloud.url}/api/boot`)).json()).core?.features ?? []).includes("cloud");
});
after(async () => {
	await cloud?.destroy();
});

test("the cloud says what it is, and its front door is its accounts' pages", async (t) => {
	if (without(t)) return;
	const info = await new Browser(cloud).get("info");
	assert.deepEqual([info.status, info.body.name, info.body.signup, info.body.mail], [200, "Zimmo Cloud", "open", false]);
	const front = await fetch(`${cloud.url}/`, { redirect: "manual" });
	assert.deepEqual([front.status, front.headers.get("location")], [302, "/cloud/"]);
	// a Core that is not run as a cloud has none of this
	const plain = await Core.start();
	try {
		assert.equal((await fetch(`${plain.url}/cloud/api/info`)).status, 404);
	} finally {
		await plain.destroy();
	}
});

test("an account is made: a handle of its own, a session by cookie, and the password nowhere", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	const made = await b.register(ANA, "correct horse battery", { name: "Ana Reis" });
	assert.equal(made.status, 201, JSON.stringify(made.body));
	assert.deepEqual([made.body.user.email, made.body.user.handle, made.body.user.name, made.body.user.verified], [ANA, "ana-reis", "Ana Reis", false]);
	assert.match(made.body.user.id, /^u_[0-9a-f]{12}$/);
	assert.equal(JSON.stringify(made.body).includes("scrypt"), false, "the hash is told to nobody");
	const cookie = b.set.find((line) => line.startsWith("zimmo_cloud="));
	assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/, "the session is the browser's, not a page's script's");
	assert.equal((await b.me()).email, ANA);
	assert.equal(await new Browser(cloud).me(), null, "another browser is nobody");
	// what the cloud keeps: not the password, not what was sent for it, not the session's token
	assert.equal(onDisk(cloud, "correct horse battery"), false);
	assert.equal(onDisk(cloud, derive("correct horse battery", ANA)), false, "what was sent is kept only as a hash");
	assert.equal(onDisk(cloud, b.cookies.get("zimmo_cloud")), false, "a session is kept as a fingerprint");
	// refused: the same address again, what is not an address, what is not the made value
	assert.deepEqual([(await new Browser(cloud).register(ANA, "another one")).status, (await new Browser(cloud).register("ANA@Example.com", "another one")).status], [409, 409]);
	for (const bad of [{ email: "not an email", auth: derive("x", "y") }, { email: "bo@example.com", auth: "a plain password" }, { email: "bo@example.com" }]) assert.equal((await new Browser(cloud).post("auth/register", bad)).status, 400, JSON.stringify(bad));
	// a second person of the same name gets a handle of their own
	const other = await new Browser(cloud).register("ana.reis@other.example", "pass phrase two", { name: "Ana Reis" });
	assert.equal(other.body.user.handle, "ana-reis-2");
});

test("a mail confirms the address, by a link that cannot be forged", async (t) => {
	if (without(t)) return;
	const mail = mails(cloud, ANA).find((m) => m.subject === "Confirm your Zimmo Cloud account");
	assert.ok(mail, "the confirmation was written");
	assert.match(mail.text, /^Hello Ana Reis,/);
	const token = tokenFor(cloud, ANA, "verify");
	const b = new Browser(cloud);
	assert.equal((await b.post("auth/verify", { token: `${token.slice(0, -3)}abc` })).status, 400, "a link changed by a letter is no link");
	assert.equal((await b.post("auth/verify", { token: "nothing" })).status, 400);
	const done = await b.post("auth/verify", { token });
	assert.deepEqual([done.status, done.body.user.verified], [200, true]);
	assert.equal(mails(cloud).some((m) => m.text.includes("scrypt") || m.text.includes(derive("correct horse battery", ANA))), false);
});

test("signing in: a wrong password and an unknown email are told the same, and a new session takes the old one's place", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	const wrong = await b.login(ANA, "not the password");
	const nobody = await b.login("nobody@example.com", "whatever at all");
	assert.deepEqual([wrong.status, wrong.body.error.code, wrong.body.error.message], [401, "no_key", "That email and password do not match"]);
	assert.deepEqual([nobody.status, nobody.body.error.message], [401, wrong.body.error.message], "nothing says who has an account");
	assert.equal((await b.post("auth/login", { email: ANA, auth: "short" })).status, 401);
	const ok = await b.login(ANA, "correct horse battery");
	assert.deepEqual([ok.status, ok.body.user.handle], [200, "ana-reis"]);
	const first = b.cookies.get("zimmo_cloud");
	assert.equal((await b.login(ANA, "correct horse battery")).status, 200);
	const second = b.cookies.get("zimmo_cloud");
	assert.notEqual(second, first, "signing in gives a new session");
	const stale = new Browser(cloud);
	stale.cookies.set("zimmo_cloud", first);
	assert.equal(await stale.me(), null, "and the one before it is ended");
	// a browser the account has not used is told to its address; one it has used is not
	const before = mails(cloud, ANA).filter((m) => m.subject === "New sign-in to your Zimmo Cloud account").length;
	assert.equal(before, 1, "this browser was new the first time");
	await b.login(ANA, "correct horse battery");
	assert.equal(mails(cloud, ANA).filter((m) => m.subject === "New sign-in to your Zimmo Cloud account").length, 1);
	assert.equal((await b.post("auth/logout")).status, 200);
	assert.equal(await b.me(), null);
});

test("guessing is counted before the password is looked at: ten wrong, then a wait, also for the right one", async (t) => {
	if (without(t)) return;
	const guesser = new Browser(cloud);
	await guesser.register("bo@example.com", "bo's own pass phrase");
	await guesser.post("auth/logout");
	for (let i = 0; i < 10; i++) assert.equal((await guesser.post("auth/login", { email: "bo@example.com", auth: derive(`guess ${i}`, "x") })).status, 401, `try ${i}`);
	const eleventh = await guesser.login("bo@example.com", "bo's own pass phrase");
	assert.deepEqual([eleventh.status, eleventh.body.error.code, eleventh.headers.get("retry-after")], [429, "rate_limited", "900"]);
	// the account is shut to guessing from anywhere, while its count stands
	assert.equal((await new Browser(cloud).login("bo@example.com", "bo's own pass phrase")).status, 429);
	// and the address that guessed is shut for every account; another address signs in to another account
	assert.equal((await guesser.login(ANA, "correct horse battery")).status, 429);
	assert.equal((await new Browser(cloud).login(ANA, "correct horse battery")).status, 200);
	// ten guesses sent together do not slip past the count
	const many = new Browser(cloud);
	const burst = await Promise.all(Array.from({ length: 14 }, (_, i) => many.post("auth/login", { email: `carl${i}@example.com`, auth: derive("x", "y") })));
	assert.ok(burst.filter((r) => r.status === 401).length <= 10, "at most ten were looked at");
	assert.ok(burst.some((r) => r.status === 429));
});

test("a forgotten password: the same answer for anyone, and a link that is good once", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	const count = () => mails(cloud).length;
	const before = count();
	assert.deepEqual([(await b.post("auth/forgot", { email: "nobody@example.com" })).status, count()], [200, before], "no account: the same answer, and no mail");
	assert.equal((await b.post("auth/forgot", { email: ANA })).status, 200);
	const token = tokenFor(cloud, ANA, "reset");
	assert.ok(token, "a reset link was written");
	assert.deepEqual((await b.get(`auth/reset?token=${encodeURIComponent(token)}`)).body, { email: ANA });
	// a browser signed in before the reset
	const old = new Browser(cloud);
	await old.login(ANA, "correct horse battery");
	const reset = await b.post("auth/reset", { token, auth: derive("a brand new phrase", ANA) });
	assert.deepEqual([reset.status, reset.body.user.email], [200, ANA]);
	assert.equal((await b.me()).email, ANA, "the browser that reset is signed in");
	assert.equal(await old.me(), null, "every other one is signed out");
	assert.equal((await b.post("auth/reset", { token, auth: derive("yet another", ANA) })).status, 400, "the link was good once");
	assert.equal((await b.get(`auth/reset?token=${encodeURIComponent(token)}`)).status, 400);
	assert.equal((await new Browser(cloud).login(ANA, "correct horse battery")).status, 401);
	assert.equal((await new Browser(cloud).login(ANA, "a brand new phrase")).status, 200);
	// mails to one address are counted: three an hour
	await b.post("auth/forgot", { email: ANA });
	await b.post("auth/forgot", { email: ANA });
	assert.equal((await b.post("auth/forgot", { email: ANA })).status, 429);
});

test("the account is its owner's to change: the name, the handle, the password, the address", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	await b.login(ANA, "a brand new phrase");
	assert.equal((await b.patch("me", { name: "Ana R." })).body.user.name, "Ana R.");
	assert.equal((await b.patch("me", { handle: "ana" })).body.user.handle, "ana");
	assert.deepEqual([(await b.patch("me", { handle: "admin" })).status, (await b.patch("me", { handle: "A B" })).status, (await b.patch("me", { handle: "ana-reis-2" })).status], [400, 400, 409]);
	assert.equal((await new Browser(cloud).patch("me", { name: "Mallory" })).status, 401);
	// the password: the current one is asked for again
	const other = new Browser(cloud);
	await other.login(ANA, "a brand new phrase");
	assert.equal((await b.post("me/password", { current: derive("wrong", ANA), next: derive("third phrase here", ANA) })).status, 403);
	assert.equal((await b.post("me/password", { current: derive("a brand new phrase", ANA), next: derive("third phrase here", ANA) })).status, 200);
	assert.equal((await b.me()).email, ANA, "the browser that changed it stays signed in");
	assert.equal(await other.me(), null, "the others sign in again");
	// the address: the old one stands until the new one is confirmed from its own mailbox
	const NEW = "ana@new.example";
	const asked = await b.post("me/email", { auth: derive("third phrase here", ANA), email: NEW, next: derive("third phrase here", NEW) });
	assert.deepEqual([asked.status, asked.body.pendingEmail], [200, NEW]);
	assert.equal((await b.me()).pendingEmail, NEW);
	assert.equal((await new Browser(cloud).login(ANA, "third phrase here")).status, 200, "until confirmed, the old address signs in");
	assert.equal((await b.post("me/email", { auth: derive("third phrase here", ANA), email: "bo@example.com", next: derive("x", "bo@example.com") })).status, 409, "an address someone has is not taken");
	const done = await new Browser(cloud).post("auth/verify", { token: tokenFor(cloud, NEW, "verify") });
	assert.deepEqual([done.status, done.body.user.email, done.body.user.pendingEmail], [200, NEW, null]);
	assert.equal(await b.me(), null, "every browser signs in again under the new address");
	assert.equal((await new Browser(cloud).login(ANA, "third phrase here")).status, 401);
	assert.equal((await b.login(NEW, "third phrase here")).status, 200);
});

test("a ZimmoOS that registers gets a key of its own; the account lists its installs and can end each", async (t) => {
	if (without(t)) return;
	const NEW = "ana@new.example";
	// a second machine: the account exists, the same email and password make it an install
	const mac = await new Browser(cloud).login(NEW, "third phrase here", { install: "Studio Mac" });
	assert.equal(mac.status, 200, JSON.stringify(mac.body));
	assert.match(mac.body.install.token, /^zci_[0-9a-f]{48}$/);
	assert.equal(mac.headers.getSetCookie().some((c) => c.startsWith("zimmo_cloud=")), false, "an install is given a key, not a browser's session");
	// a first machine: registering makes the account and the install at once
	const first = await new Browser(cloud).register("dana@example.com", "dana's long phrase", { name: "Dana", install: "Dana's laptop" });
	assert.deepEqual([first.status, first.body.user.handle, first.body.install.name], [201, "dana", "Dana's laptop"]);
	// the key is the install's way in to the cloud's other doors
	const withKey = (token) => fetch(`${cloud.url}/relay/shares`, { headers: { authorization: `Bearer ${token}` } });
	assert.equal((await withKey(mac.body.install.token)).status, 200);
	assert.equal(onDisk(cloud, mac.body.install.token), false, "a key is kept as a fingerprint");
	const b = new Browser(cloud);
	await b.login(NEW, "third phrase here");
	const linux = await new Browser(cloud).login(NEW, "third phrase here", { install: "Linux box" });
	let listed = (await b.get("installs")).body.installs;
	assert.deepEqual(listed.map((i) => i.name), ["Studio Mac", "Linux box"]);
	assert.equal(JSON.stringify(listed).includes("zci_"), false);
	listed = (await b.patch(`installs/${listed[1].id}`, { name: "Workshop Linux" })).body.installs;
	assert.equal(listed[1].name, "Workshop Linux");
	// someone else's install is not there to rename or remove
	const dana = new Browser(cloud);
	await dana.login("dana@example.com", "dana's long phrase");
	assert.equal((await dana.del(`installs/${listed[0].id}`)).status, 404);
	assert.equal((await b.del(`installs/${listed[1].id}`)).body.installs.length, 1);
	assert.equal((await withKey(linux.body.install.token)).status, 401, "a removed install's key is good for nothing");
	assert.equal((await withKey(mac.body.install.token)).status, 200);
	// signing out everywhere ends every browser and every install
	assert.equal((await b.post("auth/logout-everywhere")).status, 200);
	assert.equal(await b.me(), null);
	assert.equal((await withKey(mac.body.install.token)).status, 401);
});

test("a change must come from the cloud's own pages", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	await b.login("dana@example.com", "dana's long phrase");
	for (const origin of ["https://evil.example", "null"]) {
		const out = await b.post("auth/logout-everywhere", {}, { headers: { origin } });
		assert.deepEqual([out.status, out.body.error.code], [403, "no_key"], origin);
	}
	assert.equal((await b.me()).handle, "dana", "nothing was done");
	assert.equal((await b.post("auth/logout", {}, { headers: { origin: cloud.url } })).status, 200, "its own origin is let through");
	// a body that is not JSON, and one too large, are refused before anything is read from them
	const raw = (body) => fetch(`${cloud.url}/cloud/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.250" }, body });
	assert.equal((await raw("not json")).status, 400);
	assert.equal((await raw(JSON.stringify({ email: "a@b.co", auth: "x".repeat(100_000) }))).status, 413);
});

test("the account can be taken out and deleted; deleting ends everything that was given out in its name", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	const install = await new Browser(cloud).login("dana@example.com", "dana's long phrase", { install: "Dana's desk" });
	await b.login("dana@example.com", "dana's long phrase");
	const out = await b.get("me/export");
	assert.match(out.headers.get("content-disposition"), /attachment; filename="zimmo-cloud-account\.json"/);
	assert.deepEqual([out.body.account.email, out.body.installs.map((i) => i.name)], ["dana@example.com", ["Dana's laptop", "Dana's desk"]]);
	assert.equal(JSON.stringify(out.body).includes("scrypt"), false);
	assert.equal((await b.del("me", { auth: derive("not it", "dana@example.com") })).status, 403);
	assert.equal((await b.me()).handle, "dana");
	assert.equal((await b.del("me", { auth: derive("dana's long phrase", "dana@example.com") })).status, 200);
	assert.equal(await b.me(), null);
	assert.equal((await new Browser(cloud).login("dana@example.com", "dana's long phrase")).status, 401);
	assert.equal((await fetch(`${cloud.url}/relay/shares`, { headers: { authorization: `Bearer ${install.body.install.token}` } })).status, 401);
	assert.equal(onDisk(cloud, "dana@example.com") && !fs.readFileSync(path.join(cloud.root, ".zimmo/mail.jsonl"), "utf8").includes("dana@example.com"), false, "nothing of the account is left but the mails that were written to it");
});

test("what the cloud knows of who is signed in is kept across a restart", async (t) => {
	if (without(t)) return;
	const b = new Browser(cloud);
	await b.login("ana@new.example", "third phrase here");
	const tired = new Browser(cloud);
	for (let i = 0; i < 10; i++) await tired.post("auth/login", { email: `stranger${i}@example.com`, auth: derive(`again ${i}`, "x") });
	await cloud.restart();
	assert.equal((await b.me()).email, "ana@new.example", "a session outlives a restart");
	assert.equal((await tired.login("ana@new.example", "third phrase here")).status, 429, "and so does the count of wrong tries");
});

test("whoever runs the cloud says who may sign up: by invitation, from a list, or nobody new", async (t) => {
	if (without(t)) return;
	const invited = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_CLOUD_SIGNUP: "invite", ZIMMO_CLOUD_INVITES: "GOLD-TICKET:1, OPEN-HOUSE", ZIMMO_CLOUD_ALLOW: "@corp.example, vip@else.example", ZIMMO_CLOUD_NAME: "Atelier Cloud" } });
	const closed = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_CLOUD_SIGNUP: "closed" } });
	try {
		assert.deepEqual((await new Browser(invited).get("info")).body, { name: "Atelier Cloud", signup: "invite", mail: false, version: (await new Browser(invited).get("info")).body.version });
		const none = await new Browser(invited).register("a@example.com", "a long pass phrase");
		assert.deepEqual([none.status, none.body.error.capability], [403, "invite"]);
		assert.equal((await new Browser(invited).register("a@example.com", "a long pass phrase", { invite: "WRONG" })).status, 403);
		assert.equal((await new Browser(invited).register("a@example.com", "a long pass phrase", { invite: "GOLD-TICKET" })).status, 201);
		assert.equal((await new Browser(invited).register("b@example.com", "a long pass phrase", { invite: "GOLD-TICKET" })).status, 403, "a code for one account made its one");
		assert.equal((await new Browser(invited).register("b@example.com", "a long pass phrase", { invite: "OPEN-HOUSE" })).status, 201);
		assert.equal((await new Browser(invited).register("c@example.com", "a long pass phrase", { invite: "OPEN-HOUSE" })).status, 201, "a code with no count makes any number");
		assert.equal((await new Browser(invited).register("worker@corp.example", "a long pass phrase")).status, 201, "a listed domain needs no code");
		assert.equal((await new Browser(invited).register("vip@else.example", "a long pass phrase")).status, 201);
		assert.match(mails(invited, "a@example.com")[0].subject, /Atelier Cloud/);
		const shut = await new Browser(closed).register("a@example.com", "a long pass phrase", { invite: "GOLD-TICKET" });
		assert.deepEqual([shut.status, shut.body.error.message], [403, "Sign-up is closed on this Zimmo Cloud"]);
		// sign-ups from one address are counted: five an hour
		const eager = new Browser(cloud);
		const made = [];
		for (let i = 0; i < 6; i++) made.push((await eager.register(`eager${i}@example.com`, "a long pass phrase")).status);
		assert.deepEqual(made, [201, 201, 201, 201, 201, 429]);
	} finally {
		await invited.destroy();
		await closed.destroy();
	}
});

test("the cloud's pages are its own: never framed, loading nothing from elsewhere", async (t) => {
	if (without(t)) return;
	for (const page of ["/cloud/", "/cloud/verify?token=x", "/cloud/account"]) {
		const res = await fetch(`${cloud.url}${page}`);
		assert.equal(res.status, 200, page);
		assert.match(res.headers.get("content-type"), /text\/html/);
		assert.match(res.headers.get("content-security-policy"), /default-src 'self'.*frame-ancestors 'none'/);
		assert.equal(res.headers.get("x-frame-options"), "DENY");
		assert.equal(res.headers.get("referrer-policy"), "no-referrer");
	}
	assert.equal((await fetch(`${cloud.url}/cloud/assets/../../README.md`)).status, 404);
});
