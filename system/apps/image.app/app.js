// Photos: looking at a picture, and editing it.
//
// Looking: the picture fits the window; it can be zoomed and moved about. Editing is a session:
// Edit opens a panel of tools (crop, adjust, filters, markup, resize) and every change shows at
// once on a preview, but nothing is written until Done, which writes the picture once, as one new
// version. Cancel leaves the file as it was. What a session holds is a recipe (recipe.mjs); the
// same recipes are what an agent's actions make, so a person and an agent edit by the same code.
//
// The file is bytes in the Core: `zimmo.host("write")` writes them, each write is a version, and
// the versions list and Undo walk those.

import { icon } from "./icons.js";
import { ADJUST, NEUTRAL, LOOKS, FILTERS, histogram, autoAdjust } from "./pixels.mjs";
import * as G from "./geometry.mjs";
import * as M from "./markup.mjs";
import { fresh, untouched, plan, exportPlan, words, whyNot, kindName, sizeWords, sizeAfter, WRITES } from "./recipe.mjs";
import { sniff, readEdits, writeEdits, toBase64 } from "./meta.mjs";
import { decode, renderView, paintMarkup, renderFull, thumb } from "./render.js";

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") node.className = v;
		else if (k === "html") node.innerHTML = v;
		else if (k === "text") node.textContent = v;
		else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
		else node.setAttribute(k, v === true ? "" : v);
	}
	node.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
	return node;
};
/** A button with a picture: the words are its tooltip and its name for a screen reader. */
const press = (name, label, run, props = {}) => el("button", { type: "button", html: icon(name, 15), title: label, "aria-label": label, onclick: run, ...props });

const app = $("app");
const stage = $("stage");
const picture = $("picture");
const paper = $("paper");
const cropEl = $("crop");
const chosen = $("chosen");
const toolsEl = $("tools");
const sheet = $("sheet");
const scratch = document.createElement("canvas").getContext("2d");

/** The picture as the Core has it now. */
const pic = { rev: 0, bytes: null, type: "", why: null, src: null, w: 0, h: 0, size: 0, log: [], auto: null, url: null, broken: null };
/** How the picture lies on the stage: `k` screen pixels per picture pixel, its top left at x, y. */
const view = { fit: true, k: 1, x: 0, y: 0 };
/** The edit in progress, or null. */
let S = null;
let init = null;
const thumbs = new Map(); // version → a small picture of it (a data address), for the versions this window has seen
const didAt = new Map(); // version → what that edit did, in words

// ── loading the picture ──────────────────────────────────────────────────────

let loading = Promise.resolve();
const reload = () => (loading = loading.then(load, load));
async function load() {
	const rev = zimmo.rev;
	if (pic.rev === rev && !pic.broken) return;
	try {
		const res = await fetch(`@file?rev=${rev}`);
		if (!res.ok) throw new Error("not read");
		const bytes = new Uint8Array(await res.arrayBuffer());
		const type = sniff(bytes) ?? zimmo.state?.type ?? "";
		const why = whyNot(type);
		const blob = new Blob([bytes], { type });
		const src = why ? null : await decode(blob);
		const url = URL.createObjectURL(blob);
		picture.src = url;
		await picture.decode();
		if (pic.url) URL.revokeObjectURL(pic.url);
		Object.assign(pic, { rev, bytes, type, why, src, url, broken: null, size: bytes.length, w: src?.w ?? (picture.naturalWidth || 512), h: src?.h ?? (picture.naturalHeight || 512), log: readEdits(bytes), auto: src ? autoAdjust(histogram(src.small.data)) : null });
	} catch {
		Object.assign(pic, { rev, src: null, broken: "This picture could not be opened. The file may be damaged, or of a kind this browser cannot show." });
	}
	arrived();
}
function arrived() {
	app.classList.toggle("blank", !!pic.broken);
	$("blank").textContent = pic.broken ?? "";
	if (pic.src) thumbs.set(pic.rev, thumb(pic.src, 60).toDataURL(pic.src.clear ? "image/png" : "image/jpeg", 0.8));
	for (const e of pic.log) if (e.v) didAt.set(e.v, e.did);
	if (S) {
		// the picture changed under an edit (an agent, another screen): the edit carries over to the new one
		if (pic.why || pic.broken || S.saved) leave();
		else {
			regeo();
			looks();
			syncPanel();
		}
	}
	baseKey = "";
	sayAbout();
	toolState();
	draw();
	zimmo.report();
}

// ── where the picture lies ───────────────────────────────────────────────────

const box = () => ({ w: stage.clientWidth, h: stage.clientHeight });
const at = (e) => {
	const r = stage.getBoundingClientRect();
	return [e.clientX - r.left, e.clientY - r.top];
};
// while editing, the picture keeps clear of the window's edge and of the tools at its foot
const inset = () => (S ? { side: 14, top: 12, foot: 54 } : { side: 0, top: 0, foot: 0 });
const outSize = () => (S && pic.src ? sizeAfter(S.recipe, pic) : { w: pic.w || 1, h: pic.h || 1 });
function fitK(o = outSize()) {
	const b = box();
	const m = inset();
	return Math.max(0.001, Math.min((b.w - 2 * m.side) / o.w, (b.h - m.top - m.foot) / o.h, 1));
}
const maxK = (o = outSize()) => Math.min(64, Math.max(8, 640 / Math.max(o.w, o.h)));
function place() {
	const b = box();
	const m = inset();
	const o = outSize();
	const fit = fitK(o);
	if (view.fit || view.k <= fit) Object.assign(view, { k: fit, fit: true });
	const w = o.w * view.k;
	const h = o.h * view.k;
	const aw = b.w - 2 * m.side;
	const ah = b.h - m.top - m.foot;
	view.x = w <= aw ? m.side + (aw - w) / 2 : Math.min(m.side, Math.max(b.w - m.side - w, view.x));
	view.y = h <= ah ? m.top + (ah - h) / 2 : Math.min(m.top, Math.max(b.h - m.foot - h, view.y));
}
function zoomTo(k, px = box().w / 2, py = box().h / 2) {
	if (S?.tool === "crop") return; // the crop tool always shows the whole picture
	const fit = fitK();
	k = Math.min(maxK(), Math.max(fit, k));
	const ox = (px - view.x) / view.k;
	const oy = (py - view.y) / view.k;
	Object.assign(view, { k, fit: k <= fit * 1.0001, x: px - ox * k, y: py - oy * k });
	draw(true);
}
const zoomBy = (factor) => zoomTo(view.k * factor);
const zoomFit = () => ((view.fit = true), draw());

/** How the crop tool lays things out: the whole turned picture in view, the crop a box over it. */
function cropFrame() {
	const b = box();
	const geo = { ...S.recipe.geo, size: null };
	const l = G.layout(pic.w, pic.h, geo);
	const r = G.rotation(geo.angle);
	const c = Math.abs(r[0]);
	const s = Math.abs(r[1]);
	const pad = 22;
	const foot = 54;
	const k = Math.max(0.001, Math.min((b.w - 2 * pad) / (l.W * c + l.H * s), (b.h - pad - foot) / (l.W * s + l.H * c), 16));
	return { l, k, geo, ox: b.w / 2, oy: pad + (b.h - pad - foot) / 2 };
}

/** What to draw and where: the recipe, the output's top left on the stage, the scale. */
function framing() {
	if (S.compare) {
		// the original: in the same place when the edit has not reshaped it, else fitted
		const recipe = fresh();
		if (G.isPlain(S.recipe.geo) && S.tool !== "crop") return { x: view.x, y: view.y, k: view.k, recipe };
		const b = box();
		const m = inset();
		const k = Math.min((b.w - 2 * m.side) / pic.w, (b.h - m.top - m.foot) / pic.h, 1);
		return { x: (b.w - pic.w * k) / 2, y: m.top + (b.h - m.top - m.foot - pic.h * k) / 2, k, recipe };
	}
	if (S.tool === "crop") {
		const c = cropFrame();
		return { x: c.ox + c.k * (c.l.crop.cx - c.l.cw / 2), y: c.oy + c.k * (c.l.crop.cy - c.l.ch / 2), k: c.k, recipe: { ...S.recipe, geo: c.geo }, whole: true, crop: c };
	}
	return { x: view.x, y: view.y, k: view.k, recipe: S.recipe };
}

// ── drawing ──────────────────────────────────────────────────────────────────

