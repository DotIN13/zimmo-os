//! The files: one namespace of real folders, a binding for every file, and a log of operations for
//! each (spec §2.1, §4).
//!
//! A ZimmoOS path such as /Users/ana/Desktop/Hello.sticker is a real file under the root:
//!   /Users/<person>/…   <root>/<person>/…
//!   /System/Apps/…      inside the install
//! Beside the files, <root>/.zimmo/ holds what is not a file of the person's: each file's merging
//! document (doc/<id>.loro), picture versions (blobs/), and the database with every file's log.
//!
//! A file's revision is its position in its log. The file on disk is that log's latest state written
//! out, so anything else can read it; an edit made outside is taken in as operations by "disk".

use crate::apps::Apps;
use crate::db::{Db, Entry};
use crate::error::{ZError, ZResult};
use crate::util::{mtime_ms, now, pretty1, random_bytes, set, sha256_hex, unset, Rec};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zimmo_doc::{Doc, Op, PatchError, SchemaRules, Unchecked};

const TYPES: &[(&str, &str)] = &[
	(".sticker", "application/vnd.zimmo.sticker+json"),
	(".jui", "application/vnd.zimmo.jui+json"),
	(".shell", "application/vnd.zimmo.shell+json"),
	(".link", "application/vnd.zimmo.link+json"),
	(".folder", "application/vnd.zimmo.folder+json"),
	(".pen", "application/vnd.pen+json"),
	(".json", "application/json"),
	(".md", "text/markdown"),
	(".txt", "text/plain"),
	(".html", "text/html"),
	(".css", "text/css"),
	(".js", "text/javascript"),
	(".mjs", "text/javascript"),
	(".svg", "image/svg+xml"),
	(".png", "image/png"),
	(".jpg", "image/jpeg"),
	(".jpeg", "image/jpeg"),
	(".gif", "image/gif"),
	(".webp", "image/webp"),
	(".woff2", "font/woff2"),
	(".wasm", "application/wasm"),
	(".pdf", "application/pdf"),
];
/// ZimmoOS's own formats may say which app opens them inside the file (spec §4.2).
const OWN_FORMATS: [&str; 3] = [".sticker", ".jui", ".shell"];

/// Writes a file whole: beside it under a hidden name, then into its place. The person's files
/// are real files, read by other programs and by agents' own tools at any moment: none of them
/// ever finds one empty or half written.
fn write_whole(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
	let name = file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
	let beside = file.with_file_name(format!(".{name}.zimmo-writing"));
	std::fs::write(&beside, bytes)?;
	std::fs::rename(&beside, file).inspect_err(|_| {
		let _ = std::fs::remove_file(&beside);
	})
}

fn ext_of(name: &str) -> String {
	let base = name.rsplit('/').next().unwrap_or(name);
	match base.rfind('.') {
		Some(at) if at > 0 => base[at..].to_lowercase(),
		_ => String::new(),
	}
}

/// How a file's state is written to disk: a name the store knows.
pub fn codec_ok(codec: &str) -> bool {
	matches!(codec, "json" | "blob" | "pdf") || codec.strip_prefix("text:").is_some_and(|field| !field.is_empty() && field.len() <= 40 && field.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
}

pub fn type_of_name(name: &str) -> Option<&'static str> {
	let ext = ext_of(name);
	TYPES.iter().find(|(e, _)| *e == ext).map(|(_, t)| *t)
}

/// A file's type: sniffed from its first bytes, with the extension as the fallback (spec §4.2).
pub fn sniff(name: &str, bytes: &[u8]) -> String {
	let b = bytes;
	if b.len() >= 4 {
		if b[..4] == [0x89, 0x50, 0x4e, 0x47] {
			return "image/png".into();
		}
		if b[..2] == [0xff, 0xd8] {
			return "image/jpeg".into();
		}
		if b[..3] == [0x47, 0x49, 0x46] {
			return "image/gif".into();
		}
		if b.len() >= 12 && &b[8..12] == b"WEBP" {
			return "image/webp".into();
		}
		// a PDF says so within its first kilobyte (some carry a few bytes before the mark)
		if b[..b.len().min(1024)].windows(5).any(|w| w == b"%PDF-") {
			return "application/pdf".into();
		}
	}
	if let Some(t) = type_of_name(name) {
		return t.into();
	}
	if !b.is_empty() && !b[..b.len().min(512)].contains(&0) { "text/plain".into() } else { "application/octet-stream".into() }
}

fn basename(p: &str) -> &str {
	p.rsplit('/').next().unwrap_or(p)
}
fn dirname(p: &str) -> &str {
	match p.rfind('/') {
		Some(0) | None => "/",
		Some(at) => &p[..at],
	}
}

/// Who made a change found on disk, when the Core knows (an agent's own file tools write the disk
/// directly).
#[derive(Debug, Clone)]
pub struct Credit {
	pub actor: String,
	pub task: Option<String>,
}

/// An edit made outside ZimmoOS and just taken in, waiting to be told to every window.
pub struct Outside {
	pub id: String,
	pub ops: Vec<Op>,
	pub credit: Option<Credit>,
}

/// One open file: its merging document, and where its log stands.
pub struct FileDoc {
	pub id: String,
	pub path: String,
	pub doc: Doc,
	pub rev: i64,
	pub mtime: f64,
	pub mime: Option<String>,
	pub codec: String,
	chunks: usize,
}

impl FileDoc {
	pub fn state(&self) -> &Value {
		self.doc.state()
	}
	/// The field of the state that is the file's text, for a file that is text on disk.
	fn text_field(&self) -> Option<&str> {
		self.codec.strip_prefix("text:")
	}
}

/// What a change did.
pub struct Changed {
	pub id: String,
	pub path: String,
	pub rev: i64,
	pub ops: Vec<Op>,
}

pub struct Store {
	pub root: PathBuf,
	pub install: PathBuf,
	pub inner: PathBuf,
	/// The person's id, or "nobody" before first run.
	pub person: String,
	docs: HashMap<String, FileDoc>,
	pub outside: Vec<Outside>,
}

fn stale(e: PatchError, doc: &FileDoc) -> ZError {
	ZError::from(e).with("current", json!({ "rev": doc.rev, "state": doc.state() }))
}

impl Store {
	pub fn new(root: &Path, install: &Path) -> ZResult<Store> {
		let inner = root.join(".zimmo");
		for dir in ["doc", "blobs"] {
			std::fs::create_dir_all(inner.join(dir))?;
		}
		Ok(Store { root: root.to_path_buf(), install: install.to_path_buf(), inner, person: "nobody".into(), docs: HashMap::new(), outside: vec![] })
	}

	// ── paths ────────────────────────────────────────────────────────────────

	pub fn home(&self) -> String {
		format!("/Users/{}", self.person)
	}

