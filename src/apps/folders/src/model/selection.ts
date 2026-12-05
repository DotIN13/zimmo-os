// What is selected, and how a click, a key or a dragged rectangle changes it. The rows are the
// paths in the order they are shown; the selection is a list of paths, with the last one touched
// as the "lead" (where the keyboard is) and an "anchor" a range is stretched from.

export interface Sel {
	paths: string[];
	/** where a shift-click or shift-arrow range starts */
	anchor: string | null;
	/** the row the keyboard is on */
	lead: string | null;
}

export const NONE: Sel = { paths: [], anchor: null, lead: null };

/** A selection from the paths alone (as the state holds it): the last is the lead, the first the anchor. */
export const selOf = (paths: string[]): Sel => ({ paths, anchor: paths[0] ?? null, lead: paths.at(-1) ?? null });

/** The rows from one path to another, both included, in shown order. */
export function range(order: string[], from: string, to: string): string[] {
	const a = order.indexOf(from);
	const b = order.indexOf(to);
	if (a < 0 || b < 0) return b >= 0 ? [to] : [];
	return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

export interface Mods {
	/** ⌘ on a Mac, Ctrl elsewhere: add or take away one */
	toggle?: boolean;
	/** shift: stretch from the anchor */
	extend?: boolean;
}

/** A press on a row. */
export function click(sel: Sel, order: string[], path: string, mods: Mods = {}): Sel {
	if (mods.extend && sel.anchor && order.includes(sel.anchor)) {
		const run = range(order, sel.anchor, path);
		// with ⌘ held too the range is added to what is selected; alone it replaces it
		const paths = mods.toggle ? [...new Set([...sel.paths, ...run])] : run;
		return { paths: inOrder(order, paths), anchor: sel.anchor, lead: path };
	}
	if (mods.toggle) {
		const has = sel.paths.includes(path);
		const paths = has ? sel.paths.filter((p) => p !== path) : [...sel.paths, path];
		return { paths: inOrder(order, paths), anchor: path, lead: path };
	}
	return { paths: [path], anchor: path, lead: path };
}

/** A press on a row that is already selected, about to be dragged or opened: the selection stays as it is. */
export const keepIfSelected = (sel: Sel, path: string): Sel | null => (sel.paths.includes(path) ? { ...sel, lead: path } : null);

/** The keyboard moves the lead by `step` rows (or to an end), selecting it; with shift the range from the anchor grows. */
export function move(sel: Sel, order: string[], to: number, extend = false): Sel {
	if (!order.length) return NONE;
	const at = Math.max(0, Math.min(order.length - 1, to));
	const path = order[at]!;
	if (extend) {
		const anchor = sel.anchor && order.includes(sel.anchor) ? sel.anchor : (sel.lead ?? path);
		return { paths: range(order, anchor, path), anchor, lead: path };
	}
	return { paths: [path], anchor: path, lead: path };
}

/** Where the lead is among the rows; -1 when nothing is. */
export const leadIndex = (sel: Sel, order: string[]): number => (sel.lead ? order.indexOf(sel.lead) : -1);

export const all = (order: string[]): Sel => ({ paths: [...order], anchor: order[0] ?? null, lead: order.at(-1) ?? null });

/** After the folder was read again: what is gone is no longer selected; a path that moved keeps its selection under its new name. */
export function kept(sel: Sel, order: string[], renamed: Map<string, string> = new Map()): Sel {
	const now = (p: string | null) => (p === null ? null : (renamed.get(p) ?? p));
	const here = new Set(order);
	const paths = sel.paths.map((p) => now(p)!).filter((p) => here.has(p));
	const keep = (p: string | null) => (p !== null && here.has(now(p)!) ? now(p) : null);
	return { paths: inOrder(order, paths), anchor: keep(sel.anchor) ?? paths[0] ?? null, lead: keep(sel.lead) ?? paths.at(-1) ?? null };
}

/** The selected paths in the order they are shown, each once. */
export function inOrder(order: string[], paths: string[]): string[] {
	const want = new Set(paths);
	const shown = order.filter((p) => want.has(p));
	// paths not shown (selected by an agent before the folder was read) keep their place at the end
	return shown.length === want.size ? shown : [...shown, ...[...want].filter((p) => !order.includes(p))];
}

// ── a rectangle dragged over the rows ───────────────────────────────────────

export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

/** The rectangle between the point a drag started at and where it is now. */
export const boxOf = (x0: number, y0: number, x1: number, y1: number): Box => ({ left: Math.min(x0, x1), top: Math.min(y0, y1), right: Math.max(x0, x1), bottom: Math.max(y0, y1) });

export const touches = (a: Box, b: Box): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/**
 * The selection while a rectangle is dragged: every row it touches, in shown order. With ⌘ or
 * shift held it works on top of what was selected when the drag began: rows it touches are
 * turned round (selected ones off, others on), as in a file manager.
 */
export function marquee(order: string[], boxes: Map<string, Box>, drag: Box, before: string[] = [], additive = false): string[] {
	const hit = order.filter((p) => {
		const b = boxes.get(p);
		return !!b && touches(drag, b);
	});
	if (!additive) return hit;
	const was = new Set(before);
	const turned = new Set(hit);
	return order.filter((p) => was.has(p) !== turned.has(p));
}

/** In a grid of tiles, the row a key lands on: left and right step by one, up and down by a row of `columns`. */
export function gridStep(at: number, key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown", columns: number, count: number): number {
	const cols = Math.max(1, columns);
	const next = key === "ArrowLeft" ? at - 1 : key === "ArrowRight" ? at + 1 : key === "ArrowUp" ? at - cols : at + cols;
	if (at < 0) return 0;
	if (next < 0 || next >= count) return key === "ArrowDown" && at + cols >= count && Math.floor(at / cols) < Math.floor((count - 1) / cols) ? count - 1 : at;
	return next;
}
