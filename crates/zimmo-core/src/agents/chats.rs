//! Conversations: the person talks to an agent, and the agent answers.
//!
//! Every agent has one conversation. For an agent the Core runs, it is a Claude Code session
//! (session.rs) kept open while it is in use and continued, by its session id, whenever it is next
//! spoken to: across idle hours, a change of model, a restart of the Core. This file is the
//! conversation as the person knows it:
//!
//!   the transcript   items in order: what the person said, what the agent said (and thought), each
//!                    tool it used, its asks, and notices. Kept in the database, one row an item;
//!                    the last hundred are handed to a screen when it opens, earlier ones as it
//!                    scrolls back. A tool's whole output is kept apart from its item.
//!   a turn           from a message to the agent's "I am done". Each message is a task, so its
//!                    changes are logged, shown in the task feed and undone together.
//!   while it works   a new message steers the turn (the agent reads it at its next step), or
//!                    waits in the queue and starts its own turn when this one ends
//!   Stop             ends the turn now, and holds the queue until the person releases it
//!
//! What is only worth seeing live (the words as they come) goes out as passing events.

use super::claude::{model_words, MACHINE};
use super::session::Session;
use super::words::{ago, epoch_ms, hint, last_line, mode_words, plain_words, reset_words, result_words, sentences, thousands};
use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::sessions::NewAgent;
use crate::tasks::NewTask;
use crate::util::{clip, id, now, random_bytes, set, slug, truthy, unset, Rec};
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::{Arc, LazyLock};

/// Items handed to a screen when it opens a conversation.
const SHOW: usize = 100;
/// Items kept in mind; the database keeps them all.
const KEEP: usize = 800;
const QUEUE: usize = 20;
/// How much of a tool's output an item shows; the whole is kept beside it.
const RESULT: usize = 600;
const FULL: usize = 200_000;
const OVER: [&str; 4] = ["done", "failed", "stopped", "undone"];

/// ZimmoOS's own commands in a conversation. Everything else that starts with "/" is Claude's.
static COMMANDS: LazyLock<Vec<Value>> = LazyLock::new(|| {
	vec![
		json!({ "name": "status", "hint": "Who this agent is, what it runs on and what it may reach" }),
		json!({ "name": "cost", "hint": "How full the conversation is and what it has cost", "aliases": ["usage", "stats"] }),
		json!({ "name": "compact", "hint": "Summarise the conversation so far to make room", "arg": "what to keep" }),
		json!({ "name": "new", "hint": "Start a new conversation with this agent", "aliases": ["clear", "reset"] }),
		json!({ "name": "login", "hint": "Sign a Claude account in" }),
		json!({ "name": "logout", "hint": "Sign this agent's account out" }),
		json!({ "name": "help", "hint": "What you can type here" }),
	]
});

static TRANSIENT: LazyLock<[Regex; 3]> = LazyLock::new(|| ["(?i)another Claude Code process is refreshing it", "(?i)exited mid-refresh", "(?i)this is usually transient[,.;]? retry"].map(|p| Regex::new(p).expect("a pattern")));
static STALE: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)No conversation found").expect("a pattern"));
static SIGNED_OUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)not logged in|please run /login|authentication|login expired|token revoked").expect("a pattern"));

pub struct Chats {
	/// agent id → the conversation in mind.
	pub open: IndexMap<String, Chat>,
	/// agent id → `{ queue, held, usage, turn, commands, woke, count }`: what a conversation keeps besides its items.
	metas: Table,
	/// How long after the Core starts a cut turn is taken up again.
	pub wake_delay: u64,
}

impl Chats {
	pub fn load(db: &Db) -> ZResult<Chats> {
		Ok(Chats { open: IndexMap::new(), metas: Table::load(db, "chat")?, wake_delay: 2000 })
	}
}

pub struct Chat {
	pub items: Vec<Value>,
	/// The oldest item kept, to know whether there is more to scroll back to.
	first: Option<i64>,
	last: i64,
	pub state: &'static str,
	pub session: Option<Session>,
	turn: Option<Turn>,
	/// A message handed to the process and not yet read by it: its uuid → its task.
	pending: IndexMap<String, Option<String>>,
	/// The agent's last words this turn.
	said: String,
	/// Did this turn use a tool.
	touched: bool,
	retries: u32,
	stopping: bool,
	warned: Option<String>,
	refused: Option<String>,
}

#[derive(Clone)]
struct Turn {
	tasks: Vec<String>,
	at: i64,
}

/// What a typed command came to.
pub enum Command {
	/// Not one of ZimmoOS's own: it goes to Claude as it is.
	Claudes,
	Handled(Value),
	/// The account is to be signed out, which waits on the `claude` program.
	Logout { account: String, typed: String },
}

fn items_kind(agent: &str) -> String {
	format!("chat/{agent}")
}

fn tools_kind(agent: &str) -> String {
	format!("chat-tool/{agent}")
}

/// A transcript read back: its items in order.
fn read_items(db: &Db, agent: &str) -> Vec<Value> {
	let mut items: Vec<Value> = db.records(&items_kind(agent)).unwrap_or_default().into_iter().map(|(_, item)| item).collect();
	items.sort_by_key(|i| i.i("n"));
	items
}

