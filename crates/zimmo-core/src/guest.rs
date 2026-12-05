//! Browser guests (spec §8.1, §8.2): someone who opens a share's link in any browser works on the
//! web Core's own copy of the file, in the file's app, with no Core of their own.
//!
//! - **The page is the shell**, asked for one window (`/s/<code>`): the same frame, the same bridge.
//!   What differs is the line behind it: the doors here, in place of the person's `/api`.
//! - **A guest is a member of the share** like anyone else: a relay account (`/relay/join`), in the
//!   share by its link (`/relay/accept`), with the link's role. Nothing here widens that role.
//! - **A session is one open page**: a window on the web Core's desk for the share's file, and a
//!   secret that names it. Its doors take that secret alone, and reach that window and that file
//!   only: a change (an Editor's), the file's history, the share's notes. Every other tool is refused.
//! - **A guest is there** while its page listens, and its window closes soon after the page is gone.
//! - **A guest's window has its network off**: the web Core's proxy fetches nothing for a link.
//!
//! **A person's own files in a browser** (spec §8.5) are opened the same way, on Zimmo Cloud: a
//! page of someone signed in to their account (`/f/<file>`) is a session with one window on one
//! file of their home, or on one shared with their account. What the page may do is what the
//! account may do with that file, read each time; a change made there is told to the account's
//! machines like a change from one of them (`home_changed_here`). The session ends with the
//! browser's sign-in.

use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::desk::Open;
use crate::error::{ZError, ZResult};
use crate::relay::rank;
use crate::tools::{self, Ctx};
use crate::util::{now, random_bytes, Rec};
use serde_json::{json, Value};
use std::sync::Arc;
use zimmo_doc::Op;

/// One open page of a guest.
#[derive(Clone, Debug)]
pub struct Guest {
	pub account: String,
	pub share: String,
	/// A file of an account's home on Zimmo Cloud, in place of a share: `(the file's id, the
	/// browser sign-in it was opened from)`.
	pub home: Option<(String, String)>,
	pub window: String,
	/// How many event streams its page holds (one, or two for a moment as a line comes back).
	pub streams: u32,
	/// When its last stream ended, or when it was made and never listened.
	pub left: Option<i64>,
}

/// A page that is gone this long has its window closed.
const GONE_MS: i64 = 30_000;

/// What a guest's session reaches, read once per request.
pub struct Reach {
	pub guest: Guest,
	pub account: Value,
	pub share: Value,
	pub role: String,
	/// The file the session's window is on, on this Core.
	pub path: String,
}

impl Reach {
	pub fn actor(&self) -> Actor {
		let name = self.account.s("name").to_string();
		let letter = name.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or("?".into());
		// (in an account's own home a change is credited as its machines' changes are: cloud/home.rs)
		let id = if self.guest.home.is_some() { format!("cloud.{}", self.guest.account) } else { self.guest.account.clone() };
		Actor { id, kind: "person".into(), name, avatar: json!({ "letter": letter, "colors": ["#7fd4ff", "#2a9df4"] }), ..Default::default() }
	}
}

impl Inner {
	/// What a link leads to, for the page that asks who is coming: the file's name and whose it is.
	/// Anyone who has the link may open the file, so this says nothing the link does not.
	pub fn guest_link(&self, code: &str) -> ZResult<Value> {
		let code = code.trim().to_uppercase();
		let share = self.relay.shares.values().find(|s| s["link"].opt_s("code") == Some(code.as_str())).ok_or_else(|| ZError::not_found("This link no longer leads anywhere"))?;
		let owner = self.relay.accounts.get(share.s("owner")).map(|a| a.s("name").to_string()).unwrap_or_default();
		Ok(json!({ "name": share["name"], "owner": owner, "role": share["link"]["role"] }))
	}

