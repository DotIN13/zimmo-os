// The window as it is drawn: the sidebar, the toolbar, the path row, the folder as a list or as
// icons, and the line of facts at its foot. It is made from what app.ts holds and made again when
// that changes; presses here only ever call app.ts. A file's name, its path and its words are
// set as text, never as markup.

import { A, back, bringIn, canWrite, cancelRename, forward, go, goTyped, inTheTrash, itemAt, newFile, newFolder, on, open, order, put, rename, renameTo, search, searching, select, selected, setFilter, setGroup, setSort, setView, trash, where, duplicate, download, putBack, purge, undo } from "./app.ts";
import { $, ask, cmd, h, icon, menu, picture, say, some, type MenuItem } from "./dom.ts";
import { host } from "./host.ts";
import { ago, count, iconOf, isPicture, kindOf, shownName, sizeWords, type Item } from "./model/kinds.ts";
import { crumbs, dirOf, inside, inTrash, isStanding, places, titleOf, trashOf, writable } from "./model/paths.ts";
import { renameRange } from "./model/names.ts";
import { NONE, boxOf, click, keepIfSelected, marquee, type Box } from "./model/selection.ts";
import { byOf } from "./model/sort.ts";
import { FILES_TYPE, asText, decode, encode, type Carried } from "./model/clipboard.ts";
import type { Group, SortBy } from "./model/state.ts";
import { showInfo, showLook } from "./panels.ts";

const files = () => $("files");
const rowOf = (path: string) => files().querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);

// ── what a file looks like ───────────────────────────────────────────────────


const pictures = new Map<string, string>();
const seen = new IntersectionObserver((entries) => {
	for (const entry of entries) {
		if (!entry.isIntersecting) continue;
		const el = entry.target as HTMLElement;
		seen.unobserve(el);
		const [path, key] = [el.dataset.pic!, el.dataset.key!];
		const show = (url: string) => {
			const img = h("img", { alt: "", draggable: false });
			img.addEventListener("load", () => el.replaceChildren(img));
			img.src = url;
		};
		const had = pictures.get(key);
		if (had) show(had);
		else
			host.picture(path, 256).then(
				(got) => {
					pictures.set(key, got.url);
					if (el.isConnected) show(got.url);
				},
				() => {},
			);
	}
});

/** The small picture of an item: a folder, a file's own icon by its ending, and for a picture a small copy of it once it is read. */
function face(item: Item, size: number): HTMLElement {
	const box = h("span", { class: "face", style: `width:${size}px;height:${size}px` }, picture(item, size));
	if (isPicture(item) && !inTrash(A.home, item.path)) {
		box.dataset.pic = item.path;
		box.dataset.key = `${item.path}@${item.changed}`;
		seen.observe(box);
	}
	return box;
}

const actorName = (id: string | null) => (id ? zimmo.actor(id).name : "");

// ── the sidebar ──────────────────────────────────────────────────────────────

function drawSide() {
	const here = A.view.path;
	const all = places(A.home);
	// the place shown is the deepest one the folder lies in
	const at = searching() ? null : all.filter((p) => inside(here, p.path)).sort((a, b) => b.path.length - a.path.length)[0];
	const list = h("div", { class: "places", role: "list" });
	for (const place of all) {
		const row = h("button", { type: "button", class: `place${at?.path === place.path ? " on" : ""}`, role: "listitem", "aria-current": at?.path === place.path ? "page" : undefined, "data-drop": place.path, onclick: () => go(place.path) }, icon(place.icon, 15, 1.9), h("span", {}, place.label));
		list.append(row);
	}
	// (the top of the sidebar, around the window's buttons, is a part the window is dragged by)
	$("side").replaceChildren(h("div", { class: "z-grab", "data-z-drag": true }), h("h2", {}, "Places"), list);
}

// ── the toolbar and the path row ─────────────────────────────────────────────

const tool = (name: string, label: string, run: (e: MouseEvent) => void, more: Record<string, unknown> = {}) => h("button", { type: "button", class: "tb z-tool", title: label, "aria-label": label, onclick: run, ...more }, icon(name, 16, 1.9));

let searchBox: HTMLInputElement;
let typing = 0;

