//! The web Core (spec §8.2): this same program as a relay. It holds each shared document, passes
//! updates between the Cores that share it, checks every update against the sender's role and the
//! app's schema before it is passed on, and keeps the notes people leave and who is there.
//!
//! A shared document is a file of the relay's own (`~/Shares/<share>/<name>` of the relay's
//! service account), so it is merged, checked and logged by the same code as any file: a pushed
//! update goes through `commit_update`. Merging is the document's own, the same on every Core.
//!
//! The doors, all under `/relay/`, each with `authorization: Bearer <token>` but `join`:
//!
//!   POST /relay/join    { name }                         → { account, token }
//!   POST /relay/share   { name, app, snapshot, invite?: [role…], link?: role }
//!                                                        → { id, invites: [{ code, role }], link? }
//!   POST /relay/accept  { code }                         → the share, as `shares` lists it
//!   GET  /relay/shares                                   → { shares: [{ id, name, app, role, owner, members, notes, here }] }
//!   POST /relay/role    { share, account, role | null, agent? }   the owner sets a role (null: takes
//!                                                        the member out); with `agent`, that one
//!                                                        agent of the member: a role, or "muted"
//!   POST /relay/invite  { share, role, link? }           → { code, role }   one more invitation, or a link
//!   POST /relay/remove  { share }                        the owner ends the share; a member leaves it
//!
//! and one line, `/relay/live?token=…`, a WebSocket speaking the sync protocol (`live.rs`):
//!
//!   { id, open: { share, have? } }              → { id, ok, result: { update, have, role, name, app, rules } },
//!                                                 then { doc: { share, update, have, from, actor } } whenever it changes
//!   { id, push: { share, update, actor? } }     → { id, ok, result: { have } }       an Editor's or the Owner's
//!   { id, note: { share, add | resolve | remove } }   → { id, ok }, then { notes: { share, list } } to everyone there
//!   { presence: { share, state } }              → { presence: { share, who, state } } to the others there
//!
//! `update` and `have` are base64 of the document's own bytes. `actor` says which of the sender's
//! agents made the change, when one did: an agent works within its person's role unless the
//! owner gave it a lower one or muted it (spec §8.1, U8).

use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::db::Table;
use crate::error::{ZError, ZResult};
use crate::http::Server;
use crate::util::{id, now, random_bytes, set, Rec};
use axum::extract::ws::{Message, WebSocket};
use base64::Engine;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::mpsc;

/// The roles, lowest first. Each can do what those before it can.
pub const ROLES: [&str; 4] = ["viewer", "commenter", "editor", "owner"];
pub fn rank(role: &str) -> usize {
	ROLES.iter().position(|r| *r == role).map_or(0, |at| at + 1)
}

pub struct Relay {
	pub accounts: Table,
	pub shares: Table,
	/// share id → who is there now: line id → { account, name, actor?, state, at }.
	pub here: HashMap<String, HashMap<String, Value>>,
	/// The pages open in browsers on a share's link (guest.rs): session secret → its window.
	pub guests: HashMap<String, crate::guest::Guest>,
	/// A private share's log of sealed updates (blind.rs): `<share>/<number>/<a copy or an update>`.
	pub blobs: Table,
}

impl Relay {
	pub fn load(db: &crate::db::Db) -> ZResult<Relay> {
		Ok(Relay { accounts: Table::load(db, "relay_account")?, shares: Table::load(db, "relay_share")?, here: HashMap::new(), guests: HashMap::new(), blobs: Table::load(db, "relay_blob")? })
	}
}

