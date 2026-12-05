// The stateful page: draws a .jui file, { catalog, spec, data }, as live interface (spec §3.3).
//
// An agent builds an app as a spec, a tree of parts from a catalog, plus data; no code. What the
// person does changes the data (ticking an item, typing in a field, renaming a row) or raises a
// ui.action for the window's opener (pressing a button). In design mode the person changes the
// spec itself: selects a part, sets its options, adds, moves and removes parts.
//
// This file draws the catalog zimmo/basic@1. Every part, every option and the expression language
// are documented in one place, page-catalog.json (agents read it at /System/Lib/page-catalog.json),
// and what needs no browser (expressions, formats, rich lines, paths in a spec) is in page-core.js.
//
// A spec is data from an agent, so nothing in it is ever markup: every word reaches the page as
// text (textContent, or a fixed attribute), an icon is a name looked up in a fixed table, and a
// link is only ever an http, https or mailto address that the person is shown before it is opened.

import { ICONS } from "./icons.js";
import * as core from "./page-core.js";

const zimmo = window.zimmo;
let root;
let filter = "";
let flashes = []; // { path, actor, at, until }: what an agent just changed, to mark while it is fresh
let ticked = null; // the item the person just ticked, which pops once
let shownPane = null; // the pane last drawn: a new one starts at its top
const local = new Map(); // what this screen alone keeps: the tab shown, the sections open, a table's order
let renaming = null; // the data path of the checklist item whose words are being typed
let wantFocus = null; // the control the next draw should put the keyboard in
let dragging = false; // a row is in the person's hand: the page is not drawn again under it
let drawWaits = false;
let drawing = false; // the page is being made again: a control that loses the keyboard to that has not been left by the person
let notice = null; // a line the page itself says for a moment: a change that was refused
const pictures = new Map(); // a file's path → its small picture, or why there is none
const design = { on: false, at: null, adding: null, json: false, pane: null };
let catalog = null;

export async function mount(element) {
	root = element;
	root.classList.add("page-root");
	// a field is marked once the person has typed in it, so a redraw knows whose words it holds
	root.addEventListener("input", (e) => e.target?.dataset && (e.target.dataset.typed = "yes"), true);
	await zimmo.ready;
	// what only the page can carry out, because it needs the value as it is now
	zimmo.onAction("move_item", ({ list, from, to }) => {
		const ops = core.moveOps(`/data${list}`, at(String(list)), Number(from), Number(to));
		if (!ops.length) throw new Error(`There is no item ${from} to move in ${list}, or it is already at ${to}`);
		return { ops };
	});
	zimmo.onAction("move_part", ({ from, to }) => {
		const ops = core.movePartOps(specNow(), String(from), String(to));
		if (!ops.length) throw new Error(`The part at "${from}" cannot be moved to "${to}": both are paths inside the spec, and a part moves into a list of children`);
		return { ops };
	});
	zimmo.onAction("catalog", async () => ({ value: await loadCatalog() }));
	zimmo.expose({ schema: true, describe });
	draw();
	zimmo.onChange((ops, info) => {
		const actor = info.actor && zimmo.actor(info.actor);
		// what an agent changed is marked for a few seconds, through however many draws come in that time
		if (!info.own && actor?.kind === "agent") flashes = [...flashes.filter((fl) => fl.until > Date.now()), ...ops.map((op) => ({ path: landed(op.path), actor, at: Date.now(), until: Date.now() + 5000 }))];
		draw();
	});
	// countdowns and timers move by changing their own words, never by drawing the page again
	setInterval(tick, 500);
	root.addEventListener("click", designPress, true);
	for (const type of ["pointerdown", "mousedown", "dblclick", "change", "input"]) root.addEventListener(type, designBlock, true);
	root.addEventListener("keydown", (e) => inDesignedPage(e) && !["Tab", "Escape"].includes(e.key) && (e.preventDefault(), e.stopPropagation()), true);
	document.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || !design.on) return;
		if (design.adding) design.adding = null;
		else setDesign(false);
		draw();
	});
	loadCatalog().then(() => design.on && draw());
}

let book = null; // the catalog once it has arrived
function loadCatalog() {
	return (catalog ??= fetch(new URL("./page-catalog.json", import.meta.url))
		.then((r) => r.json())
		.catch(() => ({ parts: {}, common: [], groups: [] }))
		.then((c) => (book = c)));
}

// ── values ───────────────────────────────────────────────────────────────────

const data = () => zimmo.state?.data ?? {};
const specNow = () => zimmo.state?.spec ?? { type: "Stack", children: [] };
const scope = (extra) => core.scopeOf(data(), extra);

function at(pointer, sc) {
	return core.getPointer(data(), core.fullPointer(pointer, sc));
}

const value = (v, sc) => core.resolve(v, sc ?? scope());
const pointerOf = (v, sc) => core.boundTo(v, sc ?? scope());

function text(template, sc) {
	const s = sc ?? scope();
	const raw = core.resolve(template, s);
	return core.template(typeof raw === "string" ? raw : core.show(raw), s);
}

function describe(state) {
	const spec = state?.spec ?? {};
	const s = core.scopeOf(state?.data ?? {});
	const words = (t) => {
		const raw = core.resolve(t, s);
		return core.template(typeof raw === "string" ? raw : core.show(raw), s);
	};
	if (spec.summary) return words(spec.summary);
	const find = (n) => (n?.type === "Heading" ? words(n.text) : [...(Array.isArray(n?.children) ? n.children : []), ...Object.values(n?.panes ?? {})].map(find).find(Boolean));
	return find(spec) ?? "A page";
}

/** Asks the Core for a change and draws again; a refusal is said on the page, in the Core's words. */
const change = (ops) => zimmo.change(ops).then(draw, (err) => (say(err?.message ?? "That could not be changed"), draw()));

function say(words) {
	notice = String(words);
	clearTimeout(say.timer);
	say.timer = setTimeout(() => ((notice = null), root.querySelector(".page-notice")?.remove()), 5000);
}

// ── drawing ──────────────────────────────────────────────────────────────────

/** An element. Children and attributes are always text: there is no way to hand it markup. */
const h = (tag, props = {}, ...children) => {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") el.className = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else el.setAttribute(k, v === true ? "" : v);
	}
	for (const c of children.flat(3)) if (c !== null && c !== undefined && c !== false) el.append(c);
	return el;
};
// parts someone wrote are code already; they keep the helper they were written against
const hWritten = (tag, props = {}, ...children) => {
	const { html, ...rest } = props ?? {};
	const el = h(tag, rest, ...children);
	if (typeof html === "string") el.innerHTML = html;
	return el;
};

// a few icons icons.js does not have (Lucide, ISC): the inner markup of each 24 by 24 icon
const MORE = {
	"arrow-down": '<path d="M12 5v14" /><path d="m19 12-7 7-7-7" />',
	"grip-vertical": '<circle cx="9" cy="12" r="1" /><circle cx="9" cy="5" r="1" /><circle cx="9" cy="19" r="1" /><circle cx="15" cy="12" r="1" /><circle cx="15" cy="5" r="1" /><circle cx="15" cy="19" r="1" />',
	"rotate-ccw": '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" />',
	inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />',
	"circle-check": '<circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" />',
	"layout-template": '<rect width="18" height="7" x="3" y="3" rx="1" /><rect width="9" height="7" x="3" y="14" rx="1" /><rect width="5" height="7" x="16" y="14" rx="1" />',
	link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />',
};

