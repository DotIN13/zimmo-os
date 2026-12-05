//! Notification Center: asks that wait for the person, tells that need nothing, and the standing
//! grants that keep asks few (spec §7).
//!
//! Only the Core sends asks of its own kinds (confirm, sign-in, reach, publish, first-contact), drawn
//! in trusted chrome; an agent may send a `question` with buttons, and anyone may send tells (S6).
//!
//! A notification is a JSON record, one row in the database, in the shape the doors return it.

use crate::can::{Actor, Resource};
use crate::core::Inner;
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::util::{clip, id, now, set, truthy, Rec};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub const CORE_ASKS: [&str; 5] = ["confirm", "sign-in", "reach", "publish", "first-contact"];
pub const TELLS: [&str; 4] = ["info", "progress", "done", "error"];
const MONTH: i64 = 30 * 86_400_000;

/// What happens when the person says yes to a Core ask.
pub type Run = Box<dyn FnOnce(&mut Inner) -> ZResult<Value> + Send>;
/// Told the answer to a notification, whatever it is.
pub type After = Box<dyn FnOnce(&mut Inner, &str) + Send>;

pub struct Notices {
	pub list: Table,
	pub grants: Vec<Value>,
	pub dnd: bool,
	runs: HashMap<String, Run>,
	after: HashMap<String, After>,
	/// actor id → when its last banner showed.
	banners: HashMap<String, i64>,
}

impl Notices {
	pub fn load(db: &Db) -> ZResult<Notices> {
		Ok(Notices {
			list: Table::load(db, "notice")?,
			grants: db.get("grants").and_then(|v| v.as_array().cloned()).unwrap_or_default(),
			dnd: db.get("dnd").is_some_and(|v| v == json!(true)),
			runs: HashMap::new(),
			after: HashMap::new(),
			banners: HashMap::new(),
		})
	}
}

/// What a Core ask on an agent's behalf is made from.
pub struct Confirm<'a> {
	pub title: String,
	pub body: String,
	pub allow: &'a str,
	pub task: Option<&'a str>,
	pub yes: &'a str,
	pub no: &'a str,
	pub kind: &'a str,
	pub run: Run,
}

impl Inner {
	/// Kept 30 days (spec §7).
	pub fn notices_list(&self) -> Vec<Value> {
		let cut = now() - MONTH;
		self.notices.list.values().filter(|n| n.i("created") > cut).cloned().collect()
	}

	pub fn notices_get(&self, id: &str) -> Option<&Value> {
		self.notices.list.get(id)
	}

	/// The standing grants still in force.
	pub fn notices_grants(&self) -> Vec<Value> {
		let at = now();
		self.notices.grants.iter().filter(|g| !truthy(g.get("until")) || g.i("until") > at).cloned().collect()
	}

	fn notices_save(&mut self, id: &str) {
		self.notices.list.save(&mut self.db, id);
	}

	fn notices_tell_shell(&mut self, id: &str, extra: Value) {
		let Some(n) = self.notices.list.get(id).cloned() else { return };
		let mut payload = json!({ "notification": n, "banner": false });
		if let Value::Object(fields) = extra {
			for (k, v) in fields {
				payload[k] = v;
			}
		}
		self.emit("shell.notification", payload);
	}

