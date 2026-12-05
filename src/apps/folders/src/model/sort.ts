// The order things are shown in: filtered, sorted, and cut into groups. One function gives the
// rows of every view, so the list, the icons and the keyboard always agree on what comes next.

import type { Actor } from "../zimmo.d.ts";
import { type Creatable, type Item, kindOf, period, PERIODS, shownName } from "./kinds.ts";
import type { Filter, Group, SortBy, SortDir } from "./state.ts";

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export interface Arrange {
	sort: { by: SortBy; dir: SortDir };
	group: Group;
	filter: Filter;
	/** who an id is, for "made by" and "made by agents" */
	actor: (id: string) => Actor;
	made?: Creatable[];
	now?: number;
}

/** Who is named beside an item: who changed it last, else who made it. */
export const byOf = (item: Item): string | null => item.changedBy ?? item.madeBy;

/** Made by agents: what an agent made or last changed (spec §5). */
export const fromAgent = (item: Item, actor: (id: string) => Actor): boolean => [item.madeBy, item.changedBy].some((id) => !!id && actor(id).kind === "agent");

/** Folders first, as the Core lists them, except when sorting by when things changed or by size. */
function compare(a: Item, b: Item, o: Arrange): number {
	const by = o.sort.by;
	const flip = o.sort.dir === "desc" ? -1 : 1;
	const folders = Number(b.kind !== "file") - Number(a.kind !== "file");
	const byName = names.compare(shownName(a.name), shownName(b.name)) || names.compare(a.name, b.name);
	if (by === "changed") return flip * (a.changed - b.changed) || byName;
	if (by === "size") return folders || flip * ((a.size ?? 0) - (b.size ?? 0)) || byName;
	if (by === "kind") return flip * names.compare(kindOf(a, o.made), kindOf(b, o.made)) || byName;
	if (by === "madeBy") {
		const [x, y] = [byOf(a), byOf(b)];
		// those with nobody named come last whichever way round
		if (!x || !y) return Number(!x) - Number(!y) || byName;
		return flip * names.compare(o.actor(x).name, o.actor(y).name) || byName;
	}
	return folders || flip * byName;
}

export function sorted(items: Item[], o: Arrange): Item[] {
	const kept = o.filter === "agents" ? items.filter((i) => fromAgent(i, o.actor)) : items;
	return [...kept].sort((a, b) => compare(a, b, o));
}

export interface GroupOf {
	/** the group's heading; "" when nothing is grouped */
	label: string;
	items: Item[];
}

function labelOf(item: Item, o: Arrange): string {
	if (o.group === "kind") return kindOf(item, o.made);
	if (o.group === "changed") return period(item.changed, o.now);
	if (o.group === "madeBy") {
		const by = byOf(item);
		return by ? o.actor(by).name : "Nobody named";
	}
	return "";
}

/** The items in order, cut into groups. Groups come in their own order (kinds by name, time from today back), items inside by the sort. */
export function arranged(items: Item[], o: Arrange): GroupOf[] {
	const all = sorted(items, o);
	if (o.group === "none") return [{ label: "", items: all }];
	const groups = new Map<string, Item[]>();
	for (const item of all) {
		const label = labelOf(item, o);
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label)!.push(item);
	}
	const order = (a: string, b: string) => {
		if (o.group === "changed") return PERIODS.indexOf(a) - PERIODS.indexOf(b);
		if (o.group === "kind" && (a === "Folder") !== (b === "Folder")) return a === "Folder" ? -1 : 1;
		if (a === "Nobody named" || b === "Nobody named") return Number(a === "Nobody named") - Number(b === "Nobody named");
		return names.compare(a, b);
	};
	return [...groups.entries()].sort(([a], [b]) => order(a, b)).map(([label, list]) => ({ label, items: list }));
}

/** The rows as one run, in the order they are shown: what the keyboard walks. */
export const flat = (groups: GroupOf[]): Item[] => groups.flatMap((g) => g.items);

/**
 * Typing letters jumps to a name: the first shown name that starts with what was typed, looking
 * from the row after the current one when a single letter is pressed again (so "d d d" walks the
 * names with d). Answers the index, or -1.
 */
export function typeAhead(shown: string[], typed: string, from: number): number {
	const t = typed.toLowerCase();
	if (!t || !shown.length) return -1;
	const repeat = t.length > 1 && [...t].every((c) => c === t[0]);
	const needle = repeat ? t[0]! : t;
	const start = repeat || t.length === 1 ? from + 1 : Math.max(0, from);
	for (let i = 0; i < shown.length; i++) {
		const at = (start + i) % shown.length;
		if (shown[at]!.toLowerCase().startsWith(needle)) return at;
	}
	return -1;
}
