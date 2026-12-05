//! Sync, on a ZimmoOS (spec §8.5): the folders the person chose are kept in step with their home
//! on Zimmo Cloud, and through it with their other installs. The cloud's side is `cloud/home.rs`.
//!
//! This ZimmoOS keeps its own copy of everything and works off line; sync is what happens
//! between whiles. One round does two things, one file at a time:
//!
//!   takes   what the cloud says changed since the number this install last read: a file made
//!           (its whole document, and the bytes it names), changed (what this install's document
//!           lacks, merged in like any change), moved, or deleted (to this machine's Trash).
//!   sends   what changed here: a file made (under an id written into its binding first, so that
//!           sending it twice makes it once), changed (what the cloud's document lacks), moved, or
//!           deleted.
//!
//! The rules that keep it dependable, each of them Decks Studio's:
//!
//! - **A deletion is said, never guessed.** A file goes from the cloud only when it was deleted
//!   or moved away through ZimmoOS (`csync_said`). A file that is merely not there (removed by
//!   another program) is left out and listed; nothing is deleted for it anywhere, and it is not
//!   brought back behind the person's back.
//! - **The cloud decides names.** A file that could not have its name there comes back with the
//!   one it got, and is renamed here.
//! - **Nothing of this machine's is lost to a merge it did not see.** A file changed here and
//!   deleted elsewhere stays, as a new file. A file of this machine's own that is in the way of
//!   one arriving moves aside under a free name.
//! - **A cloud that went back in time is not news.** The cloud says which copy of its store it is;
//!   another copy, or numbers lower than this install has read, mean a restore from a backup.
//!   This install then reads the home from the start and sends what it has again. Nothing here is
//!   deleted for it.
//! - **A round that stops half way loses nothing.** How far the cloud's list was read, and what
//!   the cloud has of each file, are written down after each file.
//!
//! **Files other accounts share with this one** arrive in the same list, marked as theirs, and are
//! kept under "Shared with me/<their name>/". Such a file is never moved or deleted on the cloud
//! from here: renaming it here is this machine's own business, and deleting it here leaves the
//! share. One shared to look at cannot be changed here (`csync_guard`).
//!
//! What is kept (`cloudsync` in the Core's database): the number read up to, the cloud's
//! generation, the folders that sync here, and for each file its place, what the cloud has of it,
//! and when it was last looked at.

use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::util::{b64, unb64};
use crate::util::{clip, mtime_ms, now, random_bytes, sha256_hex, Rec};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Notify;

use zimmo_protocol::ROOTS;

pub struct Sync {
	pub kept: Value,
	busy: Arc<tokio::sync::Mutex<()>>,
	/// Rung to start a round now: the person asked, or the cloud has news.
	pub poke: Arc<Notify>,
	/// Apps that came from another machine and asked the person for more: app → the version that asked.
	pub app_asks: HashMap<String, String>,
}

impl Sync {
	pub fn load(db: &crate::db::Db) -> Sync {
		Sync { kept: db.get("cloudsync").filter(Value::is_object).unwrap_or(json!({})), busy: Arc::new(tokio::sync::Mutex::new(())), poke: Arc::new(Notify::new()), app_asks: HashMap::new() }
	}
}

/// The folder files shared with this account are kept under.
const WITH_ME: &str = "Shared with me";

/// Where a synced file is on this machine: its place in the home, or, for someone else's file,
/// where it was put under "Shared with me".
fn local_of(record: &Value) -> &str {
	record.opt_s("local").unwrap_or(record.s("path"))
}

/// One thing to send.
pub(super) enum Out {
	Delete { id: String },
	Leave { id: String },
	/// A version of an app, and an app deleted (cloud/apps.rs).
	App { id: String, commit: String, name: String, folder: String, own: bool, files: Vec<super::apps::Travelling> },
	AppGone { id: String },
	Move { id: String, path: String },
	Doc { id: String, path: String, whole: bool, update: Vec<u8>, blobs: Vec<String>, app: Option<String>, mime: Option<String>, codec: String, mtime: f64 },
}

pub(super) fn offline(e: reqwest::Error) -> ZError {
	ZError::new("offline", format!("Zimmo Cloud could not be reached: {}", e.without_url()))
}

/// One call to the home's doors, with this install's key. `Ok((status, body))` whenever the cloud answered.
pub(super) async fn ask(url: &str, key: &str, method: reqwest::Method, door: &str, body: Option<Value>, seconds: u64) -> ZResult<(u16, Value)> {
	let client = reqwest::Client::builder().connect_timeout(std::time::Duration::from_secs(5)).timeout(std::time::Duration::from_secs(seconds)).build().map_err(ZError::internal)?;
	let mut request = client.request(method, format!("{}/cloud/api/home/{door}", url.trim_end_matches('/'))).bearer_auth(key);
	if let Some(body) = body {
		request = request.header("content-type", "application/json").body(body.to_string());
	}
	let answer = request.send().await.map_err(offline)?;
	let status = answer.status().as_u16();
	let out: Value = serde_json::from_str(&answer.text().await.map_err(offline)?).map_err(|_| ZError::new("offline", "The cloud did not answer as a Zimmo Cloud does"))?;
	Ok((status, out))
}

pub(super) fn refused(body: &Value) -> ZError {
	let mut err = ZError::new(body["error"].opt_s("code").unwrap_or("invalid_state"), body["error"].opt_s("message").unwrap_or("The cloud refused"));
	for key in ["gone", "missing"] {
		if let Some(value) = body["error"].get(key) {
			err = err.with(key, value.clone());
		}
	}
	err
}

fn fresh_id() -> String {
	format!("f_{}", hex::encode(random_bytes(8)))
}

impl Inner {
	// ── what is kept, and shown ──────────────────────────────────────────────

	fn csync_save(&mut self) {
		if let Err(e) = self.db.put("cloudsync", &self.cloud_sync.kept) {
			eprintln!("[sync] what sync keeps could not be saved: {}", e.message);
		}
	}

