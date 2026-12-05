// The words of one block, written as Markdown: styled text, links, pictures, line ends.
//
// A block's words reach this file as a flat list of items, each a stretch of text or one inline
// node with the marks on it; `write` gives the Markdown for them. It needs neither the editor nor
// the parser, and both use it: the serializer to write what was edited, the parser to learn which
// letters of a file are not what this would have written, so they can be kept as they are.
//
// The rules, in short:
//   a mark opens and closes with the letters its writer used ("**" or "__"), the usual ones if new;
//   a letter that would mean something to Markdown where it stands is escaped, and only there;
//   text under a `written` mark is given back as it was written, while its words are unchanged.

import { decodeNamedCharacterReference } from "decode-named-character-reference";

export interface MarkLike {
	type: string;
	attrs: Record<string, any>;
}

/** A stretch of text, or one inline node, with the marks on it. */
export type Item = { k: "text"; text: string; marks: MarkLike[] } | { k: "node"; type: string; attrs: Record<string, any>; text: string; marks: MarkLike[] };

export interface InlineOptions {
	/** The words stand in a table cell: a bar is escaped, and a line cannot start a block. */
	cell?: boolean;
	/** The words stand in a heading written on one line: a closing run of # is escaped. */
	heading?: boolean;
	/** The words start lines of their own (a paragraph): what would start a block there is escaped. */
	block?: boolean;
	/** 0 the usual way; 1 every letter Markdown could read is escaped and `written` is not trusted; 2 also styles as HTML tags. */
	mode?: 0 | 1 | 2;
}

export interface Written {
	/** The Markdown. */
	out: string;
	/** For each character of text that was escaped by rule (not code, not `written`), in order: what was written for it. */
	chars: string[];
}

// ── letters ──────────────────────────────────────────────────────────────────

const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const isWs = (ch: string | undefined) => ch === undefined || ch === "" || ch === " " || ch === "\t" || ch === "\n" || ch === "\u00a0";
const isAlnum = (ch: string | undefined) => ch !== undefined && ch !== "" && /[\p{L}\p{N}]/u.test(ch);

// stand-ins in the line of characters a letter is judged against
const OPEN = "\u0001"; // a mark opens here
const CLOSE = "\u0002"; // a mark closes here
const LINK_OPEN = "\u0003"; // the "[" of a link
const OBJECT = "\ufffc"; // an inline node

/** One character reference ("&amp;", "&#35;", "&#x1F600;") at the start of `s`: its length and what it stands for. */
export function entityAt(s: string, i: number): { len: number; value: string } | null {
	if (s.charCodeAt(i) !== 38) return null;
	const m = /^&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{0,31}));/.exec(s.slice(i, i + 40));
	if (!m) return null;
	if (m[3]) {
		const value = decodeNamedCharacterReference(m[3]);
		return value === false ? null : { len: m[0].length, value };
	}
	const code = m[1] ? parseInt(m[1], 10) : parseInt(m[2], 16);
	const bad = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
	return { len: m[0].length, value: bad ? "\ufffd" : String.fromCodePoint(code) };
}

/** Markdown text as the words it shows: escapes taken off, character references read. */
export function decodeText(src: string): string {
	let out = "";
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "\\" && i + 1 < src.length && ASCII_PUNCT.test(src[i + 1])) out += src[++i];
		else if (ch === "&") {
			const e = entityAt(src, i);
			if (e) {
				out += e.value;
				i += e.len - 1;
			} else out += ch;
		} else out += ch;
	}
	return out;
}

// ── which letters are escaped ────────────────────────────────────────────────

interface Around {
	flat: string; // the block's characters in a line, with stand-ins for marks and nodes
	opts: InlineOptions;
	tildes: number; // how many "~" the block's text holds
	inLink: boolean;
}

/** True when only spaces lie between place `i` and the start of its line. */
function atLineStart(flat: string, i: number): boolean {
	for (let j = i - 1; j >= 0; j--) {
		const ch = flat[j];
		if (ch === "\n") return true;
		if (ch !== " " && ch !== "\t") return false;
	}
	return true;
}

/** The rest of the line from place `i`, up to its end. */
function lineFrom(flat: string, i: number): string {
	const end = flat.indexOf("\n", i);
	return flat.slice(i, end < 0 ? flat.length : end);
}

