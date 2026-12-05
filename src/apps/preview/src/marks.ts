// Marks: what people and agents put on the pages. They live in the file's state as small
// objects in the PDF's own units (model.ts); the Core writes them into the file as real
// annotations. This part draws them over each sheet, makes new ones with the tools, and lets
// one be picked up again: moved, resized, recoloured, given a comment, removed.
//
// Every mark of a sheet is drawn in one SVG group that carries the page's own space (points,
// y upward), so a zoom or a turn changes one matrix and nothing else.

import { $, cmd, h, iconButton, say } from "./dom.ts";
import { icon } from "./icons.ts";
import { boundsOf, COLORS, hits, inverse, lines, marksOf, moved, newId, NOTE, patch, put, resized, rounded, simplified, take, wrapped, type Box, type Kind, type Mark, type State } from "./model.ts";
import { goTo, onPage, slotAt, toPdf, toSheet, V, viewportOf, type Slot } from "./view.ts";
import type { Op } from "./zimmo.d.ts";

export type Tool = "read" | "highlight" | "underline" | "strike" | "pen" | "marker" | "rect" | "ellipse" | "line" | "arrow" | "text" | "note" | "sign";

const SVG = "http://www.w3.org/2000/svg";
const FONT = "Helvetica, Arial, sans-serif";
const LEADING = 1.25;

export const M = {
	tool: "read" as Tool,
	/** the colour each tool draws in, and the pen's and the shapes' widths */
	color: { highlight: COLORS.yellow, underline: COLORS.red, strike: COLORS.red, pen: COLORS.ink, marker: COLORS.yellow, rect: COLORS.red, ellipse: COLORS.red, line: COLORS.red, arrow: COLORS.red, text: COLORS.ink, note: COLORS.yellow, sign: COLORS.ink } as Record<Exclude<Tool, "read">, string>,
	width: { pen: 2, marker: 12, rect: 2, ellipse: 2, line: 2, arrow: 2 } as Record<string, number>,
	size: 14,
	selected: null as string | null,
	/** a mark as it is while the hand is still on it: drawn in place of the state's */
	draft: null as { id: string; mark: Mark } | null,
	undo: [] as { ops: Op[]; back: Op[] }[],
	redo: [] as { ops: Op[]; back: Op[] }[],
	/** the signature drawn here last: strokes in a box of their own, to be placed on a page */
	signature: null as { paths: number[][]; w: number; h: number } | null,
};

const state = () => zimmo.state as State;
const changed: (() => void)[] = [];
/** Hears when the marks, the tool or the selection changed (the toolbar and the list follow). */
export const onMarks = (fn: () => void) => void changed.push(fn);
const tell = () => changed.forEach((fn) => fn());

// ── changing the state ───────────────────────────────────────────────────────

/** Makes a change that Undo can take back. */
export function commit(ops: Op[]) {
	if (!ops.length) return;
	const back = inverse(state(), ops);
	M.undo.push({ ops, back });
	if (M.undo.length > 200) M.undo.shift();
	M.redo = [];
	send(ops);
}
function send(ops: Op[]) {
	zimmo.change(ops).catch((err: Error) => {
		say(`Not kept: ${err.message}`, 6000);
		refresh();
	});
	refresh();
}
export function undo() {
	const step = M.undo.pop();
	if (!step) return say("Nothing to undo");
	M.redo.push(step);
	M.selected = null;
	send(usable(step.back));
}
export function redo() {
	const step = M.redo.pop();
	if (!step) return say("Nothing to redo");
	M.undo.push(step);
	M.selected = null;
	send(usable(step.ops));
}
/** A step's operations, less those that no longer have what they change (someone else removed it meanwhile). */
function usable(ops: Op[]): Op[] {
	let now = structuredClone(state());
	const out: Op[] = [];
	for (const op of ops) {
		try {
			now = zimmo.applyOps(now, [op]);
			out.push(op);
		} catch {
			/* its mark is gone: nothing to do */
		}
	}
	return out;
}

const author = () => ({ by: zimmo.init?.person.id, as: zimmo.init?.person.name, at: Date.now() });

/** Adds a mark and gives its id. */
export function add(mark: Omit<Mark, "by" | "as" | "at">, who: Partial<Pick<Mark, "by" | "as" | "at">> = author()): string {
	const id = newId();
	commit(put(state(), "marks", id, { ...mark, ...who }));
	return id;
}
export function remove(ids: string[]) {
	if (M.selected && ids.includes(M.selected)) M.selected = null;
	commit(take(state(), "marks", ids));
}
export function change(id: string, fields: Partial<Mark>) {
	const mark = state().marks?.[id];
	if (mark) commit(patch(id, mark, fields));
}

// ── drawing the marks of a sheet ─────────────────────────────────────────────

