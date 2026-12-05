// Frames: every window's app runs in a sandboxed frame, and this is the only thing it can talk to
// (spec §3.4). The shell carries its messages to the Core as the person, and carries the Core's
// state back. A frame gets scripts and nothing else: no origin, no network, no other window.
//
// The other side of these messages is system/lib/zimmo.js, the bridge every app's page loads.
// What crosses, page to shell: ready, change, action, report, resize, acted, host (and expose,
// which needs no answer). Shell to page: init, sync, result, act, files, theme, progress.
//
// A frame is an element this file makes and keeps; the screen only places it. Nothing that
// changes on the screen makes a frame again: it is made when its window first shows, and taken
// away when the window closes or has been hidden for ten minutes.

import { call, fileUrl, keepBytes, tell, unlockPdf, upload as uploadFile, windowState } from "../core/client.ts";
import { closeSound, hushSound, openSound, playSound } from "./sound.ts";
import { actorOf, onEvent, S, windowById } from "../core/store.ts";
import type { Actor, Win } from "../core/types.ts";
import { isDark, onSystemLook } from "../ui/kit.tsx";
import { lessMotion, textScale, used } from "../desktop/settings.ts";
import { hostCall, type HostContext } from "./host-calls.ts";
import { asset, kept, modules, safe } from "./pack.ts";
import { dragShape, sayShape } from "./regions.ts";
import { chooseOnComputer } from "../ui/ComputerChooser.tsx";

interface Frame {
	id: string;
	iframe: HTMLIFrameElement;
	/** One message at a time per frame, in order. */
	chain: Promise<unknown>;
	onResize?: (size: { w?: number; h?: number; tilt?: number | null }) => void;
	reportTimer?: ReturnType<typeof setTimeout>;
	/** The window's state, asked for as its frame was made: there when its page says it is ready. */
	first?: Promise<Awaited<ReturnType<typeof windowState>>>;
}

const frames = new Map<string, Frame>(); // window id → its frame
// the windows whose pages are told what happens among the workers (an app that holds `workers` asked)
const watching = new Set<string>();
const WORKER_EVENTS = new Set(["shell.chat", "shell.agents", "task.changed"]);

/**
 * Told on `window` when the person presses inside a frame. A page that does not load the bridge
 * (a web page's own page, inside its app's frame) cannot say so: there the shell goes by its own
 * loss of the keys to a frame, which the first press in one brings.
 */
export const FRAME_PRESS = "zimmo:frame-press";
/** The pointer came into an app's page: what the shell shows on hover hears it leave. */
export const FRAME_ENTERED = "zimmo:frame-entered";
const lastReport = new Map<string, number>();

const faces = (): Record<string, Actor | null> => {
	const m = S.m;
	if (!m) return {};
	return Object.fromEntries([m.person.id, ...m.agents.map((a) => a.id), "disk", "zimmo.core"].map((id) => [id, actorOf(id)]));
};

// widgets sit on the wallpaper, not in a window, so they keep their own paper whatever the look
const theme = (widget: boolean | undefined) => {
	// the apps' pages get the person's look as tokens, the corner scale among them (--z-r and its kin)
	const c = getComputedStyle(document.documentElement);
	// (the buttons and bars inside a page have a roundness of their own: the shell's are capsules, the glass's)
	const corners = Object.fromEntries((["r", "r-button", "r-capsule"] as const).map((k) => [k, c.getPropertyValue(k === "r" ? "--r" : k === "r-button" ? "--r-app-button" : "--r-app-capsule").trim() || "9px"]));
	const look = S.m?.shell?.theme;
	// in a window of the system's own there are no window buttons over the page: its top strip is the page's
	// (a shared file opened by its link is the same: the page's bar is above it, not over it)
	// (and no window buttons means no room kept for them beside the page's own bar)
	if (new URLSearchParams(location.search).has("window") || location.pathname.startsWith("/s/")) Object.assign(corners, { strip: "0px", "lights-room": "12px" });
	// a widget sits on the desktop at the desktop's own scale; a window's page scales its text as Settings says
	return { mode: !widget && isDark(look?.mode) ? "dark" : "light", accent: look?.accent, tokens: { ...corners, ...(look?.tokens ?? {}) }, textScale: widget ? 1 : textScale(), still: lessMotion() };
};
const isWidget = (id: string) => !!S.m?.desktop.widgets.some((w) => w.id === id);

