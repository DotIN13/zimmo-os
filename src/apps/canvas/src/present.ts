// Slides, presenting and comments (spec CANVAS-CATCH-UP §2.4, §2.5).
//
// pen.dev's slides are the drawing's top-level frames, in reading order: a row from left to right,
// then the next row down. Presenting shows them one at a time over the whole window, each drawn to
// fit, with the arrow keys, Space and a click to go on and Escape to stop.
//
// A comment is a pen note marked `metadata: { type: "zimmo.comment", by, at, replies, resolved }`,
// 28 by 28 where it was dropped: pen.dev keeps it as a note, Canvas draws it as a pin, and an agent
// reads and answers it in the file like anything else.

import { command, pen, pictureOf } from "./main";

declare const zimmo: any;

export interface Slide {
	id: string;
	name: string;
	x: number;
	y: number;
	w: number;
	h: number;
}

/** The top-level frames in reading order: rows by where they start, left to right in a row. */
export function slides(): Slide[] {
	const doc = JSON.parse(pen.state());
	const boxes = JSON.parse(pen.command("boxes", "{}")).items as Array<{ id: string; kind: string; name: string; x: number; y: number; width: number; height: number; parent?: string }>;
	const tops = new Set((doc.children ?? []).filter((n: any) => n.type === "frame" && n.enabled !== false).map((n: any) => n.id));
	const frames = boxes.filter((b) => tops.has(b.id) && !b.parent).map((b) => ({ id: b.id, name: b.name, x: b.x, y: b.y, w: b.width, h: b.height }));
	frames.sort((a, b) => a.y - b.y);
	const rows: Slide[][] = [];
	for (const f of frames) {
		const row = rows.find((r) => Math.abs(r[0].y - f.y) < Math.min(r[0].h, f.h) / 2);
		if (row) row.push(f);
		else rows.push([f]);
	}
	return rows.flatMap((r) => r.sort((a, b) => a.x - b.x));
}

let showing: HTMLElement | null = null;

/** Presents the slides from one (the selected frame, or the first). */
export async function present(from?: string) {
	const list = slides();
	if (!list.length) throw new Error("There is nothing to present: slides are the frames on the top level");
	let at = Math.max(0, list.findIndex((s) => s.id === from));
	showing?.remove();
	const box = document.createElement("div");
	box.className = "presenting";
	box.tabIndex = 0;
	const img = document.createElement("img");
	img.alt = "";
	const count = document.createElement("div");
	count.className = "count";
	box.append(img, count);
	document.body.append(box);
	showing = box;
	const show = async () => {
		const s = list[at];
		const scale = Math.min(innerWidth / s.w, innerHeight / s.h) * devicePixelRatio;
		const pic = await pictureOf([s.id], Math.min(4, scale));
		if (showing !== box) return;
		img.src = pic.url;
		img.alt = s.name;
		count.textContent = `${at + 1} of ${list.length}`;
	};
	const stop = () => {
		box.remove();
		if (showing === box) showing = null;
		// the keyboard goes back to the canvas
		(document.getElementById("stage") as HTMLElement | null)?.focus();
	};
	box.addEventListener("keydown", (e) => {
		e.stopPropagation();
		e.preventDefault();
		if (e.key === "Escape") return stop();
		if (["ArrowRight", "ArrowDown", " ", "PageDown", "Enter"].includes(e.key)) at = Math.min(list.length - 1, at + 1);
		else if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace"].includes(e.key)) at = Math.max(0, at - 1);
		else if (e.key === "Home") at = 0;
		else if (e.key === "End") at = list.length - 1;
		else return;
		void show();
	});
	box.addEventListener("click", (e) => {
		at = e.clientX < innerWidth / 3 ? Math.max(0, at - 1) : Math.min(list.length - 1, at + 1);
		void show();
	});
	box.focus();
	await show();
}

export const presenting = () => showing !== null;

// ── comments ─────────────────────────────────────────────────────────────────

let placing = false;
export const placingComment = () => placing;

/** The next press on the canvas drops a comment there. */
export function startComment() {
	placing = true;
}

/** A comment dropped at a point of the drawing: a pin, selected, its words to be typed in the panel. */
export function dropComment(x: number, y: number) {
	placing = false;
	const by = zimmo.init?.person?.name ?? "You";
	command("insert", {
		node: { type: "note", name: `Comment by ${by}`, x: Math.round(x - 14), y: Math.round(y - 14), width: 28, height: 28, content: "", metadata: { type: "zimmo.comment", by, at: new Date().toISOString(), replies: [], resolved: false } },
	});
	setTimeout(() => (document.querySelector("#props textarea[aria-label='Comment']") as HTMLTextAreaElement | null)?.focus(), 60);
}

/** A reply added to a comment, as the person. */
export function reply(key: string, meta: any, words: string) {
	const by = zimmo.init?.person?.name ?? "You";
	const replies = [...(meta.replies ?? []), { by, at: new Date().toISOString(), text: words }];
	command("set", { keys: [key], set: { metadata: { ...meta, replies } } });
}
