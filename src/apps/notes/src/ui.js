// What is around the note: the toolbar and its menus, the small forms for a link and a picture,
// find and replace, the outline, the line of facts at the foot, printing, and the actions agents
// call. The note itself, and every edit to it, is editor/index.ts.

import "./notes.css";
import * as M from "./carried/md.mjs";
import * as E from "./editor/index.ts";
import { icon } from "./carried/icons.mjs";
import { run as runAction, NAMES } from "./carried/actions.mjs";

const $ = (id) => document.getElementById(id);
const bar = $("bar");
const pops = $("pops");
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const keys = (s) => (mac ? s : s.replace(/⌘/g, "Ctrl ").replace(/⇧/g, "Shift ").replace(/⌥/g, "Alt "));

function el(tag, props = {}, ...kids) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (k === "class") node.className = v;
		else if (k === "html") node.innerHTML = v;
		else if (k in node && k !== "list") node[k] = v;
		else node.setAttribute(k, v);
	}
	node.append(...kids);
	return node;
}

// ── a few words to the person ────────────────────────────────────────────────

let sayTimer = 0;
function say(words) {
	const box = $("say");
	box.textContent = words;
	box.classList.add("on", "z-on");
	clearTimeout(sayTimer);
	sayTimer = setTimeout(() => box.classList.remove("on", "z-on"), 4200);
}
E.on("say", say);

// ── menus and small forms ────────────────────────────────────────────────────

let openPop = null;

function closePop(refocus = false) {
	if (!openPop) return;
	const was = openPop;
	openPop = null;
	was.el.remove();
	was.anchor?.setAttribute?.("aria-expanded", "false");
	was.onClose?.();
	if (refocus) E.focus();
}

/** Places a floating piece under (or over) a rectangle, inside the window. */
function place(box, rect, { align = "left", gap = 4 } = {}) {
	const W = innerWidth;
	const Hh = innerHeight;
	box.style.maxHeight = "";
	const w = box.offsetWidth;
	let h = box.offsetHeight;
	const below = Hh - rect.bottom - gap - 6;
	const above = rect.top - gap - 6;
	const under = h <= below || below >= above;
	const room = Math.max(60, under ? below : above);
	if (h > room) {
		box.style.maxHeight = room + "px";
		h = room;
	}
	let left = align === "right" ? rect.right - w : align === "center" ? rect.left + rect.width / 2 - w / 2 : rect.left;
	left = Math.max(6, Math.min(left, W - w - 6));
	box.style.left = left + "px";
	box.style.top = (under ? rect.bottom + gap : rect.top - gap - h) + "px";
}

function pop(box, anchor, { rect, align, onClose, keep = false } = {}) {
	closePop();
	hideBubble();
	pops.append(box);
	place(box, rect ?? anchor.getBoundingClientRect(), { align });
	anchor?.setAttribute?.("aria-expanded", "true");
	openPop = { el: box, anchor, onClose, keep };
	return box;
}

/**
 * A menu. `items`: { label, icon, keys, run, tick, off } or "-". With `byKeyboard` its first item
 * takes the keyboard; opened by the mouse the note keeps it, so the selection stays in view.
 */
