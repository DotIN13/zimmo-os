// Markup: what is drawn over a picture before Done. Each item (a pen stroke, a highlighter stroke,
// a line, an arrow, a rectangle, an ellipse, words) is kept as a thing, not as pixels, so it can be
// picked, moved, changed and deleted until the picture is saved.
//
// An item is glued to the picture: `at` is its anchor in the source's own pixels, and `m` carries
// its own little space (x right, y down, as the screen was when it was made) into the source's. So
// an item drawn upright stays as drawn when the picture is later turned or straightened: it turns
// with the picture, as ink on a print would.
//
//   { id, kind: "pen" | "marker", at, m, pts: [[x, y], …], color, width }
//   { id, kind: "line" | "arrow", at, m, to: [x, y], color, width }
//   { id, kind: "rect" | "ellipse", at, m, w, h, color, width }
//   { id, kind: "text", at, m, text, size, color, box: [w, h] }

import { act, back, mul, rotation } from "./geometry.mjs";

export const KINDS = ["pen", "marker", "line", "arrow", "rect", "ellipse", "text"];
export const COLOURS = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#007aff", "#af52de", "#ffffff", "#1d1d1f"];
export const FONT = (size) => `600 ${size}px Inter, system-ui, sans-serif`;
const LINE = 1.25; // a line of words is this many times its size

export const newId = () => Math.random().toString(36).slice(2, 9);

/** The frame for an item made now: upright on the screen under this geometry. */
export const frameFor = (geo) => back(mul(rotation(geo.angle ?? 0), geo.m ?? [1, 0, 0, 1]));

/** A source point in an item's own space. */
export const toLocal = (item, [x, y]) => act(back(item.m), [x - item.at[0], y - item.at[1]]);

/** The box around an item in its own space: [x0, y0, x1, y1], the stroke's width included. */
export function bounds(item) {
	const pad = (item.width ?? 0) / 2;
	let xs;
	let ys;
	if (item.kind === "pen" || item.kind === "marker") {
		xs = item.pts.map((p) => p[0]);
		ys = item.pts.map((p) => p[1]);
	} else if (item.kind === "line" || item.kind === "arrow") {
		xs = [0, item.to[0]];
		ys = [0, item.to[1]];
	} else if (item.kind === "text") {
		xs = [0, item.box?.[0] ?? item.size * 0.6 * Math.max(1, ...String(item.text).split("\n").map((l) => l.length))];
		ys = [0, item.box?.[1] ?? item.size * LINE * String(item.text).split("\n").length];
	} else {
		xs = [0, item.w];
		ys = [0, item.h];
	}
	const head = item.kind === "arrow" ? item.width * 1.7 : 0;
	return [Math.min(...xs) - pad - head, Math.min(...ys) - pad - head, Math.max(...xs) + pad + head, Math.max(...ys) + pad + head];
}

const segment = (p, a, b) => {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	const len = dx * dx + dy * dy;
	const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
	return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};

/** Is a source point on this item, within `slack` source pixels? Strokes by their ink, shapes and words by their box. */
export function hit(item, point, slack = 0) {
	const p = toLocal(item, point);
	const reach = (item.width ?? 0) / 2 + slack;
	if (item.kind === "pen" || item.kind === "marker") {
		if (item.pts.length === 1) return Math.hypot(p[0] - item.pts[0][0], p[1] - item.pts[0][1]) <= reach;
		for (let i = 1; i < item.pts.length; i++) if (segment(p, item.pts[i - 1], item.pts[i]) <= reach) return true;
		return false;
	}
	if (item.kind === "line" || item.kind === "arrow") return segment(p, [0, 0], item.to) <= reach + (item.kind === "arrow" ? item.width : 0);
	const [x0, y0, x1, y1] = bounds(item);
	return p[0] >= x0 - slack && p[0] <= x1 + slack && p[1] >= y0 - slack && p[1] <= y1 + slack;
}

/** The topmost item under a source point, or null. */
export const pick = (items, point, slack = 0) => items.findLast((item) => hit(item, point, slack)) ?? null;

/** An item moved by a step given in source pixels. */
export const moved = (item, [dx, dy]) => ({ ...item, at: [item.at[0] + dx, item.at[1] + dy] });

/**
 * Draws an item. The context must already carry source pixels to where they show. Words need
 * their font loaded; lines of words are split at line breaks.
 */
