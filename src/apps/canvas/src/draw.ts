// Plays the engine's display list onto a canvas (crates/zimmo-pen/src/display.rs has the format).
//
// The list is a flat run of numbers: one subtree per item, each starting with its box on the stage
// and how many numbers it takes, so what is out of view is skipped without being read. Words,
// colours, fonts and outlines are named by their place in a table of strings that only grows.
//
// The engine decides everything; this file only draws. It keeps nothing between frames but the
// pictures and icons it has loaded.

const ITEM = 1;
const MATRIX = 2;
const OPACITY = 3;
const LAYER_BEGIN = 4;
const LAYER_END = 5;
const CLIP_BEGIN = 6;
const CLIP_END = 7;
const RECT = 10;
const ELLIPSE = 11;
const PATH = 12;
const FILL = 20;
const STROKE = 21;
const SIDES = 22;
const SHADOW = 23;
const INNER = 24;
const TEXT = 30;
const ICON = 31;
const PLACEHOLDER = 32;
const BACKDROP = 25;

export interface View {
	/** A stage point is on screen at `stage * zoom + (x, y)`, in CSS pixels. */
	x: number;
	y: number;
	zoom: number;
	/** Device pixels to a CSS pixel. */
	dpr: number;
	width: number;
	height: number;
}

type Shape = { kind: "none" } | { kind: "rect"; w: number; h: number; r: [number, number, number, number] } | { kind: "ellipse"; w: number; h: number } | { kind: "path"; d: string; evenodd: boolean };
type Matrix = [number, number, number, number, number, number];

/** What the picture needs from outside the list: pictures by address and icons by name. */
export interface Assets {
	/** A loaded picture, or null while it loads or when it cannot be had. */
	image(url: string): HTMLImageElement | null;
	/** An icon's inner SVG markup (24 by 24, drawn in lines), or null. */
	icon(name: string): string | null;
}

const iconPaths = new Map<string, Array<{ path: Path2D; fill: boolean }>>();

/** An icon's markup as outlines a canvas can stroke. Lucide's icons are paths, lines, circles, rects and polylines. */
function iconShapes(name: string, markup: string): Array<{ path: Path2D; fill: boolean }> {
	const known = iconPaths.get(name);
	if (known) return known;
	const out: Array<{ path: Path2D; fill: boolean }> = [];
	const num = (el: Element, key: string) => Number(el.getAttribute(key) ?? 0);
	const svg = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg">${markup}</svg>`, "image/svg+xml");
	for (const el of svg.documentElement.children) {
		const p = new Path2D();
		switch (el.tagName) {
			case "path":
				p.addPath(new Path2D(el.getAttribute("d") ?? ""));
				break;
			case "line":
				p.moveTo(num(el, "x1"), num(el, "y1"));
				p.lineTo(num(el, "x2"), num(el, "y2"));
				break;
			case "circle":
				p.arc(num(el, "cx"), num(el, "cy"), num(el, "r"), 0, Math.PI * 2);
				break;
			case "ellipse":
				p.ellipse(num(el, "cx"), num(el, "cy"), num(el, "rx"), num(el, "ry"), 0, 0, Math.PI * 2);
				break;
			case "rect":
				p.roundRect(num(el, "x"), num(el, "y"), num(el, "width"), num(el, "height"), num(el, "rx") || num(el, "ry"));
				break;
			case "polyline":
			case "polygon": {
				const pts = (el.getAttribute("points") ?? "").trim().split(/[\s,]+/).map(Number);
				for (let i = 0; i + 1 < pts.length; i += 2) (i ? p.lineTo(pts[i], pts[i + 1]) : p.moveTo(pts[i], pts[i + 1]));
				if (el.tagName === "polygon") p.closePath();
				break;
			}
			default:
				continue;
		}
		out.push({ path: p, fill: el.getAttribute("fill") === "currentColor" });
	}
	iconPaths.set(name, out);
	return out;
}

/** A shape as an outline in the item's own pixels, grown by `grow` on every side. */
/** A mesh gradient as a small picture: each pixel the colours of the points, nearer ones weighing
 *  more (inverse distance), kept by its colours and points so it is made once. */
