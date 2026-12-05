// For an app's backend, in Node: the Core's tools, called as the app itself (spec §3.5).
//
//   import { call, serve } from process.env.ZIMMO_LIB;
//   const { content } = await call("file_read", { path: "~/Documents/Trip/Plan.md" });
//   serve({ "/hello": async (body) => ({ hi: "there" }) });   // answers the window's fetch("backend/hello")
//
// The backend holds no state of record: what it computes it writes through the Core, where the
// window and every agent see it. Its key is its own; it can do what the app may do, no more.

import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

const key = JSON.parse(fs.readFileSync(process.env.ZIMMO_KEY_FILE, "utf8"));
let id = 0;

/** Calls one of the Core's tools. Resolves with its result; rejects with the Core's error (code, message). */
export async function call(tool, args = {}) {
	const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: { ...(process.env.ZIMMO_TASK ? { task: process.env.ZIMMO_TASK } : {}), ...args } } });
	const time = String(Date.now());
	const digest = crypto.createHash("sha256").update(body).digest("hex");
	const signature = crypto.sign(null, Buffer.from(`${key.key}.${time}.${digest}`), crypto.createPrivateKey(key.privateKey)).toString("base64");
	const res = await fetch(key.url, { method: "POST", headers: { "content-type": "application/json", "x-zimmo-key": key.key, "x-zimmo-time": time, "x-zimmo-signature": signature }, body });
	const answer = await res.json();
	if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.data?.code });
	const out = answer.result.structuredContent;
	if (out?.error) throw Object.assign(new Error(out.error.message), out.error);
	return out;
}

/** Answers the window's requests: `routes` maps a path to a function of the request's JSON body. */
export function serve(routes) {
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const route = routes[new URL(req.url, "http://x").pathname];
		if (!route) return res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: `No route ${req.url}` }));
		try {
			const text = Buffer.concat(chunks).toString("utf8");
			const out = await route(text ? JSON.parse(text) : {}, req);
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out ?? {}));
		} catch (err) {
			res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: err.message, code: err.code }));
		}
	});
	server.listen(Number(process.env.PORT), "127.0.0.1");
	return server;
}

/** The one folder this backend may write: for caches and scratch, never for state of record. */
export const dataDir = process.env.ZIMMO_APP_DATA;
