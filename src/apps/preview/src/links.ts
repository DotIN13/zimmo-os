// What a PDF itself puts over its pages, besides ink: links, form fields, and the annotations
// it came with. Links are made to work, form fields become fields of this page (their values
// kept in the file's state, never run by scripts inside the PDF), and the annotations the PDF
// came with are listed so they can be read and taken away.

import { $, copyText, h, say } from "./dom.ts";
import { COLORS, newId, NOTE, put, take, type Mark, type State } from "./model.ts";
import { commit, onMiss } from "./marks.ts";
import { beforeDraw, goTo, onPage, onView, redraw, V, viewportOf, type Slot } from "./view.ts";

/** An annotation as the engine hands it over: only what is read here. */
interface Annot {
	id: string;
	subtype: string;
	rect: number[];
	url?: string;
	unsafeUrl?: string;
	dest?: string | unknown[] | null;
	contentsObj?: { str: string };
	titleObj?: { str: string };
	fieldType?: string;
	fieldName?: string;
	fieldValue?: string | string[] | null;
	checkBox?: boolean;
	radioButton?: boolean;
	pushButton?: boolean;
	exportValue?: string;
	buttonValue?: string;
	options?: { exportValue: string; displayValue: string }[];
	combo?: boolean;
	multiLine?: boolean;
	readOnly?: boolean;
	hidden?: boolean;
	maxLen?: number;
	textAlignment?: number;
	defaultAppearanceData?: { fontSize?: number; fontColor?: ArrayLike<number> };
	alternativeText?: string;
	color?: ArrayLike<number> | null;
	opacity?: number;
	borderStyle?: { width?: number };
	quadPoints?: ArrayLike<number> | null;
	inkLists?: (ArrayLike<number> | { x: number; y: number }[])[];
	lineCoordinates?: ArrayLike<number>;
	lineEndings?: string[];
	textContent?: string[];
}

/** An annotation the PDF came with, for the list of marks. */
export interface Foreign {
	n: number;
	ref: string;
	kind: string;
	words: string;
	who: string;
	rect: number[];
}

const state = () => zimmo.state as State;
const cache = new Map<number, Promise<Annot[]>>();
const known = new Map<number, Annot[]>(); // the same, once read: for a press, which cannot wait
export const foreign: Foreign[] = [];
const listeners: (() => void)[] = [];
export const onForeign = (fn: () => void) => void listeners.push(fn);
/** Does this PDF have form fields? */
export let hasForm = false;

const KINDS: Record<string, string> = { Highlight: "Highlight", Underline: "Underline", StrikeOut: "Strikethrough", Squiggly: "Underline", Ink: "Pen", Square: "Box", Circle: "Oval", Line: "Line", FreeText: "Text", Text: "Note", Stamp: "Stamp", Polygon: "Shape", PolyLine: "Shape", Caret: "Caret", FileAttachment: "Attached file" };

function annotsOf(slot: Slot): Promise<Annot[]> {
	let got = cache.get(slot.n);
	if (!got) {
		got = slot.page!.getAnnotations({ intent: "display" }).then((list) => list as unknown as Annot[], () => []);
		cache.set(slot.n, got);
		void got.then((list) => cache.get(slot.n) === got && known.set(slot.n, list));
	}
	return got;
}
const num = (id: string) => String(parseInt(id, 10));

/** Forgets what was read of the last PDF. */
export function clearLinks() {
	cache.clear();
	known.clear();
	foreign.length = 0;
	hasForm = false;
}

/** Reads every page's annotations in the background, for the list of marks. */
export async function scan() {
	const pdf = V.pdf;
	for (const slot of [...V.slots]) {
		while (!slot.page && V.pdf === pdf) await new Promise((r) => setTimeout(r, 40));
		if (V.pdf !== pdf) return;
		const list = await annotsOf(slot);
		for (const a of list) {
			if (a.subtype === "Widget") hasForm = true;
			if (!KINDS[a.subtype]) continue;
			foreign.push({ n: slot.n, ref: num(a.id), kind: KINDS[a.subtype]!, words: a.contentsObj?.str?.trim() ?? "", who: a.titleObj?.str ?? "", rect: a.rect });
		}
	}
	listeners.forEach((fn) => fn());
}

// ── an annotation the PDF came with, picked up as a mark ─────────────────────

