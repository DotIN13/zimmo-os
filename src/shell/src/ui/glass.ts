// Liquid glass: what styles cannot do for a glass surface by themselves.
//
// The look of the material (tint, blur, rim light, inner glow, sheen) is in styles/glass.css,
// under .glass, with the numbers the person tuned in the Glass lab. This file adds three things:
//
//   refraction     what is behind a piece bends near its rim, as through a thick pane, and its
//                  colours part a little there. For each piece a small map says how far, and
//                  which way, each point near the edge is pulled inward; the browser is given it
//                  as a filter on the piece's backdrop: the piece's own blur, then that bending.
//                  Where a browser cannot filter a backdrop with such a map (Safari, Firefox),
//                  nothing is set and the glass is simply frosted.
//   the tint       one style for the whole screen at a time, from its general colouring: white
//                  glass when the screen is light, smoke glass when it is dark (the class
//                  "smoke", which also turns the words light), faintly coloured by the screen.
//   the highlight  a soft light on a piece that follows the pointer.

/** How wide the band at the rim is where the backdrop bends, how hard it bends there (times the band), and how far its colours part. */
const BAND = 16;
const BEND = 2;
const FRINGE = 0.18;
/** A screen darker than this (0 to 255) gets smoke glass; it turns back only past the band around it, so it does not flicker. */
const DARK = 150;
const BAND_DARK = 8;

const can = typeof CSS !== "undefined" && CSS.supports("backdrop-filter", "url(#lens)") && !matchMedia("(prefers-reduced-transparency: reduce)").matches;
const filters = new Map<string, string>(); // "w x h r blur saturate" → filter id
const maps = new Map<string, string>(); // "w x h r band" → the map's picture
let defs: SVGDefsElement | null = null;
let count = 0;

/**
 * The displacement map for a rounded box: red is the pull along x, green along y, grey is none.
 * Inside a band of `band` px from the edge the pull grows towards the rim, like a lens's shoulder.
 * Drawn at half size: it is a smooth slope, and the filter stretches it.
 */
function drawMap(w: number, h: number, r: number, band: number): string {
	const key = `${w}x${h}r${r}b${band}`;
	const made = maps.get(key);
	if (made) return made;
	if (maps.size > 120) maps.clear();
	const k = 0.5;
	const [W, H, R, B] = [Math.max(2, Math.round(w * k)), Math.max(2, Math.round(h * k)), r * k, band * k];
	const canvas = document.createElement("canvas");
	canvas.width = W;
	canvas.height = H;
	const g = canvas.getContext("2d") as CanvasRenderingContext2D;
	const image = g.createImageData(W, H);
	const data = image.data;
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			const px = x + 0.5 - W / 2;
			const py = y + 0.5 - H / 2;
			const qx = Math.abs(px) - (W / 2 - R);
			const qy = Math.abs(py) - (H / 2 - R);
			let d; // how far inside the edge this point is
			let nx = 0;
			let ny = 0; // the way out, from here
			if (qx > 0 && qy > 0) {
				const l = Math.hypot(qx, qy);
				d = R - l;
				nx = (qx / l) * Math.sign(px);
				ny = (qy / l) * Math.sign(py);
			} else if (W / 2 - Math.abs(px) < H / 2 - Math.abs(py)) {
				d = W / 2 - Math.abs(px);
				nx = Math.sign(px);
			} else {
				d = H / 2 - Math.abs(py);
				ny = Math.sign(py);
			}
			let pull = 0;
			if (d >= 0 && d < B) {
				const t = 1 - d / B;
				pull = t * t * t; // steep at the rim, gone a little way in
			}
			const i = (y * W + x) * 4;
			data[i] = 128 - nx * pull * 127;
			data[i + 1] = 128 - ny * pull * 127;
			data[i + 2] = 128;
			data[i + 3] = 255;
		}
	}
	g.putImageData(image, 0, 0);
	const url = canvas.toDataURL();
	maps.set(key, url);
	return url;
}