function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number | undefined>, ...children: SVGElement[]): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVG, tag);
	for (const [k, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(k, String(v));
	el.append(...children);
	return el;
}
const d = (list: number[]) => list.map((v, i) => `${i === 0 ? "M" : i % 2 === 0 ? "L" : ""}${v}`).join(" ");

/** One mark as SVG, in the page's own space. */
function shape(id: string, m: Mark): SVGElement | null {
	const base = { "data-id": id, class: `mark ${m.k}`, opacity: m.o };
	switch (m.k) {
		case "highlight":
			return s("path", { ...base, class: "mark highlight", fill: m.c, d: (m.q ?? []).map((q) => `M${q[0]} ${q[1]} L${q[2]} ${q[3]} L${q[6]} ${q[7]} L${q[4]} ${q[5]} Z`).join(" ") });
		case "underline":
		case "strike": {
			const up = m.k === "underline" ? 0.08 : 0.42;
			const g = s("g", { ...base, stroke: m.c, fill: "none" });
			for (const q of m.q ?? []) {
				const tall = Math.hypot(q[0]! - q[4]!, q[1]! - q[5]!);
				g.append(s("line", { x1: q[4]! + (q[0]! - q[4]!) * up, y1: q[5]! + (q[1]! - q[5]!) * up, x2: q[6]! + (q[2]! - q[6]!) * up, y2: q[7]! + (q[3]! - q[7]!) * up, "stroke-width": Math.max(0.6, Math.min(2, tall / 14)) }));
			}
			return g;
		}
		case "ink":
			return s("path", { ...base, class: "mark ink", fill: "none", stroke: m.c, "stroke-width": m.w ?? 1.5, "stroke-linecap": "round", "stroke-linejoin": "round", d: (m.paths ?? []).map((p) => (p.length === 2 ? `M${p[0]} ${p[1]} L${p[0]} ${p[1]}` : d(p))).join(" ") });
		case "rect":
		case "ellipse": {
			const b = boundsOf(m);
			const half = (m.w ?? 1.5) / 2;
			const common = { ...base, fill: m.fill ?? "none", stroke: m.c, "stroke-width": m.w ?? 1.5 };
			const [w, hgt] = [Math.max(0, b[2] - b[0] - half * 2), Math.max(0, b[3] - b[1] - half * 2)];
			return m.k === "rect" ? s("rect", { ...common, x: b[0] + half, y: b[1] + half, width: w, height: hgt }) : s("ellipse", { ...common, cx: (b[0] + b[2]) / 2, cy: (b[1] + b[3]) / 2, rx: w / 2, ry: hgt / 2 });
		}
		case "line":
		case "arrow": {
			const l = m.l ?? [0, 0, 0, 0];
			const w = m.w ?? 1.5;
			let path = `M${l[0]} ${l[1]} L${l[2]} ${l[3]}`;
			if (m.k === "arrow") {
				const reach = Math.max(8, w * 4);
				const back = Math.atan2(l[1]! - l[3]!, l[0]! - l[2]!);
				for (const side of [-0.45, 0.45]) path += ` M${l[2]! + reach * Math.cos(back + side)} ${l[3]! + reach * Math.sin(back + side)} L${l[2]} ${l[3]}`;
			}
			return s("path", { ...base, fill: "none", stroke: m.c, "stroke-width": w, "stroke-linecap": "round", "stroke-linejoin": "round", d: path });
		}
		case "text": {
			const b = boundsOf(m);
			const size = m.size ?? 12;
			// the page's space has y upward: the words are turned back over to read
			const text = s("text", { ...base, transform: `translate(${b[0] + 2} ${b[3] - 2 - size * 0.95}) scale(1 -1)`, "font-size": size, "font-family": FONT, fill: m.c });
			(m.lines?.length ? m.lines : (m.text ?? "").split("\n")).forEach((line, i) => {
				const span = s("tspan", { x: 0, dy: i ? size * LEADING : 0 });
				span.textContent = line || " ";
				text.append(span);
			});
			return text;
		}
		case "note": {
			const [x, y] = [m.r?.[0] ?? 0, m.r?.[1] ?? 0];
			const g = s("g", { ...base, transform: `translate(${x} ${y})` });
			g.append(s("path", { d: "M1 6 V19 H19 V6 H9 L5 1 V6 Z", fill: m.c, stroke: "#00000099", "stroke-width": 0.6, "stroke-linejoin": "round" }));
			for (const row of [15.5, 12.5, 9.5]) g.append(s("line", { x1: 4, y1: row, x2: 16, y2: row, stroke: "#00000099", "stroke-width": 0.6 }));
			return g;
		}
	}
	return null;
}

/**
 * The marks of a sheet, drawn again from the state (and from the draft in the hand, if it is on
 * this sheet). There are two layers: highlights and the highlighter pen go under the page's
 * words and are multiplied into the page, as ink of that kind is; everything else lies on top.
 */
export function drawSlot(slot: Slot) {
	const view = viewportOf(slot);
	if (!view) return;
	const layer = (name: string): SVGGElement => {
		let svg = slot.el.querySelector<SVGSVGElement>(`svg.marks.${name}`);
		if (!svg) {
			svg = s("svg", { class: `marks ${name}`, "aria-hidden": "true" });
			svg.append(s("g", {}));
			slot.el.querySelector(".over")!.before(svg);
		}
		const g = svg.firstElementChild as SVGGElement;
		g.setAttribute("transform", `matrix(${view.transform.join(" ")})`);
		return g;
	};
	const made: Record<"under" | "top", SVGElement[]> = { under: [], top: [] };
	const put = (id: string, m: Mark) => {
		const el = shape(id, m);
		if (el) made[m.k === "highlight" || m.mul ? "under" : "top"].push(el);
	};
	for (const [id, saved] of marksOf(state())) {
		const m = M.draft?.id === id ? M.draft.mark : saved;
		if (m.p === slot.ref) put(id, m);
	}
	if (M.draft && !state().marks?.[M.draft.id] && M.draft.mark.p === slot.ref) put(M.draft.id, M.draft.mark);
	layer("under").replaceChildren(...made.under);
	layer("top").replaceChildren(...made.top);
	drawSelection(slot);
}

/** Draws every sheet that is near again, and tells the toolbar and the list. */
export function refresh() {
	if (M.selected && !state().marks?.[M.selected]) M.selected = null;
	for (const slot of V.slots) if (slot.near && slot.page) drawSlot(slot);
	tell();
}

// ── the mark that is selected ────────────────────────────────────────────────

const STRETCHES: Kind[] = ["ink", "rect", "ellipse", "text"];
const MOVES: Kind[] = ["ink", "rect", "ellipse", "text", "note", "line", "arrow"];

function drawSelection(slot: Slot) {
	const over = slot.el.querySelector<HTMLElement>(".over")!;
	over.querySelector(".sel")?.remove();
	const id = M.selected;
	const m = id ? (M.draft?.id === id ? M.draft.mark : state().marks?.[id]) : null;
	if (!id || !m || m.p !== slot.ref || editing === id) return;
	const b = boundsOf(m);
	const box = toSheet(slot, b);
	const sel = h("div", { class: `sel ${m.k}${MOVES.includes(m.k) ? " moves" : ""}`, style: `left:${box.left - 3}px;top:${box.top - 3}px;width:${box.width + 6}px;height:${box.height + 6}px`, "data-id": id });
	const handle = (px: number, py: number, name: string) => {
		const at = viewportOf(slot)!.convertToViewportPoint(px, py);
		sel.append(h("i", { class: "grip", "data-grip": name, style: `left:${at[0]! - box.left + 3}px;top:${at[1]! - box.top + 3}px` }));
	};
	if (m.k === "line" || m.k === "arrow") {
		handle(m.l![0]!, m.l![1]!, "from");
		handle(m.l![2]!, m.l![3]!, "to");
	} else if (STRETCHES.includes(m.k)) {
		// eight grips, named by which sides of the box they move (in the page's own space)
		for (const gx of [0, 1, 2]) for (const gy of [0, 1, 2]) if (gx !== 1 || gy !== 1) handle(gx === 0 ? b[0] : gx === 1 ? (b[0] + b[2]) / 2 : b[2], gy === 0 ? b[1] : gy === 1 ? (b[1] + b[3]) / 2 : b[3], `${gx}${gy}`);
	}
	over.append(sel);
}

/** Selects a mark (null: none) and shows what can be done with it. */
export function select(id: string | null, scroll = false) {
	if (M.selected === id && !scroll) return;
	M.selected = id;
	closeEditor();
	refresh();
	const m = id ? state().marks?.[id] : null;
	if (m && scroll) {
		const slot = V.byRef.get(m.p);
		const b = boundsOf(m);
		if (slot) goTo(slot.n, [b[0], b[3]], true);
	}
	showInspector();
}

function showInspector() {
	$("inspector").replaceChildren();
	$("inspector").hidden = true;
	const id = M.selected;
	const m = id ? state().marks?.[id] : null;
	const slot = m ? V.byRef.get(m.p) : null;
	if (!id || !m || !slot || editing === id) return;
	const bar = $("inspector");
	for (const [name, color] of Object.entries(COLORS)) {
		if ((m.k === "highlight" || (m.k === "ink" && m.mul)) && name === "ink") continue;
		bar.append(h("button", { type: "button", class: "dot", "aria-label": `Colour ${name}`, title: name[0]!.toUpperCase() + name.slice(1), "aria-pressed": String(m.c.toLowerCase() === color), style: `--dot:${color}`, onClick: () => change(id, { c: color }) }));
	}
	if (m.w !== undefined && !m.mul) {
		bar.append(h("hr", {}));
		for (const [label, w] of [["Thin", 1], ["Medium", 2], ["Thick", 4]] as const) bar.append(h("button", { type: "button", class: "weight", "aria-label": `${label} line`, title: `${label} line`, "aria-pressed": String(m.w === w), onClick: () => change(id, { w }) }, h("i", { style: `height:${w + 0.5}px` })));
	}
	if (m.k === "text") {
		bar.append(h("hr", {}));
		for (const [label, size] of [["Small", 10], ["Medium", 14], ["Large", 20], ["Huge", 32]] as const)
			bar.append(h("button", { type: "button", class: "size", "aria-label": `${label} text`, title: `${label} text`, "aria-pressed": String(m.size === size), style: `font-size:${9 + size / 4}px`, onClick: () => change(id, relaid({ ...m, size })) }, "A"));
	}
	bar.append(h("hr", {}));
	if (m.k === "text") bar.append(iconButton("text", "Edit the words", () => edit(id)));
	else bar.append(iconButton("comment", m.note ? "Edit the comment" : "Add a comment", () => comment(id)));
	bar.append(iconButton("trash", "Remove", () => remove([id])));
	bar.hidden = false;
	placeInspector();
}

/** Keeps the bar of the selected mark just under it (or above, at the foot of the window). */
export function placeInspector() {
	const bar = $("inspector");
	const sel = document.querySelector<HTMLElement>(".sel");
	if (bar.hidden || !sel) return;
	const r = sel.getBoundingClientRect();
	const host = $("pane").getBoundingClientRect();
	const w = bar.offsetWidth;
	const below = r.bottom + 8 + bar.offsetHeight < host.bottom - 6;
	bar.style.left = `${Math.max(6, Math.min(host.width - w - 6, r.left - host.left + r.width / 2 - w / 2))}px`;
	bar.style.top = `${(below ? r.bottom + 8 : Math.max(host.top + 46, r.top - bar.offsetHeight - 8)) - host.top}px`;
}

/** The fields of a text mark laid again: its lines for its width, and its box as tall as they need. */
function relaid(m: Mark): Partial<Mark> {
	const b = boundsOf(m);
	const size = m.size ?? 12;
	const ctx = (measurer ??= document.createElement("canvas").getContext("2d")!);
	ctx.font = `${size}px ${FONT}`;
	const made = wrapped(m.text ?? "", Math.max(20, b[2] - b[0] - 4), (run) => ctx.measureText(run).width);
	const tall = Math.max(b[3] - b[1], made.length * size * LEADING + 4);
	return { size, lines: made, r: rounded([b[0], b[3] - tall, b[2], b[3]]) };
}
let measurer: CanvasRenderingContext2D | null = null;

// ── typing: a text box's words, a comment ────────────────────────────────────

let editing: string | null = null;
let closeEditor: () => void = () => {};

/** Opens a text mark to type in, where it is. */
export function edit(id: string) {
	const m = state().marks?.[id];
	const slot = m ? V.byRef.get(m.p) : null;
	if (!m || !slot) return;
	closeEditor();
	editing = id;
	M.selected = id;
	const box = toSheet(slot, boundsOf(m));
	const size = (m.size ?? 12) * V.scale;
	const area = h("textarea", { class: "typing", "aria-label": "Text on the page", spellcheck: "false", style: `left:${box.left}px;top:${box.top}px;width:${Math.max(60, box.width)}px;min-height:${box.height}px;font-size:${size}px;line-height:${LEADING};color:${m.c};padding:${2 * V.scale}px` });
	area.value = m.text ?? "";
	const fit = () => {
		area.style.height = "auto";
		area.style.height = `${area.scrollHeight}px`;
	};
	let done = false;
	closeEditor = () => {
		if (done) return;
		done = true;
		editing = null;
		closeEditor = () => {};
		const text = area.value.replace(/\s+$/, "");
		area.remove();
		const now = state().marks?.[id];
		if (!now) return refresh();
		if (!text) remove([id]);
		else if (text !== now.text) commit(patch(id, now, { text, ...relaid({ ...now, text }) }));
		else refresh();
		showInspector();
	};
	area.addEventListener("input", fit);
	area.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Escape" || (e.key === "Enter" && cmd(e))) closeEditor();
	});
	area.addEventListener("blur", () => closeEditor());
	area.addEventListener("pointerdown", (e) => e.stopPropagation());
	slot.el.querySelector(".over")!.append(area);
	refresh();
	$("inspector").hidden = true;
	fit();
	area.focus();
	area.setSelectionRange(area.value.length, area.value.length);
}

