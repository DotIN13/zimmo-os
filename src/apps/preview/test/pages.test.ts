// The promise the page operations rest on: a PDF changed by the library that rewrites pages keeps
// each page's number inside the PDF, so the marks on a page that moved are still on it.

import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";

async function book(n: number): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	const font = await doc.embedFont(StandardFonts.Helvetica);
	for (let i = 1; i <= n; i++) doc.addPage([300, 400]).drawText(`page ${i}`, { x: 20, y: 350, size: 14, font });
	return doc.save();
}
/** Each page as the PDF engine sees it: its words and its object number. */
async function pagesOf(bytes: Uint8Array): Promise<{ words: string; ref: number }[]> {
	const pdf = await getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
	const out = [];
	for (let n = 1; n <= pdf.numPages; n++) {
		const page = await pdf.getPage(n);
		out.push({ words: (await page.getTextContent()).items.map((i) => ("str" in i ? i.str : "")).join(""), ref: page.ref!.num });
	}
	await pdf.loadingTask.destroy();
	return out;
}

describe("pages changed by the library", () => {
	it("keep their numbers when one is removed", async () => {
		const before = await pagesOf(await book(4));
		const doc = await PDFDocument.load(await book(4), { updateMetadata: false });
		doc.removePage(1);
		const after = await pagesOf(await doc.save());
		expect(after.map((p) => p.words)).toEqual(["page 1", "page 3", "page 4"]);
		expect(after.map((p) => p.ref)).toEqual([before[0]!.ref, before[2]!.ref, before[3]!.ref]);
	});

	it("keep their numbers when one is moved (taken out, its object put back, then the page)", async () => {
		const before = await pagesOf(await book(4));
		const doc = await PDFDocument.load(await book(4), { updateMetadata: false });
		const page = doc.getPages()[0]!;
		doc.removePage(0);
		doc.context.assign(page.ref, page.node);
		doc.insertPage(2, page);
		const after = await pagesOf(await doc.save());
		expect(after.map((p) => p.words)).toEqual(["page 2", "page 3", "page 1", "page 4"]);
		expect(after[2]!.ref).toBe(before[0]!.ref);
		expect(after[0]!.ref).toBe(before[1]!.ref);
	});

	it("new pages get numbers no page had", async () => {
		const before = await pagesOf(await book(2));
		const doc = await PDFDocument.load(await book(2), { updateMetadata: false });
		doc.insertPage(1, [300, 400]);
		const other = await PDFDocument.load(await book(1));
		const [copied] = await doc.copyPages(other, [0]);
		doc.addPage(copied);
		const after = await pagesOf(await doc.save());
		expect(after.length).toBe(4);
		expect(after[0]!.ref).toBe(before[0]!.ref);
		expect(after[2]!.ref).toBe(before[1]!.ref);
		expect(new Set(after.map((p) => p.ref)).size).toBe(4);
	});
});
