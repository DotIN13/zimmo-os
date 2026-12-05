// Text splices, the one operation the Core merges character by character, and CodeMirror's change
// sets: each way between them.
//
// A splice is { op: "text", path: "/source", at, del, ins }: at place `at` (UTF-16 units, as a
// JavaScript string counts) take out `del` units and put in `ins`. A list of splices is applied in
// order, each to the text the one before left. A change set says the same thing in one step, every
// range counted in the text before any of it.
//
// A splice never cuts a character in two: an emoji is two units, and a change worked out unit by
// unit (a browser's own diff of what was typed) can start or end between them. Such a change is
// widened to the character's edge here, before it leaves.

import { ChangeSet, Text } from "@codemirror/state";

export interface Splice {
	op: "text";
	path: "/source";
	at: number;
	del: number;
	ins: string;
}

export const PATH = "/source";

const high = (c: number) => c >= 0xd800 && c <= 0xdbff;
const low = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Is place `at` of `text` between the two halves of one character? */
export function cuts(text: Text | string, at: number): boolean {
	if (at <= 0 || at >= text.length) return false;
	const pair = typeof text === "string" ? text.slice(at - 1, at + 1) : text.sliceString(at - 1, at + 1);
	return high(pair.charCodeAt(0)) && low(pair.charCodeAt(1));
}

/** A text as CodeMirror keeps it: lines, with "\n" between them whatever the file had. */
export const textOf = (s: string): Text => Text.of(s.split(/\r\n?|\n/));
export const plain = (s: string): string => (s.includes("\r") ? s.replace(/\r\n?/g, "\n") : s);

/**
 * The splices that do what `changes` does to `before`, in order. Each is whole characters; two
 * ranges that meet inside one character become one splice.
 */
export function splicesOf(changes: ChangeSet, before: Text): Splice[] {
	const ranges: { from: number; to: number; ins: string }[] = [];
	changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
		let from = fromA;
		let to = toA;
		let ins = inserted.toString();
		const last = ranges[ranges.length - 1];
		if (last && last.to > from) {
			// the range before was widened over the character this one starts in: they are one change
			last.ins = last.ins.slice(0, -1) + ins;
			last.to = Math.max(last.to, to);
			if (cuts(before, last.to)) last.ins += before.sliceString(last.to, ++last.to);
			return;
		}
		if (cuts(before, from)) ins = before.sliceString(--from, from + 1) + ins;
		if (cuts(before, to)) ins += before.sliceString(to, ++to);
		ranges.push({ from, to, ins });
	});
	let moved = 0; // how far the ranges already written have moved what follows
	return ranges.map(({ from, to, ins }) => {
		const splice: Splice = { op: "text", path: PATH, at: from + moved, del: to - from, ins };
		moved += ins.length - (to - from);
		return splice;
	});
}

/** One change set for splices applied in order to a text of `length` units. */
export function changesOf(splices: readonly { at: number; del?: number; ins?: string }[], length: number): ChangeSet {
	let all = ChangeSet.empty(length);
	for (const s of splices) {
		const at = Math.max(0, Math.min(s.at ?? 0, all.newLength));
		const to = Math.min(all.newLength, at + (s.del ?? 0));
		all = all.compose(ChangeSet.of({ from: at, to, insert: s.ins ?? "" }, all.newLength));
	}
	return all;
}

/** A string with splices applied in order, as the Core applies them. */
export function applySplices(text: string, splices: readonly { at: number; del?: number; ins?: string }[]): string {
	for (const s of splices) {
		const at = Math.max(0, Math.min(s.at ?? 0, text.length));
		text = text.slice(0, at) + (s.ins ?? "") + text.slice(at + (s.del ?? 0));
	}
	return text;
}

/** The one range that turns `a` into `b`: what they share at the start and at the end is left alone, whole characters kept. */
export function rangeDiff(a: string, b: string): { from: number; to: number; ins: string } | null {
	if (a === b) return null;
	let p = 0;
	const max = Math.min(a.length, b.length);
	while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
	let s = 0;
	while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
	if (cuts(a, p) || cuts(b, p)) p--;
	if (s > 0 && (cuts(a, a.length - s) || cuts(b, b.length - s))) s--;
	return { from: p, to: a.length - s, ins: b.slice(p, b.length - s) };
}
