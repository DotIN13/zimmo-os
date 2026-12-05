// A Markdown file, read into a note's document so that writing it back gives the same file.
//
// micromark reads the Markdown (CommonMark and GitHub's tables, check lists, strikethrough, bare
// links and footnotes) and says where each thing starts and ends. This file maps what it found
// onto the editor's nodes, and for every block asks the one question that matters: written back
// (serialize.ts), is it the text it was read from, letter for letter? Where it is, the block is
// rich text. Where it is not, the smallest thing around the difference is kept as its source:
//
//   a letter written another way than the editor would   →  a `written` mark on that letter
//   a stretch among the words (an HTML tag, a link by     →  a `rawInline` node holding its source
//     reference, styles nested oddly)
//   a block (HTML, front matter, a link definition,      →  a `rawBlock` node holding its lines
//     a list indented its own way)
//
// So reading then writing changes nothing, whatever the file holds, and nobody has to trust the
// mapping below to be complete: what it gets wrong, it keeps as source.

import { Fragment, Mark, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { frontmatter } from "micromark-extension-frontmatter";
import { gfm } from "micromark-extension-gfm";
import { bareHref, bareSafe, entityAt, meaning, parseTail, readAnchor, readImgTag, rememberPicture, write, writePicture, writeTail, type InlineOptions, type Item, type MarkLike } from "./inline";
import { gapOf, itemsOf, parseDelim, Writer, type Check, type Envelope } from "./serialize";

// what micromark gives: a node with its kind, its place, and what it holds
interface Md {
	type: string;
	position?: { start: { line: number; column: number; offset: number }; end: { line: number; column: number; offset: number } };
	children?: Md[];
	value?: string;
	[key: string]: any;
}

/** One line of what a block holds: its text, and where that text starts in the file. */
interface Line {
	s: string;
	off: number;
}

/** Thrown when something cannot be mapped; whoever catches it keeps the source instead. */
class Unfit extends Error {}
const unfit = (why: string): never => {
	throw new Unfit(why);
};

const GFM = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
const GFM_FRONT = { extensions: [gfm(), frontmatter(["yaml"])], mdastExtensions: [gfmFromMarkdown(), frontmatterFromMarkdown(["yaml"])] };

/**
 * micromark's reading of a note. Front matter is looked for only in a note that starts with "---":
 * where that line turns out not to open front matter, the extension leaves the lines after it read
 * as plain paragraphs (lists and quotes among them), so such a note is read again without it.
 */
function readTree(text: string): Md {
	if (!/^---[ \t]*\n/.test(text)) return fromMarkdown(text, GFM) as Md;
	const tree = fromMarkdown(text, GFM_FRONT) as Md;
	return tree.children?.[0]?.type === "yaml" ? tree : (fromMarkdown(text, GFM) as Md);
}

const sameLines = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((l, i) => l === b[i]);

// ── the pieces a block's words are read into, before they become items ───────

type IR =
	| { t: "u"; v: string; s: string } // a letter: what it shows, how it was written
	| { t: "brk"; hard: boolean; src: string } // a line end
	| { t: "code"; v: string; src: string }
	| { t: "mark"; mark: MarkLike; kids: IR[] }
	| { t: "atom"; type: string; attrs: Record<string, any>; text: string };

const TAG_MARK: Record<string, string> = { u: "underline", ins: "underline", b: "bold", strong: "bold", i: "italic", em: "italic", s: "strike", del: "strike", mark: "highlight" };
const USUAL: Record<string, string> = { bold: "**", italic: "*", strike: "~~", highlight: "==", underline: "<u>" };
const DELIMS: Record<string, string[]> = { emphasis: ["*", "_"], strong: ["**", "__"], delete: ["~~", "~"] };
const MD_MARK: Record<string, string> = { emphasis: "italic", strong: "bold", delete: "strike" };
const isSpace = (ir: IR | undefined) => !ir || ir.t === "brk" || (ir.t === "u" && /^\s$/.test(ir.v));

/** The words of one block: its source with the starts of its lines taken off, and the way from the file to it. */
class Words {
	src: string;
	private starts: number[] = [];
	constructor(private lines: Line[]) {
		let at = 0;
		for (const l of lines) {
			this.starts.push(at);
			at += l.s.length + 1;
		}
		this.src = lines.map((l) => l.s).join("\n");
	}
	/** A place in the file as a place in `src`. */
	at(offset: number): number {
		let i = this.lines.length - 1;
		while (i > 0 && this.lines[i].off > offset) i--;
		// a place before the line's own text (in a quote's ">") is the start of the line
		if (i + 1 < this.lines.length && offset > this.lines[i].off + this.lines[i].s.length) return this.starts[i + 1];
		return this.starts[i] + Math.max(0, Math.min(this.lines[i].s.length, offset - this.lines[i].off));
	}
	/** A place in `src` as a place in the file. */
	back(index: number): number {
		let i = this.starts.length - 1;
		while (i > 0 && this.starts[i] > index) i--;
		return this.lines[i].off + (index - this.starts[i]);
	}
	/**
	 * micromark finds some bare addresses after the fact, and gives those nodes no place. Their places
	 * follow from their neighbours' when the letters between are plain; where they are not, the
	 * stretch is one node of a kind nothing knows, so it is kept as its source.
	 */
	placed(nodes: Md[], from: number, to: number): Md[] {
		if (nodes.every((n) => n.position)) return nodes;
		const out: Md[] = [];
		for (let i = 0; i < nodes.length; i++) {
			if (nodes[i].position) {
				out.push(nodes[i]);
				continue;
			}
			let j = i;
			while (j + 1 < nodes.length && !nodes[j + 1].position) j++;
			const a = i ? this.at(nodes[i - 1].position!.end.offset) : from;
			const b = j + 1 < nodes.length ? this.at(nodes[j + 1].position!.start.offset) : to;
			const run = nodes.slice(i, j + 1);
			const text = (n: Md): string | null => (n.type === "text" ? (n.value ?? "") : n.type === "link" && n.children?.length === 1 && n.children[0].type === "text" ? (n.children[0].value ?? "") : null);
			const texts = run.map(text);
			const place = (x: number, y: number) => ({ start: { line: 0, column: 0, offset: this.back(x) }, end: { line: 0, column: 0, offset: this.back(y) } });
			if (texts.every((t) => t !== null) && texts.join("") === this.src.slice(a, b) && !this.src.slice(a, b).includes("\n")) {
				let at = a;
				run.forEach((n, k) => {
					const len = texts[k]!.length;
					out.push({ ...n, position: place(at, at + len), children: n.children?.map((c) => ({ ...c, position: place(at, at + len) })) });
					at += len;
				});
			} else out.push({ type: "unplaced", position: place(a, b) });
			i = j;
		}
		return out;
	}
}

// ── the reader ───────────────────────────────────────────────────────────────

export interface Read {
	doc: PMNode;
	env: Envelope;
}

class Reader {
	private writer = new Writer();
	private lines: Line[] = [];
	/** The note's link definitions, by label as Markdown matches them: the first of each counts. */
	private defs = new Map<string, { url: string; title: string | null }>();
	/** How many of the stretch's lines the last call of `blocks` used. */
	private used = 0;

	constructor(
		private schema: Schema,
		private text: string,
	) {
		let off = 0;
		for (const s of text.split("\n")) {
			this.lines.push({ s, off });
			off += s.length + 1;
		}
	}

	private node(type: string, attrs: Record<string, any> | null, content?: PMNode[] | PMNode, marks?: readonly Mark[]): PMNode {
		return this.schema.nodes[type].createChecked(attrs, content ? Fragment.from(content) : undefined, marks);
	}

	private raw(lines: readonly string[], kind = "raw"): PMNode {
		const text = lines.join("\n");
		return this.node("rawBlock", { kind }, text ? [this.schema.text(text)] : []);
	}

	/** What a block writes back, as its holder would write it. */
	private written(node: PMNode): string[] {
		const lines = this.writer.lines(node);
		return node.type.name === "codeBlock" && node.attrs.unclosed && !node.attrs.indented ? lines.slice(0, -1) : lines;
	}

	// ── the whole note ──

	doc(): { doc: PMNode; tail: string } {
		const tree = readTree(this.text);
		const kids = tree.children ?? [];
		const gather = (node: Md) => {
			if (node.type === "definition" && !this.defs.has(String(node.identifier))) this.defs.set(String(node.identifier), { url: String(node.url ?? ""), title: (node.title as string | null) ?? null });
			for (const c of node.children ?? []) gather(c);
		};
		gather(tree);
		const n = this.lines.length;
		const emptyParagraph = () => this.node("paragraph", null);
		if (!kids.length) {
			// nothing but empty lines: every two of them hold an empty paragraph
			if (this.lines.some((l) => l.s !== "")) return { doc: this.node("doc", null, [this.raw(this.lines.map((l) => l.s))]), tail: "" };
			const breaks = n - 1;
			const blocks = [emptyParagraph()];
			for (let i = 0; i < Math.floor(breaks / 2); i++) blocks.push(emptyParagraph());
			return { doc: this.node("doc", null, blocks), tail: breaks % 2 ? "\n" : "" };
		}
		const blocks = this.blocks(kids, this.lines, 0, "doc");
		// what follows the last block
		const rest = this.lines.slice(this.used).map((l) => l.s);
		let tail: string;
		if (rest.every((s) => s === "")) {
			for (let i = 0; i < Math.floor(rest.length / 2); i++) blocks.push(emptyParagraph());
			tail = rest.length % 2 ? "\n" : "";
		} else tail = rest.map((s) => "\n" + s).join("");
		return { doc: this.node("doc", null, blocks), tail };
	}

	// ── blocks in a row ──

	/**
	 * The blocks micromark found in a stretch of lines (`first` is the file's line the stretch starts
	 * at), each with the gap before it. A block that does not write back as it was read is kept as source.
	 */
	private blocks(kids: Md[], region: Line[], first: number, parent: string): PMNode[] {
		const out: PMNode[] = [];
		const srcs: string[][] = [];
		let cursor = 0;
		const top = parent === "doc";
		// a holder with nothing in it (a list item that is only its marker) has one empty line
		if (!kids.length && !top && !(region.length === 1 && region[0].s === "")) unfit("lines that are no block");
		if (!kids.length && !top) return out;
		for (const kid of kids) {
			const a = kid.position!.start.line - 1 - first;
			let b = kid.position!.end.line - 1 - first;
			if (a < cursor || a >= region.length) unfit("blocks out of order");
			// micromark counts the empty lines after a list as the list's, up to the start of what follows: they are
			// the gap. (Its holder has dropped those lines already, so the list can seem to end past the holder's.)
			if (b >= region.length) b = region.length - 1;
			else if (b > a && kid.position!.end.offset <= region[b].off) b--;
			while (b > a && kid.type !== "code" && region[b].s.trim() === "") b--;
			const between = region.slice(cursor, a).map((l) => l.s);
			const sub = region.slice(a, b + 1);
			const lines = sub.map((l) => l.s);
			let gap = (out.length ? "\n" : "") + between.map((s) => s + "\n").join("");
			// at the top of a note, empty lines beyond the usual one are empty paragraphs
			if (top && between.every((s) => s === "")) {
				const atStart = !out.length;
				const spare = atStart ? between.length : between.length - 1;
				for (let i = 0; i < Math.floor(spare / 2); i++) {
					// an odd line at the very start is kept before the first of them
					out.push(this.node("paragraph", spare % 2 && atStart && i === 0 ? { pre: "\n", preAfter: null } : null));
					srcs.push([""]);
				}
				if (spare >= 2) gap = !atStart && spare % 2 ? "\n\n\n" : "\n\n";
			}
			let node = this.block(kid, sub, a + first, parent);
			if (!sameLines(this.written(node), lines)) node = this.raw(lines, this.rawKind(kid));
			// the gap, kept on the block when it is not the usual one
			let prev = out.length ? out[out.length - 1] : null;
			node = this.withGap(node, gap, prev, parent);
			// a gap that would not hold between these two: the two become one stretch of source
			while (gapOf(parent, prev, node) !== gap && prev) {
				const before = srcs.pop()!;
				const prevGap = gapOf(parent, out.length > 1 ? out[out.length - 2] : null, prev);
				out.pop();
				const merged = [...before.slice(0, -1), ...(before[before.length - 1] + gap + lines.join("\n")).split("\n")];
				lines.length = 0;
				lines.push(...merged);
				gap = prevGap;
				prev = out.length ? out[out.length - 1] : null;
				node = this.withGap(this.raw(lines), gap, prev, parent);
			}
			if (gapOf(parent, prev, node) !== gap) unfit("the gap before the first block");
			out.push(node);
			srcs.push(lines);
			cursor = b + 1;
		}
		if (!top && cursor < region.length) unfit("lines after the last block");
		this.used = cursor;
		return out;
	}

	private withGap(node: PMNode, gap: string, prev: PMNode | null, parent: string): PMNode {
		const plain = node.type.create({ ...node.attrs, pre: null, preAfter: null }, node.content, node.marks);
		if (gapOf(parent, prev, plain) === gap) return plain;
		return node.type.create({ ...node.attrs, pre: gap, preAfter: prev && gap === "\n" ? prev.type.name : null }, node.content, node.marks);
	}

	private rawKind(kid: Md): string {
		return kid.type === "html" ? "html" : kid.type === "yaml" ? "front" : kid.type === "definition" ? "def" : "raw";
	}

	// ── one block ──

	private block(kid: Md, sub: Line[], line: number, parent: string): PMNode {
		try {
			return this.convert(kid, sub, line, parent);
		} catch (err) {
			if (!(err instanceof Unfit) && !(err instanceof RangeError)) throw err;
			return this.raw(sub.map((l) => l.s), this.rawKind(kid));
		}
	}

	private convert(kid: Md, sub: Line[], line: number, _parent: string): PMNode {
		const lines = sub.map((l) => l.s);
		switch (kid.type) {
			case "paragraph":
				return this.node("paragraph", null, this.words(kid.children ?? [], sub, 0, undefined, { block: true }));
			case "heading":
				return this.heading(kid, sub);
			case "blockquote": {
				const inner: Line[] = [];
				const prefixes: string[] = [];
				let usual = true;
				for (const l of sub) {
					// a line with no ">" runs on from the paragraph above it
					const p = /^ {0,3}> ?/.exec(l.s)?.[0] ?? "";
					if (p === "" && !inner.length) unfit("a quote's first line without its mark");
					inner.push({ s: l.s.slice(p.length), off: l.off + p.length });
					prefixes.push(p);
					if (p !== (l.s.length === p.length ? ">" : "> ")) usual = false;
				}
				let kids = this.blocks(kid.children ?? [], inner, line, "blockquote");
				if (!kids.length) kids = [this.node("paragraph", null)];
				return this.node("blockquote", { prefixes: usual ? null : prefixes }, kids);
			}
			case "list":
				return this.list(kid, sub, line);
			case "code":
				return this.code(kid, lines);
			case "thematicBreak":
				return this.node("horizontalRule", { markup: lines[0] === "---" ? null : lines[0] });
			case "table":
				return this.table(kid, sub);
			case "footnoteDefinition": {
				const label = String(kid.label ?? kid.identifier ?? "");
				const head = `[^${label}]:`;
				if (!sub[0].s.startsWith(head)) unfit("a footnote written another way");
				const inner: Line[] = [];
				const prefixes: string[] = [];
				let usual = true;
				sub.forEach((l, i) => {
					let p: string;
					if (i === 0) {
						p = head + (l.s[head.length] === " " ? " " : "");
						if (p !== (l.s.length === p.length ? head : head + " ")) usual = false;
					} else if (l.s.trim() === "") {
						p = l.s;
						if (p !== "") usual = false;
					} else {
						if (!l.s.startsWith("    ")) unfit("a footnote's line not set in");
						p = "    ";
					}
					inner.push({ s: l.s.slice(p.length), off: l.off + p.length });
					prefixes.push(p);
				});
				let kids = this.blocks(kid.children ?? [], inner, line, "footnoteDef");
				if (!kids.length) kids = [this.node("paragraph", null)];
				return this.node("footnoteDef", { label, prefixes: usual ? null : prefixes }, kids);
			}
			case "html": {
				// a picture written as an <img> tag on a line of its own is a paragraph holding the picture
				const m = /^( {0,3})(<img[\s\S]*>)([ \t]*)$/.exec(lines.join("\n"));
				const img = m ? readImgTag(m[2]) : null;
				if (m && img) {
					img.raw = null;
					if (writePicture(img) !== m[2]) {
						img.raw = m[2];
						rememberPicture(m[2], img);
					}
					const space = (t: string) => (t ? [this.schema.text(t)] : []);
					return this.node("paragraph", null, [...space(m[1]), this.node("image", img), ...space(m[3])]);
				}
				return this.raw(lines, "html");
			}
			case "yaml":
				return this.raw(lines, "front");
			case "definition":
				return this.raw(lines, "def");
		}
		return unfit(`a ${kid.type}`);
	}

	private heading(kid: Md, sub: Line[]): PMNode {
		const level = kid.depth as number;
		const first = sub[0].s;
		const kids = kid.children ?? [];
		if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(first) && sub.length === 1) {
			if (!kids.length) return this.node("heading", { level, open: first === "#".repeat(level) + " " ? null : first });
			const from = kids[0].position!.start.offset - sub[0].off;
			const to = kids[kids.length - 1].position!.end.offset - sub[0].off;
			const open = first.slice(0, from);
			const close = first.slice(to);
			const content = this.words(kids, sub, from, to, { heading: true });
			return this.node("heading", { level, open: open === "#".repeat(level) + " " ? null : open, close: close === "" ? null : close }, content);
		}
		// a line of = or - under the heading's words
		if (sub.length < 2) unfit("a heading of one line that does not start with #");
		const under = sub[sub.length - 1].s;
		const content = this.words(kids, sub.slice(0, -1), 0, undefined, {});
		return this.node("heading", { level, setext: under }, content);
	}

	private list(kid: Md, sub: Line[], line: number): PMNode {
		const ordered = !!kid.ordered;
		const items: PMNode[] = [];
		const start = ordered ? Number(kid.start ?? 1) : 1;
		let bullet: string | null = null;
		let delim: string | null = null;
		let cursor = 0;
		(kid.children ?? []).forEach((item, index) => {
			const a = item.position!.start.line - 1 - line;
			let b = item.position!.end.line - 1 - line;
			if (a < cursor || a >= sub.length) unfit("list items out of order");
			if (b >= sub.length) b = sub.length - 1;
			else if (b > a && item.position!.end.offset <= sub[b].off) b--;
			while (b > a && sub[b].s.trim() === "") b--;
			const between = sub.slice(cursor, a).map((l) => l.s);
			const gap = (index ? "\n" : "") + between.map((s) => s + "\n").join("");
			const rows = sub.slice(a, b + 1);
			const m = /^( {0,3})([-*+]|\d{1,9}[.)])( *)/.exec(rows[0].s) ?? unfit("a list item without its marker");
			const [, lead, marker, spaces] = m;
			let rest = rows[0].s.slice(m[0].length);
			if (rest[0] === "\t") unfit("a tab after a list marker");
			let pad = spaces;
			if (rest !== "" && spaces.length > 4) {
				// a marker, one space, then code set in by four
				pad = " ";
				rest = spaces.slice(1) + rest;
			} else if (rest !== "" && spaces.length === 0) unfit("a list marker with no space");
			else if (rest === "" && spaces.length > 4) unfit("a list marker and only spaces");
			if (ordered) {
				if (index === 0) delim = marker.endsWith(")") ? ")" : null;
			} else if (index === 0) bullet = marker === "-" ? null : marker;
			let off = rows[0].off + lead.length + marker.length + pad.length;
			let checked: boolean | null = null;
			let box: string | null = null;
			let kids = item.children ?? [];
			let firstPrefix = lead + marker + pad;
			if (typeof item.checked === "boolean") {
				const t = /^\[([ xX])\][ \t]/.exec(rest) ?? unfit("a check box written another way");
				checked = item.checked;
				box = t[1] === "X" ? "X" : null;
				rest = rest.slice(4);
				off += 4;
				firstPrefix += t[0];
			} else {
				// "- [ ]" with nothing after it is a check box still waiting for its words
				const t = /^\[([ xX])\]([ \t]*)$/.exec(rest);
				if (t && kids.length === 1 && kids[0].type === "paragraph" && rows.length === 1 && pad !== "") {
					checked = t[1] !== " ";
					box = t[1] === "X" ? "X" : null;
					firstPrefix += rest;
					off += rest.length;
					rest = "";
					kids = [];
				}
			}
			const blankFirst = rest === "";
			const width = lead.length + marker.length + (blankFirst && checked === null ? 1 : pad.length);
			const usualFirst = lead + marker + (checked !== null && pad === "" ? " " : pad) + (checked !== null ? `[${checked ? (box ?? "x") : " "}] ` : "");
			const inner: Line[] = [{ s: rest, off }];
			const prefixes: string[] = [firstPrefix];
			let usual = firstPrefix === usualFirst;
			for (let i = 1; i < rows.length; i++) {
				const s = rows[i].s;
				if (s.trim() === "") {
					inner.push({ s: "", off: rows[i].off + s.length });
					prefixes.push(s);
					if (s !== "") usual = false;
					continue;
				}
				// set in by the item's width; or by a tab; or by less, on a line that runs on from the paragraph above
				let p = " ".repeat(width);
				if (!s.startsWith(p)) {
					p = s[0] === "\t" ? "\t" : /^ */.exec(s)![0];
					usual = false;
				}
				inner.push({ s: s.slice(p.length), off: rows[i].off + p.length });
				prefixes.push(p);
			}
			let content = this.blocks(kids, inner, a + line, "listItem");
			if (!content.length) content = [this.node("paragraph", null)];
			const n = ordered ? parseInt(marker, 10) : null;
			const attrs = {
				checked,
				box,
				lead: lead === "" ? null : lead,
				pad: pad === " " ? null : pad,
				num: ordered && index > 0 && n !== start + index ? n : null,
				prefixes: usual ? null : prefixes,
				pre: gap === (index ? "\n" : "") ? null : gap,
				preAfter: null,
			};
			items.push(this.node("listItem", attrs, content));
			cursor = b + 1;
		});
		if (cursor < sub.length) unfit("lines after the last item");
		return ordered ? this.node("orderedList", { start, delim }, items) : this.node("bulletList", { bullet }, items);
	}

	private code(kid: Md, lines: string[]): PMNode {
		const language = typeof kid.lang === "string" ? kid.lang : null;
		const m = /^(`{3,}|~{3,})(.*)$/.exec(lines[0]);
		if (m) {
			const [, fence, info] = m;
			const lastLine = lines[lines.length - 1];
			const end = lines.length > 1 ? /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lastLine) : null;
			const closed = !!end && end[1][0] === fence[0] && end[1].length >= fence.length;
			const body = closed ? lines.slice(1, -1) : lines.slice(1);
			const text = body.join("\n");
			const attrs = { language, fence: fence === "```" ? null : fence, info: info === (language ?? "") ? null : info, close: closed && lastLine !== fence ? lastLine : null, unclosed: !closed };
			return this.node("codeBlock", attrs, text ? [this.schema.text(text)] : []);
		}
		if (/^ {0,3}(`{3,}|~{3,})/.test(lines[0])) unfit("a fence set in");
		// four spaces before every line
		const body = lines.map((l) => (l === "" ? "" : l.startsWith("    ") ? l.slice(4) : unfit("code set in another way")));
		return this.node("codeBlock", { language: null, indented: true }, [this.schema.text(body.join("\n"))]);
	}

	private table(kid: Md, sub: Line[]): PMNode {
		const aligns = (kid.align ?? []) as Array<string | null>;
		const rows: PMNode[] = [];
		(kid.children ?? []).forEach((row, r) => {
			const l = sub[r === 0 ? 0 : r + 1] ?? unfit("a table row without its line");
			const edge = /^ {0,3}\|?/.exec(l.s)![0];
			// the cells: between bars that are not escaped
			const pieces: Array<[number, number]> = [];
			let from = edge.length;
			for (let i = edge.length; i <= l.s.length; i++) {
				if (i === l.s.length) pieces.push([from, i]);
				else if (l.s[i] === "\\") i++;
				else if (l.s[i] === "|") {
					pieces.push([from, i]);
					from = i + 1;
				}
			}
			let edgeR = "";
			const lastPiece = pieces[pieces.length - 1];
			if (pieces.length > 1 && l.s.slice(lastPiece[0], lastPiece[1]).trim() === "" && l.s[lastPiece[0] - 1] === "|") {
				// the row ends with a bar: what follows it is not a cell
				edgeR = "|" + l.s.slice(lastPiece[0]);
				pieces.pop();
			}
			const cells = row.children ?? [];
			if (cells.length !== pieces.length || cells.length !== aligns.length) unfit("a table row with its own number of cells");
			const made = cells.map((cell, c) => {
				const [a, b] = pieces[c];
				const piece = l.s.slice(a, b);
				let padL = /^[ \t]*/.exec(piece)![0];
				let padR = "";
				let content: PMNode[] = [];
				if (padL.length === piece.length) {
					// an empty cell: its spaces, the usual two shared between its sides
					if (piece === "  ") padL = padR = " ";
				} else {
					padR = /[ \t]*$/.exec(piece)![0];
					const core: Line = { s: piece.slice(padL.length, piece.length - padR.length), off: l.off + a + padL.length };
					content = this.words(cell.children ?? [], [core], 0, undefined, { cell: true });
				}
				const align = aligns[c] === "left" || aligns[c] === "center" || aligns[c] === "right" ? aligns[c] : null;
				return this.node(r === 0 ? "tableHeader" : "tableCell", { align, padL: padL === " " ? null : padL, padR: padR === " " ? null : padR }, content);
			});
			rows.push(this.node("tableRow", { edgeL: edge === "|" ? null : edge, edgeR: edgeR === "|" ? null : edgeR }, made));
		});
		const delim = sub[1]?.s ?? unfit("a table without its line of dashes");
		const read = parseDelim(delim);
		if (!read || read.length !== aligns.length) unfit("a table's line of dashes");
		const node = this.node("table", { delim }, rows);
		// the usual line of dashes is not kept
		const usual = this.node("table", { delim: null }, rows);
		return this.writer.lines(usual)[1] === delim ? usual : node;
	}

	// ── a block's words ──

	/**
	 * The words micromark found in some lines, as the editor's inline nodes. `from` and `to` bound them
	 * within the lines' text (a heading's words stand between its # and its end).
	 */
	private words(kids: Md[], lines: Line[], from: number, to: number | undefined, opts: InlineOptions): PMNode[] {
		const w = new Words(lines);
		const end = to ?? w.src.length;
		const expected = w.src.slice(from, end);
		kids = w.placed(kids, from, end);
		// each of the block's own children, and where it lies in the block's source
		const spans = kids.map((k) => [w.at(k.position!.start.offset), w.at(k.position!.end.offset)] as [number, number]);
		const asRaw = new Set<number>(); // children kept as their source
		const hinted = new Set<number>(); // children whose marks carry their depth
		for (let attempt = 0; attempt < 24; attempt++) {
			const ir = this.irOf(kids, w, from, end, asRaw, hinted, 0);
			const items = this.itemsOf(ir, opts);
			const out = write(items, opts).out;
			if (out === expected) return this.inlineNodes(items);
			// the first place the two part, and the child that lies there
			let d = 0;
			while (d < out.length && d < expected.length && out[d] === expected[d]) d++;
			const at = from + d;
			let which = spans.findIndex(([a, b]) => at >= a && at < b);
			if (which < 0) which = spans.findIndex(([a]) => a >= at) - 1;
			if (which < 0) which = spans.length - 1;
			if (which < 0) break;
			if (kids[which].type !== "text" && !hinted.has(which) && !asRaw.has(which)) hinted.add(which);
			else if (!asRaw.has(which)) asRaw.add(which);
			else if (which > 0 && !asRaw.has(which - 1)) asRaw.add(which - 1);
			else break;
		}
		return unfit("words that do not write back as they were read");
	}

	/** The pieces of a stretch of a block's source: micromark's nodes, and the spaces between them that it leaves out. */
	private irOf(nodes: Md[], w: Words, from: number, to: number, asRaw: Set<number> | null, hinted: Set<number> | null, depth: number): IR[] {
		const out: IR[] = [];
		let cursor = from;
		nodes = w.placed(nodes, from, to);
		const spaces = (upTo: number) => {
			const s = w.src.slice(cursor, upTo);
			if (!/^[ \t]*$/.test(s)) unfit("letters between two pieces");
			for (const ch of s) out.push({ t: "u", v: ch, s: ch });
		};
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i];
			const s = w.at(node.position!.start.offset);
			let e = w.at(node.position!.end.offset);
			if (s < cursor) unfit("pieces out of order");
			spaces(s);
			const rawHere = asRaw?.has(i);
			const lvl = hinted?.has(i) || (!hinted && depth >= 0 && this.hinting) ? depth : null;
			// an HTML tag of a style, with its partner further on: the words between carry the style
			const anchor = !rawHere && node.type === "html" ? readAnchor(node.value ?? "") : null;
			const tag = anchor ? ["", "a"] : !rawHere && node.type === "html" ? /^<(u|ins|b|strong|i|em|s|del|mark)>$/.exec(node.value ?? "") : null;
			if (tag) {
				let j = i + 1;
				let open = 1;
				for (; j < nodes.length; j++) {
					if (nodes[j].type !== "html") continue;
					if (anchor ? /^<a[\s>]/i.test(nodes[j].value ?? "") : nodes[j].value === node.value) open++;
					else if (nodes[j].value === `</${tag[1]}>` && --open === 0) break;
				}
				if (j < nodes.length && j > i + 1 && !(asRaw && [...asRaw].some((x) => x > i && x <= j))) {
					const type = anchor ? "link" : TAG_MARK[tag[1]];
					const d = node.value === USUAL[type] ? null : node.value;
					const mark: MarkLike = anchor ? { type, attrs: { href: anchor.href, title: anchor.title, tail: node.value, ref: null, lvl } } : { type, attrs: { d, lvl } };
					const was = this.hinting;
					if (lvl !== null) this.hinting = true;
					const kids = this.irOf(nodes.slice(i + 1, j), w, e, w.at(nodes[j].position!.start.offset), null, null, depth + 1);
					this.hinting = was;
					out.push({ t: "mark", mark, kids });
					cursor = w.at(nodes[j].position!.end.offset);
					i = j;
					continue;
				}
			}
			const src = w.src.slice(s, e);
			if (rawHere) out.push({ t: "atom", type: "rawInline", attrs: {}, text: src });
			else {
				const was = this.hinting;
				if (lvl !== null) this.hinting = true;
				try {
					this.piece(node, w, s, e, src, depth, lvl, out);
				} catch (err) {
					if (!(err instanceof Unfit)) throw err;
					out.push({ t: "atom", type: "rawInline", attrs: {}, text: src });
				}
				this.hinting = was;
			}
			cursor = e;
		}
		spaces(to);
		return highlights(out);
	}
	private hinting = false;

	/** One of micromark's inline nodes, as pieces. */
	private piece(node: Md, w: Words, s: number, e: number, src: string, depth: number, lvl: number | null, out: IR[]): void {
		const kids = node.children ?? [];
		if ((node.type === "link" || node.type === "linkReference") && src[0] === "[" && kids.some((k) => !k.position)) unfit("a link holding a piece with no place");
		switch (node.type) {
			case "text": {
				const units: IR[] = [];
				let shown = "";
				for (let i = 0; i < src.length; i++) {
					const ch = src[i];
					if (ch === "\n") {
						units.push({ t: "brk", hard: false, src: "\n" });
						shown += "\n";
					} else if (ch === "\\" && i + 1 < src.length && /[!-/:-@[-`{-~]/.test(src[i + 1])) {
						units.push({ t: "u", v: src[i + 1], s: src.slice(i, i + 2) });
						shown += src[++i];
					} else {
						const ent = ch === "&" ? entityAt(src, i) : null;
						const code = src.charCodeAt(i);
						if (ent) {
							units.push({ t: "u", v: ent.value, s: src.slice(i, i + ent.len) });
							shown += ent.value;
							i += ent.len - 1;
						} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < src.length) {
							units.push({ t: "u", v: src.slice(i, i + 2), s: src.slice(i, i + 2) });
							shown += src.slice(i, i + 2);
							i++;
						} else {
							units.push({ t: "u", v: ch, s: ch });
							shown += ch;
						}
					}
				}
				// micromark's own reading of the same letters, less the spaces it drops around a line end
				const tidy = (t: string) => t.replace(/[ \t]*\n[ \t]*/g, "\n");
				if (tidy(shown) !== tidy(node.value ?? "")) unfit("text read another way");
				out.push(...units);
				return;
			}
			case "emphasis":
			case "strong":
			case "delete": {
				if (!kids.length) unfit("a style with nothing in it");
				// the letters it opens with, read from the source: a child micromark gave no place cannot say
				const open = node.type === "strong" ? src.slice(0, 2) : node.type === "delete" && src.startsWith("~~") ? "~~" : src.slice(0, 1);
				const a = s + open.length;
				const b = e - open.length;
				const close = w.src.slice(b, e);
				if (b <= a || open !== close || !DELIMS[node.type].includes(open)) unfit("a style written another way");
				const type = MD_MARK[node.type];
				out.push({ t: "mark", mark: { type, attrs: { d: open === USUAL[type] ? null : open, lvl } }, kids: this.irOf(kids, w, a, b, null, null, depth + 1) });
				return;
			}
			case "inlineCode":
				out.push({ t: "code", v: node.value ?? "", src });
				return;
			case "break":
				out.push({ t: "brk", hard: true, src });
				return;
			case "link": {
				const href = String(node.url ?? "");
				const title = (node.title as string | null) ?? null;
				if (src[0] === "[" && kids.length) {
					const a = w.at(kids[0].position!.start.offset);
					const b = w.at(kids[kids.length - 1].position!.end.offset);
					if (a !== s + 1 || w.src[b] !== "]") unfit("a link's words not between its brackets");
					const tail = w.src.slice(b + 1, e);
					const read = parseTail(tail);
					if (!read || read.href !== href || (read.title ?? null) !== title) unfit("a link's address written another way");
					// words that are the address itself would be written as a bare address: here they were not
					const ownAddress = kids.length === 1 && kids[0].type === "text" && title === null && (kids[0].value === href || "mailto:" + kids[0].value === href);
					out.push({ t: "mark", mark: { type: "link", attrs: { href, title, tail: tail === writeTail(href, title) && !ownAddress ? null : tail, ref: null, lvl } }, kids: this.irOf(kids, w, a, b, null, null, depth + 1) });
					return;
				}
				if (kids.length !== 1 || kids[0].type !== "text") unfit("a link without plain words");
				if (src[0] === "<") {
					if (src[src.length - 1] !== ">") unfit("an address in half a pair of brackets");
					// "<address>" is the usual way, unless the address would as well stand bare here
					const inner = src.slice(1, -1);
					out.push({ t: "mark", mark: { type: "link", attrs: { href, title: null, tail: inner === href && bareSafe(inner) && between(w.src, s, e) ? "<" : null, ref: null, lvl } }, kids: units(inner) });
					return;
				}
				// an address left bare in the text
				if (bareHref(src) !== href) unfit("a bare address read another way");
				const usual = src === href && bareSafe(src) && between(w.src, s, e);
				out.push({ t: "mark", mark: { type: "link", attrs: { href, title: null, tail: usual ? null : "", ref: null, lvl } }, kids: units(src) });
				return;
			}
			case "linkReference": {
				// "[words][label]", "[label][]" or "[label]": a link whose address stands in a definition elsewhere
				const def = this.defs.get(String(node.identifier)) ?? unfit("a link to a label nothing defines");
				if (!kids.length || src[0] !== "[") unfit("a link by reference with no words");
				const a = w.at(kids[0].position!.start.offset);
				const b = w.at(kids[kids.length - 1].position!.end.offset);
				if (a !== s + 1 || w.src[b] !== "]") unfit("a link's words not between its brackets");
				const after = w.src.slice(b + 1, e);
				if (after !== "" && !/^\[[^\]]*\]$/s.test(after)) unfit("a link by reference written another way");
				out.push({ t: "mark", mark: { type: "link", attrs: { href: def.url, title: def.title, tail: after === "" ? "]" : after, ref: String(node.identifier), lvl } }, kids: this.irOf(kids, w, a, b, null, null, depth + 1) });
				return;
			}
			case "imageReference": {
				const def = this.defs.get(String(node.identifier)) ?? unfit("a picture with a label nothing defines");
				const attrs: Record<string, any> = { src: def.url, alt: String(node.alt ?? ""), title: def.title, width: null, height: null, raw: src };
				rememberPicture(src, attrs);
				out.push({ t: "atom", type: "image", attrs, text: "" });
				return;
			}
			case "image": {
				const attrs: Record<string, any> = { src: String(node.url ?? ""), alt: String(node.alt ?? ""), title: (node.title as string | null) ?? null, width: null, height: null, raw: null };
				if (writePicture(attrs) !== src) {
					attrs.raw = src;
					rememberPicture(src, attrs);
				}
				out.push({ t: "atom", type: "image", attrs, text: "" });
				return;
			}
			case "html": {
				const value = node.value ?? "";
				if (/^<br\s*\/?>$/i.test(value)) {
					out.push({ t: "brk", hard: true, src: value });
					return;
				}
				const img = readImgTag(value);
				if (img) {
					img.raw = null;
					if (writePicture(img) !== value) {
						img.raw = value;
						rememberPicture(value, img);
					}
					out.push({ t: "atom", type: "image", attrs: img, text: "" });
					return;
				}
				out.push({ t: "atom", type: "rawInline", attrs: {}, text: src });
				return;
			}
			case "footnoteReference":
				out.push({ t: "atom", type: "footnoteRef", attrs: { label: String(node.label ?? node.identifier ?? "") }, text: "" });
				return;
		}
		// a link or picture by reference, or anything this file does not know
		out.push({ t: "atom", type: "rawInline", attrs: {}, text: src });
	}

	/** Pieces as the flat list of items, each letter that the editor would write another way under a `written` mark. */
	private itemsOf(ir: IR[], opts: InlineOptions): Item[] {
		// first with every letter plain, to learn what the editor would write for each
		type Unit = { v: string; s: string; marks: MarkLike[]; odd?: boolean };
		const flat: Array<Unit | Item> = [];
		const walk = (list: IR[], marks: MarkLike[]) => {
			for (const p of list) {
				if (p.t === "u") flat.push({ v: p.v, s: p.s, marks });
				else if (p.t === "brk") flat.push({ k: "node", type: p.hard ? "hardBreak" : "softBreak", attrs: p.hard ? { src: p.src === "\\\n" ? null : p.src } : {}, text: "", marks });
				else if (p.t === "code") {
					const usual = write([{ k: "text", text: p.v, marks: [{ type: "code", attrs: { src: null } }] }], opts).out;
					flat.push({ k: "text", text: p.v, marks: [...marks, { type: "code", attrs: { src: usual === p.src ? null : p.src } }] });
				} else if (p.t === "atom") flat.push({ k: "node", type: p.type, attrs: p.attrs, text: p.text, marks });
				else walk(p.kids, sets(marks, p.mark));
			}
		};
		walk(ir, []);
		const isUnit = (x: Unit | Item): x is Unit => "v" in x;
		const plain: Item[] = [];
		for (const x of flat) {
			if (!isUnit(x)) plain.push(x);
			else {
				const last = plain[plain.length - 1];
				if (last && last.k === "text" && last.marks === x.marks) last.text += x.v;
				else plain.push({ k: "text", text: x.v, marks: x.marks });
			}
		}
		const { chars } = write(plain, opts);
		let k = 0;
		for (const x of flat) {
			if (!isUnit(x)) continue;
			const usual = chars.slice(k, k + x.v.length).join("");
			k += x.v.length;
			x.odd = usual !== x.s;
		}
		// then with the odd letters marked, each run of them together
		const out: Item[] = [];
		let run: { marks: MarkLike[]; odd: boolean; text: string; src: string } | null = null;
		const flush = () => {
			if (!run) return;
			out.push({ k: "text", text: run.text, marks: run.odd ? [...run.marks, { type: "written", attrs: { src: run.src } }] : run.marks });
			run = null;
		};
		for (const x of flat) {
			if (!isUnit(x)) {
				flush();
				out.push(x);
				continue;
			}
			if (run && (run.marks !== x.marks || run.odd !== !!x.odd)) flush();
			run ??= { marks: x.marks, odd: !!x.odd, text: "", src: "" };
			run.text += x.v;
			run.src += x.s;
		}
		flush();
		return out;
	}

	/** Items as the editor's inline nodes. */
	private inlineNodes(items: Item[]): PMNode[] {
		const out: PMNode[] = [];
		const marksOf = (list: MarkLike[]) => {
			const made = list.map((m) => this.schema.marks[m.type].create(m.attrs));
			const set = Mark.setFrom(made);
			// two marks of one kind (bold inside bold) cannot both stand on a letter
			if (set.length !== made.length) unfit("a style inside itself");
			return set;
		};
		for (const item of items) {
			if (item.k === "text") {
				if (item.text === "") continue;
				const node = this.schema.text(item.text, marksOf(item.marks));
				const last = out[out.length - 1];
				// the editor joins neighbours that carry the same marks, and so must this
				if (last && last.isText && Mark.sameSet(last.marks, node.marks)) out[out.length - 1] = this.schema.text(last.text + item.text, last.marks);
				else out.push(node);
			} else if (item.type === "rawInline") {
				if (item.marks.some((m) => m.type === "code")) unfit("source inside code");
				out.push(this.node("rawInline", null, item.text ? [this.schema.text(item.text)] : [], marksOf(item.marks)));
			} else out.push(this.schema.nodes[item.type].createChecked(item.attrs, undefined, marksOf(item.marks)));
		}
		return out;
	}
}

