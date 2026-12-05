// File icons: what a file looks like on the desktop and in Folders. A file is a sheet of paper
// with a folded corner; what is drawn on the sheet, its colour and the small word at its foot say
// its ending. An app's icon is the app's alone: no file wears it.
//
//   fileIcon("Trip notes.md", 64)   the markup of one <svg>, 64 px
//   folderIcon(64)                  a folder
//   fileIconUrl(name, 64)           the same as a picture's address (and folderIconUrl)
//   fileKind("a.jpeg")              "picture": the family an ending belongs to
//
// Every ending has a look of its own. The ones the system knows share a drawing with their family
// (a .png and a .jpg are both pictures) and differ by the word; an ending nobody has heard of gets
// a tag with its letters, in a colour worked out from them, so two unknown kinds still differ.
// Under 30 px the word is left out and the drawing fills the sheet.

/** The families: the endings in each, the colour of the drawing, a darker one for the word. */
const FAMILIES = {
	note: { ends: [".md", ".markdown"], color: "#f5a524", ink: "#b36b00" },
	text: { ends: [".txt", ".text", ".rtf", ".log"], color: "#8a93a3", ink: "#667085" },
	pdf: { ends: [".pdf"], color: "#ec4b4b", ink: "#cf2f2f" },
	picture: { ends: [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".heic", ".avif", ".bmp", ".tiff"], color: "#a55eea", ink: "#8440c9" },
	web: { ends: [".html", ".htm"], color: "#2f8fff", ink: "#1a6fd6" },
	canvas: { ends: [".pen"], color: "#ff8a1f", ink: "#cc6200" },
	page: { ends: [".jui"], color: "#7c5cf5", ink: "#5f41d6" },
	sticker: { ends: [".sticker"], color: "#ffd84a", ink: "#a37800" },
	settings: { ends: [".shell", ".folder"], color: "#7d8696", ink: "#5d6676" },
	data: { ends: [".json", ".yaml", ".yml", ".toml", ".xml"], color: "#14a89a", ink: "#0d8478" },
	table: { ends: [".csv", ".tsv", ".xlsx", ".xls", ".numbers"], color: "#2fb457", ink: "#1f8d40" },
	code: { ends: [".js", ".mjs", ".ts", ".tsx", ".jsx", ".py", ".rs", ".go", ".c", ".h", ".cpp", ".java", ".swift", ".sh", ".css", ".sql", ".wasm"], color: "#5b6f95", ink: "#465a80" },
	archive: { ends: [".zip", ".gz", ".tar", ".tgz", ".7z", ".rar"], color: "#9a8f80", ink: "#75695a" },
	audio: { ends: [".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"], color: "#ff4f79", ink: "#d92c58" },
	video: { ends: [".mp4", ".mov", ".webm", ".mkv", ".avi"], color: "#5b5ee6", ink: "#4346c4" },
};

const BY_END = new Map(Object.entries(FAMILIES).flatMap(([family, f]) => f.ends.map((end) => [end, family])));

const GREY = "#b8bfcb";

/** The ending of a name, lower case, with its dot: "" when it has none (".env" has none: it is all name). */
export function endingOf(name) {
	const base = String(name ?? "").split("/").pop() ?? "";
	const dot = base.lastIndexOf(".");
	return dot > 0 && dot < base.length - 1 ? base.slice(dot).toLowerCase() : "";
}

/** The family a name's ending belongs to; "other" for an ending the system has no drawing for, "plain" for none. */
export function fileKind(name) {
	const end = endingOf(name);
	return end ? (BY_END.get(end) ?? "other") : "plain";
}

/** A colour for an ending nobody has heard of: always the same for the same letters. */
function colorOf(end) {
	let sum = 7;
	for (const ch of end) sum = (sum * 31 + ch.charCodeAt(0)) % 360;
	return { color: `hsl(${sum} 62% 52%)`, ink: `hsl(${sum} 62% 40%)` };
}

const line = (x, y, w, fill = GREY, h = 2.3) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${fill}"/>`;
const stroke = (d, c, w = 2.3) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;

