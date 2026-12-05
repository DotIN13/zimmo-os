//! The web Core's part in private shares (spec §8.2 "Privacy", milestone M9): it keeps what it
//! cannot read, and passes it on.
//!
//! An open share's document lives on the web Core, which merges and checks every update. A
//! private share has no document here: only a **log of sealed updates**, in the order they came,
//! each with who pushed it. Merging and the schema's checks are done by the members' own Cores
//! (sealed.rs says who can open and who can make an update). What is left to the web Core:
//!
//! - **who is in the share and in what role**, as for any share: it sends the log only to
//!   members, and takes updates only from Editors and the Owner (a member's own Core checks the
//!   update's signature too: a web Core that lets a Viewer push cannot make the others believe it);
//! - **the envelopes**: each member's keys for the current epoch, sealed by the Owner. It keeps
//!   and hands out what it is given;
//! - **the log's length**: a member's Core sends a whole sealed copy now and then (a snapshot), and
//!   what came before it is dropped.

use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::relay::rank;
use crate::util::{now, Rec};
use serde_json::{json, Value};

/// The largest sealed update or copy the web Core keeps (base64 characters).
const LARGEST: usize = 48_000_000;

fn key_of(share: &str, seq: u64, kind: &str) -> String {
	// a copy sorts before the update that has its number: it holds that update
	format!("{share}/{seq:012}/{}", if kind == "snapshot" { "a" } else { "b" })
}

fn sealed_ok(args: &Value) -> ZResult<()> {
	let (blob, sig) = (args.s("blob"), args.s("sig"));
	if blob.is_empty() || blob.len() > LARGEST || sig.is_empty() || sig.len() > 200 {
		return Err(ZError::invalid("A sealed update comes with its signature, and is at most 36 MB"));
	}
	Ok(())
}

impl Inner {
	pub(crate) fn blind_is(&self, share: &str) -> bool {
		self.relay.shares.get(share).is_some_and(|s| s.b("private"))
	}