function buildBar() {
	searchBox = h("input", { type: "search", placeholder: "Search", "aria-label": "Search", spellcheck: false, autocomplete: "off" });
	searchBox.addEventListener("input", () => {
		clearTimeout(typing);
		typing = window.setTimeout(() => search(searchBox.value), 220);
	});
	searchBox.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Escape") {
			clearTimeout(typing);
			searchBox.value = "";
			search("");
			files().focus();
		}
		if (e.key === "Enter" || e.key === "ArrowDown") {
			clearTimeout(typing);
			if (searchBox.value !== A.view.query) search(searchBox.value);
			files().focus();
			e.preventDefault();
		}
	});
	const below = (e: MouseEvent) => (e.currentTarget as HTMLElement).getBoundingClientRect();
	$("bar").replaceChildren(
		// groups of controls, each on its own piece of glass, on the line of the window's buttons
		h("span", { class: "z-group" }, tool("panel-left", "Places", () => document.body.classList.toggle("no-side"), { id: "t-side" })),
		h("span", { class: "z-group" }, tool("chevron-left", "Back", back, { id: "t-back" }), tool("chevron-right", "Forward", forward, { id: "t-forward" })),
		h("h1", { id: "title" }),
		h("span", { class: "gap" }),
		h("span", { class: "z-group" }, tool("wand-sparkles", "Made by agents", () => setFilter(A.view.filter === "agents" ? "all" : "agents"), { id: "t-agents", "aria-pressed": "false" })),
		h("span", { class: "z-group seg", role: "group", "aria-label": "View" }, tool("list", "As a list", () => setView("list"), { id: "t-list", "aria-pressed": "false" }), tool("layout-grid", "As icons", () => setView("icons"), { id: "t-icons", "aria-pressed": "false" })),
		h(
			"span",
			{ class: "z-group" },
			tool("arrow-up-down", "Sort and group", (e) => menu(arrangeMenu(), below(e).right, below(e).bottom + 4, "right"), { "aria-haspopup": "menu" }),
			tool("plus", "New", (e) => menu(newMenu(), below(e).right, below(e).bottom + 4, "right"), { id: "t-new", "aria-haspopup": "menu" }),
		),
		// (in a pane short of room the field folds into its magnifier: folders.css)
		h("label", { class: "z-group search", title: "Search" }, icon("search", 13, 2.2), searchBox),
	);
}

const SORTS: [SortBy, string][] = [["name", "Name"], ["kind", "Kind"], ["size", "Size"], ["changed", "Changed"], ["madeBy", "Made by"]];
const GROUPS: [Group, string][] = [["none", "No groups"], ["kind", "Kind"], ["changed", "Changed"], ["madeBy", "Made by"]];

const arrangeMenu = (): MenuItem[] => [
	{ heading: "Sort by" },
	...SORTS.map(([by, label]) => ({ label, tick: A.view.sort.by === by, run: () => setSort(by, A.view.sort.by === by ? undefined : by === "changed" || by === "size" ? "desc" : "asc") })),
	"-",
	{ label: "Ascending", tick: A.view.sort.dir === "asc", run: () => setSort(A.view.sort.by, "asc") },
	{ label: "Descending", tick: A.view.sort.dir === "desc", run: () => setSort(A.view.sort.by, "desc") },
	"-",
	{ heading: "Group by" },
	...GROUPS.map(([group, label]) => ({ label, tick: A.view.group === group, run: () => setGroup(group) })),
];

function newMenu(): MenuItem[] {
	const off = !canWrite();
	return [
		{ label: "New folder", icon: "folder-plus", keys: "⇧⌘N", off, run: () => void newFolder() },
		"-",
		...A.kinds.map((kind) => ({ label: `New ${kindOf({ name: `x${kind.ext}`, kind: "file", app: kind.app }, A.kinds).toLowerCase()}`, icon: iconOf({ name: `x${kind.ext}`, kind: "file" }), off, run: () => void newFile(kind) })),
		"-",
		{ label: "Bring in files from the computer", icon: "upload", off, run: () => $("picker").click() },
	];
}

