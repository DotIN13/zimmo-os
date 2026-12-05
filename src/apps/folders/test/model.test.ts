// The arithmetic of Folders, away from any screen: names, paths, the order of rows, what a
// click selects, what a paste comes to, and the window's state as operations.

import { describe, expect, test } from "vitest";
import { copyName, freeName, nameProblem, renameRange } from "../src/model/names.ts";
import { crumbs, extOf, inTrash, isStanding, tilde, typedPath, writable } from "../src/model/paths.ts";
import { ago, kindOf, shownName, sizeWords, type Item } from "../src/model/kinds.ts";
import { arranged, flat, sorted, typeAhead } from "../src/model/sort.ts";
import { NONE, boxOf, click, gridStep, kept, marquee, move, selOf } from "../src/model/selection.ts";
import { decode, encode, plan } from "../src/model/clipboard.ts";
import { backOps, describe as say, goOps, historyAfter, sortOps, upOps, whole } from "../src/model/state.ts";
import { blocks, safeHref } from "../src/model/markdown.ts";
import { summarize } from "../src/model/summary.ts";

const HOME = "/Users/ana";
const item = (name: string, more: Partial<Item> = {}): Item => ({ name, path: `${HOME}/Documents/${name}`, kind: "file", type: null, size: 10, changed: 1000, madeBy: "ana", changedBy: null, app: null, role: null, ...more });
const actor = (id: string) => ({ id, name: id === "scout" ? "Scout" : "Ana", kind: id === "scout" ? "agent" : "person" });

describe("names", () => {
	test("a free name counts up, whatever the capitals", () => {
		expect(freeName(["Note.md", "note 2.md"], "Note.md")).toBe("Note 3.md");
		expect(freeName([], "New folder")).toBe("New folder");
	});
	test("a copy of a copy does not grow a second copy", () => {
		expect(copyName(["A.md"], "A.md")).toBe("A copy.md");
		expect(copyName(["A.md", "A copy.md"], "A copy.md")).toBe("A copy 2.md");
	});
	test("what cannot be a name is said in words", () => {
		expect(nameProblem("a/b")).toMatch(/slash/);
		expect(nameProblem(".hidden")).toMatch(/dot/);
		expect(nameProblem("  ")).toMatch(/needed/);
		expect(nameProblem("Fine name.md")).toBeNull();
	});
	test("renaming selects the name without its ending", () => {
		expect(renameRange("Trip plan.md", false)).toEqual([0, 9]);
		expect(renameRange("v1.2", true)).toEqual([0, 4]);
	});
});

describe("paths", () => {
	test("a typed path is made whole, and may not leave", () => {
		expect(typedPath(HOME, `${HOME}/Documents`, "~/Pictures/")).toBe(`${HOME}/Pictures`);
		expect(typedPath(HOME, `${HOME}/Documents`, "Trip")).toBe(`${HOME}/Documents/Trip`);
		expect(typedPath(HOME, HOME, "~/../bob")).toBeNull();
		expect(typedPath(HOME, HOME, "")).toBeNull();
	});
	test("the way to a folder starts at Home inside the home", () => {
		expect(crumbs(HOME, `${HOME}/Documents/Trip`).map((c) => c.label)).toEqual(["Home", "Documents", "Trip"]);
		expect(crumbs(HOME, "/System/apps").map((c) => c.path)).toEqual(["/", "/System", "/System/apps"]);
		expect(tilde(HOME, `${HOME}/Desktop`)).toBe("~/Desktop");
	});
	test("what stays, what is in the Trash, what may be changed", () => {
		expect(isStanding(HOME, `${HOME}/Documents`)).toBe(true);
		expect(isStanding(HOME, `${HOME}/Documents/Trip`)).toBe(false);
		expect(inTrash(HOME, `${HOME}/Trash/a.md`)).toBe(true);
		expect(inTrash(HOME, `${HOME}/Trash`)).toBe(false);
		expect(writable(HOME, "/System/apps")).toBe(false);
		expect(writable(HOME, `${HOME}/Settings/Shell.shell`)).toBe(false);
		expect(extOf(".profile")).toBe("");
	});
});