/** Opens a mark's comment (a sticky note's words) to read and type in. */
export function comment(id: string) {
	const m = state().marks?.[id];
	if (!m) return;
	closeEditor();
	const sel = document.querySelector<HTMLElement>(`.sel[data-id="${id}"]`);
	const host = $("pane").getBoundingClientRect();
	const r = sel?.getBoundingClientRect() ?? host;
	const who = m.as || (m.by ? zimmo.actor(m.by).name : "");
	const area = h("textarea", { "aria-label": "Comment", placeholder: m.k === "note" ? "Note" : "Comment", rows: 4 });
	area.value = m.note ?? "";
	const card = h("div", { class: "comment", role: "dialog", "aria-label": "Comment" }, who ? h("div", { class: "who" }, who, m.at ? ` · ${new Date(m.at).toLocaleDateString(undefined, { day: "numeric", month: "short" })}` : "") : null, area);
	let done = false;
	closeEditor = () => {
		if (done) return;
		done = true;
		closeEditor = () => {};
		const note = area.value.trim();
		card.remove();
		const now = state().marks?.[id];
		if (!now) return;
		if (now.k === "note" && !note && !now.note) return remove([id]);
		if (note !== (now.note ?? "")) commit(patch(id, now, { note: note || undefined }));
	};
	area.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Escape" || (e.key === "Enter" && cmd(e))) closeEditor();
	});
	card.addEventListener("pointerdown", (e) => e.stopPropagation());
	$("pane").append(card);
	const w = card.offsetWidth;
	card.style.left = `${Math.max(6, Math.min(host.width - w - 6, r.right - host.left + 8))}px`;
	card.style.top = `${Math.max(46, Math.min(host.height - card.offsetHeight - 6, r.top - host.top))}px`;
	$("inspector").hidden = true;
	area.focus();
}
addEventListener("pointerdown", (e) => !(e.target as HTMLElement).closest?.(".comment, .typing") && closeEditor(), true);