	/// The folders of the home that sync on this ZimmoOS.
	pub fn csync_folders(&self) -> Vec<String> {
		match self.cloud_sync.kept.get("folders").filter(|f| f.is_array()) {
			Some(_) => self.cloud_sync.kept.strings("folders").into_iter().filter(|f| ROOTS.contains(&f.as_str())).collect(),
			None => ROOTS.iter().map(|r| r.to_string()).collect(),
		}
	}

	/// Sync as Settings shows it.
	pub fn csync_state(&self) -> Value {
		let kept = &self.cloud_sync.kept;
		let files = kept.obj("files").map_or(0, |f| f.values().filter(|r| !r.b("missing") && !r.b("theirs")).count());
		let shared = kept.obj("files").map_or(0, |f| f.values().filter(|r| r.b("theirs")).count());
		let left: Vec<Value> = kept.obj("left").into_iter().flatten().map(|(id, l)| json!({ "id": id, "path": l["path"], "why": l["why"] })).collect();
		// (the person's apps are chosen with the folders: cloud/apps.rs)
		let mut folders = self.csync_folders();
		if self.csync_apps() {
			folders.push("Apps".to_string());
		}
		let apps = kept.obj("apps").map_or(0, |a| a.values().filter(|k| !k.s("local").is_empty()).count());
		let choices: Vec<&str> = ROOTS.iter().copied().chain(["Apps"]).collect();
		json!({ "folders": folders, "choices": choices, "files": files, "shared": shared, "apps": apps, "left": left, "last": kept.get("last").cloned().unwrap_or(Value::Null), "waiting": kept.list("said").len() })
	}

	fn csync_rel(&self, zpath: &str) -> Option<String> {
		zpath.strip_prefix(&format!("{}/", self.home())).map(str::to_string)
	}
	fn csync_abs(&self, rel: &str) -> String {
		format!("{}/{rel}", self.home())
	}
	fn csync_here(&self, rel: &str) -> bool {
		let first = rel.split('/').next().unwrap_or("");
		zimmo_protocol::path_ok(rel) && self.csync_folders().iter().any(|f| f == first)
	}
	fn csync_person(&mut self) -> ZResult<Actor> {
		let who = self.sessions.person().map(|p| p.s("id").to_string()).ok_or_else(|| ZError::invalid("No account yet"))?;
		self.actor(&who).ok_or_else(|| ZError::invalid("No account yet"))
	}

	fn csync_left(&mut self, id: &str, path: &str, why: &str) {
		self.cloud_sync.kept["left"][id] = json!({ "path": path, "why": clip(why, 200), "at": now() });
	}
	fn csync_took(&mut self, id: &str) {
		if let Some(left) = self.cloud_sync.kept["left"].as_object_mut() {
			left.remove(id);
		}
	}

	// ── what the person did, said as they do it ──────────────────────────────

	/// A file, or a folder with what is in it, is about to leave for the Trash: the files of it
	/// that sync are deleted from the cloud at the next round. Called before the move.
	pub fn csync_said(&mut self, zpath: &str) {
		let Some(rel) = self.csync_rel(zpath) else { return };
		// an app's folder: the app goes from the person's other machines
		if zpath.ends_with(".app") {
			self.csync_app_said(zpath);
			self.csync_save();
			self.cloud_sync.poke.notify_one();
		}
		let inside = format!("{rel}/");
		let gone: Vec<(String, bool)> = self.cloud_sync.kept.obj("files").into_iter().flatten().filter(|(_, r)| local_of(r) == rel || local_of(r).starts_with(&inside)).map(|(id, r)| (id.clone(), r.b("theirs"))).collect();
		if gone.is_empty() {
			return;
		}
		for (id, theirs) in gone {
			if let Some(files) = self.cloud_sync.kept["files"].as_object_mut() {
				files.remove(&id);
			}
			// someone else's file deleted here: this account leaves it, and it stays theirs
			let mut said = self.cloud_sync.kept.list("said").to_vec();
			said.push(json!({ "id": id, "what": if theirs { "left" } else { "deleted" }, "at": now() }));
			self.cloud_sync.kept["said"] = json!(said);
		}
		self.csync_save();
		self.cloud_sync.poke.notify_one();
	}

	/// A file was moved: out of the folders that sync, it is gone from the cloud as if deleted.
	/// (Within them the next look finds it at its new place by the id in its binding.)
	pub fn csync_moved(&mut self, from: &str, to: &str) {
		// (someone else's file may be put anywhere here: where it is kept is this machine's own
		// business, noted by `csync_put` once it has moved)
		if self.csync_rel(from).is_some_and(|rel| self.cloud_sync.kept.obj("files").into_iter().flatten().any(|(_, r)| r.b("theirs") && local_of(r) == rel)) {
			return;
		}
		// an app's folder moved out of ~/Apps is an app deleted, for the other machines
		if from.ends_with(".app") && to.strip_prefix(&format!("{}/Apps/", self.home())).is_none_or(|name| name.contains('/')) {
			self.csync_app_said(from);
			self.csync_save();
		}
		let out = self.csync_rel(to).is_none_or(|rel| !self.csync_here(&rel) && !self.store.is_folder(to));
		let folder_out = self.store.is_folder(to) && self.csync_rel(to).is_none_or(|rel| !self.csync_folders().iter().any(|f| rel == *f || rel.starts_with(&format!("{f}/"))));
		if out || folder_out {
			self.csync_said(from);
		}
	}

	/// A file, or a folder, has moved from one place to another: the files other accounts shared
	/// with this one that went with it are known at their new place.
	pub fn csync_put(&mut self, from: &str, to: &str) {
		let (Some(a), Some(b)) = (self.csync_rel(from), self.csync_rel(to)) else { return };
		let inside = format!("{a}/");
		let mut any = false;
		for (_, record) in self.cloud_sync.kept["files"].as_object_mut().into_iter().flatten() {
			if !record.b("theirs") {
				continue;
			}
			let at = local_of(record).to_string();
			if at == a {
				record["local"] = json!(b);
				any = true;
			} else if let Some(rest) = at.strip_prefix(&inside) {
				record["local"] = json!(format!("{b}/{rest}"));
				any = true;
			}
		}
		if any {
			self.csync_save();
		}
	}

