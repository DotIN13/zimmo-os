//! Sharing, on the person's own Core (spec §8): a shared file syncs to the person's web Core
//! (`relay.rs`, the same program run as a relay), and everyone it is shared with works on that
//! copy. Only what is shared leaves the machine.
//!
//! - A change is applied here at once (§8.2, "local"). The line to the web Core carries what the
//!   web Core does not have yet whenever it is up: the document is a merging one, so what waited
//!   while offline is simply the difference, and no order has to be agreed.
//! - What arrives is taken into the file like any change: checked by the app's schema, logged as a
//!   revision, credited to whoever made it, shown live in its window.
//! - The person's role in a share decides what this Core lets anyone do to the file: a Viewer and
//!   a Commenter may not change it, and an agent works within its person's role unless the owner
//!   lowered that agent or muted it (§8.1, U8). The web Core checks the same again.
//!
//! One line serves every share on one web Core. It is opened when there is a share and kept open;
//! when it drops it is tried again, a little later each time.

use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::db::Table;
use crate::error::{ZError, ZResult};
use crate::relay::rank;
use crate::util::{now, Rec};
use base64::Engine;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;

pub struct Shares {
	/// share id → { id, relay, path, name, app, role, owner, members, notes, here, mine, ended? }.
	pub list: Table,
	/// People met through shares, by the id their changes are credited to here.
	pub people: HashMap<String, Value>,
	/// share id → what the web Core is known to have of its document.
	pub theirs: HashMap<String, Vec<u8>>,
	/// What the tools hand the line: notes to leave, a share just made to open.
	pub line: Option<mpsc::UnboundedSender<Value>>,
	/// Rung when there is a web Core to reach (the first share, the first invitation taken up).
	pub wake: Arc<Notify>,
	/// Is the line to the web Core up?
	pub up: bool,
	/// Held while a private share is tended (private.rs): one at a time.
	pub tending: Arc<tokio::sync::Mutex<()>>,
}

impl Shares {
	pub fn load(db: &crate::db::Db) -> ZResult<Shares> {
		Ok(Shares { list: Table::load(db, "share")?, people: HashMap::new(), theirs: HashMap::new(), line: None, wake: Arc::new(Notify::new()), up: false, tending: Arc::new(tokio::sync::Mutex::new(())) })
	}
}

pub(crate) fn b64(bytes: &[u8]) -> String {
	base64::engine::general_purpose::STANDARD.encode(bytes)
}
pub(crate) fn unb64(text: &str) -> ZResult<Vec<u8>> {
	base64::engine::general_purpose::STANDARD.decode(text.trim()).map_err(|_| ZError::invalid("That is not base64"))
}

/// The id a remote person's changes are credited to on this Core.
pub fn person_id(account: &str) -> String {
	format!("share.{account}")
}

impl Inner {
	/// The web Core this person's shares sync to: `{ url, account, token, name }`.
	pub fn shares_relay(&self) -> Option<Value> {
		self.db.get("relay").filter(|r| r.opt_s("token").is_some())
	}

	/// The share a file belongs to, if it is shared.
	pub fn shares_of(&self, path: &str) -> Option<&Value> {
		// (a private share this Core is not let into yet has no file, and so no path)
		self.shares.list.values().find(|s| !path.is_empty() && s.s("path") == path && !s.b("ended"))
	}

	/// What this actor may do to a shared file, as a role; None when the file is not shared.
	pub fn shares_role(&self, path: &str, actor: &Actor) -> Option<String> {
		let share = self.shares_of(path)?;
		let own = share.s("role").to_string();
		if actor.kind != "agent" {
			return Some(own);
		}
		// an agent works within its person's role, unless the owner lowered it or muted it
		let me = self.shares_relay().map(|r| r.s("account").to_string()).unwrap_or_default();
		let set = share.list("members").iter().find(|m| m.s("account") == me).and_then(|m| m["agents"].opt_s(&actor.id).map(str::to_string));
		match set.as_deref() {
			Some("muted") => Some("muted".into()),
			Some(lower) if rank(lower) < rank(&own) => Some(lower.to_string()),
			_ => Some(own),
		}
	}

	/// A change to a shared file is only made by someone whose role lets them. What arrives from
	/// the web Core itself (`origin` names the share) was checked there.
	pub fn shares_guard(&self, path: &str, actor: &Actor, origin: Option<&str>) -> ZResult<()> {
		if origin.is_some_and(|o| o.starts_with("share:")) {
			return Ok(());
		}
		// a file another account shared with this one to look at (cloud/sync.rs): what arrives from
		// the cloud is its owner's, anything else is a change made here
		if origin != Some("sync") {
			self.csync_guard(path)?;
		}
		match self.shares_role(path, actor).as_deref() {
			None => Ok(()),
			// in a private share it is a key that lets one write, and the role alone does not
			Some("owner") | Some("editor") => match self.shares_of(path).filter(|s| s.b("private")) {
				Some(share) => self.private_guard(share),
				None => Ok(()),
			},
			Some("muted") => Err(ZError::no_capability("The owner of this shared file muted this agent in it").with("capability", json!("share.edit"))),
			Some(role) => Err(ZError::no_capability(format!("This file is shared with you as a {role}: you may look at it, not change it")).with("capability", json!("share.edit"))),
		}
	}

