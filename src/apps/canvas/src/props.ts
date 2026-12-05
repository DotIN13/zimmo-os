// The properties of what is selected: where and how large, how it looks (fills, line, corners,
// effects), its words, a frame's layout and a child's sizing in it. Every field sets one thing on
// the whole selection with the engine's `set` (one step of undo); a field whose items differ says so.

import { command } from "./main";
import { present, reply, slides } from "./present";
import { $, choice, colourField, el, icon, numField, same, type Facts, type Item } from "./kit";

export function drawProps(f: Facts) {
	const side = $("props");
	if (side.hidden) return;
	// a field being typed in is not made again under the person's hands
	const active = document.activeElement;
	if (active && side.contains(active) && active.matches("input:not([type=checkbox]), textarea")) return;
	const items = f.items;
	const set = (fields: Record<string, unknown>) => command("set", { set: fields });
	const parts: Node[] = [];
	if (!items.length) {
		parts.push(el("h2", {}, "Canvas"), el("p", { class: "none" }, `${f.count} item${f.count === 1 ? "" : "s"}. Select something to change it.`));
		if (f.components.length) {
			parts.push(el("h3", {}, "Components"));
			for (const c of f.components) parts.push(el("button", { type: "button", class: "pill wide z-button", onclick: () => command("instance", { ref: c.id }) }, `Add ${c.label}`));
		}
		parts.push(...slideSection(), ...themeSection(f), ...variableSection(f));
		return side.replaceChildren(...parts);
	}
	const one = items.length === 1 ? items[0] : null;
	if (one && one.props.metadata?.type === "zimmo.comment") return side.replaceChildren(...commentSection(one));
	const p = (key: string) => same(items, (i) => i.props[key]);
	parts.push(el("h2", {}, one ? one.label : `${items.length} items`));

	// where and how large
	const free = items.every((i) => !i.flow);
	parts.push(
		el(
			"div",
			{ class: "grid" },
			numField("X", same(items, (i) => i.x), (n) => set({ x: n }), { off: !free }),
			numField("Y", same(items, (i) => i.y), (n) => set({ y: n }), { off: !free }),
			numField("W", same(items, (i) => i.w), (n) => set({ width: Math.max(0, n) }), { min: 0 }),
			numField("H", same(items, (i) => i.h), (n) => set({ height: Math.max(0, n) }), { min: 0 }),
			numField("Turn", Number(p("rotation") ?? 0), (n) => set({ rotation: n || null })),
			numField("Opacity", Math.round(Number(p("opacity") ?? 1) * 100), (n) => set({ opacity: n >= 100 ? null : Math.max(0, n) / 100 }), { min: 0, max: 100 }),
		),
	);
	if (items.length > 1) {
		const align = (how: string, glyph: string, label: string) => el("button", { type: "button", class: "tb z-tool", title: label, "aria-label": label, html: icon(glyph), onclick: () => command("align", { how }) });
		parts.push(
			el(
				"div",
				{ class: "tools" },
				align("left", "align-start-vertical", "Align left"),
				align("centre", "align-center-vertical", "Align centres"),
				align("right", "align-end-vertical", "Align right"),
				align("top", "align-start-horizontal", "Align top"),
				align("middle", "align-center-horizontal", "Align middles"),
				align("bottom", "align-end-horizontal", "Align bottom"),
			),
			el("div", { class: "tools" }, el("button", { type: "button", class: "pill z-button", onclick: () => command("distribute", { axis: "x" }) }, "Space across"), el("button", { type: "button", class: "pill z-button", onclick: () => command("distribute", { axis: "y" }) }, "Space down")),
			el("div", { class: "tools" }, ...([["union", "squares-unite", "Union"], ["subtract", "squares-subtract", "Subtract"], ["intersect", "squares-intersect", "Intersect"], ["exclude", "squares-exclude", "Exclude"]] as const).map(([how, glyph, label]) => el("button", { type: "button", class: "tb z-tool", title: label, "aria-label": label, html: icon(glyph), onclick: () => command("boolean", { how }) }))),
		);
	}

	// how it looks: fills, the line, corners, effects
	const shapes = items.every((i) => !["group", "ref", "connection"].includes(i.kind));
	if (shapes && !items.every((i) => i.text && i.kind !== "note")) {
		parts.push(...paintList("Fill", "fill", items, set));
	}
	if (shapes || items.every((i) => i.kind === "connection")) {
		parts.push(...lineSection(items, p, set));
	}
	if (items.every((i) => ["rectangle", "frame", "polygon"].includes(i.kind))) parts.push(...cornerSection(p, set));
	if (items.every((i) => i.kind !== "connection")) parts.push(...effectList(items, set));

	// words
	if (items.every((i) => i.text)) parts.push(...wordsSection(items, p, set));

	// a frame lays out what is in it
	if (items.every((i) => i.kind === "frame")) {
		const mode = same(items, (i) => i.layout) ?? "none";
		parts.push(el("h3", {}, "Layout"));
		parts.push(choice("Children", mode, [["none", "Placed freely"], ["horizontal", "In a row"], ["vertical", "In a column"]], (v) => command("layout", { mode: v })));
		if (mode !== "none") {
			const pad = p("padding");
			parts.push(
				el("div", { class: "grid" }, numField("Gap", Number(p("gap") ?? 0), (n) => set({ gap: Math.max(0, n) || null }), { min: 0 }), numField("Padding", typeof pad === "number" ? pad : "", (n) => set({ padding: Math.max(0, n) || null }), { min: 0 })),
				choice("Along", String(p("justifyContent") ?? "start"), [["start", "At the start"], ["center", "Centred"], ["end", "At the end"], ["space_between", "Spread out"]], (v) => set({ justifyContent: v === "start" ? null : v })),
				choice("Across", String(p("alignItems") ?? "start"), [["start", "At the start"], ["center", "Centred"], ["end", "At the end"]], (v) => set({ alignItems: v === "start" ? null : v })),
			);
		}
		parts.push(el("label", { class: "check" }, el("input", { type: "checkbox", checked: p("clip") === true, onchange: (e: Event) => set({ clip: (e.target as HTMLInputElement).checked || null }) }), "Cut off what sticks out"));
	}
	if (one?.parent && one.parent.layout !== "none") {
		parts.push(el("h3", {}, "In its frame"));
		const sizing = (axis: "width" | "height", label: string) =>
			choice(label, typeof one.props[axis] === "string" ? String(one.props[axis]).split("(")[0] : "fixed", [["fixed", "Fixed"], ["fill_container", "Fill the frame"], ["fit_content", "Hug what is in it"]], (v) => set({ [axis]: v === "fixed" ? Math.round(axis === "width" ? one.w : one.h) : v }));
		parts.push(sizing("width", "Width"), sizing("height", "Height"));
	}
	if (one?.instance || one?.part) {
		parts.push(el("h3", {}, "Component"));
		parts.push(el("p", { class: "none" }, one.instance ? "A copy of a component: it follows the component, except where it was changed here." : "A part of a copy: a change here stays in this copy."));
		parts.push(el("div", { class: "tools" }, el("button", { type: "button", class: "pill z-button", onclick: () => command("goto") }, "Go to the component"), one.changed ? el("button", { type: "button", class: "pill z-button", onclick: () => command("reset") }, one.instance ? "Reset all changes" : "Reset this part") : null));
		if (one.instance) parts.push(el("button", { type: "button", class: "pill wide z-button", onclick: () => command("detach") }, "Detach from its component"));
	}
	if (one?.slotIn && f.components.length) {
		parts.push(el("h3", {}, "Slot"), el("p", { class: "none" }, "This copy fills the slot with its own items."));
		for (const c of f.components) parts.push(el("button", { type: "button", class: "pill wide z-button", onclick: () => command("fillSlot", { ref: c.id }) }, `Put in ${c.label}`));
	}
	if (one && one.kind === "frame" && !one.part) parts.push(el("label", { class: "check" }, el("input", { type: "checkbox", checked: one.slot, onchange: (e: Event) => command("slot", { on: (e.target as HTMLInputElement).checked }) }), "A slot each copy fills"));
	side.replaceChildren(...parts);
}

