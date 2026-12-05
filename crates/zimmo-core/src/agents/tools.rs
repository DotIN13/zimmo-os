//! The calls of this part of the Core (spec §10.3): the composer, a conversation with an agent,
//! the Claude accounts agents spend, and one agent to another.

use super::chats::{self, Command};
use super::claude::{self, MACHINE};
use crate::can::{Actor, Resource};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::tasks::NewTask;
use crate::tools::{Ctx, Registry, Waiting};
use crate::util::{clip, Rec};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock};

pub fn bind(r: &mut Registry) {
	r.waits("task_create", task_create);
	r.sync("chat_get", chat_get);
	r.sync("chat_tool", chat_tool);
	r.sync("chat_queue", chat_queue);
	r.sync("chat_stop", chat_stop);
	r.sync("chat_new", chat_new);
	r.waits("chat_rewind", chat_rewind);
	r.waits("chat_fork", chat_fork);
	r.waits("account_list", account_list);
	r.waits("account_add", account_add);
	r.waits("account_code", account_code);
	r.waits("account_use", account_use);
	r.sync("agent_list", agent_list);
	r.sync("agent_send", agent_send);
	r.waits("agent_wait", agent_wait);
	r.sync("agent_stop", agent_stop);
}

fn signed_in(actor: Option<Actor>) -> ZResult<Actor> {
	actor.ok_or_else(|| ZError::no_key("Sign in first: session_login, then session_wait"))
}

// ── the composer ──────────────────────────────────────────────────────────────

/// What the composer came to: an answer, or a sign-out that waits on the `claude` program.
enum Composed {
	Done(Value),
	Logout { worker: String, account: String, typed: String },
}

fn task_create(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let person = signed_in(actor)?;
		match core.with_task(&ctx, |inner| compose(inner, &person, &args))? {
			Composed::Done(out) => Ok(out),
			Composed::Logout { worker, account, typed } => {
				if account == MACHINE {
					let (binary, env) = core.with(|inner| (inner.claude_executable(), inner.claude_env(Some(MACHINE))));
					claude::run(binary, env, &["auth", "logout"], 15_000).await;
					claude::check(&core, true).await;
				} else {
					claude::forget(&core, &account).await?;
				}
				core.with(|inner| inner.chats_command_said(&worker, &typed, "logout", "Signed out."));
				Ok(json!({ "worker": worker, "command": "logout" }))
			}
		}
	})
}

