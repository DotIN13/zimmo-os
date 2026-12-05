// The shape of a note in the editor: Tiptap's nodes and marks, each carrying what the Markdown
// bridge needs to write the file back exactly as it was read.
//
// A note is a Markdown file. What a writer chose where Markdown gives a choice (a "*" or a "-"
// for a bullet, "__" or "**" for bold, the fence of a code block, the spacing of a table) is kept
// on the node as an attribute that is never drawn, so an edit to one word changes that word in
// the file and nothing else. `null` always means "the usual way", which is what a new node gets.
//
// Nothing here touches the page: the tests build the same schema in Node. What draws and what
// listens to keys is in extensions.ts.

import { type Extensions, Extension, Mark, Node, mergeAttributes, type AnyExtension } from "@tiptap/core";
import { Blockquote } from "@tiptap/extension-blockquote";
import { Bold } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Document } from "@tiptap/extension-document";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Heading } from "@tiptap/extension-heading";
import { Highlight } from "@tiptap/extension-highlight";
import { HorizontalRule } from "@tiptap/extension-horizontal-rule";
import { Italic } from "@tiptap/extension-italic";
import { Link } from "@tiptap/extension-link";
import { BulletList, ListItem, OrderedList } from "@tiptap/extension-list";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Strike } from "@tiptap/extension-strike";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { Text } from "@tiptap/extension-text";
import { Underline } from "@tiptap/extension-underline";

/** An attribute the bridge keeps and the page never draws. */
const kept = (value: unknown = null) => ({ default: value, rendered: false });

/** The blocks that can stand between other blocks, and so carry the lines before them. */
export const BLOCKS = ["paragraph", "heading", "blockquote", "bulletList", "orderedList", "listItem", "codeBlock", "horizontalRule", "table", "rawBlock", "footnoteDef"];

// ── what every block carries ─────────────────────────────────────────────────

// `pre`: the exact text between the block before and this one, when it is not the usual empty
// line. A gap with no empty line in it ("# Title" straight over its text) only holds between the
// kinds of block it was read between, so `preAfter` names the kind that stood before.
// `eol`: the line end of this block, in a file that mixes the two kinds.
const Gaps = Extension.create({
	name: "gaps",
	addGlobalAttributes() {
		return [{ types: BLOCKS, attributes: { pre: kept(), preAfter: kept(), eol: kept() } }];
	},
});

// ── blocks ───────────────────────────────────────────────────────────────────

const NoteHeading = Heading.extend({
	addAttributes() {
		return {
			...this.parent?.(),
			open: kept(), // "##  " when the writer put more than one space, or indented it
			close: kept(), // " ##", a closing run
			setext: kept(), // the line of = or - under a heading written that way
		};
	},
});

const NoteBlockquote = Blockquote.extend({
	addAttributes() {
		return { ...this.parent?.(), prefixes: kept() }; // each line's own "> ", when they are not all the usual
	},
});

const NoteBulletList = BulletList.extend({
	addAttributes() {
		return { ...this.parent?.(), bullet: kept() }; // "*" or "+"; null is "-"
	},
});

const NoteOrderedList = OrderedList.extend({
	addAttributes() {
		return { ...this.parent?.(), delim: kept() }; // ")"; null is "."
	},
});

const NoteListItem = ListItem.extend({
	addAttributes() {
		return {
			...this.parent?.(),
			// a check list item: false or true; null is a plain item
			checked: {
				default: null,
				keepOnSplit: true,
				parseHTML: (el: HTMLElement) => {
					const box = el.querySelector(':scope > input[type="checkbox"], :scope > label > input[type="checkbox"], :scope > p > input[type="checkbox"]') as HTMLInputElement | null;
					const said = el.getAttribute("data-checked");
					if (said !== null) return said === "true";
					return box ? box.checked || box.hasAttribute("checked") : null;
				},
				renderHTML: (attrs: Record<string, unknown>) => (attrs.checked === null || attrs.checked === undefined ? {} : { "data-checked": String(attrs.checked) }),
			},
			box: kept(), // "X" when ticked with a capital
			lead: kept(), // spaces before the marker
			pad: kept(), // spaces after it, when not one
			num: kept(), // its own number, when the list does not simply count up
			prefixes: kept(), // each line's own start, when they are not the usual
		};
	},
	renderHTML({ node, HTMLAttributes }) {
		const attrs = mergeAttributes(this.options.HTMLAttributes, HTMLAttributes);
		if (node.attrs.checked === null) return ["li", attrs, 0];
		return ["li", attrs, ["label", { contenteditable: "false" }, ["input", { type: "checkbox", ...(node.attrs.checked ? { checked: "checked" } : {}), "aria-label": "Done" }]], ["div", 0]];
	},
});