// ── fills ────────────────────────────────────────────────────────────────────

type Paint = Record<string, any>;

/** Whether the selected items hold different values for a field. */
const differ = (items: Item[], key: string) => items.some((i) => JSON.stringify(i.props[key]) !== JSON.stringify(items[0].props[key]));
type Set = (fields: Record<string, unknown>) => void;

/** A fill or a line as a list of paints, each an object: a plain colour becomes { type: "color" }. */
function paints(value: unknown): Paint[] {
	const list = value == null ? [] : Array.isArray(value) ? value : [value];
	return list.map((f) => (typeof f === "string" ? { type: "color", color: f } : { ...(f as Paint) }));
}

/** Back to what the file keeps: one plain colour stays a string, as pen writes it. */
function written(list: Paint[]): unknown {
	const plain = (f: Paint) => (f.type === "color" && Object.keys(f).every((k) => k === "type" || k === "color") ? f.color : f);
	if (!list.length) return null;
	return list.length === 1 ? plain(list[0]) : list.map(plain);
}

const BLENDS: Array<[string, string]> = [["normal", "Normal"], ["multiply", "Multiply"], ["screen", "Screen"], ["overlay", "Overlay"], ["darken", "Darken"], ["light", "Lighten"], ["colorDodge", "Colour dodge"], ["colorBurn", "Colour burn"], ["softLight", "Soft light"], ["hardLight", "Hard light"], ["difference", "Difference"], ["exclusion", "Exclusion"], ["hue", "Hue"], ["saturation", "Saturation"], ["color", "Colour"], ["luminosity", "Luminosity"]];