fn b64(bytes: &[u8]) -> String {
	base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn unb64(text: &str) -> ZResult<Vec<u8>> {
	base64::engine::general_purpose::STANDARD.decode(text.trim()).map_err(|_| ZError::invalid("That is not base64"))
}
fn digest(token: &str) -> String {
	hex::encode(Sha256::digest(token.as_bytes()))
}
/// A short code a person can read out: no letters that look like digits.
fn code() -> String {
	const LETTERS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	random_bytes(10).iter().map(|b| LETTERS[(*b as usize) % LETTERS.len()] as char).collect()
}
fn clean_name(name: &str) -> ZResult<String> {
	let name = name.trim();
	if name.is_empty() || name.chars().count() > 120 || name.starts_with('.') || name.chars().any(|c| c == '/' || c == '\\' || c.is_control()) {
		return Err(ZError::invalid("A name is 1 to 120 characters, with no slash"));
	}
	Ok(name.to_string())
}

impl Inner {
	/// Is this Core run as a web Core? Then it has its service account, whose files the shares are.
	pub fn relay_on(&self) -> bool {
		std::env::var("ZIMMO_RELAY").is_ok_and(|v| v == "1") && self.sessions.person().is_some()
	}

	/// The account a token belongs to.
	pub fn relay_account(&mut self, token: &str) -> Option<Value> {
		if token.len() < 20 {
			return None;
		}
		let hash = digest(token);
		let found = self.relay.accounts.values().find(|a| a.s("hash") == hash).cloned()?;
		// when an account's install was last seen, for its account page: noted at most once a minute
		if found.opt_s("user").is_some() && now() - found.i("seen") > 60_000 {
			let id = found.s("id").to_string();
			if let Some(record) = self.relay.accounts.get_mut(&id) {
				record["seen"] = json!(now());
			}
			self.relay.accounts.save(&mut self.db, &id);
		}
		Some(found)
	}

	pub fn relay_join(&mut self, name: &str) -> ZResult<Value> {
		let name = clean_name(name)?;
		let (account, token) = (id("acct_", 6), hex::encode(random_bytes(24)));
		self.relay.accounts.put(&mut self.db, &account, json!({ "id": account, "name": name, "hash": digest(&token), "created": now() }));
		Ok(json!({ "account": account, "token": token, "name": name }))
	}

	/// The invitations a new share starts with: one for each role asked for.
	pub(crate) fn relay_invites(&self, record: &mut Value, args: &Value) -> ZResult<Vec<Value>> {
		let mut invites = vec![];
		for role in args.strings("invite") {
			if rank(&role) == 0 || rank(&role) > 3 {
				return Err(ZError::invalid("An invitation is for a viewer, a commenter or an editor"));
			}
			let c = code();
			record["invites"][&c] = json!({ "role": role, "made": now() });
			invites.push(json!({ "code": c, "role": role }));
		}
		Ok(invites)
	}

	pub(crate) fn relay_share_need(&self, share: &str) -> ZResult<&Value> {
		self.relay.shares.get(share).ok_or_else(|| ZError::not_found("There is no such share"))
	}

	/// The bytes a share's file names in its state, when it is a picture or a PDF: such a file's
	/// document says which bytes it is, and the bytes themselves travel beside it (the door
	/// /relay/blob). Their name among the blobs, or None for a file that is all in its document.
	pub(crate) fn relay_blob_of(&mut self, share: &str) -> Option<String> {
		let path = self.relay.shares.get(share)?.s("path").to_string();
		let id = self.store.open(&self.db, &mut self.apps, &path, None).ok()?;
		let doc = self.store.doc(&id);
		if doc.codec != "blob" && doc.codec != "pdf" {
			return None;
		}
		doc.state().opt_s("blob").map(str::to_string)
	}

	/// The role an account has in a share, or None when it is not in it.
	pub fn relay_role_of(&self, share: &Value, account: &str) -> Option<String> {
		share["members"].get(account).and_then(|m| m.opt_s("role")).map(str::to_string)
	}

	/// What an agent of a member may do: its person's role, unless the owner lowered it or muted it.
	pub(crate) fn relay_agent_role(&self, share: &Value, account: &str, agent: &str) -> Option<String> {
		let own = self.relay_role_of(share, account)?;
		match share["members"][account]["agents"].opt_s(agent) {
			Some("muted") => None,
			Some(lower) if rank(lower) < rank(&own) => Some(lower.to_string()),
			_ => Some(own),
		}
	}

	/// A share as its members see it.
	pub fn relay_view(&self, share: &Value, account: &str) -> Value {
		let name_of = |a: &str| self.relay.accounts.get(a).map(|x| x.s("name").to_string()).unwrap_or_default();
		let members: Vec<Value> = share["members"].as_object().into_iter().flatten().map(|(a, m)| json!({ "account": a, "name": name_of(a), "role": m["role"], "agents": m.get("agents").cloned().unwrap_or(json!({})) })).collect();
		let here: Vec<Value> = self.relay.here.get(share.s("id")).into_iter().flat_map(|lines| lines.values().cloned()).collect();
		let owner = rank(self.relay_role_of(share, account).as_deref().unwrap_or("")) == 4;
		let mut view = json!({
			"id": share["id"], "name": share["name"], "app": share["app"], "role": self.relay_role_of(share, account),
			"owner": { "account": share["owner"], "name": name_of(share.s("owner")) },
			"members": members, "notes": share.get("notes").cloned().unwrap_or(json!([])), "here": here, "created": share["created"],
		});
		// only the owner sees the invitations still open, and the link
		if owner {
			view["invites"] = share.get("invites").cloned().unwrap_or(json!({}));
			view["link"] = share.get("link").cloned().unwrap_or(Value::Null);
		}
		// a private share (blind.rs): its sealed name, the owner's public keys, this member's envelope;
		// and for the owner, each member's keys and proof, and whose envelope is made
		if share.b("private") {
			view["private"] = json!(true);
			view["epoch"] = share["epoch"].clone();
			view["meta"] = share["meta"].clone();
			view["ownerKey"] = share["members"][share.s("owner")]["key"].clone();
			view["envelope"] = share["envelopes"].get(account).cloned().unwrap_or(Value::Null);
			if owner {
				for m in view["members"].as_array_mut().into_iter().flatten() {
					let record = &share["members"][m.s("account")];
					let (key, proof, via) = (record["key"].clone(), record["proof"].clone(), record["via"].clone());
					let sealed = share["envelopes"].get(m.s("account")).map(|e| json!({ "epoch": e["epoch"], "write": e["write"] })).unwrap_or(Value::Null);
					m["key"] = key;
					m["proof"] = proof;
					m["via"] = via;
					m["sealed"] = sealed;
				}
			}
		}
		view
	}

	/// A new share: the document as its owner has it becomes a file of the relay's.
	pub fn relay_share(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		if args.b("private") {
			return self.blind_share(account, args);
		}
		let name = clean_name(args.s("name"))?;
		let app = args.opt_s("app").filter(|a| !a.is_empty()).ok_or_else(|| ZError::invalid("A share names the app its file opens in"))?;
		if self.apps.get(app).is_none() {
			return Err(ZError::not_found(format!("This web Core does not have the app \"{app}\", so it could not check changes to the file")));
		}
		let snapshot = unb64(args.s("snapshot"))?;
		let share = id("sh_", 6);
		let service = self.core_actor();
		let path = format!("{}/Shares/{share}/{name}", self.home());
		self.store.create_from(&self.db, &mut self.apps, &path, app, &snapshot, &service.id)?;
		let mut record = json!({ "id": share, "name": name, "app": app, "path": path, "owner": account["id"], "members": { account.s("id"): { "role": "owner" } }, "invites": {}, "notes": [], "created": now() });
		let invites = self.relay_invites(&mut record, args)?;
		if let Some(role) = args.opt_s("link") {
			if rank(role) == 0 || rank(role) > 3 {
				return Err(ZError::invalid("A link is for viewers, commenters or editors"));
			}
			record["link"] = json!({ "code": code(), "role": role });
		}
		self.relay.shares.put(&mut self.db, &share, record.clone());
		Ok(json!({ "id": share, "invites": invites, "link": record.get("link") }))
	}

	/// One more invitation to a share, or its link (made once, then the same one).
	pub fn relay_invite(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let share_id = args.s("share").to_string();
		let share = self.relay_share_need(&share_id)?.clone();
		if share.s("owner") != account.s("id") {
			return Err(ZError::no_capability("Only the owner invites people to a share"));
		}
		let role = args.s("role");
		if rank(role) == 0 || rank(role) > 3 {
			return Err(ZError::invalid("An invitation is for a viewer, a commenter or an editor"));
		}
		if args.b("link") && share.b("private") {
			return Err(ZError::invalid("A private share is opened in ZimmoOS; it has no link for browsers"));
		}
		let record = self.relay.shares.get_mut(&share_id).expect("just read");
		let made = if args.b("link") {
			let c = record["link"].opt_s("code").map(str::to_string).unwrap_or_else(code);
			record["link"] = json!({ "code": c, "role": role });
			json!({ "code": c, "role": role, "link": true })
		} else {
			let c = code();
			record["invites"][&c] = json!({ "role": role, "made": now() });
			json!({ "code": c, "role": role })
		};
		self.relay.shares.save(&mut self.db, &share_id);
		self.relay_tell(&share_id, "invites");
		Ok(made)
	}

	/// Takes up an invitation (once) or a link (as often as it is used): the account is in the share.
	pub fn relay_accept(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let code = args.s("code").trim().to_uppercase();
		let me = account.s("id").to_string();
		let found = self.relay.shares.values().find_map(|s| {
			if let Some(invite) = s["invites"].get(&code) {
				return Some((s.s("id").to_string(), invite.s("role").to_string(), true));
			}
			(s["link"].opt_s("code") == Some(code.as_str())).then(|| (s.s("id").to_string(), s["link"].s("role").to_string(), false))
		});
		let Some((share_id, role, once)) = found else { return Err(ZError::not_found("That invitation is not known here, or was already used")) };
		let record = self.relay.shares.get_mut(&share_id).expect("just found");
		// a private share is taken up with the member's public keys and the proof that they were
		// handed the invitation: the owner's Core checks it before it seals them any key (sealed.rs)
		let keys = args.get("key").filter(|k| k.opt_s("sign").is_some_and(|s| s.len() < 100) && k.opt_s("box").is_some_and(|b| b.len() < 100));
		if record.b("private") && (keys.is_none() || args.s("proof").is_empty() || args.s("proof").len() > 100) {
			return Err(ZError::invalid("A private share is taken up in ZimmoOS, with the whole invitation as it was handed on"));
		}
		// someone already in keeps the higher of the two roles
		let had = record["members"].get(&me).and_then(|m| m.opt_s("role")).map(rank).unwrap_or(0);
		if rank(&role) > had {
			record["members"][&me]["role"] = json!(role);
			if let Some(keys) = keys.filter(|_| record.b("private")) {
				record["members"][&me]["key"] = keys.clone();
				record["members"][&me]["proof"] = args["proof"].clone();
				record["members"][&me]["via"] = json!(code);
				if let Some(envelopes) = record["envelopes"].as_object_mut() {
					envelopes.shift_remove(&me);
				}
			}
		}
		if once {
			if let Some(invites) = record["invites"].as_object_mut() {
				invites.shift_remove(&code);
			}
		}
		self.relay.shares.save(&mut self.db, &share_id);
		self.relay_tell(&share_id, "members");
		let share = self.relay.shares.get(&share_id).expect("kept").clone();
		Ok(self.relay_view(&share, &me))
	}

	pub fn relay_shares(&self, account: &Value) -> Value {
		let me = account.s("id");
		json!({ "shares": self.relay.shares.values().filter(|s| s["members"].get(me).is_some()).map(|s| self.relay_view(s, me)).collect::<Vec<_>>() })
	}

	/// The owner sets a member's role, takes a member out, or sets what one agent of a member may do.
	pub fn relay_role(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let share_id = args.s("share").to_string();
		let share = self.relay_share_need(&share_id)?.clone();
		if share.s("owner") != account.s("id") {
			return Err(ZError::no_capability("Only the owner changes who may do what in a share"));
		}
		let who = args.s("account").to_string();
		if share["members"].get(&who).is_none() {
			return Err(ZError::not_found("That account is not in the share"));
		}
		let record = self.relay.shares.get_mut(&share_id).expect("just read");
		if let Some(agent) = args.opt_s("agent") {
			match args.opt_s("role") {
				Some(role) if role == "muted" || (rank(role) >= 1 && rank(role) <= 3) => record["members"][&who]["agents"][agent] = json!(role),
				Some(_) => return Err(ZError::invalid("An agent is a viewer, a commenter, an editor, or muted")),
				None => {
					if let Some(agents) = record["members"][&who]["agents"].as_object_mut() {
						agents.shift_remove(agent);
					}
				}
			}
		} else if who == share.s("owner") {
			return Err(ZError::invalid("The owner stays the owner"));
		} else {
			match args.opt_s("role") {
				Some(role) if rank(role) >= 1 && rank(role) <= 3 => record["members"][&who]["role"] = json!(role),
				Some(_) => return Err(ZError::invalid("A member is a viewer, a commenter or an editor")),
				None => {
					if let Some(members) = record["members"].as_object_mut() {
						members.shift_remove(&who);
					}
					if let Some(envelopes) = record["envelopes"].as_object_mut() {
						envelopes.shift_remove(&who);
					}
				}
			}
		}
		self.relay.shares.save(&mut self.db, &share_id);
		self.relay_tell(&share_id, "members");
		Ok(json!({ "ok": true }))
	}

	/// The owner ends a share (its file leaves the relay); a member leaves it.
	pub fn relay_remove(&mut self, account: &Value, share_id: &str) -> ZResult<Value> {
		let share = self.relay_share_need(share_id)?.clone();
		let me = account.s("id");
		if share.s("owner") == me {
			self.relay_tell(share_id, "ended");
			if share.b("private") {
				self.blind_forget(share_id);
			} else {
				let _ = self.store.remove(share.s("path"));
			}
			self.relay.shares.remove(&self.db, share_id);
			self.relay.here.remove(share_id);
			return Ok(json!({ "ok": true, "ended": true }));
		}
		if share["members"].get(me).is_none() {
			return Err(ZError::not_found("There is no such share"));
		}
		if let Some(record) = self.relay.shares.get_mut(share_id) {
			if let Some(members) = record["members"].as_object_mut() {
				members.shift_remove(me);
			}
			if let Some(envelopes) = record["envelopes"].as_object_mut() {
				envelopes.shift_remove(me);
			}
		}
		self.relay.shares.save(&mut self.db, share_id);
		self.relay_tell(share_id, "members");
		Ok(json!({ "ok": true }))
	}

	/// Something about a share changed that is not its document: everyone on its lines hears.
	fn relay_tell(&mut self, share: &str, what: &str) {
		self.emit("relay.share", json!({ "share": share, "what": what }));
		// (the pages of a member taken out are told first, then their windows go: guest_sweep, on the next call)
	}

	/// A member opens a share on its line: what its replica is missing.
	pub(crate) fn relay_open(&mut self, account: &Value, share_id: &str, have: Option<&[u8]>) -> ZResult<(String, Value)> {
		let share = self.relay_share_need(share_id)?.clone();
		let role = self.relay_role_of(&share, account.s("id")).ok_or_else(|| ZError::not_found("There is no such share"))?;
		let path = share.s("path").to_string();
		let (file_id, _rev, update, now_have) = self.store.sync_pull(&self.db, &mut self.apps, &path, have)?;
		let rules = self.store.rules_of(&mut self.apps, &file_id);
		// who is there already: the line hears of those who come after as they come
		let here: Vec<Value> = self.relay.here.get(share_id).into_iter().flat_map(|lines| lines.values()).map(|h| json!({ "who": { "account": h["account"], "name": h["name"], "actor": h["actor"] }, "state": h["state"], "at": h["at"] })).collect();
		let mut answer = json!({ "share": share_id, "update": b64(&update), "have": b64(&now_have), "role": role, "name": share["name"], "app": share["app"], "rules": rules, "notes": share.get("notes").cloned().unwrap_or(json!([])), "here": here });
		answer["blob"] = json!(self.relay_blob_of(share_id));
		Ok((file_id, answer))
	}

	/// A member's update: taken only from an Editor or the Owner (and, made by an agent, only when
	/// that agent may edit), merged by the document and checked against the app's schema.
	fn relay_push(&mut self, account: &Value, line: &str, args: &Value) -> ZResult<Value> {
		let share = self.relay_share_need(args.s("share"))?.clone();
		let me = account.s("id");
		let agent = args["actor"].opt_s("id").filter(|_| args["actor"].opt_s("kind") == Some("agent"));
		let role = match agent {
			Some(agent) => self.relay_agent_role(&share, me, agent),
			None => self.relay_role_of(&share, me),
		};
		match role.as_deref().map(rank) {
			None if agent.is_some() && share["members"].get(me).is_some() => return Err(ZError::no_capability("The owner muted this agent in the share")),
			None => return Err(ZError::not_found("There is no such share")),
			Some(r) if r < 3 => return Err(ZError::no_capability(format!("A {} may not change this file", role.as_deref().unwrap_or("viewer")))),
			_ => {}
		}
		let update = unb64(args.s("update"))?;
		let actor = Actor { id: me.to_string(), kind: "person".into(), name: account.s("name").to_string(), ..Default::default() };
		let done = self.commit_update(share.s("path"), &update, &actor, None, Some(line))?;
		let have = self.store.known(&done.id).map(|d| d.doc.have()).unwrap_or_default();
		Ok(json!({ "have": b64(&have) }))
	}

	/// A note on a shared file: an annotation anchored to a place in its state, kept beside the
	/// document and never part of it (spec §8.1). Commenters and above leave notes; whoever left
	/// one, or the owner, resolves or removes it.
	pub(crate) fn relay_note(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let share_id = args.s("share").to_string();
		let share = self.relay_share_need(&share_id)?.clone();
		let me = account.s("id");
		let role = self.relay_role_of(&share, me).ok_or_else(|| ZError::not_found("There is no such share"))?;
		if rank(&role) < 2 {
			return Err(ZError::no_capability("A viewer may not leave notes"));
		}
		let record = self.relay.shares.get_mut(&share_id).expect("just read");
		if !record["notes"].is_array() {
			record["notes"] = json!([]);
		}
		let notes = record["notes"].as_array_mut().expect("a list");
		if let Some(add) = args.get("add").filter(|a| a.is_object()) {
			// in a private share a note comes sealed, its words and its place both (sealed.rs)
			if let Some(sealed) = add.opt_s("sealed").filter(|_| share.b("private")) {
				if sealed.is_empty() || sealed.len() > 12_000 || notes.len() >= 500 {
					return Err(ZError::invalid("A note is 1 to 2000 characters at a path of the file's state"));
				}
				notes.push(json!({ "id": id("note_", 4), "path": "", "text": "", "sealed": sealed, "epoch": add["epoch"], "by": { "account": me, "name": account["name"] }, "at": now() }));
				self.relay.shares.save(&mut self.db, &share_id);
				self.relay_tell(&share_id, "notes");
				return Ok(json!({ "ok": true }));
			}
			let text = add.s("text").trim().to_string();
			if share.b("private") || text.is_empty() || text.chars().count() > 2000 || !add.s("path").starts_with('/') && !add.s("path").is_empty() || notes.len() >= 500 {
				return Err(ZError::invalid("A note is 1 to 2000 characters at a path of the file's state"));
			}
			notes.push(json!({ "id": id("note_", 4), "path": add.s("path"), "text": text, "by": { "account": me, "name": account["name"] }, "at": now() }));
		} else if let Some(note) = args.opt_s("resolve").or(args.opt_s("remove")) {
			let Some(at) = notes.iter().position(|n| n.s("id") == note) else { return Err(ZError::not_found("There is no such note")) };
			if notes[at]["by"].s("account") != me && rank(&role) < 4 {
				return Err(ZError::no_capability("A note is resolved or removed by whoever left it, or by the owner"));
			}
			if args.opt_s("remove").is_some() {
				notes.remove(at);
			} else {
				set(&mut notes[at], "resolved", json!({ "by": me, "at": now() }));
			}
		} else {
			return Err(ZError::invalid("A note is added, resolved or removed"));
		}
		self.relay.shares.save(&mut self.db, &share_id);
		self.relay_tell(&share_id, "notes");
		Ok(json!({ "ok": true }))
	}
}

/// What one Core keeps open on its line to the relay.
#[derive(Default)]
struct Line {
	/// file id → (share id, what that Core's replica has).
	docs: HashMap<String, (String, Vec<u8>)>,
	/// The private shares this line has open: it is sent their sealed updates as they come.
	private: std::collections::HashSet<String>,
}

impl Line {
	fn has(&self, share: &str) -> bool {
		self.private.contains(share) || self.docs.values().any(|(s, _)| s == share)
	}
}

/// One member's line, from the moment the socket is open until it closes.
pub async fn run(server: Arc<Server>, account: Value, socket: WebSocket) {
	let core: Arc<Core> = server.core.clone();
	let (mut sink, mut stream) = socket.split();
	let (out, mut outbox) = mpsc::channel::<Value>(256);
	let line = Arc::new(parking_lot::Mutex::new(Line::default()));
	let line_id = id("rl_", 4);
	let me = account.s("id").to_string();

	let writer = tokio::spawn(async move {
		while let Some(message) = outbox.recv().await {
			if sink.send(Message::Text(message.to_string().into())).await.is_err() {
				break;
			}
		}
		let _ = sink.close().await;
	});

	// what happens to the shares this line has open, told as it happens
	let mut live = core.with(|inner| inner.events.listen());
	let telling = {
		let (core, out, line, line_id, me) = (core.clone(), out.clone(), line.clone(), line_id.clone(), me.clone());
		tokio::spawn(async move {
			loop {
				let event = match live.recv().await {
					Ok(event) => event,
					Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
						let _ = out.send(json!({ "lagged": true })).await;
						continue;
					}
					Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
				};
				match event.s("type") {
					"state.changed" => {
						let Some((share, have)) = event.opt_s("id").and_then(|id| line.lock().docs.get(id).cloned()) else { continue };
						let file_id = event.s("id").to_string();
						// A change this line pushed itself is not sent back to it now. What the line is known
						// to have is left as it was: the web Core's document may already hold someone else's
						// change made in the same moment, which this line has not been sent. Its own change
						// goes along with the next one of anyone's, which costs a few bytes and skips nothing.
						if event.opt_s("origin") == Some(line_id.as_str()) {
							continue;
						}
						let sent = core.with(|inner| {
							let (_, update, now_have) = inner.store.sync_since(&file_id, &have)?;
							let from = inner.relay.accounts.get(event.s("actor")).map(|a| json!({ "account": a["id"], "name": a["name"] }));
							Some((update, now_have, from))
						});
						if let Some((update, now_have, from)) = sent {
							line.lock().docs.insert(file_id, (share.clone(), now_have.clone()));
							// (with the name of the bytes the file now names, for a member to fetch before it takes the change)
							let blob = core.with(|inner| inner.relay_blob_of(&share));
							if out.send(json!({ "doc": { "share": share, "update": b64(&update), "have": b64(&now_have), "from": from, "blob": blob } })).await.is_err() {
								return;
							}
						}
					}
					// a sealed update someone pushed to a private share: passed on as it came
					"relay.blob" if event.opt_s("line") != Some(line_id.as_str()) => {
						let share = event.s("share");
						if !line.lock().private.contains(share) {
							continue;
						}
						let seq = event.i("seq") as u64;
						let Some(entry) = core.with(|inner| inner.blind_entries(share, seq - 1).into_iter().find(|e| e.i("seq") as u64 == seq && e.s("kind") == "update")) else { continue };
						if out.send(json!({ "blob": entry })).await.is_err() {
							return;
						}
					}
					"relay.share" => {
						let share = event.s("share").to_string();
						if !line.lock().has(&share) {
							continue;
						}
						let told = core.with(|inner| match inner.relay.shares.get(&share) {
							Some(record) if record["members"].get(&me).is_some() => json!({ "share": inner.relay_view(record, &me), "what": event["what"] }),
							// ended, or this member was taken out of it
							_ => json!({ "gone": share }),
						});
						if told.get("gone").is_some() {
							let mut line = line.lock();
							line.docs.retain(|_, (s, _)| *s != share);
							line.private.remove(&share);
						}
						if out.send(told).await.is_err() {
							return;
						}
					}
					"relay.presence" if event.opt_s("line") != Some(line_id.as_str()) => {
						let share = event.s("share");
						if line.lock().has(share) && out.send(json!({ "presence": { "share": share, "who": event["who"], "state": event["state"] } })).await.is_err() {
							return;
						}
					}
					_ => {}
				}
			}
		})
	};

	while let Some(Ok(frame)) = stream.next().await {
		let text = match frame {
			Message::Text(text) => text.to_string(),
			Message::Close(_) => break,
			_ => continue,
		};
		let Ok(message) = serde_json::from_str::<Value>(&text) else {
			let _ = out.send(json!({ "ok": false, "error": { "code": "invalid_state", "message": "That is not JSON" } })).await;
			continue;
		};
		// who is there: passed on, never answered
		if let Some(said) = message.get("presence") {
			core.with(|inner| {
				let share = said.s("share").to_string();
				if !inner.relay.shares.get(&share).is_some_and(|s| s["members"].get(&me).is_some()) {
					return;
				}
				let who = json!({ "account": me, "name": account["name"], "actor": said.get("actor") });
				let state = said.get("state").cloned().unwrap_or(Value::Null);
				let lines = inner.relay.here.entry(share.clone()).or_default();
				if state.is_null() {
					lines.remove(&line_id);
				} else {
					lines.insert(line_id.clone(), json!({ "account": me, "name": account["name"], "actor": said.get("actor"), "state": state, "at": now() }));
				}
				inner.emit("relay.presence", json!({ "share": share, "line": line_id, "who": who, "state": state }));
			});
			continue;
		}
		let id = message.get("id").cloned().unwrap_or(Value::Null);
		let done: ZResult<Value> = core.with(|inner| {
			if let Some(asked) = message.get("open").filter(|a| inner.blind_is(a.s("share"))) {
				let answer = inner.blind_open(&account, asked.s("share"), asked.get("after").and_then(Value::as_u64).unwrap_or(0))?;
				line.lock().private.insert(asked.s("share").to_string());
				return Ok(answer);
			}
			if let Some(asked) = message.get("push").filter(|a| inner.blind_is(a.s("share"))) {
				return inner.blind_push(&account, &line_id, asked);
			}
			if let Some(asked) = message.get("open") {
				let have = asked.opt_s("have").map(unb64).transpose()?;
				let (file_id, answer) = inner.relay_open(&account, asked.s("share"), have.as_deref())?;
				let now_have = inner.store.known(&file_id).map(|d| d.doc.have()).unwrap_or_default();
				line.lock().docs.insert(file_id, (asked.s("share").to_string(), now_have));
				return Ok(answer);
			}
			if let Some(asked) = message.get("push") {
				return inner.relay_push(&account, &line_id, asked);
			}
			if let Some(asked) = message.get("note") {
				return inner.relay_note(&account, asked);
			}
			if let Some(asked) = message.get("close") {
				let share = asked.s("share");
				let mut line = line.lock();
				line.docs.retain(|_, (s, _)| s != share);
				line.private.remove(share);
				return Ok(json!({}));
			}
			Err(ZError::invalid("The relay's line takes open, push, note, presence or close"))
		});
		let answer = match done {
			Ok(result) => json!({ "id": id, "ok": true, "result": result }),
			Err(err) => json!({ "id": id, "ok": false, "error": err.to_value() }),
		};
		if out.send(answer).await.is_err() {
			break;
		}
	}
	// the line is gone: so is whoever was there on it
	core.with(|inner| {
		let shares: Vec<String> = inner.relay.here.iter().filter(|(_, lines)| lines.contains_key(&line_id)).map(|(s, _)| s.clone()).collect();
		for share in shares {
			if let Some(lines) = inner.relay.here.get_mut(&share) {
				lines.remove(&line_id);
			}
			inner.emit("relay.presence", json!({ "share": share, "line": line_id, "who": { "account": me, "name": account["name"] }, "state": null }));
		}
	});
	telling.abort();
	drop(out);
	let _ = writer.await;
}
