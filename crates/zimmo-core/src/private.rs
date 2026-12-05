//! Private shares, on the person's own Core (spec §8.2 "Privacy", milestone M9): the web Core
//! passes the file's updates on and cannot read them. sealed.rs is the cryptography, blind.rs the
//! web Core's part; this is everything a member's Core does that the web Core did for an open share.
//!
//! - **Merging and checking are done here.** A sealed update that arrives is opened with the
//!   share's keys, then taken into the file like any change: merged by the document, checked
//!   against the app's schema, logged, credited. One that does not open, or does not fit, is left out.
//! - **What the web Core has is remembered here**, since it cannot say: the document's version
//!   as of the last update it took from this Core, moved forward by what it sent.
//! - **The Owner's Core lets people in.** Someone who takes an invitation up waits until the
//!   Owner's Core is on line: it checks their proof against the invitation it made, and seals them
//!   the keys. Taking someone out, or lowering them, starts a new epoch of keys for those who stay.
//! - **The log is kept short** by whoever writes: now and then a whole sealed copy takes its place.
//!
//! A private share's record keeps, beside an open share's fields: `private`, `keys` (epoch number →
//! that epoch's keys), `epoch` (the current one, as the web Core says), `seq` (how far into the log
//! this Core has taken), `sent` (what the web Core has), `ownerSign` (the Owner's key, from the
//! invitation and never from the web Core), `secrets` (an Owner's: invitation code → its secret)
//! and `waiting` (not let in yet: there is no file here).

use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::relay::rank;
use crate::sealed::{self, Epoch, Identity};
use crate::shares::{ask, b64, person_id, unb64};
use crate::util::{id, now, random_bytes, Rec};
use serde_json::{json, Value};
use std::sync::Arc;

/// After this many updates since the last whole copy, the Core that pushed makes a new one.
const COPY_EVERY: u64 = 200;

fn epoch_of(record: &Value, n: u64) -> Option<Epoch> {
	record["keys"].get(n.to_string()).and_then(Epoch::from_value)
}
fn current(record: &Value) -> Option<Epoch> {
	epoch_of(record, record.i("epoch") as u64)
}

impl Inner {
	/// This Core's own keys for private shares: made once, kept here.
	pub(crate) fn private_identity(&mut self) -> Identity {
		if let Some(kept) = self.db.get("share_identity").as_ref().and_then(Identity::from_value) {
			return kept;
		}
		let made = Identity::new();
		let _ = self.db.put("share_identity", &made.to_value());
		made
	}

	/// May this Core write to a private share now? It needs the writers' key of the current epoch.
	pub(crate) fn private_guard(&self, share: &Value) -> ZResult<()> {
		if current(share).is_some_and(|e| e.may_write()) {
			return Ok(());
		}
		Err(ZError::no_capability("This private file can be changed here once its owner's ZimmoOS is on line and has handed over the keys").with("capability", json!("share.edit")))
	}

	/// A private share as the tools answer it: its notes opened, an Owner's invitations whole.
	pub(crate) fn private_view(&self, share: &Value, view: &mut Value) {
		view["private"] = json!(true);
		view["waiting"] = json!(share.b("waiting"));
		let id = share.s("id");
		let notes: Vec<Value> = share
			.list("notes")
			.iter()
			.filter_map(|note| {
				let Some(sealed) = note.opt_s("sealed") else { return Some(note.clone()) };
				// a note from an epoch this Core has no keys for (before it was let in) is not shown
				let words = epoch_of(share, note.i("epoch") as u64)?.open_words(id, "note", sealed).ok()?;
				let mut open = note.clone();
				open["text"] = words["text"].clone();
				open["path"] = words["path"].clone();
				if let Some(o) = open.as_object_mut() {
					o.shift_remove("sealed");
				}
				Some(open)
			})
			.collect();
		view["notes"] = json!(notes);
		if share.b("mine") {
			let sign = self.db.get("share_identity").as_ref().and_then(Identity::from_value).map(|i| i.sign_public());
			let mut invites = serde_json::Map::new();
			for (code, invite) in share.obj("invites").into_iter().flatten() {
				let secret = share["secrets"].opt_s(code).and_then(|s| hex::decode(s).ok());
				let whole = match (secret, sign) {
					(Some(secret), Some(sign)) => sealed::invitation(code, &secret, &sign),
					_ => code.clone(),
				};
				invites.insert(whole, invite.clone());
			}
			view["invites"] = Value::Object(invites);
			view["unproven"] = share.get("unproven").cloned().unwrap_or(json!([]));
		}
	}

