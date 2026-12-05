//! The apps: packages in /System/Apps and ~/Apps, each a folder ending in .app with a manifest
//! (spec §3.1). An app's version is a commit: the git commit when the folder is a repository, else a
//! hash of its files, so a version always names exactly one set of code.

use crate::error::{ZError, ZResult};
use crate::store::{type_of_name, Store};
use crate::util::{now, pretty1, Rec};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug)]
pub struct App {
	/// Where it is among the person's folders, and on disk.
	pub folder: String,
	pub dir: PathBuf,
	pub manifest: Value,
	pub id: String,
	pub name: String,
	pub commit: String,
	pub built_in: bool,
	/// The large files its page starts with, which the shell may fetch before a window of it opens.
	pub ahead: Vec<String>,
	pub disabled: bool,
	/// It came from another of the person's machines, where an agent made it (cloud/apps.rs): what
	/// it reaches for the first time is asked here, as for an agent's app made here.
	pub asks: bool,
	pub author: Option<String>,
	pub capabilities: Vec<String>,
	pub schema: Option<Value>,
	pub actions: Value,
}

fn read_json(file: &Path) -> Option<Value> {
	serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

fn matches(pattern: &str, mime: Option<&str>) -> bool {
	let Some(mime) = mime else { return false };
	pattern == mime || (pattern.ends_with("/*") && mime.starts_with(&pattern[..pattern.len() - 1]))
}

fn ext_of(name: &str) -> String {
	Path::new(name).extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_default()
}

impl App {
	fn read(folder: &str, dir: &Path, manifest: Value, commit: String, built_in: bool) -> App {
		let file = |key: &str, default: &str| dir.join(manifest.opt_s(key).unwrap_or(default));
		App {
			folder: folder.to_string(),
			dir: dir.to_path_buf(),
			id: manifest.s("id").to_string(),
			name: manifest.opt_s("name").unwrap_or(manifest.s("id")).to_string(),
			commit,
			built_in,
			disabled: false,
			asks: false,
			author: manifest.opt_s("author").map(str::to_string).or(built_in.then(|| "zimmo.core".to_string())),
			capabilities: manifest.strings("capabilities"),
			schema: read_json(&file("schema", "schema.json")),
			actions: read_json(&file("actions", "actions.json")).unwrap_or(json!({})),
			// (only for an app served the fast way: pack.rs)
			ahead: if built_in { std::fs::read_to_string(file("entry", "index.html")).map(|html| crate::pack::ahead(dir, &html)).unwrap_or_default() } else { vec![] },
			manifest,
		}
	}

	/// "zimmo.sticker@a41b9d0": the app at one commit.
	pub fn app_ref(&self) -> String {
		format!("{}@{}", self.id, self.commit)
	}

	/// The entry of the manifest's `opens` that takes a file of this type and name.
	pub fn opens_type(&self, mime: Option<&str>, name: &str) -> Option<&Value> {
		let ext = ext_of(name);
		self.manifest.list("opens").iter().find(|o| o.opt_s("ext").is_some_and(|e| e == ext) || o.opt_s("mime").is_some_and(|m| matches(m, mime)))
	}

	pub fn role_for(&self, mime: Option<&str>, name: &str) -> Option<&str> {
		self.opens_type(mime, name)?.opt_s("role")
	}

	pub fn action_names(&self) -> Vec<String> {
		self.actions.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default()
	}

	/// What the shell and agents see of an app.
	pub fn summary(&self) -> Value {
		let m = &self.manifest;
		let or_null = |key: &str| m.get(key).cloned().unwrap_or(Value::Null);
		json!({
			"id": self.id,
			"ref": self.app_ref(),
			"name": self.name,
			"label": or_null("label"),
			"commit": self.commit,
			"folder": self.folder,
			"builtIn": self.built_in,
			"disabled": self.disabled,
			"author": self.author,
			"opens": m.get("opens").cloned().unwrap_or(json!([])),
			"creates": or_null("creates"),
			"slots": m.get("slots").cloned().unwrap_or(json!([])),
			"capabilities": self.capabilities,
			"actions": self.action_names(),
			"icon": or_null("icon"),
			"window": or_null("window"),
			"runsOn": m.get("runsOn").cloned().unwrap_or(json!({ "browser": true, "backend": "none", "devices": ["desktop", "tablet", "phone"] })),
			"exposes": m.get("exposes") != Some(&Value::Bool(false)),
			"ahead": self.ahead,
			"stamp": if self.built_in { json!(crate::pack::stamp(&self.dir)) } else { Value::Null },
		})
	}
}

/// The commit of an app folder: git's when it is a repository, else a hash of every file in it.
pub fn commit_of(dir: &Path) -> String {
	if dir.join(".git").exists() {
		if let Ok(out) = std::process::Command::new("git").arg("-C").arg(dir).args(["rev-parse", "--short=7", "HEAD"]).output() {
			let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
			if out.status.success() && !text.is_empty() {
				return text;
			}
		}
	}
	// every file of the version (packages/leave.rs), by its place and its bytes: the same on
	// every machine that has the same version
	let mut hash = Sha1::new();
	for (rel, file) in crate::packages::leave::files(dir).files {
		hash.update(rel.as_bytes());
		hash.update(std::fs::read(&file).unwrap_or_default());
	}
	hex::encode(hash.finalize())[..7].to_string()
}

/// A name as one safe folder name, as a browser's encodeURIComponent writes it.
fn encode(name: &str) -> String {
	name.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

pub fn copy_dir(from: &Path, to: &Path, skip: &dyn Fn(&str) -> bool) -> std::io::Result<()> {
	std::fs::create_dir_all(to)?;
	for entry in std::fs::read_dir(from)? {
		let entry = entry?;
		let name = entry.file_name().to_string_lossy().to_string();
		if skip(&name) {
			continue;
		}
		if entry.path().is_dir() {
			copy_dir(&entry.path(), &to.join(&name), skip)?;
		} else {
			std::fs::copy(entry.path(), to.join(&name))?;
		}
	}
	Ok(())
}

pub struct Apps {
	by_id: indexmap::IndexMap<String, Arc<App>>,
	/// "id@commit" → that version, loaded from its kept copy.
	at_commit: HashMap<String, Arc<App>>,
	state_file: PathBuf,
	/// `{ disabled: [ids], defaults: { type: id }, current: { id: commit }, arrived: { id: { allowed, own } } }`
	pub saved: Value,
	/// Every commit of an installed app is kept here, side by side (spec §3.1).
	kept: PathBuf,
	/// The app the person chose for a kind of file, by its ending (".md" → an app's id): Settings
	/// keeps these in the shell's state, and the desk hands them over whenever that state changes.
	pub by_ending: HashMap<String, String>,
}

impl Apps {
	pub fn new(store: &Store) -> Apps {
		let state_file = store.inner.join("apps.json");
		let mut saved = json!({ "disabled": [], "defaults": {}, "current": {} });
		if let Some(Value::Object(read)) = read_json(&state_file) {
			for (k, v) in read {
				saved[k] = v;
			}
		}
		let mut apps = Apps { by_id: Default::default(), at_commit: HashMap::new(), state_file, saved, kept: store.inner.join("apps"), by_ending: HashMap::new() };
		apps.scan(store);
		apps
	}

	fn kept_dir(&self, id: &str, commit: &str) -> PathBuf {
		self.kept.join(encode(id)).join(commit)
	}

	/// Keeps a copy of an app's folder under its commit, once.
	fn keep(&self, app: &App) {
		let dir = self.kept_dir(&app.id, &app.commit);
		if dir.exists() {
			return;
		}
		// (a folder that is a repository is kept as it stands; any other as its version's files)
		let copied = if app.dir.join(".git").exists() { copy_dir(&app.dir, &dir, &|name| name == ".git") } else { crate::packages::leave::copy(&crate::packages::leave::files(&app.dir), &dir) };
		if copied.is_ok() {
			let _ = std::fs::write(dir.join(".kept"), json!({ "at": now() }).to_string());
		}
	}

	/// An installed app's commits, oldest first, with which one new files use.
	pub fn versions(&self, id: &str) -> Vec<Value> {
		let dir = self.kept.join(encode(id));
		let current = self.by_id.get(id).map(|a| a.commit.clone());
		let mut list: Vec<Value> = std::fs::read_dir(&dir)
			.map(|read| {
				read.filter_map(Result::ok)
					.map(|e| {
						let commit = e.file_name().to_string_lossy().to_string();
						let at = read_json(&e.path().join(".kept")).map(|k| k.i("at")).unwrap_or(0);
						json!({ "commit": commit, "at": at, "current": Some(&commit) == current.as_ref() })
					})
					.collect()
			})
			.unwrap_or_default();
		list.sort_by_key(|v| v.i("at"));
		list
	}

	fn load(&mut self, id: &str, commit: &str) -> Option<Arc<App>> {
		let key = format!("{id}@{commit}");
		if let Some(app) = self.at_commit.get(&key) {
			return Some(app.clone());
		}
		let dir = self.kept_dir(id, commit);
		let manifest = read_json(&dir.join("manifest.json"))?;
		let live = self.by_id.get(id)?;
		let mut app = App::read(&live.folder, &dir, manifest, commit.to_string(), false);
		app.disabled = live.disabled;
		self.settle(&mut app);
		let app = Arc::new(app);
		self.at_commit.insert(key, app.clone());
		Some(app)
	}

	/// Makes an earlier commit the one new files and unbound files use; files bound to a commit stay
	/// on theirs. With no commit named, the one before the current.
	pub fn rollback(&mut self, store: &Store, id: &str, commit: Option<&str>) -> ZResult<String> {
		let list = self.versions(id);
		let at = list.iter().position(|v| v.b("current"));
		let target = match commit {
			Some(c) => list.iter().find(|v| v.s("commit") == c),
			None => at.and_then(|i| i.checked_sub(1)).and_then(|i| list.get(i)),
		};
		let Some(target) = target else {
			return Err(ZError::not_found(match commit {
				Some(c) => format!("{id} has no commit {c}. It has: {}", list.iter().map(|v| v.s("commit")).collect::<Vec<_>>().join(", ")),
				None => format!("{id} has no earlier commit to go back to"),
			}));
		};
		let chosen = target.s("commit").to_string();
		self.saved["current"][id] = json!(chosen);
		self.save();
		self.scan(store);
		Ok(chosen)
	}

	/// Reads every app folder again; called on start and after an app is written.
	pub fn scan(&mut self, store: &Store) {
		self.by_id.clear();
		self.at_commit.clear();
		let home = store.home();
		for (place, built_in) in [("/System/Apps".to_string(), true), (format!("{home}/Apps"), false), (format!("{home}/Apps/Shared"), false)] {
			if !store.is_folder(&place) {
				continue;
			}
			for item in store.list(&place).unwrap_or_default() {
				if item.s("kind") != "app" {
					continue;
				}
				let Ok(dir) = store.host(item.s("path")) else { continue };
				let Some(manifest) = read_json(&dir.join("manifest.json")) else { continue };
				let id = manifest.s("id").to_string();
				// the zimmo. prefix is reserved for built-ins (spec §3.1)
				if id.is_empty() || (!built_in && id.starts_with("zimmo.")) {
					continue;
				}
				let mut app = App::read(item.s("path"), &dir, manifest, commit_of(&dir), built_in);
				app.disabled = self.saved.strings("disabled").contains(&app.id);
				self.settle(&mut app);
				let app = Arc::new(app);
				self.by_id.insert(id.clone(), app.clone());
				if built_in {
					continue; // built-ins come with the system and move with it
				}
				self.keep(&app);
				// rolled back: an earlier commit stands in as the current one
				let chosen = self.saved["current"].opt_s(&id).map(str::to_string);
				if let Some(chosen) = chosen.filter(|c| *c != app.commit) {
					self.at_commit.remove(&format!("{id}@{chosen}"));
					if let Some(earlier) = self.load(&id, &chosen) {
						self.by_id.insert(id, earlier);
					}
				}
			}
		}
	}

	fn save(&self) {
		let _ = std::fs::write(&self.state_file, pretty1(&self.saved));
	}

	pub fn list(&self) -> Vec<Arc<App>> {
		self.by_id.values().cloned().collect()
	}

	/// The installed app with an id (not a ref), as it is now.
	pub fn current(&self, id: &str) -> Option<Arc<App>> {
		self.by_id.get(id).cloned()
	}

	/// An app by id, or by "id@commit". A file bound to a commit opens in exactly that code; one
	/// whose commit is gone opens in the current.
	pub fn get(&mut self, app_ref: &str) -> Option<Arc<App>> {
		if app_ref.is_empty() {
			return None;
		}
		let (id, commit) = match app_ref.rfind('@') {
			Some(at) if at > 0 => (&app_ref[..at], Some(&app_ref[at + 1..])),
			_ => (app_ref, None),
		};
		let app = self.by_id.get(id)?.clone();
		match commit {
			Some(c) if c != app.commit => Some(self.load(id, c).unwrap_or(app)),
			_ => Some(app),
		}
	}

	/// A new commit was written to an app's folder: it becomes the current one.
	pub fn written(&mut self, store: &Store, id: &str) {
		// installed here on purpose: it holds what its author was cut to here, no longer what came
		for kept in ["current", "arrived"] {
			if let Some(of) = self.saved[kept].as_object_mut() {
				of.shift_remove(id);
			}
		}
		self.save();
		self.scan(store);
	}

	/// An app that came from another of the person's machines holds, here, only what the person
	/// allowed it here; and one an agent made there asks as an agent's app does.
	fn settle(&self, app: &mut App) {
		let Some(came) = self.saved["arrived"].get(&app.id).filter(|_| !app.built_in) else { return };
		let allowed = came.strings("allowed");
		app.capabilities.retain(|c| allowed.contains(c));
		app.asks = !came.b("own");
	}

	/// A version of an app was put in place from another of the person's machines: it is the
	/// current one, holding `allowed` of what its manifest asks. `own`: the person made it there.
	pub fn arrived(&mut self, store: &Store, id: &str, allowed: &[String], own: bool) {
		if let Some(current) = self.saved["current"].as_object_mut() {
			current.shift_remove(id);
		}
		self.saved["arrived"][id] = json!({ "allowed": allowed, "own": own });
		self.save();
		self.scan(store);
	}

	/// Did this app come from another machine, and with what allowed?
	pub fn came(&self, id: &str) -> Option<&Value> {
		self.saved["arrived"].get(id)
	}

	pub fn need(&mut self, app_ref: &str) -> ZResult<Arc<App>> {
		self.get(app_ref).ok_or_else(|| ZError::not_found(format!("No app \"{app_ref}\" is installed")))
	}

	/// The app a file opens in: its binding, else the default for its type (spec §4.2).
	pub fn for_file(&mut self, zpath: &str, binding: Option<&Value>, mime: Option<&str>) -> Option<Arc<App>> {
		if let Some(bound) = binding.and_then(|b| b.opt_s("app")).filter(|a| !a.is_empty()) {
			return self.get(bound);
		}
		let name = zpath.rsplit('/').next().unwrap_or(zpath);
		let kind = mime.map(str::to_string).or_else(|| type_of_name(name).map(str::to_string));
		// the person's choice for files with this ending, while that app is there and opens them
		let ending = name.rfind('.').filter(|at| *at > 0).map(|at| name[at..].to_lowercase());
		if let Some(app) = ending.and_then(|e| self.by_ending.get(&e)).and_then(|id| self.by_id.get(id)).filter(|a| !a.disabled && a.opens_type(kind.as_deref(), name).is_some()) {
			return Some(app.clone());
		}
		if let Some(chosen) = kind.as_deref().and_then(|k| self.saved["defaults"].opt_s(k)) {
			if let Some(app) = self.by_id.get(chosen) {
				return Some(app.clone());
			}
		}
		let able: Vec<&Arc<App>> = self.by_id.values().filter(|a| !a.disabled && a.opens_type(kind.as_deref(), name).is_some()).collect();
		able.iter().find(|a| a.built_in && a.role_for(kind.as_deref(), name) == Some("edit")).or_else(|| able.iter().find(|a| a.built_in)).or(able.first()).map(|a| (*a).clone())
	}

	pub fn set_default(&mut self, mime: &str, id: &str) {
		self.saved["defaults"][mime] = json!(id);
		self.save();
	}

	pub fn set_disabled(&mut self, id: &str, off: bool) {
		let mut list = self.saved.strings("disabled");
		list.retain(|d| d != id);
		if off {
			list.push(id.to_string());
		}
		self.saved["disabled"] = json!(list);
		self.save();
		// an app is shared by everything that holds it; a fresh copy carries the new switch
		if let Some(app) = self.by_id.get(id) {
			let mut next = App::read(&app.folder, &app.dir, app.manifest.clone(), app.commit.clone(), app.built_in);
			next.disabled = off;
			self.settle(&mut next);
			self.by_id.insert(id.to_string(), Arc::new(next));
		}
	}

	/// A file of an app's package, for its frame; nothing outside the folder.
	pub fn asset(&mut self, app_ref: &str, rel: &str) -> Option<(PathBuf, String)> {
		let app = self.get(app_ref)?;
		let rel = if rel.is_empty() { app.manifest.opt_s("entry").unwrap_or("index.html") } else { rel };
		if rel.split(['/', '\\']).any(|part| part == "..") || rel.starts_with('/') {
			return None;
		}
		let file = app.dir.join(rel);
		if !file.is_file() {
			return None;
		}
		// a link inside the package that points out of it is not followed
		let (real, base) = (file.canonicalize().ok()?, app.dir.canonicalize().ok()?);
		if !real.starts_with(&base) {
			return None;
		}
		let mime = type_of_name(&file.to_string_lossy()).unwrap_or("application/octet-stream").to_string();
		Some((file, mime))
	}
}
