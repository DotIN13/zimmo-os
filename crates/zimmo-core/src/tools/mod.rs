//! The calls: every way an agent or the shell asks the Core for something (spec §10.3).
//!
//! One table. What each tool is (its words, the permission verb it goes through, who may call it,
//! its input) is read from `contracts/tools.json`, the one source the shell and the suites read too;
//! this module binds each name to the code that runs it. `tools/list`, `session_capabilities` and
//! the shell's own calls are all read from the table, so "not supported" and "not allowed" are
//! different answers (E5).
//!
//! A tool runs in one of two ways: alone inside the Core's lock, start to finish (most of them), or
//! as a call that may wait (for the person, for an event, for the network) and takes the lock only
//! for the moments it reads or changes something.

use crate::can::{rule_for, Actor, Resource, RULES};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::notices::Confirm;
use crate::util::{now, sha256_hex, truthy, Rec};
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};

mod agent;
mod files;
#[cfg(feature = "desktop")]
mod keys;
mod notify;
mod session;
#[cfg(feature = "desktop")]
mod share;
pub mod skills;
mod work;

pub use zimmo_protocol::PROTOCOL;

/// What a call carries besides its input.
#[derive(Debug, Clone, Default)]
pub struct Ctx {
	/// Where the call came from: `{ address, port }`, or `{ address: "shell" }`.
	pub from: Value,
	/// The caller's own id for the call (JSON-RPC's), for the call log.
	pub request: Value,
	/// The task the call belongs to, settled before the tool runs.
	pub task: Option<String>,
}

impl Ctx {
	pub fn task(&self) -> Option<&str> {
		self.task.as_deref()
	}
}

pub type Waiting = Pin<Box<dyn Future<Output = ZResult<Value>> + Send>>;
pub type Sync = fn(&mut Inner, &Actor, &Value, &Ctx) -> ZResult<Value>;
pub type Keyless = fn(&mut Inner, Option<&Actor>, &Value, &Ctx) -> ZResult<Value>;
pub type Waits = fn(Arc<Core>, Option<Actor>, Value, Ctx) -> Waiting;

#[derive(Clone, Copy)]
pub enum Run {
	/// Runs alone inside the lock.
	Sync(Sync),
	/// The same, and may be called before sign-in.
	Keyless(Keyless),
	/// May wait; takes the lock itself when it needs it.
	Waits(Waits),
	/// In the contract, not bound to code in this Core.
	Missing,
}

pub struct Tool {
	pub name: String,
	pub group: String,
	pub about: String,
	pub verb: Option<String>,
	/// "any", or "person" for the person's own.
	pub who: String,
	pub keyless: bool,
	/// In the spec, belonging to a later milestone: listed, and refuses.
	pub later: Option<String>,
	pub input: Value,
	pub run: Run,
}

/// What each file of tools fills in.
pub struct Registry(IndexMap<String, Tool>);

impl Registry {
	fn bind(&mut self, name: &str, run: Run) {
		match self.0.get_mut(name) {
			Some(tool) => tool.run = run,
			None => panic!("{name} is bound to code but is not in contracts/tools.json"),
		}
	}
	pub fn sync(&mut self, name: &str, run: Sync) {
		self.bind(name, Run::Sync(run));
	}
	pub fn keyless(&mut self, name: &str, run: Keyless) {
		self.bind(name, Run::Keyless(run));
	}
	pub fn waits(&mut self, name: &str, run: Waits) {
		self.bind(name, Run::Waits(run));
	}
}

/// May this tool wait (for the person, for an event, for another machine)? The others run at once,
/// alone inside the Core's lock.
pub fn may_wait(name: &str) -> bool {
	TOOLS.get(name).is_none_or(|tool| matches!(tool.run, Run::Waits(_)))
}

