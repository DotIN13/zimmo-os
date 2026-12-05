// The note as Markdown: how its text is read into blocks and styled runs, and written back.
//
// A note is a Markdown file, and the editor shows it as rich text. This module is the whole of that
// translation and needs no page: Node runs it in the tests, the window's page runs it to draw.
//
// The flavour is the one notes are written in, by hand and by agents: every line is a block of its
// own (a paragraph, a heading, a list item, a quote line, a divider), and a few things span lines
// (a fenced code block, a table, an HTML block, front matter, a math block). A block keeps the exact
// text it was read from, so what nobody edits is never rewritten, and what the editor cannot show
// richly (HTML, footnotes, reference links) stays in the text as it was.
//
//   parseBlocks(text)   the blocks; text === blocks.map((b) => b.src).join("\n"), always
//   parseInline(body)   one line's styled runs: [{ s, m, href }, { img, alt }, { br }]
//   writeInline(runs)   the Markdown for runs, checked by reading it back
//   composeLine(…)      a line from its prefix and runs, escaped so it stays the block it is

// ── styles of a run ──────────────────────────────────────────────────────────

export const B = 1; // bold
export const I = 2; // italic
export const S = 4; // strikethrough
export const U = 8; // underline: Markdown has none, so it is written <u>…</u>
export const H = 16; // highlight: ==…==
export const C = 32; // inline code
export const MARKS = [B, I, S, U, H];
// how a style was written, kept so a line that is edited keeps its author's hand
export const F_I = 1; // italic with _
export const F_B = 2; // bold with __

const PUNCT = /[!-/:-@[-`{-~]/;
const UNI_PUNCT = /[\p{P}\p{S}]/u;
const isWs = (ch) => ch === undefined || ch === "" || /\s/.test(ch);
const isPunct = (ch) => ch !== undefined && ch !== "" && UNI_PUNCT.test(ch);
const unescape = (s) => s.replace(/\\([!-/:-@[-`{-~])/g, "$1");

// ── lines ────────────────────────────────────────────────────────────────────

const RE_HEAD = /^( {0,3})(#{1,6})[ \t]+/;
const RE_HR = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const RE_QUOTE = /^ {0,3}>(?:[ \t]?>)*(?:[ \t]|$)/;
const RE_LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)/;
const RE_TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const RE_FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const RE_HTML_RAW = /^ {0,3}<(?:pre|script|style|textarea)(?:\s|>|$)/i;
const RE_HTML_BLOCK =
	/^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i;
const RE_HTML_TAG = /^ {0,3}<\/?[A-Za-z][\w-]*(?:\s+[^<>]*)?\/?>\s*$/;
const RE_TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** Columns of leading white space; a tab reaches the next multiple of four. */
function indentOf(s) {
	let col = 0;
	for (let i = 0; i < s.length; i++) {
		if (s[i] === " ") col++;
		else if (s[i] === "\t") col += 4 - (col % 4);
		else break;
	}
	return col;
}

/** How an HTML block that starts on this line ends: a closing mark on some line, or the next blank line. */
function htmlStart(line) {
	if (RE_HTML_RAW.test(line)) return /<\/(?:pre|script|style|textarea)>/i;
	const t = line.replace(/^ {0,3}/, "");
	if (t.startsWith("<!--")) return /-->/;
	if (t.startsWith("<?")) return /\?>/;
	if (t.startsWith("<![CDATA[")) return /\]\]>/;
	if (/^<![A-Za-z]/.test(t)) return />/;
	if (RE_HTML_BLOCK.test(line) || RE_HTML_TAG.test(line)) return "blank";
	return null;
}

/**
 * What one line is by itself, with the markup it starts with (`pre`) and the text after it (`body`).
 * `type`: p, h, li, quote, hr, or the first line of something longer: fence, html, math.
 */
export function lineInfo(line) {
	let k = 0;
	while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
	const ch = line[k];
	if (ch === undefined) return { type: "p", pre: "", body: line };
	if (ch === "#") {
		const m = RE_HEAD.exec(line);
		if (m) return { type: "h", pre: m[0], body: line.slice(m[0].length), level: m[2].length };
	} else if (ch === ">") {
		const m = RE_QUOTE.exec(line);
		if (m) return { type: "quote", pre: m[0], body: line.slice(m[0].length), depth: m[0].split(">").length - 1, lone: !/\s$/.test(m[0]) };
	} else if (ch === "`" || ch === "~") {
		const m = RE_FENCE.exec(line);
		if (m && !(m[2][0] === "`" && m[3].includes("`"))) return { type: "fence", pre: "", body: line, lead: m[1], fence: m[2], info: m[3].trim() };
	} else if (ch === "<") {
		if (htmlStart(line)) return { type: "html", pre: "", body: line };
	} else if (ch === "$") {
		if (line.trim() === "$$") return { type: "math", pre: "", body: line };
	}
	if (ch === "-" || ch === "*" || ch === "_") {
		if (RE_HR.test(line)) return { type: "hr", pre: line, body: "" };
	}
	if (ch === "-" || ch === "*" || ch === "+" || (ch >= "0" && ch <= "9")) {
		const m = RE_LIST.exec(line);
		if (m) {
			const rest = line.slice(m[0].length);
			const task = RE_TASK.exec(rest);
			const ordered = m[2].length > 1;
			const pre = m[0] + (task ? task[0] : "");
			return {
				type: "li",
				pre,
				body: line.slice(pre.length),
				kind: task ? "todo" : ordered ? "ol" : "ul",
				done: task ? task[1] !== " " : false,
				marker: m[2],
				lead: m[1],
				col: indentOf(m[1]),
				// where the item's own text starts: what a nested line must be indented to
				content: indentOf(m[1]) + m[2].length + 1,
			};
		}
	}
	return { type: "p", pre: "", body: line };
}

const cellCount = (line) => splitRow(line).length;

