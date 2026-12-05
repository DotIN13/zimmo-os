// Another writer's change, laid into the editor's document where it belongs.
//
// The change arrives as the note's new Markdown. It is read into the document it means, and the
// editor's own document is turned into that one by the smallest steps that do it: letters put in
// or taken out where they changed, a style added or taken off, a block's kind changed around its
// words. Everything else is the same nodes as before, so the person's caret and selection ride
// through on ProseMirror's own mapping, their scroll does not move, and their undo history (which
// these steps are kept out of) still undoes their own typing and nothing of the other writer's.
//
// Only when the steps do not come out at the document that was read is the content replaced
// whole; then the caret is put back by its place.

import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep, type Transform } from "@tiptap/pm/transform";
import { lineHunks } from "./splice";

/** A transaction that turns the editor's document into `target`, in place. `whole` tells that it had to replace everything. */
export function stepsTo(state: EditorState, target: PMNode): { tr: Transaction; whole: boolean } {
	let tr = state.tr;
	let whole = false;
	try {
		patchBlocks(tr, state.doc, target, 0);
	} catch {
		// a step that did not fit; the check below takes the other way
	}
	if (!tr.doc.eq(target)) {
		whole = true;
		const head = state.selection.head;
		const anchor = state.selection.anchor;
		tr = state.tr.replaceWith(0, state.doc.content.size, target.content);
		const at = (pos: number) => tr.doc.resolve(Math.max(0, Math.min(pos, tr.doc.content.size)));
		try {
			tr.setSelection(TextSelection.between(at(anchor), at(head)));
		} catch {
			tr.setSelection(Selection.near(at(head)));
		}
	}
	else if (state.selection instanceof TextSelection) {
		// Words another writer puts in exactly at the caret go after it: the caret stays with the
		// person's own words, so two people typing at one place each keep their words together.
		// A selection does not grow to take in what was put in at its edges.
		const { anchor, head, empty } = state.selection;
		const side = (pos: number, other: number) => (empty ? -1 : pos < other ? 1 : -1);
		try {
			tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(anchor, side(anchor, head)), tr.mapping.map(head, side(head, anchor))));
		} catch {
			// a place that is no longer in text: ProseMirror's own mapping stands
		}
	}
	tr.setMeta("addToHistory", false);
	tr.setMeta("remote", true);
	return { tr, whole };
}

/**
 * Turns the children of `from` into those of `to`. `start` is where `from`'s content starts in the
 * transform's document. Children are taken from the last to the first, so a change never moves a
 * place still to be visited.
 */
function patchBlocks(tr: Transform, from: PMNode, to: PMNode, start: number): void {
	if (from.content.eq(to.content)) return;
	if (from.inlineContent && to.inlineContent) return patchInline(tr, from, to, start);
	// the children both have, at the start and at the end
	let head = 0;
	const most = Math.min(from.childCount, to.childCount);
	while (head < most && same(from.child(head), to.child(head))) head++;
	let tail = 0;
	while (tail < most - head && same(from.child(from.childCount - 1 - tail), to.child(to.childCount - 1 - tail))) tail++;
	const a = [] as PMNode[];
	for (let i = head; i < from.childCount - tail; i++) a.push(from.child(i));
	const b = [] as PMNode[];
	for (let i = head; i < to.childCount - tail; i++) b.push(to.child(i));
	let pos = start;
	for (let i = 0; i < head; i++) pos += from.child(i).nodeSize;
	if (a.length === b.length) {
		// as many as before: each is changed into its counterpart, the last first
		const at: number[] = [];
		for (const node of a) {
			at.push(pos);
			pos += node.nodeSize;
		}
		for (let i = a.length - 1; i >= 0; i--) patchNode(tr, a[i], b[i], at[i]);
		return;
	}
	// Blocks were added, taken out, split or joined. Old and new are matched up (a block with the
	// one it became), and each piece is done by itself, the last first.
	const end = pos + a.reduce((n, node) => n + node.nodeSize, 0);
	const pieces = a.length * b.length <= 250_000 ? align(a, b) : null;
	if (!pieces) return reach(tr, from, a, b, pos);
	const at: number[] = [];
	let p = pos;
	for (const node of a) {
		at.push(p);
		p += node.nodeSize;
	}
	let cursor = end;
	for (let k = pieces.length - 1; k >= 0; k--) {
		const piece = pieces[k];
		if (piece.kind === "pair") {
			patchNode(tr, a[piece.i], b[piece.j], at[piece.i]);
			cursor = at[piece.i];
		} else if (piece.kind === "out") {
			tr.delete(at[piece.i], at[piece.i] + a[piece.i].nodeSize);
			cursor = at[piece.i];
		} else if (piece.kind === "in") tr.insert(cursor, b[piece.j]);
		else {
			reach(tr, from, a.slice(piece.i, piece.i + piece.n), b.slice(piece.j, piece.j + piece.m), at[piece.i]);
			cursor = at[piece.i];
		}
	}
}

