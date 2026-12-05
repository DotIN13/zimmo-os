// The PDFs the check opens, made here so the check needs no file from anywhere else: a short
// book (words to select and find, an outline, a link inside and a link out), a form (a text
// field, a tick box, a list, a one-of), a locked copy of the book, and a second small PDF and a
// picture to put between pages.

import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from "@cantoo/pdf-lib";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CHAPTERS = ["The tram", "Belem", "Alfama at night", "Sintra", "Going home"];

async function book(password) {
	const doc = await PDFDocument.create();
	const serif = await doc.embedFont(StandardFonts.TimesRoman);
	const bold = await doc.embedFont(StandardFonts.TimesRomanBold);
	doc.setTitle("Five days in Lisbon");
	doc.setAuthor("Ana");
	const pages = CHAPTERS.map((title, i) => {
		const page = doc.addPage([420, 595]);
		page.drawText(`Chapter ${i + 1}`, { x: 48, y: 530, size: 11, font: serif, color: rgb(0.45, 0.45, 0.5) });
		page.drawText(title, { x: 48, y: 500, size: 24, font: bold });
		const lines = [
			`Day ${i + 1} begins early. The number 28 tram climbs the hill before the`,
			"crowds arrive, and from the window the river shows between the houses.",
			"We carry a small notebook, a pencil and the adapter of type F.",
			i === 2 ? "At night the alleys of Alfama fill with fado, and the lamps are amber." : "By noon the light is white and the pavements are warm underfoot.",
			"Pasteis de nata cost one euro and forty cents each near the tower.",
		];
		lines.forEach((line, n) => page.drawText(line, { x: 48, y: 450 - n * 20, size: 11.5, font: serif }));
		page.drawText(String(i + 1), { x: 206, y: 36, size: 10, font: serif });
		return page;
	});
	// on the first page: a link to chapter 4 and a link out
	const first = pages[0];
	first.drawText("See Sintra, chapter 4", { x: 48, y: 320, size: 11.5, font: serif, color: rgb(0, 0.35, 0.8) });
	first.drawText("The tram's timetable", { x: 48, y: 296, size: 11.5, font: serif, color: rgb(0, 0.35, 0.8) });
	const link = (rect, action) => doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: rect, Border: [0, 0, 0], ...action }));
	first.node.set(PDFName.of("Annots"), doc.context.obj([link([46, 316, 170, 332], { Dest: [pages[3].ref, PDFName.of("XYZ"), 0, 595, null] }), link([46, 292, 160, 308], { A: { Type: "Action", S: "URI", URI: PDFString.of("https://example.com/tram-28") } })]));
	// the outline: one entry a chapter
	const outline = doc.context.nextRef();
	const refs = CHAPTERS.map(() => doc.context.nextRef());
	CHAPTERS.forEach((title, i) => {
		doc.context.assign(refs[i], doc.context.obj({ Title: PDFString.of(`${i + 1}. ${title}`), Parent: outline, Dest: [pages[i].ref, PDFName.of("XYZ"), 0, 595, null], ...(i > 0 ? { Prev: refs[i - 1] } : {}), ...(i < CHAPTERS.length - 1 ? { Next: refs[i + 1] } : {}) }));
	});
	doc.context.assign(outline, doc.context.obj({ Type: "Outlines", First: refs[0], Last: refs.at(-1), Count: CHAPTERS.length }));
	doc.catalog.set(PDFName.of("Outlines"), outline);
	if (password) doc.encrypt({ userPassword: password, ownerPassword: `${password}-owner` });
	return doc.save();
}

async function form() {
	const doc = await PDFDocument.create();
	const sans = await doc.embedFont(StandardFonts.Helvetica);
	const page = doc.addPage([420, 400]);
	page.drawText("Hotel registration", { x: 40, y: 350, size: 18, font: sans });
	const f = doc.getForm();
	page.drawText("Name", { x: 40, y: 310, size: 10, font: sans });
	f.createTextField("guest.name").addToPage(page, { x: 110, y: 302, width: 200, height: 22 });
	page.drawText("Breakfast", { x: 40, y: 270, size: 10, font: sans });
	f.createCheckBox("breakfast").addToPage(page, { x: 110, y: 264, width: 16, height: 16 });
	page.drawText("Room", { x: 40, y: 230, size: 10, font: sans });
	const room = f.createDropdown("room");
	room.addOptions(["Single", "Double", "Suite"]);
	room.addToPage(page, { x: 110, y: 222, width: 120, height: 22 });
	page.drawText("Bed", { x: 40, y: 190, size: 10, font: sans });
	const bed = f.createRadioGroup("bed");
	bed.addOptionToPage("soft", page, { x: 110, y: 184, width: 16, height: 16 });
	bed.addOptionToPage("firm", page, { x: 150, y: 184, width: 16, height: 16 });
	return doc.save();
}

async function extra() {
	const doc = await PDFDocument.create();
	const sans = await doc.embedFont(StandardFonts.Helvetica);
	for (const word of ["Appendix one", "Appendix two"]) doc.addPage([420, 595]).drawText(word, { x: 48, y: 500, size: 24, font: sans });
	return doc.save();
}

/** A small PNG of one colour, written by hand. */
function png(w, h, [r, g, b]) {
	const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
	const raw = Buffer.concat(Array.from({ length: h }, () => row));
	const crcTable = Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (buf) => (buf.reduce((c, byte) => crcTable[(c ^ byte) & 0xff] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(8 + body.length);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc(body), 4 + body.length);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(w, 0);
	head.writeUInt32BE(h, 4);
	head.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Writes the fixtures into `dir` and gives their paths. */
export async function fixtures(dir) {
	fs.mkdirSync(dir, { recursive: true });
	const made = { book: await book(), form: await form(), locked: await book("tram28"), extra: await extra(), picture: png(300, 200, [90, 140, 255]) };
	const out = {};
	for (const [name, bytes] of Object.entries(made)) {
		out[name] = path.join(dir, name === "picture" ? "picture.png" : `${name}.pdf`);
		fs.writeFileSync(out[name], bytes);
	}
	return out;
}

if (process.argv[1] === new URL(import.meta.url).pathname) console.log(await fixtures(process.argv[2] ?? "/tmp/zpreview/fixtures"));