/** A table row's cells, as their Markdown. `\|` is a bar inside a cell. */
export function splitRow(line) {
	let s = line.trim();
	if (s.startsWith("|")) s = s.slice(1);
	if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
	const cells = [];
	let cell = "";
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\" && s[i + 1] === "|") {
			cell += "|";
			i++;
		} else if (s[i] === "|") {
			cells.push(cell.trim());
			cell = "";
		} else cell += s[i];
	}
	cells.push(cell.trim());
	return cells;
}

// ── blocks ───────────────────────────────────────────────────────────────────

/**
 * The note as blocks, one per line but for what spans lines. Each has `type`, `src` (its exact
 * text), `line` (its first line, from 0) and `n` (how many lines):
 *   p      { pre, body, depth, title }       a paragraph; `title` on the note's first line
 *   h      { pre, body, level }
 *   li     { pre, body, kind: ul|ol|todo, done, marker, lead, depth }
 *   quote  { pre, body, depth }
 *   hr
 *   code   { open, code, close, lang, lead }   `close` is null when the fence was never closed
 *   table  (read with tableOf)
 *   raw    { kind: html|front|math }           shown as its text, never restyled
 */
export function parseBlocks(text) {
	const lines = text.split("\n");
	const n = lines.length;
	const out = [];
	const stack = []; // the list items a line may be nested in: their content columns
	let i = 0;
	const span = (b, j) => {
		b.src = j - i === 1 ? lines[i] : lines.slice(i, j).join("\n");
		b.line = i;
		b.n = j - i;
		// a block inside a list item is drawn at the item's depth
		const col = indentOf(lines[i]);
		while (stack.length && col < stack[stack.length - 1]) stack.pop();
		b.depth = stack.length;
		out.push(b);
		i = j;
	};
	while (i < n) {
		const raw = lines[i];
		const cr = raw.charCodeAt(raw.length - 1) === 13;
		const line = cr ? raw.slice(0, -1) : raw;
		const info = lineInfo(line);
		const type = info.type;

		// front matter: only at the very top, and only when it is closed
		if (i === 0 && /^---[ \t]*$/.test(line)) {
			let j = 1;
			while (j < n && !/^(?:---|\.\.\.)[ \t]*\r?$/.test(lines[j])) j++;
			if (j < n) {
				span({ type: "raw", kind: "front" }, j + 1);
				continue;
			}
		}
		if (type === "fence") {
			const close = new RegExp(`^[ \\t]*${info.fence[0] === "`" ? "`" : "~"}{${info.fence.length},}[ \\t]*\\r?$`);
			let j = i + 1;
			while (j < n && !close.test(lines[j])) j++;
			const closed = j < n;
			const inner = lines.slice(i + 1, j);
			span({ type: "code", open: raw, close: closed ? lines[j] : null, code: inner.join("\n"), lang: info.info.split(/\s+/)[0] ?? "", lead: info.lead, fence: info.fence }, closed ? j + 1 : j);
			continue;
		}
		if (type === "math") {
			let j = i + 1;
			while (j < n && lines[j].trim() !== "$$") j++;
			if (j < n) {
				span({ type: "raw", kind: "math" }, j + 1);
				continue;
			}
		}
		if (type === "html") {
			const end = htmlStart(line);
			let j = i;
			if (end === "blank") {
				j = i + 1;
				while (j < n && lines[j].trim() !== "") j++;
			} else {
				while (j < n && !end.test(lines[j])) j++;
				j = Math.min(n, j + 1);
			}
			span({ type: "raw", kind: "html" }, j);
			continue;
		}
		// a table: a row of cells, then a rule with as many cells
		if ((type === "p" || type === "math") && i + 1 < n && line.includes("|") && lines[i + 1].includes("|") && RE_TABLE_RULE.test(lines[i + 1].replace(/\r$/, "")) && cellCount(line) === cellCount(lines[i + 1].replace(/\r$/, ""))) {
			let j = i + 2;
			while (j < n && lines[j].includes("|") && lines[j].trim() !== "" && lineInfo(lines[j].replace(/\r$/, "")).type === "p") j++;
			span({ type: "table" }, j);
			continue;
		}

		const b = { type: type === "math" ? "p" : type, src: raw, line: i, n: 1, pre: info.pre, body: info.body, eol: cr ? "\r" : "", depth: 0 };
		if (type === "h") {
			b.level = info.level;
			stack.length = 0;
		} else if (type === "hr") {
			stack.length = 0;
		} else if (type === "quote") {
			// a bare ">" is an empty line of the quote it sits in, and plain text anywhere else
			const prev = out[out.length - 1];
			const next = i + 1 < n ? lineInfo(lines[i + 1].replace(/\r$/, "")) : null;
			if (info.lone && info.body === "" && prev?.type !== "quote" && next?.type !== "quote") {
				b.type = "p";
				b.pre = "";
				b.body = line;
			} else b.depth = info.depth;
			stack.length = 0;
		} else if (type === "li") {
			while (stack.length && info.col < stack[stack.length - 1]) stack.pop();
			b.depth = stack.length;
			stack.push(info.content);
			b.kind = info.kind;
			b.done = info.done;
			b.marker = info.marker;
			b.lead = info.lead;
		} else {
			// a paragraph: an indented one under a list item belongs to that item; a blank line ends nothing
			b.type = "p";
			if (line.trim() !== "") {
				const col = indentOf(line);
				while (stack.length && col < stack[stack.length - 1]) stack.pop();
				b.depth = stack.length;
				if (b.depth) {
					b.pre = /^[ \t]*/.exec(line)[0];
					b.body = line.slice(b.pre.length);
				}
			}
		}
		out.push(b);
		i++;
	}
	// the first line of a note is its title, unless it is a heading (or anything but plain text)
	const first = out[0].type === "raw" && out[0].kind === "front" ? out[1] : out[0];
	if (first?.type === "p" && !first.depth) first.title = true;
	return out;
}

/** Whether two blocks are drawn alike: the same text read the same way. */
export const sameBlock = (a, b) => a.type === b.type && a.src === b.src && a.depth === b.depth && !a.title === !b.title;

export const joinBlocks = (blocks) => blocks.map((b) => b.src).join("\n");

// ── a line's styled runs ─────────────────────────────────────────────────────

