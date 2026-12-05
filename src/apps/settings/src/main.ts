// Settings: everything the shell keeps in ~/Settings/Shell.shell (spec §3.6, §5.1). Each control
// writes one small change to that state, the same operations the app's actions are made of, so
// what a person sets here an agent can set with an action, every screen shows it at once, and it
// is in the file's history. The page is made again from the state whenever the state changes.

import "./settings.css";
import { $, fail, h, icon, say } from "./dom.ts";
import type { Op } from "./zimmo.d.ts";

// ── the state, read with its defaults ────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
type Shell = Record<string, any>;
const S = (): Shell => (zimmo.state as Shell) ?? {};

/**
 * Sets a value at a path of the state. Parts of the way that are not there yet are made first
 * (an older Shell.shell has no /notifications, no /menubar/clock).
 */
function put(path: string, value: unknown): Promise<unknown> {
	const steps = path.split("/").slice(1);
	const ops: Op[] = [];
	let at: any = S();
	let made = false;
	for (let i = 0; i < steps.length - 1; i++) {
		const next = made ? undefined : at?.[steps[i]!];
		if (next === undefined || next === null || typeof next !== "object") {
			ops.push({ op: "add", path: "/" + steps.slice(0, i + 1).join("/"), value: {} });
			made = true;
		}
		at = next;
	}
	ops.push({ op: "add", path, value });
	return zimmo.change(ops).then(draw, (err) => (fail(err), draw()));
}
const drop = (path: string) => zimmo.change([{ op: "remove", path }]).then(draw, (err) => (fail(err), draw()));

// ── what the shell is made of: the workspaces, the apps, the person ──────────

interface System {
	person?: { id: string; name: string; avatar?: { letter: string; colors: [string, string]; image?: string }; securityImage?: string };
	workspaces?: { id: string; name: string }[];
	current?: string;
	apps?: { id: string; name: string; icon: string | null; folder: string; slots: string[]; opens: { ext?: string; mime?: string }[]; builtIn: boolean }[];
	agents?: { id: string; name: string }[];
	machine?: { os: string; fence: { commands: boolean; why: string }; home: string } | null;
}
let sys: System = {};
async function readSystem() {
	try {
		sys = await zimmo.host<System>("system");
		draw();
	} catch {
		// a shell that does not say: the parts that need it show what the state alone gives
	}
}

interface Picture {
	name: string;
	path: string;
	key: string;
	url?: string;
}
let pictures: Picture[] = [];
const small = new Map<string, string>();
let reading = 0;
async function readPictures() {
	const mine = ++reading;
	const own: Picture = { name: "Zimmo.jpg", path: "/System/Art/wallpaper.jpg", key: "/System/Art/wallpaper.jpg" };
	let found: Picture[] = [];
	try {
		const { items } = await zimmo.host<{ items: { name: string; path: string; type: string | null; changed: number }[] }>("list", { path: `${zimmo.init!.home}/Pictures` });
		found = items.filter((i) => (i.type ?? "").startsWith("image/")).map((i) => ({ name: i.name, path: i.path, key: `${i.path}@${i.changed}` }));
	} catch {
		// no Pictures folder to read: the wallpaper that comes with the system is still on offer
	}
	if (mine !== reading) return;
	pictures = [own, ...found].map((p) => ({ ...p, url: small.get(p.key) }));
	draw();
	for (const p of pictures) {
		if (p.url) continue;
		try {
			p.url = (await zimmo.host<{ url: string }>("picture", { path: p.path, max: 320 })).url;
			small.set(p.key, p.url);
		} catch {
			continue; // a picture that cannot be read keeps its name on a plain tile
		}
		if (mine !== reading) return;
		draw();
	}
}

interface Version {
	version: number;
	at: number;
	actor: string;
	task: string | null;
	summary?: string;
	note?: string;
}
let history: Version[] = [];
async function readHistory() {
	try {
		history = (await zimmo.host<{ history: Version[] }>("history")).history;
		draw();
	} catch {
		history = [];
	}
}

// ── controls ─────────────────────────────────────────────────────────────────

interface Row {
	label: string;
	/** more words a search finds this row by */
	words?: string;
	node: HTMLElement;
}

/** One setting: its name, a line about it when that helps, and its control. */
function row(label: string, control: Node | null, more: { hint?: string; words?: string; tall?: boolean } = {}): Row {
	return { label, words: more.words, node: h("div", { class: `line${more.tall ? " tall" : ""}` }, h("div", { class: "what" }, h("span", { class: "name" }, label), more.hint ? h("span", { class: "hint" }, more.hint) : null), control) };
}

/** One of a few: buttons side by side, the chosen one pressed. */
function seg<T extends string>(keep: string, label: string, options: [T, string][], value: T, pick: (v: T) => void): HTMLElement {
	return h("span", { class: "seg z-seg", role: "group", "aria-label": label }, ...options.map(([v, words]) => h("button", { type: "button", "data-keep": `${keep}/${v}`, "aria-pressed": String(v === value), onclick: () => v !== value && pick(v) }, words)));
}

function toggle(keep: string, label: string, on: boolean, flip: (on: boolean) => void): HTMLElement {
	return h("button", { type: "button", class: "switch z-switch", role: "switch", "data-keep": keep, "aria-checked": String(on), "aria-label": label, onclick: () => flip(!on) });
}

function choose(keep: string, label: string, options: [string, string][], value: string, pick: (v: string) => void, off = false): HTMLElement {
	const select = h("select", { "data-keep": keep, "aria-label": label, disabled: off, onchange: () => pick(select.value) }, ...options.map(([v, words]) => h("option", { value: v, selected: v === value }, words)));
	return select;
}

const button = (keep: string, words: string, run: (e: MouseEvent) => void, more: Record<string, unknown> = {}) => h("button", { type: "button", class: "btn z-button", "data-keep": keep, onclick: run, ...more }, words);
const mini = (keep: string, name: string, label: string, run: () => void, off = false) => h("button", { type: "button", class: "mini", "data-keep": keep, title: label, "aria-label": label, disabled: off, onclick: run }, icon(name, 14, 2));

/** A tile of a picture to choose. */
function paper(keep: string, p: Picture, chosen: boolean, pick: () => void): HTMLElement {
	const tile = h("button", { type: "button", class: "paper", "data-keep": keep, "aria-pressed": String(chosen), "aria-label": p.name, title: p.name, onclick: pick }, h("span", {}, p.name.replace(/\.[^.]+$/, "")));
	if (p.url) tile.style.backgroundImage = `url("${p.url}")`;
	return tile;
}

// ── the sections ─────────────────────────────────────────────────────────────

const tilde = (p: string) => {
	const home = zimmo.init?.home ?? "";
	return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
};
const full = (p: string) => (p === "~" ? (zimmo.init?.home ?? "") : p.startsWith("~/") ? (zimmo.init?.home ?? "") + p.slice(1) : p);
const appAt = (folder: string) => sys.apps?.find((a) => a.folder.toLowerCase() === full(folder).toLowerCase());

/** The name a dock item or a desktop place goes by. */
function itemName(item: string): string {
	if (item === "zimmo.agent-work") return "Agent work";
	if (item === "~" || full(item) === zimmo.init?.home) return "Home folder";
	if (item.endsWith(".app")) return appAt(item)?.name ?? item.split("/").pop()!.replace(/\.app$/, "");
	return item.split("/").pop() || item;
}

let wallpaperFor = "";

