//! An account's home on Zimmo Cloud (spec §8.5): the files of the folders its ZimmoOS installs
//! keep in step. This is the cloud's side; a ZimmoOS's own side is `cloud/sync.rs`.
//!
//! The cloud keeps every synced file as what it is on a ZimmoOS: a real file under the cloud's own
//! store (`~/Homes/<account>/…`), with its merging document and its history. So the cloud does for
//! a home file what it does for a shared one: it takes a change as the document's own update,
//! merges it, and hands the other installs what they lack. Two machines' changes to one file come
//! together field by field. What the documents cannot settle, the cloud does, being the one place
//! every install asks:
//!
//!   names       two files given one name: the first to arrive keeps it, the other is "Name 2".
//!   order       every change to a home (a file made, changed, moved, deleted) takes the home's
//!               next number. An install asks for "everything after number N" and so never misses
//!               one, whatever happened to its line meanwhile.
//!   deletions   said by an install, never guessed from a file not being there. A deleted file
//!               goes to the cloud's Trash and leaves a record, so an install that was away learns
//!               of it; a change that arrives for it afterwards is told "gone", and the install
//!               that made it keeps its copy as a new file.
//!   bytes       a picture's or a PDF's bytes travel beside its document, named by their
//!               fingerprint, and are handed only to the account whose file names them.
//!
//! **Sharing by account** is the same file, with other accounts let in: a record names who else may
//! read it (`viewer`) or change it too (`editor`). Their installs are told of it in their own
//! numbered list and keep a copy under "Shared with me"; an editor's change arrives like the
//! owner's. Only the owner moves, deletes or shares a file. An address with no account yet is
//! kept as an invitation, taken up when that address has a confirmed account.
//!
//! A home's record of a file: `{ id, user, path, seq, have, deleted, blob, app, mime, codec, size,
//! changed, by, shared: { account: { role, seq, as } }, unshared: { account: seq }, invited:
//! { email: role } }`. `id` is chosen by the install that made the file and written into the file's
//! binding there before it is sent, so sending it twice makes it once.
//!
//! The cloud's store says which copy of itself it is (`generation`): a cloud put back from a
//! backup answers with numbers lower than an install has seen, and the install then treats the
//! home as newly met (what it has goes up again; nothing of its own is deleted).

use crate::can::Actor;
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::shares::{b64, unb64};
use crate::util::{clip, now, random_bytes, Rec};
use serde_json::{json, Value};

/// The folders of a home that sync.
pub const ROOTS: [&str; 3] = ["Desktop", "Documents", "Pictures"];
/// The most one answer about changes carries.
const PAGE: usize = 400;

/// A path inside a home, as an install names it: under a folder that syncs, with no step that
/// leads elsewhere or is hidden.
pub fn path_ok(rel: &str) -> bool {
	let parts: Vec<&str> = rel.split('/').collect();
	rel.len() <= 800 && parts.len() >= 2 && parts.len() <= 24 && ROOTS.contains(&parts[0]) && !rel.contains('\\') && parts.iter().all(|s| !s.is_empty() && *s != "." && *s != ".." && !s.starts_with('.') && s.len() <= 200 && !s.chars().any(char::is_control))
}

