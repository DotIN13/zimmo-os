// What Folders puts on the clipboard and into a drag: the paths, and whether they were cut or
// copied. It travels as text under a type of its own, so another Folders window (another
// sandboxed frame) reads it back; as plain text beside it, so the paths can be pasted anywhere.

import { baseOf, dirOf, inside, join } from "./paths.ts";
import { copyName, freeName } from "./names.ts";

/** The type the paths travel under, in a clipboard and in a drag. */
export const FILES_TYPE = "application/x-zimmo-files+json";

export interface Carried {
	op: "cut" | "copy";
	paths: string[];
}

export function encode(c: Carried): string {
	return JSON.stringify({ zimmo: "files", op: c.op, paths: c.paths });
}

/** Reads what was carried; null for anything that is not ours or not whole. Nothing in it is trusted: the shell checks every path. */
export function decode(text: string | null | undefined): Carried | null {
	if (!text) return null;
	try {
		const v = JSON.parse(text) as { zimmo?: unknown; op?: unknown; paths?: unknown };
		if (v?.zimmo !== "files" || (v.op !== "cut" && v.op !== "copy") || !Array.isArray(v.paths)) return null;
		const paths = v.paths.filter((p): p is string => typeof p === "string" && p.startsWith("/") && p.length <= 4096).slice(0, 500);
		return paths.length ? { op: v.op, paths } : null;
	} catch {
		return null;
	}
}

/** The same as plain text: one path a line. */
export const asText = (c: Carried): string => c.paths.join("\n");

export interface Step {
	do: "move" | "copy";
	from: string;
	to: string;
}

/**
 * What putting the carried things into `dir` comes to, one step each. A thing moved into the
 * folder it is already in is left out; a copy there gets a "copy" name; a name that is taken
 * gets a number. A folder is never put into itself.
 *   steps    what to do
 *   refused  what cannot be done, with why
 */
export function plan(c: Carried, dir: string, taken: Iterable<string>): { steps: Step[]; refused: { path: string; why: string }[] } {
	const used = new Set(taken);
	const steps: Step[] = [];
	const refused: { path: string; why: string }[] = [];
	for (const from of c.paths) {
		const name = baseOf(from);
		if (inside(dir, from)) {
			refused.push({ path: from, why: `${name} cannot be put into itself` });
			continue;
		}
		const same = dirOf(from) === dir;
		if (c.op === "cut" && same) continue;
		const free = same ? copyName(used, name) : freeName(used, name);
		used.add(free);
		steps.push({ do: c.op === "cut" ? "move" : "copy", from, to: join(dir, free) });
	}
	return { steps, refused };
}