function menu(anchor, items, { byKeyboard = false, align, rect } = {}) {
	const box = el("div", { class: "pop z-menu", role: "menu" });
	const ticks = items.some((it) => it !== "-" && it.tick !== undefined);
	for (const it of items) {
		if (it === "-") {
			box.append(el("hr"));
			continue;
		}
		const row = el("button", { type: "button", class: "item z-item", role: ticks && it.tick !== undefined ? "menuitemradio" : "menuitem", tabIndex: -1 });
		if (ticks) row.append(el("span", { class: "tick", html: it.tick ? icon("check", 13, 2.6) : "" }));
		if (it.tick !== undefined) row.setAttribute("aria-checked", it.tick ? "true" : "false");
		if (it.icon) row.insertAdjacentHTML("beforeend", icon(it.icon, 15));
		row.append(el("span", {}, it.label));
		if (it.keys) row.append(el("kbd", {}, keys(it.keys)));
		if (it.off) row.setAttribute("aria-disabled", "true");
		row.addEventListener("click", () => {
			if (it.off) return;
			closePop();
			it.run();
		});
		box.append(row);
	}
	// a press on the menu must not take the selection out of the note
	box.addEventListener("mousedown", (e) => e.preventDefault());
	box.addEventListener("keydown", (e) => {
		const rows = [...box.querySelectorAll('.item:not([aria-disabled="true"])')];
		const at = rows.indexOf(document.activeElement);
		if (e.key === "ArrowDown") rows[(at + 1) % rows.length]?.focus();
		else if (e.key === "ArrowUp") rows[(at - 1 + rows.length) % rows.length]?.focus();
		else if (e.key === "Home") rows[0]?.focus();
		else if (e.key === "End") rows[rows.length - 1]?.focus();
		else if (e.key === "Tab") closePop(true);
		else return;
		e.preventDefault();
	});
	pop(box, anchor, { align, rect });
	if (byKeyboard) box.querySelector('.item:not([aria-disabled="true"])')?.focus();
	return box;
}

addEventListener(
	"mousedown",
	(e) => {
		if (openPop && !openPop.el.contains(e.target) && !openPop.anchor?.contains?.(e.target)) closePop();
	},
	true,
);
addEventListener("blur", () => closePop());
addEventListener("resize", () => {
	closePop();
	fit();
});

// ── the toolbar ──────────────────────────────────────────────────────────────

const STYLE_NAMES = { title: "Title", text: "Text", heading1: "Heading 1", heading2: "Heading 2", heading3: "Heading 3", heading4: "Heading 4", heading5: "Heading 5", heading6: "Heading 6", bullet: "Bulleted list", numbered: "Numbered list", checklist: "Checklist", quote: "Quote", code: "Code block", table: "Table", hr: "Divider", raw: "Kept as written" };

const styleItems = (now) =>
	[
		["text", "Text", "pilcrow", "⌥⌘0"],
		["heading1", "Heading 1", "heading-1", "⌥⌘1"],
		["heading2", "Heading 2", "heading-2", "⌥⌘2"],
		["heading3", "Heading 3", "heading-3", "⌥⌘3"],
		"-",
		["bullet", "Bulleted list", "list", "⇧⌘8"],
		["numbered", "Numbered list", "list-ordered", "⇧⌘7"],
		["checklist", "Checklist", "list-todo", "⇧⌘9"],
		"-",
		["quote", "Quote", "text-quote"],
		["code", "Code block", "square-code"],
	].map((it) => (it === "-" ? it : { label: it[1], icon: it[2], keys: it[3], tick: now === it[0] || (now === "title" && it[0] === "text"), run: () => E.setStyle(it[0]) }));

const tableItems = () => [
	{ label: "Add row above", run: () => E.tableDo("rowAbove") },
	{ label: "Add row below", run: () => E.tableDo("rowBelow") },
	{ label: "Add column left", run: () => E.tableDo("columnLeft") },
	{ label: "Add column right", run: () => E.tableDo("columnRight") },
	"-",
	{ label: "Align left", icon: "text-align-start", run: () => E.tableDo("left") },
	{ label: "Align centre", icon: "text-align-center", run: () => E.tableDo("center") },
	{ label: "Align right", icon: "text-align-end", run: () => E.tableDo("right") },
	"-",
	{ label: "Delete row", run: () => E.tableDo("deleteRow") },
	{ label: "Delete column", run: () => E.tableDo("deleteColumn") },
	{ label: "Delete table", icon: "trash-2", run: () => E.tableDo("deleteTable") },
];

