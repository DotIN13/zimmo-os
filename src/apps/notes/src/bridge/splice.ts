// Text splices: the one kind of change a note sends to the Core and takes from it.
//
//   { at, del, ins }   at character `at` (UTF-16 units), delete `del`, insert `ins`
//
// This file is the arithmetic on them, and needs neither the editor nor the page:
//
//   diffSplices(a, b)        the smallest set of splices that turns a into b, last first
//   applySplices(text, ops)  carries a set out
//   shiftSplice(a, b)        `a` moved past `b`, the way the Core merges two writers (spec §2.1)
//   carryOver(remote, mine)  another writer's splices, moved onto text that holds changes of
//                            this page's that the Core has not seen yet
//
// A splice never cuts a character in two: `at` and `at + del` fall on the edges of surrogate
// pairs, and `ins` holds no lone half. The Rust Core refuses a splice that does.

export interface Splice {
	at: number;
	del: number;
	ins: string;
}

export const applySplice = (text: string, op: Splice): string => text.slice(0, op.at) + op.ins + text.slice(op.at + op.del);

/** Carries out splices that were all written against the same text, given the last place first. */
export function applySplices(text: string, ops: readonly Splice[]): string {
	for (const op of ops) text = applySplice(text, op);
	return text;
}

// ── a character is never cut in two ──────────────────────────────────────────

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** True when place `i` of `s` lies between the two halves of a surrogate pair. */
export const cutsPair = (s: string, i: number): boolean => i > 0 && i < s.length && isHigh(s.charCodeAt(i - 1)) && isLow(s.charCodeAt(i));

/** How many characters `a` and `b` share at the start, stopping on a character's edge. */
function sharedStart(a: string, b: string, limit: number): number {
	let i = 0;
	while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	// stopped after the first half of a pair that the two do not share whole: step back
	if (i > 0 && isHigh(a.charCodeAt(i - 1)) && (i < a.length || i < b.length)) i--;
	return i;
}

/** How many characters `a` and `b` share at the end (not reaching into the first `from`), on a character's edge. */
function sharedEnd(a: string, b: string, from: number): number {
	const limit = Math.min(a.length, b.length) - from;
	let n = 0;
	while (n < limit && a.charCodeAt(a.length - 1 - n) === b.charCodeAt(b.length - 1 - n)) n++;
	// stopped before the second half of a pair: the half belongs to the changed part
	if (n > 0 && isLow(a.charCodeAt(a.length - n)) && (n < a.length - from || n < b.length - from)) n--;
	return n;
}

/** The one splice from `a` to `b`: what differs between the shared start and the shared end. */
export function diffOne(a: string, b: string): Splice {
	const start = sharedStart(a, b, Math.min(a.length, b.length));
	const end = sharedEnd(a, b, start);
	return { at: start, del: a.length - start - end, ins: b.slice(start, b.length - end) };
}

// ── the smallest set of splices between two texts ────────────────────────────

const LINES_MAX = 4000; // changed lines beyond this are sent as one splice
const EDIT_MAX = 400; // and so is a change with more separate places than this

/**
 * The splices that turn `a` into `b`, all written against `a`, the last place first, so each
 * stands by itself whatever the others do. An edit in one place gives one splice. Edits in several
 * places (replace all, a column added to a table) give one each, so another writer's words between
 * them are never sent back over.
 */