function drawBar() {
	const v = A.view;
	const set = (id: string, on: boolean) => $(id).setAttribute("aria-pressed", String(on));
	($("t-back") as HTMLButtonElement).disabled = !v.back.length;
	($("t-forward") as HTMLButtonElement).disabled = !v.forward.length;
	set("t-agents", v.filter === "agents");
	set("t-list", v.view === "list");
	set("t-icons", v.view === "icons");
	$("title").textContent = searching() ? "Search" : titleOf(A.home, v.path);
	if (document.activeElement !== searchBox) searchBox.value = v.query;

	// the path: each folder on the way is a way back, and a place to drop
	const path = $("path");
	if (!path.querySelector("input")) {
		const steps = crumbs(A.home, v.path);
		path.replaceChildren(
			...some(...steps.flatMap((c, i) => [
				i ? h("span", { class: "sep", "aria-hidden": "true" }, icon("chevron-right", 11, 2.4)) : null,
				h("button", { type: "button", class: "crumb", "data-drop": c.path, "aria-current": i === steps.length - 1 ? "page" : undefined, onclick: () => go(c.path) }, c.label),
			])),
		);
	}

	// while searching: where to look
	const scope = $("scope");
	scope.hidden = !searching();
	if (searching()) {
		const choice = (label: string, everywhere: boolean) => h("button", { type: "button", class: "chip", "aria-pressed": String(v.everywhere === everywhere), onclick: () => search(v.query, everywhere) }, label);
		scope.replaceChildren(h("span", {}, "Search in"), choice(`“${titleOf(A.home, v.path)}”`, false), choice("Everywhere", true));
	}
}

/** The path row becomes a field to type a path into. */
export function typePath() {
	const path = $("path");
	if (path.querySelector("input")) return;
	const input = h("input", { type: "text", value: where(A.view.path), "aria-label": "Go to a folder", spellcheck: false, autocomplete: "off" });
	let over = false;
	const end = () => {
		if (over) return;
		over = true;
		input.remove();
		drawBar();
	};
	input.addEventListener("keydown", async (e) => {
		e.stopPropagation();
		if (e.key === "Escape") end(), files().focus();
		if (e.key === "Enter" && (await goTyped(input.value))) end(), files().focus();
	});
	input.addEventListener("blur", end);
	path.replaceChildren(input);
	input.focus();
	input.select();
}

// ── the folder ───────────────────────────────────────────────────────────────

function label(item: Item): HTMLElement {
	const name = h("span", { class: "label" }, searching() || inTheTrash() ? item.name : shownName(item.name));
	return name;
}

function listRow(item: Item): HTMLElement {
	const by = byOf(item);
	const name = h("span", { class: "c name" }, face(item, 18), h("span", { class: "words" }, label(item), item.draft ? h("span", { class: "tag" }, "Draft") : null));
	const sub = searching() ? `in ${where(dirOf(item.path))}${item.match === "content" && item.line ? `: ${item.line}` : ""}` : item.trashedFrom ? `was in ${where(dirOf(item.trashedFrom))}` : "";
	if (sub) name.querySelector(".words")!.append(h("span", { class: "sub" }, sub));
	return h(
		"div",
		{ class: `row${sub ? " tall" : ""}`, role: "row", "data-path": item.path, "data-kind": item.kind, draggable: true, "aria-selected": "false" },
		name,
		h("span", { class: "c kind" }, kindOf(item, A.kinds)),
		h("span", { class: "c size" }, item.kind === "file" ? sizeWords(item.size) : ""),
		h("span", { class: "c changed", title: new Date(item.changed).toLocaleString() }, ago(item.changed)),
		h("span", { class: "c by" }, by ? zimmo.avatar(by, 16) : null, by ? h("span", {}, actorName(by)) : null),
	);
}

function tile(item: Item): HTMLElement {
	return h("div", { class: "tile", role: "gridcell", "data-path": item.path, "data-kind": item.kind, draggable: true, "aria-selected": "false", title: item.name }, face(item, 64), label(item));
}

