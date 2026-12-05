// The calls a window's page may ask of the shell (spec §3.4), and the check each one passes first.
//
// A page is sandboxed: it reaches other files only by asking the shell, which carries the call to
// the Core as the person. So the shell is where an app's capabilities are held against what its
// page asks for. Nothing here trusts the page: every path is made canonical and checked against
// the app's manifest before the Core hears of it, and what cannot be undone needs the person's
// own click. frames.ts gives this module the window and the browser's part (pictures, downloads);
// it has no other tie to the page, so the checks run as they are in a test (host-calls.test.ts).
//
// `ctx` is the window that asks:
//   capabilities   the app's, from its manifest: "fs.read:~", "fs.write:~/Documents", "zimmo.open"
//   appName, home, file (the window's own file), focused (the person is in this window)
//   gesture        true: the call came with a real click or key press; false: it did not;
//                  null: this browser cannot tell
//   apps           the installed apps, as the mirror lists them
//   call(tool, input)   one call to the Core as the person
//   shell          what only the browser can do: thumbnail, download, upload, confirm, view, window
//
// The calls, and what each needs (read: fs.read covering the path, or the path in /System;
// write: fs.write covering the path, and the path not one the system keeps for itself):
//
//   list { path }                 read     what is in a folder
//   meta { path }                 read     one file's facts, and the apps that could open it
//   peek { path }                 read     the start of a text file, for a preview
//   picture { path, max }         read     a small picture of a picture, as a data address
//   versions { path }             read     a file's history
//   search { query, in }          read     names and text under a folder
//   kinds                         read     the kinds of file the installed apps make new ones of
//   download { path }             read     hands a file to the computer
//   open { path }                 zimmo.open
//   mkdir { path }                write    a new folder
//   create { path }               write    a new file of the kind its ending names; never over one that is there
//   import { dir, name, blob }    write    a file from the computer, under a free name
//   rename { path, name }         write    both the old and the new path
//   move { from, to }             write    both ends
//   copy { from, to }             read `from`, write `to`
//   trash { path }                write    to the Trash, from where it can be put back
//   putBack { path }              write    the Trash, and the place it goes back to (the Core checks that one)
//   purge { path? }               write    the Trash; only from the focused window, only with a real click
//   bind { path, app }            write    which app a file opens in
//   revert { path, version }      write    back to an earlier version (a new version, so it can be undone)
//
//   and for any app, on its own window and file:
//   write { base64 }, history, restore { version }     the window's own file
//   layout { set? }                                    the app's side panel widths on this machine (panels.js); free
//   saveBeside { name, base64 | text }                  a new file beside the window's own, under a free name;
//                                                       refused when the browser says there was no click
//   download { name, base64 | text }                    bytes the page made, to the computer; the same
//   undoChange { version }                              takes back one change of the window's own file that an
//                                                       agent made: the Undo the Core offered with it, else the
//                                                       task it belongs to, as a whole (U1)
//   window                                              this window's facts: its network switch, focus, title
//   view { set? }                                       small view settings kept by this browser for the file
//
//   and for the app that holds shell.customize (Settings):
//   system                                              the person, the workspaces, the installed apps, the agents
//   person { name?, securityImage?, avatar?, password? } the person's own account; needs a real click, and for a
//                                                       new password the current one (the Core checks it)
//   keys { do?, … }                                     the person's keys to other services: with no `do`, the
//                                                       store without its values; else open, close, keep, set,
//                                                       remove or say, each from the focused window with a real
//                                                       click. No call gives a key's value back.
//   cloud { do?, … }                                    this ZimmoOS's account with Zimmo Cloud: with no `do`, its
//                                                       standing and whether the cloud answers; else set (the
//                                                       cloud's address), signin, signout, rename, check, folders
//                                                       (which of them sync here), sync (one round now), or page
//                                                       (opens the account page in a new tab). Each change from
//                                                       the focused window with a real click.
//
//   computer.choose { pick?, multiple?, title?, lead?, button?, start? }
//                                                       the shell's chooser over the computer ZimmoOS runs on
//                                                       (ui/ComputerChooser.tsx): answers { paths } as the person
//                                                       chose them, or { paths: null } when they cancel. From the
//                                                       focused window with a real click. Only paths come back;
//                                                       reading them is the agents' sandbox's business, not the app's.
//
//   and for any app, about the keys its own manifest asks for (secret:<name>):
//   secrets                                             [{ name, there, open }]: whether each can be used now
//
//   and for an app that holds device.microphone, in the focused window, at a click:
//   sound.open                                          the microphone and the speakers, lent to the window
//
// Never, whatever an app holds: a path with ".." or the Core's own ".zimmo" in it, a write under
// /System or under ~/Settings, a name that starts with a dot, and moving, renaming or deleting the
// home folder or one of its standing folders (Desktop, Documents, Pictures, Agents, Apps, Drafts,
// Trash, Settings, Shared with me).

