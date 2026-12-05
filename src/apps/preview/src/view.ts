// The pages: one long scroll of them, each a sheet with its drawing, its text (to select and to
// find in), and room above for what other parts lay over it (links and form fields, marks, the
// box round what is selected). Only the pages near the window are drawn; the rest are sheets of
// the right size. A zoom restretches what is there at once and draws it sharp a moment later.

import { AnnotationMode, TextLayer, type PageViewport, type RenderTask } from "pdfjs-dist";
import { $, h } from "./dom.ts";
import type { Page, Pdf } from "./engine.ts";
import { turned, type Box, type State } from "./model.ts";

export interface Slot {
	/** its place in the PDF, from 1 */
	n: number;
	el: HTMLElement;
	page: Page | null;
	/** the page's object number: how marks name their page */
	ref: number;
	/** the page's size in points, unturned */
	pts: [number, number];
	/** the PDF's own turn of the page, and the turn it is shown at (with what was added here) */
	own: number;
	turn: 0 | 90 | 180 | 270;
	canvas: HTMLCanvasElement | null;
	/** what the canvas shows: "scale turn version", or "" */
	drawn: string;
	task: RenderTask | null;
	text: TextLayer | null;
	textFor: string;
	near: boolean;
	/** raised to draw the page again though nothing about its size changed */
	version: number;
}

export type Fit = "width" | "page" | "none";

export const V = {
	pdf: null as Pdf | null,
	slots: [] as Slot[],
	byRef: new Map<number, Slot>(),
	/** screen pixels to a point */
	scale: 96 / 72,
	fit: "width" as Fit,
	turns: {} as Record<string, number>,
	/** a PDF is being opened (or opened again after its pages changed): what asks for a page waits */
	loading: true,
};

const GAP = 14;
const PAD = 18;
const MOST_PIXELS = 4096 * 4096; // the largest drawing a page gets: sharper would only cost memory
const listeners = { page: [] as ((slot: Slot) => void)[], scroll: [] as (() => void)[], zoom: [] as (() => void)[] };
/** A sheet is ready, or changed size or turn, or got its text: what lies over it should be laid again. */
export const onPage = (fn: (slot: Slot) => void) => void listeners.page.push(fn);
export const onScroll = (fn: () => void) => void listeners.scroll.push(fn);
export const onZoom = (fn: () => void) => void listeners.zoom.push(fn);
const tell = (slot: Slot) => listeners.page.forEach((fn) => fn(slot));

const scroller = () => $("pages");

/** The size of a sheet on screen, for its points, its turn and the zoom. */
function sizeOf(slot: Slot): [number, number] {
	const [w, h] = slot.turn % 180 ? [slot.pts[1], slot.pts[0]] : slot.pts;
	return [w * V.scale, h * V.scale];
}

/** The page's own space on screen: its points as screen pixels inside its sheet, at this zoom and turn. */
export function viewportOf(slot: Slot, scale = V.scale): PageViewport | null {
	return slot.page?.getViewport({ scale, rotation: slot.turn }) ?? null;
}

/** A place on screen as a place on the page, in points. */
export function toPdf(slot: Slot, clientX: number, clientY: number): [number, number] {
	const box = slot.el.getBoundingClientRect();
	const at = viewportOf(slot)?.convertToPdfPoint(clientX - box.left, clientY - box.top) ?? [0, 0];
	return [at[0]!, at[1]!];
}

/** A box on the page, in points, as left, top, width and height inside its sheet. */
export function toSheet(slot: Slot, b: Box): { left: number; top: number; width: number; height: number } {
	const view = viewportOf(slot);
	if (!view) return { left: 0, top: 0, width: 0, height: 0 };
	const [x1, y1, x2, y2] = onView(view, b);
	return { left: x1, top: y1, width: x2 - x1, height: y2 - y1 };
}

/** A box in points as a box in a viewport's pixels: left, top, right, bottom. */
export function onView(view: PageViewport, b: number[]): Box {
	const p = view.convertToViewportPoint(b[0]!, b[1]!) as number[];
	const q = view.convertToViewportPoint(b[2]!, b[3]!) as number[];
	return [Math.min(p[0]!, q[0]!), Math.min(p[1]!, q[1]!), Math.max(p[0]!, q[0]!), Math.max(p[1]!, q[1]!)];
}

