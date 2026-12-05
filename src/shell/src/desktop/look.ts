// The look: wallpaper, accent and corners, from the shell's state (~/Settings/Shell.shell). The
// person changes it in Settings, an agent with tools; either way it lands here as a change to the
// mirror and the screen follows.

import { createEffect } from "solid-js";
import { artUrl } from "../core/client.ts";
import { S } from "../core/store.ts";
import { backdrop, relens } from "../ui/glass.ts";

/**
 * The three roundnesses Settings offers, in px: a window's corner; a glass surface's (a sheet, a
 * card, a menu, the dock); the shell's own buttons and bars; and the buttons and bars inside
 * apps' pages. In the default the glass is the person's from the Glass lab: 20 px surfaces, and
 * capsules for bars and buttons.
 */
export const CORNERS = {
	tight: { r: 6, glass: 10, button: 6, capsule: 10, composer: 10, appButton: 6, appCapsule: 10 },
	// (a window's corner in the soft look is 19 px, the person's choice; round keeps its distance above it)
	soft: { r: 19, glass: 20, button: 999, capsule: 999, composer: 14, appButton: 8, appCapsule: 14 },
	round: { r: 26, glass: 26, button: 999, capsule: 999, composer: 22, appButton: 99, appCapsule: 99 },
} as const;

/** The wallpaper of the workspace the person is on, as a CSS image. */
export const wallpaper = () => {
	const shell = S.m?.shell;
	const paper = shell?.workspaces?.[S.m?.desktop.current ?? ""]?.wallpaper?.image ?? shell?.wallpaper?.image ?? "/System/Art/wallpaper.jpg";
	return `url("${artUrl(paper)}")`;
};

/** Keeps the page's wallpaper and tokens on the shell's state. Called from the desktop, which owns it while it is on screen. */
export function followLook() {
	createEffect(wallpaper, (image) => {
		const screen = document.getElementById("screen");
		if (screen) screen.style.backgroundImage = image;
		// the glass looks at what is behind it: white over a light wallpaper, smoke over a dark one
		backdrop(image);
	});
	createEffect(
		() => ({ accent: S.m?.shell?.theme?.accent ?? "#007aff", corners: S.m?.shell?.theme?.corners }),
		({ accent, corners }) => {
			const root = document.documentElement.style;
			root.setProperty("--blue", accent);
			// how round: one number for a window's corner, and whether buttons and bars are pills
			const c = CORNERS[corners ?? "soft"] ?? CORNERS.soft;
			root.setProperty("--r", `${c.r}px`);
			root.setProperty("--r-glass", `${c.glass}px`);
			root.setProperty("--r-button", `${c.button}px`);
			root.setProperty("--r-capsule", `${c.capsule}px`);
			root.setProperty("--r-composer", `${c.composer}px`);
			root.setProperty("--r-app-button", `${c.appButton}px`);
			root.setProperty("--r-app-capsule", `${c.appCapsule}px`);
			relens();
		},
	);
}
