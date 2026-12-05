// What Settings keeps beyond the look, honoured here (spec §3.6): the size of text, less motion
// and less transparency, how the wallpaper sits, the dock's size, side and hiding, where the
// composer is, the size of desktop icons and their grid, Do Not Disturb, and locking the screen
// after a time without use. Each is a word on the page's root or a number in a variable, which
// styles/settings.css reads; the screen follows the shell's state as it changes.

import { createEffect } from "solid-js";
import { call, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import { GRID, type Point, type Size } from "./icon-grid.ts";

const shell = () => S.m?.shell;

/** How much larger or smaller text is drawn, for the shell's own reading surfaces and for every app's page. */
export const TEXT_SCALE = { small: 0.9, medium: 1, large: 1.12 } as const;
export const textScale = () => TEXT_SCALE[shell()?.theme?.textSize ?? "medium"] ?? 1;
export const lessMotion = () => shell()?.theme?.reduceMotion === true;
export const lessGlass = () => shell()?.theme?.reduceTransparency === true;

/** May a banner show now? Not when banners are switched off, nor while nothing is to interrupt. */
export const bannersShow = () => shell()?.notifications?.banners !== false && !S.m?.dnd && !shell()?.notifications?.dnd;

/** With the grid kept, an icon let go of lands in the nearest cell of the grid. */
export function snapped(at: Point, desk: Size): Point {
	if (shell()?.desktop?.grid !== true) return at;
	const column = Math.max(0, Math.round((desk.w - GRID.right - GRID.w - at.x) / GRID.stepX));
	const row = Math.max(0, Math.round((at.y - GRID.top) / GRID.stepY));
	return { x: Math.max(0, desk.w - GRID.right - GRID.w - column * GRID.stepX), y: GRID.top + row * GRID.stepY };
}

// When ZimmoOS was last used: a press, a key or the wheel on this page, or in a window's page,
// which says so itself (a frame's keys and presses never reach this page).
let last = Date.now();
export const used = () => void (last = Date.now());

/** Keeps the page on what Settings holds. `lock` shows the login window once the Core has locked. */
export function followSettings(lock: () => void) {
	const root = document.documentElement;
	const word = (name: string, value: string | null | undefined) => (value ? root.setAttribute(`data-${name}`, value) : root.removeAttribute(`data-${name}`));

	createEffect(
		() => {
			const s = shell();
			const here = s?.workspaces?.[S.m?.desktop.current ?? ""]?.wallpaper;
			return {
				text: s?.theme?.textSize,
				still: lessMotion(),
				solid: lessGlass(),
				fit: (here?.image ? here.fit : undefined) ?? s?.wallpaper?.fit,
				dockSize: s?.dock?.size,
				dockSide: s?.dock?.position,
				dockHides: s?.dock?.autohide === true,
				composer: s?.composer?.position,
				icons: s?.desktop?.iconSize,
			};
		},
		(now) => {
			word("text", now.text && now.text !== "medium" ? now.text : null);
			word("still", now.still ? "yes" : null);
			word("solid", now.solid ? "yes" : null);
			word("wallpaper", now.fit === "fit" ? "fit" : null);
			word("dock", now.dockSide && now.dockSide !== "bottom" ? now.dockSide : null);
			word("dock-hides", now.dockHides ? "yes" : null);
			word("composer", now.composer === "top" ? "top" : null);
			word("icons", now.icons && now.icons !== "medium" ? now.icons : null);
			root.style.setProperty("--dock-zoom", String(Math.max(32, Math.min(72, now.dockSize ?? 50)) / 50));
			root.style.setProperty("--text-zoom", String(TEXT_SCALE[now.text ?? "medium"] ?? 1));
		},
	);

	// Do Not Disturb is one thing: the Core's own switch follows the setting
	createEffect(
		() => shell()?.notifications?.dnd,
		(dnd) => {
			if (typeof dnd === "boolean" && dnd !== !!S.m?.dnd) void tell("notify_answer", { dnd });
		},
	);

	// the screen locks after a time without use
	used();
	for (const type of ["pointerdown", "pointermove", "keydown", "wheel"]) addEventListener(type, used, { passive: true, capture: true });
	const timer = setInterval(() => {
		const after = shell()?.lock?.after ?? 0;
		if (after <= 0 || !S.m) return;
		if (Date.now() - last >= after * 60_000) {
			last = Date.now();
			call("agent_manage", { do: "lock" }).then(lock, () => {});
		}
	}, 5000);
	return () => {
		clearInterval(timer);
		for (const type of ["pointerdown", "pointermove", "keydown", "wheel"]) removeEventListener(type, used, { capture: true });
	};
}