/** An icon by name, as an element. A name the tables do not hold draws the plain file icon: a name is never markup. */
function ico(name, size = 14, stroke = 2) {
	const key = String(name ?? "");
	const inner = Object.hasOwn(MORE, key) ? MORE[key] : Object.hasOwn(ICONS, key) ? ICONS[key] : ICONS.file;
	const span = document.createElement("span");
	span.className = "ico";
	span.innerHTML = `<svg class="icon" xmlns="http://www.w3.org/2000/svg" width="${Number(size) || 14}" height="${Number(size) || 14}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${Number(stroke) || 2}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
	return span;
}

const svg = (tag, attrs = {}, ...children) => {
	const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
	for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v);
	for (const c of children.flat(4)) if (c !== null && c !== undefined && c !== false) el.append(c);
	return el;
};

function draw() {
	if (!root) return;
	if (dragging) return void (drawWaits = true);
	const spec = specNow();
	// Every draw makes the page again. What the person is in the middle of stays theirs through it:
	// where the focus and the caret are, words typed and not yet given, and how far each side is scrolled.
	const active = document.activeElement;
	const keep = wantFocus ?? active?.dataset?.keep;
	// (words count as typed once a key has changed the field: a field the person only stands in
	// shows what someone else sets it to)
	const field = !wantFocus && keep && /^(INPUT|TEXTAREA)$/.test(active.tagName) && !["checkbox", "radio"].includes(active.type);
	const typed = field && active.dataset.typed ? active.value : null;
	const caret = field ? (active.selectionStart ?? null) : null;
	const select = wantFocus !== null;
	wantFocus = null;
	const scrolled = Object.fromEntries([...root.querySelectorAll("[data-scroll]")].map((el) => [el.dataset.scroll, el.scrollTop]));
	const glance = spec.type === "Glance";
	const pane = spec.type === "Split" ? String(paneShown(spec) ?? "") : "";
	if (pane !== shownPane) delete scrolled.main;
	shownPane = pane;
	if (glance) design.on = false;
	// a page with nothing on it yet says so, and how it gets something: a blank window says nothing
	const bare = !glance && !design.on && spec.type !== "Split" && !(Array.isArray(spec.children) && spec.children.length) && ["Stack", "Grid", "Row", undefined].includes(spec.type);
	const page = glance
		? drawGlance(spec)
		: spec.type === "Split"
			? split(spec)
			: bare
				? h("main", { class: "page-main solo page-bare", "data-scroll": "main" }, h("div", { class: "page-empty" }, h("strong", {}, "This page is empty"), h("p", { class: "text muted" }, "Ask an agent to build it, or press the Design button at the top right to add parts yourself.")))
				: h("main", { class: "page-main solo", "data-scroll": "main" }, part(spec, "", scope()));
	drawing = true;
	try {
		root.replaceChildren(
			...[h("div", { class: "page-area" }, page, notice ? h("div", { class: "page-notice", role: "alert" }, notice) : null), !glance && spec.type !== "Split" ? designToggle("design-toggle floating") : null, design.on ? panel(spec) : null].filter(Boolean),
		);
	} finally {
		drawing = false;
	}
	root.classList.toggle("designing", design.on);
	document.body.classList.toggle("glance", glance);
	for (const el of root.querySelectorAll("[data-scroll]")) el.scrollTop = scrolled[el.dataset.scroll] ?? 0;
	if (keep) {
		const again = root.querySelector(`[data-keep="${CSS.escape(keep)}"]`);
		if (again && typed !== null && again.value !== typed) {
			again.value = typed;
			again.dataset.typed = "yes";
		}
		again?.focus({ preventScroll: !select });
		if (select && again?.select && /^(text|search|number)?$/.test(again.type ?? "")) again.select();
		else if (caret !== null && /^(text|textarea|search|url|tel|password)?$/.test(again?.type ?? "")) again?.setSelectionRange?.(Math.min(caret, again.value.length), Math.min(caret, again.value.length));
	}
	mark();
	if (design.on) showSelected();
	if (ticked) setTimeout(() => (ticked = null), 500);
	tick();
}

/** Where a change landed: an item added at the end of a list ("/-") is the list's last item now. */
function landed(path) {
	if (!path.endsWith("/-")) return path;
	const list = core.getPointer(zimmo.state, path.slice(0, -2));
	return Array.isArray(list) ? `${path.slice(0, -1)}${list.length - 1}` : path;
}

/** After an agent's change, the rows it touched flash and carry its name (U5). */
function mark() {
	const now = Date.now();
	flashes = flashes.filter((fl) => fl.until > now);
	for (const { path, actor, at, until } of flashes) {
		const target = [...root.querySelectorAll("[data-path]")].filter((el) => path === el.dataset.path || path.startsWith(el.dataset.path + "/")).at(-1);
		if (!target) continue;
		if (now - at < 1200) target.classList.add("z-flash");
		if (!target.querySelector(".z-tag")) {
			const tag = h("span", { class: "z-tag" }, zimmo.avatar(actor, 14), actor.name);
			(target.querySelector(".row-label") ?? target.querySelector("td") ?? target).append(tag);
			setTimeout(() => tag.remove(), until - now);
		}
	}
}

function drawGlance(spec) {
	const el = h("div", { class: "glance-item", role: "status" }, spec.icon ? ico(spec.icon, 13) : null, text(spec.text));
	requestAnimationFrame(() => zimmo.resize({ w: Math.ceil(el.getBoundingClientRect().width) + 4 }));
	return el;
}

/** The pane a Split shows: the one the data names, or while designing the one holding the selected part. */
function paneShown(spec) {
	const side = spec.sidebar ?? {};
	const items = value(side.items) ?? [];
	if (design.on && design.pane !== null && Object.hasOwn(spec.panes ?? {}, design.pane)) return design.pane;
	return value(side.selected) ?? items[0]?.id;
}

function split(spec) {
	const side = spec.sidebar ?? {};
	const items = Array.isArray(value(side.items)) ? value(side.items) : [];
	const selected = paneShown(spec);
	const bound = pointerOf(side.selected);
	const pane = Object.hasOwn(spec.panes ?? {}, String(selected)) ? spec.panes[selected] : null;
	const main = h("main", { class: "page-main", "data-scroll": "main" }, toolbar(spec.toolbar), pane ? part(pane, `/panes/${core.escapeSegment(selected)}`, scope()) : h("p", { class: "text muted" }, "Nothing here yet."));
	const el = h(
		"div",
		{ class: "page" },
		h(
			"nav",
			{ class: "side z-sidebar", "aria-label": "Sections", "data-scroll": "side" },
			side.search
				? h(
						"label",
						{ class: "side-search" },
						ico("search", 14),
						h("input", { type: "search", placeholder: "Search", "aria-label": "Search", "data-keep": "search", oninput: (e) => ((filter = e.target.value), draw()) }),
					)
				: null,
			items.map((item) =>
				h(
					"button",
					{
						class: "side-item",
						role: "tab",
						"aria-selected": String(item?.id === selected),
						"data-keep": `side/${item?.id}`,
						"data-pane": String(item?.id),
						onclick: () => {
							if (design.on) return (design.pane = String(item.id)), draw();
							if (bound) change([{ op: "add", path: `/data${bound}`, value: item.id }]);
						},
					},
					text(item?.label),
				),
			),
		),
		main,
	);
	const search = el.querySelector(".side-search input");
	if (search) search.value = filter;
	return el;
}

function toolbar(items) {
	const tools = Array.isArray(items) ? items : [];
	return h(
		"div",
		{ class: "toolbar" },
		h(
			"div",
			// the tools must stay within the last 130 px of the window's top strip, where they can be pressed: more than three sit closer
			{ class: `capsule ${tools.length > 2 ? "tight" : ""}`, role: "toolbar" },
			tools.map((item, i) =>
				h(
					"button",
					{
						"aria-label": text(item?.label ?? item?.icon ?? "Tool"),
						title: text(item?.label ?? ""),
						"data-keep": `tool/${i}`,
						onclick: () => {
							if (item.focus) root.querySelector(`[data-keep="${CSS.escape(String(item.focus))}"]`)?.focus();
							if (item.action) zimmo.action(String(item.action), item.input);
						},
					},
					ico(item?.icon ?? "plus", 15),
				),
			),
			designToggle("design-toggle"),
		),
	);
}

// ── parts ────────────────────────────────────────────────────────────────────

/** One part of the spec, drawn. `path` is where it sits in the spec; `sc` the scope its expressions read. */
function part(node, path, sc) {
	if (!node || typeof node !== "object" || Array.isArray(node)) return null;
	let made;
	if (!core.shown(node.when, sc)) {
		// while designing, a part that is not shown now can still be found and selected
		if (!design.on) return null;
		made = h("p", { class: "text muted design-hidden" }, `${String(node.type)}, not shown now`);
	} else {
		try {
			made = drawPart(node, path, sc);
		} catch (err) {
			made = h("p", { class: "text muted", role: "alert" }, `The part “${String(node.type)}” could not be drawn: ${err.message}`);
		}
	}
	if (path !== null)
		for (const el of [made].flat())
			if (el instanceof Element && !el.dataset.spec) {
				el.dataset.spec = path;
				el.dataset.type = String(node.type);
				if (design.on) el.title = String(node.type); // while designing, pointing at a part says what it is
			}
	return made;
}

const kids = (node, path, sc) => (Array.isArray(node.children) ? node.children : []).map((child, i) => part(child, path === null ? null : `${path}/children/${i}`, sc));
const gap = (v) => (["tight", "normal", "loose"].includes(v) ? `gap-${v}` : "");
const TONES = ["plain", "muted", "good", "warn", "bad", "accent", "info", "tinted"];
const tone = (v, fallback = "") => (TONES.includes(v) ? v : fallback);

function drawPart(node, path, sc) {
	switch (node.type) {
		case "Stack":
			return h("div", { class: `stack ${gap(node.gap)}` }, kids(node, path, sc));
		case "Row":
			return h("div", { class: `hrow wrap ${gap(node.gap)} ${["start", "end", "stretch"].includes(node.align) ? `align-${node.align}` : ""}` }, kids(node, path, sc));
		case "Grid":
			return h("div", { class: "grid", style: `--min:${Math.max(60, Math.min(600, Number(node.min) || 160))}px` }, kids(node, path, sc));
		case "Card":
			return h("section", { class: `card ${tone(node.tone)}` }, node.title ? h("h3", { class: "card-title" }, text(node.title, sc)) : null, node.text ? h("p", { class: "card-text" }, text(node.text, sc)) : null, kids(node, path, sc));
		case "Tabs":
			return tabs(node, path, sc);
		case "Tab":
			return h("div", { class: "stack" }, kids(node, path, sc));
		case "Accordion":
			return accordion(node, path, sc);
		case "Section":
			return h("section", { class: "stack" }, node.title ? h("h3", { class: "heading small" }, text(node.title, sc)) : null, kids(node, path, sc));
		case "Repeat":
			return repeat(node, path, sc);
		case "Heading":
			return h(node.size === "small" ? "h3" : node.size === "medium" ? "h2" : "h1", { class: `heading ${["small", "medium"].includes(node.size) ? node.size : ""}` }, text(node.text, sc));
		case "Text":
			return h("p", { class: `text ${tone(node.tone)}` }, text(node.text, sc));
		case "Rich":
			return h("div", { class: "rich" }, richLines(text(node.text, sc)));
		case "Byline":
			return h("div", { class: "byline" }, node.actor ? zimmo.avatar(String(value(node.actor, sc)), 16) : null, text(node.text, sc));
		case "Badge":
			return h("span", { class: `badge ${tone(node.tone)}` }, text(node.text, sc));
		case "Callout":
			return callout(node, sc);
		case "Empty":
			return h(
				"div",
				{ class: "empty" },
				ico(node.icon ?? "inbox", 26, 1.6),
				node.title ? h("strong", {}, text(node.title, sc)) : null,
				node.text ? h("span", {}, text(node.text, sc)) : null,
				node.label ? h("button", { class: "btn", onclick: () => zimmo.action(String(node.action ?? text(node.label, sc)), value(node.input, sc)) }, text(node.label, sc)) : null,
			);
		case "Checklist":
			return checklist(node, path, sc);
		case "List":
			return list(node, sc);
		case "Table":
			return table(node, path, sc);
		case "Buttons":
			return h("div", { class: "buttons" }, kids(node, path, sc));
		case "Button":
			return button(node, sc);
		case "Field":
			return field(node, sc);
		case "Progress": {
			const v = Number(value(node.value, sc) ?? 0) || 0;
			const max = Number(value(node.max, sc) ?? 100) || 1;
			return h(
				"div",
				{ class: "progress", role: "progressbar", "aria-valuenow": v, "aria-valuemax": max, "aria-label": text(node.label, sc) },
				h("div", { class: "hrow" }, h("span", {}, text(node.label, sc)), h("span", { class: "spacer" }), h("span", { class: "text muted" }, `${core.formatNumber(v)} of ${core.formatNumber(max)}`)),
				h("div", { class: "progress-bar" }, h("i", { style: `width:${Math.max(0, Math.min(100, (v / max) * 100))}%` })),
			);
		}
		case "Meter":
			return meter(node, sc);
		case "Stat":
			return stat(node, sc);
		case "Chart":
			return chart(node, sc);
		case "Countdown":
			return countdown(node, sc);
		case "Timer":
			return timer(node, sc);
		case "Picture":
			return picture(node, sc);
		case "Divider":
			return h("div", { class: "divider", role: "separator" });
		case "Spacer":
			return h("div", { class: "spacer" });
		case "Split":
		case "Glance":
			return h("p", { class: "text muted" }, `${node.type} is a whole page: it can only be the top part.`);
		default:
			return typeof node.type === "string" && node.type.includes("/") ? written(node, sc) : h("p", { class: "text muted" }, `Unknown part “${String(node.type)}”`);
	}
}

// ── parts someone wrote: loaded from their catalog the first time a spec names them ──

const loaded = new Map(); // full name → the part's function, or an error to show
function written(node, sc) {
	const name = node.type;
	const holder = h("div", { class: "written-part", "data-part": name });
	const show = (fn) => {
		try {
			const made = fn(node, { zimmo, value: (v) => value(v, sc), text: (t) => text(t, sc), part: (n) => part(n, null, sc), h: hWritten, data, at: (p) => at(p, sc) });
			holder.replaceChildren(made instanceof Node ? made : h("p", { class: "text muted" }, `The part “${name}” returned nothing to show`));
		} catch (err) {
			holder.replaceChildren(h("p", { class: "text muted", role: "alert" }, `The part “${name}” failed: ${err.message}`));
		}
	};
	if (loaded.has(name)) show(loaded.get(name));
	else
		import(`./../@part/${name}.js`).then(
			(module) => (loaded.set(name, module.default), show(module.default)),
			() => holder.replaceChildren(h("p", { class: "text muted", role: "alert" }, `There is no part “${name}”, or it is switched off`)),
		);
	return holder;
}

// ── text ─────────────────────────────────────────────────────────────────────

/** One line's tokens as nodes. A link is shown, never followed by itself: the frame goes nowhere. */
function tokensOf(tokens) {
	return tokens.map((t) => {
		if (t.t === "bold") return h("strong", {}, t.text);
		if (t.t === "italic") return h("em", {}, t.text);
		if (t.t === "code") return h("code", {}, t.text);
		if (t.t === "link") return h("a", { href: t.href, rel: "noopener noreferrer", title: t.href, onclick: (e) => (e.preventDefault(), openLink(e.currentTarget, t.href)) }, t.text);
		return document.createTextNode(t.text);
	});
}

function richLines(words) {
	const out = [];
	let bullets = null;
	for (const line of core.rich(words)) {
		if (line.kind === "bullet") {
			if (!bullets) out.push((bullets = h("ul", { class: "rich-list" })));
			bullets.append(h("li", {}, tokensOf(line.tokens)));
		} else {
			bullets = null;
			out.push(h("p", { class: "text" }, line.tokens.length ? tokensOf(line.tokens) : h("br")));
		}
	}
	return out;
}

/**
 * A link was pressed. A window's frame cannot open another site (it is sandboxed, and the shell
 * offers no call for it yet), so the page says where the link goes, lets the person copy it, and
 * raises "open-link" for whoever opened the window.
 */
function openLink(anchor, href) {
	zimmo.action("open-link", { url: href });
	const holder = anchor.closest("p, li, .callout") ?? anchor;
	root.querySelector(".link-note")?.remove();
	const address = h("span", { class: "link-address" }, href);
	const copy = h(
		"button",
		{
			class: "btn quiet",
			onclick: () => {
				const range = document.createRange();
				range.selectNodeContents(address);
				getSelection().removeAllRanges();
				getSelection().addRange(range);
				let ok = false;
				try {
					ok = document.execCommand("copy");
				} catch {}
				copy.textContent = ok ? "Copied" : "Selected: press Copy";
			},
		},
		"Copy the address",
	);
	holder.after(h("div", { class: "link-note", role: "status" }, ico("link", 13), h("span", { class: "link-words" }, "This link goes to ", address), copy, h("button", { class: "btn quiet", "aria-label": "Close", title: "Close", onclick: (e) => e.currentTarget.closest(".link-note").remove() }, ico("x", 12))));
}

function callout(node, sc) {
	const kind = ["good", "warn", "bad"].includes(node.tone) ? node.tone : "info";
	const icon = node.icon ?? { info: "info", good: "circle-check", warn: "triangle-alert", bad: "octagon-x" }[kind];
	return h("div", { class: `callout ${kind}`, role: "note" }, ico(icon, 16), h("div", { class: "callout-body" }, node.title ? h("strong", {}, text(node.title, sc)) : null, node.text ? richLines(text(node.text, sc)) : null));
}

// ── layout parts with a little state of their own ────────────────────────────

function tabs(node, path, sc) {
	const all = (Array.isArray(node.children) ? node.children : []).map((child, i) => ({ child, i, id: String(child?.id ?? i) })).filter((t) => design.on || core.shown(t.child?.when, sc));
	const bound = pointerOf(node.selected, sc);
	const key = `tab${path}`;
	const wanted = bound !== null ? String(at(bound) ?? "") : local.get(key);
	const shown = all.find((t) => t.id === wanted) ?? all[0];
	const pick = (t) => {
		if (bound !== null) return change([{ op: "add", path: `/data${bound}`, value: t.child?.id ?? t.i }]);
		local.set(key, t.id);
		wantFocus = `${key}/${t.id}`;
		draw();
	};
	return h(
		"div",
		{ class: "tabs" },
		h(
			"div",
			{ class: "tablist", role: "tablist" },
			all.map((t, n) =>
				h(
					"button",
					{
						role: "tab",
						"aria-selected": String(t === shown),
						tabindex: t === shown ? "0" : "-1",
						"data-keep": `${key}/${t.id}`,
						onclick: () => pick(t),
						onkeydown: (e) => {
							const to = e.key === "ArrowRight" ? all[n + 1] : e.key === "ArrowLeft" ? all[n - 1] : e.key === "Home" ? all[0] : e.key === "End" ? all.at(-1) : null;
							if (to) e.preventDefault(), (wantFocus = `${key}/${to.id}`), pick(to);
						},
					},
					text(t.child?.label ?? `Tab ${t.i + 1}`, sc),
				),
			),
		),
		shown ? h("div", { class: "tabpanel", role: "tabpanel" }, part(shown.child, path === null ? null : `${path}/children/${shown.i}`, sc)) : null,
	);
}

function accordion(node, path, sc) {
	const all = Array.isArray(node.children) ? node.children : [];
	const key = (i) => `open${path}/${i}`;
	const isOpen = (child, i) => design.on || (local.get(key(i)) ?? !!child?.open);
	return h(
		"div",
		{ class: "accordion" },
		all.map((child, i) => {
			if (!design.on && !core.shown(child?.when, sc)) return null;
			const open = isOpen(child, i);
			const body = open ? h("div", { class: "accordion-body" }, kids(child ?? {}, path === null ? null : `${path}/children/${i}`, sc)) : null;
			const head = h(
				"button",
				{
					class: "accordion-head",
					"aria-expanded": String(open),
					"data-keep": key(i),
					onclick: () => {
						if (node.single && !open) all.forEach((c, n) => local.set(key(n), false));
						local.set(key(i), !open);
						draw();
					},
				},
				ico(open ? "chevron-down" : "chevron-right", 14),
				h("span", {}, text(child?.title ?? `Section ${i + 1}`, sc)),
			);
			const el = h("section", { class: `accordion-item ${open ? "open" : ""}` }, head, body);
			if (path !== null) (el.dataset.spec = `${path}/children/${i}`), (el.dataset.type = String(child?.type ?? "Section"));
			return el;
		}),
	);
}

function repeat(node, path, sc) {
	const pointer = pointerOf(node.items, sc);
	const items = value(node.items, sc);
	const all = (Array.isArray(items) ? items : []).map((item, index) => ({ item, index }));
	const within = (r) => ({ ...sc, item: r.item, index: r.index, base: pointer !== null ? `${pointer}/${r.index}` : undefined });
	let rows = all.filter((r) => core.matchesText(r.item, filter) && (node.where === undefined || core.shown(node.where, within(r))));
	if (Number(node.limit) > 0) rows = rows.slice(0, Number(node.limit));
	if (!rows.length) return node.empty ? part(node.empty, path === null ? null : `${path}/empty`, sc) : design.on ? h("p", { class: "text muted" }, "Repeat: the list is empty") : null;
	// each item is the same part of the spec, drawn in its own scope
	return rows.map((r) => part(node.item, path === null ? null : `${path}/item`, within(r)));
}

// ── lists ────────────────────────────────────────────────────────────────────

const matches = (item) => !filter || (item !== null && typeof item === "object" ? `${item?.label ?? ""} ${item?.note ?? ""}` : String(item ?? "")).toLowerCase().includes(filter.toLowerCase());
const labelOf = (item) => String((item !== null && typeof item === "object" ? item.label : item) ?? "");
const rowText = (item) => h("div", { class: "row-text" }, h("span", { class: "row-label" }, labelOf(item)), item?.note ? h("span", { class: "row-note" }, String(item.note)) : null);

function list(node, sc) {
	const pointer = pointerOf(node.items, sc);
	const items = value(node.items, sc);
	return h(
		node.ordered ? "ol" : "ul",
		{ class: `rows ${node.ordered ? "ordered" : ""}` },
		// an item's path is its place in the data, whatever the search leaves showing
		(Array.isArray(items) ? items : []).map((item, i) => (matches(item) ? h("li", { class: "row-item", "data-path": pointer !== null ? `/data${pointer}/${i}` : undefined }, rowText(item)) : null)),
	);
}

function checklist(node, path, sc) {
	const pointer = pointerOf(node.items, sc);
	const items = Array.isArray(value(node.items, sc)) ? value(node.items, sc) : [];
	// by hand where the spec allows it: said outright, or (unsaid) wherever items can be added
	const editable = pointer !== null && (node.editable ?? !!node.addable);
	const where = (i) => `/data${pointer}/${i}`;
	const toggle = (i, done) => ((ticked = done ? where(i) : null), change([{ op: items[i] !== null && typeof items[i] === "object" && "done" in items[i] ? "replace" : "add", path: `${where(i)}/done`, value: done }]));
	const add = (input) => {
		const label = input.value.trim();
		if (!label) return;
		input.value = "";
		// a list the data does not hold yet starts with this item
		change([Array.isArray(at(pointer)) ? { op: "add", path: `/data${pointer}/-`, value: { label, done: false } } : { op: "add", path: `/data${pointer}`, value: [{ label, done: false }] }]);
	};
	const rename = (i, input, give) => {
		if (renaming !== where(i) || drawing) return;
		renaming = null;
		const label = input.value.trim();
		wantFocus = `label${pointer}/${i}`;
		if (!give || !label || label === labelOf(items[i])) return draw();
		change([items[i] !== null && typeof items[i] === "object" ? { op: "add", path: `${where(i)}/label`, value: label } : { op: "replace", path: where(i), value: label }]);
	};
	const remove = (i) => {
		wantFocus = items.length > 1 ? `label${pointer}/${Math.min(i, items.length - 2)}` : "add";
		change([{ op: "remove", path: where(i) }]);
	};
	const move = (i, to) => {
		const ops = core.moveOps(`/data${pointer}`, items, i, to);
		if (!ops.length) return;
		wantFocus = `label${pointer}/${ops[1].path.split("/").pop()}`;
		change(ops);
	};
	const keys = (e, i) => {
		if (e.target.tagName === "INPUT") return;
		if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) return e.preventDefault(), move(i, i + (e.key === "ArrowUp" ? -1 : 1));
		if (!e.target.classList.contains("row-label")) return;
		if (e.key === "Enter" || e.key === "F2") return e.preventDefault(), (renaming = where(i)), (wantFocus = `rename${pointer}/${i}`), draw();
		if (e.key === "Delete" || e.key === "Backspace") return e.preventDefault(), remove(i);
	};
	const row = (item, i) => {
		const label = labelOf(item);
		const words =
			renaming === where(i)
				? h("div", { class: "row-text" }, h("input", { class: "row-rename", "aria-label": `New words for ${label}`, "data-keep": `rename${pointer}/${i}`, onkeydown: (e) => (e.key === "Enter" ? (e.preventDefault(), rename(i, e.target, true)) : e.key === "Escape" ? (e.preventDefault(), e.stopPropagation(), rename(i, e.target, false)) : null), onblur: (e) => rename(i, e.target, true) }))
				: rowText(item);
		const input = words.querySelector("input");
		if (input) input.value = label;
		const shownLabel = words.querySelector(".row-label");
		if (editable && shownLabel) {
			shownLabel.tabIndex = 0;
			shownLabel.dataset.keep = `label${pointer}/${i}`;
			shownLabel.title = "Double click to rename";
			shownLabel.addEventListener("dblclick", () => ((renaming = where(i)), (wantFocus = `rename${pointer}/${i}`), draw()));
		}
		return h(
			"li",
			{ class: `row-item ${item?.done ? "done" : ""} ${editable ? "editable" : ""}`, "data-path": where(i), "data-index": i, onkeydown: editable ? (e) => keys(e, i) : undefined },
			editable ? h("button", { class: "row-grip", tabindex: "-1", "aria-label": `Move ${label}`, title: "Drag to reorder. Alt with the up and down arrows moves it too.", onpointerdown: (e) => dragRow(e, pointer, items, i) }, ico("grip-vertical", 14)) : null,
			h("button", { class: `check ${ticked === where(i) ? "pop" : ""}`, role: "checkbox", "aria-checked": String(!!item?.done), "aria-label": label, "data-keep": `check${pointer}/${i}`, onclick: () => toggle(i, !item?.done) }, ico("check", 12, 3)),
			words,
			editable ? h("button", { class: "row-remove", "aria-label": `Remove ${label}`, title: "Remove", "data-keep": `remove${pointer}/${i}`, onclick: () => remove(i) }, ico("x", 13)) : null,
		);
	};
	return h(
		"div",
		{ class: "checklist" },
		h("ul", { class: "rows", role: "list" }, items.map((item, i) => (matches(item) ? row(item, i) : null))),
		node.addable && pointer !== null
			? h(
					"div",
					{ class: "row-add" },
					h("span", { class: "check", "aria-hidden": "true" }),
					h("input", { placeholder: "Add an item", "aria-label": "Add an item", "data-keep": "add", onkeydown: (e) => e.key === "Enter" && add(e.target) }),
				)
			: null,
	);
}

/** A row in the hand: it follows the pointer, a line shows where it would land, and letting go moves it in the data. */
function dragRow(e, pointer, items, from) {
	if (e.button !== 0) return;
	e.preventDefault();
	const grip = e.currentTarget;
	const li = grip.closest("li");
	const ul = li.parentElement;
	const others = [...ul.children].filter((el) => el !== li);
	grip.setPointerCapture(e.pointerId);
	dragging = true;
	li.classList.add("dragging");
	const startY = e.clientY;
	let before = null; // how many of the other rows the dragged one would come after
	const place = (y) => others.filter((el) => el.getBoundingClientRect().top + el.offsetHeight / 2 < y).length;
	const moved = (ev) => {
		if (ev.buttons === 0) return end(); // the button was let go somewhere this page could not see
		li.style.transform = `translateY(${ev.clientY - startY}px)`;
		before = place(ev.clientY);
		for (const el of others) el.classList.remove("drop-above", "drop-below");
		if (others[before]) others[before].classList.add("drop-above");
		else others.at(-1)?.classList.add("drop-below");
	};
	const end = () => {
		if (!dragging) return;
		for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) grip.removeEventListener(type, end);
		grip.removeEventListener("pointermove", moved);
		removeEventListener("blur", end);
		dragging = false;
		// where the row lands in the whole list, counted as the list will read without it
		const without = (d) => (d > from ? d - 1 : d);
		const to = before === null || !others.length ? from : others[before] ? without(Number(others[before].dataset.index)) : without(Number(others.at(-1).dataset.index)) + 1;
		const ops = core.moveOps(`/data${pointer}`, items, from, to);
		drawWaits = false;
		if (ops.length) (wantFocus = `label${pointer}/${to}`), change(ops);
		else draw();
	};
	grip.addEventListener("pointermove", moved);
	// however the drag ends, the page is let go of: a row left "in the hand" would hold every later draw back
	for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) grip.addEventListener(type, end);
	addEventListener("blur", end);
}

// ── tables ───────────────────────────────────────────────────────────────────

const KINDS = ["text", "number", "date", "check", "select"];

function table(node, path, sc) {
	const pointer = pointerOf(node.rows, sc);
	const rows = Array.isArray(value(node.rows, sc)) ? value(node.rows, sc) : [];
	const given = Array.isArray(node.columns) && node.columns.length ? node.columns : Object.keys(rows.find((r) => r && typeof r === "object") ?? {});
	const columns = given.map((c) => (c !== null && typeof c === "object" ? c : { key: String(c) })).filter((c) => c.key !== undefined).map((c) => ({ ...c, key: String(c.key), kind: KINDS.includes(c.kind) ? c.kind : "text" }));
	const hand = pointer !== null && !!node.editable;
	const addable = pointer !== null && (node.addable ?? !!node.editable);
	const removable = pointer !== null && (node.removable ?? !!node.editable);
	const sortKey = `sort${path}`;
	const sort = local.get(sortKey) ?? (node.sort && typeof node.sort === "object" ? node.sort : null);
	const sortCol = sort && columns.find((c) => c.key === sort.key);
	const order = core.sortRows(rows, sortCol?.key, sort?.dir, sortCol?.kind).filter((i) => core.matchesText(rows[i], filter));
	const where = (i, key) => `/data${pointer}/${i}/${core.escapeSegment(key)}`;
	const set = (i, key, v) => {
		// read now, not when the table was drawn: the same words are given on change and again on leaving
		const row = at(`${pointer}/${i}`);
		if (drawing || row === null || typeof row !== "object") return;
		if (core.show(row[key]) === core.show(v) && typeof row[key] === typeof v) return;
		change([{ op: "add", path: where(i, key), value: v }]);
	};
	const optionsOf = (c) => (Array.isArray(c.options) ? c.options : []).map((o) => (o !== null && typeof o === "object" ? { value: o.value, label: String(o.label ?? o.value) } : { value: o, label: String(o) }));
	const shownAs = (c, v) => (c.kind === "check" ? (v ? "Yes" : "") : c.kind === "date" && !c.format ? core.formatDate(v, "medium") : c.kind === "select" ? (optionsOf(c).find((o) => core.show(o.value) === core.show(v))?.label ?? core.show(v)) : core.formatAs(v, c.format ?? (c.kind === "number" ? "number" : undefined), c));
	const cell = (c, row, i) => {
		const v = row !== null && typeof row === "object" ? row[c.key] : undefined;
		const align = ["left", "right", "center"].includes(c.align) ? c.align : c.kind === "number" ? "right" : "left";
		if (!hand || c.editable === false || row === null || typeof row !== "object") return h("td", { class: `align-${align}` }, shownAs(c, v));
		const keep = `cell${pointer}/${i}/${c.key}`;
		const name = `${c.label ?? c.key}, row ${i + 1}`;
		let control;
		if (c.kind === "check") control = h("input", { type: "checkbox", "aria-label": name, "data-keep": keep, onchange: (e) => set(i, c.key, e.target.checked) });
		else if (c.kind === "select") {
			const options = optionsOf(c);
			control = h("select", { "aria-label": name, "data-keep": keep, onchange: (e) => set(i, c.key, options[Number(e.target.value)]?.value ?? "") }, !options.some((o) => core.show(o.value) === core.show(v)) ? h("option", { value: "-1" }, core.show(v)) : null, options.map((o, n) => h("option", { value: String(n) }, o.label)));
			control.value = String(options.findIndex((o) => core.show(o.value) === core.show(v)));
		} else {
			const give = (e) => {
				const typed = e.target.value;
				if (typed === core.show(at(`${pointer}/${i}`)?.[c.key])) return;
				set(i, c.key, c.kind === "number" ? (typed === "" ? null : Number(typed)) : typed);
			};
			control = h("input", { type: c.kind === "number" ? "number" : c.kind === "date" ? "date" : "text", "aria-label": name, "data-keep": keep, onchange: give, onblur: give, onkeydown: (e) => e.key === "Enter" && e.target.blur() });
		}
		if (c.kind === "check") control.checked = !!v;
		else if (c.kind !== "select") control.value = core.show(v);
		return h("td", { class: `align-${align} editing` }, control);
	};
	const turn = (c) => {
		const now = sort?.key === c.key ? sort.dir : null;
		if (now === "desc") local.delete(sortKey), node.sort && local.set(sortKey, { key: null });
		else local.set(sortKey, { key: c.key, dir: now === "asc" ? "desc" : "asc" });
		draw();
	};
	const totals = columns.some((c) => ["sum", "avg", "count"].includes(c.total));
	const total = (c) => {
		const values = rows.map((r) => Number(r?.[c.key])).filter((n) => Number.isFinite(n));
		const n = c.total === "sum" ? values.reduce((t, v) => t + v, 0) : c.total === "avg" ? (values.length ? values.reduce((t, v) => t + v, 0) / values.length : 0) : c.total === "count" ? rows.length : null;
		return n === null ? "" : core.formatAs(n, c.total === "count" ? "number" : (c.format ?? "number"), c);
	};
	const addRow = () => {
		wantFocus = columns.length ? `cell${pointer}/${rows.length}/${columns[0].key}` : null;
		local.delete(sortKey); // a new row shows where it is in the data, not where a sort would hide it
		const row = Object.fromEntries(columns.map((c) => [c.key, c.default ?? (c.kind === "number" ? 0 : c.kind === "check" ? false : "")]));
		change([Array.isArray(at(pointer)) ? { op: "add", path: `/data${pointer}/-`, value: row } : { op: "add", path: `/data${pointer}`, value: [row] }]);
	};
	return h(
		"div",
		{ class: "table" },
		h(
			"div",
			{ class: "table-scroll" },
			h(
				"table",
				{},
				h(
					"thead",
					{},
					h(
						"tr",
						{},
						columns.map((c) => {
							const dir = sort?.key === c.key ? sort.dir : null;
							const label = text(c.label ?? c.key, sc);
							const align = ["left", "right", "center"].includes(c.align) ? c.align : c.kind === "number" ? "right" : "left";
							return h(
								"th",
								{ scope: "col", class: `align-${align}`, "aria-sort": dir === "asc" ? "ascending" : dir === "desc" ? "descending" : undefined },
								node.sortable !== false && c.sortable !== false ? h("button", { class: "th-sort", "data-keep": `sort${path}/${c.key}`, title: "Sort by this column", onclick: () => turn(c) }, h("span", {}, label), dir ? ico(dir === "asc" ? "chevron-up" : "chevron-down", 12) : null) : label,
							);
						}),
						removable ? h("th", { class: "th-tools" }, h("span", { class: "sr-only" }, "Remove")) : null,
					),
				),
				h(
					"tbody",
					{},
					order.map((i) =>
						h(
							"tr",
							{ "data-path": pointer !== null ? `/data${pointer}/${i}` : undefined },
							columns.map((c) => cell(c, rows[i], i)),
							removable ? h("td", { class: "td-tools" }, h("button", { class: "row-remove", "aria-label": `Remove row ${i + 1}`, title: "Remove this row", "data-keep": `removerow${pointer}/${i}`, onclick: () => change([{ op: "remove", path: `/data${pointer}/${i}` }]) }, ico("x", 13))) : null,
						),
					),
				),
				totals && rows.length ? h("tfoot", {}, h("tr", {}, columns.map((c) => h("td", { class: `align-${["left", "right", "center"].includes(c.align) ? c.align : c.kind === "number" ? "right" : "left"}` }, total(c))), removable ? h("td", {}) : null)) : null,
			),
		),
		!order.length ? h("p", { class: "text muted table-empty" }, rows.length ? "No row holds those words." : text(node.empty ?? "No rows yet.", sc)) : null,
		addable ? h("button", { class: "btn quiet table-add", "data-keep": `addrow${pointer}`, onclick: addRow }, ico("plus", 13), "Add a row") : null,
	);
}

// ── controls ─────────────────────────────────────────────────────────────────

function button(node, sc) {
	const kind = ["primary", "danger", "quiet"].includes(node.kind ?? node.style) ? (node.kind ?? node.style) : "";
	const label = text(node.label, sc);
	const press = () => {
		const sets = Array.isArray(node.set) ? node.set.map((s) => [s?.pointer, s?.value]) : node.set && typeof node.set === "object" ? Object.entries(node.set) : [];
		const ops = sets.filter(([p]) => typeof p === "string" && (p.startsWith("/") || p.startsWith("."))).map(([p, v]) => ({ op: "add", path: `/data${core.fullPointer(p, sc)}`, value: value(v, sc) ?? null }));
		if (ops.length) change(ops);
		if (node.action || !ops.length) zimmo.action(String(node.action ?? label), value(node.input, sc));
	};
	return h("button", { class: `btn ${kind}`, "aria-label": label || (node.icon ? String(node.icon) : undefined), onclick: press }, node.icon ? ico(node.icon, 14) : null, label);
}

const COLOR = /^#[0-9a-f]{6}$/i;

function field(node, sc) {
	const pointer = core.fullPointer(node.bind ?? pointerOf(node.value, sc) ?? "", sc);
	const label = text(node.label, sc);
	// a field with no bind has nowhere to keep a value: it shows, and says so when used
	const now = pointer ? at(pointer) : undefined;
	const keep = `field${pointer || `:${label}`}`;
	const unbound = () => say("This field has no bind, so there is nowhere to keep what is entered.");
	const set = (v) => (pointer ? change([{ op: "add", path: `/data${pointer}`, value: v }]) : unbound());
	const help = node.help ? h("span", { class: "field-help" }, text(node.help, sc)) : null;
	const options = (Array.isArray(node.options) ? node.options : []).map((o) => (o !== null && typeof o === "object" ? { value: o.value, label: String(o.label ?? o.value) } : { value: o, label: String(o) }));
	const limit = (n) => Math.max(Number.isFinite(Number(node.min)) && node.min !== undefined && node.min !== null ? Number(node.min) : -Infinity, Math.min(Number.isFinite(Number(node.max)) && node.max !== undefined && node.max !== null ? Number(node.max) : Infinity, n));
	const numeric = { min: node.min === undefined ? undefined : Number(node.min), max: node.max === undefined ? undefined : Number(node.max), step: node.step === undefined ? undefined : Number(node.step) };
	switch (node.kind) {
		case "toggle":
			return h("div", { class: "field inline" }, h("span", { class: "field-words" }, h("span", { class: "field-label" }, label), help), h("button", { class: "switch", role: "switch", "aria-checked": String(!!now), "aria-label": label, "data-keep": keep, onclick: () => set(!now) }));
		case "select": {
			const control = h("select", { "aria-label": label, "data-keep": keep, onchange: (e) => set(options[Number(e.target.value)]?.value ?? "") }, !options.some((o) => core.show(o.value) === core.show(now)) ? h("option", { value: "-1" }, node.placeholder ? text(node.placeholder, sc) : "Choose") : null, options.map((o, i) => h("option", { value: String(i) }, o.label)));
			control.value = String(options.findIndex((o) => core.show(o.value) === core.show(now)));
			return h("label", { class: "field" }, label, control, help);
		}
		case "radio":
			return h(
				"div",
				{ class: "field", role: "radiogroup", "aria-label": label },
				h("span", { class: "field-label" }, label),
				h(
					"div",
					{ class: "radios" },
					options.map((o, i) => {
						const input = h("input", { type: "radio", name: keep, "data-keep": `${keep}/${i}`, onchange: () => set(o.value) });
						input.checked = core.show(o.value) === core.show(now);
						return h("label", { class: "radio" }, input, o.label);
					}),
				),
				help,
			);
		case "slider": {
			const v = Number(now ?? node.min ?? 0) || 0;
			const out = h("output", { class: "field-value" }, core.formatNumber(v));
			const control = h("input", { type: "range", ...numeric, "aria-label": label, "data-keep": keep, oninput: (e) => (out.textContent = core.formatNumber(Number(e.target.value))), onchange: (e) => Number(e.target.value) !== Number(at(pointer)) && set(Number(e.target.value)) });
			control.value = String(v);
			return h("label", { class: "field" }, h("span", { class: "field-row" }, label, out), control, help);
		}
		case "stepper": {
			const v = Number(now ?? 0) || 0;
			const step = Number(node.step) || 1;
			const to = (n) => limit(Math.round(n * 1e6) / 1e6);
			const give = (e) => e.target.value !== "" && Number(e.target.value) !== Number(at(pointer)) && set(limit(Number(e.target.value)));
			const control = h("input", { type: "number", ...numeric, "aria-label": label, "data-keep": keep, onchange: give, onblur: give });
			control.value = String(v);
			return h(
				"div",
				{ class: "field inline" },
				h("span", { class: "field-words" }, h("span", { class: "field-label" }, label), help),
				h("span", { class: "stepper" }, h("button", { "aria-label": `Less ${label}`, title: "Less", "data-keep": `${keep}/less`, disabled: to(v - step) === v, onclick: () => set(to(v - step)) }, ico("minus", 13)), control, h("button", { "aria-label": `More ${label}`, title: "More", "data-keep": `${keep}/more`, disabled: to(v + step) === v, onclick: () => set(to(v + step)) }, ico("plus", 13))),
			);
		}
		case "color": {
			const v = COLOR.test(String(now ?? "")) ? String(now) : "#007aff";
			const control = h("input", { type: "color", "aria-label": label, "data-keep": keep, onchange: (e) => e.target.value !== at(pointer) && set(e.target.value) });
			control.value = v;
			const swatches = options.filter((o) => COLOR.test(String(o.value)));
			return h(
				"div",
				{ class: "field" },
				h("span", { class: "field-label" }, label),
				h(
					"span",
					{ class: "colors" },
					swatches.map((o, i) => h("button", { class: "swatch", style: `background:${o.value}`, "aria-label": o.label, title: o.label, "aria-pressed": String(String(now).toLowerCase() === String(o.value).toLowerCase()), "data-keep": `${keep}/${i}`, onclick: () => set(o.value) })),
					control,
					h("span", { class: "field-value" }, COLOR.test(String(now ?? "")) ? String(now) : "None"),
				),
				help,
			);
		}
		default: {
			const commit = (e) => {
				const typed = e.target.value;
				if (drawing || typed === String(now ?? "") && !pointer) return;
				if (!pointer) return unbound();
				if (typed === String(at(pointer) ?? "")) return; // as it was: looking at a field changes nothing
				zimmo.change([{ op: "add", path: `/data${pointer}`, value: node.kind === "number" ? (typed === "" ? null : Number(typed)) : typed }]).catch((err) => (say(err?.message ?? "That could not be changed"), draw()));
			};
			// given on change and again on leaving: a redraw mid-typing carries the words into a new control, which has no change of its own to tell
			const props = { "aria-label": label, placeholder: node.placeholder ? text(node.placeholder, sc) : undefined, "data-keep": keep, onchange: commit, onblur: commit };
			const control = node.kind === "long" ? h("textarea", { ...props, rows: 3 }) : h("input", { ...props, ...(node.kind === "number" ? numeric : {}), type: node.kind === "number" ? "number" : node.kind === "date" ? "date" : node.kind === "time" ? "time" : "text" });
			control.value = now ?? "";
			return h("label", { class: "field" }, label, control, help);
		}
	}
}

// ── numbers ──────────────────────────────────────────────────────────────────

function meter(node, sc) {
	const n = (v, d) => {
		const x = Number(value(v, sc) ?? d);
		return Number.isFinite(x) ? x : d;
	};
	const [min, max, v] = [n(node.min, 0), n(node.max, 100), n(node.value, 0)];
	const span = max - min || 1;
	const level = node.high !== undefined && v > n(node.high, max) ? "bad" : node.low !== undefined && v < n(node.low, min) ? "warn" : "ok";
	const unit = node.unit ? text(node.unit, sc) : "";
	const label = text(node.label, sc);
	return h(
		"div",
		{ class: `meter ${level}`, role: "meter", "aria-valuenow": v, "aria-valuemin": min, "aria-valuemax": max, "aria-label": label },
		h("div", { class: "hrow" }, h("span", {}, label), h("span", { class: "spacer" }), h("span", { class: "meter-value" }, `${core.formatNumber(v)}${unit && unit.length <= 2 ? unit : unit ? ` ${unit}` : ""}`)),
		h("div", { class: "meter-bar" }, h("i", { style: `width:${Math.max(0, Math.min(100, ((v - min) / span) * 100))}%` })),
	);
}

function stat(node, sc) {
	const raw = value(node.value, sc);
	const shown = typeof raw === "string" ? text(raw, sc) : core.formatAs(raw, ["number", "money", "percent"].includes(node.format) ? node.format : "number", node);
	return h("div", { class: "stat" }, h("span", { class: "stat-label" }, text(node.label, sc)), h("span", { class: "stat-value" }, shown), node.note ? h("span", { class: `stat-note ${tone(node.tone)}` }, text(node.note, sc)) : null);
}

function chart(node, sc) {
	const kind = ["line", "ring"].includes(node.kind) ? node.kind : "bars";
	const title = node.title ? text(node.title, sc) : "";
	const unit = node.unit ? text(node.unit, sc) : "";
	const H = Math.max(60, Math.min(400, Number(node.height) || 120));
	const figure = (drawing, words) => h("figure", { class: `chart ${kind}` }, title ? h("figcaption", {}, title) : null, drawing, words ?? null);
	if (kind === "ring") {
		const max = Number(value(node.max, sc) ?? 100) || 100;
		const v = Number(value(node.value, sc) ?? 0) || 0;
		const share = Math.max(0, Math.min(1, v / max));
		const r = 34;
		const around = 2 * Math.PI * r;
		const drawing = svg(
			"svg",
			{ class: "chart-svg", width: 88, height: 88, viewBox: "0 0 88 88", role: "img", "aria-label": `${title || "Ring"}: ${core.formatNumber(v)} of ${core.formatNumber(max)}` },
			svg("circle", { class: "chart-track", cx: 44, cy: 44, r, fill: "none", "stroke-width": 8 }),
			svg("circle", { class: "chart-arc", cx: 44, cy: 44, r, fill: "none", "stroke-width": 8, "stroke-linecap": "round", "stroke-dasharray": `${share * around} ${around}`, transform: "rotate(-90 44 44)" }),
			svg("text", { class: "chart-center", x: 44, y: 49, "text-anchor": "middle" }, core.formatPercent(share)),
		);
		return figure(drawing, h("span", { class: "chart-words" }, `${core.formatNumber(v)} of ${core.formatNumber(max)}${unit ? ` ${unit}` : ""}`));
	}
	const points = core.chartPoints(value(node.data, sc), String(node.valueKey ?? "value"), String(node.labelKey ?? "label")).slice(0, 60);
	if (!points.length) return figure(h("p", { class: "text muted" }, "Nothing to draw yet."));
	const top = Number(value(node.max, sc)) > 0 ? Number(value(node.max, sc)) : core.niceMax(points.map((p) => p.value));
	const slot = 46;
	const W = Math.max(260, points.length * slot);
	const [padTop, padFoot] = [16, 20];
	const plot = H - padTop - padFoot;
	const y = (v) => padTop + plot - (Math.max(0, Math.min(top, v)) / top) * plot;
	const step = W / points.length;
	const short = (s) => (s.length > 7 ? s.slice(0, 6) + "…" : s);
	const said = `${title || (kind === "line" ? "Line" : "Bars")}: ${points.map((p) => `${p.label} ${core.formatNumber(p.value)}`).join(", ")}`;
	const labels = points.map((p, i) => (points.length <= 14 || i % Math.ceil(points.length / 12) === 0 ? svg("text", { class: "chart-label", x: step * i + step / 2, y: H - 5, "text-anchor": "middle" }, short(p.label)) : null));
	const base = svg("line", { class: "chart-base", x1: 0, x2: W, y1: padTop + plot + 0.5, y2: padTop + plot + 0.5 });
	const marks =
		kind === "line"
			? [
					svg("polygon", { class: "chart-area", points: `${step / 2},${padTop + plot} ${points.map((p, i) => `${step * i + step / 2},${y(p.value)}`).join(" ")} ${step * (points.length - 1) + step / 2},${padTop + plot}` }),
					svg("polyline", { class: "chart-line", fill: "none", points: points.map((p, i) => `${step * i + step / 2},${y(p.value)}`).join(" ") }),
					points.map((p, i) => svg("circle", { class: "chart-dot", cx: step * i + step / 2, cy: y(p.value), r: 3 }, svg("title", {}, `${p.label}: ${core.formatNumber(p.value)}${unit ? ` ${unit}` : ""}`))),
				]
			: points.map((p, i) => {
					const bw = Math.min(28, step * 0.62);
					return [
						svg("rect", { class: "chart-bar", x: step * i + (step - bw) / 2, y: y(p.value), width: bw, height: Math.max(1, padTop + plot - y(p.value)), rx: 3 }, svg("title", {}, `${p.label}: ${core.formatNumber(p.value)}${unit ? ` ${unit}` : ""}`)),
						points.length <= 14 ? svg("text", { class: "chart-value", x: step * i + step / 2, y: y(p.value) - 4, "text-anchor": "middle" }, core.formatNumber(p.value)) : null,
					];
				});
	return figure(svg("svg", { class: "chart-svg", viewBox: `0 0 ${W} ${H}`, style: `max-width:${Math.round(W * 1.25)}px`, role: "img", "aria-label": said }, base, marks, labels));
}

function countdown(node, sc) {
	const to = value(node.to, sc);
	return h("div", { class: "countdown" }, node.label ? h("span", { class: "stat-label" }, text(node.label, sc)) : null, h("span", { class: "stat-value live", "data-countdown": core.show(to), "data-done": text(node.done ?? "Now", sc), role: "timer" }, h("span", { class: "live-text", "aria-hidden": "true" })));
}

function timer(node, sc) {
	const pointer = core.fullPointer(node.bind ?? pointerOf(node.value, sc) ?? "", sc);
	const now = pointer ? at(pointer) : null;
	const t = now !== null && typeof now === "object" ? now : {};
	const running = !!t.running;
	const label = node.label ? text(node.label, sc) : "Timer";
	const set = (state) => (pointer ? change([{ op: "add", path: `/data${pointer}`, value: state }]) : say("This timer has no bind, so there is nowhere to keep its time."));
	const face = h("span", { class: "stat-value live", role: "timer", "data-timer": JSON.stringify({ running, since: Number(t.since) || 0, elapsed: Number(t.elapsed) || 0 }) }, h("span", { class: "live-text", "aria-hidden": "true" }));
	return h(
		"div",
		{ class: `timer ${running ? "running" : ""}`, "data-path": `/data${pointer}` },
		h("div", { class: "timer-face" }, node.label ? h("span", { class: "stat-label" }, label) : null, face),
		h(
			"div",
			{ class: "buttons" },
			h("button", { class: `btn ${running ? "" : "primary"}`, "data-keep": `timer${pointer}/go`, onclick: () => set(running ? { running: false, since: null, elapsed: core.timerElapsed(t) } : { running: true, since: Date.now(), elapsed: core.timerElapsed(t) }) }, ico(running ? "pause" : "play", 13), running ? "Pause" : "Start"),
			h("button", { class: "btn", "data-keep": `timer${pointer}/reset`, disabled: !running && !core.timerElapsed(t), onclick: () => set({ running: false, since: null, elapsed: 0 }) }, ico("rotate-ccw", 13), "Reset"),
		),
	);
}

/**
 * Countdowns and timers say the time again; nothing else on the page is touched. The time is shown
 * from an attribute (page.css), with the words as they stood at the last draw kept in the page for
 * whoever reads its text: a change of text every second would have the bridge report the window to
 * the Core every second too.
 */
function tick() {
	if (!root) return;
	const now = Date.now();
	const say = (el, words) => {
		const inner = el.querySelector(".live-text");
		if (inner && inner.textContent === "") inner.textContent = words;
		if (el.dataset.show !== words) el.dataset.show = words;
	};
	for (const el of root.querySelectorAll("[data-countdown]")) {
		const left = core.countdownText(el.dataset.countdown, now);
		say(el, left === "" ? "No date yet" : (left ?? el.dataset.done));
	}
	for (const el of root.querySelectorAll("[data-timer]")) {
		let t = {};
		try {
			t = JSON.parse(el.dataset.timer);
		} catch {}
		say(el, core.clockText(core.timerElapsed(t, now)));
	}
}

// ── pictures ─────────────────────────────────────────────────────────────────

function picture(node, sc) {
	const src = text(node.src, sc);
	const safe = core.safePicture(src);
	const alt = text(node.alt ?? "", sc);
	const height = Number(node.height) > 0 ? Math.min(2000, Number(node.height)) : null;
	const caption = node.caption ? h("figcaption", {}, text(node.caption, sc)) : null;
	const missing = (why) => h("div", { class: "picture-missing", role: "img", "aria-label": alt || "A picture that cannot be shown", style: height ? `height:${height}px` : undefined }, ico("image", 20, 1.6), h("span", {}, why));
	const img = () => {
		const el = h("img", { alt, class: node.fit === "cover" ? "cover" : "", style: height ? `height:${height}px` : undefined });
		el.addEventListener("error", () => el.replaceWith(missing("This picture could not be loaded.")));
		return el;
	};
	let body;
	if (!safe) body = missing(src ? "This picture's address cannot be shown here." : "No picture yet.");
	else if (safe.kind === "file") {
		// a file in ZimmoOS is asked for through the shell, which checks that this page's app may read it
		const known = pictures.get(safe.src);
		if (known?.url) (body = img()), (body.src = known.url);
		else if (known?.error) body = missing(known.error);
		else {
			body = missing("Loading");
			if (!known)
				pictures.set(safe.src, {}),
					zimmo.host("picture", { path: safe.src, max: 1200 }).then(
						(out) => (pictures.set(safe.src, { url: out.url }), draw()),
						(err) => (pictures.set(safe.src, { error: err?.message ?? "This picture cannot be read." }), draw()),
					);
		}
	} else (body = img()), (body.src = safe.kind === "web" ? zimmo.net(safe.src) : safe.src);
	return h("figure", { class: "picture" }, body, caption);
}

// ── design mode: the person changes the spec ─────────────────────────────────
//
// A toggle in the window's top strip. While it is on, the page is still the page, drawn from the
// same spec, but a press selects a part instead of using it, and a panel shows the page's
// structure, the selected part's options (from the catalog), and what can be done with it. Every
// change is an operation on /spec, kept by the Core like any other, so it shows on every screen.

function designToggle(cls) {
	return h("button", { class: cls, "aria-pressed": String(design.on), "aria-label": "Design this page", title: design.on ? "Leave design mode" : "Design this page", "data-keep": "design-toggle", onclick: () => (setDesign(!design.on), draw()) }, ico("layout-template", 15));
}

function setDesign(on) {
	design.on = on;
	design.adding = null;
	design.json = false;
	if (!on) (design.at = null), (design.pane = null);
	renaming = null;
}

const inDesignedPage = (e) => design.on && !!e.target.closest?.(".page-area") && !e.target.closest(".design-toggle, .side-item, .side-search");

function designPress(e) {
	if (!inDesignedPage(e)) return;
	e.preventDefault();
	e.stopPropagation();
	const el = e.target.closest("[data-spec]");
	if (el) selectPart(el.dataset.spec);
}

function designBlock(e) {
	if (!inDesignedPage(e)) return;
	if (e.type !== "pointerdown") e.preventDefault();
	e.stopPropagation();
}

function selectPart(path, show = false) {
	design.at = path;
	design.adding = null;
	const pane = /^\/panes\/([^/]+)/.exec(path ?? "");
	if (pane) design.pane = core.segments(`/${pane[1]}`)[0];
	// a part inside a tab that is not the one shown: show its tab
	const spec = specNow();
	const segs = core.segments(path ?? "");
	for (let i = 0; i < segs.length - 1; i++) {
		const upTo = core.joinPointer(segs.slice(0, i));
		const node = core.partAt(spec, upTo);
		if (node?.type === "Tabs" && segs[i] === "children") {
			const child = node.children?.[Number(segs[i + 1])];
			if (!core.boundTo(node.selected, scope())) local.set(`tab${upTo}`, String(child?.id ?? segs[i + 1]));
		}
	}
	if (show) wantFocus = `tree${path}`;
	draw();
	if (show) root.querySelector(`[data-spec="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" });
}

