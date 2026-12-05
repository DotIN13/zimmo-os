// What the window holds and what the person can do with it. The view (the folder shown, its
// order, what is selected) is the window's state in the Core, so an agent and a second screen see
// it; the folder's content is read through the shell; every file command is one call the shell
// checks against this app's capabilities before the Core runs it as the person.

import { host, onFiles, upload, type HostError } from "./host.ts";
import type { Creatable, Item } from "./model/kinds.ts";
import { count, shownName } from "./model/kinds.ts";
import { baseOf, dirOf, inside, inTrash, isStanding, join, tilde, trashOf, typedPath, writable } from "./model/paths.ts";
import { copyName, freeName, nameProblem } from "./model/names.ts";
import { arranged, flat, type GroupOf } from "./model/sort.ts";
import { NONE, kept, selOf, type Sel } from "./model/selection.ts";
import { backOps, describe, filterOps, forwardOps, goOps, groupOps, historyAfter, searchOps, selectOps, sortOps, upOps, viewOps, whole, type Filter, type Group, type Raw, type SortBy, type SortDir, type View, type ViewKind } from "./model/state.ts";
import { plan, type Carried } from "./model/clipboard.ts";
import type { Op } from "./zimmo.d.ts";
import { fail, say } from "./dom.ts";

/** One step that can be taken back: what was done, and how to undo it. */
interface Done {
	words: string;
	back: () => Promise<unknown>;
}

export const A = {
	home: "/",
	view: whole(null) as View,
	/** what the folder holds, or what the search found */
	items: [] as Item[],
	groups: [] as GroupOf[],
	/** the rows in the order they are shown */
	rows: [] as Item[],
	sel: NONE as Sel,
	kinds: [] as Creatable[],
	loading: true,
	/** why the folder cannot be shown */
	error: null as string | null,
	/** the path whose name is being typed */
	renaming: null as string | null,
	/** files on their way in from the computer */
	uploads: new Map<string, { name: string; loaded: number; total: number }>(),
	undo: [] as Done[],
	/** cut or copied in this window, for its own Paste */
	carried: null as Carried | null,
};

export type What = "files" | "selection" | "view" | "status" | "rename";
const hearers = new Set<(what: What) => void>();
export const on = (fn: (what: What) => void) => void hearers.add(fn);
const tell = (what: What) => hearers.forEach((fn) => fn(what));

export const searching = () => A.view.query.trim() !== "";
export const inTheTrash = () => A.view.path === trashOf(A.home);
export const canWrite = () => writable(A.home, A.view.path) && !inTheTrash() && !inTrash(A.home, A.view.path) && !searching();
export const selected = () => A.rows.filter((i) => A.sel.paths.includes(i.path));
export const itemAt = (path: string) => A.rows.find((i) => i.path === path) ?? null;
export const order = () => A.rows.map((i) => i.path);
export const where = (path: string) => tilde(A.home, path);

// ── the state ────────────────────────────────────────────────────────────────

/** A change of the view, written to the Core. The page shows it at once. */
export function change(ops: Op[]) {
	if (!ops.length) return;
	const before = A.view;
	zimmo.change(ops).catch(fail);
	took(before, whole(zimmo.state as Raw));
}

/** The state moved, by this page or by someone else: show what differs. */
function took(before: View, now: View, others = false) {
	A.view = now;
	const reread = before.path !== now.path || before.query !== now.query || before.everywhere !== now.everywhere;
	if (others || reread) {
		const same = now.selection.length === A.sel.paths.length && now.selection.every((p, i) => p === A.sel.paths[i]);
		if (!same) A.sel = selOf(now.selection);
	}
	if (reread) {
		A.renaming = null;
		void load(true);
	} else if (before.sort.by !== now.sort.by || before.sort.dir !== now.sort.dir || before.group !== now.group || before.filter !== now.filter) arrange();
	tell("view");
	if (!reread) tell("selection");
}

function arrange() {
	A.groups = arranged(A.items, { sort: A.view.sort, group: searching() ? "none" : A.view.group, filter: A.view.filter, actor: (id) => zimmo.actor(id), made: A.kinds });
	A.rows = flat(A.groups);
	tell("files");
}

let reads = 0;
/** Reads the folder (or runs the search) again. `fresh`: another folder, so what was shown goes first. */
export async function load(fresh = false) {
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
		A.error = (err as HostError).code === "not_found" ? "This folder is not there any more." : ((err as Error).message ?? "This folder cannot be shown.");
	}
	A.loading = false;
	arrange();
	// what is gone is no longer selected
	const now = kept(A.sel, order());
	if (now.paths.length !== A.sel.paths.length) select(now);
	else tell("selection");
}

let again = 0;
/** Something changed somewhere: read again soon, once, if it could be shown here. */
function changedSomewhere(path: string) {
	const shown = searching() || !path || dirOf(path) === A.view.path || path === A.view.path || A.rows.some((i) => i.path === path);
	if (!shown) return;
	clearTimeout(again);
	again = window.setTimeout(() => void load(), 140);
}

// ── selecting ────────────────────────────────────────────────────────────────

