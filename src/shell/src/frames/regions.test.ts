import { describe, expect, it } from "vitest";
import { dragShape, inShape, shapePath, type Rect } from "./regions.ts";

const area = (shape: Rect[]) => shape.reduce((sum, [, , w, h]) => sum + w * h, 0);
const overlap = (shape: Rect[]) => shape.some((a, i) => shape.some((b, j) => i < j && a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3]));

describe("where a window is moved from", () => {
	it("is the bar itself when nothing in it is pressed", () => {
		expect(dragShape([[0, 0, 800, 50]], [])).toEqual([[0, 0, 800, 50]]);
	});

	it("has each control cut out of the bar", () => {
		const shape = dragShape([[0, 0, 800, 50]], [[100, 10, 30, 30], [140, 10, 30, 30]]);
		expect(overlap(shape)).toBe(false);
		expect(area(shape)).toBe(800 * 50 - 2 * 900);
		expect(inShape(shape, 50, 25)).toBe(true); // the bar's bare glass
		expect(inShape(shape, 115, 25)).toBe(false); // on a button
		expect(inShape(shape, 115, 5)).toBe(true); // above the button
		expect(inShape(shape, 135, 25)).toBe(true); // between two buttons
		expect(inShape(shape, 400, 60)).toBe(false); // under the bar
	});

	it("takes a control that hangs out of the bar, and one that covers it whole", () => {
		expect(area(dragShape([[0, 0, 100, 50]], [[80, 40, 60, 60]]))).toBe(5000 - 20 * 10);
		expect(dragShape([[0, 0, 100, 50]], [[-10, -10, 400, 400]])).toEqual([]);
	});

	it("joins bars that touch or overlap: a sidebar's top beside a bar, a bar over a bar", () => {
		const shape = dragShape([[0, 0, 200, 50], [200, 0, 600, 50]], []);
		expect(shape).toEqual([[0, 0, 800, 50]]);
		const two = dragShape([[0, 0, 400, 50], [300, 20, 300, 60]], []);
		expect(overlap(two)).toBe(false);
		expect(area(two)).toBe(400 * 50 + 300 * 60 - 100 * 30);
	});

	it("scales a page that is drawn larger: the text size the person chose", () => {
		expect(dragShape([[0, 0, 400, 40]], [[100, 10, 20, 20]], 1.25)).toEqual(dragShape([[0, 0, 500, 50]], [[125, 12.5, 25, 25]]));
	});

	it("says nothing can be dragged when a page sends nonsense", () => {
		expect(dragShape("no", null)).toEqual([]);
		expect(dragShape([[0, 0, Number.NaN, 5], [1, 2, 3], "x", [0, 0, -5, 10]], [])).toEqual([]);
		expect(dragShape([[0, 0, 10, 10]], [["a", 0, 1, 1]])).toEqual([[0, 0, 10, 10]]);
		// and a page cannot make the shell work without end
		expect(dragShape(Array.from({ length: 5000 }, (_, i) => [i, 0, 1, 1]), []).length).toBeLessThanOrEqual(240);
	});

	it("is a path of closed rectangles", () => {
		expect(shapePath([[0, 0, 100, 50], [120.25, 0, 30, 50]])).toBe("M0 0h100v50h-100zM120.3 0h30v50h-30z");
		expect(shapePath([])).toBe("");
	});
});