const meshes = new Map<string, HTMLCanvasElement>();
function meshPicture(w: number, h: number, points: Array<[number, number, string]>): HTMLCanvasElement {
	const key = `${w}|${h}|${points.map((p) => p.join(",")).join(";")}`;
	let pic = meshes.get(key);
	if (pic) return pic;
	const N = 48;
	pic = document.createElement("canvas");
	pic.width = pic.height = N;
	const g = pic.getContext("2d")!;
	const probe = document.createElement("canvas").getContext("2d")!;
	const rgba = points.map(([x, y, colour]) => {
		probe.clearRect(0, 0, 1, 1);
		probe.fillStyle = "#000";
		probe.fillStyle = colour;
		probe.fillRect(0, 0, 1, 1);
		const d = probe.getImageData(0, 0, 1, 1).data;
		return [x / Math.max(w, 1e-6), y / Math.max(h, 1e-6), d[0], d[1], d[2], d[3]];
	});
	const img = g.createImageData(N, N);
	for (let py = 0; py < N; py++)
		for (let px = 0; px < N; px++) {
			const [u, v] = [(px + 0.5) / N, (py + 0.5) / N];
			let [sw, r, gg, b, a] = [0, 0, 0, 0, 0];
			for (const [x, y, cr, cg, cb, ca] of rgba) {
				const wgt = 1 / Math.pow((u - x) ** 2 + (v - y) ** 2 + 1e-4, 1.5);
				sw += wgt;
				r += cr * wgt;
				gg += cg * wgt;
				b += cb * wgt;
				a += ca * wgt;
			}
			const o = (py * N + px) * 4;
			img.data.set([r / sw, gg / sw, b / sw, a / sw], o);
		}
	g.putImageData(img, 0, 0);
	if (meshes.size > 64) meshes.clear();
	meshes.set(key, pic);
	return pic;
}

function outline(shape: Shape, grow = 0): Path2D {
	const p = new Path2D();
	if (shape.kind === "rect") {
		const w = Math.max(0, shape.w + grow * 2);
		const h = Math.max(0, shape.h + grow * 2);
		const r = shape.r.map((v) => Math.max(0, Math.min(v + (v > 0 ? grow : 0), w / 2, h / 2)));
		if (r.some((v) => v > 0)) p.roundRect(-grow, -grow, w, h, r);
		else p.rect(-grow, -grow, w, h);
	} else if (shape.kind === "ellipse") {
		p.ellipse(shape.w / 2, shape.h / 2, Math.max(0, shape.w / 2 + grow), Math.max(0, shape.h / 2 + grow), 0, 0, Math.PI * 2);
	} else if (shape.kind === "path") {
		p.addPath(new Path2D(shape.d));
	}
	return p;
}

const sizeOf = (shape: Shape): [number, number] => (shape.kind === "rect" || shape.kind === "ellipse" ? [shape.w, shape.h] : [0, 0]);

/**
 * Draws a display list. `strings` is the engine's table so far. Answers the addresses of pictures
 * and names of icons it met and could not draw yet, so the caller can fetch them and draw again.
 */