/** Plain letters as pieces, a character each. */
const units = (text: string): IR[] => Array.from(text, (ch) => ({ t: "u", v: ch, s: ch }) as IR);

/** Whether the stretch [s, e) of a block's source stands between spaces, or at an edge. */
function between(src: string, s: number, e: number): boolean {
	const before = src[s - 1];
	const after = src[e];
	return (before === undefined || before === " " || before === "\n" || before === "\t") && (after === undefined || after === " " || after === "\n" || after === "\t");
}

/** The marks on a piece inside `mark`: the ones around it, then this one. Each list is made once, so pieces under the same marks share it. */
const setsMemo = new WeakMap<MarkLike[], Map<MarkLike, MarkLike[]>>();
function sets(marks: MarkLike[], mark: MarkLike): MarkLike[] {
	let byMark = setsMemo.get(marks);
	if (!byMark) setsMemo.set(marks, (byMark = new Map()));
	let made = byMark.get(mark);
	if (!made) byMark.set(mark, (made = [...marks, mark]));
	return made;
}

/** "==words==" among the pieces becomes a highlight around them. */
function highlights(ir: IR[]): IR[] {
	const bare = (p: IR | undefined) => !!p && p.t === "u" && p.s === "=";
	const pairAt = (i: number) => bare(ir[i]) && bare(ir[i + 1]) && !bare(ir[i - 1]) && !bare(ir[i + 2]);
	for (let i = 0; i + 4 < ir.length; i++) {
		if (!pairAt(i) || isSpace(ir[i + 2])) continue;
		for (let j = i + 3; j + 1 < ir.length; j++) {
			if (!pairAt(j) || isSpace(ir[j - 1])) continue;
			const kids = ir.slice(i + 2, j);
			return [...ir.slice(0, i), { t: "mark", mark: { type: "highlight", attrs: { d: null, lvl: null } }, kids }, ...highlights(ir.slice(j + 2))];
		}
		break;
	}
	return ir;
}

