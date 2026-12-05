// A person's files in a browser (spec §8.5): signed in to their account on Zimmo Cloud, a person
// sees the files their machines sync and those shared with them, opens one, changes it, and takes
// one out to keep. One Core is the cloud; Ana and Ben have a machine each. The browser is the
// suite's own (cookies kept as a browser keeps them); rounds of sync are run by hand.
//
// What is judged from outside: the list is the account's own and nobody else's; a file opened is
// one window on that one file, and a change made there reaches the person's machine, as a change
// on the machine reaches the open page; a file shared to look at cannot be changed here either;
// a file is handed out only as something to save, never as a page; signing out ends every open
// page. The reference build has no cloud; there every case is skipped.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { Core, Person, textDiff, writeApp } from "../lib/world.mjs";
import { Browser } from "../lib/cloud.mjs";

let cloud, ana, ben, has;
const made = [];
const without = (t) => !has && (t.skip("this Core has no Zimmo Cloud"), true);
const PASS = "open sesame, slowly";
const ANA = "ana@example.com";
const BEN = "ben@example.com";

const now = async (...people) => {
	for (const p of people) {
		const out = await p.cloud({ do: "sync" });
		assert.equal(out.status, 200, JSON.stringify(out.body));
		assert.equal(out.body.sync.last?.error, undefined, out.body.sync.last?.error);
	}
};
const read = async (person, file) => (await person.call("file_read", { path: file })).content;

async function machine(name, email) {
	const core = await Core.start({ env: { ZIMMO_SYNC_MANUAL: "1" } });
	made.push(core);
	const person = new Person(core, { device: "desktop" });
	const out = await person.setup({ name, email, password: PASS, cloud: cloud.url });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	person.core = core;
	return person;
}
/** A browser signed in to an account on the cloud. */
async function signedIn(email) {
	const browser = new Browser(cloud);
	assert.equal((await browser.login(email, PASS)).status, 200);
	return browser;
}
/** The doors of one open page, by its session's secret. */
const page = (opened) => async (door, body) => (await fetch(`${cloud.url}/relay/guest/${door}${door.includes("?") ? "&" : "?"}session=${opened.session}`, { method: body ? "POST" : "GET", headers: body ? { "content-type": "application/json" } : {}, body: body && JSON.stringify(body) })).json();
const fileOf = async (browser, path) => (await browser.get("files")).body.files.find((f) => f.path === path);

before(async () => {
	cloud = await Core.start({ env: { ZIMMO_RELAY: "1", ZIMMO_PORT: "4641" } });
	made.push(cloud);
	has = ((await (await fetch(`${cloud.url}/api/boot`)).json()).core?.features ?? []).includes("cloud");
	if (!has) return;
	ana = await machine("Ana Reis", ANA);
	ben = await machine("Ben Okoro", BEN);
	await ana.call("file_write", { path: "~/Documents/Trip.md", content: "# Trip\n\nFriday: arrive.\n" });
	await ana.call("file_write", { path: "~/Documents/Plans/Week.md", content: "Monday.\n" });
	await ana.call("file_write", { path: "~/Desktop/page.html", content: "<script>document.title = 'ran'</script><h1>A page of mine</h1>" });
	await ben.call("file_write", { path: "~/Documents/Recipes.md", content: "Soup.\n" });
	await now(ana, ben);
});
after(async () => {
	for (const core of made) await core?.destroy();
});

test("signed in, a person sees their own files, by folder, and nobody else's", async (t) => {
	if (without(t)) return;
	assert.equal((await new Browser(cloud).get("files")).status, 401, "nobody signed in, no files");
	const browser = await signedIn(ANA);
	const out = (await browser.get("files")).body;
	assert.deepEqual(out.files.map((f) => f.path).sort(), ["Desktop/page.html", "Documents/Plans/Week.md", "Documents/Trip.md"]);
	const trip = out.files.find((f) => f.path === "Documents/Trip.md");
	assert.deepEqual([trip.role, trip.size], ["owner", 24]);
	assert.match(trip.by, /^ZimmoOS on /, "which machine last changed it, by its name");
	assert.match(trip.id, /^f_[0-9a-f]{16}$/);
	assert.deepEqual([out.usage.files, out.usage.bytes > 0, out.usage.quota > out.usage.bytes], [3, true, true]);
	assert.deepEqual((await (await signedIn(BEN)).get("files")).body.files.map((f) => f.path), ["Documents/Recipes.md"]);
});

