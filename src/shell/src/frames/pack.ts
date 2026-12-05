// Bringing an app's large files to its windows (the Core's pack.rs says why). An app's page is
// sandboxed, and a browser keeps nothing for such a page; this page is an ordinary one. So an
// app's modules, its engine and its fonts are fetched here, where the browser keeps them, held in
// memory for the next window of that app, and handed to each frame that asks.
//
// Modules need one more thing. A frame runs them from memory (blob addresses), where "./other.js"
// leads nowhere: so each module's own imports are written out whole, as the addresses they have in
// that frame, and the frame maps every such address to the module it was handed. The scanning is
// es-module-lexer's (the scanner Vite itself uses), in its plain JavaScript build.

import { parse } from "es-module-lexer/js";

/** One module, scanned once: its text, where its imports stand, and which of the app's files they are. */
interface Scanned {
	text: string;
	/** Places to write an address into, from the back of the text to the front. */
	edits: { from: number; to: number; path: string; quoted: boolean }[];
	needs: string[];
}

const files = new Map<string, Promise<ArrayBuffer>>();
const scanned = new Map<string, Promise<Scanned>>();

/** A path an app's page names: inside the app (or what all apps share), never out of it. */
export const safe = (path: unknown): path is string => typeof path === "string" && path.length > 0 && path.length < 300 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..");

/**
 * An app as its files are kept here: its name with the stamp of its package (the Core's word that
 * changes when any of its files does), so a package built again is fetched again.
 */
export const kept = (app: string, stamp: unknown) => (typeof stamp === "string" && stamp ? `${app}\n${stamp}` : app);

/** One file of an app, fetched once a session and asked about, not sent, when the browser already has it. */
export function asset(app: string, path: string, ahead = false): Promise<ArrayBuffer> {
	// (what every app's page shares, the bridge's fonts and art, is one file whichever app asks)
	const key = path.startsWith("@lib/") || path.startsWith("@art/") ? path : `${app}\n${path}`;
	app = app.split("\n")[0]!;
	let got = files.get(key);
	if (!got) {
		// (fetched ahead of need, it gives way to whatever the person is doing now)
		got = fetch(`/api/asset?app=${encodeURIComponent(app)}&path=${encodeURIComponent(path)}`, ahead ? ({ priority: "low" } as RequestInit) : undefined).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${path}: ${r.status}`))));
		files.set(key, got);
		// a file that could not be had is asked for again next time
		got.catch(() => files.delete(key));
	}
	return got;
}

/** Where `spec`, written in the module at `from`, leads inside the app; null when it leads elsewhere. */
function lead(from: string, spec: string): string | null {
	if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
	const parts = from.split("/").slice(0, -1);
	for (const part of spec.split(/[?#]/)[0]!.split("/")) {
		if (part === "." || part === "") continue;
		if (part === "..") {
			if (!parts.length) return null;
			parts.pop();
		} else parts.push(part);
	}
	return parts.join("/");
}

function scan(text: string, path: string): Scanned {
	const edits: Scanned["edits"] = [];
	const needs: string[] = [];
	const [imports] = parse(text);
	for (const i of imports) {
		// `import.meta.url` is the module's own address: written out, since from memory it has none of use
		if (i.d === -2) {
			if (text.startsWith(".url", i.e)) edits.push({ from: i.s, to: i.e + 4, path, quoted: true });
			continue;
		}
		// (a bundler may write import(`./chunk.js`): a template with nothing put into it is a plain name too)
		const whole = i.d > -1 ? text.slice(i.s, i.e).trim() : "";
		const named = i.n ?? (/^`[^`$\\]*`$/.test(whole) ? whole.slice(1, -1) : undefined);
		const to = named === undefined ? null : lead(path, named);
		if (!to) continue;
		// a plain import names its module between quotes (kept); a call to import() takes any expression (replaced whole)
		edits.push({ from: i.s, to: i.e, path: to, quoted: i.d > -1 });
		if (!needs.includes(to)) needs.push(to);
	}
	edits.sort((a, b) => b.from - a.from);
	return { text, edits, needs };
}

const scannedOf = (app: string, path: string) => {
	const key = `${app}\n${path}`;
	let got = scanned.get(key);
	if (!got) {
		got = asset(app, path).then((bytes) => scan(new TextDecoder().decode(bytes), path));
		scanned.set(key, got);
		got.catch(() => scanned.delete(key));
	}
	return got;
};

/** A scanned module as one frame runs it: every import written as its address in that frame. */
function written(m: Scanned, base: string): string {
	let text = m.text;
	for (const e of m.edits) text = text.slice(0, e.from) + (e.quoted ? JSON.stringify(base + e.path) : base + e.path) + text.slice(e.to);
	return text;
}

/**
 * Everything the entries of an app's page import, each with its address in the frame at `base`.
 * An entry is a module of the app (`src`) or the text of a module written in the page itself.
 * A module that cannot be had is left out: the frame fetches that one from its own address.
 */
export async function modules(app: string, base: string, entries: { src?: string; text?: string }[]): Promise<{ url: string; text: string }[]> {
	const seen = new Set<string>();
	const out: { url: string; text: string }[] = [];
	const take = async (path: string): Promise<void> => {
		if (seen.has(path) || !safe(path)) return;
		seen.add(path);
		const m = await scannedOf(app, path).catch(() => null);
		if (!m) return;
		out.push({ url: base + path, text: written(m, base) });
		await Promise.all(m.needs.map(take));
	};
	await Promise.all(
		entries.map((entry) => {
			if (typeof entry.src === "string") return take(entry.src);
			if (typeof entry.text !== "string") return;
			let needs: string[] = [];
			try {
				needs = scan(entry.text, "index.html").needs;
			} catch {
				// text that is not a module after all: nothing of it is brought
			}
			return Promise.all(needs.map(take));
		}),
	);
	return out;
}

let warmed = false;
/**
 * Fetches ahead what each app starts with, so the first window of an app opens as fast as the
 * second: one app after another, once the desktop has settled, giving way to anything the person
 * does. Not on a line the person asked to spare.
 */
export function warm(apps: { ref: string; ahead?: string[] }[]) {
	if (warmed || (navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
	warmed = true;
	void (async () => {
		for (const app of apps) {
			const ahead = (app.ahead ?? []).filter(safe);
			if (!ahead.length) continue;
			const scripts = ahead.filter((p) => /\.m?js$/.test(p));
			await Promise.all([...ahead.filter((p) => !scripts.includes(p)).map((p) => asset(app.ref, p, true).catch(() => null)), ...scripts.map((p) => asset(app.ref, p, true).catch(() => null))]);
			// (scanned too, with whatever they import, so a window has nothing left to wait for)
			await modules(app.ref, "", scripts.map((src) => ({ src }))).catch(() => null);
			await asset(app.ref, "@lib/inter.woff2", true).catch(() => null);
		}
	})();
}