	/// A member opens a share in a browser: a window on its file here, and the secret that names it.
	pub fn guest_open(&mut self, account: &Value, share_id: &str) -> ZResult<Value> {
		self.guest_sweep();
		let share = self.relay.shares.get(share_id).cloned().ok_or_else(|| ZError::not_found("There is no such share"))?;
		let me = account.s("id");
		let role = self.relay_role_of(&share, me).ok_or_else(|| ZError::not_found("There is no such share"))?;
		if share.b("private") {
			return Err(ZError::invalid("A private share is opened in ZimmoOS: the web Core cannot read it, so it cannot show it"));
		}
		if self.relay.guests.values().filter(|g| g.account == me).count() >= 8 {
			return Err(ZError::new("rate_limited", "Too many pages are open on this account; close one"));
		}
		let service = self.sessions.person().map(|p| p.s("id").to_string()).and_then(|id| self.actor(&id)).ok_or_else(|| ZError::internal("The web Core has no account"))?;
		let window = self.desk_open(Open { file: Some(share.s("path")), app: None, state: None, place: None, workspace: None, title: None }, &service, None)?;
		// A guest's page reaches no other site through this web Core: its window's network is off
		// (§3.4). Anyone with a link would otherwise have the web Core fetch for them.
		let _ = self.desk_arrange(window.s("id"), &json!({ "network": false }), &service, None);
		let session = hex::encode(random_bytes(24));
		self.relay.guests.insert(session.clone(), Guest { account: me.to_string(), share: share_id.to_string(), home: None, window: window.s("id").to_string(), streams: 0, left: Some(now()) });
		Ok(json!({ "session": session, "window": window["id"], "share": share_id, "role": role, "name": share["name"] }))
	}

	/// Someone signed in to their account opens a file of their home, or one shared with them,
	/// in a browser: a window on it here, and the secret that names it. `signed` is the browser's
	/// sign-in: the page is over when that is.
	#[cfg(feature = "cloud")]
	pub fn guest_open_home(&mut self, user: &Value, signed: &str, id: &str) -> ZResult<Value> {
		self.guest_sweep();
		let uid = user.s("id");
		let (file, role, path) = self.home_place(uid, id)?;
		if self.relay.guests.values().filter(|g| g.account == uid).count() >= 8 {
			return Err(ZError::new("rate_limited", "Too many pages are open on this account; close one"));
		}
		let service = self.sessions.person().map(|p| p.s("id").to_string()).and_then(|id| self.actor(&id)).ok_or_else(|| ZError::internal("The cloud has no account of its own"))?;
		// the cloud has the apps ZimmoOS comes with, and none of the person's own
		let window = self.desk_open(Open { file: Some(&path), app: None, state: None, place: None, workspace: None, title: None }, &service, None).map_err(|_| ZError::new("cannot_open", "This file opens in an app of your own, on your ZimmoOS. Here it can be downloaded"))?;
		let _ = self.desk_arrange(window.s("id"), &json!({ "network": false }), &service, None);
		let session = hex::encode(random_bytes(24));
		self.relay.guests.insert(session.clone(), Guest { account: uid.to_string(), share: String::new(), home: Some((id.to_string(), signed.to_string())), window: window.s("id").to_string(), streams: 0, left: Some(now()) });
		let name = file.s("path").rsplit('/').next().unwrap_or("File").to_string();
		Ok(json!({ "session": session, "window": window["id"], "role": role, "name": name, "home": true, "owner": if role == "owner" { Value::Null } else { self.cloud_user(file.s("user")).map(|o| o["name"].clone()).unwrap_or(Value::Null) } }))
	}

	/// Who a session's secret names, and what they may do now: the role is read each time, so a
	/// guest whose role the owner lowered, or who was taken out, is held to it at once.
	pub fn guest_reach(&self, session: &str) -> ZResult<Reach> {
		let gone = || ZError::no_key("This page's session is over; open the link again");
		let guest = self.relay.guests.get(session).cloned().ok_or_else(gone)?;
		// a file of an account's home: the account, signed in, and what it may do with the file now
		#[cfg(feature = "cloud")]
		if let Some((id, signed)) = &guest.home {
			let over = || ZError::no_key("This page's session is over; sign in to your cloud again");
			let account = self.cloud_user(&guest.account).filter(|u| !u.b("disabled")).cloned().ok_or_else(over)?;
			if self.cloud.sessions.get(signed).is_none_or(|s| s.s("user") != guest.account) {
				return Err(over());
			}
			let (_, role, path) = self.home_place(&guest.account, id)?;
			return Ok(Reach { guest, account, share: Value::Null, role, path });
		}
		let account = self.relay.accounts.get(&guest.account).cloned().ok_or_else(gone)?;
		let share = self.relay.shares.get(&guest.share).cloned().ok_or_else(|| ZError::not_found("This file is no longer shared"))?;
		let role = self.relay_role_of(&share, &guest.account).ok_or_else(|| ZError::not_found("This file is no longer shared with you"))?;
		let path = share.s("path").to_string();
		Ok(Reach { guest, account, share, role, path })
	}