function wallpaper(): Row[] {
	const s = S();
	const spaces = sys.workspaces ?? [];
	if (wallpaperFor && !spaces.some((w) => w.id === wallpaperFor)) wallpaperFor = "";
	const own = wallpaperFor ? s.workspaces?.[wallpaperFor]?.wallpaper : null;
	const shown = (wallpaperFor ? own?.image : null) ?? s.wallpaper?.image ?? "/System/Art/wallpaper.jpg";
	const fit = (wallpaperFor && own?.image ? own.fit : null) ?? s.wallpaper?.fit ?? "fill";
	const pick = (p: Picture) => (wallpaperFor ? put(`/workspaces/${wallpaperFor}`, { wallpaper: { image: p.path, ...(own?.fit ? { fit: own.fit } : {}) } }) : put("/wallpaper/image", p.path));
	const picker = h("input", { type: "file", accept: "image/*", hidden: true });
	picker.addEventListener("change", async () => {
		const file = picker.files?.[0];
		if (!file) return;
		try {
			const made = await zimmo.host<{ path: string }>("import", { dir: `${zimmo.init!.home}/Pictures`, name: file.name, blob: file });
			await readPictures();
			await pick({ name: file.name, path: made.path, key: made.path });
		} catch (err) {
			fail(err);
		}
	});
	const rows: Row[] = [];
	if (spaces.length > 1)
		rows.push(
			row("For", choose("paper/for", "Wallpaper for", [["", "Every workspace"], ...spaces.map((w): [string, string] => [w.id, w.name])], wallpaperFor, (v) => ((wallpaperFor = v), draw())), {
				hint: "A workspace can have a wallpaper of its own.",
				words: "workspace per workspace",
			}),
		);
	rows.push({
		label: "Wallpaper",
		words: "picture background desktop image",
		node: h(
			"div",
			{ class: "block" },
			h("div", { class: "papers" }, ...pictures.map((p) => paper(`paper${p.path}`, p, shown === p.path, () => void pick(p))), h("button", { type: "button", class: "paper add", "data-keep": "paper/add", "aria-label": "Add a picture from the computer", onclick: () => picker.click() }, icon("plus", 18, 1.8), h("span", {}, "Add a picture")), picker),
			wallpaperFor && own?.image ? h("p", { class: "note" }, button("paper/clear", "Use the main wallpaper here", () => void drop(`/workspaces/${wallpaperFor}`))) : null,
		),
	});
	rows.push(
		row("How it sits", seg("paper/fit", "How the wallpaper sits", [["fill", "Fill the screen"], ["fit", "Show it whole"]], fit, (v) => (wallpaperFor && own?.image ? put(`/workspaces/${wallpaperFor}`, { wallpaper: { image: own.image, fit: v } }) : put("/wallpaper/fit", v))), { words: "fill fit crop" }),
	);
	return rows;
}

const ACCENTS = ["#007aff", "#af52de", "#ff2d55", "#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#2f7f8a", "#8e8e93"];

function appearance(): Row[] {
	const t = S().theme ?? {};
	const accent = h("span", { class: "dots", role: "group", "aria-label": "Accent colour" }, ...ACCENTS.map((c) => h("button", { type: "button", class: "dot", "data-keep": `accent/${c}`, "aria-pressed": String((t.accent ?? "#007aff").toLowerCase() === c), "aria-label": c, style: `background:${c}`, onclick: () => void put("/theme/accent", c) })));
	const custom = h("input", { type: "color", class: "dot own", "data-keep": "accent/own", "aria-label": "Another colour", value: /^#[0-9a-f]{6}$/i.test(t.accent ?? "") ? t.accent : "#007aff" });
	custom.addEventListener("change", () => void put("/theme/accent", custom.value));
	accent.append(custom);
	return [
		row("Look", seg("mode", "Look", [["light", "Light"], ["dark", "Dark"], ["auto", "Auto"]], t.mode ?? "light", (v) => void put("/theme/mode", v)), { hint: "Auto follows the computer.", words: "dark mode light theme appearance" }),
		row("Accent", accent, { words: "colour color tint highlight" }),
		row("Corners", seg("corners", "Corners", [["tight", "Tight"], ["soft", "Soft"], ["round", "Round"]], t.corners ?? "soft", (v) => void put("/theme/corners", v)), { words: "round radius" }),
		row("Text size", seg("text", "Text size", [["small", "Small"], ["medium", "Medium"], ["large", "Large"]], t.textSize ?? "medium", (v) => void put("/theme/textSize", v)), { words: "font larger smaller zoom" }),
		row("Less motion", toggle("still", "Less motion", t.reduceMotion === true, (on) => void put("/theme/reduceMotion", on)), { hint: "Windows, the dock and the glass stay still.", words: "animation reduce motion accessibility" }),
		row("Less transparency", toggle("solid", "Less transparency", t.reduceTransparency === true, (on) => void put("/theme/reduceTransparency", on)), { hint: "Bars and panels are solid, not glass.", words: "glass blur reduce transparency accessibility contrast" }),
	];
}

/** A list the person puts in order: each line moves up or down, or goes. */
function ordered(keep: string, items: string[], write: (next: string[]) => void, least = 0): HTMLElement {
	const swap = (i: number, j: number) => {
		const next = [...items];
		[next[i], next[j]] = [next[j]!, next[i]!];
		write(next);
	};
	return h(
		"ol",
		{ class: "ordered" },
		...items.map((item, i) =>
			h(
				"li",
				{},
				h("span", { class: "item-name", title: tilde(full(item)) }, itemName(item)),
				mini(`${keep}/up/${i}`, "chevron-up", `Move ${itemName(item)} up`, () => swap(i, i - 1), i === 0),
				mini(`${keep}/down/${i}`, "chevron-down", `Move ${itemName(item)} down`, () => swap(i, i + 1), i === items.length - 1),
				mini(`${keep}/remove/${i}`, "x", `Remove ${itemName(item)}`, () => write(items.filter((_, n) => n !== i)), items.length <= least),
			),
		),
	);
}

function dock(): Row[] {
	const d = S().dock ?? {};
	const items: string[] = d.items ?? [];
	const home = zimmo.init?.home ?? "";
	const offered: [string, string][] = [
		["~", "Home folder"],
		[`${home}/Documents`, "Documents"],
		[`${home}/Pictures`, "Pictures"],
		["zimmo.agent-work", "Agent work"],
		...(sys.apps ?? []).filter((a) => a.folder && !["zimmo.shell", "zimmo.folders"].includes(a.id) && !a.slots?.length).map((a): [string, string] => [a.folder, a.name]),
	];
	const has = (item: string) => items.some((i) => full(i).toLowerCase() === full(item).toLowerCase());
	const more = offered.filter(([item]) => !has(item));
	const size = h("input", { type: "range", min: 32, max: 72, step: 2, value: d.size ?? 50, "data-keep": "dock/size", "aria-label": "Size of the dock's icons" });
	size.addEventListener("change", () => void put("/dock/size", Number(size.value)));
	return [
		{ label: "In the dock", words: "items order apps add remove", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "In the dock"), h("span", { class: "hint" }, "In this order. The Trash is always at its end.")), ordered("dock", items, (next) => void put("/dock/items", next), 1), more.length ? choose("dock/add", "Add to the dock", [["", "Add…"], ...more], "", (v) => v && void put("/dock/items", [...items, v])) : null) },
		row("Size", h("span", { class: "range" }, h("span", {}, "Small"), size, h("span", {}, "Large")), { words: "dock icons larger smaller" }),
		row("Side of the screen", seg("dock/side", "Side of the screen", [["left", "Left"], ["bottom", "Bottom"], ["right", "Right"]], d.position ?? "bottom", (v) => void put("/dock/position", v)), { words: "dock position left right bottom" }),
		row("Hide the dock", toggle("dock/hide", "Hide the dock", d.autohide === true, (on) => void put("/dock/autohide", on)), { hint: "It comes back when the pointer reaches its edge.", words: "autohide" }),
	];
}

