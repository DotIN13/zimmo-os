//! The desktop's calls: the desktop and its icons, workspaces, and windows (spec §5, §10.3).
//!
//! What they reach and everything they do is in `desk.rs`; here each call's input is read and its
//! answer shaped. Two of them may wait for a window's page (a picture for `window_get`, an action
//! the page carries out for `window_act`); the rest run start to finish inside the Core's lock.

use super::{act, picture, Open};
use crate::can::{Actor, Resource};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::tools::{Ctx, Registry, Waiting};
use crate::util::{now, set, unset, Rec};
use serde_json::{json, Value};
use std::sync::Arc;
use zimmo_doc::Op;

pub fn bind(r: &mut Registry) {
	r.sync("desktop_get", desktop_get);
	r.sync("desktop_arrange", desktop_arrange);
	r.sync("workspace_list", workspace_list);
	r.sync("workspace_create", workspace_create);
	r.sync("workspace_rename", workspace_rename);
	r.sync("workspace_remove", workspace_remove);
	r.sync("workspace_switch", workspace_switch);
	r.waits("window_get", window_get);
	r.sync("window_create", window_create);
	r.sync("window_change", window_change);
	r.waits("window_act", window_act);
	r.sync("window_arrange", window_arrange);
	r.sync("window_close", window_close);
	r.sync("window_focus", window_focus);
	r.sync("window_held", window_held);
	r.sync("window_report", window_report);
}

fn signed_in(actor: Option<Actor>) -> ZResult<Actor> {
	actor.ok_or_else(|| ZError::no_key("Sign in first: session_login, then session_wait"))
}

// ── desktop and workspaces ───────────────────────────────────────────────────

fn desktop_get(inner: &mut Inner, actor: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	let home = inner.home();
	let mut out = json!({ "home": home });
	if actor.is_agent() {
		set(&mut out, "yourFolder", format!("{home}/Agents/{}", actor.id));
	}
	if let Value::Object(desktop) = inner.desk_describe(Some(actor)) {
		for (key, value) in desktop {
			out[key.as_str()] = value;
		}
	}
	Ok(out)
}

fn desktop_arrange(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = inner.store.norm(args.s("path"))?;
	inner.desk_place_icon(&p, args.get("place"), actor, ctx.task())
}

fn workspace_list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	Ok(json!({ "workspaces": inner.desk.workspaces.values().collect::<Vec<_>>(), "current": inner.desk.current() }))
}

fn workspace_create(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	Ok(inner.desk_create_workspace(args.s("name"), actor))
}

fn workspace_rename(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.desk_rename_workspace(args.s("id"), args.s("name"), actor)
}

fn workspace_remove(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.desk_remove_workspace(args.s("id"), actor)
}

fn workspace_switch(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.desk_switch_workspace(args.s("id"), actor)
}

// ── windows ──────────────────────────────────────────────────────────────────

