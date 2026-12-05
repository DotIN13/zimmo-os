// What is around the canvas: the tools, the layers list, the properties of what is selected, the
// zoom, the menu under the pointer, and a few words to the person. Everything here asks the engine
// by name (`command`) and reads back what it says (`pen.layers`, `pen.inspect`): the same commands a
// key or an agent's action runs.

import { canPaste, command, copyStyle, exportAs, hasStyle, pasteCopied, pasteReplace, pasteStyle, pen, settings } from "./main";
import { $, el, icon, keys, type Facts } from "./kit";
import { drawProps } from "./props";
import { copyAs, exportFiles, type Format } from "./exchange";
import { present, startComment } from "./present";

export interface Ui {
	say(words: string): void;
	menuAt(x: number, y: number): void;
	toggle(what: "hide" | "lock"): void;
	/** Every command by name (Command K), and the sheet of keys (?). */
	palette(): void;
	shortcuts(): void;
	/** Export: what, at which sizes, in which kinds of file. */
	exportSheet(): void;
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

type MenuItem = { label: string; icon?: string; keys?: string; off?: boolean; quiet?: boolean; more?: boolean; run: () => void } | "-";

function menu(given: MenuItem[], x: number, y: number, align: "left" | "right" = "left") {
	closePop();
	// what only applies sometimes is left out when it does not, and no two lines are left together
	const items = given.filter((it) => it === "-" || (!(it.quiet && it.off) && !it.more)).filter((it, k, all) => it !== "-" || (k > 0 && all[k - 1] !== "-" && k < all.length - 1));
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

/** Everything the canvas can do, as the palette and the sheet of keys list it. */
function allCommands(f: Facts): Array<Exclude<MenuItem, "-"> & { group: string }> {
	const tools = TOOLS.map(([name, glyph, label, key]) => ({ group: "Tools", label, icon: glyph, keys: key, run: () => command("tool", { name }) }));
	const view = [
		{ label: "Zoom in", keys: "⌘+", run: () => command("zoom", { by: 1.25 }) },
		{ label: "Zoom out", keys: "⌘-", run: () => command("zoom", { by: 0.8 }) },
		{ label: "Fit everything", keys: "⌘0", run: () => command("zoom", { fit: "all" }) },
		{ label: "Fit the selection", keys: "⌘2", run: () => command("zoom", { fit: "selection" }) },
		{ label: "Actual size", keys: "⌘1", run: () => command("zoom", { to: 1 }) },
		{ label: settings.pixelGrid ? "Hide the pixel grid" : "Show the pixel grid", keys: "⇧⌘'", run: () => settings.toggle("pixelGrid") },
		{ label: "Hide or show comments", run: () => command("comments") },
		{ label: "Add a comment", keys: "C", run: () => (startComment(), ui.say("Click where the comment goes")) },
		{ label: "Start presentation", keys: "⌘↩", run: () => void present(f.items[0]?.key).catch((err) => ui.say(err.message)) },
		{ label: "Measure distances: hold Option", keys: "⌥", off: true, run: () => {} },
	].map((c) => ({ group: "View", ...c }));
	const more = [
		{ label: "Copy its look", keys: "⌥⌘C", off: !f.items.length, run: copyStyle },
		{ label: "Paste the look", keys: "⌥⌘V", off: !hasStyle() || !f.items.length, run: pasteStyle },
		{ label: "Paste to replace", keys: "⇧⌘R", off: !canPaste() || !f.items.length, run: () => void pasteReplace() },
		{ label: "Select all", keys: "⌘A", run: () => command("selectAll") },
		{ label: "Undo", keys: "⌘Z", off: !f.canUndo, run: () => command("undo") },
		{ label: "Redo", keys: "⇧⌘Z", off: !f.canRedo, run: () => command("redo") },
		{ label: "Command palette", keys: "⌘K", run: () => ui.palette() },
		{ label: "Keyboard shortcuts", keys: "?", run: () => ui.shortcuts() },
	].map((c) => ({ group: "Edit", ...c }));
	const sel = selectionMenu(f).filter((m): m is Exclude<MenuItem, "-"> => m !== "-").map((c) => ({ group: "Selection", ...c }));
	return [...tools, ...more, ...sel, ...view];
}

/** A list over the canvas that narrows as words are typed; Enter runs the first, arrows choose. */
function palette() {
	closePop();
	const all = allCommands(facts()).filter((c) => !c.off);
	const box = el("div", { class: "pop z-menu palette", role: "dialog", "aria-label": "Command palette" });
	const input = el("input", { type: "text", placeholder: "Type a command", "aria-label": "Command", spellcheck: false });
	const list = el("div", { class: "list", role: "listbox" });
	let shown = all;
	let at = 0;
	const draw = () => {
		const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
		shown = all.filter((c) => words.every((w) => c.label.toLowerCase().includes(w) || c.group.toLowerCase().includes(w)));
		at = Math.min(at, Math.max(0, shown.length - 1));
		list.replaceChildren(
			...shown.slice(0, 12).map((c, k) => {
				const row = el("button", { type: "button", class: `item z-item${k === at ? " on" : ""}`, role: "option", "aria-selected": k === at ? "true" : "false", onclick: () => (closePop(), c.run()) });
				if (c.icon) row.insertAdjacentHTML("beforeend", icon(c.icon));
				row.append(el("span", {}, c.label), el("small", {}, c.group));
				if (c.keys) row.append(el("kbd", {}, keys(c.keys)));
				return row;
			}),
		);
		if (!shown.length) list.append(el("p", { class: "none" }, "No command by those words"));
	};
	input.addEventListener("input", () => ((at = 0), draw()));
	input.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "ArrowDown") (at = Math.min(at + 1, Math.min(11, shown.length - 1))), draw(), e.preventDefault();
		else if (e.key === "ArrowUp") (at = Math.max(0, at - 1)), draw(), e.preventDefault();
		else if (e.key === "Enter" && shown[at]) closePop(), shown[at].run();
		else if (e.key === "Escape") closePop();
	});
	box.append(input, list);
	$("pops").append(box);
	box.style.left = `${Math.max(6, (innerWidth - box.offsetWidth) / 2)}px`;
	box.style.top = "72px";
	openPop = box;
	draw();
	input.focus();
}