function menubar(): Row[] {
	const m = S().menubar ?? {};
	const left: string[] = m.left ?? [];
	const right: string[] = m.right ?? [];
	const shows = (item: string) => left.includes(item) || right.includes(item);
	/** Shows or hides one of the bar's own items, keeping the order of the rest: the workspace's name sits on the left, the others on the right. */
	const show = (item: string, on: boolean) => {
		if (on === shows(item)) return;
		if (!on) return void (left.includes(item) ? put("/menubar/left", left.filter((i) => i !== item)) : put("/menubar/right", right.filter((i) => i !== item)));
		if (item === "zimmo.workspace-name") return void put("/menubar/left", [...left, item]);
		return void put("/menubar/right", item === "zimmo.clock" ? [...right, item] : [item, ...right]);
	};
	const clock = { format: "24h", date: true, seconds: false, ...(m.clock ?? {}) };
	const setClock = (change: Record<string, unknown>) => void put("/menubar/clock", { ...clock, ...change });
	return [
		row("Workspace name", toggle("bar/name", "Show the workspace's name", shows("zimmo.workspace-name"), (on) => show("zimmo.workspace-name", on)), { hint: "When there is more than one workspace.", words: "menu bar items" }),
		row("Wi-Fi and battery", toggle("bar/battery", "Show Wi-Fi and battery", shows("zimmo.battery"), (on) => show("zimmo.battery", on)), { words: "menu bar items wifi" }),
		row("Clock", toggle("bar/clock", "Show the clock", shows("zimmo.clock"), (on) => show("zimmo.clock", on)), { words: "menu bar items time" }),
		row("Hours", seg("clock/format", "Hours", [["24h", "24 hours"], ["12h", "12 hours"]], clock.format, (v) => setClock({ format: v })), { words: "clock time format am pm" }),
		row("Day and date", toggle("clock/date", "Show the day and date", clock.date !== false, (on) => setClock({ date: on })), { words: "clock" }),
		row("Seconds", toggle("clock/seconds", "Show seconds", clock.seconds === true, (on) => setClock({ seconds: on })), { words: "clock" }),
	];
}

function desktop(): Row[] {
	const d = S().desktop ?? {};
	const icons: string[] = d.icons ?? [];
	const offered: [string, string][] = [["~", "Home folder"], ["~/Documents", "Documents"], ["~/Pictures", "Pictures"], ["~/Agents", "Agents"], ["~/Apps", "Apps"], ["~/Trash", "Trash"]];
	const more = offered.filter(([p]) => !icons.some((i) => full(i) === full(p)));
	const moved = Object.keys(d.places ?? {}).length;
	return [
		{ label: "Places on the desktop", words: "icons folders show", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "Places on the desktop"), h("span", { class: "hint" }, "Shown as icons, besides the files in your Desktop folder.")), icons.length ? ordered("desk", icons, (next) => void put("/desktop/icons", next)) : h("p", { class: "note" }, "No places. Only the files in your Desktop folder show."), more.length ? choose("desk/add", "Add a place", [["", "Add…"], ...more], "", (v) => v && void put("/desktop/icons", [...icons, v])) : null) },
		row("Icon size", seg("desk/size", "Icon size", [["small", "Small"], ["medium", "Medium"], ["large", "Large"]], d.iconSize ?? "medium", (v) => void put("/desktop/iconSize", v)), { words: "desktop icons larger smaller" }),
		row("Keep icons on the grid", toggle("desk/grid", "Keep icons on the grid", d.grid === true, (on) => void put("/desktop/grid", on)), { hint: "An icon you drop lands in the nearest place of the grid.", words: "snap align" }),
		row("Tidy up", button("desk/tidy", moved ? `Put ${moved} moved icon${moved === 1 ? "" : "s"} back in the grid` : "Every icon is in the grid", () => void put("/desktop/places", {}), { disabled: !moved }), { words: "tidy arrange icons clean" }),
	];
}

function composer(): Row[] {
	const c = S().composer ?? {};
	const list: string[] = c.suggestions ?? [];
	const fields = [...list, ""].slice(0, 4).map((text, i) => {
		const input = h("input", { type: "text", value: text, maxLength: 60, placeholder: "Add a suggestion", "data-keep": `suggestion/${i}`, "aria-label": `Suggestion ${i + 1}` });
		input.dataset.shown = text;
		input.addEventListener("change", () => {
			// the list is read now, not when this field was drawn: another field may have been given since
			const now: string[] = S().composer?.suggestions ?? [];
			input.dataset.shown = input.value;
			void put("/composer/suggestions", [...now.slice(0, i), input.value.trim().slice(0, 60), ...now.slice(i + 1)].filter(Boolean));
		});
		input.addEventListener("keydown", (e) => e.key === "Enter" && input.blur());
		return input;
	});
	return [
		row("Where it sits", seg("composer/at", "Where the composer sits", [["bottom", "Bottom"], ["top", "Top"]], c.position ?? "bottom", (v) => void put("/composer/position", v)), { words: "composer position ask" }),
		{ label: "Suggestions", words: "composer prompts ideas", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "Suggestions"), h("span", { class: "hint" }, "Up to four, shown above the composer.")), h("div", { class: "fields stack" }, ...fields)) },
	];
}

function notifications(): Row[] {
	const n = { dnd: false, banners: true, ...(S().notifications ?? {}) };
	return [
		row("Do Not Disturb", toggle("dnd", "Do Not Disturb", n.dnd === true, (on) => void put("/notifications", { ...n, dnd: on })), { hint: "Nothing interrupts. What agents ask still waits in the Notification Center.", words: "quiet silence focus dnd" }),
		row("Banners", toggle("banners", "Show banners", n.banners !== false, (on) => void put("/notifications", { ...n, banners: on })), { hint: "A banner shows when a notification arrives.", words: "notifications alerts" }),
	];
}

const AFTER: [string, string][] = [["0", "Never"], ["1", "After 1 minute"], ["5", "After 5 minutes"], ["15", "After 15 minutes"], ["30", "After 30 minutes"], ["60", "After 1 hour"]];

function lock(): Row[] {
	const l = S().lock ?? {};
	const after = String(l.after ?? 0);
	return [
		{
			label: "Picture",
			words: "lock screen login image background",
			node: h(
				"div",
				{ class: "block" },
				h("div", { class: "what" }, h("span", { class: "name" }, "Picture"), h("span", { class: "hint" }, "Behind the login window.")),
				h("div", { class: "papers" }, h("button", { type: "button", class: "paper same", "data-keep": "lock/same", "aria-pressed": String(!l.image), "aria-label": "The wallpaper", onclick: () => void put("/lock/image", null) }, h("span", {}, "The wallpaper")), ...pictures.map((p) => paper(`lock${p.path}`, p, l.image === p.path, () => void put("/lock/image", p.path)))),
			),
		},
		row("Lock the screen", choose("lock/after", "Lock the screen", AFTER.some(([v]) => v === after) ? AFTER : [...AFTER, [after, `After ${after} minutes`]], after, (v) => void put("/lock/after", Number(v))), { hint: "When ZimmoOS has not been used for this long.", words: "lock after idle time minutes security" }),
	];
}

function defaults(): Row[] {
	const chosen: Record<string, string> = S().defaults ?? {};
	const byEnding = new Map<string, { id: string; name: string }[]>();
	for (const app of sys.apps ?? []) for (const o of app.opens ?? []) if (o.ext) byEnding.set(o.ext, [...(byEnding.get(o.ext) ?? []), { id: app.id, name: app.name }]);
	const several = [...byEnding.entries()].filter(([, apps]) => apps.length > 1).sort(([a], [b]) => a.localeCompare(b));
	if (!several.length) return [{ label: "Default apps", words: "open with default app kind file", node: h("p", { class: "note" }, "Each kind of file has one app that opens it. When another app that opens the same kind is installed, choose between them here.") }];
	return several.map(([ending, apps]) =>
		row(`${ending} files open in`, choose(`default/${ending}`, `${ending} files open in`, [["", `${apps[0]!.name} (as it comes)`], ...apps.map((a): [string, string] => [a.id, a.name])], chosen[ending] ?? "", (v) => {
			const next = { ...chosen };
			if (v) next[ending] = v;
			else delete next[ending];
			void put("/defaults", next);
		}), { words: "default apps open with" }),
	);
}

