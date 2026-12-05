// The record of edits a picture carries inside its own file, so that anyone who opens it (a
// person, an agent, after a reload, on another screen) can tell what has been done to it. A PNG
// keeps it in a text chunk, a JPEG in a comment segment: both are places the formats set aside for
// notes, and every viewer skips them. A WebP keeps none.
//
// The record is a list, oldest first: [{ at: ms, by: "Ana", v: version, did: ["crop to 800 by 600", …] }]
// Bytes are Uint8Array in and out; nothing here needs a browser.

const KEY = "zimmo:edits";
const MOST = 30; // edits kept
const ROOM = 6000; // bytes of JSON at most

const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
const text = (bytes) => String.fromCharCode(...bytes);
// JSON with every character outside plain ASCII written as \uXXXX, so it fits anywhere
const pack = (list) => JSON.stringify(list).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
function fitted(list) {
	let kept = list.slice(-MOST);
	while (kept.length > 1 && pack(kept).length > ROOM) kept = kept.slice(1);
	return pack(kept).length > ROOM ? "[]" : pack(kept);
}
const unpack = (json) => {
	try {
		const list = JSON.parse(json);
		return Array.isArray(list) ? list.filter((e) => e && Array.isArray(e.did)) : [];
	} catch {
		return [];
	}
};
const join = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) (out.set(p, at), (at += p.length));
	return out;
};

/** What kind of picture these bytes are, from how they begin. */
export function sniff(b) {
	if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
	if (b.length >= 2 && b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
	if (b.length >= 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
	if (b.length >= 12 && text(b.subarray(8, 12)) === "WEBP") return "image/webp";
	return null;
}

// ── PNG: chunks of [length, type, data, crc] after an 8 byte signature ──────────

let table = null;
export function crc32(bytes) {
	table ??= Uint32Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}
const u32 = (b, at) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const be32 = (n) => Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);

function* pngChunks(b) {
	for (let at = 8; at + 12 <= b.length; ) {
		const size = u32(b, at);
		const type = text(b.subarray(at + 4, at + 8));
		if (at + 12 + size > b.length) return;
		yield { at, end: at + 12 + size, type, data: b.subarray(at + 8, at + 8 + size) };
		at += 12 + size;
	}
}
const isOurs = (chunk) => chunk.type === "tEXt" && text(chunk.data.subarray(0, KEY.length + 1)) === `${KEY}\0`;

function pngRead(b) {
	for (const chunk of pngChunks(b)) if (isOurs(chunk)) return unpack(text(chunk.data.subarray(KEY.length + 1)));
	return [];
}
function pngWrite(b, list) {
	const parts = [b.subarray(0, 8)];
	const body = ascii(`${KEY}\0${fitted(list)}`);
	const typed = join(ascii("tEXt"), body);
	const ours = join(be32(body.length), typed, be32(crc32(typed)));
	let placed = false;
	for (const chunk of pngChunks(b)) {
		if (isOurs(chunk)) continue; // the old record goes
		if (chunk.type === "IEND" && !placed) (parts.push(ours), (placed = true));
		parts.push(b.subarray(chunk.at, chunk.end));
	}
	return placed ? join(...parts) : b;
}

// ── JPEG: segments of [FF, marker, length, data] until the picture's own data starts ──

function* jpegSegments(b) {
	for (let at = 2; at + 4 <= b.length; ) {
		if (b[at] !== 0xff) return;
		const marker = b[at + 1];
		if (marker === 0xda || marker === 0xd9) return; // the scan, or the end
		const size = (b[at + 2] << 8) | b[at + 3];
		if (size < 2 || at + 2 + size > b.length) return;
		yield { at, end: at + 2 + size, marker, data: b.subarray(at + 4, at + 2 + size) };
		at += 2 + size;
	}
}
const isOurComment = (s) => s.marker === 0xfe && text(s.data.subarray(0, KEY.length + 1)) === `${KEY} `;

function jpegRead(b) {
	for (const s of jpegSegments(b)) if (isOurComment(s)) return unpack(text(s.data.subarray(KEY.length + 1)));
	return [];
}
function jpegWrite(b, list) {
	const body = ascii(`${KEY} ${fitted(list)}`);
	const ours = join(Uint8Array.of(0xff, 0xfe, (body.length + 2) >> 8, (body.length + 2) & 0xff), body);
	// the old record goes first
	const kept = [];
	let at = 0;
	for (const s of jpegSegments(b)) {
		if (!isOurComment(s)) continue;
		kept.push(b.subarray(at, s.at));
		at = s.end;
	}
	const clean = at ? join(...kept, b.subarray(at)) : b;
	// the new one sits after the leading application segments (JFIF, Exif), which readers expect first
	let cut = 2;
	for (const s of jpegSegments(clean)) {
		if (s.marker < 0xe0 || s.marker > 0xef) break;
		cut = s.end;
	}
	return join(clean.subarray(0, cut), ours, clean.subarray(cut));
}

/** The edits recorded in a picture's bytes, oldest first; an empty list when there are none or the kind keeps none. */
export function readEdits(bytes) {
	const type = sniff(bytes);
	return type === "image/png" ? pngRead(bytes) : type === "image/jpeg" ? jpegRead(bytes) : [];
}

/** The same bytes with this list as their record of edits (replacing any they had). Other kinds come back as they are. */
export function writeEdits(bytes, list) {
	const type = sniff(bytes);
	return type === "image/png" ? pngWrite(bytes, list) : type === "image/jpeg" ? jpegWrite(bytes, list) : bytes;
}

/** Bytes as base64 and back, in pieces so a large picture does not overflow the call stack. */
export function toBase64(bytes) {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	return btoa(s);
}
export const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