describe("kinds", () => {
	test("a kind in words, and the name without an ending the kind says", () => {
		expect(kindOf(item("a.md"))).toBe("Note");
		expect(kindOf(item("a.trip"), [{ ext: ".trip", app: "x", name: "Trip Planner" }])).toBe("Trip Planner");
		expect(kindOf(item("a.xyz"))).toBe("xyz file");
		expect(shownName("Plan.md")).toBe("Plan");
		expect(shownName("photo.png")).toBe("photo.png");
	});
	test("sizes and times", () => {
		expect(sizeWords(1)).toBe("1 byte");
		expect(sizeWords(16_600)).toBe("16.6 KB");
		expect(sizeWords(null)).toBe("");
		expect(ago(1000, 1000 + 5 * 60_000)).toBe("5 min ago");
	});
});

describe("order", () => {
	const items = [item("b.md", { size: 5 }), item("Sub", { kind: "folder", size: null }), item("a10.md", { changedBy: "scout", size: 50 }), item("a2.md", { size: 20 })];
	const o = { sort: { by: "name", dir: "asc" }, group: "none", filter: "all", actor } as const;
	test("folders first, numbers in names counted", () => {
		expect(sorted(items, o).map((i) => i.name)).toEqual(["Sub", "a2.md", "a10.md", "b.md"]);
		expect(sorted(items, { ...o, sort: { by: "size", dir: "desc" } }).map((i) => i.name)).toEqual(["Sub", "a10.md", "a2.md", "b.md"]);
	});
	test("made by agents keeps what an agent made or changed", () => {
		expect(sorted(items, { ...o, filter: "agents" }).map((i) => i.name)).toEqual(["a10.md"]);
	});
	test("groups come in their own order, rows inside by the sort", () => {
		const groups = arranged(items, { ...o, group: "kind" });
		expect(groups.map((g) => g.label)).toEqual(["Folder", "Note"]);
		expect(flat(groups).length).toBe(4);
	});
	test("letters typed jump to a name, the same letter again to the next", () => {
		const shown = ["Sub", "a2", "a10", "b"];
		expect(typeAhead(shown, "a", -1)).toBe(1);
		expect(typeAhead(shown, "aa", 1)).toBe(2);
		expect(typeAhead(shown, "a1", 0)).toBe(2);
		expect(typeAhead(shown, "z", 0)).toBe(-1);
	});
});

describe("selection", () => {
	const order = ["a", "b", "c", "d", "e"];
	test("a click, a toggle, a stretch", () => {
		let s = click(NONE, order, "b");
		expect(s.paths).toEqual(["b"]);
		s = click(s, order, "d", { extend: true });
		expect(s.paths).toEqual(["b", "c", "d"]);
		s = click(s, order, "c", { toggle: true });
		expect(s.paths).toEqual(["b", "d"]);
	});
	test("the keyboard moves the lead, with shift from the anchor", () => {
		let s = move(selOf(["b"]), order, 3, true);
		expect(s.paths).toEqual(["b", "c", "d"]);
		s = move(s, order, 99);
		expect(s.paths).toEqual(["e"]);
	});
	test("what is gone is no longer selected; what was renamed stays", () => {
		expect(kept(selOf(["a", "b"]), ["a", "x"], new Map([["b", "x"]])).paths).toEqual(["a", "x"]);
		expect(kept(selOf(["a", "b"]), ["c"]).paths).toEqual([]);
	});
	test("a rectangle selects what it touches, and turns round with a key held", () => {
		const boxes = new Map(order.map((p, i) => [p, { left: 0, top: i * 10, right: 100, bottom: i * 10 + 10 }]));
		expect(marquee(order, boxes, boxOf(5, 12, 50, 31))).toEqual(["b", "c", "d"]);
		expect(marquee(order, boxes, boxOf(5, 12, 50, 31), ["a", "b"], true)).toEqual(["a", "c", "d"]);
	});
	test("in a grid the arrows step by rows", () => {
		expect(gridStep(1, "ArrowDown", 3, 8)).toBe(4);
		expect(gridStep(4, "ArrowUp", 3, 8)).toBe(1);
		expect(gridStep(5, "ArrowDown", 3, 8)).toBe(7);
		expect(gridStep(0, "ArrowLeft", 3, 8)).toBe(0);
	});
});