	/// A share as the tools answer it.
	pub fn shares_view(&self, share: &Value) -> Value {
		// who the others are, and what each may do: an Owner's own record also holds their keys, which stay here
		let with: Vec<Value> = share.list("members").iter().map(|m| json!({ "account": m["account"], "name": m["name"], "role": m["role"], "agents": m.get("agents").cloned().unwrap_or(json!({})) })).collect();
		let synced = self.shares.up && if share.b("private") { !share.b("waiting") } else { self.shares.theirs.contains_key(share.s("id")) };
		let mut view = json!({
			"id": share["id"], "path": share["path"], "name": share["name"], "role": share["role"], "owner": share["owner"],
			"with": with, "invites": share.get("invites").cloned().unwrap_or(json!({})), "link": share.get("link").cloned().unwrap_or(Value::Null),
			"notes": share.get("notes").cloned().unwrap_or(json!([])), "here": share.get("here").cloned().unwrap_or(json!([])), "relay": share["relay"], "synced": synced, "ended": share.b("ended"),
		});
		if share.b("private") {
			self.private_view(share, &mut view);
		}
		view
	}

	/// Keeps what the web Core says of a share (its members, their roles, its notes), and says so.
	pub(crate) fn shares_keep(&mut self, view: &Value) {
		let id = view.s("id").to_string();
		let Some(record) = self.shares.list.get_mut(&id) else { return };
		// someone left a private share of one's own: those who stay get new keys (private.rs, rotate)
		let left = record.b("private") && record.b("mine") && view.get("members").is_some() && record.list("members").iter().any(|was| !view.list("members").iter().any(|m| m["account"] == was["account"]));
		for field in ["role", "owner", "members", "notes", "invites", "link"] {
			if let Some(v) = view.get(field) {
				record[field] = v.clone();
			}
		}
		let file = record.s("path").to_string();
		self.shares.list.save(&mut self.db, &id);
		for member in view.list("members") {
			self.shares.people.insert(person_id(member.s("account")), json!({ "name": member["name"], "account": member["account"] }));
		}
		self.emit("share.changed", json!({ "share": id, "file": file }));
		if view.b("private") {
			self.private_keep(view);
			if left {
				let share = id.clone();
				self.defer(move |core| {
					Box::pin(async move {
						if let Err(e) = crate::private::rotate(&core, &share).await {
							eprintln!("[share] new keys after someone left could not be made yet: {}", e.message);
						}
					})
				});
			}
		}
	}

	/// A share ended, or this person was taken out of it: the file stays, as it was then, and syncs no more.
	fn shares_gone(&mut self, id: &str) {
		let Some(record) = self.shares.list.get_mut(id) else { return };
		record["ended"] = json!(true);
		let file = record.s("path").to_string();
		self.shares.list.save(&mut self.db, id);
		self.shares.theirs.remove(id);
		self.emit("share.changed", json!({ "share": id, "file": file, "ended": true }));
	}

	/// Someone met through a share, as an actor: their changes are credited to them here.
	pub fn shares_person(&self, id: &str) -> Option<Actor> {
		let known = self.shares.people.get(id)?;
		let name = known.s("name").to_string();
		let letter = name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or("?".into());
		Some(Actor { id: id.into(), kind: "person".into(), name, avatar: json!({ "letter": letter, "colors": ["#7fd4ff", "#2a9df4"] }), ..Default::default() })
	}
}

// ── the web Core's doors, asked from here ────────────────────────────────────

pub(crate) async fn ask(url: &str, door: &str, token: Option<&str>, body: Option<Value>) -> ZResult<Value> {
	let client = reqwest::Client::new();
	let address = format!("{}/relay/{door}", url.trim_end_matches('/'));
	let mut request = match &body {
		Some(body) => client.post(&address).header("content-type", "application/json").body(body.to_string()),
		None => client.get(&address),
	};
	if let Some(token) = token {
		request = request.header("authorization", format!("Bearer {token}"));
	}
	let answer = request.timeout(std::time::Duration::from_secs(20)).send().await.map_err(|e| ZError::new("offline", format!("The web Core at {url} could not be reached: {e}")))?;
	let text = answer.text().await.map_err(|e| ZError::new("offline", format!("The web Core at {url} did not answer whole: {e}")))?;
	let out: Value = serde_json::from_str(&text).map_err(|_| ZError::new("offline", format!("{url} did not answer as a web Core does")))?;
	if let Some(err) = out.get("error") {
		return Err(ZError::new(err.opt_s("code").unwrap_or("invalid_state"), err.s("message")));
	}
	Ok(out)
}

