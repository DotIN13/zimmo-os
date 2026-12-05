// Getting work out of the canvas and into it (spec CANVAS-CATCH-UP §2.2, §2.3).
//
// Out: a frame, the selection or the whole canvas, at 1x, 2x, 3x or a width, as PNG, JPEG, SVG or
// PDF, several at once, saved beside the canvas file; and copied as a picture, as pen items (JSON)
// or as code (HTML with its CSS, auto layout written as flexbox).
// In: an SVG pasted becomes editable shapes (paths, boxes, ovals, groups), not a picture. A frame
// copied from Figma with "Copy as SVG" comes in the same way.

import { command, pen, pictureOf } from "./main";

declare const zimmo: any;

const stemOf = () => String(zimmo.init?.title ?? "Canvas").replace(/\.[^.]+$/, "");

// ── a picture as a PDF ───────────────────────────────────────────────────────

/** A one-page PDF holding a JPEG picture at its size in points (one pixel a point at 1x). */
export function pdfOf(jpeg: Uint8Array, w: number, h: number, pw: number, ph: number): Uint8Array {
	const enc = new TextEncoder();
	const parts: Uint8Array[] = [];
	const offsets: number[] = [];
	let length = 0;
	const put = (bytes: Uint8Array | string) => {
		const b = typeof bytes === "string" ? enc.encode(bytes) : bytes;
		parts.push(b);
		length += b.length;
	};
	const object = (n: number, body: string | Uint8Array[], dict?: string) => {
		offsets[n] = length;
		if (typeof body === "string") put(`${n} 0 obj\n${body}\nendobj\n`);
		else {
			put(`${n} 0 obj\n${dict}\nstream\n`);
			for (const b of body) put(b);
			put("\nendstream\nendobj\n");
		}
	};
	put("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
	object(1, "<< /Type /Catalog /Pages 2 0 R >>");
	object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
	object(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
	object(4, [jpeg], `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`);
	const draw = enc.encode(`q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`);
	object(5, [draw], `<< /Length ${draw.length} >>`);
	const xref = length;
	let table = `xref\n0 6\n0000000000 65535 f \n`;
	for (let n = 1; n <= 5; n++) table += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
	put(table);
	put(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
	const out = new Uint8Array(length);
	let at = 0;
	for (const p of parts) out.set(p, at), (at += p.length);
	return out;
}

const base64Of = (bytes: Uint8Array) => {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
};
const bytesOf = (dataUrl: string) => Uint8Array.from(atob(dataUrl.split(",")[1]), (c) => c.charCodeAt(0));

// ── export ───────────────────────────────────────────────────────────────────

export type Format = "png" | "jpeg" | "svg" | "pdf";

/** Saves what is asked beside the canvas file. `scale` is a multiple, or a width in pixels as "640w". */
export async function exportFiles(keys: string[], formats: Format[], scales: string[]): Promise<string[]> {
	const saved: string[] = [];
	const label = keys.length === 1 ? (JSON.parse(pen.inspect()).items.find((i: { key: string }) => i.key === keys[0])?.label ?? stemOf()) : stemOf();
	const name = String(label).replace(/[\\/:*?"<>|]+/g, " ").trim() || "Canvas";
	const got = pen.display_of(JSON.stringify(keys));
	const width = Math.max(1, got[2]);
	for (const format of formats) {
		if (format === "svg") {
			const need = JSON.parse(pen.needs(JSON.stringify(keys)));
			const svg = pen.svg(JSON.stringify(keys), JSON.stringify({ icons: {}, images: Object.fromEntries((need.images ?? []).map((u: string) => [u, u])) }), null);
			await zimmo.host("saveBeside", { name: `${name}.svg`, text: svg });
			saved.push(`${name}.svg`);
			continue;
		}
		for (const s of scales) {
			const k = s.endsWith("w") ? Number(s.slice(0, -1)) / width : Number(s);
			if (!Number.isFinite(k) || k <= 0) continue;
			const suffix = s === "1" ? "" : s.endsWith("w") ? `@${s}` : `@${s}x`;
			const pic = await pictureOf(keys, k, format !== "png");
			if (format === "png") {
				await zimmo.host("saveBeside", { name: `${name}${suffix}.png`, base64: pic.url.split(",")[1] });
				saved.push(`${name}${suffix}.png`);
			} else {
				const jpeg = await toJpeg(pic.url);
				if (format === "jpeg") {
					await zimmo.host("saveBeside", { name: `${name}${suffix}.jpg`, base64: base64Of(jpeg) });
					saved.push(`${name}${suffix}.jpg`);
				} else {
					const pdf = pdfOf(jpeg, pic.width, pic.height, Math.round(pic.width / k), Math.round(pic.height / k));
					await zimmo.host("saveBeside", { name: `${name}${suffix}.pdf`, base64: base64Of(pdf) });
					saved.push(`${name}${suffix}.pdf`);
				}
			}
		}
	}
	return saved;
}

async function toJpeg(pngUrl: string): Promise<Uint8Array> {
	const img = new Image();
	img.src = pngUrl;
	await img.decode();
	const c = document.createElement("canvas");
	[c.width, c.height] = [img.naturalWidth, img.naturalHeight];
	const g = c.getContext("2d")!;
	g.fillStyle = "#ffffff";
	g.fillRect(0, 0, c.width, c.height);
	g.drawImage(img, 0, 0);
	return bytesOf(c.toDataURL("image/jpeg", 0.92));
}

// ── copy out ─────────────────────────────────────────────────────────────────

let pending: { text?: string; html?: string } | null = null;

/** A copy event this window started itself: what it carries is what was asked, not the items. */
export function takePendingCopy(e: ClipboardEvent): boolean {
	if (!pending) return false;
	e.preventDefault();
	if (pending.text !== undefined) e.clipboardData?.setData("text/plain", pending.text);
	if (pending.html !== undefined) e.clipboardData?.setData("text/html", pending.html);
	pending = null;
	return true;
}

function copyText(text: string, html?: string) {
	pending = { text, html };
	document.execCommand("copy");
	if (pending) {
		// the browser would not copy from here: the system clipboard, if this frame may use it
		pending = null;
		void navigator.clipboard?.writeText(text);
	}
}

export async function copyAs(kind: "png" | "json" | "code", keys: string[]): Promise<string> {
	if (kind === "json") {
		const doc = JSON.parse(pen.state());
		const pick = (list: any[]): any[] => list.flatMap((n) => (keys.includes(n.id) ? [n] : pick(n.children ?? [])));
		copyText(JSON.stringify(keys.length ? pick(doc.children) : doc.children, null, 2));
		return "Copied as pen items";
	}
	if (kind === "code") {
		const doc = JSON.parse(pen.state());
		const pick = (list: any[]): any[] => list.flatMap((n) => (keys.includes(n.id) ? [n] : pick(n.children ?? [])));
		const html = codeOf(keys.length ? pick(doc.children) : doc.children, doc.variables ?? {});
		copyText(html);
		return "Copied as HTML and CSS";
	}
	const pic = await pictureOf(keys, 2);
	try {
		const blob = await (await fetch(pic.url)).blob();
		await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
		return "Copied as a picture";
	} catch {
		await zimmo.host("saveBeside", { name: `${stemOf()}.png`, base64: pic.url.split(",")[1] });
		return `This window may not put pictures on the clipboard: saved ${stemOf()}.png beside the canvas`;
	}
}

// ── code ─────────────────────────────────────────────────────────────────────

/** Items as HTML with inline CSS: a frame’s auto layout as flexbox, sizes as pen gives them. */
export function codeOf(nodes: any[], variables: Record<string, any>): string {
	const value = (v: unknown): unknown => {
		if (typeof v === "string" && v.startsWith("$")) {
			const def = variables[v.slice(1)];
			const val = Array.isArray(def?.value) ? def.value[0]?.value : def?.value;
			return val ?? v;
		}
		return v;
	};
	const px = (v: unknown) => (typeof value(v) === "number" ? `${value(v)}px` : undefined);
	const size = (v: unknown, axis: "width" | "height", inFlex: string | null) => {
		const s = value(v);
		if (typeof s === "number") return `${axis}:${s}px`;
		if (typeof s === "string" && s.startsWith("fill_container")) return inFlex && ((inFlex === "row") === (axis === "width")) ? "flex:1 1 0" : `${axis}:100%`;
		return "";
	};
	const paint = (f: unknown): string | null => {
		const list = Array.isArray(f) ? f : f == null ? [] : [f];
		const css = list
			.filter((p: any) => p?.enabled !== false)
			.map((p: any) => {
				if (typeof p === "string") return String(value(p));
				if (p.type === "color") return String(value(p.color));
				if (p.type === "gradient") return `linear-gradient(${180 - Number(p.rotation ?? 0)}deg, ${(p.colors ?? []).map((c: any) => `${value(c.color)} ${Math.round(Number(c.position) * 100)}%`).join(", ")})`;
				if (p.type === "image") return `url("${p.url}") center/${p.mode === "fit" ? "contain" : p.mode === "stretch" ? "100% 100%" : "cover"} no-repeat`;
				return null;
			})
			.filter(Boolean) as string[];
		if (!css.length) return null;
		// the last fill is drawn on top, as CSS layers its first on top
		return css.reverse().join(", ");
	};
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
	const node = (n: any, flex: string | null, depth: number): string => {
		if (n.enabled === false) return "";
		const pad = "  ".repeat(depth);
		const css: string[] = [];
		const abs = !flex || n.layoutPosition === "absolute";
		if (abs && (n.x !== undefined || n.y !== undefined)) css.push("position:absolute", `left:${n.x ?? 0}px`, `top:${n.y ?? 0}px`);
		css.push(size(n.width, "width", flex), size(n.height, "height", flex));
		if (n.opacity !== undefined) css.push(`opacity:${value(n.opacity)}`);
		if (n.rotation) css.push(`transform:rotate(${-Number(value(n.rotation))}deg)`, "transform-origin:0 0");
		const r = value(n.cornerRadius);
		if (r !== undefined) css.push(`border-radius:${Array.isArray(r) ? r.map((v) => `${value(v)}px`).join(" ") : `${r}px`}`);
		const stroke = paint(n.stroke);
		if (stroke && n.type !== "text" && n.type !== "path") css.push(`${n.strokeAlignment === "outer" ? "outline" : "border"}:${typeof value(n.strokeWidth) === "number" ? value(n.strokeWidth) : 1}px ${n.strokeDash === "dashed" ? "dashed" : n.strokeDash === "dotted" ? "dotted" : "solid"} ${stroke}`);
		for (const e of Array.isArray(n.effect) ? n.effect : n.effect ? [n.effect] : []) {
			if (e.enabled === false) continue;
			if (e.type === "shadow") css.push(`box-shadow:${e.shadowType === "inner" ? "inset " : ""}${e.offset?.x ?? 0}px ${e.offset?.y ?? 0}px ${e.blur ?? 0}px ${e.spread ?? 0}px ${value(e.color) ?? "#0004"}`);
			if (e.type === "blur") css.push(`filter:blur(${e.radius ?? 0}px)`);
			if (e.type === "background_blur") css.push(`backdrop-filter:blur(${e.radius ?? 0}px)`);
		}
		if (n.type === "text" || n.type === "note") {
			const ink = paint(n.fill);
			if (ink) css.push(`color:${ink}`);
			if (n.fontFamily) css.push(`font-family:"${value(n.fontFamily)}"`);
			if (n.fontSize) css.push(`font-size:${px(n.fontSize)}`);
			if (n.fontWeight) css.push(`font-weight:${value(n.fontWeight)}`);
			if (n.fontStyle === "italic") css.push("font-style:italic");
			if (n.lineHeight) css.push(`line-height:${value(n.lineHeight)}`);
			if (n.letterSpacing) css.push(`letter-spacing:${px(n.letterSpacing)}`);
			if (n.textAlign) css.push(`text-align:${n.textAlign}`);
			if (n.underline || n.strikethrough) css.push(`text-decoration:${[n.underline && "underline", n.strikethrough && "line-through"].filter(Boolean).join(" ")}`);
			if (!n.textGrowth || n.textGrowth === "auto") css.push("white-space:pre");
			css.push("margin:0");
			return `${pad}<p style="${css.filter(Boolean).join(";")}">${esc(String(value(n.content) ?? ""))}</p>\n`;
		}
		if (n.type === "path") {
			const vb = Array.isArray(n.viewBox) ? n.viewBox.join(" ") : `0 0 ${value(n.width) ?? 100} ${value(n.height) ?? 100}`;
			const fill = paint(n.fill) ?? "none";
			const line = paint(n.stroke);
			return `${pad}<svg style="${css.filter(Boolean).join(";")}" viewBox="${vb}" preserveAspectRatio="none"><path d="${n.geometry ?? ""}" fill="${fill}"${line ? ` stroke="${line}" stroke-width="${value(n.strokeWidth) ?? 1}"` : ""}/></svg>\n`;
		}
		const bg = paint(n.fill);
		if (bg) css.push(`background:${bg}`);
		if (n.type === "ellipse") css.push("border-radius:50%");
		let inner = "";
		if (n.type === "frame" || n.type === "group") {
			const layout = n.type === "frame" ? (n.layout ?? "horizontal") : "none";
			if (layout !== "none") {
				css.push("display:flex", `flex-direction:${layout === "vertical" ? "column" : "row"}`);
				if (n.gap) css.push(`gap:${px(n.gap)}`);
				const p = value(n.padding);
				if (p !== undefined) css.push(`padding:${Array.isArray(p) ? p.map((v) => `${value(v)}px`).join(" ") : `${p}px`}`);
				const j: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", space_between: "space-between", space_around: "space-around" };
				if (n.justifyContent) css.push(`justify-content:${j[n.justifyContent] ?? "flex-start"}`);
				if (n.alignItems) css.push(`align-items:${j[n.alignItems] ?? "flex-start"}`);
			} else css.push("position:relative");
			if (n.clip) css.push("overflow:hidden");
			css.push("box-sizing:border-box");
			inner = (n.children ?? []).map((c: any) => node(c, layout === "none" ? null : layout === "vertical" ? "column" : "row", depth + 1)).join("");
		}
		const name = n.name ? ` data-name="${esc(String(n.name))}"` : "";
		return `${pad}<div${name} style="${css.filter(Boolean).join(";")}">${inner ? `\n${inner}${pad}` : ""}</div>\n`;
	};
	return `<div style="position:relative">\n${nodes.map((n) => node(n, null, 1)).join("")}</div>\n`;
}

// ── an SVG brought in ────────────────────────────────────────────────────────

/** An SVG’s shapes as pen items: groups keep their children, everything else becomes a path,
 *  a box or an oval with its fill and line. Answers null when the text is no SVG. */
export function itemsOfSvg(text: string): any[] | null {
	if (!/<svg[\s>]/i.test(text)) return null;
	const doc = new DOMParser().parseFromString(text, "image/svg+xml");
	const root = doc.querySelector("svg");
	if (!root || doc.querySelector("parsererror")) return null;
	// measured in a hidden copy, so transforms and styles are the browser's own reading
	const host = document.createElement("div");
	host.style.cssText = "position:fixed;left:-99999px;top:0;visibility:hidden";
	const live = document.importNode(root, true) as SVGSVGElement;
	host.append(live);
	document.body.append(host);
	try {
		const top = live.getBoundingClientRect();
		let n = 0;
		const colour = (v: string | null) => (!v || v === "none" ? null : v.startsWith("url(") ? null : v);
		const look = (el: Element) => {
			const cs = getComputedStyle(el);
			const out: any = {};
			const fill = colour(cs.fill);
			if (fill && cs.fill !== "none") out.fill = toHex(fill, Number(cs.fillOpacity));
			const stroke = colour(cs.stroke);
			if (stroke) {
				out.stroke = toHex(stroke, Number(cs.strokeOpacity));
				out.strokeWidth = parseFloat(cs.strokeWidth) || 1;
			}
			if (cs.opacity !== "1") out.opacity = Number(cs.opacity);
			return out;
		};
		const walk = (el: Element): any | null => {
			const tag = el.tagName.toLowerCase();
			if (["defs", "style", "title", "desc", "metadata", "clippath", "mask", "lineargradient", "radialgradient", "symbol"].includes(tag)) return null;
			if (tag === "g" || tag === "svg") {
				const kids = [...el.children].map(walk).filter(Boolean);
				if (!kids.length) return null;
				return el === live ? kids : { type: "group", id: `svg-${++n}`, name: el.getAttribute("id") ?? "Group", children: kids };
			}
			const g = el as SVGGraphicsElement;
			if (typeof g.getBBox !== "function") return null;
			const r = g.getBoundingClientRect();
			if (r.width === 0 && r.height === 0) return null;
			const [x, y] = [Math.round((r.left - top.left) * 100) / 100, Math.round((r.top - top.top) * 100) / 100];
			// the outline in screen space: its own coordinates through its whole transform
			const m = g.getScreenCTM();
			const toLocal = (px: number, py: number) => {
				const p = new DOMPoint(px, py).matrixTransform(m ?? undefined);
				return [Math.round((p.x - r.left) * 100) / 100, Math.round((p.y - r.top) * 100) / 100];
			};
			let d = "";
			if (tag === "path") d = transformPath(el.getAttribute("d") ?? "", toLocal);
			else if (tag === "rect" || tag === "circle" || tag === "ellipse" || tag === "line" || tag === "polygon" || tag === "polyline") d = transformPath(shapePath(el), toLocal);
			else return null;
			if (!d) return null;
			const base = { id: `svg-${++n}`, name: el.getAttribute("id") ?? tag, x, y, width: Math.max(0.01, Math.round(r.width * 100) / 100), height: Math.max(0.01, Math.round(r.height * 100) / 100), ...look(el) };
			return { type: "path", geometry: d, viewBox: [0, 0, base.width, base.height], ...base };
		};
		const out = walk(live);
		return Array.isArray(out) && out.length ? out : null;
	} finally {
		host.remove();
	}
}

/** A colour the browser wrote (rgb(...)) as #rrggbb, or #rrggbbaa when partly see-through. */
function toHex(css: string, alpha = 1): string {
	const m = css.match(/rgba?\(([^)]+)\)/);
	if (!m) return css;
	const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
	const all = Math.round(Math.max(0, Math.min(1, a * (Number.isFinite(alpha) ? alpha : 1))) * 255);
	const h = (v: number) => Math.round(v).toString(16).padStart(2, "0");
	return `#${h(r)}${h(g)}${h(b)}${all < 255 ? h(all) : ""}`;
}

/** A basic shape as a path, in its own coordinates. */
function shapePath(el: Element): string {
	const n = (k: string) => parseFloat(el.getAttribute(k) ?? "0") || 0;
	switch (el.tagName.toLowerCase()) {
		case "rect": {
			const [x, y, w, h] = [n("x"), n("y"), n("width"), n("height")];
			const rx = Math.min(n("rx") || n("ry"), w / 2, h / 2);
			if (!rx) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
			const k = rx * 0.5523;
			return `M${x + rx} ${y}H${x + w - rx}C${x + w - rx + k} ${y} ${x + w} ${y + rx - k} ${x + w} ${y + rx}V${y + h - rx}C${x + w} ${y + h - rx + k} ${x + w - rx + k} ${y + h} ${x + w - rx} ${y + h}H${x + rx}C${x + rx - k} ${y + h} ${x} ${y + h - rx + k} ${x} ${y + h - rx}V${y + rx}C${x} ${y + rx - k} ${x + rx - k} ${y} ${x + rx} ${y}Z`;
		}
		case "circle":
		case "ellipse": {
			const [cx, cy] = [n("cx"), n("cy")];
			const [rx, ry] = el.tagName.toLowerCase() === "circle" ? [n("r"), n("r")] : [n("rx"), n("ry")];
			const [kx, ky] = [rx * 0.5523, ry * 0.5523];
			return `M${cx - rx} ${cy}C${cx - rx} ${cy - ky} ${cx - kx} ${cy - ry} ${cx} ${cy - ry}C${cx + kx} ${cy - ry} ${cx + rx} ${cy - ky} ${cx + rx} ${cy}C${cx + rx} ${cy + ky} ${cx + kx} ${cy + ry} ${cx} ${cy + ry}C${cx - kx} ${cy + ry} ${cx - rx} ${cy + ky} ${cx - rx} ${cy}Z`;
		}
		case "line":
			return `M${n("x1")} ${n("y1")}L${n("x2")} ${n("y2")}`;
		default: {
			const pts = (el.getAttribute("points") ?? "").trim().split(/[\s,]+/).map(Number);
			let d = "";
			for (let i = 0; i + 1 < pts.length; i += 2) d += `${i ? "L" : "M"}${pts[i]} ${pts[i + 1]}`;
			return el.tagName.toLowerCase() === "polygon" ? d + "Z" : d;
		}
	}
}

/** An SVG path’s points moved through `to`: absolute letters only, as the engine reads them
 *  (relative ones are made absolute first by a hidden path the browser reads). */
function transformPath(d: string, to: (x: number, y: number) => number[]): string {
	const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
	p.setAttribute("d", d);
	// the browser’s own normalised segments, where it has them; else the path as written
	const segs = (p as unknown as { getPathData?: (o: { normalize: boolean }) => Array<{ type: string; values: number[] }> }).getPathData?.({ normalize: true });
	if (segs) {
		return segs
			.map((s) => {
				const v: number[] = [];
				for (let i = 0; i + 1 < s.values.length; i += 2) v.push(...to(s.values[i], s.values[i + 1]));
				return s.type + v.join(" ");
			})
			.join("");
	}
	return absolute(d, to);
}

/** A small reader for path data: moves, lines and curves made absolute and moved through `to`. */
function absolute(d: string, to: (x: number, y: number) => number[]): string {
	const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) ?? [];
	let i = 0;
	let [cx, cy, sx, sy] = [0, 0, 0, 0];
	let cmd = "";
	let out = "";
	const num = () => Number(tokens[i++]);
	const pt = (x: number, y: number) => to(x, y).join(" ");
	while (i < tokens.length) {
		if (/[a-zA-Z]/.test(tokens[i])) cmd = tokens[i++];
		const rel = cmd === cmd.toLowerCase();
		const C = cmd.toUpperCase();
		const ox = rel ? cx : 0;
		const oy = rel ? cy : 0;
		if (C === "M" || C === "L" || C === "T") {
			const [x, y] = [num() + ox, num() + oy];
			out += `${C === "M" ? "M" : "L"}${pt(x, y)}`;
			[cx, cy] = [x, y];
			if (C === "M") [sx, sy] = [x, y], (cmd = rel ? "l" : "L");
		} else if (C === "H") {
			cx = num() + (rel ? cx : 0);
			out += `L${pt(cx, cy)}`;
		} else if (C === "V") {
			cy = num() + (rel ? cy : 0);
			out += `L${pt(cx, cy)}`;
		} else if (C === "C") {
			const v = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy];
			out += `C${pt(v[0], v[1])} ${pt(v[2], v[3])} ${pt(v[4], v[5])}`;
			[cx, cy] = [v[4], v[5]];
		} else if (C === "S" || C === "Q") {
			const v = [num() + ox, num() + oy, num() + ox, num() + oy];
			out += `C${pt(v[0], v[1])} ${pt(v[0], v[1])} ${pt(v[2], v[3])}`;
			[cx, cy] = [v[2], v[3]];
		} else if (C === "A") {
			// an arc is drawn straight to its end here
			num(), num(), num(), num(), num();
			const [x, y] = [num() + ox, num() + oy];
			out += `L${pt(x, y)}`;
			[cx, cy] = [x, y];
		} else if (C === "Z") {
			out += "Z";
			[cx, cy] = [sx, sy];
		} else i++;
	}
	return out;
}

/** An SVG pasted: its shapes put on the canvas, selected, as one step. Answers whether it was one. */
export function pasteSvg(text: string): boolean {
	const items = itemsOfSvg(text);
	if (!items) return false;
	const group = items.length === 1 ? items[0] : { type: "group", id: undefined, name: "SVG", children: items };
	if (group.id === undefined) delete group.id;
	command("paste", { data: [group] });
	return true;
}
