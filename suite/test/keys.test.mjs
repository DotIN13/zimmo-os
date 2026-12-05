// The key store: the person's keys to other services, used by the Core and read by nobody.
//
// A key is added through the person's own door, an app that holds `secret:<name>` has the Core
// write it into a request, and after everything the value is searched for in every file the Core
// keeps and in every answer it gave. The "web" is a small server on this machine that records the
// headers it was sent and never echoes them. The reference build has no key store; there every
// case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { desktop, signedIn, writeApp, listen, until } from "../lib/world.mjs";

const VALUE = "s3cret-suite-value-77aZ";
let core, person, stream, site, siteUrl, has;
const seen = []; // every request the site got: { url, headers }
const said = []; // every answer of the keys door and of secret_list, as text
const without = (t) => !has && (t.skip("this Core has no key store"), true);

const keyedApp = (id, name, capabilities) => ({
	"manifest.json": JSON.stringify({ id, name, opens: [{ ext: `.${name.toLowerCase()}`, role: "edit" }], creates: { ext: `.${name.toLowerCase()}`, state: {} }, capabilities }),
	"index.html": `<h1>${name}</h1><script>zimmo.expose({})</script>`,
});

/** The keys door, with every answer kept so that the last test can search them for the value. */
async function keys(body) {
	const out = await person.keys(body);
	said.push(JSON.stringify(out.body));
	return out;
}

/** Every file under a folder that holds `needle`, also inside a database. */
function filesHolding(dir, needle, found = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) filesHolding(full, needle, found);
		else if (entry.isFile() && fs.readFileSync(full).includes(needle)) found.push(full);
	}
	return found;
}

async function windowOf(app, title) {
	const w = await person.call("window_create", { app, title });
	assert.equal(w.error, undefined, JSON.stringify(w.error));
	return w.id;
}

const ask = (wanted, ms = 2000) => person.notice((n) => n.kind === "first-contact" && !n.answer && wanted(n), { ms });

before(async () => {
	({ core, person, stream } = await desktop({ env: { ZIMMO_NET_ALLOW_PRIVATE: "1", ZIMMO_NET_HOLD_MS: "4000" } }));
	has = ((await person.boot()).core?.features ?? []).includes("keys");
	if (!has) return;
	site = http.createServer((req, res) => {
		seen.push({ url: req.url, headers: req.headers });
		if (req.url === "/away") return res.writeHead(302, { location: "http://[::1]:9/elsewhere" }).end();
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, path: req.url }));
	});
	siteUrl = `http://127.0.0.1:${await listen(site)}`;
	writeApp(core, "~/Apps/keyed.app", keyedApp("local.keyed", "Keyed", ["net:*", "secret:demo"]));
	writeApp(core, "~/Apps/plain.app", keyedApp("local.plain", "Plain", ["net:*"]));
	for (const folder of ["~/Apps/keyed.app", "~/Apps/plain.app"]) assert.equal((await person.call("app_write", { folder })).error, undefined);
});
after(async () => {
	stream?.close();
	site?.closeAllConnections();
	site?.close();
	await core?.destroy();
});

test("the store is made at the first login, open, and empty", async (t) => {
	if (without(t)) return;
	const { status, body } = await keys();
	assert.equal(status, 200);
	assert.deepEqual([body.there, body.open, body.keep, body.keys], [true, true, false, []]);
	// the services whose key goes out in a known way, for Settings to offer
	assert.ok(body.known.some((k) => k.name === "gemini" && k.hosts[0] === "generativelanguage.googleapis.com" && k.attach.header === "x-goog-api-key"));
	assert.equal(fs.statSync(path.join(core.root, ".zimmo/keys.json")).mode & 0o777, 0o600, "the store is this user's alone");
});

test("a key is added by the person, tied to its hosts, and no answer gives its value back", async (t) => {
	if (without(t)) return;
	const made = await keys({ do: "set", name: "demo", label: "Demo service", value: VALUE, hosts: ["127.0.0.1"], attach: { header: "x-api-key" } });
	assert.equal(made.status, 200, JSON.stringify(made.body));
	const key = made.body.keys.find((k) => k.name === "demo");
	assert.deepEqual([key.label, key.hosts, key.attach], ["Demo service", ["127.0.0.1"], { header: "x-api-key", prefix: "" }]);
	// the apps whose manifest asks for it are listed with it
	assert.deepEqual(key.apps.map((a) => a.id), ["local.keyed"]);
	// what is refused: a key for everywhere, a header that steers the connection, a new key with no value
	for (const bad of [
		{ name: "wide", value: "x", hosts: ["*"] },
		{ name: "wide", value: "x", hosts: [] },
		{ name: "odd", value: "x", hosts: ["a.example"], attach: { header: "cookie" } },
		{ name: "Not A Name", value: "x", hosts: ["a.example"] },
		{ name: "empty", hosts: ["a.example"] },
	]) {
		const out = await keys({ do: "set", ...bad });
		assert.equal(out.body.error?.code, "invalid_state", JSON.stringify(bad));
	}
	// a known service needs only its value
	const gemini = await keys({ do: "set", name: "gemini", value: "AIza-not-a-real-key-000" });
	const kept = gemini.body.keys.find((k) => k.name === "gemini");
	assert.deepEqual([kept.label, kept.hosts, kept.attach.header], ["Gemini", ["generativelanguage.googleapis.com"], "x-goog-api-key"]);
	assert.equal((await keys({ do: "remove", name: "gemini" })).body.keys.length, 1);
	assert.equal((await keys({ do: "remove", name: "gemini" })).body.error.code, "not_found");
});

