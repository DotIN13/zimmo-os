// The geometry of Photos: turning by quarter turns, flipping, straightening by a few degrees,
// the crop that must stay filled, and resizing. Numbers only, so it runs in the page and in Node.
//
// Three spaces:
//   source    the file's own pixels, x right and y down from its top left
//   turned    the source after quarter turns and flips, centred on the picture's middle, then
//             rotated by the straighten angle. The crop is a rectangle here: { cx, cy, w, h }.
//   output    the crop's own pixels from its top left, scaled to the final size
//
// A turn or flip is a 2 by 2 matrix [a, b, c, d]: x' = a·x + c·y, y' = b·x + d·y (a canvas's order).

export const UPRIGHT = [1, 0, 0, 1];
const RIGHT = [0, 1, -1, 0]; // a quarter turn clockwise on screen (y runs down)
const LEFT = [0, -1, 1, 0];
const ACROSS = [-1, 0, 0, 1]; // mirror left to right
const DOWN = [1, 0, 0, -1]; // mirror top to bottom

export const mul = (p, q) => [p[0] * q[0] + p[2] * q[1], p[1] * q[0] + p[3] * q[1], p[0] * q[2] + p[2] * q[3], p[1] * q[2] + p[3] * q[3]];
export const act = (m, [x, y]) => [m[0] * x + m[2] * y, m[1] * x + m[3] * y];
export const rotation = (degrees) => {
	const t = (degrees * Math.PI) / 180;
	return [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t)];
};
/** The inverse of a turn, flip or rotation: its transpose. */
export const back = (m) => [m[0], m[2], m[1], m[3]];

export const PLAIN = Object.freeze({ m: UPRIGHT, angle: 0, crop: null, size: null });
export const isPlain = (geo) => !geo || (geo.m.every((v, i) => v === UPRIGHT[i]) && !geo.angle && !geo.crop && !geo.size);

/** The size of the picture once turned: a quarter turn swaps width and height. */
export const turnedSize = (sw, sh, m) => (m[0] !== 0 ? [sw, sh] : [sh, sw]);

/** A quarter turn, "right" (clockwise) or "left". The crop, the angle and a set size go round with the picture. */
export function turn(geo, way = "right") {
	const t = way === "left" ? LEFT : RIGHT;
	const crop = geo.crop && { cx: act(t, [geo.crop.cx, geo.crop.cy])[0], cy: act(t, [geo.crop.cx, geo.crop.cy])[1], w: geo.crop.h, h: geo.crop.w };
	return { ...geo, m: mul(t, geo.m), crop, size: geo.size && { w: geo.size.h, h: geo.size.w } };
}

/** A flip: "across" mirrors left to right, "down" top to bottom. A mirror reverses the straighten angle. */
export function flip(geo, axis = "across") {
	const f = axis === "down" ? DOWN : ACROSS;
	const crop = geo.crop && { ...geo.crop, cx: f[0] * geo.crop.cx, cy: f[3] * geo.crop.cy };
	return { ...geo, m: mul(f, geo.m), angle: -geo.angle || 0, crop };
}

/**
 * The crop that fits. `want` is the rectangle asked for, in turned space; the picture there is W by
 * H, rotated by `angle` degrees about its middle. The answer has the same shape (w to h), is as
 * large as `want` if that can lie inside the rotated picture anywhere, else as large as can, and
 * is moved no further than it must be to lie inside. So the crop is always filled with picture.
 */
export function fitCrop(W, H, angle, want) {
	const r = rotation(angle);
	const c = Math.abs(r[0]);
	const s = Math.abs(r[1]);
	let hw = want.w / 2;
	let hh = want.h / 2;
	// how far the crop's corners reach from its centre along the picture's own two axes
	let ex = hw * c + hh * s;
	let ey = hw * s + hh * c;
	const k = Math.min(1, W / 2 / ex, H / 2 / ey);
	hw *= k;
	hh *= k;
	ex *= k;
	ey *= k;
	// the centre, seen in the picture's own axes, may lie anywhere in a rectangle
	const [px, py] = act(back(r), [want.cx, want.cy]);
	const qx = Math.max(-(W / 2 - ex), Math.min(W / 2 - ex, px));
	const qy = Math.max(-(H / 2 - ey), Math.min(H / 2 - ey, py));
	const [cx, cy] = act(r, [qx, qy]);
	return { cx: cx || 0, cy: cy || 0, w: hw * 2, h: hh * 2 };
}

/** Does this crop lie inside the rotated picture, give or take `slack` pixels? */
export function cropInside(W, H, angle, crop, slack = 0.01) {
	const inv = back(rotation(angle));
	for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
		const [x, y] = act(inv, [crop.cx + (sx * crop.w) / 2, crop.cy + (sy * crop.h) / 2]);
		if (Math.abs(x) > W / 2 + slack || Math.abs(y) > H / 2 + slack) return false;
	}
	return true;
}

/** As far from the crop `from` (which fits) towards `to` (which may not) as still fits: for a handle being dragged. */
export function limitCrop(W, H, angle, from, to) {
	if (cropInside(W, H, angle, to)) return to;
	const at = (t) => ({ cx: from.cx + (to.cx - from.cx) * t, cy: from.cy + (to.cy - from.cy) * t, w: from.w + (to.w - from.w) * t, h: from.h + (to.h - from.h) * t });
	let lo = 0;
	let hi = 1;
	for (let i = 0; i < 24; i++) {
		const mid = (lo + hi) / 2;
		if (cropInside(W, H, angle, at(mid))) lo = mid;
		else hi = mid;
	}
	return at(lo);
}