	/// Sends a notification from an actor. The kind decides who may send it; `about` names the agent
	/// a Core ask is on behalf of ("Scout wants to post"), so its answer reaches that agent.
	/// `spec`: `{ kind, title, body, link, actions, priority, task, data, expires, about, free }`.
	pub fn notices_send(&mut self, from: &Actor, spec: &Value) -> ZResult<Value> {
		let kind = spec.s("kind");
		let title = spec.s("title");
		if title.is_empty() {
			return Err(ZError::invalid("A notification needs a title"));
		}
		let is_core_ask = CORE_ASKS.contains(&kind);
		if is_core_ask {
			self.must(from, "notify.ask", &Resource::none())?;
		} else if kind == "question" {
			self.must(from, "notify.question", &Resource::none())?;
		} else if TELLS.contains(&kind) || kind.starts_with("x.") {
			self.must(from, "notify.tell", &Resource::none())?;
		} else {
			return Err(ZError::invalid(format!("Unknown notification kind \"{kind}\". Use question, info, progress, done or error")));
		}
		let actions = spec.list("actions");
		if kind == "question" && actions.is_empty() {
			return Err(ZError::invalid("A question needs actions: the buttons the person can press"));
		}
		// only Core asks may be urgent (spec §7, Calm)
		let mut priority = spec.opt_s("priority").unwrap_or("normal");
		if priority == "urgent" && !is_core_ask {
			priority = "normal";
		}
		let task = spec.opt_s("task");
		let body = spec.opt_s("body").filter(|b| !b.is_empty()).map(|b| clip(b, 600));
		let at = now();

		// progress updates in place
		if kind == "progress" {
			let prior = self.notices.list.values().rev().find(|n| n.s("kind") == "progress" && n.s("from") == from.id && n.opt_s("task") == task && !n.b("read")).map(|n| n.s("id").to_string());
			if let Some(prior) = prior {
				if let Some(n) = self.notices.list.get_mut(&prior) {
					set(n, "title", clip(title, 140));
					match &body {
						Some(body) => set(n, "body", body.clone()),
						None => crate::util::unset(n, "body"),
					}
					set(n, "updated", at);
				}
				self.notices_save(&prior);
				self.notices_tell_shell(&prior, json!({ "actor": from.id, "task": task }));
				return Ok(self.notices.list.get(&prior).cloned().expect("found above"));
			}
		}

		// calm: one banner a minute per agent, none under Do Not Disturb (Core asks excepted)
		let about = spec.opt_s("about");
		let who = about.unwrap_or(&from.id).to_string();
		// progress goes to the task feed, and does not spend the minute's banner
		let mut banner = priority != "quiet" && kind != "progress";
		// the end of a task the person asked for, or a question about it, is the answer they are
		// waiting for, not chatter: it always shows. `free` is the Core's own word about an agent
		// ("Zimmo took this"), which shows when it may but does not use up that agent's banner.
		let person = self.sessions.person().map(|p| p.s("id").to_string());
		let answer = ["done", "question", "error"].contains(&kind) && task.and_then(|t| self.tasks.get(t)).is_some_and(|t| t.opt_s("by") == person.as_deref());
		if !is_core_ask && (self.notices.dnd || (!answer && at - self.notices.banners.get(&who).copied().unwrap_or(0) < 60_000)) {
			banner = false;
		}
		if is_core_ask && self.notices.dnd && kind != "sign-in" {
			banner = false;
		}
		if banner && !spec.b("free") {
			self.notices.banners.insert(who, at);
		}

		let notice_id = id("n_", 6);
		let mut n = Map::new();
		n.insert("id".into(), json!(notice_id));
		n.insert("from".into(), json!(from.id));
		n.insert("about".into(), json!(about));
		n.insert("task".into(), json!(task));
		n.insert("kind".into(), json!(kind));
		n.insert("title".into(), json!(clip(title, 140)));
		if let Some(body) = body {
			n.insert("body".into(), json!(body));
		}
		if let Some(link) = spec.get("link").filter(|l| !l.is_null()) {
			n.insert("link".into(), link.clone());
		}
		// `detail` is a line under the button's word; `input` marks the one that takes the person's own words
		let buttons: Vec<Value> = actions
			.iter()
			.take(8)
			.map(|a| {
				let action_id = a.get("id").map(|v| v.as_str().map(str::to_string).unwrap_or(v.to_string())).unwrap_or_default();
				let mut b = Map::new();
				b.insert("id".into(), json!(action_id));
				b.insert("label".into(), json!(clip(a.opt_s("label").unwrap_or(&action_id), 60)));
				if let Some(style) = a.get("style").filter(|s| !s.is_null()) {
					b.insert("style".into(), style.clone());
				}
				if let Some(detail) = a.opt_s("detail").filter(|d| !d.is_empty()) {
					b.insert("detail".into(), json!(clip(detail, 200)));
				}
				if a.b("input") {
					b.insert("input".into(), json!(true));
				}
				Value::Object(b)
			})
			.collect();
		n.insert("actions".into(), json!(buttons));
		n.insert("priority".into(), json!(priority));
		n.insert("created".into(), json!(at));
		n.insert("read".into(), json!(false));
		if let Some(data) = spec.get("data").filter(|d| !d.is_null()) {
			n.insert("data".into(), data.clone());
		}
		if let Some(expires) = spec.get("expires").filter(|e| !e.is_null()) {
			n.insert("expires".into(), expires.clone());
		}
		let n = Value::Object(n);
		self.notices.list.put(&mut self.db, &notice_id, n.clone());
		while self.notices.list.rows.len() > 500 {
			let oldest = self.notices.list.rows.keys().next().cloned().expect("not empty");
			self.notices.list.remove(&self.db, &oldest);
		}
		self.emit("shell.notification", json!({ "actor": from.id, "task": task, "notification": n, "banner": banner }));
		self.chats_mirror(&n);
		Ok(n)
	}