const PARTS: [string, string][] = [["wallpaper", "Wallpaper"], ["theme", "Appearance"], ["dock", "Dock"], ["menubar", "Menu bar"], ["desktop", "Desktop"], ["composer", "Composer"], ["notifications", "Notifications"], ["lock", "Lock screen"], ["defaults", "Default apps"]];
const when = (ms: number) => {
	const d = (Date.now() - ms) / 1000;
	if (d < 60) return "just now";
	if (d < 3600) return `${Math.floor(d / 60)} min ago`;
	if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
	return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};

function agents(): Row[] {
	const locked: string[] = S().locked ?? [];
	const theirs = history.filter((v) => zimmo.actor(v.actor).kind === "agent").slice(-8).reverse();
	const lately = theirs.length
		? h(
				"ul",
				{ class: "lately" },
				...theirs.map((v) =>
					h(
						"li",
						{},
						zimmo.avatar(v.actor, 18),
						h("span", { class: "did" }, h("strong", {}, zimmo.actor(v.actor).name), ` ${v.summary ?? v.note ?? "changed a setting"}`, h("span", { class: "hint" }, when(v.at))),
						button(`undo/${v.version}`, "Undo", async () => {
							try {
								await zimmo.host("undoChange", { version: v.version });
								say(`Took back what ${zimmo.actor(v.actor).name} changed`);
							} catch (err) {
								fail(err);
							}
							void readHistory();
						}),
					),
				),
			)
		: h("p", { class: "note" }, "No agent has changed a setting yet.");
	// the sandbox and the computer’s own folders agents may use (spec §6.8): the person’s alone
	const a = S().agents ?? {};
	const mode: "on" | "prefer" | "off" = a.sandbox === true || a.sandbox === "on" ? "on" : a.sandbox === "prefer" ? "prefer" : "off";
	const folders: { path: string; write: boolean }[] = (Array.isArray(a.folders) ? a.folders : []).map((f: any) => (typeof f === "string" ? { path: f, write: false } : { path: String(f?.path ?? ""), write: f?.write === true }));
	const fence = sys.machine?.fence;
	const hints = {
		on: "Agents work in ZimmoOS and in the folders below only. Everything else on this computer is closed to them.",
		prefer: "Agents can reach the whole computer, but are asked to keep to the folders below unless you say otherwise.",
		off: "Agents work as in a terminal: they can read and change any of this computer’s files. What they change outside ZimmoOS cannot be undone in it.",
	};
	const noFence = mode === "on" && fence && !fence.commands ? ` On this computer commands cannot be fenced (${fence.why}), so each command asks you first.` : "";
	const saveFolders = (next: { path: string; write: boolean }[]) => void put("/agents/folders", next);
	// chosen in the shell's own chooser over this computer, never typed: what is listed is a folder that is there
	const addFolders = async () => {
		try {
			const got = await zimmo.host("computer.choose", { pick: "folder", multiple: true, title: "Folders agents may use", lead: "Choose folders of this computer outside ZimmoOS. They start read only.", button: "Add" });
			const paths: string[] = ((got as { paths?: unknown[] | null } | null)?.paths ?? []).filter((p: unknown) => typeof p === "string");
			const fresh = paths.filter((p) => !folders.some((f) => f.path === p));
			if (!paths.length) return;
			if (!fresh.length) return say(paths.length > 1 ? "Those folders are on the list" : "That folder is on the list");
			saveFolders([...folders, ...fresh.map((path) => ({ path, write: false }))]);
		} catch (err) {
			fail(err);
		}
	};
	const list = h(
		"div",
		{ class: "block", id: "agent-folders" },
		head("Folders agents may use", (mode === "off" ? "Kept for when the sandbox is on or asks agents to prefer them." : "Folders of this computer outside ZimmoOS. Read only unless you let agents change them.") + (folders.length ? "" : " None yet."), button("agents/folder-add", "Add folders…", () => void addFolders())),
		!folders.length ? null : h(
			"div",
			{ class: "locks" },
			...folders.map((f, i) =>
				h(
					"label",
					{ class: "lockline" },
					h("span", { class: "path" }, f.path),
					h("span", { class: "hint" }, "Can change"),
					toggle(`agents/folder/${i}/write`, `Agents may change ${f.path}`, f.write, (on) => saveFolders(folders.map((g, j) => (j === i ? { ...g, write: on } : g)))),
					button(`agents/folder/${i}/remove`, "Remove", () => saveFolders(folders.filter((_, j) => j !== i))),
				),
			),
		),
	);
	return [
		row("Sandbox", seg("agents/sandbox", "Sandbox", [["on", "On"], ["prefer", "Prefer folders"], ["off", "Off"]], mode, (v) => void put("/agents/sandbox", v)), { hint: hints[mode] + noFence, words: "sandbox mac computer files terminal safe permission agents folders whitelist" }),
		{ label: "Folders agents may use", words: "sandbox folders whitelist allowed computer mac agents", node: list },
		{ label: "Only you may change", words: "lock agents may change permission customize", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "Only you may change"), h("span", { class: "hint" }, "An agent that may change the desktop's look can change the rest. Each change shows a banner with Undo.")), h("div", { class: "locks" }, ...PARTS.map(([part, label]) => h("label", { class: "lockline" }, h("span", {}, label), toggle(`lock/${part}`, `Only you may change the ${label.toLowerCase()}`, locked.includes(part), (on) => void put("/locked", on ? [...locked, part] : locked.filter((p) => p !== part)))))) ) },
		{ label: "Changed by agents lately", words: "history undo agents changed", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "Changed by agents lately")), lately) },
	];
}

const IMAGES = ["leaf", "anchor", "mountain", "feather", "shell", "moon"];
const FACES: [string, string][] = [["#8e9bff", "#5865f2"], ["#ffb36b", "#ff7a3d"], ["#7be0a4", "#2fb872"], ["#ff9ec4", "#f0508c"], ["#7fd4ff", "#2a9df4"], ["#c9a7ff", "#8b5cf6"], ["#b9bcc4", "#8a8e97"]];

