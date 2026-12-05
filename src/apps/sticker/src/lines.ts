// A sticker's text is plain text. Its lines are read here: a line that starts with "- " shows as
// a bullet, one that starts with "[] " or "[x] " as a tick box. Everything that changes a line
// answers the change as a splice of the text, so the state stays what was typed.

export type Line = { kind: "plain"; text: string } | { kind: "bullet"; text: string } | { kind: "todo"; text: string; done: boolean };

/** A splice of a text: put `ins` at `at` in place of `del` characters. */
export interface Splice {
	at: number;
	del: number;
	ins: string;
}

const TODO = /^(?:[-*] )?\[( |x|X|)\] ?/;
const BULLET = /^[-*] /;

export function readLine(raw: string): Line {
	const todo = TODO.exec(raw);
	if (todo) return { kind: "todo", text: raw.slice(todo[0].length), done: todo[1]!.toLowerCase() === "x" };
	if (BULLET.test(raw)) return { kind: "bullet", text: raw.slice(2) };
	return { kind: "plain", text: raw };
}

export const readLines = (text: string): Line[] => text.split("\n").map(readLine);

/** Where each line starts in the text. */
export function starts(text: string): number[] {
	const out = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === "\n") out.push(i + 1);
	return out;
}

/** Ticks or unticks the tick box of line `n`: one character changes. Null when that line has none, or already stands so. */
export function tick(text: string, n: number, done: boolean): Splice | null {
	const raw = text.split("\n")[n];
	if (raw === undefined) return null;
	const todo = TODO.exec(raw);
	if (!todo || (todo[1]!.toLowerCase() === "x") === done) return null;
	const open = raw.indexOf("[");
	const close = raw.indexOf("]", open);
	// an empty box reads "[ ]" once it has been ticked and unticked, however it was first typed
	return { at: starts(text)[n]! + open + 1, del: close - open - 1, ins: done ? "x" : " " };
}

/**
 * Makes a check list of the lines from `from` to `to` (every line with words when none are
 * given), or plain lines again when they all are tick boxes already. One splice over those lines.
 */
export function toggleList(text: string, from = 0, to = Number.MAX_SAFE_INTEGER): Splice | null {
	const lines = text.split("\n");
	const last = Math.min(to, lines.length - 1);
	const first = Math.max(0, Math.min(from, last));
	const chosen = lines.slice(first, last + 1);
	const withWords = chosen.filter((l) => l.trim() !== "");
	// an empty sticker starts a list
	if (!withWords.length) return { at: starts(text)[first]!, del: chosen.join("\n").length, ins: "[] " };
	const allTodo = withWords.every((l) => TODO.test(l));
	const next = chosen.map((l) => {
		if (l.trim() === "") return l;
		if (allTodo) return l.replace(TODO, "");
		return TODO.test(l) ? l : `[] ${l.replace(BULLET, "")}`;
	});
	const before = chosen.join("\n");
	const after = next.join("\n");
	return before === after ? null : { at: starts(text)[first]!, del: before.length, ins: after };
}

/** The smallest splice that turns one text into another. */
export function diff(before: string, after: string): Splice | null {
	if (before === after) return null;
	let head = 0;
	const most = Math.min(before.length, after.length);
	while (head < most && before[head] === after[head]) head++;
	let tail = 0;
	while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
	return { at: head, del: before.length - head - tail, ins: after.slice(head, after.length - tail) };
}

export const apply = (text: string, s: Splice): string => text.slice(0, s.at) + s.ins + text.slice(s.at + s.del);

/** Where a caret at `caret` stands after someone else's splice: before it stays, after it moves along. */
export function carried(caret: number, s: Splice): number {
	if (caret <= s.at) return caret;
	if (caret >= s.at + s.del) return caret + s.ins.length - s.del;
	return s.at + s.ins.length;
}

/** The line a place in the text is in. */
export const lineOf = (text: string, at: number): number => text.slice(0, at).split("\n").length - 1;