/** The sheet under a place on screen. */
export function slotAt(clientX: number, clientY: number): Slot | null {
	const el = (document.elementFromPoint(clientX, clientY) as HTMLElement | null)?.closest<HTMLElement>(".page");
	return el ? (V.slots[Number(el.dataset.n) - 1] ?? null) : null;
}

/** The page most of the window shows. */
export function current(): number {
	const box = scroller().getBoundingClientRect();
	const mid = box.top + Math.min(box.height / 2, 260);
	for (const slot of V.slots) if (slot.el.getBoundingClientRect().bottom > mid) return slot.n;
	return V.slots.length;
}

// ── laying out ───────────────────────────────────────────────────────────────

function lay(slot: Slot) {
	const [w, hgt] = sizeOf(slot);
	slot.el.style.width = `${Math.round(w)}px`;
	slot.el.style.height = `${Math.round(hgt)}px`;
	// the sheet says its size in points (as it is shown, turned or not), for whatever lays things over it by hand
	slot.el.dataset.w = String(Math.round((w / V.scale) * 100) / 100);
	slot.el.dataset.h = String(Math.round((hgt / V.scale) * 100) / 100);
	slot.el.style.setProperty("--total-scale-factor", String(V.scale));
	slot.el.style.setProperty("--scale-factor", String(V.scale));
}

/** Shows a PDF: a sheet a page at once, their real sizes as the pages are read. */
export async function show(pdf: Pdf, state: State | null) {
	clear();
	V.pdf = pdf;
	V.turns = state?.turns ?? {};
	const stack = $("stack");
	const first = await pdf.getPage(1);
	const size = (page: Page): [number, number] => [(page.view[2]! - page.view[0]!) * page.userUnit, (page.view[3]! - page.view[1]!) * page.userUnit];
	for (let n = 1; n <= pdf.numPages; n++) {
		const el = h("div", { class: "page", "data-n": n, "aria-label": `Page ${n}`, role: "group" });
		el.append(h("div", { class: "links" }), h("div", { class: "over" }));
		const slot: Slot = { n, el, page: null, ref: 0, pts: size(first), own: 0, turn: 0, canvas: null, drawn: "", task: null, text: null, textFor: "", near: false, version: 0 };
		V.slots.push(slot);
		stack.append(el);
		watcher.observe(el);
	}
	if (V.fit !== "none") V.scale = fitScale(V.fit, V.slots[0]!);
	V.slots.forEach(lay);
	const take = (slot: Slot, page: Page) => {
		slot.page = page;
		slot.ref = page.ref?.num ?? -slot.n;
		slot.own = page.rotate;
		slot.pts = size(page);
		slot.turn = turned(slot.own, V.turns[String(slot.ref)]);
		V.byRef.set(slot.ref, slot);
		lay(slot);
		tell(slot);
	};
	take(V.slots[0]!, first);
	schedule();
	// the rest are read in the background, a few at a time
	for (let n = 2; n <= pdf.numPages; n++) {
		if (V.pdf !== pdf) return;
		take(V.slots[n - 1]!, await pdf.getPage(n));
		if (n % 8 === 0) schedule();
	}
	schedule();
}

export function clear() {
	for (const slot of V.slots) {
		slot.task?.cancel();
		slot.text?.cancel();
		watcher.unobserve(slot.el);
	}
	V.slots = [];
	V.byRef.clear();
	$("stack").replaceChildren();
	V.pdf = null;
}

/** The pages' turns changed (here or on another screen). */
export function setTurns(turns: Record<string, number> | undefined) {
	V.turns = turns ?? {};
	for (const slot of V.slots) {
		const turn = turned(slot.own, V.turns[String(slot.ref)]);
		if (!slot.page || turn === slot.turn) continue;
		slot.turn = turn;
		lay(slot);
		tell(slot);
	}
	schedule();
}

// ── zoom ─────────────────────────────────────────────────────────────────────