	/// What the web Core says of a private share that an open one does not have.
	pub(crate) fn private_keep(&mut self, view: &Value) {
		let id = view.s("id").to_string();
		let Some(record) = self.shares.list.get_mut(&id).filter(|r| r.b("private")) else { return };
		// the epoch the web Core names is believed once this Core holds its keys (tend opens the envelope)
		record["envelope"] = view.get("envelope").cloned().unwrap_or(Value::Null);
		record["meta"] = view.get("meta").cloned().unwrap_or(Value::Null);
		record["theirEpoch"] = view.get("epoch").cloned().unwrap_or(Value::Null);
		self.shares.list.save(&mut self.db, &id);
		self.private_tend(&id);
	}

	/// Asks for a private share to be tended (tend, below), after whatever is being done now.
	pub(crate) fn private_tend(&mut self, share: &str) {
		let share = share.to_string();
		self.defer(move |core| Box::pin(async move { tend(&core, &share).await }));
	}

	/// One entry of a private share's log, taken into the file: opened with the share's keys, merged
	/// and checked like any change. `Ok(false)` when this Core has no keys for its epoch yet: the log
	/// is read again from here once it has.
	pub(crate) fn private_take(&mut self, share_id: &str, entry: &Value) -> ZResult<bool> {
		let Some(record) = self.shares.list.get(share_id).cloned().filter(|r| r.b("private") && !r.b("ended") && !r.b("waiting")) else { return Ok(false) };
		let Some(epoch) = epoch_of(&record, entry.i("epoch") as u64) else { return Ok(false) };
		let author = entry["author"].s("account").to_string();
		// Taking an entry twice changes nothing (the document merges it away), so nothing is skipped
		// by its number: an entry passed on as it happens may arrive before a batch that holds earlier ones.
		let advance = |inner: &mut Inner, sent: Option<String>| {
			if let (Some(r), Some(sent)) = (inner.shares.list.get_mut(share_id), sent) {
				r["sent"] = json!(sent);
				inner.shares.list.save(&mut inner.db, share_id);
			}
		};
		// what does not open was not made by a writer of this share: it is left out, and the log goes on
		let update = match epoch.open_update(share_id, &author, entry.s("blob"), entry.s("sig")) {
			Ok(update) => update,
			Err(_) => {
				eprintln!("[share] an update to {} did not open with the share's keys; it was left out", record.s("name"));
				// a whole copy that does not open would leave whoever comes next with nothing: the
				// Owner's Core puts a true one in its place
				if entry.s("kind") == "snapshot" && record.b("mine") && !record.b("copyDue") {
					if let Some(r) = self.shares.list.get_mut(share_id) {
						r["copyDue"] = json!(true);
						self.shares.list.save(&mut self.db, share_id);
					}
					self.private_tend(share_id);
				}
				return Ok(true);
			}
		};
		let by = {
			let who = person_id(&author);
			self.shares.people.entry(who.clone()).or_insert_with(|| json!({ "name": entry["author"]["name"], "account": author }));
			self.shares_person(&who).unwrap_or_else(|| Actor { id: who, kind: "person".into(), name: entry["author"].s("name").to_string(), ..Default::default() })
		};
		let path = record.s("path").to_string();
		let file_id = self.open(&path, None)?;
		let before = self.store.known(&file_id).map(|d| d.doc.have()).unwrap_or_default();
		// the app's schema decides here what the web Core decided for an open share
		if let Err(e) = self.commit_update(&path, &update, &by, None, Some(&format!("share:{share_id}"))) {
			eprintln!("[share] an update to {} does not fit the file; it was left out: {}", record.s("name"), e.message);
			return Ok(true);
		}
		let after = self.store.known(&file_id).map(|d| d.doc.have()).unwrap_or_default();
		let sent = unb64(record.s("sent")).unwrap_or_default();
		let sent = zimmo_doc::have_advance(&sent, &before, &after).map(|v| b64(&v)).ok();
		advance(self, sent);
		Ok(true)
	}

