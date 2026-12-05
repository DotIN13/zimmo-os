// Sticker: a sticky note on the desktop (spec §3.6). Its state is plain text with a paper colour,
// a font, a size, and the paper's own size and tilt. The words show as they read, with bullets
// and tick boxes for lines that start "- " and "[] "; a press on them opens them to type in, and
// every keystroke reaches the Core as a splice of the text. A small bar, there while the pointer
// is on the sticker, changes how it looks; a corner pulls it to another size.

import "./sticker.css";
import { apply, carried, diff, lineOf, readLines, starts, tick, toggleList, type Splice } from "./lines.ts";
import type { Op } from "./zimmo.d.ts";

interface State {
	text: string;
	color?: "yellow" | "mint" | "pink";
	font?: "hand" | "plain";
	size?: number;
	bold?: boolean;
	w?: number;
	h?: number;
	tilt?: number;
}

const PAPER: Record<string, [string, string]> = { yellow: ["#4a4320", "#6b6230"], mint: ["#2f4a38", "#4f6b58"], pink: ["#5a2f3c", "#7d4a5a"] };
const MOST = 400; // the schema's limit on the text
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const note = $("note");
const lines = $("lines");
const edit = $<HTMLTextAreaElement>("edit");
const by = $("by");
const bar = $("bar");
const corner = $("corner");
const CHECK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

const S = (): State => (zimmo.state as State) ?? { text: "" };
const change = (ops: Op[]) => zimmo.change(ops).catch(() => draw(true));
/** The words as the person has them now: the field's, while they are ahead of the Core's. */
const words = () => (edit.value !== agreed || flying ? edit.value : (S().text ?? ""));
/** A change of the words made by a press (a tick, the check list button): shown at once, and sent as typing is. */
function reword(s: Splice | null) {
	if (!s) return;
	edit.value = apply(words(), s).slice(0, MOST);
	drawLines();
	drawBar();
	fit();
	void save();
}
const set = (field: string, value: unknown) => change([{ op: "add", path: `/${field}`, value }]);

/** Words too long for the paper at their size shrink until they fit, down to the smallest size. */
function fit() {
	const shown = edit.hidden ? lines : edit;
	let size = S().size ?? 24;
	for (const el of [lines, edit]) el.style.fontSize = `${size}px`;
	while (size > 12 && shown.scrollHeight > shown.clientHeight) for (const el of [lines, edit]) el.style.fontSize = `${--size}px`;
}

/** The words as they read: one element a line. A file's words are only ever set as text. */
function drawLines() {
	// what the person typed shows at once, also while it is still on its way to the Core
	const text = words();
	lines.classList.toggle("blank", !text);
	lines.replaceChildren(
		...(text ? readLines(text) : []).map((line, n) => {
			const row = document.createElement("div");
			row.className = `line ${line.kind}${line.kind === "todo" && line.done ? " done" : ""}`;
			row.setAttribute("role", "listitem");
			row.dataset.line = String(n);
			if (line.kind === "todo") {
				const box = document.createElement("span");
				box.className = "box";
				box.setAttribute("role", "checkbox");
				box.setAttribute("aria-checked", String(line.done));
				box.setAttribute("aria-label", line.text || "Item");
				box.tabIndex = 0;
				box.innerHTML = CHECK;
				row.append(box);
			}
			const said = document.createElement("span");
			said.textContent = line.text;
			row.append(said);
			return row;
		}),
	);
}

function drawBar() {
	const s = S();
	const press = (id: string, on: boolean) => bar.querySelector(`[data-do="${id}"]`)?.setAttribute("aria-pressed", String(on));
	for (const color of Object.keys(PAPER)) press(color, (s.color ?? "yellow") === color);
	press("font", s.font === "plain");
	press("bold", s.bold === true);
	press("list", readLines(words()).some((l) => l.kind === "todo"));
}

/** Draws the sticker from its state. While the person types, their words are not replaced under them unless `force`. */
function draw(force = false) {
	const s = S();
	const color = PAPER[s.color ?? ""] ? (s.color as string) : "yellow";
	note.dataset.color = color;
	note.style.backgroundImage = `url("@art/sticker-${color}.png")`;
	note.style.color = PAPER[color]![0];
	note.style.setProperty("--by", PAPER[color]![1]);
	note.classList.toggle("plain", s.font === "plain");
	note.classList.toggle("bold", s.bold === true);
	if (edit.hidden || force) drawLines();
	drawBar();
	fit();
}

// ── the paper's own size and tilt ────────────────────────────────────────────