	/// The desktop as a guest's page may know it: its one window, itself, the look, the file's app.
	pub fn guest_mirror(&mut self, reach: &Reach) -> ZResult<Value> {
		let w = self.desk_window(&reach.guest.window).ok_or_else(|| ZError::not_found("This page's window is closed; open the link again"))?;
		let view = self.desk_view(&w);
		let me = reach.actor();
		let apps: Vec<Value> = self.apps.list().iter().filter(|a| a.id == view.s("appId") || a.id == w.s("app")).map(|a| a.summary()).collect();
		Ok(json!({
			"person": { "id": me.id, "name": me.name, "avatar": me.avatar },
			"locked": false,
			"home": self.home(),
			"cursor": self.events.cursor,
			"desktop": { "workspaces": [], "current": view.get("workspace").cloned().unwrap_or(Value::Null), "focus": view["id"], "windows": [view], "widgets": [], "devices": [], "online": [] },
			"shell": self.desk_shell(),
			"apps": apps,
			"agents": [], "notifications": [], "grants": [], "tasks": [], "dnd": false, "away": Value::Null, "providers": [], "accounts": [], "monitor": { "model": Value::Null },
		}))
	}

	/// The window's file state, for its frame.
	pub fn guest_state(&mut self, reach: &Reach) -> ZResult<Value> {
		let w = self.desk_window(&reach.guest.window).ok_or_else(|| ZError::not_found("This page's window is closed; open the link again"))?;
		let (id, path, rev, state) = self.read_state(w.s("file"))?;
		let mime = self.store.doc(&id).mime.clone();
		Ok(json!({ "rev": rev, "state": state, "file": path, "type": mime, "madeBy": Value::Null, "changedBy": Value::Null }))
	}

	/// An event as a guest's page hears it, or nothing: what happens to its window, its file and its share.
	pub fn guest_hears(&self, guest: &Guest, path: &str, e: &Value) -> Option<Value> {
		let cursor = e.get("cursor").cloned().unwrap_or(Value::Null);
		match e.s("type") {
			"state.changed" if e.s("file") == path => {
				let mut e = e.clone();
				e["windows"] = json!([guest.window]);
				// someone else in the share did it: named as a person's own Core names them (shares.rs, person_id)
				if let Some(by) = e.opt_s("actor").filter(|a| *a != guest.account && self.relay.accounts.get(a).is_some()).map(|a| format!("share.{a}")) {
					e["actor"] = json!(by);
				}
				Some(e)
			}
			"window.closed" if e.opt_s("window") == Some(guest.window.as_str()) => Some(json!({ "type": "window.closed", "cursor": cursor, "window": guest.window })),
			"relay.share" if guest.home.is_none() && e.s("share") == guest.share => {
				let still = self.relay.shares.get(&guest.share).is_some_and(|s| s["members"].get(&guest.account).is_some());
				Some(json!({ "type": "share.changed", "cursor": cursor, "share": guest.share, "ended": !still }))
			}
			"relay.presence" if guest.home.is_none() && e.s("share") == guest.share => Some(json!({ "type": "share.presence", "cursor": cursor, "share": guest.share })),
			_ => None,
		}
	}

	/// A guest's page listens: they are there, and the others see them.
	pub fn guest_arrived(&mut self, session: &str) {
		let Some(guest) = self.relay.guests.get_mut(session) else { return };
		guest.streams += 1;
		guest.left = None;
		// (who is there is a share's own; a page on a file of one's home is nobody's news)
		if guest.home.is_some() {
			return;
		}
		let (share, account) = (guest.share.clone(), guest.account.clone());
		let name = self.relay.accounts.get(&account).map(|a| a["name"].clone()).unwrap_or(Value::Null);
		let lines = self.relay.here.entry(share.clone()).or_default();
		if lines.insert(session.to_string(), json!({ "account": account, "name": name, "actor": Value::Null, "state": { "here": true, "browser": true }, "at": now() })).is_none() {
			self.emit("relay.presence", json!({ "share": share, "line": session, "who": { "account": account, "name": name }, "state": { "here": true, "browser": true } }));
		}
	}