	/// A stretch of the log, whole from where this Core was up to where the log is (an open's answer):
	/// every entry is taken, and then this Core is that far. When an entry is of an epoch this Core
	/// has no keys for yet, it stays where it was: the stretch is asked for again once it has them.
	pub(crate) fn private_batch(&mut self, share_id: &str, log: &Value) {
		for entry in log.list("entries") {
			if !matches!(self.private_take(share_id, entry), Ok(true)) {
				return;
			}
		}
		if let Some(r) = self.shares.list.get_mut(share_id).filter(|r| !r.b("waiting")) {
			if log.i("seq") > r.i("seq") {
				r["seq"] = log["seq"].clone();
				self.shares.list.save(&mut self.db, share_id);
			}
		}
	}

	/// What this Core has that the web Core does not, sealed: the push, and the document's version
	/// it brings the web Core to. None when there is nothing, or this Core may not write.
	pub(crate) fn private_ahead(&mut self, share_id: &str, by: Option<&str>) -> Option<(Value, Vec<u8>)> {
		let record = self.shares.list.get(share_id).filter(|r| r.b("private") && !r.b("ended") && !r.b("waiting"))?.clone();
		let epoch = current(&record).filter(|e| e.may_write())?;
		if rank(record.s("role")) < 3 {
			return None;
		}
		let me = self.shares_relay()?.s("account").to_string();
		let sent = unb64(record.s("sent")).unwrap_or_default();
		let file_id = self.open(record.s("path"), None).ok()?;
		let doc = self.store.known(&file_id)?;
		let have = doc.doc.have();
		if have == sent {
			return None;
		}
		let update = doc.doc.updates_since(if sent.is_empty() { None } else { Some(&sent) }).ok()?;
		let (blob, sig) = epoch.seal_update(share_id, &me, &update).ok()?;
		let actor = by.and_then(|id| self.actor(id)).filter(|a| a.kind == "agent").map(|a| json!({ "id": a.id, "name": a.name, "kind": "agent" }));
		Some((json!({ "share": share_id, "epoch": epoch.n, "blob": blob, "sig": sig, "actor": actor }), have))
	}

	/// The web Core took a push: it has what the document was then.
	pub(crate) fn private_pushed(&mut self, share_id: &str, have: &[u8], answer: &Value) {
		let Some(record) = self.shares.list.get_mut(share_id) else { return };
		let sent = unb64(record.s("sent")).unwrap_or_default();
		if let Ok(now_sent) = zimmo_doc::have_advance(&sent, &[], have) {
			record["sent"] = json!(b64(&now_sent));
		}
		let long = answer.i("since") as u64 >= COPY_EVERY;
		if long {
			record["copyDue"] = json!(true);
		}
		self.shares.list.save(&mut self.db, share_id);
		if long {
			self.private_tend(share_id);
		}
	}
}

// ── making, taking up, changing ──────────────────────────────────────────────

/// Shares a file privately: its first sealed copy and its sealed name go to the web Core, and the
/// invitations carry a secret each that the web Core never sees.
#[allow(clippy::too_many_arguments)]
pub async fn create(core: &Arc<Core>, relay: &Value, path: &str, name: &str, app: &str, whole: &[u8], invite: &[String]) -> ZResult<Value> {
	let (url, token, me) = (relay.s("url").to_string(), relay.s("token").to_string(), relay.s("account").to_string());
	let identity = core.with(|inner| inner.private_identity());
	let share = id("sh_", 6);
	let epoch = Epoch::new(1);
	let (blob, sig) = epoch.seal_update(&share, &me, whole)?;
	let meta = epoch.seal_words(&share, "meta", &json!({ "name": name, "app": app }));
	let made = ask(&url, "share", Some(&token), Some(json!({ "private": true, "id": share, "key": identity.public(), "meta": meta, "snapshot": { "blob": blob, "sig": sig }, "invite": invite }))).await?;
	core.with(|inner| {
		let file_id = inner.open(path, None)?;
		let have = inner.store.known(&file_id).map(|d| d.doc.have()).unwrap_or_default();
		let mut record = json!({
			"id": share, "relay": url, "path": path, "name": name, "app": app, "role": "owner", "mine": true, "owner": { "account": me, "name": relay["name"] }, "members": [{ "account": me, "name": relay["name"], "role": "owner" }], "notes": [], "invites": {}, "made": now(),
			"private": true, "keys": { "1": epoch.to_value() }, "epoch": 1, "seq": 1, "sent": b64(&have), "ownerSign": b64(&identity.sign_public()), "secrets": {},
		});
		let mut invitations = vec![];
		for i in made.list("invites") {
			let secret = random_bytes(16);
			record["invites"][i.s("code")] = json!({ "role": i["role"] });
			record["secrets"][i.s("code")] = json!(hex::encode(&secret));
			invitations.push(json!({ "code": sealed::invitation(i.s("code"), &secret, &identity.sign_public()), "role": i["role"] }));
		}
		inner.shares.list.put(&mut inner.db, &share, record.clone());
		inner.emit("share.changed", json!({ "share": share, "file": path }));
		if let Some(line) = &inner.shares.line {
			let _ = line.send(json!({ "opened": share }));
		}
		inner.shares.wake.notify_waiters();
		Ok(json!({ "share": inner.shares_view(&record), "invites": invitations, "link": Value::Null }))
	})
}