const same = (a: PMNode, b: PMNode) => a === b || a.eq(b);

type Piece = { kind: "pair"; i: number; j: number } | { kind: "out"; i: number } | { kind: "in"; j: number } | { kind: "reach"; i: number; n: number; j: number; m: number };

/**
 * Matches the blocks of `a` to those of `b`, in order: a block with itself where it did not
 * change, else with a block of its kind. A paragraph matched to one of two that together hold its
 * words was split (and two matched to one, joined): those go together as one piece, so the words
 * on both sides of the split keep their places.
 */
function align(a: PMNode[], b: PMNode[]): Piece[] {
	const n = a.length;
	const m = b.length;
	const score = (x: PMNode, y: PMNode) => (same(x, y) ? 4 : x.type === y.type ? (x.isTextblock && x.textContent === y.textContent ? 3 : 1) : -1);
	// best[i][j]: the best total for a[i..] against b[j..]
	const best: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			const s = score(a[i], b[j]);
			best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], s > 0 ? s + best[i + 1][j + 1] : -1);
		}
	}
	const out: Piece[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		const s = i < n && j < m ? score(a[i], b[j]) : -1;
		if (s > 0 && best[i][j] === s + best[i + 1][j + 1]) out.push({ kind: "pair", i: i++, j: j++ });
		else if (i < n && (j >= m || best[i][j] === best[i + 1][j])) out.push({ kind: "out", i: i++ });
		else out.push({ kind: "in", j: j++ });
	}
	// a pair with a block put in or taken out beside it, whose words together are the pair's: a split or a join
	const text = (x: PMNode) => x.textContent;
	for (let k = 0; k + 1 < out.length; k++) {
		const x = out[k];
		const y = out[k + 1];
		if (x.kind === "pair" && y.kind === "in" && a[x.i].isTextblock && b[y.j].isTextblock && !same(a[x.i], b[x.j]) && text(a[x.i]) === text(b[x.j]) + text(b[y.j])) out.splice(k, 2, { kind: "reach", i: x.i, n: 1, j: x.j, m: 2 });
		else if (x.kind === "in" && y.kind === "pair" && a[y.i].isTextblock && b[x.j].isTextblock && !same(a[y.i], b[y.j]) && text(a[y.i]) === text(b[x.j]) + text(b[y.j])) out.splice(k, 2, { kind: "reach", i: y.i, n: 1, j: x.j, m: 2 });
		else if (x.kind === "pair" && y.kind === "out" && a[x.i].isTextblock && a[y.i].isTextblock && !same(a[x.i], b[x.j]) && text(b[x.j]) === text(a[x.i]) + text(a[y.i])) out.splice(k, 2, { kind: "reach", i: x.i, n: 2, j: x.j, m: 1 });
		else if (x.kind === "out" && y.kind === "pair" && a[x.i].isTextblock && a[y.i].isTextblock && !same(a[y.i], b[y.j]) && text(b[y.j]) === text(a[x.i]) + text(a[y.i])) out.splice(k, 2, { kind: "reach", i: x.i, n: 2, j: y.j, m: 1 });
	}
	return out;
}

