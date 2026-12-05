// src/host.ts
var call = (method, args) => zimmo.host(method, args);
var host = {
	list: (path) => call("list", { path }),
	meta: (path) => call("meta", { path }),
	peek: (path) => call("peek", { path }),
	picture: (path, max) => call("picture", {
		path,
		max
	}),
	versions: (path) => call("versions", { path }),
	search: (query, within) => call("search", {
		query,
		in: within
	}),
	download: (path) => call("download", { path }),
	open: (path) => call("open", { path }),
	mkdir: (path) => call("mkdir", { path }),
	create: (path) => call("create", { path }),
	rename: (path, name) => call("rename", {
		path,
		name
	}),
	move: (from, to) => call("move", {
		from,
		to
	}),
	copy: (from, to) => call("copy", {
		from,
		to
	}),
	trash: (path) => call("trash", { path }),
	putBack: (path) => call("putBack", { path }),
	bind: (path, app) => call("bind", {
		path,
		app
	}),
	revert: (path, version) => call("revert", {
		path,
		version
	}),
	import: (dir, name, blob, token) => call("import", {
		dir,
		name,
		blob,
		token
	}),
	/** Deleting for good: `path` in the Trash, or all of it. The shell runs it only on the person's own click. */
	purge: (path) => call("purge", path === void 0 ? {} : { path }),
	/** The kinds of file the installed apps make new ones of. */
	kinds: () => call("kinds", {})
};
var seq = 0;
var progress = /* @__PURE__ */ new Map();
if (typeof window !== "undefined") window.addEventListener("message", (event) => {
	const m = event.data;
	if (event.source !== parent || !m?.zimmo || m.type !== "progress") return;
	progress.get(String(m.token))?.(Number(m.loaded) || 0, Number(m.total) || 0);
});
/** Brings one file from the computer into a folder, under a free name; `onProgress` hears how far along it is. */
async function upload(dir, file, onProgress) {
	const token = `up${++seq}`;
	progress.set(token, onProgress);
	try {
		return await host.import(dir, file.name, file, token);
	} finally {
		progress.delete(token);
	}
}
/** Hears the shell say that a file changed somewhere (any file: the page decides whether it shows it). */
function onFiles(fn) {
	window.addEventListener("message", (event) => {
		const m = event.data;
		if (event.source === parent && m?.zimmo && m.type === "files") fn(String(m.path ?? ""));
	});
}
// src/model/paths.ts
/** The folder a path lies in ("/" for a top one). */
var dirOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
/** The last step of a path: the file's or folder's own name. */
var baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);
/** A name's ending with its dot, in small letters (".md"), or "" when it has none. A leading dot is not an ending. */
var extOf = (name) => /[^.]\.([^./]+)$/.exec(name) ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
/** A name without its ending. */
var stemOf = (name) => extOf(name) ? name.slice(0, name.lastIndexOf(".")) : name;
/** A folder and a name, as one path. */
var join = (dir, name) => dir === "/" ? `/${name}` : `${dir}/${name}`;
/** Is `child` the same as `parent`, or somewhere inside it? */
var inside = (child, parent) => child === parent || child.startsWith(parent.endsWith("/") ? parent : parent + "/");
/** A path as the person reads it: the home written "~". */
var tilde = (home, p) => p === home ? "~" : inside(p, home) ? "~" + p.slice(home.length) : p;
/**
* A path the person typed, made whole: "~" and "~/…" are the home, a path with no "/" at its
* start is taken from the folder shown, doubled and trailing slashes go. Null for what cannot be
* a path here: nothing typed, a ".." step, a control character.
*/
function typedPath(home, here, typed) {
	const t = typed.trim();
	if (!t || t.length > 4096 || /[\u0000-\u001f\u007f]/.test(t)) return null;
	const steps = (t === "~" || t.startsWith("~/") ? home + t.slice(1) : t.startsWith("/") ? t : join(here, t)).split("/").filter(Boolean);
	if (steps.some((s) => s === "." || s === "..")) return null;
	return "/" + steps.join("/");
}
/** The folders on the way to `path`, each a way back. Inside the home they start at Home; elsewhere at "/". */
function crumbs(home, path) {
	const inHome = inside(path, home);
	const steps = (inHome ? path.slice(home.length) : path).split("/").filter(Boolean);
	const root = inHome ? home : "";
	return [{
		label: inHome ? "Home" : "/",
		path: inHome ? home : "/"
	}, ...steps.map((label, i) => ({
		label,
		path: `${root}/${steps.slice(0, i + 1).join("/")}`
	}))];
}
/** The name a folder goes by where its name is shown alone. */
var titleOf = (home, path) => path === home ? "Home" : path === "/" ? "/" : baseOf(path);
/** The sidebar's places: the home and its standing folders. */
var places = (home) => [
	{
		label: "Home",
		path: home,
		icon: "folder"
	},
	{
		label: "Desktop",
		path: `${home}/Desktop`,
		icon: "monitor"
	},
	{
		label: "Documents",
		path: `${home}/Documents`,
		icon: "file-text"
	},
	{
		label: "Pictures",
		path: `${home}/Pictures`,
		icon: "image"
	},
	{
		label: "Agents",
		path: `${home}/Agents`,
		icon: "wand-sparkles"
	},
	{
		label: "Apps",
		path: `${home}/Apps`,
		icon: "app-window"
	},
	{
		label: "Drafts",
		path: `${home}/Drafts`,
		icon: "pencil"
	},
	{
		label: "Shared with me",
		path: `${home}/Shared with me`,
		icon: "users"
	},
	{
		label: "Trash",
		path: `${home}/Trash`,
		icon: "trash-2"
	}
];
/** The home and its standing folders stay where they are: they are not renamed, moved or deleted. */
var STANDING = [
	"Desktop",
	"Documents",
	"Pictures",
	"Agents",
	"Apps",
	"Drafts",
	"Trash",
	"Settings",
	"Shared with me"
];
var isStanding = (home, p) => p === home || STANDING.some((name) => p === `${home}/${name}`);
/** The Trash, and whether a path lies in it. */
var trashOf = (home) => `${home}/Trash`;
var inTrash = (home, p) => p !== trashOf(home) && inside(p, trashOf(home));
/**
* May the person change things at this path from Folders? Not under /System, not in Settings
* (changed in Settings), and only inside the home. The shell refuses the same; this only keeps
* commands that cannot work from being offered.
*/
var writable = (home, p) => inside(p, home) && !inside(p, `${home}/Settings`);
// src/model/kinds.ts
var KINDS = {
	".sticker": "Sticker",
	".jui": "Page",
	".md": "Note",
	".txt": "Text",
	".png": "Picture",
	".jpg": "Picture",
	".jpeg": "Picture",
	".gif": "Picture",
	".webp": "Picture",
	".svg": "Picture",
	".html": "Web page",
	".pen": "Canvas",
	".shell": "Settings",
	".folder": "Folder view",
	".json": "JSON",
	".pdf": "PDF",
	".csv": "Table"
};
var ICONS$1 = {
	".sticker": "sticky-note",
	".jui": "list-checks",
	".md": "file-text",
	".txt": "file-text",
	".png": "image",
	".jpg": "image",
	".jpeg": "image",
	".gif": "image",
	".webp": "image",
	".svg": "image",
	".html": "globe",
	".pen": "pencil",
	".shell": "settings"
};
/** Endings that are not shown after a name: the kind column says them. */
var QUIET = /* @__PURE__ */ new Set([
	".sticker",
	".jui",
	".md",
	".txt",
	".pen",
	".html",
	".folder",
	".trip",
	".glance",
	".shell",
	".app"
]);
/** The word for an item's kind. `made` names the kinds installed apps make (".trip" is a "Trip Planner" file). */
function kindOf(item, made = []) {
	if (item.kind === "folder") return "Folder";
	if (item.kind === "app") return "App";
	const ext = extOf(item.name);
	const known = KINDS[ext];
	if (known) return known;
	const maker = made.find((c) => c.ext === ext);
	if (maker) return maker.name;
	if (item.app) return "Document";
	return ext.length > 1 ? `${ext.slice(1)} file` : "File";
}
/** The name of the icon an item is drawn with (one of the system's own, @lib/icons.js). */
function iconOf(item) {
	if (item.kind === "folder") return "folder";
	if (item.kind === "app") return "app-window";
	return ICONS$1[extOf(item.name)] ?? "file";
}
/** Is this a picture a small copy can be drawn of? */
var isPicture = (item) => item.kind === "file" && ((item.type ?? "").startsWith("image/") || [
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".svg"
].includes(extOf(item.name)));
/** The name as it is shown in a list: without an ending the kind already says. */
var shownName = (name) => QUIET.has(extOf(name)) ? stemOf(name) : name;
/** A size in words: "0 bytes", "812 bytes", "4 KB", "1.2 MB". Nothing for a folder. */
function sizeWords(bytes) {
	if (bytes === null || bytes === void 0 || !Number.isFinite(bytes)) return "";
	if (bytes < 1e3) return `${bytes} byte${bytes === 1 ? "" : "s"}`;
	const units = [
		"KB",
		"MB",
		"GB",
		"TB"
	];
	let n = bytes / 1e3;
	let u = 0;
	while (n >= 1e3 && u < units.length - 1) {
		n /= 1e3;
		u++;
	}
	return `${n >= 100 || Number.isInteger(Math.round(n * 10) / 10) ? Math.round(n) : (Math.round(n * 10) / 10).toFixed(1)} ${units[u]}`;
}
/** When something was changed, as it is said in a list: "just now", "5 min ago", "3 h ago", "2 Dec". */
function ago(ms, now = Date.now()) {
	const d = (now - ms) / 1e3;
	if (d < 60) return "just now";
	if (d < 3600) return `${Math.floor(d / 60)} min ago`;
	if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
	const date = new Date(ms);
	const sameYear = date.getFullYear() === new Date(now).getFullYear();
	return date.toLocaleDateString("en-GB", sameYear ? {
		day: "numeric",
		month: "short"
	} : {
		day: "numeric",
		month: "short",
		year: "numeric"
	});
}
/** A date in full, for Get info: "2 December 2026 at 04:03". */
function fullDate(ms) {
	const d = new Date(ms);
	return `${d.toLocaleDateString("en-GB", {
		day: "numeric",
		month: "long",
		year: "numeric"
	})} at ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
/** Which part of time a change falls in, for grouping: Today, Yesterday, This week, This month, Earlier. */
function period(ms, now = Date.now()) {
	const start = new Date(now);
	start.setHours(0, 0, 0, 0);
	const day = 864e5;
	if (ms >= start.getTime()) return "Today";
	if (ms >= start.getTime() - day) return "Yesterday";
	if (ms >= start.getTime() - 6 * day) return "This week";
	if (ms >= start.getTime() - 29 * day) return "This month";
	return "Earlier";
}
var PERIODS = [
	"Today",
	"Yesterday",
	"This week",
	"This month",
	"Earlier"
];
/** "1 item", "3 items". */
var count = (n, one = "item", many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// src/model/names.ts
/** Why a name cannot be used, in plain words; null when it can. The shell holds the same rules. */
function nameProblem(name) {
	if (!name.trim()) return "A name is needed";
	if (name.length > 200) return "That name is too long";
	if (/[\/\\]/.test(name)) return "A name cannot hold a slash";
	if (/[\u0000-\u001f\u007f]/.test(name)) return "A name cannot hold control characters";
	if (name.startsWith(".")) return "A name cannot start with a dot";
	return null;
}
var lower = (names) => new Set([...names].map((n) => n.toLowerCase()));
/** A name not yet used among `taken`: "Note.md", then "Note 2.md", "Note 3.md". Names differ by more than their capitals. */
function freeName(taken, name) {
	const used = lower(taken);
	const ext = extOf(name);
	const stem = stemOf(name);
	let candidate = name;
	for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} ${n}${name.slice(stem.length, stem.length + ext.length)}`;
	return candidate;
}
/** The name of a duplicate: "Note copy.md", then "Note copy 2.md". A copy of a copy does not grow a second "copy". */
function copyName(taken, name) {
	const ext = name.slice(stemOf(name).length);
	return freeName(taken, `${stemOf(name).replace(/ copy( \d+)?$/, "")} copy${ext}`);
}
/**
* What a rename field starts with selected: the name without its ending, so that typing replaces
* the name and keeps the kind. A folder's whole name is selected.
*/
function renameRange(name, folder) {
	return [0, folder ? name.length : stemOf(name).length];
}
// src/model/sort.ts
var names$1 = new Intl.Collator(void 0, {
	numeric: true,
	sensitivity: "base"
});
/** Who is named beside an item: who changed it last, else who made it. */
var byOf = (item) => item.changedBy ?? item.madeBy;
/** Made by agents: what an agent made or last changed (spec §5). */
var fromAgent = (item, actor) => [item.madeBy, item.changedBy].some((id) => !!id && actor(id).kind === "agent");
/** Folders first, as the Core lists them, except when sorting by when things changed or by size. */
function compare(a, b, o) {
	const by = o.sort.by;
	const flip = o.sort.dir === "desc" ? -1 : 1;
	const folders = Number(b.kind !== "file") - Number(a.kind !== "file");
	const byName = names$1.compare(shownName(a.name), shownName(b.name)) || names$1.compare(a.name, b.name);
	if (by === "changed") return flip * (a.changed - b.changed) || byName;
	if (by === "size") return folders || flip * ((a.size ?? 0) - (b.size ?? 0)) || byName;
	if (by === "kind") return flip * names$1.compare(kindOf(a, o.made), kindOf(b, o.made)) || byName;
	if (by === "madeBy") {
		const [x, y] = [byOf(a), byOf(b)];
		if (!x || !y) return Number(!x) - Number(!y) || byName;
		return flip * names$1.compare(o.actor(x).name, o.actor(y).name) || byName;
	}
	return folders || flip * byName;
}
function sorted(items, o) {
	return [...o.filter === "agents" ? items.filter((i) => fromAgent(i, o.actor)) : items].sort((a, b) => compare(a, b, o));
}
function labelOf(item, o) {
	if (o.group === "kind") return kindOf(item, o.made);
	if (o.group === "changed") return period(item.changed, o.now);
	if (o.group === "madeBy") {
		const by = byOf(item);
		return by ? o.actor(by).name : "Nobody named";
	}
	return "";
}
/** The items in order, cut into groups. Groups come in their own order (kinds by name, time from today back), items inside by the sort. */
function arranged(items, o) {
	const all = sorted(items, o);
	if (o.group === "none") return [{
		label: "",
		items: all
	}];
	const groups = /* @__PURE__ */ new Map();
	for (const item of all) {
		const label = labelOf(item, o);
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label).push(item);
	}
	const order = (a, b) => {
		if (o.group === "changed") return PERIODS.indexOf(a) - PERIODS.indexOf(b);
		if (o.group === "kind" && a === "Folder" !== (b === "Folder")) return a === "Folder" ? -1 : 1;
		if (a === "Nobody named" || b === "Nobody named") return Number(a === "Nobody named") - Number(b === "Nobody named");
		return names$1.compare(a, b);
	};
	return [...groups.entries()].sort(([a], [b]) => order(a, b)).map(([label, list]) => ({
		label,
		items: list
	}));
}
/** The rows as one run, in the order they are shown: what the keyboard walks. */
var flat = (groups) => groups.flatMap((g) => g.items);
/**
* Typing letters jumps to a name: the first shown name that starts with what was typed, looking
* from the row after the current one when a single letter is pressed again (so "d d d" walks the
* names with d). Answers the index, or -1.
*/
function typeAhead(shown, typed, from) {
	const t = typed.toLowerCase();
	if (!t || !shown.length) return -1;
	const repeat = t.length > 1 && [...t].every((c) => c === t[0]);
	const needle = repeat ? t[0] : t;
	const start = repeat || t.length === 1 ? from + 1 : Math.max(0, from);
	for (let i = 0; i < shown.length; i++) {
		const at = (start + i) % shown.length;
		if (shown[at].toLowerCase().startsWith(needle)) return at;
	}
	return -1;
}
// src/model/selection.ts
var NONE = {
	paths: [],
	anchor: null,
	lead: null
};
/** A selection from the paths alone (as the state holds it): the last is the lead, the first the anchor. */
var selOf = (paths) => ({
	paths,
	anchor: paths[0] ?? null,
	lead: paths.at(-1) ?? null
});
/** The rows from one path to another, both included, in shown order. */
function range(order, from, to) {
	const a = order.indexOf(from);
	const b = order.indexOf(to);
	if (a < 0 || b < 0) return b >= 0 ? [to] : [];
	return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}
