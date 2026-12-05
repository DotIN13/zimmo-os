// The sidebar: the pages small (to get around, and to put them in another order), the PDF's own
// outline, and every mark in it.

import { AnnotationMode } from "pdfjs-dist";
import { $, cmd, h, iconButton, menu, say } from "./dom.ts";
import { icon } from "./icons.ts";
import { bringBack, follow, foreign, onForeign, takeAway } from "./links.ts";
import { M, onMarks, select } from "./marks.ts";
import { marksOf, words, type State } from "./model.ts";
import { addBlank, busy, extract, insertFile, movePages, removePages, turn } from "./pages.ts";
import { current, goTo, onPage, onScroll, V, type Slot } from "./view.ts";

export type Tab = "pages" | "outline" | "marks";

export const S = { open: true, tab: "pages" as Tab, picked: new Set<number>(), lead: 0 };

const state = () => zimmo.state as State;
const THUMB = 132; // how wide a small page is drawn, in screen pixels

export function setTab(tab: Tab) {
	S.tab = tab;
	draw();
}
export function setOpen(open: boolean) {
	S.open = open;
	document.body.classList.toggle("side-closed", !open);
	if (open) draw();
}

/** The pages chosen in the sidebar, or the page being read when none is. */
export const chosen = (): number[] => (S.picked.size ? [...S.picked].sort((a, b) => a - b) : [current()]);

function draw() {
	for (const tab of ["pages", "outline", "marks"] as const) {
		$(`tab-${tab}`).setAttribute("aria-selected", String(S.tab === tab));
		$(`side-${tab}`).hidden = S.tab !== tab;
	}
	if (!S.open) return;
	if (S.tab === "pages") drawThumbs();
	if (S.tab === "outline") void drawOutline();
	if (S.tab === "marks") drawMarks();
}

// ── the pages, small ─────────────────────────────────────────────────────────

const thumbs = new Map<number, HTMLElement>();
const drawnThumb = new WeakMap<HTMLElement, string>();
const watcher = new IntersectionObserver((entries) => entries.forEach((e) => e.isIntersecting && void paint(Number((e.target as HTMLElement).dataset.n))), { root: null, rootMargin: "300px 0px" });

function drawThumbs() {
	const list = $("side-pages").querySelector<HTMLElement>(".thumbs")!;
	if (list.childElementCount !== V.slots.length) {
		thumbs.forEach((el) => watcher.unobserve(el));
		thumbs.clear();
		list.replaceChildren(
			...V.slots.map((slot) => {
				const el = h("button", { type: "button", class: "thumb", role: "option", "data-n": slot.n, draggable: "true", "aria-label": `Page ${slot.n}` }, h("span", { class: "sheet" }), h("span", { class: "n" }, String(slot.n)));
				thumbs.set(slot.n, el);
				watcher.observe(el);
				return el;
			}),
		);
	}
	const at = current();
	for (const [n, el] of thumbs) {
		el.setAttribute("aria-selected", String(S.picked.has(n)));
		el.classList.toggle("here", n === at);
		const slot = V.slots[n - 1]!;
		const [w, hgt] = slot.turn % 180 ? [slot.pts[1], slot.pts[0]] : slot.pts;
		el.querySelector<HTMLElement>(".sheet")!.style.aspectRatio = `${w} / ${hgt}`;
	}
	$("pages-count").textContent = S.picked.size > 1 ? `${S.picked.size} pages chosen` : `${V.slots.length} ${V.slots.length === 1 ? "page" : "pages"}`;
}