/**
 * Turns the run of blocks `a` (standing at `pos`, inside `parent`) into the run `b` by replacing
 * the smallest stretch that differs, reaching into the blocks at its edges.
 */
function reach(tr: Transform, parent: PMNode, a: PMNode[], b: PMNode[], pos: number): void {
	const fa = Fragment.from(a);
	const fb = Fragment.from(b);
	const ds = fa.findDiffStart(fb, pos);
	if (ds === null) return;
	const de = fa.findDiffEnd(fb, pos + fa.size, pos + fb.size)!;
	let endA = de.a;
	let endB = de.b;
	const over = ds - Math.min(endA, endB);
	if (over > 0) {
		endA += over;
		endB += over;
	}
	// The stretch is taken from the target as it stands there: up to `ds` and from `endA` on the two
	// runs are built alike, so it fits as it is (ProseMirror's own fitting would refuse to reach
	// across a table cell's edge).
	const held = parent.type.create(parent.attrs, fb);
	const done = tr.maybeStep(new ReplaceStep(ds, endA, held.slice(ds - pos, endB - pos)));
	if (done.failed || !tr.doc.slice(pos, pos + fb.size).content.eq(fb)) {
		// it did not fit after all: the run is replaced whole
		const size = done.failed ? fa.size : fa.size + (endB - ds) - (endA - ds);
		tr.replaceWith(pos, pos + size, fb);
	}
}

/** A block that is one text block, perhaps inside holders that each hold only it (a list of one item): the holders, then the text block. */
function chainOf(node: PMNode): { holders: PMNode[]; leaf: PMNode } | null {
	const holders: PMNode[] = [];
	let at = node;
	while (!at.isTextblock) {
		if (at.childCount !== 1 || at.isLeaf) return null;
		holders.push(at);
		at = at.firstChild!;
	}
	return { holders, leaf: at };
}

/** Turns one block into another that stands in its place. */
function patchNode(tr: Transform, from: PMNode, to: PMNode, pos: number): void {
	if (same(from, to)) return;
	// A line of text that was put into a list or a quote, taken out of one, or moved from one kind
	// to another: the holders around it are changed, and its words stay where they are.
	const a = chainOf(from);
	const b = chainOf(to);
	if (a && b && (a.holders.length || b.holders.length) && !(a.holders.length === b.holders.length && a.holders.every((h, i) => h.type === b.holders[i].type))) {
		const depth = a.holders.length;
		if (depth) tr.step(new ReplaceAroundStep(pos, pos + from.nodeSize, pos + depth, pos + from.nodeSize - depth, Slice.empty, 0, true));
		patchNode(tr, a.leaf, b.leaf, pos);
		if (b.holders.length) {
			let wrap = Fragment.empty;
			for (let i = b.holders.length - 1; i >= 0; i--) wrap = Fragment.from(b.holders[i].type.create(b.holders[i].attrs, wrap, b.holders[i].marks));
			tr.step(new ReplaceAroundStep(pos, pos + b.leaf.nodeSize, pos, pos + b.leaf.nodeSize, new Slice(wrap, 0, 0), b.holders.length, true));
		}
		return;
	}
	const textKin = from.isTextblock && to.isTextblock && !from.type.spec.code === !to.type.spec.code;
	const kin = from.type === to.type || ((textKin || (!from.isTextblock && !to.isTextblock)) && !from.isLeaf && !to.isLeaf && to.type.validContent(from.content));
	if (!kin || from.isLeaf || to.isLeaf) {
		tr.replaceWith(pos, pos + from.nodeSize, to);
		return;
	}
	// the same kind, or a kind that holds the same things: what it holds stays where it is
	if (from.type !== to.type || !from.hasMarkup(to.type, to.attrs, to.marks)) tr.setNodeMarkup(pos, to.type, to.attrs, to.marks);
	patchBlocks(tr, from, to, pos + 1);
}

