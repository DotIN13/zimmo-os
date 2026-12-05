// A note's document, written as Markdown.
//
// Every block gives its lines; a block that holds others (a quote, a list item) puts its own start
// before each of theirs; the note is its blocks with the gaps between them. Each block's lines are
// remembered by the node itself, and ProseMirror keeps a node that did not change, so after an edit
// only the block that was edited is written again: typing costs the block, not the note.
//
// What a block keeps from the file it was read from (schema.ts) is used when it still fits the
// block and dropped when an edit made it wrong, so the file never says something the editor does
// not show. `check` (given by the parser) reads a freshly written block back and says whether it
// means what the editor holds; when it does not, the block is written the careful way.

import type { Node as PMNode } from "@tiptap/pm/model";
import { decodeText, write, type InlineOptions, type Item, type MarkLike } from "./inline";

/** What a file has around its blocks. */
export interface Envelope {
	/** A byte order mark, when the file starts with one. */
	head: string;
	/** What follows the last block: usually one line end. */
	tail: string;
	/** "\r\n" for a file from Windows. The editor works with "\n" throughout. */
	eol: string;
}

export const plainEnvelope = (): Envelope => ({ head: "", tail: "", eol: "\n" });

/** The Markdown of a document, and where each of its top blocks starts in it (the gap before a block belongs to it). */
export interface Written {
	text: string;
	starts: number[];
}

/** `context`: the note's link definitions and footnotes, which decide how "[words][label]" and "[^1]" are read. */
export type Check = (kind: "paragraph" | "heading" | "cell", node: PMNode, src: string, context: string) => boolean;

// ── a block's words as items ─────────────────────────────────────────────────

const markOf = (m: { type: { name: string }; attrs: Record<string, any> }): MarkLike => ({ type: m.type.name, attrs: m.attrs });

/** The inline content of a block as the flat list inline.ts writes from. */
export function itemsOf(node: PMNode): Item[] {
	const items: Item[] = [];
	node.forEach((child) => {
		const marks = child.marks.map(markOf);
		if (child.isText) items.push({ k: "text", text: child.text ?? "", marks });
		else items.push({ k: "node", type: child.type.name, attrs: child.attrs, text: child.textContent, marks });
	});
	return items;
}

// ── gaps ─────────────────────────────────────────────────────────────────────

const isList = (node: PMNode) => node.type.name === "bulletList" || node.type.name === "orderedList";

function usualGap(parent: string, prev: PMNode, node: PMNode): string {
	if (node.type.name === "listItem") return "\n";
	// a list nested in an item starts on the line under the item's words, when it can
	if (parent === "listItem" && prev.type.name === "paragraph" && isList(node) && breaksIn(node)) return "\n";
	return "\n\n";
}

/** A list can start on the line straight under a paragraph only when its first item has words, and a numbered one only from 1. */
function breaksIn(list: PMNode): boolean {
	const first = list.firstChild?.firstChild;
	if (!first || first.content.size === 0) return false;
	return list.type.name !== "orderedList" || (list.attrs.start ?? 1) === 1;
}

/** Whether `node` can stand on the line straight under `prev` and still be read as itself. */
function mayTouch(prev: PMNode, node: PMNode): boolean {
	if (node.attrs.preAfter !== prev.type.name) return false;
	if (prev.type.name !== "paragraph") return true;
	if (node.type.name === "paragraph") return false;
	return !isList(node) || breaksIn(node);
}

/** The text between the block before and this one (for the first block: before it). */
export const gapBefore = (parent: PMNode, index: number): string => gapOf(parent.type.name, index ? parent.child(index - 1) : null, parent.child(index));

/** The same, for a block that is not in its parent yet: the parent's kind, the block before (null for the first), the block. */
export function gapOf(parent: string, prev: PMNode | null, node: PMNode): string {
	const pre = node.attrs.pre as string | null;
	if (!prev) return typeof pre === "string" && (pre === "" || pre.endsWith("\n")) ? pre : "";
	const usual = usualGap(parent, prev, node);
	if (typeof pre !== "string" || pre[0] !== "\n" || (pre.length > 1 && !pre.endsWith("\n"))) return usual;
	// with an empty line in it, a gap holds between any two blocks
	if (pre.length > 1) return pre;
	// no empty line between: only as it was read
	if (pre === usual) return pre;
	return mayTouch(prev, node) ? pre : usual;
}