function drawFiles() {
	const box = files();
	const top = box.scrollTop;
	const list = A.view.view === "list";
	box.className = list ? "as-list" : "as-icons";
	box.setAttribute("aria-label", searching() ? "What was found" : titleOf(A.home, A.view.path));
	const parts: Node[] = [];
	if (list) {
		const head = h("div", { class: "head", role: "row" });
		for (const [by, words] of SORTS) {
			const on = A.view.sort.by === by;
			head.append(h("button", { type: "button", class: `c ${by === "madeBy" ? "by" : by}`, role: "columnheader", "aria-sort": on ? (A.view.sort.dir === "asc" ? "ascending" : "descending") : undefined, onclick: () => setSort(by) }, words, on ? icon(A.view.sort.dir === "asc" ? "chevron-up" : "chevron-down", 11, 2.6) : null));
		}
		parts.push(head);
	}
	for (const group of A.groups) {
		if (group.label) parts.push(h("h3", { class: "group" }, group.label, h("span", {}, String(group.items.length))));
		if (list) parts.push(...group.items.map(listRow));
		else parts.push(h("div", { class: "tiles", role: "row" }, ...group.items.map(tile)));
	}
	if (!A.rows.length) {
		const words = A.loading ? "" : (A.error ?? (searching() ? `Nothing found for “${A.view.query}”.` : A.view.filter === "agents" ? "Nothing here was made by an agent." : inTheTrash() ? "The Trash is empty." : "This folder is empty."));
		parts.push(h("p", { class: `empty${A.error ? " wrong" : ""}` }, words));
	}
	box.replaceChildren(...parts);
	box.scrollTop = top;
	drawSelection(false);
	if (A.renaming) drawRename();
	drawStatus();
}

function drawSelection(follow = true) {
	const chosen = new Set(A.sel.paths);
	for (const el of files().querySelectorAll<HTMLElement>("[data-path]")) {
		const on = chosen.has(el.dataset.path!);
		el.classList.toggle("sel", on);
		el.setAttribute("aria-selected", String(on));
	}
	if (follow && A.sel.lead) rowOf(A.sel.lead)?.scrollIntoView({ block: "nearest" });
	drawStatus();
}

function drawStatus() {
	const n = A.rows.length;
	const chosen = selected();
	const size = chosen.reduce((sum, i) => sum + (i.kind === "file" ? (i.size ?? 0) : 0), 0);
	const words = [A.loading ? "Reading…" : count(n), chosen.length ? `${chosen.length} selected${size ? `, ${sizeWords(size)}` : ""}` : "", A.view.filter === "agents" ? "made by agents only" : ""].filter(Boolean).join(", ");
	const parts: Node[] = [h("span", {}, words)];
	for (const up of A.uploads.values()) parts.push(h("span", { class: "up" }, `Bringing in ${up.name}`, h("progress", { max: up.total || 1, value: up.loaded })));
	parts.push(h("span", { class: "gap" }));
	if (inTheTrash() && n) parts.push(h("button", { type: "button", class: "btn small z-button z-small", id: "empty-trash", onclick: () => ask("Empty the Trash?", `${count(n)} will be deleted for good. This cannot be undone.`, "Empty the Trash", () => void purge()) }, "Empty the Trash"));
	if (A.undo.length) parts.push(h("button", { type: "button", class: "btn small z-button z-small", id: "undo", title: `Take back ${A.undo.at(-1)!.words}`, onclick: () => void undo() }, icon("undo-2", 12, 2.2), "Undo"));
	$("status").replaceChildren(...parts);
}

/** The name of the item being renamed becomes a field, its name selected without the ending. */
function drawRename() {
	files().querySelector(".renaming")?.replaceWith();
	for (const el of files().querySelectorAll<HTMLElement>(".label[hidden]")) el.hidden = false;
	const item = A.renaming ? itemAt(A.renaming) : null;
	const row = item ? rowOf(item.path) : null;
	const words = row?.querySelector<HTMLElement>(".label");
	if (!item || !row || !words) return;
	const shown = shownName(item.name);
	const input = h("input", { type: "text", class: "renaming", value: shown, "aria-label": "Name", spellcheck: false, autocomplete: "off" });
	let over = false;
	const commit = async () => {
		if (over) return;
		over = true;
		const problem = await renameTo(item.path, input.value);
		if (problem) {
			say(problem);
			over = false;
			input.focus();
		}
	};
	input.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") void commit();
		if (e.key === "Escape") (over = true), cancelRename(), files().focus();
	});
	input.addEventListener("blur", () => void commit());
	for (const type of ["pointerdown", "dblclick", "click"]) input.addEventListener(type, (e) => e.stopPropagation());
	words.hidden = true;
	words.after(input);
	row.draggable = false;
	input.focus();
	input.setSelectionRange(...renameRange(shown, item.kind !== "file"));
}