import type { App } from "../core/types.ts";

/** The window that asks, and what only the shell around it can do. */
export interface HostContext {
	capabilities: string[];
	appName?: string | null;
	home: string;
	file: string;
	focused: boolean;
	gesture: boolean | null;
	apps: Pick<App, "id" | "ref" | "name" | "icon" | "disabled" | "opens" | "creates">[];
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	call: (tool: string, input?: Record<string, unknown>) => Promise<any>;
	shell: {
		thumbnail: (path: string, max: number) => Promise<string>;
		download: (what: { path?: string; name: string; base64?: string; text?: string; type?: string }) => unknown;
		upload: (dir: string, name: string, blob: Blob, token?: unknown) => Promise<unknown>;
		/** bytes for the window's own file to name in its state */
		keep: (path: string, blob: Blob) => Promise<unknown>;
		/** the password of the locked PDF the window's file holds */
		unlock: (path: string, password: string) => Promise<unknown>;
		confirm: (text: string) => Promise<boolean>;
		/** what the shell is made of, for the app that sets it up */
		system: () => unknown;
		/** the notifications the person has, as the mirror holds them */
		notices: () => { id: string; answer?: unknown; data?: { undo?: { path?: string; rev?: number } | null } | null }[];
		/** the person's own account, changed through the Core's own door */
		person: (patch: Record<string, unknown>) => Promise<unknown>;
		/** this ZimmoOS's account with Zimmo Cloud, through the person's own door; `page` opens the account page */
		cloud: (body?: Record<string, unknown>) => Promise<unknown>;
		openCloud: () => Promise<unknown>;
		/** the person's keys to other services, through their door: the store without its values */
		keys: (body?: Record<string, unknown>) => Promise<{ there?: boolean; open?: boolean; keys?: { name: string }[] }>;
		/** the chooser over the computer's own folders and files; null when the person cancels */
		chooseOnComputer: (opts: { pick?: "folder" | "file" | "any"; multiple?: boolean; title?: string; lead?: string; button?: string; start?: string }) => Promise<string[] | null>;
		window: () => unknown;
		view: { get: () => unknown; set: (value: unknown) => void };
		/** the same, kept for the window's app rather than its file */
		appView: { get: () => unknown; set: (value: unknown) => void };
		/** the agents on this desktop as the mirror has them, and the models an agent may run on */
		agents: () => { id: string; name: string; role: string | null; status: string; state: string; model: string | null; app?: string | null; tasks: string[] }[];
		models: () => string[];
		/** whether this window's page is told what happens among the workers */
		watchWorkers: (on: boolean) => void;
		/** the microphone and the speakers, lent to this window (sound.ts) */
		sound: () => Promise<{ hears: boolean; why: string }>;
	};
	/** the id of the window's app */
	appId?: string | null;
}

/** What a page may send with a call: checked field by field below. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Args = Record<string, any>;

const STANDING = ["Desktop", "Documents", "Pictures", "Agents", "Apps", "Drafts", "Trash", "Settings", "Shared with me"];

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith("/") ? parent : parent + "/");
const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const extOf = (name: string) => (/\.[^./]+$/.exec(name)?.[0] ?? "").toLowerCase();

/** A path the page gave, made canonical; anything that could lead elsewhere is refused. */
export function cleanPath(home: string, given: unknown): string {
	if (typeof given !== "string" || !given || given.length > 4096) throw fail("invalid_state", "A path is needed");
	if (/[\u0000-\u001f\u007f]/.test(given)) throw fail("invalid_state", "A path cannot hold control characters");
	const full = given === "~" || given.startsWith("~/") ? home + given.slice(1) : given;
	if (!full.startsWith("/")) throw fail("invalid_state", "A path starts with / or ~");
	const parts = full.split("/").filter(Boolean);
	if (parts.some((s) => s === "." || s === "..")) throw fail("no_capability", `"${given}" would leave its folder; ".." is not allowed`);
	if (parts.some((s) => s === ".zimmo")) throw fail("no_capability", "That is ZimmoOS's own record, not a file of yours");
	return "/" + parts.join("/");
}

