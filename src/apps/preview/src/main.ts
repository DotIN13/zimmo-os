// Preview: read, mark up and rearrange PDFs (spec §3.6). This file starts the page: it opens
// the PDF, lays the tools out, gives the page its keys, and follows the file's state as it
// changes here, on another screen or by an agent.
//
// The PDF as it came is one thing (engine.ts reads it, view.ts shows its pages); what is put on
// it is another, small and in the file's state (model.ts, marks.ts, links.ts); the pages
// themselves are changed in pages.ts; the sidebar is side.ts, finding is find.ts, and what an
// agent can ask for is actions.ts.

import "./preview.css";
import { startActions } from "./actions.ts";
import { $, ask, closeMenu, cmd, focusOn, h, iconButton, menu, menuOpen, say } from "./dom.ts";
import { open, type Pdf } from "./engine.ts";
import { clearFind, F, find, onFind, startFind, step } from "./find.ts";
import { icon, type IconName } from "./icons.ts";
import { clearLinks, fieldsChanged, goneChanged, scan, startLinks } from "./links.ts";
import { askSignature, M, markKey, onMarks, placeInspector, redo, refresh, select, setTool, startMarks, undo, type Tool } from "./marks.ts";
import { COLORS, marksOf, type State } from "./model.ts";
import { extract, toBase64, turn } from "./pages.ts";
import { chosen, chooseFile, pagesMenu, resetSide, S, setOpen, setTab, startSide, type Tab } from "./side.ts";
import { clear, current, fitTo, goTo, onPage, onScroll, onZoom, setScale, setTurns, show, startView, V, zoomBy, zoomPercent, type Fit } from "./view.ts";

const state = () => zimmo.state as State;

// ── opening the PDF ──────────────────────────────────────────────────────────

let shown = ""; // the PDF on screen: the name its bytes have in the Core
let pdf: Pdf | null = null;
let opening = 0;
let wanted = ""; // the PDF being opened, so a second word of the same state does not open it twice
let failed = ""; // a PDF that could not be opened: not tried again (nor its password asked again) until the file changes

/** Opens the PDF the state names, keeping the place being read when it is the same file's pages changed. */
async function load(keep: boolean) {
	const blob = state().blob;
	if (blob === shown || blob === wanted || blob === failed) return;
	wanted = blob;
	V.loading = true;
	const mine = ++opening;
	const at = keep ? current() : 1;
	const scale = V.scale;
	const fit = V.fit;
	say(shown ? "" : "Opening", 0);
	try {
		const res = await fetch(`@base?blob=${blob}`);
		if (!res.ok) throw new Error("The file could not be read");
		const bytes = new Uint8Array(await res.arrayBuffer());
		let password: string | null = null;
		const next = await open(bytes, async (wrong) => (password = await ask("This PDF is locked", { type: "password", hint: "Password", ok: "Open", note: wrong ? "That was not its password. Try again." : "Type its password to open it." })));
		if (mine !== opening) return void next.loadingTask.destroy();
		// the Core is given the password that opened it: marks can then be written into the PDF, enciphered as it is
		if (password !== null) void zimmo.host("unlock", { password }).catch(() => {});
		const old = pdf;
		pdf = next;
		shown = blob;
		clear();
		clearLinks();
		clearFind();
		$("blank").hidden = true;
		if (keep) {
			V.fit = fit;
			V.scale = scale;
		}
		wanted = "";
		const ready = show(next, state());
		// once the sheets are there: the sidebar, the PDF's own annotations, and the place that was being read
		onceLaid(() => {
			resetSide();
			void scan();
			if (keep && at > 1) goTo(Math.min(at, next.numPages));
			V.loading = false;
		});
		await ready;
		void old?.loadingTask.destroy();
		say("");
		refresh();
		drawBar();
	} catch (err) {
		if (mine !== opening) return;
		wanted = "";
		failed = blob;
		V.loading = false;
		say("");
		const locked = (err as Error)?.name === "PasswordException" || /password/i.test(String((err as Error)?.message));
		clear();
		shown = "";
		$("blank").replaceChildren(h("strong", {}, "This PDF could not be opened"), h("span", {}, locked ? "It is locked, and was not given its password." : String((err as Error)?.message ?? err)));
		$("blank").hidden = false;
	}
}
/** Runs once the sheets are on the page (their sizes are known a moment after the PDF opens). */
function onceLaid(fn: () => void) {
	const wait = () => (V.slots.length ? fn() : requestAnimationFrame(wait));
	requestAnimationFrame(wait);
}