	// ── what changed here ────────────────────────────────────────────────────

	/// Every file under the folders that sync here: `(path, its cloud id if it has one, modified)`.
	fn csync_walk(&self) -> Vec<(String, Option<String>, f64)> {
		let mut found = vec![];
		fn walk(inner: &Inner, dir: &str, found: &mut Vec<(String, Option<String>, f64)>) {
			let Ok(host) = inner.store.host(dir) else { return };
			let Ok(read) = std::fs::read_dir(&host) else { return };
			let side = inner.store.sidecar(dir);
			let mut entries: Vec<_> = read.filter_map(Result::ok).collect();
			entries.sort_by_key(|e| e.file_name());
			for entry in entries {
				let name = entry.file_name().to_string_lossy().to_string();
				let Ok(kind) = entry.file_type() else { continue };
				if name.starts_with('.') || kind.is_symlink() {
					continue;
				}
				let path = format!("{dir}/{name}");
				if kind.is_dir() {
					// an app's folder is not files to sync one by one
					if !name.ends_with(".app") {
						walk(inner, &path, found);
					}
				} else {
					found.push((path, side["files"][&name].opt_s("cloud").map(str::to_string), mtime_ms(&entry.path())));
				}
			}
		}
		for root in self.csync_folders() {
			walk(self, &self.csync_abs(&root), &mut found);
		}
		found
	}

	/// What this ZimmoOS has to send: deletions that were said, then files made, changed or moved.
	fn csync_scan(&mut self) -> Vec<Out> {
		let mut out: Vec<Out> = self
			.cloud_sync
			.kept
			.list("said")
			.iter()
			.map(|s| match s.s("what") {
				"left" => Out::Leave { id: s.s("id").to_string() },
				"app" => Out::AppGone { id: s.s("id").to_string() },
				_ => Out::Delete { id: s.s("id").to_string() },
			})
			.collect();
		let mut seen = HashSet::new();
		for (path, bound, mtime) in self.csync_walk() {
			let Some(rel) = self.csync_rel(&path) else { continue };
			let known = bound.as_ref().and_then(|id| self.cloud_sync.kept["files"].get(id)).cloned();
			// someone else's file put in a folder that syncs: it is looked at with the others of its
			// kind below. (A copy of one is a file of one's own, under an id of its own.)
			if known.as_ref().is_some_and(|k| k.b("theirs") && local_of(k) == rel) {
				continue;
			}
			let known = known.filter(|k| !k.b("theirs"));
			if !zimmo_protocol::path_ok(&rel) {
				continue;
			}
			// An id with no record here (a file put back from the Trash, a copy, a file that came from
			// another ZimmoOS's folder), or one already met at another place in this look, is not this
			// file's: it is a new file, under an id of its own.
			let id = match (&bound, &known) {
				(Some(id), Some(_)) if !seen.contains(id) => id.clone(),
				_ => {
					let id = fresh_id();
					if self.store.binding(&path, Some(json!({ "cloud": id }))).is_err() {
						continue;
					}
					id
				}
			};
			let known = self.cloud_sync.kept["files"].get(&id).cloned();
			seen.insert(id.clone());
			if known.as_ref().is_some_and(|k| k.b("blocked") && k["mtime"].as_f64() == Some(mtime)) {
				continue;
			}
			if known.as_ref().is_some_and(|k| k.s("path") != rel) {
				out.push(Out::Move { id: id.clone(), path: rel.clone() });
			}
			let fresh = known.as_ref().is_none_or(|k| k.s("sent").is_empty());
			if !fresh && known.as_ref().is_some_and(|k| k["mtime"].as_f64() == Some(mtime)) {
				continue;
			}
			// the file is opened: what it holds now, against what the cloud has of it
			let Ok(file_id) = self.open(&path, None) else { continue };
			let sent = known.as_ref().filter(|_| !fresh).and_then(|k| unb64(k.s("sent")).ok());
			let have = self.store.doc(&file_id).doc.have();
			if sent.as_ref().is_some_and(|sent| zimmo_doc::have_covers(sent, &have)) {
				// nothing the cloud lacks: only when it was looked at is noted
				self.cloud_sync.kept["files"][&id]["mtime"] = json!(mtime);
				continue;
			}
			let Ok((_, _, update, _)) = self.store.sync_pull(&self.db, &mut self.apps, &path, sent.as_deref()) else { continue };
			let doc = self.store.doc(&file_id);
			let blobs: Vec<String> = doc.state().opt_s("blob").filter(|h| h.len() == 64).map(|h| vec![h.to_string()]).unwrap_or_default();
			let (mime, codec) = (doc.mime.clone(), doc.codec.clone());
			let app = self.store.binding(&path, None).ok().and_then(|b| b.opt_s("app").map(str::to_string));
			if known.is_none() {
				self.cloud_sync.kept["files"][&id] = json!({ "path": rel, "sent": "", "mtime": null });
			}
			out.push(Out::Doc { id, path: rel, whole: fresh, update, blobs, app, mime, codec, mtime });
		}
		// Someone else's files, each where this machine keeps it. What was changed in one goes to its
		// owner's copy, when this account may change it; nothing else is ever said about it.
		let theirs: Vec<(String, Value)> = self.cloud_sync.kept.obj("files").into_iter().flatten().filter(|(_, r)| r.b("theirs")).map(|(id, r)| (id.clone(), r.clone())).collect();
		for (id, k) in theirs {
			let path = self.csync_abs(local_of(&k));
			let Some(host) = self.store.host(&path).ok().filter(|h| h.is_file()) else { continue };
			// (the place holds another file now: this one is not here)
			if self.store.binding(&path, None).ok().and_then(|b| b.opt_s("cloud").map(str::to_string)).as_deref() != Some(id.as_str()) {
				continue;
			}
			seen.insert(id.clone());
			let mtime = mtime_ms(&host);
			if k.s("role") != "editor" || k["mtime"].as_f64() == Some(mtime) || (k.b("blocked") && k["mtime"].as_f64() == Some(mtime)) {
				continue;
			}
			let Ok(file_id) = self.open(&path, None) else { continue };
			let sent = unb64(k.s("sent")).unwrap_or_default();
			let have = self.store.doc(&file_id).doc.have();
			if zimmo_doc::have_covers(&sent, &have) {
				self.cloud_sync.kept["files"][&id]["mtime"] = json!(mtime);
				continue;
			}
			let Ok((_, _, update, _)) = self.store.sync_pull(&self.db, &mut self.apps, &path, Some(&sent)) else { continue };
			let doc = self.store.doc(&file_id);
			let blobs: Vec<String> = doc.state().opt_s("blob").filter(|h| h.len() == 64).map(|h| vec![h.to_string()]).unwrap_or_default();
			out.push(Out::Doc { id: id.clone(), path: k.s("path").to_string(), whole: false, update, blobs, app: None, mime: doc.mime.clone(), codec: doc.codec.clone(), mtime });
		}
		// A file this install knows and does not find: not deleted through ZimmoOS, so nothing is
		// deleted for it. It is left out here and listed, once.
		let folders = self.csync_folders();
		let lost: Vec<(String, String)> = self.cloud_sync.kept.obj("files").into_iter().flatten().filter(|(id, r)| !seen.contains(*id) && !r.b("missing") && !r.s("sent").is_empty() && (r.b("theirs") || folders.iter().any(|f| r.s("path").split('/').next() == Some(f.as_str())))).map(|(id, r)| (id.clone(), local_of(r).to_string())).collect();
		for (id, path) in lost {
			self.cloud_sync.kept["files"][&id]["missing"] = json!(true);
			self.csync_left(&id, &path, "It is no longer here, and was not deleted through ZimmoOS. It is still on your cloud and your other machines.");
		}
		// one that was missing and is seen again is with the others once more
		let back: Vec<String> = self.cloud_sync.kept.obj("files").into_iter().flatten().filter(|(id, r)| r.b("missing") && seen.contains(*id)).map(|(id, _)| id.clone()).collect();
		for id in back {
			if let Some(o) = self.cloud_sync.kept["files"][&id].as_object_mut() {
				o.shift_remove("missing");
			}
			self.csync_took(&id);
		}
		// the person's apps whose version the cloud has not got, and those that still ask for more
		out.extend(self.csync_apps_scan());
		let came: Vec<String> = self.cloud_sync.kept.obj("apps").into_iter().flatten().map(|(id, _)| id.clone()).collect();
		for id in came {
			self.csync_app_ask(&id);
		}
		out
	}