// each tool: what it shows, what it does, and when it is lit. In the order they give way to a narrow window, last first.
const TOOLS = [
	{ id: "bold", icon: "bold", label: "Bold", keys: "⌘B", run: () => E.toggleMark(E.B), lit: (s) => s.marks & E.B },
	{ id: "italic", icon: "italic", label: "Italic", keys: "⌘I", run: () => E.toggleMark(E.I), lit: (s) => s.marks & E.I },
	{ id: "underline", icon: "underline", label: "Underline", keys: "⌘U", run: () => E.toggleMark(E.U), lit: (s) => s.marks & E.U },
	{ id: "strike", icon: "strikethrough", label: "Strikethrough", keys: "⇧⌘X", run: () => E.toggleMark(E.S), lit: (s) => s.marks & E.S },
	{ sep: true },
	{ id: "bullet", icon: "list", label: "Bulleted list", keys: "⇧⌘8", run: () => E.setStyle("bullet"), lit: (s) => s.style === "bullet" },
	{ id: "numbered", icon: "list-ordered", label: "Numbered list", keys: "⇧⌘7", run: () => E.setStyle("numbered"), lit: (s) => s.style === "numbered" },
	{ id: "checklist", icon: "list-todo", label: "Checklist", keys: "⇧⌘9", run: () => E.setStyle("checklist"), lit: (s) => s.style === "checklist" },
	{ sep: true },
	{ id: "link", icon: "link", label: "Link", keys: "⌘K", run: (b, kb) => linkForm(b), lit: (s) => !!s.link },
	{ id: "code", icon: "code", label: "Code", keys: "⌘E", run: () => E.toggleMark(E.C), lit: (s) => s.marks & E.C },
	{ id: "highlight", icon: "highlighter", label: "Highlight", keys: "⇧⌘H", run: () => E.toggleMark(E.H), lit: (s) => s.marks & E.H },
	{ sep: true },
	{ id: "picture", icon: "image", label: "Picture", run: (b) => pictureForm(b), lit: (s) => !!s.picture },
	{ id: "table", icon: "table", label: "Table", run: (b, kb) => (E.cellAt() ? menu(b, tableItems(), { byKeyboard: kb }) : E.insertTable()), lit: (s) => !!s.cell, menu: () => !!E.cellAt() },
	{ sep: true },
	{ id: "undo", icon: "undo-2", label: "Undo", keys: "⌘Z", run: () => E.undo(), off: (s) => !s.canUndo },
	{ id: "redo", icon: "redo-2", label: "Redo", keys: "⇧⌘Z", run: () => E.redo(), off: (s) => !s.canRedo },
];

const styleBtn = el("button", { type: "button", class: "tb style z-tool", title: "Style of the line", "aria-label": "Style of the line", "aria-haspopup": "menu", "aria-expanded": "false" }, el("span", {}, "Text"));
styleBtn.insertAdjacentHTML("beforeend", icon("chevron-down", 13, 2.2));
const moreBtn = el("button", { type: "button", class: "tb z-tool", title: "More", "aria-label": "More", "aria-haspopup": "menu", "aria-expanded": "false", html: icon("ellipsis", 16) });

// the tools sit on one piece of glass, More on another at the far end
const tools = el("span", { class: "z-group", id: "tools" });
const moreGroup = el("span", { class: "z-group" }, moreBtn);

