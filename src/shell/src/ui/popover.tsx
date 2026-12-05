// Popovers and menus. One popover at a time, opened from the thing that was pressed, closed by a
// press elsewhere, Escape, or the person turning to a window's frame. Its content is live: a menu
// that lists agents follows the roster while it is open.

import { createSignal, For, onSettled, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import { Icon } from "./kit.tsx";
import { lingering } from "./presence.tsx";

export interface PopoverOptions {
	align?: "left" | "right";
	class?: string;
	/** It opens above its anchor (for what sits at the foot of the screen), no taller than the room there. */
	up?: boolean;
}

interface Open extends PopoverOptions {
	id: number;
	anchor: HTMLElement;
	/** Gives the content. Make components in it (`() => <Menu />`), so that it is built once. */
	content: () => JSX.Element;
}

const [open, setOpen] = createSignal<Open | null>(null);
let count = 0;

export function closePopover() {
	setOpen(null);
}

/** Opens a popover at `anchor`. Pressed again on the same anchor, it only closes. */
export function popover(anchor: HTMLElement, content: () => JSX.Element, options: PopoverOptions = {}) {
	const same = open()?.anchor === anchor;
	if (same) return closePopover();
	setOpen({ id: ++count, anchor, content, ...options });
}

/** Is a popover open from this anchor? */
export const popoverAt = (anchor: HTMLElement | undefined) => !!anchor && open()?.anchor === anchor;

if (typeof window !== "undefined") {
	const inside = (target: EventTarget | null) => {
		const now = open();
		if (!now || !(target instanceof Node)) return false;
		return now.anchor.contains(target) || [...document.querySelectorAll(".popover")].some((el) => el.contains(target));
	};
	addEventListener("pointerdown", (e) => open() && !inside(e.target) && closePopover(), true);
	addEventListener("keydown", (e) => e.key === "Escape" && open() && closePopover());
	// a click into a frame never reaches this page; losing focus to one closes the popover too
	addEventListener("blur", () => setTimeout(() => document.activeElement?.tagName === "IFRAME" && closePopover(), 0));
}

function place(el: HTMLElement, p: Open) {
	const r = p.anchor.getBoundingClientRect();
	if (p.up) {
		el.style.bottom = `${innerHeight - r.top + 6}px`;
		el.style.maxHeight = `${Math.max(120, r.top - 50)}px`;
	} else el.style.top = `${r.bottom + 6}px`;
	if (p.align === "right") {
		el.style.right = `${Math.max(8, innerWidth - r.right - 8)}px`;
		el.style.transformOrigin = p.up ? "85% 100%" : "85% 0";
	} else el.style.left = `${Math.max(8, Math.min(r.left - 8, innerWidth - el.offsetWidth - 8))}px`;
}

function Card(props: { pop: Open; leaving: boolean }) {
	let el: HTMLDivElement | undefined;
	onSettled(() => {
		if (!el) return;
		place(el, props.pop);
		el.querySelector<HTMLElement>("button, input")?.focus();
	});
	return (
		<div ref={el} class={["popover glass", props.pop.class, { up: !!props.pop.up, leaving: props.leaving }]} role="menu">
			{/* built once: what is inside follows the store by itself */ untrack(() => props.pop.content())}
		</div>
	);
}

/** Where popovers are drawn: once, at the end of the screen. */
export function PopoverHost() {
	const rows = lingering(
		() => (open() ? [open() as Open] : []),
		(p) => String(p.id),
		120,
	);
	return <For each={rows()}>{(row) => <Card pop={row.first} leaving={row.leaving()} />}</For>;
}

/** One line of a menu. */
export function MenuItem(props: { label: string; run: () => void; key?: string; icon?: string; disabled?: boolean }) {
	return (
		<button class="item" role="menuitem" disabled={props.disabled} onClick={() => (closePopover(), props.run())}>
			{props.icon ? <Icon name={props.icon} size={14} /> : null}
			{props.label}
			{props.key ? <kbd>{props.key}</kbd> : null}
		</button>
	);
}