	/// A canonical ZimmoOS path, or an error: there is no way out of the root (spec §4.1).
	pub fn norm(&self, zpath: &str) -> ZResult<String> {
		if zpath.is_empty() {
			return Err(ZError::not_found("A path is needed"));
		}
		let home = self.home();
		let mut p = zpath.trim().to_string();
		if p == "~" || p.starts_with("~/") {
			p = format!("{home}{}", &p[1..]);
		}
		if !p.starts_with('/') {
			p = format!("{home}/{p}");
		}
		let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
		if parts.iter().any(|s| *s == ".." || *s == ".") {
			return Err(ZError::not_found(format!("\"{zpath}\" leaves the ZimmoOS folders; \"..\" is not allowed")));
		}
		if parts.iter().any(|s| *s == ".zimmo") {
			return Err(ZError::not_found(format!("\"{zpath}\" is not a file of yours")));
		}
		let p = format!("/{}", parts.join("/"));
		if !(p == home || p.starts_with(&format!("{home}/")) || p == "/System" || p.starts_with("/System/")) {
			return Err(ZError::not_found(format!("\"{zpath}\" is outside ZimmoOS: paths start with {home} or /System")));
		}
		Ok(p)
	}

	/// The real file behind a ZimmoOS path. Links that point outside the root are refused.
	pub fn host(&self, zpath: &str) -> ZResult<PathBuf> {
		let p = self.norm(zpath)?;
		let system = p.starts_with("/System");
		let (real, base) = if system { (self.install.join("system").join(p["/System".len()..].trim_start_matches('/').to_lowercase()), self.install.clone()) } else { (self.root.join(&p["/Users/".len()..]), self.root.clone()) };
		let mut probe = real.clone();
		while !probe.exists() && probe != base {
			match probe.parent() {
				Some(parent) => probe = parent.to_path_buf(),
				None => break,
			}
		}
		let (resolved, real_base) = (probe.canonicalize()?, base.canonicalize()?);
		if !resolved.starts_with(&real_base) {
			return Err(ZError::not_found(format!("\"{zpath}\" points outside ZimmoOS")));
		}
		Ok(real)
	}

	pub fn exists(&self, zpath: &str) -> bool {
		self.host(zpath).is_ok_and(|f| f.exists())
	}

	pub fn is_folder(&self, zpath: &str) -> bool {
		self.host(zpath).is_ok_and(|f| f.is_dir())
	}

	/// A name not yet used in a folder: "Note.md", "Note 2.md", …
	pub fn free_name(&self, dir: &str, name: &str) -> String {
		let ext = match name.rfind('.') {
			Some(at) if at > 0 => &name[at..],
			_ => "",
		};
		let stem = &name[..name.len() - ext.len()];
		let mut candidate = name.to_string();
		let mut n = 2;
		while self.exists(&format!("{dir}/{candidate}")) {
			candidate = format!("{stem} {n}{ext}");
			n += 1;
		}
		format!("{dir}/{candidate}")
	}

