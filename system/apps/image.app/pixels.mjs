// The pixel maths of Photos: what each slider does to a pixel, the named looks, the histogram and
// what Auto reads from it, sharpening and the vignette. Plain arrays in, plain arrays out, so the
// same code runs in the page (on a preview-sized copy while a slider moves, on the whole picture
// at Done) and in Node, where test/photos.test.mjs checks it with known pixels.
//
// A pixel is four bytes, red green blue alpha, as a canvas hands them over. Alpha is never touched.

/** The sliders, in the order the panel shows them. Every value is 0 when it does nothing. */
export const ADJUST = [
	{ key: "exposure", label: "Exposure", group: "Light", min: -2, max: 2, step: 0.05 },
	{ key: "brightness", label: "Brightness", group: "Light", min: -100, max: 100, step: 1 },
	{ key: "contrast", label: "Contrast", group: "Light", min: -100, max: 100, step: 1 },
	{ key: "highlights", label: "Highlights", group: "Light", min: -100, max: 100, step: 1 },
	{ key: "shadows", label: "Shadows", group: "Light", min: -100, max: 100, step: 1 },
	{ key: "saturation", label: "Saturation", group: "Colour", min: -100, max: 100, step: 1 },
	{ key: "vibrance", label: "Vibrance", group: "Colour", min: -100, max: 100, step: 1 },
	{ key: "warmth", label: "Warmth", group: "Colour", min: -100, max: 100, step: 1 },
	{ key: "tint", label: "Tint", group: "Colour", min: -100, max: 100, step: 1 },
	{ key: "sharpness", label: "Sharpness", group: "Detail", min: 0, max: 100, step: 1 },
	{ key: "vignette", label: "Vignette", group: "Detail", min: -100, max: 100, step: 1 },
];
export const NEUTRAL = Object.freeze(Object.fromEntries(ADJUST.map((a) => [a.key, 0])));
export const isNeutral = (a) => !a || ADJUST.every(({ key }) => !a[key]);

/**
 * Checks named values against the sliders' ranges. Answers the clean values (only those given);
 * throws with the reason when a name is unknown or a value is not a number in range.
 */
