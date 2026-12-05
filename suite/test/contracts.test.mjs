// The contracts as data, held against a Core's doors (spec §11.4, §12.1 step R1).
//
// contracts/tools.json says what every tool is; contracts/rules.json who may call it;
// contracts/errors.json how a refusal travels. Here a Core is asked, through its doors only, and
// must say the same: its tool list, its descriptions and input schemas, which tools are the
// person's own, which wait for a later milestone, and the status of each door's refusals.
// (Every other file in this folder also checks each call, error and event it makes or sees.)
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { tools, rules, errors, events, problems } from "../lib/contracts.mjs";
import { desktop, signedIn, Agent, contractsHeld } from "../lib/world.mjs";

let core, person, stream, agent;
const ALL = tools.tools;
// every capability of the registry, so no tool is kept from the list for want of one
const EVERYTHING = ["fs.read:~", "fs.write:~", ...Object.keys(rules.capabilities).filter((c) => !c.startsWith("fs."))];

before(async () => {
	({ core, person, stream } = await desktop());
	features = (await person.boot()).core?.features ?? [];
	agent = await signedIn(core, person, "Auditor", { made: EVERYTHING });
});
after(async () => {
	stream?.close();
	await core?.destroy();
});

/** The milestone a tool waits for on this Core: named outright, or the tool belongs to a feature this Core does not have. */
let features = [];
const later = (t) => t.later ?? (t.since && !features.includes(t.since) ? "M7" : undefined);

test("the contract files are whole: every tool has its fields, every verb its rule", () => {
	const names = new Set();
	for (const t of ALL) {
		assert.ok(!names.has(t.name), `${t.name} is listed twice`);
		names.add(t.name);
		assert.equal(t.group, t.name.split("_")[0], t.name);
		assert.ok(t.about.length > 10, `${t.name} says what it is for`);
		assert.ok(["any", "person"].includes(t.who), t.name);
		assert.equal(t.input.type, "object", t.name);
		for (const key of t.input.required ?? []) assert.ok(t.input.properties[key], `${t.name} requires "${key}", which its input does not describe`);
		if (t.verb) assert.ok(rules.verbs[t.verb], `${t.name} goes through "${t.verb}", which contracts/rules.json has no row for`);
		else assert.ok(t.name.startsWith("session_"), `${t.name} goes through no verb`);
	}
	for (const [type, def] of Object.entries(events.events)) {
		assert.ok(def.about && def.to && typeof def.kept === "boolean" && typeof def.spec === "boolean", `${type} is described`);
		assert.deepEqual(problems({ type: "object", required: ["type"], properties: { type: { const: "object" }, required: { type: "array" }, properties: { type: "object" } } }, def.payload), [], `${type}'s payload is a schema`);
	}
	for (const [code, def] of Object.entries(errors.codes)) assert.ok(def.when.length > 10 && Array.isArray(def.extra), code);
});

test("the protocol a Core names on connect is the contract's", async () => {
	const { result } = await agent.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "suite", version: "0" } });
	assert.equal(result.serverInfo.version, tools.protocol);
	assert.equal(result.capabilities.zimmo.protocol, tools.protocol);
	assert.deepEqual(result.capabilities.zimmo.signIn, ["session_login", "session_wait"]);
	assert.equal((await agent.call("session_capabilities")).protocol, tools.protocol);
});

test("with no key, tools/list is the keyless tools of the contract", async () => {
	const stranger = new Agent(core, "Stranger");
	assert.deepEqual(await stranger.tools(), ALL.filter((t) => t.keyless).map((t) => t.name));
});

test("tools/list gives each tool as the contract describes it: name, description, input schema", async () => {
	const listed = await agent.list();
	// with every capability held, a key may use every tool but the person's own, the later ones, and those the table refuses agents
	const expected = ALL.filter((t) => !later(t) && t.who !== "person" && (!t.verb || rules.verbs[t.verb].agent !== "no"));
	assert.deepEqual(listed.map((t) => t.name), expected.map((t) => t.name));
	for (const t of listed) {
		const contract = ALL.find((c) => c.name === t.name);
		assert.equal(t.description, contract.about, t.name);
		assert.deepEqual(t.inputSchema, contract.input, t.name);
	}
});

test("session_capabilities lists every tool that is not the person's own, and tells later from not allowed", async () => {
	const listed = (await agent.call("session_capabilities")).tools;
	const expected = ALL.filter((t) => t.who !== "person");
	assert.deepEqual(listed.map((t) => t.name), expected.map((t) => t.name));
	for (const t of listed) {
		const contract = ALL.find((c) => c.name === t.name);
		assert.equal(t.supported, !later(contract), t.name);
		assert.equal(t.milestone, later(contract) ?? undefined, t.name);
		const rule = contract.verb ? rules.verbs[contract.verb].agent : "yes";
		assert.equal(t.allowed, rule !== "no", `${t.name}: the table says ${rule} for agents`);
	}
});