const TAGS = { u: U, mark: H, b: B, strong: B, i: I, em: I, s: S, del: S, strike: S, code: C };
const RE_TAG = /^<(u|mark|b|strong|i|em|s|del|strike|code)>/i;
const RE_BR = /^<br\s*\/?>/i;
const RE_AUTO = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;
const RE_MAIL = /^<([\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)+)>/;
const RE_BARE = /^(?:https?:\/\/|www\.)[^\s<]+/i;

/** An address written bare in the text, from `i`: how long it is, or 0. Trailing punctuation is not part of it. */
function bareUrl(src, i, to) {
	const m = RE_BARE.exec(src.slice(i, to));
	if (!m) return 0;
	let url = m[0];
	for (;;) {
		const last = url[url.length - 1];
		if (/[?!.,:;*_~'"]/.test(last)) url = url.slice(0, -1);
		else if (last === ")" && url.split(")").length > url.split("(").length) url = url.slice(0, -1);
		else break;
	}
	const rest = url.replace(/^https?:\/\/|^www\./i, "");
	if (!/^[A-Za-z0-9]/.test(rest) || (/^www\./i.test(url) && !rest.includes("."))) return 0;
	return url.length;
}

/** The link or picture whose "[" is at `i`: { close, href, title, end }, or null. */
function bracket(src, i, to) {
	let depth = 0;
	let j = i;
	for (; j < to; j++) {
		const ch = src[j];
		if (ch === "\\") j++;
		else if (ch === "`") {
			// a code span hides its brackets
			let n = 1;
			while (src[j + n] === "`") n++;
			const close = src.indexOf("`".repeat(n), j + n);
			j = close > 0 && close < to && src[close + n] !== "`" ? close + n - 1 : j + n - 1;
		} else if (ch === "[") depth++;
		else if (ch === "]" && --depth === 0) break;
	}
	if (j >= to || src[j + 1] !== "(") return null;
	let k = j + 2;
	while (k < to && (src[k] === " " || src[k] === "\t")) k++;
	let href = "";
	if (src[k] === "<") {
		const end = src.indexOf(">", k);
		if (end < 0 || end >= to) return null;
		href = src.slice(k + 1, end);
		k = end + 1;
	} else {
		let open = 0;
		const start = k;
		for (; k < to; k++) {
			const ch = src[k];
			if (ch === "\\" && k + 1 < to) k++;
			else if (ch === " " || ch === "\t") break;
			else if (ch === "(") open++;
			else if (ch === ")") {
				if (!open) break;
				open--;
			}
		}
		href = src.slice(start, k);
	}
	let title;
	let t = k;
	while (t < to && (src[t] === " " || src[t] === "\t")) t++;
	if (t > k && (src[t] === '"' || src[t] === "'" || src[t] === "(")) {
		const endCh = src[t] === "(" ? ")" : src[t];
		let e = t + 1;
		while (e < to && src[e] !== endCh) e += src[e] === "\\" ? 2 : 1;
		if (e >= to) return null;
		title = unescape(src.slice(t + 1, e));
		k = e + 1;
		while (k < to && (src[k] === " " || src[k] === "\t")) k++;
	} else k = t;
	if (src[k] !== ")") return null;
	return { close: j, href: unescape(href), title, end: k + 1 };
}

/**
 * Reads [from, to) of a line into nodes: text, code, style spans, links, pictures, breaks.
 * `active` collects the places of characters that were read as markup, for the writer's escaping.
 */
function scan(src, from, to, links, active) {
	const nodes = [];
	let i = from;
	let t0 = from;
	const flush = (end) => {
		if (end > t0) nodes.push({ k: "t", s: src.slice(t0, end), at: t0 });
	};
	while (i < to) {
		const ch = src[i];
		if (ch === "\\") {
			if (i + 1 < to && PUNCT.test(src[i + 1])) {
				flush(i);
				active?.push(i);
				nodes.push({ k: "t", s: src[i + 1], at: i + 1 });
				i += 2;
				t0 = i;
			} else i++;
		} else if (ch === "`") {
			let n = 1;
			while (i + n < to && src[i + n] === "`") n++;
			// the closing run is one of exactly the same length
			let close = -1;
			for (let k = i + n; k < to; k++) {
				if (src[k] !== "`") continue;
				let len = 1;
				while (k + len < to && src[k + len] === "`") len++;
				if (len === n) {
					close = k;
					break;
				}
				k += len - 1;
			}
			if (close < 0) {
				i += n;
				continue;
			}
			flush(i);
			let s = src.slice(i + n, close);
			let at = i + n;
			if (s.length >= 2 && s[0] === " " && s[s.length - 1] === " " && s.trim() !== "") {
				s = s.slice(1, -1);
				at++;
			}
			if (active) for (let k = 0; k < n; k++) active.push(i + k);
			nodes.push({ k: "c", s, at });
			i = close + n;
			t0 = i;
		} else if (ch === "<") {
			const rest = src.slice(i, to);
			let m;
			if ((m = RE_AUTO.exec(rest)) || (m = RE_MAIL.exec(rest))) {
				flush(i);
				active?.push(i);
				nodes.push({ k: "a", href: m[1].includes(":") ? m[1] : "mailto:" + m[1], auto: "<", kids: [{ k: "t", s: m[1], at: i + 1 }] });
				i += m[0].length;
				t0 = i;
			} else if ((m = RE_BR.exec(rest))) {
				flush(i);
				active?.push(i);
				nodes.push({ k: "b", at: i, len: m[0].length });
				i += m[0].length;
				t0 = i;
			} else if ((m = RE_TAG.exec(rest))) {
				// a style written as a tag: it must close on this line
				const tag = m[1].toLowerCase();
				const re = new RegExp(`<(/?)${tag}>`, "gi");
				re.lastIndex = m[0].length;
				let open = 1;
				let end = -1;
				let hit;
				while ((hit = re.exec(rest))) {
					// a tag behind a backslash is text
					let slashes = 0;
					while (rest[hit.index - 1 - slashes] === "\\") slashes++;
					if (slashes % 2) continue;
					open += hit[1] ? -1 : 1;
					if (!open) {
						end = hit.index;
						break;
					}
				}
				if (end < 0) {
					i++;
					continue;
				}
				flush(i);
				active?.push(i, i + end);
				const inner = [i + m[0].length, i + end];
				const kids = tag === "code" ? (inner[1] > inner[0] ? [{ k: "c", s: src.slice(inner[0], inner[1]), at: inner[0] }] : []) : scan(src, inner[0], inner[1], links, active);
				nodes.push(tag === "code" ? kids[0] ?? { k: "t", s: "", at: i } : { k: "m", bit: TAGS[tag], fl: 0, kids });
				i += end + tag.length + 3;
				t0 = i;
			} else i++;
		} else if (ch === "[" || (ch === "!" && src[i + 1] === "[")) {
			const picture = ch === "!";
			const open = picture ? i + 1 : i;
			const found = picture || links ? bracket(src, open, to) : null;
			if (!found || (!picture && found.close === open + 1)) {
				i++;
				continue;
			}
			flush(i);
			active?.push(open, found.close);
			if (picture) nodes.push({ k: "i", src: found.href, alt: unescape(src.slice(open + 1, found.close)), title: found.title, at: i, len: found.end - i });
			else nodes.push({ k: "a", href: found.href, title: found.title, kids: scan(src, open + 1, found.close, false, active) });
			i = found.end;
			t0 = i;
		} else if (ch === "*" || ch === "_" || ch === "~" || ch === "=") {
			let n = 1;
			while (i + n < to && src[i + n] === ch) n++;
			if ((ch === "~" || ch === "=") && n !== 2) {
				i += n;
				continue;
			}
			const before = src[i - 1];
			const after = src[i + n];
			const left = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before));
			const right = !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after));
			flush(i);
			nodes.push({ k: "d", ch, n, orig: n, at: i, open: ch === "_" ? left && (!right || isPunct(before)) : left, close: ch === "_" ? right && (!left || isPunct(after)) : right });
			i += n;
			t0 = i;
		} else if (links && (ch === "h" || ch === "w" || ch === "H" || ch === "W") && (i === from || !/[\p{L}\p{N}/]/u.test(src[i - 1]))) {
			const len = bareUrl(src, i, to);
			if (!len) {
				i++;
				continue;
			}
			flush(i);
			const url = src.slice(i, i + len);
			// what stops it being read as an address is an escape after its first word
			active?.push(/^www\./i.test(url) ? i + 3 : i + url.indexOf(":"));
			nodes.push({ k: "a", href: /^www\./i.test(url) ? "http://" + url : url, auto: "b", kids: [{ k: "t", s: url, at: i }] });
			i += len;
			t0 = i;
		} else i++;
	}
	flush(to);
	emphasis(nodes, active);
	return nodes;
}

