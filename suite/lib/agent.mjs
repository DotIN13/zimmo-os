// An outside agent: its own Ed25519 keypair, speaking JSON-RPC to a Core's /mcp door the way the
// zimmo-mcp relay does (spec §6.2, §10). It signs in with its public key; the person approves; every
// later call is signed "<key>.<time>.<sha256 of the body>" with the private half.
//
// Every tool call is checked against contracts/tools.json before it is sent, every error against
// contracts/errors.json, and every event that event_wait hands back against contracts/events.json.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { inputProblems, errorProblems, eventProblems } from "./contracts.mjs";

export class Agent {
	/**
	 * @param {import("./core.mjs").Core} core
	 * @param {string} [keyFile]  where to keep the keypair, so the same agent is remembered next time
	 */
	constructor(core, name, keyFile) {
		this.core = core;
		this.name = name;
		this.key = null;
		this.id = 0;
		if (keyFile && fs.existsSync(keyFile)) {
			const saved = JSON.parse(fs.readFileSync(keyFile, "utf8"));
			this.pair = { privateKey: crypto.createPrivateKey(saved.privateKey) };
			this.publicKey = saved.publicKey;
		} else {
			this.pair = crypto.generateKeyPairSync("ed25519");
			this.publicKey = this.pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
			if (keyFile) fs.writeFileSync(keyFile, JSON.stringify({ privateKey: this.pair.privateKey.export({ format: "pem", type: "pkcs8" }), publicKey: this.publicKey }), { mode: 0o600 });
		}
	}

	/** The door follows the Core across a restart, when its port changes. */
	get url() {
		return this.core.url + "/mcp";
	}

	/**
	 * One JSON-RPC request. `sign: false` leaves the signature off; `tamper` signs with another key.
	 * Returns the JSON-RPC answer whole.
	 */
	async rpc(method, params, { sign = true, tamper } = {}) {
		const body = JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params });
		const headers = { "content-type": "application/json" };
		if (this.key && sign) {
			const time = String(Date.now());
			const digest = crypto.createHash("sha256").update(body).digest("hex");
			headers["x-zimmo-key"] = this.key;
			headers["x-zimmo-time"] = time;
			headers["x-zimmo-signature"] = crypto.sign(null, Buffer.from(`${this.key}.${time}.${digest}`), tamper ?? this.pair.privateKey).toString("base64");
		}
		const res = await fetch(this.url, { method: "POST", headers, body });
		return res.json();
	}

	/**
	 * Calls a tool; returns its result, or `{ error }` as the Core gave it.
	 * @param {{ sign?: boolean, tamper?: crypto.KeyObject, offContract?: string }} [options]
	 */
	async call(name, args = {}, options = {}) {
		if (!options.offContract) assert.deepEqual(inputProblems(name, args), [], "the call does not fit contracts/tools.json");
		const answer = await this.rpc("tools/call", { name, arguments: args }, options);
		if (name === "session_logout") this.key = null;
		// the door itself refused (a key, a signature, the rate): a JSON-RPC error with the Core's code beside it
		if (answer.error) {
			const error = { code: answer.error.data?.code, message: answer.error.message, rpc: answer.error.code };
			if (error.code !== undefined) assert.deepEqual(errorProblems(error), []);
			return { error };
		}
		const out = answer.result.structuredContent;
		if (out?.error) assert.deepEqual(errorProblems(out.error), []);
		if (name === "event_wait") for (const event of out?.events ?? []) assert.deepEqual(eventProblems(event), [], "an event does not fit contracts/events.json");
		return out;
	}

	/** The names of the tools this key may use, as tools/list gives them. */
	async tools() {
		return (await this.list()).map((t) => t.name);
	}

	/** tools/list whole: each tool's name, description and inputSchema. */
	async list() {
		return (await this.rpc("tools/list", {})).result.tools;
	}

	/** session_login, then waits for `approve(asked)` to be done by the person's side. */
	async signIn({ purpose = "testing", capabilities = [] } = {}, approve) {
		const asked = await this.call("session_login", { name: this.name, purpose, capabilities, publicKey: this.publicKey });
		if (asked.error) return asked;
		const waiting = this.call("session_wait", { request: asked.request });
		waiting.catch(() => {}); // when the approval below fails, its failure is the one to report
		await approve?.(asked);
		const got = await waiting;
		if (got.status === "approved") this.key = got.key;
		return { ...asked, ...got };
	}
}
