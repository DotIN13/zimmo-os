// Canvas: a pen.dev canvas, on ZimmoOS's own pen engine.
//
// The engine (crates/zimmo-pen, built to WebAssembly) holds the document, lays it out, says what to
// draw and turns every gesture and command into JSON Patch operations. This page is its hands and
// eyes: it gives it the pointer and the keys, measures words for it, plays back its display list
// (draw.ts), draws the marks of the selection over it (overlay.ts), and carries its changes to the
// Core and the Core's changes back through the bridge. Panels and menus are in ui.ts.

import "./style.css";
import init, { Pen } from "./pen/pen.js";
import { agentActions } from "./agent";
import { pasteSvg, takePendingCopy } from "./exchange";
import { dropComment, placingComment, present, startComment } from "./present";
import wasmUrl from "./pen/pen_bg.wasm?url";
import { play, type Assets, type View } from "./draw";
import { drawOverlay, type Overlay } from "./overlay";
import { buildUi, refreshUi, type Ui } from "./ui";

declare const zimmo: any;

const stage = document.getElementById("stage") as HTMLCanvasElement;
const marks = document.getElementById("marks") as HTMLCanvasElement;
const field = document.getElementById("field") as HTMLTextAreaElement;
const wrap = document.getElementById("wrap") as HTMLElement;

export let pen: Pen;
const strings: string[] = [];
let seen = [-1, -1, -1, -1]; // the engine's counters at the last look: picture, selection, marks, document
let seenZoom = 0;
let dark = false;
let ui: Ui;

// ── what the picture needs from outside: pictures and icons ──────────────────

const images = new Map<string, HTMLImageElement | null>();
const icons = new Map<string, string | null>();
let lucide: Record<string, Array<[string, Record<string, string>]>> | null = null;
let lucideAsked = false;