test("a file opens as one window on that one file; what is changed there reaches the machine, and back", async (t) => {
	if (without(t)) return;
	const browser = await signedIn(ANA);
	const trip = await fileOf(browser, "Documents/Trip.md");
	const opened = (await browser.post("files/open", { id: trip.id })).body;
	assert.ok(opened.session && opened.window, JSON.stringify(opened));
	assert.deepEqual([opened.role, opened.name, opened.home], ["owner", "Trip.md", true]);
	const g = page(opened);
	const mirror = await g("mirror");
	assert.equal(mirror.person.name, "Ana Reis");
	assert.equal(mirror.desktop.windows.length, 1);
	assert.equal(mirror.desktop.windows[0].network, false, "the cloud fetches nothing for a page");
	assert.deepEqual([mirror.agents, mirror.notifications, mirror.tasks], [[], [], []]);
	const state = await g("state");
	assert.equal(state.state.text, "# Trip\n\nFriday: arrive.\n");
	// changed in the browser: on the machine at its next round
	const after = "# Trip\n\nFriday: arrive.\nSaturday: written in a browser.\n";
	const done = await g("call", { tool: "window_change", input: { id: opened.window, baseRev: state.rev, ops: [textDiff("/text", state.state.text, after)] } });
	assert.equal(done.ok, true, JSON.stringify(done));
	await now(ana);
	assert.equal(await read(ana, "~/Documents/Trip.md"), after);
	// changed on the machine: in the open page
	await ana.call("file_write", { path: "~/Documents/Trip.md", content: `${after}Sunday: written at home.\n` });
	await now(ana);
	assert.equal((await g("state")).state.text, `${after}Sunday: written at home.\n`);
	assert.match((await fileOf(browser, "Documents/Trip.md")).by, /^ZimmoOS on /);
	// the page reaches that window and that file only
	const week = await fileOf(browser, "Documents/Plans/Week.md");
	for (const [tool, input] of [
		["file_read", { path: state.file.replace("Trip.md", "Plans/Week.md") }],
		["file_read", { path: "/System/Art/wallpaper.jpg" }],
		["file_list", { path: "/" }],
		["file_write", { path: state.file, content: "mine" }],
		["window_create", { file: state.file }],
		["window_close", { id: opened.window }],
		["share_create", { path: state.file, people: [{ who: BEN, role: "editor" }] }],
		["agent_create", { name: "Mole" }],
	]) {
		assert.equal((await g("call", { tool, input })).error?.code, "no_capability", `${tool} ${JSON.stringify(input)}`);
	}
	assert.ok(week.id !== trip.id);
	assert.equal((await fetch(`${cloud.url}/f/${trip.id}`)).status, 200, "the file's address is a page");
	// a session is a secret, not a guess; and another account's sign-in opens nothing of hers
	assert.equal((await page({ session: "0".repeat(48) })("mirror")).error?.code, "no_key");
	const his = await signedIn(BEN);
	assert.equal((await his.post("files/open", { id: trip.id })).status, 404);
	assert.equal((await his.get(`files/raw?id=${trip.id}`)).status, 404);
	assert.equal((await new Browser(cloud).post("files/open", { id: trip.id })).status, 401);
});

test("a file is handed out only as something to save, never as a page", async (t) => {
	if (without(t)) return;
	const browser = await signedIn(ANA);
	const file = await fileOf(browser, "Desktop/page.html");
	const cookie = [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	const res = await fetch(`${cloud.url}/cloud/api/files/raw?id=${file.id}`, { headers: { cookie } });
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "<script>document.title = 'ran'</script><h1>A page of mine</h1>");
	assert.match(res.headers.get("content-disposition"), /^attachment; filename\*=UTF-8''page\.html$/);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff");
	assert.match(res.headers.get("content-security-policy"), /sandbox/);
	assert.equal(res.headers.get("cache-control"), "no-store");
	// a page of another site cannot make this browser open or change anything
	const cross = await browser.post("files/open", { id: file.id }, { headers: { origin: "https://elsewhere.example" } });
	assert.equal(cross.status, 403);
});