/** What a code block keeps of its fence. Laid over Tiptap's code block, with or without colouring. */
export const codeBlockKeeps = {
	fence: kept(), // "~~~" or a longer run; null is three backticks
	info: kept(), // everything after the fence on its line, as written
	close: kept(), // the closing fence when it differs from the opening one
	unclosed: kept(false), // a fence that runs to the end of the note
	indented: kept(false), // four spaces instead of a fence
};

const NoteCodeBlock = CodeBlock.extend({
	addAttributes() {
		return { ...this.parent?.(), ...codeBlockKeeps };
	},
});

const NoteRule = HorizontalRule.extend({
	addAttributes() {
		return { ...this.parent?.(), markup: kept() }; // "***", "- - -": the line as written
	},
});

const align = {
	default: null,
	parseHTML: (el: HTMLElement) => el.style.textAlign || el.getAttribute("align") || null,
	renderHTML: (attrs: Record<string, unknown>) => (attrs.align ? { style: `text-align: ${attrs.align}` } : {}),
};
const cellKeeps = { align, padL: kept(), padR: kept() }; // the spaces inside the cell's bars

const NoteTable = Table.extend({
	addAttributes() {
		return { ...this.parent?.(), delim: kept() }; // the line of dashes under the header, as written
	},
});
const NoteTableRow = TableRow.extend({
	addAttributes() {
		return { ...this.parent?.(), edgeL: kept(), edgeR: kept() }; // the row's first and last bar, with what is around them
	},
});
// A Markdown table cell holds one line of styled text, so the cell holds the text itself.
const NoteTableCell = TableCell.extend({
	content: "inline*",
	addAttributes() {
		return { ...this.parent?.(), ...cellKeeps };
	},
});
const NoteTableHeader = TableHeader.extend({
	content: "inline*",
	addAttributes() {
		return { ...this.parent?.(), ...cellKeeps };
	},
});

/**
 * Markdown the editor does not show as rich text: an HTML block, front matter, a link definition,
 * or anything it could not write back exactly. It shows its source, which can be edited as source,
 * and is written back as it stands.
 */
const RawBlock = Node.create({
	name: "rawBlock",
	group: "block",
	content: "text*",
	marks: "",
	code: true,
	defining: true,
	isolating: false,
	addAttributes() {
		return {
			kind: { default: "raw", parseHTML: (el: HTMLElement) => el.getAttribute("data-raw") || "raw", renderHTML: (attrs: Record<string, unknown>) => ({ "data-raw": String(attrs.kind) }) },
		};
	},
	parseHTML() {
		return [{ tag: "pre[data-raw]", preserveWhitespace: "full" as const }];
	},
	renderHTML({ HTMLAttributes }) {
		return ["pre", mergeAttributes(HTMLAttributes, { class: "raw", spellcheck: "false" }), ["code", 0]];
	},
});

/** The text of a footnote: "[^1]: …", with whatever blocks it holds. */
const FootnoteDef = Node.create({
	name: "footnoteDef",
	group: "block",
	content: "block+",
	defining: true,
	addAttributes() {
		return {
			label: { default: "1", parseHTML: (el: HTMLElement) => el.getAttribute("data-footnote-def") || "1", renderHTML: (attrs: Record<string, unknown>) => ({ "data-footnote-def": String(attrs.label) }) },
			prefixes: kept(),
		};
	},
	parseHTML() {
		return [{ tag: "div[data-footnote-def]" }];
	},
	renderHTML({ HTMLAttributes }) {
		return ["div", mergeAttributes(HTMLAttributes, { class: "footnote" }), 0];
	},
});

// ── inline ───────────────────────────────────────────────────────────────────

const NoteHardBreak = HardBreak.extend({
	addAttributes() {
		return { ...this.parent?.(), src: kept() }; // two spaces and a line end, or "<br>"; null is a backslash and a line end
	},
});

/** A line end inside a paragraph. Markdown calls it soft; a note shows it as the line end it is. */
const SoftBreak = Node.create({
	name: "softBreak",
	group: "inline",
	inline: true,
	selectable: false,
	linebreakReplacement: false,
	parseHTML() {
		return [{ tag: "br[data-soft]" }];
	},
	renderHTML() {
		return ["br", { "data-soft": "" }];
	},
	renderText() {
		return "\n";
	},
});

/** A picture, on its line or among words. Shown by a node view; here only what it is. */
const Picture = Node.create({
	name: "image",
	group: "inline",
	inline: true,
	atom: true,
	draggable: true,
	addAttributes() {
		return {
			src: { default: "", parseHTML: (el: HTMLElement) => el.getAttribute("data-src") ?? el.getAttribute("src") ?? "", renderHTML: (attrs: Record<string, unknown>) => ({ "data-src": String(attrs.src ?? "") }) },
			alt: { default: "" },
			title: { default: null },
			width: { default: null, parseHTML: (el: HTMLElement) => Number(el.getAttribute("width")) || null },
			height: { default: null, parseHTML: (el: HTMLElement) => Number(el.getAttribute("height")) || null },
			raw: kept(), // the picture as written, when not the usual way
		};
	},
	parseHTML() {
		return [{ tag: "img[src], img[data-src]" }];
	},
	renderHTML({ HTMLAttributes }) {
		return ["img", mergeAttributes(HTMLAttributes)];
	},
});