/// The name of the bytes a file names in its state, when it is a picture or a PDF (store.rs):
/// its document says which bytes it is, and the bytes travel beside it.
fn blob_of(core: &Arc<Core>, path: &str) -> Option<String> {
	core.with(|inner| {
		let id = inner.store.open(&inner.db, &mut inner.apps, path, None).ok()?;
		let doc = inner.store.doc(&id);
		if doc.codec != "blob" && doc.codec != "pdf" {
			return None;
		}
		doc.state().opt_s("blob").map(str::to_string)
	})
}

/// Hands the web Core bytes it does not have yet, before a document that names them is sent.
pub(crate) async fn blob_up(core: &Arc<Core>, url: &str, token: &str, hash: &str) -> ZResult<()> {
	let offline = |e: reqwest::Error| ZError::new("offline", format!("The web Core at {url} could not be reached: {e}"));
	let address = format!("{}/relay/blob?blob={hash}", url.trim_end_matches('/'));
	let client = reqwest::Client::new();
	let has = client.get(format!("{address}&have=1")).header("authorization", format!("Bearer {token}")).timeout(std::time::Duration::from_secs(20)).send().await.map_err(offline)?;
	if has.text().await.ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).is_some_and(|v| v.b("have")) {
		return Ok(());
	}
	let bytes = core.with(|inner| inner.store.blob_file(hash).and_then(|file| Ok(std::fs::read(file)?)))?;
	let sent = client.post(&address).header("authorization", format!("Bearer {token}")).body(bytes).timeout(std::time::Duration::from_secs(300)).send().await.map_err(offline)?;
	if !sent.status().is_success() {
		return Err(ZError::new("offline", "The web Core did not take the file's bytes"));
	}
	Ok(())
}

/// Fetches from the web Core the bytes a shared file names, when they are not kept here yet,
/// before the document that names them is taken in.
pub(crate) async fn blob_down(core: &Arc<Core>, url: &str, token: &str, share: &str, hash: &str) -> ZResult<()> {
	if hash.is_empty() || core.with(|inner| inner.store.blob_file(hash).is_ok()) {
		return Ok(());
	}
	let offline = |e: reqwest::Error| ZError::new("offline", format!("The web Core at {url} could not be reached: {e}"));
	let address = format!("{}/relay/blob?share={share}&blob={hash}", url.trim_end_matches('/'));
	let got = reqwest::Client::new().get(address).header("authorization", format!("Bearer {token}")).timeout(std::time::Duration::from_secs(300)).send().await.map_err(offline)?;
	if !got.status().is_success() {
		return Err(ZError::not_found("The web Core does not have that file's bytes"));
	}
	let bytes = got.bytes().await.map_err(offline)?;
	if crate::util::sha256_hex(&bytes) != hash {
		return Err(ZError::invalid("The web Core sent other bytes than the file names"));
	}
	core.with(|inner| inner.store.keep_blob(&bytes)).map(|_| ())
}

/// The person's account on a web Core: the one kept, or a new one made there in their name.
async fn account(core: &Arc<Core>, url: Option<&str>) -> ZResult<Value> {
	let (kept, name) = core.with(|inner| (inner.shares_relay(), inner.sessions.person().map(|p| p.s("name").to_string()).unwrap_or_default()));
	let wanted = url.map(|u| u.trim_end_matches('/').to_string());
	if let Some(kept) = kept {
		if wanted.as_deref().is_none_or(|u| u == kept.s("url")) {
			return Ok(kept);
		}
		return Err(ZError::invalid(format!("This ZimmoOS already shares through {}. One web Core at a time.", kept.s("url"))));
	}
	let url = wanted.ok_or_else(|| ZError::invalid("Name the web Core to share through: relay is its address, such as https://core.example.com"))?;
	if !(url.starts_with("https://") || url.starts_with("http://")) {
		return Err(ZError::invalid("A web Core's address starts with https://"));
	}
	let made = ask(&url, "join", None, Some(json!({ "name": name }))).await?;
	let kept = json!({ "url": url, "account": made["account"], "token": made["token"], "name": made["name"] });
	core.with(|inner| {
		let _ = inner.db.put("relay", &kept);
		inner.shares.wake.notify_waiters();
	});
	Ok(kept)
}

