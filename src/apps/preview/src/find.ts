// Finding words. Every page's text is read once (not only the pages that are drawn), a search
// runs over all of it, and the matches on the sheets that are near are lit through the text laid
// over each sheet, with the browser's own highlighting of ranges: nothing is added to the page.

import { current, goTo, onPage, V, type Slot } from "./view.ts";

interface PageText {
	/** the page's text in small letters, its runs joined, a space where a line ends */
	text: string;
	/** for each letter of `text`: which run it is in, and where in that run (-1: the space between lines) */
	run: Int32Array;
	at: Int32Array;
	/** where each run starts on the page, in points */
	xy: [number, number][];
	/** each run's place: its matrix, how wide and tall it is, how many letters it has */
	geo: { t: number[]; w: number; h: number; len: number }[];
}

export interface Match {
	n: number;
	from: number;
	to: number;
}

export const F = { query: "", matches: [] as Match[], now: -1, searching: false };

const texts = new Map<number, Promise<PageText>>();
const listeners: (() => void)[] = [];
export const onFind = (fn: () => void) => void listeners.push(fn);
const tell = () => listeners.forEach((fn) => fn());

const fold = (s: string) => s.toLowerCase();

function textOf(slot: Slot): Promise<PageText> {
	let got = texts.get(slot.n);
	if (!got) {
		got = slot.page!.getTextContent().then((content) => {
			let text = "";
			const run: number[] = [];
			const at: number[] = [];
			const xy: [number, number][] = [];
			const geo: PageText["geo"] = [];
			let i = 0;
			for (const item of content.items) {
				if (!("str" in item)) continue;
				const str = fold(item.str);
				// folding may change a letter's length in rare scripts: the run is then matched as a whole
				const same = str.length === item.str.length;
				for (let c = 0; c < str.length; c++) {
					run.push(i);
					at.push(same ? c : 0);
				}
				text += str;
				xy.push([item.transform[4] as number, (item.transform[5] as number) + (item.height || 0)]);
				geo.push({ t: item.transform as number[], w: item.width, h: item.height, len: Math.max(1, str.length) });
				if (item.hasEOL && !text.endsWith(" ") && !text.endsWith("-")) {
					text += " ";
					run.push(i);
					at.push(-1);
				}
				i++;
			}
			return { text, run: Int32Array.from(run), at: Int32Array.from(at), xy, geo };
		});
		texts.set(slot.n, got);
	}
	return got;
}

/** A page's words as they read, for an agent and for copying. */
export async function wordsOf(n: number): Promise<string> {
	const slot = V.slots[n - 1];
	if (!slot?.page) return "";
	const content = await slot.page.getTextContent();
	let out = "";
	for (const item of content.items) if ("str" in item) out += item.str + (item.hasEOL ? "\n" : "");
	return out;
}

/**
 * Where a passage is on a page, worked out from the page's text alone (the sheet need not be
 * drawn): a box for each run of letters it covers, and the words as the page has them. Spaces
 * and line ends in the passage match any of the page's. Null when the page does not have it.
 */