async function paint(n: number) {
	const slot = V.slots[n - 1];
	const el = thumbs.get(n);
	if (!slot?.page || !el) return;
	const key = `${slot.turn} ${slot.version} ${slot.ref}`;
	if (drawnThumb.get(el) === key) return;
	drawnThumb.set(el, key);
	const view1 = slot.page.getViewport({ scale: 1, rotation: slot.turn });
	const viewport = slot.page.getViewport({ scale: (THUMB / view1.width) * Math.min(2, devicePixelRatio || 1), rotation: slot.turn });
	const canvas = h("canvas", { "aria-hidden": "true" });
	canvas.width = Math.ceil(viewport.width);
	canvas.height = Math.ceil(viewport.height);
	try {
		await slot.page.render({ canvas, viewport, annotationMode: AnnotationMode.ENABLE_STORAGE }).promise;
	} catch {
		return void drawnThumb.delete(el);
	}
	if (drawnThumb.get(el) === key) el.querySelector(".sheet")!.replaceChildren(canvas);
}

function pick(n: number, e: MouseEvent) {
	if (e.shiftKey && S.lead) {
		const [a, b] = [Math.min(S.lead, n), Math.max(S.lead, n)];
		S.picked = new Set(Array.from({ length: b - a + 1 }, (_, i) => a + i));
	} else if (cmd(e)) {
		S.picked.has(n) ? S.picked.delete(n) : S.picked.add(n);
		S.lead = n;
	} else {
		S.picked = new Set([n]);
		S.lead = n;
		goTo(n);
	}
	drawThumbs();
}

/** The menu of what can be done with the chosen pages. */
export function pagesMenu(at: HTMLElement | { x: number; y: number }) {
	const ns = chosen();
	const many = ns.length > 1;
	menu(
		at,
		[
			{ label: "Turn left", icon: "turnLeft", hint: "⌘L", run: () => turn(ns, -90) },
			{ label: "Turn right", icon: "turnRight", hint: "⌘R", run: () => turn(ns, 90) },
			"-",
			{ label: "Add a blank page after", icon: "blank", run: () => void addBlank(ns.at(-1)!) },
			{ label: "Add a PDF or a picture after…", icon: "insert", run: () => chooseFile(ns.at(-1)!) },
			{ label: many ? `Save ${ns.length} pages as a new PDF` : "Save this page as a new PDF", icon: "extract", run: () => void extract(ns) },
			"-",
			{ label: many ? `Remove ${ns.length} pages` : "Remove the page", icon: "trash", danger: true, disabled: V.slots.length <= ns.length, run: () => void removePages(ns).then(() => S.picked.clear()) },
		],
		"Pages",
	);
}

/** Asks for a file to put after a page. */
export function chooseFile(after: number) {
	const input = $<HTMLInputElement>("picker");
	input.value = "";
	input.onchange = async () => {
		let at = after;
		for (const file of [...(input.files ?? [])]) if (await insertFile(at, file)) at += 1;
	};
	input.click();
}