/// Shares a file: the web Core gets the document as it is now, and invitations are made.
pub async fn create(core: &Arc<Core>, actor: &Actor, args: &Value) -> ZResult<Value> {
	// what is to be shared, read inside the lock
	let (path, name, app, whole) = core.with(|inner| -> ZResult<(String, String, String, Vec<u8>)> {
		let path = inner.store.norm(args.s("path"))?;
		inner.must(actor, "file.read", &crate::can::Resource::path(&path))?;
		if inner.store.is_folder(&path) {
			return Err(ZError::invalid("A folder is shared file by file for now: name one file"));
		}
		if let Some(already) = inner.shares_of(&path) {
			return Err(ZError::invalid(format!("{} is already shared", already.s("name"))).with("share", already["id"].clone()));
		}
		let (file_id, _, whole, _) = inner.store.sync_pull(&inner.db, &mut inner.apps, &path, None)?;
		let binding = inner.store.binding(&path, None)?;
		let app = binding.opt_s("app").map(str::to_string).or_else(|| inner.apps.for_file(&path, Some(&binding), None).map(|a| a.id.clone())).ok_or_else(|| ZError::invalid("This file has no app, so nobody else could open it"))?;
		let _ = file_id;
		Ok((path.clone(), path.rsplit('/').next().unwrap_or("File").to_string(), app, whole))
	})?;
	let relay = account(core, args.opt_s("relay")).await?;
	let (url, token) = (relay.s("url").to_string(), relay.s("token").to_string());
	// who it is for: each a role an invitation is made for; "link" makes the link anyone with it can use
	let mut invite = vec![];
	let mut link = None;
	for with in args.list("with") {
		let role = with.opt_s("role").or(args.opt_s("role")).unwrap_or("viewer");
		if with.opt_s("who") == Some("link") || with.as_str() == Some("link") {
			link = Some(role.to_string());
		} else {
			invite.push(role.to_string());
		}
	}
	if args.list("with").is_empty() {
		invite.push(args.opt_s("role").unwrap_or("viewer").to_string());
	}
	// a private share: the web Core gets what it cannot read (private.rs)
	if args.b("private") {
		if link.is_some() {
			return Err(ZError::invalid("A private share is opened in ZimmoOS; it has no link for browsers"));
		}
		if blob_of(core, &path).is_some() {
			return Err(ZError::invalid("A picture or a PDF cannot be shared privately yet: its bytes would have to be sealed too. Share it openly, or share a note about it."));
		}
		return crate::private::create(core, &relay, &path, &name, &app, &whole, &invite).await;
	}
	// a picture's or a PDF's bytes go first: the web Core makes the file from its document, which names them
	if let Some(hash) = blob_of(core, &path) {
		blob_up(core, &url, &token, &hash).await?;
	}
	let made = ask(&url, "share", Some(&token), Some(json!({ "name": name, "app": app, "snapshot": b64(&whole), "invite": invite, "link": link }))).await?;
	let share = made.s("id").to_string();
	core.with(|inner| {
		let mut record = json!({ "id": share, "relay": url, "path": path, "name": name, "app": app, "role": "owner", "mine": true, "owner": { "account": relay["account"], "name": relay["name"] }, "members": [{ "account": relay["account"], "name": relay["name"], "role": "owner" }], "notes": [], "invites": {}, "made": now() });
		for i in made.list("invites") {
			record["invites"][i.s("code")] = json!({ "role": i["role"] });
		}
		record["link"] = made.get("link").cloned().unwrap_or(Value::Null);
		inner.shares.list.put(&mut inner.db, &share, record.clone());
		inner.emit("share.changed", json!({ "share": share, "file": path }));
		if let Some(line) = &inner.shares.line {
			let _ = line.send(json!({ "opened": share }));
		}
		inner.shares.wake.notify_waiters();
		Ok(json!({ "share": inner.shares_view(&record), "invites": made["invites"], "link": made["link"] }))
	})
}

/// Takes up an invitation: the shared file appears in "Shared with me", a replica of the web Core's.
pub async fn accept(core: &Arc<Core>, actor: &Actor, args: &Value) -> ZResult<Value> {
	let relay = account(core, args.opt_s("relay")).await?;
	let (url, token) = (relay.s("url").to_string(), relay.s("token").to_string());
	// a private share's invitation carries a secret after its code, which never goes to the web Core
	let Some((code, private)) = crate::sealed::read_invitation(args.s("accept")) else { return Err(ZError::not_found("That is not an invitation as it was handed on: a part of it is missing")) };
	if let Some((secret, owner)) = private {
		return crate::private::accept(core, &relay, &code, &secret, &owner).await;
	}
	let view = ask(&url, "accept", Some(&token), Some(json!({ "code": code }))).await?;
	let share = view.s("id").to_string();
	if let Some(have) = core.with(|inner| inner.shares.list.get(&share).filter(|s| !s.b("ended")).cloned()) {
		core.with(|inner| inner.shares_keep(&view));
		return Ok(json!({ "share": core.with(|inner| inner.shares_view(&have)), "already": true }));
	}
	let doc = ask(&url, &format!("doc?share={share}"), Some(&token), None).await?;
	let whole = unb64(doc.s("update"))?;
	if let Some(hash) = doc.opt_s("blob") {
		blob_down(core, &url, &token, &share, hash).await?;
	}
	core.with(|inner| -> ZResult<Value> {
		let owner = view["owner"].s("name").to_string();
		let folder = format!("{}/Shared with me/{}", inner.home(), if owner.is_empty() { "Someone".into() } else { owner.replace('/', " ") });
		// a name that is taken gets a number, as anywhere
		let (stem, ext) = match view.s("name").rfind('.') {
			Some(at) if at > 0 => (&view.s("name")[..at], &view.s("name")[at..]),
			_ => (view.s("name"), ""),
		};
		let mut path = format!("{folder}/{}", view.s("name"));
		let mut n = 2;
		while inner.store.exists(&path) {
			path = format!("{folder}/{stem} {n}{ext}");
			n += 1;
		}
		let giver = person_id(view["owner"].s("account"));
		inner.shares.people.insert(giver.clone(), json!({ "name": owner, "account": view["owner"]["account"] }));
		let app = view.s("app").to_string();
		if inner.apps.get(&app).is_none() {
			return Err(ZError::not_found(format!("This file opens in the app \"{app}\", which is not installed here yet")));
		}
		let file_id = inner.store.create_from(&inner.db, &mut inner.apps, &path, &app, &whole, &giver)?;
		let record = json!({ "id": share, "relay": url, "path": path, "name": view["name"], "app": app, "role": view["role"], "mine": false, "owner": view["owner"], "members": view["members"], "notes": view["notes"], "made": now() });
		inner.shares.list.put(&mut inner.db, &share, record.clone());
		inner.shares.theirs.insert(share.clone(), unb64(doc.s("have")).unwrap_or_default());
		inner.emit("file.changed", json!({ "actor": actor.id, "path": path, "change": "created" }));
		inner.emit("share.changed", json!({ "share": share, "file": path }));
		let _ = file_id;
		if let Some(line) = &inner.shares.line {
			let _ = line.send(json!({ "opened": share }));
		}
		inner.shares.wake.notify_waiters();
		Ok(json!({ "share": inner.shares_view(&record), "path": path }))
	})
}