// While something is being dragged the preview is drawn with fewer pixels, so it keeps up with
// the hand on any size of picture; a moment after the hand stops it is drawn again at the screen's own.
const LIVE = 1_000_000;
const STILL = 5_000_000;
const base = document.createElement("canvas"); // the picture with its colour, kept between frames while only markup changes
let baseKey = "";
let frame = 0;
let hurried = false;
let settle = 0;
function draw(quick = false) {
	hurried ||= quick;
	if (!frame) frame = requestAnimationFrame(paint);
}
function paint() {
	frame = 0;
	const quick = hurried;
	hurried = false;
	clearTimeout(settle);
	const b = box();
	if (b.w < 2 || b.h < 2 || !pic.rev) return;
	place();
	zoomLabel();
	if (!S || !pic.src) {
		picture.style.width = `${pic.w * view.k}px`;
		picture.style.height = `${pic.h * view.k}px`;
		picture.style.transform = `translate(${view.x}px, ${view.y}px)`;
		picture.classList.toggle("sharp", view.k >= 4);
		chequers(pic.src?.clear && { x: view.x, y: view.y, w: pic.w * view.k, h: pic.h * view.k });
		stage.classList.toggle("pan", !view.fit);
		return;
	}
	const f = framing();
	const l = G.layout(pic.w, pic.h, f.recipe.geo);
	const seen = f.whole ? b.w * b.h : Math.min(b.w, l.w * f.k) * Math.min(b.h, l.h * f.k);
	const ratio = Math.min(Math.min(2, devicePixelRatio || 1), Math.sqrt((quick ? LIVE : STILL) / Math.max(1, seen)));
	const W = Math.max(1, Math.round(b.w * ratio));
	const H = Math.max(1, Math.round(b.h * ratio));
	if (paper.width !== W || paper.height !== H) {
		paper.width = base.width = W;
		paper.height = base.height = H;
		baseKey = "";
	}
	const v = { x: f.x * ratio, y: f.y * ratio, scale: f.k * ratio };
	const key = JSON.stringify([pic.rev, f.recipe.geo, f.recipe.adjust, f.recipe.filter, f.recipe.blur, v, !!f.whole]);
	if (key !== baseKey) {
		renderView(base, pic.src, f.recipe, v, { whole: f.whole });
		baseKey = key;
	}
	const g = paper.getContext("2d");
	g.setTransform(1, 0, 0, 1, 0, 0);
	g.clearRect(0, 0, W, H);
	g.drawImage(base, 0, 0);
	if (!S.compare) paintMarkup(paper, pic.src, f.recipe, v, [...S.recipe.markup, S.draft].filter(Boolean), { whole: f.whole, skip: S.typing?.id });
	if (f.crop) {
		// what the crop leaves out is dimmed: the picture's own outline, less the crop's box
		g.setTransform(...G.chain([v.scale, 0, 0, v.scale, v.x, v.y], l.mat));
		g.beginPath();
		g.rect(0, 0, pic.w, pic.h);
		g.setTransform(1, 0, 0, 1, 0, 0);
		g.rect(v.x, v.y, l.crop.w * v.scale, l.crop.h * v.scale);
		g.fillStyle = "#00000094";
		g.fill("evenodd");
	}
	overlays(f, l);
	chequers(pic.src.clear && !f.whole && { x: f.x, y: f.y, w: l.w * f.k, h: l.h * f.k });
	stage.classList.toggle("pan", S.tool !== "crop" && !view.fit && (S.tool !== "markup" || S.mtool === "select"));
	stage.classList.toggle("ink", S.tool === "markup" && !["select", "text"].includes(S.mtool));
	stage.classList.toggle("words", S.tool === "markup" && S.mtool === "text");
	if (quick) settle = setTimeout(draw, 170);
}

/** The chequers under a picture that has clear parts, laid where the picture is; none when `where` is not given. */
function chequers(where) {
	const under = $("under");
	under.style.display = where ? "block" : "none";
	if (where) Object.assign(under.style, { transform: `translate(${where.x}px, ${where.y}px)`, width: `${where.w}px`, height: `${where.h}px` });
}

/** The pieces that lie over the picture: the crop box, the ring round a chosen item, the words being typed. */
function overlays(f, l) {
	if (f.crop) {
		const c = f.crop;
		const crop = c.l.crop;
		cropEl.style.left = `${c.ox + c.k * (crop.cx - crop.w / 2)}px`;
		cropEl.style.top = `${c.oy + c.k * (crop.cy - crop.h / 2)}px`;
		cropEl.style.width = `${c.k * crop.w}px`;
		cropEl.style.height = `${c.k * crop.h}px`;
	}
	const item = !S.compare && S.tool === "markup" && S.sel ? S.recipe.markup.find((x) => x.id === S.sel) : null;
	const onStage = (it) => G.chain(G.chain([f.k, 0, 0, f.k, f.x, f.y], l.mat), [...it.m, ...it.at]);
	chosen.style.display = item && !S.typing ? "block" : "none";
	if (item && !S.typing) {
		const t = onStage(item);
		const s = Math.sqrt(Math.abs(t[0] * t[3] - t[1] * t[2])) || 1;
		const pad = 5 / s;
		const [x0, y0, x1, y1] = M.bounds(item);
		const [px, py] = G.apply(t, [x0 - pad, y0 - pad]);
		chosen.style.width = `${(x1 - x0 + 2 * pad) * s}px`;
		chosen.style.height = `${(y1 - y0 + 2 * pad) * s}px`;
		chosen.style.transform = `matrix(${t[0] / s}, ${t[1] / s}, ${t[2] / s}, ${t[3] / s}, ${px}, ${py})`;
	}
	if (S.typing) {
		const it = S.recipe.markup.find((x) => x.id === S.typing.id);
		if (!it) return;
		const t = onStage(it);
		const s = Math.sqrt(Math.abs(t[0] * t[3] - t[1] * t[2])) || 1;
		Object.assign(S.typing.box.style, { fontSize: `${it.size * s}px`, color: it.color, transform: `matrix(${t[0] / s}, ${t[1] / s}, ${t[2] / s}, ${t[3] / s}, ${t[4]}, ${t[5]})` });
	}
}

// ── what the strip says, and the buttons that start and end an edit ───────────

let aboutText = "";
function sayAbout() {
	const size = outSize();
	const parts = pic.broken || !pic.rev ? [] : [`${size.w} × ${size.h}`, kindName(pic.type), sizeWords(pic.size)];
	if (parts.join("|") === aboutText) return;
	aboutText = parts.join("|");
	$("about").replaceChildren(...parts.map((text) => el("span", { text })));
	$("record").textContent = record();
}
/** The picture in a sentence or two, for a screen reader and for an agent reading the window. */
function record() {
	if (pic.broken) return pic.broken;
	const did = pic.log.flatMap((e) => e.did);
	return [`${init?.title ?? "Picture"}: ${pic.w} by ${pic.h} pixels, ${kindName(pic.type)}, ${sizeWords(pic.size)}, version ${pic.rev}.`, pic.why && `${pic.why}.`, did.length ? `Edits so far: ${did.join("; ")}.` : "No edits recorded in the file."].filter(Boolean).join(" ");
}
function describe() {
	if (pic.broken) return "Picture that could not be opened";
	const title = (init?.title ?? "Picture").slice(0, 22);
	const did = pic.log.flatMap((e) => e.did);
	const tail = S ? ", being edited" : did.length ? `; edits: ${did.slice(-2).join(", ")}` : "";
	return `${title}: ${pic.w} by ${pic.h} ${kindName(pic.type)}, ${sizeWords(pic.size)}${tail}`;
}
function buildLead() {
	const edit = el("button", { type: "button", class: "btn", text: "Edit", title: pic.why ?? "Edit the picture (E)", onclick: () => begin() });
	const cancel = el("button", { type: "button", class: "btn", text: "Cancel", title: "Leave the picture as it was (Escape)", onclick: () => leave() });
	const done = el("button", { type: "button", class: "btn main", id: "done", text: "Done", title: "Save the changes as a new version (Enter)", onclick: () => finish() });
	$("lead").replaceChildren(...(S ? [cancel, done] : [edit]));
}

let noteEl = null;
let noteTimer = 0;
function say(text, ms = 4500) {
	noteEl?.remove();
	clearTimeout(noteTimer);
	noteEl = null;
	if (!text) return;
	noteEl = el("div", { class: "note", role: "status", text });
	stage.append(noteEl);
	if (ms) noteTimer = setTimeout(() => say(""), ms);
}

// ── the capsule at the foot: zoom, and what goes with the mode ────────────────

