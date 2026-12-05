// The line to the Core, behind an interface. Two are here: the Core's plain doors (fetch for
// calls, server-sent events for the stream), which every Core has, and the live link (spec §10.1):
// one WebSocket, `/api/live`, that carries calls and events both, in the order the Core made
// them. Nothing else in the shell knows which one is in use.

import type { Boot, CoreError, CoreEvent, Mirror, WindowState } from "./types.ts";

export type CallOutcome = { ok: true; result: unknown } | { ok: false; error?: CoreError };

export interface Transport {
	boot(): Promise<Boot>;
	setup(body: Record<string, unknown>): Promise<{ ok?: boolean; error?: CoreError }>;
	login(password: string, device: string): Promise<{ ok?: boolean; error?: CoreError }>;
	logout(): Promise<unknown>;
	mirror(): Promise<Mirror & { error?: CoreError }>;
	/** A window's file state, for its frame. */
	state(windowId: string): Promise<WindowState>;
	/** One tool call as the person. */
	call(tool: string, input: unknown): Promise<CallOutcome>;
	/**
	 * Every event after `cursor`, in order. `trouble` runs when the line drops; the line comes
	 * back by itself and goes on from the last event it carried. The answer closes it.
	 */
	events(cursor: number, on: (e: CoreEvent) => void, trouble: () => void): () => void;
	/** A file from this computer into a folder, under a free name. */
	upload(dir: string, name: string, blob: Blob, progress?: (loaded: number, total: number) => void): Promise<{ path: string }>;
}

async function getJson<T>(path: string): Promise<T> {
	const res = await fetch(path, { headers: { accept: "application/json" } });
	return res.json() as Promise<T>;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
	const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	return res.json() as Promise<T>;
}

/** The Core's doors as they are today: /api/… over fetch, /api/events as server-sent events. */
export function httpTransport(): Transport {
	return {
		boot: () => getJson("/api/boot"),
		setup: (body) => postJson("/api/setup", body),
		login: (password, device) => postJson("/api/login", { password, device }),
		logout: () => postJson("/api/logout", {}),
		mirror: () => getJson("/api/mirror"),
		state: (windowId) => getJson(`/api/state?window=${encodeURIComponent(windowId)}`),
		call: (tool, input) => postJson("/api/call", { tool, input }),
		events(cursor, on, trouble) {
			// the browser reconnects by itself and sends the last event's id, so nothing is missed
			const source = new EventSource(`/api/events?cursor=${cursor}`);
			source.onmessage = (msg) => on(JSON.parse(msg.data as string) as CoreEvent);
			source.onerror = () => trouble();
			return () => source.close();
		},
		upload(dir, name, blob, progress) {
			return new Promise((resolve, reject) => {
				const xhr = new XMLHttpRequest();
				xhr.open("POST", `/api/upload?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`);
				xhr.responseType = "json";
				if (progress) xhr.upload.onprogress = (e) => progress(e.loaded, e.total || blob.size);
				xhr.onload = () => {
					const out = xhr.response as { path?: string; error?: CoreError } | null;
					if (xhr.status === 200 && out?.path) resolve({ path: out.path });
					else reject(Object.assign(new Error(out?.error?.message ?? "That could not be brought in"), { code: out?.error?.code ?? "internal" }));
				};
				xhr.onerror = () => reject(Object.assign(new Error("The line to ZimmoOS dropped"), { code: "internal" }));
				xhr.send(blob);
			});
		},
	};
}

interface LiveMessage {
	id?: number;
	ok?: boolean;
	result?: unknown;
	error?: CoreError;
	event?: CoreEvent;
	lagged?: boolean;
}

/**
 * The live link (spec §10.1): one WebSocket to the Core for tool calls and events. The plain doors
 * stay beside it for what is a request by nature (boot, login, the mirror, a file brought in), and
 * for a call made while the socket is not open: nothing waits on the line coming back.
 *
 * The socket is open while someone hears events. When it drops it is opened again, a little later
 * each time, and the stream goes on from the last event it carried.
 */
export function liveTransport(): Transport {
	const http = httpTransport();
	let socket: WebSocket | null = null;
	let count = 0;
	const waiting = new Map<number, (answer: CallOutcome) => void>();
	let hearing: { cursor: number; on: (e: CoreEvent) => void; trouble: () => void } | null = null;
	let again: ReturnType<typeof setTimeout> | undefined;
	let wait = 400;
	// Events told live before the answer that carries the kept ones (the two are sent by different
	// hands in the Core) wait here, so what happened first is heard first. Null once the line is live.
	let early: CoreEvent[] | null = null;

	const dropped = () => {
		// a call on its way may or may not have run: its caller is told the line dropped, and decides
		for (const answer of waiting.values()) answer({ ok: false, error: { code: "offline", message: "The line to ZimmoOS dropped" } });
		waiting.clear();
	};

	function open() {
		clearTimeout(again);
		if (!hearing || socket) return;
		const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/live`);
		socket = ws;
		ws.onopen = () => {
			if (!hearing || socket !== ws) return ws.close();
			wait = 400;
			const id = ++count;
			early = [];
			// what was kept since the cursor comes with the answer, in order; then the line is live
			waiting.set(id, (answer) => {
				const live = early ?? [];
				early = null;
				if (!answer.ok || !hearing) return;
				const got = answer.result as { cursor: number; events: CoreEvent[] };
				for (const e of [...(got.events ?? []), ...live]) heard(e);
			});
			ws.send(JSON.stringify({ id, events: { cursor: hearing.cursor } }));
		};
		ws.onmessage = (frame) => {
			// (a socket that was let go may still deliver what was on its way: it is no longer this line's)
			if (socket !== ws) return;
			const m = JSON.parse(frame.data as string) as LiveMessage;
			if (m.event) return early ? void early.push(m.event) : heard(m.event);
			// this screen fell too far behind to be told everything: it reads the desktop again
			if (m.lagged) return hearing?.trouble();
			if (typeof m.id !== "number") return;
			const answer = waiting.get(m.id);
			waiting.delete(m.id);
			answer?.(m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error });
		};
		ws.onclose = () => {
			if (socket !== ws) return;
			socket = null;
			dropped();
			if (!hearing) return;
			hearing.trouble();
			again = setTimeout(open, wait);
			wait = Math.min(wait * 2, 5000);
		};
	}

	function heard(e: CoreEvent) {
		if (!hearing) return;
		// where the stream is, for the line coming back (an event that is not kept carries the cursor it was told at)
		const cursor = (e as { cursor?: number }).cursor;
		if (typeof cursor === "number" && cursor > hearing.cursor) hearing.cursor = cursor;
		hearing.on(e);
		// the Core tells a locked screen nothing more: the shell goes to see whether it is still signed in
		if (e.type === "session.locked") hearing.trouble();
	}

	return {
		...http,
		call(tool, input) {
			const ws = socket;
			if (!ws || ws.readyState !== WebSocket.OPEN) return http.call(tool, input);
			return new Promise((resolve) => {
				const id = ++count;
				waiting.set(id, resolve);
				ws.send(JSON.stringify({ id, call: { tool, input } }));
			});
		},
		events(cursor, on, trouble) {
			hearing = { cursor, on, trouble };
			open();
			return () => {
				hearing = null;
				clearTimeout(again);
				const ws = socket;
				socket = null;
				dropped();
				ws?.close();
			};
		},
	};
}