// ── menus on the files ───────────────────────────────────────────────────────

export function fileMenu(): MenuItem[] {
	const items = selected();
	const one = items.length === 1 ? items[0]! : null;
	const n = items.length;
	if (!n) {
		return [
			{ label: "New folder", icon: "folder-plus", keys: "⇧⌘N", off: !canWrite(), run: () => void newFolder() },
			...A.kinds.map((kind) => ({ label: `New ${kindOf({ name: `x${kind.ext}`, kind: "file", app: kind.app }, A.kinds).toLowerCase()}`, off: !canWrite(), run: () => void newFile(kind) })),
			"-",
			{ label: "Paste", icon: "clipboard", keys: "⌘V", off: !A.carried || !canWrite(), run: () => A.carried && void put(A.carried, A.view.path) },
			{ label: "Bring in files from the computer", icon: "upload", off: !canWrite(), run: () => $("picker").click() },
			"-",
			{ label: "Get info", icon: "info", keys: "⌘I", off: searching(), run: () => showInfo(A.view.path) },
		];
	}
	if (items.every((i) => inTrash(A.home, i.path))) {
		return [
			{ label: "Put back", icon: "corner-up-left", run: () => void putBack(items) },
			{ label: "Quick look", icon: "eye", keys: "Space", off: !one, run: () => one && showLook(one.path) },
			{ label: "Get info", icon: "info", keys: "⌘I", off: !one, run: () => one && showInfo(one.path) },
			"-",
			{ label: "Delete for good", icon: "trash-2", run: () => ask(n === 1 ? `Delete ${items[0]!.name} for good?` : `Delete ${count(n)} for good?`, "This cannot be undone.", "Delete", () => void purge(items)) },
		];
	}
	const fixed = items.some((i) => isStanding(A.home, i.path));
	const locked = fixed || items.some((i) => !writable(A.home, i.path));
	return [
		{ label: "Open", keys: "⌘O", run: () => void open(items) },
		{ label: "Quick look", icon: "eye", keys: "Space", off: !one, run: () => one && showLook(one.path) },
		{ label: "Get info", icon: "info", keys: "⌘I", off: !one, run: () => one && showInfo(one.path) },
		"-",
		{ label: "Rename", icon: "pencil-line", keys: "Return", off: !one || locked, run: () => rename(one!.path) },
		{ label: "Duplicate", icon: "copy-plus", keys: "⌘D", off: !writable(A.home, dirOf(items[0]!.path)), run: () => void duplicate(items) },
		{ label: "Copy", icon: "copy", keys: "⌘C", run: () => document.execCommand("copy") },
		{ label: "Cut", icon: "scissors", keys: "⌘X", off: locked, run: () => document.execCommand("cut") },
		{ label: "Paste into this folder", icon: "clipboard", keys: "⌘V", off: !A.carried || !canWrite(), run: () => A.carried && void put(A.carried, A.view.path) },
		"-",
		{ label: "Download", icon: "download", off: items.every((i) => i.kind !== "file"), run: () => void download(items) },
		"-",
		{ label: "Move to the Trash", icon: "trash-2", keys: "⌘⌫", off: locked, run: () => void trash(items) },
	];
}

// ── the pointer on the files ─────────────────────────────────────────────────