// ── for everyone else ────────────────────────────────────────────────────────

/** Reads a Markdown file into a note's document, and what stands around its blocks. */
export function parseMarkdown(schema: Schema, text: string): Read {
	const env: Envelope = { head: "", tail: "", eol: "\n" };
	let body = text;
	if (body.charCodeAt(0) === 0xfeff) {
		env.head = "﻿";
		body = body.slice(1);
	}
	// a file from Windows: its lines end "\r\n", and the editor works without the "\r"
	let ends: boolean[] | null = null; // for a file that mixes the two: which line ends carry one
	if (body.includes("\r")) {
		const unix = body.replace(/\r\n/g, "\n");
		// a "\r" by itself is a line end of a third kind: the note is kept as its source
		if (unix.includes("\r")) return { doc: plainDoc(schema, body, "raw"), env };
		const all: boolean[] = [];
		for (let i = body.indexOf("\n"); i >= 0; i = body.indexOf("\n", i + 1)) all.push(body[i - 1] === "\r");
		const windows = all.filter(Boolean).length;
		env.eol = windows * 2 >= all.length ? "\r\n" : "\n";
		if (windows !== all.length) ends = all;
		body = unix;
	}
	const reader = new Reader(schema, body);
	let read: { doc: PMNode; tail: string };
	try {
		read = reader.doc();
		if (ends) read = mixedEnds(read, ends, env);
	} catch (err) {
		if (!(err instanceof Unfit) && !(err instanceof RangeError)) throw err;
		return { doc: plainDoc(schema, text.slice(env.head.length), "raw"), env: { ...env, eol: "\n" } };
	}
	if (!ends) env.tail = env.eol === "\r\n" ? read.tail.replace(/\n/g, "\r\n") : read.tail;
	else env.tail = read.tail;
	return { doc: read.doc, env };
}

