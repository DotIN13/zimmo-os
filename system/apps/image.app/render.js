// Drawing a picture under a recipe. Two ways in:
//   renderView  what the window shows while editing: only the part in view, at the screen's size,
//               so a slider keeps up however large the file is
//   renderFull  the whole picture at its real size, for Done, Save a copy and an agent's action
// Both turn, straighten, crop and scale with the canvas's own transform, then hand the pixels to
// colour, then draw the markup on top. Colour is pixels.mjs, a loop over plain bytes: the measure
// of what a picture becomes, and what writes the file. While editing, the view's colour is done
// on the graphics card when there is one (gpu.js, the same arithmetic in shaders), so a slider
// keeps up; where the card cannot, the plain loop does it.

import { layout, chain } from "./geometry.mjs";
import { process, colourless, sharpRadius, FILTERS } from "./pixels.mjs";
import { drawItem } from "./markup.mjs";
import { gpuProcess } from "./gpu.js";

const canvas = (w, h) => Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });
// pixels are read back from these, so they are kept in memory, not on the graphics card
const pen = (c) => c.getContext("2d", { willReadFrequently: true });
const tick = () => new Promise((r) => setTimeout(r));

/**
 * A picture file ready to be drawn from: the whole of it on a canvas, and smaller copies each half
 * the one before (so drawing it small is quick and smooth), down to one at most 256 pixels on a side.
 */
export async function decode(blob) {
	const bitmap = await createImageBitmap(blob);
	const w = bitmap.width;
	const h = bitmap.height;
	const full = canvas(w, h);
	pen(full).drawImage(bitmap, 0, 0);
	bitmap.close();
	const mips = [{ c: full, k: 1 }];
	while (Math.max(mips.at(-1).c.width, mips.at(-1).c.height) > 256) {
		const last = mips.at(-1).c;
		const c = canvas(last.width / 2, last.height / 2);
		const g = pen(c);
		g.imageSmoothingQuality = "high";
		g.drawImage(last, 0, 0, c.width, c.height);
		mips.push({ c, k: c.width / w });
	}
	const least = mips.at(-1).c;
	const small = pen(least).getImageData(0, 0, least.width, least.height);
	let clear = false;
	for (let i = 3; i < small.data.length; i += 4) if (small.data[i] < 250) ((clear = true), (i = small.data.length));
	return { w, h, full, mips, small, clear };
}

/** The smallest copy that still has a pixel for every pixel asked for (`scale`: pixels drawn per source pixel). */
const pick = (src, scale) => src.mips.findLast((m) => m.k >= Math.min(1, scale) * 0.999) ?? src.mips[0];
const reach = (mat) => Math.sqrt(Math.abs(mat[0] * mat[3] - mat[1] * mat[2]));

function drawSource(g, src, mat, recipe, smooth) {
	const scale = reach(mat);
	const mip = pick(src, scale);
	g.setTransform(...chain(mat, [1 / mip.k, 0, 0, 1 / mip.k, 0, 0]));
	// a few source pixels over many screen pixels are shown as the squares they are
	g.imageSmoothingEnabled = scale < 4;
	g.imageSmoothingQuality = smooth;
	if (recipe.blur) g.filter = `blur(${recipe.blur * scale}px)`;
	g.drawImage(mip.c, 0, 0);
	g.filter = "none";
}

/**
 * Draws the part of the edited picture that is in view. `view` is where the output's top left
 * lies on the canvas (x, y) and how many canvas pixels one output pixel takes (scale).
 * `whole` (the crop tool) shows the picture beyond the crop too. Answers the layout it used.
 */
export function renderView(target, src, recipe, view, { whole = false, colour = true } = {}) {
	const l = layout(src.w, src.h, recipe.geo);
	const g = pen(target);
	g.setTransform(1, 0, 0, 1, 0, 0);
	g.clearRect(0, 0, target.width, target.height);
	g.save();
	const box = whole ? [0, 0, target.width, target.height] : visible(target, view, l);
	if (!whole) {
		g.beginPath();
		g.rect(view.x, view.y, l.w * view.scale, l.h * view.scale);
		g.clip();
	}
	drawSource(g, src, chain([view.scale, 0, 0, view.scale, view.x, view.y], l.mat), recipe, "medium");
	g.restore();
	if (colour && !colourless(recipe) && box[2] > 0 && box[3] > 0) {
		const data = g.getImageData(...box);
		const frame = { x: (box[0] - view.x) / view.scale, y: (box[1] - view.y) / view.scale, scale: 1 / view.scale, fullW: l.w, fullH: l.h };
		const done = gpuProcess(data, recipe, frame);
		if (done) {
			// the card's canvas takes the place of those pixels
			g.clearRect(...box);
			g.drawImage(done, box[0], box[1]);
		} else {
			process(data.data, box[2], box[3], recipe, frame);
			g.putImageData(data, box[0], box[1]);
		}
	}
	return l;
}