fn uuid() -> String {
	let mut b = random_bytes(16);
	b[6] = (b[6] & 0x0f) | 0x40;
	b[8] = (b[8] & 0x3f) | 0x80;
	let h = hex::encode(b);
	format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// What the agent is handed: the words, the files named the way Claude Code reads them, and who it
/// is from when not the person.
fn as_prompt(text: &str, files: &[Value], from: Option<&Value>) -> String {
	let named = files.iter().map(|f| format!("@{}", f.opt_s("host").unwrap_or(f.s("path")))).collect::<Vec<_>>().join(" ");
	let body = [text, &named].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n");
	match from {
		Some(from) => format!("[From {}, another agent on this desktop, not from the person]\n{body}", from.s("name")),
		None => body,
	}
}

impl Inner {
	// ── a conversation in mind ───────────────────────────────────────────────

	/// Brings an agent's conversation to mind.
	pub fn chats_open(&mut self, agent: &str) -> ZResult<()> {
		if self.agents.chats.open.contains_key(agent) {
			return Ok(());
		}
		if self.sessions.agents.get(agent).is_none() {
			return Err(ZError::not_found(format!("No agent \"{agent}\"")));
		}
		if self.agents.chats.metas.get(agent).is_none() {
			self.agents.chats.metas.put(&mut self.db, agent, json!({ "queue": [], "held": false, "usage": null, "turn": null, "commands": [], "woke": 0, "count": 0 }));
		}
		let all = read_items(&self.db, agent);
		let first = all.first().map(|i| i.i("n"));
		let mut items: Vec<Value> = all.into_iter().rev().take(KEEP).rev().collect();
		let last = items.last().map(|i| i.i("n")).unwrap_or(self.chats_meta(agent).i("count"));
		// a tool or an answer that was cut off by a restart is closed, not left spinning
		for item in &mut items {
			if item.s("kind") == "tool" && item.s("state") == "running" {
				item["state"] = json!("error");
			}
			if item.s("kind") == "ask" && !truthy(item.get("answer")) {
				item["answer"] = json!({ "closed": true });
			}
			unset(item, "streaming");
		}
		self.agents.chats.open.insert(agent.to_string(), Chat { items, first, last, state: "idle", session: None, turn: None, pending: IndexMap::new(), said: String::new(), touched: false, retries: 0, stopping: false, warned: None, refused: None });
		Ok(())
	}

	fn chat(&mut self, agent: &str) -> Option<&mut Chat> {
		self.agents.chats.open.get_mut(agent)
	}

	fn chats_meta(&self, agent: &str) -> &Value {
		self.agents.chats.metas.get(agent).unwrap_or(&Value::Null)
	}

	/// Changes what a conversation keeps besides its items, and saves it.
	fn chats_meta_change(&mut self, agent: &str, change: impl FnOnce(&mut Value)) {
		if let Some(meta) = self.agents.chats.metas.get_mut(agent) {
			change(meta);
		}
		self.agents.chats.metas.save(&mut self.db, agent);
	}

	pub fn chats_queue_is_empty(&self, agent: &str) -> bool {
		self.chats_meta(agent).list("queue").is_empty()
	}

	// ── the transcript ───────────────────────────────────────────────────────

	/// Adds an item and returns its number. Unsettled ones (an answer still arriving) are written
	/// down when they settle.
	pub fn chats_add(&mut self, agent: &str, fields: Value, settled: bool) -> i64 {
		let Some(chat) = self.chat(agent) else { return 0 };
		chat.last += 1;
		let n = chat.last;
		let mut item = json!({ "n": n, "at": now() });
		if let Value::Object(fields) = fields {
			for (k, v) in fields {
				item[k] = v;
			}
		}
		chat.first.get_or_insert(n);
		chat.items.push(item.clone());
		if chat.items.len() > KEEP {
			let over = chat.items.len() - KEEP;
			chat.items.drain(..over);
		}
		if settled {
			self.chats_write(agent, &item);
		}
		self.chats_tell(agent, json!({ "item": item }));
		n
	}

	pub fn chats_item(&self, agent: &str, n: i64) -> Option<&Value> {
		self.agents.chats.open.get(agent)?.items.iter().rev().find(|i| i.i("n") == n)
	}

	pub fn chats_item_mut(&mut self, agent: &str, n: i64) -> Option<&mut Value> {
		self.chat(agent)?.items.iter_mut().rev().find(|i| i.i("n") == n)
	}

	pub fn chats_settle(&mut self, agent: &str, n: i64) {
		let Some(item) = self.chats_item(agent, n).cloned() else { return };
		self.chats_write(agent, &item);
		self.chats_tell(agent, json!({ "item": item }));
	}

	pub fn chats_drop(&mut self, agent: &str, n: i64) {
		if let Some(chat) = self.chat(agent) {
			chat.items.retain(|i| i.i("n") != n);
		}
		self.chats_tell(agent, json!({ "gone": n }));
	}

	pub fn chats_patch(&mut self, agent: &str, n: i64, fields: Value) {
		let Some(item) = self.chats_item_mut(agent, n) else { return };
		if let Value::Object(fields) = fields {
			for (k, v) in fields {
				item[k] = v;
			}
		}
		let item = item.clone();
		self.chats_write(agent, &item);
		self.chats_tell(agent, json!({ "item": item }));
	}

	pub fn chats_delta(&mut self, agent: &str, n: i64, field: &str, text: &str) {
		self.events.whisper("shell.chat", json!({ "agent": agent, "n": n, "field": field, "delta": text }));
	}

	fn chats_write(&mut self, agent: &str, item: &Value) {
		let mut kept = item.clone();
		unset(&mut kept, "streaming");
		if let Err(e) = self.db.put_record(&items_kind(agent), &item.i("n").to_string(), &kept) {
			eprintln!("[chat {agent}] an item could not be saved: {e}");
		}
		let last = self.chat(agent).map(|c| c.last).unwrap_or(0);
		if self.chats_meta(agent).i("count") != last {
			self.chats_meta_change(agent, |m| set(m, "count", last));
		}
	}

	fn chats_tell(&mut self, agent: &str, payload: Value) {
		let mut event = json!({ "agent": agent });
		if let Value::Object(fields) = payload {
			for (k, v) in fields {
				event[k] = v;
			}
		}
		self.events.whisper("shell.chat", event);
	}

	/// A line from ZimmoOS itself in the conversation: a model was changed, a limit is near, the
	/// process died.
	pub fn chats_note(&mut self, agent: &str, level: &str, text: &str) -> i64 {
		if self.chats_open(agent).is_err() {
			return 0;
		}
		self.chats_add(agent, json!({ "kind": "notice", "level": level, "text": clip(text, 4000) }), true)
	}

	pub fn chats_tool_ended(&mut self, agent: &str, n: i64, state: &str, text: &str) {
		let long = text.chars().count() > RESULT;
		let mut fields = json!({ "state": state, "result": if long { format!("{}…", clip(text, RESULT)) } else { text.to_string() } });
		if long {
			let _ = self.db.put_record(&tools_kind(agent), &n.to_string(), &json!(clip(text, FULL)));
			fields["full"] = json!(true);
		}
		self.chats_patch(agent, n, fields);
	}

	/// What a screen needs to draw a conversation: the last items (or those before `before`), and
	/// how things stand.
	pub fn chats_view(&mut self, agent: &str, before: Option<i64>, limit: Option<i64>) -> ZResult<Value> {
		self.chats_open(agent)?;
		let chat = &self.agents.chats.open[agent];
		let all: Vec<Value> = match before.filter(|b| *b != 0) {
			Some(before) => {
				let in_mind: Vec<Value> = chat.items.iter().filter(|i| i.i("n") < before).cloned().collect();
				// scrolled back past what is in mind: read what is kept
				if in_mind.len() >= SHOW { in_mind } else { read_items(&self.db, agent).into_iter().filter(|i| i.i("n") < before).collect() }
			}
			None => chat.items.clone(),
		};
		let take = limit.unwrap_or(SHOW as i64).clamp(1, 300) as usize;
		let items: Vec<Value> = all.into_iter().rev().take(take).rev().collect();
		let more = items.first().is_some_and(|i| chat.first.is_some_and(|first| i.i("n") > first));
		let mut view = json!({ "agent": agent, "items": items, "more": more });
		if let Value::Object(standing) = self.chats_standing(agent) {
			for (k, v) in standing {
				view[k] = v;
			}
		}
		Ok(view)
	}

	fn chats_standing(&self, agent: &str) -> Value {
		let meta = self.chats_meta(agent);
		let state = self.chats_state_of(agent);
		let queue: Vec<Value> = meta.list("queue").iter().map(|q| json!({ "id": q["id"], "text": q["text"], "files": q.get("files").filter(|f| f.is_array()).cloned().unwrap_or(json!([])) })).collect();
		json!({ "state": state, "queue": queue, "held": meta.b("held"), "usage": meta["usage"], "commands": self.chats_commands(agent) })
	}

	/// The whole output of one tool call, when the item shows only its start.
	pub fn chats_tool_output(&mut self, agent: &str, n: i64) -> ZResult<Value> {
		self.chats_open(agent)?;
		let item = self.chats_item(agent, n).cloned().or_else(|| self.db.record(&items_kind(agent), &n.to_string())).filter(|i| i.s("kind") == "tool").ok_or_else(|| ZError::not_found("No such tool call"))?;
		let output = self.db.record(&tools_kind(agent), &n.to_string()).and_then(|v| v.as_str().map(str::to_string)).unwrap_or(item.s("result").to_string());
		Ok(json!({ "n": item["n"], "name": item["name"], "title": item["title"], "detail": item["detail"], "state": item["state"], "output": output }))
	}

	pub fn chats_set_state(&mut self, agent: &str, state: &'static str) {
		let Some(chat) = self.chat(agent).filter(|c| c.state != state) else { return };
		chat.state = state;
		self.chats_tell(agent, json!({ "state": state }));
		self.sessions_changed();
	}

	/// How an agent's conversation stands: idle, thinking, streaming, tool, waiting.
	pub fn chats_state_of(&self, agent: &str) -> &'static str {
		self.agents.chats.open.get(agent).map(|c| c.state).unwrap_or("idle")
	}

	// ── saying something ─────────────────────────────────────────────────────

	/// A message for an agent. Idle, it starts a turn. While the agent works it steers the turn: the
	/// agent reads it at its next step. `task` is the task this message is.
	pub fn chats_say(&mut self, agent_id: &str, text: &str, files: &[Value], task: Option<&str>, from: Option<&Value>) -> ZResult<Value> {
		self.chats_open(agent_id)?;
		let agent = self.sessions_need(agent_id)?.clone();
		if agent.b("stopped") || agent.b("retired") {
			return Err(ZError::new("stopped", format!("{} is stopped. Press Resume to let it go on.", agent.s("name"))));
		}
		let words = text.trim();
		if words.is_empty() && files.is_empty() {
			return Err(ZError::invalid("Say what you want done"));
		}
		let uuid = uuid();
		let busy = self.chats_state_of(agent_id) != "idle";
		let mut item = json!({ "kind": "user", "text": words });
		if !files.is_empty() {
			item["files"] = json!(files);
		}
		item["task"] = json!(task);
		item["uuid"] = json!(uuid);
		if let Some(from) = from {
			item["from"] = from.clone();
		}
		if busy {
			item["steer"] = json!(true);
		}
		self.chats_add(agent_id, item, true);
		if !busy {
			self.chats_begin(agent_id);
		}
		// the message's task joins the turn when the process says it has read the message (`taken`)
		if let Some(chat) = self.chat(agent_id) {
			chat.pending.insert(uuid.clone(), task.map(str::to_string));
		}
		if let Some(task) = task {
			let _ = self.tasks_set_status(task, "working", None);
		}
		self.chats_persist_turn(agent_id);
		if let Err(err) = self.chats_session(agent_id) {
			self.chats_failed(agent_id, &err.message);
			return Err(ZError::invalid(err.message));
		}
		self.session_push(agent_id, &as_prompt(words, files, from), &uuid);
		Ok(json!({ "started": !busy, "steered": busy }))
	}

	fn chats_begin(&mut self, agent: &str) {
		if let Some(chat) = self.chat(agent) {
			chat.turn = Some(Turn { tasks: vec![], at: now() });
			chat.said.clear();
			chat.touched = false;
		}
		self.chats_set_state(agent, "thinking");
	}

	/// The process has read a message. Mid-turn that is at its next step, and the message's task is
	/// then part of this turn; read after a turn ended, the message starts a turn of its own.
	pub fn chats_taken(&mut self, agent: &str, uuid: &str) {
		let Some(chat) = self.chat(agent) else { return };
		let task = chat.pending.shift_remove(uuid).flatten();
		if chat.turn.is_none() {
			self.chats_begin(agent);
		}
		if let (Some(task), Some(turn)) = (task, self.chat(agent).and_then(|c| c.turn.as_mut())) {
			turn.tasks.push(task);
		}
		self.chats_persist_turn(agent);
	}

	/// The task the agent is working for now: the turn's latest, or that of a message it is about
	/// to read.
	pub fn chats_task_of(&self, agent: &str) -> Option<String> {
		let chat = self.agents.chats.open.get(agent)?;
		chat.turn.as_ref().and_then(|t| t.tasks.last().cloned()).or_else(|| chat.pending.values().flatten().next_back().cloned())
	}

	/// The agent began to speak with nobody having spoken to it: something it left running in the
	/// background has finished and it is reporting. That is a turn too, with no task of its own.
	pub fn chats_spoke_up(&mut self, agent: &str) {
		if self.chat(agent).is_none_or(|c| c.turn.is_some()) {
			return;
		}
		self.chats_begin(agent);
		self.chats_persist_turn(agent);
	}

	pub fn chats_said(&mut self, agent: &str, text: &str) {
		if let Some(chat) = self.chat(agent) {
			chat.said = text.to_string();
		}
	}

	pub fn chats_touched(&mut self, agent: &str) {
		if let Some(chat) = self.chat(agent) {
			chat.touched = true;
		}
	}

	/// What a restart would cut: the turn's tasks and those of messages not yet read.
	fn chats_persist_turn(&mut self, agent: &str) {
		let Some(chat) = self.chat(agent) else { return };
		let waiting: Vec<String> = chat.pending.values().flatten().cloned().collect();
		let turn = if chat.turn.is_some() || !waiting.is_empty() {
			let mut tasks = chat.turn.as_ref().map(|t| t.tasks.clone()).unwrap_or_default();
			tasks.extend(waiting);
			json!({ "tasks": tasks, "at": chat.turn.as_ref().map(|t| t.at).unwrap_or(now()) })
		} else {
			Value::Null
		};
		self.chats_meta_change(agent, |m| set(m, "turn", turn));
	}

	/// Messages the process never read end with the turn that could not go on.
	fn chats_sweep_pending(&mut self, agent: &str) {
		let Some(chat) = self.chat(agent).filter(|c| !c.pending.is_empty()) else { return };
		let tasks: Vec<String> = chat.pending.drain(..).filter_map(|(_, task)| task).collect();
		chat.turn.get_or_insert(Turn { tasks: vec![], at: now() }).tasks.extend(tasks);
	}

	/// The agent's session, started when there is none.
	fn chats_session(&mut self, agent: &str) -> ZResult<()> {
		if self.chat(agent).is_some_and(|c| c.session.is_some()) {
			return Ok(());
		}
		self.session_start(agent)
	}

	/// The session's id, from the process itself: what a later process is told to continue.
	pub fn chats_session_is(&mut self, agent: &str, session: &str) {
		if session.is_empty() || self.sessions.agents.get(agent).is_none_or(|a| a.opt_s("session") == Some(session)) {
			return;
		}
		self.sessions_update(agent, |a| set(a, "session", session));
	}

	pub fn chats_commands_are(&mut self, agent: &str, list: &[Value]) {
		let commands: Vec<Value> = list
			.iter()
			.filter(|c| !c.s("name").is_empty() && !c.s("name").starts_with('_'))
			.take(120)
			.map(|c| {
				let mut one = json!({ "name": c["name"], "hint": hint(c.s("description")) });
				if !c.s("argumentHint").is_empty() {
					one["arg"] = json!(clip(c.s("argumentHint"), 40));
				}
				if let Some(aliases) = c.get("aliases").filter(|a| !a.is_null()) {
					one["aliases"] = aliases.clone();
				}
				one
			})
			.collect();
		self.chats_meta_change(agent, |m| set(m, "commands", commands));
		let commands = self.chats_commands(agent);
		self.chats_tell(agent, json!({ "commands": commands }));
	}

	/// ZimmoOS's own commands first, then what Claude lists for this conversation.
	pub fn chats_commands(&self, agent: &str) -> Vec<Value> {
		let own: Vec<&str> = COMMANDS.iter().flat_map(|c| std::iter::once(c.s("name")).chain(c.list("aliases").iter().filter_map(Value::as_str))).collect();
		let source = |c: &Value, from: &str| {
			let mut one = c.clone();
			one["source"] = json!(from);
			one
		};
		let listed: &[Value] = if self.agents.chats.open.contains_key(agent) { self.chats_meta(agent).list("commands") } else { &[] };
		COMMANDS.iter().map(|c| source(c, "zimmo")).chain(listed.iter().filter(|c| !own.contains(&c.s("name"))).map(|c| source(c, "claude"))).collect()
	}

	// ── the end of a turn ────────────────────────────────────────────────────

	/// The process says the turn is over: `result` is its last word on it.
	pub fn chats_turn_ended(&mut self, agent: &str, handle: &str, result: &Value) {
		let Some(chat) = self.chat(agent) else { return };
		let ok = result.s("subtype") == "success" && !result.b("is_error");
		let said = Some(result.s("result").trim()).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(chat.said.clone());
		let failure = if ok { None } else { Some(Some(said.clone()).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("success")).unwrap_or(result_words(result.s("subtype")).to_string())) };

		// two failures that are not the person's to see: they are put right and the message is sent again
		if !ok && !chat.stopping && self.chats_recover(agent, handle, failure.as_deref().unwrap_or("")) {
			return;
		}
		let Some(chat) = self.chat(agent) else { return };
		let stopped = std::mem::take(&mut chat.stopping);
		chat.retries = 0;
		if let Some(failure) = failure.as_deref().filter(|_| !stopped) {
			self.chats_add(agent, json!({ "kind": "notice", "level": "error", "text": failure }), true);
		}
		self.chats_reading(agent, result);
		if stopped {
			self.chats_sweep_pending(agent);
		}
		let (status, words) = if stopped { ("stopped", "Stopped".to_string()) } else if ok { ("done", said) } else { ("failed", failure.unwrap_or_default()) };
		self.chats_finish(agent, status, &words);
		// a message that arrived as the turn was ending is read next, and is a turn of its own
		if self.chat(agent).is_some_and(|c| !c.pending.is_empty()) {
			self.chats_begin(agent);
			self.chats_persist_turn(agent);
		} else {
			self.chats_next(agent);
		}
	}

	/// Closes the turn's tasks and tells the person, once, what came of the last one.
	fn chats_finish(&mut self, agent: &str, status: &str, words: &str) {
		let turn = self.chat(agent).and_then(|c| c.turn.take());
		self.chats_persist_turn(agent);
		self.chats_set_state(agent, "idle");
		let Some(turn) = turn else { return };
		let text = words.trim();
		for task in &turn.tasks {
			if self.tasks.get(task).is_none_or(|t| OVER.contains(&t.s("status"))) {
				continue;
			}
			let note = Some(clip(text, 280)).filter(|t| !t.is_empty()).or((status == "done").then(|| "Finished".to_string()));
			let _ = self.tasks_set_status(task, status, note.as_deref());
		}
		// the roster's word for the agent comes from its tasks, which have only now ended
		self.sessions_changed();
		let Some(task) = turn.tasks.last().and_then(|t| self.tasks.get(t)).cloned().filter(|_| status != "stopped") else { return };
		// an agent talking to another agent gets the answer back as a message of its own
		if task.opt_s("replyTo").is_some() {
			self.chats_report(agent, &task, status, text);
		}
		// the person gets a banner, unless the agent already sent its own "done" for this task
		let told = self.notices_list().iter().any(|n| n.opt_s("task") == task.opt_s("id") && n.s("from") == agent && ["done", "error"].contains(&n.s("kind")) && n.i("created") >= turn.at);
		if told || self.sessions.person().is_none_or(|p| p.s("id") != task.s("by")) {
			return;
		}
		// a banner's first line is the answer's first sentence; a one-word opening ("Done.") takes the next one with it
		let mut parts = sentences(&plain_words(text));
		while parts.len() > 1 && parts[0].chars().count() < 16 {
			let joined = format!("{} {}", parts[0], parts[1]);
			parts.splice(0..2, [joined]);
		}
		let title = parts.first().cloned().filter(|t| !t.is_empty()).unwrap_or(if status == "done" { "Finished" } else { "Could not finish" }.to_string());
		let rest = clip(&parts.iter().skip(1).cloned().collect::<Vec<_>>().join(" "), 400);
		let Some(actor) = self.actor(agent) else { return };
		let mut spec = json!({ "kind": if status == "done" { "done" } else { "error" }, "title": clip(&title, 140), "task": task["id"], "data": { "chat": agent } });
		if !rest.is_empty() {
			spec["body"] = json!(rest);
		}
		let _ = self.notices_send(&actor, &spec);
	}

	/// How full the window is after the turn, and what the session has cost.
	fn chats_reading(&mut self, agent: &str, result: &Value) {
		let (reading, before) = (&result["usage"], self.chats_meta(agent)["usage"].clone());
		let pick = |key: &str| reading.get(key).filter(|v| !v.is_null()).or(before.get(key)).cloned().unwrap_or(Value::Null);
		let cost = result.get("cost").filter(|c| c.is_number()).or(before.get("cost")).cloned().unwrap_or(Value::Null);
		let usage = json!({ "used": pick("used"), "max": pick("max"), "cost": cost, "turns": before.i("turns") + 1, "at": now() });
		self.chats_meta_change(agent, |m| set(m, "usage", usage.clone()));
		self.chats_tell(agent, json!({ "usage": usage }));
	}

	/// A stale session (this account never had it) starts fresh; a login being refreshed is waited
	/// out. Both resend the message.
	fn chats_recover(&mut self, agent: &str, _handle: &str, failure: &str) -> bool {
		let Some(chat) = self.chat(agent) else { return false };
		if !chat.items.iter().any(|i| i.s("kind") == "user") {
			return false;
		}
		if STALE.is_match(failure) && !chat.touched && chat.retries < 1 {
			chat.retries += 1;
			self.sessions_update(agent, |a| set(a, "session", Value::Null));
			self.session_close(agent);
			self.chats_add(agent, json!({ "kind": "notice", "level": "info", "text": "This account did not have the earlier conversation, so a new one was started." }), true);
			self.chats_resend(agent, 0);
			return true;
		}
		if TRANSIENT.iter().any(|p| p.is_match(failure)) && chat.retries < 2 {
			chat.retries += 1;
			let delay = if chat.retries == 1 { 4000 } else { 20_000 };
			self.chats_resend(agent, delay);
			return true;
		}
		false
	}

	/// Sends the person's last message again, after a while.
	fn chats_resend(&mut self, agent: &str, delay: u64) {
		let agent = agent.to_string();
		self.defer(move |core| {
			Box::pin(async move {
				tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
				core.with(|inner| {
					let Some(chat) = inner.chat(&agent).filter(|c| !c.stopping && c.turn.is_some()) else { return };
					let Some(last) = chat.items.iter().rev().find(|i| i.s("kind") == "user").cloned() else { return };
					if let Err(err) = inner.chats_session(&agent) {
						return inner.chats_failed(&agent, &err.message);
					}
					inner.session_push(&agent, &as_prompt(last.s("text"), last.list("files"), last.get("from").filter(|f| f.is_object())), last.s("uuid"));
				});
			})
		});
	}

	/// The turn could not go on at all (the process would not start, or died).
	fn chats_failed(&mut self, agent: &str, why: &str) {
		self.chats_sweep_pending(agent);
		self.chats_add(agent, json!({ "kind": "notice", "level": "error", "text": why }), true);
		let held = !self.chats_queue_is_empty(agent);
		self.chats_meta_change(agent, |m| set(m, "held", held));
		self.chats_finish(agent, "failed", why);
		let standing = self.chats_standing(agent);
		self.chats_tell(agent, standing);
	}

	/// The sidecar could not open the session at all: the turn fails with its words.
	pub fn chats_would_not_start(&mut self, agent: &str, handle: &str, why: &str) {
		if self.chat(agent).and_then(|c| c.session.as_ref()).is_none_or(|s| s.handle != handle) {
			return;
		}
		self.session_close(agent);
		self.chats_failed(agent, why);
	}

	/// The process ended by itself. The conversation is intact; the next message starts a process again.
	pub fn chats_died(&mut self, agent: &str, handle: &str, err: Option<&str>) {
		let Some(errors) = self.chat(agent).and_then(|c| c.session.as_ref()).filter(|s| s.handle == handle).map(|s| s.errors.clone()) else { return };
		self.session_close(agent);
		let said = last_line(&errors, Some("unrecognized_model")).or(err.map(str::to_string)).unwrap_or_default();
		let Some(chat) = self.chat(agent).filter(|c| c.turn.is_some() || !c.pending.is_empty()) else { return };
		if chat.stopping {
			chat.stopping = false;
			self.chats_sweep_pending(agent);
			return self.chats_finish(agent, "stopped", "Stopped");
		}
		let why = if SIGNED_OUT.is_match(&said) {
			"Claude is not signed in on this agent's account. Sign in from the composer's model menu, then send your message again.".to_string()
		} else {
			let said = said.trim_end_matches(['.', '!', '?']);
			format!("Claude stopped{}. Your next message starts it again.", if said.is_empty() { String::new() } else { format!(": {said}") })
		};
		self.chats_failed(agent, &why);
	}

	// ── while it works: steer, queue, stop ───────────────────────────────────

	/// The queue: messages that wait for the turn to end, one turn each.
	pub fn chats_queue(&mut self, agent: &str, action: &str, text: &str, files: &[Value], item: Option<&str>) -> ZResult<Value> {
		self.chats_open(agent)?;
		match action {
			"add" => {
				let words = text.trim();
				if words.is_empty() && files.is_empty() {
					return Err(ZError::invalid("Say what you want done"));
				}
				if self.chats_meta(agent).list("queue").len() >= QUEUE {
					return Err(ZError::new("rate_limited", format!("The queue holds {QUEUE} messages; let some go first")));
				}
				let entry = json!({ "id": id("q_", 4), "text": words, "files": files, "at": now() });
				self.chats_meta_change(agent, |m| m["queue"].as_array_mut().map(|q| q.push(entry)).unwrap_or(()));
				if self.chats_state_of(agent) == "idle" && !self.chats_meta(agent).b("held") {
					self.chats_next(agent);
				}
			}
			"remove" => self.chats_meta_change(agent, |m| m["queue"].as_array_mut().map(|q| q.retain(|q| q.opt_s("id") != item)).unwrap_or(())),
			"release" => {
				self.chats_meta_change(agent, |m| set(m, "held", false));
				if self.chats_state_of(agent) == "idle" {
					self.chats_next(agent);
				}
			}
			"send" => {
				// this one now, ahead of the rest, even while the queue is held
				let at = self.chats_meta(agent).list("queue").iter().position(|q| q.opt_s("id") == item).ok_or_else(|| ZError::not_found("That message is no longer waiting"))?;
				let mut taken = Value::Null;
				self.chats_meta_change(agent, |m| taken = m["queue"].as_array_mut().map(|q| q.remove(at)).unwrap_or(Value::Null));
				let standing = self.chats_standing(agent);
				self.chats_tell(agent, standing);
				return self.chats_send_queued(agent, &taken);
			}
			_ => return Err(ZError::invalid("The queue takes add, remove, send or release")),
		}
		let standing = self.chats_standing(agent);
		self.chats_tell(agent, standing.clone());
		Ok(standing)
	}

	fn chats_next(&mut self, agent: &str) {
		let meta = self.chats_meta(agent);
		if self.chats_state_of(agent) != "idle" || meta.b("held") || meta.list("queue").is_empty() {
			return;
		}
		let mut first = Value::Null;
		self.chats_meta_change(agent, |m| first = m["queue"].as_array_mut().map(|q| q.remove(0)).unwrap_or(Value::Null));
		let standing = self.chats_standing(agent);
		self.chats_tell(agent, standing);
		if let Err(err) = self.chats_send_queued(agent, &first) {
			eprintln!("[chat {agent}] queued message: {}", err.message);
		}
	}

	/// The workspace the person is looking at, for a task made here.
	fn chats_workspace(&mut self) -> Option<String> {
		self.desk_describe(None).opt_s("current").map(str::to_string)
	}

	fn chats_send_queued(&mut self, agent: &str, q: &Value) -> ZResult<Value> {
		let files = q.list("files").to_vec();
		let task = match q.opt_s("task") {
			Some(task) => task.to_string(),
			None => {
				let title = Some(q.s("text").to_string()).filter(|t| !t.is_empty()).unwrap_or(files.iter().map(|f| f.s("name")).collect::<Vec<_>>().join(", "));
				let by = self.sessions.person().map(|p| p.s("id").to_string()).unwrap_or_default();
				let workspace = self.chats_workspace();
				self.tasks_create(NewTask { title: &title, by: &by, worker: agent, workspace: workspace.as_deref(), ..Default::default() }).s("id").to_string()
			}
		};
		self.chats_say(agent, q.s("text"), &files, Some(&task), None)?;
		Ok(self.chats_standing(agent))
	}

	/// Tasks that were asked of an agent while nothing ran it (it had no model) start once it has
	/// one: the oldest now, the rest from the queue, each a turn of its own.
	pub fn chats_pick_up(&mut self, agent_id: &str) {
		let Some(agent) = self.sessions.agents.get(agent_id) else { return };
		if agent.opt_s("model").is_none_or(str::is_empty) || agent.b("stopped") || agent.b("retired") || self.claude_off() {
			return;
		}
		if self.chats_open(agent_id).is_err() {
			return;
		}
		let chat = &self.agents.chats.open[agent_id];
		let mut taken: Vec<String> = chat.turn.as_ref().map(|t| t.tasks.clone()).unwrap_or_default();
		taken.extend(chat.pending.values().flatten().cloned());
		taken.extend(self.chats_meta(agent_id).list("queue").iter().filter_map(|q| q.opt_s("task").map(str::to_string)));
		let waiting: Vec<Value> = self.tasks_list().into_iter().filter(|t| t.s("worker") == agent_id && !t.b("standing") && t.s("status") == "asked" && !taken.iter().any(|id| id == t.s("id"))).collect();
		if waiting.is_empty() {
			return;
		}
		let entries: Vec<Value> = waiting.iter().map(|task| json!({ "id": id("q_", 4), "text": task["title"], "files": [], "task": task["id"], "at": now() })).collect();
		self.chats_meta_change(agent_id, |m| m["queue"].as_array_mut().map(|q| q.extend(entries)).unwrap_or(()));
		let standing = self.chats_standing(agent_id);
		self.chats_tell(agent_id, standing);
		if !self.chats_meta(agent_id).b("held") {
			self.chats_next(agent_id);
		}
	}

	/// Stop: the turn ends now, and what waits in the queue is held until the person releases it.
	pub fn chats_stop(&mut self, agent: &str) -> Value {
		let Some(chat) = self.chat(agent).filter(|c| c.state != "idle") else { return json!({ "stopped": false }) };
		chat.stopping = true;
		if !self.chats_queue_is_empty(agent) {
			self.chats_meta_change(agent, |m| set(m, "held", true));
		}
		// what the process has not read yet is taken back, so it does not start a turn after the stop
		self.session_interrupt(agent);
		// the process answers an interrupt with the end of the turn; if it says nothing, the turn is closed here
		let who = agent.to_string();
		self.defer(move |core| {
			Box::pin(async move {
				tokio::time::sleep(std::time::Duration::from_millis(4000)).await;
				core.with(|inner| {
					let Some(chat) = inner.chat(&who).filter(|c| c.stopping && c.turn.is_some()) else { return };
					chat.stopping = false;
					inner.chats_sweep_pending(&who);
					inner.chats_finish(&who, "stopped", "Stopped");
				});
			})
		});
		let standing = self.chats_standing(agent);
		self.chats_tell(agent, standing);
		json!({ "stopped": true })
	}

	/// Stops one piece of work handed to an agent. If the agent is on it (or has been handed it and
	/// not read it yet), its turn ends, as a Stop on the agent would end it. Work it has not begun
	/// is marked stopped, and is not begun.
	pub fn chats_stop_task(&mut self, worker: &str, task: &str) {
		let on_it = self.chat(worker).is_some_and(|c| c.state != "idle" && (c.turn.as_ref().is_some_and(|t| t.tasks.iter().any(|x| x == task)) || c.pending.values().any(|p| p.as_deref() == Some(task))));
		if on_it {
			self.chats_stop(worker);
		}
		// (a turn that ends by a stop marks its tasks itself; this covers work that never began)
		if self.tasks_get(task).is_some_and(|t| !["done", "failed", "stopped", "undone"].contains(&t.s("status"))) && !on_it {
			let _ = self.tasks_set_status(task, "stopped", Some("Stopped by who handed it over"));
		}
	}

	// ── commands typed in the conversation ───────────────────────────────────

	/// The typed command, shown as the person's, and ZimmoOS's answer to it under it.
	pub fn chats_command_said(&mut self, agent: &str, typed: &str, name: &str, words: &str) -> Value {
		self.chats_add(agent, json!({ "kind": "user", "text": typed.trim(), "command": true }), true);
		self.chats_note(agent, "info", words);
		json!({ "handled": name })
	}

	/// A message that starts with "/": ZimmoOS's own commands are answered here; the rest are
	/// Claude's and go to it.
	pub fn chats_command(&mut self, agent_id: &str, text: &str) -> ZResult<Command> {
		static TYPED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^/([\w:-]+)\s*(.*)$").expect("a pattern"));
		let typed = text.trim();
		let Some(name) = TYPED.captures(typed).and_then(|c| c.get(1)).map(|m| m.as_str()) else { return Ok(Command::Claudes) };
		let Some(own) = COMMANDS.iter().find(|c| c.s("name") == name || c.list("aliases").iter().any(|a| a == name)).map(|c| c.s("name")) else { return Ok(Command::Claudes) };
		self.chats_open(agent_id)?;
		let agent = self.sessions_need(agent_id)?.clone();
		let said = |inner: &mut Inner, words: String| Ok(Command::Handled(inner.chats_command_said(agent_id, typed, own, &words)));
		match own {
			"help" => {
				let mut lines = vec!["You can type:".to_string()];
				lines.extend(self.chats_commands(agent_id).iter().take(40).map(|c| format!("/{}{}  {}", c.s("name"), c.opt_s("arg").filter(|a| !a.is_empty()).map(|a| format!(" <{a}>")).unwrap_or_default(), c.s("hint"))));
				lines.extend(["".to_string(), "@name at the start sends the message to another agent. While an agent works, Enter steers it and ⌘Enter queues the message for after.".to_string()]);
				said(self, lines.join("\n"))
			}
			"status" => {
				let account = self.claude_account_of(&agent).and_then(|a| self.claude_account(&a));
				let home = self.home();
				let reach = self.as_actor(&agent).capabilities.iter().map(|c| c.replacen(&home, "~", 1)).collect::<Vec<_>>().join(", ");
				let lines = [
					format!("{}{}", agent.s("name"), if agent.s("role").is_empty() { String::new() } else { format!(": {}", agent.s("role")) }),
					format!("Model {}, effort {}, mode {}", model_words(agent.opt_s("model")).unwrap_or("none (an outside agent signs in as it)".into()), agent.opt_s("effort").unwrap_or("the model's own"), mode_words(agent.opt_s("mode"))),
					format!("Account {}", match &account { Some(a) => format!("{}{}", a.opt_s("email").unwrap_or(a.s("id")), a.opt_s("plan").filter(|p| !p.is_empty()).map(|p| format!(", {p}")).unwrap_or_default()), None => "none signed in".into() }),
					format!("Reaches {reach}"),
					format!("Conversation {}", agent.opt_s("session").unwrap_or("not started")),
				];
				said(self, lines.join("\n"))
			}
			"cost" => {
				let usage = self.chats_meta(agent_id)["usage"].clone();
				if !usage.is_object() {
					return said(self, "Nothing has been spent yet: no turn has finished in this conversation.".into());
				}
				let (used, max, turns) = (usage.get("used").and_then(Value::as_f64), usage.get("max").and_then(Value::as_f64).filter(|m| *m != 0.0), usage.i("turns"));
				let mut lines = vec![match (used, max) {
					(Some(used), Some(max)) => format!("The conversation fills {}% of the model's window ({} of {} tokens).", (used / max * 100.0).round(), thousands(used as i64), thousands(max as i64)),
					_ => "No reading of the window yet.".to_string(),
				}];
				if let Some(cost) = usage.get("cost").and_then(Value::as_f64) {
					lines.push(format!("This session has cost about ${cost:.2} at API prices (a subscription is not billed by the token)."));
				}
				lines.push(format!("{turns} turn{} so far.", if turns == 1 { "" } else { "s" }));
				said(self, lines.join("\n"))
			}
			"new" => {
				self.chats_add(agent_id, json!({ "kind": "user", "text": typed, "command": true }), true);
				self.chats_reset(agent_id);
				Ok(Command::Handled(json!({ "handled": "new" })))
			}
			"login" => {
				self.chats_add(agent_id, json!({ "kind": "user", "text": typed, "command": true }), true);
				Ok(Command::Handled(json!({ "handled": "login", "open": "accounts" })))
			}
			"logout" => {
				let Some(account) = self.claude_account_of(&agent) else { return said(self, "No account is signed in.".into()) };
				self.chats_close(agent_id);
				Ok(Command::Logout { account, typed: typed.to_string() })
			}
			// "compact" is Claude's own command, sent to it as it is; listed here so it shows before the conversation has started
			_ => Ok(Command::Claudes),
		}
	}

	// ── new, rewind, fork ────────────────────────────────────────────────────

	pub fn chats_close(&mut self, agent: &str) {
		if self.chat(agent).is_none() {
			return;
		}
		if self.chats_state_of(agent) != "idle" {
			self.chats_stop(agent);
		}
		self.session_close(agent);
	}

	/// The transcript as it stands is put aside (kept, under another name), and what is named in
	/// `keep` stays.
	fn chats_put_aside(&mut self, agent: &str, keep: impl Fn(&Value) -> bool) -> Vec<Value> {
		let all = read_items(&self.db, agent);
		let aside = format!("chat-old/{agent}/{}", now());
		for item in &all {
			let _ = self.db.put_record(&aside, &item.i("n").to_string(), item);
			if !keep(item) {
				let _ = self.db.drop_record(&items_kind(agent), &item.i("n").to_string());
				let _ = self.db.drop_record(&tools_kind(agent), &item.i("n").to_string());
			}
		}
		all.into_iter().filter(|i| keep(i)).collect()
	}

	/// A new conversation: the agent forgets, its name, model, mode and reach stay. The old
	/// transcript is put aside.
	pub fn chats_reset(&mut self, agent: &str) {
		if self.chats_open(agent).is_err() {
			return;
		}
		self.chats_close(agent);
		self.sessions_update(agent, |a| set(a, "session", Value::Null));
		self.chats_put_aside(agent, |_| false);
		if let Some(chat) = self.chat(agent) {
			chat.items.clear();
			chat.first = None;
		}
		self.chats_meta_change(agent, |m| {
			set(m, "usage", Value::Null);
			set(m, "queue", json!([]));
			set(m, "held", false);
		});
		let mut told = json!({ "reset": true });
		if let Value::Object(standing) = self.chats_standing(agent) {
			for (k, v) in standing {
				told[k] = v;
			}
		}
		self.chats_tell(agent, told);
		self.chats_note(agent, "info", "A new conversation.");
	}

	/// One of the person's own messages, to go back to or to fork from.
	fn chats_own_message(&mut self, agent: &str, n: i64, or: &str) -> ZResult<Value> {
		self.chats_open(agent)?;
		self.chats_item(agent, n).filter(|i| i.s("kind") == "user" && !i.b("command")).cloned().ok_or_else(|| ZError::not_found(or))
	}

	// ── what the person changes while a conversation is open ─────────────────

	/// A change of model, effort, mode or account reaches the running process, and is noted in the
	/// conversation.
	pub fn chats_changed(&mut self, agent: &str, before: &Value, after: &Value) {
		if before["model"] != after["model"] {
			match model_words(after.opt_s("model")) {
				Some(name) => {
					self.chats_note(agent, "info", &format!("Model: {name}."));
					self.session_set_model(agent, after.opt_s("model"));
				}
				None => self.chats_close(agent),
			}
		}
		if before["effort"] != after["effort"] {
			self.chats_note(agent, "info", &format!("Effort: {}.", after.opt_s("effort").unwrap_or("the model's own")));
			self.session_set_effort(agent, after.opt_s("effort"));
		}
		if before["mode"] != after["mode"] {
			self.chats_note(agent, "info", &format!("Mode: {}.", mode_words(after.opt_s("mode"))));
			self.session_set_mode(agent, after.opt_s("mode").unwrap_or("edit"));
			// what a shell command may touch is fixed when the process starts: auto opens the whole home, so start again
			if (before.s("mode") == "auto") != (after.s("mode") == "auto") {
				self.chats_restart_when_idle(agent);
			}
		}
		if before["account"] != after["account"] {
			let account = self.claude_account_of(after).and_then(|a| self.claude_account(&a));
			let name = account.as_ref().and_then(|a| a.opt_s("email").or(a.opt_s("id"))).unwrap_or("none").to_string();
			self.chats_note(agent, "info", &format!("Account: {name}."));
			self.chats_restart_when_idle(agent);
		}
		if before["capabilities"] != after["capabilities"] {
			self.chats_restart_when_idle(agent);
		}
	}

	/// The process is let go once the turn is over; the next message starts one with the new
	/// settings, on the same conversation.
	pub(crate) fn chats_restart_when_idle(&mut self, agent: &str) {
		let Some(handle) = self.chat(agent).and_then(|c| c.session.as_ref()).map(|s| s.handle.clone()) else { return };
		let agent = agent.to_string();
		self.defer(move |core| {
			Box::pin(async move {
				loop {
					let done = core.with(|inner| {
						if inner.chat(&agent).and_then(|c| c.session.as_ref()).is_none_or(|s| s.handle != handle) {
							return true;
						}
						if inner.chats_state_of(&agent) != "idle" {
							return false;
						}
						inner.session_close(&agent);
						true
					});
					if done {
						return;
					}
					tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
				}
			})
		});
	}

	// ── limits ───────────────────────────────────────────────────────────────

	/// What Claude says about this account's limits: a warning once per window, and a plain line
	/// when it is refused.
	pub fn chats_limit(&mut self, agent: &str, account: &str, info: &Value) {
		let resets = epoch_ms(&info["resetsAt"]);
		let kind = info.opt_s("rateLimitType");
		let used = kind.and_then(|k| info["unifiedWindows"][k].get("utilization")).or(info.get("utilization")).and_then(Value::as_f64);
		let percent = used.map(|u| (u * if u <= 1.0 { 100.0 } else { 1.0 }).round() as i64);
		self.claude_note_limit(account, json!({ "status": info.opt_s("status").unwrap_or("allowed"), "window": kind, "percent": percent, "resets": resets, "at": now() }));
		let window = match kind.unwrap_or("") {
			"five_hour" => "5-hour",
			"seven_day" => "weekly",
			"seven_day_opus" => "weekly Opus",
			"seven_day_sonnet" => "weekly Sonnet",
			"overage" | "seven_day_overage_included" => "overage",
			_ => "usage",
		};
		let key = format!("{account}:{}:{}", kind.unwrap_or("undefined"), resets.map(|r| r.to_string()).unwrap_or_default());
		let Some(chat) = self.chat(agent) else { return };
		if info.s("status") == "allowed_warning" && chat.warned.as_deref() != Some(&key) {
			chat.warned = Some(key);
			let used = percent.map(|p| format!(" ({p}% used)")).unwrap_or_default();
			self.chats_note(agent, "warn", &format!("This account is close to its {window} limit{used}{}.", reset_words(resets)));
		} else if info.s("status") == "rejected" && chat.refused.as_deref() != Some(&key) {
			chat.refused = Some(key);
			let more = self.claude_list().list("accounts").len() > 1;
			let then = if more { "Pick another account in the model menu." } else { "Add another account in the model menu, or wait for the limit to lift." };
			self.chats_note(agent, "error", &format!("This account has reached its {window} limit{}. {then}", reset_words(resets)));
		}
	}

	// ── agents that sign in from outside, and what an agent says through the Core ──

	/// An agent's own tells and questions (notify_send) are part of its conversation too.
	pub fn chats_mirror(&mut self, notice: &Value) {
		let from = notice.s("from");
		if self.sessions.agents.get(from).is_none() || truthy(notice["data"].get("chat")) || !["done", "question", "error", "info"].contains(&notice.s("kind")) {
			return;
		}
		if self.chats_open(from).is_err() {
			return;
		}
		let question = notice.s("kind") == "question";
		// an agent the Core runs says these things in its own words already
		if self.chat(from).is_some_and(|c| c.session.is_some()) && !question {
			return;
		}
		if question {
			let mut item = json!({ "kind": "ask", "notice": notice["id"], "title": notice["title"] });
			if let Some(body) = notice.get("body") {
				item["body"] = body.clone();
			}
			item["actions"] = notice["actions"].clone();
			self.chats_add(from, item, true);
		} else {
			let text = [notice.s("title"), notice.s("body")].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n");
			self.chats_add(from, json!({ "kind": "assistant", "text": text }), true);
		}
	}

	/// The person's answer to an ask that was mirrored.
	pub fn chats_answered(&mut self, notice: &Value) {
		// an ask of a session's own: the session marks it
		if truthy(notice["data"].get("chat")) {
			return;
		}
		let action = notice["answer"].s("action");
		let label = notice.list("actions").iter().find(|a| a.s("id") == action).map(|a| a.s("label")).unwrap_or(action);
		let asked: Vec<(String, i64)> = self.agents.chats.open.iter().filter_map(|(agent, chat)| chat.items.iter().find(|i| i.s("kind") == "ask" && i["notice"] == notice["id"] && !truthy(i.get("answer"))).map(|i| (agent.clone(), i.i("n")))).collect();
		for (agent, n) in asked {
			self.chats_patch(&agent, n, json!({ "answer": { "action": action, "label": label } }));
		}
	}

	/// A message for an agent nothing runs here (it signs in from outside): it is kept in the
	/// transcript, and the agent hears of its task.
	pub fn chats_record(&mut self, agent: &str, text: &str, files: &[Value], task: Option<&str>) {
		if self.chats_open(agent).is_err() {
			return;
		}
		let mut item = json!({ "kind": "user", "text": text });
		if !files.is_empty() {
			item["files"] = json!(files);
		}
		item["task"] = json!(task);
		self.chats_add(agent, item, true);
	}

	/// One agent hands another a piece of work. `reply`: the answer comes back to the sender as a message.
	pub fn chats_deliver(&mut self, from: &Actor, to_id: &str, text: &str, reply: bool, parent: Option<&str>) -> ZResult<Value> {
		let to = self.sessions_need(to_id)?.clone();
		let (to_id, to_name) = (to.s("id"), to.s("name"));
		if to_id == from.id {
			return Err(ZError::invalid("An agent does not send itself work"));
		}
		let workspace = self.chats_workspace();
		let task = self.tasks_create(NewTask { title: &clip(text, 200), by: &from.id, worker: to_id, workspace: workspace.as_deref(), parent, ..Default::default() }).s("id").to_string();
		if reply {
			self.tasks_update(&task, |t| set(t, "replyTo", from.id.clone()));
			self.tasks_save(&task);
		}
		if to.opt_s("model").is_none_or(str::is_empty) {
			self.chats_record(to_id, text, &[], Some(&task));
			return Ok(json!({ "task": task, "delivered": false, "turn": "waiting", "note": format!("{to_name} is not run by ZimmoOS; it gets the task when it next signs in.") }));
		}
		self.chats_open(to_id)?;
		let busy = self.chats_state_of(to_id) != "idle";
		self.chats_say(to_id, text, &[], Some(&task), Some(&json!({ "id": from.id, "name": from.name })))?;
		let mut out = json!({ "task": task, "delivered": true, "turn": if busy { "running" } else { "started" } });
		if busy {
			out["note"] = json!(format!("{to_name} is working and reads this at its next step."));
		}
		Ok(out)
	}

	/// The answer to a piece of work one agent handed another goes back to the sender.
	fn chats_report(&mut self, agent: &str, task: &Value, status: &str, text: &str) {
		let Some(sender) = task.opt_s("replyTo").and_then(|s| self.sessions.agents.get(s)).filter(|s| !s.b("stopped") && !s.b("retired")).cloned() else { return };
		let Some(worker) = self.actor(agent) else { return };
		let words = format!("{} {} “{}”: {}", worker.name, if status == "done" { "finished" } else { "could not finish" }, clip(task.s("title"), 80), if text.is_empty() { "no words" } else { text });
		if sender.opt_s("model").is_some_and(|m| !m.is_empty()) {
			let workspace = self.chats_workspace();
			let follow_up = self.tasks_create(NewTask { title: &clip(&format!("Report from {}", worker.name), 200), by: &worker.id, worker: sender.s("id"), workspace: workspace.as_deref(), parent: task.opt_s("parent"), ..Default::default() }).s("id").to_string();
			let _ = self.chats_say(sender.s("id"), &words, &[], Some(&follow_up), Some(&json!({ "id": worker.id, "name": worker.name })));
		} else {
			let _ = self.notices_send(&worker, &json!({ "kind": "info", "title": clip(&words, 140), "task": task["id"], "priority": "quiet" }));
		}
	}

	// ── when the Core starts and stops ───────────────────────────────────────

	/// A turn that was cut by the Core stopping is taken up again: the agent is told what happened
	/// and goes on. Not twice within three minutes for one agent, so a crash at start does not loop.
	pub fn chats_wake(&mut self) {
		// an ask a session was waiting on when the Core stopped has nobody waiting for it any more
		let orphans: Vec<String> = self.notices_list().iter().filter(|n| truthy(n["data"].get("chat")) && !n.list("actions").is_empty() && !truthy(n.get("answer")) && !n.b("expired")).map(|n| n.s("id").to_string()).collect();
		for notice in orphans {
			self.notices_expire(&notice);
		}
		if self.claude_off() {
			return;
		}
		let mut delay = self.agents.chats.wake_delay;
		let agents: Vec<Value> = self.sessions.agents.values().filter(|a| a.opt_s("model").is_some_and(|m| !m.is_empty()) && !a.b("stopped") && !a.b("retired")).cloned().collect();
		for agent in agents {
			let agent_id = agent.s("id").to_string();
			if self.agents.chats.metas.get(&agent_id).is_none() || self.chats_open(&agent_id).is_err() {
				continue;
			}
			let meta = self.chats_meta(&agent_id).clone();
			let cut = meta["turn"].clone();
			let later = move |inner: &Inner, after: u64, then: Box<dyn FnOnce(&mut Inner) + Send>| {
				inner.defer(move |core: Arc<Core>| {
					Box::pin(async move {
						tokio::time::sleep(std::time::Duration::from_millis(after)).await;
						core.with(then);
					})
				});
			};
			if !cut.is_object() {
				// nothing was cut; what waited in the queue goes on unless it was held
				if !meta.list("queue").is_empty() && !meta.b("held") {
					let who = agent_id.clone();
					later(self, delay, Box::new(move |inner| inner.chats_next(&who)));
				}
				continue;
			}
			let open: Vec<String> = cut.strings("tasks").into_iter().filter(|t| self.tasks.get(t).is_some_and(|t| !OVER.contains(&t.s("status")))).collect();
			if now() - meta.i("woke") < 180_000 || open.is_empty() {
				for task in &open {
					let _ = self.tasks_set_status(task, "failed", Some(&format!("ZimmoOS restarted while {} was working on this. Ask again to have it done.", agent.s("name"))));
				}
				self.chats_meta_change(&agent_id, |m| set(m, "turn", Value::Null));
				continue;
			}
			self.chats_meta_change(&agent_id, |m| {
				set(m, "turn", Value::Null);
				set(m, "woke", now());
			});
			let (who, at) = (agent_id.clone(), cut.i("at"));
			later(
				self,
				delay,
				Box::new(move |inner| {
					inner.chats_add(&who, json!({ "kind": "notice", "level": "info", "text": "ZimmoOS restarted while this was being worked on. The agent was asked to go on." }), true);
					inner.chats_begin(&who);
					if let Some(turn) = inner.chat(&who).and_then(|c| c.turn.as_mut()) {
						turn.tasks = open;
					}
					inner.chats_persist_turn(&who);
					if let Err(err) = inner.chats_session(&who) {
						return inner.chats_failed(&who, &err.message);
					}
					let person = inner.sessions.person().map(|p| p.s("name").to_string()).unwrap_or_default();
					let words = format!("[From ZimmoOS, not from {person}] ZimmoOS restarted while you were working, {} ago. Your last step may not have finished: look at how things stand, then go on with what you were asked.", ago(at));
					inner.session_push(&who, &words, &uuid());
				}),
			);
			delay += 1500;
		}
	}

	pub fn chats_stop_all(&mut self) {
		let open: Vec<String> = self.agents.chats.open.keys().cloned().collect();
		for agent in open {
			self.session_close(&agent);
		}
	}

	/// Stop on an agent (the roster's button, or Stop for all): its turn ends and its queue is held.
	pub fn chats_agent_stopped(&mut self, agent: &str) {
		self.chats_stop(agent);
	}
}