function buildBar() {
	tools.append(styleBtn, el("span", { class: "sep z-sep" }));
	for (const tool of TOOLS) {
		if (tool.sep) {
			tools.append(el("span", { class: "sep z-sep" }));
			continue;
		}
		tool.el = el("button", { type: "button", class: "tb z-tool", title: tool.keys ? `${tool.label} (${keys(tool.keys)})` : tool.label, "aria-label": tool.label, html: icon(tool.icon, 15) });
		if (tool.lit) tool.el.setAttribute("aria-pressed", "false");
		tool.el.addEventListener("click", (e) => tool.run(tool.el, e.detail === 0));
		tools.append(tool.el);
	}
	bar.append(tools, el("span", { class: "gap z-gap" }), moreGroup);
	styleBtn.addEventListener("click", (e) => (openPop?.anchor === styleBtn ? closePop() : menu(styleBtn, styleItems(E.state().style), { byKeyboard: e.detail === 0 })));
	moreBtn.addEventListener("click", (e) => (openPop?.anchor === moreBtn ? closePop() : menu(moreBtn, moreItems(), { byKeyboard: e.detail === 0, align: "right" })));
	// a press on the toolbar must not take the selection out of the note
	bar.addEventListener("mousedown", (e) => e.preventDefault());
	// one stop for Tab; the arrows move along it
	const stops = () => [...bar.querySelectorAll("button:not([hidden]):not(:disabled)")];
	bar.addEventListener("keydown", (e) => {
		const list = stops();
		const at = list.indexOf(document.activeElement);
		let to = -1;
		if (e.key === "ArrowRight") to = (at + 1) % list.length;
		else if (e.key === "ArrowLeft") to = (at - 1 + list.length) % list.length;
		else if (e.key === "Home") to = 0;
		else if (e.key === "End") to = list.length - 1;
		else if (e.key === "Escape") return E.focus();
		else if (e.key === "ArrowDown" && document.activeElement?.getAttribute("aria-haspopup")) return document.activeElement.click();
		if (to < 0) return;
		e.preventDefault();
		list[to].focus();
	});
	bar.addEventListener("focusin", (e) => {
		for (const b of bar.querySelectorAll("button")) b.tabIndex = b === e.target ? 0 : -1;
	});
	for (const b of bar.querySelectorAll("button")) b.tabIndex = b === styleBtn ? 0 : -1;
}

/** What does not fit in the toolbar goes into the More menu, the last tools first. */
function fit() {
	const kids = [...tools.children];
	for (const k of kids) k.hidden = false;
	// the room the tools have: the bar, less the window's buttons before it, More after it, and the glass's own edges
	const side = (node, which) => parseFloat(getComputedStyle(node)[which]) || 0;
	const room = bar.clientWidth - side(bar, "paddingLeft") - side(bar, "paddingRight") - moreGroup.offsetWidth - side(bar, "columnGap") * 2 - side(tools, "paddingLeft") - side(tools, "paddingRight");
	const need = () => kids.reduce((w, k) => (k.hidden ? w : w + k.offsetWidth + side(k, "marginLeft") + side(k, "marginRight") + 1), 0);
	for (let i = TOOLS.length - 1; i >= 0 && need() > room; i--) {
		const tool = TOOLS[i];
		const node = tool.sep ? kids[2 + i] : tool.el;
		node.hidden = true;
	}
	// no divider at an end, and never two together
	let last = null;
	for (const k of kids) {
		if (k.hidden) continue;
		if (k.classList.contains("sep") && (!last || last.classList.contains("sep"))) k.hidden = true;
		else last = k;
	}
	if (last?.classList.contains("sep")) last.hidden = true;
}

function moreItems() {
	const s = E.state();
	const hiddenTools = TOOLS.filter((t) => !t.sep && t.el.hidden).map((t) => ({ label: t.label, icon: t.icon, keys: t.keys, off: t.off?.(s), run: () => t.run(moreBtn, false) }));
	return [
		...hiddenTools,
		...(hiddenTools.length ? ["-"] : []),
		{ label: "Divider", icon: "minus", run: () => E.insertRule() },
		...(s.list ? [{ label: "Nest deeper", icon: "list-indent-increase", keys: "Tab", run: () => E.indent(1) }, { label: "Nest less", icon: "list-indent-decrease", keys: "⇧Tab", run: () => E.indent(-1) }] : []),
		...(s.style === "checklist" ? [{ label: "Tick or untick", icon: "check", keys: "⌘Enter", run: () => E.toggleDone() }] : []),
		...(s.style === "code" ? [{ label: "Language of the code", icon: "square-code", run: () => languageForm() }] : []),
		"-",
		{ label: "Outline", icon: "list", off: !E.outline().length, run: () => outlineMenu() },
		{ label: "Find and replace", icon: "search", keys: "⌘F", run: () => openFind() },
		{ label: "Print", icon: "printer", keys: "⌘P", run: () => printNote() },
	];
}