	// ── what changed elsewhere ───────────────────────────────────────────────

	/// A file of this machine's own that is in the way of one arriving moves aside under a free name.
	fn csync_make_room(&mut self, target: &str) {
		if !self.store.exists(target) {
			return;
		}
		let Some((dir, name)) = target.rsplit_once('/') else { return };
		let aside = self.store.free_name(dir, name);
		if let Ok(person) = self.csync_person() {
			let _ = self.move_file(target, &aside, &person, None);
		}
	}

	/// What to do about one entry of the cloud's list: nothing, or what this install's document has
	/// (to ask the cloud for the rest).
	fn csync_plan(&mut self, e: &Value) -> ZResult<Option<Vec<u8>>> {
		let (id, rel) = (e.s("id"), e.s("path"));
		let theirs = e.b("theirs");
		if !theirs && !self.csync_here(rel) {
			return Ok(None);
		}
		let known = self.cloud_sync.kept["files"].get(id).cloned();
		let here = known.as_ref().map(|k| self.csync_abs(local_of(k))).filter(|path| self.store.exists(path));
		if e.b("deleted") {
			let (Some(k), Some(path)) = (known, here) else {
				if let Some(files) = self.cloud_sync.kept["files"].as_object_mut() {
					files.remove(id);
				}
				return Ok(None);
			};
			let person = self.csync_person()?;
			// changed here since the cloud last had it: it stays, as a file of its own (the next look
			// finds an id it has no record of, and sends it as new)
			let file_id = self.open(&path, None)?;
			let unsent = !unb64(k.s("sent")).is_ok_and(|sent| zimmo_doc::have_covers(&sent, &self.store.doc(&file_id).doc.have()));
			if let Some(files) = self.cloud_sync.kept["files"].as_object_mut() {
				files.remove(id);
			}
			if theirs {
				self.emit("share.changed", json!({ "share": id, "file": path }));
			}
			if !unsent {
				// to this machine's Trash, from where it can be put back
				let to = self.store.trash(&path)?;
				self.desk_close_gone(&path, &person);
				self.emit("file.changed", json!({ "actor": person.id, "path": to, "from": path, "change": "trashed" }));
			}
			return Ok(None);
		}
		match (&known, &here) {
			// left out here on purpose, or just removed by another program: not brought back
			(Some(_), None) => Ok(None),
			(Some(k), Some(path)) => {
				// what it may do can change with nothing else: noted here
				if theirs && k["role"] != e["role"] {
					self.cloud_sync.kept["files"][id]["role"] = e["role"].clone();
					self.emit("share.changed", json!({ "share": id, "file": path }));
				}
				if !theirs && k.get("people").cloned().unwrap_or(json!([])) != e.get("people").cloned().unwrap_or(json!([])) {
					self.cloud_sync.kept["files"][id]["people"] = e.get("people").cloned().unwrap_or(json!([]));
					self.emit("share.changed", json!({ "share": id, "file": path }));
				}
				let same_place = theirs || k.s("path") == rel;
				if same_place && unb64(k.s("sent")).is_ok_and(|sent| unb64(e.s("have")).is_ok_and(|cloud_has| zimmo_doc::have_same(&sent, &cloud_has))) {
					return Ok(None);
				}
				let file_id = self.open(path, None)?;
				Ok(Some(self.store.doc(&file_id).doc.have()))
			}
			(None, _) => Ok(Some(vec![])),
		}
	}