export function diffSplices(a: string, b: string): Splice[] {
	if (a === b) return [];
	const one = diffOne(a, b);
	const midA = a.slice(one.at, one.at + one.del);
	const midB = one.ins;
	// one place, or too little to be worth looking into
	if (!midA.includes("\n") || !midB.includes("\n")) return [one];
	const la = midA.split("\n");
	const lb = midB.split("\n");
	if (la.length > LINES_MAX || lb.length > LINES_MAX) return [one];
	const hunks = lineHunks(la, lb);
	if (!hunks) return [one];
	// each run of changed lines, narrowed to the characters that changed
	const startA = [0];
	for (const l of la) startA.push(startA[startA.length - 1] + l.length + 1);
	const startB = [0];
	for (const l of lb) startB.push(startB[startB.length - 1] + l.length + 1);
	const out: Splice[] = [];
	for (const h of hunks) {
		// a run of lines with the breaks between them; a run that is all there is on one side takes a break with it
		let a0 = startA[h.a0];
		let a1 = h.a1 > h.a0 ? startA[h.a1] - 1 : a0;
		let b0 = startB[h.b0];
		let b1 = h.b1 > h.b0 ? startB[h.b1] - 1 : b0;
		if (h.a1 === h.a0 || h.b1 === h.b0) {
			// lines only added or only taken out: the line break goes with them
			if (h.a1 === h.a0) {
				if (h.b1 < lb.length) b1 = startB[h.b1];
				else if (b0 > 0) (b0--, a0--, a1--);
			} else {
				if (h.a1 < la.length) a1 = startA[h.a1];
				else if (a0 > 0) (a0--, b0--, b1--);
			}
		}
		const partA = midA.slice(a0, a1);
		const partB = midB.slice(b0, b1);
		if (partA === partB) continue;
		const d = diffOne(partA, partB);
		out.push({ at: one.at + a0 + d.at, del: d.del, ins: d.ins });
	}
	if (!out.length) return [one];
	out.sort((x, y) => y.at - x.at);
	return out;
}

export interface Hunk {
	a0: number;
	a1: number;
	b0: number;
	b1: number;
}

/** Runs that differ between two lists (Myers' shortest edit): a[a0, a1) became b[b0, b1). Null when there are too many to be worth it. */
export function lineHunks(a: readonly string[], b: readonly string[]): Hunk[] | null {
	const n = a.length;
	const m = b.length;
	const max = Math.min(n + m, EDIT_MAX);
	const size = 2 * max + 1;
	const v = new Int32Array(size);
	const trace: Int32Array[] = [];
	let found = -1;
	for (let d = 0; d <= max && found < 0; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) (x++, y++);
			v[max + k] = x;
			if (x >= n && y >= m) {
				found = d;
				break;
			}
		}
	}
	if (found < 0) return null;
	// walk back from the end, gathering the lines taken out and put in
	const hunks: Hunk[] = [];
	let x = n;
	let y = m;
	let cur: Hunk | null = null;
	for (let d = found; d > 0; d--) {
		const prev = trace[d];
		const k = x - y;
		const down = k === -d || (k !== d && prev[max + k - 1] < prev[max + k + 1]);
		const pk = down ? k + 1 : k - 1;
		const px = prev[max + pk];
		const py = px - pk;
		// the diagonal walked after the step
		const sx = down ? px : px + 1;
		const sy = down ? py + 1 : py;
		if (x > sx || y > sy) cur = null; // unchanged lines lie between this step and the one after it
		if (!cur) {
			cur = { a0: sx, a1: sx, b0: sy, b1: sy };
			hunks.push(cur);
		}
		if (down) cur.b0 = py;
		else cur.a0 = px;
		x = px;
		y = py;
	}
	hunks.reverse();
	return hunks;
}

// ── two writers ──────────────────────────────────────────────────────────────

/**
 * Splice `a` moved past splice `b`, which was applied first to the same text. This is the Core's
 * own rule (core/patch.mjs in the reference build), kept here so a page can foresee what the Core
 * will make of a change that is still on its way. The Core's answer is what counts: see sync.ts.
 */
export function shiftSplice(a: Splice, b: Splice): Splice {
	const aEnd = a.at + a.del;
	const bEnd = b.at + b.del;
	const grown = b.ins.length - b.del;
	if (bEnd <= a.at) return { ...a, at: a.at + grown };
	if (b.at >= aEnd) return a;
	const shared = Math.min(aEnd, bEnd) - Math.max(a.at, b.at);
	if (a.at < b.at && aEnd > bEnd) return { ...a, del: a.del + grown };
	if (a.at < b.at) return { ...a, del: a.del - shared };
	return { ...a, at: b.at + b.ins.length, del: a.del - shared };
}

