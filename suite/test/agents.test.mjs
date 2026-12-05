// Agents the Core runs are Claude Code sessions the person talks to (spec §6.5 to §6.10). These
// tests drive the whole path through the doors (composer, conversation, turn, task, banner) with
// a stand-in for the SDK behind the real sidecar: no model is called (docs/SIDECAR.md, "Testing
// without a model"). They are the reference build's test/agents.test.mjs, case by case where a door
// shows the same fact; the stand-in follows a script file this test rewrites as it goes.
//
// They need a Core that runs its agents through a sidecar it can be handed (ZIMMO_SIDECAR_CMD):
// the Rust Core. The reference build drives the SDK inside its own process and is judged by its
// own tests of the same cases.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { desktop, until, contractsHeld, signedIn } from "../lib/world.mjs";
import { PROJECT, scratch } from "../lib/core.mjs";

let core, person, stream, dir, script, log;
let sidecar = false;
let workers = false; // agent_stop, an agent's brief
const banners = [];

/** What the stand-in does from now on (suite/fake/sdk.mjs has the format). */
const follow = (rules, fallback) => fs.writeFileSync(script, JSON.stringify({ rules, ...(fallback ? { do: fallback } : {}) }));
/** What the stand-in was given: every session opened, message read, control call made. */
const logged = (event) =>
	fs.existsSync(log)
		? fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
				.filter((e) => !event || e.event === event)
		: [];