	/// The cloud's answer about one file, taken in: the file made here, or its document brought up
	/// to the cloud's, and the file put where the cloud has it.
	fn csync_apply(&mut self, e: &Value, doc: &Value) -> ZResult<()> {
		let (id, rel) = (e.s("id").to_string(), e.s("path").to_string());
		let person = self.csync_person()?;
		let update = unb64(doc.s("update"))?;
		let known = self.cloud_sync.kept["files"].get(&id).cloned();
		let here = known.as_ref().map(|k| self.csync_abs(local_of(k))).filter(|path| self.store.exists(path));
		let theirs = e.b("theirs");
		// someone else's file goes under their name in "Shared with me", and stays where it was put
		let target = if theirs {
			let owner: String = e["owner"].opt_s("name").filter(|n| !n.trim().is_empty()).or(e["owner"].opt_s("handle")).unwrap_or("Someone").chars().filter(|c| !matches!(c, '/' | '\\') && !c.is_control()).collect();
			let owner = owner.trim().trim_start_matches('.');
			let dir = self.csync_abs(&format!("{WITH_ME}/{}", if owner.is_empty() { "Someone" } else { owner }));
			let name = rel.rsplit('/').next().unwrap_or("File");
			if self.store.exists(&format!("{dir}/{name}")) { self.store.free_name(&dir, name) } else { format!("{dir}/{name}") }
		} else {
			self.csync_abs(&rel)
		};
		let path = match here {
			Some(mut path) => {
				if let Err(err) = self.commit_update(&path, &update, &person, None, Some("sync")) {
					self.csync_left(&id, &rel, &format!("A change from your cloud does not fit this file here: {}", err.message));
					return Ok(());
				}
				if !theirs && path != target {
					self.csync_make_room(&target);
					if let Ok(landed) = self.move_file(&path, &target, &person, None) {
						path = landed;
					}
				}
				path
			}
			None => {
				if !theirs {
					self.csync_make_room(&target);
				}
				let app = e.opt_s("app").filter(|a| !a.is_empty());
				// how the file is written travels with it: its app may not be on this machine yet
				let mut more = json!({ "cloud": id });
				if let Some(codec) = e.opt_s("codec").filter(|c| crate::store::codec_ok(c)) {
					more["codec"] = json!(codec);
				}
				self.store.create_replica(&self.db, &mut self.apps, &target, app, &update, &person.id, Some(&more))?;
				self.emit("file.changed", json!({ "actor": person.id, "path": target, "change": "created" }));
				// someone shared it with the person: told once, where it arrives
				if theirs {
					let (name, from) = (target.rsplit('/').next().unwrap_or("a file"), e["owner"].opt_s("name").filter(|n| !n.trim().is_empty()).or(e["owner"].opt_s("handle")).unwrap_or("Someone"));
					let core = self.core_actor();
					let may = if e.s("role") == "editor" { "You can change it too." } else { "You can look at it." };
					let _ = self.notices_send(&core, &json!({ "kind": "info", "title": clip(&format!("{from} shared {name} with you"), 140), "body": format!("It is in Shared with me. {may}"), "link": { "file": target } }));
					self.emit("share.changed", json!({ "share": id, "file": target }));
				}
				target.clone()
			}
		};
		let host = self.store.host(&path)?;
		// What the cloud has is what it just said. When this file holds more than that (a change made
		// here before the cloud's arrived), it is not marked as looked at: the next look sends the rest.
		let mine = self.open(&path, None).ok().map(|file_id| self.store.doc(&file_id).doc.have()).unwrap_or_default();
		let all_there = unb64(doc.s("have")).is_ok_and(|theirs| zimmo_doc::have_covers(&theirs, &mine));
		let mut record = json!({ "path": self.csync_rel(&path).unwrap_or(rel.clone()), "sent": doc["have"], "mtime": if all_there { json!(mtime_ms(&host)) } else { Value::Null } });
		if theirs {
			record["local"] = record["path"].clone();
			record["path"] = json!(rel);
			record["theirs"] = json!(true);
			record["role"] = e["role"].clone();
			record["owner"] = e["owner"].clone();
		} else if e.list("people").is_empty() {
			// (who a file of one's own is shared with, as the cloud says)
		} else {
			record["people"] = e["people"].clone();
		}
		self.cloud_sync.kept["files"][&id] = record;
		self.csync_took(&id);
		Ok(())
	}

	/// A window on a file that just went to the Trash closes, and its icon goes.
	fn desk_close_gone(&mut self, path: &str, person: &Actor) {
		self.desk_close_windows_under(path, person, None);
		self.desk_icon_moved(path, None);
	}

	/// The cloud is another copy of its store than this install knew, or has gone back: the home
	/// is read from the start, and everything here is sent again. Nothing here is deleted for it.
	fn csync_again(&mut self, generation: &str) {
		self.cloud_sync.kept["cursor"] = json!(0);
		self.cloud_sync.kept["generation"] = json!(generation);
		for (_, record) in self.cloud_sync.kept["files"].as_object_mut().into_iter().flatten() {
			record["sent"] = json!("");
		}
		self.csync_apps_again();
		self.csync_save();
	}
}

// ── a round ──────────────────────────────────────────────────────────────────

async fn blob_up(core: &Arc<Core>, url: &str, key: &str, hash: &str) -> ZResult<()> {
	let (status, has) = ask(url, key, reqwest::Method::GET, &format!("blob?hash={hash}&have=1"), None, 20).await?;
	if status == 200 && has.b("have") {
		return Ok(());
	}
	let file: PathBuf = core.with(|inner| inner.store.blob_file(hash))?;
	let bytes = std::fs::read(file)?;
	let sent = reqwest::Client::new().post(format!("{}/cloud/api/home/blob?hash={hash}", url.trim_end_matches('/'))).bearer_auth(key).body(bytes).timeout(std::time::Duration::from_secs(600)).send().await.map_err(offline)?;
	if !sent.status().is_success() {
		let body: Value = sent.text().await.ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
		return Err(refused(&body));
	}
	Ok(())
}