// How much of a window's top right the shell's own marks take (the faces of who is in a shared
// file): a page whose bar is the window's top row keeps that much clear at its right end
// (frame.css, --z-here-room). Always said, so a room that is given back is heard too.
const roomAt = new Map<string, number>();
const themeOf = (id: string, widget: boolean | undefined) => {
	const t = theme(widget);
	return { ...t, tokens: { ...t.tokens, "here-room": `${roomAt.get(id) ?? 0}px` } };
};
/** Says how wide the shell's marks at a window's top right are now; its page hears it at once. */
export function keepRoom(id: string, px: number) {
	const next = Math.max(0, Math.round(px));
	if ((roomAt.get(id) ?? 0) === next) return;
	if (next) roomAt.set(id, next);
	else roomAt.delete(id);
	const f = frames.get(id);
	if (f) post(f, { type: "theme", theme: themeOf(id, isWidget(id)) });
}

/** Makes the frame for a window. The caller places it in the page. */
export function mountFrame(w: Pick<Win, "id" | "title" | "frame">, options: { onResize?: Frame["onResize"] } = {}): HTMLIFrameElement {
	const iframe = document.createElement("iframe");
	// scripts only: no same-origin, so the page inside cannot reach the Core's cookie or this page
	iframe.setAttribute("sandbox", "allow-scripts");
	iframe.setAttribute("title", w.title);
	iframe.setAttribute("referrerpolicy", "no-referrer");
	iframe.src = w.frame ?? "";
	// the page will ask for its state the moment its script runs: the asking starts now, beside the page's loading
	const first = windowState(w.id);
	first.catch(() => {});
	frames.set(w.id, { iframe, id: w.id, chain: Promise.resolve(), onResize: options.onResize, first });
	return iframe;
}

export function unmountFrame(id: string) {
	// a window that goes gives the microphone back
	closeSound(id);
	frames.get(id)?.iframe.remove();
	frames.delete(id);
	watching.delete(id);
	roomAt.delete(id);
	sayShape(id, null);
}

export const hasFrame = (id: string) => frames.has(id);
export const frameOf = (id: string) => frames.get(id)?.iframe;

/** A copy made of plain objects only: what is read from the mirror cannot cross to a frame as it is. */
function plainCopy<T>(value: T): T {
	if (Array.isArray(value)) return value.map(plainCopy) as T;
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainCopy(v)])) as T;
	return value;
}

const post = (f: Frame, message: Record<string, unknown>) => f.iframe.contentWindow?.postMessage(plainCopy({ zimmo: true, ...message }), "*");

async function init(f: Frame) {
	// (what was asked as the frame was made, unless the file changed since: then it is asked again)
	const ready = f.first;
	f.first = undefined;
	const s = (ready && (await ready.catch(() => null))) || (await windowState(f.id));
	const m = S.m;
	if (s.error || !m) return;
	const w = windowById(f.id);
	post(f, { type: "init", state: s.state, rev: s.rev, file: s.file, title: w?.title ?? "", madeBy: s.madeBy, changedBy: s.changedBy, person: { id: m.person.id, name: m.person.name }, home: m.home, theme: themeOf(f.id, w?.widget), actors: faces() });
}

// A change is a frame's own only on the screen that made it: the same window open on a second
// screen (another tab, the phone) has the same id, and must take the change as someone else's.
const SCREEN = crypto.randomUUID().slice(0, 8);

// one message at a time per frame, in order
const queue = (f: Frame, job: () => unknown) => (f.chain = f.chain.then(job, job));

interface FrameMessage {
	zimmo?: boolean;
	type?: string;
	width?: unknown;
	drag?: unknown;
	press?: unknown;
	/** when the page said it, by the clock both sides read */
	at?: unknown;
	x?: unknown;
	y?: unknown;
	id?: number;
	ops?: unknown;
	baseRev?: number;
	action?: unknown;
	input?: unknown;
	summary?: unknown;
	snapshot?: unknown;
	call?: unknown;
	result?: unknown;
	error?: unknown;
	method?: unknown;
	args?: Record<string, unknown>;
	w?: number;
	h?: number;
	tilt?: number | null;
	asset?: unknown;
	modules?: unknown;
	stamp?: unknown;
}

