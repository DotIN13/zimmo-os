// Sharing (spec §8, M7): a web Core, the same program run as a relay, and two people's own Cores.
// A file Ana shares syncs through the web Core to Ben; both change it, on line and off; roles
// decide who may change it, per person and per agent; notes are kept beside the file; each sees
// who is there. An agent's ask to share waits for the person, and an agent never makes a link.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Core, Person, signedIn, sleep, textDiff, until } from "../lib/world.mjs";

let relay, mine, theirs, ana, ben, carla, third, sharing;
const without = (t) => !sharing && (t.skip("this Core has no sharing"), true);
const NOTE = "/Users/ana/Documents/Trip.md";
const text = async (person, path) => (await person.call("file_read", { path })).content;
const shares = async (person, path) => (await person.call("share_list", path ? { path } : {})).shares;

before(async () => {
	mine = await Core.start();
	ana = new Person(mine, { device: "desktop" });
	await ana.setup({ name: "Ana", password: "open sesame" });
	sharing = ((await ana.boot()).core?.features ?? []).includes("sharing");
	if (!sharing) return;
	// the web Core keeps its address across a restart: the shares name it
	relay = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4647" }, small: true });
	theirs = await Core.start();
	ben = new Person(theirs, { device: "desktop" });
	await ben.setup({ name: "Ben", password: "open sesame" });
	third = await Core.start();
	carla = new Person(third, { device: "desktop" });
	await carla.setup({ name: "Carla", password: "open sesame" });
	await ana.call("file_write", { path: NOTE, content: "# Trip\n\nFriday: arrive.\n" });
});
after(async () => {
	for (const core of [mine, theirs, third, relay]) await core?.destroy();
});

let invite, benPath;

