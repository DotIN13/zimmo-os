// A WebSocket server of the suite's own: enough of the protocol for a stand-in service on this
// machine (a handshake, text and binary messages either way, a close with its code and reason).
// The suite depends on nothing but node, so this is written out rather than brought in.

import crypto from "node:crypto";
import http from "node:http";

function frame(op, payload) {
	const n = payload.length;
	const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => ((b) => (b.writeBigUInt64BE(BigInt(n)), b))(Buffer.alloc(8)))()]);
	return Buffer.concat([head, payload]);
}

/**
 * `onLine(line)` is called for each line opened: `line.request` (its headers and address),
 * `line.send(text or Buffer)`, `line.close(code, reason)`, and `line.onmessage(data, binary)`,
 * `line.onclose(code, reason)` to be set by the caller. `onRequest` answers what is asked of the
 * same address without a socket.
 */
export function socketServer(onLine, onRequest = (_, res) => res.writeHead(426).end()) {
	const server = http.createServer(onRequest);
	server.lines = new Set();
	server.on("upgrade", (request, socket) => {
		const accept = crypto.createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		let buffered = Buffer.alloc(0);
		let parts = [];
		let kind = 1;
		let over = false;
		const line = {
			request,
			onmessage: null,
			onclose: null,
			send: (data) => !over && socket.write(Buffer.isBuffer(data) ? frame(2, data) : frame(1, Buffer.from(String(data)))),
			close(code = 1000, reason = "") {
				if (over) return;
				over = true;
				socket.end(frame(8, Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(reason)])));
			},
		};
		server.lines.add(line);
		socket.on("data", (chunk) => {
			buffered = Buffer.concat([buffered, chunk]);
			for (;;) {
				if (buffered.length < 2) return;
				const [first, second] = buffered;
				let size = second & 0x7f;
				let at = 2;
				if (size === 126) {
					if (buffered.length < 4) return;
					size = buffered.readUInt16BE(2);
					at = 4;
				} else if (size === 127) {
					if (buffered.length < 10) return;
					size = Number(buffered.readBigUInt64BE(2));
					at = 10;
				}
				const masked = (second & 0x80) !== 0;
				if (buffered.length < at + (masked ? 4 : 0) + size) return;
				const mask = masked ? buffered.subarray(at, at + 4) : null;
				at += masked ? 4 : 0;
				const payload = Buffer.from(buffered.subarray(at, at + size));
				if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
				buffered = buffered.subarray(at + size);
				const op = first & 0x0f;
				if (op === 8) {
					line.onclose?.(payload.length >= 2 ? payload.readUInt16BE(0) : 1005, payload.subarray(2).toString());
					line.onclose = null;
					line.close(1000);
					return;
				}
				if (op === 9) socket.write(frame(10, payload));
				if (op > 2) continue;
				if (op) kind = op;
				parts.push(payload);
				if (first & 0x80) {
					const whole = Buffer.concat(parts);
					parts = [];
					line.onmessage?.(kind === 1 ? whole.toString() : whole, kind === 2);
				}
			}
		});
		socket.on("close", () => {
			over = true;
			server.lines.delete(line);
			line.onclose?.(1006, "");
		});
		socket.on("error", () => {});
		onLine(line);
	});
	return server;
}

/** A page's end of a line, awaited: what it heard, and how it ended. */
export function follow(socket) {
	socket.binaryType = "arraybuffer";
	const heard = [];
	let wake = () => {};
	const opened = new Promise((resolve) => socket.addEventListener("open", () => resolve(true)));
	const closed = new Promise((resolve) =>
		socket.addEventListener("close", (e) => {
			resolve({ code: e.code, reason: e.reason });
			wake();
		}),
	);
	socket.addEventListener("error", () => {});
	socket.addEventListener("message", (e) => {
		heard.push(typeof e.data === "string" ? e.data : Buffer.from(e.data));
		wake();
	});
	return {
		socket,
		heard,
		opened,
		closed,
		/** The next message, or null when the line closed (or `ms` passed) first. */
		async next(ms = 5000) {
			const end = Date.now() + ms;
			while (!heard.length && socket.readyState <= 1 && Date.now() < end) await new Promise((resolve) => ((wake = resolve), setTimeout(resolve, 50)));
			return heard.length ? heard.shift() : null;
		},
	};
}