// ── what waits on Claude: going back, forking ─────────────────────────────────

/// Asks Claude for a copy of the session that ends just before a message. None when the message
/// was the first: a fresh start.
async fn fork_before(core: &Arc<Core>, agent: &str, item: &Value) -> ZResult<Option<String>> {
	let found = core.with(|inner| -> ZResult<Option<(String, Value, std::path::PathBuf)>> {
		let record = inner.sessions_need(agent)?.clone();
		let Some(session) = record.opt_s("session").filter(|s| !s.is_empty()) else { return Ok(None) };
		let dir = inner.store.host(&format!("{}/Agents/{agent}", inner.home()))?;
		let account = inner.claude_account_of(&record);
		let env: Map<String, Value> = inner.claude_env(account.as_deref().or(Some(MACHINE))).into_iter().filter(|(k, _)| k == "CLAUDE_CONFIG_DIR").map(|(k, v)| (k, json!(v))).collect();
		Ok(Some((session.to_string(), Value::Object(env), dir)))
	})?;
	let Some((session, env, dir)) = found else { return Ok(None) };
	let messages = super::sidecar::request(core, json!({ "do": "messages", "env": env, "sessionId": session, "dir": dir })).await?;
	let uuids = messages.strings("uuids");
	let at = uuids.iter().position(|u| u == item.s("uuid")).ok_or_else(|| ZError::not_found("Claude no longer has that point of the conversation"))?;
	if at == 0 {
		return Ok(None);
	}
	let fork = super::sidecar::request(core, json!({ "do": "fork", "env": env, "sessionId": session, "dir": dir, "upTo": uuids[at - 1] })).await?;
	Ok(fork.opt_s("sessionId").map(str::to_string))
}