export async function passage(n: number, quote: string): Promise<{ quads: number[][]; text: string } | null> {
	const slot = V.slots[n - 1];
	if (!slot?.page) return null;
	const page = await textOf(slot);
	const parts = fold(quote.trim()).split(/\s+/).filter(Boolean);
	if (!parts.length) return null;
	const found = new RegExp(parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")).exec(page.text);
	if (!found) return null;
	const [from, to] = [found.index, found.index + found[0].length];
	const quads: number[][] = [];
	for (let c = from; c < to; ) {
		const i = page.run[c]!;
		let end = c;
		while (end < to && page.run[end] === i) end++;
		const letters: number[] = [];
		for (let k = c; k < end; k++) if (page.at[k] !== -1) letters.push(page.at[k]!);
		c = end;
		const g = page.geo[i];
		if (!g || !letters.length || !g.w) continue;
		const [a, b] = [Math.min(...letters) / g.len, (Math.max(...letters) + 1) / g.len];
		// along the run's own direction, and up from its baseline
		const size = Math.hypot(g.t[2]!, g.t[3]!) || g.h || 10;
		const along = Math.hypot(g.t[0]!, g.t[1]!) || 1;
		const [dx, dy] = [g.t[0]! / along, g.t[1]! / along];
		const [ux, uy] = [-dy, dx];
		const p = (f: number, up: number) => [g.t[4]! + dx * g.w * f + ux * up, g.t[5]! + dy * g.w * f + uy * up];
		quads.push([...p(a, size * 0.82), ...p(b, size * 0.82), ...p(a, -size * 0.22), ...p(b, -size * 0.22)].map((v) => Math.round(v * 100) / 100));
	}
	return quads.length ? { quads, text: page.text.slice(from, to).trim() } : null;
}

export function clearFind() {
	texts.clear();
	F.query = "";
	F.matches = [];
	F.now = -1;
	paint();
}

let turn = 0;
/** Searches the whole PDF. The matches come page by page; the first is gone to. */
export async function find(query: string) {
	const mine = ++turn;
	F.query = query;
	F.matches = [];
	F.now = -1;
	const needle = fold(query.trim());
	if (!needle) {
		F.searching = false;
		paint();
		return tell();
	}
	F.searching = true;
	tell();
	const start = Math.max(0, current() - 1);
	for (const slot of V.slots) {
		while (!slot.page && mine === turn) await new Promise((r) => setTimeout(r, 30));
		if (mine !== turn) return;
		const page = await textOf(slot);
		if (mine !== turn) return;
		for (let i = page.text.indexOf(needle); i >= 0; i = page.text.indexOf(needle, i + Math.max(1, needle.length))) F.matches.push({ n: slot.n, from: i, to: i + needle.length });
		if (slot.n % 20 === 0) tell();
	}
	F.searching = false;
	// the first match at or after the page being read
	F.now = F.matches.length ? Math.max(0, F.matches.findIndex((m) => m.n > start)) : -1;
	paint();
	tell();
	void show();
}

/** Goes to the next match (or the one before). */
export function step(by: number) {
	if (!F.matches.length) return;
	F.now = (F.now + by + F.matches.length) % F.matches.length;
	paint();
	tell();
	void show();
}

async function show() {
	const m = F.matches[F.now];
	const slot = m ? V.slots[m.n - 1] : null;
	if (!m || !slot?.page) return;
	const page = await textOf(slot);
	goTo(m.n, page.xy[page.run[m.from] ?? 0] ?? null);
}

/** A match as a range in the text laid over its sheet, when that sheet has its text. */
function rangeOf(slot: Slot, page: PageText, m: Match): Range | null {
	const divs = slot.text?.textDivs as HTMLElement[] | undefined;
	if (!divs?.length || !slot.el.querySelector(".textLayer")) return null;
	let [a, b] = [m.from, m.to - 1];
	while (a <= b && page.at[a] === -1) a++;
	while (b >= a && page.at[b] === -1) b--;
	if (a > b) return null;
	const first = divs[page.run[a]!]?.firstChild;
	const last = divs[page.run[b]!]?.firstChild;
	if (!first || !last) return null;
	const range = document.createRange();
	try {
		range.setStart(first, Math.min(page.at[a]!, first.textContent?.length ?? 0));
		range.setEnd(last, Math.min(page.at[b]! + 1, last.textContent?.length ?? 0));
	} catch {
		return null;
	}
	return range;
}

/** Lights the matches on the sheets that have their text. */
function paint() {
	const lights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
	const Light = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
	if (!lights || !Light) return;
	lights.delete("found");
	lights.delete("found-now");
	if (!F.matches.length) return;
	const mine = turn;
	const near = V.slots.filter((s) => s.near && s.text);
	void Promise.all(near.map(async (slot) => ({ slot, page: await textOf(slot) }))).then((pages) => {
		if (mine !== turn) return;
		const all: Range[] = [];
		let now: Range | null = null;
		for (const { slot, page } of pages) {
			F.matches.forEach((m, i) => {
				if (m.n !== slot.n) return;
				const range = rangeOf(slot, page, m);
				if (!range) return;
				if (i === F.now) now = range;
				else all.push(range);
			});
		}
		lights.set("found", new Light(...all));
		if (now) lights.set("found-now", new Light(now));
	});
}

export function startFind() {
	onPage((slot) => F.matches.some((m) => m.n === slot.n) && paint());
}