/** Pairs the runs of *, _, ~~ and == into style spans, the way CommonMark pairs emphasis. */
function emphasis(nodes, active) {
	let ci = 0;
	while (ci < nodes.length) {
		const closer = nodes[ci];
		if (closer.k !== "d" || !closer.close || !closer.n) {
			ci++;
			continue;
		}
		let oi = ci - 1;
		for (; oi >= 0; oi--) {
			const o = nodes[oi];
			if (o.k !== "d" || o.ch !== closer.ch || !o.open || !o.n) continue;
			const stars = closer.ch === "*" || closer.ch === "_";
			if (stars && (o.close || closer.open) && (o.orig + closer.orig) % 3 === 0 && !(o.orig % 3 === 0 && closer.orig % 3 === 0)) continue;
			break;
		}
		if (oi < 0) {
			ci++;
			continue;
		}
		const o = nodes[oi];
		const use = o.n >= 2 && closer.n >= 2 ? 2 : 1;
		if (active) {
			for (let k = 0; k < use; k++) active.push(o.at + o.n - 1 - k, closer.at + k);
		}
		o.n -= use;
		closer.n -= use;
		closer.at += use;
		const kids = nodes.splice(oi + 1, ci - oi - 1);
		const us = closer.ch === "_";
		const bit = closer.ch === "~" ? S : closer.ch === "=" ? H : use === 2 ? B : I;
		nodes.splice(oi + 1, 0, { k: "m", bit, fl: us ? (use === 2 ? F_B : F_I) : 0, kids });
		ci = oi + 2;
		if (!o.n) {
			nodes.splice(oi, 1);
			ci--;
		}
		if (!closer.n) nodes.splice(ci, 1);
	}
}

function flatten(nodes, m, fl, link, out) {
	for (const nd of nodes) {
		if (nd.k === "t" || nd.k === "c" || nd.k === "d") {
			const s = nd.k === "d" ? nd.ch.repeat(nd.n) : nd.s;
			if (!s) continue;
			const run = { s, m: nd.k === "c" ? m | C : m, at: nd.at };
			if (fl) run.fl = fl;
			if (link) {
				run.href = link.href;
				if (link.title !== undefined) run.title = link.title;
				if (link.auto) run.auto = link.auto;
			}
			out.push(run);
		} else if (nd.k === "m") flatten(nd.kids, m | nd.bit, fl | nd.fl, link, out);
		else if (nd.k === "a") flatten(nd.kids, m, fl, nd, out);
		else if (nd.k === "i") {
			const run = { img: nd.src, alt: nd.alt, m, at: nd.at, len: nd.len };
			if (nd.title !== undefined) run.ptitle = nd.title;
			if (link) run.href = link.href;
			out.push(run);
		} else if (nd.k === "b") out.push({ br: true, m, at: nd.at, len: nd.len });
	}
}

/**
 * One line of Markdown as runs, in order:
 *   { s, m, href?, title?, auto?, fl?, at }   text with its styles (a mask of B, I, S, U, H, C)
 *   { img, alt, ptitle?, href?, at, len }     a picture
 *   { br, at, len }                           a line break inside the block (<br>)
 * `at` is where the run starts in the line. Anything not understood stays as text.
 */
export function parseInline(src, active) {
	const out = [];
	flatten(scan(src, 0, src.length, true, active), 0, 0, null, out);
	return out;
}