export function play(ctx: CanvasRenderingContext2D, list: Float32Array, strings: string[], view: View, assets: Assets, cull = true): Set<string> {
	const missing = new Set<string>();
	const s = (i: number) => strings[list[i]] ?? "";
	const scale = view.zoom * view.dpr;
	const base: Matrix = [scale, 0, 0, scale, view.x * view.dpr, view.y * view.dpr];
	// what is in view, on the stage
	const seen = { x1: -view.x / view.zoom, y1: -view.y / view.zoom, x2: (view.width - view.x) / view.zoom, y2: (view.height - view.y) / view.zoom };
	let m: Matrix = [1, 0, 0, 1, 0, 0];
	let alpha = 1;
	let shape: Shape = { kind: "none" };
	// a layer is drawn apart, then laid down faded or blurred
	const layers: Array<{ ctx: CanvasRenderingContext2D; alpha: number; blur: number }> = [];
	let c = ctx;

	const place = (target = c) => {
		target.setTransform(base[0], base[1], base[2], base[3], base[4], base[5]);
		target.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
	};

	/** Reads a paint at `i`: how to fill with it, and how many numbers it took. */
	const paint = (i: number): { style: string | CanvasGradient | CanvasPattern | null; took: number; picture?: { url: string; mode: number; opacity: number }; around?: [number, number, number, number] } => {
		const kind = list[i];
		if (kind === 0) return { style: s(i + 1), took: 2 };
		if (kind === 1 || kind === 2) {
			const count = list[i + 5];
			const [a, b, cc, d] = [list[i + 1], list[i + 2], list[i + 3], list[i + 4]];
			// an oval gradient is a round one drawn in a squeezed space: the caller squeezes the shape back
			const g = kind === 1 ? c.createLinearGradient(a, b, cc, d) : c.createRadialGradient(0, 0, 0, 0, 0, 1);
			for (let k = 0; k < count; k++) {
				try {
					g.addColorStop(Math.max(0, Math.min(1, list[i + 6 + k * 2])), s(i + 7 + k * 2));
				} catch {
					// a colour the browser does not know: that stop is left out
				}
			}
			return { style: g, took: 6 + count * 2, ...(kind === 2 ? { around: [a, b, cc || 1, d || 1] as [number, number, number, number] } : {}) };
		}
		if (kind === 3) {
			const count = list[i + 4];
			const g = c.createConicGradient((list[i + 3] * Math.PI) / 180, list[i + 1], list[i + 2]);
			for (let k = 0; k < count; k++) {
				try {
					g.addColorStop(Math.max(0, Math.min(1, list[i + 5 + k * 2])), s(i + 6 + k * 2));
				} catch {}
			}
			return { style: g, took: 5 + count * 2 };
		}
		if (kind === 5) {
			const [w, h, count] = [list[i + 1], list[i + 2], list[i + 3]];
			const points: Array<[number, number, string]> = [];
			for (let k = 0; k < count; k++) points.push([list[i + 4 + k * 3], list[i + 5 + k * 3], s(i + 6 + k * 3)]);
			const pattern = c.createPattern(meshPicture(w, h, points), "no-repeat");
			pattern?.setTransform(new DOMMatrix([w / 48, 0, 0, h / 48, 0, 0]));
			return { style: pattern, took: 4 + count * 3 };
		}
		return { style: null, took: 4, picture: { url: s(i + 1), mode: list[i + 2], opacity: list[i + 3] } };
	};

	/** Fills or strokes an outline with a paint, in the item's space. */
	const lay = (p: Path2D, got: ReturnType<typeof paint>, how: "fill" | "stroke", rule: CanvasFillRule = "nonzero") => {
		if (got.style === null) return;
		place();
		c.globalAlpha = alpha;
		if (got.around) {
			// the round gradient's own space: centre at the origin, one unit to its edge
			const [cx, cy, rx, ry] = got.around;
			const back = new Path2D();
			back.addPath(p, new DOMMatrix([1 / rx, 0, 0, 1 / ry, -cx / rx, -cy / ry]));
			c.transform(rx, 0, 0, ry, cx, cy);
			if (how === "fill") {
				c.fillStyle = got.style;
				c.fill(back, rule);
			} else {
				c.strokeStyle = got.style;
				c.lineWidth /= Math.max(rx, ry) || 1;
				c.stroke(back);
			}
			return;
		}
		if (how === "fill") {
			c.fillStyle = got.style;
			c.fill(p, rule);
		} else {
			c.strokeStyle = got.style;
			c.stroke(p);
		}
	};

	let i = 0;
	while (i < list.length) {
		const op = list[i];
		if (op === ITEM) {
			const skip = list[i + 5];
			if (cull && layers.length === 0 && (list[i + 3] < seen.x1 || list[i + 1] > seen.x2 || list[i + 4] < seen.y1 || list[i + 2] > seen.y2)) i += 6 + skip;
			else i += 6;
		} else if (op === MATRIX) {
			m = [list[i + 1], list[i + 2], list[i + 3], list[i + 4], list[i + 5], list[i + 6]];
			alpha = 1;
			i += 7;
		} else if (op === OPACITY) {
			alpha = list[i + 1];
			i += 2;
		} else if (op === LAYER_BEGIN) {
			const apart = document.createElement("canvas");
			apart.width = ctx.canvas.width;
			apart.height = ctx.canvas.height;
			const inner = apart.getContext("2d");
			if (inner) {
				layers.push({ ctx: c, alpha: list[i + 1], blur: list[i + 2] });
				c = inner;
			}
			i += 3;
		} else if (op === LAYER_END) {
			const under = layers.pop();
			if (under) {
				under.ctx.save();
				under.ctx.setTransform(1, 0, 0, 1, 0, 0);
				under.ctx.globalAlpha = under.alpha;
				if (under.blur > 0) under.ctx.filter = `blur(${(under.blur / 2) * scale}px)`;
				under.ctx.drawImage(c.canvas, 0, 0);
				under.ctx.restore();
				c = under.ctx;
			}
			i += 1;
		} else if (op === CLIP_BEGIN) {
			c.save();
			place();
			c.clip(outline(shape), shape.kind === "path" && shape.evenodd ? "evenodd" : "nonzero");
			i += 1;
		} else if (op === CLIP_END) {
			c.restore();
			i += 1;
		} else if (op === RECT) {
			shape = { kind: "rect", w: list[i + 1], h: list[i + 2], r: [list[i + 3], list[i + 4], list[i + 5], list[i + 6]] };
			i += 7;
		} else if (op === ELLIPSE) {
			shape = { kind: "ellipse", w: list[i + 1], h: list[i + 2] };
			i += 3;
		} else if (op === PATH) {
			shape = { kind: "path", d: s(i + 1), evenodd: list[i + 2] !== 0 };
			i += 3;
		} else if (op === FILL) {
			const got = paint(i + 1);
			const rule: CanvasFillRule = shape.kind === "path" && shape.evenodd ? "evenodd" : "nonzero";
			if (got.picture) {
				const img = assets.image(got.picture.url);
				if (!img) missing.add(`image:${got.picture.url}`);
				else {
					const [w, h] = sizeOf(shape);
					c.save();
					place();
					c.clip(outline(shape), rule);
					c.globalAlpha = alpha * got.picture.opacity;
					const [iw, ih] = [img.naturalWidth || 1, img.naturalHeight || 1];
					if (got.picture.mode === 0) c.drawImage(img, 0, 0, w, h);
					else {
						// fill covers the box and is cut; fit shows the whole picture inside it
						const k = got.picture.mode === 1 ? Math.max(w / iw, h / ih) : Math.min(w / iw, h / ih);
						c.drawImage(img, (w - iw * k) / 2, (h - ih * k) / 2, iw * k, ih * k);
					}
					c.restore();
				}
			} else lay(outline(shape), got, "fill", rule);
			i += 1 + got.took;
		} else if (op === STROKE) {
			const [width, align, cap, join, dash] = [list[i + 1], list[i + 2], list[i + 3], list[i + 4], list[i + 5]];
			const got = paint(i + 6);
			// a box or an oval is drawn inside or outside its edge by drawing a smaller or a larger one
			const boxed = shape.kind === "rect" || shape.kind === "ellipse";
			const grow = boxed && align === 1 ? -width / 2 : boxed && align === 2 ? width / 2 : 0;
			c.save();
			c.lineWidth = width;
			c.lineCap = dash === 2 ? "round" : (["butt", "round", "square"] as const)[Math.min(2, cap)];
			c.lineJoin = (["miter", "round", "bevel"] as const)[Math.min(2, join)];
			const w = Math.max(1, width);
			c.setLineDash(dash === 1 ? [w * 4, w * 3] : dash === 2 ? [0.01, w * 2.5] : []);
			lay(outline(shape, grow), got, "stroke");
			c.restore();
			i += 6 + got.took;
		} else if (op === SIDES) {
			const [t, r, b, l] = [list[i + 1], list[i + 2], list[i + 3], list[i + 4]];
			const got = paint(i + 5);
			const [w, h] = sizeOf(shape);
			c.save();
			place();
			c.clip(outline(shape));
			const sides = new Path2D();
			for (const [x, y, bw, bh] of [[0, 0, w, t], [0, h - b, w, b], [0, 0, l, h], [w - r, 0, r, h]]) if (bw > 0 && bh > 0) sides.rect(x, y, bw, bh);
			lay(sides, got, "fill");
			c.restore();
			i += 5 + got.took;
		} else if (op === BACKDROP) {
			// a background blur: what is already drawn under the shape, blurred inside it
			const r = list[i + 1];
			c.save();
			place();
			c.clip(outline(shape));
			c.setTransform(1, 0, 0, 1, 0, 0);
			c.filter = `blur(${(r / 2) * scale}px)`;
			try {
				c.drawImage(c.canvas, 0, 0);
			} catch {}
			c.restore();
			i += 2;
		} else if (op === SHADOW || op === INNER) {
			const [dx, dy, blur, spread] = [list[i + 1], list[i + 2], list[i + 3], list[i + 4]];
			const colour = s(i + 5);
			const far = 1e5;
			c.save();
			place();
			c.globalAlpha = alpha;
			// a shadow falls only outside its shape, an inner one only inside it
			const edge = outline(shape);
			if (op === SHADOW) {
				const outside = new Path2D();
				outside.rect(-far, -far, far * 2, far * 2);
				outside.addPath(edge);
				c.clip(outside, "evenodd");
			} else c.clip(edge);
			if (blur > 0) c.filter = `blur(${(blur / 2) * scale}px)`;
			c.fillStyle = colour;
			const cast = new Path2D();
			if (op === SHADOW) cast.addPath(outline(shape, spread), new DOMMatrix([1, 0, 0, 1, dx, dy]));
			else {
				// everything but the shape, moved: what shows inside the edge is the shadow
				cast.rect(-far, -far, far * 2, far * 2);
				cast.addPath(outline(shape, -spread), new DOMMatrix([1, 0, 0, 1, dx, dy]));
			}
			try {
				c.fill(cast, op === SHADOW ? "nonzero" : "evenodd");
			} catch {}
			c.restore();
			i += 6;
		} else if (op === TEXT) {
			const [size, spacing, flags, lineHeight, count] = [list[i + 2], list[i + 3], list[i + 4], list[i + 5], list[i + 6]];
			const font = s(i + 1);
			const got = paint(i + 7);
			const lines = i + 7 + got.took;
			if (got.style !== null) {
				place();
				c.globalAlpha = alpha;
				c.font = font;
				c.fillStyle = got.style;
				c.textBaseline = "alphabetic";
				(c as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${spacing}px`;
				// the baseline within a line's box, for a font whose letters stand 0.97 em above it and hang 0.24 below
				const baseline = (lineHeight - size * 1.21) / 2 + size * 0.97;
				for (let k = 0; k < count; k++) {
					const at = lines + k * 4;
					const [x, y, w] = [list[at], list[at + 1], list[at + 2]];
					c.fillText(s(at + 3), x, y + baseline);
					const mark = Math.max(1, size / 14);
					if (flags & 1) c.fillRect(x, y + baseline + size * 0.12, w, mark);
					if (flags & 2) c.fillRect(x, y + baseline - size * 0.3, w, mark);
				}
				(c as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "0px";
			}
			i = lines + count * 4;
		} else if (op === ICON) {
			const [w, h, weight] = [list[i + 2], list[i + 3], list[i + 4]];
			const name = s(i + 1);
			const got = paint(i + 5);
			const markup = assets.icon(name);
			if (!markup) missing.add(`icon:${name}`);
			else if (typeof got.style === "string" || got.style) {
				const k = Math.min(w, h) / 24;
				c.save();
				place();
				c.globalAlpha = alpha;
				c.translate((w - 24 * k) / 2, (h - 24 * k) / 2);
				c.scale(k, k);
				c.strokeStyle = got.style;
				c.fillStyle = got.style;
				c.lineWidth = weight > 0 ? Math.max(0.5, (weight / 400) * 2) : 2;
				c.lineCap = "round";
				c.lineJoin = "round";
				for (const part of iconShapes(name, markup)) (part.fill ? c.fill(part.path) : c.stroke(part.path));
				c.restore();
			}
			i += 5 + got.took;
		} else if (op === PLACEHOLDER) {
			const [w, h] = [list[i + 1], list[i + 2]];
			c.save();
			place();
			c.globalAlpha = alpha;
			const box = new Path2D();
			box.roundRect(0, 0, w, h, Math.min(12, w / 2, h / 2));
			c.fillStyle = "#8881";
			c.fill(box);
			c.strokeStyle = "#8e8e93";
			c.setLineDash([6, 4]);
			c.stroke(box);
			c.fillStyle = "#8e8e93";
			c.font = "500 13px Inter, system-ui, sans-serif";
			c.textAlign = "center";
			c.textBaseline = "middle";
			c.fillText(s(i + 3), w / 2, h / 2, Math.max(0, w - 16));
			c.restore();
			i += 5;
		} else break; // not a list this engine wrote
	}
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.globalAlpha = 1;
	return missing;
}
