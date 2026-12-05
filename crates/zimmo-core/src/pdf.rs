//! PDF files (the codec `pdf`, used by Preview).
//!
//! A PDF's state is the PDF as it came, kept once among the blobs, and beside it what people and
//! agents have put on it: `{ blob, size, type, marks, fields, turns, gone }`. The file on disk is
//! made from that state, here: the original bytes, untouched, and after them one PDF incremental
//! update that carries the marks as ordinary annotations, the filled form fields, the pages'
//! turns and the annotations taken away. So any reader shows what was marked, a signed PDF stays
//! signed (nothing above the update changes), and a highlight costs a few hundred bytes of the
//! file's log rather than a second copy of the PDF.
//!
//! Between the original bytes and the update sits one comment line that says where the original
//! ends, how long the whole file is, and the extra state itself. Reading a file back, that line
//! gives the exact state the file was written from (`lift`), so a file written here and read
//! again is no change, and a copy of a marked PDF keeps its marks as marks. A file whose length
//! no longer matches was changed by another program after we wrote it: it is then simply a PDF
//! as it came, and what we appended earlier is part of it.
//!
//! A PDF locked with a password is enciphered, and so must be what is added to it. Once the
//! person has opened it (Preview hands the Core the password it was given, kept in the Core's own
//! folder by the PDF's name among the blobs), the update is enciphered with the PDF's own key
//! and the line's state is sealed with a key made from the password. Until then nothing is
//! appended: a locked PDF never gets its marks written beside it in the clear.

use crate::error::{ZError, ZResult};
use crate::util::Rec;
use base64::Engine;
use lopdf::{dictionary, Dictionary, Document, IncrementalDocument, Object, ObjectId, Stream, StringFormat};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

/// The line between the PDF as it came and what was appended:
/// `%ZIMMO-MARKS <1, or 2 when the state is sealed> <base> <whole> <state>`.
const LINE: &[u8] = b"\n%ZIMMO-MARKS ";
const DIGITS: usize = 12;

/// Is this PDF locked? (It says so where it names how it is enciphered.)
pub fn locked(base: &[u8]) -> bool {
	base.windows(8).any(|w| w == b"/Encrypt")
}

/// Does this password open the PDF?
pub fn opens(base: &[u8], password: &str) -> bool {
	Document::load_mem_with_options(base, lopdf::LoadOptions::with_password(password)).is_ok_and(|doc| !doc.is_encrypted())
}

/// The key the line's state is sealed with, for a locked PDF: from its password and its own bytes.
fn line_key(base: &[u8], password: &str) -> [u8; 32] {
	use sha2::{Digest, Sha256};
	let mut hash = Sha256::new();
	hash.update(b"zimmo pdf marks\0");
	hash.update(password.as_bytes());
	hash.update(b"\0");
	hash.update(Sha256::digest(base));
	hash.finalize().into()
}

/// What a PDF's state holds besides the PDF itself.
pub fn extras(state: &Value) -> Map<String, Value> {
	let mut out = state.as_object().cloned().unwrap_or_default();
	for own in ["blob", "size", "type"] {
		out.shift_remove(own);
	}
	out
}

/// The file on disk for a state whose PDF is `base`. `password` is the PDF's, when it is locked and the person has opened it.
pub fn file(base: &[u8], state: &Value, password: Option<&str>) -> Vec<u8> {
	let extras = extras(state);
	if extras.is_empty() {
		return base.to_vec();
	}
	let sealed = locked(base);
	let said = Value::Object(extras.clone()).to_string();
	let payload = match (sealed, password) {
		(false, _) => said.into_bytes(),
		(true, Some(password)) => crate::sealed::seal(&line_key(base, password), "zimmo pdf marks", said.as_bytes()),
		// locked, and never opened here: the marks stay in the Core, and the file is as it came
		(true, None) => return base.to_vec(),
	};
	let mut head = base.to_vec();
	head.extend_from_slice(LINE);
	head.extend_from_slice(format!("{} {} ", if sealed { 2 } else { 1 }, base.len()).as_bytes());
	let whole_at = head.len();
	head.extend_from_slice(format!("{:0DIGITS$} ", 0).as_bytes());
	head.extend_from_slice(base64::engine::general_purpose::STANDARD.encode(payload).as_bytes());
	head.push(b'\n');
	// A PDF this library cannot take apart still keeps its marks: they ride in the line alone,
	// and Preview draws them from the state. Other readers then show the PDF without them.
	let mut out = match append(base, head.clone(), &extras, password) {
		Ok(bytes) => bytes,
		Err(why) => {
			eprintln!("[core] marks could not be written into a PDF as annotations: {}", why.message);
			head
		}
	};
	let whole = format!("{:0DIGITS$}", out.len());
	out[whole_at..whole_at + DIGITS].copy_from_slice(whole.as_bytes());
	out
}

/// A file read back: where the PDF as it came ends, and the extra state written after it. None
/// for a PDF nothing was appended to here, or one another program has changed since, or a locked
/// one whose password `password_of` (asked with the PDF as it came) does not know.
pub fn lift(bytes: &[u8], password_of: impl Fn(&[u8]) -> Option<String>) -> Option<(usize, Map<String, Value>)> {
	let at = bytes.windows(LINE.len()).rposition(|w| w == LINE)?;
	let end = at + LINE.len() + bytes[at + LINE.len()..].iter().position(|b| *b == b'\n')?;
	let line = std::str::from_utf8(&bytes[at + LINE.len()..end]).ok()?;
	let mut parts = line.split(' ');
	let (version, base, whole, state) = (parts.next()?, parts.next()?.parse::<usize>().ok()?, parts.next()?.parse::<usize>().ok()?, parts.next()?);
	if base != at || whole != bytes.len() {
		return None;
	}
	let payload = base64::engine::general_purpose::STANDARD.decode(state).ok()?;
	let text = match version {
		"1" => payload,
		"2" => crate::sealed::open(&line_key(&bytes[..at], &password_of(&bytes[..at])?), "zimmo pdf marks", &payload).ok()?,
		_ => return None,
	};
	match serde_json::from_slice::<Value>(&text).ok()? {
		Value::Object(extras) => Some((base, extras)),
		_ => None,
	}
}

