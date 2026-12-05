// The monitor (spec §6.5): one small model in the background, with no tools, that is shown the
// calls each agent makes and writes one short line per batch as a step of the task. Agents do not
// narrate their own work.
//
// The model is a stand-in program on ZIMMO_CLAUDE_PATH (suite/fake/claude.mjs), which answers each
// batch with "Line <n> about <k> calls", wrapped the way a model might wrap it. These are the
// reference build's test/monitor.test.mjs cases that a door can show; the agent here is one from
// outside, signed in over MCP, so no sidecar is needed.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { desktop, signedIn, until, contractsHeld } from "../lib/world.mjs";
import { PROJECT } from "../lib/core.mjs";

let core, person, stream, scout;
let monitored = false;
const without = (t) => !monitored && (t.skip("this Core's monitor cannot be handed a stand-in model"), true);
const stepsOf = async (task) => (await person.call("task_get", { id: task })).steps;

before(async () => {
	({ core, person, stream } = await desktop({ env: { ZIMMO_NO_WORKERS: null, CLAUDE_CONFIG_DIR: null, CLAUDE_SECURESTORAGE_CONFIG_DIR: null, ANTHROPIC_API_KEY: null, ZIMMO_CLAUDE_PATH: path.join(PROJECT, "suite/fake/claude.mjs"), ZIMMO_SIDECAR_CMD: "false" } }));
	monitored = ((await person.boot()).core?.features ?? []).includes("sidecar");
	if (!monitored) return;
	scout = await signedIn(core, person, "Scout", { made: ["fs.read:~/Desktop", "fs.write:~/Desktop"] });
	// Scout runs outside the Core: it has no model here, and a task for it waits for it to pick up
	await person.call("agent_manage", { do: "update", id: "scout", model: null });
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

test("the monitor runs on a small model of this machine's login", async (t) => {
	if (without(t)) return;
	assert.match((await person.mirror()).monitor.model, /haiku/);
});

test("an agent's calls become steps of its task, written by the monitor", async (t) => {
	if (without(t)) return;
	const made = await person.call("task_create", { text: "tidy my desktop", to: "scout" });
	await scout.call("file_list", { path: "~/Desktop" });
	await scout.call("file_write", { path: "~/Desktop/Tidy.md", content: "done\n" });
	assert.ok(await until(async () => (await stepsOf(made.task)).some((s) => s.by === "zimmo.monitor"), 6000), "a line arrives");
	// the two calls came close together, so they are one batch and one line; it names the step the
	// write was logged under
	assert.deepEqual((await stepsOf(made.task)).map((s) => [s.title, s.by, s.logs.map((l) => l.text)]), [["Line 1 about 2 calls", "zimmo.monitor", ["Made Tidy"]]]);
	await scout.call("notify_send", { kind: "done", title: "Tidied" });
});

test("waiting and what the agent says itself are not narrated; a refusal is", async (t) => {
	if (without(t)) return;
	const made = await person.call("task_create", { text: "another thing", to: "scout" });
	await scout.call("notify_send", { kind: "progress", title: "Looking around" });
	await scout.call("session_status", {});
	await new Promise((r) => setTimeout(r, 1600));
	assert.deepEqual((await stepsOf(made.task)).filter((s) => s.by === "zimmo.monitor"), [], "nothing was gathered");
	assert.equal((await scout.call("file_write", { path: "/System/nope.md", content: "x" })).error.code, "no_capability");
	assert.ok(await until(async () => (await stepsOf(made.task)).some((s) => s.by === "zimmo.monitor"), 6000));
	assert.match((await stepsOf(made.task)).at(-1).title, /^Line \d+ about 1 call$/);
	await scout.call("notify_send", { kind: "done", title: "Done with that" });
});

test("a line that comes after the task ended is filed as done and does not reopen it", async (t) => {
	if (without(t)) return;
	const made = await person.call("task_create", { text: "a quick one", to: "scout" });
	await scout.call("file_list", { path: "~/Desktop" });
	await scout.call("notify_send", { kind: "done", title: "Finished" });
	assert.ok(await until(async () => (await stepsOf(made.task)).some((s) => s.by === "zimmo.monitor"), 6000));
	const task = await person.call("task_get", { id: made.task });
	assert.equal(task.status, "done");
	assert.deepEqual(task.steps.filter((s) => s.by === "zimmo.monitor").map((s) => s.status), ["done"]);
});

test("the person's own calls are nobody's progress", async (t) => {
	if (without(t)) return;
	const before = (await person.call("task_list", {})).tasks.flatMap((x) => x.steps).length;
	await person.call("file_list", { path: "~/Desktop" });
	await new Promise((r) => setTimeout(r, 1600));
	assert.equal((await person.call("task_list", {})).tasks.flatMap((x) => x.steps).length, before);
});

test("every event seen fits contracts/events.json", async (t) => {
	if (without(t)) return;
	await contractsHeld(person, stream);
});
