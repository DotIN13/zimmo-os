// Writes src/icons.ts from the Lucide icons named below (the same set the other apps draw
// with): each as the inside of its SVG, so the page can draw an icon at any size and in the
// colour of the text around it. Run by `npm run build`.

import fs from "node:fs";
import path from "node:path";

const NAMES = {
	side: "panel-left", highlight: "highlighter", underline: "underline", strike: "strikethrough", pen: "pen", marker: "pencil", rect: "square", ellipse: "circle", line: "minus", arrow: "move-up-right",
	text: "type", note: "sticky-note", sign: "signature", find: "search", zoomIn: "zoom-in", zoomOut: "zoom-out", more: "ellipsis", turnRight: "rotate-cw", turnLeft: "rotate-ccw", trash: "trash-2",
	blank: "file-plus-2", insert: "file-plus", extract: "file-output", download: "download", copy: "copy", undo: "undo-2", redo: "redo-2", outline: "list-tree", pages: "layout-grid", marks: "message-square-text",
	up: "chevron-up", down: "chevron-down", close: "x", check: "check", plus: "plus", read: "mouse-pointer-2", shapes: "shapes", lock: "lock", comment: "message-square", fit: "maximize-2", file: "file-text",
};
const from = path.resolve(import.meta.dirname, "../node_modules/lucide-static/icons");
let out = "// Made by tools/icons.mjs from Lucide (ISC licence): do not edit by hand.\n\nexport const ICONS = {\n";
for (const [name, file] of Object.entries(NAMES)) {
	const svg = fs.readFileSync(path.join(from, `${file}.svg`), "utf8");
	const inner = svg.replace(/<!--[\s\S]*?-->/g, "").replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "").replace(/\s*\n\s*/g, "").trim();
	out += `\t${name}: ${JSON.stringify(inner)},\n`;
}
out += "} as const;\n\nexport type IconName = keyof typeof ICONS;\n\n/** An icon as markup: drawn in the colour of the text it sits in. */\nexport const icon = (name: IconName, size = 16, stroke = 1.75) =>\n\t`<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"${size}\" height=\"${size}\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"${stroke}\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">${ICONS[name]}</svg>`;\n";
fs.writeFileSync(path.resolve(import.meta.dirname, "../src/icons.ts"), out);
console.log(`icons written: ${Object.keys(NAMES).length}`);