	/// Its page stopped listening: they are no longer there. The window stays a little, for a line that comes back.
	pub fn guest_left(&mut self, session: &str) {
		let Some(guest) = self.relay.guests.get_mut(session) else { return };
		guest.streams = guest.streams.saturating_sub(1);
		if guest.streams > 0 {
			return;
		}
		guest.left = Some(now());
		if guest.home.is_some() {
			return;
		}
		let (share, account) = (guest.share.clone(), guest.account.clone());
		let name = self.relay.accounts.get(&account).map(|a| a["name"].clone()).unwrap_or(Value::Null);
		if self.relay.here.get_mut(&share).and_then(|lines| lines.remove(session)).is_some() {
			self.emit("relay.presence", json!({ "share": share, "line": session, "who": { "account": account, "name": name }, "state": null }));
		}
	}

	/// Closes the windows of pages that are gone, and of shares that ended.
	pub fn guest_sweep(&mut self) {
		let at = now();
		let over: Vec<String> = self
			.relay
			.guests
			.iter()
			.filter(|(_, g)| {
				let still = match &g.home {
					// its file is still the account's to open, and the browser is still signed in
					Some((id, signed)) => home_still(self, &g.account, id, signed),
					None => self.relay.shares.get(&g.share).is_some_and(|s| s["members"].get(&g.account).is_some()),
				};
				g.streams == 0 && g.left.is_some_and(|left| at - left > GONE_MS) || !still
			})
			.map(|(session, _)| session.clone())
			.collect();
		let service = self.sessions.person().map(|p| p.s("id").to_string()).and_then(|id| self.actor(&id));
		for session in over {
			let Some(guest) = self.relay.guests.remove(&session) else { continue };
			if let Some(lines) = self.relay.here.get_mut(&guest.share) {
				lines.remove(&session);
			}
			if let Some(service) = &service {
				let _ = self.desk_close(&guest.window, service, None);
			}
		}
	}

	/// A web Core has no one at its desk: windows left from before it last stopped were guests'.
	pub fn guest_tidy(&mut self) {
		let Some(service) = self.sessions.person().map(|p| p.s("id").to_string()).and_then(|id| self.actor(&id)) else { return };
		let (shares_dir, homes_dir) = (format!("{}/Shares/", self.home()), format!("{}/Homes/", self.home()));
		let left: Vec<String> = self.desk.windows.values().filter(|w| w.s("file").starts_with(&shares_dir) || w.s("file").starts_with(&homes_dir)).map(|w| w.s("id").to_string()).collect();
		for window in left {
			let _ = self.desk_close(&window, &service, None);
		}
	}
}

const LOOK_ONLY: &str = "You can look at this file, not change it";