/// Takes up an invitation to a private share. The file appears once the Owner's Core has let this
/// one in: until then the share waits, with nothing here to open.
pub async fn accept(core: &Arc<Core>, relay: &Value, code: &str, secret: &[u8], owner_sign: &[u8; 32]) -> ZResult<Value> {
	let (url, token, me) = (relay.s("url").to_string(), relay.s("token").to_string(), relay.s("account").to_string());
	let identity = core.with(|inner| inner.private_identity());
	let keys = identity.public();
	let view = ask(&url, "accept", Some(&token), Some(json!({ "code": code, "key": keys, "proof": sealed::proof(secret, &me, &keys) }))).await?;
	let share = view.s("id").to_string();
	if !view.b("private") {
		return Err(ZError::invalid("That invitation is to an open share: take it up by its code alone"));
	}
	core.with(|inner| {
		if let Some(have) = inner.shares.list.get(&share).filter(|s| !s.b("ended")).cloned() {
			inner.shares_keep(&view);
			return Ok(json!({ "share": inner.shares_view(&have), "already": true }));
		}
		let record = json!({
			"id": share, "relay": url, "path": "", "name": "", "app": "", "role": view["role"], "mine": false, "owner": view["owner"], "members": view["members"], "notes": [], "made": now(),
			"private": true, "keys": {}, "epoch": 0, "seq": 0, "sent": "", "ownerSign": b64(owner_sign), "waiting": true,
		});
		inner.shares.list.put(&mut inner.db, &share, record.clone());
		inner.emit("share.changed", json!({ "share": share, "file": "" }));
		if let Some(line) = &inner.shares.line {
			let _ = line.send(json!({ "opened": share }));
		}
		inner.shares.wake.notify_waiters();
		inner.private_tend(&share);
		Ok(json!({ "share": inner.shares_view(&record), "waiting": true }))
	})
}

/// One more invitation to a private share of one's own, with its secret.
pub async fn invite(core: &Arc<Core>, relay: &Value, share: &Value, role: &str) -> ZResult<Value> {
	let made = ask(relay.s("url"), "invite", Some(relay.s("token")), Some(json!({ "share": share["id"], "role": role, "link": false }))).await?;
	let secret = random_bytes(16);
	core.with(|inner| {
		let sign = inner.private_identity().sign_public();
		let id = share.s("id");
		if let Some(record) = inner.shares.list.get_mut(id) {
			record["invites"][made.s("code")] = json!({ "role": role });
			record["secrets"][made.s("code")] = json!(hex::encode(&secret));
			inner.shares.list.save(&mut inner.db, id);
		}
		let whole = json!({ "code": sealed::invitation(made.s("code"), &secret, &sign), "role": role });
		inner.emit("share.changed", json!({ "share": id, "file": share["path"] }));
		Ok(json!({ "invites": [whole], "link": Value::Null }))
	})
}

/// A note for a private share, sealed: its words and its place both.
pub fn seal_note(share: &Value, note: &Value) -> ZResult<Value> {
	let epoch = current(share).ok_or_else(|| ZError::no_capability("This private file's keys have not arrived yet"))?;
	let text = note.s("text").trim();
	if text.is_empty() || text.chars().count() > 2000 {
		return Err(ZError::invalid("A note is 1 to 2000 characters at a path of the file's state"));
	}
	Ok(json!({ "sealed": epoch.seal_words(share.s("id"), "note", &json!({ "text": text, "path": note.s("path") })), "epoch": epoch.n }))
}