// ── the tools along the top ──────────────────────────────────────────────────

const TOOLS: { tool: Tool; icon: IconName; label: string; key: string }[] = [
	{ tool: "highlight", icon: "highlight", label: "Highlight", key: "H" },
	{ tool: "underline", icon: "underline", label: "Underline", key: "U" },
	{ tool: "strike", icon: "strike", label: "Strike through", key: "S" },
	{ tool: "pen", icon: "pen", label: "Pen", key: "P" },
	{ tool: "marker", icon: "marker", label: "Highlighter pen", key: "M" },
	{ tool: "text", icon: "text", label: "Text", key: "T" },
	{ tool: "note", icon: "note", label: "Note", key: "N" },
];
const SHAPES: { tool: Tool; icon: IconName; label: string; key: string }[] = [
	{ tool: "rect", icon: "rect", label: "Box", key: "R" },
	{ tool: "ellipse", icon: "ellipse", label: "Oval", key: "O" },
	{ tool: "line", icon: "line", label: "Line", key: "L" },
	{ tool: "arrow", icon: "arrow", label: "Arrow", key: "A" },
];
const pick = (tool: Tool) => setTool(M.tool === tool ? "read" : tool);

/** The row of tools, made once: a press must never land on a button that is being replaced. */
function buildBar() {
	const page = h("input", { type: "text", inputmode: "numeric", "aria-label": "Page", id: "page-n" });
	page.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") {
			const to = parseInt(page.value, 10);
			if (to >= 1 && to <= V.slots.length) goTo(to);
			page.blur();
		}
		if (e.key === "Escape") page.blur();
	});
	page.addEventListener("focus", () => page.select());
	page.addEventListener("blur", () => (page.value = String(current())));
	const toolButton = (t: (typeof TOOLS)[number]) => iconButton(t.icon, `${t.label} (${t.key})`, () => pick(t.tool), { "data-tool": t.tool });
	// groups of controls, each on its own piece of glass, on the line of the window's buttons; the
	// file's name has what room is left between them
	const group = (...kids: Node[]) => h("span", { class: "z-group" }, ...kids);
	$("bar").replaceChildren(
		group(iconButton("side", "Sidebar", () => (setOpen(!S.open), drawBar(), keepView()), { id: "side-toggle" })),
		group(
			iconButton("zoomOut", "Zoom out", () => zoomBy(1 / 1.2)),
			h("button", { type: "button", class: "zoom", id: "zoom", "aria-label": "Zoom", title: "Zoom", onClick: (e: MouseEvent) => zoomMenu(e.currentTarget as HTMLElement) }),
			iconButton("zoomIn", "Zoom in", () => zoomBy(1.2)),
		),
		group(h("span", { class: "where" }, page, h("span", { id: "page-of" }))),
		h("span", { class: "grow", id: "title", "aria-hidden": "true" }),
		group(
		...TOOLS.slice(0, 3).map(toolButton),
		h("hr", {}),
		...TOOLS.slice(3, 5).map(toolButton),
		iconButton("shapes", "Shapes", (e) => menu(e.currentTarget as HTMLElement, SHAPES.map((s) => ({ label: s.label, icon: s.icon, hint: s.key, checked: M.tool === s.tool, run: () => pick(s.tool) })), "Shapes"), { "data-tool": "shapes", "aria-haspopup": "menu" }),
		...TOOLS.slice(5).map(toolButton),
		iconButton("sign", "Signature", (e) => signMenu(e.currentTarget as HTMLElement), { "data-tool": "sign", "aria-haspopup": "menu" }),
		),
		group(iconButton("find", "Find (⌘F)", () => openFind(), { id: "find" }), iconButton("more", "More", (e) => moreMenu(e.currentTarget as HTMLElement), { "aria-haspopup": "menu", id: "more" })),
	);
}