function pointer() {
	const box = files();
	const pathAt = (target: EventTarget | null) => (target as HTMLElement | null)?.closest?.<HTMLElement>("[data-path]")?.dataset.path ?? null;
	let narrow: string | null = null;

	box.addEventListener("pointerdown", (e) => {
		if (e.button !== 0 || (e.target as HTMLElement).closest("input, .head, button")) return;
		const path = pathAt(e.target);
		box.focus({ preventScroll: true });
		if (A.renaming) return;
		narrow = null;
		if (path) {
			const mods = { toggle: cmd(e), extend: e.shiftKey };
			// a press on one of several selected leaves them be, so they can be dragged together; a plain click narrows to it
			const stay = !mods.toggle && !mods.extend ? keepIfSelected(A.sel, path) : null;
			if (stay) narrow = A.sel.paths.length > 1 ? path : null;
			select(stay ?? click(A.sel, order(), path, mods));
			return;
		}
		// a press on the empty part: a rectangle is dragged over the rows
		const before = cmd(e) || e.shiftKey ? [...A.sel.paths] : [];
		if (!before.length) select(NONE);
		const origin = box.getBoundingClientRect();
		const at = (ev: PointerEvent): [number, number] => [ev.clientX - origin.left + box.scrollLeft, ev.clientY - origin.top + box.scrollTop];
		const [x0, y0] = at(e);
		const boxes = new Map<string, Box>();
		for (const el of box.querySelectorAll<HTMLElement>("[data-path]")) {
			const r = el.getBoundingClientRect();
			boxes.set(el.dataset.path!, { left: r.left - origin.left + box.scrollLeft, top: r.top - origin.top + box.scrollTop, right: r.right - origin.left + box.scrollLeft, bottom: r.bottom - origin.top + box.scrollTop });
		}
		let band: HTMLElement | null = null;
		const move = (ev: PointerEvent) => {
			if (ev.buttons === 0) return end();
			const [x, y] = at(ev);
			if (!band && Math.hypot(x - x0, y - y0) < 4) return;
			band ??= box.appendChild(h("div", { class: "band", "aria-hidden": "true" }));
			const drag = boxOf(x0, y0, x, y);
			band.style.cssText = `left:${drag.left}px;top:${drag.top}px;width:${drag.right - drag.left}px;height:${drag.bottom - drag.top}px`;
			const paths = marquee(order(), boxes, drag, before, before.length > 0);
			select({ paths, anchor: paths[0] ?? null, lead: paths.at(-1) ?? null });
		};
		const end = () => {
			band?.remove();
			box.removeEventListener("pointermove", move);
			box.removeEventListener("pointerup", end);
			box.removeEventListener("pointercancel", end);
		};
		box.setPointerCapture(e.pointerId);
		box.addEventListener("pointermove", move);
		box.addEventListener("pointerup", end);
		box.addEventListener("pointercancel", end);
	});
	box.addEventListener("click", (e) => {
		const path = pathAt(e.target);
		if (path && narrow === path && !cmd(e) && !e.shiftKey) select(click(A.sel, order(), path));
		narrow = null;
	});
	box.addEventListener("dblclick", (e) => {
		const path = pathAt(e.target);
		const item = path ? itemAt(path) : null;
		if (item && !A.renaming && !cmd(e) && !e.shiftKey) void open([item]);
	});
	box.addEventListener("contextmenu", (e) => {
		e.preventDefault();
		const path = pathAt(e.target);
		if (path && !A.sel.paths.includes(path)) select(click(A.sel, order(), path));
		if (!path) select(NONE);
		menu(fileMenu(), e.clientX, e.clientY);
	});
}

// ── dragging: files to folders, and files in from the computer ───────────────