pub fn id_ok(id: &str) -> bool {
	id.len() == 18 && id.starts_with("f_") && id[2..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn gone() -> ZError {
	ZError::invalid("That file was deleted from your Zimmo Cloud").with("gone", json!(true))
}

impl Inner {
	/// Which copy of its store this cloud is: made once, and gone with the store.
	pub fn home_generation(&mut self) -> String {
		if let Some(kept) = self.db.get("cloud_generation").and_then(|g| g.as_str().map(str::to_string)) {
			return kept;
		}
		let made = hex::encode(random_bytes(8));
		let _ = self.db.put("cloud_generation", &json!(made));
		made
	}

	fn home_dir(&self, user: &str) -> String {
		format!("{}/Homes/{user}", self.home())
	}

	/// The account as an actor on the cloud's own files: a change is credited to the person.
	fn home_actor(&self, user: &Value) -> Actor {
		Actor { id: format!("cloud.{}", user.s("id")), kind: "person".into(), name: user.s("name").to_string(), ..Default::default() }
	}

	/// The home's next number.
	pub(super) fn home_next(&mut self, user: &str) -> i64 {
		let Some(record) = self.cloud.users.get_mut(user) else { return 0 };
		let next = record.i("seq") + 1;
		record["seq"] = json!(next);
		self.cloud.users.save(&mut self.db, user);
		self.wake.notify_waiters();
		next
	}

	/// How much an account may keep, in bytes (`ZIMMO_CLOUD_QUOTA_MB`, 5 GB when not said).
	fn home_quota(&self) -> i64 {
		std::env::var("ZIMMO_CLOUD_QUOTA_MB").ok().and_then(|v| v.parse::<i64>().ok()).filter(|mb| *mb > 0).unwrap_or(5000) * 1_000_000
	}

	/// What an account keeps here: files, bytes, and how much it may.
	pub fn home_usage(&self, user: &str) -> Value {
		let live = self.cloud.files.values().filter(|f| f.s("user") == user && !f.b("deleted"));
		let (files, bytes) = live.fold((0, 0), |(n, sum), f| (n + 1, sum + f.i("size")));
		// (the account's apps count too: cloud/apps.rs)
		json!({ "files": files, "bytes": bytes + self.home_apps_size(user), "quota": self.home_quota() })
	}

	fn home_shown(file: &Value) -> Value {
		json!({ "id": file["id"], "path": file["path"], "seq": file["seq"], "deleted": file.b("deleted"), "have": file["have"], "blob": file["blob"], "app": file["app"], "mime": file["mime"], "codec": file["codec"], "size": file["size"], "changed": file["changed"], "by": file["by"] })
	}

	/// Everything that changed for an account after number `since`, in order: in its own home,
	/// and in the files other accounts share with it.
	pub fn home_changes(&mut self, user: &str, since: i64) -> Value {
		let mut entries: Vec<Value> = vec![];
		for f in self.cloud.files.values() {
			if f.s("user") == user {
				if f.i("seq") > since {
					let mut shown = Self::home_shown(f);
					shown["people"] = Self::home_people(f);
					entries.push(shown);
				}
			} else if let Some(mine) = f["shared"].get(user).filter(|m| m.i("seq") > since) {
				// someone else's file, shared with this account: under their name, with what it may do
				let owner = self.cloud.users.get(f.s("user"));
				let mut shown = Self::home_shown(f);
				shown["seq"] = mine["seq"].clone();
				shown["theirs"] = json!(true);
				shown["role"] = mine["role"].clone();
				shown["owner"] = json!({ "handle": owner.map(|o| o["handle"].clone()), "name": owner.map(|o| o["name"].clone()) });
				entries.push(shown);
			} else if let Some(seq) = f["unshared"].get(user).and_then(Value::as_i64).filter(|seq| *seq > since) {
				entries.push(json!({ "id": f["id"], "path": f["path"], "seq": seq, "deleted": true, "theirs": true }));
			}
		}
		// and its apps, a version each (cloud/apps.rs)
		entries.extend(self.home_apps_since(user, since));
		entries.sort_by_key(|e| e.i("seq"));
		let more = entries.len() > PAGE;
		entries.truncate(PAGE);
		let seq = self.cloud.users.get(user).map_or(0, |u| u.i("seq"));
		json!({ "generation": self.home_generation(), "seq": seq, "entries": entries, "more": more })
	}

	fn home_file(&self, user: &str, id: &str) -> ZResult<Value> {
		// one answer for "no such file" and "not yours"
		self.cloud.files.get(id).filter(|f| f.s("user") == user).cloned().ok_or_else(|| ZError::not_found("Your Zimmo Cloud has no such file"))
	}

	/// A file an account may reach, and as what: its `owner`, or the role it was shared in.
	fn home_reach(&self, user: &str, id: &str) -> ZResult<(Value, String)> {
		let file = self.cloud.files.get(id).ok_or_else(|| ZError::not_found("Your Zimmo Cloud has no such file"))?;
		if file.s("user") == user {
			return Ok((file.clone(), "owner".into()));
		}
		match file["shared"].get(user).and_then(|m| m.opt_s("role")) {
			Some(role) if !file.b("deleted") => Ok((file.clone(), role.to_string())),
			_ => Err(ZError::not_found("Your Zimmo Cloud has no such file")),
		}
	}

	/// A file an account may open, as what, and where it is on the cloud's own disk.
	pub fn home_place(&self, user: &str, id: &str) -> ZResult<(Value, String, String)> {
		let (file, role) = self.home_reach(user, id)?;
		if file.b("deleted") {
			return Err(gone());
		}
		let path = format!("{}/{}", self.home_dir(file.s("user")), file.s("path"));
		Ok((file, role, path))
	}

	/// The files an account sees in a browser: its own, and those shared with it. Newest first.
	pub fn home_files(&self, user: &str) -> Value {
		let mut files: Vec<Value> = self
			.cloud
			.files
			.values()
			.filter(|f| !f.b("deleted"))
			.filter_map(|f| {
				let mine = f.s("user") == user;
				let role = if mine { "owner" } else { f["shared"].get(user)?.opt_s("role")? };
				let by = self.relay.accounts.get(f.s("by")).map(|install| install["name"].clone()).unwrap_or(Value::Null);
				let mut shown = json!({ "id": f["id"], "path": f["path"], "size": f["size"], "changed": f["changed"], "by": by, "mime": f["mime"], "app": f["app"], "role": role });
				if mine {
					shown["people"] = Self::home_people(f);
				} else {
					let owner = self.cloud.users.get(f.s("user"));
					shown["owner"] = json!({ "handle": owner.map(|o| o["handle"].clone()), "name": owner.map(|o| o["name"].clone()) });
				}
				Some(shown)
			})
			.collect();
		files.sort_by_key(|f| -f.i("changed"));
		json!({ "files": files, "usage": self.home_usage(user) })
	}

	/// A file of a home was changed on the cloud itself, in a browser (guest.rs): it takes its
	/// next number, so that the account's machines, and whoever it is shared with, fetch the change.
	pub fn home_changed_here(&mut self, id: &str) {
		let Some(file) = self.cloud.files.get(id).filter(|f| !f.b("deleted")).cloned() else { return };
		let owner = file.s("user").to_string();
		let zpath = format!("{}/{}", self.home_dir(&owner), file.s("path"));
		let (size, blob, have) = self.home_measure(&zpath);
		if unb64(file.s("have")).is_ok_and(|was| zimmo_doc::have_same(&was, &have)) {
			return;
		}
		let seq = self.home_next(&owner);
		let Some(record) = self.cloud.files.get_mut(id) else { return };
		record["seq"] = json!(seq);
		record["have"] = json!(b64(&have));
		record["size"] = json!(size);
		record["blob"] = blob;
		record["changed"] = json!(now());
		record["by"] = json!("browser");
		self.cloud.files.save(&mut self.db, id);
		self.home_touched(id);
	}

	/// A file changed: each account it is shared with hears of it in its own list.
	fn home_touched(&mut self, id: &str) {
		let with: Vec<String> = self.cloud.files.get(id).and_then(|f| f.obj("shared")).into_iter().flatten().map(|(uid, _)| uid.clone()).collect();
		for uid in with {
			let seq = self.home_next(&uid);
			if let Some(record) = self.cloud.files.get_mut(id) {
				record["shared"][&uid]["seq"] = json!(seq);
			}
		}
		self.cloud.files.save(&mut self.db, id);
	}

	/// Who a file is shared with, as its owner sees it: what was typed for each, and the role.
	fn home_people(file: &Value) -> Value {
		let with = file.obj("shared").into_iter().flatten().map(|(_, m)| json!({ "who": m["as"], "role": m["role"] }));
		let asked = file.obj("invited").into_iter().flatten().map(|(email, role)| json!({ "who": email, "role": role }));
		json!(with.chain(asked).collect::<Vec<Value>>())
	}

	/// The size of a home's file as the cloud keeps it, and the bytes its state names.
	fn home_measure(&mut self, zpath: &str) -> (i64, Value, Vec<u8>) {
		let size = self.store.host(zpath).ok().and_then(|f| std::fs::metadata(f).ok()).map_or(0, |m| m.len() as i64);
		let Ok(file_id) = self.open(zpath, None) else { return (size, Value::Null, vec![]) };
		let doc = self.store.doc(&file_id);
		let blob = doc.state().opt_s("blob").filter(|h| h.len() == 64).map(|h| json!(h)).unwrap_or(Value::Null);
		(size, blob, doc.doc.have())
	}

	/// A change from an install: a new file (its whole document), or what a file's document lacks.
	pub fn home_push(&mut self, user: &Value, install: &str, b: &Value) -> ZResult<Value> {
		let (uid, id) = (user.s("id").to_string(), b.s("id").to_string());
		if !id_ok(&id) {
			return Err(ZError::invalid("A file comes with the id its ZimmoOS gave it"));
		}
		let update = unb64(b.s("update"))?;
		let missing: Vec<String> = b.strings("blobs").into_iter().filter(|h| self.store.blob_file(h).is_err()).collect();
		if !missing.is_empty() {
			return Err(ZError::invalid("The bytes this file names are not on the cloud yet").with("missing", json!(missing)));
		}
		let actor = self.home_actor(user);
		let known = self.cloud.files.get(&id).cloned();
		// someone else's file: only what it was shared for
		let owner = known.as_ref().map(|f| f.s("user").to_string()).unwrap_or(uid.clone());
		if owner != uid {
			match self.home_reach(&uid, &id) {
				Ok((_, role)) if role == "editor" => {}
				Ok(_) => return Err(ZError::no_capability("This file is shared with you to look at, not to change")),
				Err(_) => return Err(ZError::no_capability("That file is not yours")),
			}
		}
		let zpath = match &known {
			Some(file) if file.b("deleted") => return Err(gone()),
			Some(file) => {
				let zpath = format!("{}/{}", self.home_dir(&owner), file.s("path"));
				self.commit_update(&zpath, &update, &actor, None, Some("home"))?;
				zpath
			}
			None => {
				let rel = b.s("path");
				if !b.b("whole") || !path_ok(rel) {
					return Err(ZError::invalid("A new file comes whole, with its place under Desktop, Documents or Pictures"));
				}
				let usage = self.home_usage(&uid);
				if usage.i("bytes") + update.len() as i64 > usage.i("quota") {
					return Err(ZError::new("too_large", format!("Your Zimmo Cloud is full: it keeps {} MB of the {} MB it may", usage.i("bytes") / 1_000_000, usage.i("quota") / 1_000_000)));
				}
				// a name another file has: the first to arrive keeps it
				let wanted = format!("{}/{rel}", self.home_dir(&uid));
				let zpath = if self.store.exists(&wanted) {
					let (dir, name) = wanted.rsplit_once('/').unwrap_or(("", &wanted));
					self.store.free_name(dir, name)
				} else {
					wanted
				};
				// how the file is written is the install's to say: the cloud has none of the person's apps
				let codec = b.opt_s("codec").filter(|c| crate::store::codec_ok(c)).ok_or_else(|| ZError::invalid("A new file says how it is written"))?;
				self.store.create_replica(&self.db, &mut self.apps, &zpath, b.opt_s("app"), &update, &actor.id, Some(&json!({ "codec": codec })))?;
				zpath
			}
		};
		let (size, blob, have) = self.home_measure(&zpath);
		let rel = zpath.strip_prefix(&format!("{}/", self.home_dir(&owner))).unwrap_or(b.s("path")).to_string();
		let unchanged = known.as_ref().is_some_and(|f| unb64(f.s("have")).is_ok_and(|was| zimmo_doc::have_same(&was, &have)));
		let seq = if unchanged { known.as_ref().map_or(0, |f| f.i("seq")) } else { self.home_next(&owner) };
		let mut record = json!({
			"id": id, "user": owner, "path": rel, "seq": seq, "have": b64(&have), "deleted": false, "blob": blob,
			"app": known.as_ref().map(|f| f["app"].clone()).filter(|a| !a.is_null()).unwrap_or(json!(b.opt_s("app"))),
			"mime": known.as_ref().map(|f| f["mime"].clone()).filter(|m| !m.is_null()).unwrap_or(json!(b.opt_s("mime").map(|m| clip(m, 100)))),
			"codec": known.as_ref().map(|f| f["codec"].clone()).filter(|c| !c.is_null()).unwrap_or(json!(b.opt_s("codec"))),
			"size": size, "changed": if unchanged { known.as_ref().map_or(json!(now()), |f| f["changed"].clone()) } else { json!(now()) },
			"by": if unchanged { known.as_ref().map_or(json!(install), |f| f["by"].clone()) } else { json!(install) },
			"made": known.as_ref().map(|f| f["made"].clone()).unwrap_or(json!(now())),
		});
		// who it is shared with is the record's own, and stays through a change
		for kept in ["shared", "unshared", "invited"] {
			if let Some(value) = known.as_ref().and_then(|f| f.get(kept)).filter(|v| v.is_object()) {
				record[kept] = value.clone();
			}
		}
		self.cloud.files.put(&mut self.db, &id, record.clone());
		if !unchanged {
			self.home_touched(&id);
		}
		Ok(Self::home_shown(&record))
	}

	/// What an install lacks of a file's document, given what it has (nothing: the whole of it).
	pub fn home_doc(&mut self, user: &str, id: &str, have: Option<&[u8]>) -> ZResult<Value> {
		let (file, _) = self.home_reach(user, id)?;
		if file.b("deleted") {
			return Err(gone());
		}
		let zpath = format!("{}/{}", self.home_dir(file.s("user")), file.s("path"));
		let (_, _, update, now_have) = self.store.sync_pull(&self.db, &mut self.apps, &zpath, have.filter(|h| !h.is_empty()))?;
		let mut out = Self::home_shown(&file);
		out["update"] = json!(b64(&update));
		out["have"] = json!(b64(&now_have));
		out["blobs"] = json!(file.opt_s("blob").into_iter().collect::<Vec<_>>());
		Ok(out)
	}

	/// A file moved or renamed on an install. A place another file has is not taken from it.
	pub fn home_move(&mut self, user: &Value, install: &str, id: &str, to: &str) -> ZResult<Value> {
		let uid = user.s("id").to_string();
		let file = self.home_file(&uid, id)?;
		if file.b("deleted") {
			return Err(gone());
		}
		if !path_ok(to) {
			return Err(ZError::invalid("A file's place is under Desktop, Documents or Pictures"));
		}
		if file.s("path") == to {
			return Ok(Self::home_shown(&file));
		}
		let (from, wanted) = (format!("{}/{}", self.home_dir(&uid), file.s("path")), format!("{}/{to}", self.home_dir(&uid)));
		let target = if self.store.exists(&wanted) {
			let (dir, name) = wanted.rsplit_once('/').unwrap_or(("", &wanted));
			self.store.free_name(dir, name)
		} else {
			wanted
		};
		let actor = self.home_actor(user);
		let landed = self.move_file(&from, &target, &actor, None)?;
		let rel = landed.strip_prefix(&format!("{}/", self.home_dir(&uid))).unwrap_or(to).to_string();
		let seq = self.home_next(&uid);
		let record = self.cloud.files.get_mut(id).expect("found above");
		record["path"] = json!(rel);
		record["seq"] = json!(seq);
		record["changed"] = json!(now());
		record["by"] = json!(install);
		let shown = Self::home_shown(record);
		self.cloud.files.save(&mut self.db, id);
		self.home_touched(id);
		Ok(shown)
	}

	/// A file deleted on an install: to the cloud's Trash, with a record that stays so that every
	/// other install learns of it.
	pub fn home_delete(&mut self, user: &Value, install: &str, id: &str) -> ZResult<Value> {
		let uid = user.s("id").to_string();
		let file = self.home_file(&uid, id)?;
		if file.b("deleted") {
			return Ok(Self::home_shown(&file));
		}
		let zpath = format!("{}/{}", self.home_dir(&uid), file.s("path"));
		let actor = self.home_actor(user);
		let trashed = if self.store.exists(&zpath) { self.trash_file(&zpath, &actor, None).ok() } else { None };
		let seq = self.home_next(&uid);
		let record = self.cloud.files.get_mut(id).expect("found above");
		record["deleted"] = json!(true);
		record["deletedAt"] = json!(now());
		record["trash"] = json!(trashed);
		record["seq"] = json!(seq);
		record["size"] = json!(0);
		record["by"] = json!(install);
		let shown = Self::home_shown(record);
		self.cloud.files.save(&mut self.db, id);
		// whoever it was shared with learns that it is gone
		self.home_touched(id);
		Ok(shown)
	}

	// ── sharing by account ───────────────────────────────────────────────────

	/// The owner shares a file with an account, named by its email or its handle, in a role; or
	/// with no role, takes it back. One answer whether an email has an account or not: an address
	/// with none is kept as an invitation, taken up when it has one.
	pub fn home_share(&mut self, user: &Value, id: &str, who: &str, role: Option<&str>) -> ZResult<Value> {
		let uid = user.s("id").to_string();
		let file = self.home_file(&uid, id)?;
		if file.b("deleted") {
			return Err(gone());
		}
		if role.is_some_and(|r| !matches!(r, "viewer" | "editor")) {
			return Err(ZError::invalid("A file is shared to look at (viewer) or to change too (editor)"));
		}
		let who = who.trim().to_lowercase();
		// (a handle may be written with its @ in front)
		let by_email = who.contains('@') && !who.starts_with('@');
		if by_email && !super::email_ok(&who) {
			return Err(ZError::invalid("That is not an email address"));
		}
		// an address counts once it is confirmed from its own mailbox (on a cloud that can send mail)
		let sends = self.cloud.mailer.real();
		let target = if by_email { self.cloud_user_by_email(&who).filter(|u| u.b("verified") || !sends).map(|u| u.s("id").to_string()) } else { Some(self.cloud_user_by_handle(who.trim_start_matches('@')).map(|u| u.s("id").to_string()).ok_or_else(|| ZError::not_found("Nobody on this cloud has that handle"))?) };
		if target.as_deref() == Some(uid.as_str()) || (by_email && who == user.s("email")) {
			return Err(ZError::invalid("That is you: the file is yours already"));
		}
		// (a list that only grows is not kept: fifty people a file)
		let known = file["shared"].get(target.as_deref().unwrap_or("")).is_some() || file["invited"].get(&who).is_some();
		if role.is_some() && !known && file.obj("shared").map_or(0, |m| m.len()) + file.obj("invited").map_or(0, |m| m.len()) >= 50 {
			return Err(ZError::invalid("A file is shared with fifty people at most"));
		}
		match (&target, role) {
			(Some(t), Some(role)) => {
				let seq = self.home_next(t);
				let record = self.cloud.files.get_mut(id).expect("found above");
				record["shared"][t] = json!({ "role": role, "seq": seq, "as": who });
				if let Some(taken) = record["unshared"].as_object_mut() {
					taken.remove(t);
				}
			}
			(Some(t), None) => {
				let was = self.cloud.files.get_mut(id).and_then(|r| r["shared"].as_object_mut()).and_then(|s| s.shift_remove(t)).is_some();
				if was {
					let seq = self.home_next(t);
					self.cloud.files.get_mut(id).expect("found above")["unshared"][t] = json!(seq);
				}
			}
			(None, Some(role)) => self.cloud.files.get_mut(id).expect("found above")["invited"][&who] = json!(role),
			(None, None) => {
				if let Some(asked) = self.cloud.files.get_mut(id).and_then(|r| r["invited"].as_object_mut()) {
					asked.remove(&who);
				}
			}
		}
		// the owner's other installs learn who it is shared with
		let seq = self.home_next(&uid);
		let record = self.cloud.files.get_mut(id).expect("found above");
		record["seq"] = json!(seq);
		let people = Self::home_people(record);
		self.cloud.files.save(&mut self.db, id);
		Ok(json!({ "id": id, "people": people }))
	}

	/// An account that a file was shared with leaves it.
	pub fn home_leave(&mut self, user: &str, id: &str) -> ZResult<()> {
		let (file, role) = self.home_reach(user, id)?;
		if role == "owner" {
			return Err(ZError::invalid("A file of yours is not left: delete it, or take people out of it"));
		}
		let (seq, owner_seq) = (self.home_next(user), self.home_next(file.s("user")));
		let record = self.cloud.files.get_mut(id).expect("found above");
		if let Some(shared) = record["shared"].as_object_mut() {
			shared.remove(user);
		}
		record["unshared"][user] = json!(seq);
		record["seq"] = json!(owner_seq);
		self.cloud.files.save(&mut self.db, id);
		Ok(())
	}

	/// An address now has a confirmed account: what was shared with the address is the account's.
	pub fn home_invited(&mut self, email: &str, user: &str) {
		let waiting: Vec<(String, Value)> = self.cloud.files.values().filter_map(|f| Some((f.s("id").to_string(), f["invited"].get(email)?.clone()))).collect();
		for (id, role) in waiting {
			let seq = self.home_next(user);
			if let Some(record) = self.cloud.files.get_mut(&id) {
				if let Some(asked) = record["invited"].as_object_mut() {
					asked.remove(email);
				}
				record["shared"][user] = json!({ "role": role, "seq": seq, "as": email });
			}
			self.cloud.files.save(&mut self.db, &id);
		}
	}

	/// May this account be handed these bytes? Only when a file of its home names them now.
	pub fn home_names_blob(&self, user: &str, hash: &str) -> bool {
		self.cloud.files.values().any(|f| (f.s("user") == user || f["shared"].get(user).is_some()) && !f.b("deleted") && f.opt_s("blob") == Some(hash)) || self.home_app_names_blob(user, hash)
	}

	/// An account is deleted: its home goes with it.
	pub fn home_forget(&mut self, user: &str) {
		// what others shared with it: it is out of each, and their owners' machines learn so
		let with_it: Vec<(String, String)> = self.cloud.files.values().filter(|f| f.s("user") != user && (f["shared"].get(user).is_some() || f["unshared"].get(user).is_some())).map(|f| (f.s("id").to_string(), f.s("user").to_string())).collect();
		for (id, owner) in with_it {
			let seq = self.home_next(&owner);
			if let Some(record) = self.cloud.files.get_mut(&id) {
				for kept in ["shared", "unshared"] {
					if let Some(members) = record[kept].as_object_mut() {
						members.remove(user);
					}
				}
				record["seq"] = json!(seq);
			}
			self.cloud.files.save(&mut self.db, &id);
		}
		let ids: Vec<String> = self.cloud.files.values().filter(|f| f.s("user") == user).map(|f| f.s("id").to_string()).collect();
		for id in ids {
			if let Some(trash) = self.cloud.files.get(&id).and_then(|f| f.opt_s("trash").map(str::to_string)) {
				let _ = self.store.remove(&trash);
			}
			// what it shared with others: only the word that it is gone stays, for their machines to hear
			let with: Vec<String> = self.cloud.files.get(&id).filter(|f| !f.b("deleted")).and_then(|f| f.obj("shared")).into_iter().flatten().map(|(uid, _)| uid.clone()).collect();
			if with.is_empty() {
				self.cloud.files.remove(&self.db, &id);
				continue;
			}
			let mut shared = json!({});
			for uid in with {
				shared[&uid] = json!({ "seq": self.home_next(&uid) });
			}
			let path = self.cloud.files.get(&id).map(|f| f["path"].clone()).unwrap_or(Value::Null);
			self.cloud.files.put(&mut self.db, &id, json!({ "id": id, "user": user, "path": path, "seq": 0, "deleted": true, "deletedAt": now(), "trash": null, "size": 0, "shared": shared }));
		}
		self.home_apps_forget(user);
		let dir = self.home_dir(user);
		if let Ok(host) = self.store.host(&dir) {
			let _ = std::fs::remove_dir_all(host);
		}
	}

	/// What was deleted more than thirty days ago leaves the cloud's Trash for good; its record
	/// stays, so that an install away for longer still learns the file is gone.
	pub fn home_sweep(&mut self) {
		let old = now() - 30 * 24 * 3_600_000;
		let due: Vec<(String, String)> = self.cloud.files.values().filter(|f| f.b("deleted") && f.i("deletedAt") < old).filter_map(|f| Some((f.s("id").to_string(), f.opt_s("trash")?.to_string()))).collect();
		for (id, trash) in due {
			let _ = self.store.remove(&trash);
			if let Some(record) = self.cloud.files.get_mut(&id) {
				record["trash"] = Value::Null;
			}
			self.cloud.files.save(&mut self.db, &id);
		}
	}
}