/** The largest crop of a shape (w over h) that fits, centred as near to `near` as it can be. */
export function ratioCrop(W, H, angle, ratio, near = { cx: 0, cy: 0 }) {
	const big = 4 * (W + H);
	return fitCrop(W, H, angle, { cx: near.cx, cy: near.cy, w: big * ratio, h: big });
}

/** The shapes the crop tool offers. "original" is the picture's own, as it is turned now. */
export const RATIOS = { "1:1": 1, "4:3": 4 / 3, "3:2": 3 / 2, "16:9": 16 / 9, "3:4": 3 / 4, "2:3": 2 / 3, "9:16": 9 / 16 };
export function ratioOf(name, W, H) {
	if (name === "original") return W / H;
	if (RATIOS[name]) return RATIOS[name];
	const m = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(String(name ?? ""));
	if (!m || !(+m[1] > 0) || !(+m[2] > 0)) throw new Error(`"${name}" is not a shape to crop to. Give "original" or width:height, such as ${Object.keys(RATIOS).join(", ")}`);
	return +m[1] / +m[2];
}

/** The largest side a canvas may have, and the most pixels: a browser draws nothing past these. */
export const MAX_SIDE = 16384;
export const MAX_PIXELS = 100_000_000;

/**
 * Where everything ends up, for a source of sw by sh pixels under `geo`:
 * the turned size (W, H), the crop that fits, the output size (w, h), and `mat`, the six numbers
 * [a, b, c, d, e, f] that carry a source pixel to an output pixel (x' = a·x + c·y + e).
 */
export function layout(sw, sh, geo = PLAIN) {
	const [W, H] = turnedSize(sw, sh, geo.m);
	const crop = fitCrop(W, H, geo.angle, geo.crop ?? { cx: 0, cy: 0, w: W, h: H });
	// whole pixels; a straightened crop rounds down so its edge never shows a sliver of nothing
	const whole = geo.angle ? Math.floor : Math.round;
	const cw = Math.max(1, whole(crop.w + 1e-6));
	const ch = Math.max(1, whole(crop.h + 1e-6));
	const w = Math.max(1, Math.round(geo.size?.w ?? cw));
	const h = Math.max(1, Math.round(geo.size?.h ?? ch));
	const kx = w / cw;
	const ky = h / ch;
	const l = mul(rotation(geo.angle), geo.m);
	// output = scale · (l · (source − source's middle) − crop's middle + half the crop)
	const [mx, my] = act(l, [sw / 2, sh / 2]);
	const mat = [l[0] * kx, l[1] * ky, l[2] * kx, l[3] * ky, (-mx - crop.cx + cw / 2) * kx, (-my - crop.cy + ch / 2) * ky];
	return { W, H, crop, cw, ch, w, h, mat };
}

export const apply = (mat, [x, y]) => [mat[0] * x + mat[2] * y + mat[4], mat[1] * x + mat[3] * y + mat[5]];
export function invert(mat) {
	const [a, b, c, d, e, f] = mat;
	const det = a * d - b * c;
	return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}
/** Two of these one after the other: first `q`, then `p`. */
export const chain = (p, q) => [p[0] * q[0] + p[2] * q[1], p[1] * q[0] + p[3] * q[1], p[0] * q[2] + p[2] * q[3], p[1] * q[2] + p[3] * q[3], p[0] * q[4] + p[2] * q[5] + p[4], p[1] * q[4] + p[3] * q[5] + p[5]];

/** A crop given as the old action gave it (x, y, w, h from the top left of the picture as it stands) in turned space. */
export const cropFromRect = (W, H, { x, y, w, h }) => ({ cx: x + w / 2 - W / 2, cy: y + h / 2 - H / 2, w, h });
export const rectFromCrop = (W, H, crop) => ({ x: crop.cx - crop.w / 2 + W / 2, y: crop.cy - crop.h / 2 + H / 2, w: crop.w, h: crop.h });

/**
 * The size a resize asks for. Give w or h or both, in pixels or as a percent of what it is now;
 * with `lock` (the default) one of them given alone carries the other along in proportion.
 * Throws with the reason when the size is not one a picture can have.
 */
export function resizeTo(now, { w, h, unit = "px", lock = true } = {}) {
	const num = (v, name) => {
		if (v === undefined || v === null || v === "") return null;
		if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new Error(`The new ${name} must be a number above 0`);
		return v;
	};
	let nw = num(w, "width");
	let nh = num(h, "height");
	if (nw === null && nh === null) throw new Error("Give the new width, the new height, or both");
	if (unit !== "px" && unit !== "percent") throw new Error(`A size is in "px" or "percent", not "${unit}"`);
	if (unit === "percent") {
		if (nw !== null) nw = (now.w * nw) / 100;
		if (nh !== null) nh = (now.h * nh) / 100;
	}
	if (nw === null) nw = lock ? (nh * now.w) / now.h : now.w;
	if (nh === null) nh = lock ? (nw * now.h) / now.w : now.h;
	const out = { w: Math.max(1, Math.round(nw)), h: Math.max(1, Math.round(nh)) };
	if (out.w > MAX_SIDE || out.h > MAX_SIDE) throw new Error(`A picture can be at most ${MAX_SIDE} pixels on a side; ${out.w} by ${out.h} is larger`);
	if (out.w * out.h > MAX_PIXELS) throw new Error(`${out.w} by ${out.h} is ${Math.round((out.w * out.h) / 1e6)} megapixels; the most is ${MAX_PIXELS / 1e6}`);
	return out;
}