function startThumbs() {
	const list = $("side-pages").querySelector<HTMLElement>(".thumbs")!;
	const nOf = (e: Event) => Number((e.target as HTMLElement).closest<HTMLElement>(".thumb")?.dataset.n) || 0;
	list.addEventListener("click", (e) => nOf(e) && pick(nOf(e), e));
	list.addEventListener("contextmenu", (e) => {
		const n = nOf(e);
		if (!n) return;
		e.preventDefault();
		if (!S.picked.has(n)) S.picked = new Set([n]);
		drawThumbs();
		pagesMenu({ x: e.clientX, y: e.clientY });
	});
	list.addEventListener("keydown", (e) => {
		const n = nOf(e);
		if (!n) return;
		const go = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
		if (go) {
			e.preventDefault();
			e.stopPropagation();
			const next = Math.max(1, Math.min(V.slots.length, n + go));
			thumbs.get(next)?.focus();
			pick(next, e as unknown as MouseEvent);
		} else if (e.key === "Delete" || e.key === "Backspace") {
			e.stopPropagation();
			void removePages(chosen()).then(() => S.picked.clear());
		}
	});

	// dragging small pages puts them in another order; a file dropped between them is added there
	let dragging: number[] = [];
	const marker = $("drop-line");
	const gapAt = (e: DragEvent): number => {
		// the page the pointer is over, and whether it is in its upper or lower half
		for (const [n, el] of thumbs) {
			const r = el.getBoundingClientRect();
			if (e.clientY < r.bottom) return e.clientY < r.top + r.height / 2 ? n : n + 1;
		}
		return V.slots.length + 1;
	};
	list.addEventListener("dragstart", (e) => {
		const n = nOf(e);
		if (!n || !e.dataTransfer) return;
		if (!S.picked.has(n)) S.picked = new Set([n]);
		dragging = [...S.picked];
		e.dataTransfer.effectAllowed = "move";
		e.dataTransfer.setData("text/plain", dragging.join(","));
		drawThumbs();
	});
	list.addEventListener("dragend", () => {
		dragging = [];
		marker.hidden = true;
	});
	list.addEventListener("dragover", (e) => {
		const files = e.dataTransfer?.types.includes("Files");
		if (!dragging.length && !files) return;
		e.preventDefault();
		e.dataTransfer!.dropEffect = files ? "copy" : "move";
		const before = gapAt(e);
		const ref = thumbs.get(Math.min(before, V.slots.length));
		if (!ref) return;
		const r = ref.getBoundingClientRect();
		const host = $("side-pages").getBoundingClientRect();
		marker.hidden = false;
		marker.style.top = `${(before > V.slots.length ? r.bottom + 3 : r.top - 5) - host.top}px`;
	});
	list.addEventListener("dragleave", (e) => !list.contains(e.relatedTarget as Node) && (marker.hidden = true));
	list.addEventListener("drop", async (e) => {
		e.preventDefault();
		marker.hidden = true;
		const before = gapAt(e);
		if (e.dataTransfer?.files.length) {
			let at = before - 1;
			for (const file of [...e.dataTransfer.files]) if (await insertFile(at, file)) at += 1;
		} else if (dragging.length) {
			const moving = dragging;
			dragging = [];
			S.picked.clear();
			await movePages(moving, before);
		}
	});
}

// ── the outline ──────────────────────────────────────────────────────────────

interface Entry {
	title: string;
	dest: string | unknown[] | null;
	items: Entry[];
	bold?: boolean;
}
let outlineOf: unknown = null;

async function drawOutline() {
	const pdf = V.pdf;
	const host = $("side-outline");
	if (!pdf || outlineOf === pdf) return;
	outlineOf = pdf;
	const outline = ((await pdf.getOutline().catch(() => null)) ?? []) as unknown as Entry[];
	if (V.pdf !== pdf) return;
	if (!outline.length) return void host.replaceChildren(h("p", { class: "empty" }, "This PDF has no outline."));
	const tree = (entries: Entry[], depth: number): HTMLElement =>
		h(
			"ul",
			{ role: depth ? "group" : "tree" },
			...entries.map((entry) => {
				const row = h("button", { type: "button", class: "entry", style: `padding-left:${10 + depth * 14}px`, onClick: () => void follow(entry.dest) }, entry.title);
				return h("li", { role: "treeitem" }, row, entry.items?.length ? tree(entry.items, depth + 1) : null);
			}),
		);
	host.replaceChildren(tree(outline, 0));
}

// ── the marks ────────────────────────────────────────────────────────────────

