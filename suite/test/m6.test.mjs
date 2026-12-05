// Milestone M6: commits side by side and rollback, parts, publishing and fetching with git, backends and jobs.
//
// The reference build's test/m6.test.mjs, case for case. Repositories are bare folders, not GitHub:
// the Core is started with ZIMMO_GIT_BASE. Scout and Echo are real agents signed in over MCP; "another
// machine" is a second Core on a root of its own.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { scratch, SCRATCH } from "../lib/core.mjs";
import { desktop, signedIn, until, contractsHeld } from "../lib/world.mjs";

const repos = scratch("repos");
const escape = path.join(SCRATCH, `backend-escape-${process.pid}.txt`); // where a backend must not be able to write
let core, person, stream, scout, echo;
const tally = "github.com/scout/tally";
const folder = "~/Agents/scout/tally.app";
const write = (file, text) => core.write(`${folder}/${file}`, text);
const manifest = (more = {}) => JSON.stringify({ id: tally, name: "Tally", label: "v1", opens: [{ ext: ".tally", role: "edit" }], creates: { ext: ".tally", state: { count: 0 } }, capabilities: [], ...more });
const text = async (res) => (await res).text();
const json = async (res) => (await res).json();
/** The app as it is installed now: its commit, whether it is switched off. */
const installed = () => person.app(tally);

before(async () => {
	({ core, person, stream } = await desktop({ env: { ZIMMO_GIT_BASE: repos } }));
	core.extra.push(repos);
	scout = await signedIn(core, person, "Scout", { made: ["backend.run"] });
	write("manifest.json", manifest());
	write("index.html", "<h1>Tally one</h1><button>Count</button><script>zimmo.expose({})</script>");
});
after(async () => {
	stream?.close();
	await core?.destroy();
	fs.rmSync(repos, { recursive: true, force: true });
	fs.rmSync(escape, { force: true });
});

let first, second, file;
test("every commit of an app is kept; a file stays on the commit that made it until it is updated", async () => {
	first = (await scout.call("app_write", { folder })).commit;
	const w = await person.call("window_create", { app: tally, title: "Scores" });
	file = w.file;
	assert.equal(w.app, `${tally}@${first}`);
	write("index.html", "<h1>Tally two</h1><button>Count</button><script>zimmo.expose({})</script>");
	second = (await scout.call("app_write", { folder })).commit;
	assert.notEqual(second, first);
	assert.deepEqual((await scout.call("app_rollback", { app: tally, list: true })).versions.map((v) => [v.commit, v.current]), [[first, false], [second, true]]);
	// the open window and its file still run the first commit's code
	assert.match(await text(person.inFrame(w.id, "index.html")), /Tally one/);
	const meta = await person.call("file_meta", { path: file });
	assert.deepEqual(meta.update, { from: first, to: second }, "the info panel can offer Update app");
	await person.call("file_bind", { path: file, app: tally });
	assert.match(await text(person.inFrame(w.id, "index.html")), /Tally two/);
	assert.equal((await person.call("file_meta", { path: file })).update, null);
});

test("rollback makes an earlier commit the current one; only the author or the person may", async () => {
	echo = await signedIn(core, person, "Echo");
	assert.equal((await echo.call("app_rollback", { app: tally })).error.code, "no_capability");
	assert.equal((await scout.call("app_rollback", { app: tally })).commit, first);
	assert.equal((await installed()).commit, first);
	const fresh = await person.call("window_create", { app: tally, title: "Later" });
	assert.equal(fresh.app, `${tally}@${first}`, "new files use the commit rolled back to");
	assert.equal((await person.call("file_meta", { path: file })).app, `${tally}@${second}`, "files bound to a commit stay on theirs");
	await scout.call("app_rollback", { app: tally, commit: second });
});

test("undoing a task that installed a new version goes back to the one before", async () => {
	const made = await person.call("task_create", { text: "@scout make the tally nicer" });
	write("index.html", "<h1>Tally three</h1><button>Count</button><script>zimmo.expose({})</script>");
	const third = (await scout.call("app_write", { folder })).commit;
	assert.equal((await installed()).commit, third);
	await person.call("task_undo", { id: made.task });
	assert.equal((await installed()).commit, second);
	assert.equal((await installed()).disabled, false);
});