pub static TOOLS: LazyLock<IndexMap<String, Tool>> = LazyLock::new(|| {
	let contract: Value = serde_json::from_str(include_str!("../../../../contracts/tools.json")).expect("contracts/tools.json is JSON");
	let mut registry = Registry(
		contract
			.list("tools")
			.iter()
			.map(|t| {
				let tool = Tool {
					name: t.s("name").into(),
					group: t.s("group").into(),
					about: t.s("about").into(),
					verb: t.opt_s("verb").map(Into::into),
					who: t.opt_s("who").unwrap_or("any").into(),
					keyless: t.b("keyless"),
					later: t.opt_s("later").map(Into::into),
					input: t["input"].clone(),
					run: Run::Missing,
				};
				(tool.name.clone(), tool)
			})
			.collect(),
	);
	session::bind(&mut registry);
	files::bind(&mut registry);
	work::bind(&mut registry);
	notify::bind(&mut registry);
	#[cfg(feature = "desktop")]
	share::bind(&mut registry);
	agent::bind(&mut registry);
	#[cfg(feature = "desktop")]
	keys::bind(&mut registry);
	skills::bind(&mut registry);
	crate::desk::bind(&mut registry);
	crate::agents::bind(&mut registry);
	crate::packages::bind(&mut registry);
	crate::backends::bind(&mut registry);
	registry.0
});

/// May this actor hear this event? The person hears everything; an agent what it may read.
pub fn hears(inner: &Inner, actor: &Actor, e: &Value) -> bool {
	if actor.is_person() {
		return true;
	}
	let kind = e.s("type");
	if kind.starts_with("shell.") {
		return false;
	}
	let reads = |p: Option<&str>| {
		let mut awake = actor.clone();
		awake.stopped = false;
		p.is_some_and(|p| !p.is_empty() && inner.can(&awake, "file.read", &Resource::path(p)).ok())
	};
	match kind {
		"ui.action" | "notification.answered" => e.s("to") == actor.id,
		"task.changed" => e["value"].s("worker") == actor.id || e["value"].s("by") == actor.id,
		"state.changed" => reads(e.opt_s("file")),
		"file.changed" => reads(e.opt_s("path")),
		"window.opened" | "window.arranged" => reads(e["window"].opt_s("file")),
		"window.closed" => reads(e.opt_s("file")),
		_ => true,
	}
}

/// Coarsely: may this actor use this tool at all, and what would it need?
pub fn allowed(inner: &Inner, actor: &Actor, tool: &Tool) -> Value {
	let Some(verb) = &tool.verb else { return json!({ "allowed": true }) };
	let rule = rule_for(verb, &actor.kind).unwrap_or("no");
	if rule == "no" {
		return json!({ "allowed": false, "why": inner.can(actor, verb, &Resource::none()).message() });
	}
	if rule == "ask" {
		return json!({ "allowed": true, "needs": "the person's press each time, or a standing grant" });
	}
	if let Some(name) = rule.strip_prefix("cap:") {
		let has = actor.capabilities.iter().any(|c| c == name || c.starts_with(&format!("{name}:")));
		return json!({ "allowed": has, "needs": format!("{name}:<{}>", RULES["capabilities"][name].opt_s("arg").unwrap_or("…")) });
	}
	if rule == "own" { json!({ "allowed": true, "needs": "only what you made" }) } else { json!({ "allowed": true }) }
}

/// The tools a key may use, as MCP lists them.
pub fn tools_for(inner: &Inner, actor: Option<&Actor>) -> Vec<&'static Tool> {
	TOOLS
		.values()
		.filter(|t| {
			t.later.is_none()
				&& t.who != "person"
				&& match actor {
					None => t.keyless,
					Some(actor) => allowed(inner, actor, t)["allowed"] == true,
				}
		})
		.collect()
}

fn base36(mut n: u128) -> String {
	if n == 0 {
		return "0".into();
	}
	let mut out = vec![];
	while n > 0 {
		out.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
		n /= 36;
	}
	out.reverse();
	String::from_utf8(out).unwrap_or_default()
}

fn preview(args: &Value) -> String {
	let text = args.to_string();
	if text.chars().count() > 160 { format!("{}…", text.chars().take(157).collect::<String>()) } else { text }
}