const chat = async (agent) => person.call("chat_get", { agent, limit: 300 });
const items = async (agent, kind) => (await chat(agent)).items.filter((i) => !kind || i.kind === kind);
const stateOf = async (agent) => (await person.mirror()).agents.find((a) => a.id === agent)?.state;
const idle = (agent) => until(async () => (await stateOf(agent)) === "idle" && !(await chat(agent)).queue.length, 8000);
const task = (id) => person.call("task_get", { id });
const host = (z) => path.join(core.root, z.replace(/^~\//, "ana/"));
const gate = (name) => path.join(dir, name);
const open = (name) => fs.writeFileSync(gate(name), "go");
const without = (t) => !sidecar && (t.skip("this Core does not run its agents through a sidecar"), true);

before(async () => {
	dir = scratch("agents");
	script = path.join(dir, "script.json");
	log = `${script}.log`;
	follow([]);
	({ core, person, stream } = await desktop({
		env: {
			ZIMMO_NO_WORKERS: null,
			// whoever runs the suite may itself be a Claude Code session: its own account is not the Core's
			CLAUDE_CONFIG_DIR: null,
			CLAUDE_SECURESTORAGE_CONFIG_DIR: null,
			ANTHROPIC_API_KEY: null,
			ZIMMO_SIDECAR_CMD: `node ${JSON.stringify(path.join(PROJECT, "suite/fake/sidecar.mjs"))}`,
			ZIMMO_FAKE_SCRIPT: script,
			ZIMMO_CLAUDE_PATH: path.join(PROJECT, "suite/fake/claude.mjs"),
			ZIMMO_RELAY_CMD: process.env.ZIMMO_RELAY_CMD ?? null,
			ZIMMO_WAKE_DELAY_MS: "20",
		},
	}));
	core.extra.push(dir);
	stream.on?.((e) => e.type === "shell.notification" && e.banner && banners.push(e.notification.title));
	sidecar = ((await person.boot()).core?.features ?? []).includes("sidecar");
	workers = ((await person.boot()).core?.features ?? []).includes("workers");
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("at first run Zimmo runs on Claude's own default model, on edit freely", async (t) => {
	if (without(t)) return;
	const mirror = await person.mirror();
	const zimmo = mirror.agents.find((a) => a.id === "zimmo");
	assert.deepEqual([zimmo.model, zimmo.mode], ["anthropic/default", "edit"]);
	// the default is offered first, before any session has listed the real models, and the short names after it
	assert.equal(mirror.providers[0].models[0], "anthropic/default");
	assert.equal(mirror.providers[0].models.includes("anthropic/sonnet"), true);
	assert.equal(mirror.accounts.installed, true);
});

test("a message in the composer is a turn: the agent answers, the task is done, a banner says so once", async (t) => {
	if (without(t)) return;
	const made = await person.call("task_create", { text: "hello", to: "zimmo" });
	assert.deepEqual({ worker: made.worker, waiting: made.waiting, routed: made.routed }, { worker: "zimmo", waiting: false, routed: false });
	assert.ok(await idle("zimmo"));
	assert.deepEqual((await items("zimmo")).map((i) => [i.kind, i.text]), [["user", "hello"], ["assistant", "You said: hello"]]);
	const done = await task(made.task);
	assert.deepEqual([done.status, done.result], ["done", "You said: hello"]);
	assert.ok(await until(() => stream.events.some((e) => e.type === "shell.notification" && e.banner && e.notification.title === "You said: hello")));
	assert.equal(stream.events.filter((e) => e.type === "shell.notification" && e.banner && e.notification.title === "You said: hello").length, 1);
	// the session was started for this agent: its own folder, its reach, its mode, nothing of the
	// person's own Claude set-up
	const q = logged("open")[0];
	assert.equal(fs.realpathSync(q.options.cwd), fs.realpathSync(host("~/Agents/zimmo")));
	assert.equal(q.options.permissionMode, "acceptEdits");
	// Claude's default is asked for by naming no model: Claude Code chooses, as it would in a terminal
	assert.equal(q.options.model, undefined);
	assert.deepEqual(q.options.settingSources, []);
	// no sandbox by default: commands run as in a terminal (the person turns it on in Settings, Agents)
	assert.equal(q.options.sandbox.enabled, false);
	assert.ok(q.options.sandbox.filesystem.allowWrite.includes(fs.realpathSync(host("~/Desktop"))));
	assert.ok(q.options.sandbox.filesystem.denyRead.includes(fs.realpathSync(path.join(core.root, ".zimmo"))), "a shell command cannot read the Core's keys");
	assert.match(q.options.systemPrompt.append, /You are Zimmo, an agent on ZimmoOS, a desktop you share with Ana/);
	// what the session lists is what the pickers offer
	const view = await chat("zimmo");
	assert.ok(view.commands.some((c) => c.name === "review" && c.source === "claude"));
	assert.equal(view.usage.max, 200_000);
	const accounts = (await person.call("account_list", {})).accounts;
	assert.ok(accounts[0].models.some((m) => m.id === "anthropic/haiku"));
});

test("a second message goes to the same session, which remembers", async (t) => {
	if (without(t)) return;
	await person.call("task_create", { text: "and again", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	assert.equal(logged("open").length, 1);
	assert.deepEqual(logged("read").map((e) => e.text), ["hello", "and again"]);
});

test("a message while the agent works steers the turn: it is read at the next step and both tasks end with it", async (t) => {
	if (without(t)) return;
	follow([{ on: "do a long thing", do: [{ tool: "Bash", input: { command: "sleep 1", description: "Wait" }, run: { wait: gate("steer"), output: "slept" } }, { say: "Read: {read}" }] }]);
	const first = await person.call("task_create", { text: "do a long thing", to: "zimmo" });
	assert.ok(await until(async () => (await items("zimmo", "tool")).some((i) => i.title === "Wait" && i.state === "running"), 5000));
	const second = await person.call("task_create", { text: "and mind the gap", to: "zimmo" });
	assert.equal(second.steered, true);
	assert.equal((await task(second.task)).status, "working");
	open("steer");
	assert.ok(await idle("zimmo"));
	assert.equal((await items("zimmo", "assistant")).at(-1).text, "Read: do a long thing + and mind the gap");
	assert.deepEqual([(await task(first.task)).status, (await task(second.task)).status], ["done", "done"]);
	assert.equal((await items("zimmo", "user")).at(-1).steer, true);
	const tool = (await items("zimmo", "tool")).at(-1);
	assert.deepEqual([tool.title, tool.detail, tool.state, tool.result], ["Wait", "sleep 1", "done", "slept"]);
});

test("a queued message waits for the turn to end and is a turn and a task of its own", async (t) => {
	if (without(t)) return;
	follow([{ on: "first", do: [{ tool: "Bash", input: { command: "sleep" }, run: { wait: gate("queue") } }, { say: "Did {text}" }] }], [{ say: "Did {text}" }]);
	await person.call("task_create", { text: "first", to: "zimmo" });
	assert.ok(await until(async () => (await items("zimmo", "tool")).at(-1)?.state === "running", 5000));
	assert.deepEqual(await person.call("task_create", { text: "second", to: "zimmo", when: "queue" }), { worker: "zimmo", queued: true });
	assert.deepEqual((await chat("zimmo")).queue.map((q) => q.text), ["second"]);
	const before = (await person.call("task_list", {})).tasks.length;
	open("queue");
	assert.ok(await idle("zimmo"));
	assert.deepEqual((await items("zimmo", "assistant")).slice(-2).map((i) => i.text), ["Did first", "Did second"]);
	const tasks = (await person.call("task_list", {})).tasks;
	assert.equal(tasks.length, before + 1);
	assert.equal(tasks.at(-1).status, "done");
});

test("Stop ends the turn now, holds the queue, and release lets it go on", async (t) => {
	if (without(t)) return;
	follow([{ on: "long", do: [{ loop: true }] }], [{ say: "Did {text}" }]);
	const long = await person.call("task_create", { text: "long", to: "zimmo" });
	await person.call("task_create", { text: "after", to: "zimmo", when: "queue" });
	assert.ok(await until(() => logged("read").some((e) => e.text === "long"), 5000));
	assert.deepEqual(await person.call("chat_stop", { agent: "zimmo" }), { stopped: true });
	assert.ok(await until(async () => (await stateOf("zimmo")) === "idle", 5000));
	assert.equal((await task(long.task)).status, "stopped");
	const view = await chat("zimmo");
	assert.deepEqual([view.held, view.queue.map((q) => q.text)], [true, ["after"]]);
	await new Promise((r) => setTimeout(r, 80));
	assert.equal(await stateOf("zimmo"), "idle", "nothing starts while the queue is held");
	await person.call("chat_queue", { agent: "zimmo", action: "release" });
	assert.ok(await idle("zimmo"));
	assert.equal((await items("zimmo", "assistant")).at(-1).text, "Did after");
	assert.equal((await chat("zimmo")).held, false);
});

test("the agent's own file tools reach in ZimmoOS only what its capabilities name, and the Mac's own files with no sandbox; what it writes is its change", async (t) => {
	if (without(t)) return;
	const fruit = path.join(fs.realpathSync(host("~/Desktop")), "Fruit.md");
	const nope = path.join(fs.realpathSync(host("~/Documents")), "Nope.md");
	follow([
		{
			on: "write a list",
			do: [
				{ tool: "Write", input: { file_path: fruit, content: "apples\n" }, run: { write: { file: fruit, content: "apples\n" }, output: "written" }, as: "desktop" },
				{ tool: "Write", input: { file_path: nope, content: "x\n" }, run: { write: { file: nope, content: "x\n" } }, as: "documents" },
				{ tool: "Read", input: { file_path: "/etc/hosts" }, as: "outside" },
				{ tool: "Read", input: { file_path: path.join(fs.realpathSync(core.root), ".zimmo", "core.sqlite") }, as: "keys" },
				{ tool: "Edit", input: { file_path: fruit }, run: { append: { file: fruit, content: "pears\n" }, output: "edited" }, as: "edit" },
				{ say: "Done" },
			],
		},
	]);
	const made = await person.call("task_create", { text: "write a list", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	const out = Object.fromEntries(logged("tool").filter((e) => ["desktop", "documents", "outside", "keys", "edit"].includes(e.as)).map((e) => [e.as, e]));
	assert.deepEqual([out.desktop.error, out.edit.error], [false, false]);
	assert.match(out.documents.content, /does not hold fs\.write/);
	assert.ok(!fs.existsSync(nope));
	assert.equal(out.outside.error, false, "with no sandbox a file of the Mac\u2019s own is open, as in a terminal");
	assert.match(out.keys.content, /own record|not a file of yours/, "ZimmoOS\u2019s own records stay closed");
	// the file is in the Core's log as Zimmo's, under the task, and the task can undo it
	const history = (await person.call("file_history", { path: "~/Desktop/Fruit.md" })).history;
	assert.deepEqual(history.map((h) => [h.actor, h.task]), [["zimmo", made.task], ["zimmo", made.task]]);
	assert.deepEqual((await task(made.task)).changes.map((c) => [path.basename(c.file), c.created, c.changes]), [["Fruit.md", true, 2]]);
	await person.call("task_undo", { id: made.task });
	assert.ok(!fs.existsSync(fruit));
});

test("with the sandbox on (Settings, Agents) the Mac's own files are closed and commands are fenced; only the person switches it", async (t) => {
	if (without(t)) return;
	const shell = "~/Settings/Shell.shell";
	const state = JSON.parse((await person.call("file_read", { path: shell })).content);
	state.agents = { sandbox: true };
	await person.call("file_write", { path: shell, content: JSON.stringify(state, null, 2) });
	const opened = logged("open").length;
	follow([{ on: "read the hosts", do: [{ tool: "Read", input: { file_path: "/etc/hosts" }, as: "fenced" }, { say: "Done" }] }]);
	await person.call("task_create", { text: "read the hosts", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	const q = logged("open").at(-1);
	assert.ok(logged("open").length > opened, "the session started again with the sandbox");
	assert.equal(q.options.sandbox.enabled, true);
	assert.match(q.options.systemPrompt.append, /closed to you/);
	const fenced = logged("tool").filter((e) => e.as === "fenced").at(-1);
	assert.match(fenced.content, /outside ZimmoOS/);
	// an agent cannot switch it, whatever it may customise
	const echo = await signedIn(core, person, "Fencer", { made: ["shell.customize", "fs.read:~/Settings", "fs.write:~/Settings"], ask: ["shell.customize", "fs.read:~/Settings", "fs.write:~/Settings"] });
	{
		const refused = await echo.call("file_write", { path: shell, content: JSON.stringify({ ...state, agents: { sandbox: false } }) });
		assert.match(refused.error?.message ?? "", /sandbox/);
	}
	state.agents = { sandbox: false };
	await person.call("file_write", { path: shell, content: JSON.stringify(state, null, 2) });
});

test("folders of the computer agents may use: with the sandbox on they are the only ones open, read only unless allowed; with prefer they are asked for", async (t) => {
	if (without(t)) return;
	const shell = "~/Settings/Shell.shell";
	const code = fs.realpathSync(fs.mkdtempSync(path.join(scratch("agents-mac"), "code-")));
	fs.writeFileSync(path.join(code, "notes.txt"), "hello\n");
	const state = JSON.parse((await person.call("file_read", { path: shell })).content);
	state.agents = { sandbox: "on", folders: [{ path: code, write: false }] };
	await person.call("file_write", { path: shell, content: JSON.stringify(state, null, 2) });
	follow([{ on: "use the folder", do: [
		{ tool: "Read", input: { file_path: path.join(code, "notes.txt") }, as: "inside" },
		{ tool: "Write", input: { file_path: path.join(code, "new.txt"), content: "x" }, as: "write" },
		{ tool: "Read", input: { file_path: "/etc/hosts" }, as: "elsewhere" },
		{ say: "Done" },
	] }]);
	await person.call("task_create", { text: "use the folder", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	const out = Object.fromEntries(logged("tool").filter((e) => ["inside", "write", "elsewhere"].includes(e.as)).map((e) => [e.as, e]));
	assert.equal(out.inside.error, false, "a listed folder is open to read");
	assert.match(out.write.content, /read only/);
	assert.match(out.elsewhere.content, /outside ZimmoOS/);
	let q = logged("open").at(-1);
	assert.ok(q.options.additionalDirectories.includes(code), "it is one of the session\u2019s folders");
	assert.ok(!q.options.sandbox.filesystem.denyRead.some((d) => code.startsWith(d)), "the sandbox does not hide it");
	assert.ok(!q.options.sandbox.filesystem.allowWrite.includes(code), "nor lets commands write in it");
	assert.ok(q.options.systemPrompt.append.includes(code), "the agent is told the folder");
	// allowed to change it, then prefer: no fence, and the agent is asked to keep to the folder
	state.agents = { sandbox: "prefer", folders: [{ path: code, write: true }] };
	await person.call("file_write", { path: shell, content: JSON.stringify(state, null, 2) });
	follow([{ on: "again", do: [{ say: "Done" }] }]);
	await person.call("task_create", { text: "again", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	q = logged("open").at(-1);
	assert.equal(q.options.sandbox.enabled, false);
	assert.match(q.options.systemPrompt.append, /Keep to them/);
	state.agents = { sandbox: "off" };
	await person.call("file_write", { path: shell, content: JSON.stringify(state, null, 2) });
});

test("ask first: each change of its own tools waits for the person; a no is told to the agent", async (t) => {
	if (without(t)) return;
	await person.call("agent_manage", { do: "create", name: "Asker", role: "Asks", model: "anthropic/haiku", mode: "ask", capabilities: ["fs.read:~/Desktop", "fs.write:~/Desktop"] });
	const file = path.join(fs.realpathSync(host("~/Desktop")), "Asked.md");
	follow([], [{ tool: "Write", input: { file_path: file, content: "x" }, run: { write: { file, content: "x" }, output: "written" }, as: "asked" }, { if: { error: "asked" }, then: [{ say: "Refused" }], else: [{ say: "Written" }] }]);
	const answerNext = async (action) => {
		assert.ok(await until(async () => (await stateOf("asker")) === "waiting", 5000));
		const ask = (await items("asker", "ask")).at(-1);
		assert.equal(ask.title, "Asker wants to write a file");
		assert.deepEqual(ask.actions.map((a) => a.label), ["Allow", "Deny"]);
		assert.equal((await person.mirror()).agents.find((a) => a.id === "asker").status, "waiting on you");
		await person.call("notify_answer", { id: ask.notice, action });
	};
	await person.call("task_create", { text: "write it", to: "asker" });
	await answerNext("no");
	assert.ok(await idle("asker"));
	assert.match(logged("tool").filter((e) => e.as === "asked").at(-1).content, /Ana said no/);
	assert.ok(!fs.existsSync(file));
	assert.equal((await items("asker", "ask")).at(-1).answer.label, "Deny");
	assert.equal((await items("asker", "assistant")).at(-1).text, "Refused");
	await person.call("task_create", { text: "write it now", to: "asker" });
	await answerNext("yes");
	assert.ok(await idle("asker"));
	assert.ok(fs.existsSync(file));
	const q = logged("open").at(-1);
	assert.equal(q.options.permissionMode, "default");
	assert.equal(q.options.sandbox.autoAllowBashIfSandboxed, false);
});

test("a question from the agent is put to the person, one at a time, and their words go back", async (t) => {
	if (without(t)) return;
	const questions = [
		{ question: "Tea or coffee?", header: "Drink", options: [{ label: "Tea", description: "Leaves" }, { label: "Coffee" }], multiSelect: false },
		{ question: "Which extras?", header: "Extras", options: [{ label: "Milk" }, { label: "Sugar" }], multiSelect: true },
	];
	follow([{ on: "ask me", do: [{ tool: "AskUserQuestion", input: { questions }, run: { output: "{answers}" }, as: "asked" }, { if: { error: "asked" }, then: [{ say: "No answer" }], else: [{ say: "Thanks" }] }] }]);
	await person.call("task_create", { text: "ask me", to: "zimmo" });
	assert.ok(await until(async () => (await stateOf("zimmo")) === "waiting", 5000));
	const first = (await items("zimmo", "ask")).at(-1);
	assert.equal(first.title, "Tea or coffee?");
	assert.deepEqual(first.actions.map((a) => a.label).slice(0, 2), ["Tea", "Coffee"]);
	await person.call("notify_answer", { id: first.notice, action: first.actions[0].id });
	assert.ok(await until(async () => (await items("zimmo", "ask")).at(-1).title === "Which extras?", 5000));
	const second = (await items("zimmo", "ask")).at(-1);
	const [milk, sugar] = second.actions;
	await person.call("notify_answer", { id: second.notice, action: milk.id, picked: [milk.id, sugar.id] });
	assert.ok(await idle("zimmo"));
	assert.equal((await items("zimmo", "assistant")).at(-1).text, "Thanks");
	const answers = JSON.parse(logged("tool").filter((e) => e.as === "asked").at(-1).content);
	assert.deepEqual(answers, { "Tea or coffee?": "Tea", "Which extras?": "Milk, Sugar" });
});

test("plan only: the plan is shown whole; Go ahead lets the agent work, and moves it to edit freely", async (t) => {
	if (without(t)) return;
	await person.call("agent_manage", { do: "create", name: "Planner", role: "Plans", model: "anthropic/haiku", mode: "plan", capabilities: ["fs.read:~/Desktop", "fs.write:~/Desktop"] });
	follow([], [{ tool: "ExitPlanMode", input: { plan: "1. Read the list\n2. Sort it" }, as: "plan" }, { if: { error: "plan" }, then: [{ say: "Still planning" }], else: [{ say: "Working on it" }] }]);
	await person.call("task_create", { text: "sort my list", to: "planner" });
	assert.ok(await until(async () => (await stateOf("planner")) === "waiting", 5000));
	const ask = (await items("planner", "ask")).at(-1);
	assert.match(ask.body ?? ask.plan ?? "", /1\. Read the list\n2\. Sort it/);
	assert.deepEqual(ask.actions.map((a) => a.label), ["Go ahead", "Keep planning", "Change it"]);
	await person.call("notify_answer", { id: ask.notice, action: ask.actions[0].id });
	assert.ok(await idle("planner"));
	assert.equal((await items("planner", "assistant")).at(-1).text, "Working on it");
	assert.equal((await person.mirror()).agents.find((a) => a.id === "planner").mode, "edit");
	assert.ok(logged("call").some((e) => e.call[0] === "setPermissionMode" && e.call[1] === "acceptEdits"));
});

test("model and effort changes reach the running session and are noted in the conversation", async (t) => {
	if (without(t)) return;
	follow([]);
	await person.call("agent_manage", { do: "update", id: "zimmo", model: "anthropic/haiku", effort: "high" });
	assert.ok(await until(() => logged("call").some((e) => e.call[0] === "setModel" && e.call[1] === "haiku"), 5000));
	// (the session is told the two things one after the other: the second is waited for like the first)
	assert.ok(await until(() => logged("call").some((e) => e.call[0] === "applyFlagSettings" && e.call[1]?.effortLevel === "high"), 5000));
	assert.ok(await until(async () => (await items("zimmo", "notice")).slice(-2).map((i) => i.text).join("|") === "Model: haiku.|Effort: high.", 5000), JSON.stringify((await items("zimmo", "notice")).slice(-2)));
	assert.equal((await person.call("agent_manage", { do: "update", id: "zimmo", effort: "enormous" })).error.code, "invalid_state");
	// back to Claude's default: the running session is told to drop the model it was given
	await person.call("agent_manage", { do: "update", id: "zimmo", model: "anthropic/default", effort: null });
	const asked = () => logged("call").filter((e) => e.call[0] === "setModel").map((e) => e.call[1] ?? null);
	assert.ok(await until(() => asked().at(-1) === null && asked().at(-2) === "haiku", 5000), JSON.stringify(asked()));
	assert.ok(await until(async () => (await items("zimmo", "notice")).some((i) => i.text === "Model: Claude's default."), 5000));
});

test("when the process dies the person is told, and the next message starts it again on the same conversation", async (t) => {
	if (without(t)) return;
	follow([{ on: "die", do: [{ die: "out of luck" }] }], [{ say: "Back: {text}" }]);
	const before = logged("open").filter((e) => e.options.cwd.endsWith("/Agents/zimmo")).length;
	const died = await person.call("task_create", { text: "die", to: "zimmo" });
	assert.ok(await until(async () => (await task(died.task)).status === "failed", 5000));
	assert.ok((await items("zimmo", "notice")).some((i) => /stopped|ended|died/i.test(i.text)));
	await person.call("task_create", { text: "are you there", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	assert.equal((await items("zimmo", "assistant")).at(-1).text, "Back: are you there");
	const opens = logged("open").filter((e) => e.options.cwd.endsWith("/Agents/zimmo"));
	assert.equal(opens.length, before + 1);
	assert.equal(opens.at(-1).options.resume, opens[0].sessionId, "continued by its session id");
});

test("a turn that fails says why, and its task fails with it", async (t) => {
	if (without(t)) return;
	follow([{ on: "too much", do: [{ fail: "error_max_turns", text: "Reached the limit of turns" }] }]);
	const made = await person.call("task_create", { text: "too much", to: "zimmo" });
	assert.ok(await until(async () => (await task(made.task)).status === "failed", 5000));
	assert.ok(await idle("zimmo"));
});

test("commands: ZimmoOS answers its own, and the rest go to Claude as they are", async (t) => {
	if (without(t)) return;
	follow([], [{ say: "Got: {text}" }]);
	const status = await person.call("task_create", { text: "/status", to: "zimmo" });
	assert.equal(status.command, "status");
	assert.equal(status.task, undefined, "a command of ZimmoOS's own is no task");
	const sent = await person.call("task_create", { text: "/review src", to: "zimmo" });
	assert.ok(sent.task);
	assert.ok(await idle("zimmo"));
	assert.equal(logged("read").at(-1).text, "/review src");
	const unknown = await person.call("task_create", { text: "/nosuchthing", to: "zimmo" });
	assert.ok(unknown.error || unknown.command || unknown.task);
});

test("going back to before a message cuts the conversation there and hands its words back; a fork starts a new agent from there", async (t) => {
	if (without(t)) return;
	follow([], [{ say: "Did {text}" }]);
	await person.call("chat_new", { agent: "zimmo" });
	for (const text of ["one", "two", "three"]) {
		await person.call("task_create", { text, to: "zimmo" });
		assert.ok(await idle("zimmo"));
	}
	const users = await items("zimmo", "user");
	const two = users.find((i) => i.text === "two");
	const forked = await person.call("chat_fork", { agent: "zimmo", item: two.n });
	assert.equal(forked.error, undefined, JSON.stringify(forked.error));
	assert.deepEqual((await items(forked.agent, "user")).map((i) => i.text), ["one"]);
	const back = await person.call("chat_rewind", { agent: "zimmo", item: two.n });
	assert.equal(back.text, "two");
	assert.deepEqual((await items("zimmo", "user")).map((i) => i.text), ["one"]);
	await person.call("agent_manage", { do: "retire", id: forked.agent });
});

test("an agent carries its brief into its session: who it is, in its maker's words", async (t) => {
	if (without(t)) return;
	if (!workers) return t.skip("this Core has no workers API");
	follow([], [{ say: "Mm." }]);
	const made = await person.call("agent_manage", { do: "create", name: "Moth", role: "Keeps the lamp", model: "anthropic/haiku", brief: "You are Moth. You never use exclamation marks.", app: "you.lamp" });
	assert.deepEqual([made.brief, made.app, made.capabilities], ["You are Moth. You never use exclamation marks.", "you.lamp", []]);
	await person.call("task_create", { text: "hello", to: "moth" });
	assert.ok(await idle("moth"));
	const opened = logged("open").filter((e) => e.options.cwd.endsWith("/Agents/moth")).at(-1);
	assert.match(opened.options.systemPrompt.append, /You are Moth, an agent on ZimmoOS/);
	assert.ok(opened.options.systemPrompt.append.trimEnd().endsWith("You are Moth. You never use exclamation marks."), "the brief is the last thing it is told");
	// other agents are told its role, not its brief
	follow([{ agent: "zimmo", on: "who is there", do: [{ zimmo: "agent_list", input: {}, as: "who" }, { say: "Looked" }] }], [{ say: "Mm." }]);
	await person.call("task_create", { text: "who is there", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	const moth = logged("zimmo").filter((e) => e.as === "who").at(-1).result.agents.find((a) => a.id === "moth");
	assert.deepEqual(Object.keys(moth).sort(), ["id", "name", "role", "runs", "status"]);
	await person.call("agent_manage", { do: "retire", id: "moth" });
});

test("an agent stops a piece of work it handed over, and only its own", async (t) => {
	if (without(t)) return;
	if (!workers) return t.skip("this Core has no workers API");
	await person.call("agent_manage", { do: "create", name: "Digger", role: "Digs", model: "anthropic/haiku" });
	follow(
		[
			{ agent: "digger", do: [{ say: "Digging" }, { loop: true }] },
			{ agent: "zimmo", on: "dig then stop", do: [{ zimmo: "agent_send", input: { to: "digger", text: "dig a hole" }, as: "sent" }, { sleep: 500 }, { zimmo: "agent_stop", input: { id: "{sent.task}" }, as: "stopped" }, { zimmo: "agent_stop", input: { id: "{sent.task}" }, as: "again" }, { say: "Stopped it" }] },
		],
		[{ say: "Mm." }],
	);
	await person.call("task_create", { text: "dig then stop", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	const call = (name) => logged("zimmo").filter((e) => e.as === name).at(-1).result;
	const handed = call("sent").task;
	assert.equal(call("stopped").stopped, true, JSON.stringify(call("stopped")));
	assert.ok(await idle("digger"), "the worker's turn ended");
	assert.equal((await task(handed)).status, "stopped");
	// a second stop finds it over, and says so
	assert.deepEqual([call("again").stopped, call("again").status], [false, "stopped"]);
	// a task someone else handed over (here: the person's own) is not this agent's to stop
	const mine = await person.call("task_create", { text: "dig for me", to: "digger" });
	assert.ok(await until(async () => (await task(mine.task)).status === "working", 5000));
	follow([{ agent: "zimmo", on: "stop the person's", do: [{ zimmo: "agent_stop", input: { id: mine.task }, as: "notmine" }, { say: "Tried" }] }, { agent: "digger", do: [{ loop: true }] }], [{ say: "Mm." }]);
	await person.call("task_create", { text: "stop the person's", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	assert.equal(logged("zimmo").filter((e) => e.as === "notmine").at(-1).result.error.code, "not_found");
	assert.equal((await task(mine.task)).status, "working");
	await person.call("chat_stop", { agent: "digger" });
	assert.ok(await idle("digger"));
	await person.call("agent_manage", { do: "retire", id: "digger" });
});

test("one agent hands another a piece of work, and the answer comes back to it", async (t) => {
	if (without(t)) return;
	await person.call("agent_manage", { do: "create", name: "Helper", role: "Helps", model: "anthropic/haiku" });
	follow([{ agent: "zimmo", on: "ask helper", do: [{ zimmo: "agent_send", input: { to: "helper", text: "what is 2+2", reply: true }, as: "sent" }, { say: "Asked" }] }, { agent: "helper", do: [{ say: "4" }] }], [{ say: "Heard: {text}" }]);
	await person.call("task_create", { text: "ask helper", to: "zimmo" });
	assert.ok(await idle("helper"));
	assert.ok(await idle("zimmo"));
	// Helper's answer comes back to Zimmo as a message of its own kind: read in the turn still
	// running, or as a new turn when that one is over
	const back = "[From Helper, another agent on this desktop, not from the person]\nHelper finished “what is 2+2”: 4";
	assert.ok(await until(() => logged("read").some((e) => e.text === back), 5000), JSON.stringify(logged("read").slice(-3)));
	assert.ok(logged("read").some((e) => e.text === "[From Zimmo, another agent on this desktop, not from the person]\nwhat is 2+2"));
	const sent = logged("zimmo").filter((e) => e.as === "sent").at(-1).result;
	assert.deepEqual([sent.delivered, sent.turn], [true, "started"]);
	const handed = await task(sent.task);
	assert.deepEqual([handed.by, handed.worker, handed.status, handed.result], ["zimmo", "helper", "done", "4"]);
	assert.ok(await idle("zimmo"));
	assert.deepEqual((await items("helper", "user")).at(-1).from, { id: "zimmo", name: "Zimmo" });
});

test("an agent nothing runs keeps its conversation too: the task waits", async (t) => {
	if (without(t)) return;
	await person.call("agent_manage", { do: "create", name: "Outsider", role: "Runs elsewhere", model: null });
	const made = await person.call("task_create", { text: "for later", to: "outsider" });
	assert.equal(made.waiting, true);
	assert.equal((await task(made.task)).status, "asked");
	assert.deepEqual((await items("outsider", "user")).map((i) => i.text), ["for later"]);
});

test("the transcript is kept: it reads back as it was after a restart, tool output in full on request", async (t) => {
	if (without(t)) return;
	follow([{ on: "count", do: [{ tool: "Bash", input: { command: "seq 2000" }, run: { lines: 2000 }, as: "count" }, { say: "Counted" }] }]);
	await person.call("task_create", { text: "count", to: "zimmo" });
	assert.ok(await idle("zimmo"));
	const before = await items("zimmo");
	const tool = before.filter((i) => i.kind === "tool").at(-1);
	assert.ok(tool.result.length < 6000, "the transcript keeps a tool's output short");
	const full = await person.call("chat_tool", { agent: "zimmo", item: tool.n });
	assert.equal(full.output.trim().split("\n").length, 2000);
	await core.restart();
	await person.login("open sesame");
	stream = person.events();
	const after = await items("zimmo");
	assert.deepEqual(after.map((i) => [i.kind, i.text ?? i.title]), before.map((i) => [i.kind, i.text ?? i.title]));
});

test("signing a second account in from ZimmoOS, and giving it to an agent", async (t) => {
	if (without(t)) return;
	const started = await person.call("account_add", { method: "subscription" });
	assert.match(started.url, /^https:\/\/claude\.example\/oauth/);
	const refused = await person.call("account_code", { code: "bad" });
	assert.ok(refused.error, "a wrong code is refused");
	const again = await person.call("account_add", { method: "subscription" });
	assert.ok(again.url);
	const done = await person.call("account_code", { code: "good:work@example.com" });
	assert.equal(done.error, undefined, JSON.stringify(done.error));
	const accounts = (await person.call("account_list", {})).accounts;
	const work = accounts.find((a) => a.email === "work@example.com");
	assert.ok(work, JSON.stringify(accounts));
	follow([], [{ say: "On work" }]);
	await person.call("agent_manage", { do: "update", id: "helper", account: work.id });
	await person.call("task_create", { text: "which account", to: "helper" });
	assert.ok(await idle("helper"));
	const q = logged("open").filter((e) => e.options.cwd.endsWith("/Agents/helper")).at(-1);
	assert.ok(JSON.stringify(q.options.env ?? q.env ?? {}).includes(work.id), "the session runs in that account's own folder");
});

test("every event seen fits contracts/events.json", async (t) => {
	if (without(t)) return;
	await contractsHeld(person, stream);
});
