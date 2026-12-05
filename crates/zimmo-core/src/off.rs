//! What the shared code finds in a program built without the `desktop` feature, Zimmo Cloud
//! (spec §11.7): the desktop's parts are not in it at all, and where shared code asks after one
//! of them, this is the answer. There is no agent, so no chat changes and no default model; no
//! backend to stop; no egress proxy, so no network log; no key store to open; no share of the
//! person's own to guard; no cloud of its own to sync with.
//!
//! Each answer is the one a desktop gives when the part has nothing to do, so the shared code
//! needs no conditions of its own.

use crate::can::Actor;
use crate::core::Inner;
use crate::error::ZResult;
use serde_json::{json, Value};

impl Inner {
	// ── agents (agents/) ─────────────────────────────────────────────────────
	pub fn agents_default_model(&self) -> Option<String> {
		None
	}
	pub fn agents_providers(&self) -> Value {
		json!([])
	}
	pub fn agents_accounts(&self) -> Value {
		json!([])
	}
	pub fn agents_monitor_model(&self) -> Value {
		Value::Null
	}
	pub fn chats_mirror(&mut self, _notice: &Value) {}
	pub fn chats_answered(&mut self, _notice: &Value) {}
	pub fn chats_changed(&mut self, _agent: &str, _before: &Value, _after: &Value) {}
	pub fn chats_pick_up(&mut self, _agent_id: &str) {}
	pub fn chats_close(&mut self, _agent: &str) {}
	pub fn chats_agent_stopped(&mut self, _agent: &str) {}
	pub fn chats_reset(&mut self, _agent: &str) {}
	pub fn chats_state_of(&self, _agent: &str) -> &'static str {
		"idle"
	}
	pub fn monitor_saw(&mut self, _entry: &Value) {}

	// ── backends (backends.rs) and the egress proxy (net.rs) ─────────────────
	pub fn backends_stop_author(&mut self, _agent: &str) {}
	pub fn backends_stop(&mut self, _app: &str) -> Value {
		json!({ "stopped": false })
	}
	pub fn net_log(&self, _window: &str) -> Vec<Value> {
		vec![]
	}

	// ── the key store (vault.rs) ─────────────────────────────────────────────
	pub fn vault_unlock(&mut self, _password: &str) -> ZResult<()> {
		Ok(())
	}
	pub fn vault_rewrap(&mut self, _current: &str, _next: &str) -> ZResult<()> {
		Ok(())
	}

	// ── sharing's client side (shares.rs) and the cloud's (cloud/link.rs, cloud/sync.rs) ──
	pub fn shares_person(&self, _id: &str) -> Option<Actor> {
		None
	}
	pub fn shares_guard(&self, _path: &str, _actor: &Actor, _origin: Option<&str>) -> ZResult<()> {
		Ok(())
	}
	pub fn csync_moved(&mut self, _from: &str, _to: &str) {}
	pub fn csync_put(&mut self, _from: &str, _to: &str) {}
	pub fn csync_said(&mut self, _zpath: &str) {}
	pub fn link_url(&self) -> Option<String> {
		None
	}
	pub fn agents_fence_changed(&mut self) {}
	pub fn agents_machine(&self) -> Value {
		Value::Null
	}
}

/// Agents: none to start, bind or stop.
pub mod agents {
	pub mod claude {
		/// The model built-in agents were once given; only a desktop moves them off it.
		pub const OLD_DEFAULT: &str = "anthropic/sonnet";
	}

	use crate::core::Core;
	use crate::tools::Registry;
	use std::sync::Arc;

	pub fn bind(_r: &mut Registry) {}
	pub async fn start(_core: &Arc<Core>) {}
	pub async fn stop_all(_core: &Arc<Core>) {}
}

/// Backends: none to bind or stop.
pub mod backends {
	use crate::core::Core;
	use crate::tools::Registry;
	use std::sync::Arc;

	pub fn bind(_r: &mut Registry) {}
	pub async fn stop_all(_core: &Arc<Core>) {}
}

/// Sharing's client side: no line to a web Core to keep.
pub mod shares {
	use crate::core::Core;
	use std::sync::Arc;

	pub fn start(_core: &Arc<Core>) {}
}