let writeSel = 0;
/** What is selected, shown at once and written to the state a moment later (a dragged rectangle changes it many times). */
export function select(sel: Sel) {
	A.sel = sel;
	tell("selection");
	clearTimeout(writeSel);
	writeSel = window.setTimeout(() => {
		const held = whole(zimmo.state as Raw).selection;
		if (held.length !== A.sel.paths.length || held.some((p, i) => p !== A.sel.paths[i])) zimmo.change(selectOps(A.sel.paths)).catch(() => {});
	}, 160);
}

// ── getting around ───────────────────────────────────────────────────────────

export const go = (path: string) => change(goOps(A.view, path));
export const back = () => change(backOps(A.view));
export const forward = () => change(forwardOps(A.view));
export const up = () => change(upOps(A.view));
export const setView = (v: ViewKind) => change(viewOps(v));
export const setGroup = (g: Group) => change(groupOps(g));
export const setFilter = (f: Filter) => change(filterOps(f));
export const setSort = (by: SortBy, dir?: SortDir) => change(sortOps(A.view, by, dir));
export const search = (query: string, everywhere?: boolean) => change(searchOps(query, everywhere));

/** Goes where the person typed, when it is a folder; opens it when it is a file. */
export async function goTyped(typed: string): Promise<boolean> {
	const path = typedPath(A.home, A.view.path, typed);
	if (!path) return say("That is not a path"), false;
	try {
		const meta = await host.meta(path);
		if (meta.kind === "file") await host.open(path);
		else go(path);
		return true;
	} catch (err) {
		say((err as HostError).code === "not_found" ? `There is nothing at ${where(path)}` : (err as Error).message);
		return false;
	}
}

/** Opens what is selected: a folder here, anything else in its app. */
export async function open(items = selected()) {
	const folder = items.length === 1 && items[0]!.kind !== "file" ? items[0]! : null;
	if (folder) return go(folder.path);
	for (const item of items.filter((i) => i.kind === "file").slice(0, 8)) {
		if (inTrash(A.home, item.path)) return say("Put it back to open it");
		await host.open(item.path).catch(fail);
	}
}

// ── doing ────────────────────────────────────────────────────────────────────

const names = () => A.items.map((i) => i.name);
const done = (step: Done) => {
	A.undo.push(step);
	if (A.undo.length > 30) A.undo.shift();
	tell("status");
};

/** Runs file calls one after another; says what failed, and reads the folder again. */
async function run(jobs: (() => Promise<unknown>)[]): Promise<number> {
	let ok = 0;
	let wrong: unknown = null;
	for (const job of jobs) {
		try {
			await job();
			ok++;
		} catch (err) {
			wrong ??= err;
		}
	}
	if (wrong) fail(wrong);
	await load();
	return ok;
}

/** A new folder here, its name ready to be typed. */
export async function newFolder() {
	if (!canWrite()) return say("Nothing can be made here");
	try {
		const made = await host.mkdir(join(A.view.path, freeName(names(), "New folder")));
		await load();
		select(selOf([made.path]));
		done({ words: "the new folder", back: () => host.trash(made.path) });
		rename(made.path);
	} catch (err) {
		fail(err);
	}
}

/** A new file of a kind some app makes, its name ready to be typed. */
export async function newFile(kind: Creatable) {
	if (!canWrite()) return say("Nothing can be made here");
	try {
		const made = await host.create(join(A.view.path, freeName(names(), `Untitled${kind.ext}`)));
		await load();
		select(selOf([made.path]));
		done({ words: "the new file", back: () => host.trash(made.path) });
		rename(made.path);
	} catch (err) {
		fail(err);
	}
}

/** Starts typing a name in place. */
export function rename(path = A.sel.lead) {
	const item = path ? itemAt(path) : null;
	if (!item) return;
	if (isStanding(A.home, item.path)) return say(`${item.name} is one of ZimmoOS's own folders and keeps its name`);
	if (!writable(A.home, item.path) || inTrash(A.home, item.path)) return say("That name cannot be changed here");
	A.renaming = item.path;
	tell("rename");
}

/** The name typed is given. Answers why not, when it cannot be. */
export async function renameTo(path: string, typed: string): Promise<string | null> {
	const item = itemAt(path);
	if (!item) return null;
	// an ending the list does not show stays, unless the person typed one
	const hidden = item.name.slice(shownName(item.name).length);
	const name = hidden && !typed.includes(".") ? typed.trim() + hidden : typed.trim();
	if (name === item.name) return (A.renaming = null), tell("rename"), null;
	const problem = nameProblem(name);
	if (problem) return problem;
	if (A.items.some((i) => i.path !== path && i.name.toLowerCase() === name.toLowerCase())) return `There is already a ${name} here`;
	try {
		const moved = await host.rename(path, name);
		A.renaming = null;
		A.sel = kept(A.sel, [moved.path], new Map([[path, moved.path]]));
		done({ words: `the new name of ${name}`, back: () => host.rename(moved.path, item.name) });
		await load();
		select(selOf([moved.path]));
		return null;
	} catch (err) {
		return (err as Error).message;
	}
}