let shownAt = null; // the selection last brought into view in the list of parts
function showSelected() {
	if (design.at === null) return void (shownAt = null);
	for (const el of root.querySelectorAll(`.page-area [data-spec="${CSS.escape(design.at)}"]`)) el.classList.add("design-selected");
	if (shownAt !== design.at) root.querySelector('.tree-item[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
	shownAt = design.at;
}

const partInfo = (type) => (book && Object.hasOwn(book.parts ?? {}, String(type)) ? book.parts[type] : null);
const specOps = (ops, then) => zimmo.change(ops).then(
	() => (then?.(), draw()),
	(err) => (say(err?.message ?? "That could not be changed"), draw()),
);

/** A few words that tell one part from another in the structure list. */
function hint(node) {
	const words = [node.text, node.label, node.title].find((v) => typeof v === "string" && v);
	return words ? (words.length > 26 ? words.slice(0, 25) + "…" : words) : "";
}

function panel(spec) {
	const parts = core.partsOf(spec);
	if (design.at !== null && !parts.some((p) => p.path === design.at)) design.at = null;
	const sel = parts.find((p) => p.path === design.at) ?? null;
	return h(
		"aside",
		{ class: "design-panel", "aria-label": "Design" },
		h("div", { class: "design-head" }, h("strong", {}, "Design"), h("span", { class: "spacer" }), h("button", { class: "btn quiet", "data-keep": "design-done", title: "Leave design mode (Escape)", onclick: () => (setDesign(false), (wantFocus = "design-toggle"), draw()) }, "Done")),
		h(
			"div",
			{ class: "design-scroll", "data-scroll": "design" },
			h(
				"div",
				{ class: "design-tree", role: "group", "aria-label": "The page's parts" },
				parts.map((p) =>
					h(
						"button",
						{
							class: "tree-item",
							style: `padding-left:${8 + Math.min(p.depth, 8) * 12}px`,
							"aria-current": p.path === design.at ? "true" : undefined,
							"data-keep": `tree${p.path}`,
							onclick: () => selectPart(p.path, true),
							onkeydown: (e) => {
								if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) e.preventDefault(), (design.at = p.path), movePart(e.key === "ArrowUp" ? -1 : 1);
							},
						},
						h("span", { class: "tree-type" }, String(p.node.type)),
						hint(p.node) ? h("span", { class: "tree-hint" }, hint(p.node)) : null,
					),
				),
			),
			sel ? partForm(spec, sel) : h("p", { class: "text muted design-none" }, "Choose a part, on the page or in the list above."),
		),
	);
}