// ── the tools ────────────────────────────────────────────────────────────────

export function setTool(tool: Tool) {
	if (tool === "sign" && !M.signature) tool = "read";
	M.tool = tool;
	document.body.dataset.tool = tool;
	if (tool !== "read") select(null);
	getSelection()?.removeAllRanges();
	hideBubble();
	tell();
}

/** The words selected on the pages, as boxes a line each, sheet by sheet. */
function selectedLines(): { slot: Slot; quads: number[][]; text: string }[] {
	const sel = getSelection();
	if (!sel || sel.isCollapsed || !sel.rangeCount) return [];
	const range = sel.getRangeAt(0);
	const root = range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
	if (!root?.closest("#stack") && !root?.querySelector?.(".textLayer")) return [];
	const perSlot = new Map<Slot, { rects: Box[]; text: string }>();
	const walker = document.createTreeWalker(root.closest(".textLayer") ?? $("stack"), NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (!range.intersectsNode(node) || !(node.parentElement?.closest(".textLayer") && !node.parentElement.closest(".endOfContent"))) continue;
		const part = document.createRange();
		part.selectNodeContents(node);
		if (node === range.startContainer) part.setStart(node, range.startOffset);
		if (node === range.endContainer) part.setEnd(node, range.endOffset);
		const said = part.toString();
		if (!said) continue;
		const slot = V.slots[Number(node.parentElement.closest<HTMLElement>(".page")?.dataset.n) - 1];
		if (!slot) continue;
		const entry = perSlot.get(slot) ?? { rects: [], text: "" };
		for (const r of part.getClientRects()) entry.rects.push([r.left, r.top, r.right, r.bottom]);
		entry.text += said + (node.parentElement.nextElementSibling?.tagName === "BR" ? " " : "");
		perSlot.set(slot, entry);
	}
	const out: { slot: Slot; quads: number[][]; text: string }[] = [];
	for (const [slot, { rects, text }] of perSlot) {
		const quads = lines(rects).map((r) => rounded([...toPdf(slot, r[0], r[1]), ...toPdf(slot, r[2], r[1]), ...toPdf(slot, r[0], r[3]), ...toPdf(slot, r[2], r[3])]));
		if (quads.length) out.push({ slot, quads, text: text.replace(/\s+/g, " ").trim() });
	}
	return out;
}