	/// A new private share: its first sealed copy, its sealed name, and the Owner's public keys.
	pub(crate) fn blind_share(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let keys = args.get("key").filter(|k| k.opt_s("sign").is_some() && k.opt_s("box").is_some()).ok_or_else(|| ZError::invalid("A private share comes with its owner's public keys"))?;
		if args.s("meta").is_empty() || args.s("meta").len() > 8000 {
			return Err(ZError::invalid("A private share comes with its sealed name"));
		}
		if args.get("link").is_some_and(|l| !l.is_null()) {
			return Err(ZError::invalid("A private share is opened in ZimmoOS; it has no link for browsers"));
		}
		sealed_ok(&args["snapshot"])?;
		// the owner's Core names the share: its first copy is sealed for that name before it is sent
		let share = args.s("id").to_string();
		let well_formed = share.len() == 15 && share.starts_with("sh_") && share[3..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
		if !well_formed || self.relay.shares.get(&share).is_some() {
			return Err(ZError::invalid("A private share comes with a new name of its own"));
		}
		let me = account.s("id");
		let mut record = json!({
			"id": share, "private": true, "epoch": 1, "meta": args["meta"], "name": "", "app": "", "path": "", "owner": me,
			"members": { me: { "role": "owner", "key": keys } }, "invites": {}, "envelopes": {}, "notes": [], "seq": 0, "copy": 0, "created": now(),
		});
		let invites = self.relay_invites(&mut record, args)?;
		self.relay.shares.put(&mut self.db, &share, record);
		self.blind_append(&share, 1, "snapshot", me, &args["snapshot"], None);
		Ok(json!({ "id": share, "invites": invites, "link": Value::Null }))
	}

	fn blind_append(&mut self, share: &str, epoch: u64, kind: &str, author: &str, sealed: &Value, actor: Option<&Value>) -> u64 {
		let record = self.relay.shares.get_mut(share).expect("a share that was just read");
		let seq = record.i("seq") as u64 + 1;
		record["seq"] = json!(seq);
		if kind == "snapshot" {
			record["copy"] = json!(seq);
		}
		self.relay.shares.save(&mut self.db, share);
		self.relay.blobs.put(&mut self.db, &key_of(share, seq, kind), json!({ "share": share, "seq": seq, "epoch": epoch, "kind": kind, "author": author, "blob": sealed["blob"], "sig": sealed["sig"], "actor": actor.cloned().unwrap_or(Value::Null), "at": now() }));
		seq
	}

	/// What the log holds after `after`, in order, each with its author's name.
	pub(crate) fn blind_entries(&self, share: &str, after: u64) -> Vec<Value> {
		let prefix = format!("{share}/");
		let mut entries: Vec<(String, Value)> = self.relay.blobs.rows.iter().filter(|(k, e)| k.starts_with(&prefix) && e.i("seq") as u64 > after).map(|(k, e)| (k.clone(), e.clone())).collect();
		entries.sort_by(|a, b| a.0.cmp(&b.0));
		entries
			.into_iter()
			.map(|(_, mut e)| {
				let name = self.relay.accounts.get(e.s("author")).map(|a| a["name"].clone()).unwrap_or(Value::Null);
				e["author"] = json!({ "account": e["author"], "name": name });
				e
			})
			.collect()
	}

	/// A member opens a private share (on its line, or by the door): the log after what it has seen.
	pub(crate) fn blind_open(&self, account: &Value, share_id: &str, after: u64) -> ZResult<Value> {
		let share = self.relay.shares.get(share_id).filter(|s| s.b("private")).ok_or_else(|| ZError::not_found("There is no such share"))?;
		let role = self.relay_role_of(share, account.s("id")).ok_or_else(|| ZError::not_found("There is no such share"))?;
		let here: Vec<Value> = self.relay.here.get(share_id).into_iter().flat_map(|lines| lines.values()).map(|h| json!({ "who": { "account": h["account"], "name": h["name"], "actor": h["actor"] }, "state": h["state"], "at": h["at"] })).collect();
		Ok(json!({ "share": share_id, "private": true, "epoch": share["epoch"], "seq": share["seq"], "entries": self.blind_entries(share_id, after), "role": role, "notes": share.get("notes").cloned().unwrap_or(json!([])), "here": here }))
	}

	/// A sealed update from an Editor or the Owner (and, made by an agent, only when that agent may
	/// edit): kept as it came, and passed on. It must be of the share's current epoch: after the
	/// keys changed, what was sealed with the old ones is sent again under the new.
	pub(crate) fn blind_push(&mut self, account: &Value, line: &str, args: &Value) -> ZResult<Value> {
		let share_id = args.s("share").to_string();
		let share = self.relay.shares.get(&share_id).filter(|s| s.b("private")).cloned().ok_or_else(|| ZError::not_found("There is no such share"))?;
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
		sealed_ok(args)?;
		let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0);
		if epoch != share.i("epoch") as u64 {
			return Err(ZError::new("stale_rev", "This share's keys changed; the update is sealed again with the new ones").with("epoch", share["epoch"].clone()));
		}
		let seq = self.blind_append(&share_id, epoch, "update", me, args, args.get("actor").filter(|a| a.is_object()));
		self.emit("relay.blob", json!({ "share": share_id, "seq": seq, "line": line }));
		let copy = share.i("copy") as u64;
		Ok(json!({ "seq": seq, "since": seq.saturating_sub(copy) }))
	}

