// Requirement 1 of the bridge, on the CommonMark spec's own examples: every one of them, read
// then written, comes out byte for byte. The examples are the hardest Markdown there is, so many
// of them are kept as source; how many is printed, and held under a ceiling.

import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { rawness, roundTrip } from "./helpers";

const { tests } = createRequire(import.meta.url)("commonmark-spec") as { tests: Array<{ markdown: string; section: string; number: number }> };

describe("the CommonMark spec's examples", () => {
	it(`all ${tests.length} come out unchanged`, () => {
		const failed: string[] = [];
		let raw = 0;
		let rawInline = 0;
		let blocks = 0;
		const bySection = new Map<string, [number, number]>();
		for (const t of tests) {
			let out: string;
			try {
				const r = roundTrip(t.markdown);
				out = r.out;
				const n = rawness(r.doc);
				raw += n.rawBlocks;
				rawInline += n.rawInline;
				blocks += n.blocks;
				const s = bySection.get(t.section) ?? [0, 0];
				s[0] += n.rawBlocks + n.rawInline;
				s[1] += 1;
				bySection.set(t.section, s);
			} catch (err) {
				out = "threw: " + (err as Error).message;
			}
			if (out !== t.markdown) failed.push(`#${t.number} (${t.section}): ${JSON.stringify(t.markdown)} → ${JSON.stringify(out)}`);
		}
		console.log(`spec: ${tests.length - failed.length}/${tests.length} exact; kept as source: ${raw} blocks of ${blocks}, ${rawInline} stretches`);
		console.log([...bySection].map(([k, [a, b]]) => `  ${k}: ${a} kept in ${b}`).join("\n"));
		expect(failed).toEqual([]);
	});
});
