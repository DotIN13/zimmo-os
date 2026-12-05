// The pieces the panels round the canvas are made of: making elements, icons, and the fields of the
// properties panel (a number, a colour, a choice), with the shapes of what the engine says about
// what is selected. ui.ts lays out the tools and the layers; props.ts the properties.

import { UI_ICONS } from "./icons-ui.js";
// the shared icons of every app, bundled into this one
import { ICONS as SYSTEM } from "../../../../system/lib/icons.js";

export const ALL: Record<string, string> = { ...SYSTEM, ...UI_ICONS };
export const icon = (name: string, size = 15, width = 2) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ALL[name] ?? ""}</svg>`;

export const $ = (id: string) => document.getElementById(id) as HTMLElement;
export const mac = /Mac|iPhone|iPad/.test(navigator.platform);
export const keys = (s: string) => (mac ? s : s.replace(/⌘/g, "Ctrl ").replace(/⇧/g, "Shift ").replace(/⌥/g, "Alt "));

export type Kid = Node | string | null | undefined | false;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") node.className = String(v);
		else if (k === "html") node.innerHTML = String(v);
		else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v as EventListener);
		else if (k in node && k !== "list") (node as unknown as Record<string, unknown>)[k] = v;
		else node.setAttribute(k, String(v));
	}
	node.append(...(kids.filter(Boolean) as Array<Node | string>));
	return node;
}


export interface Item {
	key: string;
	kind: string;
	label: string;
	props: Record<string, any>;
	x: number;
	y: number;
	w: number;
	h: number;
	flow: boolean;
	parent: { key: string; kind: string; layout: string } | null;
	layout: string | null;
	locked: boolean;
	component: boolean;
	instance: boolean;
	part: boolean;
	text: boolean;
	/** A frame each copy of its component fills; `slotIn`: such a frame inside a copy. */
	slot: boolean;
	slotIn: boolean;
	/** A copy, or a part of one, that differs from its component. */
	changed: boolean;
	ref: string | null;
}


export interface Facts {
	items: Item[];
	components: Array<{ id: string; label: string }>;
	count: number;
	canUndo: boolean;
	canRedo: boolean;
	tool: string;
	editing: string | null;
	zoom: number;
	variables: Record<string, { type?: string; value?: unknown }>;
	themes: Record<string, string[]>;
	/** The themes picked to look at the canvas in, and the ones it is drawn in now. */
	preview: Record<string, string>;
	theme: Record<string, string>;
}


export const round = (n: number) => Math.round(n * 100) / 100;

/** A number field that sets one thing on what is selected. */
export function numField(label: string, value: number | string | undefined, set: (n: number) => void, opts: { min?: number; max?: number; step?: number; off?: boolean } = {}) {
	const input = el("input", { type: "number", value: value === undefined || value === "" ? "" : String(typeof value === "number" ? round(value) : value), "aria-label": label, min: opts.min, max: opts.max, step: opts.step ?? 1, disabled: opts.off });
	const apply = () => {
		const n = Number(input.value);
		if (input.value !== "" && Number.isFinite(n)) set(n);
	};
	input.addEventListener("change", apply);
	input.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") input.blur();
	});
	return el("label", { class: "f" }, el("span", {}, label), input);
}

export const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
export const hex6 = (c: string) => (/^#[0-9a-f]{3,4}$/i.test(c) ? "#" + [...c.slice(1, 4)].map((d) => d + d).join("") : c.slice(0, 7));

/** A colour: a swatch that opens the system's picker, and its hex to type; the cross takes the colour away. */
export function colourField(label: string, value: unknown, set: (c: string | null) => void) {
	const now = typeof value === "string" ? value : "";
	const swatch = el("input", { type: "color", value: HEX.test(now) ? hex6(now) : "#888888", "aria-label": `${label} colour` });
	const text = el("input", { type: "text", value: now || (value ? "mixed" : ""), placeholder: "None", "aria-label": `${label} as written`, spellcheck: false });
	swatch.addEventListener("input", () => {
		text.value = swatch.value;
		set(swatch.value);
	});
	const apply = () => {
		const v = text.value.trim();
		if (!v) set(null);
		else if (HEX.test(v) || v.startsWith("$") || /^(rgb|hsl)/.test(v)) set(v);
	};
	text.addEventListener("change", apply);
	text.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") text.blur();
	});
	const clear = el("button", { type: "button", class: "mini", title: `No ${label.toLowerCase()}`, "aria-label": `No ${label.toLowerCase()}`, html: icon("x", 12), onclick: () => set(null) });
	// the eyedropper: a colour picked from anywhere on the screen, where the browser has one
	const Dropper = (globalThis as unknown as { EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> } }).EyeDropper;
	const pick = Dropper ? el("button", { type: "button", class: "mini", title: `Pick the ${label.toLowerCase()} from the screen`, "aria-label": `Pick the ${label.toLowerCase()} from the screen`, html: icon("pipette", 12), onclick: () => new Dropper().open().then((r) => set(r.sRGBHex), () => {}) }) : null;
	return el("div", { class: "f colour" }, el("span", {}, label), swatch, text, pick, clear);
}

export function choice(label: string, value: string, options: Array<[string, string]>, set: (v: string) => void) {
	// what is chosen may change which fields there are: the list lets go of the keyboard first, so the panel is made again
	const select = el("select", { "aria-label": label, onchange: () => (select.blur(), set(select.value)) }, ...options.map(([v, words]) => el("option", { value: v, selected: v === value }, words)));
	return el("label", { class: "f" }, el("span", {}, label), select);
}

export const same = <T>(items: Item[], read: (i: Item) => T): T | undefined => {
	const first = read(items[0]);
	return items.every((i) => JSON.stringify(read(i)) === JSON.stringify(first)) ? first : undefined;
};

