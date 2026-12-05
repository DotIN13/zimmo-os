//! Apps in sync (spec §8.5): the apps a person or their agents made travel between the person's
//! machines a version at a time.
//!
//! An app is code, and code is not merged the way a document is: it travels **whole**. A version
//! is the list of its files (`packages/leave.rs`: what runs, not what it was built with), each
//! named by the fingerprint of its bytes. The bytes are kept on the cloud once, under that
//! fingerprint, so a new version sends only the files that changed.
//!
//! **On the cloud** an account has one record an app: `{ user, id, commit, name, folder, own,
//! files: [{ path, hash, size }], size, seq, deleted, by, at }`. It is told to the account's
//! installs in the same numbered list as its files (`home/changes`, `kind: "app"`), so the order
//! of things, and a cloud that went back in time, are handled once for both.
//!
//! **On a ZimmoOS** (`kept.apps: { id: { cloud, local } }`, the version the cloud has and the one
//! here when they were last in step):
//!
//!   going up     an app of ~/Apps whose version is not the one last in step is sent: its list
//!                first, then the bytes the cloud says it lacks
//!   coming down  a version the cloud has and this machine does not is fetched into a folder
//!                beside the others, checked file by file against its fingerprints, and only then
//!                put in place of the app's folder. The earlier version stays in the app's history.
//!   two at once  a version made here that the cloud has not got is not replaced: it goes up, and
//!                stands. Of two machines' versions the one that reaches the cloud last stands
//!                everywhere, and the other is in its own machine's history.
//!   deleting     an app's folder put in the Trash through ZimmoOS is said, and goes to the Trash
//!                on the other machines, unless it was changed there since.
//!
//! **What it may reach is each machine's own to say.** A version that arrives holds here what the
//! app already held here; when its manifest asks for more, the person is asked on this machine.
//! The cloud carries an app, and cannot hand it the network, the person's files or a backend.
//! An app an agent made on another machine asks at first contact here, as an agent's app does.
//!
//! The apps that come with ZimmoOS do not sync: each machine has them from its own install.

use super::sync::{ask, offline, refused, Out};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::util::{clip, now, random_bytes, sha256_hex, Rec};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// An app's version is not a place for everything: files, and bytes in all.
const MOST_FILES: usize = 4000;
const MOST_BYTES: i64 = 500_000_000;

/// A file's place inside an app's folder, as it may travel: no climbing out, no hidden names.
fn place_ok(rel: &str) -> bool {
	let parts: Vec<&str> = rel.split('/').collect();
	rel.len() <= 400 && parts.len() <= 16 && !rel.contains('\\') && parts.iter().all(|s| !s.is_empty() && *s != "." && *s != ".." && !s.starts_with('.') && s.len() <= 200 && !s.chars().any(char::is_control))
}

/// An app folder's own name: "Fitness.app".
fn folder_ok(name: &str) -> bool {
	name.len() <= 120 && name.len() > 4 && name.ends_with(".app") && !name.starts_with('.') && !name.contains(['/', '\\']) && !name.chars().any(char::is_control)
}