function onMessage(event: MessageEvent) {
	const m = event.data as FrameMessage | null;
	if (!m?.zimmo) return;
	const f = [...frames.values()].find((x) => x.iframe.contentWindow === event.source);
	if (!f) return;
	const w = windowById(f.id);
	if (!w) return;
	switch (m.type) {
		case "active":
			// the person pressed or typed in this window's page
			return used();
		case "pack":
			// the app's large files, which the browser keeps for this page and not for the frame's (pack.ts)
			return void pack(f, w, m);
		case "regions": {
			// which parts of the page the window is dragged by, and what in them is pressed (regions.ts)
			const across = typeof m.width === "number" && m.width > 0 ? m.width : 0;
			return void sayShape(f.id, across ? dragShape(m.drag, m.press, f.iframe.clientWidth / across) : null);
		}
		case "pressed":
			// a press in the page: what the shell holds open beside it hears it as a press elsewhere
			return void dispatchEvent(new CustomEvent(FRAME_PRESS, { detail: { window: f.id } }));
		case "entered":
		{
			// where in the shell's page, from where in the window's
			const box = f.iframe.getBoundingClientRect();
			const point = typeof m.x === "number" && typeof m.y === "number" ? { x: box.left + m.x, y: box.top + m.y } : null;
			return void dispatchEvent(new CustomEvent(FRAME_ENTERED, { detail: { window: f.id, at: typeof m.at === "number" ? m.at : Date.now(), point } }));
		}
		case "ready":
			return void queue(f, () => init(f));
		case "change":
			return void queue(f, async () => {
				try {
					const result = await call("window_change", { id: f.id, baseRev: m.baseRev, ops: m.ops, origin: `${SCREEN}:${f.id}:${m.id}` });
					post(f, { type: "result", id: m.id, result });
				} catch (error) {
					const err = error as { code?: string; message?: string };
					post(f, { type: "result", id: m.id, error: { code: err.code, message: err.message } });
					// the frame moved ahead of a change the Core refused: put it back on the Core's state
					const s = await windowState(f.id);
					if (!s.error) post(f, { type: "sync", state: s.state, rev: s.rev, ops: [], actor: null, own: false });
				}
			});
		case "action":
			return void tell("window_report", { id: f.id, action: String(m.action), input: m.input });
		case "report": {
			// summaries and snapshots, at most one every two seconds per window
			const last = lastReport.get(f.id) ?? 0;
			clearTimeout(f.reportTimer);
			f.reportTimer = setTimeout(
				() => {
					lastReport.set(f.id, Date.now());
					tell("window_report", { id: f.id, summary: m.summary, snapshot: m.snapshot });
				},
				Math.max(0, 2000 - (Date.now() - last)),
			);
			return;
		}
		case "resize":
			return void f.onResize?.(m);
		case "acted":
			// the page's answer to something the Core asked of it
			return void tell("window_report", { id: f.id, acted: { call: m.call, result: m.result, error: m.error } });
		case "host":
			return void host(f, w, m, event);
		// a window that was lent the speakers (sound.ts): a piece of a voice to play, or enough of it
		case "sound": {
			const s = m as unknown as { play?: unknown; rate?: unknown; hush?: unknown; close?: unknown };
			if (s.play instanceof ArrayBuffer) playSound(f.id, s.play, typeof s.rate === "number" ? s.rate : undefined);
			else if (s.hush) hushSound(f.id);
			else if (s.close) closeSound(f.id);
			return;
		}
	}
}

/**
 * The calls a frame may ask of the shell. Each is checked against its app's capabilities and the
 * path it names before the Core hears of it, in host-calls.ts, which also says what each one is;
 * the Core then runs it as the person, so it is logged as the person's own.
 *
 *   needs fs.read for the path      list, meta, peek, picture, versions, search, download { path }
 *   needs zimmo.open                open
 *   needs fs.write for every path   mkdir, create, import, rename, move, copy (fs.read for its source),
 *                                   trash, putBack, bind, revert
 *   needs fs.write for the Trash,   purge: what it deletes cannot come back. The page draws the
 *   the focused window and a real   confirmation and sends the call with the click's activation
 *   click                           (postMessage's includeUserActivation). Where the browser says
 *                                   there was none, the purge is refused; where it cannot say, the
 *                                   shell asks the person itself.
 *   any app, its own window         write, history, restore (its own file); saveBeside (a new file
 *                                   beside it) and download { name, … } (bytes it made), both
 *                                   refused when the browser says there was no click; window; view
 *
 * Never, whatever the app holds: "..", the Core's own .zimmo, a write under /System or ~/Settings,
 * a hidden name, or moving the home folder or one of its standing folders.
 */
