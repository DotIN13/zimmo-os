//! Signing in and out, and what a key may do (spec §6.2, §10.3).

use super::{allowed, Ctx, Registry, Waiting, PROTOCOL, TOOLS};
use crate::can::Actor;
use crate::core::{Core, Inner};
use crate::error::ZResult;
use crate::util::Rec;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn bind(r: &mut Registry) {
	r.keyless("session_login", login);
	r.waits("session_wait", wait);
	r.keyless("session_status", status);
	r.sync("session_capabilities", capabilities);
	r.sync("session_logout", logout);
}

fn login(inner: &mut Inner, _: Option<&Actor>, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	inner.sessions_request_sign_in(args, &ctx.from)
}

/// Waits (up to 55 seconds a call) for the person to approve or deny a sign-in request.
fn wait(core: Arc<Core>, _: Option<Actor>, args: Value, _: Ctx) -> Waiting {
	Box::pin(async move {
		let request = args.s("request").to_string();
		// asked once before waiting, so a request that does not exist is refused at once
		if let Some(done) = core.with(|inner| inner.sessions_waited(&request))? {
			return Ok(done);
		}
		let waited = core.wait_for(55_000, |inner| inner.sessions_waited(&request).ok().flatten()).await;
		Ok(waited.unwrap_or(json!({ "status": "pending" })))
	})
}

fn status(inner: &mut Inner, actor: Option<&Actor>, _: &Value, _: &Ctx) -> ZResult<Value> {
	let Some(actor) = actor else { return Ok(json!({ "signIn": "required" })) };
	let account = &inner.sessions.account;
	let person = inner.sessions.person().map(|p| p["name"].clone()).unwrap_or(Value::Null);
	let (locked, device) = (account.b("locked"), account["tokens"].as_object().and_then(|t| t.values().next()).map(|t| t["device"].clone()).unwrap_or(Value::Null));
	let task = if actor.is_agent() { inner.tasks_resolve(actor, None)? } else { None };
	Ok(json!({ "person": person, "locked": locked, "device": device, "you": actor.id, "task": task, "stopped": actor.stopped }))
}

fn capabilities(inner: &mut Inner, actor: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	let tools: Vec<Value> = TOOLS
		.values()
		.filter(|t| t.who != "person")
		.map(|t| {
			let mut row = json!({ "name": t.name, "supported": t.later.is_none() });
			if let Some(milestone) = &t.later {
				row["milestone"] = json!(milestone);
			}
			for (k, v) in allowed(inner, actor, t).as_object().into_iter().flatten() {
				row[k] = v.clone();
			}
			row
		})
		.collect();
	Ok(json!({ "protocol": PROTOCOL, "capabilities": actor.capabilities, "tools": tools }))
}

fn logout(inner: &mut Inner, actor: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	if let Some(key) = &actor.key {
		inner.sessions_logout_key(key);
	}
	Ok(json!({ "ok": true }))
}
