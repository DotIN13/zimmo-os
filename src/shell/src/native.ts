// What the shell does only inside the native app (spec §11.1): a ZimmoOS window taken out of the
// desktop into a window of the system's own. The app is the same shell in a web view, so the
// window that is out is the same page asked for one window (`/?window=<id>`), in a web view of
// its own. Which windows are out is kept where every web view of the app reads it, with the time
// each last said it was there: a window whose page is gone (closed, or the app fell over) comes
// back into the desktop by itself.

import { createSignal } from "solid-js";
import type { Win } from "./core/types.ts";

interface Tauri {
	core: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
}
const tauri = (): Tauri | null => (globalThis as { __TAURI__?: Tauri }).__TAURI__ ?? null;

/** Is this the native app? In a browser there are no windows of the system's to take one out into. */
export const isNative = () => tauri() !== null;

const KEY = "zimmo.windows.out";
const ALIVE = 6000;
const read = (): Record<string, number> => {
	try {
		const kept = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
		return kept !== null && typeof kept === "object" && !Array.isArray(kept) ? (kept as Record<string, number>) : {};
	} catch {
		return {};
	}
};
const [out, setOut] = createSignal(read());
const [clock, setClock] = createSignal(Date.now());
if (typeof window !== "undefined") {
	addEventListener("storage", (e) => e.key === KEY && setOut(read()));
	setInterval(() => (setOut(read()), setClock(Date.now())), 2000);
}

/** Is this window shown in a window of its own right now? */
export const isOut = (id: string) => clock() - (out()[id] ?? 0) < ALIVE;

function write(change: (kept: Record<string, number>) => void) {
	const kept = read();
	change(kept);
	for (const [id, at] of Object.entries(kept)) if (Date.now() - at > 60_000) delete kept[id];
	localStorage.setItem(KEY, JSON.stringify(kept));
	setOut(kept);
}
/** The page of a window that is out says so, again and again while it lives. */
export const sayOut = (id: string) => write((kept) => (kept[id] = Date.now()));
export const sayIn = (id: string) => write((kept) => delete kept[id]);

/** Takes a window out into a window of the system's own. */
export function takeOut(w: Win): Promise<unknown> {
	const place = w.place.desktop;
	// shown as out at once, so the desktop lets go of it before the new window has drawn
	sayOut(w.id);
	return tauri()?.core.invoke("window_out", { id: w.id, title: w.title, width: place.w ?? 760, height: place.h ?? 520 }) ?? Promise.resolve();
}

/** Closes the system's window a ZimmoOS window was out in: it shows in the desktop again. */
export const bringIn = (id: string): Promise<unknown> => (sayIn(id), tauri()?.core.invoke("window_in", { id }) ?? Promise.resolve());
