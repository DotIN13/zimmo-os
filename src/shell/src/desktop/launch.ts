// Opening an app, from the dock and from the launchpad: bring its window forward, else open what
// it starts with.

import { call, tell } from "../core/client.ts";
import { S } from "../core/store.ts";
import type { App, Win } from "../core/types.ts";
import { flash, focus, newFile, open } from "./actions.tsx";

/** The file of an app that was changed last, Drafts and the Trash apart; null when it has none. */
async function lastFileOf(app: App): Promise<string | null> {
	const home = S.m?.home ?? "";
	let last: { path: string; changed: number } | null = null;
	for (const ext of new Set(app.opens.map((o) => o.ext).filter((e): e is string => !!e))) {
		const found = (await call("file_search", { query: ext }).catch(() => null)) as { matches?: { name: string; path: string; kind: string; changed: number; draft?: boolean; app?: string | null }[] } | null;
		for (const f of found?.matches ?? []) {
			if (f.kind !== "file" || !f.name.toLowerCase().endsWith(ext.toLowerCase()) || f.draft) continue;
			if (f.path.startsWith(`${home}/Trash/`) || f.path.startsWith(`${home}/Drafts/`)) continue;
			// a file bound to an app someone installed names it with its version (`<id>@<commit>`)
			if (f.app && f.app.replace(/@[^@/]*$/, "") !== app.id) continue;
			if (!last || f.changed > last.changed) last = { path: f.path, changed: f.changed };
		}
	}
	return last?.path ?? null;
}

/**
 * Opens an app. With a window of its own open (`mine`), that window comes forward. Else:
 * Folders and Settings open what they are for; Photos its pictures; an app that makes files
 * (Notes, Canvas, a sticker) a new one; an app that only opens files (Preview, or one someone
 * made, which is its files) the file it was last used on, since a new, empty one would be a
 * blank page; and with no such file, the folder to pick one from.
 */
export function launch(app: App, mine: Win[]) {
	const d = S.m?.desktop;
	if (!d) return;
	const home = S.m?.home ?? "";
	const here = mine.find((w) => w.workspace === d.current) ?? mine[0];
	if (here) {
		if (here.workspace !== d.current) tell("workspace_switch", { id: here.workspace });
		return tell("window_arrange", { id: here.id, minimized: false }).then(() => focus(here.id));
	}
	if (app.id === "zimmo.folders") return open(home);
	if (app.id === "zimmo.shell") return open(`${home}/Settings/Shell.shell`);
	if (app.id === "zimmo.image") return open(`${home}/Pictures`);
	if (app.builtIn && app.creates) return newFile(app.id, app.name === "Notes" ? "Note" : app.name);
	return lastFileOf(app).then((last) => {
		if (last) return open(last);
		if (app.creates) return newFile(app.id, app.name);
		if (!app.builtIn) return flash(`${app.name} has no file yet. Ask an agent to make one.`);
		// (Preview with no PDF yet: the folder a PDF would be in, with a word on how one gets there)
		flash(`${app.name} opens files you already have. Pick one here, or drop one from your computer onto the desktop.`);
		return open(`${home}/Documents`);
	});
}