	/// A whole sealed copy of the document as one member's Core has it, holding everything up to
	/// `upto`: what came before it is dropped. The member's Core has taken in the log up to there.
	pub(crate) fn blind_snapshot(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let share_id = args.s("share").to_string();
		let share = self.relay.shares.get(&share_id).filter(|s| s.b("private")).cloned().ok_or_else(|| ZError::not_found("There is no such share"))?;
		let me = account.s("id");
		if self.relay_role_of(&share, me).as_deref().map(rank).unwrap_or(0) < 3 {
			return Err(ZError::no_capability("An Editor's or the Owner's Core keeps a private share's log short"));
		}
		sealed_ok(args)?;
		let (epoch, upto) = (args.get("epoch").and_then(Value::as_u64).unwrap_or(0), args.get("upto").and_then(Value::as_u64).unwrap_or(0));
		if epoch != share.i("epoch") as u64 {
			return Err(ZError::new("stale_rev", "This share's keys changed; the copy is sealed again with the new ones").with("epoch", share["epoch"].clone()));
		}
		if upto == 0 || upto > share.i("seq") as u64 || upto < share.i("copy") as u64 {
			return Err(ZError::invalid("A copy holds the log up to an update the web Core has"));
		}
		let prefix = format!("{share_id}/");
		let old: Vec<String> = self.relay.blobs.rows.iter().filter(|(k, e)| k.starts_with(&prefix) && e.i("seq") as u64 <= upto).map(|(k, _)| k.clone()).collect();
		for key in old {
			self.relay.blobs.remove(&self.db, &key);
		}
		self.relay.blobs.put(&mut self.db, &key_of(&share_id, upto, "snapshot"), json!({ "share": share_id, "seq": upto, "epoch": epoch, "kind": "snapshot", "author": me, "blob": args["blob"], "sig": args["sig"], "actor": Value::Null, "at": now() }));
		let record = self.relay.shares.get_mut(&share_id).expect("just read");
		record["copy"] = json!(upto);
		self.relay.shares.save(&mut self.db, &share_id);
		Ok(json!({ "copy": upto }))
	}

	/// The Owner hands in envelopes: each a member's keys for an epoch. An epoch one past the
	/// current starts it: the old envelopes go, the share's sealed name comes sealed anew, and
	/// updates of the old epoch are no longer taken.
	pub(crate) fn blind_envelopes(&mut self, account: &Value, args: &Value) -> ZResult<Value> {
		let share_id = args.s("share").to_string();
		let share = self.relay.shares.get(&share_id).filter(|s| s.b("private")).cloned().ok_or_else(|| ZError::not_found("There is no such share"))?;
		if share.s("owner") != account.s("id") {
			return Err(ZError::no_capability("Only the owner hands out a private share's keys"));
		}
		let (epoch, current) = (args.get("epoch").and_then(Value::as_u64).unwrap_or(0), share.i("epoch") as u64);
		if epoch != current && epoch != current + 1 {
			return Err(ZError::invalid("Envelopes are for the share's current epoch, or start the next"));
		}
		let record = self.relay.shares.get_mut(&share_id).expect("just read");
		if epoch == current + 1 {
			if args.s("meta").is_empty() || args.s("meta").len() > 8000 {
				return Err(ZError::invalid("A new epoch comes with the share's name sealed anew"));
			}
			record["epoch"] = json!(epoch);
			record["meta"] = args["meta"].clone();
			record["envelopes"] = json!({});
		}
		for (member, envelope) in args.obj("envelopes").into_iter().flatten() {
			if record["members"].get(member).is_none() || envelope.s("sealed").len() > 4000 || envelope.get("epoch").and_then(Value::as_u64) != Some(epoch) {
				continue;
			}
			record["envelopes"][member] = json!({ "epoch": epoch, "sealed": envelope["sealed"], "sig": envelope["sig"], "write": envelope.b("write") });
		}
		let seq = record["seq"].clone();
		self.relay.shares.save(&mut self.db, &share_id);
		self.emit("relay.share", json!({ "share": share_id, "what": "keys" }));
		Ok(json!({ "epoch": epoch, "seq": seq }))
	}

	/// A private share ended: its log goes.
	pub(crate) fn blind_forget(&mut self, share: &str) {
		let prefix = format!("{share}/");
		let all: Vec<String> = self.relay.blobs.rows.iter().filter(|(k, _)| k.starts_with(&prefix)).map(|(k, _)| k.clone()).collect();
		for key in all {
			self.relay.blobs.remove(&self.db, &key);
		}
	}
}