impl Inner {
	/// Every call and every person action is written down as it happens, refusals too (spec §11.2).
	fn log_call(&mut self, entry: &Value, outcome: Value) {
		self.call_seq += 1;
		let at = now();
		let call_id = format!("c{}{}", base36(at as u128), base36(self.call_seq as u128));
		let mut line = json!({ "id": call_id, "at": at });
		for (k, v) in entry.as_object().into_iter().flatten().chain(outcome.as_object().into_iter().flatten()) {
			line[k] = v.clone();
		}
		let ok = line.b("ok");
		if let Err(e) = self.db.put_call(&call_id, at, line.opt_s("actor"), line.opt_s("task"), line.s("tool"), ok, &line) {
			eprintln!("[core] a call could not be logged: {e}");
		}
		self.monitor_saw(&line);
	}

	/// The call log, for `log_query` and each task's "what did Scout do?".
	pub fn calls_query(&self, task: Option<&str>, actor: Option<&str>, since: Option<i64>, limit: Option<i64>) -> Vec<Value> {
		self.db.calls(task, actor, since, limit.unwrap_or(200)).unwrap_or_default()
	}

	/// The one question ask first puts to the person for a task: may this agent make changes for it?
	fn ask_first(&mut self, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let waiting = self.notices_list().into_iter().find(|n| n["data"].s("allow") == "changes" && n.s("about") == actor.id && n.opt_s("task") == task && !truthy(n.get("answer")));
		if let Some(n) = waiting {
			return Ok(n);
		}
		let title = task.and_then(|t| self.tasks.get(t)).map(|t| t.s("title").chars().take(60).collect::<String>());
		let (agent, task_owned, by) = (actor.id.clone(), task.map(str::to_string), self.sessions.person().map(|p| p.s("id").to_string()).unwrap_or_default());
		self.notices_confirm(
			actor,
			Confirm {
				title: match &title {
					Some(title) => format!("Let {} make changes for “{title}”?", actor.name),
					None => format!("Let {} make changes?", actor.name),
				},
				body: format!("{} is on ask first. Yes lasts {}; each change can still be undone.", actor.name, if title.is_some() { "for this task" } else { "ten minutes" }),
				allow: "changes",
				task,
				yes: if title.is_some() { "Allow for this task" } else { "Allow" },
				no: "Not now",
				kind: "confirm",
				run: Box::new(move |inner| {
					let until = if task_owned.is_some() { None } else { Some(now() + 600_000) };
					Ok(inner.notices_add_grant(&agent, "changes", task_owned.as_deref(), until, &by))
				}),
			},
		)
	}
}

enum Phase {
	Done(Value),
	Later(Waits),
}