export function drawItem(ctx, item) {
	ctx.save();
	ctx.transform(item.m[0], item.m[1], item.m[2], item.m[3], item.at[0], item.at[1]);
	ctx.strokeStyle = ctx.fillStyle = item.color;
	ctx.lineWidth = item.width ?? 1;
	ctx.lineCap = ctx.lineJoin = "round";
	if (item.kind === "pen" || item.kind === "marker") {
		if (item.kind === "marker") {
			// a highlighter lets the picture show through and darkens it, as ink on paper
			ctx.globalAlpha = 0.5;
			ctx.globalCompositeOperation = "multiply";
			ctx.lineCap = "butt";
		}
		const pts = item.pts;
		ctx.beginPath();
		ctx.moveTo(pts[0][0], pts[0][1]);
		if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.01, pts[0][1]);
		// through the midpoints, so a hand's corners come out round
		for (let i = 1; i < pts.length - 1; i++) ctx.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
		if (pts.length > 1) ctx.lineTo(pts.at(-1)[0], pts.at(-1)[1]);
		ctx.stroke();
	} else if (item.kind === "line" || item.kind === "arrow") {
		const [x, y] = item.to;
		const len = Math.hypot(x, y) || 1;
		const head = item.kind === "arrow" ? Math.min(len, item.width * 4.2) : 0;
		ctx.beginPath();
		ctx.moveTo(0, 0);
		// the shaft stops inside the head, so the tip stays sharp
		ctx.lineTo(x - (x / len) * head * 0.8, y - (y / len) * head * 0.8);
		ctx.stroke();
		if (head) {
			const ux = x / len;
			const uy = y / len;
			const half = head * 0.48;
			ctx.beginPath();
			ctx.moveTo(x, y);
			ctx.lineTo(x - ux * head - uy * half, y - uy * head + ux * half);
			ctx.lineTo(x - ux * head + uy * half, y - uy * head - ux * half);
			ctx.closePath();
			ctx.fill();
		}
	} else if (item.kind === "rect") {
		ctx.lineJoin = "miter";
		ctx.strokeRect(Math.min(0, item.w), Math.min(0, item.h), Math.abs(item.w), Math.abs(item.h));
	} else if (item.kind === "ellipse") {
		ctx.beginPath();
		ctx.ellipse(item.w / 2, item.h / 2, Math.abs(item.w / 2), Math.abs(item.h / 2), 0, 0, Math.PI * 2);
		ctx.stroke();
	} else if (item.kind === "text") {
		ctx.font = FONT(item.size);
		ctx.textBaseline = "top";
		String(item.text)
			.split("\n")
			.forEach((line, i) => ctx.fillText(line, 0, i * item.size * LINE + item.size * 0.12));
	}
	ctx.restore();
}

/** How much room words take: [w, h] in their own space. `ctx` is any 2D context. */
export function measure(ctx, item) {
	ctx.save();
	ctx.font = FONT(item.size);
	const lines = String(item.text).split("\n");
	const w = Math.max(1, ...lines.map((line) => ctx.measureText(line).width));
	ctx.restore();
	return [w, lines.length * item.size * LINE];
}

const colourOk = (c) => typeof c === "string" && /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$|^[a-z]+$|^(rgb|hsl)a?\(/i.test(c.trim());
const pointOk = (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

/**
 * An item from the plain form an agent gives, in the picture's pixels as it stands:
 *   { kind: "line" | "arrow", x, y, x2, y2 }        { kind: "rect" | "ellipse", x, y, w, h }
 *   { kind: "pen" | "highlight", points: [[x, y], …] }   { kind: "text", x, y, text, size }
 * each with `color` and `width` if wanted. `pic` is { w, h }. Throws with the reason when a shape is not one.
 */
export function fromShape(shape, pic, frame = [1, 0, 0, 1]) {
	if (!shape || typeof shape !== "object") throw new Error("A shape is an object with a kind");
	const kind = shape.kind === "highlight" || shape.kind === "highlighter" ? "marker" : shape.kind === "rectangle" ? "rect" : shape.kind;
	if (!KINDS.includes(kind)) throw new Error(`There is no shape "${shape.kind}". There are: line, arrow, rect, ellipse, pen, highlight, text`);
	const color = shape.color ?? shape.colour ?? (kind === "marker" ? "#ffcc00" : "#ff3b30");
	if (!colourOk(color)) throw new Error(`"${color}" is not a colour; give one like #ff3b30`);
	const base = Math.max(pic.w, pic.h);
	const width = shape.width ?? shape.size ?? Math.max(2, Math.round(base / (kind === "marker" ? 40 : 200)));
	if (kind !== "text" && (typeof width !== "number" || !(width > 0) || width > base)) throw new Error(`A ${shape.kind}'s width is a number of pixels above 0 and no wider than the picture`);
	const need = (...keys) => {
		for (const k of keys) if (typeof shape[k] !== "number" || !Number.isFinite(shape[k])) throw new Error(`A ${shape.kind} needs "${k}" as a number`);
	};
	const item = { id: newId(), kind, m: frame, color };
	if (kind === "pen" || kind === "marker") {
		if (!Array.isArray(shape.points) || !shape.points.length || !shape.points.every(pointOk)) throw new Error(`A ${shape.kind} needs "points": a list of [x, y] pairs`);
		const [ox, oy] = shape.points[0];
		return { ...item, at: [ox, oy], pts: shape.points.map(([x, y]) => [x - ox, y - oy]), width };
	}
	if (kind === "line" || kind === "arrow") {
		need("x", "y", "x2", "y2");
		return { ...item, at: [shape.x, shape.y], to: [shape.x2 - shape.x, shape.y2 - shape.y], width };
	}
	if (kind === "rect" || kind === "ellipse") {
		need("x", "y", "w", "h");
		if (!(Math.abs(shape.w) > 0) || !(Math.abs(shape.h) > 0)) throw new Error(`A ${shape.kind} needs a width and a height that are not 0`);
		return { ...item, at: [shape.x, shape.y], w: shape.w, h: shape.h, width };
	}
	if (typeof shape.text !== "string" || !shape.text.trim()) throw new Error('Text needs "text": the words to write');
	const size = shape.size ?? Math.max(10, Math.round(pic.h / 12));
	if (typeof size !== "number" || !(size > 0) || size > MAX_TEXT) throw new Error(`Text's size is its height in pixels, above 0 and at most ${MAX_TEXT}`);
	return { ...item, at: [shape.x ?? Math.round(pic.w * 0.05), shape.y ?? Math.round(pic.h * 0.05)], text: shape.text, size, color: shape.color ?? shape.colour ?? "#ffffff" };
}
const MAX_TEXT = 4000;

/** A few words for an item, for lists and for the record of edits. */
export const nameOf = (item) => ({ pen: "pen stroke", marker: "highlight", line: "line", arrow: "arrow", rect: "rectangle", ellipse: "ellipse", text: "words" })[item.kind] ?? item.kind;