/// Goes back to before one of the person's messages: the conversation continues from there, and
/// the message's words are handed back for the composer. Files the agent changed since are not
/// touched; Undo on a task takes those back.
pub async fn rewind(core: &Arc<Core>, agent: &str, n: i64) -> ZResult<Value> {
	let item = core.with(|inner| {
		inner.chats_open(agent)?;
		if inner.chats_state_of(agent) != "idle" {
			return Err(ZError::invalid("Stop the agent before going back."));
		}
		inner.chats_own_message(agent, n, "Go back to one of your own messages")
	})?;
	let forked = fork_before(core, agent, &item).await?;
	core.with(|inner| {
		inner.chats_close(agent);
		inner.sessions_update(agent, |a| set(a, "session", json!(forked)));
		// the transcript is cut at the message; what came after is kept aside
		let kept = inner.chats_put_aside(agent, |i| i.i("n") < n);
		if let Some(chat) = inner.chat(agent) {
			chat.first = kept.first().map(|i| i.i("n"));
			chat.items = kept.into_iter().rev().take(KEEP).rev().collect();
		}
		let mut told = json!({ "reset": true });
		if let Value::Object(standing) = inner.chats_standing(agent) {
			for (k, v) in standing {
				told[k] = v;
			}
		}
		inner.chats_tell(agent, told);
		Ok(json!({ "text": item["text"], "files": item.get("files").filter(|f| f.is_array()).cloned().unwrap_or(json!([])) }))
	})
}