/** What is drawn on the sheet, in a box 24 by 24 about its own middle. */
const DRAWINGS = {
	note: (c) => line(-10, -9, 12, c, 3.2) + line(-10, -3, 20) + line(-10, 1.6, 20) + line(-10, 6.2, 13),
	text: () => line(-10, -8.5, 20) + line(-10, -3.9, 20) + line(-10, 0.7, 20) + line(-10, 5.3, 12),
	plain: () => line(-10, -8.5, 20) + line(-10, -3.9, 20) + line(-10, 0.7, 20) + line(-10, 5.3, 12),
	pdf: (c) => `<rect x="-10" y="-9.5" width="9" height="9.4" rx="1.8" fill="${c}"/>` + line(1.5, -8.6, 8.5) + line(1.5, -4, 8.5) + line(-10, 2.6, 20) + line(-10, 7.2, 14),
	picture: (c) =>
		`<rect x="-10.5" y="-9" width="21" height="18" rx="3" fill="${c}" opacity="0.17"/><circle cx="-4.6" cy="-3.6" r="2.3" fill="${c}"/>` +
		`<path d="M-10.5 6.2 -3.4-1.2 1.2 3.2 4.8.2l5.7 5.4V6a3 3 0 0 1-3 3h-15a3 3 0 0 1-3-3z" fill="${c}"/>`,
	web: (c) => stroke("M-4.6-6-10 0l5.4 6M4.6-6 10 0 4.6 6M2-8.5-2 8.5", c),
	canvas: (c) => `<rect x="-10" y="-9.5" width="11.5" height="11.5" rx="2.4" fill="${c}" opacity="0.32"/><circle cx="4" cy="2.5" r="6.6" fill="${c}" opacity="0.62"/><path d="M-9 9.5-3-1 3 9.5z" fill="${c}" stroke="${c}" stroke-width="1.4" stroke-linejoin="round"/>`,
	page: (c) =>
		`<rect x="-10" y="-9.6" width="5.6" height="5.6" rx="1.6" fill="${c}"/><path d="m-8.6-6.8 1.3 1.3 2.1-2.4" fill="none" stroke="#fff" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/>` +
		line(-1.8, -8, 11.8) +
		`<rect x="-9.3" y="-2.1" width="4.2" height="4.2" rx="1.2" fill="none" stroke="${c}" stroke-width="1.4"/>` +
		line(-1.8, -1.2, 11.8) +
		`<rect x="-9.3" y="4.7" width="4.2" height="4.2" rx="1.2" fill="none" stroke="${c}" stroke-width="1.4"/>` +
		line(-1.8, 5.6, 7.5),
	settings: (c) => stroke("M-10-5H10M-10 5H10", GREY, 2.3) + `<circle cx="4" cy="-5" r="3.2" fill="#fff" stroke="${c}" stroke-width="2.2"/><circle cx="-4" cy="5" r="3.2" fill="#fff" stroke="${c}" stroke-width="2.2"/>`,
	data: (c) => stroke("M-4.2-9c-2.6 0-3.3 1.1-3.3 3.2v2.4C-7.5-1.3-8.3 0-10 0c1.7 0 2.5 1.3 2.5 3.4v2.4C-7.5 7.9-6.8 9-4.2 9M4.2-9c2.6 0 3.3 1.1 3.3 3.2v2.4C7.5-1.3 8.3 0 10 0 8.3 0 7.5 1.3 7.5 3.4v2.4C7.5 7.9 6.8 9 4.2 9", c, 2.1) + `<circle cx="-2.2" cy="0" r="1.3" fill="${c}"/><circle cx="2.2" cy="0" r="1.3" fill="${c}"/>`,
	table: (c) => `<rect x="-10" y="-8.5" width="20" height="5.7" rx="2" fill="${c}" opacity="0.22"/><rect x="-10" y="-8.5" width="20" height="17" rx="2.6" fill="none" stroke="${c}" stroke-width="1.8"/>` + stroke("M-10-2.8H10M-10 2.8H10M-3.3-8.5V8.5", c, 1.8),
	code: (c) => stroke("M-9-6-2.6 0-9 6M1.5 6.5H9.5", c, 2.5),
	archive: (c) => `<rect x="-2.6" y="-10" width="2.6" height="2.6" fill="${c}"/><rect x="0" y="-7.4" width="2.6" height="2.6" fill="${c}"/><rect x="-2.6" y="-4.8" width="2.6" height="2.6" fill="${c}"/><rect x="0" y="-2.2" width="2.6" height="2.6" fill="${c}"/><rect x="-3.6" y="1.8" width="7.2" height="8" rx="1.8" fill="none" stroke="${c}" stroke-width="1.9"/>` + line(-1.4, 5.4, 2.8, c, 2),
	audio: (c) => stroke("M-3.8 6.2V-7.2L8.2-9.6V3.6", c, 2.2) + `<ellipse cx="-6.9" cy="6.3" rx="3.2" ry="2.6" fill="${c}"/><ellipse cx="5.1" cy="3.7" rx="3.2" ry="2.6" fill="${c}"/>`,
	video: (c) => `<rect x="-10.5" y="-8" width="21" height="16" rx="3.4" fill="${c}"/><path d="M-2.8-4v8l6.6-4z" fill="#fff" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/>`,
};

let made = 0;

/** A sticker is not a sheet: it is the little square of yellow paper, one corner lifting. */
function stickerIcon(size, id) {
	return (
		`<svg class="file-icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true">` +
		`<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe77a"/><stop offset="1" stop-color="#ffd23d"/></linearGradient></defs>` +
		`<path d="M12 9h40a3 3 0 0 1 3 3v29L41 55H12a3 3 0 0 1-3-3V12a3 3 0 0 1 3-3z" fill="url(#${id})" stroke="#7a5a00" stroke-opacity="0.22" stroke-width="0.8"/>` +
		`<path d="M55 41H45a4 4 0 0 0-4 4v10z" fill="#f2b705"/>` +
		(size < 30 ? "" : line(17, 20, 22, "#a37800", 2.6).replace("/>", ' opacity="0.55"/>') + line(17, 27.5, 28, "#a37800", 2.6).replace("/>", ' opacity="0.55"/>') + line(17, 35, 15, "#a37800", 2.6).replace("/>", ' opacity="0.55"/>')) +
		"</svg>"
	);
}