/// Changes who may do what in a share of one's own, makes one more invitation, or leaves a note.
pub async fn change(core: &Arc<Core>, share: &Value, args: &Value) -> ZResult<Value> {
	let relay = core.with(|inner| inner.shares_relay()).ok_or_else(|| ZError::invalid("This ZimmoOS has no web Core yet"))?;
	let (url, token, id) = (relay.s("url").to_string(), relay.s("token").to_string(), share.s("id").to_string());
	if let Some(note) = args.get("note").filter(|n| n.is_object()) {
		// a note goes over the line when it is up, so everyone there sees it at once; else by the door
		let mut add = note.get("add").cloned().or_else(|| note.opt_s("text").map(|_| note.clone()));
		if let Some(words) = add.as_ref().filter(|_| share.b("private")) {
			add = Some(crate::private::seal_note(share, words)?);
		}
		let body = json!({ "share": id, "add": add, "resolve": note.get("resolve"), "remove": note.get("remove") });
		return ask(&url, "note", Some(&token), Some(body)).await;
	}
	if let Some(set) = args.get("set").filter(|s| s.is_object()) {
		let sealed = share.b("private") && share.b("mine") && set.get("agent").is_none_or(Value::is_null);
		let who = set.s("account").to_string();
		if sealed {
			// this Core's own list is brought up to date first: when the web Core says the same, nobody
			// is seen to have left by themselves (which would start a second new epoch)
			core.with(|inner| {
				if let Some(members) = inner.shares.list.get_mut(&id).and_then(|r| r["members"].as_array_mut()) {
					match set.opt_s("role") {
						Some(role) => members.iter_mut().filter(|m| m.s("account") == who).for_each(|m| m["role"] = json!(role)),
						None => members.retain(|m| m.s("account") != who),
					}
				}
			});
		}
		let done = match ask(&url, "role", Some(&token), Some(json!({ "share": id, "account": set["account"], "role": set.get("role"), "agent": set.get("agent") }))).await {
			Ok(done) => done,
			Err(e) => {
				if sealed {
					core.with(|inner| {
						if let Some(r) = inner.shares.list.get_mut(&id) {
							r["members"] = share["members"].clone();
						}
					});
				}
				return Err(e);
			}
		};
		if sealed {
			// Someone taken out, or an Editor made a reader, still holds keys: those who stay get new
			// ones before this answers. Someone raised to Editor is sealed the writers' key (tend).
			let was = share.list("members").iter().find(|m| m.s("account") == who).map(|m| rank(m.s("role"))).unwrap_or(0);
			let now_rank = set.opt_s("role").map(rank).unwrap_or(0);
			if now_rank == 0 || was >= 3 && now_rank < 3 {
				crate::private::rotate(core, &id).await?;
			} else {
				crate::private::tend(core, &id).await;
			}
		}
		return Ok(done);
	}
	let role = args.opt_s("role").unwrap_or("viewer");
	let link = args.list("with").iter().any(|w| w.opt_s("who") == Some("link") || w.as_str() == Some("link"));
	if share.b("private") {
		if link {
			return Err(ZError::invalid("A private share is opened in ZimmoOS; it has no link for browsers"));
		}
		return crate::private::invite(core, &relay, share, role).await;
	}
	let made = ask(&url, "invite", Some(&token), Some(json!({ "share": id, "role": role, "link": link }))).await?;
	Ok(json!({ "invites": [made.clone()], "link": if link { made } else { Value::Null } }))
}