	/// Lays fields over a notification.
	pub fn notices_update(&mut self, id: &str, patch: Value) {
		let Some(n) = self.notices.list.get_mut(id) else { return };
		if let Value::Object(fields) = patch {
			for (k, v) in fields {
				set(n, &k, v);
			}
		}
		self.notices_save(id);
		self.notices_tell_shell(id, json!({}));
	}

	pub fn notices_expire(&mut self, id: &str) {
		let Some(n) = self.notices.list.get_mut(id).filter(|n| !truthy(n.get("answer"))) else { return };
		set(n, "expired", true);
		self.notices_save(id);
		self.notices_tell_shell(id, json!({}));
		self.wake.notify_waiters();
	}

	/// Marks notifications read: the ones named, or all.
	pub fn notices_mark_read(&mut self, ids: Option<&[String]>) {
		let unread: Vec<String> = self.notices.list.values().filter(|n| !n.b("read") && ids.is_none_or(|ids| ids.iter().any(|i| i == n.s("id")))).map(|n| n.s("id").to_string()).collect();
		for id in unread {
			if let Some(n) = self.notices.list.get_mut(&id) {
				set(n, "read", true);
			}
			self.notices_save(&id);
		}
	}

	pub fn notices_clear(&mut self, id: &str) {
		self.notices.list.remove(&self.db, id);
		self.emit("shell.notification", json!({ "cleared": id }));
	}

	/// A Core ask on an agent's behalf: the call answers `needs_person` with this notification's id,
	/// and `run` happens when the person says yes (S2).
	pub fn notices_confirm(&mut self, actor: &Actor, ask: Confirm) -> ZResult<Value> {
		let core = self.core_actor();
		let n = self.notices_send(
			&core,
			&json!({
				"kind": ask.kind,
				"title": ask.title,
				"body": ask.body,
				"task": ask.task,
				"about": actor.id,
				"priority": "normal",
				"actions": [{ "id": "yes", "label": ask.yes, "style": "primary" }, { "id": "no", "label": ask.no }],
				"data": { "allow": ask.allow },
			}),
		)?;
		self.notices.runs.insert(n.s("id").to_string(), ask.run);
		Ok(n)
	}

	/// Asks to be told the answer to a notification, whatever it is.
	pub fn notices_after(&mut self, id: &str, then: After) {
		self.notices.after.insert(id.to_string(), then);
	}