/** A set of splices (all written against one text) moved past another such set that was applied first. */
export function shiftSplices(mine: readonly Splice[], theirs: readonly Splice[]): Splice[] {
	// theirs, first place first, each then stands on the text the ones before it left
	const inOrder = [...theirs].sort((x, y) => x.at - y.at);
	let grown = 0;
	const seq = inOrder.map((t) => {
		const moved = { ...t, at: t.at + grown };
		grown += t.ins.length - t.del;
		return moved;
	});
	return mine.map((m) => seq.reduce((op, t) => shiftSplice(op, t), m)).filter((op) => op.del > 0 || op.ins !== "");
}

/**
 * Another writer's splices (written against `base`), moved onto a text that also holds this page's
 * own changes `mine` (written against the same `base`, not yet in the Core). The Core will merge
 * this page's changes after the other writer's (shiftSplice above), so here:
 *
 *   their words go in before words this page typed at the same place;
 *   what they deleted goes, but words this page typed inside it stay;
 *   what this page already deleted is not deleted twice;
 *   words of theirs inside a stretch this page replaced whole are gone with it.
 *
 * Answers splices against the page's text, to be carried out in the order given (the last place
 * first). Whatever this gives, the page and the Core end the same: the page sends the Core the
 * difference between what the Core has and what the page shows (sync.ts).
 */
export function carryOver(remote: readonly Splice[], mine: readonly Splice[]): Splice[] {
	const local = [...mine].sort((x, y) => x.at - y.at || x.del - y.del);
	// how far the page's own changes that end at or before a place of `base` have moved it
	const movedBy = (place: number, strictStart: boolean) => {
		let moved = 0;
		for (const m of local) {
			if (m.at + m.del > place) break;
			if (strictStart && m.at === place) continue;
			moved += m.ins.length - m.del;
		}
		return moved;
	};
	const out: Array<Splice & { order: number }> = [];
	remote.forEach((r, order) => {
		const rEnd = r.at + r.del;
		// a stretch this page replaced whole, with theirs strictly inside it: theirs is gone with it
		if (local.some((m) => m.at < r.at && m.at + m.del > rEnd)) return;
		// where their words go, in the page's text
		let insAt: number;
		const inside = local.find((m) => m.at < r.at && m.at + m.del > r.at);
		if (inside) {
			// the place lies in a stretch this page deleted from before it: after the page's own words there
			let before = 0;
			for (const m of local) {
				if (m === inside) break;
				before += m.ins.length - m.del;
			}
			insAt = inside.at + before + inside.ins.length;
		} else insAt = r.at + movedBy(r.at, r.del === 0);
		// the stretches of the page's text that go: theirs, less what this page deleted, split around what it typed inside
		const cuts: Array<[number, number]> = [];
		let from = r.at;
		for (const m of local) {
			const mEnd = m.at + m.del;
			if (mEnd <= r.at) continue;
			if (m.at >= rEnd) break;
			if (m.at > from) cuts.push([from + movedBy(from, false), m.at - from]);
			from = Math.max(from, Math.min(mEnd, rEnd));
		}
		if (from < rEnd) cuts.push([from + movedBy(from, false), rEnd - from]);
		let placed = r.ins === "";
		for (const [at, del] of cuts) {
			if (!placed && at === insAt) {
				out.push({ at, del, ins: r.ins, order });
				placed = true;
			} else out.push({ at, del, ins: "", order });
		}
		if (!placed) out.push({ at: insAt, del: 0, ins: r.ins, order });
	});
	// the last place first; of two at one place, the later of theirs first, so the earlier ends before it
	out.sort((x, y) => y.at - x.at || y.del - x.del || y.order - x.order);
	return out.map(({ at, del, ins }) => ({ at, del, ins }));
}