fn bad(e: impl std::fmt::Display) -> ZError {
	ZError::invalid(format!("That PDF could not be read: {e}"))
}

/// The original bytes (with our line after them) and one incremental update carrying `extras`.
fn append(base: &[u8], head: Vec<u8>, extras: &Map<String, Value>, password: Option<&str>) -> ZResult<Vec<u8>> {
	// a locked PDF is read with its password; what is appended is then enciphered with its key
	let prev = match password {
		Some(password) if locked(base) => Document::load_mem_with_options(base, lopdf::LoadOptions::with_password(password)),
		_ => Document::load_mem(base),
	}
	.map_err(bad)?;
	if prev.is_encrypted() {
		return Err(ZError::invalid("That PDF is locked, and its password is not known here"));
	}
	let pages: BTreeMap<u32, ObjectId> = prev.get_pages().values().map(|id| (id.0, *id)).collect();
	let mut inc = IncrementalDocument::create_from(head, prev);

	// marks, page by page, in the order they were made
	let mut by_page: BTreeMap<u32, Vec<(&String, &Value)>> = BTreeMap::new();
	if let Some(marks) = extras.get("marks").and_then(Value::as_object) {
		for (id, mark) in marks {
			if let Some(page) = mark.get("p").and_then(Value::as_u64).map(|p| p as u32).filter(|p| pages.contains_key(p)) {
				by_page.entry(page).or_default().push((id, mark));
			}
		}
	}
	for marks in by_page.values_mut() {
		marks.sort_by(|a, b| (a.1.i("at"), a.0).cmp(&(b.1.i("at"), b.0)));
	}
	let gone: BTreeSet<u32> = extras.get("gone").and_then(Value::as_object).map(|g| g.keys().filter_map(|k| k.parse().ok()).collect()).unwrap_or_default();
	let turns: BTreeMap<u32, i64> = extras.get("turns").and_then(Value::as_object).map(|t| t.iter().filter_map(|(k, v)| Some((k.parse().ok()?, v.as_i64()?))).collect()).unwrap_or_default();

	let touched: BTreeSet<u32> = by_page.keys().chain(turns.keys()).copied().filter(|p| pages.contains_key(p)).collect();
	let with_gone: Vec<u32> = if gone.is_empty() { vec![] } else { pages.keys().copied().collect() };
	for page in touched.iter().chain(with_gone.iter()) {
		let page_id = pages[page];
		let before = annots_of(inc.get_prev_documents(), page_id);
		let mut list: Vec<Object> = before.iter().filter(|o| !matches!(o, Object::Reference(id) if gone.contains(&id.0))).cloned().collect();
		let dropped = list.len() != before.len();
		let mut added = false;
		for (id, mark) in by_page.get(page).map(Vec::as_slice).unwrap_or_default() {
			if let Some(annot) = annotation(&mut inc.new_document, page_id, id, mark) {
				list.push(inc.new_document.add_object(annot).into());
				added = true;
			}
		}
		let turn = turns.get(page).copied().filter(|t| t.rem_euclid(360) != 0 && t % 90 == 0);
		if !added && !dropped && turn.is_none() {
			continue;
		}
		let was = turn.map(|_| inherited(inc.get_prev_documents(), page_id, b"Rotate").and_then(|o| o.as_i64().ok()).unwrap_or(0));
		inc.opt_clone_object_to_new_document(page_id).map_err(bad)?;
		let dict = inc.new_document.get_object_mut(page_id).and_then(Object::as_dict_mut).map_err(bad)?;
		if added || dropped {
			dict.set("Annots", list);
		}
		if let (Some(turn), Some(was)) = (turn, was) {
			dict.set("Rotate", (was + turn).rem_euclid(360));
		}
	}

	if let Some(fields) = extras.get("fields").and_then(Value::as_object).filter(|f| !f.is_empty()) {
		fill(&mut inc, fields)?;
	}

	let mut out = Vec::new();
	inc.save_to(&mut out).map_err(bad)?;
	Ok(out)
}

/// A page's annotations as they are in the PDF as it came.
fn annots_of(doc: &Document, page: ObjectId) -> Vec<Object> {
	let Ok(dict) = doc.get_dictionary(page) else { return vec![] };
	match dict.get(b"Annots") {
		Ok(Object::Array(list)) => list.clone(),
		Ok(Object::Reference(id)) => doc.get_object(*id).and_then(Object::as_array).cloned().unwrap_or_default(),
		_ => vec![],
	}
}

/// A page's own value for a key, or the one it inherits from the page tree.
fn inherited(doc: &Document, page: ObjectId, key: &[u8]) -> Option<Object> {
	let mut at = page;
	for _ in 0..32 {
		let dict = doc.get_dictionary(at).ok()?;
		if let Ok(value) = dict.get(key) {
			return doc.dereference(value).ok().map(|(_, o)| o.clone());
		}
		at = dict.get(b"Parent").and_then(Object::as_reference).ok()?;
	}
	None
}

// ── one mark, as an annotation ───────────────────────────────────────────────

