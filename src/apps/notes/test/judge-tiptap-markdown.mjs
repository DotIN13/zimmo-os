// How Tiptap's own Markdown package does on requirement 1 (parse then serialize, byte for byte),
// on the CommonMark spec's examples. Run: node test/judge-tiptap-markdown.mjs
// This is why Notes has a bridge of its own; the package is not used by the app.

import { createRequire } from "node:module";
import { MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import Image from "@tiptap/extension-image";
import Highlight from "@tiptap/extension-highlight";
import { TaskList, TaskItem } from "@tiptap/extension-list";

const { tests } = createRequire(import.meta.url)("commonmark-spec");
const manager = new MarkdownManager({ extensions: [StarterKit, TableKit, Image, Highlight, TaskList, TaskItem] });
let exact = 0;
let threw = 0;
const bySection = {};
for (const t of tests) {
	let out = null;
	try {
		out = manager.serialize(manager.parse(t.markdown));
	} catch {
		threw++;
	}
	const ok = out === t.markdown;
	if (ok) exact++;
	const s = (bySection[t.section] ??= [0, 0]);
	s[1]++;
	if (ok) s[0]++;
}
console.log(`byte-exact: ${exact} of ${tests.length} (threw on ${threw})`);
for (const [name, [a, b]] of Object.entries(bySection)) console.log(`  ${name}: ${a}/${b}`);
const sample = "Title\n=====\n\n* one\n* two\n\nA [link][ref] and <b>html</b>.\n\n[ref]: https://example.com\n";
console.log(JSON.stringify(sample), "→", JSON.stringify(manager.serialize(manager.parse(sample))));