/** One colour of a picture, the rest taken out: the three are bent each a little differently and laid together again. */
const CHANNELS = { r: "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0", g: "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0", b: "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" } as const;

function filterFor(w: number, h: number, r: number, blur: number, saturate: number) {
	const band = Math.min(BAND, Math.min(w, h) / 2);
	const key = `${w}x${h}r${r}b${blur}s${saturate}`;
	const made = filters.get(key);
	if (made) return made;
	if (!defs) {
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("width", "0");
		svg.setAttribute("height", "0");
		svg.setAttribute("aria-hidden", "true");
		svg.style.position = "absolute";
		defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
		svg.append(defs);
		document.body.append(svg);
	}
	if (filters.size > 80) {
		// sizes come and go (cards of every height): start again rather than keep every filter
		filters.clear();
		defs.replaceChildren();
	}
	const id = `lens-${++count}`;
	const scale = Math.round(band * BEND);
	// red is bent a little more than green and blue a little less: colour parts at the rim, as in thick glass
	const bent = (["r", "g", "b"] as const)
		.map((c) => `<feDisplacementMap in="soft" in2="map" scale="${Math.round(scale * { r: 1 + FRINGE, g: 1, b: 1 - FRINGE * 0.8 }[c])}" xChannelSelector="R" yChannelSelector="G" result="d${c}"/><feColorMatrix in="d${c}" type="matrix" values="${CHANNELS[c]}" result="${c}"/>`)
		.join("");
	defs.insertAdjacentHTML(
		"beforeend",
		// Blur first, bend second, and both inside the one filter. A blur placed after the bending (or
		// after the filter, in the style) fades to nothing at the element's edge, and what is behind
		// then shows through sharp; blurring first, with the edge held, keeps the pane whole.
		`<filter id="${id}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceGraphic" stdDeviation="${blur}" edgeMode="duplicate" result="soft"/><feImage href="${drawMap(w, h, r, band)}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>${bent}<feComposite in="r" in2="g" operator="arithmetic" k2="1" k3="1" result="rg"/><feComposite in="rg" in2="b" operator="arithmetic" k2="1" k3="1" result="bent"/><feColorMatrix in="bent" type="saturate" values="${saturate}"/></filter>`,
	);
	filters.set(key, id);
	return id;
}

function apply(el: HTMLElement) {
	if (!look) choose();
	tint(el);
	if (!can || el.classList.contains("frosted")) return;
	const w = el.offsetWidth;
	const h = el.offsetHeight;
	// nothing to bend on a surface not laid out yet; very large ones stay frosted, to keep the page light
	if (!w || !h || w * h > 420_000) return (el.style.backdropFilter = "");
	const style = getComputedStyle(el);
	const r = Math.min(parseFloat(style.borderTopLeftRadius) || 0, w / 2, h / 2);
	const id = filterFor(w, h, Math.round(r), parseFloat(style.getPropertyValue("--blur")) || 14, parseFloat(style.getPropertyValue("--saturate")) || 1.7);
	el.style.backdropFilter = `url(#${id}) brightness(${parseFloat(style.getPropertyValue("--brightness")) || 1.03})`;
}

// ── the tint: one style for the screen, from its general colouring ──────────

let paper: CanvasRenderingContext2D | null = null; // the wallpaper as the screen shows it, small, to read its brightness
let paperOf = "";
const SMALL = { w: 96, h: 60 };

