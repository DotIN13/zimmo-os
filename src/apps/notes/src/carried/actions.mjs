// What an agent can do to a note without rewriting it whole: each action reads the note's text and
// answers with the smallest splice that makes the change, which the Core then commits as whoever
// asked. The window's page carries these out (see actions.json, "page": true); nothing here needs
// the page itself, so the tests run the same code against a real Core.
//
//   run("check", { item: "Passport" }, text)  →  { ops: [{ op: "text", path: "/text", at, del, ins }] }
//
// Lines, rows and columns count from 1, as a person would say them.

import { parseBlocks, parseInline, writeInline, composeLine, restyle, listPre, tableOf, tableEdit, writeTable, newTable, diff, outline, runsText, setMark, setLink, spliceRuns, styleAt, blockText, B, I, S, U, H, C, STYLES } from "./md.mjs";

const fail = (message) => {
	throw new Error(message);
};

const opsFor = (before, after) => {
	const d = diff(before, after);
	return d.del || d.ins ? [{ op: "text", path: "/text", at: d.at, del: d.del, ins: d.ins }] : [];
};

const ONE_LINE = new Set(["p", "h", "li", "quote"]);
const KIND = { code: "a code block", table: "a table", raw: "a block the note keeps as it is", hr: "a divider" };

/** The block a caller points at: by `line` (from 1) or by `find`, some of its text. */
function blockAt(blocks, input, what = "line") {
	if (Number.isInteger(input.line)) {
		const b = blocks.find((x) => input.line - 1 >= x.line && input.line - 1 < x.line + x.n);
		return b ?? fail(`The note has ${blocks.at(-1).line + blocks.at(-1).n} lines; there is no line ${input.line}`);
	}
	if (typeof input.find === "string" && input.find) {
		const b = blocks.find((x) => x.src.includes(input.find)) ?? blocks.find((x) => blockText(x).includes(input.find));
		return b ?? fail(`Nothing in the note matches "${input.find.slice(0, 60)}"`);
	}
	return fail(`Say which ${what}: "line" (a number, from 1) or "find" (some of its text)`);
}