async fn blob_down(core: &Arc<Core>, url: &str, key: &str, hash: &str) -> ZResult<()> {
	if hash.len() != 64 || core.with(|inner| inner.store.blob_file(hash).is_ok()) {
		return Ok(());
	}
	let got = reqwest::Client::new().get(format!("{}/cloud/api/home/blob?hash={hash}", url.trim_end_matches('/'))).bearer_auth(key).timeout(std::time::Duration::from_secs(600)).send().await.map_err(offline)?;
	if !got.status().is_success() {
		return Err(ZError::not_found("The cloud does not have a file's bytes yet"));
	}
	let bytes = got.bytes().await.map_err(offline)?;
	if sha256_hex(&bytes) != hash {
		return Err(ZError::invalid("The cloud sent other bytes than the file names"));
	}
	core.with(|inner| inner.store.keep_blob(&bytes)).map(|_| ())
}

/// One thing sent, and what the cloud said noted down.
async fn send(core: &Arc<Core>, url: &str, key: &str, out: Out) -> ZResult<()> {
	match out {
		Out::Delete { id } => {
			let (status, body) = ask(url, key, reqwest::Method::POST, "delete", Some(json!({ "id": id })), 30).await?;
			if status != 200 && status != 404 {
				return Err(refused(&body));
			}
			core.with(|inner| {
				let left: Vec<Value> = inner.cloud_sync.kept.list("said").iter().filter(|s| s.s("id") != id).cloned().collect();
				inner.cloud_sync.kept["said"] = json!(left);
				inner.csync_save();
			});
		}
		Out::App { id, commit, name, folder, own, files } => {
			super::apps::send(core, url, key, id, commit, name, folder, own, files).await?;
			core.with(|inner| inner.csync_save());
		}
		Out::AppGone { id } => {
			super::apps::send_gone(core, url, key, &id).await?;
			core.with(|inner| inner.csync_save());
		}
		Out::Leave { id } => {
			let (status, body) = ask(url, key, reqwest::Method::POST, "leave", Some(json!({ "id": id })), 30).await?;
			if status != 200 && status != 404 && status != 400 {
				return Err(refused(&body));
			}
			core.with(|inner| {
				let left: Vec<Value> = inner.cloud_sync.kept.list("said").iter().filter(|s| s.s("id") != id).cloned().collect();
				inner.cloud_sync.kept["said"] = json!(left);
				inner.csync_save();
			});
		}
		Out::Move { id, path } => {
			let (status, body) = ask(url, key, reqwest::Method::POST, "move", Some(json!({ "id": id, "path": path })), 30).await?;
			match status {
				200 => core.with(|inner| {
					let landed = body.s("path").to_string();
					// a place another file has on the cloud: this one takes the name it was given
					if landed != path {
						let (from, to) = (inner.csync_abs(&path), inner.csync_abs(&landed));
						inner.csync_make_room(&to);
						if let Ok(person) = inner.csync_person() {
							let _ = inner.move_file(&from, &to, &person, None);
						}
					}
					inner.cloud_sync.kept["files"][&id]["path"] = json!(landed);
					inner.csync_save();
				}),
				// not on the cloud any more: it is this machine's own now, and goes up as a new file
				_ if body["error"].b("gone") || status == 404 => core.with(|inner| {
					if let Some(files) = inner.cloud_sync.kept["files"].as_object_mut() {
						files.remove(&id);
					}
					inner.csync_save();
				}),
				_ => return Err(refused(&body)),
			}
		}
		Out::Doc { id, path, whole, update, blobs, app, mime, codec, mtime } => {
			let body = json!({ "id": id, "path": path, "whole": whole, "update": b64(&update), "blobs": blobs, "app": app, "mime": mime, "codec": codec });
			let mut answered = ask(url, key, reqwest::Method::POST, "push", Some(body.clone()), 120).await?;
			// the bytes the file names go first, when the cloud says it lacks them
			if answered.0 != 200 && answered.1["error"].get("missing").is_some() {
				let mut refused_bytes = None;
				for hash in answered.1["error"].strings("missing") {
					match blob_up(core, url, key, &hash).await {
						Ok(()) => {}
						Err(e) if e.code == "offline" => return Err(e),
						// the cloud will not take them (it is full, or they are too large for it)
						Err(e) => refused_bytes = Some(e),
					}
				}
				answered = match refused_bytes {
					Some(e) => (if e.code == "too_large" { 413 } else { 400 }, json!({ "error": e.to_value() })),
					None => ask(url, key, reqwest::Method::POST, "push", Some(body), 120).await?,
				};
			}
			let (status, said) = answered;
			core.with(|inner| -> ZResult<()> {
				match status {
					200 => {
						let landed = said.s("path").to_string();
						let known_at = inner.cloud_sync.kept["files"][&id].s("path").to_string();
						let theirs = inner.cloud_sync.kept["files"][&id].b("theirs");
						if !theirs && landed != path && known_at == path {
							let (from, to) = (inner.csync_abs(&path), inner.csync_abs(&landed));
							inner.csync_make_room(&to);
							if let Ok(person) = inner.csync_person() {
								let _ = inner.move_file(&from, &to, &person, None);
							}
						}
						let at = inner.csync_abs(&landed);
						let looked = inner.store.host(&at).map(|h| mtime_ms(&h)).unwrap_or(mtime);
						let record = &mut inner.cloud_sync.kept["files"][&id];
						if record.b("theirs") {
							// someone else's: only what the cloud has of it, and when it was looked at, change
							record["sent"] = said["have"].clone();
							record["mtime"] = json!(mtime);
						} else {
							let people = record.get("people").cloned();
							*record = json!({ "path": landed, "sent": said["have"], "mtime": if landed == path { json!(mtime) } else { json!(looked) } });
							if let Some(people) = people {
								record["people"] = people;
							}
						}
						inner.csync_took(&id);
					}
					// deleted on the cloud while it was changed here (or someone else's, no longer shared):
					// it stays here, and one's own goes up again as a new file
					_ if said["error"].b("gone") || status == 404 => {
						if let Some(files) = inner.cloud_sync.kept["files"].as_object_mut() {
							files.remove(&id);
						}
					}
					// the cloud is full, or the file does not fit what the cloud holds: left out and
					// said, and not tried again until the file changes
					413 | 400 | 403 => {
						inner.cloud_sync.kept["files"][&id]["blocked"] = json!(true);
						inner.cloud_sync.kept["files"][&id]["mtime"] = json!(mtime);
						inner.csync_left(&id, &path, said["error"].opt_s("message").unwrap_or("The cloud did not take it"));
					}
					_ => return Err(refused(&said)),
				}
				inner.csync_save();
				Ok(())
			})?;
		}
	}
	Ok(())
}

