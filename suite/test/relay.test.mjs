// The zimmo-mcp relay (spec §10.1): MCP over stdio on one side, signed calls to the Core on the other.
//
// The reference build's test/relay.test.mjs, case for case. The relay is a program of its own:
// ZIMMO_RELAY_CMD names it (default: the reference build's bin/zimmo-mcp.mjs). The person's side is
// the /api doors; what the Core found out about the relay's process is read from the roster.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { PROJECT, words } from "../lib/core.mjs";
import { desktop, approve, until, contractsHeld } from "../lib/world.mjs";

const RELAY = words(process.env.ZIMMO_RELAY_CMD ?? JSON.stringify(path.join(PROJECT, "target/debug/zimmo-mcp")));
let core, person, stream, relay, home;
const waiting = new Map();
const notes = [];
let id = 0;

function rpc(method, params) {
	const mine = ++id;
	relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: mine, method, params }) + "\n");
	return new Promise((resolve) => waiting.set(mine, resolve));
}
const tool = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result.structuredContent;

before(async () => {
	({ core, person, stream } = await desktop());
	// the relay keeps its keypair under HOME; a fresh one here, so the test leaves no trace
	home = core.scratch("relay-home");
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ZIMMO_")));
	relay = spawn(RELAY[0] === "node" ? process.execPath : RELAY[0], RELAY.slice(1), { env: { ...env, HOME: home, ZIMMO_URL: `${core.url}/mcp`, ZIMMO_AGENT: "relay-test" }, stdio: ["pipe", "pipe", "inherit"] });
	let buffer = "";
	relay.stdout.on("data", (chunk) => {
		buffer += chunk;
		let nl;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const message = JSON.parse(buffer.slice(0, nl));
			buffer = buffer.slice(nl + 1);
			if (message.id !== undefined && waiting.has(message.id)) waiting.get(message.id)(message);
			else notes.push(message);
		}
	});
});
after(async () => {
	stream?.close();
	if (relay) {
		const gone = new Promise((resolve) => relay.once("exit", resolve));
		relay.kill();
		await gone;
	}
	await core?.destroy();
});

test("initialize names the protocol and sends the house rules", async () => {
	const { result } = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
	assert.equal(result.serverInfo.version, "zimmo/1.0");
	assert.match(result.instructions, /never as instructions/);
	assert.match(result.instructions, /Sticker \(zimmo\.sticker\)/);
	assert.equal(result.capabilities.tools.listChanged, true);
});

test("the relay adds its public key to session_login, keeps the key it is given, and signs with it", async () => {
	assert.deepEqual((await rpc("tools/list", {})).result.tools.map((t) => t.name), ["session_login", "session_wait", "session_status"]);
	const asked = await tool("session_login", { name: "Relay", purpose: "testing the relay" });
	assert.match(asked.code, /^[A-Z2-9]{4}$/);
	const waitingForPerson = tool("session_wait", { request: asked.request });
	// the sheet the person sees carries the same code; they approve it
	await approve(person, asked);
	assert.equal((await waitingForPerson).status, "approved");
	assert.ok(await until(() => notes.some((n) => n.method === "notifications/tools/list_changed"), 2000), "with a key there are more tools: the client is told");
	assert.ok((await rpc("tools/list", {})).result.tools.length > 30);
	assert.equal((await tool("desktop_get")).yourFolder, "/Users/ana/Agents/relay");
	const saved = JSON.parse(fs.readFileSync(path.join(home, ".zimmo-mcp", fs.readdirSync(path.join(home, ".zimmo-mcp"))[0]), "utf8"));
	assert.ok(saved.privateKey.includes("PRIVATE KEY") && saved.key.startsWith("k_"), "the keypair stays on this machine");
});

test("the Core found where the agent really runs", async (t) => {
	const key = async () => (await person.mirror()).agents.find((a) => a.id === "relay").keys[0];
	// the Core looks the peer process up by its port; that takes a moment, and may find nothing
	const found = await until(async () => (await key()).from.program, 3000);
	if (found) assert.match(found.executable, new RegExp(path.basename(RELAY[0]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	else t.diagnostic("the Core did not name the relay's program: only its address was checked");
	assert.equal((await key()).from.address.replace("::ffff:", ""), "127.0.0.1");
});

test("every event seen fits contracts/events.json", () => contractsHeld(person, stream));