// ── tending: letting people in, taking keys, keeping the log short ───────────

/// Does whatever a private share needs of this Core now. Asked for whenever the web Core says
/// something about the share changed, and safe to run at any time: every step looks first.
pub async fn tend(core: &Arc<Core>, share_id: &str) {
	let lock = core.with(|inner| inner.shares.tending.clone());
	let _one = lock.lock().await;
	if let Err(e) = tend_once(core, share_id).await {
		if e.code != "offline" {
			eprintln!("[share] tending a private share: {}", e.message);
		}
	}
}

async fn tend_once(core: &Arc<Core>, share_id: &str) -> ZResult<()> {
	let Some((record, relay)) = core.with(|inner| Some((inner.shares.list.get(share_id).filter(|r| r.b("private") && !r.b("ended")).cloned()?, inner.shares_relay()?))) else { return Ok(()) };
	let (url, token, me) = (relay.s("url").to_string(), relay.s("token").to_string(), relay.s("account").to_string());
	// the share as the web Core has it now
	let all = ask(&url, "shares", Some(&token), None).await?;
	let Some(view) = all.list("shares").iter().find(|s| s.s("id") == share_id).cloned() else { return Ok(()) };
	if record.b("mine") {
		admit(core, &record, &view, &relay).await?;
	} else {
		take_keys(core, &record, &view, &url, &token, &me).await?;
	}
	if core.with(|inner| inner.shares.list.get(share_id).is_some_and(|r| r.b("copyDue"))) {
		copy(core, share_id, &url, &token, &me, None).await?;
	}
	Ok(())
}

/// The Owner's Core lets in whoever was invited and has no keys for the current epoch yet (or has
/// a reader's keys and is an Editor now). Someone whose proof does not fit the invitation the web
/// Core says they used is not let in: the web Core cannot put anyone in by itself.
async fn admit(core: &Arc<Core>, record: &Value, view: &Value, relay: &Value) -> ZResult<()> {
	let share_id = record.s("id");
	let Some(epoch) = current(record) else { return Ok(()) };
	let identity = core.with(|inner| inner.private_identity());
	let (mut envelopes, mut unproven) = (serde_json::Map::new(), vec![]);
	for member in view.list("members") {
		let account = member.s("account");
		if account == relay.s("account") {
			continue;
		}
		let may_write = rank(member.s("role")) >= 3;
		let sealed_now = &member["sealed"];
		if sealed_now.get("epoch").and_then(Value::as_u64) == Some(epoch.n) && sealed_now.b("write") == may_write {
			continue;
		}
		// a member lowered since their envelope was sealed is not handed a reader's envelope here:
		// they hold the writers' key, and only a new epoch takes it from them (rotate)
		if sealed_now.get("epoch").and_then(Value::as_u64) == Some(epoch.n) && !may_write {
			continue;
		}
		let secret = record["secrets"].opt_s(member.s("via")).and_then(|s| hex::decode(s).ok());
		let proven = secret.is_some_and(|secret| sealed::proven(&secret, account, &member["key"], member.s("proof")));
		if !proven {
			unproven.push(json!({ "account": account, "name": member["name"] }));
			continue;
		}
		envelopes.insert(account.to_string(), sealed::envelope(&identity, share_id, account, member["key"].s("box"), &epoch, may_write)?);
	}
	core.with(|inner| {
		if let Some(r) = inner.shares.list.get_mut(share_id) {
			if r.get("unproven").cloned().unwrap_or(json!([])) != json!(unproven) {
				r["unproven"] = json!(unproven);
				inner.shares.list.save(&mut inner.db, share_id);
				inner.emit("share.changed", json!({ "share": share_id, "file": record["path"] }));
			}
		}
	});
	if !envelopes.is_empty() {
		ask(relay.s("url"), "envelopes", Some(relay.s("token")), Some(json!({ "share": share_id, "epoch": epoch.n, "envelopes": envelopes }))).await?;
	}
	Ok(())
}