/** Export: the selection (or the canvas), at the sizes ticked, in the kinds of file ticked. */
function exportSheet() {
	closePop();
	const f = facts();
	const keys = f.items.map((i) => i.key);
	const box = el("div", { class: "pop z-menu sheet-keys export", role: "dialog", "aria-label": "Export" });
	const tick = (name: string, label: string, on = false) => el("label", { class: "check" }, el("input", { type: "checkbox", name, checked: on }), label);
	const width = el("input", { type: "number", min: 16, max: 8192, placeholder: "Width", "aria-label": "A width in pixels" });
	width.addEventListener("keydown", (e) => e.stopPropagation());
	const go = el("button", { type: "button", class: "pill wide z-button primary" }, "Export");
	go.addEventListener("click", async () => {
		const formats = (["png", "jpeg", "svg", "pdf"] as Format[]).filter((k) => (box.querySelector(`input[name="${k}"]`) as HTMLInputElement).checked);
		const scales = ["1", "2", "3"].filter((k) => (box.querySelector(`input[name="s${k}"]`) as HTMLInputElement).checked);
		if (Number(width.value) > 0) scales.push(`${Math.round(Number(width.value))}w`);
		if (!formats.length || (!scales.length && formats.some((k) => k !== "svg"))) return ui.say("Tick a kind of file and a size");
		closePop();
		try {
			const saved = await exportFiles(keys, formats, scales);
			ui.say(`Saved beside the canvas: ${saved.join(", ")}`);
		} catch (err) {
			ui.say((err as Error)?.message ?? "That could not be exported");
		}
	});
	box.append(
		el("h3", {}, keys.length ? (keys.length === 1 ? `Export ${f.items[0].label}` : `Export ${keys.length} items`) : "Export the canvas"),
		el("h4", {}, "Kinds of file"),
		el("div", { class: "row-ticks" }, tick("png", "PNG", true), tick("jpeg", "JPEG"), tick("svg", "SVG"), tick("pdf", "PDF")),
		el("h4", {}, "Sizes"),
		el("div", { class: "row-ticks" }, tick("s1", "1x", true), tick("s2", "2x"), tick("s3", "3x"), width),
		go,
	);
	$("pops").append(box);
	box.style.left = `${Math.max(6, (innerWidth - box.offsetWidth) / 2)}px`;
	box.style.top = "80px";
	openPop = box;
}