/** The whole lines a gap holds. */
function gapLines(gap: string, first: boolean): string[] {
	if (gap === "") return [];
	const parts = gap.split("\n");
	return first ? parts.slice(0, -1) : parts.slice(1, -1);
}

// ── tables ───────────────────────────────────────────────────────────────────

type Align = "left" | "center" | "right" | null;

/** Reads the line of dashes under a table's header into each column's alignment; null when it is not such a line. */
export function parseDelim(line: string): Align[] | null {
	let s = line.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|")) s = s.slice(0, -1);
	const out: Align[] = [];
	for (const cell of s.split("|")) {
		const c = cell.trim();
		if (!/^:?-+:?$/.test(c)) return null;
		out.push(c.startsWith(":") && c.endsWith(":") && c.length > 1 ? "center" : c.startsWith(":") ? "left" : c.endsWith(":") ? "right" : null);
	}
	return out;
}

const usualDelim = (aligns: Align[]) => "|" + aligns.map((a) => (a === "left" ? " :-- " : a === "center" ? " :-: " : a === "right" ? " --: " : " --- ")).join("|") + "|";

// ── the writer ───────────────────────────────────────────────────────────────

export class Writer {
	private cache = new WeakMap<PMNode, string[]>();
	/** Reads a freshly written block back. Set by whoever holds a parser; without it nothing is checked. */
	check: Check | null = null;
	private trusting = false;
	private context = "";

	/** Writes a document that was just read from a file: its blocks are known to read back, so nothing is checked. */
	prime(doc: PMNode, env: Envelope): Written {
		this.trusting = true;
		try {
			return this.doc(doc, env);
		} finally {
			this.trusting = false;
		}
	}

	/** The Markdown of a document. */
	doc(doc: PMNode, env: Envelope): Written {
		let text = env.head;
		const starts: number[] = [];
		const last = doc.childCount - 1;
		// what the note defines, for reading a block back by itself
		let context = "";
		doc.forEach((child) => {
			if (child.type.name === "rawBlock" && child.attrs.kind === "def") context += child.textContent + "\n";
			else if (child.type.name === "footnoteDef") context += `[^${child.attrs.label}]: .\n`;
		});
		this.context = context;
		const lists = new Neighbours();
		doc.forEach((child, _offset, index) => {
			starts.push(text.length);
			let lines = this.linesAmong(child, lists);
			if (index === last && child.type.name === "codeBlock" && child.attrs.unclosed && !child.attrs.indented) lines = lines.slice(0, -1);
			const piece = gapBefore(doc, index) + lines.join("\n");
			text += (child.attrs.eol ?? env.eol) === "\r\n" ? piece.replace(/\n/g, "\r\n") : piece;
		});
		text += env.tail;
		// A divider written "---" on a note's first line, with another such line further down, would be
		// read as the fences of front matter with everything between as its data: it is written "***".
		const first = doc.firstChild!;
		if (first.type.name === "horizontalRule" && text.startsWith("---", env.head.length) && /^---[ \t]*\r?\n[^]*\n---[ \t]*(?:\r?\n|$)/.test(text.slice(env.head.length))) {
			text = env.head + "***" + text.slice(env.head.length + 3);
		}
		return { text, starts };
	}

	/** The lines of the blocks a node holds, with the gaps between them. */
	children(parent: PMNode): string[] {
		const out: string[] = [];
		const last = parent.childCount - 1;
		const lists = new Neighbours();
		parent.forEach((child, _offset, index) => {
			for (const line of gapLines(gapBefore(parent, index), index === 0)) out.push(line);
			const lines = this.linesAmong(child, lists);
			// a fence left open runs to the end of what holds it
			const open = index === last && child.type.name === "codeBlock" && child.attrs.unclosed && !child.attrs.indented;
			for (let i = 0; i < lines.length - (open ? 1 : 0); i++) out.push(lines[i]);
		});
		return out;
	}