/// One call from a guest's page. Only what its window and its share need is answered, and each
/// against the guest's role as it is now.
pub async fn call(core: &Arc<Core>, session: &str, tool: &str, input: Value) -> Value {
	let done: ZResult<Value> = async {
		let reach = core.with(|inner| inner.guest_reach(session))?;
		let (window, path) = (reach.guest.window.clone(), reach.path.clone());
		let may_change = rank(&reach.role) >= 3;
		// a change to a file of an account's home is told to the account's machines (cloud/home.rs)
		let told = |core: &Arc<Core>| {
			if let Some((id, _)) = &reach.guest.home {
				#[cfg(feature = "cloud")]
				core.with(|inner| inner.home_changed_here(id));
				let _ = (id, core);
			}
		};
		let at_home = reach.guest.home.is_some();
		let pinned = |given: Option<&str>| -> ZResult<()> {
			match given {
				Some(p) if p == path => Ok(()),
				_ => Err(ZError::no_capability("From a link, a page reaches the shared file only")),
			}
		};
		// the Core's own tool, as this guest, on the shared file
		let own = |tool: &'static str, input: Value| {
			let (core, actor) = (core.clone(), reach.actor());
			async move {
				let out = tools::call(&core, Some(actor), tool, input, Ctx { from: json!({ "address": "guest" }), ..Default::default() }).await;
				if out.b("ok") {
					Ok(out["result"].clone())
				} else {
					let error = &out["error"];
					Err(ZError::new(error.opt_s("code").unwrap_or("internal"), error.s("message")))
				}
			}
		};
		match tool {
			"window_change" => {
				if input.opt_s("id") != Some(window.as_str()) {
					return Err(ZError::no_capability("From a link, a page reaches its own window only"));
				}
				if !may_change {
					return Err(ZError::no_capability(LOOK_ONLY));
				}
				let ops = Op::list_from_value(&input["ops"])?;
				let actor = reach.actor();
				let done = core.with(|inner| {
					let done = inner.desk_change(&window, input.get("baseRev").and_then(Value::as_i64), &ops, input.opt_s("origin"), &actor, None)?;
					Ok(json!({ "rev": done.rev, "applied": done.ops.len() }))
				});
				told(core);
				done
			}
			// the page says where the person is and what it shows: a web Core has no one to tell
			"window_focus" | "window_report" => Ok(json!({})),
			"file_meta" | "file_read" | "file_history" => {
				pinned(input.opt_s("path"))?;
				own(if tool == "file_meta" { "file_meta" } else if tool == "file_read" { "file_read" } else { "file_history" }, json!({ "path": path })).await
			}
			"file_restore" => {
				pinned(input.opt_s("path"))?;
				if !may_change {
					return Err(ZError::no_capability(LOOK_ONLY));
				}
				let done = own("file_restore", json!({ "path": path, "version": input["version"] })).await;
				told(core);
				done
			}
			// a file of one's home has no share to speak of: nobody to list, nothing to end
			"share_list" if at_home => Ok(json!({ "shares": [], "relay": Value::Null, "connected": true })),
			"share_create" | "share_remove" if at_home => Err(ZError::no_capability("A file is shared from your ZimmoOS, in its share sheet")),
			// the share itself, as the share sheet asks of a person's own Core
			"share_list" => core.with(|inner| {
				let mut view = inner.relay_view(&reach.share, &reach.guest.account);
				let here: Vec<Value> = view.list("here").iter().map(|h| json!({ "who": { "account": h["account"], "name": h["name"], "actor": h["actor"] }, "state": h["state"] })).collect();
				view["here"] = json!(here);
				view["with"] = view["members"].take();
				view["path"] = json!(path);
				view["invites"] = json!({});
				view["link"] = Value::Null;
				view["relay"] = json!("");
				view["synced"] = json!(true);
				view["ended"] = json!(false);
				Ok(json!({ "shares": [view], "relay": { "url": "", "account": reach.guest.account, "name": reach.account["name"] }, "connected": true }))
			}),
			"share_create" => {
				pinned(input.opt_s("path"))?;
				let Some(note) = input.get("note").filter(|n| n.is_object()) else { return Err(ZError::no_capability("Only the owner of a share invites people or changes what they may do")) };
				let body = json!({ "share": reach.guest.share, "add": note.get("add").cloned().or_else(|| note.opt_s("text").map(|_| note.clone())), "resolve": note.get("resolve"), "remove": note.get("remove") });
				core.with(|inner| inner.relay_note(&reach.account, &body))
			}
			"share_remove" => {
				pinned(input.opt_s("path"))?;
				core.with(|inner| {
					let out = inner.relay_remove(&reach.account, &reach.guest.share)?;
					inner.guest_sweep();
					Ok(out)
				})
			}
			_ => Err(ZError::no_capability("From a link, a page works in the shared file only")),
		}
	}
	.await;
	match done {
		Ok(result) => json!({ "ok": true, "result": result }),
		Err(err) => json!({ "ok": false, "error": err.to_value() }),
	}
}

/// Is a page on a file of an account's home still good: the file still the account's to open,
/// the browser still signed in? Only a cloud has homes.
#[cfg(feature = "cloud")]
fn home_still(inner: &Inner, account: &str, id: &str, signed: &str) -> bool {
	inner.home_place(account, id).is_ok() && inner.cloud.sessions.get(signed).is_some()
}

#[cfg(not(feature = "cloud"))]
fn home_still(_: &Inner, _: &str, _: &str, _: &str) -> bool {
	false
}