async function host(f: Frame, w: Win, m: FrameMessage, event: MessageEvent) {
	const mirror = S.m;
	if (!mirror) return;
	const app = mirror.apps.find((a) => a.id === w.appId);
	// A message sent with its click says so (Chrome); sent without, it says there was none. A browser
	// that has no such word leaves the shell not knowing.
	const told = (event as MessageEvent & { userActivation?: { isActive: boolean } | null }).userActivation;
	const gesture = told ? told.isActive : typeof MessageEvent !== "undefined" && "userActivation" in MessageEvent.prototype ? false : null;
	const ctx: HostContext = {
		capabilities: [...(app?.capabilities ?? [])],
		appName: w.appName,
		appId: w.appId,
		home: mirror.home,
		file: w.file,
		focused: mirror.desktop.focus === w.id,
		gesture,
		apps: mirror.apps,
		call,
		shell: {
			thumbnail,
			download,
			upload: (dir, name, blob, token) => uploadFile(dir, name, blob, token !== undefined ? (loaded, total) => post(f, { type: "progress", token, loaded, total }) : undefined),
			keep: keepBytes,
			unlock: unlockPdf,
			confirm: async (text) => window.confirm(text),
			notices: () => S.m?.notifications ?? [],
			system: () => {
				const now = S.m;
				if (!now) return {};
				return {
					person: { id: now.person.id, name: now.person.name, avatar: now.person.avatar, securityImage: now.person.securityImage },
					workspaces: now.desktop.workspaces.map((ws) => ({ id: ws.id, name: ws.name })),
					current: now.desktop.current,
					apps: now.apps.filter((a) => !a.disabled).map((a) => ({ id: a.id, name: a.name, icon: a.icon, folder: a.folder, slots: a.slots, opens: a.opens, builtIn: a.builtIn })),
					agents: now.agents.map((a) => ({ id: a.id, name: a.name })),
					dnd: now.dnd,
					machine: (now as { machine?: unknown }).machine ?? null,
				};
			},
			person: async (patch) => {
				const res = await fetch("/api/person", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
				const out = (await res.json()) as { ok?: boolean; person?: unknown; error?: { code?: string; message?: string } };
				if (!out.ok) throw Object.assign(new Error(out.error?.message ?? "That could not be changed"), { code: out.error?.code ?? "internal" });
				return out.person;
			},
			cloud: async (body) => {
				const res = await fetch(body ? "/api/cloud" : "/api/cloud?reach=1", body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
				const out = (await res.json()) as { error?: { code?: string; message?: string } };
				if (out.error) throw Object.assign(new Error(out.error.message ?? "That could not be done"), { code: out.error.code ?? "internal" });
				return out;
			},
			// the cloud's own page, in a tab of its own: the address is the one this ZimmoOS is set to, never the page's word
			openCloud: async () => {
				const state = (await (await fetch("/api/cloud")).json()) as { url?: string | null };
				if (!state.url) throw Object.assign(new Error("No Zimmo Cloud is set"), { code: "invalid_state" });
				window.open(`${state.url}/cloud/`, "_blank", "noopener");
				return { opened: true };
			},
			keys: async (body) => {
				const res = await fetch("/api/keys", body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
				const out = (await res.json()) as { error?: { code?: string; message?: string }; there?: boolean; open?: boolean; keys?: { name: string }[] };
				if (out.error) throw Object.assign(new Error(out.error.message ?? "That could not be done"), { code: out.error.code ?? "internal" });
				return out;
			},
			chooseOnComputer: (opts) => chooseOnComputer(opts),
			agents: () => (S.m?.agents ?? []).map((a) => ({ id: a.id, name: a.name, role: a.role, status: a.status, state: a.state, model: a.model, app: a.app ?? null, tasks: [...(a.tasks ?? [])] })),
			models: () => (S.m?.providers ?? []).flatMap((p) => p.models),
			watchWorkers: (on) => void (on ? watching.add(f.id) : watching.delete(f.id)),
			// (sent as it is, not copied: a piece of sound is handed over, not cloned)
			sound: () => openSound(f.id, (message, transfer) => frames.get(f.id) === f && f.iframe.contentWindow?.postMessage({ zimmo: true, ...message }, "*", transfer ?? [])),
			window: () => {
				const now = windowById(w.id) ?? w;
				return { id: now.id, file: now.file, title: now.title, network: now.network !== false, focused: S.m?.desktop.focus === now.id, maximized: !!now.maximized };
			},
			view: {
				get: () => {
					try {
						return JSON.parse(localStorage.getItem(`zimmo.view:${w.file}`) ?? "null");
					} catch {
						return null;
					}
				},
				set: (value) => localStorage.setItem(`zimmo.view:${w.file}`, JSON.stringify(value)),
			},
			appView: {
				get: () => {
					try {
						return JSON.parse(localStorage.getItem(`zimmo.app:${w.appId ?? ""}`) ?? "null");
					} catch {
						return null;
					}
				},
				set: (value) => localStorage.setItem(`zimmo.app:${w.appId ?? ""}`, JSON.stringify(value)),
			},
		},
	};
	try {
		post(f, { type: "result", id: m.id, result: await hostCall(ctx, String(m.method), m.args ?? {}) });
	} catch (error) {
		const err = error as { code?: string; message?: string };
		post(f, { type: "result", id: m.id, error: { code: err.code ?? "internal", message: err.message } });
	}
}

/** A small picture as a data address, so a frame can show it without reaching the file itself. */
async function thumbnail(path: string, max = 320) {
	const img = new Image();
	img.src = fileUrl(path);
	await img.decode();
	// a drawing with no size of its own (an SVG that gives only a viewBox) is drawn at the size asked for
	const [w, h] = [img.naturalWidth || max, img.naturalHeight || max];
	const scale = Math.min(1, max / Math.max(w, h));
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(w * scale));
	canvas.height = Math.max(1, Math.round(h * scale));
	canvas.getContext("2d")?.drawImage(img, 0, 0, canvas.width, canvas.height);
	// WebP keeps a clear background clear, where the browser can write it; elsewhere this comes out as PNG
	return canvas.toDataURL("image/webp", 0.82);
}

/** Hands a file, or bytes a page made, to the computer: a frame is sandboxed and cannot start a download itself. */
function download({ path, name, base64, text, type }: { path?: string; name: string; base64?: string; text?: string; type?: string }) {
	const a = document.createElement("a");
	let made: string | null = null;
	if (path) a.href = fileUrl(path);
	else {
		const bytes = base64 !== undefined ? Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)) : (text ?? "");
		a.href = made = URL.createObjectURL(new Blob([bytes], { type }));
	}
	a.download = name;
	a.hidden = true;
	document.body.append(a);
	a.click();
	a.remove();
	if (made) setTimeout(() => URL.revokeObjectURL(made as string), 60_000);
	return { name };
}