/** Brings the row of tools up to date: which tool is in the hand, the zoom, the page. */
function drawBar() {
	const n = V.slots.length;
	const field = $<HTMLInputElement>("page-n");
	if (document.activeElement !== field) field.value = n ? String(current()) : "";
	$("page-of").textContent = `of ${n || ""}`;
	$("zoom").textContent = `${zoomPercent()}%`;
	const side = $("side-toggle");
	side.setAttribute("aria-pressed", String(S.open));
	side.setAttribute("aria-label", S.open ? "Hide the sidebar" : "Show the sidebar");
	side.title = S.open ? "Hide the sidebar" : "Show the sidebar";
	const shape = SHAPES.find((s) => s.tool === M.tool);
	for (const button of $("bar").querySelectorAll<HTMLElement>("button[data-tool]")) {
		const tool = button.dataset.tool!;
		button.setAttribute("aria-pressed", String(tool === "shapes" ? !!shape : M.tool === tool));
		if (tool === "shapes" && button.dataset.shows !== (shape?.icon ?? "shapes")) {
			button.dataset.shows = shape?.icon ?? "shapes";
			button.innerHTML = icon(shape?.icon ?? "shapes");
		}
	}
	$("find").setAttribute("aria-pressed", String(!$("findbar").hidden));
	drawOptions();
}

/** Under the tools: the colour and the weight the tool in hand draws with. */
function drawOptions() {
	const bar = $("options");
	const tool = M.tool;
	if (tool === "read" || tool === "sign") {
		bar.hidden = true;
		return void room(false);
	}
	const name = [...TOOLS, ...SHAPES].find((t) => t.tool === tool)?.label ?? "";
	const made: HTMLElement[] = [h("span", { class: "name" }, name)];
	for (const [label, color] of Object.entries(COLORS)) {
		if ((tool === "highlight" || tool === "marker") && label === "ink") continue;
		made.push(h("button", { type: "button", class: "dot", "aria-label": `Colour ${label}`, title: label[0]!.toUpperCase() + label.slice(1), "aria-pressed": String(M.color[tool] === color), style: `--dot:${color}`, onClick: () => ((M.color[tool] = color), drawOptions(), keepView()) }));
	}
	if (tool in M.width && tool !== "marker") {
		made.push(h("hr", {}));
		for (const [label, w] of [["Thin", 1], ["Medium", 2], ["Thick", 4]] as const) made.push(h("button", { type: "button", class: "weight", "aria-label": `${label} line`, title: `${label} line`, "aria-pressed": String(M.width[tool] === w), onClick: () => ((M.width[tool] = w), drawOptions()) }, h("i", { style: `height:${w + 0.5}px` })));
	}
	if (tool === "text") {
		made.push(h("hr", {}));
		for (const [label, size] of [["Small", 10], ["Medium", 14], ["Large", 20], ["Huge", 32]] as const) made.push(h("button", { type: "button", class: "size", "aria-label": `${label} text`, title: `${label} text`, "aria-pressed": String(M.size === size), style: `font-size:${9 + size / 4}px`, onClick: () => ((M.size = size), drawOptions()) }, "A"));
	}
	const hint = tool === "highlight" || tool === "underline" || tool === "strike" ? "Select words to mark them" : tool === "text" ? "Press where the words go" : tool === "note" ? "Press where the note goes" : "Draw on a page";
	made.push(h("span", { class: "grow" }), h("span", { class: "hint" }, hint), h("button", { type: "button", class: "word", onClick: () => setTool("read") }, "Done"));
	bar.replaceChildren(...made);
	bar.hidden = false;
	room(true);
}