/// The composer: one message for one agent. `to` names the agent (the composer's own choice), or
/// the message starts with @name; with neither it goes to the agent whose role fits best. It
/// becomes a task, so what the agent changes for it is logged and undone together.
///
///   an agent the Core runs   the message goes into its conversation: it starts a turn, steers the
///                            running one, or with `when: "queue"` waits for the turn to end
///   an agent from outside    the task waits for it to sign in and pick it up
///
/// A message that starts with "/" is a command (chats.rs); ZimmoOS's own are answered without a task.
fn compose(inner: &mut Inner, person: &Actor, args: &Value) -> ZResult<Composed> {
	static AT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^@([\w-]+)\s+").expect("a pattern"));
	static WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new("[a-z]{4,}").expect("a pattern"));
	let mut request = args.s("text").trim().to_string();
	let attached = attachments(inner, person, args)?;
	if request.is_empty() && attached.is_empty() {
		return Err(ZError::invalid("Say what you want done"));
	}
	let roster: Vec<Value> = inner.sessions_roster().into_iter().filter(|a| !a.b("stopped")).collect();
	let to = args.opt_s("to").filter(|t| !t.is_empty());
	let mut worker = to.and_then(|to| roster.iter().find(|a| a.s("id") == to)).cloned();
	if let (Some(to), None) = (to, &worker) {
		return Err(ZError::not_found(match inner.sessions.agents.get(to) {
			Some(agent) => format!("{} is stopped. Press Resume to let it go on.", agent.s("name")),
			None => format!("No agent \"{to}\" is here"),
		}));
	}
	if let Some(at) = AT.captures(&request) {
		let (whole, name) = (at[0].len(), at[1].to_lowercase());
		worker = Some(roster.iter().find(|a| a.s("id") == name || a.s("name").to_lowercase() == name).cloned().ok_or_else(|| ZError::not_found(format!("No agent called {} is here", &at[1])))?);
		request = request[whole..].to_string();
	}
	let mut routed = false;
	if worker.is_none() {
		routed = true;
		let lower = request.to_lowercase();
		let words: Vec<&str> = WORDS.find_iter(&lower).map(|m| m.as_str()).collect();
		let tasks = inner.tasks_list();
		let score = |a: &Value| {
			let open = tasks.iter().filter(|t| t.s("worker") == a.s("id") && ["asked", "working", "waiting"].contains(&t.s("status"))).count() as i64;
			let role = a.s("role").to_lowercase();
			WORDS.find_iter(&role).filter(|w| words.contains(&w.as_str())).count() as i64 * 3 - open + i64::from(a.b("signedIn"))
		};
		let mut best: Option<(&Value, i64)> = None;
		for a in roster.iter().filter(|a| a.b("signedIn") || a.b("model")) {
			let mine = score(a);
			if best.is_none_or(|(_, top)| mine > top) {
				best = Some((a, mine));
			}
		}
		worker = best.map(|(a, _)| a).or(roster.iter().find(|a| a.s("id") == "zimmo")).or(roster.first()).cloned();
	}
	let worker = worker.ok_or_else(|| ZError::not_found("There is no agent to take this. Make one from the composer, or sign one in over MCP"))?;
	let (worker_id, worker_name) = (worker.s("id"), worker.s("name"));
	let runs = worker.b("model") && !inner.claude_off();

	if runs && request.starts_with('/') {
		match inner.chats_command(worker_id, &request)? {
			Command::Claudes => {}
			Command::Handled(done) => {
				let mut out = json!({ "worker": worker_id, "command": done["handled"] });
				if let Some(open) = done.get("open") {
					out["open"] = open.clone();
				}
				return Ok(Composed::Done(out));
			}
			Command::Logout { account, typed } => return Ok(Composed::Logout { worker: worker_id.to_string(), account, typed }),
		}
	}
	if runs && args.opt_s("when") == Some("queue") {
		inner.chats_queue(worker_id, "add", &request, &attached, None)?;
		return Ok(Composed::Done(json!({ "worker": worker_id, "queued": true })));
	}

	let title = if request.is_empty() { attached.iter().map(|f| f.s("name")).collect::<Vec<_>>().join(", ") } else { request.clone() };
	let workspace = inner.desk_describe(None).opt_s("current").map(str::to_string);
	let task = inner.tasks_create(NewTask { title: &title, by: &person.id, worker: worker_id, workspace: workspace.as_deref(), ..Default::default() }).s("id").to_string();
	// a file handed to the agent with the message may be read by it for this task
	for file in &attached {
		inner.notices_add_grant(worker_id, &format!("fs.read:{}", file.s("path")), Some(&task), None, &person.id);
	}
	let mut steered = false;
	if runs {
		steered = inner.chats_say(worker_id, &request, &attached, Some(&task), None)?.b("steered");
	} else {
		inner.chats_record(worker_id, &request, &attached, Some(&task));
	}
	let waiting = !runs && !worker.b("signedIn");
	if routed || waiting {
		let core = inner.core_actor();
		let mut spec = json!({ "kind": "info", "title": format!("{worker_name} took “{}”", clip(&request, 60)), "about": worker_id, "task": task, "priority": "normal", "free": true });
		if waiting {
			spec["body"] = json!(format!("Nothing runs {worker_name} yet, so the task waits. Give it a model in the composer, or sign an agent in as {worker_name} over MCP."));
		}
		inner.notices_send(&core, &spec)?;
	}
	let mut out = json!({ "task": task, "worker": worker_id, "routed": routed, "waiting": waiting });
	if steered {
		out["steered"] = json!(true);
	}
	Ok(Composed::Done(out))
}

/// The files sent along with a message: each must be one the person can read. The agent is told
/// where it is.
fn attachments(inner: &Inner, person: &Actor, args: &Value) -> ZResult<Vec<Value>> {
	let mut out = vec![];
	for f in args.list("files").iter().take(10) {
		let p = inner.store.norm(f.as_str().or(f.opt_s("path")).unwrap_or(""))?;
		inner.must(person, "file.read", &Resource::path(&p))?;
		if !inner.store.exists(&p) {
			return Err(ZError::not_found(format!("No file at {p}")));
		}
		out.push(json!({ "path": p, "name": p.rsplit('/').next().unwrap_or(""), "host": inner.store.host(&p)? }));
	}
	Ok(out)
}

// ── conversations with the agents the Core runs (chats.rs) ────────────────────

fn chat_get(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.chats_view(args.s("agent"), args.get("before").and_then(Value::as_i64), args.get("limit").and_then(Value::as_i64))
}

fn chat_tool(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.chats_tool_output(args.s("agent"), args.i("item"))
}