	/// The person's answer. `with`: `{ grant, capabilities, days, remember, text, picked }`. `grant`
	/// turns it into a standing grant: "task" (allow for this task) or a time in milliseconds until
	/// which the same thing needs no ask (U3).
	pub fn notices_answer(&mut self, id: &str, action: &str, by: &Actor, with: &Value) -> ZResult<Value> {
		let n = self.notices.list.get(id).cloned().ok_or_else(|| ZError::not_found("No such notification"))?;
		if truthy(n.get("answer")) {
			return Err(ZError::invalid("That was already answered"));
		}
		if !n.list("actions").iter().any(|a| a.s("id") == action) {
			return Err(ZError::invalid(format!("\"{action}\" is not one of its buttons")));
		}
		// `text`: the person's own words, for a button that takes them; `picked`: several buttons at once
		let mut answer = json!({ "action": action, "by": by.id, "at": now() });
		if let Some(text) = with.opt_s("text").filter(|t| !t.is_empty()) {
			answer["text"] = json!(clip(text, 2000));
		}
		if let Some(picked) = with.get("picked").and_then(Value::as_array) {
			let known: Vec<String> = picked.iter().map(|p| p.as_str().map(str::to_string).unwrap_or(p.to_string())).filter(|p| n.list("actions").iter().any(|a| a.s("id") == p)).collect();
			answer["picked"] = json!(known);
		}
		if let Some(held) = self.notices.list.get_mut(id) {
			set(held, "answer", answer);
			set(held, "read", true);
		}
		let mut result = None;
		if n.s("kind") == "sign-in" {
			let request = n["data"]["request"].s("id").to_string();
			if action == "approve" {
				let capabilities = with.get("capabilities").and_then(Value::as_array).map(|list| list.iter().filter_map(|c| c.as_str().map(str::to_string)).collect::<Vec<_>>());
				self.sessions_approve(&request, capabilities.as_deref(), with.get("days").and_then(Value::as_i64).unwrap_or(7), with.get("remember").and_then(Value::as_bool).unwrap_or(true))?;
			} else {
				self.sessions_deny(&request);
			}
		} else if n["data"].get("undo").is_some_and(|u| !u.is_null()) && action == "undo" {
			let undo = &n["data"]["undo"];
			self.undo_change(undo.s("path"), undo.i("rev"), by)?;
		} else if action == "yes" {
			let allow = n["data"].opt_s("allow");
			if let (Some(grant), Some(allow), Some(about)) = (with.get("grant").filter(|g| truthy(Some(g))), allow, n.opt_s("about")) {
				self.notices_add_grant(about, allow, if *grant == "task" { n.opt_s("task") } else { None }, grant.as_i64(), &by.id);
			}
			if let Some(run) = self.notices.runs.remove(id) {
				match run(self) {
					Ok(value) => result = Some(value),
					Err(err) => {
						if let Some(held) = self.notices.list.get_mut(id) {
							held["answer"]["error"] = json!(err.message);
						}
					}
				}
			}
		}
		self.notices.runs.remove(id);
		if let Some(then) = self.notices.after.remove(id) {
			then(self, action);
		}
		if let (Some(result), Some(held)) = (&result, self.notices.list.get_mut(id)) {
			held["answer"]["result"] = result.clone();
		}
		self.notices_save(id);
		let to = n.opt_s("about").unwrap_or(n.s("from")).to_string();
		self.emit("notification.answered", json!({ "actor": by.id, "task": n["task"], "notification": id, "action": action, "to": to, "result": result }));
		self.notices_tell_shell(id, json!({}));
		if n.s("kind") == "question" {
			if let Some(task) = n.opt_s("task").filter(|t| self.tasks.get(t).is_some_and(|t| t.s("status") == "waiting")) {
				self.tasks_set_status(task, "working", None)?;
			}
		}
		self.wake.notify_waiters();
		let answered = self.notices.list.get(id).cloned().expect("still there");
		self.chats_answered(&answered);
		Ok(answered)
	}

	/// What a long poll for one answer returns now, or None while it still waits.
	pub fn notices_waited(&self, id: &str) -> ZResult<Option<Value>> {
		let n = self.notices.list.get(id).ok_or_else(|| ZError::not_found("No such notification"))?;
		if let Some(Value::Object(answer)) = n.get("answer") {
			let mut out = Map::new();
			out.insert("answered".into(), json!(true));
			out.extend(answer.clone());
			return Ok(Some(Value::Object(out)));
		}
		Ok(n.b("expired").then(|| json!({ "answered": false, "expired": true })))
	}

	fn notices_save_grants(&mut self) {
		let _ = self.db.put("grants", &json!(self.notices.grants));
		let grants = self.notices_grants();
		self.emit("shell.grants", json!({ "grants": grants }));
	}

	pub fn notices_add_grant(&mut self, actor: &str, allow: &str, task: Option<&str>, until: Option<i64>, by: &str) -> Value {
		let grant = json!({ "id": id("g_", 4), "actor": actor, "allow": allow, "task": task, "until": until, "by": by, "at": now() });
		self.notices.grants.push(grant.clone());
		self.notices_save_grants();
		grant
	}

	pub fn notices_remove_grant(&mut self, id: &str) {
		self.notices.grants.retain(|g| g.s("id") != id);
		self.notices_save_grants();
	}

	pub fn notices_set_dnd(&mut self, on: bool) {
		self.notices.dnd = on;
		let _ = self.db.put("dnd", &json!(on));
		self.emit("shell.dnd", json!({ "dnd": on }));
	}
}