/// Runs one call for an actor: finds the tool, checks who may call it and whether they are stopped,
/// settles the task, runs it, and writes the call log, refusals included. Answers
/// `{ ok: true, result }` or `{ ok: false, error: { code, message, … } }`.
pub async fn call(core: &Arc<Core>, actor: Option<Actor>, name: &str, args: Value, mut ctx: Ctx) -> Value {
	let started = now();
	let args = if args.is_null() { json!({}) } else { args };
	let mut entry = json!({
		"actor": actor.as_ref().map(|a| a.id.clone()),
		"key": actor.as_ref().and_then(|a| a.key.clone()),
		"request": ctx.request,
		"task": null,
		"tool": name,
		"input": &sha256_hex(args.to_string())[..12],
		"preview": preview(&args),
	});

	let first = core.with(|inner| -> ZResult<Phase> {
		let tool = TOOLS.get(name).ok_or_else(|| ZError::not_found(format!("There is no tool \"{name}\"")))?;
		if actor.is_none() && !tool.keyless {
			return Err(ZError::no_key("Sign in first: session_login, then session_wait"));
		}
		if let Some(milestone) = &tool.later {
			return Err(ZError::new("not_supported", format!("{name} is in the spec but not built yet (milestone {milestone})")));
		}
		if let Some(actor) = &actor {
			if actor.stopped && name != "session_status" {
				return Err(ZError::new("stopped", format!("{} is stopped: the person pressed Stop. Wait for Resume", actor.name)));
			}
			// rules that need no resource are settled here; the rest are checked by the tool, per file
			if let Some(verb) = &tool.verb {
				if matches!(rule_for(verb, &actor.kind), Some("no") | None) {
					inner.must(actor, verb, &Resource::none())?;
				}
			}
			if tool.who == "person" && !actor.is_person() {
				return Err(ZError::no_capability(format!("{name} is the person's own")));
			}
			ctx.task = inner.tasks_resolve(actor, args.opt_s("task"))?;
			entry["task"] = json!(ctx.task);
			// the agent's mode (ask first, plan only): see can.rs
			let names_file = ["path", "file", "from", "to", "folder"].iter().any(|k| args.get(*k).is_some_and(Value::is_string));
			inner.mode_first(actor, tool.verb.as_deref(), ctx.task(), names_file).into_result()?;
		}
		for key in tool.input.list("required") {
			let key = key.as_str().unwrap_or_default();
			if args.get(key).is_none() {
				return Err(ZError::invalid(format!("{name} needs \"{key}\"")));
			}
		}
		inner.call_task = ctx.task.clone();
		let ran = match (tool.run, &actor) {
			(Run::Sync(run), Some(actor)) => run(inner, actor, &args, &ctx).map(Phase::Done),
			(Run::Keyless(run), actor) => run(inner, actor.as_ref(), &args, &ctx).map(Phase::Done),
			(Run::Waits(run), _) => Ok(Phase::Later(run)),
			(Run::Sync(_), None) => Err(ZError::no_key("Sign in first: session_login, then session_wait")),
			(Run::Missing, _) => Err(ZError::new("not_supported", format!("{name} is not built in this Core yet"))),
		};
		inner.call_task = None;
		ran
	});
	let result = match first {
		Ok(Phase::Done(value)) => Ok(value),
		Ok(Phase::Later(run)) => run(core.clone(), actor.clone(), args.clone(), ctx.clone()).await,
		Err(e) => Err(e),
	};

	core.with(|inner| match result {
		Ok(result) => {
			let result = if result.is_null() { json!({}) } else { result };
			let mut outcome = json!({ "ok": true, "ms": now() - started });
			if let Some(rev) = result.get("rev").or(result.get("version")).filter(|r| !r.is_null()) {
				outcome["produced"] = json!({ "file": result.get("path").or(result.get("file")).cloned().unwrap_or(Value::Null), "rev": rev });
			}
			inner.log_call(&entry, outcome);
			json!({ "ok": true, "result": result })
		}
		Err(mut err) => {
			if err.code == "internal" {
				eprintln!("[core] {name} failed: {}", err.message);
			}
			// ask first: the person is asked once for the task; the agent waits for the press and tries again
			if let (Some("changes"), Some(actor)) = (err.extra.get("ask").and_then(Value::as_str), &actor) {
				err.extra.clear();
				if let Ok(n) = inner.ask_first(actor, entry.opt_s("task")) {
					err.extra.insert("notification".into(), n["id"].clone());
					err.message = format!("{} Wait for the answer with notify_wait {{ id: \"{}\" }}, then make the same call again. If the answer is no, stop and say so.", err.message, n.s("id"));
				}
			}
			inner.log_call(&entry, json!({ "ok": false, "code": err.code, "message": err.message, "ms": now() - started }));
			json!({ "ok": false, "error": err.to_value() })
		}
	})
}

impl Core {
	/// Runs something on the Core's state as part of a call: what it does without naming a task
	/// belongs to the call's.
	pub fn with_task<T>(&self, ctx: &Ctx, f: impl FnOnce(&mut Inner) -> T) -> T {
		self.with(|inner| {
			inner.call_task = ctx.task.clone();
			let out = f(inner);
			inner.call_task = None;
			out
		})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The contract and this Core's code name the same tools: what is still unbound is listed here,
	/// and the list only ever shrinks.
	#[test]
	#[cfg(feature = "desktop")]
	fn every_tool_of_the_contract_is_bound_or_named_as_missing() {
		let missing: Vec<&str> = TOOLS.values().filter(|t| t.later.is_none() && matches!(t.run, Run::Missing)).map(|t| t.name.as_str()).collect();
		let expected: Vec<&str> = include_str!("missing.txt").lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).collect();
		assert_eq!(missing, expected, "update src/tools/missing.txt when a tool is bound");
	}
}
