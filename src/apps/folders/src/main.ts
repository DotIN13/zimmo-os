// Folders: the file manager (spec §3.6). This file starts the page, gives it the keyboard, and
// answers the actions only a page can carry out (the quick look, Get info, going back).
// What the window holds is in app.ts, how it is drawn in view.ts, the two panels in panels.ts.

import "./folders.css";
import { A, back, canWrite, duplicate, forward, inTheTrash, load, newFolder, on, open, order, purge, putBack, rename, search, searching, select, selected, setView, start, trash, undo, up } from "./app.ts";
import { $, ask, cmd, menuOpen } from "./dom.ts";
import { shownName, count } from "./model/kinds.ts";
import { NONE, all, gridStep, leadIndex, move } from "./model/selection.ts";
import { typeAhead } from "./model/sort.ts";
import { closeInfo, closeLook, infoFollows, infoOpen, lookOpen, lookStep, showInfo, showLook } from "./panels.ts";
import { startView, typePath } from "./view.ts";

// ── the keyboard ─────────────────────────────────────────────────────────────

let typed = "";
let typedAt = 0;

/** How many tiles there are in a row of the icons, read off where they are drawn. */
function columns(): number {
	const tiles = [...document.querySelectorAll<HTMLElement>("#files .tile")];
	if (tiles.length < 2) return 1;
	const top = tiles[0]!.offsetTop;
	const n = tiles.findIndex((t) => t.offsetTop !== top);
	return n < 0 ? tiles.length : n;
}

function key(e: KeyboardEvent) {
	if ((e.target as HTMLElement).closest?.("input, textarea, select") || menuOpen() || document.querySelector(".ask")) return;
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	const mod = cmd(e);
	const done = () => e.preventDefault();
	const rows = order();
	const at = leadIndex(A.sel, rows);

	if (lookOpen()) {
		if (k === " " || k === "Escape") return done(), closeLook();
		if (k === "ArrowDown" || k === "ArrowRight") return done(), lookStep(1);
		if (k === "ArrowUp" || k === "ArrowLeft") return done(), lookStep(-1);
		if (k === "Enter") return done(), closeLook(), void open();
		return;
	}
	if (mod && k === "z") return done(), void undo();
	if (mod && k === "a") return done(), select(all(rows));
	if (mod && k === "f") return done(), $("bar").querySelector<HTMLInputElement>("input")?.focus();
	if (mod && k === "i") return done(), void showInfo(A.sel.lead ?? A.view.path);
	if (mod && k === "d") return done(), void (selected().length && duplicate());
	if (mod && k === "o") return done(), void open();
	if (mod && e.shiftKey && k === "n") return done(), void newFolder();
	if (mod && e.shiftKey && k === "g") return done(), typePath();
	if (mod && k === "1") return done(), setView("list");
	if (mod && k === "2") return done(), setView("icons");
	if (mod && k === "[") return done(), back();
	if (mod && k === "]") return done(), forward();
	if (mod && k === "ArrowUp") return done(), up();
	if (mod && k === "ArrowDown") return done(), void open();
	if ((mod && k === "Backspace") || k === "Delete") {
		done();
		const items = selected();
		if (!items.length) return;
		if (inTheTrash()) return ask(items.length === 1 ? `Delete ${items[0]!.name} for good?` : `Delete ${count(items.length)} for good?`, "This cannot be undone.", "Delete", () => void purge(items));
		return void trash(items);
	}
	if (mod) return; // copy, cut and paste are the browser's own events (view.ts)
	if (k === "Escape") {
		if (infoOpen()) return closeInfo();
		if (searching()) return search("");
		return select(NONE);
	}
	if (k === " ") return done(), void (A.sel.lead && showLook());
	if (k === "Enter") return done(), inTheTrash() ? void putBack() : rename();
	if (k === "F2") return done(), rename();
	if (k === "Home") return done(), select(move(A.sel, rows, 0, e.shiftKey));
	if (k === "End") return done(), select(move(A.sel, rows, rows.length - 1, e.shiftKey));
	if (k.startsWith("Arrow")) {
		done();
		if (A.view.view === "icons" && !searching()) return select(move(A.sel, rows, gridStep(at, k as "ArrowLeft", columns(), rows.length), e.shiftKey));
		if (k === "ArrowDown") return select(move(A.sel, rows, at + 1, e.shiftKey));
		if (k === "ArrowUp") return select(move(A.sel, rows, at < 0 ? rows.length - 1 : at - 1, e.shiftKey));
		return;
	}
	// letters jump to a name
	if (e.key.length === 1 && !e.altKey) {
		const now = Date.now();
		typed = now - typedAt > 900 ? e.key : typed + e.key;
		typedAt = now;
		const found = typeAhead(A.rows.map((i) => shownName(i.name)), typed, at);
		if (found >= 0) select(move(A.sel, rows, found));
	}
}

// ── start ────────────────────────────────────────────────────────────────────

void start().then(() => {
	startView();
	addEventListener("keydown", key);
	on((what) => what === "selection" && infoFollows());
	if (innerWidth < 520) document.body.classList.add("no-side");

	// what the Core asks this page to do (actions.json, "page": true)
	zimmo.onAction("up", () => void up());
	zimmo.onAction("back", () => void back());
	zimmo.onAction("forward", () => void forward());
	zimmo.onAction("quick_look", async (input) => {
		if (input.close) return closeLook(), { value: { shown: null } };
		const path = typeof input.path === "string" ? input.path : (A.sel.lead ?? undefined);
		return { value: { path: path ?? null, shows: await showLook(path) } };
	});
	zimmo.onAction("info", async (input) => ({ value: await showInfo(typeof input.path === "string" ? input.path : (A.sel.lead ?? A.view.path)) }));
	zimmo.onAction("refresh", async () => {
		await load();
		return { value: { path: A.view.path, names: A.rows.map((i) => i.name), writable: canWrite() } };
	});
	// The keyboard is taken as the window opens only when the person is in it: a window's page may
	// not take it by itself, and the browser says so in the console when one tries.
	if (document.hasFocus() || (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive) $("files").focus({ preventScroll: true });
});