fn chat_queue(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let attached = attachments(inner, actor, args)?;
	inner.chats_queue(args.s("agent"), args.s("action"), args.s("text"), &attached, args.opt_s("item"))
}

fn chat_stop(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	Ok(inner.chats_stop(args.s("agent")))
}

fn chat_new(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.chats_open(args.s("agent"))?;
	inner.chats_reset(args.s("agent"));
	Ok(json!({ "reset": true }))
}

fn chat_rewind(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move { chats::rewind(&core, args.s("agent"), args.i("item")).await })
}

fn chat_fork(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move { chats::fork(&core, args.s("agent"), args.i("item")).await })
}

// ── the Claude accounts agents spend (claude.rs) ──────────────────────────────

fn account_list(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move { Ok(claude::check(&core, args["check"] == json!(true)).await) })
}

fn account_add(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move { claude::sign_in(&core, args.opt_s("method").unwrap_or("subscription")).await })
}

fn account_code(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move {
		if args.b("cancel") {
			core.with(|inner| inner.claude_cancel_sign_in());
			return Ok(json!({ "cancelled": true }));
		}
		let account = claude::finish_sign_in(&core, args.s("code")).await?;
		Ok(json!({ "account": account["id"], "email": account.get("email").cloned().unwrap_or(Value::Null) }))
	})
}

fn account_use(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move {
		let account = args.s("account");
		if args.b("forget") {
			claude::forget(&core, account).await?;
			return Ok(json!({ "forgot": account }));
		}
		core.with(|inner| {
			if inner.claude_account(account).is_none() {
				return Err(ZError::not_found("No such account"));
			}
			if let Some(agent) = args.opt_s("agent").filter(|a| !a.is_empty()) {
				inner.sessions_update_agent(agent, &json!({ "account": account }))?;
				return Ok(json!({ "agent": agent, "account": account }));
			}
			inner.claude_use(account)?;
			Ok(json!({ "active": account }))
		})
	})
}

// ── one agent to another ──────────────────────────────────────────────────────

fn agent_list(inner: &mut Inner, actor: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	let agents: Vec<Value> = inner.sessions_roster().iter().filter(|a| a.s("id") != actor.id).map(|a| json!({ "id": a["id"], "name": a["name"], "role": a["role"], "status": a["status"], "runs": a.b("model") })).collect();
	Ok(json!({ "agents": agents }))
}

fn agent_send(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let to = args.s("to");
	let known = inner.sessions_roster().iter().find(|a| a.s("id") == to || a.s("name").to_lowercase() == to.to_lowercase()).map(|a| a.s("id").to_string());
	inner.chats_deliver(actor, known.as_deref().unwrap_or(to), args.s("text"), args["reply"] == json!(true), ctx.task())
}

/// Stops a piece of work this agent handed to another. Only its own: a task someone else handed
/// over is not found, as it is for agent_wait.
fn agent_stop(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let id = args.s("id");
	let task = inner.tasks_get(id).filter(|t| t.s("by") == actor.id).cloned().ok_or_else(|| ZError::not_found("No such task handed over by you"))?;
	if ["done", "failed", "stopped", "undone"].contains(&task.s("status")) {
		return Ok(json!({ "task": id, "stopped": false, "status": task["status"], "note": "It was already over." }));
	}
	inner.chats_stop_task(task.s("worker"), id);
	let status = inner.tasks_get(id).map(|t| t["status"].clone()).unwrap_or(Value::Null);
	Ok(json!({ "task": id, "stopped": true, "status": status }))
}

fn agent_wait(core: Arc<Core>, actor: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move {
		let actor = signed_in(actor)?;
		let id = args.s("id");
		let look = || core.with(|inner| inner.tasks_get(id).filter(|t| t.s("by") == actor.id).cloned());
		let over = |t: &Value| ["done", "failed", "stopped", "undone"].contains(&t.s("status"));
		let mut task = look().ok_or_else(|| ZError::not_found("No such task handed over by you"))?;
		let seconds = args.get("wait").and_then(Value::as_f64).unwrap_or(50.0).clamp(0.0, 60.0);
		let end = tokio::time::Instant::now() + std::time::Duration::from_millis((seconds * 1000.0) as u64);
		while !over(&task) && tokio::time::Instant::now() < end {
			tokio::time::sleep(std::time::Duration::from_millis(200)).await;
			task = look().ok_or_else(|| ZError::not_found("No such task handed over by you"))?;
		}
		Ok(json!({ "task": task["id"], "status": task["status"], "over": over(&task), "result": task.get("result").cloned().unwrap_or(Value::Null) }))
	})
}