function partForm(spec, sel) {
	const { node, path } = sel;
	const info = partInfo(node.type);
	const place = core.placeOf(path);
	const list = place ? core.partAt(spec, place.list) : null;
	const container = !!info?.container;
	const tools = h(
		"div",
		{ class: "design-tools" },
		h("button", { class: "btn", title: "Move up (Alt and the up arrow)", "aria-label": "Move up", "data-keep": "design-up", disabled: !place || place.index === 0, onclick: () => movePart(-1) }, ico("arrow-up", 13)),
		h("button", { class: "btn", title: "Move down (Alt and the down arrow)", "aria-label": "Move down", "data-keep": "design-down", disabled: !place || place.index >= (list?.length ?? 0) - 1, onclick: () => movePart(1) }, ico("arrow-down", 13)),
		h("button", { class: "btn", title: "Duplicate", "aria-label": "Duplicate", "data-keep": "design-copy", disabled: !place, onclick: () => specOps([{ op: "add", path: `/spec${place.list}/${place.index + 1}`, value: structuredClone(node) }], () => ((design.at = `${place.list}/${place.index + 1}`), (wantFocus = "design-copy"))) }, ico("copy-plus", 13)),
		h(
			"button",
			{
				class: "btn danger",
				title: "Remove this part",
				"aria-label": "Remove this part",
				"data-keep": "design-remove",
				disabled: path === "",
				onclick: () => specOps([{ op: "remove", path: `/spec${path}` }], () => ((design.at = sel.parent), (wantFocus = sel.parent !== null ? `tree${sel.parent}` : null))),
			},
			ico("trash-2", 13),
		),
	);
	const adders = h(
		"div",
		{ class: "design-tools" },
		container ? h("button", { class: `btn ${design.adding === "inside" ? "primary" : ""}`, "data-keep": "design-add-inside", onclick: () => ((design.adding = design.adding === "inside" ? null : "inside"), draw()) }, ico("plus", 13), "Add inside") : null,
		place ? h("button", { class: `btn ${design.adding === "after" ? "primary" : ""}`, "data-keep": "design-add-after", onclick: () => ((design.adding = design.adding === "after" ? null : "after"), draw()) }, ico("plus", 13), "Add after") : null,
		!container && !place ? h("button", { class: "btn", "data-keep": "design-wrap", title: "Puts this part in a Stack, so parts can be added beside it", onclick: () => specOps([{ op: "replace", path: `/spec${path}`, value: { type: "Stack", children: [structuredClone(node)] } }], () => (design.at = path)) }, "Wrap in a stack") : null,
	);
	const options = [...(info?.options ?? []), ...(book?.common ?? [])];
	return h(
		"div",
		{ class: "design-form" },
		h("div", { class: "design-title" }, h("strong", {}, String(node.type)), info?.about ? h("p", { class: "text muted" }, info.about) : !book ? h("p", { class: "text muted" }, "Loading the catalog.") : h("p", { class: "text muted" }, "This part is not in the catalog. It can be changed as JSON.")),
		tools,
		adders,
		design.adding ? addList(spec, sel) : null,
		options.map((o) => optionField(node, path, o)),
		h("button", { class: "btn quiet", "data-keep": "design-json", "aria-expanded": String(design.json), onclick: () => ((design.json = !design.json), draw()) }, design.json ? "Hide the JSON" : "Show as JSON"),
		design.json ? jsonField(`json${path}`, "The whole part, as JSON", node, (v) => (v && typeof v === "object" && !Array.isArray(v) && typeof v.type === "string" ? specOps([{ op: "replace", path: `/spec${path}`, value: v }]) : say("A part is an object with a type"))) : null,
	);
}