/** A name for a file or folder: one step of a path, shown in lists, never hidden. */
export function cleanName(given: unknown): string {
	if (typeof given !== "string" || !given.trim()) throw fail("invalid_state", "A name is needed");
	if (given.length > 200) throw fail("invalid_state", "That name is too long");
	if (/[\/\\\u0000-\u001f\u007f]/.test(given)) throw fail("invalid_state", "A name cannot hold a slash");
	if (given.startsWith(".")) throw fail("invalid_state", "A name cannot start with a dot");
	return given;
}

/** Does the app hold `name` for this path? "fs.read:~" covers the home and everything in it. */
/** The workers API is for an app that was given `workers`: nothing of it without. */
function needsWorkers(ctx: HostContext) {
	if (!appHolds(ctx, "workers")) throw fail("no_capability", `${ctx.appName ?? "This app"} may not talk to your agents: it does not hold "workers"`);
}
/** The worker a call names, by its id: one that is on this desktop. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function worker(ctx: HostContext, args: any): string {
	const id = String(args.worker ?? "");
	if (!ctx.shell.agents().some((a) => a.id === id)) throw fail("not_found", `There is no agent "${id}" on this desktop`);
	return id;
}

export function appHolds(ctx: Pick<HostContext, "capabilities" | "home">, name: string, path?: string): boolean {
	return (ctx.capabilities ?? []).some((cap) => {
		const at = cap.indexOf(":");
		if ((at < 0 ? cap : cap.slice(0, at)) !== name) return false;
		if (at < 0 || path === undefined) return true;
		const arg = cap.slice(at + 1);
		if (arg === "*") return true;
		const root = arg === "~" ? ctx.home : arg.startsWith("~/") ? ctx.home + arg.slice(1) : arg;
		return inside(path, root);
	});
}

export async function hostCall(ctx: HostContext, method: string, given: Args | null = {}): Promise<unknown> {
	const args: Args = given ?? {};
	const home = ctx.home;
	const who = ctx.appName ?? "This app";
	const bin = `${home}/Trash`;

	// ── the checks ──
	const reads = (given: unknown) => {
		const p = cleanPath(home, given);
		if (!appHolds(ctx, "fs.read", p) && !inside(p, "/System")) throw fail("no_capability", `${who} may not read ${p}`);
		return p;
	};
	const writes = (given: unknown) => {
		const p = cleanPath(home, given);
		if (!appHolds(ctx, "fs.write", p)) throw fail("no_capability", `${who} may not change ${p}`);
		if (inside(p, "/System")) throw fail("no_capability", "/System is read-only");
		if (inside(p, `${home}/Settings`)) throw fail("no_capability", "What is in Settings is changed in Settings");
		return p;
	};
	/** A path something new is put at: its name must be a fair one, and nothing is put into the Trash by hand. */
	const makes = (given: unknown) => {
		const p = writes(given);
		cleanName(baseOf(p));
		if (inside(p, bin)) throw fail("invalid_state", "Things reach the Trash by being deleted");
		if (p === home || !inside(p, home)) throw fail("no_capability", `${who} may not change ${p}`);
		return p;
	};
	/** A path that is taken from where it is: the home and its standing folders stay. */
	const takes = (given: unknown) => {
		const p = writes(given);
		if (p === home || STANDING.some((name) => p === `${home}/${name}`)) throw fail("no_capability", `${baseOf(p)} is one of ZimmoOS's own folders and stays where it is`);
		return p;
	};
	const clicked = (what: string) => {
		if (ctx.gesture === false) throw fail("needs_person", `${what} needs your own click`);
	};
	const exists = (p: string) =>
		ctx.call("file_meta", { path: p }).then(
			() => true,
			(err: { code?: string }) => {
				if (err.code === "not_found") return false;
				throw err;
			},
		);
	/** A name not yet used in a folder: "Note.md", "Note 2.md", … */
	const freeIn = async (dir: string, name: string) => {
		const taken = new Set<string>((await ctx.call("file_list", { path: dir })).items.map((i: { name: string }) => i.name.toLowerCase()));
		const ext = /\.[^.]+$/.exec(name)?.[0] ?? "";
		const stem = name.slice(0, name.length - ext.length);
		let candidate = name;
		for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem} ${n}${ext}`;
		return `${dir}/${candidate}`;
	};
	const bytesOf = (a: Args): { base64?: string; content?: string; size: number } => {
		if (typeof a.base64 === "string") return { base64: a.base64, size: Math.floor(a.base64.length * 0.75) };
		if (typeof a.text === "string") return { content: a.text, size: a.text.length };
		throw fail("invalid_state", "Give base64 or text");
	};

	switch (method) {
		// ── reading ──
		case "list":
			return ctx.call("file_list", { path: reads(args.path) });
		case "meta": {
			const meta = await ctx.call("file_meta", { path: reads(args.path) });
			if (meta.kind !== "file") return meta;
			const ext = extOf(meta.name);
			const fits = (o: { ext?: string; mime?: string }) => (o.ext && o.ext === ext) || (o.mime && meta.type && (o.mime === meta.type || (o.mime.endsWith("/*") && meta.type.startsWith(o.mime.slice(0, -1)))));
			return { ...meta, openers: (ctx.apps ?? []).filter((a) => !a.disabled && (a.opens ?? []).some(fits)).map((a) => ({ id: a.id, ref: a.ref, name: a.name, icon: a.icon })) };
		}
		case "peek": {
			const p = reads(args.path);
			try {
				const out = await ctx.call("file_read", { path: p });
				if (typeof out.content !== "string") return { path: p, type: out.type, version: out.version, text: null };
				return { path: p, type: out.type, version: out.version, text: out.content.slice(0, 20_000), truncated: out.content.length > 20_000 };
			} catch (err) {
				if ((err as { code?: string }).code === "too_large") return { path: p, text: null, tooLarge: true };
				throw err;
			}
		}
		case "picture": {
			const max = Math.max(32, Math.min(1600, Number(args.max) || 320));
			return { url: await ctx.shell.thumbnail(reads(args.path), max) };
		}
		case "versions":
			return ctx.call("file_history", { path: reads(args.path) });
		case "search": {
			const query = String(args.query ?? "").trim().slice(0, 200);
			if (!query) return { matches: [] };
			return ctx.call("file_search", { query, in: reads(args.in ?? home) });
		}
		case "kinds": {
			reads(home);
			const made = (ctx.apps ?? []).filter((a) => !a.disabled && typeof a.creates?.ext === "string");
			return { kinds: made.map((a) => ({ ext: String(a.creates?.ext), app: a.id, name: a.name })) };
		}
		case "download": {
			if (args.path === undefined) {
				// bytes the page made itself (an export): any app, but only when the person asked
				clicked("Saving to the computer");
				const made = bytesOf(args);
				if (made.size > 50_000_000) throw fail("too_large", "A download is at most 50 MB");
				return ctx.shell.download({ name: cleanName(String(args.name ?? "Download")), base64: made.base64, text: made.content, type: String(args.type ?? "application/octet-stream").slice(0, 100) });
			}
			const p = reads(args.path);
			const meta = await ctx.call("file_meta", { path: p });
			if (meta.kind !== "file") throw fail("invalid_state", "Only a file can be downloaded, not a folder");
			return ctx.shell.download({ path: p, name: meta.name });
		}

		// ── opening ──
		case "open": {
			if (!appHolds(ctx, "zimmo.open")) throw fail("no_capability", `${who} may not open files`);
			return ctx.call("window_create", { file: cleanPath(home, args.path) });
		}

		// ── changing ──
		case "mkdir":
			return ctx.call("file_mkdir", { path: makes(args.path) });
		case "create": {
			const p = makes(args.path);
			if (await exists(p)) throw fail("invalid_state", `${baseOf(p)} is already there`);
			// a new file starts as the app that makes its kind would start it
			const ext = extOf(p);
			const first = (ctx.apps ?? []).find((a) => a.creates?.ext === ext)?.creates?.state as Record<string, unknown> | undefined;
			const text = first && Object.keys(first).length === 1 && typeof Object.values(first)[0] === "string" && [".md", ".txt", ".html"].includes(ext);
			return ctx.call("file_write", { path: p, content: first === undefined ? "" : text ? Object.values(first)[0] : JSON.stringify(first, null, 2) + "\n" });
		}
		case "import": {
			const name = cleanName(String(args.name ?? ""));
			const dir = cleanPath(home, args.dir);
			makes(`${dir}/${name}`);
			if (!(args.blob instanceof Blob)) throw fail("invalid_state", "A file is needed");
			if (args.blob.size > 50_000_000) throw fail("too_large", `${name} is larger than 50 MB`);
			return ctx.shell.upload(dir, name, args.blob, args.token);
		}
		case "rename": {
			const from = takes(args.path);
			const to = makes(`${dirOf(from)}/${cleanName(String(args.name ?? ""))}`);
			if (inside(from, bin)) throw fail("invalid_state", "Put it back before giving it a new name");
			if (to === from) return { path: from };
			return ctx.call("file_move", { from, to });
		}
		case "move": {
			const from = takes(args.from);
			const to = makes(args.to);
			if (inside(to, from)) throw fail("invalid_state", "A folder cannot be moved into itself");
			if (to === from) return { path: from };
			return ctx.call("file_move", { from, to });
		}
		case "copy": {
			const from = reads(args.from);
			const to = makes(args.to);
			if (inside(to, from)) throw fail("invalid_state", "A folder cannot be copied into itself");
			return ctx.call("file_copy", { from, to });
		}
		case "trash": {
			const p = takes(args.path);
			if (inside(p, bin)) throw fail("invalid_state", `${baseOf(p)} is already in the Trash`);
			return ctx.call("file_delete", { path: p });
		}
		case "putBack": {
			const p = writes(args.path);
			if (p === bin || !inside(p, bin)) throw fail("invalid_state", `${baseOf(p)} is not in the Trash`);
			return ctx.call("file_putback", { path: p });
		}
		case "purge": {
			// what is deleted here is gone for good: the app must hold the Trash, the person must be in
			// this window, and the call must come from their own click on the page's confirmation
			writes(bin);
			const p = args.path === undefined || args.path === null ? null : writes(args.path);
			if (p !== null && (p === bin || !inside(p, bin))) throw fail("invalid_state", "Only what is in the Trash can be deleted for good");
			if (!ctx.focused) throw fail("needs_person", "Deleting for good is done from the window you are in");
			clicked("Deleting for good");
			// a browser that cannot say whether there was a click: the shell asks the person itself
			if (ctx.gesture !== true && !(await ctx.shell.confirm(p ? `Delete ${baseOf(p)} for good? This cannot be undone.` : "Empty the Trash? This cannot be undone."))) throw fail("needs_person", "Not deleted");
			return ctx.call("file_purge", p ? { path: p } : {});
		}
		case "bind": {
			const p = writes(args.path);
			const app = (ctx.apps ?? []).find((a) => a.id === args.app || a.ref === args.app);
			if (!app) throw fail("not_found", "No such app is installed");
			return ctx.call("file_bind", { path: p, app: app.id });
		}
		case "revert": {
			if (!Number.isInteger(args.version)) throw fail("invalid_state", "A version is a whole number");
			return ctx.call("file_restore", { path: writes(args.path), version: args.version });
		}

		// ── a page's own window and file: any app ──
		case "write":
			return ctx.call("file_write", { path: ctx.file, base64: args.base64 });
		case "unlock":
			// the password the person just opened this window's PDF with, for the Core to write its marks into it
			if (typeof args.password !== "string" || args.password.length > 256) throw fail("invalid_state", "A password is needed");
			return ctx.shell.unlock(ctx.file, args.password);
		case "keep": {
			// bytes for this window's file, kept by the Core and named in the file's state by the page's next change
			if (!(args.blob instanceof Blob)) throw fail("invalid_state", "Bytes are needed");
			if (args.blob.size > 100_000_000) throw fail("too_large", "A file is at most 100 MB");
			return ctx.shell.keep(ctx.file, args.blob);
		}
		case "layout": {
			// how wide the person made this app's side panels (system/lib/panels.js): a view setting of this
			// machine, kept by the shell for the app, never in a file
			const KEY = "zimmo.panels";
			let all: Record<string, Record<string, number>> = {};
			try {
				all = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
			} catch {}
			const app = String(ctx.appId ?? "");
			const mine = { ...(all[app] ?? {}) };
			if (args.set && typeof args.set === "object") {
				for (const [id, width] of Object.entries(args.set as Record<string, unknown>).slice(0, 20)) {
					if (!/^[\w-]{1,40}$/.test(id)) continue;
					if (typeof width === "number" && width >= 80 && width <= 2000) mine[id] = Math.round(width);
					else delete mine[id];
				}
				all[app] = mine;
				try {
					localStorage.setItem(KEY, JSON.stringify(all));
				} catch {}
			}
			return { panels: mine };
		}
		case "history":
			return ctx.call("file_history", { path: ctx.file });
		case "restore":
			return ctx.call("file_restore", { path: ctx.file, version: args.version });
		case "saveBeside": {
			clicked("Saving a file");
			const made = bytesOf(args);
			if (made.size > 50_000_000) throw fail("too_large", "A file is at most 50 MB");
			// beside the window's file; a window whose file is the system's own (a folder's view) saves to the Desktop
			const own = dirOf(ctx.file);
			const dir = inside(own, home) && !inside(own, `${home}/Settings`) && !inside(own, bin) ? own : `${home}/Desktop`;
			const p = await freeIn(dir, cleanName(String(args.name ?? "")));
			return ctx.call("file_write", { path: p, ...(made.base64 !== undefined ? { base64: made.base64 } : { content: made.content }) });
		}
		case "undoChange": {
			if (!Number.isInteger(args.version)) throw fail("invalid_state", "A version is a whole number");
			clicked("Undoing a change");
			const history = (await ctx.call("file_history", { path: ctx.file })).history as { version: number; actor: string; task: string | null }[];
			const at = history.find((v) => v.version === args.version);
			if (!at) throw fail("not_found", "There is no such version");
			// the Core told the person of the change with an Undo of that one change: this is that Undo
			const told = ctx.shell.notices().find((n) => !n.answer && n.data?.undo?.path === ctx.file && n.data.undo.rev === at.version);
			if (told) return ctx.call("notify_answer", { id: told.id, action: "undo" });
			// else the task it belongs to is undone, whole (a standing task cannot be)
			if (at.task) return ctx.call("task_undo", { id: at.task });
			if (at.version !== Math.max(...history.map((v) => v.version))) throw fail("invalid_state", "Only the last change can be taken back by itself");
			return ctx.call("file_restore", { path: ctx.file, version: at.version - 1 });
		}
		case "system":
			if (!appHolds(ctx, "shell.customize")) throw fail("no_capability", `${who} may not read how the desktop is set up`);
			return ctx.shell.system();
		case "person": {
			if (!appHolds(ctx, "shell.customize")) throw fail("no_capability", `${who} may not change your account`);
			if (!ctx.focused) throw fail("needs_person", "Your account is changed from the window you are in");
			clicked("Changing your account");
			const patch: Args = {};
			for (const key of ["name", "securityImage", "avatar", "password"]) if (args[key] !== undefined) patch[key] = args[key];
			return ctx.shell.person(patch);
		}
		case "keys": {
			if (!appHolds(ctx, "shell.customize")) throw fail("no_capability", `${who} may not see or change your keys`);
			if (args.do === undefined || args.do === null) return ctx.shell.keys();
			if (!ctx.focused) throw fail("needs_person", "Your keys are changed from the window you are in");
			clicked("Changing your keys");
			const body: Args = {};
			for (const key of ["do", "name", "label", "value", "hosts", "attach", "password", "on", "app", "said"]) if (args[key] !== undefined) body[key] = args[key];
			if (!["open", "close", "keep", "set", "remove", "say"].includes(String(body.do))) throw fail("invalid_state", "That is not something done to keys");
			return ctx.shell.keys(body);
		}
		case "cloud": {
			if (!appHolds(ctx, "shell.customize")) throw fail("no_capability", `${who} may not see or change your Zimmo Cloud account`);
			if (args.do === undefined || args.do === null) return ctx.shell.cloud();
			if (!ctx.focused) throw fail("needs_person", "Your account is changed from the window you are in");
			clicked("Changing your Zimmo Cloud account");
			if (args.do === "page") return ctx.shell.openCloud();
			const body: Args = {};
			for (const key of ["do", "url", "email", "password", "local", "invite", "name", "folders"]) if (args[key] !== undefined) body[key] = args[key];
			if (!["set", "signin", "signout", "rename", "check", "folders", "sync"].includes(String(body.do))) throw fail("invalid_state", "That is not something done to your account");
			return ctx.shell.cloud(body);
		}
		case "computer.choose": {
			if (!appHolds(ctx, "shell.customize")) throw fail("no_capability", `${who} may not look at this computer's folders`);
			if (!ctx.focused) throw fail("needs_person", "Folders of the computer are chosen from the window you are in");
			clicked("Choosing on this computer");
			const pick = ["folder", "file", "any"].includes(String(args.pick)) ? (args.pick as "folder" | "file" | "any") : "folder";
			const words = (v: unknown, most: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, most) : undefined);
			const paths = await ctx.shell.chooseOnComputer({ pick, multiple: args.multiple === true, title: words(args.title, 80), lead: words(args.lead, 200), button: words(args.button, 20), start: words(args.start, 1000) });
			return { paths };
		}
		case "secrets": {
			// only the names this app's own manifest asks for, and only whether each is there: never
			// which other keys the person has
			const mine = ctx.capabilities.filter((c) => c.startsWith("secret:") && c !== "secret:*").map((c) => c.slice("secret:".length));
			if (!mine.length) return [];
			const store = await ctx.shell.keys();
			return mine.map((name) => ({ name, there: !!store.keys?.some((k) => k.name === name), open: !!store.open }));
		}
		case "window":
			return ctx.shell.window();
		// ── the workers: the agents on this desktop, for an app that holds `workers` ──
		// Everything here is carried out as the person's own word, through the same tools the composer
		// and the roster use: the Core logs it as theirs, and they can stop it as they stop anything.
		case "workers.list":
			needsWorkers(ctx);
			return { workers: ctx.shell.agents() };
		case "workers.ensure": {
			needsWorkers(ctx);
			const name = String(args.name ?? "").trim();
			if (!name || name.length > 40) throw fail("invalid_state", "A worker needs a name, of at most 40 characters");
			const role = String(args.role ?? "").slice(0, 200);
			const brief = typeof args.brief === "string" ? args.brief.slice(0, 6000) : undefined;
			const mine = ctx.shell.agents().find((a) => a.app === ctx.appId && a.name.toLowerCase() === name.toLowerCase());
			if (mine) return { worker: mine, made: false };
			// (a model the system offers, else the Core's own default; an app's worker holds no reach of its own)
			const offered = ctx.shell.models();
			const model = typeof args.model === "string" && offered.includes(args.model) ? args.model : (offered[0] ?? null);
			const made = await ctx.call("agent_manage", { do: "create", name, role, brief, model, mode: "edit", capabilities: [], app: ctx.appId ?? null });
			return { worker: ctx.shell.agents().find((a) => a.id === made.id) ?? { id: made.id, name: made.name, role: made.role, status: "idle", state: "idle", model: made.model, app: ctx.appId ?? null, tasks: [] }, made: true };
		}
		case "workers.send": {
			needsWorkers(ctx);
			const words = String(args.text ?? "").trim();
			if (!words) throw fail("invalid_state", "A message needs words");
			return ctx.call("task_create", { to: worker(ctx, args), text: words.slice(0, 20000) });
		}
		case "workers.chat":
			needsWorkers(ctx);
			return ctx.call("chat_get", { agent: worker(ctx, args), ...(Number.isInteger(args.before) ? { before: args.before } : {}), ...(Number.isInteger(args.limit) ? { limit: Math.min(200, Math.max(1, args.limit)) } : {}) });
		case "workers.stop":
			needsWorkers(ctx);
			return ctx.call("chat_stop", { agent: worker(ctx, args) });
		case "workers.fresh":
			needsWorkers(ctx);
			return ctx.call("chat_new", { agent: worker(ctx, args) });
		case "sound.open": {
			// the microphone: only for an app whose manifest holds it, in the window the person is in,
			// at a press of theirs. The browser asks them too, the first time.
			if (!appHolds(ctx, "device.microphone")) throw fail("no_capability", `${who} may not use your microphone`);
			if (!ctx.focused) throw fail("needs_person", "The microphone is opened from the window you are in");
			clicked("Opening the microphone");
			return ctx.shell.sound();
		}
		case "workers.watch":
			needsWorkers(ctx);
			ctx.shell.watchWorkers(args.on !== false);
			return { watching: args.on !== false };
		case "view": {
			// how a file was left (the default), or with scope "app" what the app keeps for itself
			// across files on this computer, such as a tool's last colour
			const kept = args.scope === "app" ? ctx.shell.appView : ctx.shell.view;
			if (args.set === undefined) return { view: kept.get() };
			if (args.set === null || typeof args.set !== "object" || JSON.stringify(args.set).length > (args.scope === "app" ? 16000 : 4000)) throw fail("invalid_state", "View settings are a small object");
			kept.set(args.set);
			return { view: args.set };
		}
	}
	throw fail("not_found", `There is no "${method}"`);
}