/// A member's Core takes the keys the Owner sealed for it, and with its first keys makes the file.
async fn take_keys(core: &Arc<Core>, record: &Value, view: &Value, url: &str, token: &str, me: &str) -> ZResult<()> {
	let share_id = record.s("id").to_string();
	let envelope = &view["envelope"];
	let Some(n) = envelope.get("epoch").and_then(Value::as_u64) else { return Ok(()) };
	let held = epoch_of(record, n);
	if held.as_ref().is_some_and(|e| e.may_write() == envelope.b("write")) && !record.b("waiting") && record.i("epoch") as u64 == n {
		return Ok(());
	}
	let owner_sign: [u8; 32] = unb64(record.s("ownerSign"))?.try_into().map_err(|_| sealed::unreadable())?;
	let identity = core.with(|inner| inner.private_identity());
	// signed by the Owner whose key came with the invitation: an envelope of the web Core's own does not open
	let epoch = sealed::open_envelope(&identity, &owner_sign, &share_id, me, envelope)?;
	let meta = epoch.open_words(&share_id, "meta", view.s("meta"))?;
	core.with(|inner| {
		if let Some(r) = inner.shares.list.get_mut(&share_id) {
			r["keys"][n.to_string()] = epoch.to_value();
			if n >= r.i("epoch") as u64 {
				r["epoch"] = json!(n);
			}
			inner.shares.list.save(&mut inner.db, &share_id);
		}
	});
	if record.b("waiting") {
		// the file is made from the log: the whole copy first, then what came after it
		let log = ask(url, &format!("entries?share={share_id}&after=0"), Some(token), None).await?;
		core.with(|inner| -> ZResult<()> {
			let entries = log.list("entries");
			let first = entries.iter().find(|e| e.s("kind") == "snapshot").ok_or_else(|| ZError::invalid("The web Core has no copy of this file"))?;
			let key = epoch_of(inner.shares.list.get(&share_id).unwrap_or(&Value::Null), first.i("epoch") as u64).ok_or_else(sealed::unreadable)?;
			let whole = key.open_update(&share_id, first["author"].s("account"), first.s("blob"), first.s("sig"))?;
			let (name, app) = (meta.s("name").to_string(), meta.s("app").to_string());
			if inner.apps.get(&app).is_none() {
				return Err(ZError::not_found(format!("This file opens in the app \"{app}\", which is not installed here yet")));
			}
			let owner = view["owner"].s("name").to_string();
			let folder = format!("{}/Shared with me/{}", inner.home(), if owner.is_empty() { "Someone".into() } else { owner.replace('/', " ") });
			let (stem, ext) = match name.rfind('.') {
				Some(at) if at > 0 => (&name[..at], &name[at..]),
				_ => (name.as_str(), ""),
			};
			let mut path = format!("{folder}/{name}");
			let mut k = 2;
			while inner.store.exists(&path) {
				path = format!("{folder}/{stem} {k}{ext}");
				k += 1;
			}
			let giver = person_id(view["owner"].s("account"));
			inner.shares.people.insert(giver.clone(), json!({ "name": owner, "account": view["owner"]["account"] }));
			let file_id = inner.store.create_from(&inner.db, &mut inner.apps, &path, &app, &whole, &giver)?;
			let have = inner.store.known(&file_id).map(|d| d.doc.have()).unwrap_or_default();
			if let Some(r) = inner.shares.list.get_mut(&share_id) {
				r["path"] = json!(path);
				r["name"] = json!(name);
				r["app"] = json!(app);
				r["seq"] = json!(0);
				r["sent"] = json!(b64(&have));
				if let Some(o) = r.as_object_mut() {
					o.shift_remove("waiting");
				}
				inner.shares.list.save(&mut inner.db, &share_id);
			}
			inner.private_batch(&share_id, &log);
			let actor = inner.sessions.person().map(|p| p.s("id").to_string()).unwrap_or_default();
			inner.emit("file.changed", json!({ "actor": actor, "path": path, "change": "created" }));
			inner.emit("share.changed", json!({ "share": share_id, "file": path }));
			Ok(())
		})?;
	} else {
		core.with(|inner| {
			let file = inner.shares.list.get(&share_id).map(|r| r["path"].clone()).unwrap_or(Value::Null);
			inner.emit("share.changed", json!({ "share": share_id, "file": file }));
		});
	}
	// the line reads the log from where this Core is, and sends what waited for the keys
	core.with(|inner| {
		if let Some(line) = &inner.shares.line {
			let _ = line.send(json!({ "opened": share_id }));
		}
	});
	Ok(())
}