/** Every key, by what it does. */
function shortcuts() {
	closePop();
	const box = el("div", { class: "pop z-menu sheet-keys", role: "dialog", "aria-label": "Keyboard shortcuts" });
	box.append(el("h3", {}, "Keyboard shortcuts"));
	const groups = new Map<string, Array<{ label: string; keys: string }>>();
	for (const c of allCommands(facts())) if (c.keys) groups.set(c.group, [...(groups.get(c.group) ?? []), { label: c.label, keys: c.keys }]);
	groups.set("Points", [{ label: "Edit a path’s points", keys: "↩" }, { label: "Up a level", keys: "⇧↩" }, { label: "Remove the chosen point", keys: "⌫" }, { label: "A handle on its own", keys: "⌥" }]);
	const cols = el("div", { class: "cols" });
	for (const [group, rows] of groups) cols.append(el("section", {}, el("h4", {}, group), ...rows.map((r) => el("div", { class: "key" }, el("span", {}, r.label), el("kbd", {}, keys(r.keys))))));
	box.append(cols);
	$("pops").append(box);
	box.style.left = `${Math.max(6, (innerWidth - box.offsetWidth) / 2)}px`;
	box.style.top = "60px";
	openPop = box;
}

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
		{ quiet: true, label: "Ungroup", icon: "ungroup", keys: "⇧⌘G", off: !one || !["group", "frame"].includes(one.kind), run: () => command("ungroup") },
		"-",
		{ quiet: true, label: "Union", icon: "squares-unite", off: n < 2, run: () => command("boolean", { how: "union" }) },
		{ quiet: true, label: "Subtract", icon: "squares-subtract", off: n < 2, run: () => command("boolean", { how: "subtract" }) },
		{ quiet: true, label: "Intersect", icon: "squares-intersect", off: n < 2, run: () => command("boolean", { how: "intersect" }) },
		{ quiet: true, label: "Exclude", icon: "squares-exclude", off: n < 2, run: () => command("boolean", { how: "exclude" }) },
		{ label: "Flatten to a path", off: none, run: () => command("boolean", { how: "flatten" }) },
		{ quiet: true, label: "Edit points", icon: "pen-tool", keys: "↩", off: one?.kind !== "path", run: () => command("editPath") },
		"-",
		{ label: "Flip horizontally", icon: "flip-horizontal-2", keys: "⇧H", off: none, run: () => command("flip", { axis: "x" }) },
		{ label: "Flip vertically", icon: "flip-vertical-2", keys: "⇧V", off: none, run: () => command("flip", { axis: "y" }) },
		{ quiet: true, label: "Select the parent", keys: "⇧↩", off: !one || !one.parent, run: () => command("parent") },
		"-",
		{ label: "Bring to front", keys: "]", off: none, run: () => command("order", { how: "front" }) },
		{ label: "Bring forward", keys: "⌘]", off: none, run: () => command("order", { how: "forward" }) },
		{ label: "Send backward", keys: "⌘[", off: none, run: () => command("order", { how: "backward" }) },
		{ label: "Send to back", keys: "[", off: none, run: () => command("order", { how: "back" }) },
		"-",
		one?.component ? { label: "No longer a component", icon: "component", run: () => command("component", { on: false }) } : { label: "Make a component", icon: "component", off: !one || one.instance || one.part, run: () => command("component", { on: true }) },
		{ quiet: true, label: "Detach from its component", off: !one?.instance, run: () => command("detach") },
		{ quiet: true, label: "Go to the component", off: !one?.instance && !one?.part, run: () => command("goto") },
		{ quiet: true, label: one?.instance ? "Reset all changes" : "Reset this part", off: !one?.changed, run: () => command("reset") },
		...(one?.kind === "frame" && !one.part ? [{ label: one.slot ? "No longer a slot" : "Make it a slot", run: () => command("slot", { on: !one.slot }) }] : []),
		"-",
		{ label: one?.props.enabled === false ? "Show" : "Hide", icon: "eye-off", keys: "⇧⌘H", off: none, run: () => ui.toggle("hide") },
		{ label: one?.locked ? "Unlock" : "Lock", icon: "lock", keys: "⇧⌘L", off: none, run: () => ui.toggle("lock") },
		"-",
		{ more: true, label: n ? "Save the selection as a picture" : "Save the canvas as a picture", icon: "image", keys: "⌘E", run: () => void exportAs("png") },
		{ more: true, label: n ? "Save the selection as SVG" : "Save the canvas as SVG", run: () => void exportAs("svg") },
		{ label: "Export…", icon: "share", keys: "⇧⌘E", run: () => exportSheet() },
		{ more: true, label: "Copy as a picture", run: () => void copyAs("png", f.items.map((i) => i.key)).then((w) => ui.say(w)) },
		{ more: true, label: "Copy as pen items", run: () => void copyAs("json", f.items.map((i) => i.key)).then((w) => ui.say(w)) },
		{ label: "Copy as HTML and CSS", run: () => void copyAs("code", f.items.map((i) => i.key)).then((w) => ui.say(w)) },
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
/** The zoom label becomes a field: a percent typed and Enter zooms there. */
function zoomTyped() {
	const input = el("input", { type: "text", class: "zoom-field", value: String(Math.round(facts().zoom * 100)), "aria-label": "Zoom to, in percent", spellcheck: false });
	let over = false;
	const done = (go: boolean) => {
		if (over) return;
		over = true;
		const n = Number(input.value.replace("%", "").trim());
		input.replaceWith(zoomLabel);
		if (go && Number.isFinite(n) && n > 0) command("zoom", { to: Math.min(256, Math.max(0.02, n / 100)) });
	};
	input.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") done(true);
		if (e.key === "Escape") done(false);
	});
	input.addEventListener("blur", () => input.isConnected && done(false));
	zoomLabel.replaceWith(input);
	input.focus();
	input.select();
}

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
				{ label: "Zoom to…", run: zoomTyped },
			],
			r.left,
			r.top - 6 - 220,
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
		palette,
		shortcuts,
		exportSheet,
		toggle(what) {
			for (const item of facts().items) {
				if (what === "hide") command("hide", { key: item.key, hidden: item.props.enabled !== false });
				else command("lock", { key: item.key, locked: !item.locked });
			}
		},
	};
	buildBar();
	buildZoom();
	// the properties are open from the start, as in pen.dev, when the window has room for them
	if (innerWidth >= 820) ($("bar").querySelector('button[aria-label="Properties"]') as HTMLButtonElement | null)?.click();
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