fn num(v: f64) -> Object {
	Object::Real(v as f32)
}
fn nums(list: &[f64]) -> Object {
	Object::Array(list.iter().map(|v| num(*v)).collect())
}
/// A number as a content stream writes it: short, never in exponent form.
fn n(v: f64) -> String {
	let s = format!("{v:.2}");
	s.trim_end_matches('0').trim_end_matches('.').to_string()
}
fn floats(v: Option<&Value>) -> Vec<f64> {
	v.and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_f64).collect()).unwrap_or_default()
}
/// "#rrggbb" as three numbers from 0 to 1.
fn rgb(hex: Option<&str>) -> Option<[f64; 3]> {
	let hex = hex?.strip_prefix('#')?;
	if hex.len() < 6 {
		return None;
	}
	let part = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok().map(|v| v as f64 / 255.0);
	Some([part(0)?, part(2)?, part(4)?])
}
fn bounds(points: &[f64], pad: f64) -> [f64; 4] {
	let (mut x1, mut y1, mut x2, mut y2) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
	for xy in points.chunks_exact(2) {
		x1 = x1.min(xy[0]);
		y1 = y1.min(xy[1]);
		x2 = x2.max(xy[0]);
		y2 = y2.max(xy[1]);
	}
	[x1 - pad, y1 - pad, x2 + pad, y2 + pad]
}
/// Text as a PDF text string: plain when it is ASCII, else UTF-16 with its mark.
fn text(s: &str) -> Object {
	if s.is_ascii() {
		return Object::String(s.as_bytes().to_vec(), StringFormat::Literal);
	}
	let mut bytes = vec![0xfe, 0xff];
	for unit in s.encode_utf16() {
		bytes.extend_from_slice(&unit.to_be_bytes());
	}
	Object::String(bytes, StringFormat::Hexadecimal)
}
/// A moment as a PDF date.
fn date(ms: i64) -> String {
	let secs = ms.div_euclid(1000);
	let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
	// days since 1970 to a calendar date (the civil-from-days rule)
	let z = days + 719_468;
	let era = z.div_euclid(146_097);
	let doe = z.rem_euclid(146_097);
	let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
	let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
	let mp = (5 * doy + 2) / 153;
	let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
	let y = yoe + era * 400 + i64::from(m <= 2);
	format!("D:{y:04}{m:02}{d:02}{:02}{:02}{:02}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// What draws a mark: the stream's operators, and what it needs by name.
struct Look {
	ops: String,
	bbox: [f64; 4],
	/// drawn multiplied over the page, as a highlighter is
	multiply: bool,
	opacity: f64,
	font: Option<Dictionary>,
}

/// One mark as an annotation dictionary with its appearance, or None for a mark this cannot draw.
fn annotation(doc: &mut Document, page: ObjectId, id: &str, mark: &Value) -> Option<Dictionary> {
	let kind = mark.s("k");
	let color = rgb(mark.opt_s("c")).unwrap_or([1.0, 0.8, 0.0]);
	let width = mark.get("w").and_then(Value::as_f64).unwrap_or(1.5).clamp(0.25, 40.0);
	let opacity = mark.get("o").and_then(Value::as_f64).unwrap_or(1.0).clamp(0.05, 1.0);
	let paint = format!("{} {} {}", n(color[0]), n(color[1]), n(color[2]));
	let mut dict = dictionary! { "Type" => "Annot", "F" => 4, "P" => page, "NM" => text(id), "C" => nums(&color) };
	if let Some(who) = mark.opt_s("as").or(mark.opt_s("by")) {
		dict.set("T", text(who));
	}
	if mark.i("at") > 0 {
		dict.set("M", Object::string_literal(date(mark.i("at"))));
	}
	if let Some(note) = mark.opt_s("note").filter(|t| !t.is_empty()) {
		dict.set("Contents", text(note));
	}
	if opacity < 1.0 {
		dict.set("CA", num(opacity));
	}

	let look = match kind {
		"highlight" | "underline" | "strike" => {
			let quads: Vec<Vec<f64>> = mark.list("q").iter().map(|q| floats(Some(q))).filter(|q| q.len() == 8).collect();
			if quads.is_empty() {
				return None;
			}
			let all: Vec<f64> = quads.iter().flatten().copied().collect();
			dict.set("Subtype", match kind {
				"highlight" => "Highlight",
				"underline" => "Underline",
				_ => "StrikeOut",
			});
			dict.set("QuadPoints", nums(&all));
			let mut ops = String::new();
			for q in &quads {
				// a quad is its top left, top right, bottom left, bottom right
				if kind == "highlight" {
					ops += &format!("{paint} rg {} {} m {} {} l {} {} l {} {} l h f\n", n(q[0]), n(q[1]), n(q[2]), n(q[3]), n(q[6]), n(q[7]), n(q[4]), n(q[5]));
				} else {
					let up = if kind == "underline" { 0.08 } else { 0.42 };
					let (ax, ay, bx, by) = (q[4] + (q[0] - q[4]) * up, q[5] + (q[1] - q[5]) * up, q[6] + (q[2] - q[6]) * up, q[7] + (q[3] - q[7]) * up);
					let tall = ((q[0] - q[4]).powi(2) + (q[1] - q[5]).powi(2)).sqrt();
					ops += &format!("{paint} RG {} w {} {} m {} {} l S\n", n((tall / 14.0).clamp(0.6, 2.0)), n(ax), n(ay), n(bx), n(by));
				}
			}
			Look { ops, bbox: bounds(&all, 1.0), multiply: kind == "highlight", opacity, font: None }
		}
		"ink" => {
			let paths: Vec<Vec<f64>> = mark.list("paths").iter().map(|p| floats(Some(p))).filter(|p| p.len() >= 2).collect();
			if paths.is_empty() {
				return None;
			}
			dict.set("Subtype", "Ink");
			dict.set("InkList", Object::Array(paths.iter().map(|p| nums(p)).collect()));
			dict.set("BS", dictionary! { "W" => num(width), "S" => "S" });
			let mut ops = format!("{paint} RG {} w 1 J 1 j\n", n(width));
			for p in &paths {
				ops += &format!("{} {} m ", n(p[0]), n(p[1]));
				if p.len() == 2 {
					// a dot: a line to itself, drawn by its round ends
					ops += &format!("{} {} l ", n(p[0]), n(p[1]));
				}
				for xy in p[2..].chunks_exact(2) {
					ops += &format!("{} {} l ", n(xy[0]), n(xy[1]));
				}
				ops += "S\n";
			}
			let all: Vec<f64> = paths.iter().flatten().copied().collect();
			Look { ops, bbox: bounds(&all, width), multiply: mark.b("mul"), opacity, font: None }
		}
		"rect" | "ellipse" => {
			let r = floats(mark.get("r"));
			if r.len() != 4 {
				return None;
			}
			let (x1, y1, x2, y2) = (r[0].min(r[2]), r[1].min(r[3]), r[0].max(r[2]), r[1].max(r[3]));
			dict.set("Subtype", if kind == "rect" { "Square" } else { "Circle" });
			dict.set("BS", dictionary! { "W" => num(width), "S" => "S" });
			let fill = rgb(mark.opt_s("fill"));
			if let Some(fill) = fill {
				dict.set("IC", nums(&fill));
			}
			let half = width / 2.0;
			let (ix1, iy1, ix2, iy2) = (x1 + half, y1 + half, (x2 - half).max(x1 + half), (y2 - half).max(y1 + half));
			let mut ops = format!("{paint} RG {} w\n", n(width));
			if let Some(f) = fill {
				ops += &format!("{} {} {} rg\n", n(f[0]), n(f[1]), n(f[2]));
			}
			if kind == "rect" {
				ops += &format!("{} {} {} {} re ", n(ix1), n(iy1), n(ix2 - ix1), n(iy2 - iy1));
			} else {
				// an ellipse as four curves
				let (cx, cy, rx, ry) = ((ix1 + ix2) / 2.0, (iy1 + iy2) / 2.0, (ix2 - ix1) / 2.0, (iy2 - iy1) / 2.0);
				let (kx, ky) = (rx * 0.552_284_75, ry * 0.552_284_75);
				ops += &format!("{} {} m ", n(cx + rx), n(cy));
				ops += &format!("{} {} {} {} {} {} c ", n(cx + rx), n(cy + ky), n(cx + kx), n(cy + ry), n(cx), n(cy + ry));
				ops += &format!("{} {} {} {} {} {} c ", n(cx - kx), n(cy + ry), n(cx - rx), n(cy + ky), n(cx - rx), n(cy));
				ops += &format!("{} {} {} {} {} {} c ", n(cx - rx), n(cy - ky), n(cx - kx), n(cy - ry), n(cx), n(cy - ry));
				ops += &format!("{} {} {} {} {} {} c h ", n(cx + kx), n(cy - ry), n(cx + rx), n(cy - ky), n(cx + rx), n(cy));
			}
			ops += if fill.is_some() { "B\n" } else { "S\n" };
			dict.set("Rect", nums(&[x1, y1, x2, y2]));
			Look { ops, bbox: [x1, y1, x2, y2], multiply: false, opacity, font: None }
		}
		"line" | "arrow" => {
			let l = floats(mark.get("l"));
			if l.len() != 4 {
				return None;
			}
			dict.set("Subtype", "Line");
			dict.set("L", nums(&l));
			dict.set("BS", dictionary! { "W" => num(width), "S" => "S" });
			let mut ops = format!("{paint} RG {} w 1 J 1 j\n{} {} m {} {} l S\n", n(width), n(l[0]), n(l[1]), n(l[2]), n(l[3]));
			let reach = (width * 4.0).max(8.0);
			if kind == "arrow" {
				dict.set("LE", vec![Object::Name(b"None".to_vec()), Object::Name(b"OpenArrow".to_vec())]);
				let back = (l[1] - l[3]).atan2(l[0] - l[2]);
				for side in [-0.45_f64, 0.45] {
					ops += &format!("{} {} m {} {} l S\n", n(l[2] + reach * (back + side).cos()), n(l[3] + reach * (back + side).sin()), n(l[2]), n(l[3]));
				}
			}
			Look { ops, bbox: bounds(&l, reach + width), multiply: false, opacity, font: None }
		}
		"text" => {
			let r = floats(mark.get("r"));
			if r.len() != 4 {
				return None;
			}
			let (x1, y1, x2, y2) = (r[0].min(r[2]), r[1].min(r[3]), r[0].max(r[2]), r[1].max(r[3]));
			let size = mark.get("size").and_then(Value::as_f64).unwrap_or(12.0).clamp(4.0, 144.0);
			let words = mark.s("text");
			dict.set("Subtype", "FreeText");
			dict.set("Contents", text(words));
			dict.set("DA", Object::string_literal(format!("{paint} rg /Helv {} Tf", n(size))));
			dict.set("Rect", nums(&[x1, y1, x2, y2]));
			dict.remove(b"C"); // on text a colour here would be a filled background
			let given: Vec<String> = mark.strings("lines");
			let lines: Vec<&str> = if given.is_empty() { words.split('\n').collect() } else { given.iter().map(String::as_str).collect() };
			let Some((font, show)) = typeface(&lines.concat()) else {
				// letters no font named here can show: the reader draws the words from Contents
				dict.set("Rect", nums(&[x1, y1, x2, y2]));
				return Some(dict);
			};
			let mut ops = format!("BT {paint} rg /F {} Tf {} TL {} {} Td\n", n(size), n(size * 1.25), n(x1 + 2.0), n(y2 - 2.0 - size * 0.95));
			for (at, line) in lines.iter().enumerate() {
				if at > 0 {
					ops += "T* ";
				}
				ops += &format!("{} Tj\n", show(line));
			}
			ops += "ET\n";
			Look { ops, bbox: [x1, y1, x2, y2], multiply: false, opacity, font: Some(font) }
		}
		"note" => {
			let r = floats(mark.get("r"));
			if r.len() < 2 {
				return None;
			}
			let (x, y, s) = (r[0], r[1], 20.0);
			dict.set("Subtype", "Text");
			dict.set("Name", "Comment");
			dict.set("Rect", nums(&[x, y, x + s, y + s]));
			dict.set("F", 28); // shown at one size and upright, whatever the zoom or the page's turn
			// a small speech bubble with three lines in it
			let mut ops = format!("{paint} rg 0.25 G 0.6 w\n");
			ops += &format!("{} {} m {} {} l {} {} l {} {} l {} {} l {} {} l {} {} l h B\n", n(x + 1.0), n(y + 6.0), n(x + 1.0), n(y + 19.0), n(x + 19.0), n(y + 19.0), n(x + 19.0), n(y + 6.0), n(x + 9.0), n(y + 6.0), n(x + 5.0), n(y + 1.0), n(x + 5.0), n(y + 6.0));
			for row in [15.5, 12.5, 9.5] {
				ops += &format!("{} {} m {} {} l S\n", n(x + 4.0), n(y + row), n(x + 16.0), n(y + row));
			}
			Look { ops, bbox: [x, y, x + s, y + s], multiply: false, opacity, font: None }
		}
		_ => return None,
	};

	if !dict.has(b"Rect") {
		dict.set("Rect", nums(&look.bbox));
	}
	let mut resources = Dictionary::new();
	if look.multiply || look.opacity < 1.0 {
		let mut state = dictionary! { "Type" => "ExtGState", "CA" => num(look.opacity), "ca" => num(look.opacity) };
		if look.multiply {
			state.set("BM", "Multiply");
		}
		resources.set("ExtGState", dictionary! { "G" => state });
	}
	if let Some(font) = look.font {
		let font = doc.add_object(font);
		resources.set("Font", dictionary! { "F" => font });
	}
	let ops = if resources.has(b"ExtGState") { format!("/G gs\n{}", look.ops) } else { look.ops };
	let form = dictionary! { "Type" => "XObject", "Subtype" => "Form", "FormType" => 1, "BBox" => nums(&look.bbox), "Resources" => resources };
	let stream = doc.add_object(Stream::new(form, ops.into_bytes()));
	dict.set("AP", dictionary! { "N" => stream });
	Some(dict)
}

/// The typographic marks a standard PDF font has outside Latin-1, and their codes there.
const WIN: [(char, u8); 11] = [('€', 0x80), ('…', 0x85), ('‘', 0x91), ('’', 0x92), ('“', 0x93), ('”', 0x94), ('•', 0x95), ('–', 0x96), ('—', 0x97), ('™', 0x99), ('‚', 0x82)];

type Show = Box<dyn Fn(&str) -> String>;

/// A font every reader has for these words, and how a line is written in it: Helvetica for
/// Western text; for Chinese, Japanese and Korean, one of the fonts readers stand in for
/// themselves (named, not carried). None when the words need something else.
fn typeface(words: &str) -> Option<(Dictionary, Show)> {
	let western = |c: char| (c as u32) < 0x100 && !(0x80..0xa0).contains(&(c as u32)) || WIN.iter().any(|(w, _)| *w == c);
	if words.chars().all(|c| western(c) || c == '\t') {
		let font = dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding" };
		let show: Show = Box::new(|line: &str| {
			let mut out = String::from("(");
			for c in line.chars() {
				let code = WIN.iter().find(|(w, _)| *w == c).map(|(_, b)| *b).unwrap_or(if c == '\t' { b' ' } else { c as u32 as u8 });
				match code {
					b'(' | b')' | b'\\' => out += &format!("\\{}", code as char),
					32..=126 => out.push(code as char),
					_ => out += &format!("\\{code:03o}"),
				}
			}
			out + ")"
		});
		return Some((font, show));
	}
	let has = |from: u32, to: u32| words.chars().any(|c| (from..=to).contains(&(c as u32)));
	let east = |c: char| {
		let u = c as u32;
		u < 0x80 || (0x2000..=0x206f).contains(&u) || (0x3000..=0x30ff).contains(&u) || (0x3400..=0x9fff).contains(&u) || (0xac00..=0xd7af).contains(&u) || (0xff00..=0xffef).contains(&u)
	};
	if !words.chars().all(east) {
		return None;
	}
	let (name, map, ordering, supplement) = if has(0x3040, 0x30ff) {
		("HeiseiKakuGo-W5", "UniJIS-UCS2-H", "Japan1", 2)
	} else if has(0xac00, 0xd7af) {
		("HYGoThic-Medium", "UniKS-UCS2-H", "Korea1", 1)
	} else {
		("STSong-Light", "UniGB-UCS2-H", "GB1", 2)
	};
	let descriptor = dictionary! { "Type" => "FontDescriptor", "FontName" => name, "Flags" => 6, "FontBBox" => vec![(-25).into(), (-254).into(), 1000.into(), 880.into()], "ItalicAngle" => 0, "Ascent" => 880, "Descent" => -120, "CapHeight" => 880, "StemV" => 93 };
	let inner = dictionary! { "Type" => "Font", "Subtype" => "CIDFontType0", "BaseFont" => name, "CIDSystemInfo" => dictionary! { "Registry" => Object::string_literal("Adobe"), "Ordering" => Object::string_literal(ordering), "Supplement" => supplement }, "FontDescriptor" => descriptor, "DW" => 1000 };
	let font = dictionary! { "Type" => "Font", "Subtype" => "Type0", "BaseFont" => name, "Encoding" => map, "DescendantFonts" => vec![Object::Dictionary(inner)] };
	let show: Show = Box::new(|line: &str| format!("<{}>", line.encode_utf16().map(|u| format!("{u:04X}")).collect::<String>()));
	Some((font, show))
}

// ── form fields ──────────────────────────────────────────────────────────────

/// Writes the values of filled form fields: each field's value, the tick of each box, and a
/// word to the reader to draw the fields again from their values.
fn fill(inc: &mut IncrementalDocument, values: &Map<String, Value>) -> ZResult<()> {
	/// One field to write: its object, whether it is a tick box, and the boxes that show it (each with the name it has when on).
	struct Field {
		name: String,
		id: ObjectId,
		ticks: bool,
		boxes: Vec<(ObjectId, Option<Vec<u8>>)>,
	}
	// first, what the PDF has: every field by its whole name ("form.person.name")
	let (form_id, form, catalog_id, fields) = {
		let prev = inc.get_prev_documents();
		let Ok(catalog) = prev.catalog() else { return Ok(()) };
		let Some((form_id, form)) = catalog.get(b"AcroForm").ok().and_then(|o| prev.dereference(o).ok()).and_then(|(id, o)| Some((id, o.as_dict().ok()?.clone()))) else { return Ok(()) };
		let refs = |dict: &Dictionary, key: &[u8]| -> Vec<ObjectId> { dict.get(key).ok().and_then(|o| prev.dereference(o).ok()).and_then(|(_, o)| o.as_array().ok()).map(|a| a.iter().filter_map(|o| o.as_reference().ok()).collect()).unwrap_or_default() };
		// the name a tick box has when it is on: the one key of its pictures that is not Off
		let on_of = |id: ObjectId| -> Option<Vec<u8>> {
			let pictures = prev.get_dictionary(id).ok()?.get(b"AP").ok().and_then(|o| prev.dereference(o).ok())?.1.as_dict().ok()?;
			let normal = pictures.get(b"N").ok().and_then(|o| prev.dereference(o).ok())?.1.as_dict().ok()?;
			normal.iter().map(|(k, _)| k.clone()).find(|k| k != b"Off")
		};
		let mut fields: Vec<Field> = vec![];
		let mut walk: Vec<(ObjectId, String)> = refs(&form, b"Fields").into_iter().map(|id| (id, String::new())).collect();
		let mut seen = BTreeSet::new();
		while let Some((id, parent)) = walk.pop() {
			if !seen.insert(id) {
				continue;
			}
			let Ok(dict) = prev.get_dictionary(id) else { continue };
			let part = dict.get(b"T").ok().and_then(|o| o.as_str().ok()).map(decode);
			let name = match (&part, parent.is_empty()) {
				(Some(part), true) => part.clone(),
				(Some(part), false) => format!("{parent}.{part}"),
				(None, _) => parent.clone(),
			};
			let kids = refs(dict, b"Kids");
			let named: Vec<ObjectId> = kids.iter().copied().filter(|k| prev.get_dictionary(*k).is_ok_and(|d| d.has(b"T"))).collect();
			if part.is_some() && named.is_empty() && values.contains_key(&name) {
				let ticks = inherited_field(prev, id, b"FT").and_then(|o| o.as_name().ok()) == Some(b"Btn".as_slice());
				let boxes = if kids.is_empty() { vec![id] } else { kids.clone() };
				fields.push(Field { name: name.clone(), id, ticks, boxes: boxes.into_iter().map(|b| (b, on_of(b))).collect() });
			}
			walk.extend(named.into_iter().map(|k| (k, name.clone())));
		}
		let catalog_id = prev.trailer.get(b"Root").and_then(Object::as_reference).map_err(bad)?;
		(form_id, form, catalog_id, fields)
	};
	if fields.is_empty() {
		return Ok(());
	}
	// then the update: each field's value, and each box's state
	let change = |inc: &mut IncrementalDocument, id: ObjectId, f: &dyn Fn(&mut Dictionary)| -> ZResult<()> {
		inc.opt_clone_object_to_new_document(id).map_err(bad)?;
		f(inc.new_document.get_object_mut(id).and_then(Object::as_dict_mut).map_err(bad)?);
		Ok(())
	};
	for field in &fields {
		let value = &values[&field.name];
		if field.ticks {
			// a tick box or a set of them: the value is the name of the box that is on
			let want: Option<Vec<u8>> = match value {
				Value::Bool(true) => Some(field.boxes.iter().find_map(|(_, on)| on.clone()).unwrap_or(b"Yes".to_vec())),
				Value::String(s) if !s.is_empty() && s != "Off" => Some(s.as_bytes().to_vec()),
				_ => None,
			};
			let named = want.clone().unwrap_or(b"Off".to_vec());
			change(inc, field.id, &|d| d.set("V", Object::Name(named.clone())))?;
			for (id, on) in &field.boxes {
				let state = if want.is_some() && *on == want { want.clone().unwrap_or_default() } else { b"Off".to_vec() };
				change(inc, *id, &|d| d.set("AS", Object::Name(state.clone())))?;
			}
		} else {
			let words = match value {
				Value::String(s) => s.clone(),
				Value::Null => String::new(),
				other => other.to_string(),
			};
			change(inc, field.id, &|d| d.set("V", text(&words)))?;
			for (id, _) in &field.boxes {
				// the old picture of the field no longer shows its value: the reader draws a new one
				change(inc, *id, &|d| {
					d.remove(b"AP");
				})?;
			}
		}
	}
	let mut form = form;
	form.set("NeedAppearances", true);
	match form_id {
		Some(id) => inc.new_document.set_object(id, form),
		None => change(inc, catalog_id, &|d| d.set("AcroForm", form.clone()))?,
	}
	Ok(())
}

fn inherited_field<'a>(doc: &'a Document, field: ObjectId, key: &[u8]) -> Option<&'a Object> {
	let mut at = field;
	for _ in 0..32 {
		let dict = doc.get_dictionary(at).ok()?;
		if let Ok(value) = dict.get(key) {
			return doc.dereference(value).ok().map(|(_, o)| o);
		}
		at = dict.get(b"Parent").and_then(Object::as_reference).ok()?;
	}
	None
}