function fitScale(fit: Fit, slot: Slot): number {
	const box = scroller();
	const [w, hgt] = slot.turn % 180 ? [slot.pts[1], slot.pts[0]] : slot.pts;
	const wide = (box.clientWidth - PAD * 2) / w;
	return Math.max(0.1, fit === "page" ? Math.min(wide, (box.clientHeight - PAD * 2) / hgt) : wide);
}

export const zoomPercent = () => Math.round((V.scale / (96 / 72)) * 100);

/** Sets the zoom, keeping the place under `anchor` (a point of the window; its middle when none) where it is. */
export function setScale(scale: number, fit: Fit = "none", anchor?: { x: number; y: number }) {
	const box = scroller();
	const next = Math.max(0.15, Math.min(12, scale));
	V.fit = fit;
	if (Math.abs(next - V.scale) < 0.0005) return;
	const rect = box.getBoundingClientRect();
	const ax = anchor ? anchor.x - rect.left : rect.width / 2;
	const ay = anchor ? anchor.y - rect.top : Math.min(rect.height / 2, 200);
	// what is under the anchor: a sheet and how far down and across it
	const slot = V.slots.find((s) => s.el.offsetTop + s.el.offsetHeight + GAP > box.scrollTop + ay) ?? V.slots.at(-1);
	const fy = slot ? (box.scrollTop + ay - slot.el.offsetTop) / Math.max(1, slot.el.offsetHeight) : 0;
	const fx = slot ? (box.scrollLeft + ax - slot.el.offsetLeft) / Math.max(1, slot.el.offsetWidth) : 0.5;
	V.scale = next;
	V.slots.forEach(lay);
	if (slot) {
		box.scrollTop = slot.el.offsetTop + fy * slot.el.offsetHeight - ay;
		box.scrollLeft = slot.el.offsetLeft + fx * slot.el.offsetWidth - ax;
	}
	V.slots.forEach((s) => s.near && tell(s));
	listeners.zoom.forEach((fn) => fn());
	// what is on screen is stretched now, and drawn sharp once the zoom has settled
	clearTimeout(sharpen);
	sharpen = window.setTimeout(schedule, 140);
}
let sharpen = 0;

export const zoomBy = (factor: number, anchor?: { x: number; y: number }) => setScale(V.scale * factor, "none", anchor);

/** Fits the width of the window, or a whole page in it; "none" is true size. */
export function fitTo(fit: Fit) {
	const slot = V.slots[current() - 1];
	if (!slot) return;
	setScale(fit === "none" ? 96 / 72 : fitScale(fit, slot), fit);
}

/** The window changed size: a fitted zoom follows it. */
export function resized() {
	const slot = V.slots[current() - 1];
	if (slot && V.fit !== "none") setScale(fitScale(V.fit, slot), V.fit);
}

// ── going places ─────────────────────────────────────────────────────────────

/** Scrolls to a page; `at` is a place on it in points (x, y from the page's bottom left) to bring near the top. */
export function goTo(n: number, at?: [number, number] | null, smooth = false) {
	const slot = V.slots[Math.max(1, Math.min(V.slots.length, n)) - 1];
	if (!slot) return;
	let top = slot.el.offsetTop - GAP;
	if (at && slot.page) {
		const y = viewportOf(slot)?.convertToViewportPoint(at[0], at[1])[1] ?? 0;
		top = slot.el.offsetTop + y - 60;
	}
	scroller().scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
}

// ── drawing the pages that are near ──────────────────────────────────────────

const watcher = new IntersectionObserver(
	(entries) => {
		for (const e of entries) {
			const slot = V.slots[Number((e.target as HTMLElement).dataset.n) - 1];
			if (!slot) continue;
			slot.near = e.isIntersecting;
			if (slot.near && slot.page) tell(slot);
		}
		schedule();
	},
	{ root: null, rootMargin: "700px 0px" },
);

let before: ((slot: Slot) => Promise<void>) | null = null;
/** Something to do with a sheet before the engine draws it. */
export const beforeDraw = (fn: (slot: Slot) => Promise<void>) => void (before = fn);