fn app_id_ok(id: &str) -> bool {
	!id.is_empty() && id.len() <= 200 && !id.starts_with("zimmo.") && !id.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn commit_ok(commit: &str) -> bool {
	(7..=40).contains(&commit.len()) && commit.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn hash_ok(hash: &str) -> bool {
	hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// The files of a version as they travel, checked: `[(place, fingerprint)]`.
fn listed(files: &[Value]) -> ZResult<Vec<(String, String)>> {
	if files.is_empty() || files.len() > MOST_FILES {
		return Err(ZError::invalid(format!("An app's version is between one file and {MOST_FILES}")));
	}
	let mut out: Vec<(String, String)> = Vec::with_capacity(files.len());
	let mut seen = std::collections::HashSet::new();
	for file in files {
		let (rel, hash) = (file.s("path"), file.s("hash"));
		if !place_ok(rel) || !hash_ok(hash) || !seen.insert(rel.to_lowercase()) {
			return Err(ZError::invalid(format!("\"{}\" is not a file an app's version can hold", clip(rel, 80))));
		}
		out.push((rel.to_string(), hash.to_string()));
	}
	if !seen.contains("manifest.json") {
		return Err(ZError::invalid("An app's version has its manifest.json"));
	}
	Ok(out)
}

// ── on the cloud ─────────────────────────────────────────────────────────────

impl Inner {
	fn happ_key(user: &str, id: &str) -> String {
		format!("{user}\n{id}")
	}

	/// The bytes an account's apps keep on the cloud.
	pub fn home_apps_size(&self, user: &str) -> i64 {
		self.cloud.apps.values().filter(|a| a.s("user") == user && !a.b("deleted")).map(|a| a.i("size")).sum()
	}

	fn happ_shown(app: &Value) -> Value {
		json!({ "kind": "app", "id": app["id"], "commit": app["commit"], "name": app["name"], "folder": app["folder"], "own": app.b("own"), "files": app["files"], "size": app["size"], "seq": app["seq"], "deleted": app.b("deleted"), "by": app["by"], "changed": app["at"] })
	}

	/// The account's apps that changed after a number, for its list of changes.
	pub fn home_apps_since(&self, user: &str, since: i64) -> Vec<Value> {
		self.cloud.apps.values().filter(|a| a.s("user") == user && a.i("seq") > since).map(Self::happ_shown).collect()
	}

	/// A version of an app from an install: its list of files. The bytes each names must be on
	/// the cloud already; the answer says which are not.
	pub fn home_app_put(&mut self, user: &Value, install: &str, b: &Value) -> ZResult<Value> {
		let (uid, id) = (user.s("id").to_string(), b.s("id").to_string());
		if !app_id_ok(&id) || !commit_ok(b.s("commit")) || !folder_ok(b.s("folder")) {
			return Err(ZError::invalid("An app comes with its id, its version and its folder's name"));
		}
		let files = listed(b.list("files"))?;
		let missing: Vec<&str> = files.iter().map(|(_, hash)| hash.as_str()).filter(|hash| self.store.blob_file(hash).is_err()).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
		if !missing.is_empty() {
			return Err(ZError::invalid("The bytes of this version are not all on the cloud yet").with("missing", json!(missing)));
		}
		// measured here, not taken on the install's word
		let mut size = 0i64;
		let mut kept = vec![];
		for (rel, hash) in &files {
			let bytes = self.store.blob_file(hash).ok().and_then(|f| std::fs::metadata(f).ok()).map_or(0, |m| m.len() as i64);
			size += bytes;
			kept.push(json!({ "path": rel, "hash": hash, "size": bytes }));
		}
		if size > MOST_BYTES {
			return Err(ZError::new("too_large", format!("This version is {} MB: an app travels up to {} MB. Leave out what it was built with (a .gitignore, or sync.leave in its manifest)", size / 1_000_000, MOST_BYTES / 1_000_000)));
		}
		let key = Self::happ_key(&uid, &id);
		let known = self.cloud.apps.get(&key).cloned();
		let usage = self.home_usage(&uid);
		let before = known.as_ref().filter(|a| !a.b("deleted")).map_or(0, |a| a.i("size"));
		if usage.i("bytes") - before + size > usage.i("quota") {
			return Err(ZError::new("too_large", format!("Your Zimmo Cloud is full: it keeps {} MB of the {} MB it may", usage.i("bytes") / 1_000_000, usage.i("quota") / 1_000_000)));
		}
		// the same version again says nothing new
		if let Some(same) = known.as_ref().filter(|a| !a.b("deleted") && a.s("commit") == b.s("commit") && a["files"] == json!(kept)) {
			return Ok(Self::happ_shown(same));
		}
		let seq = self.home_next(&uid);
		let record = json!({ "user": uid, "id": id, "commit": b.s("commit"), "name": clip(b.opt_s("name").unwrap_or(&id), 100), "folder": b.s("folder"), "own": b.b("own"), "files": kept, "size": size, "seq": seq, "deleted": false, "by": install, "at": now() });
		self.cloud.apps.put(&mut self.db, &key, record.clone());
		Ok(Self::happ_shown(&record))
	}

	/// An app deleted on an install: its record stays, so that every other install learns of it.
	pub fn home_app_delete(&mut self, user: &Value, install: &str, id: &str) -> ZResult<Value> {
		let uid = user.s("id").to_string();
		let key = Self::happ_key(&uid, id);
		let Some(known) = self.cloud.apps.get(&key).cloned() else { return Err(ZError::not_found("Your Zimmo Cloud has no such app")) };
		if known.b("deleted") {
			return Ok(Self::happ_shown(&known));
		}
		let seq = self.home_next(&uid);
		let record = self.cloud.apps.get_mut(&key).expect("found above");
		record["deleted"] = json!(true);
		record["files"] = json!([]);
		record["size"] = json!(0);
		record["seq"] = json!(seq);
		record["by"] = json!(install);
		record["at"] = json!(now());
		let shown = Self::happ_shown(record);
		self.cloud.apps.save(&mut self.db, &key);
		Ok(shown)
	}

	/// May this account be handed these bytes as part of an app? Only when a version of its own names them now.
	pub fn home_app_names_blob(&self, user: &str, hash: &str) -> bool {
		self.cloud.apps.values().any(|a| a.s("user") == user && !a.b("deleted") && a.list("files").iter().any(|f| f.s("hash") == hash))
	}

	/// An account is deleted: its apps go with it.
	pub fn home_apps_forget(&mut self, user: &str) {
		let keys: Vec<String> = self.cloud.apps.values().filter(|a| a.s("user") == user).map(|a| Self::happ_key(user, a.s("id"))).collect();
		for key in keys {
			self.cloud.apps.remove(&self.db, &key);
		}
	}
}

// ── on a ZimmoOS: going up ───────────────────────────────────────────────────

/// One file of a version that is about to travel.
pub struct Travelling {
	pub rel: String,
	pub hash: String,
	pub file: PathBuf,
}

impl Inner {
	/// Do apps sync on this ZimmoOS? Chosen with the folders, in Settings.
	pub fn csync_apps(&self) -> bool {
		match self.cloud_sync.kept.get("folders").filter(|f| f.is_array()) {
			Some(_) => self.cloud_sync.kept.strings("folders").iter().any(|f| f == "Apps"),
			None => true,
		}
	}

	/// Is this the folder of an app of the person's own, straight in ~/Apps? (Built-in apps, and
	/// those that came with a shared file, are not theirs to sync.)
	fn csync_app_here(&self, folder: &str) -> bool {
		folder.strip_prefix(&format!("{}/Apps/", self.home())).is_some_and(|name| !name.contains('/'))
	}

	/// The apps whose version here is not the one last in step with the cloud.
	pub(super) fn csync_apps_scan(&mut self) -> Vec<Out> {
		if !self.csync_apps() {
			return vec![];
		}
		let person = self.sessions.person().map(|p| p.s("id").to_string());
		let mut out = vec![];
		for app in self.apps.list() {
			if app.built_in || !self.csync_app_here(&app.folder) || !app_id_ok(&app.id) {
				continue;
			}
			let kept = &self.cloud_sync.kept["apps"][&app.id];
			if kept.s("local") == app.commit || kept.s("blocked") == app.commit {
				continue;
			}
			let files: Vec<Travelling> = crate::packages::leave::files(&app.dir).files.into_iter().filter_map(|(rel, file)| Some(Travelling { hash: sha256_hex(std::fs::read(&file).ok()?), rel, file })).filter(|t| place_ok(&t.rel)).collect();
			// whose it is: the person's own, or an agent's (as it was where it was made)
			let own = self.apps.came(&app.id).map_or(app.author == person, |came| came.b("own"));
			out.push(Out::App { id: app.id.clone(), commit: app.commit.clone(), name: app.name.clone(), folder: app.folder.rsplit('/').next().unwrap_or("App.app").to_string(), own, files });
		}
		out
	}

	/// An app's folder is about to leave ~/Apps (to the Trash, or elsewhere): said to the cloud, so
	/// that it goes from the person's other machines.
	pub(super) fn csync_app_said(&mut self, folder: &str) {
		let Some(app) = self.apps.list().into_iter().find(|a| !a.built_in && a.folder == folder) else { return };
		let known = self.cloud_sync.kept["apps"].as_object_mut().and_then(|apps| apps.shift_remove(&app.id)).is_some();
		if !known {
			return;
		}
		let mut said = self.cloud_sync.kept.list("said").to_vec();
		said.push(json!({ "id": app.id, "what": "app", "at": now() }));
		self.cloud_sync.kept["said"] = json!(said);
	}

	/// The cloud went back in time, or is another copy of its store: every app here goes up again.
	pub(super) fn csync_apps_again(&mut self) {
		for (_, kept) in self.cloud_sync.kept["apps"].as_object_mut().into_iter().flatten() {
			kept["local"] = json!("");
			kept["cloud"] = json!("");
		}
	}
}

/// A version sent: its list, then the bytes the cloud lacks, then its list again.
pub(super) async fn send(core: &Arc<Core>, url: &str, key: &str, id: String, commit: String, name: String, folder: String, own: bool, files: Vec<Travelling>) -> ZResult<()> {
	let body = json!({ "id": id, "commit": commit, "name": name, "folder": folder, "own": own, "files": files.iter().map(|t| json!({ "path": t.rel, "hash": t.hash })).collect::<Vec<_>>() });
	let mut answered = ask(url, key, reqwest::Method::POST, "app", Some(body.clone()), 120).await?;
	if answered.0 != 200 && answered.1["error"].get("missing").is_some() {
		let mut refused_bytes = None;
		for hash in answered.1["error"].strings("missing") {
			let Some(file) = files.iter().find(|t| t.hash == hash) else { continue };
			let bytes = std::fs::read(&file.file)?;
			let sent = reqwest::Client::new().post(format!("{}/cloud/api/home/blob?hash={hash}", url.trim_end_matches('/'))).bearer_auth(key).body(bytes).timeout(std::time::Duration::from_secs(600)).send().await.map_err(offline)?;
			if !sent.status().is_success() {
				let status = sent.status().as_u16();
				let said: Value = sent.text().await.ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
				// asked to wait: the round ends, and the next goes on from the bytes already there
				if status == 429 {
					return Err(refused(&said));
				}
				refused_bytes = Some((if status == 413 { 413 } else { 400 }, said));
				break;
			}
		}
		answered = match refused_bytes {
			Some(no) => no,
			None => ask(url, key, reqwest::Method::POST, "app", Some(body), 120).await?,
		};
	}
	let (status, said) = answered;
	core.with(|inner| -> ZResult<()> {
		let left = format!("app:{id}");
		match status {
			200 => {
				inner.cloud_sync.kept["apps"][&id] = json!({ "cloud": commit, "local": commit });
				inner.csync_app_took(&left);
			}
			// the cloud is full, or the version is more than an app may be: left out and said, and
			// not tried again until the app has another version
			413 | 400 | 403 => {
				inner.cloud_sync.kept["apps"][&id]["blocked"] = json!(commit);
				inner.csync_app_left(&left, &format!("Apps/{folder}"), said["error"].opt_s("message").unwrap_or("The cloud did not take it"));
			}
			_ => return Err(refused(&said)),
		}
		Ok(())
	})
}

/// An app's deletion said to the cloud.
pub(super) async fn send_gone(core: &Arc<Core>, url: &str, key: &str, id: &str) -> ZResult<()> {
	let (status, body) = ask(url, key, reqwest::Method::POST, "app-delete", Some(json!({ "id": id })), 30).await?;
	if status != 200 && status != 404 {
		return Err(refused(&body));
	}
	core.with(|inner| {
		let left: Vec<Value> = inner.cloud_sync.kept.list("said").iter().filter(|s| !(s.s("what") == "app" && s.s("id") == id)).cloned().collect();
		inner.cloud_sync.kept["said"] = json!(left);
	});
	Ok(())
}

// ── on a ZimmoOS: coming down ────────────────────────────────────────────────

/// A version to bring here: where it is put together, the files to fetch, and those this
/// machine already has in the version it runs.
struct Fetch {
	stage: PathBuf,
	need: Vec<(String, String)>,
	have: Vec<(String, PathBuf)>,
}

impl Inner {
	/// What to do about one app in the cloud's list: nothing, or fetch it.
	fn csync_app_plan(&mut self, e: &Value) -> ZResult<Option<Fetch>> {
		let id = e.s("id");
		if !self.csync_apps() || !app_id_ok(id) {
			return Ok(None);
		}
		let kept = self.cloud_sync.kept["apps"].get(id).cloned();
		let local = self.apps.current(id);
		if local.as_ref().is_some_and(|a| a.built_in || !self.csync_app_here(&a.folder)) {
			return Ok(None);
		}
		if e.b("deleted") {
			if let Some(apps) = self.cloud_sync.kept["apps"].as_object_mut() {
				apps.shift_remove(id);
			}
			// only a version that was in step goes; one made here since stays, and goes up again
			if let (Some(kept), Some(app)) = (kept, local) {
				if kept.s("local") == app.commit {
					let person = self.csync_app_person()?;
					let _ = self.trash_file(&app.folder, &person, None);
				}
			}
			return Ok(None);
		}
		if !commit_ok(e.s("commit")) || !folder_ok(e.s("folder")) {
			return Err(ZError::invalid("The cloud named an app in a way no ZimmoOS sends one"));
		}
		if kept.as_ref().is_some_and(|k| k.s("cloud") == e.s("commit")) {
			return Ok(None);
		}
		if let Some(app) = &local {
			// the same version, made on both machines
			if app.commit == e.s("commit") {
				self.cloud_sync.kept["apps"][id] = json!({ "cloud": app.commit, "local": app.commit });
				return Ok(None);
			}
			// a version made here that the cloud has not got: it goes up, and stands
			if kept.as_ref().is_none_or(|k| k.s("local") != app.commit) {
				return Ok(None);
			}
		}
		let files = listed(e.list("files"))?;
		// what this machine's version already holds is not fetched again
		let mine: std::collections::HashMap<String, PathBuf> = local.as_ref().map(|app| crate::packages::leave::files(&app.dir).files.into_iter().filter_map(|(_, file)| Some((sha256_hex(std::fs::read(&file).ok()?), file))).collect()).unwrap_or_default();
		let stage = self.store.inner.join("arriving").join(hex::encode(random_bytes(6)));
		let (mut need, mut have) = (vec![], vec![]);
		for (rel, hash) in files {
			match mine.get(&hash) {
				Some(file) => have.push((rel, file.clone())),
				None => need.push((rel, hash)),
			}
		}
		Ok(Some(Fetch { stage, need, have }))
	}

	fn csync_app_person(&mut self) -> ZResult<crate::can::Actor> {
		let who = self.sessions.person().map(|p| p.s("id").to_string()).ok_or_else(|| ZError::invalid("No account yet"))?;
		self.actor(&who).ok_or_else(|| ZError::invalid("No account yet"))
	}

	fn csync_app_left(&mut self, id: &str, path: &str, why: &str) {
		self.cloud_sync.kept["left"][id] = json!({ "path": path, "why": clip(why, 200), "at": now() });
	}
	fn csync_app_took(&mut self, id: &str) {
		if let Some(left) = self.cloud_sync.kept["left"].as_object_mut() {
			left.remove(id);
		}
	}

	/// A version put together beside the others, every file checked: it takes the app's place.
	fn csync_app_place(&mut self, e: &Value, stage: &Path) -> ZResult<()> {
		let id = e.s("id").to_string();
		// the cloud cannot pass one app off as another: the manifest that arrived says which it is
		let manifest: Value = std::fs::read_to_string(stage.join("manifest.json")).ok().and_then(|text| serde_json::from_str(&text).ok()).filter(Value::is_object).ok_or_else(|| ZError::invalid("The app that arrived has no manifest that reads"))?;
		if manifest.s("id") != id {
			return Err(ZError::invalid("The app that arrived is not the one the cloud named"));
		}
		let local = self.apps.current(&id).filter(|a| !a.built_in && self.csync_app_here(&a.folder));
		// changed here while it was being fetched: this machine's version stands, and goes up
		if local.as_ref().is_some_and(|app| self.cloud_sync.kept["apps"][&id].s("local") != app.commit) {
			return Ok(());
		}
		let dest = match &local {
			Some(app) => app.folder.clone(),
			None => {
				let dir = format!("{}/Apps", self.home());
				let wanted = format!("{dir}/{}", e.s("folder"));
				if self.store.exists(&wanted) { self.store.free_name(&dir, e.s("folder")) } else { wanted }
			}
		};
		// what it may reach here: what it held here already. The rest is the person's to allow.
		let asked = manifest.strings("capabilities");
		let held = local.as_ref().map(|app| app.capabilities.clone()).unwrap_or_default();
		let allowed: Vec<String> = asked.iter().filter(|c| held.contains(c)).cloned().collect();
		let host = self.store.host(&dest)?;
		if let Some(parent) = host.parent() {
			std::fs::create_dir_all(parent)?;
		}
		// a backend of the version that goes does not outlive it
		self.backends_stop(&id);
		let aside = stage.with_extension("was");
		let had = host.exists();
		if had {
			std::fs::rename(&host, &aside)?;
		}
		// (put together on another disk than the home is on: copied instead of moved)
		if std::fs::rename(stage, &host).is_err() {
			if let Err(e) = crate::apps::copy_dir(stage, &host, &|_| false) {
				let _ = std::fs::remove_dir_all(&host);
				if had {
					let _ = std::fs::rename(&aside, &host);
				}
				return Err(e.into());
			}
		}
		let _ = std::fs::remove_dir_all(&aside);
		self.apps.arrived(&self.store, &id, &allowed, e.b("own"));
		let Some(now_here) = self.apps.current(&id) else { return Err(ZError::invalid("The app that arrived could not be read as an app")) };
		self.cloud_sync.kept["apps"][&id] = json!({ "cloud": e.s("commit"), "local": now_here.commit });
		self.csync_app_took(&format!("app:{id}"));
		let apps = self.apps_summaries();
		self.emit("shell.apps", json!({ "apps": apps }));
		self.csync_app_ask(&id);
		Ok(())
	}

	/// An app that came from another machine asks for more than it holds here: the person is
	/// asked, once a version while this Core runs.
	pub(super) fn csync_app_ask(&mut self, id: &str) {
		let Some(app) = self.apps.current(id) else { return };
		let Some(came) = self.apps.came(id).cloned() else { return };
		let asked = app.manifest.strings("capabilities");
		let more: Vec<String> = asked.iter().filter(|c| !app.capabilities.contains(c)).cloned().collect();
		if more.is_empty() || self.cloud_sync.app_asks.get(id).is_some_and(|commit| *commit == app.commit) {
			return;
		}
		// asked by ZimmoOS itself, in its own name: nobody's agent stands behind it
		let (app_id, own) = (id.to_string(), came.b("own"));
		let core = self.core_actor();
		let sent = self.notices_send(
			&core,
			&json!({
				"kind": "confirm",
				"title": clip(&format!("{} came from another of your machines", app.name), 140),
				"body": format!("To work as it does there it asks for more than it holds on this machine: {}. Allow it here?", more.join(", ")),
				"actions": [{ "id": "yes", "label": "Allow", "style": "primary" }, { "id": "no", "label": "Not now" }],
				"data": { "app": id },
			}),
		);
		let Ok(sent) = sent else { return };
		self.notices_after(
			sent.s("id"),
			Box::new(move |inner, action| {
				// still the version that asked? what a later one asks is asked again
				let still = inner.apps.current(&app_id).is_some_and(|app| app.manifest.strings("capabilities") == asked);
				if action == "yes" && still {
					inner.apps.arrived(&inner.store, &app_id, &asked, own);
					let apps = inner.apps_summaries();
					inner.emit("shell.apps", json!({ "apps": apps }));
				}
			}),
		);
		self.cloud_sync.app_asks.insert(id.to_string(), app.commit.clone());
	}
}

/// One app of the cloud's list, taken in. A version that cannot be taken (its bytes are not the
/// ones it names, its list is not one a ZimmoOS sends) is left out and said, and the list goes
/// on; only the cloud being out of reach stops the round.
pub(super) async fn take(core: &Arc<Core>, url: &str, key: &str, e: &Value) -> ZResult<()> {
	let done = bring(core, url, key, e).await;
	match done {
		Err(err) if err.code != "offline" => core.with(|inner| {
			let folder = if folder_ok(e.s("folder")) { e.s("folder") } else { "an app" };
			inner.csync_app_left(&format!("app:{}", clip(e.s("id"), 200)), &format!("Apps/{folder}"), &format!("This version could not be brought here: {}", err.message));
			Ok(())
		}),
		other => other,
	}
}

async fn bring(core: &Arc<Core>, url: &str, key: &str, e: &Value) -> ZResult<()> {
	let Some(fetch) = core.with(|inner| inner.csync_app_plan(e))? else { return Ok(()) };
	let put = |rel: &str| -> ZResult<PathBuf> {
		let file = fetch.stage.join(rel);
		if let Some(parent) = file.parent() {
			std::fs::create_dir_all(parent)?;
		}
		Ok(file)
	};
	let staged = async {
		for (rel, from) in &fetch.have {
			std::fs::copy(from, put(rel)?)?;
		}
		for (rel, hash) in &fetch.need {
			let got = reqwest::Client::new().get(format!("{}/cloud/api/home/blob?hash={hash}", url.trim_end_matches('/'))).bearer_auth(key).timeout(std::time::Duration::from_secs(600)).send().await.map_err(offline)?;
			if !got.status().is_success() {
				return Err(ZError::not_found(format!("the cloud does not have the bytes of {rel}")));
			}
			let bytes = got.bytes().await.map_err(offline)?;
			if sha256_hex(&bytes) != *hash {
				return Err(ZError::invalid(format!("the cloud sent other bytes for {rel} than the version names")));
			}
			std::fs::write(put(rel)?, &bytes)?;
		}
		Ok(())
	}
	.await;
	let placed = match staged {
		Ok(()) => core.with(|inner| inner.csync_app_place(e, &fetch.stage)),
		Err(err) => Err(err),
	};
	let _ = std::fs::remove_dir_all(&fetch.stage);
	placed
}