const ROOM = 40;
let roomy = false;
/**
 * The bar of a tool lies over the top of the pages. So that it never hides the top of the first
 * page, the pages get that much room above them while it is there, and the scroll moves by the
 * same amount in the same breath: what is being read stays where it is on the screen.
 */
function room(on: boolean) {
	if (on === roomy) return;
	roomy = on;
	const box = $("pages");
	const was = box.scrollTop;
	$("stack").style.paddingTop = on ? `${18 + ROOM}px` : "";
	if (was > 0 || !on) box.scrollTop = Math.max(0, was + (on ? ROOM : -ROOM));
}

function zoomMenu(at: HTMLElement) {
	const set = (percent: number) => setScale((96 / 72) * (percent / 100));
	menu(
		at,
		[
			{ label: "Fit the width", checked: V.fit === "width", hint: "⌘9", run: () => fitTo("width") },
			{ label: "Fit a page", checked: V.fit === "page", hint: "⌘8", run: () => fitTo("page") },
			{ label: "True size", checked: V.fit === "none" && zoomPercent() === 100, hint: "⌘0", run: () => fitTo("none") },
			"-",
			...[50, 75, 125, 150, 200, 400].map((p) => ({ label: `${p}%`, run: () => set(p) })),
		],
		"Zoom",
	);
}

function signMenu(at: HTMLElement) {
	menu(
		at,
		[
			{ label: "Place my signature", icon: "sign", disabled: !M.signature, run: () => (setTool("sign"), say("Press on a page to place your signature", 6000)) },
			{ label: M.signature ? "Draw a new signature…" : "Draw my signature…", icon: "pen", run: () => askSignature((sig) => void zimmo.host("view", { scope: "app", set: { signature: sig } }).catch(() => {})) },
		],
		"Signature",
	);
}

function moreMenu(at: HTMLElement) {
	const ns = chosen();
	menu(
		at,
		[
			{ label: "Undo", icon: "undo", hint: "⌘Z", disabled: !M.undo.length, run: undo },
			{ label: "Redo", icon: "redo", hint: "⇧⌘Z", disabled: !M.redo.length, run: redo },
			"-",
			{ label: "Turn left", icon: "turnLeft", hint: "⌘L", run: () => turn(ns, -90) },
			{ label: "Turn right", icon: "turnRight", hint: "⌘R", run: () => turn(ns, 90) },
			{ label: "Pages…", icon: "pages", run: () => (setOpen(true), setTab("pages"), drawBar(), pagesMenu($("pages-more"))) },
			{ label: "Add a PDF or a picture…", icon: "insert", run: () => chooseFile(ns.at(-1) ?? V.slots.length) },
			"-",
			{ label: "Save these pages as a new PDF", icon: "extract", run: () => void extract(ns) },
			{ label: "Download", icon: "download", run: () => void download() },
			"-",
			{ label: "About this PDF", icon: "file", run: () => void about() },
		],
		"More",
	);
}

/** The file as it is on disk, marks and all, to the computer. */
async function download() {
	try {
		const res = await fetch(`@file?rev=${zimmo.rev}&t=${Date.now()}`);
		const bytes = new Uint8Array(await res.arrayBuffer());
		await zimmo.host("download", { name: zimmo.init?.title ?? "Document.pdf", base64: toBase64(bytes), type: "application/pdf" });
	} catch (err) {
		say(`Not downloaded: ${(err as Error).message}`);
	}
}