/// Ends a share of one's own, or leaves someone else's. The file stays where it is.
pub async fn remove(core: &Arc<Core>, share: &Value) -> ZResult<Value> {
	let relay = core.with(|inner| inner.shares_relay()).ok_or_else(|| ZError::invalid("This ZimmoOS has no web Core yet"))?;
	let id = share.s("id").to_string();
	// a share the web Core no longer has is simply forgotten here
	match ask(relay.s("url"), "remove", Some(relay.s("token")), Some(json!({ "share": id }))).await {
		Ok(_) => {}
		Err(e) if e.code == "not_found" => {}
		Err(e) => return Err(e),
	}
	core.with(|inner| {
		let file = inner.shares.list.get(&id).map(|s| s.s("path").to_string()).unwrap_or_default();
		inner.shares.list.remove(&inner.db, &id);
		inner.shares.theirs.remove(&id);
		inner.emit("share.changed", json!({ "share": id, "file": file, "ended": true }));
	});
	Ok(json!({ "ok": true }))
}

// ── the line to the web Core ─────────────────────────────────────────────────

/// Keeps the line to the web Core for as long as the Core lives.
pub fn start(core: &Arc<Core>) {
	let core = core.clone();
	tokio::spawn(async move {
		let wake = core.with(|inner| inner.shares.wake.clone());
		let mut wait = 1u64;
		loop {
			let Some(relay) = core.with(|inner| inner.shares_relay().filter(|_| inner.shares.list.values().any(|s| !s.b("ended")))) else {
				wake.notified().await;
				continue;
			};
			let address = format!("{}/relay/live?token={}", relay.s("url").trim_end_matches('/').replacen("http", "ws", 1), relay.s("token"));
			match tokio_tungstenite::connect_async(&address).await {
				Ok((socket, _)) => {
					wait = 1;
					session(&core, socket).await;
					core.with(|inner| {
						inner.shares.up = false;
						inner.shares.line = None;
						inner.shares.theirs.clear();
						let ids: Vec<Value> = inner.shares.list.values().map(|s| s["id"].clone()).collect();
						inner.events.whisper("share.line", json!({ "up": false, "shares": ids }));
					});
				}
				Err(_) => wait = (wait * 2).min(30),
			}
			// offline: work goes on, and the line is tried again
			tokio::select! {
				_ = tokio::time::sleep(std::time::Duration::from_secs(wait)) => {}
				_ = wake.notified() => {}
			}
		}
	});
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn session(core: &Arc<Core>, socket: Socket) {
	let (mut sink, mut stream) = socket.split();
	let (line, mut asked) = mpsc::unbounded_channel::<Value>();
	let mut live = core.with(|inner| {
		inner.shares.line = Some(line);
		inner.shares.up = true;
		// who was there is what the last line said: this one says it anew
		let ids: Vec<String> = inner.shares.list.values().map(|s| s.s("id").to_string()).collect();
		for id in ids {
			if let Some(record) = inner.shares.list.get_mut(&id) {
				record["here"] = json!([]);
			}
		}
		inner.events.listen()
	});
	// what was asked of the web Core and is not answered yet: id → (what, share)
	let mut waiting: HashMap<u64, (&'static str, String)> = HashMap::new();
	// a private share's pushes: id → the document's version the web Core has once it takes the push
	let mut pushed: HashMap<u64, Vec<u8>> = HashMap::new();
	let mut seq = 0u64;
	let mut here: Option<String> = None;

	macro_rules! send {
		($value:expr) => {
			if sink.send(Message::Text($value.to_string().into())).await.is_err() {
				return;
			}
		};
	}
	// every share is opened with what this Core already has of it
	let open = |core: &Arc<Core>, share: &str| -> Option<Value> {
		core.with(|inner| {
			let record = inner.shares.list.get(share).filter(|s| !s.b("ended"))?.clone();
			// a private share's log is read from where this Core is in it (private.rs)
			if record.b("private") {
				return Some(json!({ "share": share, "after": record.i("seq") }));
			}
			let (_, _, _, have) = inner.store.sync_pull(&inner.db, &mut inner.apps, record.s("path"), None).ok()?;
			Some(json!({ "share": share, "have": b64(&have) }))
		})
	};
	// what this Core has that the web Core does not: sent as one update
	let ahead = |core: &Arc<Core>, share: &str, by: Option<&str>| -> Option<(Value, Option<Vec<u8>>)> {
		core.with(|inner| {
			let record = inner.shares.list.get(share).filter(|s| !s.b("ended"))?.clone();
			if record.b("private") {
				return inner.private_ahead(share, by).map(|(push, have)| (push, Some(have)));
			}
			if rank(record.s("role")) < 3 {
				return None;
			}
			let theirs = inner.shares.theirs.get(share)?.clone();
			let file_id = inner.store.binding(record.s("path"), None).ok()?.s("id").to_string();
			let (_, update, _) = inner.store.sync_since(&file_id, &theirs)?;
			// an update that says nothing new is a few bytes of header
			if update.len() < 24 && inner.store.known(&file_id).is_some_and(|d| d.doc.have() == theirs) {
				return None;
			}
			let actor = by.and_then(|id| inner.actor(id)).filter(|a| a.kind == "agent").map(|a| json!({ "id": a.id, "name": a.name, "kind": "agent" }));
			Some((json!({ "share": share, "update": b64(&update), "actor": actor }), None))
		})
	};
	// one push on its way: a private share's is remembered until the web Core says it took it
	// the bytes a share's file names that the web Core was handed on this line already
	let mut handed: std::collections::HashSet<String> = std::collections::HashSet::new();
	macro_rules! push {
		($share:expr, $by:expr) => {
			if let Some((push, have)) = ahead(core, $share, $by) {
				// a picture or a PDF whose bytes changed: the bytes go before the change that names them
				let named = core.with(|inner| inner.shares.list.get($share).filter(|s| !s.b("private")).map(|s| s.s("path").to_string())).and_then(|path| blob_of(core, &path));
				if let Some(hash) = named.filter(|hash| !handed.contains(hash)) {
					let relay = core.with(|inner| inner.shares_relay());
					if let Some(relay) = relay {
						if let Err(e) = blob_up(core, relay.s("url"), relay.s("token"), &hash).await {
							eprintln!("[share] a file's bytes could not be handed to the web Core: {}", e.message);
						}
					}
					handed.insert(hash);
				}
				seq += 1;
				waiting.insert(seq, ("push", $share.to_string()));
				if let Some(have) = have {
					pushed.insert(seq, have);
				}
				send!(json!({ "id": seq, "push": push }));
			}
		};
	}
	// the share whose window the person is in now, if any
	let focused = |core: &Arc<Core>| -> Option<String> { core.with(|inner| inner.desk_focused().and_then(|w| inner.desk_window(&w)).and_then(|w| inner.shares_of(w.s("file")).map(|s| s.s("id").to_string()))) };
	let shares: Vec<String> = core.with(|inner| {
		// what happened to a private share while the line was down is seen to now
		let private: Vec<String> = inner.shares.list.values().filter(|s| s.b("private") && !s.b("ended")).map(|s| s.s("id").to_string()).collect();
		for share in private {
			inner.private_tend(&share);
		}
		inner.shares.list.values().filter(|s| !s.b("ended")).map(|s| s.s("id").to_string()).collect()
	});
	for share in shares {
		if let Some(ask) = open(core, &share) {
			seq += 1;
			waiting.insert(seq, ("open", share));
			send!(json!({ "id": seq, "open": ask }));
		}
	}

	loop {
		tokio::select! {
			frame = stream.next() => {
				let Some(Ok(frame)) = frame else { return };
				let text = match frame {
					Message::Text(text) => text.to_string(),
					Message::Close(_) => return,
					_ => continue,
				};
				let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
				// someone else's change, passed on by the web Core (the bytes it names are fetched first)
				if let Some(doc) = m.get("doc") {
					let share = doc.s("share").to_string();
					fetch(core, &share, doc).await;
					take(core, &share, doc);
					continue;
				}
				// a sealed update someone pushed to a private share: opened and taken in here (private.rs)
				if let Some(entry) = m.get("blob") {
					core.with(|inner| {
						let share = entry.s("share").to_string();
						if !matches!(inner.private_take(&share, entry), Ok(true)) {
							inner.private_tend(&share);
						}
					});
					continue;
				}
				if let Some(view) = m.get("share") {
					core.with(|inner| inner.shares_keep(view));
					continue;
				}
				if let Some(gone) = m.opt_s("gone") {
					core.with(|inner| inner.shares_gone(gone));
					continue;
				}
				if let Some(p) = m.get("presence") {
					core.with(|inner| {
						let share = p.s("share").to_string();
						let Some(record) = inner.shares.list.get_mut(&share) else { return };
						let who = p["who"].clone();
						let mut list: Vec<Value> = record.list("here").iter().filter(|h| h["who"] != who).cloned().collect();
						if !p["state"].is_null() {
							list.push(json!({ "who": who, "state": p["state"], "at": now() }));
						}
						record["here"] = json!(list);
						let file = record.s("path").to_string();
						inner.events.whisper("share.presence", json!({ "share": share, "file": file, "here": list }));
					});
					continue;
				}
				let Some(answered) = m.get("id").and_then(Value::as_u64) else { continue };
				let Some((what, share)) = waiting.remove(&answered) else { continue };
				let sealed_push = pushed.remove(&answered);
				if !m.b("ok") {
					let err = &m["error"];
					if err.s("code") == "not_found" {
						core.with(|inner| inner.shares_gone(&share));
					} else if sealed_push.is_some() && err.s("code") == "stale_rev" {
						// the share's keys changed under this push: it goes again once the new ones are here
						core.with(|inner| inner.private_tend(&share));
					} else if what == "push" {
						// the web Core would not take a change made here: the person is told, and the file here keeps it
						core.with(|inner| {
							let file = inner.shares.list.get(&share).map(|s| s.s("path").to_string()).unwrap_or_default();
							inner.emit("share.changed", json!({ "share": share, "file": file, "refused": err.s("message") }));
						});
					}
					continue;
				}
				let result = &m["result"];
				match what {
					"open" => {
						if result.b("private") {
							core.with(|inner| inner.private_batch(&share, result));
						} else {
							fetch(core, &share, result).await;
							take(core, &share, result);
						}
						core.with(|inner| {
							if let Some(record) = inner.shares.list.get_mut(&share) {
								record["role"] = result["role"].clone();
								record["notes"] = result.get("notes").cloned().unwrap_or(json!([]));
								record["here"] = result.get("here").cloned().unwrap_or(json!([]));
								inner.shares.list.save(&mut inner.db, &share);
							}
							inner.events.whisper("share.line", json!({ "up": true, "shares": [share] }));
						});
						// the person is in this file's window as it becomes shared (or as the line comes back): the others see them
						if here.is_none() && focused(core).as_deref() == Some(share.as_str()) {
							send!(json!({ "presence": { "share": share, "state": { "here": true } } }));
							here = Some(share.clone());
						}
						// what was done here while the line was down goes now
						push!(&share, None);
					}
					_ => match sealed_push {
						Some(have) => core.with(|inner| inner.private_pushed(&share, &have, result)),
						None => {
							if let Ok(have) = unb64(result.s("have")) {
								core.with(|inner| inner.shares.theirs.insert(share.clone(), have));
							}
						}
					},
				}
			}
			event = live.recv() => {
				let Ok(event) = event else { continue };
				match event.s("type") {
					// a change made here to a shared file: what the web Core lacks is sent
					"state.changed" => {
						let Some(share) = core.with(|inner| inner.shares_of(event.s("file")).map(|s| s.s("id").to_string())) else { continue };
						if event.opt_s("origin") == Some(format!("share:{share}").as_str()) {
							continue;
						}
						push!(&share, event.opt_s("actor"));
					}
					// the person turns to a shared file's window, or away from it, or closes it: the others see who is there
					"person.focus" | "window.closed" => {
						let closed = event.s("type") == "window.closed";
						if closed && here.is_none() {
							continue;
						}
						let now_in = core.with(|inner| {
							let window = if closed { inner.desk_focused() } else { event.opt_s("window").map(str::to_string) };
							window.and_then(|w| inner.desk_window(&w)).and_then(|w| inner.shares_of(w.s("file")).map(|s| s.s("id").to_string()))
						});
						if now_in != here {
							if let Some(was) = here.take() {
								send!(json!({ "presence": { "share": was, "state": null } }));
							}
							if let Some(share) = &now_in {
								send!(json!({ "presence": { "share": share, "state": { "here": true } } }));
							}
							here = now_in;
						}
					}
					_ => {}
				}
			}
			said = asked.recv() => {
				let Some(said) = said else { return };
				if let Some(share) = said.opt_s("opened") {
					if let Some(ask) = open(core, share) {
						seq += 1;
						waiting.insert(seq, ("open", share.to_string()));
						send!(json!({ "id": seq, "open": ask }));
					}
				} else {
					send!(said);
				}
			}
		}
	}
}

/// Takes what the web Core sent of a share's document into the file here.
/// Before a document from the web Core is taken in: the bytes it names, when they are not kept here.
async fn fetch(core: &Arc<Core>, share: &str, sent: &Value) {
	let Some(hash) = sent.opt_s("blob") else { return };
	let Some(relay) = core.with(|inner| inner.shares_relay()) else { return };
	if let Err(e) = blob_down(core, relay.s("url"), relay.s("token"), share, hash).await {
		eprintln!("[share] a shared file's bytes could not be fetched: {}", e.message);
	}
}

fn take(core: &Arc<Core>, share: &str, sent: &Value) {
	let (Ok(update), have) = (unb64(sent.s("update")), unb64(sent.s("have")).ok()) else { return };
	core.with(|inner| {
		let Some(record) = inner.shares.list.get(share).cloned() else { return };
		let from = &sent["from"];
		let by = match from.opt_s("account") {
			Some(account) => {
				let id = person_id(account);
				inner.shares.people.entry(id.clone()).or_insert_with(|| json!({ "name": from["name"], "account": account }));
				inner.shares_person(&id)
			}
			None => None,
		}
		.unwrap_or_else(|| Actor { id: person_id(record["owner"].s("account")), kind: "person".into(), name: record["owner"].s("name").to_string(), ..Default::default() });
		let origin = format!("share:{share}");
		if let Err(e) = inner.commit_update(record.s("path"), &update, &by, None, Some(&origin)) {
			eprintln!("[share] what arrived for {} could not be taken in: {}", record.s("name"), e.message);
			return;
		}
		if let Some(have) = have {
			inner.shares.theirs.insert(share.to_string(), have);
		}
	});
}