function dragging() {
	let lit: HTMLElement | null = null;
	const light = (el: HTMLElement | null) => {
		if (lit === el) return;
		lit?.classList.remove("drop");
		lit = el;
		lit?.classList.add("drop");
	};
	/** The folder a drop here would go into, and the element that shows it. */
	const target = (e: DragEvent): { dir: string; el: HTMLElement } | null => {
		const el = e.target as HTMLElement | null;
		const place = el?.closest?.<HTMLElement>("[data-drop]");
		if (place) return { dir: place.dataset.drop!, el: place };
		const row = el?.closest?.<HTMLElement>('[data-path][data-kind="folder"]');
		if (row && !inTheTrash()) return { dir: row.dataset.path!, el: row };
		if (el?.closest?.("#files") && !searching()) return { dir: A.view.path, el: files() };
		return null;
	};
	const ours = (e: DragEvent) => e.dataTransfer?.types.includes(FILES_TYPE) ?? false;
	const theirs = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;

	document.addEventListener("dragstart", (e) => {
		const path = (e.target as HTMLElement).closest?.<HTMLElement>("[data-path]")?.dataset.path;
		if (!path || !e.dataTransfer || A.renaming) return e.preventDefault();
		const paths = A.sel.paths.includes(path) ? A.sel.paths : [path];
		const carried: Carried = { op: "cut", paths };
		e.dataTransfer.setData(FILES_TYPE, encode(carried));
		e.dataTransfer.setData("text/plain", asText(carried));
		e.dataTransfer.effectAllowed = "copyMove";
		dragged = carried;
		if (paths.length > 1) {
			const ghost = h("div", { class: "ghost" }, count(paths.length));
			document.body.append(ghost);
			e.dataTransfer.setDragImage(ghost, 12, 12);
			setTimeout(() => ghost.remove());
		}
	});
	document.addEventListener("dragend", () => ((dragged = null), light(null)));
	document.addEventListener("dragover", (e) => {
		if (!ours(e) && !theirs(e)) return;
		const to = target(e);
		// a thing is not dropped onto itself, nor into the folder it is already in (unless it is copied)
		const own = dragged && to && (dragged.paths.includes(to.dir) || (!e.altKey && to.el === files() && dragged.paths.every((p) => dirOf(p) === to.dir)));
		if (!to || own || !writable(A.home, to.dir) || to.dir === trashOf(A.home)) return light(null);
		e.preventDefault();
		e.dataTransfer!.dropEffect = theirs(e) || e.altKey ? "copy" : "move";
		light(to.el);
	});
	document.addEventListener("dragleave", (e) => e.relatedTarget === null && light(null));
	document.addEventListener("drop", (e) => {
		const to = target(e);
		light(null);
		if (!to || (!ours(e) && !theirs(e))) return;
		e.preventDefault();
		const carried = decode(e.dataTransfer?.getData(FILES_TYPE));
		if (carried) return void put({ op: e.altKey ? "copy" : "cut", paths: carried.paths }, to.dir);
		const brought = [...(e.dataTransfer?.files ?? [])];
		if (brought.length) void bringIn(brought, to.dir);
	});
}
let dragged: Carried | null = null;

// ── copy, cut and paste ──────────────────────────────────────────────────────

function clipboard() {
	const inField = (e: Event) => !!(e.target as HTMLElement).closest?.("input, textarea");
	const take = (e: ClipboardEvent, op: "cut" | "copy") => {
		if (inField(e) || !A.sel.paths.length) return;
		e.preventDefault();
		if (op === "cut" && selected().some((i) => isStanding(A.home, i.path) || !writable(A.home, i.path))) return say("That cannot be moved");
		A.carried = { op, paths: [...A.sel.paths] };
		e.clipboardData?.setData(FILES_TYPE, encode(A.carried));
		e.clipboardData?.setData("text/plain", asText(A.carried));
		say(`${count(A.carried.paths.length)} ${op === "cut" ? "ready to move" : "copied"}`);
	};
	addEventListener("copy", (e) => take(e, "copy"));
	addEventListener("cut", (e) => take(e, "cut"));
	addEventListener("paste", (e) => {
		if (inField(e)) return;
		e.preventDefault();
		const brought = [...(e.clipboardData?.files ?? [])];
		if (brought.length) return void bringIn(brought);
		const carried = decode(e.clipboardData?.getData(FILES_TYPE)) ?? A.carried;
		if (!carried) return say("Nothing to paste");
		if (!canWrite()) return say("Nothing can be put here");
		void put(carried, A.view.path);
	});
}

// ── together ─────────────────────────────────────────────────────────────────

export function startView() {
	buildBar();
	pointer();
	dragging();
	clipboard();
	const picker = $<HTMLInputElement>("picker");
	picker.addEventListener("change", () => {
		void bringIn([...(picker.files ?? [])]);
		picker.value = "";
	});
	$("path").addEventListener("dblclick", (e) => !(e.target as HTMLElement).closest("button") && typePath());
	on((what) => {
		if (what === "files") drawFiles();
		else if (what === "selection") drawSelection();
		else if (what === "status") drawStatus();
		else if (what === "rename") drawRename();
		else if (what === "view") {
			drawSide();
			drawBar();
			if ((files().className === "as-list") !== (A.view.view === "list")) drawFiles();
		}
	});
	drawSide();
	drawBar();
	drawFiles();
}