let stateTimer = 0;
function showState() {
	const s = E.state();
	for (const tool of TOOLS) {
		if (tool.sep) continue;
		if (tool.lit) tool.el.setAttribute("aria-pressed", tool.lit(s) ? "true" : "false");
		if (tool.off) tool.el.disabled = tool.off(s);
		if (tool.menu) tool.el.setAttribute("aria-haspopup", tool.menu() ? "menu" : "false");
	}
	styleBtn.firstChild.textContent = STYLE_NAMES[s.style] ?? "Text";
	clearTimeout(stateTimer);
	stateTimer = setTimeout(() => {
		showCounts();
		showBubble();
	}, 140);
}
E.on("select", showState);
E.on("change", showState);

// ── a link ───────────────────────────────────────────────────────────────────

async function copyText(words) {
	try {
		await navigator.clipboard.writeText(words);
		return true;
	} catch {}
	const area = el("textarea", { value: words, style: "position:fixed;opacity:0" });
	document.body.append(area);
	area.select();
	const ok = document.execCommand("copy");
	area.remove();
	return ok;
}

/** Opens a link: a file of this desktop in its own window, an address on the web in the browser. */
async function openLink(href) {
	if (!href) return;
	if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
		try {
			await zimmo.host("browse", { url: href });
			return;
		} catch {}
		// a window's page may not open the browser itself; the shell has to do it for it
		if (window.open(href, "_blank", "noopener")) return;
		say((await copyText(href)) ? "This window cannot open the web yet. The address is copied." : "This window cannot open the web yet.");
		return;
	}
	try {
		await zimmo.host("open", { path: E.pictures.pathOf(href) });
	} catch (err) {
		say(err?.message ?? "That could not be opened");
	}
}

function field(placeholder, value, label) {
	const input = el("input", { type: "text", placeholder, value: value ?? "", "aria-label": label ?? placeholder, autocomplete: "off", spellcheck: false });
	return { input, box: el("label", { class: "field z-field" }, input) };
}
const iconBtn = (name, label, run) => {
	const b = el("button", { type: "button", class: "tb z-tool", title: label, "aria-label": label, html: icon(name, 15) });
	b.addEventListener("click", run);
	return b;
};

function formKeys(box, apply) {
	box.addEventListener("keydown", (e) => {
		if (e.key === "Enter" && e.target.tagName === "INPUT") {
			e.preventDefault();
			apply();
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closePop(true);
		}
	});
}

function linkForm(anchor) {
	const s = E.state();
	if (!s.focused) return E.focus();
	const now = s.link;
	const rect = E.selectionRect();
	const addr = field("Address", now?.href ?? "", "Address of the link");
	// with nothing selected and no link here, the link's words are asked for too
	const words = !now && s.collapsed ? field("Words", "", "Words of the link") : null;
	const apply = () => {
		const href = addr.input.value.trim();
		closePop();
		if (!href && !now) return E.focus();
		E.setLink(href, words?.input.value.trim());
	};
	const box = el("div", { class: "pop form z-menu", role: "dialog", "aria-label": "Link" });
	if (words) box.append(words.box);
	box.append(el("div", { class: "row" }, addr.box, ...(now ? [iconBtn("external-link", "Open the link", () => (closePop(true), openLink(now.href))), iconBtn("unlink", "Remove the link", () => (closePop(), E.setLink("")))] : [])));
	box.append(el("div", { class: "row end" }, el("button", { type: "button", class: "pill main z-button z-primary", onclick: apply }, now ? "Change" : "Add link")));
	formKeys(box, apply);
	pop(box, anchor, { rect: rect ?? undefined });
	(words ?? addr).input.focus();
	addr.input.select();
}