test("the person's own tools are there, and refuse an agent whatever it holds", async () => {
	for (const t of ALL.filter((t) => t.who === "person")) {
		const out = await agent.call(t.name, {}, { offContract: "an empty call: only the refusal is wanted" });
		assert.equal(out.error?.code, "no_capability", `${t.name}: ${JSON.stringify(out.error)}`);
	}
});

test("a tool that waits for a later milestone says so, to anyone", async () => {
	for (const t of ALL.filter((t) => later(t))) {
		for (const who of [agent, person]) {
			const out = await who.call(t.name, {}, { offContract: "an empty call: only the refusal is wanted" });
			assert.equal(out.error?.code, "not_supported", t.name);
			assert.match(out.error.message, new RegExp(later(t)), `${t.name} names its milestone`);
		}
	}
});

test("a call that leaves out a required input is refused, naming it, before anything runs", async () => {
	for (const t of ALL.filter((t) => !later(t) && t.input.required?.length)) {
		const out = await person.call(t.name, {}, { offContract: "an empty call: only the refusal is wanted" });
		assert.equal(out.error?.code, "invalid_state", `${t.name}: ${JSON.stringify(out.error)}`);
		assert.ok(out.error.message.includes(`"${t.input.required[0]}"`), `${t.name}: ${out.error.message}`);
	}
});

test("a tool that does not exist is not_found for the person, and a JSON-RPC error on /mcp", async () => {
	assert.equal((await person.call("nothing_here", {}, { offContract: "not a tool" })).error.code, "not_found");
	const out = await agent.rpc("tools/call", { name: "nothing_here", arguments: {} });
	assert.equal(out.error.code, -32602);
	assert.equal((await agent.rpc("nothing/here", {})).error.code, -32601);
});

test("each door refuses with the status the contract gives", async () => {
	const get = (route, init) => fetch(core.url + route, init);
	const coded = async (res) => [res.status, (await res.json()).error?.code];
	const cookie = { cookie: person.cookie };
	// the person's doors
	assert.deepEqual(await coded(await get("/api/mirror")), [401, "no_key"]);
	assert.deepEqual(await coded(await get("/api/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "desktop_get" }) })), [401, "no_key"]);
	assert.deepEqual(await coded(await get("/api/call", { method: "POST", headers: { ...cookie, origin: "https://evil.example", "content-type": "application/json" }, body: "{}" })), [403, "no_key"]);
	assert.deepEqual(await coded(await get("/api/nothing", { headers: cookie })), [404, "not_found"]);
	assert.deepEqual(await coded(await get("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: "not json" })), [400, "invalid_state"]);
	assert.deepEqual(await coded(await get("/api/file?path=" + encodeURIComponent("~/../../etc/passwd"), { headers: cookie })), [400, "not_found"]);
	// a tool's refusal through /api/call is an answer, not a failure of the door
	const refused = await get("/api/call", { method: "POST", headers: { ...cookie, "content-type": "application/json" }, body: JSON.stringify({ tool: "file_read", input: { path: "~/Documents/none.md" } }) });
	assert.equal(refused.status, 200);
	assert.deepEqual(Object.keys(await refused.json()), ["ok", "error"]);
	// a frame
	assert.deepEqual(await coded(await get("/frame/win_0000000000.00000000000000000000/index.html")), [404, "not_found"]);
	// the agents' door
	assert.deepEqual(await coded(await get("/mcp")), [405, "not_found"]);
	const garbled = await get("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "not json" });
	assert.deepEqual([garbled.status, (await garbled.json()).error.code], [400, -32700]);
	assert.deepEqual(await coded(await get("/mcp", { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" })), [403, "no_key"]);
	// on /mcp a tool's failure is a result, marked isError; only the door's own refusals are JSON-RPC errors
	const failed = await agent.rpc("tools/call", { name: "file_read", arguments: { path: "~/Documents/none.md" } });
	assert.equal(failed.error, undefined);
	assert.equal(failed.result.isError, true);
	assert.equal(failed.result.structuredContent.error.code, "not_found");
	assert.deepEqual(JSON.parse(failed.result.content[0].text), failed.result.structuredContent);
	const unsigned = await agent.rpc("tools/call", { name: "desktop_get", arguments: {} }, { sign: false });
	assert.equal(unsigned.result.structuredContent.error.code, "no_key");
	const forged = await agent.rpc("tools/call", { name: "desktop_get", arguments: {} }, { tamper: new Agent(core, "Forger").pair.privateKey });
	assert.deepEqual([forged.error.code, forged.error.data.code], [-32001, "no_key"], "a signature that does not match is refused at the door");
	// a key that was logged out is known, and over
	const leaver = await signedIn(core, person, "Leaver");
	const key = leaver.key;
	await leaver.call("session_logout");
	leaver.key = key;
	const late = await leaver.rpc("tools/call", { name: "session_status", arguments: {} });
	assert.deepEqual([late.error.code, late.error.data.code], [-32001, "key_expired"]);
	assert.equal((await leaver.call("session_status")).error.code, "key_expired");
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
