import { ChangeSet } from "@codemirror/state";
import { describe, expect, test } from "vitest";
import { applySplices, changesOf, rangeDiff, splicesOf, textOf } from "../src/sync/splices";

describe("splices and CodeMirror's change sets", () => {
	test("a change set becomes splices that do the same, in order", () => {
		const before = "<h1>Tram</h1>\n<p>old</p>";
		const changes = ChangeSet.of([{ from: 4, to: 8, insert: "Tram 28" }, { from: 17, to: 20, insert: "new" }], before.length);
		const splices = splicesOf(changes, textOf(before));
		expect(splices).toEqual([
			{ op: "text", path: "/source", at: 4, del: 4, ins: "Tram 28" },
			{ op: "text", path: "/source", at: 20, del: 3, ins: "new" },
		]);
		expect(applySplices(before, splices)).toBe("<h1>Tram 28</h1>\n<p>new</p>");
		expect(changesOf(splices, before.length).apply(textOf(before)).toString()).toBe("<h1>Tram 28</h1>\n<p>new</p>");
	});
	test("a change never cuts an emoji in two", () => {
		const before = "a😀b";
		// what a unit-by-unit diff makes of one emoji typed over another: only the second half differs
		const changes = ChangeSet.of([{ from: 2, to: 3, insert: "\ude03" }], before.length);
		const [s] = splicesOf(changes, textOf(before));
		expect(s).toEqual({ op: "text", path: "/source", at: 1, del: 2, ins: "😃" });
	});
	test("the one range between two texts keeps what they share at both ends", () => {
		expect(rangeDiff("<p>one</p>", "<p>one two</p>")).toEqual({ from: 6, to: 6, ins: " two" });
		expect(rangeDiff("same", "same")).toBeNull();
		expect(rangeDiff("a😀b", "a😃b")).toEqual({ from: 1, to: 3, ins: "😃" });
	});
});