/** Marks the selected words: a highlight, an underline or a line through them. Gives the ids made. */
export function markSelection(kind: "highlight" | "underline" | "strike", color = M.color[kind]): string[] {
	const found = selectedLines();
	const ids: string[] = [];
	if (!found.length) return ids;
	const ops: Op[] = [];
	let now = state();
	for (const { slot, quads, text } of found) {
		const id = newId();
		const made = put(now, "marks", id, { p: slot.ref, k: kind, c: color, q: quads, text: text.slice(0, 2000), ...author() });
		ops.push(...made);
		now = zimmo.applyOps(structuredClone(now), made);
		ids.push(id);
	}
	getSelection()?.removeAllRanges();
	hideBubble();
	commit(ops);
	return ids;
}

function hideBubble() {
	$("bubble").hidden = true;
}
/** The small bar by a selection of words: mark them, or copy them. */
function showBubble() {
	const sel = getSelection();
	const bar = $("bubble");
	if (M.tool !== "read" || !sel || sel.isCollapsed || !selectedLines().length) return hideBubble();
	const rects = sel.getRangeAt(0).getClientRects();
	const last = rects[rects.length - 1];
	if (!last) return hideBubble();
	bar.replaceChildren(
		...(["yellow", "green", "blue", "pink", "purple"] as const).map((name) => h("button", { type: "button", class: "dot", "aria-label": `Highlight ${name}`, title: `Highlight, ${name}`, style: `--dot:${COLORS[name]}`, onClick: () => select(markSelection("highlight", COLORS[name])[0] ?? null) })),
		h("hr", {}),
		iconButton("underline", "Underline", () => void markSelection("underline")),
		iconButton("strike", "Strike through", () => void markSelection("strike")),
		iconButton("comment", "Highlight with a comment", () => {
			const id = markSelection("highlight")[0];
			if (id) {
				select(id);
				comment(id);
			}
		}),
		iconButton("copy", "Copy", () => {
			document.execCommand("copy");
			say("Copied");
			hideBubble();
		}),
	);
	bar.hidden = false;
	const host = $("pane").getBoundingClientRect();
	bar.style.left = `${Math.max(6, Math.min(host.width - bar.offsetWidth - 6, last.right - host.left - bar.offsetWidth / 2))}px`;
	bar.style.top = `${Math.min(host.height - bar.offsetHeight - 6, last.bottom - host.top + 8)}px`;
}

