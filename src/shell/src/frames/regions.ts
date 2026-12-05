// Where a window is moved from. An app's page fills its whole window, top included, and says
// which of its parts drag the window and what in or over them is pressed instead (the bridge,
// system/lib/zimmo.js). Here that becomes the shape of the shell's drag layer over the page: the
// dragging parts with the pressed parts cut out of them, as rectangles that do not overlap.

import { createSignal } from "solid-js";

/** x, y, width, height. */
export type Rect = [number, number, number, number];

const MOST = 240; // rectangles taken from one page: a bar has a few dozen controls at most

const isRect = (r: unknown): r is Rect => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === "number" && Number.isFinite(n));

/**
 * The dragging parts less the pressed parts, as rectangles in the window's own px that do not
 * overlap. `scale` turns the page's units into the window's (a page may be scaled by the text size
 * the person chose). Worked out in bands: between two neighbouring edges, top to bottom, what is
 * covered is the same all the way across.
 */
export function dragShape(drag: unknown, press: unknown, scale = 1): Rect[] {
	const take = (list: unknown): Rect[] =>
		(Array.isArray(list) ? list : [])
			.filter(isRect)
			.slice(0, MOST)
			.map(([x, y, w, h]) => [x * scale, y * scale, w * scale, h * scale] as Rect)
			.filter(([, , w, h]) => w > 0 && h > 0);
	const [bars, holes] = [take(drag), take(press)];
	if (!bars.length) return [];
	const edges = [...new Set([...bars, ...holes].flatMap(([, y, , h]) => [y, y + h]))].sort((a, b) => a - b);
	const out: Rect[] = [];
	for (let i = 0; i + 1 < edges.length; i++) {
		const [top, bottom] = [edges[i] as number, edges[i + 1] as number];
		const within = (r: Rect) => r[1] <= top && r[1] + r[3] >= bottom;
		// the spans across this band that drag, joined where they touch
		const spans = bars.filter(within).map(([x, , w]) => [x, x + w] as [number, number]).sort((a, b) => a[0] - b[0]);
		const joined: [number, number][] = [];
		for (const span of spans) {
			const last = joined.at(-1);
			if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
			else joined.push([...span]);
		}
		// and each pressed part cut out of them
		let left = joined;
		for (const [x, , w] of holes.filter(within)) left = left.flatMap(([a, b]) => (x >= b || x + w <= a ? [[a, b]] : [[a, x], [x + w, b]]).filter(([c, d]) => (d as number) - (c as number) > 0.5) as [number, number][]);
		for (const [a, b] of left) {
			// a band under the one before, across the same span, is one taller rectangle
			const above = out.find((r) => r[0] === a && r[2] === b - a && r[1] + r[3] === top);
			if (above) above[3] += bottom - top;
			else out.push([a, top, b - a, bottom - top]);
		}
	}
	return out;
}

/** The shape as a CSS path, for `clip-path`: what is outside it lets a press through to the page. */
export const shapePath = (shape: Rect[]) => shape.map(([x, y, w, h]) => `M${round(x)} ${round(y)}h${round(w)}v${round(h)}h${-round(w)}z`).join("");
const round = (n: number) => Math.round(n * 10) / 10;

/** Is this point (in the window's px) on a part the window is dragged by? */
export const inShape = (shape: Rect[], x: number, y: number) => shape.some(([rx, ry, w, h]) => x >= rx && x < rx + w && y >= ry && y < ry + h);

// what each window's page has said, by window id; a page that has said nothing has no entry
const [said, setSaid] = createSignal<Record<string, Rect[]>>({});

/** The drag shape a window's page asked for; undefined when it never said (the plain top strip is used). */
export const shapeOf = (id: string): Rect[] | undefined => said()[id];

/** Keeps what a page said; no parts at all is "nothing said" (it took its marks off, or is an old page). */
export function sayShape(id: string, shape: Rect[] | null) {
	const next = { ...said() };
	if (shape?.length) next[id] = shape;
	else delete next[id];
	setSaid(next);
}
