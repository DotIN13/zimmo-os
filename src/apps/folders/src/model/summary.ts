// A plain summary of a file whose content is an app's state (a sticker, a page, a canvas): what
// the quick look shows when the file is not text or a picture. It reads only the JSON the file
// holds; it runs nothing of the app. Everything it gives is text.

import { extOf } from "./paths.ts";

export interface Summary {
	/** a few words on what it is: "Sticker", "Page with 3 parts" */
	title: string;
	/** lines of the content, as words */
	lines: string[];
	/** a sticker's paper colour, so the quick look can draw the words on it */
	paper?: "yellow" | "mint" | "pink";
	/** how many more there are than the lines shown */
	more?: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const clip = (s: string, n = 160): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Words found in a tree of parts or items: every `text`, `label`, `title`, `content` or `name` that is a string, in order. */
export function wordsIn(value: unknown, most = 40, out: string[] = [], depth = 0): string[] {
	if (out.length >= most || depth > 12) return out;
	if (Array.isArray(value)) {
		for (const v of value) wordsIn(v, most, out, depth + 1);
		return out;
	}
	const o = obj(value);
	if (!o) return out;
	for (const key of ["title", "text", "label", "content", "name"]) {
		const s = str(o[key]).trim();
		if (s && out.length < most && !out.includes(s)) out.push(clip(s));
	}
	for (const [key, v] of Object.entries(o)) if (v && typeof v === "object" && key !== "theme" && key !== "variables") wordsIn(v, most, out, depth + 1);
	return out;
}

/** The summary of a file by its name and text; null when the text is not JSON (it is then shown as text). */
export function summarize(name: string, text: string): Summary | null {
	let state: unknown;
	try {
		state = JSON.parse(text);
	} catch {
		return null;
	}
	const o = obj(state);
	const ext = extOf(name);
	if (!o) return ext === ".json" ? null : { title: "Data", lines: [clip(JSON.stringify(state), 400)] };
	if (ext === ".sticker") {
		const paper = ["yellow", "mint", "pink"].includes(str(o.color)) ? (o.color as Summary["paper"]) : "yellow";
		return { title: "Sticker", lines: str(o.text) ? str(o.text).split("\n").slice(0, 12) : ["Nothing written yet"], paper };
	}
	if (ext === ".jui" || (obj(o.spec) && "catalog" in o)) {
		const words = wordsIn(o.spec, 12);
		const data = obj(o.data);
		const lists = data ? Object.entries(data).filter(([, v]) => Array.isArray(v)) : [];
		const facts = lists.map(([key, v]) => `${key}: ${(v as unknown[]).length} ${(v as unknown[]).length === 1 ? "item" : "items"}`);
		return { title: "Page", lines: [...words, ...facts].length ? [...words, ...facts] : ["An empty page"] };
	}
	if (ext === ".pen" || Array.isArray(o.children)) {
		const kids = Array.isArray(o.children) ? o.children : [];
		const words = wordsIn(kids, 12);
		return { title: `Canvas with ${kids.length} ${kids.length === 1 ? "item" : "items"} at the top`, lines: words };
	}
	if (ext === ".shell") {
		const theme = obj(o.theme);
		const dock = obj(o.dock);
		return { title: "Settings", lines: [`Appearance: ${str(theme?.mode) || "light"}`, `Wallpaper: ${str(obj(o.wallpaper)?.image).split("/").pop() || "none"}`, `Dock: ${Array.isArray(dock?.items) ? dock.items.length : 0} items`] };
	}
	if (ext === ".folder") return { title: "Folder view", lines: [`Shows ${str(o.path) || "a folder"}`] };
	if (ext === ".json") return null;
	// some other app's state: its own words, else its fields
	const words = wordsIn(o, 12);
	if (words.length) return { title: "Document", lines: words };
	const keys = Object.keys(o);
	return { title: "Document", lines: keys.slice(0, 12).map((k) => `${k}: ${clip(typeof o[k] === "string" ? (o[k] as string) : JSON.stringify(o[k]), 80)}`), more: Math.max(0, keys.length - 12) };
}