function movePart(by) {
	const spec = specNow();
	const place = core.placeOf(design.at ?? "");
	if (!place) return;
	const list = core.partAt(spec, place.list);
	const ops = core.moveOps(`/spec${place.list}`, list, place.index, place.index + by);
	if (!ops.length) return;
	const to = `${place.list}/${place.index + by}`;
	specOps(ops, () => ((design.at = to), (wantFocus = `tree${to}`)));
}

/** The catalog's parts that may go where one is being added, by group. */
function addList(spec, sel) {
	const inside = design.adding === "inside";
	const holder = inside ? sel.node : core.partAt(spec, sel.parent ?? "");
	const only = partInfo(holder?.type)?.children; // Tabs take Tab, an Accordion takes Section
	const all = Object.entries(book?.parts ?? {}).filter(([name, p]) => !p.root && (only ? name === only : !p.inside));
	const add = (name, p) => {
		const made = structuredClone(p.example ?? { type: name });
		if (inside) {
			const has = Array.isArray(sel.node.children);
			const to = `${sel.path}/children/${has ? sel.node.children.length : 0}`;
			return specOps([has ? { op: "add", path: `/spec${sel.path}/children/-`, value: made } : { op: "add", path: `/spec${sel.path}/children`, value: [made] }], () => ((design.at = to), (design.adding = null), (wantFocus = `tree${to}`)));
		}
		const place = core.placeOf(sel.path);
		const to = `${place.list}/${place.index + 1}`;
		specOps([{ op: "add", path: `/spec${to}`, value: made }], () => ((design.at = to), (design.adding = null), (wantFocus = `tree${to}`)));
	};
	const groups = [...new Set([...(book?.groups ?? []), ...all.map(([, p]) => p.group ?? "Other")])];
	return h(
		"div",
		{ class: "design-add", role: "group", "aria-label": inside ? "Add a part inside" : "Add a part after" },
		groups.map((g) => {
			const mine = all.filter(([, p]) => (p.group ?? "Other") === g);
			return mine.length ? [h("span", { class: "design-group" }, g), h("div", { class: "design-parts" }, mine.map(([name, p]) => h("button", { class: "btn", title: p.about, "data-keep": `add/${name}`, onclick: () => add(name, p) }, name)))] : null;
		}),
	);
}

