// The state of a Folders window, kept in the Core like any file's (spec §2.2): which folder is
// shown and how. The Core starts a view file as { path, view, filter } and may be handed older
// files, so every field but `path` has a default here, and what is read from the state is always
// made whole first. Changes are JSON Patch operations; these functions only write them.

import type { Op } from "../zimmo.d.ts";
import { dirOf } from "./paths.ts";

export type ViewKind = "list" | "icons";
export type SortBy = "name" | "kind" | "size" | "changed" | "madeBy";
export type SortDir = "asc" | "desc";
export type Group = "none" | "kind" | "changed" | "madeBy";
export type Filter = "all" | "agents";

/** The state as the file holds it: only `path` is sure to be there. */
export interface Raw {
	path: string;
	view?: ViewKind;
	sort?: { by?: SortBy; dir?: SortDir };
	group?: Group;
	filter?: Filter;
	query?: string;
	everywhere?: boolean;
	selection?: string[];
	back?: string[];
	forward?: string[];
}

/** The state made whole. */
export interface View {
	path: string;
	view: ViewKind;
	sort: { by: SortBy; dir: SortDir };
	group: Group;
	filter: Filter;
	query: string;
	everywhere: boolean;
	selection: string[];
	back: string[];
	forward: string[];
}

const VIEWS: ViewKind[] = ["list", "icons"];
const SORTS: SortBy[] = ["name", "kind", "size", "changed", "madeBy"];
const GROUPS: Group[] = ["none", "kind", "changed", "madeBy"];
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** How long the lists in the state may grow (the schema's limits). */
export const MOST_SELECTED = 500;
export const MOST_HISTORY = 50;

export function whole(raw: Raw | null | undefined): View {
	const r = raw ?? ({ path: "/" } as Raw);
	return {
		path: typeof r.path === "string" && r.path.startsWith("/") ? r.path : "/",
		view: VIEWS.includes(r.view as ViewKind) ? (r.view as ViewKind) : "list",
		sort: { by: SORTS.includes(r.sort?.by as SortBy) ? (r.sort!.by as SortBy) : "name", dir: r.sort?.dir === "desc" ? "desc" : "asc" },
		group: GROUPS.includes(r.group as Group) ? (r.group as Group) : "none",
		filter: r.filter === "agents" ? "agents" : "all",
		query: typeof r.query === "string" ? r.query : "",
		everywhere: r.everywhere === true,
		selection: strings(r.selection),
		back: strings(r.back),
		forward: strings(r.forward),
	};
}

const set = (path: string, value: unknown): Op => ({ op: "add", path, value });

/** Going to another folder: the one shown goes on the way back, the way forward is cleared, nothing is selected, no search. */
export function goOps(v: View, path: string): Op[] {
	if (path === v.path && !v.query) return [];
	return [{ op: "replace", path: "/path", value: path }, set("/back", path === v.path ? v.back : [...v.back, v.path].slice(-MOST_HISTORY)), set("/forward", path === v.path ? v.forward : []), set("/selection", []), set("/query", "")];
}

/** Back to the folder shown before; the one left is selected nowhere, and can be gone forward to. */
export function backOps(v: View): Op[] {
	const to = v.back.at(-1);
	if (to === undefined) return [];
	return [{ op: "replace", path: "/path", value: to }, set("/back", v.back.slice(0, -1)), set("/forward", [...v.forward, v.path].slice(-MOST_HISTORY)), set("/selection", []), set("/query", "")];
}

export function forwardOps(v: View): Op[] {
	const to = v.forward.at(-1);
	if (to === undefined) return [];
	return [{ op: "replace", path: "/path", value: to }, set("/back", [...v.back, v.path].slice(-MOST_HISTORY)), set("/forward", v.forward.slice(0, -1)), set("/selection", []), set("/query", "")];
}

/** To the enclosing folder, with the folder left selected in it. */
export function upOps(v: View): Op[] {
	if (v.path === "/") return [];
	const ops = goOps(v, dirOf(v.path));
	return ops.map((op) => (op.path === "/selection" ? set("/selection", [v.path]) : op));
}

/**
 * Someone changed the folder shown without saying where they came from (the `go` action is plain
 * operations the Core fills in, and cannot know the folder shown before). The page that sees it
 * writes the way back. Two screens that see it write the same value, so it lands once.
 */
export function historyAfter(before: View, after: View): Op[] {
	if (before.path === after.path) return [];
	const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
	if (!same(before.back, after.back) || !same(before.forward, after.forward)) return [];
	return [set("/back", [...before.back, before.path].slice(-MOST_HISTORY)), set("/forward", [])];
}

export const viewOps = (view: ViewKind): Op[] => [set("/view", view)];
export const groupOps = (group: Group): Op[] => [set("/group", group)];
export const filterOps = (filter: Filter): Op[] => [set("/filter", filter)];
export const selectOps = (paths: string[]): Op[] => [set("/selection", paths.slice(0, MOST_SELECTED))];
export const searchOps = (query: string, everywhere?: boolean): Op[] => [set("/query", query.slice(0, 200)), ...(everywhere === undefined ? [] : [set("/everywhere", everywhere)]), set("/selection", [])];

/** Sorting by a column: the same column again turns the order round. */
export function sortOps(v: View, by: SortBy, dir?: SortDir): Op[] {
	const next: SortDir = dir ?? (v.sort.by === by ? (v.sort.dir === "asc" ? "desc" : "asc") : by === "changed" || by === "size" ? "desc" : "asc");
	return [set("/sort", { by, dir: next })];
}

/** One line under 80 characters that says what the window shows (spec §2.2 `describe`). */
export function describe(raw: Raw | null, home: string): string {
	const v = whole(raw);
	const where = v.path === home ? "~" : v.path.startsWith(home + "/") ? "~" + v.path.slice(home.length) : v.path;
	const parts = [`Folder ${where}`];
	if (v.query) parts.push(`search "${v.query.slice(0, 20)}"`);
	if (v.filter === "agents") parts.push("made by agents");
	if (v.selection.length) parts.push(`${v.selection.length} selected`);
	return parts.join(", ").slice(0, 80);
}
