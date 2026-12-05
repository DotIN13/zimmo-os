// A recipe is everything an edit does to a picture, as data: how it is turned, straightened and
// cropped, the slider values, the look, what is drawn over it, and the size it ends at. The edit
// mode keeps one while the person works (nothing is written until Done) and an agent's action
// makes one from its input; the same renderer then makes the new picture from the file and the recipe.
//
//   { geo: { m, angle, crop, size }, adjust: { exposure, … }, filter: { name, strength }, blur, markup: [items] }

import { ADJUST, NEUTRAL, FILTERS, checkAdjust, filterValues, isNeutral } from "./pixels.mjs";
import { PLAIN, isPlain, turn, flip, layout, turnedSize, fitCrop, ratioCrop, ratioOf, cropFromRect, resizeTo } from "./geometry.mjs";
import { fromShape, nameOf } from "./markup.mjs";

export const fresh = () => ({ geo: { ...PLAIN, m: [...PLAIN.m] }, adjust: { ...NEUTRAL }, filter: { name: "none", strength: 100 }, blur: 0, markup: [] });

/** Does this recipe leave the picture exactly as it is? */
export const untouched = (r) => isPlain(r.geo) && isNeutral(r.adjust) && (r.filter.name === "none" || !r.filter.strength) && !r.blur && !r.markup.length;

// ── the kinds of picture ─────────────────────────────────────────────────────