	/** One block's lines. */
	lines(node: PMNode): string[] {
		const known = this.cache.get(node);
		if (known) return known;
		const lines = this.build(node);
		this.cache.set(node, lines);
		return lines;
	}

	private otherCache = new WeakMap<PMNode, string[]>();

	/**
	 * One block's lines, as it stands among its neighbours. Markdown reads two lists of one kind as
	 * one list, however many empty lines lie between; so a list that follows another with the same
	 * marker is written with the other marker ("*" after "-", "1)" after "1."), which keeps them two.
	 */
	private linesAmong(node: PMNode, lists: Neighbours): string[] {
		if (!isList(node)) {
			if (!(node.type.name === "paragraph" && node.content.size === 0)) lists.last = null;
			return this.lines(node);
		}
		const ordered = node.type.name === "orderedList";
		const own = ordered ? (node.attrs.delim === ")" ? ")" : ".") : node.attrs.bullet === "*" || node.attrs.bullet === "+" ? node.attrs.bullet : "-";
		if (lists.last !== (ordered ? "o" : "u") + own) {
			lists.last = (ordered ? "o" : "u") + own;
			return this.lines(node);
		}
		const other = ordered ? (own === "." ? ")" : ".") : own === "-" ? "*" : "-";
		lists.last = (ordered ? "o" : "u") + other;
		let lines = this.otherCache.get(node);
		if (!lines) this.otherCache.set(node, (lines = this.list(node, other)));
		return lines;
	}

	private build(node: PMNode): string[] {
		const a = node.attrs;
		switch (node.type.name) {
			case "paragraph":
				return this.words(node, "paragraph", { block: true }, (s) => s).split("\n");
			case "heading":
				return this.heading(node);
			case "blockquote": {
				const inner = this.children(node);
				// each line's own start, as read: a ">" set in or without its space, or none at all on a line that runs on
				const given = prefixesFor(a.prefixes, inner, (p, i) => /^ {0,3}> ?$/.test(p) || (p === "" && i > 0 && runsOn(inner[i])));
				return inner.map((l, i) => (given ? given[i] : l === "" ? ">" : "> ") + l);
			}
			case "bulletList":
			case "orderedList":
				return this.list(node);
			case "listItem":
				return this.item(node, "-");
			case "codeBlock":
				return codeLines(node);
			case "horizontalRule":
				return [typeof a.markup === "string" && /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/.test(a.markup) ? a.markup : "---"];
			case "table":
				return this.table(node);
			case "rawBlock":
				return node.textContent.split("\n");
			case "footnoteDef": {
				const inner = this.children(node);
				const first = `[^${a.label}]: `;
				const given = prefixesFor(a.prefixes, inner, (p, i) => (i === 0 ? p.startsWith(`[^${a.label}]:`) : p.trim() === "" && (p.length >= 4 || inner[i] === "")));
				if (given) return inner.map((l, i) => given[i] + l);
				return inner.map((l, i) => (i === 0 ? (l === "" ? first.trimEnd() : first) + l : l === "" ? "" : "    " + l));
			}
		}
		// a block this file does not know holds its text, so nothing is lost
		return node.textContent.split("\n");
	}

	/** A block's words, read back once written; written the careful way when they do not read back. */
	private words(node: PMNode, kind: "paragraph" | "heading" | "cell", opts: InlineOptions, wrap: (inline: string) => string): string {
		const items = itemsOf(node);
		const usual = write(items, opts).out;
		if (this.trusting || !this.check || this.check(kind, node, wrap(usual), this.context)) return usual;
		for (const mode of [1, 2] as const) {
			const careful = write(items, { ...opts, mode }).out;
			if (this.check(kind, node, wrap(careful), this.context)) return careful;
		}
		return usual;
	}