// ── runs: small tools ────────────────────────────────────────────────────────

export const isAtom = (r) => r.s === undefined;
export const runLen = (r) => (r.s === undefined ? 1 : r.s.length);
export const runsLen = (runs) => runs.reduce((n, r) => n + runLen(r), 0);
/** The text of runs; a picture or a break is one character that no search matches. */
export const runsText = (runs) => runs.map((r) => (r.s === undefined ? (r.br ? "\n" : "￼") : r.s)).join("");

const alike = (a, b, loose) => a.s !== undefined && b.s !== undefined && a.m === b.m && a.href === b.href && a.title === b.title && (loose || ((a.fl ?? 0) === (b.fl ?? 0) && a.auto === b.auto));

/** The same runs with empty ones dropped and neighbours of one style joined. */
export function tidy(runs, loose = false) {
	const out = [];
	for (const r of runs) {
		if (r.s === "") continue;
		const last = out[out.length - 1];
		if (last && alike(last, r, loose)) last.s += r.s;
		else out.push({ ...r });
	}
	return out;
}

/** Runs [a, b) by their characters. */
export function sliceRuns(runs, a, b = Infinity) {
	const out = [];
	let at = 0;
	for (const r of runs) {
		const len = runLen(r);
		const from = Math.max(a, at);
		const to = Math.min(b, at + len);
		if (from < to) out.push(r.s === undefined ? { ...r } : { ...r, s: r.s.slice(from - at, to - at) });
		at += len;
		if (at >= b) break;
	}
	return out;
}

/** The styles and link of the character before `o` (the first one's at the start). */
export function styleAt(runs, o) {
	let at = 0;
	let last = null;
	for (const r of runs) {
		const len = runLen(r);
		if (r.s !== undefined) last = r;
		if (o <= at + len && (o > at || at === 0) && r.s !== undefined) return { m: r.m, href: r.href, title: r.title, fl: r.fl };
		at += len;
	}
	return last && o >= at ? { m: last.m, href: last.href, title: last.title, fl: last.fl } : { m: 0 };
}

/** Whether every character of [a, b) has the style. */
export function hasMark(runs, a, b, bit) {
	let any = false;
	for (const r of sliceRuns(runs, a, b)) {
		if (r.s === undefined) continue;
		if (!(r.m & bit)) return false;
		any = true;
	}
	return any;
}

/** Runs with the style set or cleared over [a, b). */
export function setMark(runs, a, b, bit, on) {
	const mid = sliceRuns(runs, a, b).map((r) => ({ ...r, m: on ? r.m | bit : r.m & ~bit }));
	return tidy([...sliceRuns(runs, 0, a), ...mid, ...sliceRuns(runs, b)]);
}

/** Runs with [a, b) made a link to `href`, or plain text again when `href` is empty. */
export function setLink(runs, a, b, href) {
	const mid = sliceRuns(runs, a, b).map((r) => {
		const { href: _h, title: _t, auto: _a, ...rest } = r;
		return href ? { ...rest, href } : rest;
	});
	return tidy([...sliceRuns(runs, 0, a), ...mid, ...sliceRuns(runs, b)]);
}

/** Runs with [a, b) replaced by other runs. */
export const spliceRuns = (runs, a, b, put = []) => tidy([...sliceRuns(runs, 0, a), ...put, ...sliceRuns(runs, b)]);

/** The link that the place `o` is in or at the edge of: { a, b, href, title, auto }, or null. */
export function linkAround(runs, o) {
	let at = 0;
	let span = null;
	for (const r of runs) {
		const len = runLen(r);
		if (r.href !== undefined) {
			if (span && span.href === r.href && span.b === at) span.b = at + len;
			else {
				if (span && o >= span.a && o <= span.b) return span;
				span = { a: at, b: at + len, href: r.href, title: r.title, auto: r.auto };
			}
		}
		at += len;
	}
	return span && o >= span.a && o <= span.b ? span : null;
}

/** Where in a line's Markdown the place `o` of its shown text is. `runs` are as parseInline gave them. */
export function srcOfContent(runs, o) {
	if (o <= 0) return 0;
	let c = 0;
	for (const r of runs) {
		const len = runLen(r);
		if (o <= c + len) return r.s === undefined ? r.at + r.len : r.at + (o - c);
		c += len;
	}
	const last = runs[runs.length - 1];
	return last ? last.at + (last.s === undefined ? last.len : last.s.length) : 0;
}

/** The place in a line's shown text for the place `k` of its Markdown. */
export function contentOfSrc(runs, k) {
	let c = 0;
	for (const r of runs) {
		const len = runLen(r);
		const srcLen = r.s === undefined ? r.len : len;
		if (k <= r.at) return c;
		if (k < r.at + srcLen) return c + (r.s === undefined ? 1 : k - r.at);
		c += len;
	}
	return c;
}

// ── writing runs as Markdown ─────────────────────────────────────────────────

/**
 * Styles cannot begin or end on a space in Markdown ("**bold **" is not bold), so the spaces at the
 * edges of each styled stretch are written outside it.
 */
export function trimMarks(input) {
	let runs = input.map((r) => ({ ...r }));
	const solid = (r) => r.s === undefined || (r.m & C) !== 0;
	for (const bit of MARKS) {
		let i = 0;
		while (i < runs.length) {
			if (!(runs[i].m & bit)) {
				i++;
				continue;
			}
			let j = i;
			while (j + 1 < runs.length && runs[j + 1].m & bit) j++;
			let k = i;
			for (; k <= j; k++) {
				const r = runs[k];
				if (solid(r)) break;
				const lead = r.s.length - r.s.trimStart().length;
				if (lead === r.s.length) {
					r.m &= ~bit;
					continue;
				}
				if (lead) {
					runs.splice(k, 1, { ...r, s: r.s.slice(0, lead), m: r.m & ~bit }, { ...r, s: r.s.slice(lead) });
					j++;
					k++;
				}
				break;
			}
			for (let e = j; e >= k; e--) {
				const r = runs[e];
				if (solid(r)) break;
				const tail = r.s.length - r.s.trimEnd().length;
				if (tail === r.s.length) {
					r.m &= ~bit;
					continue;
				}
				if (tail) {
					runs.splice(e, 1, { ...r, s: r.s.slice(0, r.s.length - tail) }, { ...r, s: r.s.slice(r.s.length - tail), m: r.m & ~bit });
					j++;
				}
				break;
			}
			i = j + 1;
		}
	}
	return runs;
}