/** The kinds a canvas can write. A picture of another kind (a GIF, an SVG) is shown and left as it is. */
export const WRITES = { "image/jpeg": { name: "JPEG", ext: "jpg", quality: 0.92, lossy: true }, "image/png": { name: "PNG", ext: "png", lossy: false }, "image/webp": { name: "WebP", ext: "webp", quality: 0.9, lossy: true } };
export const FORMATS = { jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const KIND_NAMES = { "image/gif": "GIF", "image/svg+xml": "SVG", "image/bmp": "BMP", "image/avif": "AVIF", "image/tiff": "TIFF", "image/x-icon": "icon" };
export const kindName = (type) => WRITES[type]?.name ?? KIND_NAMES[type] ?? (type ? type.replace(/^image\//, "") : "picture");

/** Why a picture of this kind cannot be changed here, or null when it can. */
export function whyNot(type) {
	if (WRITES[type]) return null;
	if (type === "image/svg+xml") return "An SVG is a drawing made of shapes, not pixels, so it can be looked at here but not edited";
	if (type === "image/gif") return "A GIF can hold many frames, and editing would keep only one, so it can be looked at here but not edited";
	return `A ${kindName(type)} picture can be looked at here but not edited: only JPEG, PNG and WebP can be written back`;
}

/** The name of a copy beside a file: "Lisbon.jpg" as PNG is "Lisbon copy.png". */
export function copyName(name, type) {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	return `${stem} copy.${WRITES[type]?.ext ?? (dot > 0 ? name.slice(dot + 1) : "png")}`;
}

/** 1536 → "1.5 KB". */
export function sizeWords(bytes) {
	if (!Number.isFinite(bytes)) return "";
	if (bytes < 1000) return `${bytes} bytes`;
	if (bytes < 999_500) return `${(bytes / 1000).toFixed(bytes < 99_500 ? 1 : 0).replace(/\.0$/, "")} KB`;
	return `${(bytes / 1e6).toFixed(bytes < 99.5e6 ? 1 : 0).replace(/\.0$/, "")} MB`;
}

// ── an agent's action as a recipe ────────────────────────────────────────────

const int = (input, key, what) => {
	const v = input[key];
	if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`"${what}" needs "${key}" as a number`);
	return v;
};

/**
 * The recipe for one action on a picture of `pic.w` by `pic.h` pixels. Throws an Error whose
 * message says what was wrong with the input; nothing is changed then. `auto` needs `pic.auto`,
 * the values Auto chose from the histogram.
 */
export function plan(action, input = {}, pic) {
	if (!pic || !(pic.w > 0) || !(pic.h > 0)) throw new Error("The picture has not loaded, so there is nothing to change");
	const r = fresh();
	const { w: W, h: H } = pic;
	if (action === "crop") {
		if (input.ratio !== undefined) return plan("crop_ratio", input, pic);
		const x = Math.max(0, Math.round(int(input, "x", "crop")));
		const y = Math.max(0, Math.round(int(input, "y", "crop")));
		const w = Math.min(W - x, Math.round(int(input, "w", "crop")));
		const h = Math.min(H - y, Math.round(int(input, "h", "crop")));
		if (w < 1 || h < 1) throw new Error(`That rectangle is outside the picture, which is ${W} by ${H} pixels`);
		r.geo.crop = cropFromRect(W, H, { x, y, w, h });
	} else if (action === "crop_ratio") {
		const ratio = ratioOf(input.ratio, W, H);
		const near = { cx: (input.x ?? W / 2) - W / 2, cy: (input.y ?? H / 2) - H / 2 };
		if (!Number.isFinite(near.cx) || !Number.isFinite(near.cy)) throw new Error('"x" and "y", the point to keep in the middle, are numbers');
		r.geo.crop = ratioCrop(W, H, 0, ratio, near);
	} else if (action === "resize") {
		r.geo.size = resizeTo({ w: W, h: H }, { w: input.w, h: input.h, unit: input.unit ?? "px", lock: input.lock ?? true });
	} else if (action === "rotate") {
		const degrees = input.degrees ?? 90;
		if (![90, 180, 270, -90].includes(degrees)) throw new Error(`A picture turns by 90, 180 or 270 degrees; for ${degrees}, use straighten (up to 45 either way)`);
		for (let i = 0; i < ((degrees + 360) % 360) / 90; i++) r.geo = turn(r.geo, "right");
	} else if (action === "flip") {
		const axis = { across: "across", horizontal: "across", down: "down", vertical: "down" }[input.axis ?? "across"];
		if (!axis) throw new Error(`A picture flips "across" (left to right) or "down" (top to bottom), not "${input.axis}"`);
		r.geo = flip(r.geo, axis);
	} else if (action === "straighten") {
		const degrees = int(input, "degrees", "straighten");
		if (Math.abs(degrees) > 45) throw new Error(`Straighten turns up to 45 degrees either way; ${degrees} is outside. Use rotate for quarter turns`);
		r.geo.angle = degrees;
	} else if (action === "adjust") {
		const values = checkAdjust(input);
		if (!Object.keys(values).length) throw new Error(`Give at least one adjustment: ${ADJUST.map((a) => a.key).join(", ")}`);
		Object.assign(r.adjust, values);
	} else if (action === "auto") {
		if (!pic.auto) throw new Error("The picture has not been read yet");
		Object.assign(r.adjust, pic.auto);
	} else if (action === "filter") {
		const name = String(input.name ?? "");
		filterValues(name, input.strength ?? 100); // throws when it is not a filter or a strength
		if (FILTERS[name].blur) r.blur = (FILTERS[name].blur * (input.strength ?? 100)) / 100;
		else r.filter = { name, strength: input.strength ?? 100 };
	} else if (action === "draw") {
		r.markup.push(fromShape({ kind: "pen", points: input.points, color: input.color ?? "#ff3b30", width: input.size ?? Math.max(3, W / 160) }, pic));
	} else if (action === "text") {
		r.markup.push(fromShape({ kind: "text", text: input.text === undefined ? undefined : String(input.text), x: input.x, y: input.y, size: input.size, color: input.color }, pic));
	} else if (action === "annotate") {
		if (!Array.isArray(input.shapes) || !input.shapes.length) throw new Error('"annotate" needs "shapes": a list of lines, arrows, rects, ellipses, pen strokes, highlights or text');
		if (input.shapes.length > 200) throw new Error("At most 200 shapes at a time");
		input.shapes.forEach((shape, i) => {
			try {
				r.markup.push(fromShape(shape, pic));
			} catch (err) {
				throw new Error(`Shape ${i + 1}: ${err.message}`);
			}
		});
	} else throw new Error(`Photos has no edit "${action}"`);
	return r;
}

/** What an export asks for, checked: { type, quality, name }. `from` is the picture's own kind and name. */
export function exportPlan(input = {}, from) {
	const format = input.format === undefined ? null : String(input.format).toLowerCase().replace(/^image\//, "");
	const type = format === null ? (WRITES[from.type] ? from.type : "image/png") : FORMATS[format];
	if (!type) throw new Error(`A picture is exported as jpeg, png or webp, not "${input.format}"`);
	let quality = WRITES[type].quality ?? null;
	if (input.quality !== undefined) {
		if (typeof input.quality !== "number" || !(input.quality >= 1) || input.quality > 100) throw new Error(`Quality goes from 1 to 100; ${input.quality} is outside`);
		if (WRITES[type].lossy) quality = input.quality / 100;
	}
	let name = input.name === undefined ? copyName(from.name, type) : String(input.name).trim();
	if (!name || /[\\/]/.test(name) || name.startsWith(".")) throw new Error("The copy's name is a file name, with no folder in it");
	if (!/\.[a-z0-9]+$/i.test(name)) name += `.${WRITES[type].ext}`;
	if (FORMATS[name.split(".").pop().toLowerCase()] !== type) throw new Error(`"${name}" does not end in .${WRITES[type].ext}, which a ${WRITES[type].name} file must`);
	return { type, quality, name };
}

// ── a recipe in words ────────────────────────────────────────────────────────

const signed = (v) => (v > 0 ? `+${v}` : String(v));

/** Short phrases for what a recipe does to a picture of pic.w by pic.h: ["crop to 1200 by 800", "exposure +0.3", …]. */
export function words(r, pic) {
	const out = [];
	const before = { w: pic.w, h: pic.h };
	const g = r.geo;
	const quarter = ((Math.round((Math.atan2(g.m[1], g.m[0]) * 2) / Math.PI) % 4) + 4) % 4;
	const mirrored = g.m[0] * g.m[3] - g.m[1] * g.m[2] < 0;
	if (mirrored) out.push(quarter % 2 ? "flip and turn" : quarter === 2 ? "flip across" : "flip down");
	else if (quarter) out.push(quarter === 1 ? "turn right" : quarter === 3 ? "turn left" : "turn around");
	if (g.angle) out.push(`straighten ${signed(Math.round(g.angle * 10) / 10)} degrees`);
	const l = layout(before.w, before.h, { ...g, size: null });
	const [W, H] = turnedSize(before.w, before.h, g.m);
	if (g.crop && (l.cw !== W || l.ch !== H)) out.push(`crop to ${l.cw} by ${l.ch}`);
	if (g.size && (g.size.w !== l.cw || g.size.h !== l.ch)) out.push(`resize to ${Math.round(g.size.w)} by ${Math.round(g.size.h)}`);
	for (const a of ADJUST) if (r.adjust[a.key]) out.push(`${a.key} ${signed(Math.round(r.adjust[a.key] * 100) / 100)}`);
	if (r.filter.name !== "none" && r.filter.strength) out.push(`${r.filter.name} filter${r.filter.strength < 100 ? ` at ${Math.round(r.filter.strength)}` : ""}`);
	if (r.blur) out.push("blur");
	if (r.markup.length) {
		const kinds = [...new Set(r.markup.map(nameOf))];
		out.push(r.markup.length === 1 ? kinds[0] : kinds.length === 1 ? `${r.markup.length} ${kinds[0]}${kinds[0].endsWith("s") ? "" : "s"}` : `${r.markup.length} marks`);
	}
	return out;
}

/** The size a recipe ends at. */
export const sizeAfter = (r, pic) => {
	const l = layout(pic.w, pic.h, r.geo);
	return { w: l.w, h: l.h };
};

export { fitCrop };