function you(): Row[] {
	const me = sys.person ?? { id: zimmo.init?.person.id ?? "", name: zimmo.init?.person.name ?? "" };
	const tell = async (patch: Record<string, unknown>, words: string) => {
		try {
			await zimmo.host("person", patch);
			say(words);
			await readSystem();
		} catch (err) {
			fail(err);
			draw();
		}
	};
	const name = h("input", { type: "text", value: me.name, maxLength: 60, "data-keep": "you/name", "aria-label": "Your name", autocomplete: "off" });
	name.dataset.shown = me.name;
	name.addEventListener("keydown", (e) => e.key === "Enter" && name.blur());
	name.addEventListener("change", () => name.value.trim() && name.value.trim() !== me.name && ((name.dataset.shown = name.value), void tell({ name: name.value.trim() }, "Your name is changed")));
	const face = h("span", { class: "face", role: "group", "aria-label": "Your picture" }, zimmo.avatar({ id: me.id, name: me.name, avatar: me.avatar } as never, 44), h("span", { class: "dots" }, ...FACES.map((pair) => h("button", { type: "button", class: "dot", "data-keep": `face/${pair[0]}`, "aria-label": `Colours ${pair[0]} and ${pair[1]}`, "aria-pressed": String(!me.avatar?.image && me.avatar?.colors?.[0] === pair[0]), style: `background:linear-gradient(180deg, ${pair[0]}, ${pair[1]})`, onclick: () => void tell({ avatar: { colors: pair, image: null } }, "Your picture is changed") }))));
	const fromPictures = pictures.filter((p) => !p.path.startsWith("/System/"));
	const current = h("input", { type: "password", placeholder: "Current password", "data-keep": "pw/current", "aria-label": "Current password", autocomplete: "current-password" });
	const next = h("input", { type: "password", placeholder: "New password", "data-keep": "pw/next", "aria-label": "New password", autocomplete: "new-password" });
	const again = h("input", { type: "password", placeholder: "New password again", "data-keep": "pw/again", "aria-label": "New password again", autocomplete: "new-password" });
	for (const field of [current, next, again]) field.addEventListener("keydown", (e) => e.key === "Enter" && change.click());
	const change = button("pw/go", "Change password", async () => {
		if (next.value.length < 4) return say("The password needs at least 4 characters");
		if (next.value !== again.value) return say("The two new passwords are not the same");
		try {
			await zimmo.host("person", { password: { current: current.value, next: next.value } });
			for (const field of [current, next, again]) field.value = "";
			say("Your password is changed. Other screens log in again.");
		} catch (err) {
			fail(err);
		}
	});
	return [
		row("Name", name, { words: "you account person name" }),
		row("Picture", face, { words: "avatar photo you", tall: true }),
		...(fromPictures.length
			? [{ label: "A picture of your own", words: "avatar photo picture", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "A picture of your own"), h("span", { class: "hint" }, "From your Pictures folder.")), h("div", { class: "papers smallish" }, ...fromPictures.map((p) => paper(`face${p.path}`, p, false, async () => void tell({ avatar: { image: (await zimmo.host<{ url: string }>("picture", { path: p.path, max: 128 })).url } }, "Your picture is changed"))))) } as Row]
			: []),
		row(
			"Security image",
			h("span", { class: "images", role: "group", "aria-label": "Security image" }, ...IMAGES.map((image) => h("button", { type: "button", class: "image", "data-keep": `image/${image}`, "aria-pressed": String((me.securityImage ?? "leaf") === image), "aria-label": image, title: image, onclick: () => void tell({ securityImage: image }, "Your security image is changed") }, icon(image, 20, 1.7)))),
			{ hint: "ZimmoOS shows it whenever it asks you something, so you know the question is its own.", words: "security image trusted", tall: true },
		),
		{ label: "Password", words: "password change login security", node: h("div", { class: "block" }, head("Password", null, change), h("div", { class: "fields" }, current, next, again)) },
	];
}

// ── Zimmo Cloud ──────────────────────────────────────────────────────────────
// This ZimmoOS's account, registered with the cloud it is set to (spec §8.5). The account made at
// first run is the same account there. This page shows how it stands and lets the person sign
// in where that could not happen by itself; a password typed here goes to the Core, never on.

interface Standing {
	url: string | null;
	state: "none" | "waiting" | "registered" | "mismatch" | "refused" | "signedout";
	email: string | null;
	user: { email: string; handle: string; name: string } | null;
	install: string | null;
	message: string | null;
	cloud?: { reach: boolean; name?: string; signup?: string };
	sync?: { folders: string[]; choices: string[]; files: number; apps?: number; left: { id: string; path: string; why: string }[]; last: { at: number; error?: string; code?: string } | null };
}
let standing: Standing | null = null;
/** What is typed into the cloud's small forms, kept through a redraw. */
const signing = { url: "", email: "", password: "", local: "", invite: "", both: false, leaving: false, moving: false };