/** A stretch of Markdown kept as written among the words: an HTML tag, a link by reference. */
const RawInline = Node.create({
	name: "rawInline",
	group: "inline",
	inline: true,
	content: "text*",
	marks: "",
	code: true,
	parseHTML() {
		return [{ tag: "code[data-raw]", priority: 60 }];
	},
	renderHTML() {
		return ["code", { "data-raw": "", class: "raw", spellcheck: "false" }, 0];
	},
});

/** The mark of a footnote among the words: "[^1]". */
const FootnoteRef = Node.create({
	name: "footnoteRef",
	group: "inline",
	inline: true,
	atom: true,
	addAttributes() {
		return {
			label: { default: "1", parseHTML: (el: HTMLElement) => el.getAttribute("data-footnote-ref") || "1", renderHTML: (attrs: Record<string, unknown>) => ({ "data-footnote-ref": String(attrs.label) }) },
		};
	},
	parseHTML() {
		return [{ tag: "sup[data-footnote-ref]" }];
	},
	renderHTML({ node, HTMLAttributes }) {
		return ["sup", mergeAttributes(HTMLAttributes, { class: "fn" }), String(node.attrs.label)];
	},
	renderText({ node }) {
		return `[^${node.attrs.label}]`;
	},
});

// ── marks ────────────────────────────────────────────────────────────────────

// `d`: how the writer wrote it ("__" for bold, "_" for italic, "<b>"); null is the usual way.
// `lvl`: how deep it stood among the marks around it, kept only where the usual order would differ.
const hand = { d: kept(), lvl: kept() };

const NoteBold = Bold.extend({
	addAttributes() {
		return { ...this.parent?.(), ...hand };
	},
});
const NoteItalic = Italic.extend({
	addAttributes() {
		return { ...this.parent?.(), ...hand };
	},
});
const NoteStrike = Strike.extend({
	addAttributes() {
		return { ...this.parent?.(), ...hand };
	},
});
const NoteUnderline = Underline.extend({
	addAttributes() {
		return { ...this.parent?.(), ...hand };
	},
});
const NoteHighlight = Highlight.extend({
	addAttributes() {
		return { ...this.parent?.(), ...hand };
	},
});
// Code inside bold, or a link in code's letters, is Markdown a note may hold: code keeps company.
const NoteCode = Code.extend({
	excludes: "written",
	addAttributes() {
		return { ...this.parent?.(), src: kept() }; // the span with its backticks, when not the usual way
	},
});
const NoteLink = Link.extend({
	inclusive: false,
	addAttributes() {
		return {
			...this.parent?.(),
			title: { default: null },
			// what follows the link's words: "(address "title")" as written; "" for an address left bare; null for the usual way
			tail: kept(),
			ref: kept(), // the label of its definition, for a link written by reference
			lvl: kept(),
		};
	},
});

/**
 * Words whose letters in the file are not what the editor would write for them: "&amp;" for "&",
 * "\!" for "!", a "*" left bare. The mark holds the letters as written, and they are written back
 * for as long as the words under it are unchanged.
 */
const Written = Mark.create({
	name: "written",
	inclusive: false,
	excludes: "",
	spanning: false,
	addAttributes() {
		return { src: kept("") };
	},
});

// ── together ─────────────────────────────────────────────────────────────────

export interface SchemaOptions {
	/** Tiptap's code block with colouring, in place of the plain one. */
	codeBlock?: AnyExtension;
}

/** Every extension that shapes the document. The same list builds the schema in tests and in the page. */
export function schemaExtensions(options: SchemaOptions = {}): Extensions {
	return [
		Document,
		Text,
		Paragraph,
		NoteHeading.configure({ levels: [1, 2, 3, 4, 5, 6] }),
		NoteBlockquote,
		NoteBulletList,
		NoteOrderedList,
		NoteListItem,
		options.codeBlock ?? NoteCodeBlock,
		NoteRule,
		NoteTable.configure({ resizable: false, allowTableNodeSelection: true }),
		NoteTableRow,
		NoteTableHeader,
		NoteTableCell,
		RawBlock,
		FootnoteDef,
		NoteHardBreak,
		SoftBreak,
		Picture,
		RawInline,
		FootnoteRef,
		NoteLink.configure({ openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: "https", HTMLAttributes: { rel: null, target: null, class: null } }),
		NoteHighlight,
		NoteUnderline,
		NoteStrike,
		NoteItalic,
		NoteBold,
		NoteCode,
		Written,
		Gaps,
	];
}

export { NoteCodeBlock, NoteListItem, Picture, RawBlock, RawInline, FootnoteRef, FootnoteDef, SoftBreak, NoteTable, NoteLink };