const miniButton = (glyph: string, label: string, run: () => void, on = false) => el("button", { type: "button", class: `mini${on ? " on" : ""}`, title: label, "aria-label": label, "aria-pressed": on ? "true" : undefined, html: icon(glyph, 13), onclick: run });

/** The paints of one field (a fill or a line), each with its kind, its own fields, an eye and a cross. */
function paintList(title: string, key: "fill" | "stroke", items: Item[], set: Set, extra: Record<string, unknown> = {}): Node[] {
	const mixed = differ(items, key);
	const list = paints(items[0].props[key]);
	const save = (next: Paint[]) => set({ [key]: written(next), ...(next.length ? extra : {}) });
	const change = (at: number, fields: Paint) => save(list.map((f, k) => (k === at ? { ...f, ...fields } : f)));
	const out: Node[] = [el("div", { class: "head" }, el("h3", {}, title), mixed ? el("span", { class: "none" }, "differs; changing sets all") : null, miniButton("plus", `Add a ${title.toLowerCase()}`, () => save([...list, { type: "color", color: list.length ? "#00000033" : "#d9d9d9" }])))];
	// none yet: a colour typed here is the first
	if (!list.length) out.push(colourField(title, "", (c) => c && save([{ type: "color", color: c }])));
	// drawn back to front, listed front first, as pen lists them
	for (let at = list.length - 1; at >= 0; at--) {
		const f = list[at];
		const kind = f.type === "gradient" ? "gradient" : f.type === "image" ? "image" : f.type === "mesh_gradient" ? "mesh_gradient" : f.type === "color" ? "color" : "other";
		const row = el("div", { class: "paint" });
		const top = el(
			"div",
			{ class: "line" },
			kind === "mesh_gradient" || kind === "other"
				? el("span", { class: "f" }, kind === "mesh_gradient" ? "Mesh gradient" : String(f.type))
				: choice("Kind", kind, [["color", "Colour"], ["gradient", "Gradient"], ["image", "Picture"]], (v) =>
						change(at, v === "color" ? { type: "color", color: firstColour(f) } : v === "gradient" ? { type: "gradient", gradientType: "linear", rotation: 0, colors: [{ color: firstColour(f), position: 0 }, { color: "#ffffff", position: 1 }] } : { type: "image", url: f.url ?? "", mode: "fill" }),
					),
			miniButton(f.enabled === false ? "eye-off" : "eye", f.enabled === false ? "Show it" : "Hide it", () => change(at, { enabled: f.enabled === false ? undefined : false }), f.enabled === false),
			miniButton("x", `Remove this ${title.toLowerCase()}`, () => save(list.filter((_, k) => k !== at))),
		);
		row.append(top);
		if (kind === "color") row.append(colourField(title, f.color, (c) => (c ? change(at, { color: c }) : save(list.filter((_, k) => k !== at)))));
		if (kind === "gradient") row.append(...gradientFields(f, (fields) => change(at, fields)));
		if (kind === "image") {
			const url = el("input", { type: "text", value: f.url ?? "", placeholder: "./picture.png", "aria-label": "Picture address", spellcheck: false });
			url.addEventListener("change", () => change(at, { url: url.value.trim() }));
			url.addEventListener("keydown", (e) => (e.stopPropagation(), e.key === "Enter" && url.blur()));
			row.append(
				el("label", { class: "f" }, el("span", {}, "Picture"), url),
				el("div", { class: "grid" }, choice("Fits", String(f.mode ?? "fill"), [["fill", "Fill the box"], ["fit", "Fit inside"], ["stretch", "Stretch"]], (v) => change(at, { mode: v })), numField("Opacity", Math.round(Number(f.opacity ?? 1) * 100), (n) => change(at, { opacity: n >= 100 ? undefined : Math.max(0, n) / 100 }), { min: 0, max: 100 })),
			);
		}
		if (kind !== "other") row.append(choice("Blend", String(f.blendMode ?? "normal"), BLENDS, (v) => change(at, { blendMode: v === "normal" ? undefined : v })));
		out.push(row);
	}
	return out;
}

