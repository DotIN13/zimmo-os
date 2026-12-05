// Small pieces every part of the page builds with: elements made in one call, icons, a menu
// under the pointer, a question the person answers, and a line of words at the foot.
// Whatever comes from a file (a name, a path, a line of its text) is only ever set as text.

// the system's shared icons, a plain module
import { fileIconUrl, folderIconUrl } from "../../../../system/lib/file-icons.js";
import { ICONS } from "../../../../system/lib/icons.js";
import { MORE } from "./icons-more.ts";

const ALL: Record<string, string> = { ...(ICONS as Record<string, string>), ...MORE };

type Kid = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") node.className = String(v);
		else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v as EventListener);
		else if (k in node && !k.startsWith("aria") && k !== "list") (node as unknown as Record<string, unknown>)[k] = v;
		else node.setAttribute(k, v === true ? "" : String(v));
	}
	node.append(...(kids.filter(Boolean) as Array<Node | string>));
	return node;
}

/**
 * The picture of a thing in a folder: a folder, an app's window, or a file's own icon by its
 * ending (a sheet of paper that says what it is; never the icon of the app that opens it). The
 * drawing is the system's own, shown as a picture; of the name only the ending's letters are in it.
 */
export function picture(item: { name: string; kind: string }, size: number): HTMLSpanElement {
	if (item.kind === "app") {
		const mark = icon("app-window", Math.round(size * 0.82), size > 32 ? 1.5 : 1.8);
		mark.style.color = "#5856d6";
		return mark;
	}
	const span = document.createElement("span");
	span.className = "pic";
	span.style.cssText = `width:${size}px;height:${size}px;background-image:url("${item.kind === "folder" ? folderIconUrl(size) : fileIconUrl(item.name, size)}")`;
	return span;
}

/** An icon of the system's set, as an element. The markup is the icon set's own, never a file's. */
export function icon(name: string, size = 16, stroke = 2): HTMLSpanElement {
	const span = document.createElement("span");
	span.className = "ic";
	span.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ALL[name] ?? ALL.file}</svg>`;
	return span;
}

/** The nodes among these that are there. */
export const some = (...nodes: Kid[]): Array<Node | string> => nodes.filter(Boolean) as Array<Node | string>;

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const mac = /Mac|iPhone|iPad/.test(navigator.platform);
/** A shortcut as this computer writes it. */
export const keys = (s: string) => (mac ? s : s.replace(/⌘/g, "Ctrl ").replace(/⇧/g, "Shift ").replace(/⌥/g, "Alt ").replace(/⌫/g, "Del"));
/** ⌘ on a Mac, Ctrl elsewhere. */
export const cmd = (e: KeyboardEvent | MouseEvent) => (mac ? e.metaKey : e.ctrlKey);

// ── a line of words to the person ────────────────────────────────────────────

let sayTimer = 0;
export function say(words: string) {
	const box = $("say");
	box.textContent = words;
	box.classList.add("on", "z-on");
	clearTimeout(sayTimer);
	sayTimer = window.setTimeout(() => box.classList.remove("on", "z-on"), 4200);
}

/** Says why something failed, in the Core's or the shell's own words. */
export const fail = (err: unknown) => say((err as Error)?.message || "That did not work");

// ── menus ────────────────────────────────────────────────────────────────────

export type MenuItem = { label: string; icon?: string; keys?: string; off?: boolean; tick?: boolean; run: () => void } | { heading: string } | "-";

let openMenu: HTMLElement | null = null;
export const closeMenu = () => (openMenu?.remove(), (openMenu = null));
export const menuOpen = () => openMenu !== null;

/** A menu at a point of the window, or hanging from a control (`align` its right edge to `x`). */
export function menu(items: MenuItem[], x: number, y: number, align: "left" | "right" = "left") {
	closeMenu();
	const box = h("div", { class: "pop z-menu", role: "menu" });
	// two dividers never meet, and none opens or closes the menu
	const shown = items.filter((it, i) => it !== "-" || (i > 0 && i < items.length - 1 && items[i - 1] !== "-"));
	for (const it of shown) {
		if (it === "-") box.append(h("hr"));
		else if ("heading" in it) box.append(h("div", { class: "heading z-heading" }, it.heading));
		else {
			const row = h("button", { type: "button", class: "item z-item", role: it.tick === undefined ? "menuitem" : "menuitemradio", "aria-checked": it.tick === undefined ? undefined : String(it.tick), "aria-disabled": it.off ? "true" : undefined, onclick: () => !it.off && (closeMenu(), it.run()) });
			row.append(it.tick !== undefined ? h("span", { class: "tick" }, it.tick ? icon("check", 13, 2.6) : null) : it.icon ? icon(it.icon, 14) : h("span", { class: "tick" }), h("span", {}, it.label));
			if (it.keys) row.append(h("kbd", {}, keys(it.keys)));
			box.append(row);
		}
	}
	$("pops").append(box);
	const [w, ht] = [box.offsetWidth, box.offsetHeight];
	box.style.left = `${Math.max(6, Math.min(align === "right" ? x - w : x, innerWidth - w - 6))}px`;
	box.style.top = `${Math.max(6, y + ht > innerHeight - 6 ? Math.max(6, innerHeight - ht - 6) : y)}px`;
	openMenu = box;
	box.querySelector<HTMLElement>(".item:not([aria-disabled])")?.focus({ preventScroll: true });
}

addEventListener("pointerdown", (e) => openMenu && !openMenu.contains(e.target as Node) && closeMenu(), true);
addEventListener("blur", closeMenu);
addEventListener(
	"keydown",
	(e) => {
		if (!openMenu) return;
		const rows = [...openMenu.querySelectorAll<HTMLElement>(".item:not([aria-disabled])")];
		const at = rows.indexOf(document.activeElement as HTMLElement);
		if (e.key === "Escape") closeMenu();
		else if (e.key === "ArrowDown") rows[(at + 1) % rows.length]?.focus();
		else if (e.key === "ArrowUp") rows[(at - 1 + rows.length) % rows.length]?.focus();
		else if (e.key !== "Enter" && e.key !== " ") return;
		else return void e.stopPropagation();
		e.preventDefault();
		e.stopPropagation();
	},
	true,
);

// ── a question ───────────────────────────────────────────────────────────────

/** Asks before something that cannot be undone. `yes` runs inside the press that agreed, so the shell hears a real click. */
export function ask(question: string, detail: string, agree: string, yes: () => void) {
	const close = () => layer.remove();
	const go = h("button", { type: "button", class: "btn danger z-button z-danger", onclick: () => (close(), yes()) }, agree);
	const layer = h(
		"div",
		{ class: "ask z-veil", role: "alertdialog", "aria-modal": "true", "aria-label": question, onkeydown: (e: KeyboardEvent) => (e.stopPropagation(), e.key === "Escape" && close()), onpointerdown: (e: Event) => e.target === layer && close() },
		h("div", { class: "card z-card" }, h("h2", {}, question), h("p", {}, detail), h("div", { class: "choices z-choices" }, h("button", { type: "button", class: "btn z-button", onclick: close }, "Cancel"), go)),
	);
	document.body.append(layer);
	go.focus();
}