async function about() {
	if (!pdf) return;
	const meta = await pdf.getMetadata().catch(() => null);
	const info = (meta?.info ?? {}) as Record<string, unknown>;
	const first = V.slots[0];
	const size = state().size;
	const lines = [
		info.Title ? `Title: ${String(info.Title)}` : null,
		info.Author ? `Author: ${String(info.Author)}` : null,
		`${V.slots.length} ${V.slots.length === 1 ? "page" : "pages"}${first ? `, ${Math.round((first.pts[0] / 72) * 25.4)} by ${Math.round((first.pts[1] / 72) * 25.4)} mm` : ""}`,
		`${size > 1_000_000 ? `${(size / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1000))} KB`}${info.PDFFormatVersion ? `, PDF ${String(info.PDFFormatVersion)}` : ""}`,
		`${marksOf(state()).length} marks`,
	].filter(Boolean);
	say(lines.join(", "), 9000);
}

// ── finding ──────────────────────────────────────────────────────────────────

let findTimer = 0;
function openFind() {
	const bar = $("findbar");
	if (!bar.hidden) return void bar.querySelector("input")?.focus();
	const input = h("input", { type: "search", placeholder: "Find in this PDF", "aria-label": "Find in this PDF", value: F.query });
	input.addEventListener("input", () => {
		clearTimeout(findTimer);
		findTimer = window.setTimeout(() => void find(input.value), 160);
	});
	input.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
		if (e.key === "Escape") closeFind();
		if (cmd(e) && e.key.toLowerCase() === "g") {
			e.preventDefault();
			step(e.shiftKey ? -1 : 1);
		}
	});
	bar.replaceChildren(input, h("span", { class: "count", id: "find-count", "aria-live": "polite" }), iconButton("up", "The match before", () => step(-1)), iconButton("down", "The next match", () => step(1)), iconButton("close", "Close", closeFind));
	bar.hidden = false;
	drawBar();
	input.focus();
	input.select();
	if (F.query) void find(F.query);
}
function closeFind() {
	$("findbar").hidden = true;
	void find("");
	drawBar();
	focusOn($("pages"));
}
function drawFind() {
	const el = document.getElementById("find-count");
	if (!el) return;
	el.textContent = !F.query.trim() ? "" : F.searching && !F.matches.length ? "Looking" : F.matches.length ? `${F.now + 1} of ${F.matches.length}` : "Not found";
}

// ── the keys ─────────────────────────────────────────────────────────────────

function key(e: KeyboardEvent) {
	const target = e.target as HTMLElement;
	if (target.closest?.("input, textarea, select") || document.querySelector(".ask")) return;
	if (menuOpen()) return;
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	const done = () => e.preventDefault();
	if (cmd(e)) {
		if (k === "f") return done(), openFind();
		if (k === "g") return done(), step(e.shiftKey ? -1 : 1);
		if (k === "z") return done(), e.shiftKey ? redo() : undo();
		if (k === "=" || k === "+") return done(), zoomBy(1.2);
		if (k === "-") return done(), zoomBy(1 / 1.2);
		if (k === "0") return done(), fitTo("none");
		if (k === "9") return done(), fitTo("width");
		if (k === "8") return done(), fitTo("page");
		if (k === "l") return done(), turn(chosen(), -90);
		if (k === "r") return done(), turn(chosen(), 90);
		return;
	}
	if (e.altKey) return;
	if (markKey(e)) return done();
	if (k === "Escape") {
		if (!$("findbar").hidden) return closeFind();
		if (M.tool !== "read") return setTool("read");
		if (M.selected) return select(null);
		return void getSelection()?.removeAllRanges();
	}
	const box = $("pages");
	if (k === "Home") return done(), goTo(1);
	if (k === "End") return done(), goTo(V.slots.length);
	if (k === "PageDown" || (k === " " && !e.shiftKey)) return done(), box.scrollBy({ top: box.clientHeight * 0.9 });
	if (k === "PageUp" || (k === " " && e.shiftKey)) return done(), box.scrollBy({ top: -box.clientHeight * 0.9 });
	if (k === "ArrowDown") return done(), box.scrollBy({ top: 60 });
	if (k === "ArrowUp") return done(), box.scrollBy({ top: -60 });
	if (k === "ArrowRight") return done(), goTo(current() + 1);
	if (k === "ArrowLeft") return done(), goTo(current() - 1);
	if (k === "v") return setTool("read");
	const tool = [...TOOLS, ...SHAPES].find((t) => t.key.toLowerCase() === k);
	if (tool) return done(), pick(tool.tool);
}