/// Sends the web Core a whole sealed copy of the file, after taking in all of the log there is:
/// what came before the copy is dropped there. With `epoch`, the copy is sealed with that one
/// (a new epoch's first copy); else with the current.
async fn copy(core: &Arc<Core>, share_id: &str, url: &str, token: &str, me: &str, epoch: Option<Epoch>) -> ZResult<()> {
	let log = ask(url, &format!("entries?share={share_id}&after=0"), Some(token), None).await?;
	let upto = log.i("seq") as u64;
	let sealed = core.with(|inner| -> ZResult<Option<(u64, String, String)>> {
		inner.private_batch(share_id, &log);
		let Some(record) = inner.shares.list.get(share_id).cloned() else { return Ok(None) };
		let Some(epoch) = epoch.or_else(|| current(&record)).filter(|e| e.may_write()) else { return Ok(None) };
		let (_, _, whole, _) = inner.store.sync_pull(&inner.db, &mut inner.apps, record.s("path"), None)?;
		let (blob, sig) = epoch.seal_update(share_id, me, &whole)?;
		Ok(Some((epoch.n, blob, sig)))
	})?;
	let Some((n, blob, sig)) = sealed else { return Ok(()) };
	ask(url, "snapshot", Some(token), Some(json!({ "share": share_id, "epoch": n, "upto": upto, "blob": blob, "sig": sig }))).await?;
	core.with(|inner| {
		if let Some(r) = inner.shares.list.get_mut(share_id) {
			if let Some(o) = r.as_object_mut() {
				o.shift_remove("copyDue");
			}
			inner.shares.list.save(&mut inner.db, share_id);
		}
	});
	Ok(())
}

/// The Owner took someone out, or lowered them: a new epoch of keys for those who stay, and a
/// first copy sealed with it. What is written from now on does not open with the old keys, and
/// the old writers' key signs nothing the others take.
pub async fn rotate(core: &Arc<Core>, share_id: &str) -> ZResult<()> {
	let lock = core.with(|inner| inner.shares.tending.clone());
	let _one = lock.lock().await;
	let Some((record, relay)) = core.with(|inner| Some((inner.shares.list.get(share_id).filter(|r| r.b("private") && r.b("mine") && !r.b("ended")).cloned()?, inner.shares_relay()?))) else { return Ok(()) };
	let (url, token, me) = (relay.s("url").to_string(), relay.s("token").to_string(), relay.s("account").to_string());
	let all = ask(&url, "shares", Some(&token), None).await?;
	let Some(view) = all.list("shares").iter().find(|s| s.s("id") == share_id).cloned() else { return Ok(()) };
	let identity = core.with(|inner| inner.private_identity());
	let next = Epoch::new(record.i("epoch") as u64 + 1);
	let mut envelopes = serde_json::Map::new();
	for member in view.list("members") {
		let account = member.s("account");
		if account == me {
			continue;
		}
		let secret = record["secrets"].opt_s(member.s("via")).and_then(|s| hex::decode(s).ok());
		if secret.is_some_and(|secret| sealed::proven(&secret, account, &member["key"], member.s("proof"))) {
			envelopes.insert(account.to_string(), sealed::envelope(&identity, share_id, account, member["key"].s("box"), &next, rank(member.s("role")) >= 3)?);
		}
	}
	let meta = next.seal_words(share_id, "meta", &json!({ "name": record["name"], "app": record["app"] }));
	// the keys are kept before the web Core hears of them: an epoch it has and this Core lost could not be read again
	core.with(|inner| {
		if let Some(r) = inner.shares.list.get_mut(share_id) {
			r["keys"][next.n.to_string()] = next.to_value();
			inner.shares.list.save(&mut inner.db, share_id);
		}
	});
	ask(&url, "envelopes", Some(&token), Some(json!({ "share": share_id, "epoch": next.n, "meta": meta, "envelopes": envelopes }))).await?;
	core.with(|inner| {
		if let Some(r) = inner.shares.list.get_mut(share_id) {
			r["epoch"] = json!(next.n);
			inner.shares.list.save(&mut inner.db, share_id);
		}
	});
	copy(core, share_id, &url, &token, &me, Some(next)).await
}