/**
 * Turns the words of one block into another's: the letters that differ are replaced, each run of
 * them by itself, so a change at the start of a paragraph and another at its end leave the caret
 * between them where it was. Where only the styles on some letters differ, the styles are changed
 * and no letter moves.
 */
function patchInline(tr: Transform, from: PMNode, to: PMNode, start: number): void {
	const a = unitsOf(from);
	const b = unitsOf(to);
	// what both have at the start and at the end need not be compared
	let head = 0;
	const most = Math.min(a.keys.length, b.keys.length);
	while (head < most && a.keys[head] === b.keys[head]) head++;
	let tail = 0;
	while (tail < most - head && a.keys[a.keys.length - 1 - tail] === b.keys[b.keys.length - 1 - tail]) tail++;
	const hunks = lineHunks(a.keys.slice(head, a.keys.length - tail), b.keys.slice(head, b.keys.length - tail)) ?? [{ a0: 0, a1: a.keys.length - head - tail, b0: 0, b1: b.keys.length - head - tail }];
	for (let k = hunks.length - 1; k >= 0; k--) {
		const h = hunks[k];
		const a0 = head + h.a0;
		const a1 = head + h.a1;
		const b0 = head + h.b0;
		const b1 = head + h.b1;
		const fromPos = start + a.at[a0];
		const toPos = start + a.at[a1];
		let stylesOnly = a1 - a0 === b1 - b0 && a1 > a0;
		for (let i = 0; stylesOnly && i < a1 - a0; i++) if (a.text[a0 + i] === null || a.text[a0 + i] !== b.text[b0 + i]) stylesOnly = false;
		if (stylesOnly) {
			tr.removeMark(fromPos, toPos);
			to.slice(b.at[b0], b.at[b1]).content.forEach((node, offset) => {
				for (const mark of node.marks) tr.addMark(fromPos + offset, fromPos + offset + node.nodeSize, mark);
			});
		} else tr.step(new ReplaceStep(fromPos, toPos, to.slice(b.at[b0], b.at[b1])));
	}
}

interface Units {
	keys: string[]; // each unit as a string: two units alike have the same
	text: Array<string | null>; // the letter, for a unit of text
	at: number[]; // where each unit starts in the block's content, and one more: where the last ends
}

const sigs = new WeakMap<readonly unknown[], string>();

/** A block's words one unit at a time: each character with the styles on it, each inline node whole. */
function unitsOf(node: PMNode): Units {
	const keys: string[] = [];
	const text: Array<string | null> = [];
	const at: number[] = [];
	let pos = 0;
	node.forEach((child) => {
		let sig = sigs.get(child.marks);
		if (sig === undefined) sigs.set(child.marks, (sig = child.marks.map((m) => m.type.name + JSON.stringify(m.attrs)).join("|")));
		if (child.isText) {
			const t = child.text!;
			for (let i = 0; i < t.length; i++) {
				// a character and not half of one
				const code = t.charCodeAt(i);
				const n = code >= 0xd800 && code <= 0xdbff && i + 1 < t.length ? 2 : 1;
				const ch = t.slice(i, i + n);
				keys.push(ch + "\u0001" + sig);
				text.push(ch);
				at.push(pos + i);
				i += n - 1;
			}
		} else {
			keys.push("\u0002" + child.type.name + JSON.stringify(child.attrs) + child.textContent + "\u0001" + sig);
			text.push(null);
			at.push(pos);
		}
		pos += child.nodeSize;
	});
	at.push(pos);
	return { keys, text, at };
}
