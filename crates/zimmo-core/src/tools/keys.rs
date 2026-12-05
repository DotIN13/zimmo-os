//! The person's keys, as an agent may know of them (vault.rs): their names and where each goes.
//! Adding, replacing and removing a key are the person's own, through their door in `http.rs`, and
//! are not tools: a tool's input is written to the call log.

use super::{Ctx, Registry};
use crate::can::Actor;
use crate::core::Inner;
use crate::error::ZResult;
use crate::util::Rec;
use serde_json::{json, Value};

pub fn bind(r: &mut Registry) {
	r.sync("secret_list", list);
}

fn list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	let state = inner.vault_state();
	let keys: Vec<Value> = state.list("keys").iter().map(|k| json!({ "name": k["name"], "label": k["label"], "hosts": k["hosts"] })).collect();
	Ok(json!({ "open": state["open"], "keys": keys, "use": "An app whose manifest holds secret:<name> and net:<host> sends its request through @net/ with the header x-zimmo-secret: <name>. The Core writes the key in." }))
}