/**
 * The icon of a file, as the markup of one <svg>. `name` is the file's name or path; `size` its
 * width and height in px. The sheet stays white paper in the dark look, as a printed page does.
 * (`id` names the sheet's shading inside the markup: each call has its own, so many can share a page.)
 */
export function fileIcon(name, size = 64, id = `fi${++made}`) {
	const end = endingOf(name);
	const family = fileKind(name);
	if (family === "sticker") return stickerIcon(size, id);
	const { color, ink } = FAMILIES[family] ?? (end ? colorOf(end) : { color: GREY, ink: GREY });
	const small = size < 30;
	// The word is the ending's own letters, and it goes into markup: so only plain letters and
	// digits are ever written (a name is a stranger's words). It fits up to seven of them; a longer
	// or odder ending goes without, and so does a small icon.
	const word = /^[a-z0-9]{1,7}$/.test(end.slice(1)) ? end.slice(1) : "";
	const worded = !small && word.length > 0;
	let on = "";
	if (family === "other") {
		// an ending with no drawing of its own: a tag with its letters is the drawing
		if (small || !worded) on = `<g transform="translate(32 ${small ? 37 : 36}) scale(${small ? 1.6 : 1.3})">${line(-10, -6, 20, color, 3.2)}${line(-10, 0, 20)}${line(-10, 4.6, 12)}</g>`;
		else {
			const size = word.length > 5 ? 7.6 : word.length > 4 ? 8.6 : 9.8;
			const w = Math.max(20, word.length * size * 0.62 + 9);
			on = `<g transform="translate(32 26) scale(1.15)">${line(-10, -5, 20)}${line(-10, -0.4, 13)}</g><rect x="${32 - w / 2}" y="36.5" width="${w}" height="15.5" rx="4.6" fill="${color}"/><text x="32" y="47.8" text-anchor="middle" font-size="${size}" font-weight="700" fill="#fff" letter-spacing="0.2">${word}</text>`;
		}
	} else {
		const draw = DRAWINGS[family] ?? DRAWINGS.plain;
		on = `<g transform="translate(32 ${worded ? 31 : 37}) scale(${small ? 1.6 : worded ? 1.12 : 1.34})">${draw(color)}</g>`;
		if (worded) on += `<text x="32" y="55.2" text-anchor="middle" font-size="${word.length > 5 ? 7.4 : word.length > 4 ? 8.4 : 9.8}" font-weight="700" fill="${ink}" letter-spacing="0.2">${word}</text>`;
	}
	return (
		`<svg class="file-icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" font-family="-apple-system, system-ui, 'Segoe UI', sans-serif">` +
		`<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#eff1f5"/></linearGradient></defs>` +
		`<path d="M15 3h25l14 14v39a5 5 0 0 1-5 5H15a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5z" fill="url(#${id})" stroke="#1b2a4a" stroke-opacity="${small ? 0.34 : 0.2}" stroke-width="${small ? 1.5 : 0.8}"/>` +
		`<path d="M40 3v10a4 4 0 0 0 4 4h10z" fill="#dde1e9"${small ? "" : ' stroke="#1b2a4a" stroke-opacity="0.12" stroke-width="0.6" stroke-linejoin="round"'}/>` +
		on +
		"</svg>"
	);
}

/** A folder, as the markup of one <svg>: the thing itself, not the Folders app's icon. */
export function folderIcon(size = 64, id = `fo${++made}`) {
	return (
		`<svg class="file-icon" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true">` +
		`<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6cbcff"/><stop offset="1" stop-color="#3f9df3"/></linearGradient></defs>` +
		`<path d="M6 17a5 5 0 0 1 5-5h12.4c1.6 0 3 .600 4 1.8l2.6 3c.600.8 1.6 1.2 2.6 1.2H53a5 5 0 0 1 5 5v5H6z" fill="#2f8fe6"/>` +
		`<rect x="6" y="21" width="52" height="33" rx="5.6" fill="url(#${id})"/><rect x="7.5" y="21.6" width="49" height="1.7" rx="0.85" fill="#fff" opacity="0.38"/>` +
		"</svg>"
	);
}

const urls = new Map();
const asUrl = (markup) => `data:image/svg+xml,${encodeURIComponent(markup)}`;

/**
 * The same icons as the address of a picture, for a background or an <img>. This is the form to
 * use where the icon sits inside something that is read as words (a button named by its text):
 * the word on the sheet is then part of the picture, not of the text.
 */
export function fileIconUrl(name, size = 64) {
	// one address per look: the same ending at the same size is the same picture, made once
	const key = `${endingOf(name)}|${size}`;
	if (!urls.has(key)) urls.set(key, asUrl(fileIcon(name, size, "g")));
	return urls.get(key);
}
export function folderIconUrl(size = 64) {
	const key = `/|${size}`;
	if (!urls.has(key)) urls.set(key, asUrl(folderIcon(size, "g")));
	return urls.get(key);
}