/** A press on a row. */
function click(sel, order, path, mods = {}) {
	if (mods.extend && sel.anchor && order.includes(sel.anchor)) {
		const run = range(order, sel.anchor, path);
		return {
			paths: inOrder(order, mods.toggle ? [.../* @__PURE__ */ new Set([...sel.paths, ...run])] : run),
			anchor: sel.anchor,
			lead: path
		};
	}
	if (mods.toggle) return {
		paths: inOrder(order, sel.paths.includes(path) ? sel.paths.filter((p) => p !== path) : [...sel.paths, path]),
		anchor: path,
		lead: path
	};
	return {
		paths: [path],
		anchor: path,
		lead: path
	};
}
/** A press on a row that is already selected, about to be dragged or opened: the selection stays as it is. */
var keepIfSelected = (sel, path) => sel.paths.includes(path) ? {
	...sel,
	lead: path
} : null;
/** The keyboard moves the lead by `step` rows (or to an end), selecting it; with shift the range from the anchor grows. */
function move(sel, order, to, extend = false) {
	if (!order.length) return NONE;
	const path = order[Math.max(0, Math.min(order.length - 1, to))];
	if (extend) {
		const anchor = sel.anchor && order.includes(sel.anchor) ? sel.anchor : sel.lead ?? path;
		return {
			paths: range(order, anchor, path),
			anchor,
			lead: path
		};
	}
	return {
		paths: [path],
		anchor: path,
		lead: path
	};
}
/** Where the lead is among the rows; -1 when nothing is. */
var leadIndex = (sel, order) => sel.lead ? order.indexOf(sel.lead) : -1;
var all = (order) => ({
	paths: [...order],
	anchor: order[0] ?? null,
	lead: order.at(-1) ?? null
});
/** After the folder was read again: what is gone is no longer selected; a path that moved keeps its selection under its new name. */
function kept(sel, order, renamed = /* @__PURE__ */ new Map()) {
	const now = (p) => p === null ? null : renamed.get(p) ?? p;
	const here = new Set(order);
	const paths = sel.paths.map((p) => now(p)).filter((p) => here.has(p));
	const keep = (p) => p !== null && here.has(now(p)) ? now(p) : null;
	return {
		paths: inOrder(order, paths),
		anchor: keep(sel.anchor) ?? paths[0] ?? null,
		lead: keep(sel.lead) ?? paths.at(-1) ?? null
	};
}
/** The selected paths in the order they are shown, each once. */
function inOrder(order, paths) {
	const want = new Set(paths);
	const shown = order.filter((p) => want.has(p));
	return shown.length === want.size ? shown : [...shown, ...[...want].filter((p) => !order.includes(p))];
}
/** The rectangle between the point a drag started at and where it is now. */
var boxOf = (x0, y0, x1, y1) => ({
	left: Math.min(x0, x1),
	top: Math.min(y0, y1),
	right: Math.max(x0, x1),
	bottom: Math.max(y0, y1)
});
var touches = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
/**
* The selection while a rectangle is dragged: every row it touches, in shown order. With ⌘ or
* shift held it works on top of what was selected when the drag began: rows it touches are
* turned round (selected ones off, others on), as in a file manager.
*/
function marquee(order, boxes, drag, before = [], additive = false) {
	const hit = order.filter((p) => {
		const b = boxes.get(p);
		return !!b && touches(drag, b);
	});
	if (!additive) return hit;
	const was = new Set(before);
	const turned = new Set(hit);
	return order.filter((p) => was.has(p) !== turned.has(p));
}
/** In a grid of tiles, the row a key lands on: left and right step by one, up and down by a row of `columns`. */
function gridStep(at, key, columns, count) {
	const cols = Math.max(1, columns);
	const next = key === "ArrowLeft" ? at - 1 : key === "ArrowRight" ? at + 1 : key === "ArrowUp" ? at - cols : at + cols;
	if (at < 0) return 0;
	if (next < 0 || next >= count) return key === "ArrowDown" && at + cols >= count && Math.floor(at / cols) < Math.floor((count - 1) / cols) ? count - 1 : at;
	return next;
}
// src/model/state.ts
var VIEWS = ["list", "icons"];
var SORTS$1 = [
	"name",
	"kind",
	"size",
	"changed",
	"madeBy"
];
var GROUPS$1 = [
	"none",
	"kind",
	"changed",
	"madeBy"
];
var strings = (v) => Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
function whole(raw) {
	const r = raw ?? { path: "/" };
	return {
		path: typeof r.path === "string" && r.path.startsWith("/") ? r.path : "/",
		view: VIEWS.includes(r.view) ? r.view : "list",
		sort: {
			by: SORTS$1.includes(r.sort?.by) ? r.sort.by : "name",
			dir: r.sort?.dir === "desc" ? "desc" : "asc"
		},
		group: GROUPS$1.includes(r.group) ? r.group : "none",
		filter: r.filter === "agents" ? "agents" : "all",
		query: typeof r.query === "string" ? r.query : "",
		everywhere: r.everywhere === true,
		selection: strings(r.selection),
		back: strings(r.back),
		forward: strings(r.forward)
	};
}
var set = (path, value) => ({
	op: "add",
	path,
	value
});
/** Going to another folder: the one shown goes on the way back, the way forward is cleared, nothing is selected, no search. */
function goOps(v, path) {
	if (path === v.path && !v.query) return [];
	return [
		{
			op: "replace",
			path: "/path",
			value: path
		},
		set("/back", path === v.path ? v.back : [...v.back, v.path].slice(-50)),
		set("/forward", path === v.path ? v.forward : []),
		set("/selection", []),
		set("/query", "")
	];
}
/** Back to the folder shown before; the one left is selected nowhere, and can be gone forward to. */
function backOps(v) {
	const to = v.back.at(-1);
	if (to === void 0) return [];
	return [
		{
			op: "replace",
			path: "/path",
			value: to
		},
		set("/back", v.back.slice(0, -1)),
		set("/forward", [...v.forward, v.path].slice(-50)),
		set("/selection", []),
		set("/query", "")
	];
}
function forwardOps(v) {
	const to = v.forward.at(-1);
	if (to === void 0) return [];
	return [
		{
			op: "replace",
			path: "/path",
			value: to
		},
		set("/back", [...v.back, v.path].slice(-50)),
		set("/forward", v.forward.slice(0, -1)),
		set("/selection", []),
		set("/query", "")
	];
}
/** To the enclosing folder, with the folder left selected in it. */
function upOps(v) {
	if (v.path === "/") return [];
	return goOps(v, dirOf(v.path)).map((op) => op.path === "/selection" ? set("/selection", [v.path]) : op);
}
/**
* Someone changed the folder shown without saying where they came from (the `go` action is plain
* operations the Core fills in, and cannot know the folder shown before). The page that sees it
* writes the way back. Two screens that see it write the same value, so it lands once.
*/
function historyAfter(before, after) {
	if (before.path === after.path) return [];
	const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
	if (!same(before.back, after.back) || !same(before.forward, after.forward)) return [];
	return [set("/back", [...before.back, before.path].slice(-50)), set("/forward", [])];
}
var viewOps = (view) => [set("/view", view)];
var groupOps = (group) => [set("/group", group)];
var filterOps = (filter) => [set("/filter", filter)];
var selectOps = (paths) => [set("/selection", paths.slice(0, 500))];
var searchOps = (query, everywhere) => [
	set("/query", query.slice(0, 200)),
	...everywhere === void 0 ? [] : [set("/everywhere", everywhere)],
	set("/selection", [])
];
/** Sorting by a column: the same column again turns the order round. */
function sortOps(v, by, dir) {
	return [set("/sort", {
		by,
		dir: dir ?? (v.sort.by === by ? v.sort.dir === "asc" ? "desc" : "asc" : by === "changed" || by === "size" ? "desc" : "asc")
	})];
}
/** One line under 80 characters that says what the window shows (spec §2.2 `describe`). */
function describe(raw, home) {
	const v = whole(raw);
	const parts = [`Folder ${v.path === home ? "~" : v.path.startsWith(home + "/") ? "~" + v.path.slice(home.length) : v.path}`];
	if (v.query) parts.push(`search "${v.query.slice(0, 20)}"`);
	if (v.filter === "agents") parts.push("made by agents");
	if (v.selection.length) parts.push(`${v.selection.length} selected`);
	return parts.join(", ").slice(0, 80);
}
// src/model/clipboard.ts
/** The type the paths travel under, in a clipboard and in a drag. */
var FILES_TYPE = "application/x-zimmo-files+json";
function encode(c) {
	return JSON.stringify({
		zimmo: "files",
		op: c.op,
		paths: c.paths
	});
}
/** Reads what was carried; null for anything that is not ours or not whole. Nothing in it is trusted: the shell checks every path. */
function decode(text) {
	if (!text) return null;
	try {
		const v = JSON.parse(text);
		if (v?.zimmo !== "files" || v.op !== "cut" && v.op !== "copy" || !Array.isArray(v.paths)) return null;
		const paths = v.paths.filter((p) => typeof p === "string" && p.startsWith("/") && p.length <= 4096).slice(0, 500);
		return paths.length ? {
			op: v.op,
			paths
		} : null;
	} catch {
		return null;
	}
}
/** The same as plain text: one path a line. */
var asText = (c) => c.paths.join("\n");
/**
* What putting the carried things into `dir` comes to, one step each. A thing moved into the
* folder it is already in is left out; a copy there gets a "copy" name; a name that is taken
* gets a number. A folder is never put into itself.
*   steps    what to do
*   refused  what cannot be done, with why
*/
function plan(c, dir, taken) {
	const used = new Set(taken);
	const steps = [];
	const refused = [];
	for (const from of c.paths) {
		const name = baseOf(from);
		if (inside(dir, from)) {
			refused.push({
				path: from,
				why: `${name} cannot be put into itself`
			});
			continue;
		}
		const same = dirOf(from) === dir;
		if (c.op === "cut" && same) continue;
		const free = same ? copyName(used, name) : freeName(used, name);
		used.add(free);
		steps.push({
			do: c.op === "cut" ? "move" : "copy",
			from,
			to: join(dir, free)
		});
	}
	return {
		steps,
		refused
	};
}
// ../../../system/lib/file-icons.js
/** The families: the endings in each, the colour of the drawing, a darker one for the word. */
var FAMILIES = {
	note: {
		ends: [".md", ".markdown"],
		color: "#f5a524",
		ink: "#b36b00"
	},
	text: {
		ends: [
			".txt",
			".text",
			".rtf",
			".log"
		],
		color: "#8a93a3",
		ink: "#667085"
	},
	pdf: {
		ends: [".pdf"],
		color: "#ec4b4b",
		ink: "#cf2f2f"
	},
	picture: {
		ends: [
			".png",
			".jpg",
			".jpeg",
			".gif",
			".webp",
			".svg",
			".heic",
			".avif",
			".bmp",
			".tiff"
		],
		color: "#a55eea",
		ink: "#8440c9"
	},
	web: {
		ends: [".html", ".htm"],
		color: "#2f8fff",
		ink: "#1a6fd6"
	},
	canvas: {
		ends: [".pen"],
		color: "#ff8a1f",
		ink: "#cc6200"
	},
	page: {
		ends: [".jui"],
		color: "#7c5cf5",
		ink: "#5f41d6"
	},
	sticker: {
		ends: [".sticker"],
		color: "#ffd84a",
		ink: "#a37800"
	},
	settings: {
		ends: [".shell", ".folder"],
		color: "#7d8696",
		ink: "#5d6676"
	},
	data: {
		ends: [
			".json",
			".yaml",
			".yml",
			".toml",
			".xml"
		],
		color: "#14a89a",
		ink: "#0d8478"
	},
	table: {
		ends: [
			".csv",
			".tsv",
			".xlsx",
			".xls",
			".numbers"
		],
		color: "#2fb457",
		ink: "#1f8d40"
	},
	code: {
		ends: [
			".js",
			".mjs",
			".ts",
			".tsx",
			".jsx",
			".py",
			".rs",
			".go",
			".c",
			".h",
			".cpp",
			".java",
			".swift",
			".sh",
			".css",
			".sql",
			".wasm"
		],
		color: "#5b6f95",
		ink: "#465a80"
	},
	archive: {
		ends: [
			".zip",
			".gz",
			".tar",
			".tgz",
			".7z",
			".rar"
		],
		color: "#9a8f80",
		ink: "#75695a"
	},
	audio: {
		ends: [
			".mp3",
			".wav",
			".m4a",
			".aac",
			".flac",
			".ogg"
		],
		color: "#ff4f79",
		ink: "#d92c58"
	},
	video: {
		ends: [
			".mp4",
			".mov",
			".webm",
			".mkv",
			".avi"
		],
		color: "#5b5ee6",
		ink: "#4346c4"
	}
};
var BY_END = new Map(Object.entries(FAMILIES).flatMap(([family, f]) => f.ends.map((end) => [end, family])));
var GREY = "#b8bfcb";
/** The ending of a name, lower case, with its dot: "" when it has none (".env" has none: it is all name). */
function endingOf(name) {
	const base = String(name ?? "").split("/").pop() ?? "";
	const dot = base.lastIndexOf(".");
	return dot > 0 && dot < base.length - 1 ? base.slice(dot).toLowerCase() : "";
}
/** The family a name's ending belongs to; "other" for an ending the system has no drawing for, "plain" for none. */
function fileKind(name) {
	const end = endingOf(name);
	return end ? BY_END.get(end) ?? "other" : "plain";
}
/** A colour for an ending nobody has heard of: always the same for the same letters. */
function colorOf(end) {
	let sum = 7;
	for (const ch of end) sum = (sum * 31 + ch.charCodeAt(0)) % 360;
	return {
		color: `hsl(${sum} 62% 52%)`,
		ink: `hsl(${sum} 62% 40%)`
	};
}
var line = (x, y, w, fill = GREY, h = 2.3) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${fill}"/>`;
var stroke = (d, c, w = 2.3) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
/** What is drawn on the sheet, in a box 24 by 24 about its own middle. */
var DRAWINGS = {
	note: (c) => line(-10, -9, 12, c, 3.2) + line(-10, -3, 20) + line(-10, 1.6, 20) + line(-10, 6.2, 13),
	text: () => line(-10, -8.5, 20) + line(-10, -3.9, 20) + line(-10, .7, 20) + line(-10, 5.3, 12),
	plain: () => line(-10, -8.5, 20) + line(-10, -3.9, 20) + line(-10, .7, 20) + line(-10, 5.3, 12),
	pdf: (c) => `<rect x="-10" y="-9.5" width="9" height="9.4" rx="1.8" fill="${c}"/>` + line(1.5, -8.6, 8.5) + line(1.5, -4, 8.5) + line(-10, 2.6, 20) + line(-10, 7.2, 14),
	picture: (c) => `<rect x="-10.5" y="-9" width="21" height="18" rx="3" fill="${c}" opacity="0.17"/><circle cx="-4.6" cy="-3.6" r="2.3" fill="${c}"/><path d="M-10.5 6.2 -3.4-1.2 1.2 3.2 4.8.2l5.7 5.4V6a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3z" fill="${c}"/>`,
	web: (c) => stroke("M-4.6-6-10 0l5.4 6M4.6-6 10 0 4.6 6M2-8.5-2 8.5", c),
	canvas: (c) => `<rect x="-10" y="-9.5" width="11.5" height="11.5" rx="2.4" fill="${c}" opacity="0.32"/><circle cx="4" cy="2.5" r="6.6" fill="${c}" opacity="0.62"/><path d="M-9 9.5-3-1 3 9.5z" fill="${c}" stroke="${c}" stroke-width="1.4" stroke-linejoin="round"/>`,
	page: (c) => `<rect x="-10" y="-9.6" width="5.6" height="5.6" rx="1.6" fill="${c}"/><path d="m-8.6-6.8 1.3 1.3 2.1-2.4" fill="none" stroke="#fff" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/>` + line(-1.8, -8, 11.8) + `<rect x="-9.3" y="-2.1" width="4.2" height="4.2" rx="1.2" fill="none" stroke="${c}" stroke-width="1.4"/>` + line(-1.8, -1.2, 11.8) + `<rect x="-9.3" y="4.7" width="4.2" height="4.2" rx="1.2" fill="none" stroke="${c}" stroke-width="1.4"/>` + line(-1.8, 5.6, 7.5),
	settings: (c) => stroke("M-10-5H10M-10 5H10", GREY, 2.3) + `<circle cx="4" cy="-5" r="3.2" fill="#fff" stroke="${c}" stroke-width="2.2"/><circle cx="-4" cy="5" r="3.2" fill="#fff" stroke="${c}" stroke-width="2.2"/>`,
	data: (c) => stroke("M-4.2-9c-2.6 0-3.3 1.1-3.3 3.2v2.4C-7.5-1.3-8.3 0-10 0c1.7 0 2.5 1.3 2.5 3.4v2.4C-7.5 7.9-6.8 9-4.2 9M4.2-9c2.6 0 3.3 1.1 3.3 3.2v2.4C7.5-1.3 8.3 0 10 0 8.3 0 7.5 1.3 7.5 3.4v2.4C7.5 7.9 6.8 9 4.2 9", c, 2.1) + `<circle cx="-2.2" cy="0" r="1.3" fill="${c}"/><circle cx="2.2" cy="0" r="1.3" fill="${c}"/>`,
	table: (c) => `<rect x="-10" y="-8.5" width="20" height="5.7" rx="2" fill="${c}" opacity="0.22"/><rect x="-10" y="-8.5" width="20" height="17" rx="2.6" fill="none" stroke="${c}" stroke-width="1.8"/>` + stroke("M-10-2.8H10M-10 2.8H10M-3.3-8.5V8.5", c, 1.8),
	code: (c) => stroke("M-9-6-2.6 0-9 6M1.5 6.5H9.5", c, 2.5),
	archive: (c) => `<rect x="-2.6" y="-10" width="2.6" height="2.6" fill="${c}"/><rect x="0" y="-7.4" width="2.6" height="2.6" fill="${c}"/><rect x="-2.6" y="-4.8" width="2.6" height="2.6" fill="${c}"/><rect x="0" y="-2.2" width="2.6" height="2.6" fill="${c}"/><rect x="-3.6" y="1.8" width="7.2" height="8" rx="1.8" fill="none" stroke="${c}" stroke-width="1.9"/>` + line(-1.4, 5.4, 2.8, c, 2),
	audio: (c) => stroke("M-3.8 6.2V-7.2L8.2-9.6V3.6", c, 2.2) + `<ellipse cx="-6.9" cy="6.3" rx="3.2" ry="2.6" fill="${c}"/><ellipse cx="5.1" cy="3.7" rx="3.2" ry="2.6" fill="${c}"/>`,
	video: (c) => `<rect x="-10.5" y="-8" width="21" height="16" rx="3.4" fill="${c}"/><path d="M-2.8-4v8l6.6-4z" fill="#fff" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/>`
};
var made = 0;
/** A sticker is not a sheet: it is the little square of yellow paper, one corner lifting. */
function stickerIcon(size, id) {
	return `<svg class="file-icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe77a"/><stop offset="1" stop-color="#ffd23d"/></linearGradient></defs><path d="M12 9h40a3 3 0 0 1 3 3v29L41 55H12a3 3 0 0 1-3-3V12a3 3 0 0 1 3-3z" fill="url(#${id})" stroke="#7a5a00" stroke-opacity="0.22" stroke-width="0.8"/><path d="M55 41H45a4 4 0 0 0-4 4v10z" fill="#f2b705"/>` + (size < 30 ? "" : line(17, 20, 22, "#a37800", 2.6).replace("/>", " opacity=\"0.55\"/>") + line(17, 27.5, 28, "#a37800", 2.6).replace("/>", " opacity=\"0.55\"/>") + line(17, 35, 15, "#a37800", 2.6).replace("/>", " opacity=\"0.55\"/>")) + "</svg>";
}
/**
* The icon of a file, as the markup of one <svg>. `name` is the file's name or path; `size` its
* width and height in px. The sheet stays white paper in the dark look, as a printed page does.
* (`id` names the sheet's shading inside the markup: each call has its own, so many can share a page.)
*/
function fileIcon(name, size = 64, id = `fi${++made}`) {
	const end = endingOf(name);
	const family = fileKind(name);
	if (family === "sticker") return stickerIcon(size, id);
	const { color, ink } = FAMILIES[family] ?? (end ? colorOf(end) : {
		color: GREY,
		ink: GREY
	});
	const small = size < 30;
	const word = /^[a-z0-9]{1,7}$/.test(end.slice(1)) ? end.slice(1) : "";
	const worded = !small && word.length > 0;
	let on = "";
	if (family === "other") {
		if (small || !worded) on = `<g transform="translate(32 ${small ? 37 : 36}) scale(${small ? 1.6 : 1.3})">${line(-10, -6, 20, color, 3.2)}${line(-10, 0, 20)}${line(-10, 4.6, 12)}</g>`;
		else {
			const size = word.length > 5 ? 7.6 : word.length > 4 ? 8.6 : 9.8;
			const w = Math.max(20, word.length * size * .62 + 9);
			on = `<g transform="translate(32 26) scale(1.15)">${line(-10, -5, 20)}${line(-10, -.4, 13)}</g><rect x="${32 - w / 2}" y="36.5" width="${w}" height="15.5" rx="4.6" fill="${color}"/><text x="32" y="47.8" text-anchor="middle" font-size="${size}" font-weight="700" fill="#fff" letter-spacing="0.2">${word}</text>`;
		}
	} else {
		const draw = DRAWINGS[family] ?? DRAWINGS.plain;
		on = `<g transform="translate(32 ${worded ? 31 : 37}) scale(${small ? 1.6 : worded ? 1.12 : 1.34})">${draw(color)}</g>`;
		if (worded) on += `<text x="32" y="55.2" text-anchor="middle" font-size="${word.length > 5 ? 7.4 : word.length > 4 ? 8.4 : 9.8}" font-weight="700" fill="${ink}" letter-spacing="0.2">${word}</text>`;
	}
	return `<svg class="file-icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" font-family="-apple-system, system-ui, 'Segoe UI', sans-serif"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#eff1f5"/></linearGradient></defs><path d="M15 3h25l14 14v39a5 5 0 0 1-5 5H15a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5z" fill="url(#${id})" stroke="#1b2a4a" stroke-opacity="${small ? .34 : .2}" stroke-width="${small ? 1.5 : .8}"/><path d="M40 3v10a4 4 0 0 0 4 4h10z" fill="#dde1e9"${small ? "" : " stroke=\"#1b2a4a\" stroke-opacity=\"0.12\" stroke-width=\"0.6\" stroke-linejoin=\"round\""}/>` + on + "</svg>";
}
/** A folder, as the markup of one <svg>: the thing itself, not the Folders app's icon. */
function folderIcon(size = 64, id = `fo${++made}`) {
	return `<svg class="file-icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6cbcff"/><stop offset="1" stop-color="#3f9df3"/></linearGradient></defs><path d="M6 17a5 5 0 0 1 5-5h12.4c1.6 0 3 .600 4 1.8l2.6 3c.600.8 1.6 1.2 2.6 1.2H53a5 5 0 0 1 5 5v5H6z" fill="#2f8fe6"/><rect x="6" y="21" width="52" height="33" rx="5.6" fill="url(#${id})"/><rect x="7.5" y="21.6" width="49" height="1.7" rx="0.85" fill="#fff" opacity="0.38"/></svg>`;
}
var urls = /* @__PURE__ */ new Map();
var asUrl = (markup) => `data:image/svg+xml,${encodeURIComponent(markup)}`;
/**
* The same icons as the address of a picture, for a background or an <img>. This is the form to
* use where the icon sits inside something that is read as words (a button named by its text):
* the word on the sheet is then part of the picture, not of the text.
*/
function fileIconUrl(name, size = 64) {
	const key = `${endingOf(name)}|${size}`;
	if (!urls.has(key)) urls.set(key, asUrl(fileIcon(name, size, "g")));
	return urls.get(key);
}
function folderIconUrl(size = 64) {
	const key = `/|${size}`;
	if (!urls.has(key)) urls.set(key, asUrl(folderIcon(size, "g")));
	return urls.get(key);
}
// ../../../system/lib/icons.js
var ICONS = {
	"wand-sparkles": "<path d=\"m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72\" /><path d=\"m14 7 3 3\" /><path d=\"M5 6v4\" /><path d=\"M19 14v4\" /><path d=\"M10 2v2\" /><path d=\"M7 8H3\" /><path d=\"M21 16h-4\" /><path d=\"M11 3H9\" />",
	"paperclip": "<path d=\"M13.234 20.252 21 12.3\" /><path d=\"m16 6-8.414 8.586a2 2 0 0 0 0 2.828 2 2 0 0 0 2.828 0l8.414-8.586a4 4 0 0 0 0-5.656 4 4 0 0 0-5.656 0l-8.415 8.585a6 6 0 1 0 8.486 8.486\" />",
	"mic": "<path d=\"M12 19v3\" /><path d=\"M19 10v2a7 7 0 0 1-14 0v-2\" /><rect x=\"9\" y=\"2\" width=\"6\" height=\"13\" rx=\"3\" />",
	"square": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" />",
	"shield": "<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\" />",
	"square-pen": "<path d=\"M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7\" /><path d=\"M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z\" />",
	"clipboard-list": "<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\" /><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\" /><path d=\"M12 11h4\" /><path d=\"M12 16h4\" /><path d=\"M8 11h.01\" /><path d=\"M8 16h.01\" />",
	"zap": "<path d=\"M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z\" />",
	"wrench": "<path d=\"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z\" />",
	"terminal": "<path d=\"M12 19h8\" /><path d=\"m4 17 6-6-6-6\" />",
	"chevron-up": "<path d=\"m18 15-6-6-6 6\" />",
	"corner-up-left": "<path d=\"M20 20v-7a4 4 0 0 0-4-4H4\" /><path d=\"M9 14 4 9l5-5\" />",
	"git-fork": "<circle cx=\"12\" cy=\"18\" r=\"3\" /><circle cx=\"6\" cy=\"6\" r=\"3\" /><circle cx=\"18\" cy=\"6\" r=\"3\" /><path d=\"M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9\" /><path d=\"M12 12v3\" />",
	"message-square-plus": "<path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\" /><path d=\"M12 7v6\" /><path d=\"M9 10h6\" />",
	"list-plus": "<path d=\"M11 12H3\" /><path d=\"M16 6H3\" /><path d=\"M16 18H3\" /><path d=\"M18 9v6\" /><path d=\"M21 12h-6\" />",
	"user-round": "<circle cx=\"12\" cy=\"8\" r=\"5\" /><path d=\"M20 21a8 8 0 0 0-16 0\" />",
	"plane": "<path d=\"M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z\" />",
	"bell": "<path d=\"M10.268 21a2 2 0 0 0 3.464 0\" /><path d=\"M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326\" />",
	"bell-off": "<path d=\"M10.268 21a2 2 0 0 0 3.464 0\" /><path d=\"M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742\" /><path d=\"m2 2 20 20\" /><path d=\"M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05\" />",
	"octagon-x": "<path d=\"m15 9-6 6\" /><path d=\"M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z\" /><path d=\"m9 9 6 6\" />",
	"wifi": "<path d=\"M12 20h.01\" /><path d=\"M2 8.82a15 15 0 0 1 20 0\" /><path d=\"M5 12.859a10 10 0 0 1 14 0\" /><path d=\"M8.5 16.429a5 5 0 0 1 7 0\" />",
	"battery-full": "<rect width=\"16\" height=\"10\" x=\"2\" y=\"7\" rx=\"2\" ry=\"2\" /><line x1=\"22\" x2=\"22\" y1=\"11\" y2=\"13\" /><line x1=\"6\" x2=\"6\" y1=\"11\" y2=\"13\" /><line x1=\"10\" x2=\"10\" y1=\"11\" y2=\"13\" /><line x1=\"14\" x2=\"14\" y1=\"11\" y2=\"13\" />",
	"search": "<circle cx=\"11\" cy=\"11\" r=\"8\" /><path d=\"m21 21-4.3-4.3\" />",
	"plus": "<path d=\"M5 12h14\" /><path d=\"M12 5v14\" />",
	"share": "<path d=\"M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8\" /><polyline points=\"16 6 12 2 8 6\" /><line x1=\"12\" x2=\"12\" y1=\"2\" y2=\"15\" />",
	"check": "<path d=\"M20 6 9 17l-5-5\" />",
	"arrow-up": "<path d=\"m5 12 7-7 7 7\" /><path d=\"M12 19V5\" />",
	"arrow-right": "<path d=\"M5 12h14\" /><path d=\"m12 5 7 7-7 7\" />",
	"arrow-left": "<path d=\"m12 19-7-7 7-7\" /><path d=\"M19 12H5\" />",
	"leaf": "<path d=\"M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z\" /><path d=\"M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12\" />",
	"anchor": "<path d=\"M12 22V8\" /><path d=\"M5 12H2a10 10 0 0 0 20 0h-3\" /><circle cx=\"12\" cy=\"5\" r=\"3\" />",
	"mountain": "<path d=\"m8 3 4 8 5-5 5 15H2L8 3z\" />",
	"feather": "<path d=\"M12.67 19a2 2 0 0 0 1.416-.588l6.154-6.172a6 6 0 0 0-8.49-8.49L5.586 9.914A2 2 0 0 0 5 11.328V18a1 1 0 0 0 1 1z\" /><path d=\"M16 8 2 22\" /><path d=\"M17.5 15H9\" />",
	"shell": "<path d=\"M14 11a2 2 0 1 1-4 0 4 4 0 0 1 8 0 6 6 0 0 1-12 0 8 8 0 0 1 16 0 10 10 0 1 1-20 0 11.93 11.93 0 0 1 2.42-7.22 2 2 0 1 1 3.16 2.44\" />",
	"moon": "<path d=\"M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z\" />",
	"x": "<path d=\"M18 6 6 18\" /><path d=\"m6 6 12 12\" />",
	"chevron-left": "<path d=\"m15 18-6-6 6-6\" />",
	"chevron-right": "<path d=\"m9 18 6-6-6-6\" />",
	"chevron-down": "<path d=\"m6 9 6 6 6-6\" />",
	"folder": "<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\" />",
	"file-text": "<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\" /><path d=\"M14 2v4a2 2 0 0 0 2 2h4\" /><path d=\"M10 9H8\" /><path d=\"M16 13H8\" /><path d=\"M16 17H8\" />",
	"file": "<path d=\"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z\" /><path d=\"M14 2v4a2 2 0 0 0 2 2h4\" />",
	"image": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\" /><circle cx=\"9\" cy=\"9\" r=\"2\" /><path d=\"m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21\" />",
	"sparkles": "<path d=\"M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z\" /><path d=\"M20 3v4\" /><path d=\"M22 5h-4\" /><path d=\"M4 17v2\" /><path d=\"M5 18H3\" />",
	"trash-2": "<path d=\"M3 6h18\" /><path d=\"M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6\" /><path d=\"M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2\" /><line x1=\"10\" x2=\"10\" y1=\"11\" y2=\"17\" /><line x1=\"14\" x2=\"14\" y1=\"11\" y2=\"17\" />",
	"lock": "<rect width=\"18\" height=\"11\" x=\"3\" y=\"11\" rx=\"2\" ry=\"2\" /><path d=\"M7 11V7a5 5 0 0 1 10 0v4\" />",
	"undo-2": "<path d=\"M9 14 4 9l5-5\" /><path d=\"M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11\" />",
	"play": "<polygon points=\"6 3 20 12 6 21 6 3\" />",
	"pause": "<rect x=\"14\" y=\"4\" width=\"4\" height=\"16\" rx=\"1\" /><rect x=\"6\" y=\"4\" width=\"4\" height=\"16\" rx=\"1\" />",
	"settings": "<path d=\"M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z\" /><circle cx=\"12\" cy=\"12\" r=\"3\" />",
	"user-plus": "<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\" /><circle cx=\"9\" cy=\"7\" r=\"4\" /><line x1=\"19\" x2=\"19\" y1=\"8\" y2=\"14\" /><line x1=\"22\" x2=\"16\" y1=\"11\" y2=\"11\" />",
	"list-checks": "<path d=\"m3 17 2 2 4-4\" /><path d=\"m3 7 2 2 4-4\" /><path d=\"M13 6h8\" /><path d=\"M13 12h8\" /><path d=\"M13 18h8\" />",
	"sticky-note": "<path d=\"M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z\" /><path d=\"M15 3v4a2 2 0 0 0 2 2h4\" />",
	"layout-grid": "<rect width=\"7\" height=\"7\" x=\"3\" y=\"3\" rx=\"1\" /><rect width=\"7\" height=\"7\" x=\"14\" y=\"3\" rx=\"1\" /><rect width=\"7\" height=\"7\" x=\"14\" y=\"14\" rx=\"1\" /><rect width=\"7\" height=\"7\" x=\"3\" y=\"14\" rx=\"1\" />",
	"smartphone": "<rect width=\"14\" height=\"20\" x=\"5\" y=\"2\" rx=\"2\" ry=\"2\" /><path d=\"M12 18h.01\" />",
	"monitor": "<rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\" /><line x1=\"8\" x2=\"16\" y1=\"21\" y2=\"21\" /><line x1=\"12\" x2=\"12\" y1=\"17\" y2=\"21\" />",
	"ellipsis": "<circle cx=\"12\" cy=\"12\" r=\"1\" /><circle cx=\"19\" cy=\"12\" r=\"1\" /><circle cx=\"5\" cy=\"12\" r=\"1\" />",
	"key-round": "<path d=\"M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z\" /><circle cx=\"16.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\" />",
	"clock": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><polyline points=\"12 6 12 12 16 14\" />",
	"minus": "<path d=\"M5 12h14\" />",
	"maximize-2": "<polyline points=\"15 3 21 3 21 9\" /><polyline points=\"9 21 3 21 3 15\" /><line x1=\"21\" x2=\"14\" y1=\"3\" y2=\"10\" /><line x1=\"3\" x2=\"10\" y1=\"21\" y2=\"14\" />",
	"info": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"M12 16v-4\" /><path d=\"M12 8h.01\" />",
	"triangle-alert": "<path d=\"m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3\" /><path d=\"M12 9v4\" /><path d=\"M12 17h.01\" />",
	"check-check": "<path d=\"M18 6 7 17l-5-5\" /><path d=\"m22 10-7.5 7.5L13 16\" />",
	"at-sign": "<circle cx=\"12\" cy=\"12\" r=\"4\" /><path d=\"M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8\" />",
	"external-link": "<path d=\"M15 3h6v6\" /><path d=\"M10 14 21 3\" /><path d=\"M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6\" />",
	"pencil": "<path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\" /><path d=\"m15 5 4 4\" />",
	"eye": "<path d=\"M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0\" /><circle cx=\"12\" cy=\"12\" r=\"3\" />",
	"bot": "<path d=\"M12 8V4H8\" /><rect width=\"16\" height=\"12\" x=\"4\" y=\"8\" rx=\"2\" /><path d=\"M2 14h2\" /><path d=\"M20 14h2\" /><path d=\"M15 13v2\" /><path d=\"M9 13v2\" />",
	"circle-stop": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><rect x=\"9\" y=\"9\" width=\"6\" height=\"6\" rx=\"1\" />",
	"circle-play": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><polygon points=\"10 8 16 12 10 16 10 8\" />",
	"globe": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20\" /><path d=\"M2 12h20\" />",
	"app-window": "<rect x=\"2\" y=\"4\" width=\"20\" height=\"16\" rx=\"2\" /><path d=\"M10 4v4\" /><path d=\"M2 8h20\" /><path d=\"M6 4v4\" />",
	"history": "<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\" /><path d=\"M3 3v5h5\" /><path d=\"M12 7v5l4 2\" />",
	"shield-check": "<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\" /><path d=\"m9 12 2 2 4-4\" />",
	"users": "<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\" /><circle cx=\"9\" cy=\"7\" r=\"4\" /><path d=\"M22 21v-2a4 4 0 0 0-3-3.87\" /><path d=\"M16 3.13a4 4 0 0 1 0 7.75\" />",
	"palette": "<circle cx=\"13.5\" cy=\"6.5\" r=\".5\" fill=\"currentColor\" /><circle cx=\"17.5\" cy=\"10.5\" r=\".5\" fill=\"currentColor\" /><circle cx=\"8.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\" /><circle cx=\"6.5\" cy=\"12.5\" r=\".5\" fill=\"currentColor\" /><path d=\"M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z\" />",
	"type": "<polyline points=\"4 7 4 4 20 4 20 7\" /><line x1=\"9\" x2=\"15\" y1=\"20\" y2=\"20\" /><line x1=\"12\" x2=\"12\" y1=\"4\" y2=\"20\" />",
	"rotate-cw": "<path d=\"M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8\" /><path d=\"M21 3v5h-5\" />",
	"crop": "<path d=\"M6 2v14a2 2 0 0 0 2 2h14\" /><path d=\"M18 22V8a2 2 0 0 0-2-2H2\" />",
	"contrast": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"M12 18a6 6 0 0 0 0-12v12z\" />",
	"sun": "<circle cx=\"12\" cy=\"12\" r=\"4\" /><path d=\"M12 2v2\" /><path d=\"M12 20v2\" /><path d=\"m4.93 4.93 1.41 1.41\" /><path d=\"m17.66 17.66 1.41 1.41\" /><path d=\"M2 12h2\" /><path d=\"M20 12h2\" /><path d=\"m6.34 17.66-1.41 1.41\" /><path d=\"m19.07 4.93-1.41 1.41\" />",
	"copy-plus": "<line x1=\"15\" x2=\"15\" y1=\"12\" y2=\"18\" /><line x1=\"12\" x2=\"18\" y1=\"15\" y2=\"15\" /><rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\" /><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\" />"
};
// src/icons-more.ts
var MORE = {
	"list": "<path d=\"M3 5h.01\"/><path d=\"M3 12h.01\"/><path d=\"M3 19h.01\"/><path d=\"M8 5h13\"/><path d=\"M8 12h13\"/><path d=\"M8 19h13\"/>",
	"download": "<path d=\"M12 15V3\"/><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/><path d=\"m7 10 5 5 5-5\"/>",
	"copy": "<rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>",
	"scissors": "<circle cx=\"6\" cy=\"6\" r=\"3\"/><path d=\"M8.12 8.12 12 12\"/><path d=\"M20 4 8.12 15.88\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><path d=\"M14.8 14.8 20 20\"/>",
	"clipboard": "<rect width=\"8\" height=\"4\" x=\"8\" y=\"2\" rx=\"1\" ry=\"1\"/><path d=\"M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2\"/>",
	"folder-plus": "<path d=\"M12 10v6\"/><path d=\"M9 13h6\"/><path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\"/>",
	"file-plus": "<path d=\"M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z\"/><path d=\"M14 2v5a1 1 0 0 0 1 1h5\"/><path d=\"M9 15h6\"/><path d=\"M12 18v-6\"/>",
	"upload": "<path d=\"M12 3v12\"/><path d=\"m17 8-5-5-5 5\"/><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/>",
	"rotate-ccw": "<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\"/><path d=\"M3 3v5h5\"/>",
	"pencil-line": "<path d=\"M13 21h8\"/><path d=\"m15 5 4 4\"/><path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\"/>",
	"panel-left": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/><path d=\"M9 3v18\"/>",
	"arrow-up-down": "<path d=\"m21 16-4 4-4-4\"/><path d=\"M17 20V4\"/><path d=\"m3 8 4-4 4 4\"/><path d=\"M7 4v16\"/>",
	"corner-up-left": "<path d=\"M20 20v-7a4 4 0 0 0-4-4H4\"/><path d=\"M9 14 4 9l5-5\"/>",
	"arrow-down-a-z": "<path d=\"m3 16 4 4 4-4\"/><path d=\"M7 20V4\"/><path d=\"M20 8h-5\"/><path d=\"M15 10V6.5a2.5 2.5 0 0 1 5 0V10\"/><path d=\"M15 14h5l-5 6h5\"/>",
	"group": "<path d=\"M3 7V5c0-1.1.9-2 2-2h2\"/><path d=\"M17 3h2c1.1 0 2 .9 2 2v2\"/><path d=\"M21 17v2c0 1.1-.9 2-2 2h-2\"/><path d=\"M7 21H5c-1.1 0-2-.9-2-2v-2\"/><rect width=\"7\" height=\"5\" x=\"7\" y=\"7\" rx=\"1\"/><rect width=\"7\" height=\"5\" x=\"10\" y=\"12\" rx=\"1\"/>",
	"folder-open": "<path d=\"m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2\"/>",
	"hard-drive-upload": "<path d=\"M10 18h.01\"/><path d=\"M12 2v8\"/><rect x=\"2\" y=\"14\" width=\"20\" height=\"8\" rx=\"2\"/><path d=\"M6 18h.01\"/><path d=\"m15 5-3-3-3 3\"/>"
};
// src/dom.ts
var ALL = {
	...ICONS,
	...MORE
};
function h(tag, props = {}, ...kids) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v === void 0 || v === null || v === false) continue;
		if (k === "class") node.className = String(v);
		else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
		else if (k in node && !k.startsWith("aria") && k !== "list") node[k] = v;
		else node.setAttribute(k, v === true ? "" : String(v));
	}
	node.append(...kids.filter(Boolean));
	return node;
}
/**
* The picture of a thing in a folder: a folder, an app's window, or a file's own icon by its
* ending (a sheet of paper that says what it is; never the icon of the app that opens it). The
* drawing is the system's own, shown as a picture; of the name only the ending's letters are in it.
*/
function picture(item, size) {
	if (item.kind === "app") {
		const mark = icon("app-window", Math.round(size * .82), size > 32 ? 1.5 : 1.8);
		mark.style.color = "#5856d6";
		return mark;
	}
	const span = document.createElement("span");
	span.className = "pic";
	span.style.cssText = `width:${size}px;height:${size}px;background-image:url("${item.kind === "folder" ? folderIconUrl(size) : fileIconUrl(item.name, size)}")`;
	return span;
}
/** An icon of the system's set, as an element. The markup is the icon set's own, never a file's. */
function icon(name, size = 16, stroke = 2) {
	const span = document.createElement("span");
	span.className = "ic";
	span.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ALL[name] ?? ALL.file}</svg>`;
	return span;
}
/** The nodes among these that are there. */
var some = (...nodes) => nodes.filter(Boolean);
var $ = (id) => document.getElementById(id);
var mac = /Mac|iPhone|iPad/.test(navigator.platform);
/** A shortcut as this computer writes it. */
var keys = (s) => mac ? s : s.replace(/⌘/g, "Ctrl ").replace(/⇧/g, "Shift ").replace(/⌥/g, "Alt ").replace(/⌫/g, "Del");
/** ⌘ on a Mac, Ctrl elsewhere. */
var cmd = (e) => mac ? e.metaKey : e.ctrlKey;
var sayTimer = 0;
function say(words) {
	const box = $("say");
	box.textContent = words;
	box.classList.add("on", "z-on");
	clearTimeout(sayTimer);
	sayTimer = window.setTimeout(() => box.classList.remove("on", "z-on"), 4200);
}
/** Says why something failed, in the Core's or the shell's own words. */
var fail = (err) => say(err?.message || "That did not work");
var openMenu = null;
var closeMenu = () => (openMenu?.remove(), openMenu = null);
var menuOpen = () => openMenu !== null;
/** A menu at a point of the window, or hanging from a control (`align` its right edge to `x`). */
function menu(items, x, y, align = "left") {
	closeMenu();
	const box = h("div", {
		class: "pop z-menu",
		role: "menu"
	});
	const shown = items.filter((it, i) => it !== "-" || i > 0 && i < items.length - 1 && items[i - 1] !== "-");
	for (const it of shown) if (it === "-") box.append(h("hr"));
	else if ("heading" in it) box.append(h("div", { class: "heading z-heading" }, it.heading));
	else {
		const row = h("button", {
			type: "button",
			class: "item z-item",
			role: it.tick === void 0 ? "menuitem" : "menuitemradio",
			"aria-checked": it.tick === void 0 ? void 0 : String(it.tick),
			"aria-disabled": it.off ? "true" : void 0,
			onclick: () => !it.off && (closeMenu(), it.run())
		});
		row.append(it.tick !== void 0 ? h("span", { class: "tick" }, it.tick ? icon("check", 13, 2.6) : null) : it.icon ? icon(it.icon, 14) : h("span", { class: "tick" }), h("span", {}, it.label));
		if (it.keys) row.append(h("kbd", {}, keys(it.keys)));
		box.append(row);
	}
	$("pops").append(box);
	const [w, ht] = [box.offsetWidth, box.offsetHeight];
	box.style.left = `${Math.max(6, Math.min(align === "right" ? x - w : x, innerWidth - w - 6))}px`;
	box.style.top = `${Math.max(6, y + ht > innerHeight - 6 ? Math.max(6, innerHeight - ht - 6) : y)}px`;
	openMenu = box;
	box.querySelector(".item:not([aria-disabled])")?.focus({ preventScroll: true });
}
addEventListener("pointerdown", (e) => openMenu && !openMenu.contains(e.target) && closeMenu(), true);
addEventListener("blur", closeMenu);
addEventListener("keydown", (e) => {
	if (!openMenu) return;
	const rows = [...openMenu.querySelectorAll(".item:not([aria-disabled])")];
	const at = rows.indexOf(document.activeElement);
	if (e.key === "Escape") closeMenu();
	else if (e.key === "ArrowDown") rows[(at + 1) % rows.length]?.focus();
	else if (e.key === "ArrowUp") rows[(at - 1 + rows.length) % rows.length]?.focus();
	else if (e.key !== "Enter" && e.key !== " ") return;
	else return void e.stopPropagation();
	e.preventDefault();
	e.stopPropagation();
}, true);
/** Asks before something that cannot be undone. `yes` runs inside the press that agreed, so the shell hears a real click. */
function ask(question, detail, agree, yes) {
	const close = () => layer.remove();
	const go = h("button", {
		type: "button",
		class: "btn danger z-button z-danger",
		onclick: () => (close(), yes())
	}, agree);
	const layer = h("div", {
		class: "ask z-veil",
		role: "alertdialog",
		"aria-modal": "true",
		"aria-label": question,
		onkeydown: (e) => (e.stopPropagation(), e.key === "Escape" && close()),
		onpointerdown: (e) => e.target === layer && close()
	}, h("div", { class: "card z-card" }, h("h2", {}, question), h("p", {}, detail), h("div", { class: "choices z-choices" }, h("button", {
		type: "button",
		class: "btn z-button",
		onclick: close
	}, "Cancel"), go)));
	document.body.append(layer);
	go.focus();
}
// src/app.ts
var A = {
	home: "/",
	view: whole(null),
	/** what the folder holds, or what the search found */
	items: [],
	groups: [],
	/** the rows in the order they are shown */
	rows: [],
	sel: NONE,
	kinds: [],
	loading: true,
	/** why the folder cannot be shown */
	error: null,
	/** the path whose name is being typed */
	renaming: null,
	/** files on their way in from the computer */
	uploads: /* @__PURE__ */ new Map(),
	undo: [],
	/** cut or copied in this window, for its own Paste */
	carried: null
};
var hearers = /* @__PURE__ */ new Set();
var on = (fn) => void hearers.add(fn);
var tell = (what) => hearers.forEach((fn) => fn(what));
var searching = () => A.view.query.trim() !== "";
var inTheTrash = () => A.view.path === trashOf(A.home);
var canWrite = () => writable(A.home, A.view.path) && !inTheTrash() && !inTrash(A.home, A.view.path) && !searching();
var selected = () => A.rows.filter((i) => A.sel.paths.includes(i.path));
var itemAt = (path) => A.rows.find((i) => i.path === path) ?? null;
var order = () => A.rows.map((i) => i.path);
var where = (path) => tilde(A.home, path);
/** A change of the view, written to the Core. The page shows it at once. */
function change(ops) {
	if (!ops.length) return;
	const before = A.view;
	zimmo.change(ops).catch(fail);
	took(before, whole(zimmo.state));
}
/** The state moved, by this page or by someone else: show what differs. */
function took(before, now, others = false) {
	A.view = now;
	const reread = before.path !== now.path || before.query !== now.query || before.everywhere !== now.everywhere;
	if (others || reread) {
		if (!(now.selection.length === A.sel.paths.length && now.selection.every((p, i) => p === A.sel.paths[i]))) A.sel = selOf(now.selection);
	}
	if (reread) {
		A.renaming = null;
		load(true);
	} else if (before.sort.by !== now.sort.by || before.sort.dir !== now.sort.dir || before.group !== now.group || before.filter !== now.filter) arrange();
	tell("view");
	if (!reread) tell("selection");
}
function arrange() {
	A.groups = arranged(A.items, {
		sort: A.view.sort,
		group: searching() ? "none" : A.view.group,
		filter: A.view.filter,
		actor: (id) => zimmo.actor(id),
		made: A.kinds
	});
	A.rows = flat(A.groups);
	tell("files");
}
var reads = 0;
/** Reads the folder (or runs the search) again. `fresh`: another folder, so what was shown goes first. */
async function load(fresh = false) {
	const mine = ++reads;
	const { path, query, everywhere } = A.view;
	if (fresh) {
		A.items = [];
		A.loading = true;
		A.error = null;
		arrange();
	}
	try {
		const items = query.trim() ? (await host.search(query.trim(), everywhere ? A.home : path)).matches : (await host.list(path)).items;
		if (mine !== reads) return;
		A.items = items;
		A.error = null;
	} catch (err) {
		if (mine !== reads) return;
		A.items = [];
		A.error = err.code === "not_found" ? "This folder is not there any more." : err.message ?? "This folder cannot be shown.";
	}
	A.loading = false;
	arrange();
	const now = kept(A.sel, order());
	if (now.paths.length !== A.sel.paths.length) select(now);
	else tell("selection");
}
var again = 0;
/** Something changed somewhere: read again soon, once, if it could be shown here. */
function changedSomewhere(path) {
	if (!(searching() || !path || dirOf(path) === A.view.path || path === A.view.path || A.rows.some((i) => i.path === path))) return;
	clearTimeout(again);
	again = window.setTimeout(() => void load(), 140);
}
var writeSel = 0;
/** What is selected, shown at once and written to the state a moment later (a dragged rectangle changes it many times). */
function select(sel) {
	A.sel = sel;
	tell("selection");
	clearTimeout(writeSel);
	writeSel = window.setTimeout(() => {
		const held = whole(zimmo.state).selection;
		if (held.length !== A.sel.paths.length || held.some((p, i) => p !== A.sel.paths[i])) zimmo.change(selectOps(A.sel.paths)).catch(() => {});
	}, 160);
}
var go = (path) => change(goOps(A.view, path));
var back = () => change(backOps(A.view));
var forward = () => change(forwardOps(A.view));
var up = () => change(upOps(A.view));
var setView = (v) => change(viewOps(v));
var setGroup = (g) => change(groupOps(g));
var setFilter = (f) => change(filterOps(f));
var setSort = (by, dir) => change(sortOps(A.view, by, dir));
var search = (query, everywhere) => change(searchOps(query, everywhere));
/** Goes where the person typed, when it is a folder; opens it when it is a file. */
async function goTyped(typed) {
	const path = typedPath(A.home, A.view.path, typed);
	if (!path) return say("That is not a path"), false;
	try {
		if ((await host.meta(path)).kind === "file") await host.open(path);
		else go(path);
		return true;
	} catch (err) {
		say(err.code === "not_found" ? `There is nothing at ${where(path)}` : err.message);
		return false;
	}
}
/** Opens what is selected: a folder here, anything else in its app. */
async function open(items = selected()) {
	const folder = items.length === 1 && items[0].kind !== "file" ? items[0] : null;
	if (folder) return go(folder.path);
	for (const item of items.filter((i) => i.kind === "file").slice(0, 8)) {
		if (inTrash(A.home, item.path)) return say("Put it back to open it");
		await host.open(item.path).catch(fail);
	}
}
var names = () => A.items.map((i) => i.name);
var done = (step) => {
	A.undo.push(step);
	if (A.undo.length > 30) A.undo.shift();
	tell("status");
};
/** Runs file calls one after another; says what failed, and reads the folder again. */
async function run(jobs) {
	let ok = 0;
	let wrong = null;
	for (const job of jobs) try {
		await job();
		ok++;
	} catch (err) {
		wrong ??= err;
	}
	if (wrong) fail(wrong);
	await load();
	return ok;
}
/** A new folder here, its name ready to be typed. */
async function newFolder() {
	if (!canWrite()) return say("Nothing can be made here");
	try {
		const made = await host.mkdir(join(A.view.path, freeName(names(), "New folder")));
		await load();
		select(selOf([made.path]));
		done({
			words: "the new folder",
			back: () => host.trash(made.path)
		});
		rename(made.path);
	} catch (err) {
		fail(err);
	}
}
/** A new file of a kind some app makes, its name ready to be typed. */
async function newFile(kind) {
	if (!canWrite()) return say("Nothing can be made here");
	try {
		const made = await host.create(join(A.view.path, freeName(names(), `Untitled${kind.ext}`)));
		await load();
		select(selOf([made.path]));
		done({
			words: "the new file",
			back: () => host.trash(made.path)
		});
		rename(made.path);
	} catch (err) {
		fail(err);
	}
}
/** Starts typing a name in place. */
function rename(path = A.sel.lead) {
	const item = path ? itemAt(path) : null;
	if (!item) return;
	if (isStanding(A.home, item.path)) return say(`${item.name} is one of ZimmoOS's own folders and keeps its name`);
	if (!writable(A.home, item.path) || inTrash(A.home, item.path)) return say("That name cannot be changed here");
	A.renaming = item.path;
	tell("rename");
}
/** The name typed is given. Answers why not, when it cannot be. */
async function renameTo(path, typed) {
	const item = itemAt(path);
	if (!item) return null;
	const hidden = item.name.slice(shownName(item.name).length);
	const name = hidden && !typed.includes(".") ? typed.trim() + hidden : typed.trim();
	if (name === item.name) return A.renaming = null, tell("rename"), null;
	const problem = nameProblem(name);
	if (problem) return problem;
	if (A.items.some((i) => i.path !== path && i.name.toLowerCase() === name.toLowerCase())) return `There is already a ${name} here`;
	try {
		const moved = await host.rename(path, name);
		A.renaming = null;
		A.sel = kept(A.sel, [moved.path], /* @__PURE__ */ new Map([[path, moved.path]]));
		done({
			words: `the new name of ${name}`,
			back: () => host.rename(moved.path, item.name)
		});
		await load();
		select(selOf([moved.path]));
		return null;
	} catch (err) {
		return err.message;
	}
}
function cancelRename() {
	A.renaming = null;
	tell("rename");
}
async function duplicate(items = selected()) {
	const used = new Set(names());
	const made = [];
	await run(items.map((item) => async () => {
		const name = copyName(used, item.name);
		used.add(name);
		made.push((await host.copy(item.path, join(dirOf(item.path), name))).path);
	}));
	if (!made.length) return;
	select(selOf(made));
	done({
		words: count(made.length, "copy", "copies"),
		back: () => Promise.all(made.map((p) => host.trash(p)))
	});
}
/** To the Trash, from where each can be put back. */
async function trash(items = selected()) {
	const fixed = items.find((i) => isStanding(A.home, i.path));
	if (fixed) return say(`${fixed.name} is one of ZimmoOS's own folders and stays`);
	const gone = [];
	await run(items.map((item) => async () => void gone.push((await host.trash(item.path)).trashed)));
	if (!gone.length) return;
	say(`${count(gone.length)} moved to the Trash`);
	done({
		words: `${count(gone.length)} in the Trash`,
		back: () => Promise.all(gone.map((p) => host.putBack(p)))
	});
}
async function putBack(items = selected()) {
	const n = await run(items.map((item) => () => host.putBack(item.path)));
	if (n) say(`${count(n)} put back`);
}
/** Deleted for good: one thing in the Trash, or all of it. Call it inside the press that agreed. */
async function purge(items) {
	try {
		if (items) for (const item of items) await host.purge(item.path);
		else await host.purge();
		A.undo = [];
		say(items ? `${count(items.length)} deleted` : "The Trash is empty");
	} catch (err) {
		fail(err);
	}
	await load();
}
/** Puts what was cut, copied or dragged into a folder. */
async function put(carried, dir) {
	if (!writable(A.home, dir) || inside(dir, trashOf(A.home))) return say(dir === trashOf(A.home) ? "Move things to the Trash by deleting them" : "Nothing can be put there");
	let taken;
	try {
		taken = dir === A.view.path && !searching() ? names() : (await host.list(dir)).items.map((i) => i.name);
	} catch (err) {
		return fail(err);
	}
	const { steps, refused } = plan(carried, dir, taken);
	const fixed = carried.op === "cut" ? steps.find((s) => isStanding(A.home, s.from)) : void 0;
	if (fixed) return say(`${baseOf(fixed.from)} is one of ZimmoOS's own folders and stays where it is`);
	const made = [];
	await run(steps.map((s) => async () => void made.push({
		from: s.from,
		to: (s.do === "move" ? await host.move(s.from, s.to) : await host.copy(s.from, s.to)).path
	})));
	if (refused[0]) say(refused[0].why);
	if (!made.length) return;
	if (carried.op === "cut") {
		if (A.carried === carried) A.carried = null;
		done({
			words: `the move of ${count(made.length)}`,
			back: () => Promise.all(made.map((m) => host.move(m.to, m.from)))
		});
	} else done({
		words: count(made.length, "copy", "copies"),
		back: () => Promise.all(made.map((m) => host.trash(m.to)))
	});
	if (dir === A.view.path) select(selOf(made.map((m) => m.to)));
	else say(`${count(made.length)} ${carried.op === "cut" ? "moved" : "copied"} to ${baseOf(dir) || "/"}`);
}
/** Takes back the last thing done here. */
async function undo() {
	const step = A.undo.pop();
	if (!step) return say("Nothing to undo");
	try {
		await step.back();
		say(`Took back ${step.words}`);
	} catch (err) {
		fail(err);
	}
	tell("status");
	await load();
}
/** Brings files from the computer into a folder. */
async function bringIn(files, dir = A.view.path) {
	if (!writable(A.home, dir) || inside(dir, trashOf(A.home))) return say("Nothing can be put there");
	const made = [];
	await Promise.all(files.slice(0, 200).map(async (file, n) => {
		const token = `${Date.now()}-${n}`;
		A.uploads.set(token, {
			name: file.name,
			loaded: 0,
			total: file.size
		});
		tell("status");
		try {
			made.push((await upload(dir, file, (loaded, total) => {
				A.uploads.set(token, {
					name: file.name,
					loaded,
					total
				});
				tell("status");
			})).path);
		} catch (err) {
			fail(err);
		}
		A.uploads.delete(token);
		tell("status");
	}));
	await load();
	if (!made.length) return;
	if (dir === A.view.path) select(selOf(made));
	done({
		words: `${count(made.length)} brought in`,
		back: () => Promise.all(made.map((p) => host.trash(p)))
	});
}
async function download(items = selected()) {
	for (const item of items.filter((i) => i.kind === "file").slice(0, 20)) await host.download(item.path).catch(fail);
	if (items.some((i) => i.kind !== "file")) say("Only files can be downloaded, not folders");
}
async function start() {
	const init = await zimmo.ready;
	A.home = init.home;
	A.view = whole(init.state);
	A.sel = selOf(A.view.selection);
	zimmo.expose({
		schema: true,
		describe: (state) => describe(state, A.home)
	});
	zimmo.onChange((_ops, info) => {
		if (info.own) return;
		const before = A.view;
		const now = whole(info.state);
		took(before, now, true);
		const way = historyAfter(before, now);
		if (way.length) zimmo.change(way).catch(() => {});
	});
	onFiles(changedSomewhere);
	host.kinds().then((got) => {
		A.kinds = got.kinds;
		arrange();
	}, () => {});
	await load(true);
}
// src/model/markdown.ts
/** One line's marks: `code`, **bold**, *italic*, ~~strike~~, [text](address). Anything unclosed stays as typed. */
function inline(text) {
	const out = [];
	const push = (t) => {
		const last = out.at(-1);
		if (t.t === "text" && last?.t === "text") last.text += t.text;
		else if (t.t !== "text" || t.text) out.push(t);
	};
	const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|(?<![A-Za-z0-9])_([^_\s][^_]*)_(?![A-Za-z0-9])|~~([^~]+)~~|\[([^\]]+)\]\(([^)\s]+)\)/g;
	let at = 0;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		push({
			t: "text",
			text: text.slice(at, m.index)
		});
		if (m[1] !== void 0) push({
			t: "code",
			text: m[1]
		});
		else if (m[2] !== void 0 || m[3] !== void 0) push({
			t: "bold",
			text: m[2] ?? m[3]
		});
		else if (m[4] !== void 0 || m[5] !== void 0) push({
			t: "italic",
			text: m[4] ?? m[5]
		});
		else if (m[6] !== void 0) push({
			t: "strike",
			text: m[6]
		});
		else push({
			t: "link",
			text: m[7],
			href: m[8]
		});
		at = m.index + m[0].length;
	}
	push({
		t: "text",
		text: text.slice(at)
	});
	return out;
}
function blocks(source, most = 400) {
	const out = [];
	const lines = source.replace(/\r\n?/g, "\n").split("\n");
	let para = [];
	const flush = () => {
		if (para.length) out.push({
			t: "paragraph",
			inline: inline(para.join(" "))
		});
		para = [];
	};
	let i = 0;
	if (lines[0] === "---") {
		const end = lines.indexOf("---", 1);
		if (end > 0) i = end + 1;
	}
	for (; i < lines.length && out.length < most; i++) {
		const line = lines[i];
		const fence = /^\s*(```|~~~)/.exec(line);
		if (fence) {
			flush();
			const body = [];
			for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) body.push(lines[i]);
			out.push({
				t: "code",
				text: body.join("\n")
			});
			continue;
		}
		if (!line.trim()) {
			flush();
			continue;
		}
		const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
		if (heading) {
			flush();
			out.push({
				t: "heading",
				level: Math.min(3, heading[1].length),
				inline: inline(heading[2])
			});
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			flush();
			out.push({ t: "rule" });
			continue;
		}
		const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
		if (item) {
			flush();
			const ordered = item[2] !== void 0;
			const last = out.at(-1);
			(last?.t === "list" && last.ordered === ordered ? last : (out.push({
				t: "list",
				ordered,
				items: []
			}), out.at(-1))).items.push({
				inline: inline(item[4]),
				...item[3] !== void 0 ? { done: item[3] !== " " } : {}
			});
			continue;
		}
		const quote = /^\s*>\s?(.*)$/.exec(line);
		if (quote) {
			flush();
			const last = out.at(-1);
			if (last?.t === "quote") last.inline.push({
				t: "text",
				text: " "
			}, ...inline(quote[1]));
			else out.push({
				t: "quote",
				inline: inline(quote[1])
			});
			continue;
		}
		para.push(line.trim());
	}
	flush();
	return out;
}
/** An address a quick look may make a link of: the web, or mail. Anything else (javascript:, data:) is shown as its words only. */
var safeHref = (href) => /^(https?:\/\/|mailto:)/i.test(href) ? href : null;
// src/model/summary.ts
var str = (v) => typeof v === "string" ? v : "";
var obj = (v) => v !== null && typeof v === "object" && !Array.isArray(v) ? v : null;
var clip = (s, n = 160) => s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
/** Words found in a tree of parts or items: every `text`, `label`, `title`, `content` or `name` that is a string, in order. */
function wordsIn(value, most = 40, out = [], depth = 0) {
	if (out.length >= most || depth > 12) return out;
	if (Array.isArray(value)) {
		for (const v of value) wordsIn(v, most, out, depth + 1);
		return out;
	}
	const o = obj(value);
	if (!o) return out;
	for (const key of [
		"title",
		"text",
		"label",
		"content",
		"name"
	]) {
		const s = str(o[key]).trim();
		if (s && out.length < most && !out.includes(s)) out.push(clip(s));
	}
	for (const [key, v] of Object.entries(o)) if (v && typeof v === "object" && key !== "theme" && key !== "variables") wordsIn(v, most, out, depth + 1);
	return out;
}
/** The summary of a file by its name and text; null when the text is not JSON (it is then shown as text). */
function summarize(name, text) {
	let state;
	try {
		state = JSON.parse(text);
	} catch {
		return null;
	}
	const o = obj(state);
	const ext = extOf(name);
	if (!o) return ext === ".json" ? null : {
		title: "Data",
		lines: [clip(JSON.stringify(state), 400)]
	};
	if (ext === ".sticker") {
		const paper = [
			"yellow",
			"mint",
			"pink"
		].includes(str(o.color)) ? o.color : "yellow";
		return {
			title: "Sticker",
			lines: str(o.text) ? str(o.text).split("\n").slice(0, 12) : ["Nothing written yet"],
			paper
		};
	}
	if (ext === ".jui" || obj(o.spec) && "catalog" in o) {
		const words = wordsIn(o.spec, 12);
		const data = obj(o.data);
		const facts = (data ? Object.entries(data).filter(([, v]) => Array.isArray(v)) : []).map(([key, v]) => `${key}: ${v.length} ${v.length === 1 ? "item" : "items"}`);
		return {
			title: "Page",
			lines: [...words, ...facts].length ? [...words, ...facts] : ["An empty page"]
		};
	}
	if (ext === ".pen" || Array.isArray(o.children)) {
		const kids = Array.isArray(o.children) ? o.children : [];
		const words = wordsIn(kids, 12);
		return {
			title: `Canvas with ${kids.length} ${kids.length === 1 ? "item" : "items"} at the top`,
			lines: words
		};
	}
	if (ext === ".shell") {
		const theme = obj(o.theme);
		const dock = obj(o.dock);
		return {
			title: "Settings",
			lines: [
				`Appearance: ${str(theme?.mode) || "light"}`,
				`Wallpaper: ${str(obj(o.wallpaper)?.image).split("/").pop() || "none"}`,
				`Dock: ${Array.isArray(dock?.items) ? dock.items.length : 0} items`
			]
		};
	}
	if (ext === ".folder") return {
		title: "Folder view",
		lines: [`Shows ${str(o.path) || "a folder"}`]
	};
	if (ext === ".json") return null;
	const words = wordsIn(o, 12);
	if (words.length) return {
		title: "Document",
		lines: words
	};
	const keys = Object.keys(o);
	return {
		title: "Document",
		lines: keys.slice(0, 12).map((k) => `${k}: ${clip(typeof o[k] === "string" ? o[k] : JSON.stringify(o[k]), 80)}`),
		more: Math.max(0, keys.length - 12)
	};
}
// src/panels.ts
var looking = null;
var lookOpen = () => looking !== null;
function inlines(parts) {
	return parts.map((p) => {
		if (p.t === "text") return document.createTextNode(p.text);
		if (p.t === "bold") return h("strong", {}, p.text);
		if (p.t === "italic") return h("em", {}, p.text);
		if (p.t === "code") return h("code", {}, p.text);
		if (p.t === "link") return h("span", {
			class: "link",
			title: safeHref(p.href) ?? void 0
		}, p.text);
		return h("s", {}, p.text);
	});
}
function note(text) {
	const page = h("div", { class: "note" });
	for (const b of blocks(text)) if (b.t === "heading") page.append(h(b.level === 1 ? "h1" : b.level === 2 ? "h2" : "h3", {}, ...inlines(b.inline)));
	else if (b.t === "paragraph") page.append(h("p", {}, ...inlines(b.inline)));
	else if (b.t === "quote") page.append(h("blockquote", {}, ...inlines(b.inline)));
	else if (b.t === "code") page.append(h("pre", {}, b.text));
	else if (b.t === "rule") page.append(h("hr"));
	else page.append(h(b.ordered ? "ol" : "ul", {}, ...b.items.map((it) => h("li", { class: it.done === void 0 ? void 0 : `todo${it.done ? " done" : ""}` }, ...inlines(it.inline)))));
	return page;
}
/** What the quick look shows of one file, and the words that say what it is (also what an agent is answered). */
async function contentOf(item) {
	const kind = kindOf(item, A.kinds);
	const plain = (words) => ({
		body: h("div", { class: "plain" }, picture(item, 72), h("p", {}, words)),
		says: `${kind}: ${words}`
	});
	if (item.kind !== "file") {
		const inside = await host.list(item.path).then((l) => l.items, () => null);
		return plain(inside ? `${kind} with ${count(inside.length)}` : kind);
	}
	if (isPicture(item)) return {
		body: h("div", { class: "picture" }, h("img", {
			src: (await host.picture(item.path, 1400)).url,
			alt: item.name,
			draggable: false
		})),
		says: `${kind}, ${sizeWords(item.size)}`
	};
	const peek = await host.peek(item.path);
	if (peek.tooLarge) return plain(`${sizeWords(item.size)}, too large to show here`);
	if (peek.text === null) return plain(`${sizeWords(item.size)}. Open it to see it.`);
	const ext = extOf(item.name);
	const first = peek.text.trim().slice(0, 300);
	if (ext === ".md") return {
		body: note(peek.text),
		says: `${kind}: ${first}`
	};
	const summary = ext === ".txt" || ext === ".html" || ext === ".csv" ? null : summarize(item.name, peek.text);
	if (summary) return {
		body: h("div", { class: `summary${summary.paper ? ` paper ${summary.paper}` : ""}` }, h("h2", {}, summary.title), ...summary.lines.map((line) => h("p", {}, line)), summary.more ? h("p", { class: "more" }, `and ${summary.more} more`) : null),
		says: `${summary.title}: ${summary.lines.join(" / ").slice(0, 300)}`
	};
	return {
		body: h("pre", { class: "text" }, peek.text + (peek.truncated ? "\n…" : "")),
		says: `${kind}: ${first}`
	};
}
/** Shows the quick look of a file (the one the keyboard is on). Answers what it shows, in words. */
async function showLook(path = A.sel.lead) {
	const item = path ? itemAt(path) ?? await host.meta(path).catch(() => null) : null;
	if (!item) return "Nothing is selected";
	looking = item.path;
	const layer = $("look");
	const body = h("div", { class: "body" }, h("p", { class: "wait" }, "Reading…"));
	const close = h("button", {
		type: "button",
		class: "tb z-tool",
		"aria-label": "Close",
		title: "Close",
		onclick: closeLook
	}, icon("x", 15, 2.2));
	const opener = h("button", {
		type: "button",
		class: "btn small z-button z-small",
		onclick: () => (closeLook(), item.kind === "file" ? void host.open(item.path).catch(fail) : go(item.path))
	}, "Open");
	opener.hidden = inTrash(A.home, item.path);
	layer.replaceChildren(h("div", {
		class: "card",
		role: "dialog",
		"aria-label": `Quick look: ${item.name}`
	}, h("header", {}, close, h("h2", {}, item.name), h("span", { class: "facts" }, [kindOf(item, A.kinds), item.kind === "file" ? sizeWords(item.size) : ""].filter(Boolean).join(", ")), opener), body));
	layer.hidden = false;
	try {
		const made = await contentOf(item);
		if (looking === item.path) body.replaceChildren(made.body);
		return made.says;
	} catch (err) {
		if (looking === item.path) body.replaceChildren(h("p", { class: "wait" }, err.message ?? "This cannot be shown"));
		return err.message ?? "This cannot be shown";
	}
}
function closeLook() {
	looking = null;
	$("look").hidden = true;
	$("look").replaceChildren();
	$("files").focus();
}
/** While the quick look is open, the arrows walk the files and the look follows. */
function lookStep(by) {
	const rows = order();
	const next = move(A.sel, rows, leadIndex(A.sel, rows) + by);
	select(next);
	if (next.lead) showLook(next.lead);
}
var informed = null;
var infoOpen = () => informed !== null;
var who = (id) => id ? h("span", { class: "who" }, zimmo.avatar(id, 16), zimmo.actor(id).name) : h("span", { class: "none" }, "Nobody named");
var fact = (label, value) => value === null || value === "" ? null : h("div", { class: "fact" }, h("dt", {}, label), h("dd", {}, value));
function versionRow(path, v, newest) {
	const row = h("li", {}, h("div", {}, h("strong", {}, `Version ${v.version}`), h("span", {}, `${ago(v.at)} by ${zimmo.actor(v.actor).name}`), v.summary || v.note ? h("span", { class: "sub" }, v.summary ?? v.note ?? "") : null));
	if (!newest) row.append(h("button", {
		type: "button",
		class: "btn small z-button z-small",
		onclick: async () => {
			try {
				await host.revert(path, v.version);
				say(`Back to version ${v.version}. That is a new version, so it can be undone.`);
				await load();
				showInfo(path);
			} catch (err) {
				fail(err);
			}
		}
	}, "Go back to this"));
	return row;
}
/** Shows what is known about one file or folder. Answers the facts as plain data (what an agent is answered). */
async function showInfo(path = A.sel.lead ?? A.view.path) {
	informed = path;
	const panel = $("info");
	panel.hidden = false;
	panel.replaceChildren(h("p", { class: "wait" }, "Reading…"));
	let meta;
	try {
		meta = await host.meta(path);
	} catch (err) {
		panel.replaceChildren(h("p", { class: "wait" }, err.message));
		return { error: err.message };
	}
	if (informed !== path) return {};
	const kind = kindOf(meta, A.kinds);
	const history = meta.kind === "file" ? await host.versions(path).then((v) => v.history, () => []) : [];
	const inside = meta.kind === "file" ? null : await host.list(path).then((l) => l.items.length, () => null);
	if (informed !== path) return {};
	let opensIn = meta.appName ?? null;
	const openers = meta.openers ?? [];
	if (meta.kind === "file" && openers.length > 1 && !inTrash(A.home, path)) {
		const pick = h("select", { "aria-label": "Opens in" }, ...openers.map((a) => h("option", {
			value: a.id,
			selected: a.id === meta.app
		}, a.name)));
		pick.addEventListener("change", async () => {
			try {
				await host.bind(path, pick.value);
				say(`${meta.name} now opens in ${openers.find((a) => a.id === pick.value)?.name}`);
			} catch (err) {
				fail(err);
				showInfo(path);
			}
		});
		opensIn = pick;
	}
	const versions = h("ol", { class: "versions" }, ...[...history].reverse().slice(0, 30).map((v, i) => versionRow(path, v, i === 0)));
	panel.replaceChildren(...some(h("header", {}, h("h2", {}, "Info"), h("button", {
		type: "button",
		class: "tb z-tool",
		"aria-label": "Close info",
		title: "Close",
		onclick: closeInfo
	}, icon("x", 15, 2.2))), h("div", { class: "top" }, picture(meta, 40), h("div", {}, h("strong", {}, meta.name), h("span", {}, [kind, meta.kind === "file" ? sizeWords(meta.size) : inside === null ? "" : count(inside)].filter(Boolean).join(", ")))), h("dl", {}, fact("Where", where(dirOf(path))), fact("Made by", who(meta.madeBy)), fact("Changed", `${fullDate(meta.changed)}`), fact("Changed by", meta.changedBy ? who(meta.changedBy) : null), fact("Opens in", opensIn), fact("Was in", meta.trashedFrom ? where(dirOf(meta.trashedFrom)) : null), fact("Draft", meta.draft ? "Yes: an agent made it and nobody has kept it yet" : null)), history.length ? h("h3", {}, count(history.length, "version")) : null, history.length ? versions : null));
	return {
		name: meta.name,
		path,
		kind,
		size: meta.size,
		madeBy: meta.madeBy,
		changedBy: meta.changedBy,
		changed: meta.changed,
		app: meta.app,
		appName: meta.appName ?? null,
		opensHere: meta.opens?.here ?? null,
		versions: history.length,
		items: inside
	};
}
function closeInfo() {
	informed = null;
	$("info").hidden = true;
	$("info").replaceChildren();
}
/** Get info follows what is selected while it is open. */
function infoFollows() {
	if (!informed) return;
	const next = A.sel.lead ?? A.view.path;
	if (next !== informed && A.sel.paths.length <= 1) showInfo(next);
}
// src/view.ts
var files = () => $("files");
var rowOf = (path) => files().querySelector(`[data-path="${CSS.escape(path)}"]`);
var pictures = /* @__PURE__ */ new Map();
var seen = new IntersectionObserver((entries) => {
	for (const entry of entries) {
		if (!entry.isIntersecting) continue;
		const el = entry.target;
		seen.unobserve(el);
		const [path, key] = [el.dataset.pic, el.dataset.key];
		const show = (url) => {
			const img = h("img", {
				alt: "",
				draggable: false
			});
			img.addEventListener("load", () => el.replaceChildren(img));
			img.src = url;
		};
		const had = pictures.get(key);
		if (had) show(had);
		else host.picture(path, 256).then((got) => {
			pictures.set(key, got.url);
			if (el.isConnected) show(got.url);
		}, () => {});
	}
});
/** The small picture of an item: a folder, a file's own icon by its ending, and for a picture a small copy of it once it is read. */
function face(item, size) {
	const box = h("span", {
		class: "face",
		style: `width:${size}px;height:${size}px`
	}, picture(item, size));
	if (isPicture(item) && !inTrash(A.home, item.path)) {
		box.dataset.pic = item.path;
		box.dataset.key = `${item.path}@${item.changed}`;
		seen.observe(box);
	}
	return box;
}
var actorName = (id) => id ? zimmo.actor(id).name : "";
function drawSide() {
	const here = A.view.path;
	const all = places(A.home);
	const at = searching() ? null : all.filter((p) => inside(here, p.path)).sort((a, b) => b.path.length - a.path.length)[0];
	const list = h("div", {
		class: "places",
		role: "list"
	});
	for (const place of all) {
		const row = h("button", {
			type: "button",
			class: `place${at?.path === place.path ? " on" : ""}`,
			role: "listitem",
			"aria-current": at?.path === place.path ? "page" : void 0,
			"data-drop": place.path,
			onclick: () => go(place.path)
		}, icon(place.icon, 15, 1.9), h("span", {}, place.label));
		list.append(row);
	}
	$("side").replaceChildren(h("div", {
		class: "z-grab",
		"data-z-drag": true
	}), h("h2", {}, "Places"), list);
}
var tool = (name, label, run, more = {}) => h("button", {
	type: "button",
	class: "tb z-tool",
	title: label,
	"aria-label": label,
	onclick: run,
	...more
}, icon(name, 16, 1.9));
var searchBox;
var typing = 0;
function buildBar() {
	searchBox = h("input", {
		type: "search",
		placeholder: "Search",
		"aria-label": "Search",
		spellcheck: false,
		autocomplete: "off"
	});
	searchBox.addEventListener("input", () => {
		clearTimeout(typing);
		typing = window.setTimeout(() => search(searchBox.value), 220);
	});
	searchBox.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Escape") {
			clearTimeout(typing);
			searchBox.value = "";
			search("");
			files().focus();
		}
		if (e.key === "Enter" || e.key === "ArrowDown") {
			clearTimeout(typing);
			if (searchBox.value !== A.view.query) search(searchBox.value);
			files().focus();
			e.preventDefault();
		}
	});
	const below = (e) => e.currentTarget.getBoundingClientRect();
	$("bar").replaceChildren(h("span", { class: "z-group" }, tool("panel-left", "Places", () => document.body.classList.toggle("no-side"), { id: "t-side" })), h("span", { class: "z-group" }, tool("chevron-left", "Back", back, { id: "t-back" }), tool("chevron-right", "Forward", forward, { id: "t-forward" })), h("h1", { id: "title" }), h("span", { class: "gap" }), h("span", { class: "z-group" }, tool("wand-sparkles", "Made by agents", () => setFilter(A.view.filter === "agents" ? "all" : "agents"), {
		id: "t-agents",
		"aria-pressed": "false"
	})), h("span", {
		class: "z-group seg",
		role: "group",
		"aria-label": "View"
	}, tool("list", "As a list", () => setView("list"), {
		id: "t-list",
		"aria-pressed": "false"
	}), tool("layout-grid", "As icons", () => setView("icons"), {
		id: "t-icons",
		"aria-pressed": "false"
	})), h("span", { class: "z-group" }, tool("arrow-up-down", "Sort and group", (e) => menu(arrangeMenu(), below(e).right, below(e).bottom + 4, "right"), { "aria-haspopup": "menu" }), tool("plus", "New", (e) => menu(newMenu(), below(e).right, below(e).bottom + 4, "right"), {
		id: "t-new",
		"aria-haspopup": "menu"
	})), h("label", {
		class: "z-group search",
		title: "Search"
	}, icon("search", 13, 2.2), searchBox));
}
var SORTS = [
	["name", "Name"],
	["kind", "Kind"],
	["size", "Size"],
	["changed", "Changed"],
	["madeBy", "Made by"]
];
var GROUPS = [
	["none", "No groups"],
	["kind", "Kind"],
	["changed", "Changed"],
	["madeBy", "Made by"]
];
var arrangeMenu = () => [
	{ heading: "Sort by" },
	...SORTS.map(([by, label]) => ({
		label,
		tick: A.view.sort.by === by,
		run: () => setSort(by, A.view.sort.by === by ? void 0 : by === "changed" || by === "size" ? "desc" : "asc")
	})),
	"-",
	{
		label: "Ascending",
		tick: A.view.sort.dir === "asc",
		run: () => setSort(A.view.sort.by, "asc")
	},
	{
		label: "Descending",
		tick: A.view.sort.dir === "desc",
		run: () => setSort(A.view.sort.by, "desc")
	},
	"-",
	{ heading: "Group by" },
	...GROUPS.map(([group, label]) => ({
		label,
		tick: A.view.group === group,
		run: () => setGroup(group)
	}))
];
function newMenu() {
	const off = !canWrite();
	return [
		{
			label: "New folder",
			icon: "folder-plus",
			keys: "⇧⌘N",
			off,
			run: () => void newFolder()
		},
		"-",
		...A.kinds.map((kind) => ({
			label: `New ${kindOf({
				name: `x${kind.ext}`,
				kind: "file",
				app: kind.app
			}, A.kinds).toLowerCase()}`,
			icon: iconOf({
				name: `x${kind.ext}`,
				kind: "file"
			}),
			off,
			run: () => void newFile(kind)
		})),
		"-",
		{
			label: "Bring in files from the computer",
			icon: "upload",
			off,
			run: () => $("picker").click()
		}
	];
}
function drawBar() {
	const v = A.view;
	const set = (id, on) => $(id).setAttribute("aria-pressed", String(on));
	$("t-back").disabled = !v.back.length;
	$("t-forward").disabled = !v.forward.length;
	set("t-agents", v.filter === "agents");
	set("t-list", v.view === "list");
	set("t-icons", v.view === "icons");
	$("title").textContent = searching() ? "Search" : titleOf(A.home, v.path);
	if (document.activeElement !== searchBox) searchBox.value = v.query;
	const path = $("path");
	if (!path.querySelector("input")) {
		const steps = crumbs(A.home, v.path);
		path.replaceChildren(...some(...steps.flatMap((c, i) => [i ? h("span", {
			class: "sep",
			"aria-hidden": "true"
		}, icon("chevron-right", 11, 2.4)) : null, h("button", {
			type: "button",
			class: "crumb",
			"data-drop": c.path,
			"aria-current": i === steps.length - 1 ? "page" : void 0,
			onclick: () => go(c.path)
		}, c.label)])));
	}
	const scope = $("scope");
	scope.hidden = !searching();
	if (searching()) {
		const choice = (label, everywhere) => h("button", {
			type: "button",
			class: "chip",
			"aria-pressed": String(v.everywhere === everywhere),
			onclick: () => search(v.query, everywhere)
		}, label);
		scope.replaceChildren(h("span", {}, "Search in"), choice(`“${titleOf(A.home, v.path)}”`, false), choice("Everywhere", true));
	}
}
/** The path row becomes a field to type a path into. */
function typePath() {
	const path = $("path");
	if (path.querySelector("input")) return;
	const input = h("input", {
		type: "text",
		value: where(A.view.path),
		"aria-label": "Go to a folder",
		spellcheck: false,
		autocomplete: "off"
	});
	let over = false;
	const end = () => {
		if (over) return;
		over = true;
		input.remove();
		drawBar();
	};
	input.addEventListener("keydown", async (e) => {
		e.stopPropagation();
		if (e.key === "Escape") end(), files().focus();
		if (e.key === "Enter" && await goTyped(input.value)) end(), files().focus();
	});
	input.addEventListener("blur", end);
	path.replaceChildren(input);
	input.focus();
	input.select();
}
function label(item) {
	return h("span", { class: "label" }, searching() || inTheTrash() ? item.name : shownName(item.name));
}
function listRow(item) {
	const by = byOf(item);
	const name = h("span", { class: "c name" }, face(item, 18), h("span", { class: "words" }, label(item), item.draft ? h("span", { class: "tag" }, "Draft") : null));
	const sub = searching() ? `in ${where(dirOf(item.path))}${item.match === "content" && item.line ? `: ${item.line}` : ""}` : item.trashedFrom ? `was in ${where(dirOf(item.trashedFrom))}` : "";
	if (sub) name.querySelector(".words").append(h("span", { class: "sub" }, sub));
	return h("div", {
		class: `row${sub ? " tall" : ""}`,
		role: "row",
		"data-path": item.path,
		"data-kind": item.kind,
		draggable: true,
		"aria-selected": "false"
	}, name, h("span", { class: "c kind" }, kindOf(item, A.kinds)), h("span", { class: "c size" }, item.kind === "file" ? sizeWords(item.size) : ""), h("span", {
		class: "c changed",
		title: new Date(item.changed).toLocaleString()
	}, ago(item.changed)), h("span", { class: "c by" }, by ? zimmo.avatar(by, 16) : null, by ? h("span", {}, actorName(by)) : null));
}
function tile(item) {
	return h("div", {
		class: "tile",
		role: "gridcell",
		"data-path": item.path,
		"data-kind": item.kind,
		draggable: true,
		"aria-selected": "false",
		title: item.name
	}, face(item, 64), label(item));
}
function drawFiles() {
	const box = files();
	const top = box.scrollTop;
	const list = A.view.view === "list";
	box.className = list ? "as-list" : "as-icons";
	box.setAttribute("aria-label", searching() ? "What was found" : titleOf(A.home, A.view.path));
	const parts = [];
	if (list) {
		const head = h("div", {
			class: "head",
			role: "row"
		});
		for (const [by, words] of SORTS) {
			const on = A.view.sort.by === by;
			head.append(h("button", {
				type: "button",
				class: `c ${by === "madeBy" ? "by" : by}`,
				role: "columnheader",
				"aria-sort": on ? A.view.sort.dir === "asc" ? "ascending" : "descending" : void 0,
				onclick: () => setSort(by)
			}, words, on ? icon(A.view.sort.dir === "asc" ? "chevron-up" : "chevron-down", 11, 2.6) : null));
		}
		parts.push(head);
	}
	for (const group of A.groups) {
		if (group.label) parts.push(h("h3", { class: "group" }, group.label, h("span", {}, String(group.items.length))));
		if (list) parts.push(...group.items.map(listRow));
		else parts.push(h("div", {
			class: "tiles",
			role: "row"
		}, ...group.items.map(tile)));
	}
	if (!A.rows.length) {
		const words = A.loading ? "" : A.error ?? (searching() ? `Nothing found for “${A.view.query}”.` : A.view.filter === "agents" ? "Nothing here was made by an agent." : inTheTrash() ? "The Trash is empty." : "This folder is empty.");
		parts.push(h("p", { class: `empty${A.error ? " wrong" : ""}` }, words));
	}
	box.replaceChildren(...parts);
	box.scrollTop = top;
	drawSelection(false);
	if (A.renaming) drawRename();
	drawStatus();
}
function drawSelection(follow = true) {
	const chosen = new Set(A.sel.paths);
	for (const el of files().querySelectorAll("[data-path]")) {
		const on = chosen.has(el.dataset.path);
		el.classList.toggle("sel", on);
		el.setAttribute("aria-selected", String(on));
	}
	if (follow && A.sel.lead) rowOf(A.sel.lead)?.scrollIntoView({ block: "nearest" });
	drawStatus();
}
function drawStatus() {
	const n = A.rows.length;
	const chosen = selected();
	const size = chosen.reduce((sum, i) => sum + (i.kind === "file" ? i.size ?? 0 : 0), 0);
	const parts = [h("span", {}, [
		A.loading ? "Reading…" : count(n),
		chosen.length ? `${chosen.length} selected${size ? `, ${sizeWords(size)}` : ""}` : "",
		A.view.filter === "agents" ? "made by agents only" : ""
	].filter(Boolean).join(", "))];
	for (const up of A.uploads.values()) parts.push(h("span", { class: "up" }, `Bringing in ${up.name}`, h("progress", {
		max: up.total || 1,
		value: up.loaded
	})));
	parts.push(h("span", { class: "gap" }));
	if (inTheTrash() && n) parts.push(h("button", {
		type: "button",
		class: "btn small z-button z-small",
		id: "empty-trash",
		onclick: () => ask("Empty the Trash?", `${count(n)} will be deleted for good. This cannot be undone.`, "Empty the Trash", () => void purge())
	}, "Empty the Trash"));
	if (A.undo.length) parts.push(h("button", {
		type: "button",
		class: "btn small z-button z-small",
		id: "undo",
		title: `Take back ${A.undo.at(-1).words}`,
		onclick: () => void undo()
	}, icon("undo-2", 12, 2.2), "Undo"));
	$("status").replaceChildren(...parts);
}
/** The name of the item being renamed becomes a field, its name selected without the ending. */
function drawRename() {
	files().querySelector(".renaming")?.replaceWith();
	for (const el of files().querySelectorAll(".label[hidden]")) el.hidden = false;
	const item = A.renaming ? itemAt(A.renaming) : null;
	const row = item ? rowOf(item.path) : null;
	const words = row?.querySelector(".label");
	if (!item || !row || !words) return;
	const shown = shownName(item.name);
	const input = h("input", {
		type: "text",
		class: "renaming",
		value: shown,
		"aria-label": "Name",
		spellcheck: false,
		autocomplete: "off"
	});
	let over = false;
	const commit = async () => {
		if (over) return;
		over = true;
		const problem = await renameTo(item.path, input.value);
		if (problem) {
			say(problem);
			over = false;
			input.focus();
		}
	};
	input.addEventListener("keydown", (e) => {
		e.stopPropagation();
		if (e.key === "Enter") commit();
		if (e.key === "Escape") over = true, cancelRename(), files().focus();
	});
	input.addEventListener("blur", () => void commit());
	for (const type of [
		"pointerdown",
		"dblclick",
		"click"
	]) input.addEventListener(type, (e) => e.stopPropagation());
	words.hidden = true;
	words.after(input);
	row.draggable = false;
	input.focus();
	input.setSelectionRange(...renameRange(shown, item.kind !== "file"));
}
function fileMenu() {
	const items = selected();
	const one = items.length === 1 ? items[0] : null;
	const n = items.length;
	if (!n) return [
		{
			label: "New folder",
			icon: "folder-plus",
			keys: "⇧⌘N",
			off: !canWrite(),
			run: () => void newFolder()
		},
		...A.kinds.map((kind) => ({
			label: `New ${kindOf({
				name: `x${kind.ext}`,
				kind: "file",
				app: kind.app
			}, A.kinds).toLowerCase()}`,
			off: !canWrite(),
			run: () => void newFile(kind)
		})),
		"-",
		{
			label: "Paste",
			icon: "clipboard",
			keys: "⌘V",
			off: !A.carried || !canWrite(),
			run: () => A.carried && void put(A.carried, A.view.path)
		},
		{
			label: "Bring in files from the computer",
			icon: "upload",
			off: !canWrite(),
			run: () => $("picker").click()
		},
		"-",
		{
			label: "Get info",
			icon: "info",
			keys: "⌘I",
			off: searching(),
			run: () => showInfo(A.view.path)
		}
	];
	if (items.every((i) => inTrash(A.home, i.path))) return [
		{
			label: "Put back",
			icon: "corner-up-left",
			run: () => void putBack(items)
		},
		{
			label: "Quick look",
			icon: "eye",
			keys: "Space",
			off: !one,
			run: () => one && showLook(one.path)
		},
		{
			label: "Get info",
			icon: "info",
			keys: "⌘I",
			off: !one,
			run: () => one && showInfo(one.path)
		},
		"-",
		{
			label: "Delete for good",
			icon: "trash-2",
			run: () => ask(n === 1 ? `Delete ${items[0].name} for good?` : `Delete ${count(n)} for good?`, "This cannot be undone.", "Delete", () => void purge(items))
		}
	];
	const locked = items.some((i) => isStanding(A.home, i.path)) || items.some((i) => !writable(A.home, i.path));
	return [
		{
			label: "Open",
			keys: "⌘O",
			run: () => void open(items)
		},
		{
			label: "Quick look",
			icon: "eye",
			keys: "Space",
			off: !one,
			run: () => one && showLook(one.path)
		},
		{
			label: "Get info",
			icon: "info",
			keys: "⌘I",
			off: !one,
			run: () => one && showInfo(one.path)
		},
		"-",
		{
			label: "Rename",
			icon: "pencil-line",
			keys: "Return",
			off: !one || locked,
			run: () => rename(one.path)
		},
		{
			label: "Duplicate",
			icon: "copy-plus",
			keys: "⌘D",
			off: !writable(A.home, dirOf(items[0].path)),
			run: () => void duplicate(items)
		},
		{
			label: "Copy",
			icon: "copy",
			keys: "⌘C",
			run: () => document.execCommand("copy")
		},
		{
			label: "Cut",
			icon: "scissors",
			keys: "⌘X",
			off: locked,
			run: () => document.execCommand("cut")
		},
		{
			label: "Paste into this folder",
			icon: "clipboard",
			keys: "⌘V",
			off: !A.carried || !canWrite(),
			run: () => A.carried && void put(A.carried, A.view.path)
		},
		"-",
		{
			label: "Download",
			icon: "download",
			off: items.every((i) => i.kind !== "file"),
			run: () => void download(items)
		},
		"-",
		{
			label: "Move to the Trash",
			icon: "trash-2",
			keys: "⌘⌫",
			off: locked,
			run: () => void trash(items)
		}
	];
}
function pointer() {
	const box = files();
	const pathAt = (target) => target?.closest?.("[data-path]")?.dataset.path ?? null;
	let narrow = null;
	box.addEventListener("pointerdown", (e) => {
		if (e.button !== 0 || e.target.closest("input, .head, button")) return;
		const path = pathAt(e.target);
		box.focus({ preventScroll: true });
		if (A.renaming) return;
		narrow = null;
		if (path) {
			const mods = {
				toggle: cmd(e),
				extend: e.shiftKey
			};
			const stay = !mods.toggle && !mods.extend ? keepIfSelected(A.sel, path) : null;
			if (stay) narrow = A.sel.paths.length > 1 ? path : null;
			select(stay ?? click(A.sel, order(), path, mods));
			return;
		}
		const before = cmd(e) || e.shiftKey ? [...A.sel.paths] : [];
		if (!before.length) select(NONE);
		const origin = box.getBoundingClientRect();
		const at = (ev) => [ev.clientX - origin.left + box.scrollLeft, ev.clientY - origin.top + box.scrollTop];
		const [x0, y0] = at(e);
		const boxes = /* @__PURE__ */ new Map();
		for (const el of box.querySelectorAll("[data-path]")) {
			const r = el.getBoundingClientRect();
			boxes.set(el.dataset.path, {
				left: r.left - origin.left + box.scrollLeft,
				top: r.top - origin.top + box.scrollTop,
				right: r.right - origin.left + box.scrollLeft,
				bottom: r.bottom - origin.top + box.scrollTop
			});
		}
		let band = null;
		const move = (ev) => {
			if (ev.buttons === 0) return end();
			const [x, y] = at(ev);
			if (!band && Math.hypot(x - x0, y - y0) < 4) return;
			band ??= box.appendChild(h("div", {
				class: "band",
				"aria-hidden": "true"
			}));
			const drag = boxOf(x0, y0, x, y);
			band.style.cssText = `left:${drag.left}px;top:${drag.top}px;width:${drag.right - drag.left}px;height:${drag.bottom - drag.top}px`;
			const paths = marquee(order(), boxes, drag, before, before.length > 0);
			select({
				paths,
				anchor: paths[0] ?? null,
				lead: paths.at(-1) ?? null
			});
		};
		const end = () => {
			band?.remove();
			box.removeEventListener("pointermove", move);
			box.removeEventListener("pointerup", end);
			box.removeEventListener("pointercancel", end);
		};
		box.setPointerCapture(e.pointerId);
		box.addEventListener("pointermove", move);
		box.addEventListener("pointerup", end);
		box.addEventListener("pointercancel", end);
	});
	box.addEventListener("click", (e) => {
		const path = pathAt(e.target);
		if (path && narrow === path && !cmd(e) && !e.shiftKey) select(click(A.sel, order(), path));
		narrow = null;
	});
	box.addEventListener("dblclick", (e) => {
		const path = pathAt(e.target);
		const item = path ? itemAt(path) : null;
		if (item && !A.renaming && !cmd(e) && !e.shiftKey) open([item]);
	});
	box.addEventListener("contextmenu", (e) => {
		e.preventDefault();
		const path = pathAt(e.target);
		if (path && !A.sel.paths.includes(path)) select(click(A.sel, order(), path));
		if (!path) select(NONE);
		menu(fileMenu(), e.clientX, e.clientY);
	});
}
function dragging() {
	let lit = null;
	const light = (el) => {
		if (lit === el) return;
		lit?.classList.remove("drop");
		lit = el;
		lit?.classList.add("drop");
	};
	/** The folder a drop here would go into, and the element that shows it. */
	const target = (e) => {
		const el = e.target;
		const place = el?.closest?.("[data-drop]");
		if (place) return {
			dir: place.dataset.drop,
			el: place
		};
		const row = el?.closest?.("[data-path][data-kind=\"folder\"]");
		if (row && !inTheTrash()) return {
			dir: row.dataset.path,
			el: row
		};
		if (el?.closest?.("#files") && !searching()) return {
			dir: A.view.path,
			el: files()
		};
		return null;
	};
	const ours = (e) => e.dataTransfer?.types.includes("application/x-zimmo-files+json") ?? false;
	const theirs = (e) => e.dataTransfer?.types.includes("Files") ?? false;
	document.addEventListener("dragstart", (e) => {
		const path = e.target.closest?.("[data-path]")?.dataset.path;
		if (!path || !e.dataTransfer || A.renaming) return e.preventDefault();
		const paths = A.sel.paths.includes(path) ? A.sel.paths : [path];
		const carried = {
			op: "cut",
			paths
		};
		e.dataTransfer.setData(FILES_TYPE, encode(carried));
		e.dataTransfer.setData("text/plain", asText(carried));
		e.dataTransfer.effectAllowed = "copyMove";
		dragged = carried;
		if (paths.length > 1) {
			const ghost = h("div", { class: "ghost" }, count(paths.length));
			document.body.append(ghost);
			e.dataTransfer.setDragImage(ghost, 12, 12);
			setTimeout(() => ghost.remove());
		}
	});
	document.addEventListener("dragend", () => (dragged = null, light(null)));
	document.addEventListener("dragover", (e) => {
		if (!ours(e) && !theirs(e)) return;
		const to = target(e);
		const own = dragged && to && (dragged.paths.includes(to.dir) || !e.altKey && to.el === files() && dragged.paths.every((p) => dirOf(p) === to.dir));
		if (!to || own || !writable(A.home, to.dir) || to.dir === trashOf(A.home)) return light(null);
		e.preventDefault();
		e.dataTransfer.dropEffect = theirs(e) || e.altKey ? "copy" : "move";
		light(to.el);
	});
	document.addEventListener("dragleave", (e) => e.relatedTarget === null && light(null));
	document.addEventListener("drop", (e) => {
		const to = target(e);
		light(null);
		if (!to || !ours(e) && !theirs(e)) return;
		e.preventDefault();
		const carried = decode(e.dataTransfer?.getData(FILES_TYPE));
		if (carried) return void put({
			op: e.altKey ? "copy" : "cut",
			paths: carried.paths
		}, to.dir);
		const brought = [...e.dataTransfer?.files ?? []];
		if (brought.length) bringIn(brought, to.dir);
	});
}
var dragged = null;
function clipboard() {
	const inField = (e) => !!e.target.closest?.("input, textarea");
	const take = (e, op) => {
		if (inField(e) || !A.sel.paths.length) return;
		e.preventDefault();
		if (op === "cut" && selected().some((i) => isStanding(A.home, i.path) || !writable(A.home, i.path))) return say("That cannot be moved");
		A.carried = {
			op,
			paths: [...A.sel.paths]
		};
		e.clipboardData?.setData(FILES_TYPE, encode(A.carried));
		e.clipboardData?.setData("text/plain", asText(A.carried));
		say(`${count(A.carried.paths.length)} ${op === "cut" ? "ready to move" : "copied"}`);
	};
	addEventListener("copy", (e) => take(e, "copy"));
	addEventListener("cut", (e) => take(e, "cut"));
	addEventListener("paste", (e) => {
		if (inField(e)) return;
		e.preventDefault();
		const brought = [...e.clipboardData?.files ?? []];
		if (brought.length) return void bringIn(brought);
		const carried = decode(e.clipboardData?.getData("application/x-zimmo-files+json")) ?? A.carried;
		if (!carried) return say("Nothing to paste");
		if (!canWrite()) return say("Nothing can be put here");
		put(carried, A.view.path);
	});
}
function startView() {
	buildBar();
	pointer();
	dragging();
	clipboard();
	const picker = $("picker");
	picker.addEventListener("change", () => {
		bringIn([...picker.files ?? []]);
		picker.value = "";
	});
	$("path").addEventListener("dblclick", (e) => !e.target.closest("button") && typePath());
	on((what) => {
		if (what === "files") drawFiles();
		else if (what === "selection") drawSelection();
		else if (what === "status") drawStatus();
		else if (what === "rename") drawRename();
		else if (what === "view") {
			drawSide();
			drawBar();
			if (files().className === "as-list" !== (A.view.view === "list")) drawFiles();
		}
	});
	drawSide();
	drawBar();
	drawFiles();
}
// src/main.ts
var typed = "";
var typedAt = 0;
/** How many tiles there are in a row of the icons, read off where they are drawn. */
function columns() {
	const tiles = [...document.querySelectorAll("#files .tile")];
	if (tiles.length < 2) return 1;
	const top = tiles[0].offsetTop;
	const n = tiles.findIndex((t) => t.offsetTop !== top);
	return n < 0 ? tiles.length : n;
}
function key(e) {
	if (e.target.closest?.("input, textarea, select") || menuOpen() || document.querySelector(".ask")) return;
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	const mod = cmd(e);
	const done = () => e.preventDefault();
	const rows = order();
	const at = leadIndex(A.sel, rows);
	if (lookOpen()) {
		if (k === " " || k === "Escape") return done(), closeLook();
		if (k === "ArrowDown" || k === "ArrowRight") return done(), lookStep(1);
		if (k === "ArrowUp" || k === "ArrowLeft") return done(), lookStep(-1);
		if (k === "Enter") return done(), closeLook(), void open();
		return;
	}
	if (mod && k === "z") return done(), void undo();
	if (mod && k === "a") return done(), select(all(rows));
	if (mod && k === "f") return done(), $("bar").querySelector("input")?.focus();
	if (mod && k === "i") return done(), void showInfo(A.sel.lead ?? A.view.path);
	if (mod && k === "d") return done(), void (selected().length && duplicate());
	if (mod && k === "o") return done(), void open();
	if (mod && e.shiftKey && k === "n") return done(), void newFolder();
	if (mod && e.shiftKey && k === "g") return done(), typePath();
	if (mod && k === "1") return done(), setView("list");
	if (mod && k === "2") return done(), setView("icons");
	if (mod && k === "[") return done(), back();
	if (mod && k === "]") return done(), forward();
	if (mod && k === "ArrowUp") return done(), up();
	if (mod && k === "ArrowDown") return done(), void open();
	if (mod && k === "Backspace" || k === "Delete") {
		done();
		const items = selected();
		if (!items.length) return;
		if (inTheTrash()) return ask(items.length === 1 ? `Delete ${items[0].name} for good?` : `Delete ${count(items.length)} for good?`, "This cannot be undone.", "Delete", () => void purge(items));
		trash(items);
		return;
	}
	if (mod) return;
	if (k === "Escape") {
		if (infoOpen()) return closeInfo();
		if (searching()) return search("");
		return select(NONE);
	}
	if (k === " ") return done(), void (A.sel.lead && showLook());
	if (k === "Enter") return done(), inTheTrash() ? void putBack() : rename();
	if (k === "F2") return done(), rename();
	if (k === "Home") return done(), select(move(A.sel, rows, 0, e.shiftKey));
	if (k === "End") return done(), select(move(A.sel, rows, rows.length - 1, e.shiftKey));
	if (k.startsWith("Arrow")) {
		done();
		if (A.view.view === "icons" && !searching()) return select(move(A.sel, rows, gridStep(at, k, columns(), rows.length), e.shiftKey));
		if (k === "ArrowDown") return select(move(A.sel, rows, at + 1, e.shiftKey));
		if (k === "ArrowUp") return select(move(A.sel, rows, at < 0 ? rows.length - 1 : at - 1, e.shiftKey));
		return;
	}
	if (e.key.length === 1 && !e.altKey) {
		const now = Date.now();
		typed = now - typedAt > 900 ? e.key : typed + e.key;
		typedAt = now;
		const found = typeAhead(A.rows.map((i) => shownName(i.name)), typed, at);
		if (found >= 0) select(move(A.sel, rows, found));
	}
}
start().then(() => {
	startView();
	addEventListener("keydown", key);
	on((what) => what === "selection" && infoFollows());
	if (innerWidth < 520) document.body.classList.add("no-side");
	zimmo.onAction("up", () => void up());
	zimmo.onAction("back", () => void back());
	zimmo.onAction("forward", () => void forward());
	zimmo.onAction("quick_look", async (input) => {
		if (input.close) return closeLook(), { value: { shown: null } };
		const path = typeof input.path === "string" ? input.path : A.sel.lead ?? void 0;
		return { value: {
			path: path ?? null,
			shows: await showLook(path)
		} };
	});
	zimmo.onAction("info", async (input) => ({ value: await showInfo(typeof input.path === "string" ? input.path : A.sel.lead ?? A.view.path) }));
	zimmo.onAction("refresh", async () => {
		await load();
		return { value: {
			path: A.view.path,
			names: A.rows.map((i) => i.name),
			writable: canWrite()
		} };
	});
	if (document.hasFocus() || navigator.userActivation?.isActive) $("files").focus({ preventScroll: true });
});