/** What runs come to, without where or how they were written: two lines that show alike have the same. */
export function runsKey(runs) {
	return JSON.stringify(tidy(runs, true).map((r) => (r.s !== undefined ? [r.s, r.m, r.href ?? 0, r.title ?? 0] : r.br ? ["\n", r.m] : [0, r.img, r.alt ?? "", r.ptitle ?? 0, r.href ?? 0])));
}

const dest = (href) => {
	let open = 0;
	let balanced = true;
	for (const ch of href) {
		if (ch === "(") open++;
		else if (ch === ")" && --open < 0) balanced = false;
	}
	if (href === "" || /[\s<>]/.test(href) || !balanced || open) return "<" + href.replace(/[\\<>]/g, "\\$&") + ">";
	return href.replace(/\\(?=[!-/:-@[-`{-~])/g, "\\\\");
};
const titled = (title) => (title === undefined ? "" : ` "${title.replace(/[\\"]/g, "\\$&")}"`);

function codeSpan(s) {
	let longest = 0;
	for (const m of s.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
	const fence = "`".repeat(longest + 1);
	const pad = s.startsWith("`") || s.endsWith("`") || (s.startsWith(" ") && s.endsWith(" ") && s.trim() !== "") ? " " : "";
	return fence + pad + s + pad + fence;
}

// how each style opens and closes, by how hard the writer is trying: the author's own marks, then
// the plain ones, then tags, which nothing can misread
function wanted(r, mode) {
	const list = [];
	if (r.href !== undefined) {
		const text = r.s ?? "";
		if (mode === 0 && r.auto && (r.href === text || r.href === "http://" + text || r.href === "mailto:" + text)) list.push({ key: "A" + r.href, open: r.auto === "<" ? "<" : "", close: r.auto === "<" ? ">" : "", raw: true });
		else list.push({ key: "L" + r.href + "\u0000" + (r.title ?? ""), open: "[", close: `](${dest(r.href)}${titled(r.title)})` });
	}
	const fl = mode === 0 ? (r.fl ?? 0) : 0;
	if (r.m & B) list.push(mode === 2 ? { key: "B", open: "<strong>", close: "</strong>" } : fl & F_B ? { key: "B_", open: "__", close: "__" } : { key: "B", open: "**", close: "**" });
	if (r.m & I) list.push(mode === 2 ? { key: "I", open: "<em>", close: "</em>" } : fl & F_I ? { key: "I_", open: "_", close: "_" } : { key: "I", open: "*", close: "*" });
	if (r.m & S) list.push(mode === 2 ? { key: "S", open: "<s>", close: "</s>" } : { key: "S", open: "~~", close: "~~" });
	if (r.m & U) list.push({ key: "U", open: "<u>", close: "</u>" });
	if (r.m & H) list.push(mode === 2 ? { key: "H", open: "<mark>", close: "</mark>" } : { key: "H", open: "==", close: "==" });
	return list;
}

function emit(runs, mode, esc) {
	let out = "";
	const map = []; // for each character written: which character of which run it is, or -1 for markup
	const stack = [];
	const put = (s) => {
		out += s;
		for (let i = 0; i < s.length; i++) map.push(-1);
	};
	runs.forEach((r, ri) => {
		const want = wanted(r, mode);
		let keep = 0;
		while (keep < stack.length && keep < want.length && stack[keep].key === want[keep].key) keep++;
		while (stack.length > keep) put(stack.pop().close);
		for (let k = keep; k < want.length; k++) {
			// "!" before a link would make it a picture
			if (want[k].open === "[" && out.endsWith("!") && map[map.length - 1] >= 0 && !esc.has(map[map.length - 1])) {
				out = out.slice(0, -1) + "\\!";
				map.splice(map.length - 1, 0, -1);
			}
			put(want[k].open);
			stack.push(want[k]);
		}
		if (r.br) put("<br>");
		else if (r.img !== undefined) put(`![${(r.alt ?? "").replace(/[\\[\]]/g, "\\$&")}](${dest(r.img)}${titled(r.ptitle)})`);
		else if (r.m & C) put(codeSpan(r.s));
		else if (stack.some((x) => x.raw)) put(r.s);
		else {
			// a backtick anywhere, and a bracket inside a link's words, would break what is written around them
			const linked = stack.some((x) => x.open === "[");
			for (let ci = 0; ci < r.s.length; ci++) {
				const id = ri * 65536 + ci;
				const ch = r.s[ci];
				if (esc.has(id) || ch === "`" || (linked && (ch === "[" || ch === "]"))) put("\\");
				out += r.s[ci];
				map.push(id);
			}
		}
	});
	while (stack.length) put(stack.pop().close);
	return { out, map };
}

/**
 * Runs as one line of Markdown. Text is written as it is and escaped only where it would otherwise
 * be read as markup; the result is read back, and when it does not come to the same runs the styles
 * are written again more plainly, in the end as tags.
 */
export function writeInline(input) {
	const runs = tidy(trimMarks(input));
	if (!runs.length) return "";
	const want = runsKey(runs);
	let out = "";
	for (let mode = 0; mode < 3; mode++) {
		const esc = new Set();
		for (let round = 0; round < 8; round++) {
			const made = emit(runs, mode, esc);
			out = made.out;
			const active = [];
			if (runsKey(parseInline(out, active)) === want) return out;
			let more = false;
			for (const at of active) {
				const id = made.map[at];
				if (id >= 0 && !esc.has(id)) {
					esc.add(id);
					more = true;
				}
			}
			if (!more) break;
		}
	}
	return out;
}

// ── writing blocks ───────────────────────────────────────────────────────────

/**
 * A line from its prefix and its text, escaped where the text would otherwise make the line a
 * different block ("# " at the start of a paragraph, "[ ] " at the start of a bullet).
 */
export function composeLine(type, pre, body, eol = "") {
	// ">" alone is an empty line of a quote; with text after it, it needs its space
	if (type === "quote" && body && !/\s$/.test(pre)) pre += " ";
	const fits = (line) => {
		const got = lineInfo(line);
		if (type === "p") return got.type === "p" || (got.type === "quote" && got.lone && got.body === "");
		return got.type === type && got.pre === pre;
	};
	let line = pre + body;
	if (!fits(line)) {
		const k = body.length - body.trimStart().length;
		const digits = /^\d+/.exec(body.slice(k))?.[0].length ?? 0;
		const at = k + digits;
		if (at < body.length && PUNCT.test(body[at])) {
			const tried = pre + body.slice(0, at) + "\\" + body.slice(at);
			if (fits(tried)) line = tried;
		}
	}
	return line + eol;
}

/** A fenced code block's text from its parts. A fence that was never closed is closed. */
export function composeCode(b, code, lang) {
	let open = b.open;
	if (lang !== undefined) {
		const m = RE_FENCE.exec(open.replace(/\r$/, ""));
		open = m[1] + m[2] + lang + (open.endsWith("\r") ? "\r" : "");
	}
	const cr = open.endsWith("\r") ? "\r" : "";
	const body = cr ? code.split("\n").join("\r\n") + cr : code;
	return open + "\n" + body + "\n" + (b.close ?? b.lead + b.fence + cr);
}

/** The prefix of a list item: its indent, its marker and, for a checklist, its box. */
export const listPre = (lead, kind, marker, done) => lead + (kind === "ol" ? (/^\d/.test(marker ?? "") ? marker : "1.") : /^[-*+]$/.test(marker ?? "") ? marker : "-") + " " + (kind === "todo" ? (done ? "[x] " : "[ ] ") : "");

/** The number after a numbered item's: "3." gives "4.". */
export const nextNumber = (marker) => (/^\d/.test(marker ?? "") ? String(parseInt(marker, 10) + 1) + marker.slice(-1) : "1.");

export const STYLES = ["text", "heading1", "heading2", "heading3", "bullet", "numbered", "checklist", "quote"];

/**
 * A one-line block's text in another block style, its words kept: text, heading1 to heading6,
 * bullet, numbered, checklist, quote. `prev` is the block before it, for a numbered item's number.
 */
export function restyle(b, style, prev) {
	const lead = b.type === "li" ? b.lead : b.type === "p" && b.depth ? b.pre : "";
	const marker = b.type === "li" ? b.marker : undefined;
	const eol = b.eol ?? "";
	const heading = /^heading([1-6])$/.exec(style);
	if (style === "text") return composeLine("p", "", b.body, eol);
	if (heading) return composeLine("h", "#".repeat(Number(heading[1])) + " ", b.body, eol);
	if (style === "quote") return composeLine("quote", "> ", b.body, eol);
	if (style === "bullet") return composeLine("li", listPre(lead, "ul", marker), b.body, eol);
	if (style === "checklist") return composeLine("li", listPre(lead, "todo", marker, b.kind === "todo" && b.done), b.body, eol);
	if (style === "numbered") {
		const after = prev?.type === "li" && prev.kind === "ol" && prev.depth === b.depth ? nextNumber(prev.marker) : b.kind === "ol" ? b.marker : "1.";
		return composeLine("li", listPre(lead, "ol", after), b.body, eol);
	}
	throw new Error(`There is no style "${style}". There are: ${STYLES.join(", ")}`);
}

/** The style name of a block, as restyle takes it; null for what has no one-line style. */
export const styleOf = (b) => (b.type === "p" ? "text" : b.type === "h" ? "heading" + b.level : b.type === "quote" ? "quote" : b.type === "li" ? (b.kind === "ul" ? "bullet" : b.kind === "ol" ? "numbered" : "checklist") : null);

// ── tables ───────────────────────────────────────────────────────────────────

/**
 * A table block read into rows: `cells[0]` is the header row, the rest the body; each cell is its
 * Markdown. `lines` are the rows' own text, used again for every row nobody changed.
 */
export function tableOf(b) {
	if (b.table) return b.table;
	const lines = b.src.split("\n");
	const cr = lines[0].endsWith("\r");
	const clean = lines.map((l) => l.replace(/\r$/, ""));
	const cells = [splitRow(clean[0]), ...clean.slice(2).map(splitRow)];
	const cols = cells[0].length;
	const align = splitRow(clean[1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
	b.table = { lines: [clean[0], ...clean.slice(2)], rule: clean[1], cells: cells.map((row) => Array.from({ length: cols }, (_, c) => row[c] ?? "")), align, cols, cr, lead: /^[ \t]*/.exec(clean[0])[0] };
	return b.table;
}

const rowText = (t, cells) => t.lead + "| " + cells.map((c) => c.replace(/\|/g, "\\|")).join(" | ") + " |";
const ruleText = (t) => t.lead + "| " + t.align.map((a) => (a === "center" ? ":-:" : a === "right" ? "--:" : a === "left" ? ":--" : "---")).join(" | ") + " |";

/** A table's text: `lines[r] === null` marks a row to write again from its cells, `rule === null` the rule. */
export function writeTable(t) {
	const rows = t.cells.map((cells, r) => t.lines[r] ?? rowText(t, cells));
	const all = [rows[0], t.rule ?? ruleText(t), ...rows.slice(1)];
	return all.join(t.cr ? "\r\n" : "\n") + (t.cr ? "\r" : "");
}

const copyTable = (t) => ({ ...t, lines: [...t.lines], cells: t.cells.map((r) => [...r]), align: [...t.align] });

/** Each returns a new table; write it with writeTable. Rows count from 0, the header being row 0. */
export const tableEdit = {
	cell(t, r, c, md) {
		const n = copyTable(t);
		n.cells[r][c] = md;
		n.lines[r] = null;
		return n;
	},
	addRow(t, at, cells = []) {
		const n = copyTable(t);
		const r = Math.max(1, Math.min(at ?? n.cells.length, n.cells.length));
		n.cells.splice(r, 0, Array.from({ length: n.cols }, (_, c) => String(cells[c] ?? "")));
		n.lines.splice(r, 0, null);
		return n;
	},
	removeRow(t, r) {
		const n = copyTable(t);
		if (r < 1 || r >= n.cells.length) return n;
		n.cells.splice(r, 1);
		n.lines.splice(r, 1);
		return n;
	},
	addColumn(t, at, cells = []) {
		const n = copyTable(t);
		const c = Math.max(0, Math.min(at ?? n.cols, n.cols));
		n.cells.forEach((row, r) => row.splice(c, 0, String(cells[r] ?? "")));
		n.align.splice(c, 0, "");
		n.cols++;
		n.lines = n.lines.map(() => null);
		n.rule = null;
		return n;
	},
	removeColumn(t, c) {
		const n = copyTable(t);
		if (n.cols < 2 || c < 0 || c >= n.cols) return n;
		n.cells.forEach((row) => row.splice(c, 1));
		n.align.splice(c, 1);
		n.cols--;
		n.lines = n.lines.map(() => null);
		n.rule = null;
		return n;
	},
	align(t, c, how) {
		const n = copyTable(t);
		n.align[c] = how;
		n.rule = null;
		return n;
	},
};

/** A new table's Markdown. */
export function newTable(rows) {
	const cols = Math.max(1, ...rows.map((r) => r.length));
	const t = { lead: "", align: Array(cols).fill(""), cr: false, rule: null, lines: rows.map(() => null), cells: rows.map((r) => Array.from({ length: cols }, (_, c) => String(r[c] ?? "").replace(/\n/g, " "))) };
	return writeTable(t);
}

// ── splices ──────────────────────────────────────────────────────────────────

/** The smallest splice that turns `before` into `after`: { at, del, ins }. */
export function diff(before, after) {
	let start = 0;
	const max = Math.min(before.length, after.length);
	while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
	let end = 0;
	while (end < max - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++;
	// never cut a pair of surrogates in half
	if (start > 0 && start < before.length && (before.charCodeAt(start - 1) & 0xfc00) === 0xd800) start--;
	if (end > 0 && ((before.charCodeAt(before.length - end) & 0xfc00) === 0xdc00 || (after.charCodeAt(after.length - end) & 0xfc00) === 0xdc00)) end--;
	return { at: start, del: before.length - start - end, ins: after.slice(start, after.length - end) };
}

export const applySplice = (text, op) => text.slice(0, op.at) + op.ins + text.slice(op.at + op.del);

/** Splice `a` moved past splice `b`, which was applied first to the same text: the Core's own rule. */
export function shiftSplice(a, b) {
	const aEnd = a.at + a.del;
	const bEnd = b.at + b.del;
	const grown = b.ins.length - b.del;
	if (bEnd <= a.at) return { ...a, at: a.at + grown };
	if (b.at >= aEnd) return a;
	const shared = Math.min(aEnd, bEnd) - Math.max(a.at, b.at);
	if (a.at < b.at && aEnd > bEnd) return { ...a, del: a.del + grown };
	if (a.at < b.at) return { ...a, del: a.del - shared };
	return { ...a, at: b.at + b.ins.length, del: a.del - shared };
}

/** A place in the text moved past a splice: after what was put in at or before it. */
export const shiftPlace = (c, op) => (op.at <= c ? Math.max(op.at, c + op.ins.length - op.del) : c);

// ── what a note says of itself ───────────────────────────────────────────────

/** The text of a block as it is shown, without markup. */
export function blockText(b) {
	if (b.type === "hr") return "";
	if (b.type === "code") return b.code;
	if (b.type === "raw") return b.src;
	if (b.type === "table") return tableOf(b).cells.map((row) => row.map((c) => runsText(parseInline(c))).join("\t")).join("\n");
	return runsText(b.runs ?? parseInline(b.body)).replace(/￼/g, "");
}

const RE_WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+(?:['’.-](?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+)*/gu;
export const countWords = (s) => s.match(RE_WORD)?.length ?? 0;
export const countChars = (s) => [...s.replace(/\n/g, "")].length;

/**
 * The note's shape, for an agent: its title, its headings with their lines (from 1), its checklist
 * items, how many tables and pictures, how many words.
 */
export function outline(text) {
	const blocks = parseBlocks(text);
	const plain = (b) => blockText(b).trim();
	const first = blocks.find((b) => (b.type === "p" || b.type === "h") && plain(b));
	const headings = blocks.filter((b) => b.type === "h").map((b) => ({ level: b.level, text: plain(b), line: b.line + 1 }));
	const todos = blocks.filter((b) => b.type === "li" && b.kind === "todo").map((b, i) => ({ index: i + 1, text: plain(b), done: b.done, line: b.line + 1 }));
	let words = 0;
	let characters = 0;
	let pictures = 0;
	for (const b of blocks) {
		const t = blockText(b);
		words += countWords(t);
		characters += countChars(t);
		if (b.body !== undefined) pictures += parseInline(b.body).filter((r) => r.img !== undefined).length;
	}
	return { title: first ? plain(first) : "", headings, checklist: todos, open: todos.filter((t) => !t.done).length, tables: blocks.filter((b) => b.type === "table").length, pictures, lines: text.split("\n").length, words, characters };
}

/** One line under 80 characters: the title, the sections, what is still to do. */
export function describe(text) {
	const o = outline(text ?? "");
	if (!o.title && !o.words) return "Note: empty";
	const parts = [];
	const sections = o.headings.filter((h) => h.text && h.text !== o.title);
	if (o.checklist.length) parts.push(`${o.open} of ${o.checklist.length} to do`);
	if (sections.length) parts.push(`${sections.length} ${sections.length === 1 ? "section" : "sections"}: ${sections.map((h) => h.text).join(", ")}`);
	else parts.push(`${o.words} ${o.words === 1 ? "word" : "words"}`);
	const title = (o.title || "Untitled").slice(0, 36);
	return `Note: ${title}${parts.length ? ", " + parts.join(", ") : ""}`.slice(0, 80);
}