fn window_get(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let actor = signed_in(actor)?;
		let window = args.s("id").to_string();
		let want = args.strings("include");
		let wants = |what: &str| want.iter().any(|w| w == what);
		// who may read the window is settled before its page is asked for anything
		core.with_task(&ctx, |inner| {
			let file = inner.desk_need(&window)?.s("file").to_string();
			inner.must(&actor, "window.read", &Resource::path(file))
		})?;
		let shot = if wants("snapshot") { picture(&core, &window).await } else { None };
		core.with_task(&ctx, |inner| {
			let w = inner.desk_need(&window)?.clone();
			let (_, file, rev, state) = inner.read_state(w.s("file"))?;
			let app = inner.apps.get(w.s("app"));
			let view = inner.desk_view(&w);
			let mut out = json!({ "window": view, "rev": rev, "summary": w["summary"], "exposes": w["exposes"] });
			if w.b("exposes") {
				set(&mut out, "state", state);
			}
			if wants("snapshot") || !w.b("exposes") {
				// the picture is made by the window's page when a screen has it loaded; the text is kept from its last draw
				let mut snapshot = inner.desk.snapshots.get(&window).cloned().unwrap_or(json!({ "text": null, "note": "This window's page has not drawn yet, so there is no snapshot" }));
				unset(&mut snapshot, "picture");
				set(&mut snapshot, "picture", if shot.is_some() { json!("attached") } else { Value::Null });
				set(&mut out, "snapshot", snapshot);
				if let Some(shot) = &shot {
					set(&mut out, "$image", shot.clone());
				}
			}
			if wants("history") {
				let history = inner.store.history(&inner.db, &mut inner.apps, &file)?;
				set(&mut out, "history", json!(history[history.len().saturating_sub(50)..]));
			}
			if wants("schema") {
				set(&mut out, "schema", json!(app.as_ref().and_then(|a| a.schema.clone())));
			}
			if wants("actions") {
				set(&mut out, "actions", app.as_ref().map(|a| a.actions.clone()).unwrap_or(json!({})));
				if let Some(skills) = app.as_ref().map(|a| crate::tools::skills::names_of_app(a)).filter(|s| !s.is_empty()) {
					set(&mut out, "skills", json!(skills));
				}
			}
			if wants("network") {
				let requests = inner.net_log(&window);
				set(&mut out, "network", json!({ "on": w["network"], "requests": requests[requests.len().saturating_sub(50)..] }));
			}
			Ok(out)
		})
	})
}

fn window_create(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let what = Open { file: args.opt_s("file"), app: args.opt_s("app"), state: args.get("state"), place: args.get("place"), workspace: args.opt_s("workspace"), title: args.opt_s("title") };
	inner.desk_open(what, actor, ctx.task())
}

fn window_change(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	inner.desk_need(args.s("id"))?;
	let ops = Op::list_from_value(&args["ops"])?;
	let done = inner.desk_change(args.s("id"), args.get("baseRev").and_then(Value::as_i64), &ops, args.opt_s("origin"), actor, ctx.task())?;
	Ok(json!({ "rev": done.rev, "applied": done.ops.len() }))
}

fn window_act(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let actor = signed_in(actor)?;
		let input = args.get("input").filter(|i| !i.is_null()).cloned().unwrap_or(json!({}));
		act(&core, &ctx, args.s("id"), args.s("action"), &input, &actor).await
	})
}

fn window_arrange(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	inner.desk_arrange(args.s("id"), args, actor, ctx.task())
}

fn window_close(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let opener = inner.desk_need(args.s("id"))?.s("opener").to_string();
	inner.must(actor, "window.close", &Resource::owner(opener))?;
	inner.desk_close(args.s("id"), actor, ctx.task())
}

fn window_focus(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let window = args.opt_s("id").filter(|id| !id.is_empty());
	inner.desk_focus(window, actor)?;
	Ok(json!({ "focus": window }))
}

fn window_held(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let window = args.s("id");
	match args.s("do") {
		"show" => Ok(json!({ "changes": inner.desk_held_preview(window) })),
		"live" => {
			let agent = args.opt_s("agent").filter(|a| !a.is_empty()).ok_or_else(|| ZError::invalid("window_held needs \"agent\": the agent to let edit live"))?;
			inner.desk_set_live(window, agent, args.get("on") != Some(&Value::Bool(false)))
		}
		other => inner.desk_apply_held(window, other == "discard"),
	}
}

fn window_report(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	if let Some(acted) = args.get("acted").filter(|a| a.is_object()) {
		inner.desk_page_answered(acted.s("call"), acted);
	}
	let window = args.s("id");
	if inner.desk_window(window).is_none() {
		return Ok(json!({ "ok": false }));
	}
	if let Some(summary) = args.opt_s("summary") {
		inner.desk_set_summary(window, summary);
	}
	if let Some(Value::Object(fields)) = args.get("snapshot") {
		let snapshot = inner.desk.snapshots.entry(window.to_string()).or_insert(json!({}));
		for (key, value) in fields {
			set(snapshot, key, value.clone());
		}
		set(snapshot, "at", now());
	}
	if let Some(action) = args.opt_s("action").filter(|a| !a.is_empty()) {
		inner.desk_ui_action(window, action, args.get("input"), actor)?;
	}
	Ok(json!({ "ok": true }))
}
