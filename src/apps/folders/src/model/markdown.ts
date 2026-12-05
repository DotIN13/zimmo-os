// A small reader of Markdown for the quick look: enough to show a note as a note. It gives
// blocks of plain data (never markup), which the page draws as elements; whatever it does not
// know stays a paragraph of text. It is not the Notes app's reader and does not try to be.

export type Inline = { t: "text" | "bold" | "italic" | "code" | "strike"; text: string } | { t: "link"; text: string; href: string };

export type Block =
	| { t: "heading"; level: 1 | 2 | 3; inline: Inline[] }
	| { t: "paragraph"; inline: Inline[] }
	| { t: "list"; ordered: boolean; items: { inline: Inline[]; done?: boolean }[] }
	| { t: "quote"; inline: Inline[] }
	| { t: "code"; text: string }
	| { t: "rule" };

/** One line's marks: `code`, **bold**, *italic*, ~~strike~~, [text](address). Anything unclosed stays as typed. */
export function inline(text: string): Inline[] {
	const out: Inline[] = [];
	const push = (t: Inline) => {
		const last = out.at(-1);
		if (t.t === "text" && last?.t === "text") last.text += t.text;
		else if (t.t !== "text" || t.text) out.push(t);
	};
	const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|(?<![A-Za-z0-9])_([^_\s][^_]*)_(?![A-Za-z0-9])|~~([^~]+)~~|\[([^\]]+)\]\(([^)\s]+)\)/g;
	let at = 0;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		push({ t: "text", text: text.slice(at, m.index) });
		if (m[1] !== undefined) push({ t: "code", text: m[1] });
		else if (m[2] !== undefined || m[3] !== undefined) push({ t: "bold", text: (m[2] ?? m[3])! });
		else if (m[4] !== undefined || m[5] !== undefined) push({ t: "italic", text: (m[4] ?? m[5])! });
		else if (m[6] !== undefined) push({ t: "strike", text: m[6] });
		else push({ t: "link", text: m[7]!, href: m[8]! });
		at = m.index + m[0].length;
	}
	push({ t: "text", text: text.slice(at) });
	return out;
}

export function blocks(source: string, most = 400): Block[] {
	const out: Block[] = [];
	const lines = source.replace(/\r\n?/g, "\n").split("\n");
	let para: string[] = [];
	const flush = () => {
		if (para.length) out.push({ t: "paragraph", inline: inline(para.join(" ")) });
		para = [];
	};
	// front matter is the file's own business, not the note
	let i = 0;
	if (lines[0] === "---") {
		const end = lines.indexOf("---", 1);
		if (end > 0) i = end + 1;
	}
	for (; i < lines.length && out.length < most; i++) {
		const line = lines[i]!;
		const fence = /^\s*(```|~~~)/.exec(line);
		if (fence) {
			flush();
			const body: string[] = [];
			for (i++; i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!); i++) body.push(lines[i]!);
			out.push({ t: "code", text: body.join("\n") });
			continue;
		}
		if (!line.trim()) {
			flush();
			continue;
		}
		const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
		if (heading) {
			flush();
			out.push({ t: "heading", level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, inline: inline(heading[2]!) });
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			flush();
			out.push({ t: "rule" });
			continue;
		}
		const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
		if (item) {
			flush();
			const ordered = item[2] !== undefined;
			const last = out.at(-1);
			const list = last?.t === "list" && last.ordered === ordered ? last : (out.push({ t: "list", ordered, items: [] }), out.at(-1) as Extract<Block, { t: "list" }>);
			list.items.push({ inline: inline(item[4]!), ...(item[3] !== undefined ? { done: item[3] !== " " } : {}) });
			continue;
		}
		const quote = /^\s*>\s?(.*)$/.exec(line);
		if (quote) {
			flush();
			const last = out.at(-1);
			if (last?.t === "quote") last.inline.push({ t: "text", text: " " }, ...inline(quote[1]!));
			else out.push({ t: "quote", inline: inline(quote[1]!) });
			continue;
		}
		para.push(line.trim());
	}
	flush();
	return out;
}

/** An address a quick look may make a link of: the web, or mail. Anything else (javascript:, data:) is shown as its words only. */
export const safeHref = (href: string): string | null => (/^(https?:\/\/|mailto:)/i.test(href) ? href : null);