let missed: ((slot: Slot, x: number, y: number) => string | null) | null = null;
/**
 * What to try when a press on a sheet finds no mark: given the place in the page's points, it
 * may answer with a mark's id (links.ts turns an annotation the PDF came with into one).
 */
export const onMiss = (fn: (slot: Slot, x: number, y: number) => string | null) => void (missed = fn);

/** The mark under a place on a sheet: the one drawn last wins. */
function markAt(slot: Slot, clientX: number, clientY: number): string | null {
	const [x, y] = toPdf(slot, clientX, clientY);
	const slack = 5 / V.scale;
	const all = marksOf(state()).filter(([, m]) => m.p === slot.ref);
	// small things first: a note or a line inside a big box is still reachable
	for (const [id, m] of all.reverse()) if (m.k !== "highlight" && hits(m, x, y, slack)) return id;
	for (const [id, m] of all) if (m.k === "highlight" && hits(m, x, y, slack)) return id;
	return null;
}

/** Starts the tools: the pointer on the sheets, and the keys. */
export function startMarks() {
	const stack = $("stack");
	onPage(drawSlot);

	// a press that does not travel selects the mark under it, or nothing
	let downAt: { x: number; y: number } | null = null;
	// a press that drew something or picked a mark up has done its work: the click that follows it is not a second order
	let used = false;
	stack.addEventListener("pointerdown", (e) => {
		downAt = { x: e.clientX, y: e.clientY };
		used = false;
		const target = e.target as HTMLElement;
		if (e.button !== 0) return;
		if (target.closest(".sel")) return (used = true), hold(e, target);
		if (target.closest(".typing")) return;
		const slot = slotAt(e.clientX, e.clientY);
		if (!slot?.page) return;
		if (M.tool !== "read" && M.tool !== "highlight" && M.tool !== "underline" && M.tool !== "strike") {
			e.preventDefault();
			used = true;
			return draw(e, slot);
		}
		// in the hand at once: a mark that can be moved is picked up and dragged in one go
		const id = M.tool === "read" ? markAt(slot, e.clientX, e.clientY) : null;
		const m = id ? state().marks?.[id] : null;
		if (id && m && MOVES.includes(m.k) && !target.closest("a, input, select, textarea, label")) {
			e.preventDefault();
			used = true;
			select(id);
			const sel = slot.el.querySelector<HTMLElement>(".sel");
			if (sel) hold(e, sel);
		}
	});
	stack.addEventListener("click", (e) => {
		const target = e.target as HTMLElement;
		if (used || M.tool !== "read" || !downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 4) return;
		if (target.closest(".sel, .typing, a, input, select, textarea, label")) return;
		if (!getSelection()?.isCollapsed) return;
		const slot = slotAt(e.clientX, e.clientY);
		let id = slot ? markAt(slot, e.clientX, e.clientY) : null;
		// no mark there: perhaps an annotation the PDF came with, which is then picked up as one
		if (!id && slot) id = missed?.(slot, ...toPdf(slot, e.clientX, e.clientY)) ?? null;
		select(id);
	});
	stack.addEventListener("dblclick", (e) => {
		const id = (e.target as HTMLElement).closest<HTMLElement>(".sel")?.dataset.id;
		const m = id ? state().marks?.[id] : null;
		if (id && m) m.k === "text" ? edit(id) : comment(id);
	});

	// words selected: marked at once by a marking tool, offered a small bar otherwise
	addEventListener("pointerup", () => {
		setTimeout(() => {
			if (M.tool === "highlight" || M.tool === "underline" || M.tool === "strike") void markSelection(M.tool);
			else showBubble();
		}, 0);
	});
	document.addEventListener("selectionchange", () => getSelection()?.isCollapsed && hideBubble());
	$("pages").addEventListener("scroll", () => (hideBubble(), placeInspector()), { passive: true });
}

/** The keys that act on the selected mark. True when the key was taken. */
export function markKey(e: KeyboardEvent): boolean {
	const id = M.selected;
	const m = id ? state().marks?.[id] : null;
	if (!id || !m) return false;
	if (e.key === "Delete" || e.key === "Backspace") return remove([id]), true;
	if (e.key === "Enter") return m.k === "text" ? edit(id) : comment(id), true;
	const step = e.shiftKey ? 10 : 1;
	const by: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
	const go = by[e.key];
	if (go && MOVES.includes(m.k)) return change(id, moved(m, go[0], go[1])), true;
	return false;
}

// ── a mark in the hand: moved, or stretched by a grip ────────────────────────

