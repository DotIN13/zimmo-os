// The arithmetic of marks and the operations on the state: nothing here needs a page.

import { describe, expect, it } from "vitest";
import { boundsOf, hits, inverse, lines, marksOf, moved, patch, put, resized, simplified, take, turned, words, wrapped, type Mark, type State } from "../src/model.ts";

const base: State = { blob: "x", size: 1, type: "application/pdf" };
const apply = (state: State, ops: ReturnType<typeof put>): State => {
	const out = structuredClone(state) as unknown as Record<string, unknown>;
	for (const op of ops) {
		const parts = op.path.split("/").slice(1);
		let at = out;
		for (const part of parts.slice(0, -1)) at = at[part] as Record<string, unknown>;
		const key = parts.at(-1)!;
		if (op.op === "remove") delete at[key];
		else if (op.op === "add" || op.op === "replace") at[key] = structuredClone(op.value);
	}
	return out as unknown as State;
};

describe("the state", () => {
	it("makes a map with its first entry and takes it away with its last", () => {
		const one = apply(base, put(base, "marks", "a", { p: 3, k: "ink", c: "#000000" }));
		expect(one.marks).toEqual({ a: { p: 3, k: "ink", c: "#000000" } });
		const two = apply(one, put(one, "marks", "b", { p: 3, k: "note", c: "#ffd60a" }));
		expect(Object.keys(two.marks!)).toEqual(["a", "b"]);
		expect(take(two, "marks", ["a"])).toEqual([{ op: "remove", path: "/marks/a" }]);
		// the last one out takes the map with it: a PDF with nothing on it is written as it came
		expect(take(one, "marks", ["a"])).toEqual([{ op: "remove", path: "/marks" }]);
		expect(take(base, "marks", ["a"])).toEqual([]);
	});

	it("changes a mark one field at a time, so two people changing different things both land", () => {
		const mark: Mark = { p: 3, k: "rect", c: "#ff3b30", r: [0, 0, 10, 10], note: "old" };
		expect(patch("a", mark, { c: "#34c759", w: 2, note: undefined })).toEqual([
			{ op: "replace", path: "/marks/a/c", value: "#34c759" },
			{ op: "add", path: "/marks/a/w", value: 2 },
			{ op: "remove", path: "/marks/a/note" },
		]);
	});

	it("works out how to take a change back before it is made", () => {
		const one = apply(base, put(base, "marks", "a", { p: 3, k: "ink", c: "#000000", w: 2 }));
		const ops = [...patch("a", one.marks!.a!, { w: 4, note: "new" }), ...put(one, "turns", "3", 90)];
		const back = inverse(one, ops);
		expect(apply(apply(one, ops), back)).toEqual(one);
		// and a removal is taken back with what was there
		expect(inverse(one, take(one, "marks", ["a"]))).toEqual([{ op: "add", path: "/marks", value: one.marks }]);
	});

	it("lists marks oldest first, and keys with a slash keep whole", () => {
		const s: State = { ...base, marks: { b: { p: 1, k: "ink", c: "#000", at: 2 }, a: { p: 1, k: "ink", c: "#000", at: 2 }, c: { p: 1, k: "ink", c: "#000", at: 1 } }, fields: {} };
		expect(marksOf(s).map(([id]) => id)).toEqual(["c", "a", "b"]);
		expect(put(s, "fields", "form/name", "Ana")).toEqual([{ op: "add", path: "/fields/form~1name", value: "Ana" }]);
	});
});