test("a file shared with the account is under Shared with me in the browser too, and a viewer cannot change it there", async (t) => {
	if (without(t)) return;
	assert.equal((await ana.call("share_create", { path: "~/Documents/Trip.md", people: [{ who: BEN, role: "viewer" }] })).error, undefined);
	const his = await signedIn(BEN);
	const theirs = await fileOf(his, "Documents/Trip.md");
	assert.deepEqual([theirs.role, theirs.owner.name], ["viewer", "Ana Reis"]);
	assert.equal(theirs.people, undefined, "who else it is shared with is its owner's to know");
	const opened = (await his.post("files/open", { id: theirs.id })).body;
	assert.deepEqual([opened.role, opened.owner], ["viewer", "Ana Reis"]);
	const g = page(opened);
	const state = await g("state");
	const tried = await g("call", { tool: "window_change", input: { id: opened.window, baseRev: state.rev, ops: [textDiff("/text", state.state.text, "Ben was here.\n")] } });
	assert.equal(tried.error?.code, "no_capability", JSON.stringify(tried));
	// made an editor, his change in the browser reaches Ana's machine
	await ana.call("share_create", { path: "~/Documents/Trip.md", people: [{ who: BEN, role: "editor" }] });
	const text = `${state.state.text}Ben: I will bring the map.\n`;
	const done = await g("call", { tool: "window_change", input: { id: opened.window, baseRev: state.rev, ops: [textDiff("/text", state.state.text, text)] } });
	assert.equal(done.ok, true, JSON.stringify(done));
	await now(ana);
	assert.equal(await read(ana, "~/Documents/Trip.md"), text);
	// taken back, the open page is over
	await ana.call("share_remove", { path: "~/Documents/Trip.md" });
	assert.equal((await g("mirror")).error?.code, "not_found");
	assert.equal(await fileOf(his, "Documents/Trip.md"), undefined);
});

test("a file of an app of the person's own is listed, and kept by downloading: the cloud has none of their apps to open it in", async (t) => {
	if (without(t)) return;
	writeApp(ana.core, "~/Drafts/fitness.app", {
		"manifest.json": JSON.stringify({ id: "you.fitness", name: "Fitness", opens: [{ ext: ".fitness", role: "edit" }], creates: { ext: ".fitness", state: { rows: [] } }, entry: "index.html", file: { codec: "json" }, capabilities: [] }),
		"index.html": "<h1>Fitness</h1><button>Add</button><script>zimmo.expose({})</script>",
	});
	await ana.call("app_write", { folder: "~/Drafts/fitness.app" });
	const w = await ana.call("window_create", { app: "you.fitness", title: "Log", state: { rows: [{ what: "Walk", km: 2 }] } });
	assert.equal((await ana.call("window_arrange", { id: w.id, path: "~/Documents/Log.fitness" })).error, undefined);
	await ana.call("window_close", { id: w.id });
	await now(ana);
	const browser = await signedIn(ANA);
	const log = await fileOf(browser, "Documents/Log.fitness");
	assert.match(log.app, /^you\.fitness/);
	const tried = await browser.post("files/open", { id: log.id });
	assert.equal(tried.body.error?.code, "cannot_open", JSON.stringify(tried.body));
	assert.match(tried.body.error.message, /on your ZimmoOS/);
	const cookie = [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	const kept = await (await fetch(`${cloud.url}/cloud/api/files/raw?id=${log.id}`, { headers: { cookie } })).json();
	assert.deepEqual(kept, { rows: [{ what: "Walk", km: 2 }] });
});

test("signing out ends every page that sign-in opened; a deleted file's page is over too", async (t) => {
	if (without(t)) return;
	const browser = await signedIn(ANA);
	const other = await signedIn(ANA);
	const week = await fileOf(browser, "Documents/Plans/Week.md");
	const mine = page((await browser.post("files/open", { id: week.id })).body);
	const theirs = page((await other.post("files/open", { id: week.id })).body);
	assert.equal((await mine("mirror")).person.name, "Ana Reis");
	await browser.post("auth/logout", {});
	assert.equal((await mine("mirror")).error?.code, "no_key", "this browser's page is over");
	assert.equal((await theirs("mirror")).person.name, "Ana Reis", "the other browser's is not");
	await ana.call("file_delete", { path: "~/Documents/Plans/Week.md" });
	await now(ana);
	assert.equal((await theirs("mirror")).error?.code, "invalid_state", "deleted on a machine, the file is no longer here to open");
	assert.equal(await fileOf(other, "Documents/Plans/Week.md"), undefined);
});