test("the Core writes the key into the request of an app that holds it; the page's own header is dropped", async (t) => {
	if (without(t)) return;
	const w = await windowOf("local.keyed", "Keyed");
	seen.length = 0;
	const res = await person.through(w, `${siteUrl}/v1/talk`, { headers: { "x-zimmo-secret": "demo", "x-api-key": "what the page wrote", accept: "application/json" } });
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { ok: true, path: "/v1/talk" });
	assert.equal(seen[0].headers["x-api-key"], VALUE, "the site got the key");
	assert.equal(seen[0].headers["x-zimmo-secret"], undefined, "and not the name it was asked by");
	// the network log names the key
	const log = (await person.call("window_get", { id: w, include: ["network"] })).network.requests;
	assert.deepEqual([log.at(-1).key, log.at(-1).status, log.at(-1).decision], ["demo", 200, "allowed"]);
	// sent on to another host, the request goes without the key (and is refused there, as [::1]:9 answers nothing)
	seen.length = 0;
	await person.through(w, `${siteUrl}/away`, { headers: { "x-zimmo-secret": "demo" } });
	assert.equal(seen.length, 1);
	// a key written into the address instead
	assert.equal((await keys({ do: "set", name: "demo", attach: { query: "key" } })).status, 200);
	seen.length = 0;
	assert.equal((await person.through(w, `${siteUrl}/v1/models?alt=json&key=page`, { headers: { "x-zimmo-secret": "demo" } })).status, 200);
	assert.equal(seen[0].url, `/v1/models?alt=json&key=${VALUE}`);
	assert.equal((await keys({ do: "set", name: "demo", attach: { header: "x-api-key" } })).status, 200);
});

test("an app that does not hold the key, a host it is not tied to, and a key there is none of are refused", async (t) => {
	if (without(t)) return;
	seen.length = 0;
	const refused = async (w, url, name) => {
		const res = await person.through(w, url, { headers: { "x-zimmo-secret": name } });
		return { status: res.status, ...(await res.json()).error };
	};
	const plain = await windowOf("local.plain", "Plain");
	const keyed = await windowOf("local.keyed", "Keyed too");
	const a = await refused(plain, `${siteUrl}/v1`, "demo");
	assert.deepEqual([a.status, a.code, a.capability], [403, "no_capability", "secret:demo"]);
	assert.equal(a.message, "Plain does not hold secret:demo; its manifest must ask for it");
	const b = await refused(keyed, `http://localhost:${new URL(siteUrl).port}/v1`, "demo");
	assert.deepEqual([b.status, b.code], [403, "no_capability"]);
	assert.match(b.message, /is not for localhost\. It goes only to 127\.0\.0\.1/);
	const c = await refused(keyed, `${siteUrl}/v1`, "nothing");
	assert.equal(c.code, "no_capability", "it does not hold a key of that name either");
	assert.equal(seen.length, 0, "none of these left the Core");
});

test("an agent learns the names of keys and no more, and cannot add one", async (t) => {
	if (without(t)) return;
	const scout = await signedIn(core, person, "Scout", { made: ["net:*", "secret:demo"] });
	const out = await scout.call("secret_list", {});
	said.push(JSON.stringify(out));
	assert.deepEqual(out.keys, [{ name: "demo", label: "Demo service", hosts: ["127.0.0.1"] }]);
	assert.equal(out.open, true);
	// no tool adds, changes or reads a key
	const tools = (await scout.tools()).filter((name) => /secret|key/.test(name));
	assert.deepEqual(tools, ["secret_list"]);
	// and the person's door does not open to a caller without the person's login
	const res = await fetch(`${core.url}/api/keys`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ do: "set", name: "mine", value: "x", hosts: ["a.example"] }) });
	assert.equal(res.status, 401);

	// an app Scout wrote asks the person before its first use of the key, after its first contact with the site
	writeApp(core, "~/Agents/scout/tram.app", keyedApp("github.com/scout/tram", "Tram", ["net:*", "secret:demo"]));
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout/tram.app" })).app, "github.com/scout/tram");
	const w = await windowOf("github.com/scout/tram", "Tram");
	seen.length = 0;
	const going = person.through(w, `${siteUrl}/times`, { headers: { "x-zimmo-secret": "demo" } });
	const site = await ask((n) => !n.data?.key);
	assert.ok(site, "first contact with the site is asked first");
	await person.call("notify_answer", { id: site.id, action: "app" });
	const use = await ask((n) => n.data?.key === "demo");
	assert.ok(use, "then the use of the key");
	assert.equal(use.title, 'Wants to use your key "Demo service" for the first time.');
	assert.equal(use.about, "app:github.com/scout/tram");
	assert.equal(seen.length, 0, "nothing leaves while the person is asked");
	await person.call("notify_answer", { id: use.id, action: "yes" });
	assert.equal((await going).status, 200);
	assert.equal(seen[0].headers["x-api-key"], VALUE);
	// kept: the next request asks nothing, and Settings shows what was said and can take it back
	assert.equal((await person.through(w, `${siteUrl}/times`, { headers: { "x-zimmo-secret": "demo" } })).status, 200);
	const shown = (await keys()).body.keys[0].apps.find((a) => a.id === "github.com/scout/tram");
	assert.equal(shown.said, "allow");
	await keys({ do: "say", name: "demo", app: "github.com/scout/tram", said: "block" });
	const blocked = await person.through(w, `${siteUrl}/times`, { headers: { "x-zimmo-secret": "demo" } });
	assert.equal((await blocked.json()).error.message, 'The person blocked the key "demo" for Tram');

	// an agent that does not hold secret:demo cannot hand it to an app it writes
	const echo = await signedIn(core, person, "Echo", { made: ["net:*"] });
	writeApp(core, "~/Agents/echo/sly.app", keyedApp("github.com/echo/sly", "Sly", ["net:*", "secret:demo"]));
	const written = await echo.call("app_write", { folder: "~/Agents/echo/sly.app" });
	assert.equal(written.app, "github.com/echo/sly");
	assert.deepEqual((await person.app("github.com/echo/sly")).capabilities, ["net:*"], "the key was cut from what its author does not hold");
});

