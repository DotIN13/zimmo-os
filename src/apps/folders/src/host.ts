// The calls Folders asks of the shell, each with its answer's shape. The page is sandboxed: it
// reaches the person's files only through these, and the shell checks every one against the app's
// capabilities (fs.read:~, fs.write:~, zimmo.open) before the Core runs it as the person
// (the shell's host-calls says what each needs). The bridge sends every call with the browser's
// mark of a real click or key press when there was one, which the shell asks for before it does
// what cannot be undone.

import type { Creatable, Item } from "./model/kinds.ts";

export interface HostError extends Error {
	code?: string;
}

/** One file's facts (`file_meta`), with the apps that could open it. */
export interface Meta extends Item {
	id?: string;
	rev?: number;
	version?: number;
	appName?: string | null;
	opens?: { here: boolean; devices?: string[] };
	update?: { from: string; to: string } | null;
	openers?: { id: string; ref: string; name: string; icon: string | null }[];
}

export interface Version {
	version: number;
	at: number;
	actor: string;
	by: string;
	task: string | null;
	ops: number;
	note?: string;
	summary?: string;
}

export interface Peek {
	path: string;
	type?: string | null;
	version?: number;
	text: string | null;
	truncated?: boolean;
	tooLarge?: boolean;
}

const call = <T>(method: string, args: Record<string, unknown>): Promise<T> => zimmo.host<T>(method, args);

export const host = {
	list: (path: string) => call<{ path: string; items: Item[] }>("list", { path }),
	meta: (path: string) => call<Meta>("meta", { path }),
	peek: (path: string) => call<Peek>("peek", { path }),
	picture: (path: string, max: number) => call<{ url: string }>("picture", { path, max }),
	versions: (path: string) => call<{ path: string; history: Version[] }>("versions", { path }),
	search: (query: string, within: string) => call<{ matches: Item[] }>("search", { query, in: within }),
	download: (path: string) => call<{ name: string }>("download", { path }),
	open: (path: string) => call<{ id: string }>("open", { path }),
	mkdir: (path: string) => call<{ path: string }>("mkdir", { path }),
	create: (path: string) => call<{ path: string }>("create", { path }),
	rename: (path: string, name: string) => call<{ path: string }>("rename", { path, name }),
	move: (from: string, to: string) => call<{ path: string }>("move", { from, to }),
	copy: (from: string, to: string) => call<{ path: string; copied?: number }>("copy", { from, to }),
	trash: (path: string) => call<{ trashed: string }>("trash", { path }),
	putBack: (path: string) => call<{ path: string }>("putBack", { path }),
	bind: (path: string, app: string) => call<{ path: string; app: string }>("bind", { path, app }),
	revert: (path: string, version: number) => call<Meta>("revert", { path, version }),
	import: (dir: string, name: string, blob: Blob, token: string) => call<{ path: string }>("import", { dir, name, blob, token }),
	/** Deleting for good: `path` in the Trash, or all of it. The shell runs it only on the person's own click. */
	purge: (path?: string) => call<{ purged: number }>("purge", path === undefined ? {} : { path }),
	/** The kinds of file the installed apps make new ones of. */
	kinds: () => call<{ kinds: Creatable[] }>("kinds", {}),
};

// ── how far along a file from the computer is ───────────────────────────────

type Progress = (loaded: number, total: number) => void;
let seq = 0;
const progress = new Map<string, Progress>();

if (typeof window !== "undefined") {
	window.addEventListener("message", (event) => {
		const m = event.data;
		if (event.source !== parent || !m?.zimmo || m.type !== "progress") return;
		progress.get(String(m.token))?.(Number(m.loaded) || 0, Number(m.total) || 0);
	});
}

/** Brings one file from the computer into a folder, under a free name; `onProgress` hears how far along it is. */
export async function upload(dir: string, file: File, onProgress: Progress): Promise<{ path: string }> {
	const token = `up${++seq}`;
	progress.set(token, onProgress);
	try {
		return await host.import(dir, file.name, file, token);
	} finally {
		progress.delete(token);
	}
}

/** Hears the shell say that a file changed somewhere (any file: the page decides whether it shows it). */
export function onFiles(fn: (path: string) => void): void {
	window.addEventListener("message", (event) => {
		const m = event.data;
		if (event.source === parent && m?.zimmo && m.type === "files") fn(String(m.path ?? ""));
	});
}