/// A new agent that starts from this conversation as it was before one of the person's messages.
pub async fn fork(core: &Arc<Core>, agent_id: &str, n: i64) -> ZResult<Value> {
	let item = core.with(|inner| inner.chats_own_message(agent_id, n, "Fork from one of your own messages"))?;
	let forked = fork_before(core, agent_id, &item).await?;
	core.with(|inner| {
		let agent = inner.sessions_need(agent_id)?.clone();
		let mut name = format!("{} 2", agent.s("name"));
		let mut i = 3;
		while inner.sessions.agents.get(&slug(&name)).is_some() {
			name = format!("{} {i}", agent.s("name"));
			i += 1;
		}
		let copy = inner.sessions_create_agent(NewAgent { name: &name, role: agent.s("role"), model: agent.opt_s("model").map(str::to_string), mode: agent.opt_s("mode").unwrap_or("edit"), capabilities: agent.strings("capabilities"), ..Default::default() })?;
		let copy_id = copy.s("id").to_string();
		inner.sessions_update(&copy_id, |a| {
			set(a, "effort", agent.get("effort").cloned().unwrap_or(Value::Null));
			set(a, "account", agent.get("account").cloned().unwrap_or(Value::Null));
			set(a, "session", json!(forked));
		});
		let kept: Vec<Value> = read_items(&inner.db, agent_id).into_iter().filter(|i| i.i("n") < n).collect();
		for item in &kept {
			let _ = inner.db.put_record(&items_kind(&copy_id), &item.i("n").to_string(), item);
		}
		inner.chats_open(&copy_id)?;
		if let Some(other) = inner.chat(&copy_id) {
			other.first = kept.first().map(|i| i.i("n"));
			other.last = kept.last().map(|i| i.i("n")).unwrap_or(0);
			other.items = kept.into_iter().rev().take(KEEP).rev().collect();
		}
		inner.chats_note(&copy_id, "info", &format!("Forked from {}.", agent.s("name")));
		inner.sessions_changed();
		Ok(json!({ "agent": copy_id, "text": item["text"] }))
	})
}