test("a Core that restarts has its keys closed until the password opens them; a machine can keep them open", async (t) => {
	if (without(t)) return;
	await core.restart();
	let state = (await keys()).body;
	assert.deepEqual([state.open, state.keys.length], [false, 1], "closed, and still listed");
	const w = await windowOf("local.keyed", "After a restart");
	seen.length = 0;
	const closed = await person.through(w, `${siteUrl}/v1`, { headers: { "x-zimmo-secret": "demo" } });
	assert.deepEqual([closed.status, (await closed.json()).error.code], [403, "needs_person"]);
	assert.equal(seen.length, 0);
	assert.ok(await person.notice((n) => n.kind === "info" && n.title === "Your keys are closed", { ms: 2000 }), "the person is told once");
	// nothing is added to a closed store, and a wrong password does not open it
	assert.equal((await keys({ do: "set", name: "other", value: "x", hosts: ["a.example"] })).body.error.code, "needs_person");
	assert.equal((await keys({ do: "open", password: "not it" })).body.error.code, "no_key");
	state = (await keys({ do: "open", password: "open sesame" })).body;
	assert.equal(state.open, true);
	assert.equal((await person.through(w, `${siteUrl}/v1`, { headers: { "x-zimmo-secret": "demo" } })).status, 200);
	assert.equal(seen[0].headers["x-api-key"], VALUE);

	// kept open on this machine: the next restart needs no password
	assert.equal((await keys({ do: "keep", on: true })).body.keep, true);
	await core.restart();
	assert.equal((await keys()).body.open, true);
	const again = await windowOf("local.keyed", "Kept open");
	assert.equal((await person.through(again, `${siteUrl}/v1`, { headers: { "x-zimmo-secret": "demo" } })).status, 200);
	assert.equal((await keys({ do: "keep", on: false })).body.keep, false);
	assert.equal(fs.existsSync(path.join(core.root, ".zimmo/keys.open")), false);
	await core.restart();
	assert.equal((await keys()).body.open, false);
	// logging in again opens them, as the first login did
	assert.equal((await person.login("open sesame")).status, 200);
	assert.equal((await keys()).body.open, true);
});

test("a new password opens the keys, and the old one no longer does", async (t) => {
	if (without(t)) return;
	const changed = await person.account({ password: { current: "open sesame", next: "another phrase" } });
	assert.equal(changed.status, 200, JSON.stringify(changed.body));
	await core.restart();
	assert.equal((await keys({ do: "open", password: "open sesame" })).body.error.code, "no_key");
	assert.equal((await keys({ do: "open", password: "another phrase" })).body.open, true);
	const w = await windowOf("local.keyed", "After a new password");
	seen.length = 0;
	assert.equal((await person.through(w, `${siteUrl}/v1`, { headers: { "x-zimmo-secret": "demo" } })).status, 200);
	assert.equal(seen[0].headers["x-api-key"], VALUE, "the same key, under the new password");
});

test("after all of it, the key's value is in no file the Core keeps and in no answer it gave", async (t) => {
	if (without(t)) return;
	// let the logs reach the disk
	await until(() => fs.existsSync(path.join(core.root, ".zimmo/net")), 2000);
	assert.deepEqual(filesHolding(core.root, VALUE), [], "not in the store, the database, the call log or the network log");
	assert.equal(said.filter((text) => text.includes(VALUE)).length, 0, "and in none of the door's answers");
	const calls = await person.call("log_query", {});
	assert.equal(JSON.stringify(calls).includes(VALUE), false);
	assert.equal(JSON.stringify(await person.mirror()).includes(VALUE), false);
});