/**
 * A file with line ends of both kinds: each top block takes the kind its own lines have (most
 * such files are one kind with a pasted block of the other). A block that mixes them cannot be
 * kept, and the note is then kept as its source.
 */
function mixedEnds(read: { doc: PMNode; tail: string }, ends: boolean[], env: Envelope): { doc: PMNode; tail: string } {
	const writer = new Writer();
	const kids: PMNode[] = [];
	let k = 0;
	const kindOf = (n: number): string | null => {
		const part = ends.slice(k, k + n);
		k += n;
		if (!part.length) return null;
		if (part.every(Boolean)) return "\r\n";
		if (part.every((x) => !x)) return "\n";
		return unfit("line ends of both kinds in one block");
	};
	const last = read.doc.childCount - 1;
	read.doc.forEach((child, _offset, index) => {
		let lines = writer.lines(child);
		if (index === last && child.type.name === "codeBlock" && child.attrs.unclosed && !child.attrs.indented) lines = lines.slice(0, -1);
		const piece = gapOf("doc", index ? read.doc.child(index - 1) : null, child) + lines.join("\n");
		const eol = kindOf(piece.split("\n").length - 1);
		kids.push(eol && eol !== env.eol ? child.type.create({ ...child.attrs, eol }, child.content, child.marks) : child);
	});
	const tailKind = kindOf(read.tail.split("\n").length - 1);
	if (k !== ends.length) unfit("line ends not accounted for");
	return { doc: read.doc.type.create(null, Fragment.from(kids)), tail: tailKind === "\r\n" ? read.tail.replace(/\n/g, "\r\n") : read.tail };
}