	private heading(node: PMNode): string[] {
		const a = node.attrs;
		const level = Math.min(6, Math.max(1, Number(a.level) || 1));
		const under = typeof a.setext === "string" && level <= 2 && /^ {0,3}(?:=+|-+)[ \t]*$/.test(a.setext) && a.setext.trim()[0] === (level === 1 ? "=" : "-") ? a.setext : null;
		if (under && node.content.size) {
			const inline = this.words(node, "heading", {}, (s) => s + "\n" + under);
			// a line that is empty, or starts a block of another kind, cannot stand over the underline
			if (!/(^|\n)[ \t]*(\n|$)/.test(inline) && !/(^|\n) {0,3}(?:#{1,6}(?:[ \t]|$)|>|[-*+][ \t]|\d{1,9}[.)][ \t]|```|~~~)/.test(inline)) return [...inline.split("\n"), under];
		}
		let open = typeof a.open === "string" && /^ {0,3}#{1,6}[ \t]*$/.test(a.open) && a.open.trim().length === level ? a.open : "#".repeat(level) + " ";
		if (!node.content.size) return [open];
		if (!/[ \t]$/.test(open)) open += " ";
		const close = typeof a.close === "string" && /^[ \t]+(?:#+[ \t]*)?$/.test(a.close) ? a.close : "";
		const inline = this.words(node, "heading", { heading: true }, (s) => open + s + close);
		return [open + inline + close];
	}

	private list(node: PMNode, marker?: string): string[] {
		const a = node.attrs;
		const ordered = node.type.name === "orderedList";
		const start = Number.isInteger(a.start) && a.start >= 0 ? a.start : 1;
		const delim = ordered && marker ? marker : a.delim === ")" ? ")" : ".";
		const bullet = !ordered && marker ? marker : a.bullet === "*" || a.bullet === "+" ? a.bullet : "-";
		const out: string[] = [];
		node.forEach((item, _offset, index) => {
			for (const line of gapLines(gapBefore(node, index), index === 0)) out.push(line);
			const num = Number.isInteger(item.attrs.num) && item.attrs.num >= 0 && index > 0 ? item.attrs.num : start + index;
			for (const line of this.item(item, ordered ? String(num) + delim : bullet)) out.push(line);
		});
		return out;
	}

	private itemCache = new WeakMap<PMNode, Map<string, string[]>>();

	/** A list item's lines under a marker ("-", "3."). Remembered for each marker the item has had. */
	private item(item: PMNode, marker: string): string[] {
		let byMarker = this.itemCache.get(item);
		if (!byMarker) this.itemCache.set(item, (byMarker = new Map()));
		const known = byMarker.get(marker);
		if (known) return known;
		const a = item.attrs;
		const inner = this.children(item);
		const lead = typeof a.lead === "string" && /^ {0,3}$/.test(a.lead) ? a.lead : "";
		const task = a.checked === true || a.checked === false;
		const blankFirst = inner[0] === "";
		let pad = typeof a.pad === "string" && /^ {0,4}$/.test(a.pad) ? a.pad : " ";
		if ((!blankFirst || task) && pad === "") pad = " ";
		const box = task ? `[${a.checked ? (a.box === "X" ? "X" : "x") : " "}] ` : "";
		const first = lead + marker + pad + box;
		const width = lead.length + marker.length + (blankFirst && !task ? 1 : pad.length);
		const indent = " ".repeat(width);
		let out: string[];
		// each line's own start, as read: a tab, or less than the item's width on a line that runs on
		const given = prefixesFor(a.prefixes, inner, (p, i) => (i === 0 ? p.trimEnd() === first.trimEnd() : p.trim() === "" && (inner[i] === "" || p.includes("\t") || p.length >= width || runsOn(inner[i]))));
		if (given) out = inner.map((l, i) => given[i] + l);
		else out = inner.map((l, i) => (i === 0 ? first + l : l === "" ? "" : indent + l));
		byMarker.set(marker, out);
		return out;
	}

	private table(node: PMNode): string[] {
		const out: string[] = [];
		const aligns: Align[] = [];
		node.forEach((row, _offset, r) => {
			const a = row.attrs;
			const cells: string[] = [];
			row.forEach((cell) => {
				if (r === 0) aligns.push(cell.attrs.align === "left" || cell.attrs.align === "center" || cell.attrs.align === "right" ? cell.attrs.align : null);
				const padL = typeof cell.attrs.padL === "string" && /^[ \t]*$/.test(cell.attrs.padL) ? cell.attrs.padL : " ";
				const padR = typeof cell.attrs.padR === "string" && /^[ \t]*$/.test(cell.attrs.padR) ? cell.attrs.padR : " ";
				cells.push(padL + this.words(cell, "cell", { cell: true }, (s) => s) + padR);
			});
			const edgeL = typeof a.edgeL === "string" && /^ {0,3}\|?$/.test(a.edgeL) ? a.edgeL : "|";
			const edgeR = typeof a.edgeR === "string" && /^\|?[ \t]*$/.test(a.edgeR) ? a.edgeR : "|";
			// a row of one cell needs a bar to be a row at all
			const bare = cells.length < 2 && !edgeL.includes("|") && !edgeR.includes("|");
			out.push((bare ? "|" : edgeL) + cells.join("|") + (bare ? "|" : edgeR));
			if (r === 0) {
				const d = node.attrs.delim;
				const read = typeof d === "string" ? parseDelim(d) : null;
				out.push(read && read.length === aligns.length && read.every((x, i) => x === aligns[i]) ? d : usualDelim(aligns));
			}
		});
		return out;
	}
}

/** The marker of the list that stands just before, with nothing but empty paragraphs between: "u-", "o.", or null. */
class Neighbours {
	last: string | null = null;
}

/** The line starts a block kept from its file, when they still fit its lines. */
function prefixesFor(kept: unknown, inner: string[], fits: (prefix: string, line: number) => boolean): string[] | null {
	if (!Array.isArray(kept) || kept.length !== inner.length) return null;
	for (let i = 0; i < kept.length; i++) if (typeof kept[i] !== "string" || !fits(kept[i], i)) return null;
	return kept as string[];
}

/** A line that can run on from the paragraph above without its holder's start: words, and nothing that starts a block. */
const runsOn = (line: string) => /^[\p{L}\p{N}`"'(\[*_]/u.test(line) && !/^\d{1,9}[.)](?:\s|$)/.test(line) && !/^[*_](?:\s|$)/.test(line) && !/^(?:[*_][ \t]*){3,}$/.test(line);

function codeLines(node: PMNode): string[] {
	const a = node.attrs;
	const text = node.textContent;
	const body = text === "" ? [] : text.split("\n");
	if (a.indented && body.length && body[0].trim() !== "" && body[body.length - 1].trim() !== "") return body.map((l) => (l === "" ? "" : "    " + l));
	const lang = typeof a.language === "string" ? a.language : "";
	let info = typeof a.info === "string" && !a.info.includes("\n") ? (a.info as string) : null;
	// the language was changed since: what was written after the fence no longer holds
	if (info !== null && (decodeText(info.trim()).split(/[ \t]/)[0] ?? "") !== lang) info = null;
	const head = info ?? lang;
	let fence = typeof a.fence === "string" && /^(?:`{3,}|~{3,})$/.test(a.fence) ? (a.fence as string) : "```";
	if (fence[0] === "`" && head.includes("`")) fence = "~".repeat(fence.length);
	// longer than any run of its own kind that starts a line inside
	let need = 3;
	for (const line of body) {
		const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (m && m[1][0] === fence[0]) need = Math.max(need, m[1].length + 1);
	}
	const grown = fence.length < need;
	if (grown) fence = fence[0].repeat(need);
	const close = !grown && typeof a.close === "string" && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(a.close) && a.close.trim()[0] === fence[0] && a.close.trim().length >= fence.length ? a.close : fence;
	return [fence + head, ...body, close];
}