const keyOf = (slot: Slot) => `${V.scale.toFixed(4)} ${slot.turn} ${slot.version}`;
let busy = false;

/** Draws the next sheet that is near and not drawn at this zoom, nearest the middle of the window first. */
export function schedule() {
	if (busy || !V.pdf) return;
	const box = scroller().getBoundingClientRect();
	const mid = box.top + box.height / 2;
	const due = V.slots
		.filter((s) => s.near && s.page && s.drawn !== keyOf(s))
		.map((s) => {
			const r = s.el.getBoundingClientRect();
			return { s, far: r.top > mid ? r.top - mid : r.bottom < mid ? mid - r.bottom : 0 };
		})
		.sort((a, b) => a.far - b.far)[0]?.s;
	if (!due) return void tidy();
	busy = true;
	void draw(due).finally(() => {
		busy = false;
		schedule();
	});
}

async function draw(slot: Slot) {
	const page = slot.page!;
	const key = keyOf(slot);
	const [w, hgt] = sizeOf(slot);
	const density = Math.min(window.devicePixelRatio || 1, Math.sqrt(MOST_PIXELS / Math.max(1, w * hgt)));
	const viewport = page.getViewport({ scale: V.scale * density, rotation: slot.turn });
	const canvas = h("canvas", { class: "paper", "aria-hidden": "true" });
	canvas.width = Math.max(1, Math.floor(viewport.width));
	canvas.height = Math.max(1, Math.floor(viewport.height));
	slot.task?.cancel();
	// what the engine must leave out is said first: form fields, which are this app's own to draw
	// and fill, and annotations taken away here (links.ts)
	await before?.(slot);
	if (keyOf(slot) !== key) return;
	const task = page.render({ canvas, viewport, annotationMode: AnnotationMode.ENABLE_STORAGE });
	slot.task = task;
	try {
		await task.promise;
	} catch {
		return; // cancelled: a newer zoom is on its way
	} finally {
		if (slot.task === task) slot.task = null;
	}
	if (keyOf(slot) !== key || !slot.el.isConnected) return;
	slot.canvas?.remove();
	slot.canvas = canvas;
	slot.drawn = key;
	slot.el.prepend(canvas);
	slot.el.classList.add("drawn");
	await letters(slot);
}

/** The page's text, laid invisibly over its drawing so it can be selected and found. */
async function letters(slot: Slot) {
	const key = String(slot.turn);
	if (slot.text && slot.textFor === key) return;
	const page = slot.page!;
	slot.text?.cancel();
	slot.el.querySelector(".textLayer")?.remove();
	const container = h("div", { class: "textLayer" });
	const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport: page.getViewport({ scale: 1, rotation: slot.turn }) });
	slot.text = layer;
	slot.textFor = key;
	try {
		await layer.render();
	} catch {
		return;
	}
	if (slot.text !== layer) return;
	container.append(h("div", { class: "endOfContent" }));
	(slot.canvas ?? slot.el.firstChild!).after(container);
	listeners.page.forEach((fn) => fn(slot));
}

/** Sheets far from the window give their drawings back, so a long PDF does not hold them all. */
function tidy() {
	const kept = V.slots.filter((s) => s.canvas && !s.near);
	if (kept.length <= 6) return;
	const at = current();
	kept.sort((a, b) => Math.abs(b.n - at) - Math.abs(a.n - at));
	for (const slot of kept.slice(0, kept.length - 6)) {
		slot.canvas?.remove();
		slot.canvas = null;
		slot.drawn = "";
		slot.text?.cancel();
		slot.text = null;
		slot.textFor = "";
		slot.el.querySelector(".textLayer")?.remove();
		slot.el.classList.remove("drawn");
	}
}

/** Draws a page again though its size did not change (what the engine draws on it changed). */
export function redraw(slot: Slot) {
	slot.version++;
	schedule();
}