function hold(e: PointerEvent, target: HTMLElement) {
	const sel = target.closest<HTMLElement>(".sel")!;
	const id = sel.dataset.id!;
	const start = state().marks?.[id];
	const slot = start ? V.byRef.get(start.p) : null;
	if (!start || !slot) return;
	const grip = target.closest<HTMLElement>(".grip")?.dataset.grip ?? (MOVES.includes(start.k) ? "move" : null);
	if (!grip) return;
	e.preventDefault();
	e.stopPropagation();
	// the sheet holds the pointer for the whole move: the box under it is drawn again at every step,
	// and a press that began on a thing since replaced would otherwise be let go by the browser
	const held = slot.el;
	held.setPointerCapture(e.pointerId);
	const from = toPdf(slot, e.clientX, e.clientY);
	const b0 = boundsOf(start);
	let now: Mark = start;
	let travelled = false;
	const move = (ev: PointerEvent) => {
		const at = toPdf(slot, ev.clientX, ev.clientY);
		if (!travelled && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return;
		travelled = true;
		let fields: Partial<Mark>;
		if (grip === "move") fields = moved(start, at[0] - from[0], at[1] - from[1]);
		else if (grip === "from" || grip === "to") fields = { l: rounded(grip === "from" ? [at[0], at[1], start.l![2]!, start.l![3]!] : [start.l![0]!, start.l![1]!, at[0], at[1]]) };
		else {
			const b: Box = [...b0];
			if (grip[0] === "0") b[0] = Math.min(at[0], b0[2] - 4);
			if (grip[0] === "2") b[2] = Math.max(at[0], b0[0] + 4);
			if (grip[1] === "0") b[1] = Math.min(at[1], b0[3] - 4);
			if (grip[1] === "2") b[3] = Math.max(at[1], b0[1] + 4);
			fields = start.k === "text" ? relaid({ ...start, r: b }) : resized(start, b);
		}
		now = { ...start, ...fields };
		M.draft = { id, mark: now };
		drawSlot(slot);
		$("inspector").hidden = true;
	};
	const up = () => {
		held.removeEventListener("pointermove", move);
		held.removeEventListener("pointerup", up);
		held.removeEventListener("pointercancel", up);
		M.draft = null;
		if (travelled) {
			const fields: Partial<Mark> = {};
			for (const key of ["q", "paths", "l", "r", "lines", "size"] as const) if (JSON.stringify(now[key]) !== JSON.stringify(start[key])) (fields as Record<string, unknown>)[key] = now[key];
			commit(patch(id, start, fields));
		}
		showInspector();
	};
	held.addEventListener("pointermove", move);
	held.addEventListener("pointerup", up);
	held.addEventListener("pointercancel", up);
}

// ── a new mark being drawn ───────────────────────────────────────────────────

function draw(e: PointerEvent, slot: Slot) {
	const tool = M.tool as Exclude<Tool, "read" | "highlight" | "underline" | "strike">;
	const from = toPdf(slot, e.clientX, e.clientY);
	const id = newId();
	const color = M.color[tool];
	if (tool === "note") {
		const made = add({ p: slot.ref, k: "note", c: color, r: rounded([from[0] - NOTE / 2, from[1] - NOTE / 2]) });
		setTool("read");
		select(made);
		return comment(made);
	}
	if (tool === "sign") {
		const sig = M.signature!;
		const wide = Math.min(180, slot.pts[0] * 0.4);
		const k = wide / sig.w;
		// the signature's own space has y downward; the page's has it upward
		const paths = sig.paths.map((p) => rounded(p.map((v, i) => (i % 2 === 0 ? from[0] - wide / 2 + v * k : from[1] + (sig.h * k) / 2 - v * k))));
		const made = add({ p: slot.ref, k: "ink", c: color, w: 1.6, paths });
		setTool("read");
		return select(made);
	}
	let mark: Mark;
	let points: number[] = [...from];
	const w = M.width[tool] ?? 2;
	if (tool === "pen" || tool === "marker") mark = { p: slot.ref, k: "ink", c: color, w, paths: [points], ...(tool === "marker" ? { mul: true, o: 0.45 } : {}) };
	else if (tool === "rect" || tool === "ellipse" || tool === "text") mark = { p: slot.ref, k: tool, c: color, r: [...from, ...from], ...(tool === "text" ? { size: M.size, text: "" } : { w }) };
	else mark = { p: slot.ref, k: tool, c: color, w, l: [...from, ...from] };
	slot.el.setPointerCapture(e.pointerId);
	const move = (ev: PointerEvent) => {
		// every place the pointer passed through since the last frame, so a quick stroke stays round
		for (const p of ev.getCoalescedEvents?.().length ? ev.getCoalescedEvents() : [ev]) {
			const at = toPdf(slot, p.clientX, p.clientY);
			if (mark.k === "ink") points.push(...at);
			else if (mark.r) mark.r = [...from, ...at];
			else if (mark.l) mark.l = ev.shiftKey ? [...from, ...straight(from, at)] : [...from, ...at];
		}
		M.draft = { id, mark };
		drawSlot(slot);
	};
	const up = (ev: PointerEvent) => {
		slot.el.removeEventListener("pointermove", move);
		slot.el.removeEventListener("pointerup", up);
		slot.el.removeEventListener("pointercancel", up);
		M.draft = null;
		const travelled = Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY);
		if (mark.k === "ink") {
			points = simplified(points, 0.35 / Math.max(0.5, V.scale / (96 / 72)));
			mark.paths = [points];
			return void add(mark);
		}
		if (mark.k === "text") {
			// a press places a box of a good width; a drag gives its own
			const b = travelled < 6 ? ([from[0], from[1] - M.size * LEADING - 4, Math.min(from[0] + 220, slot.pts[0] - 8), from[1]] as Box) : boundsOf(mark);
			const made = add({ ...mark, r: rounded(b), lines: [""] });
			setTool("read");
			return edit(made);
		}
		if (travelled < 4) return drawSlot(slot);
		if (mark.r) mark.r = rounded(boundsOf(mark));
		if (mark.l) mark.l = rounded(mark.l);
		const made = add(mark);
		setTool("read");
		select(made);
	};
	slot.el.addEventListener("pointermove", move);
	slot.el.addEventListener("pointerup", up);
	slot.el.addEventListener("pointercancel", up);
}