/** Answers a frame that asks for one of its app's files, or for its modules with all they import. */
async function pack(f: Frame, w: Win, m: FrameMessage) {
	const answer = (body: Record<string, unknown>) => f.iframe.contentWindow?.postMessage({ zimmoPack: m.id, ...body }, "*");
	// on a web Core a guest's page has no door to an app's files: the frame is told to fetch for itself
	if (location.pathname.startsWith("/s/")) return answer({ ok: false, never: true });
	const app = kept(w.app, m.stamp);
	try {
		if (Array.isArray(m.modules)) {
			const base = new URL(f.iframe.src, location.href).href;
			return answer({ ok: true, modules: await modules(app, base, m.modules as { src?: string; text?: string }[]) });
		}
		if (!safe(m.asset)) return answer({ ok: false });
		answer({ ok: true, body: await asset(app, m.asset) });
	} catch {
		answer({ ok: false });
	}
}

const themeAll = () => {
	for (const f of frames.values()) post(f, { type: "theme", theme: themeOf(f.id, isWidget(f.id)) });
};

/** Starts carrying messages between the frames and the Core. Called once, when the shell starts. */
export function startFrames() {
	addEventListener("message", onMessage);
	addEventListener("blur", () => setTimeout(() => document.activeElement?.tagName === "IFRAME" && dispatchEvent(new CustomEvent(FRAME_PRESS, { detail: {} })), 0));
	// the Core's changes reach every frame that shows the file
	onEvent((e) => {
		if (watching.size && WORKER_EVENTS.has(e.type)) {
			for (const id of watching) {
				const f = frames.get(id);
				if (f) post(f, { type: "workers", event: e });
			}
		}
		if (e.type === "state.changed") {
			for (const id of e.windows ?? []) {
				const f = frames.get(id);
				if (!f) continue;
				// what was asked ahead for a page still loading is older than this change
				f.first = undefined;
				queue(f, async () => {
					const s = await windowState(id);
					if (s.error) return;
					post(f, { type: "sync", state: s.state, rev: s.rev, ops: e.ops, actor: e.actor, own: !!e.origin?.startsWith(`${SCREEN}:${id}:`), actors: faces() });
				});
			}
		} else if (e.type === "shell.act") {
			// behind whatever state is still on its way to the frame, so an action never overtakes the change before it
			const f = frames.get(e.window);
			if (f) queue(f, () => post(f, { type: "act", call: e.call, action: e.action, input: e.input, actor: e.actor ?? null }));
		} else if (e.type === "file.changed") {
			for (const f of frames.values()) post(f, { type: "files", path: e.path });
		} else if (e.type === "shell.changed") {
			// a moment later, so the shell has taken the change in first and the tokens read here are the new ones
			setTimeout(themeAll, 30);
		}
	});
	// with the mode on auto, the frames follow the system between light and dark
	onSystemLook(themeAll);
}