/// One round: what the cloud says changed is taken in, then what changed here is sent.
pub async fn round(core: &Arc<Core>) -> ZResult<()> {
	let busy = core.with(|inner| inner.cloud_sync.busy.clone());
	let _one = busy.lock().await;
	let Some((url, key)) = core.with(|inner| inner.link_key()) else { return Ok(()) };
	loop {
		let cursor = core.with(|inner| inner.cloud_sync.kept.i("cursor"));
		let (status, got) = ask(&url, &key, reqwest::Method::GET, &format!("changes?since={cursor}"), None, 30).await?;
		if status == 401 {
			super::link::check(core).await;
			return Err(ZError::no_key("This ZimmoOS was signed out of the cloud"));
		}
		if status != 200 {
			return Err(refused(&got));
		}
		// another copy of the cloud's store, or one gone back in time
		let went_back = core.with(|inner| {
			let known = inner.cloud_sync.kept.opt_s("generation").unwrap_or("").to_string();
			let back = (!known.is_empty() && known != got.s("generation")) || got.i("seq") < cursor;
			if back || known.is_empty() {
				if back {
					eprintln!("[sync] the cloud is another copy of its store than before, or has gone back: the home is read again from the start");
					inner.csync_again(got.s("generation"));
				} else {
					inner.cloud_sync.kept["generation"] = got["generation"].clone();
					inner.csync_save();
				}
			}
			back
		});
		if went_back {
			continue;
		}
		for entry in got.list("entries") {
			if entry.s("kind") == "app" {
				super::apps::take(core, &url, &key, entry).await?;
			} else if let Some(have) = core.with(|inner| inner.csync_plan(entry))? {
				let (status, doc) = ask(&url, &key, reqwest::Method::GET, &format!("doc?id={}&have={}", entry.s("id"), urlencode(&b64(&have))), None, 120).await?;
				match status {
					200 => {
						for hash in doc.strings("blobs") {
							blob_down(core, &url, &key, &hash).await?;
						}
						core.with(|inner| inner.csync_apply(entry, &doc))?;
					}
					// deleted since the list was made: its own entry follows
					_ if doc["error"].b("gone") || status == 404 => {}
					_ => return Err(refused(&doc)),
				}
			}
			core.with(|inner| {
				inner.cloud_sync.kept["cursor"] = json!(entry.i("seq"));
				inner.csync_save();
			});
		}
		if !got.b("more") {
			break;
		}
	}
	let outs = core.with(|inner| {
		let outs = inner.csync_scan();
		inner.csync_save();
		outs
	});
	for out in outs {
		send(core, &url, &key, out).await?;
	}
	Ok(())
}

// ── sharing by account ───────────────────────────────────────────────────────

impl Inner {
	/// A file shared with this account to look at is not changed here.
	pub fn csync_guard(&self, zpath: &str) -> ZResult<()> {
		let Some(rel) = self.csync_rel(zpath) else { return Ok(()) };
		let viewer = self.cloud_sync.kept.obj("files").into_iter().flatten().any(|(_, r)| r.b("theirs") && r.s("role") == "viewer" && local_of(r) == rel);
		if viewer {
			return Err(ZError::no_capability("This file is shared with you to look at, not to change").with("capability", json!("share.edit")));
		}
		Ok(())
	}

	/// The id a file of this machine has on the cloud, and its record there.
	fn csync_at(&self, zpath: &str) -> Option<(String, Value)> {
		let rel = self.csync_rel(zpath)?;
		self.cloud_sync.kept.obj("files")?.iter().find(|(_, r)| local_of(r) == rel).map(|(id, r)| (id.clone(), r.clone()))
	}

	/// Sharing by account, as `share_list` answers it: one's own files with who each is shared
	/// with, and the files others shared with this account.
	/// The folders of this home that sync, as whole paths: a file in one can be shared by account.
	pub fn csync_places(&self) -> Vec<String> {
		self.csync_folders().iter().map(|f| self.csync_abs(f)).collect()
	}

	pub fn csync_shares(&self, only: Option<&str>) -> (Vec<Value>, Vec<Value>) {
		let (mut mine, mut theirs) = (vec![], vec![]);
		for (_, r) in self.cloud_sync.kept.obj("files").into_iter().flatten() {
			let path = self.csync_abs(local_of(r));
			if only.is_some_and(|p| p != path) {
				continue;
			}
			if r.b("theirs") {
				theirs.push(json!({ "path": path, "owner": r["owner"], "role": r["role"] }));
			} else if !r.list("people").is_empty() {
				mine.push(json!({ "path": path, "people": r["people"] }));
			}
		}
		(mine, theirs)
	}
}

