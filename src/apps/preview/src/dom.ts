// Small things every part of the page uses: finding and making elements, a word to the person,
// a menu, a question.

import { icon, type IconName } from "./icons.ts";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Child = Node | string | null | undefined | false;
type Props = Record<string, string | number | boolean | null | undefined | ((e: never) => void)>;

/** An element: its tag, its attributes (`on…` are listeners, `html` is markup of our own making), its children. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === null || value === undefined || value === false) continue;
		if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
		else if (key === "html") el.innerHTML = String(value);
		else if (key === "class") el.className = String(value);
		else el.setAttribute(key, value === true ? "" : String(value));
	}
	el.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
	return el;
}

/** A button that is an icon: it says what it does to a screen reader and on hover. */
export function iconButton(name: IconName, label: string, onClick: (e: MouseEvent) => void, more: Props = {}) {
	return h("button", { type: "button", class: "icon z-tool", "aria-label": label, title: label, html: icon(name), onClick, ...more });
}

/**
 * Gives an element the keyboard, when the person is here to mean it: a sandboxed window may not
 * take the keyboard by itself (a PDF that asks for its password as it opens, before any press).
 */
export function focusOn(el: HTMLElement) {
	const here = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
	if (!here || here.isActive) el.focus();
}

/** Command on a Mac, Control elsewhere. */
export const cmd = (e: KeyboardEvent | MouseEvent | PointerEvent) => (/Mac|iPhone|iPad/.test(navigator.platform) ? e.metaKey : e.ctrlKey);

let sayTimer = 0;
/** A line to the person at the foot of the window, gone after a while (0 keeps it). */
export function say(text: string, ms = 4000) {
	const el = $("say");
	el.textContent = text;
	el.hidden = !text;
	el.classList.toggle("z-on", !!text);
	clearTimeout(sayTimer);
	if (text && ms) sayTimer = window.setTimeout(() => (el.hidden = true), ms);
}

export interface MenuItem {
	label: string;
	icon?: IconName;
	hint?: string;
	disabled?: boolean;
	checked?: boolean;
	danger?: boolean;
	run?: () => void;
}

let menuEl: HTMLElement | null = null;
export const menuOpen = () => !!menuEl;
export function closeMenu() {
	menuEl?.remove();
	menuEl = null;
}

/** A menu under an element (or at a point): a list of things to do, "-" for a line between. */
export function menu(at: HTMLElement | { x: number; y: number }, items: (MenuItem | "-")[], label = "Menu") {
	closeMenu();
	const list = h("div", { class: "menu z-menu", role: "menu", "aria-label": label, tabindex: -1 });
	for (const item of items) {
		if (item === "-") {
			list.append(h("hr", {}));
			continue;
		}
		list.append(
			h(
				"button",
				{
					type: "button",
					role: item.checked === undefined ? "menuitem" : "menuitemcheckbox",
					"aria-checked": item.checked === undefined ? null : String(item.checked),
					class: item.danger ? "z-item danger" : "z-item",
					disabled: item.disabled,
					onClick: () => {
						closeMenu();
						item.run?.();
					},
				},
				h("span", { class: "mark", html: item.checked ? icon("check", 14) : item.icon ? icon(item.icon, 15) : "" }),
				h("span", { class: "label" }, item.label),
				item.hint ? h("span", { class: "hint" }, item.hint) : null,
			),
		);
	}
	$("pops").append(list);
	const box = at instanceof HTMLElement ? at.getBoundingClientRect() : { left: at.x, right: at.x, bottom: at.y, top: at.y };
	const w = list.offsetWidth;
	const hgt = list.offsetHeight;
	list.style.left = `${Math.max(6, Math.min(innerWidth - w - 6, at instanceof HTMLElement ? box.right - w : box.left))}px`;
	list.style.top = `${box.bottom + hgt + 8 > innerHeight ? Math.max(6, box.top - hgt - 4) : box.bottom + 4}px`;
	menuEl = list;
	focusOn(list);
	list.addEventListener("keydown", (e) => {
		const all = [...list.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
		const now = all.indexOf(document.activeElement as HTMLButtonElement);
		if (e.key === "Escape") closeMenu();
		else if (e.key === "ArrowDown") all[(now + 1) % all.length]?.focus();
		else if (e.key === "ArrowUp") all[(now - 1 + all.length) % all.length]?.focus();
		else return;
		e.preventDefault();
		e.stopPropagation();
	});
	return list;
}
addEventListener("pointerdown", (e) => menuEl && !menuEl.contains(e.target as Node) && closeMenu(), true);
// the window was left for another: a menu does not stay open behind the person's back (a moment
// is waited, since focus passing through the window while it opens is not leaving it)
addEventListener("blur", () => setTimeout(() => !document.hasFocus() && closeMenu(), 60));

/** A question with one thing to type (a password, a page number). Resolves with what was typed, or null. */
export function ask(title: string, options: { hint?: string; type?: string; value?: string; ok?: string; note?: string } = {}): Promise<string | null> {
	return new Promise((resolve) => {
		const field = h("input", { class: "z-field", type: options.type ?? "text", value: options.value ?? "", placeholder: options.hint ?? "", "aria-label": title, autocomplete: "off" });
		const done = (value: string | null) => {
			sheet.remove();
			resolve(value);
		};
		// not a form: a sandboxed window may not submit one, so the keys and the buttons answer themselves
		const sheet = h(
			"div",
			{ class: "ask z-veil", role: "dialog", "aria-label": title },
			h(
				"div",
				{ class: "sheet z-card" },
				h("strong", {}, title),
				options.note ? h("p", {}, options.note) : null,
				field,
				h("div", { class: "row z-choices" }, h("button", { type: "button", class: "z-button", onClick: () => done(null) }, "Cancel"), h("button", { type: "button", class: "primary z-button z-primary", onClick: () => done(field.value) }, options.ok ?? "OK")),
			),
		);
		sheet.addEventListener("keydown", (e) => {
			if (e.key === "Escape") done(null);
			if (e.key === "Enter" && e.target === field) done(field.value);
			e.stopPropagation();
		});
		$("pops").append(sheet);
		focusOn(field);
		field.select();
	});
}

/** A question answered yes or no. */
export function confirmIt(title: string, note: string, ok: string, danger = false): Promise<boolean> {
	return new Promise((resolve) => {
		const done = (yes: boolean) => {
			sheet.remove();
			resolve(yes);
		};
		const yes = h("button", { type: "button", class: danger ? "primary danger z-button z-danger" : "primary z-button z-primary", onClick: () => done(true) }, ok);
		const sheet = h("div", { class: "ask z-veil", role: "alertdialog", "aria-label": title }, h("div", { class: "sheet z-card" }, h("strong", {}, title), h("p", {}, note), h("div", { class: "row z-choices" }, h("button", { type: "button", class: "z-button", onClick: () => done(false) }, "Cancel"), yes)));
		sheet.addEventListener("keydown", (e) => {
			if (e.key === "Escape") done(false);
			e.stopPropagation();
		});
		$("pops").append(sheet);
		focusOn(yes);
	});
}

/** Puts words on the clipboard, from inside a press (a sandboxed page has no other way). */
export function copyText(text: string) {
	const area = h("textarea", { style: "position:fixed;opacity:0;pointer-events:none" });
	area.value = text;
	document.body.append(area);
	area.select();
	const ok = document.execCommand("copy");
	area.remove();
	return ok;
}