const hex = (c: ArrayLike<number> | null | undefined, otherwise: string) => (c && c.length >= 3 ? `#${[c[0]!, c[1]!, c[2]!].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}` : otherwise);
const flat = (list: ArrayLike<number> | { x: number; y: number }[]): number[] => (typeof (list as { x: number }[])[0] === "object" ? (list as { x: number; y: number }[]).flatMap((p) => [p.x, p.y]) : Array.from(list as ArrayLike<number>)).map((v) => Math.round(v * 100) / 100);

/**
 * An annotation as a mark of ours: the same thing in the same place, as near as the PDF says.
 * Null for a kind there is no mark for (a stamp, a polygon, an attached file).
 */
function asMark(a: Annot, slot: Slot): Mark | null {
	const base = { p: slot.ref, from: num(a.id), ...(a.titleObj?.str ? { as: a.titleObj.str } : {}), ...(a.contentsObj?.str ? { note: a.contentsObj.str } : {}), ...(a.opacity !== undefined && a.opacity < 1 ? { o: Math.max(0.05, a.opacity) } : {}) };
	const w = Math.max(0.25, Math.min(40, a.borderStyle?.width || 1.5));
	const rect = a.rect.map((v) => Math.round(v * 100) / 100);
	switch (a.subtype) {
		case "Highlight":
		case "Underline":
		case "Squiggly":
		case "StrikeOut": {
			const q = Array.from(a.quadPoints ?? []);
			if (q.length < 8) return null;
			const quads: number[][] = [];
			for (let i = 0; i + 7 < q.length; i += 8) quads.push(q.slice(i, i + 8).map((v) => Math.round(v * 100) / 100));
			return { ...base, k: a.subtype === "Highlight" ? "highlight" : a.subtype === "StrikeOut" ? "strike" : "underline", c: hex(a.color, a.subtype === "Highlight" ? COLORS.yellow : COLORS.red), q: quads };
		}
		case "Ink": {
			const paths = (a.inkLists ?? []).map(flat).filter((p) => p.length >= 2);
			if (!paths.length) return null;
			// a wide, see-through stroke is a highlighter's
			return { ...base, k: "ink", c: hex(a.color, COLORS.ink), w, paths, ...(base.o !== undefined && w >= 6 ? { mul: true } : {}) };
		}
		case "Square":
		case "Circle":
			return { ...base, k: a.subtype === "Square" ? "rect" : "ellipse", c: hex(a.color, COLORS.red), w, r: rect };
		case "Line": {
			const l = Array.from(a.lineCoordinates ?? []).map((v) => Math.round(v * 100) / 100);
			if (l.length !== 4) return null;
			const [tail, head] = [a.lineEndings?.[0] ?? "None", a.lineEndings?.[1] ?? "None"];
			// our arrow's head is at its end: one that points the other way is turned round
			const arrow = tail !== "None" || head !== "None";
			return { ...base, k: arrow ? "arrow" : "line", c: hex(a.color, COLORS.red), w, l: head === "None" && tail !== "None" ? [l[2]!, l[3]!, l[0]!, l[1]!] : l };
		}
		case "FreeText": {
			const text = a.textContent?.length ? a.textContent.join("\n") : (a.contentsObj?.str ?? "");
			if (!text) return null;
			const { note: _words, ...rest } = base as typeof base & { note?: string };
			return { ...rest, k: "text", c: hex(a.defaultAppearanceData?.fontColor, COLORS.ink), r: rect, text, size: Math.max(4, Math.min(144, a.defaultAppearanceData?.fontSize || 12)), lines: a.textContent?.length ? [...a.textContent] : text.split("\n") };
		}
		case "Text":
			return { ...base, k: "note", c: hex(a.color, COLORS.yellow), r: [rect[0]!, Math.max(rect[1]!, rect[3]! - NOTE)] };
	}
	return null;
}

/**
 * A press found no mark at a place on a sheet. An annotation the PDF came with that lies there
 * is picked up: it is taken off the PDF and a mark like it put in its place, in one change, so
 * it can be moved, recoloured and removed as any mark can. Answers the new mark's id.
 */