// beside the link the caret is in
let bubble = null;
function hideBubble() {
	bubble?.remove();
	bubble = null;
}
function showBubble() {
	const s = E.state();
	if (openPop || !s.link || !s.collapsed || !s.focused) return hideBubble();
	const rect = E.selectionRect();
	if (!rect) return hideBubble();
	if (bubble?.dataset.href === s.link.href) return place(bubble, rect, { gap: 6 });
	hideBubble();
	bubble = el("div", { class: "pop bubble z-menu" }, el("span", { class: "addr" }, s.link.href.replace(/^https?:\/\//, "")), iconBtn("external-link", "Open the link", () => openLink(s.link.href)), iconBtn("pencil", "Change the link", () => linkForm(bubble)), iconBtn("unlink", "Remove the link", () => (hideBubble(), E.setLink(""))));
	bubble.dataset.href = s.link.href;
	bubble.addEventListener("mousedown", (e) => e.preventDefault());
	pops.append(bubble);
	place(bubble, rect, { gap: 6 });
}
$("scroll").addEventListener("scroll", () => {
	hideBubble();
	if (openPop && !openPop.el.classList.contains("form")) closePop();
});

// a link opens with a press while ⌘ is held
function noteHands() {
	E.doc.addEventListener("click", (e) => {
		const a = e.target.closest?.("a[href]");
		if (a && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			openLink(a.getAttribute("href"));
		}
	});
	const opens = (e) => E.doc.classList.toggle("opens", e.metaKey || e.ctrlKey);
	addEventListener("keydown", opens);
	addEventListener("keyup", opens);
	// a press under the last line puts the caret at the end of the note
	$("scroll").addEventListener("mousedown", (e) => {
		if (e.target !== $("scroll") && e.target !== $("doc")) return;
		const lastLine = E.doc.lastElementChild?.getBoundingClientRect();
		if (lastLine && e.clientY > lastLine.bottom) {
			e.preventDefault();
			E.focusEnd();
		}
	});
}

// ── a picture ────────────────────────────────────────────────────────────────

const fileInput = $("file");
fileInput.addEventListener("change", () => {
	const files = [...fileInput.files];
	fileInput.value = "";
	if (files.length) E.addPictures(files);
});

function pictureForm(anchor) {
	const s = E.state();
	const now = s.picture;
	const addr = field("Address or path of a picture", now?.src.startsWith("data:") ? "" : (now?.src ?? ""), "Address or path of the picture");
	const alt = field("Description", now?.alt ?? "", "Description of the picture");
	const apply = () => {
		const src = addr.input.value.trim() || (now?.src.startsWith("data:") ? now.src : "");
		closePop();
		if (now) return E.changePicture(now, src, alt.input.value.trim());
		if (!src) return E.focus();
		E.insertPicture(src, alt.input.value.trim());
	};
	const choose = el("button", { type: "button", class: "pill z-button", onclick: () => (closePop(), fileInput.click()) }, "Choose a file");
	const box = el("div", { class: "pop form z-menu", role: "dialog", "aria-label": "Picture" }, addr.box, alt.box);
	box.append(el("div", { class: "row end" }, ...(now ? [el("button", { type: "button", class: "pill z-button", onclick: () => (closePop(), E.changePicture(now, "", "")) }, "Remove")] : [choose]), el("button", { type: "button", class: "pill main z-button z-primary", onclick: apply }, now ? "Change" : "Add picture")));
	formKeys(box, apply);
	pop(box, anchor, { rect: (now && E.selectionRect()) || undefined });
	addr.input.focus();
}

// ── the language of a code block, and a table's menu ─────────────────────────

function languageForm() {
	const lang = field("Language, such as js", E.state().language ?? "", "Language of the code");
	const apply = () => {
		closePop();
		E.setLanguage(lang.input.value);
		E.focus();
	};
	const box = el("div", { class: "pop form z-menu", role: "dialog", "aria-label": "Language" }, el("div", { class: "row" }, lang.box, el("button", { type: "button", class: "pill main z-button z-primary", onclick: apply }, "Set")));
	box.style.width = "232px";
	formKeys(box, apply);
	pop(box, moreBtn, { rect: E.selectionRect() ?? undefined, align: "right" });
	lang.input.focus();
	lang.input.select();
}

// ── the outline: the note's headings, to go to ───────────────────────────────

function outlineMenu() {
	const heads = E.outline();
	const box = menu(moreBtn, heads.map((h) => ({ label: h.text || "Untitled", run: () => E.goTo(h.pos) })), { align: "right" });
	[...box.querySelectorAll(".item")].forEach((row, i) => (row.style.paddingLeft = 10 + (heads[i].level - 1) * 12 + "px"));
}

// ── a "/" alone on a line asks what the line should be ───────────────────────

E.on("slash", (rect) => {
	if (!rect) return;
	const items = styleItems("").map((it) => (it === "-" ? it : { ...it, tick: undefined, run: () => (E.takeSlash(), it.run()) }));
	items.push("-", { label: "Table", icon: "table", run: () => (E.takeSlash(), E.insertTable()) }, { label: "Divider", icon: "minus", run: () => (E.takeSlash(), E.insertRule()) }, { label: "Picture", icon: "image", run: () => (E.takeSlash(), fileInput.click()) });
	menu(null, items, { rect, byKeyboard: true });
});

// ── find and replace ─────────────────────────────────────────────────────────

const findBar = $("find");
const q = $("q");
const r = $("r");
let matchCase = false;
$("q-case").innerHTML = icon("case-sensitive", 16);
$("q-prev").innerHTML = icon("chevron-up", 16);
$("q-next").innerHTML = icon("chevron-down", 16);
$("q-close").innerHTML = icon("x", 15);

function showHits(got) {
	$("hits").textContent = !q.value ? "" : got.count ? `${got.at + 1} of ${got.count}` : "None";
	for (const id of ["q-prev", "q-next", "r-one", "r-all"]) $(id).disabled = !got.count;
}
const search = () => showHits(E.find.search(q.value, { matchCase }));

function openFind() {
	closePop();
	const picked = getSelection().toString();
	findBar.hidden = false;
	if (picked && !picked.includes("\n")) q.value = picked;
	q.focus();
	q.select();
	search();
}
function closeFind() {
	if (findBar.hidden) return;
	findBar.hidden = true;
	E.find.clear(true);
	E.focus();
}
q.addEventListener("input", search);
q.addEventListener("keydown", (e) => {
	if (e.key === "Enter") {
		e.preventDefault();
		showHits(E.find.go(e.shiftKey ? -1 : 1));
	}
});
r.addEventListener("keydown", (e) => {
	if (e.key === "Enter") {
		e.preventDefault();
		showHits(E.find.replace(r.value, e.metaKey || e.ctrlKey));
	}
});
findBar.addEventListener("keydown", (e) => {
	if (e.key === "Escape") {
		e.preventDefault();
		closeFind();
	}
});
$("q-case").addEventListener("click", () => {
	matchCase = !matchCase;
	$("q-case").setAttribute("aria-pressed", String(matchCase));
	search();
});
$("q-prev").addEventListener("click", () => showHits(E.find.go(-1)));
$("q-next").addEventListener("click", () => showHits(E.find.go(1)));
$("q-close").addEventListener("click", closeFind);
$("r-one").addEventListener("click", () => showHits(E.find.replace(r.value, false)));
$("r-all").addEventListener("click", () => {
	const got = E.find.replace(r.value, true);
	showHits(got);
	if (got.replaced) say(`${got.replaced} replaced`);
});
E.on("change", () => {
	if (!findBar.hidden) showHits(E.find.search(q.value, { matchCase, keep: true }));
});

// ── printing ─────────────────────────────────────────────────────────────────

function printNote() {
	let began = false;
	const mark = () => (began = true);
	addEventListener("beforeprint", mark, { once: true });
	try {
		window.print();
	} catch {}
	setTimeout(() => {
		removeEventListener("beforeprint", mark);
		// a window's page prints only when the shell lets it show the browser's own sheets
		if (!began) say("This window cannot print yet");
	}, 500);
}

// ── keys that work anywhere in the window ────────────────────────────────────

addEventListener("keydown", (e) => {
	const cmd = (e.metaKey || e.ctrlKey) && !e.altKey;
	const key = e.key.toLowerCase();
	if (cmd && key === "f") {
		e.preventDefault();
		openFind();
	} else if (cmd && key === "g" && !findBar.hidden) {
		e.preventDefault();
		showHits(E.find.go(e.shiftKey ? -1 : 1));
	} else if (cmd && key === "p") {
		e.preventDefault();
		printNote();
	} else if (cmd && key === "k") {
		e.preventDefault();
		linkForm(TOOLS.find((t) => t.id === "link").el);
	} else if (e.key === "Escape" && openPop) {
		e.preventDefault();
		closePop(true);
	} else if (e.key === "Escape" && !findBar.hidden && E.state().focused) closeFind();
});

// ── the foot: how long the note is, and who changed it last ──────────────────

const num = (n) => n.toLocaleString();
function showCounts() {
	const c = E.counts();
	const words = (n) => `${num(n)} ${n === 1 ? "word" : "words"}`;
	const count = $("count");
	if (c.picked) count.replaceChildren(`${num(c.picked[0])} of ${words(c.words)}`, el("span", { class: "more" }, `, ${num(c.picked[1])} of ${num(c.chars)} characters`));
	else count.replaceChildren(words(c.words), el("span", { class: "more" }, `, ${num(c.chars)} ${c.chars === 1 ? "character" : "characters"}`));
}

function when(at) {
	const d = new Date(at);
	const today = new Date();
	if (d.toDateString() === today.toDateString()) return "at " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return "on " + d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}

/** "Edited at 14:05", or with an agent's face and name when an agent made the last change. */
function showWho(actorId, at, flash) {
	const who = $("who");
	const actor = actorId ? zimmo.actor(actorId) : null;
	if (actor?.kind === "agent") {
		const tag = el("span", { class: "z-tag" + (flash ? " z-flash" : "") });
		tag.append(zimmo.avatar(actor, 14), `${actor.name} edited ${when(at)}`);
		who.replaceChildren(tag);
	} else who.replaceChildren(at ? `Edited ${when(at)}` : "");
}
E.on("who", (actorId, fromOutside) => showWho(actorId ?? zimmo.init?.person?.id, Date.now(), fromOutside));

// ── start ────────────────────────────────────────────────────────────────────

zimmo.ready.then(async (init) => {
	buildBar();
	E.start();
	noteHands();
	fit();
	new ResizeObserver(fit).observe(bar);
	document.fonts?.ready.then(fit);
	showState();
	showCounts();

	zimmo.expose({ schema: true, describe: (s) => M.describe(s?.text ?? "") });
	// what an agent asks of the note is worked out on the Core's text, once nothing typed here is still on its way
	for (const name of NAMES) {
		zimmo.onAction(name, async (input) => {
			await E.settled();
			return runAction(name, input, zimmo.state?.text ?? "");
		});
	}

	// who changed the note last, and when: the file's own log knows
	showWho(init.changedBy?.id, null, false);
	try {
		const { history } = await zimmo.host("history");
		const last = history?.at(-1);
		if (last) showWho(last.actor, last.at, false);
	} catch {}
});