/** The wallpaper changed (or the screen's shape did): it is drawn small again, and every piece looks again. */
export function backdrop(image: string) {
	const url = /url\(["']?(.*?)["']?\)/.exec(image)?.[1] ?? image;
	if (!url) return;
	paperOf = url;
	const img = new Image();
	img.onload = () => {
		if (paperOf !== url) return;
		const canvas = document.createElement("canvas");
		canvas.width = SMALL.w;
		canvas.height = SMALL.h;
		const g = canvas.getContext("2d", { willReadFrequently: true });
		if (!g || !img.naturalWidth) return;
		// as the screen lays it: covering, centred
		const k = Math.max(innerWidth / img.naturalWidth, innerHeight / img.naturalHeight);
		const [sw, sh] = [innerWidth / k, innerHeight / k];
		g.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, SMALL.w, SMALL.h);
		paper = g;
		retint();
	};
	img.src = url;
}

type Colour = [number, number, number];
const WINDOW: Colour = [251, 251, 253];
const WINDOW_DARK: Colour = [30, 30, 30];
const WHITE: Colour = [255, 255, 255];
const SMOKE: Colour = [28, 28, 32];

/** The wallpaper's colour at a place on the screen (null while it is not known). */
function paperAt(x: number, y: number): Colour | null {
	if (!paper) return null;
	const px = Math.max(0, Math.min(SMALL.w - 1, Math.floor((x / innerWidth) * SMALL.w)));
	const py = Math.max(0, Math.min(SMALL.h - 1, Math.floor((y / innerHeight) * SMALL.h)));
	try {
		const d = paper.getImageData(px, py, 1, 1).data;
		return [d[0]!, d[1]!, d[2]!];
	} catch {
		return null; // a wallpaper from elsewhere may not be read
	}
}

/**
 * The general colouring of the screen: a grid of places over it, each answered by the topmost window
 * there, else by the wallpaper, weighed together. Null while the wallpaper is not known.
 */
function screenColour(): Colour | null {
	if (!paper) return null;
	const windows = [...document.querySelectorAll<HTMLElement>(".layer.windows > .window")].map((win) => ({ box: win.getBoundingClientRect(), z: Number(win.style.zIndex) || 0, dark: win.classList.contains("dark") })).filter((w) => w.box.width);
	const sum: Colour = [0, 0, 0];
	let n = 0;
	for (let gy = 0; gy < 8; gy++)
		for (let gx = 0; gx < 12; gx++) {
			const [x, y] = [((gx + 0.5) / 12) * innerWidth, ((gy + 0.5) / 8) * innerHeight];
			const under = windows.filter((w) => x >= w.box.left && x <= w.box.right && y >= w.box.top && y <= w.box.bottom).sort((a, b) => b.z - a.z)[0];
			const colour = under ? (under.dark ? WINDOW_DARK : WINDOW) : paperAt(x, y);
			if (!colour) continue;
			for (let i = 0; i < 3; i++) sum[i]! += colour[i]!;
			n++;
		}
	return n ? [sum[0] / n, sum[1] / n, sum[2] / n] : null;
}

/** The one style every piece wears now: smoke or not, and the tint's colour. */
let look: { smoke: boolean; rgb: string } | null = null;

/**
 * Chooses the screen's one style from its general colouring: washed towards white when the screen
 * is light, towards smoke when it is dark. So all the glass is faintly warm over a warm picture,
 * faintly blue over a blue sky, and every piece looks the same as the others.
 */
function choose() {
	const colour = screenColour();
	if (!colour) return;
	const luma = 0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2];
	const smoke = look ? (look.smoke ? luma < DARK + BAND_DARK : luma < DARK - BAND_DARK) : luma < DARK;
	look = lookOf(colour, smoke);
}

/** A style from a colour: washed towards smoke or towards white. */
function lookOf(colour: Colour, smoke: boolean) {
	const [to, keep] = smoke ? [SMOKE, 0.42] : [WHITE, 0.38];
	return { smoke, rgb: colour.map((c, i) => Math.round(c * keep + to[i]! * (1 - keep))).join(" ") };
}

/**
 * Gives a piece the screen's style. A piece inside a window (the bar of an agent's held changes) has
 * that window behind it, not the screen: it wears the window's light or dark instead.
 */