test("parts: an agent writes one into its own catalog, versioned, and a page's frame can load it", async () => {
	assert.match((await scout.call("part_write", { name: "Meter", source: "function x() {}" })).error.message, /export default/);
	const made = await scout.call("part_write", { name: "Meter", about: "A bar for a number", source: `export default function (node, api) { const el = api.h("div", { role: "meter", "aria-label": api.text(node.label) }); el.textContent = api.value(node.value); return el; }` });
	assert.equal(made.part, "agent/scout/Meter");
	const page = await person.call("window_create", { app: "zimmo.page", title: "Uses a part", state: { catalog: "zimmo/basic@1", spec: { type: "agent/scout/Meter", label: "Budget", value: 3 }, data: {} } });
	assert.match(await text(person.inFrame(page.id, "@part/agent/scout/Meter.js")), /role: "meter"/);
	const next = await scout.call("part_write", { name: "Meter", source: `export default (node, api) => api.h("meter", { "aria-label": "v2" })` });
	assert.notEqual(next.commit, made.commit);
	assert.equal((await scout.call("part_rollback", { part: "agent/scout/Meter" })).commit, made.commit);
	assert.equal((await echo.call("part_disable", { part: "agent/scout/Meter" })).error.code, "no_capability");
	await scout.call("part_disable", { part: "agent/scout/Meter" });
	assert.equal((await person.inFrame(page.id, "@part/agent/scout/Meter.js")).status, 404, "switched off, it loads nowhere");
	assert.deepEqual((await scout.call("part_list")).parts.map((p) => [p.part, p.disabled, p.commits]), [["agent/scout/Meter", true, 2]]);
});

test("publishing: an agent's publish waits for the person, and the scan stops secrets", async () => {
	write("config.js", `const apiKey = "sk-abcdefghijklmnopqrstuvwxyz123456";`);
	await scout.call("app_write", { folder });
	const asked = await scout.call("app_publish", { app: tally });
	assert.equal(asked.error.code, "needs_person");
	assert.match(asked.error.findings[0].what, /API key/);
	const ask = await person.notice((n) => n.id === asked.error.notification);
	assert.equal(ask.kind, "publish");
	assert.match(ask.body, /an API key \(config.js, line 1\)/);
	await person.call("notify_answer", { id: ask.id, action: "no" });
	// with the secret gone, the person publishes it themself
	core.remove(`${folder}/config.js`);
	await scout.call("app_write", { folder });
	const out = await person.call("app_publish", { app: tally });
	assert.equal(out.author, "Scout (agent of Ana)", "the commit says who wrote it");
	assert.match(out.commit, /^[a-f0-9]{7}$/);
	assert.ok(fs.existsSync(path.join(repos, "scout/tally.git/HEAD")));
	assert.equal((await installed()).commit, out.commit, "the app's version is now its git commit");
});

test("fetching installs exactly the commit asked for, with capabilities cut to the installer's", async () => {
	const published = (await installed()).commit;
	// another machine: a fresh Core with the same repositories
	const there = await desktop({ name: "Bo", env: { ZIMMO_GIT_BASE: repos } });
	try {
		const got = await there.person.raw("app_fetch", { app: `${tally}@${published}` });
		assert.ok(got.ok, JSON.stringify(got.error));
		assert.deepEqual([got.result.commit, got.result.publisher, got.result.commitAuthor], [published, "scout", "Scout (agent of Ana)"]);
		assert.equal((await there.person.app(tally)).commit, published);
		assert.equal((await there.person.call("app_fetch", { app: "github.com/scout/nothing@abc1234" })).error.code, "not_found");
		await contractsHeld(there.person, there.stream);
	} finally {
		there.stream.close();
		await there.core.destroy();
	}
});

