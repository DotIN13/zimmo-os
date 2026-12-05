// What the bridge's tests share: the note's schema built without a page, and small ways to look at a document.

import { getSchema } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { schemaExtensions } from "../src/editor/schema";
import { Bridge } from "../src/bridge";

export const schema = getSchema(schemaExtensions());
export const bridge = new Bridge(schema);

/** Reads Markdown and writes it back. */
export function roundTrip(md: string): { out: string; doc: PMNode } {
	const { doc, env } = bridge.read(md);
	return { out: bridge.write(doc, env).text, doc };
}

/** How much of a document is kept as source rather than shown as rich text: [raw blocks, raw inline, all blocks]. */
export function rawness(doc: PMNode): { rawBlocks: number; rawInline: number; blocks: number; written: number } {
	let rawBlocks = 0;
	let rawInline = 0;
	let blocks = 0;
	let written = 0;
	doc.descendants((node) => {
		if (node.isBlock && (node.isTextblock || node.type.name === "horizontalRule")) blocks++;
		if (node.type.name === "rawBlock" && node.attrs.kind === "raw") rawBlocks++;
		if (node.type.name === "rawInline") rawInline++;
		if (node.isText && node.marks.some((m) => m.type.name === "written")) written++;
	});
	return { rawBlocks, rawInline, blocks, written };
}

/** A document's shape in a line, for reading in a failed test. */
export function shape(node: PMNode): string {
	if (node.isText) return JSON.stringify(node.text) + (node.marks.length ? `<${node.marks.map((m) => m.type.name).join(",")}>` : "");
	const kids: string[] = [];
	node.forEach((c) => kids.push(shape(c)));
	return `${node.type.name}(${kids.join(", ")})`;
}

// ── what a document means, whatever Markdown it was written with ─────────────

import { meaning } from "../src/bridge/inline";
import { itemsOf } from "../src/bridge/serialize";

/**
 * A document as a string that says what a person would see and no more: its blocks, their kinds,
 * their words with the styles on them. Two documents with the same string are the same note.
 */
export function docMeaning(node: PMNode): string {
	const a = node.attrs;
	if (node.isTextblock) {
		if (node.type.spec.code) return `${node.type.name}${node.type.name === "codeBlock" ? `:${a.language ?? ""}` : ""}⟨${node.textContent}⟩`;
		const head = node.type.name === "heading" ? `h${a.level}` : "p";
		let words = meaning(itemsOf(node));
		if (node.type.name === "heading") words = words.trim();
		return `${head}⟨${words}⟩`;
	}
	if (node.type.name === "horizontalRule") return "hr";
	const kids: string[] = [];
	node.forEach((c) => kids.push(c.type.name === "tableCell" || c.type.name === "tableHeader" ? `${c.type.name === "tableHeader" ? "th" : "td"}${c.attrs.align ? ":" + c.attrs.align : ""}⟨${meaning(itemsOf(c)).trim()}⟩` : docMeaning(c)));
	const tag =
		node.type.name === "listItem" ? `li${a.checked === null ? "" : a.checked ? "[x]" : "[ ]"}` : node.type.name === "orderedList" ? `ol${a.start ?? 1}` : node.type.name === "bulletList" ? "ul" : node.type.name === "footnoteDef" ? `fn:${a.label}` : node.type.name;
	return `${tag}(${kids.join(" ")})`;
}