function buildTools() {
	const bar = () => el("i");
	const zoom = [
		press("zoom-out", "Zoom out (-)", () => zoomBy(1 / 1.5), { "data-zoom": "out" }),
		el("button", { type: "button", class: "zoom", id: "zoom", title: "Fit the window, or actual size (0 and 1)", "aria-label": "Zoom", onclick: () => (Math.abs(view.k - 1) < 0.005 || !view.fit ? zoomFit() : zoomTo(1)) }),
		press("zoom-in", "Zoom in (+)", () => zoomBy(1.5), { "data-zoom": "in" }),
	];
	const copy = press("download", "Save a copy", () => copySheet(), { id: "copy" });
	if (!S) toolsEl.replaceChildren(...zoom, bar(), press("history", "Versions", () => versions(), { id: "versions" }), copy);
	else {
		const hold = press("square-split-horizontal", "Hold to see the original (\\)", null, { id: "compare", "aria-pressed": "false" });
		const show = (on) => () => compare(on, "pointer");
		for (const [type, on] of [["pointerdown", true], ["pointerup", false], ["pointerleave", false], ["pointercancel", false], ["blur", false]]) hold.addEventListener(type, show(on));
		hold.addEventListener("keydown", (e) => (e.key === " " || e.key === "Enter") && (e.preventDefault(), e.stopPropagation(), compare(true)));
		hold.addEventListener("keyup", () => compare(false));
		toolsEl.replaceChildren(press("undo-2", "Undo (Cmd Z)", () => travel(-1), { id: "undo" }), press("redo-2", "Redo (Shift Cmd Z)", () => travel(1), { id: "redo" }), bar(), ...zoom, bar(), hold, copy);
	}
	toolsEl.classList.toggle("keep", !!S);
	toolState();
}
function toolState() {
	if (S) {
		$("undo").disabled = S.at === 0;
		$("redo").disabled = S.at >= S.steps.length - 1;
	}
	for (const b of toolsEl.querySelectorAll("[data-zoom], #zoom")) b.disabled = S?.tool === "crop";
	zoomLabel();
}
function zoomLabel() {
	const label = $("zoom");
	if (!label) return;
	const text = S?.tool === "crop" ? "Fit" : `${Math.round(view.k * 100)}%`;
	if (label.textContent !== text) label.textContent = text;
}
/** Shows the original while something is held: the button under a pointer, or the key. */
function compare(on, by = "key") {
	if (!S || S.compare === on) return;
	S.compare = on;
	S.compareBy = by;
	$("compare")?.setAttribute("aria-pressed", String(on));
	cropEl.style.visibility = on ? "hidden" : "";
	draw();
}
// a mouse button let go outside the window is never heard here: a mouse moving with no button down ends the hold
addEventListener("pointermove", (e) => S?.compare && S.compareBy === "pointer" && e.pointerType === "mouse" && !e.buttons && compare(false));

// ── an edit: begin, steps to undo and redo, Done and Cancel ───────────────────

function begin(tool = "adjust") {
	if (S || pic.broken || !pic.rev) return;
	if (pic.why || !pic.src) return say(pic.why ?? "The picture has not loaded yet");
	closePop();
	S = { recipe: { ...fresh(), resize: null }, steps: [], at: 0, tool, ratio: "free", mtool: "pen", ink: M.COLOURS[0], thick: 3, tsize: 6, sel: null, typing: null, draft: null, compare: false, busy: false, saved: false, escAt: 0 };
	S.steps = [snap()];
	app.classList.add("edit");
	view.fit = true;
	buildLead();
	buildTools();
	looks();
	setTool(tool);
	zimmo.report();
}
function leave() {
	if (!S) return;
	S.typing?.box.remove();
	S = null;
	app.classList.remove("edit");
	delete app.dataset.tool;
	stage.classList.remove("ink", "words");
	chosen.style.display = "none";
	cropEl.style.visibility = "";
	view.fit = true;
	baseKey = "";
	say("");
	closePop();
	buildLead();
	buildTools();
	aboutText = "";
	sayAbout();
	draw();
	zimmo.report();
}
const snap = () => JSON.stringify({ recipe: S.recipe, ratio: S.ratio });
/** Marks the end of one change, so Undo comes back to here. */
function step() {
	const now = snap();
	if (now === S.steps[S.at]) return;
	S.steps.length = S.at + 1;
	S.steps.push(now);
	if (S.steps.length > 300) S.steps.shift();
	S.at = S.steps.length - 1;
	settled();
}
function travel(by) {
	if (!S || S.busy) return;
	endTyping();
	const to = S.at + by;
	if (to < 0 || to >= S.steps.length) return say(by < 0 ? "Nothing to undo" : "Nothing to redo", 1800);
	S.at = to;
	const was = JSON.parse(S.steps[to]);
	S.recipe = was.recipe;
	S.ratio = was.ratio;
	S.sel = null;
	settled();
	syncPanel();
	draw();
}
function settled() {
	toolState();
	sayAbout();
}

/** The edited picture as a file: its bytes with the record of edits inside, and what was done in words. */
async function bake(recipe, type, quality) {
	if (recipe.markup.some((i) => i.kind === "text")) await document.fonts.load(M.FONT(20)).catch(() => {});
	const { blob, w, h } = await renderFull(pic.src, recipe, { type, quality: quality ?? WRITES[type].quality, onProgress: (p) => S?.busy && say(`Saving, ${Math.round(p * 100)}%`, 0) });
	const did = words(recipe, pic);
	const bytes = writeEdits(new Uint8Array(await blob.arrayBuffer()), [...pic.log, { at: Date.now(), v: zimmo.rev + 1, did }]);
	return { bytes, w, h, type, did };
}
const signed = (entry) => ({ ...entry, by: init?.person?.name });

/** Done: one write, one version. A session that changed nothing writes nothing. */
async function finish() {
	if (!S || S.busy) return;
	endTyping();
	if (untouched(S.recipe)) return leave();
	S.busy = true;
	$("done").disabled = true;
	say("Saving", 0);
	let made = null;
	try {
		made = await bake(S.recipe, pic.type);
		const list = readEdits(made.bytes);
		if (list.length) made.bytes = writeEdits(made.bytes, [...list.slice(0, -1), signed(list.at(-1))]);
		const wrote = await zimmo.host("write", { base64: toBase64(made.bytes) });
		if (wrote?.version) didAt.set(wrote.version, made.did);
		// the session stays on screen until the new version has arrived, so the old picture never flashes back
		S.saved = true;
		say("");
		setTimeout(() => S?.saved && leave(), 4000);
	} catch (err) {
		S.busy = false;
		$("done").disabled = false;
		say(made && made.bytes.length > 1_400_000 ? `Not saved. The new picture is ${sizeWords(made.bytes.length)}, and this desktop did not take a save that large. Your changes are still here: make it smaller in Resize, or save a copy as JPEG at a lower quality.` : `Not saved: ${err.message}. Your changes are still here.`, 12000);
	}
}

// ── the panel: built once, shown while editing ────────────────────────────────

const TABS = [["crop", "Crop", "C"], ["adjust", "Adjust", "A"], ["filters", "Filters", "F"], ["markup", "Markup", "M"], ["resize", "Resize", "R"]];
const MTOOLS = [
	["select", "mouse-pointer-2", "Select and move", "V"],
	["pen", "pencil", "Pen", "P"],
	["marker", "highlighter", "Highlighter", "H"],
	["eraser", "eraser", "Eraser: rub out a stroke or a shape", "E"],
	["text", "type", "Words", "T"],
	["line", "slash", "Line", "L"],
	["arrow", "arrow-up-right", "Arrow", "W"],
	["rect", "square", "Rectangle", "B"],
	["ellipse", "circle", "Ellipse", "O"],
];
const SHAPES = [["free", "Free"], ["original", "Original"], ["1:1", "1:1"], ["4:3", "4:3"], ["3:2", "3:2"], ["16:9", "16:9"], ["3:4", "3:4"], ["2:3", "2:3"], ["9:16", "9:16"]];
const UPENDED = { "4:3": "3:4", "3:4": "4:3", "3:2": "2:3", "2:3": "3:2", "16:9": "9:16", "9:16": "16:9" };
const syncers = [];

