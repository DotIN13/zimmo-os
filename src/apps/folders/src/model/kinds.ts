// What a file is, in words: its kind, its icon, the name it is shown by, its size and when it was
// changed. All of it is read off the listing the Core gives; none of it is markup.

import { extOf, stemOf } from "./paths.ts";

/** One thing in a folder, as the Core lists it (`file_list`, and `file_search` with `match` and `line`). */
export interface Item {
	name: string;
	path: string;
	kind: "file" | "folder" | "app";
	type: string | null;
	size: number | null;
	changed: number;
	madeBy: string | null;
	changedBy: string | null;
	app: string | null;
	role: string | null;
	draft?: boolean;
	/** in the Trash: where it was */
	trashedFrom?: string;
	/** a search result: where the words were found, and the line they were found in */
	match?: "name" | "content";
	line?: string;
}

/** A kind of file some installed app makes new ones of (its manifest's `creates`). */
export interface Creatable {
	ext: string;
	app: string;
	name: string;
}

const KINDS: Record<string, string> = {
	".sticker": "Sticker",
	".jui": "Page",
	".md": "Note",
	".txt": "Text",
	".png": "Picture",
	".jpg": "Picture",
	".jpeg": "Picture",
	".gif": "Picture",
	".webp": "Picture",
	".svg": "Picture",
	".html": "Web page",
	".pen": "Canvas",
	".shell": "Settings",
	".folder": "Folder view",
	".json": "JSON",
	".pdf": "PDF",
	".csv": "Table",
};

const ICONS: Record<string, string> = {
	".sticker": "sticky-note",
	".jui": "list-checks",
	".md": "file-text",
	".txt": "file-text",
	".png": "image",
	".jpg": "image",
	".jpeg": "image",
	".gif": "image",
	".webp": "image",
	".svg": "image",
	".html": "globe",
	".pen": "pencil",
	".shell": "settings",
};

/** Endings that are not shown after a name: the kind column says them. */
const QUIET = new Set([".sticker", ".jui", ".md", ".txt", ".pen", ".html", ".folder", ".trip", ".glance", ".shell", ".app"]);

/** The word for an item's kind. `made` names the kinds installed apps make (".trip" is a "Trip Planner" file). */
export function kindOf(item: Pick<Item, "name" | "kind" | "app">, made: Creatable[] = []): string {
	if (item.kind === "folder") return "Folder";
	if (item.kind === "app") return "App";
	const ext = extOf(item.name);
	const known = KINDS[ext];
	if (known) return known;
	const maker = made.find((c) => c.ext === ext);
	if (maker) return maker.name;
	if (item.app) return "Document";
	return ext.length > 1 ? `${ext.slice(1)} file` : "File";
}

/** The name of the icon an item is drawn with (one of the system's own, @lib/icons.js). */
export function iconOf(item: Pick<Item, "name" | "kind">): string {
	if (item.kind === "folder") return "folder";
	if (item.kind === "app") return "app-window";
	return ICONS[extOf(item.name)] ?? "file";
}

/** Is this a picture a small copy can be drawn of? */
export const isPicture = (item: Pick<Item, "name" | "kind" | "type">): boolean => item.kind === "file" && ((item.type ?? "").startsWith("image/") || [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].includes(extOf(item.name)));

/** The name as it is shown in a list: without an ending the kind already says. */
export const shownName = (name: string): string => (QUIET.has(extOf(name)) ? stemOf(name) : name);

/** A size in words: "0 bytes", "812 bytes", "4 KB", "1.2 MB". Nothing for a folder. */
export function sizeWords(bytes: number | null | undefined): string {
	if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "";
	if (bytes < 1000) return `${bytes} byte${bytes === 1 ? "" : "s"}`;
	const units = ["KB", "MB", "GB", "TB"];
	let n = bytes / 1000;
	let u = 0;
	while (n >= 1000 && u < units.length - 1) {
		n /= 1000;
		u++;
	}
	return `${n >= 100 || Number.isInteger(Math.round(n * 10) / 10) ? Math.round(n) : (Math.round(n * 10) / 10).toFixed(1)} ${units[u]}`;
}

/** When something was changed, as it is said in a list: "just now", "5 min ago", "3 h ago", "2 Dec". */
export function ago(ms: number, now = Date.now()): string {
	const d = (now - ms) / 1000;
	if (d < 60) return "just now";
	if (d < 3600) return `${Math.floor(d / 60)} min ago`;
	if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
	const date = new Date(ms);
	const sameYear = date.getFullYear() === new Date(now).getFullYear();
	return date.toLocaleDateString("en-GB", sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

/** A date in full, for Get info: "2 December 2026 at 04:03". */
export function fullDate(ms: number): string {
	const d = new Date(ms);
	return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })} at ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Which part of time a change falls in, for grouping: Today, Yesterday, This week, This month, Earlier. */
export function period(ms: number, now = Date.now()): string {
	const start = new Date(now);
	start.setHours(0, 0, 0, 0);
	const day = 86_400_000;
	if (ms >= start.getTime()) return "Today";
	if (ms >= start.getTime() - day) return "Yesterday";
	if (ms >= start.getTime() - 6 * day) return "This week";
	if (ms >= start.getTime() - 29 * day) return "This month";
	return "Earlier";
}
export const PERIODS = ["Today", "Yesterday", "This week", "This month", "Earlier"];

/** "1 item", "3 items". */
export const count = (n: number, one = "item", many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
