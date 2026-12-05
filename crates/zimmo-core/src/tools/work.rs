//! Events, tasks and the call log (spec §2.3, §2.4, §11.2).

use super::{hears, Ctx, Registry, Waiting};
use crate::can::{Actor, Resource};
use crate::core::{Core, Inner};
use crate::error::ZResult;
use crate::util::Rec;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn bind(r: &mut Registry) {
	r.waits("event_wait", event_wait);
	r.sync("task_get", task_get);
	r.sync("task_list", task_list);
	r.sync("task_undo", task_undo);
	r.sync("log_query", log_query);
}

/// A long poll: the first events after a cursor that the caller may hear and asked for, or none
/// when the time is up.
fn event_wait(core: Arc<Core>, actor: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Ok(json!({ "events": [], "cursor": 0 })) };
		let types = args.strings("types");
		let windows = args.strings("windows");
		let keep = |inner: &Inner, e: &Value| {
			let of_window = || {
				let named = e["window"].as_str().or(e["window"].opt_s("id"));
				named.is_some_and(|w| windows.iter().any(|x| x == w)) || e.list("windows").iter().any(|w| w.as_str().is_some_and(|w| windows.iter().any(|x| x == w)))
			};
			hears(inner, &actor, e) && (types.is_empty() || types.iter().any(|t| t == e.s("type"))) && (windows.is_empty() || of_window())
		};
		let seconds = args.get("wait").and_then(Value::as_f64).unwrap_or(50.0).clamp(0.0, 60.0);
		let until = tokio::time::Instant::now() + std::time::Duration::from_millis((seconds * 1000.0) as u64);
		// listening starts before the first look, so nothing that happens in between is missed
		let (mut live, cursor, ready) = core.with(|inner| {
			let cursor = args.get("cursor").and_then(Value::as_i64).unwrap_or(inner.events.cursor);
			(inner.events.listen(), cursor, inner.events.since(cursor, &|e| keep(inner, e)))
		});
		let answer = |events: Vec<Arc<Value>>, cursor: i64| {
			let cut = events.len() > 100;
			let shown: Vec<&Value> = events.iter().take(100).map(|e| e.as_ref()).collect();
			let at = if cut { shown[99].i("cursor") } else { cursor };
			json!({ "events": shown, "cursor": at })
		};
		if let Some(last) = ready.last() {
			let at = last.i("cursor");
			return Ok(answer(ready, at));
		}
		loop {
			match tokio::time::timeout_at(until, live.recv()).await {
				// time is up: with nothing to hand back, the caller may still move its cursor past
				// events it cannot see
				Err(_) => return Ok(json!({ "events": [], "cursor": core.with(|inner| inner.events.cursor.max(cursor)) })),
				Ok(Ok(event)) => {
					let kept = event.i("cursor") > cursor && !event.b("passing") && core.with(|inner| keep(inner, &event));
					if kept {
						let at = event.i("cursor");
						return Ok(answer(vec![event], at));
					}
				}
				// this listener fell behind: read what it missed from the kept events
				Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
					let missed = core.with(|inner| inner.events.since(cursor, &|e| keep(inner, e)));
					if let Some(last) = missed.last() {
						let at = last.i("cursor");
						return Ok(answer(missed, at));
					}
				}
				Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => return Ok(json!({ "events": [], "cursor": cursor })),
			}
		}
	})
}

/// A task as the doors show it: its changes as a list of files.
pub fn task_view(task: &Value) -> Value {
	let mut view = task.clone();
	view["changes"] = json!(task.obj("changes").map(|c| c.values().map(|c| json!({ "file": c["path"], "fromRev": c["fromRev"], "created": c["created"], "changes": c["count"] })).collect::<Vec<_>>()).unwrap_or_default());
	view
}

fn task_get(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let task = inner.tasks_need(args.s("id"))?.clone();
	let owner = if task.s("worker") == actor.id || task.s("by") == actor.id { actor.id.as_str() } else { task.s("worker") };
	inner.must(actor, "task.read", &Resource::owner(owner))?;
	Ok(task_view(&task))
}

fn task_list(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let status = args.opt_s("status").filter(|s| !s.is_empty());
	let tasks: Vec<Value> = inner.tasks_list().iter().filter(|t| (!actor.is_agent() || t.s("worker") == actor.id || t.s("by") == actor.id) && status.is_none_or(|s| t.s("status") == s)).map(task_view).collect();
	Ok(json!({ "tasks": tasks }))
}

fn task_undo(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let worker = inner.tasks_need(args.s("id"))?.s("worker").to_string();
	inner.must(actor, "task.undo", &Resource::owner(worker))?;
	let force = if actor.is_person() { args.strings("force") } else { vec![] };
	inner.tasks_undo(args.s("id"), actor, &force)
}

fn log_query(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let who = if actor.is_agent() { Some(actor.id.as_str()) } else { args.opt_s("actor") };
	Ok(json!({ "calls": inner.calls_query(args.opt_s("task"), who, args.get("since").and_then(Value::as_i64), args.get("limit").and_then(Value::as_i64)) }))
}
