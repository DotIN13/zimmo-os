// Milestone M3: the egress proxy with first contact and its log, and actions a window's page carries out.
//
// The reference build's test/m3.test.mjs, case for case. The "web" is a small server on this
// machine, so the Core is started with ZIMMO_NET_ALLOW_PRIVATE; the first case, which is about the
// addresses a frame may never reach, runs on a second Core started without it. Scout is a real
// agent signed in over MCP; a screen with a window's page loaded is stood in for by listening to
// the person's event stream for shell.act and answering with window_report, as the shell does.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { desktop, signedIn, writeApp, listen, contractsHeld } from "../lib/world.mjs";

let core, person, stream, scout, site, siteUrl;
const ask = (ms = 0) => person.notice((n) => n.kind === "first-contact" && !n.answer, { ms });
const tramApp = {
	"manifest.json": JSON.stringify({ id: "github.com/scout/tram", name: "Tram times", opens: [{ ext: ".tram", role: "edit" }], creates: { ext: ".tram", state: {} }, capabilities: ["net:*"] }),
	"index.html": "<h1>Tram</h1><script>zimmo.expose({})</script>",
};

/** A Scout who holds net:*, and the app Scout wrote that asks for the web. */
async function scoutWithTram(core, person) {
	const scout = await signedIn(core, person, "Scout", { made: ["net:*"] });
	writeApp(core, "~/Agents/scout/tram.app", tramApp);
	assert.equal((await scout.call("app_write", { folder: "~/Agents/scout/tram.app" })).app, "github.com/scout/tram");
	return scout;
}

/** Stands in for a screen that has windows' pages loaded: answers each shell.act as `answer(event)` says. */
const screen = (answer) => stream.on((e) => e.type === "shell.act" && person.call("window_report", { id: e.window, acted: { call: e.call, result: answer(e) } }));

before(async () => {
	({ core, person, stream } = await desktop({ env: { ZIMMO_NET_ALLOW_PRIVATE: "1", ZIMMO_NET_HOLD_MS: "2500", ZIMMO_PAGE_WAIT_MS: "1500" } }));
	site = http.createServer((req, res) => {
		if (req.url === "/hop") return res.writeHead(302, { location: "/times" }).end();
		res.writeHead(200, { "content-type": "application/json", "set-cookie": "track=1" }).end(JSON.stringify({ path: req.url, method: req.method, cookie: req.headers.cookie ?? null }));
	});
	siteUrl = `http://127.0.0.1:${await listen(site)}`;
	scout = await scoutWithTram(core, person);
});
after(async () => {
	stream?.close();
	site?.closeAllConnections();
	site?.close();
	await core?.destroy();
});

test("addresses on this machine and the local network are never a frame's destination", async () => {
	// a Core as it is outside the suite: no allowance for this machine, and a short hold at first contact
	const plain = await desktop({ env: { ZIMMO_NET_HOLD_MS: "250" } });
	try {
		await scoutWithTram(plain.core, plain.person);
		const w = await plain.person.call("window_create", { app: "github.com/scout/tram", title: "Tram" });
		const reach = async (host) => {
			const res = await plain.person.through(w.id, `http://${host}:9/`);
			return { status: res.status, ...(await res.json()).error };
		};
		for (const a of ["127.0.0.1", "10.1.2.3", "192.168.1.9", "172.20.0.1", "169.254.1.1", "100.100.1.1", "localhost"]) {
			const got = await reach(a);
			assert.deepEqual([got.status, got.code], [403, "no_capability"], a);
			assert.match(got.message, /this machine or the local network/, a);
		}
		// an IPv6 address never gets as far as being asked about
		for (const a of ["[::1]", "[fd00::1]", "[::ffff:127.0.0.1]"]) assert.ok((await reach(a)).status >= 400, a);
		// a public address passes that check: it goes on to first contact, and waits for the person
		for (const a of ["93.184.216.34", "8.8.8.8"]) assert.equal((await reach(a)).code, "needs_person", a);
		assert.equal((await plain.person.notices()).filter((n) => n.kind === "first-contact").length, 2, "only the public ones were asked about");
		await contractsHeld(plain.person, plain.stream);
	} finally {
		plain.stream.close();
		await plain.core.destroy();
	}
});

let tram;
test("first contact: an agent's app reaching a new site is held until the person allows it", async () => {
	tram = await person.call("window_create", { app: "github.com/scout/tram", title: "Tram" });
	const waiting = person.through(tram.id, `${siteUrl}/times?stop=28`);
	const n = await ask(2000);
	assert.equal(n.title, "Wants to reach 127.0.0.1 for the first time.");
	assert.equal(n.about, "app:github.com/scout/tram");
	assert.deepEqual(n.actions.map((a) => a.label), ["Allow", "Always for this app", "Block"]);
	await person.call("notify_answer", { id: n.id, action: "yes" });
	const res = await waiting;
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { path: "/times?stop=28", method: "GET", cookie: null });
	assert.equal(res.headers.get("set-cookie"), null, "the site's cookies do not come back");
	// the same site again asks nothing
	assert.equal((await person.through(tram.id, `${siteUrl}/hop`)).status, 200, "and a redirect is followed, each hop checked");
	assert.equal(await ask(), undefined);
});