/** Where new lines go, as the index of the line they are put before. */
function placeOf(text, blocks, input) {
	const lines = text.split("\n");
	if (Number.isInteger(input.line)) return Math.max(0, Math.min(input.line - 1, lines.length));
	const lineWith = (passage) => {
		const b = blocks.find((x) => x.src.includes(passage)) ?? blocks.find((x) => blockText(x).includes(passage));
		return b ?? fail(`Nothing in the note matches "${String(passage).slice(0, 60)}"`);
	};
	if (input.after) {
		const b = lineWith(input.after);
		return b.line + b.n;
	}
	if (input.before) return lineWith(input.before).line;
	if (input.under) {
		// the end of a heading's section: before the next heading at its level or above
		const want = String(input.under).trim().toLowerCase();
		const heads = blocks.filter((b) => b.type === "h");
		const head = heads.find((b) => blockText(b).trim().toLowerCase() === want) ?? heads.find((b) => blockText(b).toLowerCase().includes(want)) ?? fail(`The note has no heading "${input.under}". It has: ${heads.map((b) => blockText(b).trim()).join(", ") || "none"}`);
		const next = blocks.find((b) => b.type === "h" && b.line > head.line && b.level <= head.level);
		let k = next ? next.line : lines.length;
		while (k > head.line + 1 && lines[k - 1].trim() === "") k--;
		return k;
	}
	// the end; a note that ends in a line break gets the new lines before its last, empty line
	return lines.length > 1 && lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

function insertLines(text, at, added) {
	if (text === "") return added.join("\n");
	const lines = text.split("\n");
	lines.splice(at, 0, ...added);
	return lines.join("\n");
}

const replaceBlock = (text, b, src) => {
	const lines = text.split("\n");
	lines.splice(b.line, b.n, ...(src === null ? [] : [src]));
	return lines.join("\n");
};

function tableAt(blocks, input) {
	const tables = blocks.filter((b) => b.type === "table");
	if (!tables.length) fail("The note has no table");
	const n = input.table ?? 1;
	return tables[n - 1] ?? fail(`The note has ${tables.length} ${tables.length === 1 ? "table" : "tables"}; there is no table ${n}`);
}

const cellText = (v) => String(v ?? "").replace(/\r?\n/g, "<br>");
const MARK = { bold: B, italic: I, strike: S, strikethrough: S, underline: U, highlight: H, code: C };

/** Every stretch of a line's shown text that is `find`, as [from, to). */
function places(shown, find, all) {
	const out = [];
	for (let at = shown.indexOf(find); at >= 0; at = shown.indexOf(find, at + find.length)) {
		out.push([at, at + find.length]);
		if (!all) break;
	}
	return out;
}

/** Restyles the words `find` wherever a one-line block shows them. */
function onPassage(text, blocks, input, change) {
	const find = String(input.find ?? "");
	if (!find) fail('Say which words: "find"');
	const lines = text.split("\n");
	let hits = 0;
	for (const b of blocks) {
		if (!ONE_LINE.has(b.type) || (hits && !input.all)) continue;
		let runs = parseInline(b.body);
		const found = places(runsText(runs), find, input.all);
		if (!found.length) continue;
		// from the last to the first, so a change of length moves none of the places still to do
		for (const [a, z] of found.reverse()) runs = change(runs, a, z);
		lines[b.line] = composeLine(b.type, b.pre, writeInline(runs), b.eol);
		hits += found.length;
	}
	if (!hits) fail(`No line of the note shows "${find.slice(0, 60)}"`);
	return lines.join("\n");
}

const ACTIONS = {
	insert(text, blocks, input) {
		return insertLines(text, placeOf(text, blocks, input), String(input.text ?? "").replace(/\r\n/g, "\n").split("\n"));
	},

	replace(text, blocks, input) {
		const find = String(input.find ?? "");
		const put = String(input.with ?? "");
		if (!find) fail('Say what to replace: "find"');
		const count = text.split(find).length - 1;
		if (count > 1 && !input.all) fail(`"${find.slice(0, 60)}" is in the note ${count} times. Give more of the passage, or pass all: true`);
		if (count) return input.all ? text.split(find).join(put) : text.replace(find, () => put);
		// not in the Markdown as written: perhaps it is styled ("**Tram** 28"), so look at what the lines show
		return onPassage(text, blocks, input, (runs, a, z) => {
			// the new words take the style of the first one they replace
			const { m, href, title } = styleAt(runs, a + 1);
			return spliceRuns(runs, a, z, put ? [{ s: put, m, ...(href !== undefined ? { href, title } : {}) }] : []);
		});
	},

	remove(text, blocks, input) {
		const b = blockAt(blocks, input);
		const lines = text.split("\n");
		const count = Number.isInteger(input.line) ? Math.max(1, input.count ?? 1) : b.n;
		const from = Number.isInteger(input.line) ? input.line - 1 : b.line;
		lines.splice(from, count);
		return lines.join("\n");
	},

	set_style(text, blocks, input) {
		const style = String(input.style ?? "");
		const first = blockAt(blocks, input);
		const count = Number.isInteger(input.line) ? Math.max(1, input.count ?? 1) : 1;
		const lines = text.split("\n");
		let prev = blocks[blocks.indexOf(first) - 1];
		for (const b of blocks.filter((x) => x.line >= first.line && x.line < first.line + count)) {
			if (!ONE_LINE.has(b.type)) fail(`Line ${b.line + 1} is ${KIND[b.type]}; a style is for a line of text`);
			lines[b.line] = restyle(b, style === "todo" ? "checklist" : style, prev);
			prev = parseBlocks(lines[b.line])[0];
			prev.depth = b.depth;
		}
		return lines.join("\n");
	},

	format(text, blocks, input) {
		const bit = MARK[input.style] ?? fail(`There is no style "${input.style}". There are: bold, italic, underline, strike, code, highlight`);
		return onPassage(text, blocks, input, (runs, a, z) => setMark(runs, a, z, bit, input.on !== false));
	},

	link(text, blocks, input) {
		return onPassage(text, blocks, input, (runs, a, z) => setLink(runs, a, z, String(input.href ?? "")));
	},

	check(text, blocks, input) {
		const items = blocks.filter((b) => b.type === "li" && b.kind === "todo");
		if (!items.length) fail("The note has no checklist");
		let found;
		if (Number.isInteger(input.index)) found = [items[input.index - 1] ?? fail(`The checklist has ${items.length} items; there is no item ${input.index}`)];
		else {
			const want = String(input.item ?? "").trim().toLowerCase();
			if (!want) fail('Say which item: "item" (its text) or "index" (from 1)');
			const shown = items.map((b) => blockText(b).trim().toLowerCase());
			found = items.filter((_, i) => shown[i] === want);
			if (!found.length) found = items.filter((_, i) => shown[i].includes(want));
			if (!found.length) fail(`No checklist item matches "${input.item}". The items: ${items.map((b) => blockText(b).trim()).join("; ")}`);
			if (found.length > 1 && !input.all) fail(`"${input.item}" matches ${found.length} items: ${found.map((b) => blockText(b).trim()).join("; ")}. Give more of its text, its index, or all: true`);
		}
		const lines = text.split("\n");
		for (const b of found) lines[b.line] = listPre(b.lead, "todo", b.marker, input.done !== false) + b.body + b.eol;
		return lines.join("\n");
	},

	indent(text, blocks, input) {
		const b = blockAt(blocks, input);
		if (b.type !== "li") fail(`Line ${b.line + 1} is not a list item`);
		const by = input.by ?? 1;
		const i = blocks.indexOf(b);
		const lines = text.split("\n");
		let lead;
		if (by > 0) {
			const above = blocks.slice(0, i).reverse().find((x) => x.type === "li" && x.depth <= b.depth);
			if (!above || above.depth < b.depth) fail("An item is nested under the item before it, and this one has none at its level");
			lead = above.lead + " ".repeat(above.marker.length + 1);
		} else {
			if (!b.depth) fail("That item is not nested");
			lead = blocks.slice(0, i).reverse().find((x) => x.type === "li" && x.depth < b.depth)?.lead ?? "";
		}
		// what is nested under the item moves with it
		const shift = lead.length - b.lead.length;
		lines[b.line] = lead + lines[b.line].slice(b.lead.length);
		for (let k = i + 1; k < blocks.length && blocks[k].depth > b.depth && blocks[k].src.trim() !== ""; k++) {
			for (let l = blocks[k].line; l < blocks[k].line + blocks[k].n; l++) lines[l] = shift > 0 ? " ".repeat(shift) + lines[l] : lines[l].replace(new RegExp(`^[ \\t]{0,${-shift}}`), "");
		}
		return lines.join("\n");
	},

	add_table(text, blocks, input) {
		const rows = Array.isArray(input.rows) && input.rows.length ? input.rows.map((r) => (Array.isArray(r) ? r.map(cellText) : [cellText(r)])) : fail('Give the table as "rows": a list of rows, each a list of cells; the first row is the header');
		if (rows.length < 2) rows.push(rows[0].map(() => ""));
		const at = placeOf(text, blocks, input);
		const lines = text.split("\n");
		// a table needs a line of its own above it, or the line above is read as part of it
		const added = newTable(rows).split("\n");
		if (text !== "" && at > 0 && lines[at - 1].trim() !== "") added.unshift("");
		if (at < lines.length && lines[at].trim() !== "") added.push("");
		return insertLines(text, at, added);
	},

	add_row(text, blocks, input) {
		const b = tableAt(blocks, input);
		const t = tableOf(b);
		const cells = Array.isArray(input.cells) ? input.cells.map(cellText) : [];
		if (cells.length > t.cols) fail(`The table has ${t.cols} columns; that row has ${cells.length} cells`);
		return replaceBlock(text, b, writeTable(tableEdit.addRow(t, Number.isInteger(input.at) ? input.at : undefined, cells)));
	},

	add_column(text, blocks, input) {
		const b = tableAt(blocks, input);
		const t = tableOf(b);
		const cells = [cellText(input.header), ...(Array.isArray(input.cells) ? input.cells.map(cellText) : [])];
		return replaceBlock(text, b, writeTable(tableEdit.addColumn(t, Number.isInteger(input.at) ? input.at - 1 : undefined, cells)));
	},

	remove_row(text, blocks, input) {
		const b = tableAt(blocks, input);
		const t = tableOf(b);
		if (!Number.isInteger(input.row) || input.row < 1 || input.row >= t.cells.length) fail(`The table has ${t.cells.length - 1} rows under its header; say which with "row", from 1`);
		return replaceBlock(text, b, writeTable(tableEdit.removeRow(t, input.row)));
	},

	remove_column(text, blocks, input) {
		const b = tableAt(blocks, input);
		const t = tableOf(b);
		if (!Number.isInteger(input.column) || input.column < 1 || input.column > t.cols) fail(`The table has ${t.cols} columns; say which with "column", from 1`);
		if (t.cols < 2) fail("A table keeps at least one column; remove the table instead");
		return replaceBlock(text, b, writeTable(tableEdit.removeColumn(t, input.column - 1)));
	},

	set_cell(text, blocks, input) {
		const b = tableAt(blocks, input);
		const t = tableOf(b);
		const r = input.row ?? 0;
		if (!Number.isInteger(r) || r < 0 || r >= t.cells.length) fail(`The table has ${t.cells.length - 1} rows under its header (row 0 is the header); there is no row ${r}`);
		if (!Number.isInteger(input.column) || input.column < 1 || input.column > t.cols) fail(`The table has ${t.cols} columns; say which with "column", from 1`);
		return replaceBlock(text, b, writeTable(tableEdit.cell(t, r, input.column - 1, cellText(input.text))));
	},

	add_picture(text, blocks, input) {
		const src = String(input.src ?? "") || fail('Give the picture\'s address or its path: "src"');
		return insertLines(text, placeOf(text, blocks, input), [writeInline([{ img: src, alt: String(input.alt ?? ""), m: 0 }])]);
	},
};

/** The actions that only read: they answer a value and change nothing. */
const READS = {
	outline: (text) => outline(text),
	find(text, blocks, input) {
		const want = String(input.text ?? "");
		if (!want) fail('Say what to look for: "text"');
		const lower = want.toLowerCase();
		return text
			.split("\n")
			.map((line, i) => ({ line: i + 1, text: line }))
			.filter((l) => l.text.toLowerCase().includes(lower))
			.slice(0, 200);
	},
};

export const NAMES = [...Object.keys(ACTIONS), ...Object.keys(READS)];
export { STYLES };

/**
 * Carries out one action on a note's text. Answers { ops } (text splices on /text; none when the
 * note already was so) or { value } for an action that only reads. Throws an Error in plain words
 * when it cannot be done.
 */
export function run(action, input, text) {
	const blocks = parseBlocks(text);
	if (READS[action]) return { value: READS[action](text, blocks, input ?? {}) };
	const act = ACTIONS[action] ?? fail(`Notes has no action "${action}"`);
	return { ops: opsFor(text, act(text, blocks, input ?? {})) };
}