const firstColour = (f: Paint): string => (typeof f.color === "string" ? f.color : f.colors?.[0]?.color ?? "#d9d9d9");

/** A gradient's kind, its turn, and its stops (a colour and where it sits, in percent). */
function gradientFields(f: Paint, change: (fields: Paint) => void): Node[] {
	const stops: Array<{ color: string; position: number }> = Array.isArray(f.colors) ? f.colors : [];
	const setStops = (next: typeof stops) => change({ colors: next });
	const nodes: Node[] = [
		el("div", { class: "grid" }, choice("Gradient", String(f.gradientType ?? "linear"), [["linear", "Straight"], ["radial", "Round"], ["angular", "Around"]], (v) => change({ gradientType: v })), numField("Turn", Number(f.rotation ?? 0), (n) => change({ rotation: n || undefined }))),
	];
	stops.forEach((s, k) =>
		nodes.push(
			el(
				"div",
				{ class: "line stop" },
				colourField(`Stop ${k + 1}`, s.color, (c) => c && setStops(stops.map((t, j) => (j === k ? { ...t, color: c } : t)))),
				numField("At %", Math.round(Number(s.position ?? 0) * 100), (n) => setStops(stops.map((t, j) => (j === k ? { ...t, position: Math.min(100, Math.max(0, n)) / 100 } : t))), { min: 0, max: 100 }),
				stops.length > 2 ? miniButton("x", `Remove stop ${k + 1}`, () => setStops(stops.filter((_, j) => j !== k))) : null,
			),
		),
	);
	nodes.push(el("button", { type: "button", class: "pill z-button", onclick: () => setStops([...stops, { color: "#888888", position: 1 }]) }, "Add a stop"));
	return nodes;
}

// ── the line ─────────────────────────────────────────────────────────────────