function drawMarks() {
	const host = $("side-marks");
	const mine = marksOf(state());
	const gone = state().gone ?? {};
	const pageOf = (ref: number) => V.byRef.get(ref)?.n ?? 0;
	const rows: { n: number; el: HTMLElement }[] = [];
	for (const [id, m] of mine) {
		const who = m.as || (m.by ? zimmo.actor(m.by).name : "");
		rows.push({
			n: pageOf(m.p),
			el: h(
				"button",
				{ type: "button", class: "row", "aria-pressed": String(M.selected === id), onClick: () => select(id, true) },
				h("i", { class: "dot", style: `--dot:${m.c}` }),
				h("span", { class: "what" }, words(m)),
				who ? h("span", { class: "who" }, who) : null,
			),
		});
	}
	// an annotation that was picked up as a mark is listed once, as that mark
	const pickedUp = new Set(mine.map(([, m]) => m.from).filter(Boolean));
	for (const f of foreign) {
		if (pickedUp.has(f.ref)) continue;
		const away = !!gone[f.ref];
		rows.push({
			n: f.n,
			el: h(
				"div",
				{ class: `row came${away ? " away" : ""}` },
				h("button", { type: "button", class: "go", onClick: () => goTo(f.n, [f.rect[0] ?? 0, f.rect[3] ?? 0], true) }, h("i", { class: "dot hollow" }), h("span", { class: "what" }, f.words ? `${f.kind}: ${f.words.slice(0, 80)}` : f.kind), f.who ? h("span", { class: "who" }, f.who) : null),
				away ? h("button", { type: "button", class: "word", onClick: () => bringBack(f.ref) }, "Put back") : iconButton("trash", `Remove this ${f.kind.toLowerCase()}`, () => takeAway(f.ref)),
			),
		});
	}
	if (!rows.length) return void host.replaceChildren(h("p", { class: "empty" }, "No marks yet. Select some words, or pick a tool above."));
	rows.sort((a, b) => a.n - b.n);
	const out: HTMLElement[] = [];
	let last = -1;
	for (const row of rows) {
		if (row.n !== last) out.push(h("h3", {}, row.n ? `Page ${row.n}` : "On a page that is gone"));
		last = row.n;
		out.push(row.el);
	}
	host.replaceChildren(...out);
}

/** A file from the computer dropped on the pages themselves is added after the page it was dropped on. */
function startDrops() {
	const pages = $("pages");
	pages.addEventListener("dragover", (e) => {
		if (!e.dataTransfer?.types.includes("Files")) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = "copy";
	});
	pages.addEventListener("drop", async (e) => {
		if (!e.dataTransfer?.files.length) return;
		e.preventDefault();
		const over = (e.target as HTMLElement).closest<HTMLElement>(".page");
		let at = over ? Number(over.dataset.n) : V.slots.length;
		for (const file of [...e.dataTransfer.files]) if (await insertFile(at, file)) at += 1;
		if (busy()) say("");
	});
}

export function startSide() {
	for (const tab of ["pages", "outline", "marks"] as const) $(`tab-${tab}`).addEventListener("click", () => setTab(tab));
	$("tab-pages").innerHTML = icon("pages");
	$("tab-outline").innerHTML = icon("outline");
	$("tab-marks").innerHTML = icon("marks");
	$("pages-more").append(iconButton("more", "What to do with the chosen pages", (e) => pagesMenu(e.currentTarget as HTMLElement)));
	startThumbs();
	startDrops();
	let last = 0;
	onScroll(() => {
		const at = current();
		if (at === last || !S.open || S.tab !== "pages") return;
		last = at;
		for (const [n, el] of thumbs) el.classList.toggle("here", n === at);
		thumbs.get(at)?.scrollIntoView({ block: "nearest" });
	});
	onPage((slot: Slot) => {
		if (!S.open || S.tab !== "pages") return;
		const el = thumbs.get(slot.n);
		if (!el) return void drawThumbs();
		const [w, hgt] = slot.turn % 180 ? [slot.pts[1], slot.pts[0]] : slot.pts;
		el.querySelector<HTMLElement>(".sheet")!.style.aspectRatio = `${w} / ${hgt}`;
		void paint(slot.n);
	});
	onMarks(() => S.open && S.tab === "marks" && drawMarks());
	onForeign(() => S.open && S.tab === "marks" && drawMarks());
}

/** The PDF was opened or its pages changed: the sidebar starts again. */
export function resetSide() {
	S.picked.clear();
	S.lead = 0;
	outlineOf = null;
	thumbs.forEach((el) => watcher.unobserve(el));
	thumbs.clear();
	$("side-pages").querySelector(".thumbs")!.replaceChildren();
	draw();
}
