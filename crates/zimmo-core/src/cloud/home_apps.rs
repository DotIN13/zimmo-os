//! The apps that sync, as the cloud keeps them (spec §8.5 "Apps in sync"): one record an app for
//! each account, told to its installs in the same numbered list as its files. How a ZimmoOS sends
//! and takes them is `cloud/apps.rs`.

use super::listed;
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::util::{clip, now, Rec};
use serde_json::{json, Value};
use zimmo_protocol::{app_id_ok, commit_ok, folder_ok, MOST_BYTES};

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