// ── what is remembered of how the file was left ──────────────────────────────

let keepTimer = 0;
/** Keeps the page, the zoom and the sidebar for this file on this computer, a moment after they settle. */
function keepView() {
	clearTimeout(keepTimer);
	keepTimer = window.setTimeout(() => void zimmo.host("view", { set: { page: current(), scale: Math.round(V.scale * 1000) / 1000, fit: V.fit, side: S.open, tab: S.tab, colors: M.color } }).catch(() => {}), 600);
}

// ── start ────────────────────────────────────────────────────────────────────

interface Kept {
	page?: number;
	scale?: number;
	fit?: Fit;
	side?: boolean;
	tab?: Tab;
	colors?: Record<string, string>;
}

async function start() {
	const init = await zimmo.ready;
	startView();
	startMarks();
	startLinks();
	startSide();
	startFind();
	startActions();
	buildBar();
	// (the file's name sits in the bar, in the room its groups leave)
	$("title").textContent = init.title.replace(/\.pdf$/i, "");
	onMarks(drawBar);
	onFind(drawFind);
	onZoom(() => {
		const el = document.getElementById("zoom");
		if (el) el.textContent = `${zoomPercent()}%`;
		placeInspector();
		keepView();
	});
	let last = 0;
	onScroll(() => {
		const at = current();
		if (at === last) return;
		last = at;
		const field = document.getElementById("page-n") as HTMLInputElement | null;
		if (field && document.activeElement !== field) field.value = String(at);
		keepView();
	});
	onPage((slot) => slot.n === 1 && drawBar());
	addEventListener("keydown", key);
	addEventListener("pointerdown", (e) => !(e.target as HTMLElement).closest?.(".menu") && closeMenu(), true);

	// how the file was left, and what is kept for the app (the signature)
	const kept = (await zimmo.host<{ view: Kept | null }>("view").catch(() => null))?.view;
	const mine = (await zimmo.host<{ view: { signature?: typeof M.signature } | null }>("view", { scope: "app" }).catch(() => null))?.view;
	if (mine?.signature?.paths?.length) M.signature = mine.signature;
	if (kept?.colors) Object.assign(M.color, kept.colors);
	if (kept?.fit) V.fit = kept.fit;
	if (kept?.scale && kept.fit === "none") V.scale = kept.scale;
	if (kept?.tab) S.tab = kept.tab;
	// the sidebar as it was left; for a PDF opened the first time, closed until it is known to have more than one page
	setOpen(kept?.side ?? false);
	drawBar();

	zimmo.expose({ describe: () => `${init.title}: ${V.slots.length} pages, ${marksOf(state()).length} marks, on page ${V.slots.length ? current() : 1}`.slice(0, 79) });
	zimmo.onChange(() => {
		void load(true);
		setTurns(state().turns);
		goneChanged();
		fieldsChanged();
		refresh();
	});
	goneChanged();
	await load(false);
	if (kept?.side === undefined && V.slots.length > 1 && innerWidth > 640) {
		setOpen(true);
		drawBar();
	}
	if (kept?.page && kept.page > 1) goTo(Math.min(kept.page, V.slots.length));
	// the keys go to the pages, when the person is here to give them (a page may not take the
	// keyboard by itself in a window nobody has pressed in)
	focusOn($("pages"));
}

void start();