describe("a mark's geometry", () => {
	const ink: Mark = { p: 1, k: "ink", c: "#000", w: 2, paths: [[10, 10, 30, 50]] };
	it("has a box, its stroke's thickness included", () => {
		expect(boundsOf(ink)).toEqual([9, 9, 31, 51]);
		expect(boundsOf({ p: 1, k: "note", c: "#000", r: [100, 200] })).toEqual([100, 200, 120, 220]);
		expect(boundsOf({ p: 1, k: "rect", c: "#000", r: [30, 40, 10, 20] })).toEqual([10, 20, 30, 40]);
	});
	it("moves whole, and stretches to a new box", () => {
		expect(moved(ink, 5, -5)).toEqual({ paths: [[15, 5, 35, 45]] });
		const wide = resized({ p: 1, k: "rect", c: "#000", r: [0, 0, 10, 10] }, [0, 0, 30, 10]);
		expect(wide).toEqual({ r: [0, 0, 30, 10] });
		// a stroke stretched to its own box stays as it was
		expect(resized(ink, boundsOf(ink))).toEqual({ paths: [[10, 10, 30, 50]] });
	});
	it("is hit on its line, not in the empty middle of a box", () => {
		const box: Mark = { p: 1, k: "rect", c: "#000", w: 2, r: [0, 0, 100, 100] };
		expect(hits(box, 1, 50, 3)).toBe(true);
		expect(hits(box, 50, 50, 3)).toBe(false);
		expect(hits({ ...box, fill: "#fff" }, 50, 50, 3)).toBe(true);
		expect(hits(ink, 20, 30, 3)).toBe(true);
		expect(hits(ink, 12, 48, 3)).toBe(false);
		const high: Mark = { p: 1, k: "highlight", c: "#ff0", q: [[0, 20, 100, 20, 0, 0, 100, 0]] };
		expect(hits(high, 50, 10, 0)).toBe(true);
		expect(hits(high, 50, 30, 0)).toBe(false);
	});
});

describe("selected words", () => {
	it("are joined a line at a time", () => {
		const made = lines([
			[10, 10, 40, 22],
			[42, 11, 90, 22],
			[10, 30, 60, 42],
			[10, 10, 40, 22],
		]);
		expect(made).toEqual([
			[10, 10, 90, 22],
			[10, 30, 60, 42],
		]);
	});
	it("two columns on one line stay two boxes", () => {
		expect(lines([[10, 10, 40, 22], [300, 10, 340, 22]]).length).toBe(2);
	});
});

describe("a drawn stroke", () => {
	it("loses the points that say nothing and keeps its corners", () => {
		const straight = [0, 0, 1, 0.01, 2, 0, 3, -0.01, 4, 0];
		expect(simplified(straight, 0.1)).toEqual([0, 0, 4, 0]);
		const corner = [0, 0, 5, 0, 10, 0, 10, 5, 10, 10];
		expect(simplified(corner, 0.1)).toEqual([0, 0, 10, 0, 10, 10]);
	});
});

describe("typed words", () => {
	const measure = (run: string) => run.length * 10;
	it("wrap at the box's width, between words", () => {
		expect(wrapped("the quick brown fox", 100, measure)).toEqual(["the quick", "brown fox"]);
		expect(wrapped("one\ntwo", 100, measure)).toEqual(["one", "two"]);
	});
	it("a word longer than the box is cut, and scripts without spaces wrap at any letter", () => {
		expect(wrapped("abcdefghijklmno", 100, measure)).toEqual(["abcdefghij", "klmno"]);
		expect(wrapped("中文批注很长的一句话", 50, measure)).toEqual(["中文批注很", "长的一句话"]);
	});
});

describe("small things", () => {
	it("a page's turn is the PDF's own and the turns added, within one whole turn", () => {
		expect(turned(90, 270)).toBe(0);
		expect(turned(0, -90)).toBe(270);
		expect(turned(180, undefined)).toBe(180);
	});
	it("a mark says what it is in a few words", () => {
		expect(words({ p: 1, k: "highlight", c: "#ff0", text: "the tram", note: "book it" })).toBe("Highlight: book it");
		expect(words({ p: 1, k: "ink", c: "#000", mul: true })).toBe("Highlighter");
		expect(words({ p: 1, k: "text", c: "#000", text: "Hello" })).toBe("Text: Hello");
	});
});