/** A slider with its name and number. `set(value, live)`: live while it is dragged, then once when let go. */
function slider({ id, label, min, max, step: by, zero = 0, get, set, show }) {
	const input = el("input", { type: "range", id, min, max, step: by, "aria-label": label });
	const out = el("output", { for: id });
	const row = el("div", { class: "slide", title: "Double click to put back" }, el("label", { for: id, text: label }), out, input);
	const pct = (v) => ((v - min) / (max - min)) * 100;
	const sync = () => {
		const v = get();
		if (+input.value !== v) input.value = v;
		out.textContent = show(v);
		row.classList.toggle("moved", v !== zero);
		input.style.setProperty("--from", `${pct(Math.min(zero, v))}%`);
		input.style.setProperty("--to", `${pct(Math.max(zero, v))}%`);
	};
	input.addEventListener("input", () => (set(+input.value, true), sync()));
	input.addEventListener("change", () => (set(+input.value, false), sync()));
	const back = () => (set(zero, false), sync());
	row.addEventListener("dblclick", back);
	input.addEventListener("keydown", (e) => (e.key === "Backspace" || e.key === "Delete") && (e.preventDefault(), back()));
	syncers.push(sync);
	return row;
}
const plus = (v, digits = 0) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}`;

function buildPanel() {
	$("tabs").replaceChildren(...TABS.map(([id, label, key]) => el("button", { type: "button", role: "tab", "data-tab": id, text: label, title: `${label} (${key})`, onclick: () => setTool(id) })));
	const section = (id, ...kids) => el("section", { "data-tool": id, role: "tabpanel", "aria-label": TABS.find((t) => t[0] === id)[1] }, ...kids);

	const crop = section(
		"crop",
		el("h3", { text: "Shape" }),
		el("div", { class: "chips", id: "shapes" }, ...SHAPES.map(([id, label]) => el("button", { type: "button", "data-shape": id, text: label, title: id === "free" ? "Any shape" : id === "original" ? "The picture's own shape" : `${label.replace(":", " to ")}`, onclick: () => setShape(id) }))),
		el("h3", { text: "Straighten" }),
		slider({
			id: "angle", label: "Angle", min: -45, max: 45, step: 0.5, get: () => S.recipe.geo.angle, show: (v) => `${plus(v, v % 1 ? 1 : 0)}°`,
			set: (v, live) => ((S.recipe.geo.angle = v), regeo(), draw(live), live ? sayAbout() : step()),
		}),
		el("h3", { text: "Turn and flip" }),
		el("div", { class: "icons" }, press("rotate-ccw", "Turn left", () => turnBy("left")), press("rotate-cw", "Turn right", () => turnBy("right")), press("flip-horizontal-2", "Flip across", () => flipBy("across")), press("flip-vertical-2", "Flip up and down", () => flipBy("down"))),
		el("div", { class: "line" }, el("button", { type: "button", class: "btn", text: "Reset crop", onclick: resetCrop })),
	);

	const groups = [...new Set(ADJUST.map((a) => a.group))];
	const adjust = section(
		"adjust",
		el("div", { class: "line" }, el("button", { type: "button", class: "btn", html: `${icon("sparkles", 14)}<span>Auto</span>`, title: "Choose values from the picture's own light and colour", onclick: auto }), el("button", { type: "button", class: "btn", text: "Reset", title: "Put every slider back", onclick: () => ((S.recipe.adjust = { ...NEUTRAL }), step(), syncPanel(), draw()) })),
		...groups.flatMap((group) => [
			el("h3", { text: group }),
			...ADJUST.filter((a) => a.group === group).map((a) =>
				slider({
					id: `a-${a.key}`, label: a.label, min: a.min, max: a.max, step: a.step, get: () => S.recipe.adjust[a.key] ?? 0, show: (v) => (a.key === "exposure" ? plus(v, 2) : plus(v)),
					set: (v, live) => ((S.recipe.adjust[a.key] = v), draw(live), live || step()),
				}),
			),
		]),
	);

	const filters = section(
		"filters",
		el("div", { class: "looks", id: "looks" }),
		slider({ id: "strength", label: "Strength", min: 0, max: 100, step: 1, zero: 100, get: () => S.recipe.filter.strength, show: (v) => `${Math.round(v)}`, set: (v, live) => ((S.recipe.filter.strength = v), draw(live), live || step()) }),
	);

	const markup = section(
		"markup",
		el(
			"div",
			{ class: "icons grid", id: "mtools", role: "group", "aria-label": "Markup tools" },
			...MTOOLS.map(([id, pictureName, label, key]) => press(pictureName, `${label} (${key})`, () => setMarkTool(id), { "data-mtool": id })),
			press("trash-2", "Delete the chosen item (Delete)", removeChosen, { id: "remove" }),
		),
		el("h3", { text: "Colour" }),
		el("div", { class: "inks", id: "inks" }, ...M.COLOURS.map((c, i) => el("button", { type: "button", "data-ink": c, style: `background:${c}`, title: INKS[i], "aria-label": INKS[i], onclick: () => setInk(c) }))),
		el("h3", { text: "Size" }),
		slider({ id: "thick", label: "Thickness", min: 1, max: 12, step: 1, zero: 3, get: () => S.thick, show: (v) => `${v}`, set: (v, live) => ((S.thick = v), restyle(live)) }),
		slider({ id: "tsize", label: "Text size", min: 1, max: 20, step: 1, zero: 6, get: () => S.tsize, show: (v) => `${v}`, set: (v, live) => ((S.tsize = v), restyle(live)) }),
		el("p", { class: "hint", id: "mhint" }),
	);

	const field = (id, label) => el("label", {}, label, el("input", { id, type: "text", inputmode: "decimal", autocomplete: "off", "aria-label": label, oninput: () => resized(id), onchange: () => (syncPanel(), step()) }));
	const resize = section(
		"resize",
		el("div", { class: "seg", id: "units", role: "radiogroup", "aria-label": "Unit" }, el("button", { type: "button", "data-unit": "px", text: "Pixels", onclick: () => setUnit("px") }), el("button", { type: "button", "data-unit": "percent", text: "Percent", onclick: () => setUnit("percent") })),
		el("div", { class: "sizes", style: "margin-top:10px" }, field("rw", "Width"), press("lock", "Keep the shape: one side follows the other", toggleLock, { id: "lock" }), field("rh", "Height")),
		el("p", { class: "hint", id: "rhint" }),
		el("div", { class: "line" }, el("button", { type: "button", class: "btn", text: "Reset size", onclick: () => ((S.recipe.resize = null), regeo(), step(), syncPanel(), draw()) })),
	);
	sheet.replaceChildren(crop, adjust, filters, markup, resize);
	cropEl.replaceChildren(...["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((h) => el("b", { "data-h": h })));
}
const INKS = ["Red", "Orange", "Yellow", "Green", "Blue", "Purple", "White", "Black"];

function setTool(tool) {
	if (!S) return;
	endTyping();
	S.tool = tool;
	S.sel = null;
	app.dataset.tool = tool;
	for (const b of $("tabs").children) b.setAttribute("aria-selected", String(b.dataset.tab === tool));
	for (const s of sheet.children) s.classList.toggle("on", s.dataset.tool === tool);
	sheet.scrollTop = 0;
	baseKey = "";
	syncPanel();
	toolState();
	draw();
}
const HINTS = { select: "Click a stroke, a shape or words to choose it. Drag to move it, Delete removes it. Double click words to change them.", pen: "Draw on the picture.", marker: "Drag over what should stand out.", eraser: "Rub over a stroke or a shape to remove it.", text: "Click where the words go, type, then press Enter.", line: "Drag from one end to the other.", arrow: "Drag from the tail to the point.", rect: "Drag from corner to corner. Hold Shift for a square.", ellipse: "Drag from corner to corner. Hold Shift for a circle." };
function syncPanel() {
	if (!S) return;
	for (const sync of syncers) sync();
	for (const b of $("shapes").children) b.setAttribute("aria-pressed", String(b.dataset.shape === S.ratio));
	for (const b of $("looks").children) b.setAttribute("aria-pressed", String(b.dataset.look === S.recipe.filter.name));
	$("strength").disabled = S.recipe.filter.name === "none";
	for (const b of $("mtools").querySelectorAll("[data-mtool]")) b.setAttribute("aria-pressed", String(b.dataset.mtool === S.mtool));
	const item = S.sel && S.recipe.markup.find((x) => x.id === S.sel);
	for (const b of $("inks").children) b.setAttribute("aria-pressed", String(b.dataset.ink === (item?.color ?? S.ink)));
	$("remove").disabled = !item;
	$("mhint").textContent = HINTS[S.mtool];
	// the size fields show what the picture will be, unless one of them is being typed in
	const rz = S.recipe.resize;
	const unit = rz?.unit ?? "px";
	const l = G.layout(pic.w, pic.h, { ...S.recipe.geo, size: null });
	const out = sizeAfter(S.recipe, pic);
	const shown = unit === "px" ? [out.w, out.h] : [Math.round((out.w / l.cw) * 1000) / 10, Math.round((out.h / l.ch) * 1000) / 10];
	if (document.activeElement !== $("rw")) $("rw").value = shown[0];
	if (document.activeElement !== $("rh")) $("rh").value = shown[1];
	for (const b of $("units").children) b.setAttribute("aria-pressed", String(b.dataset.unit === unit));
	const locked = rz?.lock ?? true;
	// only when it changes: a button whose inside is replaced under the pointer loses the click that was on its way
	if ($("lock").getAttribute("aria-pressed") !== String(locked)) {
		$("lock").setAttribute("aria-pressed", String(locked));
		$("lock").innerHTML = icon(locked ? "lock" : "lock-open", 15);
	}
	if (!$("rhint").classList.contains("bad")) $("rhint").textContent = `Before resizing it is ${l.cw} × ${l.ch}. It will be ${out.w} × ${out.h}, ${megapixels(out)}.`;
}
const megapixels = (o) => (o.w * o.h >= 1e6 ? `${Math.round((o.w * o.h) / 1e5) / 10} megapixels` : `${(o.w * o.h).toLocaleString("en")} pixels`);

// ── crop, straighten, turn, flip ─────────────────────────────────────────────

const turned = () => G.turnedSize(pic.w, pic.h, S.recipe.geo.m);
function cropNow() {
	const [W, H] = turned();
	const g = S.recipe.geo;
	return G.fitCrop(W, H, g.angle, g.crop ?? { cx: 0, cy: 0, w: W, h: H });
}
/** After any change of shape: a crop that keeps everything is no crop, and the final size follows what was asked in Resize. */
function regeo() {
	const g = S.recipe.geo;
	const [W, H] = turned();
	if (g.crop) {
		const all = G.fitCrop(W, H, g.angle, { cx: 0, cy: 0, w: W, h: H });
		const now = G.fitCrop(W, H, g.angle, g.crop);
		if (Math.abs(now.w - all.w) < 0.5 && Math.abs(now.h - all.h) < 0.5 && Math.abs(now.cx - all.cx) < 0.5 && Math.abs(now.cy - all.cy) < 0.5) g.crop = null;
	}
	g.size = null;
	const rz = S.recipe.resize;
	if (!rz) return;
	const l = G.layout(pic.w, pic.h, g);
	try {
		const size = G.resizeTo({ w: l.cw, h: l.ch }, rz);
		if (size.w !== l.cw || size.h !== l.ch) g.size = size;
	} catch {}
}
function setShape(name) {
	S.ratio = name;
	if (name !== "free") {
		const [W, H] = turned();
		const g = S.recipe.geo;
		g.crop = G.ratioCrop(W, H, g.angle, G.ratioOf(name, W, H), cropNow());
	}
	regeo();
	step();
	syncPanel();
	draw();
}
function turnBy(way) {
	S.recipe.geo = G.turn(S.recipe.geo, way);
	const rz = S.recipe.resize;
	if (rz) S.recipe.resize = { ...rz, w: rz.h, h: rz.w };
	S.ratio = UPENDED[S.ratio] ?? S.ratio;
	regeo();
	step();
	syncPanel();
	draw();
}
function flipBy(axis) {
	S.recipe.geo = G.flip(S.recipe.geo, axis);
	regeo();
	step();
	syncPanel();
	draw();
}
function resetCrop() {
	Object.assign(S.recipe.geo, { m: [...G.UPRIGHT], angle: 0, crop: null });
	S.ratio = "free";
	regeo();
	step();
	syncPanel();
	draw();
}
/** The crop `from` with one of its handles pulled by dx, dy (in the picture's pixels). */
function pulled(from, h, dx, dy, ratio, least) {
	let x0 = from.cx - from.w / 2;
	let x1 = from.cx + from.w / 2;
	let y0 = from.cy - from.h / 2;
	let y1 = from.cy + from.h / 2;
	if (h.includes("w")) x0 = Math.min(x0 + dx, x1 - least);
	if (h.includes("e")) x1 = Math.max(x1 + dx, x0 + least);
	if (h.includes("n")) y0 = Math.min(y0 + dy, y1 - least);
	if (h.includes("s")) y1 = Math.max(y1 + dy, y0 + least);
	if (ratio) {
		let w = x1 - x0;
		let hh = y1 - y0;
		if (h.length === 2) {
			// a corner: the side pulled further leads, and the opposite corner stays where it is
			if (w / ratio > hh) hh = w / ratio;
			else w = hh * ratio;
			if (h.includes("w")) x0 = x1 - w;
			else x1 = x0 + w;
			if (h.includes("n")) y0 = y1 - hh;
			else y1 = y0 + hh;
		} else if (h === "e" || h === "w") {
			hh = w / ratio;
			y0 = from.cy - hh / 2;
			y1 = from.cy + hh / 2;
		} else {
			w = hh * ratio;
			x0 = from.cx - w / 2;
			x1 = from.cx + w / 2;
		}
	}
	return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
}
function cropTo(h, from, dx, dy, k) {
	const [W, H] = turned();
	const g = S.recipe.geo;
	const ratio = S.ratio === "free" ? null : G.ratioOf(S.ratio, W, H);
	g.crop = h === "move" ? G.fitCrop(W, H, g.angle, { ...from, cx: from.cx + dx, cy: from.cy + dy }) : G.limitCrop(W, H, g.angle, from, pulled(from, h, dx, dy, ratio, Math.max(2, 28 / k)));
	regeo();
}
// One drag of the crop at a time: of a handle, or of the whole box. It ends when the pointer lifts,
// and also when a lift was never heard (it happened outside the window): a mouse moving with no
// button down, or the capture being lost, ends it too.
let cropDrag = null;
function endCropDrag() {
	if (!cropDrag) return;
	cropDrag = null;
	if (!S) return;
	step();
	syncPanel();
	draw();
}
cropEl.addEventListener("pointerdown", (e) => {
	if (e.button || !S || S.busy) return;
	e.preventDefault();
	endCropDrag();
	cropEl.setPointerCapture(e.pointerId);
	cropEl.focus({ preventScroll: true });
	cropDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, k: cropFrame().k, h: e.target.dataset?.h ?? "move", from: cropNow() };
});
cropEl.addEventListener("pointermove", (e) => {
	const d = cropDrag;
	if (!d || e.pointerId !== d.id || !S) return;
	if (e.pointerType === "mouse" && !(e.buttons & 1)) return endCropDrag();
	cropTo(d.h, d.from, (e.clientX - d.x) / d.k, (e.clientY - d.y) / d.k, d.k);
	sayAbout();
	draw(true);
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) cropEl.addEventListener(type, endCropDrag);
function cropByKey(e) {
	const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
	if (!dir) return false;
	const k = cropFrame().k;
	const by = (e.altKey ? 1 : 8) / k;
	cropTo(e.shiftKey ? "se" : "move", cropNow(), dir[0] * by, dir[1] * by, k);
	step();
	syncPanel();
	draw();
	return true;
}

// ── adjust and filters ───────────────────────────────────────────────────────

function auto() {
	const found = pic.auto ?? {};
	if (!Object.keys(found).length) return say("This picture's light and colour are already balanced");
	Object.assign(S.recipe.adjust, { exposure: 0, brightness: 0, contrast: 0, highlights: 0, shadows: 0, vibrance: 0 }, found);
	step();
	syncPanel();
	draw();
}
/** The small previews of each look on this picture. */
function looks() {
	if (!S || !pic.src) return;
	$("looks").replaceChildren(
		...LOOKS.map((name) => {
			const c = thumb(pic.src, 124, { filter: { name, strength: 100 } });
			return el("button", { type: "button", "data-look": name, title: FILTERS[name].label, onclick: () => setLook(name) }, c, el("span", { text: FILTERS[name].label }));
		}),
	);
}
function setLook(name) {
	S.recipe.filter = { name, strength: S.recipe.filter.strength || 100 };
	step();
	syncPanel();
	draw();
}

// ── markup ───────────────────────────────────────────────────────────────────

/** Sizes follow the picture, not the zoom: a stroke is a share of the picture's longer side. */
const longSide = () => {
	const l = G.layout(pic.w, pic.h, { ...S.recipe.geo, size: null });
	return Math.max(l.cw, l.ch);
};
const widthFor = (kind) => Math.max(1, (longSide() * S.thick) / 600) * (kind === "marker" ? 5 : 1);
const textSize = () => Math.max(6, (longSide() * S.tsize) / 150);
const measured = (item) => ({ ...item, box: M.measure(scratch, item) });

function setMarkTool(id) {
	endTyping();
	S.mtool = id;
	if (id !== "select") S.sel = null;
	syncPanel();
	draw();
}
const chosenItem = () => (S?.sel ? S.recipe.markup.find((x) => x.id === S.sel) : null);
function swap(item) {
	S.recipe.markup = S.recipe.markup.map((x) => (x.id === item.id ? item : x));
}
function setInk(c) {
	S.ink = c;
	const item = chosenItem();
	if (item) (swap({ ...item, color: c }), step());
	if (S.typing) S.typing.box.style.color = c;
	syncPanel();
	draw();
}
/** A new thickness or text size goes to the chosen item too. */
function restyle(live) {
	const item = chosenItem();
	if (item) swap(item.kind === "text" ? measured({ ...item, size: textSize() }) : { ...item, width: widthFor(item.kind) });
	if (item) (draw(live), live || step());
}
function removeChosen() {
	const item = chosenItem();
	if (!item) return;
	endTyping(true);
	S.recipe.markup = S.recipe.markup.filter((x) => x.id !== item.id);
	S.sel = null;
	step();
	syncPanel();
	draw();
}

/** Words being typed: a box on the stage where the item is, in its size and colour. */
function typeIn(item) {
	endTyping();
	const boxEl = el("div", { id: "words", contenteditable: "plaintext-only", role: "textbox", "aria-label": "Words to put on the picture", spellcheck: "false" });
	boxEl.textContent = item.text;
	stage.append(boxEl);
	S.typing = { id: item.id, box: boxEl, before: item.text };
	S.sel = item.id;
	boxEl.addEventListener("keydown", (k) => {
		k.stopPropagation();
		if (k.key === "Escape") (k.preventDefault(), endTyping(true));
		else if (k.key === "Enter" && !k.shiftKey) (k.preventDefault(), endTyping());
	});
	boxEl.addEventListener("pointerdown", (e) => e.stopPropagation());
	boxEl.addEventListener("blur", () => endTyping());
	syncPanel();
	draw();
	// after the press that made it has ended, or the stage would take the focus back
	setTimeout(() => {
		boxEl.focus();
		getSelection().selectAllChildren(boxEl);
		if (!item.text) getSelection().collapseToEnd();
	}, 30);
}
/** Ends typing: Enter or a press elsewhere keeps the words, Escape puts back what was there. Words left empty are no item. */
function endTyping(cancel = false) {
	const t = S?.typing;
	if (!t) return;
	S.typing = null;
	const text = cancel ? t.before : t.box.innerText.replace(/ /g, " ").replace(/\s+$/, "");
	t.box.remove();
	const item = S.recipe.markup.find((x) => x.id === t.id);
	if (item && !text.trim()) {
		S.recipe.markup = S.recipe.markup.filter((x) => x.id !== t.id);
		S.sel = null;
	} else if (item) swap(measured({ ...item, text }));
	// with the words down, the arrow is back in hand to move them
	if (S.mtool === "text") S.mtool = "select";
	step();
	syncPanel();
	draw();
}

/** A press on the picture with a markup tool in hand. Answers what to do as the pointer moves and lifts. */
function markGesture(e, p) {
	const f = framing();
	const l = G.layout(pic.w, pic.h, f.recipe.geo);
	const inv = G.invert(l.mat);
	const src = (q) => G.apply(inv, [(q[0] - f.x) / f.k, (q[1] - f.y) / f.k]);
	const unit = 1 / (f.k * Math.sqrt(Math.abs(l.mat[0] * l.mat[3] - l.mat[1] * l.mat[2]))); // source pixels per screen pixel
	const s0 = src(p);
	const tool = S.mtool;
	if (tool === "select") {
		const found = M.pick(S.recipe.markup, s0, 6 * unit);
		S.sel = found?.id ?? null;
		syncPanel();
		draw();
		if (!found) return panGesture(p);
		let went = false;
		return {
			move(ev) {
				const s = src(at(ev));
				swap({ ...found, at: [found.at[0] + s[0] - s0[0], found.at[1] + s[1] - s0[1]] });
				went = true;
				draw(true);
			},
			up() {
				if (went) step();
				draw();
			},
		};
	}
	if (tool === "eraser") {
		let any = false;
		const rub = (s) => {
			const left = S.recipe.markup.filter((item) => !M.hit(item, s, 7 * unit));
			if (left.length === S.recipe.markup.length) return;
			S.recipe.markup = left;
			any = true;
			draw(true);
		};
		rub(s0);
		return { move: (ev) => rub(src(at(ev))), up: () => any && (step(), syncPanel(), draw()) };
	}
	if (tool === "text") {
		return {
			move() {},
			up() {
				const item = { id: M.newId(), kind: "text", at: s0, m: M.frameFor(S.recipe.geo), text: "", size: textSize(), color: S.ink, box: [1, 1] };
				S.recipe.markup = [...S.recipe.markup, item];
				typeIn(item);
			},
		};
	}
	const m = M.frameFor(S.recipe.geo);
	const local = (s) => G.act(G.back(m), [s[0] - s0[0], s[1] - s0[1]]);
	const start = { id: M.newId(), kind: tool, at: s0, m, color: S.ink, width: widthFor(tool) };
	const cancel = () => ((S.draft = null), draw());
	if (tool === "pen" || tool === "marker") {
		const item = { ...start, pts: [[0, 0]] };
		S.draft = item;
		let last = p;
		draw(true);
		return {
			move(ev) {
				// every sample the pointer made since the last frame, so a quick hand still draws a smooth line
				for (const one of ev.getCoalescedEvents?.().length ? ev.getCoalescedEvents() : [ev]) {
					const q = at(one);
					if (Math.hypot(q[0] - last[0], q[1] - last[1]) < 1.5) continue;
					last = q;
					item.pts.push(local(src(q)));
				}
				draw(true);
			},
			up() {
				S.draft = null;
				S.recipe.markup = [...S.recipe.markup, item];
				step();
				draw();
			},
			cancel,
		};
	}
	const item = tool === "line" || tool === "arrow" ? { ...start, to: [0, 0] } : { ...start, w: 0, h: 0 };
	S.draft = item;
	return {
		move(ev) {
			let [x, y] = local(src(at(ev)));
			if (ev.shiftKey && item.to) {
				// a line snaps to the eighths of a turn
				const turn = Math.round(Math.atan2(y, x) / (Math.PI / 4)) * (Math.PI / 4);
				const len = Math.hypot(x, y);
				[x, y] = [Math.cos(turn) * len, Math.sin(turn) * len];
			} else if (ev.shiftKey) {
				const side = Math.max(Math.abs(x), Math.abs(y));
				[x, y] = [Math.sign(x) * side, Math.sign(y) * side];
			}
			if (item.to) item.to = [x, y];
			else Object.assign(item, { w: x, h: y });
			draw(true);
		},
		up(ev) {
			S.draft = null;
			const q = at(ev);
			// a press with no drag is not a shape
			if (Math.hypot(q[0] - p[0], q[1] - p[1]) >= 4) {
				S.recipe.markup = [...S.recipe.markup, item];
				step();
			}
			draw();
		},
		cancel,
	};
}

// ── resize ───────────────────────────────────────────────────────────────────

/** A size field was typed in: the picture follows at once; a size that cannot be is said, and nothing changes. */
function resized(id) {
	const hint = $("rhint");
	const rz = S.recipe.resize ?? { unit: "px", lock: true };
	const raw = $(id).value.trim().replace(",", ".");
	const v = raw === "" ? NaN : Number(raw);
	const other = id === "rw" ? "rh" : "rw";
	const next = { unit: rz.unit, lock: rz.lock };
	if (id === "rw") next.w = v;
	else next.h = v;
	if (!rz.lock) {
		const o = Number($(other).value.trim().replace(",", "."));
		if (id === "rw") next.h = o;
		else next.w = o;
	}
	const l = G.layout(pic.w, pic.h, { ...S.recipe.geo, size: null });
	try {
		const size = G.resizeTo({ w: l.cw, h: l.ch }, next);
		hint.classList.remove("bad");
		S.recipe.resize = next;
		regeo();
		if (rz.lock) $(other).value = rz.unit === "px" ? (id === "rw" ? size.h : size.w) : $(id).value;
	} catch (err) {
		hint.classList.add("bad");
		hint.textContent = raw === "" ? "Type a size." : `${err.message}.`;
		return;
	}
	syncPanel();
	sayAbout();
	draw();
}
function setUnit(unit) {
	const rz = S.recipe.resize;
	const l = G.layout(pic.w, pic.h, { ...S.recipe.geo, size: null });
	const out = sizeAfter(S.recipe, pic);
	// the same size, said in the other unit
	S.recipe.resize = unit === "px" ? { unit, lock: rz?.lock ?? true, w: out.w, ...(rz?.lock === false ? { h: out.h } : {}) } : { unit, lock: rz?.lock ?? true, w: (out.w / l.cw) * 100, ...(rz?.lock === false ? { h: (out.h / l.ch) * 100 } : {}) };
	regeo();
	$("rhint").classList.remove("bad");
	step();
	syncPanel();
}
function toggleLock() {
	const rz = S.recipe.resize ?? { unit: "px", lock: true };
	const l = G.layout(pic.w, pic.h, { ...S.recipe.geo, size: null });
	const out = sizeAfter(S.recipe, pic);
	const both = rz.unit === "px" ? { w: out.w, h: out.h } : { w: (out.w / l.cw) * 100, h: (out.h / l.ch) * 100 };
	// locking again keeps the width and lets the height follow
	S.recipe.resize = rz.lock ? { unit: rz.unit, lock: false, ...both } : { unit: rz.unit, lock: true, w: both.w };
	regeo();
	$("rhint").classList.remove("bad");
	step();
	syncPanel();
	draw();
}

// ── the pointer on the picture: move it about, pinch it, or draw ──────────────

const pointers = new Map();
let gesture = null;
let pinch = null;
function panGesture(p) {
	if (view.fit || S?.tool === "crop") return null;
	let last = p;
	stage.classList.add("panning");
	return {
		move(ev) {
			const q = at(ev);
			view.x += q[0] - last[0];
			view.y += q[1] - last[1];
			last = q;
			draw(true);
		},
		up: () => stage.classList.remove("panning"),
		cancel: () => stage.classList.remove("panning"),
	};
}
stage.addEventListener("pointerdown", (e) => {
	if (e.target.closest(".tools, .pop, #crop, #words")) return;
	closePop();
	if (e.button !== 0 || S?.busy) return;
	// a press elsewhere while words are being typed only sets them down
	if (S?.typing) return endTyping();
	// a mouse is one pointer: any it left behind (its lift happened outside the window) is forgotten
	if (e.pointerType === "mouse" && pointers.size) (gesture?.cancel?.(), (gesture = pinch = null), pointers.clear());
	pointers.set(e.pointerId, at(e));
	stage.setPointerCapture(e.pointerId);
	if (pointers.size === 2) {
		// two fingers: whatever one of them had begun is dropped, and they zoom
		gesture?.cancel?.();
		gesture = null;
		const [a, b] = [...pointers.values()];
		pinch = { far: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, k: view.k };
		return;
	}
	gesture = S?.tool === "markup" && pic.src ? markGesture(e, at(e)) : panGesture(at(e));
});
stage.addEventListener("pointermove", (e) => {
	if (!pointers.has(e.pointerId)) return;
	// a mouse moving with no button down has lifted, even if the lift was never heard
	if (e.pointerType === "mouse" && !(e.buttons & 1)) return lifted(e);
	pointers.set(e.pointerId, at(e));
	if (pinch && pointers.size === 2) {
		const [a, b] = [...pointers.values()];
		zoomTo((pinch.k * Math.hypot(a[0] - b[0], a[1] - b[1])) / pinch.far, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
	} else gesture?.move(e);
});
function lifted(e) {
	if (!pointers.delete(e.pointerId)) return;
	if (pinch) {
		if (!pointers.size) pinch = null;
		return;
	}
	if (e.type === "pointercancel") gesture?.cancel?.();
	else gesture?.up?.(e);
	gesture = null;
}
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) stage.addEventListener(type, lifted);
// Cmd or Ctrl with the wheel zooms about the pointer (a pinch on a trackpad arrives so); the wheel alone moves a zoomed picture
stage.addEventListener(
	"wheel",
	(e) => {
		if (e.target.closest(".pop")) return;
		e.preventDefault();
		if (e.ctrlKey || e.metaKey) {
			// one notch of a mouse wheel is a step, not a leap
			const by = Math.max(-30, Math.min(30, e.deltaY * (e.deltaMode ? 20 : 1)));
			zoomTo(view.k * Math.exp(-by * 0.012), ...at(e));
		} else if (!view.fit && S?.tool !== "crop") {
			view.x -= e.deltaX;
			view.y -= e.deltaY;
			draw(true);
		}
	},
	{ passive: false },
);
stage.addEventListener("dblclick", (e) => {
	if (e.target.closest(".tools, .pop, #crop, #words")) return;
	if (S?.tool === "markup") {
		if (S.mtool !== "select") return;
		const item = chosenItem();
		if (item?.kind === "text") return typeIn(item);
		if (item) return;
	}
	// actual size where the pointer is, or back to the whole picture
	if (Math.abs(view.k - 1) < 0.005 || (!view.fit && view.k > 1)) zoomFit();
	else zoomTo(1, ...at(e));
});
new ResizeObserver(() => draw()).observe(stage);

// ── lists that open above the capsule ────────────────────────────────────────

const closePop = () => document.querySelector(".pop")?.remove();
const when = (ms) => {
	const d = new Date(ms);
	const today = d.toDateString() === new Date().toDateString();
	return today ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
};
/** The picture's versions: each one, who made it, what it did when that is known, and a way back. */
async function versions() {
	if (document.querySelector(".pop")) return closePop();
	let history;
	try {
		({ history } = await zimmo.host("history"));
	} catch (err) {
		return say(err.message);
	}
	const pop = el("div", { class: "pop", role: "menu", "aria-label": "Versions" }, el("h2", { text: "Versions" }));
	// A version that went back to an earlier one is the same picture as that one, so a small picture
	// seen of either serves both. (Only versions this window has shown have one: the page can read
	// the file as it is now, not as it was.)
	const backTo = (v) => Number(/^restored revision (\d+)/.exec(v.note ?? "")?.[1]) || null;
	for (let pass = 0; pass < 2; pass++)
		for (const v of history) {
			const from = backTo(v);
			if (!from) continue;
			if (thumbs.has(from) && !thumbs.has(v.version)) thumbs.set(v.version, thumbs.get(from));
			if (thumbs.has(v.version) && !thumbs.has(from)) thumbs.set(from, thumbs.get(v.version));
		}
	// the newest first; the first one is the picture as it came
	for (const v of history.toReversed()) {
		const now = v.version === zimmo.rev;
		const back = backTo(v);
		const did = back ? `back to version ${back}` : (didAt.get(v.version)?.join(", ") ?? (v.version === 1 ? "as it came" : ""));
		const face = thumbs.get(v.version);
		pop.append(
			el(
				"button",
				{ type: "button", class: "item", role: "menuitem", title: now ? "The picture as it is now" : `Go back to version ${v.version}`, onclick: () => (closePop(), now || restore(v.version)) },
				face ? el("img", { src: face, alt: "" }) : el("span", { class: "nothumb" }),
				el("span", { class: "what" }, el("b", { text: `Version ${v.version}${now ? ", now" : ""}` }), el("small", { text: [v.by, did].filter(Boolean).join(", ") })),
				el("time", { text: when(v.at) }),
			),
		);
	}
	if (history.length > 1) pop.append(el("hr"), el("button", { type: "button", class: "item", role: "menuitem", html: `${icon("undo-2", 14)}<span class="what"><b>Revert to original</b></span>`, title: "Go back to the first version", onclick: () => (closePop(), restore(1)) }));
	stage.append(pop);
	pop.querySelector("button")?.focus();
}
const restore = (version) => zimmo.host("restore", { version }).catch((err) => say(err.message));

/** Save a copy: the picture (as edited, while editing) to a new file beside this one, in a chosen kind and quality. */
function copySheet() {
	if (document.querySelector(".pop")) return closePop();
	if (pic.broken || !pic.rev) return;
	if (!pic.src) return say(pic.why);
	const want = { type: pic.type, quality: Math.round((WRITES[pic.type].quality ?? 0.92) * 100), name: null, touched: false };
	const kinds = el("div", { class: "seg", role: "radiogroup", "aria-label": "Kind of file" }, ...Object.entries(WRITES).map(([type, k]) => el("button", { type: "button", "data-type": type, text: k.name, onclick: () => ((want.type = type), (want.touched = true), sync()) })));
	const quality = el("input", { type: "range", min: 1, max: 100, step: 1, "aria-label": "Quality", oninput: () => ((want.quality = +quality.value), (want.touched = true), sync()) });
	const qualityOut = el("output");
	const qualityRow = el("div", { class: "field" }, el("span", { text: "Quality" }), quality, qualityOut);
	const name = el("input", { type: "text", "aria-label": "Name of the copy", spellcheck: "false", oninput: () => (want.name = name.value) });
	const said = el("p", { class: "said", role: "status" });
	const save = el("button", { type: "button", class: "btn main", text: "Save a copy", onclick: go });
	const pop = el("div", { class: "pop", role: "dialog", "aria-label": "Save a copy" }, el("h2", { text: "Save a copy" }), el("div", { class: "field" }, el("span", { text: "Kind" }), kinds), qualityRow, el("div", { class: "field" }, el("span", { text: "Name" }), name), said, el("div", { class: "row2" }, save));
	let turn = 0;
	function sync() {
		for (const b of kinds.children) b.setAttribute("aria-pressed", String(b.dataset.type === want.type));
		qualityRow.style.display = WRITES[want.type].lossy ? "" : "none";
		quality.value = want.quality;
		quality.style.setProperty("--from", "0%");
		quality.style.setProperty("--to", `${want.quality}%`);
		qualityOut.textContent = String(want.quality);
		if (want.name === null || !want.nameTouched) name.value = exportPlan({ format: want.type }, { type: pic.type, name: init.title }).name;
		// how large it will be: worked out a moment after the last change
		const mine = ++turn;
		said.textContent = "Working out the size";
		setTimeout(async () => {
			if (mine !== turn || !pop.isConnected) return;
			try {
				const made = await copyBytes(want);
				if (mine === turn) said.textContent = `${made.w} × ${made.h}, ${sizeWords(made.bytes.length)}`;
			} catch (err) {
				if (mine === turn) said.textContent = err.message;
			}
		}, 350);
	}
	name.addEventListener("input", () => (want.nameTouched = true));
	async function go() {
		save.disabled = true;
		turn++;
		try {
			const asked = exportPlan({ format: want.type, quality: want.quality, name: name.value }, { type: pic.type, name: init.title });
			said.textContent = "Saving";
			const made = await copyBytes(want);
			const done = await zimmo.host("copy", { name: asked.name, base64: toBase64(made.bytes) });
			said.textContent = `Saved as ${String(done?.path ?? asked.name).split("/").pop()}, ${sizeWords(made.bytes.length)}. This picture is as it was.`;
		} catch (err) {
			// the shell has to offer "copy" for a page to make a file beside its own; one that does not says so
			said.textContent = /There is no "copy"/.test(err.message) ? "This desktop does not let Photos make a new file yet, so no copy was saved." : `No copy was saved: ${err.message}`;
		}
		save.disabled = false;
	}
	stage.append(pop);
	sync();
	kinds.querySelector('[aria-pressed="true"]')?.focus();
}
/** The bytes a copy would have. A copy in the picture's own kind with nothing changed is the very same bytes. */
async function copyBytes(want) {
	const recipe = S ? S.recipe : fresh();
	if (!S && want.type === pic.type && !want.touched) return { bytes: pic.bytes, w: pic.w, h: pic.h };
	endTyping();
	const made = await bake(recipe, want.type, WRITES[want.type].lossy ? want.quality / 100 : undefined);
	if (untouched(recipe)) made.bytes = writeEdits(made.bytes, pic.log);
	return made;
}

// ── undo and redo between versions, when no edit is open ──────────────────────

// Going back writes the older picture as a new version, so `back` remembers which one is showing
// while the person keeps stepping; any other change ends the walk.
let back = null; // { at: the version showing, top: where the walk began }
let stepRev = 0; // the version a step is making, so its own arrival is not taken for another change
async function walk(by) {
	const from = back?.at ?? zimmo.rev;
	const top = back?.top ?? zimmo.rev;
	const to = from + by;
	if (to < 1) return say("This is the first version");
	if (to > top) return say("Nothing to redo");
	stepRev = Infinity; // until the Core says which version it became
	try {
		stepRev = (await zimmo.host("restore", { version: to })).rev;
		back = to === top ? null : { at: to, top };
	} catch (err) {
		stepRev = 0;
		say(err.message);
	}
}

// ── keys ─────────────────────────────────────────────────────────────────────

addEventListener("keydown", (e) => {
	const t = e.target;
	const typing = t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || (t.tagName === "INPUT" && t.type !== "range");
	const cmd = e.metaKey || e.ctrlKey;
	if (e.key === "Escape") {
		if (document.querySelector(".pop")) return closePop();
		if (typing) return t.blur();
		if (!S) return view.fit || zoomFit();
		if (S.busy) return;
		if (gesture?.cancel) return (gesture.cancel(), (gesture = null));
		if (S.sel) return ((S.sel = null), syncPanel(), draw());
		if (S.tool === "markup" && S.mtool !== "select") return setMarkTool("select");
		// an edit with changes in it takes two presses to throw away
		if (untouched(S.recipe) || Date.now() - S.escAt < 3000) return leave();
		S.escAt = Date.now();
		return say("Press Escape again to leave without saving", 3000);
	}
	if (cmd && e.key.toLowerCase() === "z") {
		if (typing) return;
		e.preventDefault();
		return S ? travel(e.shiftKey ? 1 : -1) : walk(e.shiftKey ? 1 : -1);
	}
	if (typing || cmd || e.altKey !== (e.altKey && S?.tool === "crop")) return;
	const onButton = t.tagName === "BUTTON" || t.tagName === "A";
	if (e.key === "Enter" && !onButton) return (e.preventDefault(), S ? finish() : begin());
	if (e.key === "+" || e.key === "=") return zoomBy(1.5);
	if (e.key === "-" || e.key === "_") return zoomBy(1 / 1.5);
	if (e.key === "0") return zoomFit();
	if (e.key === "1") return zoomTo(1);
	const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	if (!S) return key === "e" && begin();
	if (S.busy) return;
	if (key === "\\") return compare(true);
	if (S.tool === "crop" && t.tagName !== "INPUT" && cropByKey(e)) return e.preventDefault();
	if (S.tool === "markup") {
		const item = chosenItem();
		if (item && (key === "Delete" || key === "Backspace") && t.tagName !== "INPUT") return (e.preventDefault(), removeChosen());
		const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
		if (item && dir && t.tagName !== "INPUT") {
			// a nudge: one pixel of the screen, ten with Shift
			e.preventDefault();
			const f = framing();
			const l = G.layout(pic.w, pic.h, f.recipe.geo);
			const by = (e.shiftKey ? 10 : 1) / f.k;
			const [dx, dy] = G.apply(G.invert([l.mat[0], l.mat[1], l.mat[2], l.mat[3], 0, 0]), [dir[0] * by, dir[1] * by]);
			swap(M.moved(item, [dx, dy]));
			step();
			return draw();
		}
		const mtool = MTOOLS.find((m) => m[3].toLowerCase() === key);
		if (mtool) return setMarkTool(mtool[0]);
	}
	const tab = TABS.find((x) => x[2].toLowerCase() === key);
	if (tab) return setTool(tab[0]);
});
addEventListener("keyup", (e) => e.key === "\\" && compare(false));
addEventListener("blur", () => compare(false));

// ── what an agent can do: each action makes a recipe, and the picture is written once ──

const EDITS = ["crop", "crop_ratio", "resize", "rotate", "flip", "straighten", "adjust", "auto", "filter", "draw", "text", "annotate"];
/** Waits until the picture on hand is the Core's latest. */
async function current() {
	for (let i = 0; i < 4 && (await loading, pic.rev !== zimmo.rev); i++) await reload();
	if (pic.broken) throw new Error(pic.broken);
}
for (const kind of EDITS)
	zimmo.onAction(kind, async (input) => {
		await current();
		if (pic.why) throw new Error(pic.why);
		const recipe = plan(kind, input, pic);
		recipe.markup = recipe.markup.map((item) => (item.kind === "text" ? measured(item) : item));
		if (kind === "auto" && untouched(recipe)) return { value: { changed: false, note: "The picture's light and colour are already balanced" } };
		const made = await bake(recipe, pic.type);
		return { write: toBase64(made.bytes), value: { changed: true, width: made.w, height: made.h, type: pic.type, size: made.bytes.length, did: made.did, ...(kind === "auto" ? { values: pic.auto } : {}) } };
	});
// A copy in another kind: the page cannot make a file beside its own, so the bytes go back to
// whoever asked, who writes them where it may (file_write). The picture itself is not changed.
zimmo.onAction("export", async (input) => {
	await current();
	if (pic.why) throw new Error(pic.why);
	const asked = exportPlan(input, { type: pic.type, name: init.title });
	const same = asked.type === pic.type && input.quality === undefined;
	const made = same ? { bytes: pic.bytes, w: pic.w, h: pic.h } : await bake(fresh(), asked.type, asked.quality ?? undefined);
	if (!same) made.bytes = writeEdits(made.bytes, pic.log);
	return { value: { name: asked.name, type: asked.type, width: made.w, height: made.h, size: made.bytes.length, base64: toBase64(made.bytes) } };
});
zimmo.onAction("info", async () => {
	await current().catch(() => {});
	return { value: { name: init.title, width: pic.w, height: pic.h, type: pic.type, format: kindName(pic.type), size: pic.size, version: pic.rev, editable: !pic.why && !pic.broken, reason: pic.why ?? pic.broken ?? null, edits: pic.log, beingEdited: !!S, adjustments: ADJUST.map((a) => ({ name: a.key, min: a.min, max: a.max })), filters: Object.keys(FILTERS) } };
});

// ── start ────────────────────────────────────────────────────────────────────

stage.append(el("p", { id: "record", style: "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap" }));
buildPanel();
zimmo.ready.then((first) => {
	init = first;
	picture.alt = init.title;
	buildLead();
	buildTools();
	zimmo.expose({ schema: true, describe });
	reload();
	zimmo.onChange((ops, info) => {
		// a change that is not a step of undo or redo ends that walk
		if (info.rev > stepRev) back = null;
		reload();
	});
});