/** The whole canvas pixels the output covers: [x, y, w, h]. */
function visible(target, view, l) {
	const x0 = Math.max(0, Math.floor(view.x));
	const y0 = Math.max(0, Math.floor(view.y));
	const x1 = Math.min(target.width, Math.ceil(view.x + l.w * view.scale));
	const y1 = Math.min(target.height, Math.ceil(view.y + l.h * view.scale));
	return [x0, y0, x1 - x0, y1 - y0];
}

/** Draws markup items over what renderView drew, through the same view. `skip` is an item not to draw (its words are being typed). */
export function paintMarkup(target, src, recipe, view, items, { whole = false, skip = null } = {}) {
	if (!items.length) return;
	const l = layout(src.w, src.h, recipe.geo);
	const g = target.getContext("2d");
	g.save();
	g.setTransform(1, 0, 0, 1, 0, 0);
	if (!whole) {
		g.beginPath();
		g.rect(view.x, view.y, l.w * view.scale, l.h * view.scale);
		g.clip();
	}
	g.setTransform(...chain([view.scale, 0, 0, view.scale, view.x, view.y], l.mat));
	for (const item of items) if (item.id !== skip) drawItem(g, item);
	g.restore();
}

/**
 * The edited picture whole, as a file: { blob, w, h }. Colour is worked in bands of rows, with a
 * breath between them so the window stays alive, and `onProgress` hears how far it is (0 to 1).
 */
export async function renderFull(src, recipe, { type = "image/png", quality, onProgress } = {}) {
	const l = layout(src.w, src.h, recipe.geo);
	const out = canvas(l.w, l.h);
	const g = pen(out);
	if (type === "image/jpeg") {
		// a JPEG has no clear pixels: what was clear becomes white, not black
		g.fillStyle = "#fff";
		g.fillRect(0, 0, l.w, l.h);
	}
	drawSource(g, src, l.mat, recipe, "high");
	g.setTransform(1, 0, 0, 1, 0, 0);
	if (!colourless(recipe)) {
		const sharp = (recipe.adjust?.sharpness ?? 0) > 0 || (FILTERS[recipe.filter?.name]?.values.sharpness ?? 0) > 0;
		// sharpening looks at neighbours, so each band is read with a few rows either side of it
		const edge = sharp ? sharpRadius(l.w, l.h) + 1 : 0;
		const rows = Math.max(edge + 1, 32, Math.floor(1_500_000 / l.w));
		const read = (y) => {
			const top = Math.max(0, y - edge);
			const bottom = Math.min(l.h, y + rows + edge);
			return { y, top, data: g.getImageData(0, top, l.w, bottom - top) };
		};
		// the next band is read before this one is put back, so it reads rows no band has changed yet
		let band = read(0);
		while (band) {
			const next = band.y + rows < l.h ? read(band.y + rows) : null;
			process(band.data.data, l.w, band.data.height, recipe, { x: 0, y: band.top, scale: 1, fullW: l.w, fullH: l.h });
			g.putImageData(band.data, 0, band.top, 0, band.y - band.top, l.w, Math.min(rows, l.h - band.y));
			onProgress?.(Math.min(1, (band.y + rows) / l.h));
			band = next;
			await tick();
		}
	}
	if (recipe.markup?.length) {
		g.setTransform(...l.mat);
		for (const item of recipe.markup) drawItem(g, item);
		g.setTransform(1, 0, 0, 1, 0, 0);
	}
	const blob = await new Promise((done) => out.toBlob(done, type, quality));
	// a browser that cannot write the kind hands back a PNG, which must not go into, say, a .webp file
	if (!blob || blob.type !== type) throw new Error(`This browser cannot write a ${type.replace("image/", "").toUpperCase()} picture`);
	return { blob, w: l.w, h: l.h };
}

/** A small square of the picture's middle with a colour change on it: the previews of the looks, the versions list. */
export function thumb(src, size, colour = null) {
	const c = canvas(size, size);
	const g = pen(c);
	const k = size / Math.min(src.w, src.h);
	const mip = pick(src, k);
	g.imageSmoothingQuality = "high";
	g.setTransform(k / mip.k, 0, 0, k / mip.k, (size - src.w * k) / 2, (size - src.h * k) / 2);
	g.drawImage(mip.c, 0, 0);
	if (colour && !colourless(colour)) {
		const data = g.getImageData(0, 0, size, size);
		process(data.data, size, size, colour, { x: 0, y: 0, scale: 1, fullW: size, fullH: size });
		g.putImageData(data, 0, 0);
	}
	return c;
}