/** A picture by the address the file gives: one beside the canvas file, or one on the web. */
async function loadImage(url: string) {
	images.set(url, null);
	try {
		let src = url;
		if (/^https?:/i.test(url)) src = zimmo.net(url);
		else if (!/^data:/i.test(url)) {
			const file: string = zimmo.init?.file ?? "/";
			const path = url.startsWith("/") ? url : url.startsWith("~/") ? (zimmo.init?.home ?? "") + url.slice(1) : file.slice(0, file.lastIndexOf("/") + 1) + url.replace(/^\.\//, "");
			src = (await zimmo.host("picture", { path, max: 1600 })).url;
		}
		const img = new Image();
		img.src = src;
		await img.decode();
		images.set(url, img);
		redraw();
	} catch {
		// a picture that cannot be had stays an empty box
	}
}

const tagOf = ([tag, attrs]: [string, Record<string, string>]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`;

/** An icon by "library/name". Lucide's whole set is fetched once, when the first icon is drawn. */
function loadIcon(name: string) {
	icons.set(name, null);
	const [library, id] = name.split("/");
	if (library !== "lucide" && library !== "feather") return;
	const found = () => {
		const nodes = lucide?.[id];
		if (nodes) icons.set(name, nodes.map(tagOf).join(""));
		redraw();
	};
	if (lucide) return found();
	if (lucideAsked) return void setTimeout(() => lucide && found(), 400);
	lucideAsked = true;
	import("lucide-static/icon-nodes.json").then((set) => {
		lucide = (set.default ?? set) as unknown as typeof lucide;
		for (const waiting of [...icons.keys()].filter((k) => icons.get(k) === null)) {
			const nodes = lucide?.[waiting.split("/")[1]];
			if (nodes) icons.set(waiting, nodes.map(tagOf).join(""));
		}
		redraw();
	});
}

const assets: Assets = {
	image: (url) => images.get(url) ?? null,
	icon: (name) => icons.get(name) ?? null,
};

// ── drawing ──────────────────────────────────────────────────────────────────

let list: Float32Array = new Float32Array(0);
let frame = 0;

export function view(): View {
	const [x, y, zoom] = pen.camera();
	return { x, y, zoom, dpr: devicePixelRatio || 1, width: stage.clientWidth, height: stage.clientHeight };
}

/** Draws the picture again at the next frame. */
export function redraw() {
	if (frame) return;
	frame = requestAnimationFrame(() => {
		frame = 0;
		const v = view();
		for (const canvas of [stage, marks]) {
			const [w, h] = [Math.round(v.width * v.dpr), Math.round(v.height * v.dpr)];
			if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
		}
		const ctx = stage.getContext("2d")!;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, stage.width, stage.height);
		const missing = play(ctx, list, strings, v, assets);
		for (const need of missing) {
			const [kind, ...rest] = need.split(":");
			const name = rest.join(":");
			if (kind === "image" && !images.has(name)) void loadImage(name);
			if (kind === "icon" && !icons.has(name)) loadIcon(name);
		}
		drawOverlay(marks.getContext("2d")!, JSON.parse(pen.overlay()) as Overlay, v, dark, settings.pixelGrid);
		placeField();
	});
}

/** Looks at what changed in the engine since the last look, and shows it. */
export function refresh() {
	const now = Array.from(pen.versions());
	if (now[0] !== seen[0]) {
		list = pen.display();
		strings.push(...pen.new_strings());
	}
	// the zoom is part of what the panels say
	const zoom = pen.camera()[2];
	if (now[1] !== seen[1] || now[3] !== seen[3] || zoom !== seenZoom) refreshUi(ui);
	seen = now;
	seenZoom = zoom;
	stage.style.cursor = cursor ?? "default";
	redraw();
	pump();
}

// ── the engine and the Core ──────────────────────────────────────────────────

let flying = false;

/** Sends the next change, if none is on its way. The Core's answer comes back as a change of our own (`heard`). */
function pump() {
	if (flying) return;
	const change = pen.take_change();
	if (!change) return;
	flying = true;
	zimmo.change(JSON.parse(change)).then(
		(took: { applied?: number } | undefined) => {
			// a change that came to nothing sends no state back: it is done with here
			if (flying && took && took.applied === 0) {
				pen.ack("[]");
				flying = false;
				refresh();
			}
		},
		(err: { code?: string; message?: string }) => {
			flying = false;
			pen.refused(JSON.stringify(zimmo.state ?? {}), err?.code === "stale_rev");
			if (err?.code !== "stale_rev") ui?.say(err?.message ?? "That change was not taken");
			refresh();
		},
	);
}

function heard(ops: unknown[] | null, info: { own: boolean; state: unknown }) {
	if (info.own) {
		pen.ack(JSON.stringify(ops ?? []));
		flying = false;
	} else if (ops) pen.apply_remote(JSON.stringify(ops));
	// the engine could not follow, or was told nothing but the state: with nothing of ours on its way, the Core's state is taken whole
	if ((!ops || pen.lost()) && !flying && !pen.pending()) pen.reconcile(JSON.stringify(info.state ?? {}));
	refresh();
}

/** Runs one of the engine's commands by name, and shows what came of it. Answers what the command answered. */
export function command(name: string, args?: unknown): any {
	try {
		const out = JSON.parse(pen.command(name, args === undefined ? "" : JSON.stringify(args)) || "null");
		refresh();
		return out;
	} catch (err) {
		ui?.say(String((err as Error)?.message ?? err));
		refresh();
		return null;
	}
}

// ── the pointer and the keys ─────────────────────────────────────────────────

let space = false;
let cursor: string | null = null;
const mods = (e: MouseEvent | KeyboardEvent | WheelEvent) => (e.shiftKey ? 1 : 0) | (e.altKey ? 2 : 0) | (e.metaKey || e.ctrlKey ? 4 : 0) | (space ? 8 : 0);
const at = (e: MouseEvent) => {
	const box = stage.getBoundingClientRect();
	return [e.clientX - box.left, e.clientY - box.top] as const;
};

let last = { at: 0, x: 0, y: 0, button: 0, clicks: 0 };
let held = false; // a button is down on the stage
stage.addEventListener("pointerdown", (e) => {
	if (e.button === 2) return; // the menu's
	if (placingComment() && e.button === 0) {
		const [px, py] = at(e);
		const v = view();
		dropComment((px - v.x) / v.zoom, (py - v.y) / v.zoom);
		stage.style.cursor = "";
		return refresh();
	}
	stage.setPointerCapture(e.pointerId);
	if (document.activeElement === field) field.blur();
	stage.focus();
	const [x, y] = at(e);
	// a pointer event does not count clicks: a press soon after the last, in the same place, is the next of a run
	const again = e.timeStamp - last.at < 400 && Math.hypot(x - last.x, y - last.y) < 5 && e.button === last.button;
	last = { at: e.timeStamp, x, y, button: e.button, clicks: again ? last.clicks + 1 : 1 };
	held = true;
	pen.pointer_down(x, y, mods(e), e.button, last.clicks);
	refresh();
});
stage.addEventListener("pointermove", (e) => {
	const [x, y] = at(e);
	// a release that happened where this page could not hear it (over something of the shell's) ends the gesture here
	if (held && e.buttons === 0) {
		held = false;
		pen.pointer_up(x, y, mods(e));
	}
	pen.pointer_move(x, y, mods(e));
	pointerAt = [x, y];
	cursor = pen.cursor(x, y);
	refresh();
});
// Option pressed or let go where the pointer rests: the distances show or go (the engine measures)
let pointerAt: [number, number] = [0, 0];
for (const kind of ["keydown", "keyup"] as const)
	addEventListener(kind, (e) => {
		if (e.key !== "Alt" || !pen) return;
		pen.pointer_move(pointerAt[0], pointerAt[1], mods(e));
		refresh();
	});
stage.addEventListener("pointerup", (e) => {
	const [x, y] = at(e);
	held = false;
	pen.pointer_up(x, y, mods(e));
	refresh();
});
stage.addEventListener("pointercancel", () => {
	held = false;
	command("escape");
});
stage.addEventListener(
	"wheel",
	(e) => {
		e.preventDefault();
		const [x, y] = at(e);
		// two fingers move the canvas; with Cmd or a pinch they zoom about the pointer
		if (e.ctrlKey || e.metaKey) pen.zoom_at(x, y, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.01)));
		else pen.pan_by(-e.deltaX, -e.deltaY);
		refresh();
	},
	{ passive: false },
);
stage.addEventListener("contextmenu", (e) => {
	e.preventDefault();
	const [x, y] = at(e);
	// a press on something not selected selects it first, as a click would
	pen.pointer_down(x, y, 0, 0, 1);
	pen.pointer_up(x, y, 0);
	refresh();
	ui.menuAt(e.clientX, e.clientY);
});

const TOOL_KEYS: Record<string, string> = { v: "select", h: "hand", f: "frame", r: "rectangle", o: "ellipse", y: "polygon", l: "line", a: "arrow", p: "pen", t: "text", n: "note" };

/** A key, when the canvas (not a field of a panel) has the keyboard. */
function key(e: KeyboardEvent) {
	const typing = (e.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]");
	if (typing) return;
	const cmd = e.metaKey || e.ctrlKey;
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	const done = () => e.preventDefault();
	if (k === " " && !space) {
		space = true;
		return done();
	}
	if (cmd && k === "z") return done(), command(e.shiftKey ? "redo" : "undo");
	if (cmd && k === "y") return done(), command("redo");
	if (cmd && k === "a") return done(), command("selectAll");
	if (cmd && k === "d") return done(), command("duplicate");
	if (cmd && k === "g") return done(), command(e.shiftKey ? "ungroup" : e.altKey ? "frame" : "group");
	// with Option a letter key types another letter: the key itself is read
	if (cmd && e.altKey && e.code === "KeyC") return done(), copyStyle();
	if (cmd && e.altKey && e.code === "KeyV") return done(), pasteStyle();
	if (cmd && (k === "c" || k === "x" || k === "v")) return; // the browser's own copy, cut and paste events carry these
	if (cmd && k === "0") return done(), command("zoom", { fit: "all" });
	if (cmd && k === "1") return done(), command("zoom", { to: 1 });
	if (cmd && k === "2") return done(), command("zoom", { fit: "selection" });
	if (cmd && (k === "=" || k === "+")) return done(), command("zoom", { by: 1.25 });
	if (cmd && k === "-") return done(), command("zoom", { by: 0.8 });
	if (cmd && k === "]") return done(), command("order", { how: e.altKey ? "front" : "forward" });
	if (cmd && k === "[") return done(), command("order", { how: e.altKey ? "back" : "backward" });
	if (cmd && e.shiftKey && k === "h") return done(), ui.toggle("hide");
	if (cmd && e.shiftKey && k === "l") return done(), ui.toggle("lock");
	if (cmd && e.shiftKey && k === "e") return done(), ui.exportSheet();
	if (cmd && k === "e") return done(), void exportAs("png");
	if (cmd && e.shiftKey && k === "r") return done(), void pasteReplace();
	if (cmd && k === "k") return done(), ui.palette();
	if (cmd && k === "Enter") return done(), void present(JSON.parse(pen.inspect()).items[0]?.key).catch((err) => ui.say(err.message));
	if (cmd && k === "/") return done(), ui.shortcuts();
	if (k === "?" ) return done(), ui.shortcuts();
	if (cmd && e.shiftKey && k === "'") return done(), settings.toggle("pixelGrid");
	if (cmd) return;
	if (k === "Delete" || k === "Backspace") return done(), command("delete");
	if (k === "Escape") return done(), command("escape");
	if (k === "Enter") return done(), command(e.shiftKey ? "parent" : "enter");
	if (e.shiftKey && k === "h") return done(), command("flip", { axis: "x" });
	if (e.shiftKey && k === "v") return done(), command("flip", { axis: "y" });
	if (k.startsWith("Arrow")) {
		const step = e.shiftKey ? settings.nudge : 1;
		const [dx, dy] = k === "ArrowLeft" ? [-step, 0] : k === "ArrowRight" ? [step, 0] : k === "ArrowUp" ? [0, -step] : [0, step];
		return done(), command("nudge", { dx, dy });
	}
	if (k === "]") return done(), command("order", { how: "front" });
	if (k === "[") return done(), command("order", { how: "back" });
	if (k === "c" && !e.shiftKey) return done(), startComment(), (stage.style.cursor = "copy"), ui.say("Click where the comment goes");
	if (TOOL_KEYS[k]) return done(), command("tool", { name: TOOL_KEYS[k] });
}
addEventListener("keydown", key);
addEventListener("keyup", (e) => {
	if (e.key === " ") space = false;
});
addEventListener("blur", () => (space = false));

// ── copy and paste ───────────────────────────────────────────────────────────

/** Copies what is selected: as the engine's own clipboard text, which another canvas can paste whole. */
function copy(e: ClipboardEvent, cut: boolean) {
	if (takePendingCopy(e)) return;
	if ((e.target as HTMLElement).closest?.("input, textarea")) return;
	e.preventDefault();
	const out = command(cut ? "cut" : "copy");
	if (!out) return;
	lastCopied = JSON.stringify(out);
	e.clipboardData?.setData("text/plain", lastCopied);
}
addEventListener("copy", (e) => copy(e, false));
addEventListener("cut", (e) => copy(e, true));
/** What this window copied last: its menu's Paste gives it back, since a page may not read the clipboard unasked. */
let lastCopied = "";
export const canPaste = () => lastCopied !== "";

/** The look of the first selected item, kept to put on others (Option Command C, Option Command V). */
const STYLE_KEYS = ["fill", "stroke", "strokeWidth", "strokeAlignment", "strokeDash", "strokeLinecap", "strokeLinejoin", "effect", "opacity", "cornerRadius", "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "textAlign", "underline", "strikethrough"];
let copiedStyle: Record<string, unknown> | null = null;
export const hasStyle = () => copiedStyle !== null;
export function copyStyle() {
	const first = JSON.parse(pen.inspect()).items[0];
	if (!first) return;
	copiedStyle = Object.fromEntries(STYLE_KEYS.map((k) => [k, first.props[k] ?? null]));
	ui.say("Copied its look");
}
export function pasteStyle() {
	if (!copiedStyle) return;
	command("set", { set: copiedStyle });
}

/** What was copied, put in place of what is selected: where the first one was, the same size (pen's paste to replace). */
export async function pasteReplace() {
	if (!lastCopied) return ui.say("Copy something first");
	const items = JSON.parse(pen.inspect()).items as Array<{ key: string; x: number; y: number; w: number; h: number }>;
	if (!items.length) return ui.say("Select what to replace");
	const at = items[0];
	const made = command("paste", { data: JSON.parse(lastCopied) });
	if (made === null) return;
	const pasted = JSON.parse(pen.inspect()).items.map((i: { key: string }) => i.key) as string[];
	command("set", { keys: pasted.slice(0, 1), set: { x: Math.round(at.x), y: Math.round(at.y), width: Math.round(at.w), height: Math.round(at.h) } });
	command("select", { keys: items.map((i) => i.key) });
	command("delete");
	command("select", { keys: pasted });
}

/** The view's own settings, for this window only: not kept in the file. */
export const settings = {
	pixelGrid: true,
	nudge: 10,
	toggle(key: "pixelGrid") {
		this[key] = !this[key];
		redraw();
		ui.say(this[key] ? "The pixel grid shows from 800%" : "No pixel grid");
	},
};
export const pasteCopied = () => void paste();

/** Pastes: items copied from a canvas, a picture from the clipboard, or plain words as a text. */
async function paste(e?: ClipboardEvent) {
	const text = e?.clipboardData?.getData("text/plain") ?? lastCopied;
	const picture = [...(e?.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
	if (picture) {
		const bytes = new Uint8Array(await picture.arrayBuffer());
		let binary = "";
		for (const b of bytes) binary += String.fromCharCode(b);
		try {
			const saved = await zimmo.host("saveBeside", { name: picture.name && !/^image\.\w+$/.test(picture.name) ? picture.name : "Picture.png", base64: btoa(binary) });
			const name = String(saved?.path ?? "").split("/").pop();
			const img = new Image();
			img.src = URL.createObjectURL(picture);
			await img.decode();
			const k = Math.min(1, 480 / Math.max(img.naturalWidth, img.naturalHeight));
			command("insert", { node: { type: "rectangle", name: name?.replace(/\.[^.]+$/, ""), width: Math.round(img.naturalWidth * k), height: Math.round(img.naturalHeight * k), fill: { type: "image", url: `./${name}`, mode: "fill" } } });
		} catch (err) {
			ui.say((err as Error)?.message ?? "That picture could not be saved");
		}
		return;
	}
	if (!text) return;
	// an SVG (from a file, or Figma's Copy as SVG) comes in as shapes to edit
	if (pasteSvg(text)) return;
	let data: unknown = null;
	try {
		data = JSON.parse(text);
	} catch {}
	// items copied from a canvas: this one's own clipboard, a pen document, an item or a list of items
	const d = data as { nodes?: unknown; children?: unknown; type?: unknown } | unknown[] | null;
	if (d && typeof d === "object" && (Array.isArray(d) ? d.length > 0 && d.every((n) => typeof (n as { type?: unknown })?.type === "string") : Array.isArray(d.nodes) || Array.isArray(d.children) || typeof d.type === "string")) {
		if (command("paste", { data })) return;
	}
	command("insert", { node: { type: "text", content: text.slice(0, 20_000), fontSize: 18 } });
}
addEventListener("paste", (e) => {
	if ((e.target as HTMLElement).closest?.("input, textarea")) return;
	e.preventDefault();
	void paste(e);
});

// ── typing in a text ─────────────────────────────────────────────────────────

let editing: string | null = null;

/** Puts the field over the text the engine says is being typed in, in the text's own place, size and tilt. */
function placeField() {
	const told = pen.text_field();
	if (!told) {
		if (editing !== null) {
			editing = null;
			field.hidden = true;
		}
		return;
	}
	const t = JSON.parse(told);
	const v = view();
	const [a, b, c, d, e, f] = t.matrix as number[];
	field.hidden = false;
	field.style.transform = `matrix(${a * v.zoom}, ${b * v.zoom}, ${c * v.zoom}, ${d * v.zoom}, ${e * v.zoom + v.x}, ${f * v.zoom + v.y})`;
	field.style.font = t.font;
	field.style.lineHeight = t.lineHeight ? `${t.lineHeight}px` : "";
	field.style.letterSpacing = `${t.letterSpacing ?? 0}px`;
	field.style.textAlign = t.align ?? "left";
	field.style.color = t.color ?? "";
	field.style.padding = `${t.pad}px`;
	field.style.width = `${t.auto ? Math.max(t.width + t.size, 40) : t.width}px`;
	field.style.height = `${Math.max(t.height, t.size * 1.3)}px`;
	field.style.whiteSpace = t.auto ? "pre" : "pre-wrap";
	if (editing !== t.key) {
		editing = t.key;
		field.value = t.content ?? "";
		field.focus({ preventScroll: true });
		field.select();
	}
}
field.addEventListener("input", () => editing && command("text", { key: editing, content: field.value }));
field.addEventListener("keydown", (e) => {
	e.stopPropagation();
	if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
		e.preventDefault();
		field.blur();
	}
});
field.addEventListener("blur", () => {
	if (editing === null) return;
	command("endText");
	stage.focus();
});

// ── words measured for the engine ────────────────────────────────────────────

const ruler = document.createElement("canvas").getContext("2d")!;
export function measure(text: string, font: string, spacing: number): number {
	if (ruler.font !== font) ruler.font = font;
	return ruler.measureText(text).width + spacing * [...text].length;
}

// ── out of the canvas: a picture or an SVG of what is selected, or of everything ──

/** A picture of some items (none: the whole canvas) at a scale, as a PNG data address, once the
 *  pictures and icons they need are loaded. */
export async function pictureOf(keys: string[], wanted = 2, white = false): Promise<{ url: string; width: number; height: number }> {
	const need = JSON.parse(pen.needs(JSON.stringify(keys))) as { icons: string[]; images: string[] };
	for (const n of need.icons) if (!icons.has(n)) loadIcon(n);
	await Promise.all(need.images.filter((u) => !images.has(u)).map((u) => loadImage(u)));
	const got = pen.display_of(JSON.stringify(keys));
	const [x, y, w, h] = [got[0], got[1], Math.max(1, got[2]), Math.max(1, got[3])];
	// as large as asked, as far as a canvas may be large
	const scale = Math.min(wanted, 8192 / Math.max(w, h));
	const out = document.createElement("canvas");
	[out.width, out.height] = [Math.ceil(w * scale), Math.ceil(h * scale)];
	const ctx = out.getContext("2d")!;
	if (white) {
		ctx.fillStyle = dark ? "#1c1c1e" : "#ffffff";
		ctx.fillRect(0, 0, out.width, out.height);
	}
	strings.push(...pen.new_strings());
	play(ctx, got.subarray(4), strings, { x: -x * scale, y: -y * scale, zoom: scale, dpr: 1, width: out.width, height: out.height }, assets, false);
	return { url: out.toDataURL("image/png"), width: out.width, height: out.height };
}

export async function exportAs(kind: "png" | "svg") {
	const keys = JSON.parse(pen.inspect()).items.map((i: { key: string }) => i.key) as string[];
	const need = JSON.parse(pen.needs(JSON.stringify(keys))) as { icons: string[]; images: string[] };
	const stem = String(zimmo.init?.title ?? "Canvas").replace(/\.[^.]+$/, "");
	try {
		if (kind === "svg") {
			const given = { icons: Object.fromEntries(need.icons.map((n) => [n, icons.get(n) ?? ""])), images: Object.fromEntries(need.images.map((u) => [u, images.get(u)?.src ?? u])) };
			const svg = pen.svg(JSON.stringify(keys), JSON.stringify(given), null);
			await zimmo.host("saveBeside", { name: `${stem}.svg`, text: svg });
			return ui.say(`Saved ${stem}.svg beside the canvas`);
		}
		const base64 = (await pictureOf(keys, 2)).url.split(",")[1];
		await zimmo.host("saveBeside", { name: `${stem}.png`, base64 });
		ui.say(`Saved ${stem}.png beside the canvas`);
	} catch (err) {
		ui.say((err as Error)?.message ?? "That could not be saved");
	}
}

// ── start ────────────────────────────────────────────────────────────────────

zimmo.ready.then(async () => {
	await init({ module_or_path: wasmUrl });
	pen = new Pen(Date.now() % 2 ** 31);
	pen.set_measure(measure);
	// the Rust Core takes a reorder as one move; the reference build has no such operation
	pen.set_moves(false);
	dark = document.documentElement.dataset.theme === "dark";
	pen.set_dark(dark);
	pen.load(JSON.stringify(zimmo.state ?? { version: "2.14", children: [] }));
	pen.set_viewport(stage.clientWidth, stage.clientHeight);
	ui = buildUi();
	command("zoom", { fit: "all" });

	zimmo.expose({ schema: true, describe: () => pen.describe() });
	agentActions();
	// what a console, or a check, may ask this page: what is selected, where its marks are, where the view is
	Object.assign(globalThis, { canvas: { facts: () => JSON.parse(pen.inspect()), marks: () => JSON.parse(pen.overlay()), state: () => JSON.parse(pen.state()), view } });
	zimmo.onChange(heard);
	new ResizeObserver(() => {
		pen.set_viewport(stage.clientWidth, stage.clientHeight);
		redraw();
	}).observe(wrap);
	new MutationObserver(() => {
		dark = document.documentElement.dataset.theme === "dark";
		pen.set_dark(dark);
		refresh();
	}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
	// fonts that arrive later change how wide words are
	document.fonts?.ready.then(() => {
		pen.remeasure();
		refresh();
	});
	// The keyboard is taken as the window opens only when the person is in it: a window's page may
	// not take it by itself, and the browser says so in the console when one tries.
	if (document.hasFocus() || (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive) stage.focus();
	refresh();
});
