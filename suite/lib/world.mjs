// What most suites start from: a Core with its account made, the person logged in, their event
// stream open, and the few moves every file repeats (approving a sign-in, writing an app's folder,
// waiting for something to become true).

import assert from "node:assert/strict";
import net from "node:net";
import { Core } from "./core.mjs";
import { Person } from "./person.mjs";
import { Agent } from "./agent.mjs";
import { seen } from "./contracts.mjs";

export { Core, Person, Agent };

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tries `probe` until it gives something truthy, or `ms` have passed; returns its last answer. */
export async function until(probe, ms = 3000, every = 20) {
	const end = Date.now() + ms;
	for (;;) {
		const got = await probe();
		if (got || Date.now() >= end) return got;
		await sleep(every);
	}
}

/**
 * A Core on a fresh root with the account made (Ana, "open sesame"), the person logged in, and
 * their event stream open from the first event.
 * @returns {Promise<{ core: Core, person: Person, stream: import("./events.mjs").EventStream }>}
 */
export async function desktop({ env, name = "Ana", password = "open sesame", securityImage } = {}) {
	const core = await Core.start({ env });
	try {
		const person = new Person(core);
		const made = await person.setup({ name, password, securityImage });
		assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);
		return { core, person, stream: person.events() };
	} catch (err) {
		await core.destroy();
		throw err;
	}
}

/** The person presses Approve on the sign-in sheet that shows this request's code. */
export async function approve(person, asked, answer = {}) {
	const sheet = await person.notice((n) => n.kind === "sign-in" && !n.answer && n.data?.request?.code === asked.code, { ms: 3000 });
	assert.ok(sheet, `no sign-in sheet shows the code ${asked.code}`);
	const out = await person.call("notify_answer", { id: sheet.id, action: "approve", ...answer });
	assert.equal(out.error, undefined, JSON.stringify(out.error));
	return sheet;
}

/**
 * An agent signed in over MCP as the person's side approves. With `made`, the person first creates
 * the agent with those capabilities (agent_manage), as the reference's tests did in the Core's memory.
 */
export async function signedIn(core, person, name, { made, ask = [], purpose } = {}) {
	if (made) {
		const out = await person.call("agent_manage", { do: "create", name, capabilities: made });
		assert.equal(out.error, undefined, JSON.stringify(out.error));
	}
	const agent = new Agent(core, name);
	const got = await agent.signIn({ purpose, capabilities: ask }, (asked) => approve(person, asked));
	assert.equal(got.status, "approved", JSON.stringify(got));
	return agent;
}

/** Writes an app's folder to disk under the person's home, as its author's own tools would. */
export function writeApp(core, folder, files) {
	for (const [name, content] of Object.entries(files)) core.write(`${folder}/${name}`, typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2));
}

/** The smallest splice that turns `before` into `after`: { op: "text", path, at, del, ins } (spec §2.1). */
export function textDiff(path, before, after) {
	let start = 0;
	const max = Math.min(before.length, after.length);
	while (start < max && before[start] === after[start]) start++;
	let end = 0;
	while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
	return { op: "text", path, at: start, del: before.length - start - end, ins: after.slice(start, after.length - end) };
}

/** Listens on the first free port of the suite's own range (4640 to 4649). Resolves with the port. */
export async function listen(server, from = 4640, to = 4649) {
	for (let port = from; port <= to; port++) {
		const ok = await new Promise((resolve) => {
			server.once("error", () => resolve(false));
			server.listen(port, "127.0.0.1", () => resolve(true));
		});
		if (ok) return port;
		server.removeAllListeners("error");
	}
	throw new Error(`No port from ${from} to ${to} is free`);
}

/** Is anything listening on this port of this machine? */
export const listening = (port) =>
	new Promise((resolve) => {
		const s = net.connect(port, "127.0.0.1");
		s.once("connect", () => (s.destroy(), resolve(true)));
		s.once("error", () => resolve(false));
	});

/**
 * The test that ends each file: once the stream has caught up with the Core, nothing it saw may be
 * outside contracts/events.json.
 */
export async function contractsHeld(person, stream) {
	const { cursor } = await person.mirror();
	assert.ok(await stream.reached(cursor), `the event stream stopped at cursor ${stream.cursor}; the Core is at ${cursor}`);
	assert.deepEqual(seen.eventProblems, [], "events that do not fit contracts/events.json");
	assert.ok(stream.events.length > 0, "the stream saw no event at all");
}