let asked = "";
/** Tells the shell how large the sticker is and how far it is tilted: both are in its state. */
function size() {
	const s = S();
	const now = JSON.stringify([s.w, s.h, s.tilt]);
	if (now === asked) return;
	asked = now;
	if (s.w && s.h) zimmo.resize({ w: s.w, h: s.h, tilt: s.tilt ?? null } as never);
	else if (s.tilt !== undefined) zimmo.resize({ tilt: s.tilt } as never);
}

corner.addEventListener("pointerdown", (e) => {
	if (e.button !== 0) return;
	e.preventDefault();
	corner.setPointerCapture(e.pointerId);
	// the paper is tilted, and the frame with it: screen coordinates do not turn with the frame
	const start = { x: e.screenX, y: e.screenY, w: innerWidth, h: innerHeight };
	let now = { w: start.w, h: start.h };
	const move = (ev: PointerEvent) => {
		if (ev.buttons === 0) return up();
		now = { w: Math.round(Math.max(120, Math.min(640, start.w + ev.screenX - start.x))), h: Math.round(Math.max(100, Math.min(640, start.h + ev.screenY - start.y))) };
		zimmo.resize({ ...now, tilt: S().tilt ?? null } as never);
	};
	const up = () => {
		corner.removeEventListener("pointermove", move);
		corner.removeEventListener("pointerup", up);
		corner.removeEventListener("pointercancel", up);
		if (now.w !== start.w || now.h !== start.h) {
			asked = JSON.stringify([now.w, now.h, S().tilt]);
			void change([{ op: "add", path: "/w", value: now.w }, { op: "add", path: "/h", value: now.h }]);
		}
	};
	corner.addEventListener("pointermove", move);
	corner.addEventListener("pointerup", up);
	corner.addEventListener("pointercancel", up);
});
addEventListener("resize", fit);

// ── typing ───────────────────────────────────────────────────────────────────

let timer = 0;
/**
 * The text the field's words are measured against: the Core's text as this page last knew it for
 * sure. What the field holds beyond it has not reached the Core yet.
 */
let agreed = "";
/** A change of the text is on its way. One at a time: the next is worked out from what the Core then holds. */
let flying = false;

/**
 * The Core's text moved to `now` (someone else typed, or our own change came back merged with
 * theirs). Their words go into the field where they belong; what the person typed and has not
 * sent yet stays, carried past them; the caret keeps its place.
 */
function absorb(now: string) {
	if (now === agreed) return;
	const theirs = diff(agreed, now)!;
	const mine = diff(agreed, edit.value);
	const inField = mine && theirs.at >= mine.at + mine.del ? { ...theirs, at: theirs.at + mine.ins.length - mine.del } : theirs;
	const [a, b] = [carried(edit.selectionStart, inField), carried(edit.selectionEnd, inField)];
	edit.value = (mine ? apply(now, { ...mine, at: Math.min(carried(mine.at, theirs), now.length) }) : now).slice(0, MOST);
	edit.setSelectionRange(Math.min(a, edit.value.length), Math.min(b, edit.value.length));
	agreed = now;
}

/** What is in the field goes to the Core, as the smallest splice; and again, until the Core holds what the field does. */
async function save() {
	clearTimeout(timer);
	timer = 0;
	if (flying) return; // it goes when the one on its way is back
	while (!edit.hidden || edit.value !== agreed) {
		const s = diff(agreed, edit.value);
		if (!s) break;
		const before = agreed;
		agreed = edit.value;
		flying = true;
		try {
			await zimmo.change([{ op: "text", path: "/text", at: s.at, del: s.del, ins: s.ins }]);
		} catch {
			agreed = before; // not taken: the words are still only here
			flying = false;
			return void absorb(S().text ?? "");
		}
		flying = false;
		// the Core's text now holds this change, and whatever others made meanwhile
		absorb(S().text ?? "");
		if (edit.hidden) break;
	}
	if (edit.hidden) draw(true);
}

/** Opens the words to type in, the caret at the end of line `n` (the end of the text when none is given). */
function open(n?: number) {
	if (!edit.hidden) return;
	// (words still on their way from an earlier turn at typing stay as they are)
	const text = (edit.value = words());
	edit.hidden = false;
	lines.hidden = true;
	const at = n === undefined ? text.length : (starts(text)[n + 1] ?? text.length + 1) - 1;
	edit.focus({ preventScroll: true });
	edit.setSelectionRange(at, at);
	fit();
}

function close() {
	if (edit.hidden) return;
	edit.hidden = true;
	lines.hidden = false;
	// the words show as the person left them, at once; they reach the Core as they did while typing
	drawLines();
	fit();
	void save();
}