function pickUp(slot: Slot, x: number, y: number): string | null {
	const gone = state().gone ?? {};
	const slack = 4 / V.scale;
	const under = (known.get(slot.n) ?? [])
		.filter((a) => KINDS[a.subtype] && !gone[num(a.id)] && x >= Math.min(a.rect[0]!, a.rect[2]!) - slack && x <= Math.max(a.rect[0]!, a.rect[2]!) + slack && y >= Math.min(a.rect[1]!, a.rect[3]!) - slack && y <= Math.max(a.rect[1]!, a.rect[3]!) + slack)
		// the smallest thing under the press: a note inside a big box is still reachable
		.sort((a, b) => Math.abs((a.rect[2]! - a.rect[0]!) * (a.rect[3]! - a.rect[1]!)) - Math.abs((b.rect[2]! - b.rect[0]!) * (b.rect[3]! - b.rect[1]!)));
	for (const a of under) {
		const mark = asMark(a, slot);
		if (!mark) continue;
		const id = newId();
		const first = put(state(), "gone", num(a.id), true);
		commit([...first, ...put(zimmo.applyOps(structuredClone(state()), first), "marks", id, mark)]);
		return id;
	}
	return null;
}

/** Takes an annotation the PDF came with off the page (Undo brings it back). */
export function takeAway(ref: string) {
	commit(put(state(), "gone", ref, true));
}
export function bringBack(ref: string) {
	commit(take(state(), "gone", [ref]));
}

/** The state's list of annotations taken away changed: the pages that had one are drawn again. */
let goneWas = "";
export function goneChanged() {
	const now = Object.keys(state().gone ?? {}).sort().join(" ");
	if (now === goneWas) return;
	const changed = new Set([...goneWas.split(" "), ...now.split(" ")].filter((r) => r && goneWas.split(" ").includes(r) !== now.split(" ").includes(r)));
	goneWas = now;
	for (const f of foreign) if (changed.has(f.ref)) redraw(V.slots[f.n - 1]!);
	listeners.forEach((fn) => fn());
}

/** Before the engine draws a sheet: it is told to leave out the form fields and what was taken away. */
async function hide(slot: Slot) {
	const store = V.pdf?.annotationStorage;
	if (!store || !slot.page) return;
	const gone = state().gone ?? {};
	for (const a of await annotsOf(slot)) {
		const out = a.subtype === "Widget" ? !a.pushButton : !!gone[num(a.id)];
		if (out) store.setValue(a.id, { noView: true });
		else store.remove(a.id);
	}
}

// ── links and form fields over a sheet ───────────────────────────────────────

const laid = new WeakMap<HTMLElement, string>();

async function lay(slot: Slot) {
	if (!slot.page || !slot.near) return;
	const host = slot.el.querySelector<HTMLElement>(".links")!;
	const key = `${slot.turn}`;
	if (laid.get(host) === key) return void fillIn(host);
	laid.set(host, key);
	const list = await annotsOf(slot);
	if (laid.get(host) !== key) return;
	const view = viewportOf(slot, 1)!;
	const place = (rect: number[]) => {
		const [x1, y1, x2, y2] = onView(view, rect);
		return `left:${(x1 / view.width) * 100}%;top:${(y1 / view.height) * 100}%;width:${((x2 - x1) / view.width) * 100}%;height:${((y2 - y1) / view.height) * 100}%`;
	};
	const made: HTMLElement[] = [];
	for (const a of list) {
		if (a.subtype === "Link" && (a.url || a.dest)) {
			made.push(
				h("a", {
					class: "link",
					href: "#",
					style: place(a.rect),
					title: a.url ?? "Go to that place in this PDF",
					"aria-label": a.url ? `Link to ${a.url}` : "Link to another place in this PDF",
					onClick: (e: Event) => {
						e.preventDefault();
						if (a.url) leave(a.url);
						else void follow(a.dest);
					},
				}),
			);
		} else if (a.subtype === "Widget" && a.fieldName && !a.hidden && !a.pushButton && a.fieldType !== "Sig") {
			const field = widget(a);
			if (field) {
				field.style.cssText += `;${place(a.rect)}`;
				made.push(field);
			}
		}
	}
	host.replaceChildren(...made);
	fillIn(host);
}

/** A link that leaves the PDF: a sandboxed window cannot open it, so its address is shown to copy. */
function leave(url: string) {
	const bar = $("leaving");
	bar.replaceChildren(h("span", { class: "url" }, url.length > 60 ? `${url.slice(0, 58)}…` : url), h("button", { type: "button", class: "word", onClick: () => (copyText(url), say("Link copied"), (bar.hidden = true)) }, "Copy link"));
	bar.hidden = false;
	const host = $("pane").getBoundingClientRect();
	bar.style.left = `${Math.max(6, (host.width - bar.offsetWidth) / 2)}px`;
	bar.style.top = `${host.height - bar.offsetHeight - 16}px`;
}