test("a Core run as a web Core has the relay's doors; a person's own Core does not", async (t) => {
	if (without(t)) return;
	const joined = await (await fetch(`${relay.url}/relay/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Probe" }) })).json();
	assert.ok(joined.account && joined.token, JSON.stringify(joined));
	assert.equal((await fetch(`${relay.url}/relay/shares`)).status, 401, "no account, no answer");
	assert.equal((await fetch(`${mine.url}/relay/shares`, { headers: { authorization: `Bearer ${joined.token}` } })).status, 404);
});

test("Ana shares a note: the web Core gets it, and an invitation for an editor is made", async (t) => {
	if (without(t)) return;
	const made = await ana.call("share_create", { path: NOTE, relay: relay.url, with: [{ who: "Ben", role: "editor" }] });
	assert.equal(made.error, undefined, JSON.stringify(made.error));
	assert.equal(made.share.role, "owner");
	assert.equal(made.invites.length, 1);
	assert.equal(made.invites[0].role, "editor");
	invite = made.invites[0].code;
	assert.equal((await shares(ana, NOTE)).length, 1);
	await ana.call("file_write", { path: "/Users/ana/Documents/Other.md", content: "other\n" });
	assert.equal((await ana.call("share_create", { path: "/Users/ana/Documents/Other.md", relay: "http://127.0.0.1:1" })).error?.code, "invalid_state", "one web Core at a time");
});

test("Ben takes the invitation up: the note is in Shared with me, as Ana has it", async (t) => {
	if (without(t)) return;
	const got = await ben.call("share_create", { accept: invite, relay: relay.url });
	assert.equal(got.error, undefined, JSON.stringify(got.error));
	benPath = got.path;
	assert.equal(benPath, "/Users/ben/Shared with me/Ana/Trip.md");
	assert.equal(got.share.role, "editor");
	assert.equal(await text(ben, benPath), "# Trip\n\nFriday: arrive.\n");
	assert.equal((await ben.call("share_create", { accept: invite })).error?.code, "not_found", "an invitation is used once");
	assert.ok(await until(async () => (await shares(ana, NOTE))[0].with.some((m) => m.name === "Ben" && m.role === "editor")), "Ana sees Ben in the share");
});

test("what either changes reaches the other, credited to who made it", async (t) => {
	if (without(t)) return;
	await ana.call("file_replace", { path: NOTE, old: "Friday: arrive.", new: "Friday: arrive 10:40." });
	assert.ok(await until(async () => (await text(ben, benPath)).includes("arrive 10:40.")), await text(ben, benPath));
	await ben.call("file_replace", { path: benPath, old: "# Trip", new: "# Trip to Lisbon" });
	assert.ok(await until(async () => (await text(ana, NOTE)).startsWith("# Trip to Lisbon")), await text(ana, NOTE));
	const history = (await ana.call("file_history", { path: NOTE })).history;
	const last = history.at(-1);
	assert.equal(last.by, "Ben", JSON.stringify(last));
	assert.match(last.actor, /^share\./);
});

test("both type in the same note at once, in different lines: both keep their words", async (t) => {
	if (without(t)) return;
	const [a, b] = [await text(ana, NOTE), await text(ben, benPath)];
	assert.equal(a, b);
	const fileA = await ana.call("file_read", { path: NOTE });
	const fileB = await ben.call("file_read", { path: benPath });
	await Promise.all([
		ana.call("file_write", { path: NOTE, content: a.replace("arrive 10:40.", "arrive 10:40. Alfama on foot."), baseVersion: fileA.version }),
		ben.call("file_write", { path: benPath, content: b + "Saturday: tiles.\n", baseVersion: fileB.version }),
	]);
	const want = "# Trip to Lisbon\n\nFriday: arrive 10:40. Alfama on foot.\nSaturday: tiles.\n";
	assert.ok(await until(async () => (await text(ana, NOTE)) === want && (await text(ben, benPath)) === want, 5000), JSON.stringify([await text(ana, NOTE), await text(ben, benPath)]));
});

test("off line, work goes on; back on line, what each did meanwhile is merged", async (t) => {
	if (without(t)) return;
	const env = { ZIMMO_RELAY: "1", ZIMMO_PORT: "4647" };
	await relay.stop();
	await ana.call("file_replace", { path: NOTE, old: "Saturday: tiles.", new: "Saturday: tile museum." });
	const now = await text(ben, benPath);
	await ben.call("file_write", { path: benPath, content: now + "Sunday: Belém.\n" });
	assert.ok(!(await text(ana, NOTE)).includes("Belém"), "nothing crosses while the web Core is away");
	assert.equal((await ana.call("share_list")).connected, false);
	await relay.restart({ env });
	const want = "# Trip to Lisbon\n\nFriday: arrive 10:40. Alfama on foot.\nSaturday: tile museum.\nSunday: Belém.\n";
	assert.ok(await until(async () => (await text(ana, NOTE)) === want && (await text(ben, benPath)) === want, 20_000, 100), `${await text(ana, NOTE)} / ${await text(ben, benPath)}`);
});

test("a viewer looks and does not change; a commenter leaves notes beside the file", async (t) => {
	if (without(t)) return;
	const more = await ana.call("share_create", { path: NOTE, role: "viewer" });
	assert.equal(more.error, undefined, JSON.stringify(more.error));
	const got = await carla.call("share_create", { accept: more.invites[0].code, relay: relay.url });
	const path = got.path;
	assert.equal(got.share.role, "viewer");
	assert.ok((await text(carla, path)).includes("Sunday: Belém."));
	const refused = await carla.call("file_replace", { path, old: "Sunday", new: "Monday" });
	assert.equal(refused.error?.code, "no_capability", JSON.stringify(refused));
	assert.match(refused.error.message, /viewer/);
	assert.equal((await carla.call("share_create", { path, note: { path: "/text", text: "Is Belém open on Sunday?" } })).error?.code, "no_capability", "a viewer leaves no notes");
	// Ana makes Carla a commenter
	const carlaAccount = (await shares(ana, NOTE))[0].with.find((m) => m.name === "Carla").account;
	assert.equal((await ana.call("share_create", { path: NOTE, set: { account: carlaAccount, role: "commenter" } })).error, undefined);
	assert.ok(await until(async () => (await shares(carla, path))[0].role === "commenter"), "Carla hears of her new role");
	assert.equal((await carla.call("share_create", { path, note: { path: "/text", text: "Is Belém open on Sunday?" } })).error, undefined);
	assert.ok(await until(async () => (await shares(ana, NOTE))[0].notes.some((n) => n.text === "Is Belém open on Sunday?" && n.by.name === "Carla")), "Ana sees the note");
	assert.equal((await text(ana, NOTE)).includes("Is Belém open"), false, "a note never touches the file");
	assert.equal((await carla.call("file_replace", { path, old: "Sunday", new: "Monday" })).error?.code, "no_capability", "a commenter does not change the file either");
	const note = (await shares(ana, NOTE))[0].notes[0];
	assert.equal((await ben.call("share_create", { path: benPath, note: { resolve: note.id } })).error?.code, "no_capability", "a note is resolved by whoever left it, or by the owner");
	assert.equal((await ana.call("share_create", { path: NOTE, note: { resolve: note.id } })).error, undefined);
	assert.ok(await until(async () => !!(await shares(carla, path))[0].notes[0]?.resolved));
});

test("an agent works within its person's role, until the owner mutes that one agent", async (t) => {
	if (without(t)) return;
	const scout = await signedIn(theirs, ben, "Scout", { made: ["fs.read:~/Shared with me", "fs.write:~/Shared with me"] });
	const done = await scout.call("file_replace", { path: benPath, old: "Sunday: Belém.", new: "Sunday: Belém, by tram 15." });
	assert.equal(done.error, undefined, JSON.stringify(done.error));
	assert.ok(await until(async () => (await text(ana, NOTE)).includes("by tram 15.")), "Ben's agent's change reaches Ana");
	const benAccount = (await shares(ana, NOTE))[0].with.find((m) => m.name === "Ben").account;
	assert.equal((await ana.call("share_create", { path: NOTE, set: { account: benAccount, agent: "scout", role: "muted" } })).error, undefined);
	assert.ok(await until(async () => (await shares(ben, benPath))[0].with.find((m) => m.name === "Ben").agents.scout === "muted"), "Ben's Core hears that Scout is muted");
	const muted = await scout.call("file_replace", { path: benPath, old: "by tram 15", new: "by tram 28" });
	assert.equal(muted.error?.code, "no_capability", JSON.stringify(muted));
	assert.match(muted.error.message, /muted/);
	assert.equal((await ben.call("file_replace", { path: benPath, old: "by tram 15", new: "by the 15" })).error, undefined, "Ben himself still edits");
	assert.ok(await until(async () => (await text(ana, NOTE)).includes("by the 15")));
});

test("an agent's ask to share waits for the person's press, and an agent never makes a link (S2)", async (t) => {
	if (without(t)) return;
	await ana.call("file_write", { path: "/Users/ana/Documents/Budget.md", content: "Flights 180\n" });
	const echo = await signedIn(mine, ana, "Echo", { made: ["fs.read:~/Documents", "fs.write:~/Documents"] });
	const link = await echo.call("share_create", { path: "/Users/ana/Documents/Budget.md", with: ["link"] });
	assert.equal(link.error?.code, "no_capability", JSON.stringify(link));
	const asked = await echo.call("share_create", { path: "/Users/ana/Documents/Budget.md", role: "viewer" });
	assert.equal(asked.error?.code, "needs_person", JSON.stringify(asked));
	assert.equal((await shares(ana, "/Users/ana/Documents/Budget.md")).length, 0, "nothing is shared until Ana says so");
	const sheet = await ana.notice((n) => n.id === asked.error.notification);
	assert.ok(sheet, "Ana is asked");
	assert.equal((await ana.call("notify_answer", { id: sheet.id, action: "yes" })).error, undefined);
	assert.ok(await until(async () => (await shares(ana, "/Users/ana/Documents/Budget.md")).length === 1, 5000), "pressed, the share is made");
	assert.equal((await echo.call("share_remove", { path: "/Users/ana/Documents/Budget.md" })).error?.code, "needs_person");
});

test("who is in a shared file is seen by the others", async (t) => {
	if (without(t)) return;
	const w = await ben.call("window_create", { file: benPath });
	await ben.call("window_focus", { id: w.id });
	assert.ok(await until(async () => (await shares(ana, NOTE))[0].here.some((h) => h.who.name === "Ben")), JSON.stringify((await shares(ana, NOTE))[0].here));
	await ben.call("window_close", { id: w.id });
	await ben.call("window_focus", { id: null }).catch(() => {});
	assert.ok(await until(async () => !(await shares(ana, NOTE))[0].here.some((h) => h.who.name === "Ben"), 5000), "and gone when he leaves");
});

test("a link opens the file for a guest in a browser: that file, in the link's role, and nothing else", async (t) => {
	if (without(t)) return;
	const door = async (path, { body, token } = {}) => (await fetch(`${relay.url}/relay/${path}`, { method: body ? "POST" : "GET", headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) })).json();
	const made = await ana.call("share_create", { path: NOTE, with: ["link"], role: "editor" });
	assert.equal(made.error, undefined, JSON.stringify(made.error));
	const code = made.link.code;
	// what the link says, before anyone says who they are
	const link = await door(`link?code=${code}`);
	assert.equal(link.owner, "Ana");
	assert.equal(link.role, "editor");
	assert.equal((await door("link?code=NOSUCHLINK")).error?.code, "not_found");
	// a guest: an account on the web Core, in the share by the link, with one window on the file
	const gia = await door("join", { body: { name: "Gia" } });
	const share = await door("accept", { body: { code }, token: gia.token });
	assert.equal(share.role, "editor");
	assert.equal((await door("guest/open", { body: { share: share.id } })).error?.code, "no_key", "no account, no window");
	const opened = await door("guest/open", { body: { share: share.id }, token: gia.token });
	assert.ok(opened.session && opened.window, JSON.stringify(opened));
	const g = (path, body) => door(`guest/${path}${path.includes("?") ? "&" : "?"}session=${opened.session}`, { body });
	const mirror = await g("mirror");
	assert.equal(mirror.person.name, "Gia");
	assert.equal(mirror.desktop.windows.length, 1, "the guest's desktop is its one window");
	assert.equal(mirror.desktop.windows[0].id, opened.window);
	assert.match(mirror.desktop.windows[0].frame, /^\/frame\//);
	assert.equal(mirror.desktop.windows[0].network, false, "the web Core fetches nothing for a link's page");
	assert.deepEqual([mirror.agents, mirror.notifications, mirror.tasks, mirror.accounts], [[], [], [], []], "and nothing of the web Core's own");
	const state = await g("state");
	const before = await text(ana, NOTE);
	assert.equal(state.state.text, before, JSON.stringify(state).slice(0, 300));
	// an editor's change lands, and reaches the owner's own Core
	const after = `${before}\nGia: I will bring the map.\n`;
	const done = await g("call", { tool: "window_change", input: { id: opened.window, baseRev: state.rev, ops: [textDiff("/text", before, after)] } });
	assert.equal(done.ok, true, JSON.stringify(done));
	assert.ok(await until(async () => (await text(ana, NOTE)).includes("Gia: I will bring the map.")), "the guest's change reaches Ana");
	assert.ok(await until(async () => (await text(ben, benPath)).includes("Gia: I will bring the map.")), "and Ben");
	const listed = (await g("call", { tool: "share_list", input: {} })).result;
	assert.equal(listed.shares.length, 1);
	assert.deepEqual([listed.shares[0].invites, listed.shares[0].link], [{}, null], "a guest sees no invitations and no link");
	assert.ok(listed.shares[0].with.some((m) => m.name === "Gia" && m.role === "editor"));
	// the session reaches that window and that file only
	const refused = [
		["file_read", { path: "/System/Art/wallpaper.jpg" }],
		["file_read", { path: `${state.file}/../../../Settings/Shell.shell` }],
		["file_list", { path: "/" }],
		["file_write", { path: state.file, content: "mine" }],
		["window_create", { file: state.file }],
		["window_change", { id: "w_someone_elses", ops: [] }],
		["window_close", { id: opened.window }],
		["agent_create", { name: "Mole" }],
		["share_create", { path: state.file, role: "editor" }],
		["share_create", { path: state.file, with: ["link"] }],
		["shell_customize", {}],
	];
	for (const [tool, input] of refused) assert.equal((await g("call", { tool, input })).error?.code, "no_capability", `${tool} ${JSON.stringify(input)}`);
	assert.equal((await door(`guest/mirror?session=${"0".repeat(48)}`)).error?.code, "no_key", "a session is a secret, not a guess");
	assert.equal((await door("guest/mirror")).error?.code, "no_key");
	assert.equal((await fetch(`${relay.url}/s/${code}`)).status, 200, "the link itself is a page");
	// its role is read at every call: lowered, the guest looks and no longer changes
	assert.equal((await ana.call("share_create", { path: NOTE, set: { account: gia.account, role: "viewer" } })).error, undefined);
	const now = await g("state");
	const lowered = await g("call", { tool: "window_change", input: { id: opened.window, baseRev: now.rev, ops: [textDiff("/text", now.state.text, `${now.state.text}!`)] } });
	assert.equal(lowered.error?.code, "no_capability", JSON.stringify(lowered));
	assert.equal((await g("call", { tool: "share_create", input: { path: state.file, note: { path: "", text: "May I?" } } })).error?.code, "no_capability", "a viewer leaves no notes");
	// taken out: the session is over
	assert.equal((await ana.call("share_remove", { path: NOTE, with: gia.account })).error, undefined);
	assert.ok(["not_found", "no_key"].includes((await g("mirror")).error?.code));
	assert.ok(["not_found", "no_key"].includes((await g("call", { tool: "share_list", input: {} })).error?.code));
});

/** A one page PDF saying `words`, written by hand: its page is object 3. */
function pdf(words) {
	const stream = `BT /F1 18 Tf 40 700 Td (${words}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 760] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let out = "%PDF-1.4\n";
	const at = [];
	objects.forEach((body, i) => {
		at.push(out.length);
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

test("a shared PDF goes with its bytes: the other Core opens it, a mark made there is written into the owner's file, and a new PDF follows", async (t) => {
	if (without(t)) return;
	if (!((await ana.boot()).core?.features ?? []).includes("pdf")) return t.skip("this Core has no PDFs");
	const PAPER = "/Users/ana/Documents/Paper.pdf";
	const bytes = async (person, path) => Buffer.from((await person.call("file_read", { path })).base64 ?? "", "base64");
	const first = pdf("The tram leaves at nine");
	assert.equal((await ana.call("file_write", { path: PAPER, base64: first.toString("base64") })).error, undefined);
	const made = await ana.call("share_create", { path: PAPER, relay: relay.url, with: [{ who: "Ben", role: "editor" }] });
	assert.equal(made.error, undefined, JSON.stringify(made.error));
	const taken = await ben.call("share_create", { accept: made.invites[0].code, relay: relay.url });
	assert.equal(taken.error, undefined, JSON.stringify(taken.error));
	const his = taken.path;
	assert.ok((await bytes(ben, his)).equals(first), "Ben has the PDF, byte for byte");
	// Ben marks it: his Core writes the mark into his file, and Ana's Core into hers
	const opened = await ben.call("window_create", { file: his });
	assert.equal(opened.error, undefined, JSON.stringify(opened.error));
	const mark = { p: 3, k: "highlight", c: "#ffd60a", q: [[40, 718, 250, 718, 40, 696, 250, 696]], text: "The tram leaves at nine", note: "Is it still nine?", as: "Ben", at: Date.now() };
	assert.equal((await ben.call("window_change", { id: opened.id, ops: [{ op: "add", path: "/marks", value: { m1: mark } }] })).error, undefined);
	assert.ok(await until(async () => ((b) => b.length > first.length && b.subarray(0, first.length).equals(first) && b.includes("/Highlight") && b.includes("Is it still nine?"))(await bytes(ana, PAPER))), "Ana's file is the PDF as it came, with Ben's highlight after it");
	// a private share of a PDF is refused in words, not made and broken
	const OTHER = "/Users/ana/Documents/Other paper.pdf";
	await ana.call("file_write", { path: OTHER, base64: pdf("Another paper").toString("base64") });
	const sealed = await ana.call("share_create", { path: OTHER, private: true, with: [{ who: "Ben", role: "viewer" }] });
	assert.equal(sealed.error?.code, "invalid_state", JSON.stringify(sealed));
	assert.match(sealed.error.message, /privately yet/);
	// Ana puts a new PDF in its place: its bytes reach Ben before the change that names them
	const second = pdf("The tram leaves at ten");
	assert.equal((await ana.call("file_write", { path: PAPER, base64: second.toString("base64") })).error, undefined);
	assert.ok(await until(async () => (await bytes(ben, his)).equals(second)), "Ben's file is the new PDF");
	assert.equal((await ana.call("share_remove", { path: PAPER })).error, undefined);
});

test("a member taken out keeps the file as it was and gets no more; ending a share ends it for all", async (t) => {
	if (without(t)) return;
	const carlaPath = (await shares(carla))[0].path;
	const carlaAccount = (await shares(ana, NOTE))[0].with.find((m) => m.name === "Carla").account;
	assert.equal((await ana.call("share_remove", { path: NOTE, with: carlaAccount })).error, undefined);
	assert.ok(await until(async () => (await shares(carla, carlaPath))[0]?.ended === true), "Carla's Core hears she is out");
	const kept = await text(carla, carlaPath);
	await ana.call("file_replace", { path: NOTE, old: "# Trip to Lisbon", new: "# Lisbon" });
	assert.ok(await until(async () => (await text(ben, benPath)).startsWith("# Lisbon")));
	await sleep(300);
	assert.equal(await text(carla, carlaPath), kept, "what changes later does not reach her");
	assert.equal((await ben.call("share_remove", { path: benPath, with: "anyone" })).error?.code, "no_capability", "only the owner takes people out");
	assert.equal((await ana.call("share_remove", { path: NOTE })).error, undefined);
	assert.equal((await shares(ana, NOTE)).length, 0);
	assert.ok(await until(async () => (await shares(ben, benPath))[0]?.ended === true), "Ben's Core hears the share ended");
	assert.ok((await text(ben, benPath)).startsWith("# Lisbon"), "his copy stays");
	void textDiff;
});