/// Shares a file of one's home with accounts, each named by its email or handle with a role
/// (`people: [{ who, role }]`; a null role takes that one out). The file must be in a folder
/// that syncs: sharing only says who else may reach the same file.
pub async fn share(core: &Arc<Core>, args: &Value) -> ZResult<Value> {
	let Some((url, key)) = core.with(|inner| inner.link_key()) else { return Err(ZError::invalid("Register this ZimmoOS with Zimmo Cloud first (Settings, Zimmo Cloud): sharing by email goes through your account")) };
	let path = core.with(|inner| inner.store.norm(args.s("path")))?;
	let placed = |core: &Arc<Core>| {
		core.with(|inner| -> ZResult<Option<(String, Value)>> {
			let rel = inner.csync_rel(&path).unwrap_or_default();
			if !inner.store.exists(&path) || inner.store.is_folder(&path) {
				return Err(ZError::not_found(format!("No file at {path}")));
			}
			if inner.csync_at(&path).is_some_and(|(_, r)| r.b("theirs")) {
				return Err(ZError::no_capability("Only a file's owner shares it"));
			}
			if !inner.csync_here(&rel) {
				return Err(ZError::invalid("Only a file in a folder that syncs can be shared by account: Desktop, Documents or Pictures"));
			}
			Ok(inner.csync_at(&path).filter(|(_, r)| !r.s("sent").is_empty()))
		})
	};
	// a file the cloud does not have yet goes up first
	let (id, record) = match placed(core)? {
		Some(found) => found,
		None => {
			round_noted(core).await?;
			placed(core)?.ok_or_else(|| ZError::new("offline", "The file could not be sent to your cloud yet, so it cannot be shared"))?
		}
	};
	let mut people = record.get("people").cloned().unwrap_or(json!([]));
	for one in args.list("people") {
		let role = one.opt_s("role");
		let (status, body) = ask(&url, &key, reqwest::Method::POST, "share", Some(json!({ "id": id, "who": one.s("who"), "role": role })), 30).await?;
		if status != 200 {
			return Err(refused(&body));
		}
		people = body["people"].clone();
	}
	core.with(|inner| {
		inner.cloud_sync.kept["files"][&id]["people"] = people.clone();
		inner.csync_save();
		inner.emit("share.changed", json!({ "share": id, "file": path }));
	});
	Ok(json!({ "path": path, "people": people }))
}

/// Ends sharing by account for the file at a path, when it is shared that way (else `None`).
/// One's own: `person` (an email or handle) is taken out, or everyone. Someone else's: this
/// account leaves it, and the copy here goes to the Trash.
pub async fn unshare(core: &Arc<Core>, actor: &Actor, args: &Value) -> ZResult<Option<Value>> {
	let path = core.with(|inner| inner.store.norm(args.s("path")))?;
	let Some((_, record)) = core.with(|inner| inner.csync_at(&path)) else { return Ok(None) };
	if record.b("theirs") {
		core.with(|inner| inner.trash_file(&path, actor, None))?;
		// said at once when the cloud can be reached, and at the next round when not
		let _ = round_noted(core).await;
		return Ok(Some(json!({ "path": path, "left": true })));
	}
	let out: Vec<Value> = record.list("people").iter().filter(|p| args.opt_s("person").is_none_or(|one| p.s("who") == one.trim().to_lowercase())).map(|p| json!({ "who": p["who"], "role": null })).collect();
	if out.is_empty() {
		return if args.opt_s("person").is_some() { Err(ZError::not_found("The file is not shared with them")) } else { Ok(None) };
	}
	share(core, &json!({ "path": path, "people": out })).await.map(Some)
}

fn urlencode(text: &str) -> String {
	text.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// A round, with how it went noted for Settings.
pub async fn round_noted(core: &Arc<Core>) -> ZResult<()> {
	let done = round(core).await;
	core.with(|inner| {
		if inner.link_key().is_some() || done.is_err() {
			inner.cloud_sync.kept["last"] = match &done {
				Ok(()) => json!({ "at": now() }),
				Err(e) => json!({ "at": now(), "error": e.message, "code": e.code }),
			};
			inner.csync_save();
		}
	});
	done
}

/// Which folders of the home sync on this ZimmoOS. One switched off is left as it is, here and
/// on the cloud; one switched on is read from the start of the cloud's list, which holds it whole.
pub fn folders(inner: &mut Inner, wanted: &[String]) -> ZResult<()> {
	if let Some(bad) = wanted.iter().find(|f| !ROOTS.contains(&f.as_str()) && *f != "Apps") {
		return Err(ZError::invalid(format!("\"{}\" is not a folder that can sync. Choose among {}, Apps", clip(bad, 40), ROOTS.join(", "))));
	}
	let mut was = inner.csync_folders();
	if inner.csync_apps() {
		was.push("Apps".to_string());
	}
	if wanted.iter().any(|f| !was.contains(f)) {
		inner.cloud_sync.kept["cursor"] = json!(0);
	}
	inner.cloud_sync.kept["folders"] = json!(wanted);
	inner.csync_save();
	inner.cloud_sync.poke.notify_one();
	Ok(())
}

/// Keeps this ZimmoOS in step for as long as the Core lives: a round when the cloud has news or
/// the person asks, and every little while for what changed here.
pub fn start(core: &Arc<Core>) {
	// ZIMMO_SYNC_MANUAL: the suites say when a round runs, so that two machines can be made to
	// change the same thing "at the same time"
	if std::env::var("ZIMMO_SYNC_MANUAL").is_ok_and(|v| !v.is_empty()) {
		return;
	}
	let poke = core.with(|inner| inner.cloud_sync.poke.clone());
	// one task waits on the cloud for news, so that a change elsewhere arrives at once
	let (listener, heard) = (core.clone(), poke.clone());
	tokio::spawn(async move {
		loop {
			let Some(((url, key), cursor)) = listener.with(|inner| inner.link_key().map(|line| (line, inner.cloud_sync.kept.i("cursor")))) else {
				tokio::time::sleep(std::time::Duration::from_secs(3)).await;
				continue;
			};
			match ask(&url, &key, reqwest::Method::GET, &format!("changes?since={cursor}&wait=25"), None, 40).await {
				Ok((200, got)) if !got.list("entries").is_empty() || got.i("seq") < cursor => {
					heard.notify_one();
					// the round reads them; until it has, the same answer would come again
					tokio::time::sleep(std::time::Duration::from_millis(700)).await;
				}
				Ok((200, _)) => {}
				Ok(_) => {
					heard.notify_one();
					tokio::time::sleep(std::time::Duration::from_secs(5)).await;
				}
				Err(_) => tokio::time::sleep(std::time::Duration::from_secs(5)).await,
			}
		}
	});
	let core = core.clone();
	tokio::spawn(async move {
		loop {
			let _ = round_noted(&core).await;
			let _ = tokio::time::timeout(std::time::Duration::from_millis(1500), poke.notified()).await;
		}
	});
}