test("a backend runs as the app, with the app's key and reach, inside a sandbox", async (t) => {
	write("manifest.json", manifest({ label: "v4", backend: { run: "node main.mjs", idleMinutes: 10, jobs: true }, capabilities: ["fs.read:/Users/ana/Documents/Tally", "fs.write:/Users/ana/Documents/Tally"] }));
	write("main.mjs", `import fs from "node:fs";
const { call, serve, dataDir } = await import(process.env.ZIMMO_LIB);
const tried = (fn) => { try { fn(); return "done"; } catch (err) { return err.code; } };
serve({
	"/who": async () => ({ who: (await call("session_status")).you }),
	"/count": async (body) => (await call("file_write", { path: "~/Documents/Tally/total.md", content: "Total " + body.n })),
	"/reach": async () => ({
		own: tried(() => fs.writeFileSync(dataDir + "/cache.txt", "x")),
		outside: tried(() => fs.writeFileSync(${JSON.stringify(escape)}, "x")),
		persons: tried(() => fs.readFileSync(${JSON.stringify(core.host("~/Documents/secret.md"))}, "utf8")),
		elsewhere: await call("file_read", { path: "~/Documents/secret.md" }).then(() => "read", (err) => err.code),
		web: await fetch("https://example.com").then(() => "reached", () => "refused"),
	}),
});
console.log("tally backend up");
`);
	await person.call("file_write", { path: "~/Documents/secret.md", content: "the person's own" });
	// Scout holds fs.write on Documents/Tally for this: an app's reach is cut to its author's
	await person.call("agent_manage", { do: "update", id: "scout", capabilities: ["backend.run", "fs.read:~/Documents/Tally", "fs.write:~/Documents/Tally"] });
	await scout.call("app_write", { folder });
	const w = await person.call("window_create", { app: tally, title: "With a backend" });
	// the window's fetch("backend/…") starts it
	const who = await json(person.inFrame(w.id, "backend/who"));
	assert.equal(who.who, `app:${tally}`, "it acts as the app, not as Scout");
	const counted = await json(person.inFrame(w.id, "backend/count", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: 7 }) }));
	assert.equal(counted.created, true);
	assert.equal((await person.call("file_history", { path: "~/Documents/Tally/total.md" })).history[0].by, "Tally (app)", "its change is credited to the app");
	const reach = await json(person.inFrame(w.id, "backend/reach"));
	assert.equal(reach.own, "done", "it writes its own data folder");
	assert.equal(reach.elsewhere, "no_capability", "the Core refuses what the app does not hold");
	const status = await scout.call("app_backend", { app: tally, do: "status" });
	t.diagnostic(status.sandboxed ? "the backend ran in a sandbox: its reach outside was checked" : "this Core has no sandbox here: the backend's reach outside was not checked");
	if (status.sandboxed) assert.deepEqual([reach.outside, reach.persons, reach.web], ["EPERM", "EPERM", "refused"], "the sandbox: no writes outside, no reading the person's files, no web");
	assert.match((await scout.call("app_logs", { app: tally })).lines[0].line, /tally backend up/);
	assert.equal(status.running, true);
});

test("jobs are listed with their budget and can be stopped; Stop halts an agent's backends", async () => {
	const running = async () => (await person.call("app_backend", { app: tally, do: "status" })).running;
	await scout.call("app_backend", { app: tally, do: "stop" });
	assert.equal(await until(async () => !(await running())), true, "the backend ended when it was stopped");
	assert.equal((await scout.call("app_backend", { app: tally, do: "start", job: true })).error.capability, "job.long");
	const job = await person.call("app_backend", { app: tally, do: "start", job: true });
	assert.equal(job.budgetHours, 8);
	const jobs = (await person.call("job_list")).jobs;
	assert.deepEqual(jobs.map((j) => [j.app, j.budgetHours]), [[tally, 8]]);
	await person.call("agent_manage", { do: "stop", id: "scout" });
	assert.equal(await until(async () => !(await running())), true, "Stop on Scout stops the backend of the app Scout wrote");
	await person.call("agent_manage", { do: "resume", id: "scout" });
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