/** What is written for the character at place `i`. */
function escapeAt(a: Around, i: number): string {
	const { flat, opts } = a;
	const c = flat[i];
	const p = flat[i - 1];
	const n = flat[i + 1];
	if (opts.mode) {
		// every letter Markdown could read, wherever it stands
		if ("\\`*_[]<>&~=|#+-!".includes(c)) return "\\" + c;
		if ((c === "." || c === ")") && opts.block && /^[ \t]*\d{1,9}$/.test(flat.slice(flat.lastIndexOf("\n", i - 1) + 1, i))) return "\\" + c;
		if (c === ":" && /(?:https?|ftp|mailto)$/i.test(flat.slice(Math.max(0, i - 6), i))) return "\\:";
		if (c === "." && /(?:^|[\s(*_~])www$/i.test(flat.slice(Math.max(0, i - 4), i))) return "\\.";
		if (c === "@" && isAlnum(p) && isAlnum(n)) return "\\@";
		return c;
	}
	switch (c) {
		case "\\":
			return n === undefined || n === "\n" || ASCII_PUNCT.test(n) || n === OPEN || n === CLOSE || n === LINK_OPEN || n === OBJECT ? "\\\\" : c;
		case "`":
			return "\\`";
		case "*":
			return isWs(p) && isWs(n) && !(opts.block && atLineStart(flat, i)) ? c : "\\*";
		case "_":
			return (isAlnum(p) && isAlnum(n)) || (isWs(p) && isWs(n)) ? c : "\\_";
		case "[":
			return "\\[";
		case "]":
			return a.inLink ? "\\]" : c;
		case "<":
			return n !== undefined && /[A-Za-z/!?]/.test(n) ? "\\<" : c;
		case "&":
			return entityAt(flat, i) ? "\\&" : c;
		case "~":
			return a.tildes > 1 ? "\\~" : opts.block && atLineStart(flat, i) && /^~{3,}/.test(lineFrom(flat, i)) ? "\\~" : c;
		case "=":
			// a pair that could open or close a highlight, or one that would join a highlight's own; a line of them under a line of text
			if (n === "=" && p !== "=" && flat[i + 2] !== "=" && !(isWs(p) && isWs(flat[i + 2]))) return "\\=";
			if (p === OPEN || p === CLOSE || n === OPEN || n === CLOSE) return "\\=";
			if (opts.block && atLineStart(flat, i) && /^=+[ \t]*$/.test(lineFrom(flat, i)) && flat.lastIndexOf("\n", i) >= 0) return "\\=";
			return c;
		case "|":
			return opts.cell ? "\\|" : c;
		case "!":
			return n === LINK_OPEN ? "\\!" : c;
		case "#":
			if (opts.block && atLineStart(flat, i) && /^#{1,6}(?:[ \t]|$)/.test(lineFrom(flat, i))) return "\\#";
			if (opts.heading && (p === " " || p === undefined) && /^#+[ \t]*$/.test(flat.slice(i))) return "\\#";
			return c;
		case ">":
			return opts.block && atLineStart(flat, i) ? "\\>" : c;
		case "+":
			return opts.block && atLineStart(flat, i) && (isWs(n) || n === undefined) ? "\\+" : c;
		case "-":
			if (!opts.block || !atLineStart(flat, i)) return c;
			if (isWs(n) || n === undefined) return "\\-";
			return /^(?:-[ \t]*){2,}$/.test(lineFrom(flat, i)) ? "\\-" : c;
		case ".":
		case ")":
			// "1." and "1)" at the start of a line would start a numbered list
			if (opts.block && (isWs(n) || n === undefined) && /^[ \t]*\d{1,9}$/.test(flat.slice(flat.lastIndexOf("\n", i - 1) + 1, i))) return "\\" + c;
			return c;
		case " ":
			// four spaces at the very start would make the paragraph a code block
			return opts.block && i === 0 && /^ {4}|^ {0,3}\t/.test(flat) ? "&#32;" : c;
		case "\t":
			return opts.block && i === 0 ? "&#9;" : c;
	}
	return c;
}

// ── links and pictures ───────────────────────────────────────────────────────

const unescapeAll = (s: string) => decodeText(s);

/** Reads what follows a link's words, "(address "title")", into its address and title; null when it is not that. */
export function parseTail(tail: string): { href: string; title: string | null } | null {
	if (tail[0] !== "(" || tail[tail.length - 1] !== ")") return null;
	let s = tail.slice(1, -1);
	s = s.replace(/^[ \t]*\n?[ \t]*/, "");
	let href: string;
	if (s[0] === "<") {
		const m = /^<((?:\\.|[^<>\\\n])*)>/.exec(s);
		if (!m) return null;
		href = unescapeAll(m[1]);
		s = s.slice(m[0].length);
	} else {
		let depth = 0;
		let i = 0;
		for (; i < s.length; i++) {
			const ch = s[i];
			if (ch === "\\" && i + 1 < s.length && ASCII_PUNCT.test(s[i + 1])) i++;
			else if (ch === "(") depth++;
			else if (ch === ")") {
				if (!depth) return null;
				depth--;
			} else if (ch === " " || ch === "\t" || ch === "\n" || ch.charCodeAt(0) < 32) break;
		}
		if (depth) return null;
		href = unescapeAll(s.slice(0, i));
		s = s.slice(i);
	}
	const gap = /^[ \t]*\n?[ \t]*/.exec(s)![0];
	s = s.slice(gap.length);
	if (s === "") return { href, title: null };
	if (!gap) return null;
	const m = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\(((?:\\.|[^()\\])*)\))[ \t]*\n?[ \t]*$/s.exec(s);
	if (!m) return null;
	const title = m[1] ?? m[2] ?? m[3] ?? "";
	if (/\n[ \t]*\n/.test(title)) return null;
	return { href, title: unescapeAll(title) };
}

/** An address as it is written between a link's brackets. */
function writeDest(href: string): string {
	let depth = 0;
	let plain = href !== "" && !/[\s<>\u0000-\u001f]/.test(href);
	if (plain) {
		for (const ch of href) {
			if (ch === "(") depth++;
			else if (ch === ")" && --depth < 0) break;
		}
		plain = depth === 0;
	}
	if (plain) return href.replace(/\\(?=[!-/:-@[-`{-~])/g, "\\\\").replace(/&(?=#?\w+;)/g, "\\&");
	return "<" + href.replace(/[<>\\]/g, "\\$&").replace(/\n/g, "%0A") + ">";
}

const writeTitle = (title: string | null | undefined) => (title === null || title === undefined ? "" : ' "' + title.replace(/["\\]/g, "\\$&").replace(/&(?=#?\w+;)/g, "\\&") + '"');

/** The usual way to write what follows a link's words. */
export const writeTail = (href: string, title?: string | null) => "(" + writeDest(href) + writeTitle(title) + ")";

const URI = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>\u0000-\u001f]*$/;
const EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

/** The address Markdown gives an address written bare in the text. */
export function bareHref(text: string): string | null {
	if (/^https?:\/\//i.test(text)) return text;
	if (/^www\./i.test(text)) return "http://" + text;
	if (EMAIL.test(text) && /\.[a-zA-Z0-9-]*[a-zA-Z]$/.test(text)) return "mailto:" + text;
	return null;
}

/** A web address that Markdown reads as a link when it stands bare between spaces. */
export const bareSafe = (text: string) => /^https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9-]+(?:[/?#][^\s<>()[\]*_~"']*)?$/i.test(text) && /[A-Za-z0-9/]$/.test(text) && !text.includes("&");

/** The usual way to write a picture. */
export function writePicture(attrs: Record<string, any>): string {
	if (attrs.width || attrs.height) {
		const q = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
		return `<img src="${q(attrs.src)}" alt="${q(attrs.alt)}"${attrs.title ? ` title="${q(attrs.title)}"` : ""}${attrs.width ? ` width="${Number(attrs.width)}"` : ""}${attrs.height ? ` height="${Number(attrs.height)}"` : ""}>`;
	}
	const alt = String(attrs.alt ?? "").replace(/[\\[\]]/g, "\\$&").replace(/\n/g, " ");
	return `![${alt}]${writeTail(String(attrs.src ?? ""), attrs.title)}`;
}

const unHtml = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The attributes of one HTML tag, by name (lower case); null when it is not a tag of that name. */
function tagAttrs(html: string, name: string): Map<string, string> | null {
	const m = new RegExp(`^<${name}((?:\\s+[^\\s"'=<>\`/]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?)*)\\s*/?>$`, "i").exec(html);
	if (!m) return null;
	const out = new Map<string, string>();
	for (const [, key, dq, sq, bare] of m[1].matchAll(/\s+([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
		if (!out.has(key.toLowerCase())) out.set(key.toLowerCase(), unHtml(dq ?? sq ?? bare ?? ""));
	}
	return out;
}

/** Reads a picture written as an <img> tag: what a note shows of it (where, its words, its size); null when it is not one. */
export function readImgTag(html: string): Record<string, any> | null {
	const attrs = tagAttrs(html, "img");
	const src = attrs?.get("src");
	if (!attrs || !src) return null;
	const size = (v: string | undefined) => (v !== undefined && /^\d+(?:px)?$/.test(v) ? parseInt(v, 10) : null);
	return { src, alt: attrs.get("alt") ?? "", title: attrs.get("title") ?? null, width: size(attrs.get("width")), height: size(attrs.get("height")) };
}

/** Reads the opening tag of a link written as HTML, "<a href=…>": its address and title; null when it is not one. */
export function readAnchor(html: string): { href: string; title: string | null } | null {
	const attrs = tagAttrs(html, "a");
	const href = attrs?.get("href");
	if (!attrs || href === undefined) return null;
	return { href, title: attrs.get("title") ?? null };
}

/** A link's label as Markdown matches it to its definition: spaces run together, capitals ignored. */
export const labelOf = (src: string) => src.replace(/[\t\n\r ]+/g, " ").trim().toLowerCase();

// what a picture written some other way stood for, so it is written back that way while unchanged
const pictureMemo = new Map<string, string>();
const pictureKey = (a: Record<string, any>) => JSON.stringify([a.src ?? "", a.alt ?? "", a.title ?? null, a.width ?? null, a.height ?? null]);
export const rememberPicture = (raw: string, attrs: Record<string, any>) => pictureMemo.set(raw, pictureKey(attrs));

// ── code ─────────────────────────────────────────────────────────────────────

/** What a code span shows, from the Markdown between its backticks. */
export function codeValue(src: string): string | null {
	const ticks = /^`+/.exec(src)?.[0];
	if (!ticks || src.length < 2 * ticks.length + 1 || !src.endsWith(ticks)) return null;
	const inner = src.slice(ticks.length, -ticks.length);
	if (inner.startsWith("`") || inner.endsWith("`")) return null;
	for (const run of inner.matchAll(/`+/g)) if (run[0].length === ticks.length) return null;
	let v = inner.replace(/\n/g, " ");
	if (v.length > 1 && v[0] === " " && v[v.length - 1] === " " && v.trim() !== "") v = v.slice(1, -1);
	return v;
}

function writeCode(text: string, cell: boolean): string {
	let run = 0;
	for (const m of text.matchAll(/`+/g)) run = Math.max(run, m[0].length);
	const ticks = "`".repeat(run + 1);
	const pad = text.startsWith("`") || text.endsWith("`") || (text.length > 1 && text[0] === " " && text[text.length - 1] === " " && text.trim() !== "") || text.trim() === "" ? (text.trim() === "" ? "" : " ") : "";
	const body = cell ? text.replace(/\|/g, "\\|") : text;
	return ticks + pad + body + pad + ticks;
}

// ── marks ────────────────────────────────────────────────────────────────────

const RANK: Record<string, number> = { link: 0, highlight: 1, underline: 2, strike: 3, italic: 4, bold: 5 };
const USUAL: Record<string, string> = { bold: "**", italic: "*", strike: "~~", highlight: "==", underline: "<u>" };
const HTML_FORM: Record<string, string> = { bold: "<strong>", italic: "<em>", strike: "<s>", highlight: "<mark>", underline: "<u>" };
const sameMark = (a: MarkLike, b: MarkLike) => a.type === b.type && sameAttrs(a.attrs, b.attrs);
function sameAttrs(a: Record<string, any>, b: Record<string, any>): boolean {
	for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if ((a[k] ?? null) !== (b[k] ?? null)) return false;
	return true;
}
const nests = (m: MarkLike) => m.type !== "code" && m.type !== "written";
const has = (item: Item, m: MarkLike) => item.marks.some((x) => sameMark(x, m));

type Token =
	| { k: "open"; mark: MarkLike; form: string; skip?: boolean }
	| { k: "close"; mark: MarkLike; form: string; skip?: boolean; ref?: string; plain?: string }
	| { k: "text"; text: string; item: Item & { k: "text" }; inLink: boolean; from: number; bare?: boolean; moved?: boolean }
	| { k: "node"; item: Item & { k: "node" } };

/** The Markdown for a block's words. */
export function write(items: readonly Item[], opts: InlineOptions = {}): Written {
	const mode = opts.mode ?? 0;
	// ── which marks open and close where ──
	const tokens: Token[] = [];
	let active: MarkLike[] = [];
	const extent = (m: MarkLike, from: number) => {
		let n = 0;
		while (from + n < items.length && has(items[from + n], m)) n++;
		return n;
	};
	items.forEach((item, i) => {
		const want = item.marks.filter(nests);
		let keep = 0;
		while (keep < active.length && want.some((m) => sameMark(m, active[keep]))) keep++;
		for (let k = active.length - 1; k >= keep; k--) tokens.push({ k: "close", mark: active[k], form: "" });
		active = active.slice(0, keep);
		const open = want
			.filter((m) => !active.some((x) => sameMark(x, m)))
			.map((m) => ({ m, n: extent(m, i) }))
			.sort((x, y) => y.n - x.n || (x.m.attrs.lvl ?? 10 + RANK[x.m.type]) - (y.m.attrs.lvl ?? 10 + RANK[y.m.type]));
		for (const { m } of open) {
			tokens.push({ k: "open", mark: m, form: "" });
			active.push(m);
		}
		if (item.k === "text") tokens.push({ k: "text", text: item.text, item, inLink: active.some((m) => m.type === "link"), from: 0 });
		else tokens.push({ k: "node", item });
	});
	for (let k = active.length - 1; k >= 0; k--) tokens.push({ k: "close", mark: active[k], form: "" });

	// ── the letters each mark is written with ──
	const isDelim = (t: Token) => (t.k === "open" || t.k === "close") && t.mark.type !== "link" && !t.form.startsWith("<");
	for (const t of tokens) {
		if (t.k !== "open" && t.k !== "close") continue;
		if (t.mark.type === "link") continue;
		const d = (mode === 2 ? null : t.mark.attrs.d) ?? (mode === 2 ? HTML_FORM[t.mark.type] : USUAL[t.mark.type]);
		t.form = t.k === "open" ? d : d.startsWith("<") ? "</" + d.slice(1) : d;
	}

	// ── spaces at the edge of a style stand outside it, or Markdown does not read the style ──
	for (let changed = true; changed; ) {
		changed = false;
		for (let i = 0; i < tokens.length; i++) {
			const t = tokens[i];
			if (t.k !== "text" || t.item.marks.some((m) => m.type === "code")) continue;
			const lead = /^[ \t\u00a0]+/.exec(t.text)?.[0] ?? "";
			let a = i;
			while (a > 0 && tokens[a - 1].k === "open" && isDelim(tokens[a - 1])) a--;
			if (lead && a < i) {
				tokens.splice(a, 0, { k: "text", text: lead, item: t.item, inLink: t.inLink, from: 0, moved: true });
				t.text = t.text.slice(lead.length);
				changed = true;
				i++;
			}
			const trail = /[ \t\u00a0]+$/.exec(t.text)?.[0] ?? "";
			let b = i;
			while (b + 1 < tokens.length && tokens[b + 1].k === "close" && isDelim(tokens[b + 1])) b++;
			if (trail && b > i && t.text !== "") {
				tokens.splice(b + 1, 0, { k: "text", text: trail, item: t.item, inLink: t.inLink, from: 0, moved: true });
				t.text = t.text.slice(0, -trail.length);
				changed = true;
			}
		}
		// a style left with nothing in it is not written
		for (let i = tokens.length - 1; i >= 0; i--) {
			const t = tokens[i];
			if (t.k === "text" && t.text === "") tokens.splice(i, 1);
		}
		for (let i = tokens.length - 2; i >= 0; i--) {
			const t = tokens[i];
			const u = tokens[i + 1];
			if (t && u && t.k === "open" && u.k === "close" && sameMark(t.mark, u.mark) && t.mark.type !== "link") {
				tokens.splice(i, 2);
				changed = true;
			}
		}
	}

	// ── the block's characters in a line, to judge each letter against its neighbours ──
	let flat = "";
	let tildes = 0;
	for (const t of tokens) {
		if (t.k === "text") {
			t.from = flat.length;
			flat += t.text;
			if (!t.item.marks.some((m) => m.type === "code")) for (const ch of t.text) if (ch === "~") tildes++;
		} else if (t.k === "node") flat += t.item.type === "softBreak" || (t.item.type === "hardBreak" && !String(t.item.attrs.src ?? "\n").startsWith("<")) ? "\n" : OBJECT;
		else flat += t.mark.type === "link" && t.k === "open" ? LINK_OPEN : t.k === "open" ? OPEN : CLOSE;
	}

	// ── links: an address left bare, one in angle brackets, or words with the address after them ──
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.k !== "open" || t.mark.type !== "link") continue;
		let j = i + 1;
		while (!(tokens[j].k === "close" && sameMark((tokens[j] as any).mark, t.mark))) j++;
		const close = tokens[j] as Token & { k: "close" };
		const href = String(t.mark.attrs.href ?? "");
		const title = t.mark.attrs.title ?? null;
		const tail = mode ? null : (t.mark.attrs.tail as string | null);
		const only = j === i + 2 && tokens[i + 1].k === "text" ? (tokens[i + 1] as Token & { k: "text" }) : null;
		const plain = only && !only.item.marks.some((m) => m.type === "code" || m.type === "written") ? only.text : null;
		const before = flat[only ? only.from - 2 : -1];
		const after = only ? flat[only.from + only.text.length + 1] : undefined;
		const between = (before === undefined || before === " " || before === "\n" || before === "\t") && (after === undefined || after === " " || after === "\n" || after === "\t");
		t.form = "[";
		close.form = "]" + writeTail(href, title);
		if (plain !== null && title === null && !mode) {
			const isAddress = (plain === href && URI.test(href)) || ("mailto:" + plain === href && EMAIL.test(plain));
			// left bare as it was written; or, new, an address that reads as a link standing bare between spaces
			const bare = (tail === "" && bareHref(plain) === href) || (tail === null && plain === href && bareSafe(plain) && between);
			if (bare && !opts.cell) {
				t.skip = close.skip = true;
				only!.bare = true;
				continue;
			}
			if (isAddress && (tail === null || tail === "<")) {
				t.form = "<";
				close.form = ">";
				only!.bare = true;
				continue;
			}
		}
		if (!tail) continue;
		const ref = t.mark.attrs.ref;
		if (tail[0] === "(") {
			const read = parseTail(tail);
			if (read && read.href === href && (read.title ?? null) === title) close.form = "]" + tail;
		} else if (tail[0] === "<") {
			// written as an HTML tag
			const read = readAnchor(tail);
			if (read && read.href === href && (read.title ?? null) === title) {
				t.form = tail;
				close.form = "</a>";
			}
		} else if (typeof ref === "string" && (tail === "]" || tail[0] === "[")) {
			// by reference: "[words][label]", "[label][]" or "[label]"; the last two hold while the words are the label
			close.form = tail === "]" ? "]" : "]" + tail;
			close.ref = tail === "]" || tail === "[]" ? ref : undefined;
			close.plain = "]" + writeTail(href, title);
		}
	}

	// ── a "_" cannot open or close inside a word: there the style is written with "*" ──
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if ((t.k !== "open" && t.k !== "close") || !t.form.startsWith("_")) continue;
		// the letters outside the run of marks this one stands in
		let a = i;
		while (a > 0 && (tokens[a - 1].k === "open" || tokens[a - 1].k === "close")) a--;
		let b = i;
		while (b + 1 < tokens.length && (tokens[b + 1].k === "open" || tokens[b + 1].k === "close")) b++;
		const prev = a > 0 ? lastChar(tokens[a - 1]) : undefined;
		const next = b + 1 < tokens.length ? firstChar(tokens[b + 1]) : undefined;
		if (t.k === "open" ? isAlnum(prev) : isAlnum(next)) {
			// its partner changes with it
			const partner = tokens.find((u, k) => (t.k === "open" ? k > i : k < i) && (u.k === "open" || u.k === "close") && u.k !== t.k && sameMark(u.mark, t.mark) && u.form === t.form);
			const star = t.form.replace(/_/g, "*");
			if (partner && (partner.k === "open" || partner.k === "close")) partner.form = star;
			t.form = star;
		}
	}

	// ── written out ──
	let out = "";
	const chars: string[] = [];
	const around: Around = { flat, opts, tildes, inLink: false };
	const linkFrom: number[] = [];
	for (const t of tokens) {
		if (t.k === "open") {
			if (!t.skip) out += t.form;
			if (t.mark.type === "link") linkFrom.push(out.length);
			continue;
		}
		if (t.k === "close") {
			const from = t.mark.type === "link" ? linkFrom.pop()! : 0;
			// a link whose label is its words: once the words are others, it is written with its address
			if (t.ref !== undefined && labelOf(out.slice(from)) !== t.ref) out += t.plain;
			else if (!t.skip) out += t.form;
			continue;
		}
		if (t.k === "node") {
			out += writeNode(t.item, opts);
			continue;
		}
		const code = t.item.marks.find((m) => m.type === "code");
		if (code) {
			const src = mode ? null : (code.attrs.src as string | null);
			out += src && codeValue(src) === t.text ? src : writeCode(t.text, !!opts.cell);
			continue;
		}
		if (t.bare) {
			out += t.text;
			for (const ch of t.text.split("")) chars.push(ch);
			continue;
		}
		const written = mode || t.moved ? undefined : t.item.marks.find((m) => m.type === "written");
		if (written && typeof written.attrs.src === "string" && t.text === t.item.text && decodeText(written.attrs.src) === t.text) {
			out += written.attrs.src;
			continue;
		}
		around.inLink = t.inLink;
		for (let i = 0; i < t.text.length; i++) {
			// a character and not half of one
			const unit = t.text.charCodeAt(i);
			if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < t.text.length) {
				out += t.text.slice(i, i + 2);
				chars.push(t.text.slice(i, i + 2), "");
				i++;
				continue;
			}
			const piece = escapeAt(around, t.from + i);
			out += piece;
			chars.push(piece);
		}
	}
	return { out, chars };
}

const lastChar = (t: Token): string | undefined => (t.k === "text" ? t.text[t.text.length - 1] : t.k === "node" ? OBJECT : undefined);
const firstChar = (t: Token): string | undefined => (t.k === "text" ? t.text[0] : t.k === "node" ? OBJECT : undefined);

function writeNode(item: Item & { k: "node" }, opts: InlineOptions): string {
	const a = item.attrs;
	switch (item.type) {
		case "softBreak":
			return opts.cell || opts.heading ? " " : "\n";
		case "hardBreak": {
			const src = typeof a.src === "string" && /^(?: {2,}\n|\\\n|<br\s*\/?>)$/i.test(a.src) ? a.src : "\\\n";
			return (opts.cell || opts.heading) && src.endsWith("\n") ? "<br>" : src;
		}
		case "image": {
			const usual = writePicture(a);
			if (typeof a.raw === "string" && !opts.mode && pictureMemo.get(a.raw) === pictureKey(a)) return opts.cell ? a.raw.replace(/(?<!\\)\|/g, "\\|") : a.raw;
			return opts.cell ? usual.replace(/(?<!\\)\|/g, "\\|") : usual;
		}
		case "footnoteRef":
			return `[^${a.label}]`;
		case "rawInline":
			return item.text;
	}
	return "";
}

// ── what a block's words mean, whatever letters they were written with ───────

/**
 * A block's words as one string that says what they are and no more: each letter with the styles
 * on it, each link with its address, each node with what it holds. Two blocks with the same string
 * read the same to a person, however their Markdown was written. Styles on spaces do not count.
 */
export function meaning(items: readonly Item[]): string {
	let out = "";
	for (const item of items) {
		const marks = item.marks
			.filter((m) => m.type !== "written")
			.map((m) => (m.type === "link" ? `link(${m.attrs.href}|${m.attrs.title ?? ""})` : m.type))
			.sort()
			.join(",");
		if (item.k === "text") {
			for (const ch of item.text) out += /\s/.test(ch) ? ch : `${ch}{${marks}}`;
		} else if (item.type === "softBreak") out += "\n";
		else if (item.type === "hardBreak") out += "\\n";
		else if (item.type === "image") out += `<img ${pictureKey(item.attrs)}{${marks}}>`;
		else if (item.type === "footnoteRef") out += `<fn ${item.attrs.label}>`;
		else out += `<raw ${item.text}>`;
	}
	// spaces around a line end are not content
	return out.replace(/[ \t]*\n[ \t]*/g, "\n");
}