export function checkAdjust(input) {
	const out = {};
	for (const [key, value] of Object.entries(input ?? {})) {
		const def = ADJUST.find((a) => a.key === key);
		if (!def) throw new Error(`There is no adjustment "${key}". There are: ${ADJUST.map((a) => a.key).join(", ")}`);
		if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${key} takes a number from ${def.min} to ${def.max}`);
		if (value < def.min || value > def.max) throw new Error(`${key} goes from ${def.min} to ${def.max}; ${value} is outside`);
		out[key] = value;
	}
	return out;
}

// ── tone: everything that moves one channel by its own value becomes a table of 256 ──

const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toSrgb = (l) => (l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055);
// Rec. 709 weights: how bright each channel looks
const LR = 0.2126;
const LG = 0.7152;
const LB = 0.0722;

/** The channel gains of warmth and tint (each -100 to 100), keeping a grey as bright as it was. */
export function balance(warmth = 0, tint = 0) {
	const w = warmth / 100;
	const t = tint / 100;
	// warmer: more red, less blue. Tint: towards magenta (less green) above 0, towards green below.
	let r = 1 + 0.22 * w + 0.08 * t;
	let g = 1 - 0.2 * t;
	let b = 1 - 0.22 * w + 0.08 * t;
	const y = LR * r + LG * g + LB * b;
	return [r / y, g / y, b / y];
}

/**
 * Turns slider values into what the pixel loop needs: three tables (exposure, white balance,
 * brightness, contrast, and a look's fade and invert), a table of gains by brightness (highlights
 * and shadows), and the saturation numbers. `null` for a part means it does nothing.
 */
export function compile(a = {}) {
	const ev = a.exposure ?? 0;
	const gains = balance(a.warmth, a.tint);
	const linear = ev !== 0 || (a.warmth ?? 0) !== 0 || (a.tint ?? 0) !== 0;
	const gamma = 2 ** (-(a.brightness ?? 0) / 100); // +100 halves the exponent, lifting the middle
	const slope = 2 ** ((a.contrast ?? 0) / 100); // +100 doubles the slope about middle grey
	const fade = (a.fade ?? 0) / 100;
	const invert = (a.invert ?? 0) / 100;
	const tone = linear || gamma !== 1 || slope !== 1 || fade !== 0 || invert !== 0;
	const table = (gain) => {
		const lut = new Uint8Array(256);
		const light = 2 ** ev * gain;
		for (let i = 0; i < 256; i++) {
			let v = i / 255;
			if (linear) v = toSrgb(Math.min(1, toLinear(v) * light));
			if (gamma !== 1) v = v ** gamma;
			if (slope !== 1) v = (v - 0.5) * slope + 0.5;
			if (fade) v = 0.16 * fade + v * (1 - 0.22 * fade); // blacks lift to grey, whites dim a little
			if (invert) v = v + (1 - 2 * v) * invert;
			lut[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
		}
		return lut;
	};
	// Highlights and shadows move a pixel by how bright it is, as a gain on all three channels so
	// its colour stays. Shadows act most a quarter of the way up and not at all on black or white;
	// highlights the mirror of that. The curve always rises, so no tones swap places.
	const hi = (a.highlights ?? 0) / 100;
	const lo = (a.shadows ?? 0) / 100;
	let ratio = null;
	if (hi || lo) {
		ratio = new Float32Array(256);
		ratio[0] = 1;
		for (let i = 1; i < 256; i++) {
			const l = i / 255;
			ratio[i] = (l + 0.95 * (lo * l * (1 - l) ** 3 + hi * l ** 3 * (1 - l))) / l;
		}
	}
	const sat = 1 + (a.saturation ?? 0) / 100;
	const vib = (a.vibrance ?? 0) / 100;
	const sepia = (a.sepia ?? 0) / 100;
	return { r: tone ? table(gains[0]) : null, g: tone ? table(gains[1]) : null, b: tone ? table(gains[2]) : null, ratio, sat, vib, sepia, colour: sat !== 1 || vib !== 0 || sepia !== 0 };
}

/** Runs one compiled set of values over RGBA bytes, in place. */
export function run(data, p) {
	const { r: tr, g: tg, b: tb, ratio, sat, vib, sepia } = p;
	if (!tr && !ratio && !p.colour) return data;
	const n = data.length;
	for (let i = 0; i < n; i += 4) {
		let r = data[i];
		let g = data[i + 1];
		let b = data[i + 2];
		if (tr) {
			r = tr[r];
			g = tg[g];
			b = tb[b];
		}
		if (ratio) {
			const k = ratio[(r * 54 + g * 183 + b * 19) >> 8];
			r *= k;
			g *= k;
			b *= k;
		}
		if (p.colour) {
			if (r > 255) r = 255;
			if (g > 255) g = 255;
			if (b > 255) b = 255;
			const y = LR * r + LG * g + LB * b;
			let f = sat;
			if (vib) {
				// vibrance pushes the quiet colours and leaves the loud ones: by how far apart the channels already are
				const max = r > g ? (r > b ? r : b) : g > b ? g : b;
				const min = r < g ? (r < b ? r : b) : g < b ? g : b;
				f *= 1 + vib * (1 - (max - min) / 255);
			}
			if (f !== 1) {
				r = y + (r - y) * f;
				g = y + (g - y) * f;
				b = y + (b - y) * f;
			}
			if (sepia) {
				const sr = 0.393 * r + 0.769 * g + 0.189 * b;
				const sg = 0.349 * r + 0.686 * g + 0.168 * b;
				const sb = 0.272 * r + 0.534 * g + 0.131 * b;
				r += (sr - r) * sepia;
				g += (sg - g) * sepia;
				b += (sb - b) * sepia;
			}
		}
		data[i] = r; // a clamped array rounds and keeps 0 to 255 by itself
		data[i + 1] = g;
		data[i + 2] = b;
	}
	return data;
}

// ── the looks: each a set of the same values, scaled by its strength ───────────

export const FILTERS = {
	none: { label: "None", values: {} },
	vivid: { label: "Vivid", values: { saturation: 28, vibrance: 30, contrast: 14 } },
	warm: { label: "Warm", values: { warmth: 38, saturation: 8 } },
	cool: { label: "Cool", values: { warmth: -38, tint: -6 } },
	fade: { label: "Fade", values: { fade: 100, contrast: -18, saturation: -22 } },
	chrome: { label: "Chrome", values: { contrast: 26, saturation: -16, highlights: 18, shadows: -14, warmth: -8 } },
	mono: { label: "Mono", values: { saturation: -100 } },
	noir: { label: "Noir", values: { saturation: -100, contrast: 46, brightness: -8, vignette: 34 } },
	sepia: { label: "Sepia", values: { sepia: 100 } },
	invert: { label: "Invert", values: { invert: 100 }, hidden: true },
	// the names the filter action had before the looks came, kept working
	grayscale: { label: "Mono", values: { saturation: -100 }, hidden: true },
	brighten: { label: "Brighter", values: { brightness: 26 }, hidden: true },
	darken: { label: "Darker", values: { brightness: -26 }, hidden: true },
	blur: { label: "Blur", values: {}, blur: 4, hidden: true },
};
/** The looks the panel offers, in order. */
export const LOOKS = Object.keys(FILTERS).filter((k) => !FILTERS[k].hidden);

/** A look's values at a strength from 0 to 100. Throws with the names there are when it is not one. */
export function filterValues(name, strength = 100) {
	const f = FILTERS[name];
	if (!f) throw new Error(`No filter "${name}". There are: ${Object.keys(FILTERS).join(", ")}`);
	if (typeof strength !== "number" || !Number.isFinite(strength) || strength < 0 || strength > 100) throw new Error(`A filter's strength goes from 0 to 100; ${strength} is outside`);
	return Object.fromEntries(Object.entries(f.values).map(([k, v]) => [k, (v * strength) / 100]));
}

// ── sharpening and the vignette: these need to know where a pixel is ───────────

/**
 * Sharpens by unsharp mask on brightness: each pixel moves away from the average of its
 * neighbourhood (a box of `radius` pixels each way), by `amount` (0 to 100). Colour is kept.
 */
export function sharpen(data, w, h, amount, radius = 1) {
	if (!amount || w < 2 || h < 2) return data;
	const n = w * h;
	const luma = new Float32Array(n);
	for (let i = 0, j = 0; j < n; i += 4, j++) luma[j] = LR * data[i] + LG * data[i + 1] + LB * data[i + 2];
	const blurred = boxBlur(luma, w, h, Math.max(1, Math.round(radius)));
	const k = (amount / 100) * 1.6;
	for (let i = 0, j = 0; j < n; i += 4, j++) {
		const d = (luma[j] - blurred[j]) * k;
		if (d === 0) continue;
		data[i] += d;
		data[i + 1] += d;
		data[i + 2] += d;
	}
	return data;
}

/** The mean over a (2r+1) square around each value, edges repeating: two passes of running sums. */
export function boxBlur(src, w, h, r) {
	const tmp = new Float32Array(src.length);
	const out = new Float32Array(src.length);
	const span = 2 * r + 1;
	for (let y = 0; y < h; y++) {
		const row = y * w;
		let sum = 0;
		for (let x = -r; x <= r; x++) sum += src[row + Math.min(w - 1, Math.max(0, x))];
		for (let x = 0; x < w; x++) {
			tmp[row + x] = sum / span;
			sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
		}
	}
	for (let x = 0; x < w; x++) {
		let sum = 0;
		for (let y = -r; y <= r; y++) sum += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
		for (let y = 0; y < h; y++) {
			out[y * w + x] = sum / span;
			sum += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
		}
	}
	return out;
}

/**
 * Darkens (amount above 0) or lightens (below) towards the corners. `frame` says where this
 * piece of pixels lies in the whole picture: its top left there (x, y), how many of the picture's
 * pixels one of these covers (scale), and the picture's size (fullW, fullH).
 */
export function vignette(data, w, h, amount, frame = {}) {
	if (!amount) return data;
	const { x = 0, y = 0, scale = 1, fullW = w, fullH = h } = frame;
	const v = amount / 100;
	for (let py = 0; py < h; py++) {
		const ny = ((y + (py + 0.5) * scale) / fullH) * 2 - 1;
		for (let px = 0; px < w; px++) {
			const nx = ((x + (px + 0.5) * scale) / fullW) * 2 - 1;
			// 0 at the centre, 1 at a corner; nothing happens in the middle third
			let t = (Math.sqrt((nx * nx + ny * ny) / 2) - 0.35) / 0.65;
			if (t <= 0) continue;
			if (t > 1) t = 1;
			const fall = t * t * (3 - 2 * t);
			const i = (py * w + px) * 4;
			if (v > 0) {
				const k = 1 - 0.75 * v * fall;
				data[i] *= k;
				data[i + 1] *= k;
				data[i + 2] *= k;
			} else {
				const k = -0.6 * v * fall;
				data[i] += (255 - data[i]) * k;
				data[i + 1] += (255 - data[i + 1]) * k;
				data[i + 2] += (255 - data[i + 2]) * k;
			}
		}
	}
	return data;
}

/** How wide the sharpening neighbourhood is, in the picture's own pixels: wider on a larger picture, so it reads the same. */
export const sharpRadius = (fullW, fullH) => Math.max(1, Math.round(Math.max(fullW, fullH) / 2000));

/**
 * Everything colour does, in order, on one piece of pixels: the sliders, then the look, then
 * sharpening, then the vignette. `colour` is { adjust, filter: { name, strength } }.
 */
export function process(data, w, h, colour = {}, frame = {}) {
	const adjust = colour.adjust ?? {};
	const look = colour.filter && colour.filter.name && colour.filter.name !== "none" ? filterValues(colour.filter.name, colour.filter.strength ?? 100) : null;
	run(data, compile(adjust));
	if (look) run(data, compile(look));
	const sharp = (adjust.sharpness ?? 0) + (look?.sharpness ?? 0);
	if (sharp > 0) {
		// On a preview smaller than the picture, the neighbourhood would be less than a pixel wide.
		// It cannot be, so the amount is lessened by as much instead: sharpening shows as faintly on
		// the small preview as it will on the picture seen that small, and in full when zoomed in.
		const radius = sharpRadius(frame.fullW ?? w, frame.fullH ?? h) / (frame.scale ?? 1);
		sharpen(data, w, h, Math.min(100, sharp) * Math.min(1, radius), Math.max(1, radius));
	}
	const dark = Math.max(-100, Math.min(100, (adjust.vignette ?? 0) + (look?.vignette ?? 0)));
	if (dark) vignette(data, w, h, dark, frame);
	return data;
}

/** Does this colour change anything at all? */
export const colourless = (colour) => isNeutral(colour?.adjust) && (!colour?.filter?.name || colour.filter.name === "none" || !(colour.filter.strength ?? 100) || !Object.keys(FILTERS[colour.filter.name]?.values ?? {}).length);

// ── the histogram, and what Auto makes of it ──────────────────────────────────

/** Counts of each brightness (0 to 255) over the pixels that are not clear, and how colourful they are on average. */
export function histogram(data) {
	const luma = new Uint32Array(256);
	let count = 0;
	let colour = 0;
	for (let i = 0; i < data.length; i += 4) {
		if (data[i + 3] < 8) continue;
		const r = data[i];
		const g = data[i + 1];
		const b = data[i + 2];
		luma[Math.round(LR * r + LG * g + LB * b)]++;
		colour += (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
		count++;
	}
	return { luma, count, colour: count ? colour / count : 0 };
}

/** The brightness below which `share` (0 to 1) of the pixels lie. */
export function percentile(hist, share) {
	const want = hist.count * share;
	let seen = 0;
	for (let i = 0; i < 256; i++) {
		seen += hist.luma[i];
		if (seen >= want && seen > 0) return i;
	}
	return 255;
}

/**
 * A reasonable set of slider values for a picture with this histogram:
 * - exposure up until the brightest half percent nearly reaches white (never down, at most 1.5 stops),
 * - brightness to bring the median halfway to a middle grey,
 * - contrast when the tones cover only part of the range,
 * - shadows opened when a quarter of the picture is very dark, highlights held when much of it is at white,
 * - a little vibrance on a picture with some colour but not much.
 * Values that would be 0 are left out; a well exposed picture gets almost nothing.
 */
export function autoAdjust(hist) {
	const out = {};
	if (!hist.count) return out;
	const lo = percentile(hist, 0.005);
	const hi = percentile(hist, 0.995);
	const mid = percentile(hist, 0.5);
	const quarter = percentile(hist, 0.25);
	let ev = 0;
	if (hi < 240 && hi > 0) ev = Math.min(1.5, Math.log2(toLinear(0.96) / toLinear(hi / 255)));
	ev = Math.round(ev * 20) / 20;
	if (ev > 0) out.exposure = ev;
	// where the same tones lie once exposure has moved them
	const after = (v) => toSrgb(Math.min(1, toLinear(v / 255) * 2 ** ev));
	const m = Math.min(0.98, Math.max(0.02, after(mid)));
	// the brightness that would put the median on 0.46, taken halfway
	const whole = -100 * Math.log2(Math.log(0.46) / Math.log(m));
	const brightness = Math.round(Math.max(-40, Math.min(40, whole / 2)));
	if (Math.abs(brightness) >= 3) out.brightness = brightness;
	const span = after(hi) - after(lo);
	const contrast = Math.round(Math.max(0, Math.min(40, 70 * (0.86 - span))));
	if (contrast >= 3) out.contrast = contrast;
	if (after(quarter) < 0.14) out.shadows = Math.round(Math.min(35, 250 * (0.14 - after(quarter)) + 10));
	let white = 0;
	for (let i = 250; i < 256; i++) white += hist.luma[i];
	if (white / hist.count > 0.03) out.highlights = -Math.round(Math.min(35, 15 + 200 * (white / hist.count - 0.03)));
	if (hist.colour > 0.03 && hist.colour < 0.3) out.vibrance = Math.round(Math.min(25, 40 * (0.3 - hist.colour) + 6));
	return out;
}
