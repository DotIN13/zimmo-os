// The system's file icons (system/lib/file-icons.js): a file's look comes from its ending alone.

import { describe, expect, it } from "vitest";
import { endingOf, fileIcon, fileIconUrl, fileKind, folderIcon, folderIconUrl } from "../../../../system/lib/file-icons.js";

describe("file icons", () => {
	it("reads the ending off a name or a path, lower case", () => {
		expect(endingOf("Trip notes.md")).toBe(".md");
		expect(endingOf("/Users/ana/Pictures/Sunset.JPEG")).toBe(".jpeg");
		expect(endingOf("archive.tar.gz")).toBe(".gz");
		expect(endingOf("Makefile")).toBe("");
		expect(endingOf(".env")).toBe("");
		expect(endingOf("odd.")).toBe("");
		expect(endingOf("folder.d/readme")).toBe("");
	});

	it("puts an ending in its family", () => {
		expect(fileKind("a.md")).toBe("note");
		expect(fileKind("a.pdf")).toBe("pdf");
		expect(fileKind("a.png")).toBe("picture");
		expect(fileKind("a.jpg")).toBe("picture");
		expect(fileKind("a.html")).toBe("web");
		expect(fileKind("a.pen")).toBe("canvas");
		expect(fileKind("a.jui")).toBe("page");
		expect(fileKind("a.sticker")).toBe("sticker");
		expect(fileKind("a.trip")).toBe("other");
		expect(fileKind("Makefile")).toBe("plain");
	});

	it("writes the ending on the sheet as a word", () => {
		expect(fileIcon("Paper.pdf", 64)).toContain(">pdf</text>");
		expect(fileIcon("Lisbon.trip", 64)).toContain(">trip</text>");
		expect(fileIcon("a.png", 64)).toContain(">png</text>");
		expect(fileIcon("a.jpeg", 64)).toContain(">jpeg</text>");
	});

	it("leaves the word out of a small icon, a long ending, and a file with none", () => {
		expect(fileIcon("Paper.pdf", 18)).not.toContain("<text");
		expect(fileIcon("model.safetensors", 64)).not.toContain("<text");
		expect(fileIcon("Makefile", 64)).not.toContain("<text");
	});

	it("gives two kinds of file two looks, and the same kind the same look", () => {
		const look = (name: string) => fileIconUrl(name, 64);
		const names = ["a.md", "a.txt", "a.pdf", "a.png", "a.jpg", "a.html", "a.pen", "a.jui", "a.sticker", "a.shell", "a.json", "a.csv", "a.rs", "a.ts", "a.zip", "a.mp3", "a.mp4", "a.trip", "a.glance", "a"];
		expect(new Set(names.map(look)).size).toBe(names.length);
		expect(look("One.md")).toBe(look("/some/where/Two.MD"));
		// two endings nobody has heard of differ by their colour as well as their word
		const hue = (name: string) => /hsl\((\d+) /.exec(fileIcon(name, 64))?.[1];
		expect(hue("a.trip")).not.toBe(hue("a.glance"));
	});

	it("never writes a stranger's name into the markup: only plain letters of an ending", () => {
		for (const name of ['x.<img src=x onerror=alert(1)>', 'x."><script>', "x.a&b", "x.é", "<b>.md", 'a"b.pdf']) {
			const markup = fileIcon(name, 64);
			expect(markup).not.toMatch(/onerror|<script|<img|<b>|&b|é|a"b/);
			expect(markup.match(/<svg/g)?.length).toBe(1);
		}
	});

	it("draws a sticker as its own paper and a folder as a folder", () => {
		expect(fileIcon("Hello.sticker", 64)).toContain("#ffd23d");
		expect(folderIcon(64)).toContain("#2f8fe6");
		expect(folderIconUrl(64)).toMatch(/^data:image\/svg\+xml,/);
	});

	it("gives each drawing in a page a shading of its own", () => {
		const id = (markup: string) => /linearGradient id="([^"]+)"/.exec(markup)?.[1];
		expect(id(fileIcon("a.md", 64))).not.toBe(id(fileIcon("a.md", 64)));
	});
});
