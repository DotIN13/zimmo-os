//! Agents, as the person manages them (spec §6.4): make, change, stop, resume, retire, lock.

use super::{Ctx, Registry};
use crate::can::Actor;
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::sessions::NewAgent;
use crate::util::Rec;
use serde_json::{json, Value};

pub fn bind(r: &mut Registry) {
	r.sync("agent_manage", manage);
}

fn manage(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let id = args.opt_s("id").filter(|i| !i.is_empty());
	let one = id.map(|i| vec![i.to_string()]);
	let named = || id.ok_or_else(|| ZError::invalid("agent_manage needs \"id\" for that"));
	match args.s("do") {
		"create" => inner.sessions_create_agent(NewAgent {
			name: args.s("name"),
			role: args.s("role"),
			model: args.opt_s("model").map(str::to_string),
			mode: args.opt_s("mode").unwrap_or("edit"),
			effort: args.opt_s("effort"),
			account: args.opt_s("account"),
			capabilities: args.strings("capabilities"),
			brief: args.opt_s("brief").filter(|b| !b.trim().is_empty()),
			app: args.opt_s("app").filter(|a| !a.is_empty()),
			..Default::default()
		}),
		"update" => inner.sessions_update_agent(named()?, args),
		"stop" => {
			inner.sessions_stop(one.as_deref(), true)?;
			Ok(json!({ "stopped": id.unwrap_or("all") }))
		}
		"resume" => {
			inner.sessions_stop(one.as_deref(), false)?;
			Ok(json!({ "resumed": id.unwrap_or("all") }))
		}
		"retire" => {
			inner.sessions_retire(named()?)?;
			Ok(json!({ "retired": id }))
		}
		"lock" => {
			inner.sessions_lock();
			Ok(json!({ "locked": true }))
		}
		"forget" => {
			// a new conversation: the agent starts its next request with nothing in mind
			let agent = named()?;
			inner.sessions_need(agent)?;
			inner.chats_reset(agent);
			Ok(json!({ "forgot": id }))
		}
		other => Err(ZError::invalid(format!("agent_manage does not know \"{other}\""))),
	}
}
