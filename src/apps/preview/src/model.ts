// What a PDF's file holds besides the PDF itself, and the arithmetic on it. Nothing here touches
// the page: these are the shapes of the state, the operations that change it, and the geometry
// of marks, all in the PDF's own units (points, the origin at the page's bottom left, y upward),
// so a mark is the same thing whatever the zoom or the page's turn.

import type { Op } from "./zimmo.d.ts";

export type Kind = "highlight" | "underline" | "strike" | "ink" | "rect" | "ellipse" | "line" | "arrow" | "text" | "note";

/** One mark. `p` is its page, named by the page's object number in the PDF, which stays the same when pages are moved. */
export interface Mark {
	p: number;
	k: Kind;
	/** its colour, "#rrggbb" */
	c: string;
	/** who made it (an actor's id) and the name that goes into the PDF */
	by?: string;
	as?: string;
	at?: number;
	/** a comment on it; for a sticky note, its words */
	note?: string;
	/** highlight, underline, strike: one quad a line of words, each top left, top right, bottom left, bottom right */
	q?: number[][];
	/** the words under a highlight, and a text box's words */
	text?: string;
	/** ink: each stroke as x, y, x, y… */
	paths?: number[][];
	/** line width */
	w?: number;
	/** opacity, when not 1 */
	o?: number;
	/** drawn multiplied over the page, as a highlighter is */
	mul?: boolean;
	/** rect, ellipse, text, note: x1, y1, x2, y2 (a note: x, y of its bottom left) */
	r?: number[];
	fill?: string;
	/** line, arrow: from x, y to x, y (the arrow's head is at the end) */
	l?: number[];
	/** text: its size, and its words as the lines they wrap into */
	size?: number;
	lines?: string[];
	/** an annotation the PDF came with that this mark was made from (and stands in for), by object number */
	from?: string;
}

export interface State {
	blob: string;
	size: number;
	type: string;
	marks?: Record<string, Mark>;
	/** filled form fields, by the field's whole name */
	fields?: Record<string, string | boolean>;
	/** quarter turns added to pages, by page object number */
	turns?: Record<string, number>;
	/** annotations of the PDF as it came that were taken away, by object number */
	gone?: Record<string, true>;
}

export type Box = [number, number, number, number];
export const NOTE = 20; // a sticky note's side, in points

export const COLORS = { yellow: "#ffd60a", green: "#34c759", blue: "#0a84ff", pink: "#ff375f", purple: "#af52de", orange: "#ff9500", red: "#ff3b30", ink: "#1d1d1f" } as const;

