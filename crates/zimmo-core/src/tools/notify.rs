//! Telling and asking the person, and their answers (spec §7).

use super::{Ctx, Registry, Waiting};
use crate::can::{Actor, Resource};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::notices::CORE_ASKS;
use crate::util::{now, unset, Rec};
use serde_json::{json, Value};
use std::sync::Arc;

pub fn bind(r: &mut Registry) {
	r.sync("notify_send", send);
	r.waits("notify_wait", wait);
	r.sync("notify_list", list);
	r.sync("notify_answer", answer);
}

fn send(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let kind = args.s("kind");
	if CORE_ASKS.contains(&kind) {
		return Err(ZError::no_capability(format!("Only ZimmoOS itself sends \"{kind}\" asks; use kind \"question\" to ask the person something")));
	}
	if actor.kind == "app" && kind == "question" {
		return Err(ZError::no_capability("Apps may send tells, not questions"));
	}
	// a tell that follows the agent's own change within a minute carries an Undo of that change
	let undo = inner.last_change.get(&actor.id).filter(|last| ["info", "done"].contains(&kind) && last.opt_s("task") == ctx.task() && now() - last.i("at") < 60_000).map(|last| json!({ "path": last["path"], "rev": last["rev"] }));
	let actions = if kind == "question" {
		args.get("actions").cloned().unwrap_or(Value::Null)
	} else if undo.is_some() {
		json!([{ "id": "undo", "label": "Undo" }])
	} else {
		Value::Null
	};
	let n = inner.notices_send(
		actor,
		&json!({
			"kind": kind,
			"title": args["title"],
			"body": args["body"],
			"actions": actions,
			"link": args["link"],
			"priority": args["priority"],
			"task": ctx.task,
			"data": undo.map(|undo| json!({ "undo": undo })),
		}),
	)?;
	if let Some(task) = ctx.task() {
		let title = args.s("title");
		match kind {
			"progress" => inner.tasks_step(Some(task), title, &actor.id),
			"question" => drop(inner.tasks_set_status(task, "waiting", None)?),
			"done" => drop(inner.tasks_set_status(task, "done", Some(title))?),
			"error" => drop(inner.tasks_set_status(task, "failed", Some(title))?),
			_ => {}
		}
	}
	Ok(json!({ "id": n["id"] }))
}

/// A long poll for one answer.
fn wait(core: Arc<Core>, actor: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key("Sign in first: session_login, then session_wait")) };
		let id = args.s("id").to_string();
		let ready = core.with(|inner| -> ZResult<Option<Value>> {
			let n = inner.notices_get(&id).ok_or_else(|| ZError::not_found("No such notification"))?;
			let owner = n.opt_s("about").unwrap_or(n.s("from")).to_string();
			inner.must(&actor, "notify.read", &Resource::owner(owner))?;
			inner.notices_waited(&id)
		})?;
		if let Some(done) = ready {
			return Ok(done);
		}
		let seconds = args.get("wait").and_then(Value::as_f64).unwrap_or(50.0).clamp(0.0, 60.0);
		let waited = core.wait_for((seconds * 1000.0) as u64, |inner| inner.notices_waited(&id).ok().flatten()).await;
		Ok(waited.unwrap_or(json!({ "answered": false, "expired": false })))
	})
}

fn list(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let since = args.get("since").and_then(Value::as_i64).filter(|s| *s != 0);
	let notifications: Vec<Value> = inner
		.notices_list()
		.into_iter()
		.filter(|n| (actor.is_person() || n.s("from") == actor.id || n.s("about") == actor.id) && since.is_none_or(|s| n.i("created") >= s))
		.map(|mut n| {
			unset(&mut n, "data");
			n
		})
		.collect();
	Ok(json!({ "notifications": notifications }))
}

fn answer(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	if let Some(dnd) = args.get("dnd").filter(|d| !d.is_null()) {
		inner.notices_set_dnd(crate::util::truthy(Some(dnd)));
	}
	if let Some(grant) = args.opt_s("removeGrant").filter(|g| !g.is_empty()) {
		inner.notices_remove_grant(grant);
	}
	let id = args.opt_s("id").filter(|i| !i.is_empty());
	if args.b("read") {
		let one = id.map(|i| vec![i.to_string()]);
		inner.notices_mark_read(one.as_deref());
	}
	if let Some(id) = id.filter(|_| args.b("clear")) {
		inner.notices_clear(id);
	}
	if let (Some(id), Some(action)) = (id, args.opt_s("action").filter(|a| !a.is_empty())) {
		return inner.notices_answer(id, action, actor, args);
	}
	Ok(json!({ "ok": true }))
}