function tint(el: HTMLElement) {
	const own = el.closest<HTMLElement>(".window");
	const pick = own ? lookOf(own.classList.contains("dark") ? WINDOW_DARK : WINDOW, own.classList.contains("dark")) : look;
	if (!pick) return;
	el.classList.toggle("smoke", pick.smoke);
	if (el.classList.contains("glass")) el.style.setProperty("--tint-rgb", pick.rgb);
}

let again: () => void = () => {};
let tintAgain: () => void = () => {};
/** Draws every piece's refraction again: its shape (the corner radius) changed without its size changing. */
export const relens = () => again();
/** Looks again at what is behind every piece: something under them moved. */
export const retint = () => tintAgain();

/** Starts giving every .glass element under `root` its refraction, its tint and its highlight, now and as they come and change. */
export function liquid(root: HTMLElement) {
	const pieces = root.getElementsByClassName("glass") as HTMLCollectionOf<HTMLElement>;
	// words that sit straight on the wallpaper (the menu bar, the names under desktop icons) follow it as glass does
	const plain = root.getElementsByClassName("adapts") as HTMLCollectionOf<HTMLElement>;
	const pending = new Set<HTMLElement>();
	again = () => {
		for (const el of pieces) later(el);
	};
	let queued = false;
	const flush = () => {
		queued = false;
		for (const el of pending) if (el.isConnected) apply(el);
		pending.clear();
	};
	const later = (el: HTMLElement) => {
		pending.add(el);
		if (!queued) (queued = true), requestAnimationFrame(flush);
	};
	const sizes = new ResizeObserver((entries) => entries.forEach((e) => later(e.target as HTMLElement)));
	const take = (node: Node) => {
		if (!(node instanceof HTMLElement)) return;
		if (node.classList.contains("glass")) sizes.observe(node);
		for (const el of node.querySelectorAll(".glass")) sizes.observe(el);
		// something new that is not glass but follows the wallpaper: looked at with the rest
		if (node.classList.contains("adapts") || node.querySelector(".adapts")) tintAgain();
	};
	take(root);
	new MutationObserver((changes) => changes.forEach((c) => c.addedNodes.forEach(take))).observe(root, { childList: true, subtree: true });

	// what is behind the pieces changes when a window under them moves, opens, closes or turns dark:
	// looked at again a moment after the last such change, and after anything is let go
	let soon = 0;
	tintAgain = () => {
		clearTimeout(soon);
		soon = window.setTimeout(() => {
			choose();
			for (const el of pieces) if (el.isConnected) tint(el);
			for (const el of plain) if (el.isConnected) tint(el);
		}, 120);
	};
	new MutationObserver((changes) => changes.some((c) => (c.target as HTMLElement).closest?.(".layer.windows")) && tintAgain()).observe(root, { attributes: true, attributeFilter: ["style", "class"], subtree: true, childList: true });
	addEventListener("pointerup", tintAgain, { passive: true });
	addEventListener("resize", () => paperOf && backdrop(paperOf));

	// the highlight: each piece is told where the pointer is, in its own space, once a frame
	let at: { x: number; y: number } | null = null;
	let lit = false;
	const light = () => {
		lit = false;
		if (!at) return;
		for (const el of pieces) {
			const r = el.getBoundingClientRect();
			// only the pieces the pointer is on or near have anything to show
			if (!r.width || at.x < r.left - 180 || at.x > r.right + 180 || at.y < r.top - 180 || at.y > r.bottom + 180) continue;
			el.style.setProperty("--mx", `${Math.round(at.x - r.left)}px`);
			el.style.setProperty("--my", `${Math.round(at.y - r.top)}px`);
		}
	};
	addEventListener(
		"pointermove",
		(e) => {
			at = { x: e.clientX, y: e.clientY };
			if (!lit) (lit = true), requestAnimationFrame(light);
		},
		{ passive: true },
	);
}
