// A page's socket out (spec §3.4): a line that stays open both ways, opened by the Core for a
// window's frame at `@ws/<address>`, with one of the person's keys when the page asks for it by
// name. The "service" is a small WebSocket server on this machine that records the handshake it
// was sent and echoes what it hears.
//
// What is judged from outside: what is said passes both ways as it is; a key goes in the
// handshake and nowhere the page can read; everything a request out is held to holds for a line
// (the app's own `net:` and `secret:`, the key's hosts, the person asked first for an agent's
// app, this machine's own network out of reach); a line that cannot be opened says why in its
// closing words. The reference build has no key store and no sockets; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Core, Person, desktop, signedIn, writeApp, listen } from "../lib/world.mjs";
import { follow, socketServer } from "../lib/socket.mjs";

const VALUE = "s0cket-suite-value-41Qx";
let core, person, stream, service, serviceUrl, has;
const lines = []; // every line the service got: its handshake's headers and address
const without = (t) => !has && (t.skip("this Core has no sockets for pages"), true);

const app = (id, name, capabilities) => ({
	"manifest.json": JSON.stringify({ id, name, opens: [{ ext: `.${name.toLowerCase()}`, role: "edit" }], creates: { ext: `.${name.toLowerCase()}`, state: {} }, capabilities }),
	"index.html": `<h1>${name}</h1><script>zimmo.expose({})</script>`,
});
async function windowOf(who, id, title) {
	const w = await who.call("window_create", { app: id, title });
	assert.equal(w.error, undefined, JSON.stringify(w.error));
	return w.id;
}
function filesHolding(dir, needle, found = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) filesHolding(full, needle, found);
		else if (entry.isFile() && fs.readFileSync(full).includes(needle)) found.push(full);
	}
	return found;
}
/** The service: says hello, echoes text and bytes, and does what a few words ask of it. */
function serve() {
	return socketServer((line) => {
		lines.push({ url: line.request.url, headers: line.request.headers });
		line.send("hello");
		line.onmessage = (data, binary) => {
			if (!binary && data === "go away") return line.close(4999, "the service has had enough");
			line.send(binary ? data : `echo: ${data}`);
		};
	});
}
const ask = (wanted, ms = 2000) => person.notice((n) => n.kind === "first-contact" && !n.answer && wanted(n), { ms });

before(async () => {
	({ core, person, stream } = await desktop({ env: { ZIMMO_NET_ALLOW_PRIVATE: "1", ZIMMO_NET_HOLD_MS: "4000" } }));
	has = ((await person.boot()).core?.features ?? []).includes("sockets");
	if (!has) return;
	service = serve();
	serviceUrl = `ws://127.0.0.1:${await listen(service)}`;
	writeApp(core, "~/Apps/keyed.app", app("local.keyed", "Keyed", ["net:*", "secret:demo"]));
	writeApp(core, "~/Apps/plain.app", app("local.plain", "Plain", ["net:*"]));
	writeApp(core, "~/Apps/shut.app", app("local.shut", "Shut", []));
	for (const folder of ["~/Apps/keyed.app", "~/Apps/plain.app", "~/Apps/shut.app"]) assert.equal((await person.call("app_write", { folder })).error, undefined);
	assert.equal((await person.keys({ do: "set", name: "demo", label: "Demo service", value: VALUE, hosts: ["127.0.0.1"], attach: { header: "x-api-key" } })).status, 200);
});
after(async () => {
	stream?.close();
	for (const line of service?.lines ?? []) line.close();
	service?.closeAllConnections();
	service?.close();
	await core?.destroy();
});