async function cloudDo(body?: Record<string, unknown>, words?: string): Promise<boolean> {
	try {
		standing = await zimmo.host<Standing>("cloud", body);
		// after a change, read again: the answer to a reading also says whether the cloud is in reach
		if (body) standing = await zimmo.host<Standing>("cloud");
		if (words) say(words);
		draw();
		return true;
	} catch (err) {
		// the account's password is not this ZimmoOS's own: both are asked for
		if (/this ZimmoOS's password too/.test((err as Error)?.message ?? "")) signing.both = true;
		fail(err);
		draw();
		return false;
	}
}

const hostOf = (url: string | null) => (url ?? "").replace(/^https?:\/\//, "");

/** Sync, for a ZimmoOS that is registered: which folders, how it stands, what was left out. */
function syncRows(st: Standing): Row[] {
	const sync = st.sync;
	if (!sync) return [];
	const on = (folder: string) => sync.folders.includes(folder);
	const flipFolder = (folder: string, now: boolean) => void cloudDo({ do: "folders", folders: sync.choices.filter((f) => (f === folder ? now : on(f))) }, now ? `${folder} syncs` : `${folder} is left as it is here`);
	const last = sync.last;
	const standing_ = !last ? "Not synced yet" : last.error ? (last.code === "offline" ? "The cloud is not in reach" : "Sync stopped") : "In step";
	const detail = !last ? "The first round is on its way." : last.error ? `${last.error}. Your files are as they are here; sync goes on when it can.` : `${sync.files} ${sync.files === 1 ? "file" : "files"}${sync.apps ? `, ${sync.apps} ${sync.apps === 1 ? "app" : "apps"}` : ""}. Looked ${when(last.at)}.`;
	const rows: Row[] = [
		{
			label: "What syncs",
			words: "sync folders desktop documents pictures apps cloud",
			node: h("div", { class: "block", id: "cloud-folders" }, h("div", { class: "what" }, h("span", { class: "name" }, "What syncs"), h("span", { class: "hint" }, "Your folders, and the apps you and your agents made, kept in step with your cloud and your other machines. One switched off is left as it is here.")), h("div", { class: "locks" }, ...sync.choices.map((folder) => h("label", { class: "lockline" }, h("span", {}, folder), toggle(`cloud/folder/${folder}`, `Sync ${folder}`, on(folder), (now) => flipFolder(folder, now)))))),
		},
		{
			label: standing_,
			words: "sync status now in step",
			node: h("div", { class: "line", id: "cloud-sync" }, h("div", { class: "what" }, h("span", { class: "name" }, standing_), h("span", { class: "hint" }, detail)), button("cloud/sync", "Sync now", () => void cloudDo({ do: "sync" }).then((ok) => ok && say(standing?.sync?.last?.error ? "Sync could not finish" : "In step")))),
		},
	];
	if (sync.left.length)
		rows.push({
			label: "Left out",
			words: "left out not synced missing full",
			node: h("div", { class: "block", id: "cloud-left" }, h("div", { class: "what" }, h("span", { class: "name" }, sync.left.length === 1 ? "One file is left out" : `${sync.left.length} files are left out`), h("span", { class: "hint" }, sync.left.length === 1 ? "Nothing was deleted for it, here or on your cloud." : "Nothing was deleted for them, here or on your cloud.")), h("ul", { class: "lately" }, ...sync.left.map((l) => h("li", {}, h("span", { class: "did" }, h("strong", {}, l.path), h("span", { class: "hint" }, l.why)))))),
		});
	return rows;
}

function cloud(): Row[] {
	const st = standing;
	if (!st) return [{ label: "Zimmo Cloud", node: h("p", { class: "note" }, "Reading how this ZimmoOS stands with the cloud.") }];
	const typed = (keep: string, key: "url" | "email" | "password" | "local" | "invite", placeholder: string, label: string, secret = false) => {
		const input = h("input", { type: secret ? "password" : "text", value: signing[key], placeholder, "data-keep": keep, "aria-label": label, autocomplete: secret ? "current-password" : "off", spellcheck: false });
		input.dataset.shown = signing[key];
		input.addEventListener("input", () => (signing[key] = input.value));
		return input;
	};
	const address = () => {
		const url = typed("cloud/url", "url", "https://cloud.example.com", "The cloud's address");
		const set = () => void cloudDo({ do: "set", url: signing.url.trim() }, signing.url.trim() ? "The cloud is set" : "No cloud is set").then((ok) => ok && ((signing.moving = false), (signing.url = ""), void cloudDo()));
		url.addEventListener("keydown", (e) => e.key === "Enter" && set());
		return h("div", { class: "fields" }, url, button("cloud/set", "Set", set, { class: "btn z-button z-primary" }), st.url ? button("cloud/keep", "Cancel", () => ((signing.moving = false), draw())) : null);
	};
	if (!st.url || signing.moving) {
		return [
			{
				label: st.url ? "Another cloud" : "No Zimmo Cloud is set",
				words: "zimmo cloud account register address sync share",
				node: h("div", { class: "block", id: "cloud-none" }, h("div", { class: "what" }, h("span", { class: "name" }, st.url ? "Another cloud" : "No Zimmo Cloud is set"), h("span", { class: "hint" }, st.url ? "This ZimmoOS signs out of the cloud it is on. Its files stay." : "ZimmoOS works alone. With a cloud, your account is registered there: your other machines, and the people you share with, then know it as one.")), address()),
			},
		];
	}
	const where = `${st.cloud?.name ?? "Zimmo Cloud"} at ${hostOf(st.url)}`;
	const move = row("Cloud", button("cloud/move", "Change", () => ((signing.moving = true), draw())), { hint: `${where}${st.cloud ? (st.cloud.reach ? ", in reach" : ", not in reach now") : ""}`, words: "cloud address change" });
	if (st.state === "registered" && st.user) {
		const name = h("input", { type: "text", value: st.install ?? "", maxLength: 60, "data-keep": "cloud/install", "aria-label": "This ZimmoOS's name", autocomplete: "off" });
		name.dataset.shown = st.install ?? "";
		name.addEventListener("keydown", (e) => e.key === "Enter" && name.blur());
		name.addEventListener("change", () => name.value.trim() && name.value.trim() !== st.install && void cloudDo({ do: "rename", name: name.value.trim() }, "This ZimmoOS is renamed"));
		return [
			{
				label: st.user.name,
				words: "zimmo cloud account registered handle email",
				node: h("div", { class: "line", id: "cloud-you" }, h("div", { class: "what" }, h("span", { class: "name" }, st.user.name), h("span", { class: "hint" }, `${st.user.handle}, registered with ${st.user.email}`)), button("cloud/page", "My account", () => void zimmo.host("cloud", { do: "page" }).catch(fail))),
			},
			row("This ZimmoOS is called", name, { hint: "Its name among your installs", words: "install name machine" }),
			...syncRows(st),
			move,
			row(
				"Sign out here",
				button(
					"cloud/out",
					signing.leaving ? "Sign out for good" : "Sign out",
					() => {
						if (!signing.leaving) return void ((signing.leaving = true), draw());
						signing.leaving = false;
						void cloudDo({ do: "signout" }, "This ZimmoOS is signed out of the cloud");
					},
					signing.leaving ? { class: "btn z-button z-danger" } : {},
				),
				{ hint: "Its key ends on the cloud. Your files stay here.", words: "sign out leave cloud" },
			),
		];
	}
	// not registered: why, and the way to make it so
	const headline = { none: "Not registered", waiting: "Not registered yet", mismatch: "This email has an account under another password", refused: "The cloud did not take the account", signedout: "Signed out of the cloud", registered: "" }[st.state];
	const says = {
		none: "Give your email and your password to register this account with the cloud.",
		waiting: `${st.message ?? "The cloud could not be reached."} ZimmoOS keeps trying, and tries when you log in. You can try now.`,
		mismatch: "Sign in with that account's password. This ZimmoOS then opens with it too, so that there is one password.",
		refused: st.message ?? "The cloud does not take new accounts.",
		signedout: `${st.message ?? ""} Sign in again with your account's password.`.trim(),
		registered: "",
	}[st.state];
	const email = st.email && st.state !== "none" ? null : typed("cloud/email", "email", "you@example.com", "Email");
	const password = typed("cloud/password", "password", st.state === "mismatch" || st.state === "signedout" ? "Your Zimmo Cloud password" : "Your password", "Password", true);
	const both = signing.both || st.state === "mismatch";
	const local = both ? typed("cloud/local", "local", "This ZimmoOS's password", "This ZimmoOS's password", true) : null;
	const invite = st.state === "refused" || st.cloud?.signup === "invite" ? typed("cloud/invite", "invite", "Invitation code", "Invitation code") : null;
	const go = () => {
		if (!signing.password) return say("Type your password");
		void cloudDo({ do: "signin", email: (st.email && st.state !== "none" ? st.email : signing.email).trim(), password: signing.password, local: both ? signing.local : undefined, invite: signing.invite.trim() || undefined }).then((ok) => {
			if (!ok) return;
			Object.assign(signing, { password: "", local: "", invite: "", both: false });
			if (standing?.state === "registered") say(both ? "Signed in. This ZimmoOS now opens with your Zimmo Cloud password" : "Your account is registered with the cloud");
			draw();
		});
	};
	for (const field of [email, password, local, invite]) field?.addEventListener("keydown", (e) => e.key === "Enter" && go());
	return [
		{
			label: headline,
			words: "zimmo cloud account register sign in password",
			node: h("div", { class: "block", id: "cloud-sign" }, h("div", { class: "what" }, h("span", { class: "name" }, headline), h("span", { class: "hint" }, says)), h("div", { class: "fields" }, email, password, local, invite, button("cloud/go", st.state === "none" || st.state === "waiting" || st.state === "refused" ? "Register" : "Sign in", go, { class: "btn z-button z-primary" }))),
		},
		move,
	];
}

// ── keys ─────────────────────────────────────────────────────────────────────
// The person's keys to other services, kept by the Core in a store of its own. This page adds,
// replaces and removes them, and is never told a value back: a key's field is empty again once it
// is given.

interface KeyApp {
	id: string;
	name: string;
	said?: string | null;
	used?: number | null;
}
interface Key {
	name: string;
	label: string;
	hosts: string[];
	attach: { header?: string; prefix?: string; query?: string };
	changed: number;
	apps: KeyApp[];
}
interface Keys {
	there: boolean;
	open: boolean;
	keep: boolean;
	keys: Key[];
	known: { name: string; label: string; hosts: string[]; attach: { header: string; prefix: string } }[];
}
let store: Keys | null = null;
/** What is typed into the form for a new key, kept through a redraw. */
const adding = { service: "gemini", value: "", name: "", hosts: "", how: "header", carrier: "authorization", prefix: "Bearer " };
/** The key whose value is being replaced, and the one whose removal waits for a second press. */
let replacing: string | null = null;
let removing: string | null = null;

async function keysDo(body?: Record<string, unknown>, words?: string): Promise<boolean> {
	try {
		store = await zimmo.host<Keys>("keys", body);
		if (words) say(words);
		draw();
		return true;
	} catch (err) {
		fail(err);
		draw();
		return false;
	}
}

// How each known service's keys begin. A value that does not is most often the key's id, a voice id
// or a project id copied from the service's page instead of the secret: said before it is kept, and
// kept anyway at a second press (a service may change how its keys look).
const LOOKS: Record<string, { start: string; where: string }> = {
	cartesia: { start: "sk_car_", where: "play.cartesia.ai/keys" },
	anthropic: { start: "sk-ant-", where: "console.anthropic.com" },
	openai: { start: "sk-", where: "platform.openai.com/api-keys" },
	gemini: { start: "AIza", where: "aistudio.google.com/apikey" },
};
let doubted = "";
/** Whether to keep `value` as the key `name` now: no, the first time it does not look like one. */
function looksRight(name: string, label: string, value: string): boolean {
	const looks = LOOKS[name];
	if (!looks || value.startsWith(looks.start) || doubted === `${name}:${value}`) return true;
	doubted = `${name}:${value}`;
	say(`That does not look like a ${label} key: they start with ${looks.start}. It may be the key's id rather than the key itself, which you copy from ${looks.where}. Press again to keep it anyway.`);
	return false;
}

/** A block's head: its name and hint, and what is done to it on the right. */
const head = (name: Node | string, hint: string | null, ...actions: (Node | null)[]) =>
	h("div", { class: "head" }, h("div", { class: "what" }, h("span", { class: "name" }, name), hint ? h("span", { class: "hint" }, hint) : null), actions.some(Boolean) ? h("div", { class: "actions" }, ...actions) : null);

const sentAs = (k: Key) => (k.attach.query ? `in the address, as ${k.attach.query}` : `in the header ${k.attach.header}`);

function keyBlock(k: Key, open: boolean): HTMLElement {
	const asked = k.apps.filter((a) => !a.said);
	const said = k.apps.filter((a) => a.said);
	const value = h("input", { type: "password", placeholder: "The new key", "data-keep": `key/${k.name}/value`, "aria-label": `A new value for ${k.label}`, autocomplete: "off", spellcheck: false });
	const give = () => value.value.trim() && looksRight(k.name, k.label, value.value.trim()) && void keysDo({ do: "set", name: k.name, value: value.value.trim() }, `${k.label} is replaced`).then((ok) => ok && ((replacing = null), draw()));
	value.addEventListener("keydown", (e) => e.key === "Enter" && give());
	return h(
		"div",
		{ class: "block key", "data-key": k.name },
		head(
			h("span", {}, k.label, " ", h("code", {}, k.name)),
			`Sent only to ${k.hosts.join(", ")}, ${sentAs(k)}. ${asked.length ? `Used by ${asked.map((a) => a.name).join(", ")}.` : k.apps.length ? "" : "No app asks for it yet."} Changed ${when(k.changed)}.`.replace("  ", " "),
			replacing === k.name ? null : button(`key/${k.name}/replace`, "Replace", () => ((replacing = k.name), (removing = null), draw(), document.querySelector<HTMLInputElement>(`[data-keep="key/${k.name}/value"]`)?.focus()), { disabled: !open }),
			replacing === k.name
				? null
				: button(
						`key/${k.name}/remove`,
						removing === k.name ? "Remove for good" : "Remove",
						() => {
							if (removing !== k.name) return void ((removing = k.name), draw());
							removing = null;
							void keysDo({ do: "remove", name: k.name }, `${k.label} is removed`);
						},
						removing === k.name ? { class: "btn z-button z-danger" } : {},
					),
		),
		said.length
			? h(
					"ul",
					{ class: "lately" },
					...said.map((a) =>
						h(
							"li",
							{},
							h("span", { class: "did" }, h("strong", {}, a.name), a.said === "allow" ? " may use it. You allowed it." : " may not use it. You blocked it."),
							button(`key/${k.name}/say/${a.id}`, a.said === "allow" ? "Block" : "Allow", () => void keysDo({ do: "say", name: k.name, app: a.id, said: a.said === "allow" ? "block" : "allow" })),
						),
					),
				)
			: null,
		replacing === k.name ? h("div", { class: "fields" }, value, button(`key/${k.name}/give`, "Replace", give, { class: "btn z-button z-primary" }), button(`key/${k.name}/not`, "Cancel", () => ((replacing = null), draw()))) : null,
	);
}

function keys(): Row[] {
	if (!store) return [{ label: "Keys", node: h("p", { class: "note" }, "Reading your keys.") }];
	const rows: Row[] = [];
	if (!store.open) {
		const password = h("input", { type: "password", placeholder: "Your password", "data-keep": "keys/password", "aria-label": "Your password", autocomplete: "current-password" });
		const go = () => void keysDo({ do: "open", password: password.value }, "Your keys are open");
		password.addEventListener("keydown", (e) => e.key === "Enter" && go());
		rows.push({ label: "Your keys are closed", words: "keys closed open password locked", node: h("div", { class: "block" }, h("div", { class: "what" }, h("span", { class: "name" }, "Your keys are closed"), h("span", { class: "hint" }, "They open when you log in. ZimmoOS has restarted since, so they wait for your password. Until then no app can use one.")), h("div", { class: "fields" }, password, button("keys/open", "Open", go, { class: "btn z-button z-primary" }))) });
	}
	for (const k of store.keys) rows.push({ label: k.label, words: `key secret ${k.name} ${k.hosts.join(" ")}`, node: keyBlock(k, store.open) });

	// a new key: a service ZimmoOS knows how to send a key to, or another, spelled out
	const free = store.known.filter((k) => !store!.keys.some((have) => have.name === k.name));
	if (adding.service !== "other" && !free.some((k) => k.name === adding.service)) adding.service = free[0]?.name ?? "other";
	const other = adding.service === "other";
	const text = (keep: string, field: keyof typeof adding, placeholder: string, label: string) => {
		const input = h("input", { type: "text", value: adding[field], placeholder, "data-keep": keep, "aria-label": label, autocomplete: "off", spellcheck: false });
		input.dataset.shown = adding[field];
		input.addEventListener("input", () => (adding[field] = input.value));
		return input;
	};
	const value = h("input", { type: "password", value: adding.value, placeholder: "The key", "data-keep": "keys/new/value", "aria-label": "The key", autocomplete: "off", spellcheck: false });
	value.dataset.shown = adding.value;
	value.addEventListener("input", () => (adding.value = value.value));
	const add = async () => {
		if (!adding.value.trim()) return say("Paste the key first");
		const body: Record<string, unknown> = other
			? { do: "set", name: adding.name.trim().toLowerCase(), value: adding.value.trim(), hosts: adding.hosts.split(/[\s,]+/).filter(Boolean), attach: adding.how === "query" ? { query: adding.carrier.trim() } : { header: adding.carrier.trim(), prefix: adding.prefix } }
			: { do: "set", name: adding.service, value: adding.value.trim() };
		const label = other ? adding.name.trim() : (free.find((k) => k.name === adding.service)?.label ?? adding.service);
		if (!other && !looksRight(adding.service, label, adding.value.trim())) return;
		if (await keysDo(body, `${label} is kept`)) {
			Object.assign(adding, { value: "", name: "", hosts: "" });
			draw();
		}
	};
	value.addEventListener("keydown", (e) => e.key === "Enter" && void add());
	const service = choose("keys/new/service", "Service", [...free.map((k) => [k.name, k.label] as [string, string]), ["other", "Another service"]], adding.service, (v) => ((adding.service = v), draw()));
	const how = choose("keys/new/how", "How the key is sent", [["header", "In a header"], ["query", "In the address"]], adding.how, (v) => ((adding.how = v), (adding.carrier = v === "query" ? "key" : "authorization"), draw()));
	const known = free.find((k) => k.name === adding.service);
	rows.push({
		label: "Add a key",
		words: "add key secret gemini openai api token",
		node: h(
			"div",
			{ class: "block", id: "new-key" },
			h("div", { class: "what" }, h("span", { class: "name" }, "Add a key"), h("span", { class: "hint" }, other ? "Say where the key may be sent and how. It will go nowhere else." : known ? `Sent only to ${known.hosts.join(", ")}.` : "")),
			h(
				"div",
				{ class: "fields" },
				service,
				...(other ? [text("keys/new/name", "name", "A name for it, such as weather", "A name for the key"), text("keys/new/hosts", "hosts", "Hosts it may go to: api.example.com", "Hosts the key may go to"), how, text("keys/new/carrier", "carrier", adding.how === "query" ? "Its name in the address" : "The header", adding.how === "query" ? "The key's name in the address" : "The header the key goes in"), ...(adding.how === "query" ? [] : [text("keys/new/prefix", "prefix", "Written before it, such as Bearer", "What is written before the key")])] : []),
				value,
				button("keys/new/add", "Add", () => void add(), { class: "btn z-button z-primary", disabled: !store.open }),
			),
		),
	});
	rows.push(
		row("Keep keys open after a restart", toggle("keys/keep", "Keep keys open after a restart", store.keep, (on) => void keysDo({ do: "keep", on }, on ? "This machine keeps your keys open" : "Your keys close when ZimmoOS restarts")), {
			hint: "On this machine only. What opens them is then kept in a file here, so whoever can read this machine's disk as you could use your keys.",
			words: "keys keep open restart password",
		}),
	);
	rows.push({ label: "About keys", words: "keys secret safe read", node: h("p", { class: "note" }, "ZimmoOS adds a key to a request for the apps listed with it, and only to the hosts it is tied to. Nothing reads a key back: not an app, not an agent, not this page.") });
	return rows;
}

function about(): Row[] {
	const apps = sys.apps ?? [];
	return [
		{ label: "About", words: "version zimmoos about", node: h("div", { class: "about" }, h("div", { class: "logo", "aria-hidden": "true" }), h("div", {}, h("strong", {}, "ZimmoOS"), h("span", {}, "A desktop where you and your agents work in the same files."), h("span", { class: "hint" }, "One Core owns every change, so everything can be seen, stopped and undone."))) },
		row("Your home folder", h("code", {}, zimmo.init?.home ?? ""), { words: "home folder path" }),
		row("Installed apps", h("span", {}, apps.length ? `${apps.length}, ${apps.filter((a) => !a.builtIn).length} of them from elsewhere` : "")),
		row("Agents", h("span", {}, sys.agents ? sys.agents.map((a) => a.name).join(", ") || "None yet" : "")),
		row("These settings", h("code", {}, tilde(zimmo.init?.file ?? "")), { hint: "A file like any other: it has a history, and an agent you allow can change it." }),
	];
}

const SECTIONS: { id: string; label: string; icon: string; rows: () => Row[] }[] = [
	{ id: "wallpaper", label: "Wallpaper", icon: "image", rows: wallpaper },
	{ id: "appearance", label: "Appearance", icon: "palette", rows: appearance },
	{ id: "dock", label: "Dock", icon: "panel-bottom", rows: dock },
	{ id: "menubar", label: "Menu bar", icon: "panel-top", rows: menubar },
	{ id: "desktop", label: "Desktop", icon: "monitor", rows: desktop },
	{ id: "composer", label: "Composer", icon: "message-square", rows: composer },
	{ id: "notifications", label: "Notifications", icon: "bell", rows: notifications },
	{ id: "lock", label: "Lock screen", icon: "lock", rows: lock },
	{ id: "defaults", label: "Default apps", icon: "app-window", rows: defaults },
	{ id: "agents", label: "Agents", icon: "wand-sparkles", rows: agents },
	{ id: "cloud", label: "Zimmo Cloud", icon: "cloud", rows: cloud },
	{ id: "keys", label: "Keys", icon: "key-round", rows: keys },
	{ id: "you", label: "You", icon: "user", rows: you },
	{ id: "about", label: "About", icon: "info", rows: about },
];

// ── the page ─────────────────────────────────────────────────────────────────

let section = "wallpaper";
let query = "";

/**
 * Draws the page again from the state. The control in use keeps the keyboard through it, and a
 * field keeps words typed into it and not yet given, with the caret where it was.
 */
function draw() {
	const pane = $("pane");
	const active = document.activeElement as HTMLInputElement | null;
	const keep = active?.dataset?.keep;
	const field = !!keep && active!.tagName === "INPUT" && ["text", "password"].includes(active!.type);
	const typed = field && active!.value !== (active!.dataset.shown ?? "") ? active!.value : null;
	// what the person has selected in a field is kept too, typed in or not: a change arriving from
	// elsewhere must not turn "replace these words" into "add to them"
	const caret = field && (typed !== null || active!.value === (active!.dataset.shown ?? "")) ? [active!.selectionStart, active!.selectionEnd] : null;
	const top = pane.scrollTop;

	const q = query.trim().toLowerCase();
	const side = $("side").querySelector(".sections")!;
	side.replaceChildren(...SECTIONS.map((s) => h("button", { type: "button", class: "section", "data-keep": `section/${s.id}`, "aria-current": !q && s.id === section ? "page" : undefined, onclick: () => open(s.id) }, icon(s.icon, 15, 1.9), h("span", {}, s.label))));

	if (q) {
		const found = SECTIONS.map((s) => ({ s, rows: s.rows().filter((r) => `${s.label} ${r.label} ${r.words ?? ""}`.toLowerCase().includes(q)) })).filter((f) => f.rows.length);
		pane.replaceChildren(h("h1", {}, `Settings that match “${query.trim()}”`), ...(found.length ? found.flatMap((f) => [h("h2", {}, f.s.label), h("section", { class: "box" }, ...f.rows.map((r) => r.node))]) : [h("p", { class: "note" }, "Nothing matches. Try another word.")]));
	} else {
		const s = SECTIONS.find((x) => x.id === section) ?? SECTIONS[0]!;
		pane.replaceChildren(h("h1", {}, s.label), h("section", { class: "box" }, ...s.rows().map((r) => r.node)));
	}
	pane.scrollTop = top;

	const again = keep ? document.querySelector<HTMLInputElement>(`[data-keep="${CSS.escape(keep)}"]`) : null;
	if (!again) return;
	if (typed !== null) again.value = typed;
	again.focus({ preventScroll: true });
	// (the same words are still there, or the person's own: the selection means what it meant)
	if (caret && again.tagName === "INPUT" && (typed !== null || again.value === active!.value)) again.setSelectionRange(caret[0] ?? null, caret[1] ?? null);
}

function open(id: string) {
	section = id;
	query = "";
	($("find") as HTMLInputElement).value = "";
	$("pane").scrollTop = 0;
	draw();
	if (id === "agents") void readHistory();
	if (id === "keys") void keysDo();
	if (id === "cloud") void cloudDo();
	if (["wallpaper", "dock", "defaults", "you", "about", "desktop"].includes(id)) void readSystem();
}

zimmo.ready.then((init) => {
	zimmo.expose({ schema: true, describe: (s: Shell) => `Settings: ${s.theme?.mode ?? "light"} look, wallpaper ${(s.wallpaper?.image ?? "").split("/").pop()}`.slice(0, 80) });
	const find = $("find") as HTMLInputElement;
	find.addEventListener("input", () => {
		query = find.value;
		draw();
	});
	find.addEventListener("keydown", (e) => {
		if (e.key !== "Escape") return;
		find.value = query = "";
		draw();
	});
	addEventListener("keydown", (e) => {
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
			e.preventDefault();
			find.focus();
		}
	});
	draw();
	zimmo.onChange((_ops, info) => {
		draw();
		if (!info.own && section === "agents") void readHistory();
	});
	void readSystem();
	void readPictures();
	void readHistory();
	void keysDo();
	void cloudDo();
	// a picture just saved to Pictures can be chosen at once
	addEventListener("message", (e) => e.source === parent && e.data?.zimmo && e.data.type === "files" && String(e.data.path ?? "").startsWith(`${init.home}/Pictures/`) && void readPictures());
	if (innerWidth < 520) document.body.classList.add("narrow");
});