lines.addEventListener("click", (e) => {
	const target = e.target as HTMLElement;
	const row = target.closest<HTMLElement>(".line");
	if (target.closest(".box") && row) return reword(tick(words(), Number(row.dataset.line), !row.classList.contains("done")));
	open(row ? Number(row.dataset.line) : undefined);
});
lines.addEventListener("keydown", (e) => {
	const box = (e.target as HTMLElement).closest?.(".box");
	if (box && (e.key === " " || e.key === "Enter")) {
		e.preventDefault();
		(box as HTMLElement).click();
	}
});
edit.addEventListener("input", () => {
	fit();
	clearTimeout(timer);
	timer = window.setTimeout(() => void save(), 300);
});
edit.addEventListener("keydown", (e) => {
	if (e.key === "Escape") edit.blur();
	// Return in a list goes on with the list; on an empty item it ends it
	if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
	const [text, at] = [edit.value, edit.selectionStart];
	const begin = text.lastIndexOf("\n", at - 1) + 1;
	const line = text.slice(begin, at);
	const mark = /^(?:[-*] )?\[[ xX]?\] ?|^[-*] /.exec(line)?.[0];
	if (!mark) return;
	e.preventDefault();
	if (line === mark) edit.setRangeText("", begin, at, "end");
	else edit.setRangeText(`\n${mark.replace(/\[[xX]\]/, "[]")}`, at, edit.selectionEnd, "end");
	edit.dispatchEvent(new Event("input"));
});
// leaving the sticker saves at once (it may be closed within the wait) and shows the words as they read
edit.addEventListener("blur", () => setTimeout(() => document.activeElement !== edit && !bar.contains(document.activeElement) && close(), 0));

// ── the bar ──────────────────────────────────────────────────────────────────

function button(id: string, label: string, words: string, run: () => void, cls = ""): HTMLButtonElement {
	const b = document.createElement("button");
	b.type = "button";
	b.dataset.do = id;
	b.className = cls;
	b.title = label;
	b.setAttribute("aria-label", label);
	b.textContent = words;
	// a press on the bar leaves the keyboard where it is: in the words, when they are open
	b.addEventListener("mousedown", (e) => e.preventDefault());
	b.addEventListener("click", run);
	return b;
}
const gap = () => document.createElement("i");

function buildBar() {
	bar.append(
		...Object.keys(PAPER).map((color) => button(color, `${color[0]!.toUpperCase()}${color.slice(1)} paper`, "", () => void set("color", color), `paper ${color}`)),
		gap(),
		button("font", "Handwriting or plain", "Aa", () => void set("font", S().font === "plain" ? "hand" : "plain"), "hand"),
		button("smaller", "Smaller text", "−", () => void set("size", Math.max(12, (S().size ?? 24) - 2))),
		button("larger", "Larger text", "+", () => void set("size", Math.min(48, (S().size ?? 24) + 2))),
		button("bold", "Bold", "B", () => void set("bold", !S().bold)),
		gap(),
		button("list", "Check list", "☑", () => {
			// the line the caret is in when the words are open, else every line
			if (edit.hidden) return reword(toggleList(words()));
			const text = edit.value;
			const s = toggleList(text, lineOf(text, edit.selectionStart), lineOf(text, edit.selectionEnd));
			if (!s) return;
			const caret = edit.selectionEnd;
			edit.value = apply(text, s).slice(0, MOST);
			const at = Math.min(edit.value.length, s.at + s.ins.length + Math.max(0, caret - (s.at + s.del)));
			edit.setSelectionRange(at, at);
			void save();
			fit();
		}),
	);
}

// ── start ────────────────────────────────────────────────────────────────────

zimmo.ready.then((init) => {
	zimmo.expose({ schema: true, describe: (s: State) => `Sticker: ${(s.text ?? "").replace(/\s+/g, " ").slice(0, 60) || "empty"}` });
	buildBar();
	edit.value = agreed = S().text ?? "";
	draw(true);
	size();
	// say who it is from, when an agent made it
	if (init.madeBy?.kind === "agent") {
		by.hidden = false;
		by.append(zimmo.avatar(init.madeBy, 14), `from ${init.madeBy.name}`);
	}
	zimmo.onChange((_ops, info) => {
		// While a change of ours is on its way, what this page holds of the text is not yet the Core's:
		// the field takes others' words when ours is back (save). Otherwise it takes them now.
		const now = (info.state as State).text ?? "";
		if (!flying) {
			if (edit.hidden && edit.value === agreed) edit.value = agreed = now;
			else absorb(now);
		}
		draw(!info.own && edit.hidden === true);
		size();
	});
	zimmo.onAction("tick", (input) => {
		const s = tick(S().text ?? "", Number(input.line), input.done !== false);
		return s ? { ops: [{ op: "text", path: "/text", at: s.at, del: s.del, ins: s.ins }] } : { value: { changed: false } };
	});
	// the handwriting font changes how much fits when it arrives
	document.fonts?.ready.then(fit);
});
