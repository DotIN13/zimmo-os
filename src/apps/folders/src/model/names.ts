// Names: what may be one, and which is still free in a folder. A file's name is whatever anyone
// chose, so it is only ever handled as text.

import { extOf, stemOf } from "./paths.ts";

/** Why a name cannot be used, in plain words; null when it can. The shell holds the same rules. */
export function nameProblem(name: string): string | null {
	if (!name.trim()) return "A name is needed";
	if (name.length > 200) return "That name is too long";
	if (/[\/\\]/.test(name)) return "A name cannot hold a slash";
	if (/[\u0000-\u001f\u007f]/.test(name)) return "A name cannot hold control characters";
	if (name.startsWith(".")) return "A name cannot start with a dot";
	return null;
}

const lower = (names: Iterable<string>) => new Set([...names].map((n) => n.toLowerCase()));

/** A name not yet used among `taken`: "Note.md", then "Note 2.md", "Note 3.md". Names differ by more than their capitals. */
export function freeName(taken: Iterable<string>, name: string): string {
	const used = lower(taken);
	const ext = extOf(name);
	const stem = stemOf(name);
	let candidate = name;
	for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} ${n}${name.slice(stem.length, stem.length + ext.length)}`;
	return candidate;
}

/** The name of a duplicate: "Note copy.md", then "Note copy 2.md". A copy of a copy does not grow a second "copy". */
export function copyName(taken: Iterable<string>, name: string): string {
	const ext = name.slice(stemOf(name).length);
	const stem = stemOf(name).replace(/ copy( \d+)?$/, "");
	return freeName(taken, `${stem} copy${ext}`);
}

/**
 * What a rename field starts with selected: the name without its ending, so that typing replaces
 * the name and keeps the kind. A folder's whole name is selected.
 */
export function renameRange(name: string, folder: boolean): [number, number] {
	return [0, folder ? name.length : stemOf(name).length];
}