test("a page's socket is opened by the Core, and what is said passes both ways as it is", async (t) => {
	if (without(t)) return;
	const w = await windowOf(person, "local.plain", "Plain");
	const page = follow(await person.socket(w, `${serviceUrl}/talk?room=7`));
	assert.equal(await page.opened, true);
	assert.equal(await page.next(), "hello");
	page.socket.send("is anyone there");
	assert.equal(await page.next(), "echo: is anyone there");
	// bytes, and many of them: a second of sound is 32 thousand
	const sound = Buffer.alloc(1_000_000, 7);
	sound.writeUInt32BE(0xfeedf00d, 500_000);
	page.socket.send(sound);
	const back = await page.next();
	assert.ok(Buffer.isBuffer(back) && back.equals(sound), "a megabyte of bytes comes back the same");
	// the service was reached at the address the page asked for, and was told nothing of the page
	const got = lines.at(-1);
	assert.equal(got.url, "/talk?room=7");
	assert.deepEqual([got.headers.cookie, got.headers.origin, got.headers["x-api-key"]], [undefined, undefined, undefined]);
	assert.match(got.headers["user-agent"], /^ZimmoOS\//);
	// the service ends the line: the page hears it in the service's own words
	page.socket.send("go away");
	assert.deepEqual(await page.closed, { code: 4999, reason: "the service has had enough" });
	// it is in the window's network log, as a line
	const log = (await person.call("window_get", { id: w, include: ["network"] })).network.requests;
	assert.deepEqual([log.at(-1).method, log.at(-1).host, log.at(-1).path, log.at(-1).status, log.at(-1).key], ["SOCKET", "127.0.0.1", "/talk", 101, undefined]);
});

test("a key goes in the line's handshake by its name, and is nowhere the page can read", async (t) => {
	if (without(t)) return;
	const w = await windowOf(person, "local.keyed", "Keyed");
	const page = follow(await person.socket(w, `${serviceUrl}/live`, { key: "demo" }));
	assert.equal(await page.next(), "hello");
	assert.equal(lines.at(-1).headers["x-api-key"], VALUE);
	assert.equal(lines.at(-1).url, "/live", "the key's name is not passed on");
	page.socket.send("x");
	assert.equal(await page.next(), "echo: x");
	page.socket.close();
	await page.closed;
	const log = (await person.call("window_get", { id: w, include: ["network"] })).network.requests;
	assert.deepEqual([log.at(-1).method, log.at(-1).key, log.at(-1).decision], ["SOCKET", "demo", "allowed"]);
	assert.equal(JSON.stringify(log).includes(VALUE), false, "the log names the key and never holds it");
});

test("a line that cannot be opened says why in its closing words, and nothing reaches the service", async (t) => {
	if (without(t)) return;
	const keyed = await windowOf(person, "local.keyed", "Keyed");
	const plain = await windowOf(person, "local.plain", "Plain");
	const shut = await windowOf(person, "local.shut", "Shut");
	const seen = lines.length;
	const closing = async (w, url, options) => follow(await person.socket(w, url, options)).closed;
	// the app's own manifest decides where it may reach, and which key it may ask for
	let out = await closing(shut, `${serviceUrl}/x`);
	assert.deepEqual([out.code, out.reason], [4403, "Shut does not hold net:127.0.0.1; its manifest must ask for it"]);
	out = await closing(plain, `${serviceUrl}/x`, { key: "demo" });
	assert.deepEqual([out.code, out.reason], [4403, "Plain does not hold secret:demo; its manifest must ask for it"]);
	// a key goes only where it is tied to: [::1] is this machine too, and not one of the key's hosts
	out = await closing(keyed, `ws://[::1]:${new URL(serviceUrl).port}/x`, { key: "demo" });
	assert.equal(out.code, 4403);
	assert.match(out.reason, /^The key "demo" is not for \[::1\]/);
	// a key that is not there is the person's to add
	await person.keys({ do: "set", name: "other", value: "zzz", hosts: ["127.0.0.1"] });
	writeApp(core, "~/Apps/wants.app", app("local.wants", "Wants", ["net:*", "secret:missing"]));
	await person.call("app_write", { folder: "~/Apps/wants.app" });
	out = await closing(await windowOf(person, "local.wants", "Wants"), `${serviceUrl}/x`, { key: "missing" });
	assert.deepEqual([out.code, out.reason], [4401, 'There is no key named "missing" yet. The person adds it in Settings, Keys']);
	// only a socket's address, and nobody's name and password in it
	assert.equal((await closing(plain, "https://127.0.0.1/x")).code, 4400);
	assert.equal((await closing(plain, `ws://ana:pw@127.0.0.1:${new URL(serviceUrl).port}/x`)).code, 4400);
	// nothing answers there
	out = await closing(plain, "ws://127.0.0.1:9/x");
	assert.equal(out.code, 4404);
	// a window whose network is switched off
	await person.call("window_arrange", { id: plain, network: false });
	assert.deepEqual(await closing(plain, `${serviceUrl}/x`), { code: 4403, reason: "This window's network is switched off" });
	assert.equal(lines.length, seen, "none of these reached the service");
	// and the frame's own secret is what opens the door: another's address is no window
	const other = follow(new WebSocket(`${core.url.replace(/^http/, "ws")}/frame/${keyed}.${"0".repeat(32)}/@ws/${encodeURIComponent(`${serviceUrl}/x`)}`));
	assert.equal((await other.closed).code, 1006, "refused before it was a socket");
});

test("an app an agent wrote is asked about first: the site, then the key; nothing leaves meanwhile", async (t) => {
	if (without(t)) return;
	const scout = await signedIn(core, person, "Scout", { made: ["net:*", "secret:demo"] });
	writeApp(core, "~/Agents/scout/ticker.app", app("github.com/scout/ticker", "Ticker", ["net:*", "secret:demo"]));
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout/ticker.app" })).app, "github.com/scout/ticker");
	const w = await windowOf(person, "github.com/scout/ticker", "Ticker");
	const seen = lines.length;
	const page = follow(await person.socket(w, `${serviceUrl}/prices`, { key: "demo" }));
	const site = await ask((n) => !n.data?.key);
	assert.ok(site, "first contact with the site is asked first");
	assert.equal(lines.length, seen);
	await person.call("notify_answer", { id: site.id, action: "app" });
	const use = await ask((n) => n.data?.key === "demo");
	assert.ok(use, "then the use of the key");
	assert.equal(lines.length, seen, "nothing leaves while the person is asked");
	await person.call("notify_answer", { id: use.id, action: "yes" });
	assert.equal(await page.next(), "hello");
	assert.equal(lines.at(-1).headers["x-api-key"], VALUE);
	page.socket.close();
	// blocked, the next line is refused in so many words
	await person.keys({ do: "say", name: "demo", app: "github.com/scout/ticker", said: "block" });
	const blocked = await follow(await person.socket(w, `${serviceUrl}/prices`, { key: "demo" })).closed;
	assert.deepEqual([blocked.code, blocked.reason], [4403, 'The person blocked the key "demo" for Ticker']);
});

test("this machine's own network is out of a page's reach; a stand-in for a service is reached under the service's own name", async (t) => {
	if (without(t)) return;
	// a Core as it runs for a person: no leave to reach private addresses, and one host stood in for
	const second = await Core.start({ env: { ZIMMO_NET_STANDIN: `live.example.com=${serviceUrl}` } });
	try {
		const ana = new Person(second, { device: "desktop" });
		assert.equal((await ana.setup({ name: "Ana", password: "open sesame, slowly" })).status, 200);
		writeApp(second, "~/Apps/keyed.app", app("local.keyed", "Keyed", ["net:*", "secret:live"]));
		await ana.call("app_write", { folder: "~/Apps/keyed.app" });
		await ana.keys({ do: "set", name: "live", value: VALUE, hosts: ["live.example.com"], attach: { header: "x-goog-api-key" } });
		const w = await windowOf(ana, "local.keyed", "Keyed");
		const here = await follow(await ana.socket(w, `${serviceUrl}/x`)).closed;
		assert.equal(here.code, 4403);
		assert.match(here.reason, /on this machine or the local network/);
		// a key goes out only over a sealed line
		const bare = await follow(await ana.socket(w, "ws://live.example.com/v1/talk", { key: "live" })).closed;
		assert.deepEqual([bare.code, bare.reason], [4403, 'The key "live" goes out only over https']);
		const page = follow(await ana.socket(w, "wss://live.example.com/v1/talk?alt=1", { key: "live" }));
		assert.equal(await page.next(), "hello");
		assert.deepEqual([lines.at(-1).url, lines.at(-1).headers["x-goog-api-key"]], ["/v1/talk?alt=1", VALUE]);
		page.socket.close();
		await page.closed;
		const log = (await ana.call("window_get", { id: w, include: ["network"] })).network.requests;
		assert.deepEqual([log.at(-1).host, log.at(-1).key, log.at(-1).status], ["live.example.com", "live", 101], "logged under the service's own name");
	} finally {
		await second.destroy();
	}
});

test("the key is in no file the Core keeps in the open", async (t) => {
	if (without(t)) return;
	assert.deepEqual(filesHolding(core.root, VALUE), []);
});