function jsonField(keep, label, v, give) {
	const control = h("textarea", {
		class: "design-code",
		rows: 6,
		spellcheck: "false",
		"aria-label": label,
		"data-keep": keep,
		onchange: (e) => {
			if (e.target.value.trim() === "") return give(undefined);
			let parsed;
			try {
				parsed = JSON.parse(e.target.value);
			} catch {
				return say("That is not JSON yet: check the quotes and commas.");
			}
			give(parsed);
		},
	});
	control.value = v === undefined ? "" : JSON.stringify(v, null, 1);
	return control;
}

/** One option of the selected part: a control fitting its kind, which writes the option into the spec. */
function optionField(node, path, o) {
	const name = String(o.name);
	const now = Object.hasOwn(node, name) ? node[name] : undefined;
	const keep = `opt${path}/${name}`;
	const where = `/spec${path}/${core.escapeSegment(name)}`;
	const give = (v) => {
		if (v === undefined) return now === undefined ? null : specOps([{ op: "remove", path: where }]);
		if (JSON.stringify(v) === JSON.stringify(now)) return null;
		return specOps([{ op: "add", path: where, value: v }]);
	};
	const about = o.about ? h("span", { class: "field-help" }, o.about) : null;
	const isObject = now !== null && typeof now === "object";
	const kind = o.kind === "json" || (isObject && !["bind", "value"].includes(o.kind)) || (o.kind === "bind" && isObject && !Object.hasOwn(now, "$bind")) ? "json" : o.kind;
	if (kind === "toggle") {
		// an option left out may follow another one: the switch shows what holds now
		const on = now ?? (o.follows ? node[o.follows] : undefined) ?? o.default ?? false;
		return h("div", { class: "field inline" }, h("span", { class: "field-words" }, h("span", { class: "field-label" }, name), about), h("button", { class: "switch", role: "switch", "aria-checked": String(!!on), "aria-label": name, "data-keep": keep, onclick: () => give(!on) }));
	}
	if (kind === "select") {
		const values = (o.values ?? []).map(String);
		const control = h("select", { "aria-label": name, "data-keep": keep, onchange: (e) => give(e.target.value === String(o.default ?? "") && now === undefined ? undefined : e.target.value) }, values.map((v) => h("option", { value: v }, v === "" ? "none" : v)));
		control.value = String(now ?? o.default ?? values[0] ?? "");
		return h("label", { class: "field" }, name, control, about);
	}
	if (kind === "json") return h("label", { class: "field" }, name, jsonField(keep, name, now, give), about);
	// what the person types, read by the option's kind
	const read = (typed) => {
		if (typed === "") return undefined;
		if (kind === "number") return Number.isFinite(Number(typed)) ? Number(typed) : undefined;
		if (kind === "bind") return { $bind: typed.startsWith("/") || typed.startsWith(".") ? typed : `/${typed}` };
		if (kind === "value") {
			if (typed.startsWith("/") || typed.startsWith("./")) return { $bind: typed };
			if (typed.startsWith("=")) return { $expr: typed.slice(1).trim() };
			if (typed.trim() !== "" && Number.isFinite(Number(typed))) return Number(typed);
			if (/^\s*[\[{]/.test(typed)) {
				try {
					return JSON.parse(typed);
				} catch {}
			}
		}
		return typed;
	};
	const written = now === undefined ? "" : isObject && Object.hasOwn(now, "$bind") ? String(now.$bind) : isObject && Object.hasOwn(now, "$expr") ? `= ${now.$expr}` : isObject ? JSON.stringify(now) : String(now);
	const commit = (e) => e.target.value !== written && give(read(e.target.value));
	const props = { "aria-label": name, "data-keep": keep, placeholder: o.default !== undefined ? String(o.default) : kind === "bind" || kind === "pointer" ? "/pointer" : kind === "value" ? "12, /pointer or = expression" : undefined, onchange: commit, onblur: commit };
	const control = kind === "long" ? h("textarea", { ...props, rows: 3 }) : h("input", { ...props, type: kind === "number" ? "number" : "text", onkeydown: (e) => e.key === "Enter" && e.target.blur() });
	control.value = written;
	return h("label", { class: "field" }, name, control, about);
}
