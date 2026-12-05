// The Markdown bridge, as the editor uses it: read a file into a document, write a document as a
// file. parse.ts and serialize.ts do the work; this ties them to one schema.

import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { makeCheck, parseMarkdown, plainDoc, type Read } from "./parse";
import { Writer, type Envelope, type Written } from "./serialize";

export type { Envelope, Written, Read };

export class Bridge {
	readonly writer = new Writer();

	/** `plain`: the file is a text file, not Markdown. It is shown and kept as its text. */
	constructor(
		readonly schema: Schema,
		readonly plain = false,
	) {
		this.writer.check = makeCheck(schema);
	}

	/** A file's text as a document. What the document writes back is the text, letter for letter. */
	read(text: string): Read {
		const read: Read = this.plain ? { doc: plainDoc(this.schema, text, "plain"), env: { head: "", tail: "", eol: "\n" } } : parseMarkdown(this.schema, text);
		// its blocks are known to read back: remembered now, so the first edit writes only its own block
		this.writer.prime(read.doc, read.env);
		return read;
	}

	/** A document as its file's text. */
	write(doc: PMNode, env: Envelope): Written {
		return this.writer.doc(doc, env);
	}
}