export function cancelRename() {
	A.renaming = null;
	tell("rename");
}

export async function duplicate(items = selected()) {
	const used = new Set(names());
	const made: string[] = [];
	await run(
		items.map((item) => async () => {
			const name = copyName(used, item.name);
			used.add(name);
			made.push((await host.copy(item.path, join(dirOf(item.path), name))).path);
		}),
	);
	if (!made.length) return;
	select(selOf(made));
	done({ words: count(made.length, "copy", "copies"), back: () => Promise.all(made.map((p) => host.trash(p))) });
}

/** To the Trash, from where each can be put back. */
export async function trash(items = selected()) {
	const fixed = items.find((i) => isStanding(A.home, i.path));
	if (fixed) return say(`${fixed.name} is one of ZimmoOS's own folders and stays`);
	const gone: string[] = [];
	await run(items.map((item) => async () => void gone.push((await host.trash(item.path)).trashed)));
	if (!gone.length) return;
	say(`${count(gone.length)} moved to the Trash`);
	done({ words: `${count(gone.length)} in the Trash`, back: () => Promise.all(gone.map((p) => host.putBack(p))) });
}

export async function putBack(items = selected()) {
	const n = await run(items.map((item) => () => host.putBack(item.path)));
	if (n) say(`${count(n)} put back`);
}

/** Deleted for good: one thing in the Trash, or all of it. Call it inside the press that agreed. */
export async function purge(items?: Item[]) {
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
export async function put(carried: Carried, dir: string) {
	if (!writable(A.home, dir) || inside(dir, trashOf(A.home))) return say(dir === trashOf(A.home) ? "Move things to the Trash by deleting them" : "Nothing can be put there");
	let taken: string[];
	try {
		taken = dir === A.view.path && !searching() ? names() : (await host.list(dir)).items.map((i) => i.name);
	} catch (err) {
		return fail(err);
	}
	const { steps, refused } = plan(carried, dir, taken);
	const fixed = carried.op === "cut" ? steps.find((s) => isStanding(A.home, s.from)) : undefined;
	if (fixed) return say(`${baseOf(fixed.from)} is one of ZimmoOS's own folders and stays where it is`);
	const made: { from: string; to: string }[] = [];
	await run(steps.map((s) => async () => void made.push({ from: s.from, to: (s.do === "move" ? await host.move(s.from, s.to) : await host.copy(s.from, s.to)).path })));
	if (refused[0]) say(refused[0].why);
	if (!made.length) return;
	if (carried.op === "cut") {
		if (A.carried === carried) A.carried = null;
		done({ words: `the move of ${count(made.length)}`, back: () => Promise.all(made.map((m) => host.move(m.to, m.from))) });
	} else done({ words: count(made.length, "copy", "copies"), back: () => Promise.all(made.map((m) => host.trash(m.to))) });
	if (dir === A.view.path) select(selOf(made.map((m) => m.to)));
	else say(`${count(made.length)} ${carried.op === "cut" ? "moved" : "copied"} to ${baseOf(dir) || "/"}`);
}

/** Takes back the last thing done here. */
export async function undo() {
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
export async function bringIn(files: File[], dir = A.view.path) {
	if (!writable(A.home, dir) || inside(dir, trashOf(A.home))) return say("Nothing can be put there");
	const made: string[] = [];
	await Promise.all(
		files.slice(0, 200).map(async (file, n) => {
			const token = `${Date.now()}-${n}`;
			A.uploads.set(token, { name: file.name, loaded: 0, total: file.size });
			tell("status");
			try {
				made.push(
					(
						await upload(dir, file, (loaded, total) => {
							A.uploads.set(token, { name: file.name, loaded, total });
							tell("status");
						})
					).path,
				);
			} catch (err) {
				fail(err);
			}
			A.uploads.delete(token);
			tell("status");
		}),
	);
	await load();
	if (!made.length) return;
	if (dir === A.view.path) select(selOf(made));
	done({ words: `${count(made.length)} brought in`, back: () => Promise.all(made.map((p) => host.trash(p))) });
}

export async function download(items = selected()) {
	for (const item of items.filter((i) => i.kind === "file").slice(0, 20)) await host.download(item.path).catch(fail);
	if (items.some((i) => i.kind !== "file")) say("Only files can be downloaded, not folders");
}

// ── start ────────────────────────────────────────────────────────────────────

export async function start() {
	const init = await zimmo.ready;
	A.home = init.home;
	A.view = whole(init.state as Raw);
	A.sel = selOf(A.view.selection);
	zimmo.expose({ schema: true, describe: (state) => describe(state as Raw, A.home) });
	zimmo.onChange((_ops, info) => {
		if (info.own) return;
		const before = A.view;
		const now = whole(info.state as Raw);
		took(before, now, true);
		// someone changed the folder without saying where from: this page writes the way back
		const way = historyAfter(before, now);
		if (way.length) zimmo.change(way).catch(() => {});
	});
	onFiles(changedSomewhere);
	host.kinds().then(
		(got) => {
			A.kinds = got.kinds;
			arrange();
		},
		() => {},
	);
	await load(true);
}
