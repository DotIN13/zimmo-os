// The arithmetic on text splices: the smallest change between two texts, on character edges,
// and one writer's changes carried over another's.

import { describe, expect, it } from "vitest";
import { applySplices, carryOver, cutsPair, diffOne, diffSplices, shiftSplice, shiftSplices, type Splice } from "../src/bridge/splice";

const onEdges = (text: string, ops: Splice[]) => {
	for (const op of ops) {
		expect(cutsPair(text, op.at), `at ${op.at} cuts a character`).toBe(false);
		expect(cutsPair(text, op.at + op.del), `end ${op.at + op.del} cuts a character`).toBe(false);
		expect(/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(op.ins), "ins holds a lone half").toBe(false);
		for (let i = 0; i < op.ins.length; i++) {
			const c = op.ins.charCodeAt(i);
			if (c >= 0xd800 && c <= 0xdbff) expect(op.ins.charCodeAt(i + 1) >= 0xdc00 && op.ins.charCodeAt(i + 1) <= 0xdfff).toBe(true);
		}
	}
};

describe("the smallest change", () => {
	it("is one splice for one place", () => {
		expect(diffSplices("hello world", "hello brave world")).toEqual([{ at: 6, del: 0, ins: "brave " }]);
		expect(diffSplices("abc", "abc")).toEqual([]);
		expect(diffSplices("", "x")).toEqual([{ at: 0, del: 0, ins: "x" }]);
		expect(diffSplices("x", "")).toEqual([{ at: 0, del: 1, ins: "" }]);
	});

	it("is one splice for each place when lines apart change", () => {
		const a = "one\ntwo\nthree\nfour\nfive\n";
		const b = "ONE\ntwo\nthree\nfour\nFIVE\n";
		const ops = diffSplices(a, b);
		expect(ops).toEqual([
			{ at: 19, del: 4, ins: "FIVE" },
			{ at: 0, del: 3, ins: "ONE" },
		]);
		expect(applySplices(a, ops)).toBe(b);
	});

	it("gives lines added and taken out as their own splices", () => {
		const a = "a\nb\nc\nd\ne\nf\n";
		const b = "a\nNEW\nb\nc\nd\nf\nlast\n";
		const ops = diffSplices(a, b);
		expect(applySplices(a, ops)).toBe(b);
		expect(ops.length).toBe(3);
		for (const op of ops) expect(op.del + op.ins.length).toBeLessThan(6);
	});

	it("holds for random texts", () => {
		let seed = 7;
		const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
		const words = ["alpha", "beta", "gamma", "", "- item", "# head", "x", "😀", "é", "𝒳y"];
		const make = () => Array.from({ length: rnd(12) }, () => words[rnd(words.length)]).join("\n");
		for (let i = 0; i < 2000; i++) {
			const a = make();
			let b = a;
			for (let k = rnd(4); k > 0; k--) {
				const lines = b.split("\n");
				const at = rnd(lines.length + 1);
				if (rnd(3) === 0) lines.splice(at, 1);
				else if (rnd(2) === 0) lines.splice(at, 0, words[rnd(words.length)]);
				else if (lines[at] !== undefined) lines[at] = lines[at].slice(0, rnd(3)) + words[rnd(words.length)];
				b = lines.join("\n");
			}
			const ops = diffSplices(a, b);
			expect(applySplices(a, ops)).toBe(b);
			onEdges(a, ops);
			for (let k = 1; k < ops.length; k++) expect(ops[k].at + ops[k].del).toBeLessThanOrEqual(ops[k - 1].at);
		}
	});
});