/** Goes where a link inside the PDF points, or an entry of its outline. */
export async function follow(dest: string | unknown[] | null | undefined) {
	const pdf = V.pdf;
	if (!pdf || !dest) return;
	try {
		const where = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
		if (!Array.isArray(where)) return;
		const first = where[0] as { num: number; gen: number } | number;
		const n = typeof first === "number" ? first + 1 : (await pdf.getPageIndex(first)) + 1;
		const kind = (where[1] as { name?: string } | undefined)?.name;
		const [x, y] = kind === "XYZ" ? [where[2], where[3]] : kind === "FitH" || kind === "FitBH" ? [0, where[2]] : [null, null];
		goTo(n, typeof y === "number" ? [typeof x === "number" ? x : 0, y] : null, true);
	} catch {
		say("That link points nowhere");
	}
}

/** A form field of the PDF as a field of this page. Its value is kept in the file's state by the field's name. */
function widget(a: Annot): HTMLElement | null {
	const name = a.fieldName!;
	const label = a.alternativeText || name.split(".").pop() || name;
	const keep = (value: string | boolean) => {
		const now = state().fields?.[name];
		if (now !== value) commit(put(state(), "fields", name, value));
	};
	// the size the PDF asks for; when it leaves that to the reader, one that suits the field's height
	const tall = Math.abs((a.rect[3] ?? 0) - (a.rect[1] ?? 0));
	const asked = a.defaultAppearanceData?.fontSize;
	const size = asked && asked > 0 ? Math.min(asked, 24) : Math.max(6, Math.min(12, a.multiLine ? 10 : tall * 0.55));
	const font = `font-size:calc(var(--total-scale-factor) * ${Math.round(size * 10) / 10}px)`;
	if (a.fieldType === "Tx") {
		const el = a.multiLine ? h("textarea", { class: "field", "aria-label": label, "data-field": name }) : h("input", { class: "field", type: "text", "aria-label": label, "data-field": name, maxlength: a.maxLen || null });
		el.style.cssText = `${font};text-align:${["left", "center", "right"][a.textAlignment ?? 0] ?? "left"}`;
		el.dataset.own = typeof a.fieldValue === "string" ? a.fieldValue : "";
		if (a.readOnly) el.setAttribute("readonly", "");
		el.addEventListener("change", () => keep(el.value));
		el.addEventListener("keydown", (e) => e.stopPropagation());
		return el;
	}
	if (a.fieldType === "Btn" && (a.checkBox || a.radioButton)) {
		const on = a.checkBox ? a.exportValue : a.buttonValue;
		const el = h("input", { class: "field tick", type: a.checkBox ? "checkbox" : "radio", "aria-label": a.radioButton ? `${label}: ${on}` : label, "data-field": name, name: a.radioButton ? name : null, value: on ?? "Yes", disabled: a.readOnly });
		el.dataset.own = a.fieldValue === on && on !== "Off" ? "1" : "";
		el.addEventListener("change", () => keep(a.checkBox ? el.checked : (on ?? "Yes")));
		return el;
	}
	if (a.fieldType === "Ch") {
		const el = h("select", { class: "field", "aria-label": label, "data-field": name, disabled: a.readOnly }, h("option", { value: "" }, ""), ...(a.options ?? []).map((o) => h("option", { value: o.exportValue }, o.displayValue)));
		el.style.cssText = font;
		el.dataset.own = Array.isArray(a.fieldValue) ? (a.fieldValue[0] ?? "") : (a.fieldValue ?? "");
		el.addEventListener("change", () => keep(el.value));
		return el;
	}
	return null;
}

/** Shows each field's value: what the state holds for it, else what the PDF came with. */
function fillIn(host: ParentNode) {
	const fields = state().fields ?? {};
	for (const el of host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-field]")) {
		if (el === document.activeElement) continue;
		const kept = fields[el.dataset.field!];
		if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) el.checked = kept === undefined ? !!el.dataset.own : el.type === "checkbox" ? kept === true || kept === el.value : kept === el.value;
		else el.value = kept === undefined ? (el.dataset.own ?? "") : String(kept);
	}
}

/** The form's values changed in the state (another screen, an agent, Undo). */
export const fieldsChanged = () => fillIn(document);

export function startLinks() {
	onMiss(pickUp);
	// the bar of a link that leaves goes away at the next press anywhere else
	addEventListener("pointerdown", (e) => !(e.target as HTMLElement).closest?.("#leaving, .link") && ($("leaving").hidden = true), true);
	beforeDraw(hide);
	onPage((slot) => void lay(slot));
}