/** A line's end pulled to the nearest eighth of a turn, for Shift. */
function straight(from: [number, number], at: [number, number]): [number, number] {
	const [dx, dy] = [at[0] - from[0], at[1] - from[1]];
	const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
	const len = Math.hypot(dx, dy);
	return [from[0] + len * Math.cos(angle), from[1] + len * Math.sin(angle)];
}

// ── the signature ────────────────────────────────────────────────────────────

/** Asks for a signature: drawn in a small box, kept for this app, then placed with a press on a page. */
export function askSignature(kept: (sig: typeof M.signature) => void) {
	const W = 420;
	const H = 150;
	const pad = s("svg", { class: "pad", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Draw your signature here" });
	const paths: number[][] = [];
	const redrawPad = () => pad.replaceChildren(s("line", { x1: 24, y1: H - 36, x2: W - 24, y2: H - 36, class: "rule" }), ...paths.map((p) => s("path", { d: d(p), class: "stroke" })));
	redrawPad();
	pad.addEventListener("pointerdown", (e) => {
		pad.setPointerCapture(e.pointerId);
		const box = pad.getBoundingClientRect();
		const at = (ev: PointerEvent) => [((ev.clientX - box.left) / box.width) * W, ((ev.clientY - box.top) / box.height) * H];
		const stroke = at(e);
		paths.push(stroke);
		const move = (ev: PointerEvent) => {
			for (const p of ev.getCoalescedEvents?.().length ? ev.getCoalescedEvents() : [ev]) stroke.push(...at(p));
			redrawPad();
		};
		const up = () => {
			pad.removeEventListener("pointermove", move);
			pad.removeEventListener("pointerup", up);
			paths[paths.length - 1] = simplified(stroke, 0.6);
			redrawPad();
		};
		pad.addEventListener("pointermove", move);
		pad.addEventListener("pointerup", up);
	});
	const close = () => sheet.remove();
	const done = () => {
		const all = paths.flat();
		if (all.length < 6) return say("Draw your signature in the box first");
		// kept tight: the box of the strokes themselves
		let [x1, y1, x2, y2] = [Infinity, Infinity, -Infinity, -Infinity];
		for (let i = 0; i < all.length; i += 2) [x1, y1, x2, y2] = [Math.min(x1, all[i]!), Math.min(y1, all[i + 1]!), Math.max(x2, all[i]!), Math.max(y2, all[i + 1]!)];
		M.signature = { paths: paths.map((p) => rounded(p.map((v, i) => v - (i % 2 === 0 ? x1 : y1)))), w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
		kept(M.signature);
		close();
		setTool("sign");
		say("Press on a page to place your signature", 6000);
	};
	const sheet = h(
		"div",
		{ class: "ask wide z-veil", role: "dialog", "aria-label": "Signature" },
		h(
			"div",
			{ class: "sheet z-card" },
			h("strong", {}, "Signature"),
			h("p", {}, "Draw it once. It is kept for Preview on this computer and placed with a press on a page."),
			pad as unknown as HTMLElement,
			h("div", { class: "row z-choices" }, h("button", { type: "button", class: "z-button", onClick: () => (paths.splice(0), redrawPad()) }, "Clear"), h("span", { class: "grow" }), h("button", { type: "button", class: "z-button", onClick: close }, "Cancel"), h("button", { type: "button", class: "primary z-button z-primary", onClick: done }, "Use it")),
		),
	);
	sheet.addEventListener("keydown", (e) => {
		if (e.key === "Escape") close();
		e.stopPropagation();
	});
	$("pops").append(sheet);
}

/** A swatch of the tool's colour, for the toolbar. */
export const swatch = (color: string) => `<i class="swatch" style="--dot:${color}"></i>${icon("down", 10, 2)}`;