/** Starts the scroller: the wheel with Command or a pinch zooms, and scrolling is told to those who follow it. */
export function startView() {
	const box = scroller();
	box.addEventListener(
		"wheel",
		(e) => {
			if (!e.ctrlKey && !e.metaKey) return;
			e.preventDefault();
			zoomBy(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.01)), { x: e.clientX, y: e.clientY });
		},
		{ passive: false },
	);
	// two fingers on a touch screen: moved apart or together they zoom, about the place between them
	const fingers = new Map<number, { x: number; y: number }>();
	let apart = 0;
	const spread = () => {
		const [a, b] = [...fingers.values()];
		return a && b ? { far: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null;
	};
	box.addEventListener("pointerdown", (e) => {
		if (e.pointerType !== "touch") return;
		fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		apart = spread()?.far ?? 0;
	});
	box.addEventListener(
		"pointermove",
		(e) => {
			if (!fingers.has(e.pointerId)) return;
			fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			const now = spread();
			if (!now || !apart) return;
			e.preventDefault();
			if (Math.abs(now.far - apart) > 2) {
				zoomBy(now.far / apart, { x: now.x, y: now.y });
				apart = now.far;
			}
		},
		{ passive: false },
	);
	const lift = (e: PointerEvent) => {
		fingers.delete(e.pointerId);
		apart = 0;
	};
	box.addEventListener("pointerup", lift);
	box.addEventListener("pointercancel", lift);

	let waiting = 0;
	box.addEventListener("scroll", () => (waiting ||= requestAnimationFrame(() => ((waiting = 0), listeners.scroll.forEach((fn) => fn())))), { passive: true });
	new ResizeObserver(() => resized()).observe(box);
	// while a selection is being dragged, the text keeps hold of it between its lines
	box.addEventListener("pointerdown", (e) => (e.target as HTMLElement).closest?.(".textLayer")?.classList.add("selecting"));
	addEventListener("pointerup", () => document.querySelectorAll(".textLayer.selecting").forEach((el) => el.classList.remove("selecting")));
	keepAnchor(box);
}

/**
 * A drag over a page's words selects them from where the press fell. A PDF's words are drawn
 * stretched to their measured width, and over such text the browser reads a press twice, to the
 * pixel and then to the letter; when the press fell just past the middle of a letter the two
 * readings land on different letters, the browser lets go of where the drag began, and from then
 * on it only moves a caret along under the pointer: nothing is selected (about one press in five).
 * So where the press fell is kept here, and a drag that has lost it is put back on it once; with a
 * selection of some length in place the browser carries on by itself.
 */
function keepAnchor(box: HTMLElement) {
	type Place = { node: Node; offset: number };
	const placeAt = (x: number, y: number): Place | null => {
		const doc = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null; caretRangeFromPoint?: (x: number, y: number) => Range | null };
		const caret = doc.caretPositionFromPoint?.(x, y);
		if (caret) return { node: caret.offsetNode, offset: caret.offset };
		const range = doc.caretRangeFromPoint?.(x, y);
		return range ? { node: range.startContainer, offset: range.startOffset } : null;
	};
	const inWords = (place: Place | null): place is Place => !!place && !!(place.node instanceof Element ? place.node : place.node.parentElement)?.closest(".textLayer");
	let began: (Place & { x: number; y: number }) | null = null;
	box.addEventListener("pointerdown", (e) => {
		began = null;
		if (e.button !== 0 || e.shiftKey || e.pointerType === "touch" || !(e.target as HTMLElement).closest?.(".textLayer")) return;
		const place = placeAt(e.clientX, e.clientY);
		if (inWords(place)) began = { ...place, x: e.clientX, y: e.clientY };
	});
	box.addEventListener("pointermove", (e) => {
		if (!began) return;
		if (!(e.buttons & 1)) return void (began = null);
		const sel = getSelection();
		// a selection of some length: the browser has hold of the drag, and keeps it
		if (!sel || !sel.isCollapsed) return void (began = null);
		if (Math.hypot(e.clientX - began.x, e.clientY - began.y) < 3 || !began.node.isConnected) return;
		const now = placeAt(e.clientX, e.clientY);
		if (!inWords(now) || (now.node === began.node && now.offset === began.offset)) return;
		sel.setBaseAndExtent(began.node, began.offset, now.node, now.offset);
		began = null;
	});
	addEventListener("pointerup", () => (began = null));
}