/** A document that is one stretch of source: a text file, or Markdown that could not be read at all. */
export function plainDoc(schema: Schema, text: string, kind: string): PMNode {
	return schema.nodes.doc.createChecked(null, schema.nodes.rawBlock.createChecked({ kind }, text ? schema.text(text) : undefined));
}

/**
 * The check a writer runs on a block it has just written (serialize.ts): read back by itself,
 * does the Markdown mean what the editor holds?
 */
export function makeCheck(schema: Schema): Check {
	return (kind, node, src, context) => {
		try {
			const text = (kind === "cell" ? `| ${src} |\n| --- |` : src) + (context ? "\n\n" + context : "");
			const { doc } = new Reader(schema, text).doc();
			// the block itself, then nothing but what was added for it to be read against
			if (doc.childCount < 1) return false;
			for (let i = 1; i < doc.childCount; i++) if (!context || !["rawBlock", "footnoteDef"].includes(doc.child(i).type.name)) return false;
			let got = doc.firstChild!;
			if (kind === "cell") {
				if (got.type.name !== "table" || got.firstChild?.childCount !== 1) return false;
				got = got.firstChild!.firstChild!;
			} else if (got.type.name !== kind) return false;
			if (kind === "heading" && got.attrs.level !== node.attrs.level) return false;
			// spaces at the ends of a heading or a cell are its layout, not its words
			const said = (n: PMNode) => (kind === "paragraph" ? meaning(itemsOf(n)) : meaning(itemsOf(n)).trim());
			return said(got) === said(node);
		} catch {
			return false;
		}
	};
}