function lineSection(items: Item[], p: (k: string) => unknown, set: Set): Node[] {
	const width = p("strokeWidth");
	const sides = typeof width === "object" && width !== null;
	const out = paintList("Line", "stroke", items, set, p("strokeWidth") === undefined ? { strokeWidth: 1 } : {});
	if (!paints(items[0].props.stroke).length) return out;
	const open = items.every((i) => ["path", "line", "connection"].includes(i.kind));
	out.push(
		el(
			"div",
			{ class: "grid" },
			sides ? null : numField("Line width", typeof width === "number" ? width : "", (n) => set({ strokeWidth: Math.max(0, n) }), { min: 0 }),
			open ? null : choice("Sits", String(p("strokeAlignment") ?? "center"), [["inner", "Inside"], ["center", "On the edge"], ["outer", "Outside"]], (v) => set({ strokeAlignment: v === "center" ? null : v })),
		),
	);
	if (!open && items.every((i) => ["rectangle", "frame"].includes(i.kind))) {
		out.push(el("label", { class: "check" }, el("input", { type: "checkbox", checked: sides, onchange: (e: Event) => set({ strokeWidth: (e.target as HTMLInputElement).checked ? { top: Number(width) || 1, right: Number(width) || 1, bottom: Number(width) || 1, left: Number(width) || 1 } : 1 }) }), "Each side its own width"));
		if (sides) {
			const w = width as Record<string, number>;
			out.push(el("div", { class: "grid four" }, ...(["top", "right", "bottom", "left"] as const).map((s) => numField(s[0].toUpperCase() + s.slice(1), w[s] ?? 0, (n) => set({ strokeWidth: { ...w, [s]: Math.max(0, n) } }), { min: 0 }))));
		}
	}
	out.push(choice("Line style", String(p("strokeDash") ?? "solid"), [["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]], (v) => set({ strokeDash: v === "solid" ? null : v })));
	if (open || items.every((i) => i.kind === "polygon")) {
		out.push(
			el(
				"div",
				{ class: "grid" },
				choice("Ends", String(p("strokeLinecap") ?? "butt"), [["butt", "Flat"], ["round", "Round"], ["square", "Square"]], (v) => set({ strokeLinecap: v === "butt" ? null : v })),
				choice("Turns", String(p("strokeLinejoin") ?? "miter"), [["miter", "Sharp"], ["round", "Round"], ["bevel", "Cut"]], (v) => set({ strokeLinejoin: v === "miter" ? null : v })),
			),
		);
	}
	return out;
}

// ── corners ──────────────────────────────────────────────────────────────────

function cornerSection(p: (k: string) => unknown, set: Set): Node[] {
	const r = p("cornerRadius");
	const each = Array.isArray(r);
	const out: Node[] = [];
	if (each) {
		const four = r as number[];
		const names = ["Top left", "Top right", "Bottom right", "Bottom left"];
		out.push(el("div", { class: "grid four" }, ...names.map((name, k) => numField(name, Number(four[k] ?? 0), (n) => set({ cornerRadius: four.map((v, j) => (j === k ? Math.max(0, n) : Number(v) || 0)) }), { min: 0 }))));
	} else out.push(el("div", { class: "grid" }, numField("Corner", typeof r === "number" ? r : "", (n) => set({ cornerRadius: Math.max(0, n) || null }), { min: 0 })));
	out.push(el("label", { class: "check" }, el("input", { type: "checkbox", checked: each, onchange: (e: Event) => set({ cornerRadius: (e.target as HTMLInputElement).checked ? [Number(r) || 0, Number(r) || 0, Number(r) || 0, Number(r) || 0] : Number((r as number[])?.[0] ?? r) || null }) }), "Each corner its own"));
	return out;
}

// ── effects ──────────────────────────────────────────────────────────────────

function effectList(items: Item[], set: Set): Node[] {
	const mixed = differ(items, "effect");
	const raw = items[0].props.effect;
	const list: Paint[] = raw == null ? [] : (Array.isArray(raw) ? raw : [raw]).map((e: Paint) => ({ ...e }));
	const save = (next: Paint[]) => set({ effect: next.length === 0 ? null : next.length === 1 ? next[0] : next });
	const change = (at: number, fields: Paint) => save(list.map((e, k) => (k === at ? { ...e, ...fields } : e)));
	const out: Node[] = [el("div", { class: "head" }, el("h3", {}, "Effects"), mixed ? el("span", { class: "none" }, "differs; changing sets all") : null, miniButton("plus", "Add an effect", () => save([...list, { type: "shadow", offset: { x: 0, y: 4 }, blur: 12, color: "#00000040" }])))];
	list.forEach((e, at) => {
		const kind = e.type === "shadow" ? (e.shadowType === "inner" ? "inner" : "drop") : e.type;
		const row = el("div", { class: "paint" });
		row.append(
			el(
				"div",
				{ class: "line" },
				["drop", "inner", "blur", "background_blur"].includes(kind)
					? choice("Effect", kind, [["drop", "Drop shadow"], ["inner", "Inner shadow"], ["blur", "Blur"], ["background_blur", "Background blur"]], (v) =>
							change(at, v === "drop" || v === "inner" ? { type: "shadow", shadowType: v === "inner" ? "inner" : undefined, offset: e.offset ?? { x: 0, y: 4 }, blur: e.blur ?? 12, color: e.color ?? "#00000040", radius: undefined } : { type: v, radius: e.radius ?? e.blur ?? 8, offset: undefined, blur: undefined, color: undefined, spread: undefined, shadowType: undefined }),
						)
					: el("span", { class: "f" }, String(e.type)),
				miniButton(e.enabled === false ? "eye-off" : "eye", e.enabled === false ? "Show it" : "Hide it", () => change(at, { enabled: e.enabled === false ? undefined : false }), e.enabled === false),
				miniButton("x", "Remove this effect", () => save(list.filter((_, k) => k !== at))),
			),
		);
		if (kind === "drop" || kind === "inner") {
			const off = e.offset ?? { x: 0, y: 0 };
			row.append(
				el("div", { class: "grid four" }, numField("X", Number(off.x ?? 0), (n) => change(at, { offset: { ...off, x: n } })), numField("Y", Number(off.y ?? 0), (n) => change(at, { offset: { ...off, y: n } })), numField("Blur", Number(e.blur ?? 0), (n) => change(at, { blur: Math.max(0, n) }), { min: 0 }), numField("Spread", Number(e.spread ?? 0), (n) => change(at, { spread: n || undefined }))),
				colourField("Colour", e.color, (c) => c && change(at, { color: c })),
			);
		} else if (kind === "blur" || kind === "background_blur") row.append(el("div", { class: "grid" }, numField("Radius", Number(e.radius ?? 0), (n) => change(at, { radius: Math.max(0, n) }), { min: 0 })));
		out.push(row);
	});
	return out;
}

// ── words ────────────────────────────────────────────────────────────────────

const FONTS = ["Inter", "SF Pro", "Helvetica Neue", "Arial", "Georgia", "Times New Roman", "Menlo", "Roboto", "Open Sans", "Lato", "Montserrat", "Poppins", "Source Serif 4", "Playfair Display", "JetBrains Mono", "IBM Plex Sans", "Noto Sans", "Noto Sans SC"];

function wordsSection(items: Item[], p: (k: string) => unknown, set: Set): Node[] {
	const family = el("input", { type: "text", value: String(p("fontFamily") ?? ""), placeholder: "Inter", list: "fonts", "aria-label": "Font", spellcheck: false });
	family.addEventListener("change", () => set({ fontFamily: family.value.trim() || null }));
	family.addEventListener("keydown", (e) => (e.stopPropagation(), e.key === "Enter" && family.blur()));
	const fonts = el("datalist", { id: "fonts" }, ...FONTS.map((f) => el("option", { value: f })));
	const flag = (key: string, label: string, glyph: string) => miniButton(glyph, label, () => set({ [key]: p(key) === true || p(key) === "italic" ? null : key === "fontStyle" ? "italic" : true }), p(key) === true || p(key) === "italic");
	const out: Node[] = [
		el("h3", {}, "Words"),
		el("label", { class: "f" }, el("span", {}, "Font"), family, fonts),
		el(
			"div",
			{ class: "grid" },
			numField("Size", Number(p("fontSize") ?? 14), (n) => set({ fontSize: Math.max(1, n) }), { min: 1 }),
			choice("Weight", String(p("fontWeight") ?? "400"), [["100", "Thin"], ["200", "Extra light"], ["300", "Light"], ["400", "Regular"], ["500", "Medium"], ["600", "Semibold"], ["700", "Bold"], ["800", "Extra bold"], ["900", "Black"]], (v) => set({ fontWeight: v })),
			numField("Line height", typeof p("lineHeight") === "number" ? (p("lineHeight") as number) : "", (n) => set({ lineHeight: n > 0 ? n : null }), { min: 0, step: 0.05 }),
			numField("Letters apart", Number(p("letterSpacing") ?? 0), (n) => set({ letterSpacing: n || null }), { step: 0.1 }),
		),
		el("div", { class: "tools" }, flag("fontStyle", "Italic", "italic"), flag("underline", "Underline", "underline"), flag("strikethrough", "Strike through", "strikethrough")),
		el(
			"div",
			{ class: "grid" },
			choice("Align", String(p("textAlign") ?? "left"), [["left", "Left"], ["center", "Centre"], ["right", "Right"], ["justify", "Justified"]], (v) => set({ textAlign: v === "left" ? null : v })),
			choice("Up and down", String(p("textAlignVertical") ?? "top"), [["top", "Top"], ["middle", "Middle"], ["bottom", "Bottom"]], (v) => set({ textAlignVertical: v === "top" ? null : v })),
		),
	];
	if (items.every((i) => i.kind === "text")) out.push(choice("Box", String(p("textGrowth") ?? "auto"), [["auto", "As wide as its words"], ["fixed-width", "Fixed width, grows down"], ["fixed-width-height", "Fixed box"]], (v) => set({ textGrowth: v === "auto" ? null : v })));
	if (items.every((i) => i.kind === "text")) out.push(...paintList("Colour of the words", "fill", items, set));
	return out;
}

// ── themes and variables, when nothing is selected ───────────────────────────

/** The canvas looked at in another theme: nothing in the file changes. */
function themeSection(f: Facts): Node[] {
	const axes = Object.entries(f.themes ?? {}).filter(([, v]) => Array.isArray(v) && v.length);
	const out: Node[] = [el("h3", {}, "Themes")];
	for (const [axis, values] of axes) {
		out.push(choice(`Look in (${axis})`, f.preview?.[axis] ?? "", [["", `Follow the window (${f.theme?.[axis] ?? values[0]})`], ...values.map((v) => [v, v] as [string, string])], (v) => command("preview", v ? { axis, value: v } : { axis })));
	}
	const words = el("input", { type: "text", value: axes.map(([a, v]) => `${a}: ${v.join(", ")}`).join("; "), placeholder: "mode: light, dark", "aria-label": "Themes as written", spellcheck: false });
	words.addEventListener("keydown", (e) => (e.stopPropagation(), e.key === "Enter" && words.blur()));
	words.addEventListener("change", () => {
		const themes: Record<string, string[]> = {};
		for (const part of words.value.split(";")) {
			const [axis, list] = part.split(":");
			const values = (list ?? "").split(",").map((v) => v.trim()).filter(Boolean);
			if (axis?.trim() && values.length) themes[axis.trim()] = values;
		}
		command("themes", { themes: Object.keys(themes).length ? themes : null });
	});
	out.push(el("label", { class: "f" }, el("span", {}, "Axes"), words));
	return out;
}

/** The file's variables: a name, a kind, and a value, or one for each theme of the first axis. */
function variableSection(f: Facts): Node[] {
	const vars = f.variables ?? {};
	const [axis, values] = Object.entries(f.themes ?? {}).find(([, v]) => Array.isArray(v) && v.length) ?? [null, []];
	const out: Node[] = [el("div", { class: "head" }, el("h3", {}, "Variables"), el("button", { type: "button", class: "mini", title: "Add a variable", "aria-label": "Add a variable", html: icon("plus", 13), onclick: () => command("variable", { name: freeName(vars), value: { type: "color", value: "#888888" } }) }))];
	for (const [name, def] of Object.entries(vars)) {
		const kind = def?.type ?? "string";
		const row = el("div", { class: "paint" });
		const label = el("input", { type: "text", value: name, "aria-label": "Variable name", spellcheck: false });
		label.addEventListener("keydown", (e) => (e.stopPropagation(), e.key === "Enter" && label.blur()));
		label.addEventListener("change", () => {
			const next = label.value.trim().replace(/^\$/, "");
			if (!next || next === name || vars[next]) return void (label.value = name);
			command("variable", { name: next, value: def });
			command("variable", { name, value: null });
		});
		row.append(
			el(
				"div",
				{ class: "line" },
				el("label", { class: "f" }, el("span", {}, "$"), label),
				choice("Kind", kind, [["color", "Colour"], ["number", "Number"], ["string", "Words"], ["boolean", "Yes or no"]], (v) => command("variable", { name, value: { ...def, type: v } })),
				el("button", { type: "button", class: "mini", title: "Remove this variable", "aria-label": `Remove ${name}`, html: icon("x", 13), onclick: () => command("variable", { name, value: null }) }),
			),
		);
		const entries: Array<{ value: unknown; theme?: Record<string, string> }> = Array.isArray(def?.value) ? (def.value as any[]) : [{ value: def?.value }];
		const valueOf = (theme: string | null) => (theme && axis ? entries.find((e) => e.theme?.[axis] === theme)?.value : entries.find((e) => !e.theme)?.value ?? entries[0]?.value);
		const setValue = (theme: string | null, v: unknown) => {
			if (!theme || !axis) return command("variable", { name, value: { ...def, value: v } });
			const rest = entries.filter((e) => e.theme?.[axis] !== theme && e.theme);
			command("variable", { name, value: { ...def, value: [...rest, { value: v, theme: { [axis]: theme } }] } });
		};
		const field = (theme: string | null) => {
			const title = theme ?? "Value";
			const now = valueOf(theme);
			if (kind === "color") return colourField(title, now, (c) => c && setValue(theme, c));
			if (kind === "number") return numField(title, typeof now === "number" ? now : "", (n) => setValue(theme, n));
			if (kind === "boolean") return choice(title, String(now === true), [["true", "Yes"], ["false", "No"]], (v) => setValue(theme, v === "true"));
			const t = el("input", { type: "text", value: now == null ? "" : String(now), "aria-label": `${name} ${title}` });
			t.addEventListener("keydown", (e) => (e.stopPropagation(), e.key === "Enter" && t.blur()));
			t.addEventListener("change", () => setValue(theme, t.value));
			return el("label", { class: "f" }, el("span", {}, title), t);
		};
		if (axis && Array.isArray(def?.value)) for (const theme of values) row.append(field(theme));
		else {
			row.append(field(null));
			if (axis) row.append(el("button", { type: "button", class: "pill z-button", onclick: () => command("variable", { name, value: { ...def, value: values.map((t) => ({ value: def?.value, theme: { [axis]: t } })) } }) }, `A value for each ${axis}`));
		}
		out.push(row);
	}
	if (!Object.keys(vars).length) out.push(el("p", { class: "none" }, "None yet. A variable is a colour, a number or words used by name ($name) in any field, with a value for each theme."));
	return out;
}

const freeName = (vars: Record<string, unknown>) => {
	for (let n = 1; ; n++) if (!vars[`colour-${n}`]) return `colour-${n}`;
};

// ── slides and comments ──────────────────────────────────────────────────────

/** The top-level frames in the order they are presented, and the button that starts. */
function slideSection(): Node[] {
	const list = slides();
	if (!list.length) return [];
	const out: Node[] = [el("div", { class: "head" }, el("h3", {}, `Slides (${list.length})`), el("button", { type: "button", class: "pill z-button", onclick: () => void present() }, "Present"))];
	for (const [k, s] of list.slice(0, 40).entries()) out.push(el("button", { type: "button", class: "slide-row", onclick: () => (command("select", { keys: [s.id] }), command("zoom", { fit: "selection" })) }, el("span", { class: "n" }, String(k + 1)), el("span", {}, s.name)));
	return out;
}

/** A comment: who wrote it and when, its words, the replies, a reply to write, Resolve. */
function commentSection(c: Item): Node[] {
	const meta = c.props.metadata ?? {};
	const when = (iso: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
	const words = el("textarea", { "aria-label": "Comment", placeholder: "Say what you think", rows: 3, value: String(c.props.content ?? "") });
	words.addEventListener("keydown", (e) => e.stopPropagation());
	words.addEventListener("change", () => command("set", { keys: [c.key], set: { content: words.value } }));
	const answer = el("textarea", { "aria-label": "Reply", placeholder: "Reply", rows: 2 });
	answer.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && answer.value.trim()) reply(c.key, meta, answer.value.trim());
	});
	return [
		el("h2", {}, "Comment"),
		el("p", { class: "none" }, `${meta.by ?? "Someone"}, ${when(meta.at)}${meta.resolved ? ", resolved" : ""}`),
		el("label", { class: "words" }, words),
		...(meta.replies ?? []).map((r: any) => el("div", { class: "reply" }, el("b", {}, r.by ?? "Someone"), el("span", { class: "none" }, ` ${when(r.at)}`), el("p", {}, String(r.text ?? "")))),
		el("label", { class: "words" }, answer),
		el(
			"div",
			{ class: "tools" },
			el("button", { type: "button", class: "pill z-button", onclick: () => answer.value.trim() && reply(c.key, meta, answer.value.trim()) }, "Reply"),
			el("button", { type: "button", class: "pill z-button", onclick: () => command("set", { keys: [c.key], set: { metadata: { ...meta, resolved: !meta.resolved } } }) }, meta.resolved ? "Open again" : "Resolve"),
			el("button", { type: "button", class: "pill z-button", onclick: () => command("delete") }, "Delete"),
		),
	];
}
