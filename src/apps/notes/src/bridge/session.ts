// One open note: its document in the editor and its Markdown, kept the same thing.
//
// This is where the bridge's three parts meet for the editor. After every change of the person's
// the document is written as Markdown (only the block that changed is written again). When the
// Core's text moves, the new Markdown is read and the editor's document is stepped into it.
// The rule that holds throughout: the Markdown here is exactly what the document writes.
//
// It knows the editor's state and not its page, so the tests drive it with a state and no browser.

import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Bridge, type Envelope } from "./index";
import { stepsTo } from "./remote";

export class Session {
	readonly bridge: Bridge;
	env: Envelope = { head: "", tail: "", eol: "\n" };
	/** The Markdown of the document the editor holds. */
	text = "";
	/** Where each top block starts in `text`. */
	starts: number[] = [];

	constructor(schema: Schema, plain = false) {
		this.bridge = new Bridge(schema, plain);
	}

	/** Opens a note's text: the document to give the editor. */
	open(text: string): PMNode {
		const { doc, env } = this.bridge.read(text);
		this.env = env;
		this.wrote(doc);
		return doc;
	}

	/** The editor's document changed: its Markdown is written again. Answers the Markdown. */
	wrote(doc: PMNode): string {
		const written = this.bridge.write(doc, this.env);
		this.text = written.text;
		this.starts = written.starts;
		return this.text;
	}

	/**
	 * The transaction that makes the editor show `next` (the note's Markdown after another writer's
	 * change). Apply it, then call `shown` with the state that came of it.
	 */
	toShow(state: EditorState, next: string): { tr: Transaction; env: Envelope; target: PMNode } {
		const read = this.bridge.read(next);
		const { tr } = stepsTo(state, read.doc);
		return { tr, env: read.env, target: read.doc };
	}

	/** After `toShow`'s transaction was applied. Answers false if the document does not write `next` (it always should). */
	shown(doc: PMNode, env: Envelope, next: string): boolean {
		this.env = env;
		return this.wrote(doc) === next;
	}
}