describe("a character is never cut in two", () => {
	it("replacing one emoji with another that shares its first half", () => {
		// 😀 is d83d de00, 😁 is d83d de01: the two share their first half
		const a = "hi 😀 there";
		const b = "hi 😁 there";
		const op = diffOne(a, b);
		expect(op).toEqual({ at: 3, del: 2, ins: "😁" });
		onEdges(a, [op]);
		expect(diffSplices(a, b)).toEqual([op]);
	});

	it("replacing one emoji with another that shares its second half", () => {
		// U+1F600 d83d de00 and U+1FA00 d83e de00
		const a = "x\u{1F600}y";
		const b = "x\u{1FA00}y";
		const op = diffOne(a, b);
		expect(op).toEqual({ at: 1, del: 2, ins: "\u{1FA00}" });
		onEdges(a, [op]);
	});

	it("deleting an emoji", () => {
		const a = "😀😀😀";
		const b = "😀😀";
		const ops = diffSplices(a, b);
		expect(applySplices(a, ops)).toBe(b);
		onEdges(a, ops);
		expect(ops[0].del).toBe(2);
		const one = diffSplices("a😀b", "ab");
		expect(one).toEqual([{ at: 1, del: 2, ins: "" }]);
		// between two that share a half
		const two = diffSplices("😀😁", "😁");
		expect(applySplices("😀😁", two)).toBe("😁");
		onEdges("😀😁", two);
	});

	it("adding an emoji beside one that shares a half", () => {
		const a = "😀";
		const b = "😀😁";
		const ops = diffSplices(a, b);
		expect(applySplices(a, ops)).toBe(b);
		onEdges(a, ops);
		const c = diffSplices("😁", "😀😁");
		expect(applySplices("😁", c)).toBe("😀😁");
		onEdges("😁", c);
	});
});

describe("two writers", () => {
	// the Core's merge, as the reference build does it: mine is moved past theirs, which went first
	const core = (base: string, theirs: Splice[], mine: Splice[]) => applySplices(applySplices(base, theirs), shiftSplices(mine, theirs));
	// the page: it holds mine already, and theirs is carried over it
	const page = (base: string, theirs: Splice[], mine: Splice[]) => applySplices(applySplices(base, mine), carryOver(theirs, mine));

	it("both typing at the same place keep their words, theirs first", () => {
		const base = "ab";
		const mine = [{ at: 1, del: 0, ins: "MINE" }];
		const theirs = [{ at: 1, del: 0, ins: "theirs" }];
		expect(core(base, theirs, mine)).toBe("atheirsMINEb");
		expect(page(base, theirs, mine)).toBe("atheirsMINEb");
	});

	it("words typed inside what the other deleted stay", () => {
		const base = "one two three";
		const mine = [{ at: 5, del: 0, ins: "X" }];
		const theirs = [{ at: 4, del: 3, ins: "" }];
		expect(core(base, theirs, mine)).toBe("one X three");
		expect(page(base, theirs, mine)).toBe("one X three");
	});

	it("the same deletion is made once", () => {
		const base = "one two three";
		const d = [{ at: 4, del: 4, ins: "" }];
		expect(core(base, d, d)).toBe("one three");
		expect(page(base, d, d)).toBe("one three");
	});

	it("agrees with the Core's rule on random pairs", () => {
		let seed = 11;
		const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
		const one = (len: number): Splice => {
			const at = rnd(len + 1);
			const del = rnd(3) === 0 ? 0 : rnd(Math.min(4, len - at) + 1);
			return { at, del, ins: rnd(3) === 0 && del ? "" : "xyz".slice(0, 1 + rnd(3)).toUpperCase() };
		};
		let same = 0;
		const n = 5000;
		for (let i = 0; i < n; i++) {
			const base = "abcdefghij".slice(0, 2 + rnd(9));
			const mine = [one(base.length)];
			const theirs = [{ ...one(base.length), ins: "pq".slice(0, rnd(3)) }].filter((s) => s.del || s.ins);
			if (!theirs.length || (!mine[0].del && !mine[0].ins)) {
				same++;
				continue;
			}
			if (core(base, theirs, mine) === page(base, theirs, mine)) same++;
			else throw new Error(`differs: ${JSON.stringify({ base, mine, theirs, core: core(base, theirs, mine), page: page(base, theirs, mine) })}`);
		}
		expect(same).toBe(n);
	});

	it("shiftSplice is the Core's", () => {
		expect(shiftSplice({ at: 5, del: 0, ins: "x" }, { at: 2, del: 0, ins: "abc" })).toEqual({ at: 8, del: 0, ins: "x" });
		expect(shiftSplice({ at: 2, del: 0, ins: "x" }, { at: 2, del: 0, ins: "abc" })).toEqual({ at: 5, del: 0, ins: "x" });
		expect(shiftSplice({ at: 2, del: 4, ins: "" }, { at: 3, del: 1, ins: "" })).toEqual({ at: 2, del: 3, ins: "" });
	});
});
