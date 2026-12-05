import { describe, expect, test } from "vitest";
import { apply, carried, diff, lineOf, readLines, tick, toggleList } from "../src/lines.ts";

describe("a sticker's lines", () => {
	test("bullets and tick boxes are read off the start of a line", () => {
		expect(readLines("Pack\n- socks\n[] adapter\n[x] tickets\n- [ ] maps\n")).toEqual([
			{ kind: "plain", text: "Pack" },
			{ kind: "bullet", text: "socks" },
			{ kind: "todo", text: "adapter", done: false },
			{ kind: "todo", text: "tickets", done: true },
			{ kind: "todo", text: "maps", done: false },
			{ kind: "plain", text: "" },
		]);
	});
	test("a tick changes the inside of the box and nothing else", () => {
		const text = "Pack\n[] adapter\n[ ] maps";
		expect(apply(text, tick(text, 1, true)!)).toBe("Pack\n[x] adapter\n[ ] maps");
		expect(apply(text, tick(text, 2, true)!)).toBe("Pack\n[] adapter\n[x] maps");
		expect(apply("[x] a", tick("[x] a", 0, false)!)).toBe("[ ] a");
		expect(tick(text, 0, true)).toBeNull();
		expect(tick(text, 1, false)).toBeNull();
	});
	test("a check list is made of the lines with words, and unmade when they all are one", () => {
		expect(apply("milk\n- eggs\n\ntea", toggleList("milk\n- eggs\n\ntea")!)).toBe("[] milk\n[] eggs\n\n[] tea");
		expect(apply("[] milk\n[x] eggs", toggleList("[] milk\n[x] eggs")!)).toBe("milk\neggs");
		expect(apply("a\nb\nc", toggleList("a\nb\nc", 1, 1)!)).toBe("a\n[] b\nc");
		expect(apply("", toggleList("")!)).toBe("[] ");
	});
	test("typing is the smallest splice, and a caret is carried past another's", () => {
		expect(diff("Book the tram", "Book the old tram")).toEqual({ at: 9, del: 0, ins: "old " });
		expect(diff("same", "same")).toBeNull();
		expect(carried(10, { at: 2, del: 0, ins: "abc" })).toBe(13);
		expect(carried(1, { at: 2, del: 0, ins: "abc" })).toBe(1);
		expect(carried(5, { at: 2, del: 6, ins: "x" })).toBe(3);
		expect(lineOf("a\nbc\nd", 3)).toBe(1);
	});
});
