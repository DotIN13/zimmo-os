// Paths, as ZimmoOS writes them: one namespace of real folders, "/" between the steps, the
// person's home at /Users/<person>. Everything here is plain arithmetic on strings; nothing reads
// a folder. The shell checks every path again before the Core hears of it.

/** The folder a path lies in ("/" for a top one). */
export const dirOf = (p: string): string => p.slice(0, p.lastIndexOf("/")) || "/";

/** The last step of a path: the file's or folder's own name. */
export const baseOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/** A name's ending with its dot, in small letters (".md"), or "" when it has none. A leading dot is not an ending. */
export const extOf = (name: string): string => (/[^.]\.([^./]+)$/.exec(name) ? name.slice(name.lastIndexOf(".")).toLowerCase() : "");

/** A name without its ending. */
export const stemOf = (name: string): string => (extOf(name) ? name.slice(0, name.lastIndexOf(".")) : name);

/** A folder and a name, as one path. */
export const join = (dir: string, name: string): string => (dir === "/" ? `/${name}` : `${dir}/${name}`);

/** Is `child` the same as `parent`, or somewhere inside it? */
export const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith("/") ? parent : parent + "/");

/** A path as the person reads it: the home written "~". */
export const tilde = (home: string, p: string): string => (p === home ? "~" : inside(p, home) ? "~" + p.slice(home.length) : p);

/**
 * A path the person typed, made whole: "~" and "~/…" are the home, a path with no "/" at its
 * start is taken from the folder shown, doubled and trailing slashes go. Null for what cannot be
 * a path here: nothing typed, a ".." step, a control character.
 */
export function typedPath(home: string, here: string, typed: string): string | null {
	const t = typed.trim();
	if (!t || t.length > 4096 || /[\u0000-\u001f\u007f]/.test(t)) return null;
	const full = t === "~" || t.startsWith("~/") ? home + t.slice(1) : t.startsWith("/") ? t : join(here, t);
	const steps = full.split("/").filter(Boolean);
	if (steps.some((s) => s === "." || s === "..")) return null;
	return "/" + steps.join("/");
}

export interface Crumb {
	label: string;
	path: string;
}

/** The folders on the way to `path`, each a way back. Inside the home they start at Home; elsewhere at "/". */
export function crumbs(home: string, path: string): Crumb[] {
	const inHome = inside(path, home);
	const steps = (inHome ? path.slice(home.length) : path).split("/").filter(Boolean);
	const root = inHome ? home : "";
	return [{ label: inHome ? "Home" : "/", path: inHome ? home : "/" }, ...steps.map((label, i) => ({ label, path: `${root}/${steps.slice(0, i + 1).join("/")}` }))];
}

/** The name a folder goes by where its name is shown alone. */
export const titleOf = (home: string, path: string): string => (path === home ? "Home" : path === "/" ? "/" : baseOf(path));

/** The enclosing folder, or null at the top of what can be shown. */
export const parentOf = (path: string): string | null => (path === "/" ? null : dirOf(path));

export interface Place {
	label: string;
	path: string;
	icon: string;
}

/** The sidebar's places: the home and its standing folders. */
export const places = (home: string): Place[] => [
	{ label: "Home", path: home, icon: "folder" },
	{ label: "Desktop", path: `${home}/Desktop`, icon: "monitor" },
	{ label: "Documents", path: `${home}/Documents`, icon: "file-text" },
	{ label: "Pictures", path: `${home}/Pictures`, icon: "image" },
	{ label: "Agents", path: `${home}/Agents`, icon: "wand-sparkles" },
	{ label: "Apps", path: `${home}/Apps`, icon: "app-window" },
	{ label: "Drafts", path: `${home}/Drafts`, icon: "pencil" },
	{ label: "Shared with me", path: `${home}/Shared with me`, icon: "users" },
	{ label: "Trash", path: `${home}/Trash`, icon: "trash-2" },
];

/** The home and its standing folders stay where they are: they are not renamed, moved or deleted. */
const STANDING = ["Desktop", "Documents", "Pictures", "Agents", "Apps", "Drafts", "Trash", "Settings", "Shared with me"];
export const isStanding = (home: string, p: string): boolean => p === home || STANDING.some((name) => p === `${home}/${name}`);

/** The Trash, and whether a path lies in it. */
export const trashOf = (home: string): string => `${home}/Trash`;
export const inTrash = (home: string, p: string): boolean => p !== trashOf(home) && inside(p, trashOf(home));

/**
 * May the person change things at this path from Folders? Not under /System, not in Settings
 * (changed in Settings), and only inside the home. The shell refuses the same; this only keeps
 * commands that cannot work from being offered.
 */
export const writable = (home: string, p: string): boolean => inside(p, home) && !inside(p, `${home}/Settings`);
