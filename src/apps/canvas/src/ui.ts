// What is around the canvas: the tools, the layers list, the properties of what is selected, the
// zoom, the menu under the pointer, and a few words to the person. Everything here asks the engine
// by name (`command`) and reads back what it says (`pen.layers`, `pen.inspect`): the same commands a
// key or an agent's action runs.

import { canPaste, command, exportAs, pasteCopied, pen } from "./main";
import { UI_ICONS } from "./icons-ui.js";
// the shared icons of every app, bundled into this one
import { ICONS as SYSTEM } from "../../../../system/lib/icons.js";

const ALL: Record<string, string> = { ...SYSTEM, ...UI_ICONS };
const icon = (name: string, size = 15, width = 2) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ALL[name] ?? ""}</svg>`;

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const keys = (s: string) => (mac ? s : s.replace(/⌘/g, "Ctrl ").replace(/⇧/g, "Shift ").replace(/⌥/g, "Alt "));

type Kid = Node | string | null | undefined | false;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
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

export interface Ui {
	say(words: string): void;
	menuAt(x: number, y: number): void;
	toggle(what: "hide" | "lock"): void;
	open: Set<string>;
}

interface Row {
	key: string;
	depth: number;
	kind: string;
	label: string;
	hidden: boolean;
	locked: boolean;
	kids: boolean;
	open: boolean;
	component: boolean;
	instance: boolean;
	part: boolean;
	selected: boolean;
}

interface Item {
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
}

interface Facts {
	items: Item[];
	components: Array<{ id: string; label: string }>;
	count: number;
	canUndo: boolean;
	canRedo: boolean;
	tool: string;
	editing: string | null;
	zoom: number;
}

const TOOLS: Array<[string, string, string, string]> = [
	["select", "mouse-pointer-2", "Select", "V"],
	["hand", "hand", "Move the canvas", "H"],
	["frame", "frame", "Frame", "F"],
	["rectangle", "square", "Rectangle", "R"],
	["ellipse", "circle", "Ellipse", "O"],
	["polygon", "pentagon", "Polygon", "Y"],
	["line", "slash", "Line", "L"],
	["arrow", "arrow-up-right", "Arrow", "A"],
	["pen", "pen-tool", "Pen", "P"],
	["text", "type", "Text", "T"],
	["note", "sticky-note", "Note", "N"],
];
const KIND_ICON: Record<string, string> = { frame: "frame", group: "group", rectangle: "square", ellipse: "circle", polygon: "pentagon", path: "pen-tool", text: "type", note: "sticky-note", icon: "smile", ref: "component", line: "slash" };

let ui: Ui;
let sayTimer = 0;
let openPop: HTMLElement | null = null;
const closePop = () => (openPop?.remove(), (openPop = null));

function facts(): Facts {
	return JSON.parse(pen.inspect());
}

// ── menus ────────────────────────────────────────────────────────────────────

type MenuItem = { label: string; icon?: string; keys?: string; off?: boolean; run: () => void } | "-";

function menu(items: MenuItem[], x: number, y: number, align: "left" | "right" = "left") {
	closePop();
	const box = el("div", { class: "pop z-menu", role: "menu" });
	for (const it of items) {
		if (it === "-") {
			box.append(el("hr"));
			continue;
		}
		const row = el("button", { type: "button", class: "item z-item", role: "menuitem", "aria-disabled": it.off ? "true" : undefined, onclick: () => !it.off && (closePop(), it.run()) });
		if (it.icon) row.insertAdjacentHTML("beforeend", icon(it.icon));
		row.append(el("span", {}, it.label));
		if (it.keys) row.append(el("kbd", {}, keys(it.keys)));
		box.append(row);
	}
	$("pops").append(box);
	const [w, h] = [box.offsetWidth, box.offsetHeight];
	box.style.left = `${Math.max(6, Math.min(align === "right" ? x - w : x, innerWidth - w - 6))}px`;
	box.style.top = `${Math.max(6, y + h > innerHeight - 6 ? y - h : y)}px`;
	openPop = box;
}
addEventListener("pointerdown", (e) => openPop && !openPop.contains(e.target as Node) && closePop(), true);
addEventListener("blur", closePop);
addEventListener("keydown", (e) => e.key === "Escape" && openPop && (closePop(), e.stopPropagation()), true);

function selectionMenu(f: Facts): MenuItem[] {
	const n = f.items.length;
	const one = n === 1 ? f.items[0] : null;
	const none = n === 0;
	return [
		{ label: "Copy", icon: "copy", keys: "⌘C", off: none, run: () => document.execCommand("copy") },
		{ label: "Cut", icon: "scissors", keys: "⌘X", off: none, run: () => document.execCommand("cut") },
		{ label: "Paste", icon: "clipboard", keys: "⌘V", off: !canPaste(), run: pasteCopied },
		{ label: "Duplicate", icon: "copy-plus", keys: "⌘D", off: none, run: () => command("duplicate") },
		{ label: "Delete", icon: "trash-2", keys: "⌫", off: none, run: () => command("delete") },
		"-",
		{ label: "Group", icon: "group", keys: "⌘G", off: n < 1, run: () => command("group") },
		{ label: "Frame the selection", icon: "frame", keys: "⌥⌘G", off: none, run: () => command("frame") },
		{ label: "Ungroup", icon: "ungroup", keys: "⇧⌘G", off: !one || !["group", "frame"].includes(one.kind), run: () => command("ungroup") },
		"-",
		{ label: "Bring to front", keys: "]", off: none, run: () => command("order", { how: "front" }) },
		{ label: "Bring forward", keys: "⌘]", off: none, run: () => command("order", { how: "forward" }) },
		{ label: "Send backward", keys: "⌘[", off: none, run: () => command("order", { how: "backward" }) },
		{ label: "Send to back", keys: "[", off: none, run: () => command("order", { how: "back" }) },
		"-",
		one?.component ? { label: "No longer a component", icon: "component", run: () => command("component", { on: false }) } : { label: "Make a component", icon: "component", off: !one || one.instance || one.part, run: () => command("component", { on: true }) },
		{ label: "Detach from its component", off: !one?.instance, run: () => command("detach") },
		"-",
		{ label: one?.props.enabled === false ? "Show" : "Hide", icon: "eye-off", keys: "⇧⌘H", off: none, run: () => ui.toggle("hide") },
		{ label: one?.locked ? "Unlock" : "Lock", icon: "lock", keys: "⇧⌘L", off: none, run: () => ui.toggle("lock") },
		"-",
		{ label: n ? "Save the selection as a picture" : "Save the canvas as a picture", icon: "image", keys: "⌘E", run: () => void exportAs("png") },
		{ label: n ? "Save the selection as SVG" : "Save the canvas as SVG", run: () => void exportAs("svg") },
	];
}

// ── the tools ────────────────────────────────────────────────────────────────

const toolButtons = new Map<string, HTMLButtonElement>();
let undoBtn: HTMLButtonElement;
let redoBtn: HTMLButtonElement;

function buildBar() {
	const bar = $("bar");
	const panel = (id: string, name: string, label: string) =>
		el("button", { type: "button", class: "tb z-tool", title: label, "aria-label": label, "aria-pressed": "false", html: icon(name), onclick: (e: Event) => {
			const side = $(id);
			side.hidden = !side.hidden;
			(e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(!side.hidden));
			refreshUi(ui);
		} });
	// groups of controls, each on its own piece of glass: the layers, the tools, undo, and what is at the far end
	const group = (...kids: (Node | string)[]) => el("span", { class: "z-group" }, ...kids);
	const tools = group();
	for (const [name, glyph, label, key] of TOOLS) {
		const b = el("button", { type: "button", class: "tb z-tool", title: `${label} (${key})`, "aria-label": label, "aria-pressed": "false", html: icon(glyph), onclick: () => command("tool", { name }) });
		toolButtons.set(name, b);
		tools.append(b);
		if (name === "hand" || name === "arrow") tools.append(el("span", { class: "sep z-sep" }));
	}
	undoBtn = el("button", { type: "button", class: "tb z-tool", title: keys("Undo (⌘Z)"), "aria-label": "Undo", html: icon("undo-2"), onclick: () => command("undo") });
	redoBtn = el("button", { type: "button", class: "tb z-tool", title: keys("Redo (⇧⌘Z)"), "aria-label": "Redo", html: icon("redo-2"), onclick: () => command("redo") });
	const more = el("button", { type: "button", class: "tb z-tool", title: "More", "aria-label": "More", "aria-haspopup": "menu", html: icon("ellipsis", 16), onclick: (e: Event) => {
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		menu(selectionMenu(facts()), r.right, r.bottom + 4, "right");
	} });
	bar.append(group(panel("layers", "layers", "Layers")), tools, group(undoBtn, redoBtn), el("span", { class: "gap z-gap" }), group(more, panel("props", "sliders-horizontal", "Properties")));
	// a press on the tools leaves the keyboard with the canvas, or gives it to the canvas
	bar.addEventListener("mousedown", (e) => {
		e.preventDefault();
		$("stage").focus();
	});
}

// ── the zoom ─────────────────────────────────────────────────────────────────

let zoomLabel: HTMLElement;
function buildZoom() {
	zoomLabel = el("button", { type: "button", class: "pill z-button", "aria-label": "Zoom", "aria-haspopup": "menu", onclick: (e: Event) => {
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		menu(
			[
				{ label: "Zoom in", keys: "⌘+", run: () => command("zoom", { by: 1.25 }) },
				{ label: "Zoom out", keys: "⌘-", run: () => command("zoom", { by: 0.8 }) },
				"-",
				{ label: "Fit everything", keys: "⌘0", run: () => command("zoom", { fit: "all" }) },
				{ label: "Fit the selection", keys: "⌘2", run: () => command("zoom", { fit: "selection" }) },
				{ label: "Actual size", keys: "⌘1", run: () => command("zoom", { to: 1 }) },
			],
			r.left,
			r.top - 6 - 190,
		);
	} });
	$("zoom").append(
		el("button", { type: "button", class: "tb z-tool", title: "Zoom out", "aria-label": "Zoom out", html: icon("minus", 14), onclick: () => command("zoom", { by: 0.8 }) }),
		zoomLabel,
		el("button", { type: "button", class: "tb z-tool", title: "Zoom in", "aria-label": "Zoom in", html: icon("plus", 14), onclick: () => command("zoom", { by: 1.25 }) }),
	);
}

// ── the layers ───────────────────────────────────────────────────────────────

let dragged: string | null = null;

function drawLayers() {
	const side = $("layers");
	if (side.hidden) return;
	const rows: Row[] = JSON.parse(pen.layers(JSON.stringify([...ui.open])));
	const list = el("div", { class: "rows", role: "tree" });
	for (const row of rows) {
		const twist = el("button", { type: "button", class: "twist", tabIndex: -1, "aria-label": row.open ? "Close" : "Open", html: row.kids ? icon(row.open ? "chevron-down" : "chevron-right", 12, 2.4) : "", onclick: (e: Event) => {
			e.stopPropagation();
			if (ui.open.has(row.key)) ui.open.delete(row.key);
			else ui.open.add(row.key);
			drawLayers();
		} });
		const name = el("span", { class: "name" }, row.label);
		const eye = el("button", { type: "button", class: "mini" + (row.hidden ? " on" : ""), tabIndex: -1, title: row.hidden ? "Show" : "Hide", "aria-label": row.hidden ? "Show" : "Hide", html: icon(row.hidden ? "eye-off" : "eye", 13), onclick: (e: Event) => (e.stopPropagation(), command("hide", { key: row.key, hidden: !row.hidden })) });
		const lock = el("button", { type: "button", class: "mini" + (row.locked ? " on" : ""), tabIndex: -1, title: row.locked ? "Unlock" : "Lock", "aria-label": row.locked ? "Unlock" : "Lock", html: icon(row.locked ? "lock" : "lock-open", 13), onclick: (e: Event) => (e.stopPropagation(), command("lock", { key: row.key, locked: !row.locked })) });
		const line = el(
			"div",
			{ class: `row${row.selected ? " sel" : ""}${row.hidden ? " dim" : ""}${row.component || row.instance ? " comp" : ""}`, role: "treeitem", "aria-selected": String(row.selected), "aria-level": row.depth + 1, "data-key": row.key, draggable: !row.part, style: `padding-left:${6 + row.depth * 14}px` },
			twist,
			el("span", { class: "kind", html: icon(row.instance || row.component ? "component" : (KIND_ICON[row.kind] ?? "square"), 13) }),
			name,
			lock,
			eye,
		);
		line.addEventListener("click", (e) => {
			const now = facts().items.map((i) => i.key);
			const next = e.shiftKey || e.metaKey || e.ctrlKey ? (now.includes(row.key) ? now.filter((k) => k !== row.key) : [...now, row.key]) : [row.key];
			command("select", { keys: next });
		});
		line.addEventListener("dblclick", () => {
			const input = el("input", { type: "text", value: row.label, "aria-label": "Name" });
			let over = false;
			const done = (keep: boolean) => {
				if (over) return;
				over = true;
				if (keep && input.value.trim() && input.value !== row.label) command("rename", { key: row.key, name: input.value.trim() });
				else drawLayers();
			};
			input.addEventListener("keydown", (e) => {
				e.stopPropagation();
				if (e.key === "Enter") done(true);
				if (e.key === "Escape") done(false);
			});
			input.addEventListener("blur", () => done(true));
			name.replaceWith(input);
			input.focus();
			input.select();
		});
		line.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			if (!row.selected) command("select", { keys: [row.key] });
			ui.menuAt(e.clientX, e.clientY);
		});
		// a row dragged onto another goes in front of it; onto a frame's lower half, into it
		line.addEventListener("dragstart", (e) => {
			dragged = row.key;
			e.dataTransfer?.setData("text/plain", row.key);
		});
		line.addEventListener("dragover", (e) => {
			if (!dragged || dragged === row.key || row.part) return;
			e.preventDefault();
			const box = line.getBoundingClientRect();
			const into = ["frame", "group"].includes(row.kind) && e.clientY > box.top + box.height / 2;
			line.classList.toggle("into", into);
			line.classList.toggle("before", !into);
		});
		line.addEventListener("dragleave", () => line.classList.remove("into", "before"));
		line.addEventListener("drop", (e) => {
			e.preventDefault();
			const into = line.classList.contains("into");
			line.classList.remove("into", "before");
			if (!dragged || dragged === row.key) return;
			const chosen = facts().items.map((i) => i.key);
			const moving = chosen.includes(dragged) ? chosen : [dragged];
			dragged = null;
			if (into) return void command("reorder", { keys: moving, parent: row.key });
			// The list shows the front-most first and the file holds the back-most first, so "above this
			// row" is the place after it in its parent's list, counted without the items that move.
			const at = rows.indexOf(row);
			let parent: string | undefined;
			for (let i = at - 1; i >= 0 && parent === undefined; i--) if (rows[i].depth < row.depth) parent = rows[i].key;
			let behind = 0;
			for (let i = at + 1; i < rows.length && rows[i].depth >= row.depth; i++) if (rows[i].depth === row.depth && !moving.includes(rows[i].key)) behind++;
			command("reorder", { keys: moving, parent, index: behind + (moving.includes(row.key) ? 0 : 1) });
		});
		list.append(line);
	}
	if (!rows.length) list.append(el("p", { class: "none" }, "Nothing on the canvas yet. Pick a tool and draw."));
	const scroll = side.querySelector(".rows")?.scrollTop ?? 0;
	side.replaceChildren(el("h2", {}, "Layers"), list);
	list.scrollTop = scroll;
}

// ── the properties of what is selected ───────────────────────────────────────

const round = (n: number) => Math.round(n * 100) / 100;

/** A number field that sets one thing on what is selected. */
function numField(label: string, value: number | string | undefined, set: (n: number) => void, opts: { min?: number; max?: number; step?: number; off?: boolean } = {}) {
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

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const hex6 = (c: string) => (/^#[0-9a-f]{3,4}$/i.test(c) ? "#" + [...c.slice(1, 4)].map((d) => d + d).join("") : c.slice(0, 7));

/** A colour: a swatch that opens the system's picker, and its hex to type; the cross takes the colour away. */
function colourField(label: string, value: unknown, set: (c: string | null) => void) {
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
	return el("div", { class: "f colour" }, el("span", {}, label), swatch, text, clear);
}

function choice(label: string, value: string, options: Array<[string, string]>, set: (v: string) => void) {
	// what is chosen may change which fields there are: the list lets go of the keyboard first, so the panel is made again
	const select = el("select", { "aria-label": label, onchange: () => (select.blur(), set(select.value)) }, ...options.map(([v, words]) => el("option", { value: v, selected: v === value }, words)));
	return el("label", { class: "f" }, el("span", {}, label), select);
}

const same = <T>(items: Item[], read: (i: Item) => T): T | undefined => {
	const first = read(items[0]);
	return items.every((i) => JSON.stringify(read(i)) === JSON.stringify(first)) ? first : undefined;
};

function drawProps(f: Facts) {
	const side = $("props");
	if (side.hidden) return;
	// a field being typed in is not made again under the person's hands
	const active = document.activeElement;
	if (active && side.contains(active) && active.matches("input:not([type=checkbox])")) return;
	const items = f.items;
	const set = (fields: Record<string, unknown>) => command("set", { set: fields });
	const parts: Node[] = [];
	if (!items.length) {
		parts.push(el("h2", {}, "Canvas"), el("p", { class: "none" }, `${f.count} item${f.count === 1 ? "" : "s"}. Select something to change it.`));
		if (f.components.length) {
			parts.push(el("h3", {}, "Components"));
			for (const c of f.components) parts.push(el("button", { type: "button", class: "pill wide z-button", onclick: () => command("instance", { ref: c.id }) }, `Add ${c.label}`));
		}
		return side.replaceChildren(...parts);
	}
	const one = items.length === 1 ? items[0] : null;
	const p = (key: string) => same(items, (i) => i.props[key]);
	parts.push(el("h2", {}, one ? one.label : `${items.length} items`));

	// where and how large
	const free = items.every((i) => !i.flow);
	parts.push(
		el(
			"div",
			{ class: "grid" },
			numField("X", same(items, (i) => i.x), (n) => set({ x: n }), { off: !free }),
			numField("Y", same(items, (i) => i.y), (n) => set({ y: n }), { off: !free }),
			numField("W", same(items, (i) => i.w), (n) => set({ width: Math.max(0, n) }), { min: 0 }),
			numField("H", same(items, (i) => i.h), (n) => set({ height: Math.max(0, n) }), { min: 0 }),
			numField("Turn", Number(p("rotation") ?? 0), (n) => set({ rotation: n || null })),
			numField("Opacity", Math.round(Number(p("opacity") ?? 1) * 100), (n) => set({ opacity: n >= 100 ? null : Math.max(0, n) / 100 }), { min: 0, max: 100 }),
		),
	);
	if (items.length > 1) {
		const align = (how: string, glyph: string, label: string) => el("button", { type: "button", class: "tb z-tool", title: label, "aria-label": label, html: icon(glyph), onclick: () => command("align", { how }) });
		parts.push(
			el(
				"div",
				{ class: "tools" },
				align("left", "align-start-vertical", "Align left"),
				align("centre", "align-center-vertical", "Align centres"),
				align("right", "align-end-vertical", "Align right"),
				align("top", "align-start-horizontal", "Align top"),
				align("middle", "align-center-horizontal", "Align middles"),
				align("bottom", "align-end-horizontal", "Align bottom"),
			),
			el("div", { class: "tools" }, el("button", { type: "button", class: "pill z-button", onclick: () => command("distribute", { axis: "x" }) }, "Space across"), el("button", { type: "button", class: "pill z-button", onclick: () => command("distribute", { axis: "y" }) }, "Space down")),
		);
	}

	// how it looks
	const shapes = items.every((i) => !["group", "ref"].includes(i.kind));
	if (shapes) {
		parts.push(el("h3", {}, "Look"));
		parts.push(colourField("Fill", p("fill"), (c) => set({ fill: c })));
		const stroke = p("stroke");
		parts.push(colourField("Line", typeof stroke === "object" && stroke ? (stroke as { fill?: string }).fill : stroke, (c) => set(c ? { stroke: c, strokeWidth: Number(p("strokeWidth")) || 1 } : { stroke: null, strokeWidth: null })));
		parts.push(
			el(
				"div",
				{ class: "grid" },
				numField("Line width", typeof p("strokeWidth") === "number" ? (p("strokeWidth") as number) : "", (n) => set({ strokeWidth: Math.max(0, n) }), { min: 0 }),
				items.every((i) => ["rectangle", "frame", "note"].includes(i.kind)) ? numField("Corner", typeof p("cornerRadius") === "number" ? (p("cornerRadius") as number) : "", (n) => set({ cornerRadius: Math.max(0, n) || null }), { min: 0 }) : null,
			),
			choice("Line style", String(p("strokeDash") ?? "solid"), [["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]], (v) => set({ strokeDash: v === "solid" ? null : v })),
		);
	}

	// words
	if (items.every((i) => i.text)) {
		parts.push(el("h3", {}, "Words"));
		parts.push(
			el("div", { class: "grid" }, numField("Size", Number(p("fontSize") ?? 14), (n) => set({ fontSize: Math.max(1, n) }), { min: 1 }), choice("Weight", String(p("fontWeight") ?? "400"), [["400", "Regular"], ["500", "Medium"], ["600", "Semibold"], ["700", "Bold"]], (v) => set({ fontWeight: v }))),
			choice("Align", String(p("textAlign") ?? "left"), [["left", "Left"], ["center", "Centre"], ["right", "Right"]], (v) => set({ textAlign: v === "left" ? null : v })),
		);
		if (items.every((i) => i.kind === "text")) parts.push(choice("Box", String(p("textGrowth") ?? "auto"), [["auto", "As wide as its words"], ["fixed-width", "Fixed width, grows down"], ["fixed-width-height", "Fixed box"]], (v) => set({ textGrowth: v === "auto" ? null : v })));
	}

	// a frame lays out what is in it
	if (items.every((i) => i.kind === "frame")) {
		const mode = same(items, (i) => i.layout) ?? "none";
		parts.push(el("h3", {}, "Layout"));
		parts.push(choice("Children", mode, [["none", "Placed freely"], ["horizontal", "In a row"], ["vertical", "In a column"]], (v) => command("layout", { mode: v })));
		if (mode !== "none") {
			const pad = p("padding");
			parts.push(
				el("div", { class: "grid" }, numField("Gap", Number(p("gap") ?? 0), (n) => set({ gap: Math.max(0, n) || null }), { min: 0 }), numField("Padding", typeof pad === "number" ? pad : "", (n) => set({ padding: Math.max(0, n) || null }), { min: 0 })),
				choice("Along", String(p("justifyContent") ?? "start"), [["start", "At the start"], ["center", "Centred"], ["end", "At the end"], ["space_between", "Spread out"]], (v) => set({ justifyContent: v === "start" ? null : v })),
				choice("Across", String(p("alignItems") ?? "start"), [["start", "At the start"], ["center", "Centred"], ["end", "At the end"]], (v) => set({ alignItems: v === "start" ? null : v })),
			);
		}
		parts.push(el("label", { class: "check" }, el("input", { type: "checkbox", checked: p("clip") === true, onchange: (e: Event) => set({ clip: (e.target as HTMLInputElement).checked || null }) }), "Cut off what sticks out"));
	}
	if (one?.parent && one.parent.layout !== "none") {
		parts.push(el("h3", {}, "In its frame"));
		const sizing = (axis: "width" | "height", label: string) =>
			choice(label, typeof one.props[axis] === "string" ? String(one.props[axis]).split("(")[0] : "fixed", [["fixed", "Fixed"], ["fill_container", "Fill the frame"], ["fit_content", "Hug what is in it"]], (v) => set({ [axis]: v === "fixed" ? Math.round(axis === "width" ? one.w : one.h) : v }));
		parts.push(sizing("width", "Width"), sizing("height", "Height"));
	}
	if (one?.instance) parts.push(el("p", { class: "none" }, "A copy of a component: it follows the component, except where it was changed here."), el("button", { type: "button", class: "pill wide z-button", onclick: () => command("detach") }, "Detach from its component"));
	side.replaceChildren(...parts);
}

// ── together ─────────────────────────────────────────────────────────────────

export function buildUi(): Ui {
	ui = {
		open: new Set<string>(),
		say(words) {
			const box = $("say");
			box.textContent = words;
			box.classList.add("on", "z-on");
			clearTimeout(sayTimer);
			sayTimer = window.setTimeout(() => box.classList.remove("on", "z-on"), 4200);
		},
		menuAt: (x, y) => menu(selectionMenu(facts()), x, y),
		toggle(what) {
			for (const item of facts().items) {
				if (what === "hide") command("hide", { key: item.key, hidden: item.props.enabled !== false });
				else command("lock", { key: item.key, locked: !item.locked });
			}
		},
	};
	buildBar();
	buildZoom();
	return ui;
}

export function refreshUi(given: Ui) {
	if (!given) return;
	const f = facts();
	for (const [name, button] of toolButtons) button.setAttribute("aria-pressed", String(f.tool === name));
	undoBtn.disabled = !f.canUndo;
	redoBtn.disabled = !f.canRedo;
	zoomLabel.textContent = `${Math.round(f.zoom * 100)}%`;
	// what is selected shows in the layers list: the frames it is in are opened
	for (const item of f.items) for (const key of JSON.parse(pen.ancestors(item.key)) as string[]) given.open.add(key);
	drawLayers();
	drawProps(f);
}