test("Block is kept; an unanswered ask ends the wait and the answer still counts later", async () => {
	const other = siteUrl.replace("127.0.0.1", "localhost");
	const first = await person.through(tram.id, `${other}/a`);
	assert.equal(first.status, 403);
	assert.equal((await first.json()).error.code, "needs_person");
	await person.call("notify_answer", { id: (await ask()).id, action: "no" });
	const blocked = await (await person.through(tram.id, `${other}/a`)).json();
	assert.match(blocked.error.message, /blocked localhost/);
});

test("the network log is the Core's own, refusals included; a window's network can be switched off", async () => {
	const seen = (await person.call("window_get", { id: tram.id, include: ["network"] })).network;
	assert.deepEqual(seen.requests.map((r) => [r.host, r.status, r.decision]), [["127.0.0.1", 200, "asked"], ["127.0.0.1", 200, "allowed"], ["localhost", 0, "waiting"], ["localhost", 0, "refused"]]);
	await person.call("window_arrange", { id: tram.id, network: false });
	const off = await person.through(tram.id, `${siteUrl}/times`);
	assert.match((await off.json()).error.message, /switched off/);
	await person.call("window_arrange", { id: tram.id, network: true });
});

test("an app reaches only what its manifest asked for; POST bodies pass through", async () => {
	const sticker = await person.call("window_create", { app: "zimmo.doc", title: "Plain" });
	const refused = await (await person.through(sticker.id, `${siteUrl}/x`)).json();
	assert.equal(refused.error.capability, "net:127.0.0.1");
	const posted = await person.through(tram.id, `${siteUrl}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
	assert.equal((await posted.json()).method, "POST");
});

test("a web page file an agent wrote asks too, per file; one the person wrote does not", async () => {
	await scout.call("file_write", { path: "~/Agents/scout/Times.html", content: "<h1>Times</h1>" });
	const theirs = await person.call("window_create", { file: "~/Agents/scout/Times.html" });
	const waiting = person.through(theirs.id, `${siteUrl}/z`);
	const n = await ask(2000);
	assert.equal(n.data.subject, "Times.html", "allowing a site for the tram app did not allow it for this page");
	assert.equal(n.actions[1].label, "Always for this page");
	await person.call("notify_answer", { id: n.id, action: "app" });
	assert.equal((await waiting).status, 200);
	assert.equal((await person.through(theirs.id, `${siteUrl.replace("127.0.0.1", "localhost")}/z`)).status, 200, "always, for this page: other sites too");
	await person.call("file_write", { path: "~/Documents/Mine.html", content: "<h1>Mine</h1>" });
	const mine = await person.call("window_create", { file: "~/Documents/Mine.html" });
	assert.equal((await person.through(mine.id, `${siteUrl}/mine`)).status, 200, "the person's own page skips first contact");
	assert.equal(await ask(), undefined);
});

test("actions the page carries out: the Core asks the page, then makes the change as the caller", async () => {
	const page = await person.call("window_create", { app: "zimmo.html", title: "Form" });
	// no screen has the page loaded
	assert.equal((await scout.call("window_act", { id: page.id, action: "click", input: { text: "Go" } })).error.code, "no_capability", "Scout cannot write the person's draft");
	assert.equal((await person.call("window_act", { id: page.id, action: "click", input: { text: "Go" } })).error.code, "cannot_open");
	// a screen with the page: here, a stand-in that answers as the shell would
	const stop = screen((e) => (e.action === "click" ? { value: { text: "Went" } } : { ops: [{ op: "replace", path: "/source", value: "<p>changed by the page</p>" }] }));
	assert.deepEqual((await person.call("window_act", { id: page.id, action: "click", input: { text: "Go" } })).value, { text: "Went" });
	const done = await person.call("window_act", { id: page.id, action: "fill", input: { label: "Name", value: "x" } });
	assert.ok(done.rev > 1);
	assert.equal((await person.call("window_get", { id: page.id })).state.source, "<p>changed by the page</p>");
	stop();
});

test("a picture is replaced by bytes, and edited through its page as whoever asked", async () => {
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
	await person.call("file_write", { path: "~/Agents/scout/dot.png", base64: png.toString("base64") });
	const w = await person.call("window_create", { file: "~/Agents/scout/dot.png" });
	const stop = screen(() => ({ write: Buffer.concat([png, Buffer.from("x")]).toString("base64") }));
	const cropped = await scout.call("window_act", { id: w.id, action: "crop", input: { x: 0, y: 0, w: 1, h: 1 } });
	assert.equal(cropped.rev, 2);
	assert.equal((await person.call("file_history", { path: "~/Agents/scout/dot.png" })).history.at(-1).by, "Scout", "the edit is credited to the agent who asked");
	stop();
	assert.equal((await scout.call("window_act", { id: w.id, action: "replace", input: { base64: png.toString("base64") } })).rev, 3);
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