describe("carrying", () => {
	test("what is carried reads back, and nothing else does", () => {
		expect(decode(encode({ op: "cut", paths: ["/a/b"] }))).toEqual({ op: "cut", paths: ["/a/b"] });
		expect(decode('{"zimmo":"files","op":"cut","paths":["relative"]}')).toBeNull();
		expect(decode("not json")).toBeNull();
	});
	test("a paste comes to steps: free names, nothing into itself, nothing moved where it is", () => {
		expect(plan({ op: "copy", paths: ["/d/a.md"] }, "/d", ["a.md"]).steps).toEqual([{ do: "copy", from: "/d/a.md", to: "/d/a copy.md" }]);
		expect(plan({ op: "cut", paths: ["/d/a.md"] }, "/d", ["a.md"]).steps).toEqual([]);
		expect(plan({ op: "cut", paths: ["/d/a.md"] }, "/e", ["a.md"]).steps).toEqual([{ do: "move", from: "/d/a.md", to: "/e/a 2.md" }]);
		expect(plan({ op: "cut", paths: ["/d"] }, "/d/sub", []).refused.length).toBe(1);
	});
});

describe("the window's state", () => {
	const v = whole({ path: `${HOME}/Documents`, back: [HOME], selection: [`${HOME}/Documents/a.md`] });
	test("an old or broken state is made whole", () => {
		expect(whole({ path: "relative" } as never).path).toBe("/");
		expect(whole({ path: "/a", view: "columns" } as never).view).toBe("list");
		expect(whole(null).sort).toEqual({ by: "name", dir: "asc" });
	});
	test("going somewhere keeps the way back and lets go of the selection", () => {
		const ops = goOps(v, `${HOME}/Pictures`);
		expect(ops.find((o) => o.path === "/back")).toMatchObject({ value: [HOME, `${HOME}/Documents`] });
		expect(ops.find((o) => o.path === "/selection")).toMatchObject({ value: [] });
		expect(goOps(v, v.path)).toEqual([]);
	});
	test("back, and up with the folder left selected", () => {
		expect(backOps(v)[0]).toMatchObject({ path: "/path", value: HOME });
		expect(upOps(v).find((o) => o.path === "/selection")).toMatchObject({ value: [`${HOME}/Documents`] });
	});
	test("a folder changed by someone who did not say where from gets its way back written", () => {
		const after = whole({ path: `${HOME}/Pictures`, back: [HOME] });
		expect(historyAfter(v, after)[0]).toMatchObject({ path: "/back", value: [HOME, `${HOME}/Documents`] });
		expect(historyAfter(v, whole({ path: `${HOME}/Pictures`, back: [HOME, `${HOME}/Documents`] }))).toEqual([]);
	});
	test("the same column again turns the order round", () => {
		expect(sortOps(v, "name")[0]).toMatchObject({ value: { by: "name", dir: "desc" } });
		expect(sortOps(v, "changed")[0]).toMatchObject({ value: { by: "changed", dir: "desc" } });
	});
	test("one line says what the window shows", () => {
		expect(say({ path: `${HOME}/Documents`, selection: ["x"], filter: "agents" }, HOME)).toBe("Folder ~/Documents, made by agents, 1 selected");
	});
});

describe("the quick look's readers", () => {
	test("Markdown becomes blocks of plain data", () => {
		const b = blocks("# T\n\n- [x] a\n- [ ] b\n\n> q\n\n```\ncode\n```\n");
		expect(b.map((x) => x.t)).toEqual(["heading", "list", "quote", "code"]);
		expect(safeHref("javascript:alert(1)")).toBeNull();
		expect(safeHref("https://example.com")).toBe("https://example.com");
	});
	test("an app's state is summed up in words", () => {
		expect(summarize("a.sticker", '{"text":"Hi\\nthere","color":"mint"}')).toMatchObject({ title: "Sticker", lines: ["Hi", "there"], paper: "mint" });
		expect(summarize("a.pen", '{"children":[{"type":"text","content":"Title"}]}')?.lines).toEqual(["Title"]);
		expect(summarize("a.md", "# not json")).toBeNull();
	});
});