let counter = 0;
/** A new mark's id: short, and not one two screens would both pick. */
export const newId = () => `m${Date.now().toString(36)}${(counter++ % 36).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const round = (v: number) => Math.round(v * 100) / 100;
export const rounded = (list: number[]) => list.map(round);

// ── geometry ─────────────────────────────────────────────────────────────────

function span(points: number[], pad = 0): Box {
	let [x1, y1, x2, y2] = [Infinity, Infinity, -Infinity, -Infinity];
	for (let i = 0; i + 1 < points.length; i += 2) {
		x1 = Math.min(x1, points[i]!);
		y1 = Math.min(y1, points[i + 1]!);
		x2 = Math.max(x2, points[i]!);
		y2 = Math.max(y2, points[i + 1]!);
	}
	return [x1 - pad, y1 - pad, x2 + pad, y2 + pad];
}

/** The box a mark fills, in points. */
export function boundsOf(m: Mark): Box {
	switch (m.k) {
		case "highlight":
		case "underline":
		case "strike":
			return span((m.q ?? []).flat());
		case "ink":
			return span((m.paths ?? []).flat(), (m.w ?? 1.5) / 2);
		case "line":
		case "arrow":
			return span(m.l ?? [], (m.w ?? 1.5) / 2);
		case "note": {
			const [x, y] = [m.r?.[0] ?? 0, m.r?.[1] ?? 0];
			return [x, y, x + NOTE, y + NOTE];
		}
		default: {
			const r = m.r ?? [0, 0, 0, 0];
			return [Math.min(r[0]!, r[2]!), Math.min(r[1]!, r[3]!), Math.max(r[0]!, r[2]!), Math.max(r[1]!, r[3]!)];
		}
	}
}

/** Every coordinate of a mark passed through `f` (x, y in, x, y out): the one way a mark is moved or resized. */
function mapped(m: Mark, f: (x: number, y: number) => [number, number]): Partial<Mark> {
	const pairs = (list: number[]) => {
		const out: number[] = [];
		for (let i = 0; i + 1 < list.length; i += 2) out.push(...f(list[i]!, list[i + 1]!));
		return rounded(out);
	};
	const out: Partial<Mark> = {};
	if (m.q) out.q = m.q.map(pairs);
	if (m.paths) out.paths = m.paths.map(pairs);
	if (m.l) out.l = pairs(m.l);
	if (m.r) out.r = pairs(m.r);
	return out;
}

/** The fields that change when a mark is moved by dx, dy. */
export const moved = (m: Mark, dx: number, dy: number): Partial<Mark> => mapped(m, (x, y) => [x + dx, y + dy]);

/** The fields that change when a mark's box becomes `to`: its geometry stretched to fit. */
export function resized(m: Mark, to: Box): Partial<Mark> {
	const from = m.k === "ink" || m.k === "line" || m.k === "arrow" ? span(m.k === "ink" ? (m.paths ?? []).flat() : (m.l ?? [])) : boundsOf(m);
	// a stroke's box is drawn round its line's thickness: the line itself stays that far inside
	const inset = m.k === "ink" ? Math.min((m.w ?? 1.5) / 2, (to[2] - to[0]) / 2 - 0.5, (to[3] - to[1]) / 2 - 0.5) : 0;
	to = [to[0] + inset, to[1] + inset, to[2] - inset, to[3] - inset];
	const [fw, fh] = [from[2] - from[0], from[3] - from[1]];
	const sx = fw > 0.01 ? (to[2] - to[0]) / fw : 1;
	const sy = fh > 0.01 ? (to[3] - to[1]) / fh : 1;
	return mapped(m, (x, y) => [to[0] + (x - from[0]) * sx, to[1] + (y - from[1]) * sy]);
}

function nearSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
	const [dx, dy] = [bx - ax, by - ay];
	const len = dx * dx + dy * dy;
	const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function inQuad(x: number, y: number, q: number[]) {
	// top left, top right, bottom left, bottom right: walked round as a polygon
	const poly = [q[0]!, q[1]!, q[2]!, q[3]!, q[6]!, q[7]!, q[4]!, q[5]!];
	let inside = false;
	for (let i = 0, j = 6; i < 8; j = i, i += 2) {
		const [xi, yi, xj, yj] = [poly[i]!, poly[i + 1]!, poly[j]!, poly[j + 1]!];
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

/** Is the point on the mark? `slack` is how near counts, in points (a finger's or a pointer's reach at this zoom). */
export function hits(m: Mark, x: number, y: number, slack: number): boolean {
	const b = boundsOf(m);
	if (x < b[0] - slack || y < b[1] - slack || x > b[2] + slack || y > b[3] + slack) return false;
	switch (m.k) {
		case "highlight":
		case "underline":
		case "strike":
			return (m.q ?? []).some((q) => inQuad(x, y, q));
		case "ink":
			return (m.paths ?? []).some((p) => {
				if (p.length === 2) return Math.hypot(x - p[0]!, y - p[1]!) <= slack + (m.w ?? 1.5);
				for (let i = 0; i + 3 < p.length; i += 2) if (nearSegment(x, y, p[i]!, p[i + 1]!, p[i + 2]!, p[i + 3]!) <= slack + (m.w ?? 1.5) / 2) return true;
				return false;
			});
		case "line":
		case "arrow":
			return !!m.l && nearSegment(x, y, m.l[0]!, m.l[1]!, m.l[2]!, m.l[3]!) <= slack + (m.w ?? 1.5) / 2;
		case "rect": {
			if (m.fill) return true;
			const edge = slack + (m.w ?? 1.5);
			return x < b[0] + edge || x > b[2] - edge || y < b[1] + edge || y > b[3] - edge;
		}
		case "ellipse": {
			const [cx, cy, rx, ry] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, (b[2] - b[0]) / 2, (b[3] - b[1]) / 2];
			if (rx <= 0 || ry <= 0) return true;
			const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
			return m.fill ? d <= 1 : Math.abs(d - 1) * Math.min(rx, ry) <= slack + (m.w ?? 1.5);
		}
		default:
			return true;
	}
}

/**
 * Rectangles of selected words (x1, y1, x2, y2 with y1 the top, in any one flat space) joined
 * line by line: a selection is many small boxes, one a run of letters, and a highlight is one
 * box a line.
 */
export function lines(rects: Box[]): Box[] {
	const sorted = rects.filter((r) => r[2] - r[0] > 0.5 && r[3] - r[1] > 0.5).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
	const out: Box[] = [];
	for (const r of sorted) {
		const mid = (r[1] + r[3]) / 2;
		const row = out.find((o) => mid > o[1] && mid < o[3] && r[0] <= o[2] + (o[3] - o[1]) * 0.9 && r[2] >= o[0] - (o[3] - o[1]) * 0.9);
		if (row) {
			row[0] = Math.min(row[0], r[0]);
			row[1] = Math.min(row[1], r[1]);
			row[2] = Math.max(row[2], r[2]);
			row[3] = Math.max(row[3], r[3]);
		} else out.push([...r]);
	}
	return out;
}

/** A drawn stroke with the points that say nothing taken out (Ramer, Douglas and Peucker's rule). */
export function simplified(points: number[], slack: number): number[] {
	const n = points.length / 2;
	if (n < 3) return rounded(points);
	const keep = new Uint8Array(n);
	keep[0] = keep[n - 1] = 1;
	const stack: [number, number][] = [[0, n - 1]];
	while (stack.length) {
		const [a, b] = stack.pop()!;
		let [far, at] = [0, -1];
		for (let i = a + 1; i < b; i++) {
			const d = nearSegment(points[i * 2]!, points[i * 2 + 1]!, points[a * 2]!, points[a * 2 + 1]!, points[b * 2]!, points[b * 2 + 1]!);
			if (d > far) [far, at] = [d, i];
		}
		if (far > slack && at > 0) {
			keep[at] = 1;
			stack.push([a, at], [at, b]);
		}
	}
	const out: number[] = [];
	for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i * 2]!, points[i * 2 + 1]!);
	return rounded(out);
}

/** Words broken into lines no wider than `width`, by a rule that measures a run of letters. */
export function wrapped(text: string, width: number, measure: (run: string) => number): string[] {
	const out: string[] = [];
	for (const para of text.split("\n")) {
		let line = "";
		// a word, or one letter of a script written without spaces
		for (const word of para.match(/[　-鿿가-힯＀-￯]|\s+|[^\s　-鿿가-힯＀-￯]+/g) ?? []) {
			if (line && measure(line + word) > width && word.trim()) {
				out.push(line.trimEnd());
				line = "";
			}
			let rest = word;
			// a word longer than the box is cut where it has to be
			while (!line && rest.length > 1 && measure(rest) > width) {
				let cut = rest.length - 1;
				while (cut > 1 && measure(rest.slice(0, cut)) > width) cut--;
				out.push(rest.slice(0, cut));
				rest = rest.slice(cut);
			}
			line += line || rest.trim() ? rest : "";
		}
		out.push(line.trimEnd());
	}
	return out;
}

// ── operations on the state ──────────────────────────────────────────────────

const esc = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** Puts a value into one of the state's maps, making the map when it is not there yet. */
export function put(state: State, map: "marks" | "fields" | "turns" | "gone", key: string, value: unknown): Op[] {
	const have = state[map] as Record<string, unknown> | undefined;
	if (!have) return [{ op: "add", path: `/${map}`, value: { [key]: value } }];
	return [{ op: key in have ? "replace" : "add", path: `/${map}/${esc(key)}`, value }];
}

/** Takes keys out of one of the state's maps, and the map with them when nothing is left in it. */
export function take(state: State, map: "marks" | "fields" | "turns" | "gone", keys: string[]): Op[] {
	const have = state[map] as Record<string, unknown> | undefined;
	if (!have) return [];
	const there = keys.filter((k) => k in have);
	if (!there.length) return [];
	if (there.length === Object.keys(have).length) return [{ op: "remove", path: `/${map}` }];
	return there.map((k) => ({ op: "remove", path: `/${map}/${esc(k)}` }));
}

/** Changes some fields of a mark: one operation a field, so two people changing different things of one mark both land. */
export function patch(id: string, mark: Mark, fields: Partial<Mark>): Op[] {
	const ops: Op[] = [];
	for (const [key, value] of Object.entries(fields)) {
		const path = `/marks/${esc(id)}/${key}`;
		if (value === undefined) {
			if (key in mark) ops.push({ op: "remove", path });
		} else ops.push({ op: key in mark ? "replace" : "add", path, value });
	}
	return ops;
}

function at(state: unknown, path: string): { has: boolean; value: unknown } {
	let now = state as Record<string, unknown> | undefined;
	for (const part of path.split("/").slice(1)) {
		const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
		if (now === null || typeof now !== "object" || !(key in now)) return { has: false, value: undefined };
		now = now[key] as Record<string, unknown>;
	}
	return { has: true, value: now };
}

/** The operations that take `ops` back, worked out on the state before they are made. */
export function inverse(state: State, ops: Op[]): Op[] {
	const back: Op[] = [];
	for (const op of ops) {
		if (op.op === "test" || op.op === "text") continue;
		const was = at(state, op.path);
		if (op.op === "remove") {
			if (was.has) back.unshift({ op: "add", path: op.path, value: structuredClone(was.value) });
		} else back.unshift(was.has ? { op: "replace", path: op.path, value: structuredClone(was.value) } : { op: "remove", path: op.path });
	}
	return back;
}

/** The marks of a state as a list, oldest first, the order they are drawn in. */
export function marksOf(state: State | null | undefined): [string, Mark][] {
	return Object.entries(state?.marks ?? {}).sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0) || (a[0] < b[0] ? -1 : 1));
}

/** A page's turn as the person sees it: the PDF's own, and the quarter turns added here. */
export const turned = (own: number, added: number | undefined) => ((((own + (added ?? 0)) % 360) + 360) % 360) as 0 | 90 | 180 | 270;

/** A mark in a few words, for a list and for an agent. */
export function words(m: Mark): string {
	const said = (m.k === "text" ? m.text : m.note || m.text)?.replace(/\s+/g, " ").trim();
	const what = { highlight: "Highlight", underline: "Underline", strike: "Strikethrough", ink: m.mul ? "Highlighter" : "Pen", rect: "Box", ellipse: "Oval", line: "Line", arrow: "Arrow", text: "Text", note: "Note" }[m.k] ?? "Mark";
	return said ? `${what}: ${said.length > 80 ? said.slice(0, 79) + "…" : said}` : what;
}