/// A PDF text string as text: UTF-16 when it carries the mark, else one byte a letter.
fn decode(bytes: &[u8]) -> String {
	if bytes.starts_with(&[0xfe, 0xff]) {
		let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|p| u16::from_be_bytes([p[0], p[1]])).collect();
		return String::from_utf16_lossy(&units);
	}
	bytes.iter().map(|b| *b as char).collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	/// A PDF of two blank pages, written by the library itself.
	fn two_pages() -> Vec<u8> {
		let mut doc = Document::with_version("1.5");
		let pages_id = doc.new_object_id();
		let mut kids = vec![];
		for _ in 0..2 {
			let content = doc.add_object(Stream::new(dictionary! {}, b"BT ET".to_vec()));
			kids.push(doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages_id, "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()], "Contents" => content }).into());
		}
		doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => 2 }));
		let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
		doc.trailer.set("Root", catalog);
		let mut out = Vec::new();
		doc.save_to(&mut out).unwrap();
		out
	}
	fn first_page(bytes: &[u8]) -> u32 {
		Document::load_mem(bytes).unwrap().get_pages()[&1].0
	}

	#[test]
	fn a_pdf_with_nothing_on_it_is_written_as_it_came() {
		let base = two_pages();
		assert_eq!(file(&base, &json!({ "blob": "x", "size": 1, "type": "application/pdf" }), None), base);
		assert!(lift(&base, |_| None).is_none());
	}

	#[test]
	fn marks_are_appended_and_the_original_bytes_are_untouched() {
		let base = two_pages();
		let p = first_page(&base);
		let state = json!({ "blob": "x", "size": base.len(), "type": "application/pdf", "marks": {
			"m1": { "p": p, "k": "highlight", "c": "#ffd60a", "q": [[100, 620, 300, 620, 100, 600, 300, 600]], "note": "why this matters", "as": "Ana", "at": 1_764_800_000_000_i64 },
			"m2": { "p": p, "k": "ink", "c": "#ff3b30", "w": 2, "paths": [[50, 50, 60, 70, 80, 60]] },
			"m3": { "p": p, "k": "text", "c": "#1d1d1f", "r": [100, 400, 300, 440], "text": "Check “this”\nsecond line", "size": 12 },
			"m4": { "p": p, "k": "arrow", "c": "#007aff", "w": 2, "l": [100, 300, 200, 350] },
			"m5": { "p": p, "k": "rect", "c": "#34c759", "w": 2, "r": [300, 300, 400, 380], "fill": "#e8ffe8" },
			"m6": { "p": p, "k": "ellipse", "c": "#34c759", "w": 2, "r": [420, 300, 520, 380] },
			"m7": { "p": p, "k": "note", "c": "#ffd60a", "r": [500, 700], "note": "A sticky note" },
			"m8": { "p": p, "k": "underline", "c": "#ff3b30", "q": [[100, 520, 300, 520, 100, 500, 300, 500]] },
			"m9": { "p": p, "k": "text", "c": "#1d1d1f", "r": [100, 200, 300, 240], "text": "中文批注 and more", "size": 12 },
			"lost": { "p": 99999, "k": "ink", "paths": [[1, 1, 2, 2]] }
		} });
		let out = file(&base, &state, None);
		assert!(out.starts_with(&base));
		assert!(out.len() > base.len());
		let read = Document::load_mem(&out).unwrap();
		let page = read.get_pages()[&1];
		let annots = read.get_page_annotations(page).unwrap();
		let kinds: Vec<String> = annots.iter().map(|a| String::from_utf8_lossy(a.get(b"Subtype").unwrap().as_name().unwrap()).to_string()).collect();
		// in the order they were made: those with no time first, by name, then the dated one
		assert_eq!(kinds, ["Ink", "FreeText", "Line", "Square", "Circle", "Text", "Underline", "FreeText", "Highlight"]);
		assert!(annots.iter().all(|a| a.has(b"AP") && a.has(b"Rect")));
		assert_eq!(read.get_page_annotations(read.get_pages()[&2]).unwrap().len(), 0);
		if let Ok(dir) = std::env::var("ZIMMO_PDF_OUT") {
			std::fs::write(std::path::Path::new(&dir).join("marks.pdf"), &out).unwrap();
		}
	}

	#[test]
	fn a_file_read_back_gives_the_state_it_was_written_from() {
		let base = two_pages();
		let p = first_page(&base);
		let state = json!({ "blob": "x", "size": 1, "type": "application/pdf", "marks": { "m1": { "p": p, "k": "ink", "c": "#ff3b30", "w": 1.5, "paths": [[50.25, 50, 60, 70.125]] } }, "turns": { p.to_string(): 90 } });
		let out = file(&base, &state, None);
		let (at, extras) = lift(&out, |_| None).expect("our own file");
		assert_eq!(at, base.len());
		assert_eq!(Value::Object(extras), json!({ "marks": state["marks"], "turns": state["turns"] }));
		// and the page is turned
		let read = Document::load_mem(&out).unwrap();
		assert_eq!(read.get_dictionary(read.get_pages()[&1]).unwrap().get(b"Rotate").unwrap().as_i64().unwrap(), 90);
	}

	#[test]
	fn a_file_another_program_appended_to_is_a_pdf_as_it_came() {
		let base = two_pages();
		let p = first_page(&base);
		let mut out = file(&base, &json!({ "blob": "x", "marks": { "m1": { "p": p, "k": "ink", "paths": [[1, 1, 2, 2]] } } }), None);
		out.extend_from_slice(b"\n% something else wrote here\n");
		assert!(lift(&out, |_| None).is_none());
	}

	#[test]
	fn an_annotation_of_the_pdf_can_be_taken_away() {
		let base = two_pages();
		let p = first_page(&base);
		let once = file(&base, &json!({ "blob": "x", "marks": { "m1": { "p": p, "k": "ink", "paths": [[1, 1, 2, 2]] }, "m2": { "p": p, "k": "ink", "paths": [[5, 5, 9, 9]] } } }), None);
		// that file, taken as a PDF from elsewhere: its two annotations are its own now
		let read = Document::load_mem(&once).unwrap();
		let first = annots_of(&read, read.get_pages()[&1])[0].as_reference().unwrap().0;
		let twice = file(&once, &json!({ "blob": "y", "gone": { first.to_string(): true } }), None);
		let read = Document::load_mem(&twice).unwrap();
		assert_eq!(read.get_page_annotations(read.get_pages()[&1]).unwrap().len(), 1);
	}

	#[test]
	fn a_file_that_is_not_a_pdf_keeps_its_marks_in_the_line() {
		let base = b"not a pdf at all".to_vec();
		let state = json!({ "blob": "x", "marks": { "m1": { "p": 3, "k": "ink", "paths": [[1, 1, 2, 2]] } } });
		let out = file(&base, &state, None);
		let (at, extras) = lift(&out, |_| None).unwrap();
		assert_eq!((at, Value::Object(extras)), (base.len(), json!({ "marks": state["marks"] })));
	}

	/// A small PDF locked with the password "tram28" (made by the Preview check's fixtures).
	const LOCKED: &[u8] = include_bytes!("../tests/data/locked.pdf");

	#[test]
	fn a_locked_pdf_never_opened_here_is_written_as_it_came() {
		assert!(locked(LOCKED) && !locked(&two_pages()));
		assert!(opens(LOCKED, "tram28") && !opens(LOCKED, "wrong"));
		let p = Document::load_mem_with_options(LOCKED, lopdf::LoadOptions::with_password("tram28")).unwrap().get_pages()[&1].0;
		let state = json!({ "blob": "x", "marks": { "m1": { "p": p, "k": "highlight", "c": "#ffd60a", "q": [[48, 420, 330, 420, 48, 407, 330, 407]], "text": "a secret passage", "note": "private" } } });
		// its marks are not put beside it in the clear
		assert_eq!(file(LOCKED, &state, None), LOCKED);
	}

	#[test]
	fn a_locked_pdf_opened_here_gets_its_marks_enciphered_with_it() {
		let p = Document::load_mem_with_options(LOCKED, lopdf::LoadOptions::with_password("tram28")).unwrap().get_pages()[&1].0;
		let state = json!({ "blob": "x", "marks": { "m1": { "p": p, "k": "highlight", "c": "#ffd60a", "q": [[48, 420, 330, 420, 48, 407, 330, 407]], "text": "a secret passage", "note": "private words" } } });
		let out = file(LOCKED, &state, Some("tram28"));
		assert!(out.starts_with(LOCKED) && out.len() > LOCKED.len());
		// nothing of the marks can be read in what was added
		let added = &out[LOCKED.len()..];
		for clear in ["private words", "a secret passage"] {
			assert!(!added.windows(clear.len()).any(|w| w == clear.as_bytes()), "{clear} is not written in the clear");
			let coded = base64::engine::general_purpose::STANDARD.encode(clear);
			assert!(!added.windows(coded.len() - 4).any(|w| w == &coded.as_bytes()[..coded.len() - 4]));
		}
		// with the password the PDF opens with its annotation, and the state comes back
		let read = Document::load_mem_with_options(&out, lopdf::LoadOptions::with_password("tram28")).unwrap();
		let annots = read.get_page_annotations(read.get_pages()[&1]).unwrap();
		assert!(annots.iter().any(|a| a.get(b"Subtype").unwrap().as_name().unwrap() == b"Highlight"));
		let (at, extras) = lift(&out, |_| Some("tram28".into())).expect("lifted with its password");
		assert_eq!((at, Value::Object(extras)), (LOCKED.len(), json!({ "marks": state["marks"] })));
		// without it the file is a PDF as it came
		assert!(lift(&out, |_| None).is_none());
		assert!(lift(&out, |_| Some("wrong".into())).is_none());
		if let Ok(dir) = std::env::var("ZIMMO_PDF_OUT") {
			std::fs::write(std::path::Path::new(&dir).join("locked-marks.pdf"), &out).unwrap();
		}
	}

	#[test]
	fn dates_are_written_as_a_pdf_writes_them() {
		assert_eq!(date(0), "D:19700101000000Z");
		assert_eq!(date(1_764_806_400_000), "D:20251204000000Z");
	}
}