	/// The ZimmoOS path of a real file, or None when the file is not one of ZimmoOS's (outside the
	/// root, or the Core's own).
	pub fn zpath(&self, host_path: &Path) -> Option<String> {
		let real = |file: &Path| -> Option<PathBuf> {
			let mut probe = if file.is_absolute() { file.to_path_buf() } else { std::env::current_dir().ok()?.join(file) };
			let mut tail = vec![];
			while !probe.exists() {
				tail.push(probe.file_name()?.to_os_string());
				probe = probe.parent()?.to_path_buf();
			}
			let mut out = probe.canonicalize().ok()?;
			out.extend(tail.into_iter().rev());
			Some(out)
		};
		let file = real(host_path)?;
		let rel_under = |base: &Path| file.strip_prefix(base.canonicalize().ok()?).ok().map(|r| r.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/"));
		let p = match rel_under(&self.root) {
			Some(rel) => format!("/Users/{rel}"),
			None => format!("/System/{}", rel_under(&self.install.join("system"))?),
		};
		self.norm(p.trim_end_matches('/')).ok()
	}

	// ── bindings: one hidden .zimmo file per folder (spec §4.2) ──────────────

	fn sidecar_file(&self, dir: &str) -> ZResult<PathBuf> {
		Ok(self.host(dir)?.join(".zimmo"))
	}

	pub fn sidecar(&self, dir: &str) -> Value {
		self.sidecar_file(dir).ok().and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(|v| v.get("files").is_some_and(Value::is_object)).unwrap_or(json!({ "files": {} }))
	}

	fn save_sidecar(&self, dir: &str, data: &Value) {
		if let Ok(file) = self.sidecar_file(dir) {
			let _ = write_whole(&file, pretty1(data).as_bytes());
		}
	}

	/// What is known about a file: its id, its app and role, who made it. Made on first sight;
	/// `fill` sets fields of it.
	pub fn binding(&self, zpath: &str, fill: Option<Value>) -> ZResult<Value> {
		let p = self.norm(zpath)?;
		if p.starts_with("/System") {
			return Ok(json!({ "id": format!("sys-{}", &sha256_hex(&p)[..10]), "app": null, "role": "view", "madeBy": "zimmo.core" }));
		}
		let (dir, name) = (dirname(&p), basename(&p));
		let mut side = self.sidecar(dir);
		let known = side["files"].get(name).cloned();
		let fill = fill.and_then(|f| f.as_object().cloned()).unwrap_or_default();
		let differs = known.as_ref().is_none_or(|e| fill.iter().any(|(k, v)| e.get(k).unwrap_or(&Value::Null) != v));
		if !differs {
			return Ok(known.expect("known when it does not differ"));
		}
		let mut entry = Map::new();
		entry.insert("id".into(), json!(hex::encode(random_bytes(6))));
		entry.insert("madeAt".into(), json!(now()));
		for (k, v) in known.and_then(|e| e.as_object().cloned()).unwrap_or_default().into_iter().chain(fill) {
			entry.insert(k, v);
		}
		let entry = Value::Object(entry);
		side["files"][name] = entry.clone();
		self.save_sidecar(dir, &side);
		Ok(entry)
	}

	fn drop_binding(&self, p: &str) -> Option<Value> {
		let (dir, name) = (dirname(p), basename(p));
		let mut side = self.sidecar(dir);
		let entry = side["files"].as_object_mut()?.shift_remove(name);
		self.save_sidecar(dir, &side);
		entry
	}

	// ── reading folders and files ────────────────────────────────────────────

	pub fn list(&self, zpath: &str) -> ZResult<Vec<Value>> {
		let p = self.norm(zpath)?;
		let dir = self.host(&p)?;
		if !dir.exists() {
			return Err(ZError::not_found(format!("No folder at {p}")));
		}
		if !dir.is_dir() {
			return Err(ZError::not_found(format!("{p} is a file, not a folder")));
		}
		let side = if p.starts_with("/System") { json!({ "files": {} }) } else { self.sidecar(&p) };
		let mut items: Vec<Value> = std::fs::read_dir(&dir)?
			.filter_map(Result::ok)
			.filter_map(|d| {
				let name = d.file_name().to_string_lossy().to_string();
				if name.starts_with('.') {
					return None;
				}
				self.item(&format!("{p}/{name}"), d.path().is_dir(), side["files"].get(&name)).ok()
			})
			.collect();
		items.sort_by(|a, b| {
			let (fa, fb) = (a.s("kind") == "folder", b.s("kind") == "folder");
			if a.s("kind") == b.s("kind") { a.s("name").to_lowercase().cmp(&b.s("name").to_lowercase()).then(a.s("name").cmp(b.s("name"))) } else if fa { std::cmp::Ordering::Less } else if fb { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Equal }
		});
		Ok(items)
	}

	fn item(&self, p: &str, folder: bool, entry: Option<&Value>) -> ZResult<Value> {
		let file = self.host(p)?;
		let stat = std::fs::metadata(&file)?;
		let name = basename(p);
		let is_app = folder && name.ends_with(".app");
		let from = |key: &str| entry.and_then(|e| e.get(key)).filter(|v| !v.is_null()).cloned();
		let mut item = json!({
			"name": name,
			"path": p,
			"kind": if folder { if is_app { "app" } else { "folder" } } else { "file" },
			"type": if folder { None } else { type_of_name(name) },
			"size": if folder { None } else { Some(stat.len()) },
			"changed": mtime_ms(&file).round() as i64,
			"madeBy": from("madeBy"),
			"changedBy": from("changedBy").or(from("madeBy")),
			"app": from("app"),
			"role": from("role"),
			"draft": entry.is_some_and(|e| e.b("draft")),
		});
		// in the Trash: where it was, so it can be put back
		if let Some(was) = from("trashedFrom") {
			set(&mut item, "trashedFrom", was);
		}
		Ok(item)
	}

	/// One file's facts, with its binding, where it opens, and its revision (spec `file_meta`).
	pub fn meta(&mut self, db: &Db, apps: &mut Apps, zpath: &str) -> ZResult<Value> {
		let p = self.norm(zpath)?;
		if !self.exists(&p) {
			return Err(ZError::not_found(format!("Nothing at {p}")));
		}
		if self.is_folder(&p) {
			return self.item(&p, true, None);
		}
		let id = self.open(db, apps, &p, None)?;
		let (mime, rev) = (self.docs[&id].mime.clone(), self.docs[&id].rev);
		let entry = self.binding(&p, None)?;
		let app = apps.for_file(&p, Some(&entry), mime.as_deref());
		let mut item = self.item(&p, false, Some(&entry))?;
		set(&mut item, "type", json!(mime));
		set(&mut item, "id", json!(id));
		set(&mut item, "rev", rev);
		set(&mut item, "version", rev);
		set(&mut item, "app", json!(app.as_ref().map(|a| a.app_ref())));
		set(&mut item, "appName", json!(app.as_ref().map(|a| a.name.clone())));
		set(&mut item, "role", json!(entry.opt_s("role").or(app.as_ref().and_then(|a| a.role_for(mime.as_deref(), &p)))));
		set(
			&mut item,
			"opens",
			match &app {
				Some(a) => json!({ "here": !a.disabled, "devices": a.manifest.get("runsOn").and_then(|r| r.get("devices")).cloned().unwrap_or(json!(["desktop", "tablet", "phone"])) }),
				None => json!({ "here": false }),
			},
		);
		// bound to an older commit than the one installed now: the info panel offers "Update app"
		let update = app.as_ref().filter(|a| !a.built_in).and_then(|a| apps.current(&a.id).filter(|now| now.commit != a.commit).map(|now| json!({ "from": a.commit, "to": now.commit })));
		set(&mut item, "update", json!(update));
		Ok(item)
	}

	// ── the log and the document ─────────────────────────────────────────────

	pub fn doc(&self, id: &str) -> &FileDoc {
		&self.docs[id]
	}

	/// The open document of a file id, when the Core has it open.
	pub fn known(&self, id: &str) -> Option<&FileDoc> {
		self.docs.get(id)
	}

	pub fn open_docs(&self) -> impl Iterator<Item = &FileDoc> {
		self.docs.values()
	}

	fn doc_file(&self, id: &str) -> PathBuf {
		self.inner.join("doc").join(format!("{id}.loro"))
	}

	/// A file's document is kept as pieces, each with its length before it: first the whole, then
	/// what each change added. Every so often it is written again as one piece.
	fn read_chunks(&self, id: &str) -> Vec<Vec<u8>> {
		let Ok(mut file) = std::fs::File::open(self.doc_file(id)) else { return vec![] };
		let mut chunks = vec![];
		let mut len = [0u8; 4];
		while file.read_exact(&mut len).is_ok() {
			let mut chunk = vec![0u8; u32::from_le_bytes(len) as usize];
			if file.read_exact(&mut chunk).is_err() {
				break; // a piece cut short by a crash: what came before it stands
			}
			chunks.push(chunk);
		}
		chunks
	}

	fn persist(&mut self, id: &str) {
		let file = self.doc_file(id);
		let Some(doc) = self.docs.get_mut(id) else { return };
		let whole = doc.chunks == 0 || doc.chunks > 256;
		let piece = if whole { Some(doc.doc.snapshot()) } else { doc.doc.take_update() };
		let Some(piece) = piece else { return };
		let mut bytes = (piece.len() as u32).to_le_bytes().to_vec();
		bytes.extend(piece);
		let done = if whole {
			let tmp = file.with_extension("loro.tmp");
			std::fs::write(&tmp, &bytes).and_then(|_| std::fs::rename(&tmp, &file))
		} else {
			std::fs::OpenOptions::new().append(true).open(&file).and_then(|mut f| f.write_all(&bytes))
		};
		match done {
			Ok(()) => doc.chunks = if whole { 1 } else { doc.chunks + 1 },
			Err(e) => eprintln!("[core] the document of {} could not be written: {e}", doc.path),
		}
	}

	fn codec(&self, apps: &mut Apps, p: &str, mime: Option<&str>) -> String {
		let binding = self.binding(p, None).ok();
		if let Some(declared) = apps.for_file(p, binding.as_ref(), mime).and_then(|a| a.manifest.get("file").and_then(|f| f.opt_s("codec")).map(str::to_string)) {
			return declared;
		}
		// A file that came from another ZimmoOS (sync) says how it is written, in its binding: its
		// app may not be here (never on the cloud), and without that the file would be read back as
		// something it is not, and its document changed to match.
		if let Some(kept) = binding.as_ref().and_then(|b| b.opt_s("codec")).filter(|c| codec_ok(c)) {
			return kept.to_string();
		}
		match mime {
			Some(t) if t.ends_with("json") => "json".into(),
			Some("text/html") => "text:source".into(),
			Some(t) if t.starts_with("text/") => "text:text".into(),
			_ => "blob".into(),
		}
	}

	fn from_disk(&self, p: &str, codec: &str) -> ZResult<Value> {
		let bytes = std::fs::read(self.host(p)?)?;
		if codec == "json" {
			let text = String::from_utf8_lossy(&bytes);
			return Ok(match serde_json::from_str::<Value>(&text) {
				Ok(mut value) => {
					unset(&mut value, "$app");
					zimmo_doc::normalize(value)
				}
				Err(_) => json!({ "text": text }),
			});
		}
		if let Some(field) = codec.strip_prefix("text:") {
			return Ok(json!({ field: String::from_utf8_lossy(&bytes) }));
		}
		if codec == "pdf" {
			return self.pdf_state(p, &bytes);
		}
		let hash = sha256_hex(&bytes);
		let kept = self.inner.join("blobs").join(&hash);
		if !kept.exists() {
			std::fs::write(kept, &bytes)?;
		}
		Ok(json!({ "blob": hash, "size": bytes.len(), "type": sniff(p, &bytes) }))
	}

	/// The password of a locked PDF the person has opened here, by the PDF's name among the blobs.
	/// Kept in the Core's own folder: never in the file, its state or its log.
	pub fn pdf_key(&self, hash: &str) -> Option<String> {
		let kept: Value = serde_json::from_slice(&std::fs::read(self.inner.join("pdfkeys.json")).ok()?).ok()?;
		kept.opt_s(hash).map(str::to_string)
	}

	/// Takes the password of the locked PDF a file holds (checked against it), and writes the file
	/// again: the marks kept beside it go into it, enciphered with its own key. False when the
	/// password does not open it.
	pub fn pdf_unlock(&mut self, db: &Db, apps: &mut Apps, zpath: &str, password: &str) -> ZResult<bool> {
		let id = self.open(db, apps, zpath, None)?;
		let doc = &self.docs[&id];
		if doc.codec != "pdf" {
			return Err(ZError::invalid(format!("{} is not a PDF", doc.path)));
		}
		let hash = doc.state().s("blob").to_string();
		let base = std::fs::read(self.blob_file(&hash)?)?;
		if !crate::pdf::locked(&base) {
			return Ok(true);
		}
		if !crate::pdf::opens(&base, password) {
			return Ok(false);
		}
		if self.pdf_key(&hash).as_deref() != Some(password) {
			let file = self.inner.join("pdfkeys.json");
			let mut kept: Value = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(json!({}));
			set(&mut kept, &hash, password);
			write_whole(&file, kept.to_string().as_bytes())?;
			self.to_disk(&id)?;
		}
		Ok(true)
	}

	/// Keeps bytes among the blobs and gives the name they have there.
	pub fn keep_blob(&self, bytes: &[u8]) -> ZResult<String> {
		let hash = sha256_hex(bytes);
		let kept = self.inner.join("blobs").join(&hash);
		if !kept.exists() {
			std::fs::write(kept, bytes)?;
		}
		Ok(hash)
	}

	/// Where the bytes of that name are kept.
	pub fn blob_file(&self, hash: &str) -> ZResult<PathBuf> {
		let kept = self.inner.join("blobs").join(hash);
		if hash.is_empty() || !hash.chars().all(|c| c.is_ascii_hexdigit()) || !kept.exists() {
			return Err(ZError::not_found("Those bytes are not kept here"));
		}
		Ok(kept)
	}

	/// The state a PDF's bytes stand for (pdf.rs): the PDF as it came, kept among the blobs, and
	/// whatever was appended to it here, read back as the state it was written from.
	fn pdf_state(&self, p: &str, bytes: &[u8]) -> ZResult<Value> {
		let (base, extras) = match crate::pdf::lift(bytes, |base| self.pdf_key(&sha256_hex(base))) {
			Some((at, extras)) => (&bytes[..at], extras),
			None => (bytes, Map::new()),
		};
		let hash = sha256_hex(base);
		let kept = self.inner.join("blobs").join(&hash);
		if !kept.exists() {
			std::fs::write(kept, base)?;
		}
		let mut state = json!({ "blob": hash, "size": base.len(), "type": sniff(p, base) });
		for (key, value) in extras {
			set(&mut state, &key, value);
		}
		Ok(state)
	}

	fn to_disk(&mut self, id: &str) -> ZResult<()> {
		let doc = &self.docs[id];
		let file = self.host(&doc.path)?;
		if let Some(dir) = file.parent() {
			std::fs::create_dir_all(dir)?;
		}
		let state = doc.state();
		if doc.codec == "json" {
			let app = if OWN_FORMATS.contains(&ext_of(&doc.path).as_str()) { self.binding(&doc.path, None)?.opt_s("app").map(str::to_string) } else { None };
			let out = match (app, state) {
				(Some(app), Value::Object(fields)) => {
					let mut with = Map::new();
					with.insert("$app".into(), json!(app));
					with.extend(fields.clone());
					Value::Object(with)
				}
				_ => state.clone(),
			};
			write_whole(&file, format!("{}\n", serde_json::to_string_pretty(&out)?).as_bytes())?;
		} else if let Some(field) = doc.text_field() {
			write_whole(&file, state.s(field).as_bytes())?;
		} else if let Some(hash) = state.opt_s("blob") {
			let bytes = std::fs::read(self.blob_file(hash)?)?;
			// a PDF is written as it came, with what was put on it appended (pdf.rs)
			if doc.codec == "pdf" { write_whole(&file, &crate::pdf::file(&bytes, state, self.pdf_key(hash).as_deref()))? } else { write_whole(&file, &bytes)? }
		}
		let mtime = mtime_ms(&file);
		self.docs.get_mut(id).expect("open").mtime = mtime;
		Ok(())
	}

	/// The rules of a file's state: its app's schema, and the field that is its text.
	fn with_rules<T>(&mut self, apps: &mut Apps, id: &str, f: impl FnOnce(&mut FileDoc, &SchemaRules) -> T) -> T {
		let (path, mime) = (self.docs[id].path.clone(), self.docs[id].mime.clone());
		let binding = self.binding(&path, None).ok();
		let app = apps.for_file(&path, binding.as_ref(), mime.as_deref());
		let doc = self.docs.get_mut(id).expect("open");
		let field = doc.text_field().map(str::to_string);
		let fields: Vec<&str> = field.as_deref().into_iter().collect();
		f(doc, &SchemaRules { schema: app.as_ref().and_then(|a| a.schema.as_ref()), text_fields: &fields })
	}

	fn append(&mut self, db: &Db, id: &str, actor: &str, task: Option<&str>, ops: &[Op], base: Option<i64>, note: Option<&str>) -> ZResult<i64> {
		let doc = self.docs.get_mut(id).expect("open");
		let entry = Entry { rev: doc.rev + 1, at: now(), actor: actor.to_string(), task: task.map(str::to_string), base: base.filter(|b| *b < doc.rev), note: note.map(str::to_string), ops: Op::list_to_value(ops), version: doc.doc.version() };
		db.append(id, &entry)?;
		doc.rev = entry.rev;
		self.persist(id);
		Ok(entry.rev)
	}

	/// Opens a file's log and document, taking in whatever changed on disk since the Core last wrote
	/// it. `credit` names who made that change, when the Core knows. Returns the file's id.
	pub fn open(&mut self, db: &Db, apps: &mut Apps, zpath: &str, credit: Option<&Credit>) -> ZResult<String> {
		let p = self.norm(zpath)?;
		let file = self.host(&p)?;
		if !file.exists() {
			return Err(ZError::not_found(format!("No file at {p}")));
		}
		if file.is_dir() {
			return Err(ZError::not_found(format!("{p} is a folder")));
		}
		let entry = self.binding(&p, None)?;
		let id = entry.s("id").to_string();
		let mtime = mtime_ms(&file);
		if let Some(doc) = self.docs.get_mut(&id) {
			doc.path = p.clone();
			if doc.mtime == mtime {
				return Ok(id);
			}
		}
		let mut head = [0u8; 16];
		let read = std::fs::File::open(&file).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
		let mime = sniff(&p, &head[..read]);
		let codec = self.codec(apps, &p, Some(&mime));
		let disk = self.from_disk(&p, &codec)?;

		if !self.docs.contains_key(&id) {
			let rev = db.rev(&id)?;
			let chunks = if rev > 0 { self.read_chunks(&id) } else { vec![] };
			let read_back = if chunks.is_empty() { None } else { Doc::load(&chunks, Some(&disk)).ok() };
			let (doc, fresh, pieces) = match read_back {
				Some(doc) => (doc, false, chunks.len()),
				// no log yet, or a document lost while its log was kept: the file on disk is the state
				None => (self.new_doc(apps, &p, &codec, Some(&mime), &entry, disk.clone())?, true, 0),
			};
			self.docs.insert(id.clone(), FileDoc { id: id.clone(), path: p.clone(), doc, rev, mtime: 0.0, mime: None, codec: codec.clone(), chunks: pieces });
			if fresh && rev == 0 {
				let actor = entry.opt_s("madeBy").map(str::to_string).or(credit.map(|c| c.actor.clone())).unwrap_or("disk".into());
				let task = entry.opt_s("madeIn").map(str::to_string).or(credit.and_then(|c| c.task.clone()));
				self.append(db, &id, &actor, task.as_deref(), &[Op::Replace { path: String::new(), value: disk.clone() }], None, None)?;
				if entry.opt_s("madeBy").is_none() {
					if let Some(c) = credit {
						self.binding(&p, Some(json!({ "madeBy": c.actor, "madeIn": c.task })))?;
					}
				}
			} else if fresh {
				self.persist(&id);
			}
		}
		let codec_is_pdf = codec == "pdf";
		{
			let doc = self.docs.get_mut(&id).expect("just put");
			doc.mime = Some(mime);
			doc.codec = codec;
		}
		// A PDF whose marks could not be written into it (locked and not yet opened here) is on disk
		// as it came, while its state holds the marks: the file is behind, not edited outside.
		let disk = {
			let state = self.docs[&id].state();
			let behind = codec_is_pdf && disk.s("blob") == state.s("blob") && crate::pdf::extras(&disk).is_empty() && !crate::pdf::extras(state).is_empty();
			if behind { state.clone() } else { disk }
		};
		if self.docs[&id].state() != &disk {
			// an edit made outside ZimmoOS becomes operations credited to "disk" (spec §4.3)
			let done = self.with_rules(apps, &id, |doc, rules| doc.doc.take_in(disk, &Unchecked(rules)))?;
			let actor = credit.map(|c| c.actor.as_str()).unwrap_or("disk");
			self.append(db, &id, actor, credit.and_then(|c| c.task.as_deref()), &done.ops, None, None)?;
			self.outside.push(Outside { id: id.clone(), ops: done.ops, credit: credit.cloned() });
		} else {
			// the same state: keep the order of keys its writer gave it
			let _ = self.with_rules(apps, &id, |doc, rules| doc.doc.take_in(disk, &Unchecked(rules)));
		}
		self.docs.get_mut(&id).expect("open").mtime = mtime;
		Ok(id)
	}

	fn new_doc(&self, apps: &mut Apps, p: &str, codec: &str, mime: Option<&str>, binding: &Value, state: Value) -> ZResult<Doc> {
		let app = apps.for_file(p, Some(binding), mime);
		let fields: Vec<&str> = codec.strip_prefix("text:").into_iter().collect();
		Ok(Doc::new(state, &SchemaRules { schema: app.as_ref().and_then(|a| a.schema.as_ref()), text_fields: &fields })?)
	}

	/// The app schema of an open file, if its app has one.
	pub fn schema_of(&self, apps: &mut Apps, id: &str) -> Option<Value> {
		let doc = self.docs.get(id)?;
		let binding = self.binding(&doc.path, None).ok();
		apps.for_file(&doc.path, binding.as_ref(), doc.mime.as_deref()).and_then(|a| a.schema.clone())
	}

	/// The state as it was at a revision.
	pub fn state_at(&self, db: &Db, id: &str, rev: i64) -> ZResult<Value> {
		let doc = &self.docs[id];
		if rev == doc.rev {
			return Ok(doc.state().clone());
		}
		if rev < 0 || rev > doc.rev {
			return Err(ZError::not_found(format!("{} has no revision {rev}", doc.path)));
		}
		if rev == 0 {
			return Ok(Value::Null);
		}
		let entry = db.entry_at(id, rev)?.ok_or_else(|| ZError::not_found(format!("{} has no revision {rev}", doc.path)))?;
		Ok(doc.doc.state_at(&entry.version)?)
	}

	/// Appends a change. Made on an old revision, it is merged by the schema's rules; a true clash
	/// is `stale_rev`, with the current state (spec §2.1).
	#[allow(clippy::too_many_arguments)]
	pub fn change(&mut self, db: &Db, apps: &mut Apps, zpath: &str, base_rev: Option<i64>, ops: &[Op], actor: &str, task: Option<&str>, note: Option<&str>) -> ZResult<Changed> {
		let id = self.open(db, apps, zpath, None)?;
		if ops.is_empty() {
			return Err(ZError::invalid("A change needs at least one operation"));
		}
		let rev = self.docs[&id].rev;
		let base = base_rev.unwrap_or(rev);
		if base < 0 || base > rev {
			let doc = &self.docs[&id];
			return Err(ZError::new("stale_rev", format!("{} is at revision {rev}; there is no revision {base}", doc.path)).with("current", json!({ "rev": rev, "state": doc.state() })));
		}
		let done = if base == rev {
			self.with_rules(apps, &id, |doc, rules| doc.doc.change(ops, rules))
		} else {
			let since: Vec<Op> = db.entries(&id, base)?.iter().flat_map(|e| Op::list_from_value(&e.ops).unwrap_or_default()).collect();
			let version = if base == 0 { Doc::empty_version() } else { db.entry_at(&id, base)?.map(|e| e.version).ok_or_else(|| ZError::internal("a revision without its version"))? };
			self.with_rules(apps, &id, |doc, rules| doc.doc.merge(&version, ops, &since, rules))
		};
		let done = done.map_err(|e| stale(e, &self.docs[&id]))?;
		let path = self.docs[&id].path.clone();
		if done.ops.is_empty() && base != rev {
			return Ok(Changed { id, path, rev, ops: vec![] });
		}
		let rev = self.append(db, &id, actor, task, &done.ops, Some(base), note)?;
		self.to_disk(&id)?;
		self.binding(&path, Some(json!({ "changedBy": actor })))?;
		Ok(Changed { id, path, rev, ops: done.ops })
	}

	/// Makes a new file with its first state, bound to an app.
	#[allow(clippy::too_many_arguments)]
	pub fn create(&mut self, db: &Db, apps: &mut Apps, zpath: &str, app: Option<&str>, role: Option<&str>, state: Option<&Value>, bytes: Option<&[u8]>, actor: &str, task: Option<&str>, draft: bool) -> ZResult<String> {
		let p = self.norm(zpath)?;
		if p.starts_with("/System") {
			return Err(ZError::no_capability("/System is read-only"));
		}
		if self.exists(&p) {
			return Err(ZError::invalid(format!("{p} already exists")));
		}
		let file = self.host(&p)?;
		if let Some(dir) = file.parent() {
			std::fs::create_dir_all(dir)?;
		}
		let mut fill = json!({ "madeBy": actor, "changedBy": actor, "madeIn": task });
		if let Some(app) = app {
			set(&mut fill, "app", app);
		}
		if let Some(role) = role {
			set(&mut fill, "role", role);
		}
		if draft {
			set(&mut fill, "draft", true);
		}
		match state {
			Some(state) => write_whole(&file, state.to_string().as_bytes())?,
			None => write_whole(&file, bytes.unwrap_or_default())?,
		}
		self.binding(&p, Some(fill))?;
		let id = self.open(db, apps, &p, None)?;
		if let Some(state) = state.filter(|_| self.docs[&id].codec != "json") {
			// the state of a text file is { text }; its log starts with that state, and the file
			// holds the text itself
			db.drop_log(&id)?;
			let (codec, mime) = (self.docs[&id].codec.clone(), self.docs[&id].mime.clone());
			let binding = self.binding(&p, None)?;
			let doc = self.new_doc(apps, &p, &codec, mime.as_deref(), &binding, state.clone())?;
			let held = self.docs.get_mut(&id).expect("open");
			held.doc = doc;
			held.rev = 0;
			held.chunks = 0;
			self.append(db, &id, actor, task, &[Op::Replace { path: String::new(), value: state.clone() }], None, None)?;
		}
		let problems = self.schema_of(apps, &id).map(|schema| zimmo_doc::schema::validate(&schema, self.docs[&id].state())).unwrap_or_default();
		if !problems.is_empty() {
			let _ = std::fs::remove_file(&file);
			let _ = std::fs::remove_file(self.doc_file(&id));
			db.drop_log(&id)?;
			self.docs.remove(&id);
			self.drop_binding(&p);
			return Err(ZError::invalid(format!("That state does not fit the app: {}", problems.iter().take(3).cloned().collect::<Vec<_>>().join("; "))));
		}
		self.to_disk(&id)?;
		Ok(id)
	}

	/// The operations that would make a file hold new content (spec `file_write`); the caller commits
	/// them, so app files still pass their schema and the change is logged like any other.
	pub fn write_ops(&mut self, db: &Db, apps: &mut Apps, zpath: &str, bytes: &[u8], base_version: Option<i64>) -> ZResult<(String, Vec<Op>)> {
		let id = self.open(db, apps, zpath, None)?;
		let doc = &self.docs[&id];
		if let Some(base) = base_version.filter(|b| *b != doc.rev) {
			return Err(ZError::new("stale_version", format!("{} is at version {}, not {base}; read it again", doc.path, doc.rev)).with("current", json!({ "rev": doc.rev })));
		}
		if let Some(field) = doc.text_field() {
			return Ok((id.clone(), vec![Op::Replace { path: format!("/{field}"), value: json!(String::from_utf8_lossy(bytes)) }]));
		}
		let value = if doc.codec == "json" {
			let mut value: Value = serde_json::from_slice(bytes).map_err(|_| ZError::invalid(format!("{} holds JSON, and that content is not JSON", doc.path)))?;
			unset(&mut value, "$app");
			zimmo_doc::normalize(value)
		} else if doc.codec == "pdf" {
			self.pdf_state(&doc.path, bytes)?
		} else {
			let hash = sha256_hex(bytes);
			std::fs::write(self.inner.join("blobs").join(&hash), bytes)?;
			json!({ "blob": hash, "size": bytes.len(), "type": sniff(&doc.path, bytes) })
		};
		if &value == doc.state() {
			return Ok((id, vec![]));
		}
		Ok((id, vec![Op::Replace { path: String::new(), value }]))
	}

	/// A file's text as it is on disk, for `file_replace`.
	pub fn text(&mut self, db: &Db, apps: &mut Apps, zpath: &str) -> ZResult<(String, String)> {
		let id = self.open(db, apps, zpath, None)?;
		let doc = &self.docs[&id];
		if doc.codec == "blob" || doc.codec == "pdf" {
			return Err(ZError::invalid(format!("{} is not text", doc.path)));
		}
		Ok((id.clone(), String::from_utf8_lossy(&std::fs::read(self.host(&doc.path)?)?).to_string()))
	}

	/// A file's content as text, or as base64 when it is not text.
	pub fn read(&mut self, db: &Db, apps: &mut Apps, zpath: &str) -> ZResult<Value> {
		use base64::Engine;
		let id = self.open(db, apps, zpath, None)?;
		let doc = &self.docs[&id];
		let bytes = std::fs::read(self.host(&doc.path)?)?;
		let mut out = json!({ "path": doc.path, "type": doc.mime, "version": doc.rev });
		if !(doc.codec == "blob" || doc.codec == "pdf") || doc.mime.as_deref() == Some("image/svg+xml") {
			set(&mut out, "content", String::from_utf8_lossy(&bytes).to_string());
		} else {
			set(&mut out, "base64", base64::engine::general_purpose::STANDARD.encode(&bytes));
		}
		Ok(out)
	}

	pub fn history(&mut self, db: &Db, apps: &mut Apps, zpath: &str) -> ZResult<Vec<Value>> {
		let id = self.open(db, apps, zpath, None)?;
		Ok(db.entries(&id, 0)?.iter().map(|e| json!({ "version": e.rev, "at": e.at, "actor": e.actor, "task": e.task, "ops": e.ops.as_array().map_or(0, Vec::len), "note": e.note, "summary": summarize(&e.ops) })).collect())
	}

	/// Restore appends the old state as a new operation, so restoring can itself be undone.
	pub fn restore(&mut self, db: &Db, apps: &mut Apps, zpath: &str, rev: i64, actor: &str, task: Option<&str>, note: Option<&str>) -> ZResult<Changed> {
		let id = self.open(db, apps, zpath, None)?;
		let value = self.state_at(db, &id, rev)?;
		let path = self.docs[&id].path.clone();
		if &value == self.docs[&id].state() {
			let rev = self.docs[&id].rev;
			return Ok(Changed { id, path, rev, ops: vec![] });
		}
		let ops = [Op::Replace { path: String::new(), value }];
		let done = self.with_rules(apps, &id, |doc, rules| doc.doc.change(&ops, &Unchecked(rules)))?;
		let note = note.map(str::to_string).unwrap_or(format!("restored revision {rev}"));
		let rev = self.append(db, &id, actor, task, &done.ops, None, Some(&note))?;
		self.to_disk(&id)?;
		self.binding(&path, Some(json!({ "changedBy": actor })))?;
		Ok(Changed { id, path, rev, ops: done.ops })
	}

	/// Makes a file from a document someone else already has (a share, spec §8.2): `whole` is that
	/// document's own bytes, so this file is a replica of it, with the same history, and what
	/// either side changes later merges. (A file made from the state alone would be a different
	/// document that only reads the same.) Returns the file's id.
	pub fn create_from(&mut self, db: &Db, apps: &mut Apps, zpath: &str, app: &str, whole: &[u8], actor: &str) -> ZResult<String> {
		self.create_replica(db, apps, zpath, Some(app), whole, actor, None)
	}

	/// The same for any file, also one that opens in no app of its own (a text file, a picture):
	/// sync brings every kind of file (cloud/sync.rs). `more` is put into the file's binding with it.
	#[allow(clippy::too_many_arguments)]
	pub fn create_replica(&mut self, db: &Db, apps: &mut Apps, zpath: &str, app: Option<&str>, whole: &[u8], actor: &str, more: Option<&Value>) -> ZResult<String> {
		let p = self.norm(zpath)?;
		if p.starts_with("/System") {
			return Err(ZError::no_capability("/System is read-only"));
		}
		if self.exists(&p) {
			return Err(ZError::invalid(format!("{p} already exists")));
		}
		let doc = Doc::load(&[whole.to_vec()], None).map_err(|e| ZError::invalid(format!("That is not a document: {}", e.message)))?;
		let file = self.host(&p)?;
		if let Some(dir) = file.parent() {
			std::fs::create_dir_all(dir)?;
		}
		std::fs::write(&file, b"")?;
		let mut fill = json!({ "madeBy": actor, "changedBy": actor });
		if let Some(app) = app.filter(|a| !a.is_empty()) {
			fill["app"] = json!(app);
		}
		for (k, v) in more.and_then(Value::as_object).into_iter().flatten() {
			fill[k] = v.clone();
		}
		self.binding(&p, Some(fill))?;
		let entry = self.binding(&p, None)?;
		let id = entry.s("id").to_string();
		let mime = sniff(&p, b"");
		let codec = self.codec(apps, &p, Some(&mime));
		let state = doc.state().clone();
		self.docs.insert(id.clone(), FileDoc { id: id.clone(), path: p.clone(), doc, rev: 0, mtime: 0.0, mime: Some(mime), codec, chunks: 0 });
		let problems = self.schema_of(apps, &id).map(|schema| zimmo_doc::schema::validate(&schema, &state)).unwrap_or_default();
		if !problems.is_empty() {
			self.docs.remove(&id);
			self.drop_binding(&p);
			let _ = std::fs::remove_file(&file);
			return Err(ZError::invalid(format!("That document does not fit the app's state: {}", problems.join("; "))));
		}
		self.append(db, &id, actor, None, &[Op::Replace { path: String::new(), value: state }], None, Some("shared"))?;
		self.to_disk(&id)?;
		Ok(id)
	}

	// ── replicas: the sync protocol (spec §8.2, §10.1) ───────────────────────

	/// What a replica of a file needs to catch up: everything it is missing, given what it has
	/// (None: all of it), and what the Core has now. Returns `(id, rev, update, have)`.
	pub fn sync_pull(&mut self, db: &Db, apps: &mut Apps, zpath: &str, have: Option<&[u8]>) -> ZResult<(String, i64, Vec<u8>, Vec<u8>)> {
		let id = self.open(db, apps, zpath, None)?;
		let doc = &self.docs[&id];
		Ok((id.clone(), doc.rev, doc.doc.updates_since(have)?, doc.doc.have()))
	}

	/// What a replica needs to apply its own changes as the Core would: the app's schema (with each
	/// field's merge rule) and the fields that are text whatever the schema says.
	pub fn rules_of(&self, apps: &mut Apps, id: &str) -> Value {
		let schema = self.schema_of(apps, id);
		let text: Vec<&str> = self.docs.get(id).and_then(|d| d.text_field()).into_iter().collect();
		json!({ "schema": schema, "textFields": text })
	}

	/// The same for a file already open, by its id; None when the Core does not have it open.
	pub fn sync_since(&self, id: &str, have: &[u8]) -> Option<(i64, Vec<u8>, Vec<u8>)> {
		let doc = self.docs.get(id)?;
		Some((doc.rev, doc.doc.updates_since(Some(have)).ok()?, doc.doc.have()))
	}

	/// Takes a replica's update into a file: merged by the document, checked by the Core (the
	/// schema, and `reject` fields), logged as one revision like any other change.
	pub fn sync_push(&mut self, db: &Db, apps: &mut Apps, zpath: &str, update: &[u8], actor: &str, task: Option<&str>) -> ZResult<Changed> {
		let id = self.open(db, apps, zpath, None)?;
		let done = self.with_rules(apps, &id, |doc, rules| doc.doc.import(update, rules)).map_err(|e| stale(e, &self.docs[&id]))?;
		let (path, rev) = (self.docs[&id].path.clone(), self.docs[&id].rev);
		if done.ops.is_empty() {
			// nothing to see changed, but the history may have grown: keep it
			self.persist(&id);
			return Ok(Changed { id, path, rev, ops: vec![] });
		}
		let rev = self.append(db, &id, actor, task, &done.ops, None, Some("synced"))?;
		self.to_disk(&id)?;
		self.binding(&path, Some(json!({ "changedBy": actor })))?;
		Ok(Changed { id, path, rev, ops: done.ops })
	}

	// ── moving and trashing ──────────────────────────────────────────────────

	pub fn mkdir(&self, zpath: &str) -> ZResult<String> {
		let p = self.norm(zpath)?;
		if p.starts_with("/System") {
			return Err(ZError::no_capability("/System is read-only"));
		}
		std::fs::create_dir_all(self.host(&p)?)?;
		Ok(p)
	}

	pub fn move_(&mut self, from: &str, to: &str) -> ZResult<String> {
		let (a, b) = (self.norm(from)?, self.norm(to)?);
		if a.starts_with("/System") || b.starts_with("/System") {
			return Err(ZError::no_capability("/System is read-only"));
		}
		if !self.exists(&a) {
			return Err(ZError::not_found(format!("Nothing at {a}")));
		}
		if self.exists(&b) {
			return Err(ZError::invalid(format!("{b} already exists")));
		}
		let folder = self.is_folder(&a);
		let (host_a, host_b) = (self.host(&a)?, self.host(&b)?);
		if let Some(dir) = host_b.parent() {
			std::fs::create_dir_all(dir)?;
		}
		std::fs::rename(host_a, host_b)?;
		if !folder {
			if let Some(mut entry) = self.drop_binding(&a) {
				unset(&mut entry, "draft");
				// out of the Trash it no longer says where it was (trash() writes it after the move)
				unset(&mut entry, "trashedFrom");
				let id = entry.s("id").to_string();
				self.binding(&b, Some(entry))?;
				if let Some(doc) = self.docs.get_mut(&id) {
					doc.path = b.clone();
				}
			}
		} else {
			// a folder keeps no binding of its own, but for where it was when it lay in the Trash
			if self.sidecar(dirname(&a))["files"].get(basename(&a)).is_some() {
				self.drop_binding(&a);
			}
			let inside = format!("{a}/");
			for doc in self.docs.values_mut().filter(|d| d.path.starts_with(&inside)) {
				doc.path = format!("{b}{}", &doc.path[a.len()..]);
			}
		}
		Ok(b)
	}

	/// Deleting moves to the Trash; only the person empties it (spec §9.3).
	pub fn trash(&mut self, zpath: &str) -> ZResult<String> {
		let p = self.norm(zpath)?;
		let bin = format!("{}/Trash", self.home());
		if p == bin || p.starts_with(&format!("{bin}/")) {
			return Err(ZError::invalid(format!("{p} is already in the Trash")));
		}
		self.mkdir(&bin)?;
		let to = self.free_name(&bin, basename(&p));
		self.move_(&p, &to)?;
		self.binding(&to, Some(json!({ "trashedFrom": p })))?;
		Ok(to)
	}

	/// Where something in the Trash was before, or None: kept beside it when it was trashed.
	pub fn trashed_from(&self, zpath: &str) -> ZResult<Option<String>> {
		let p = self.norm(zpath)?;
		if !p.starts_with(&format!("{}/Trash/", self.home())) || !self.exists(&p) {
			return Err(ZError::invalid(format!("{p} is not in the Trash")));
		}
		Ok(self.sidecar(dirname(&p))["files"].get(basename(&p)).and_then(|e| e.opt_s("trashedFrom")).map(str::to_string))
	}

	/// Removes a file and its binding outright; for the Core's own small files, never the person's.
	pub fn remove(&mut self, zpath: &str) -> ZResult<()> {
		let p = self.norm(zpath)?;
		if !self.exists(&p) {
			return Ok(());
		}
		if let Some(entry) = self.drop_binding(&p) {
			self.docs.remove(entry.s("id"));
		}
		let _ = std::fs::remove_file(self.host(&p)?);
		Ok(())
	}

	pub fn purge(&mut self, zpath: &str) -> ZResult<()> {
		let p = self.norm(zpath)?;
		if !p.starts_with(&format!("{}/Trash/", self.home())) {
			return Err(ZError::invalid("Only things in the Trash can be deleted for good"));
		}
		self.drop_binding(&p);
		let file = self.host(&p)?;
		if file.is_dir() {
			std::fs::remove_dir_all(file)?;
		} else if file.exists() {
			std::fs::remove_file(file)?;
		}
		Ok(())
	}

	// ── search: names, text and state (spec §4.3) ────────────────────────────

	pub fn search(&self, query: &str, within: Option<&str>, kind: Option<&str>) -> ZResult<Vec<Value>> {
		let needle = query.to_lowercase();
		let mut out = vec![];
		let start = self.norm(within.unwrap_or(&self.home()))?;
		self.search_in(&start, &needle, kind, &mut out)?;
		Ok(out)
	}

	fn search_in(&self, dir: &str, needle: &str, kind: Option<&str>, out: &mut Vec<Value>) -> ZResult<()> {
		for mut item in self.list(dir)? {
			if out.len() >= 100 {
				return Ok(());
			}
			if item.s("kind") != "file" {
				if item.s("kind") == "folder" && item.s("name") != "Trash" {
					self.search_in(item.s("path"), needle, kind, out)?;
				}
				continue;
			}
			let mime = item.s("type").to_string();
			if kind.is_some_and(|k| !mime.starts_with(k)) {
				continue;
			}
			if item.s("name").to_lowercase().contains(needle) {
				set(&mut item, "match", "name");
				out.push(item);
				continue;
			}
			if item.i("size") < 1_000_000 && !mime.starts_with("image/") {
				let text = String::from_utf8_lossy(&std::fs::read(self.host(item.s("path"))?).unwrap_or_default()).to_string();
				let lower = text.to_lowercase();
				if let Some(at) = lower.find(needle) {
					// the words around the find; cut on character edges
					let mut from = at.saturating_sub(40);
					while !lower.is_char_boundary(from) {
						from -= 1;
					}
					let mut to = (at + needle.len() + 40).min(lower.len());
					while !lower.is_char_boundary(to) {
						to += 1;
					}
					let line = if lower.len() == text.len() { &text[from..to] } else { &lower[from..to] };
					set(&mut item, "match", "content");
					set(&mut item, "line", line.split_whitespace().collect::<Vec<_>>().join(" "));
					out.push(item);
				}
			}
		}
		Ok(())
	}
}

/// A change in a few words, for history lists: "replace /items/2/done".
pub fn summarize(ops: &Value) -> String {
	let Some(list) = ops.as_array() else { return "nothing".into() };
	let Some(first) = list.first() else { return "nothing".into() };
	let what = if first.s("op") == "text" { "typed in" } else { first.s("op") };
	let at = if first.s("path").is_empty() { "everything" } else { first.s("path") };
	let more = if list.len() > 1 { format!(" and {} more", list.len() - 1) } else { String::new() };
	format!("{what} {at}{more}")
}
