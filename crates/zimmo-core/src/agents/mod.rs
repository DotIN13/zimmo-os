//! The agents the Core runs (spec §6.3 to §6.10): accounts and models, conversations, the sidecar
//! that drives the Claude Agent SDK, and the monitor.
//!
//! An agent the person makes here is a Claude Code session. The SDK that drives one is TypeScript,
//! so it runs in a small sidecar (`src/sidecar`, protocol in `docs/SIDECAR.md`); everything that
//! decides stays here, in the Core:
//!
//! - `claude`: the `claude` program, the accounts it is signed in with, signing one in
//! - `models`: which models an account may run, and under which name each is asked for
//! - `chats`: a conversation as the person knows it: transcript, turns, steering, the queue, Stop
//! - `session`: one agent's line to Claude: what it is started with, its reach, its asks
//! - `sidecar`: the sidecar's process and the lines to and from it
//! - `monitor`: one small model in the background that writes each task's progress
//! - `tools`: the composer, the conversation, the accounts and agent to agent, as calls
//! - `words`: how tool calls, failures and times are said to the person
//!
//! The reference is `core/claude.mjs`, `models.mjs`, `chats.mjs`, `session.mjs`, `monitor.mjs` and
//! the chat_*, account_*, agent_* and task_create tools of `core/tools.mjs`.

use crate::core::Core;
use crate::db::Db;
use crate::error::ZResult;
use crate::tools::Registry;
use crate::util::Rec;
use std::sync::Arc;

pub mod chats;
pub mod claude;
pub mod models;
pub mod monitor;
pub mod session;
pub mod sidecar;
mod tools;
pub mod words;

/// What this part of the Core keeps between calls: accounts, conversations, the sidecar, the monitor.
pub struct Agents {
	pub claude: claude::Claude,
	pub chats: chats::Chats,
	pub sidecar: sidecar::Sidecar,
	pub monitor: monitor::Monitor,
}

impl Agents {
	pub fn load(db: &Db) -> ZResult<Agents> {
		Ok(Agents { claude: claude::Claude::load(db), chats: chats::Chats::load(db)?, sidecar: sidecar::Sidecar::default(), monitor: monitor::Monitor::default() })
	}
}

pub fn bind(r: &mut Registry) {
	tools::bind(r);
}

/// A command line as its words: spaces part them, quotes keep them together.
pub(crate) fn command_words(line: &str) -> Vec<String> {
	let (mut out, mut word, mut quote, mut any) = (vec![], String::new(), None::<char>, false);
	for c in line.chars() {
		match quote {
			Some(q) if c == q => quote = None,
			Some(_) => word.push(c),
			None if c == '"' || c == '\'' => (quote, any) = (Some(c), true),
			None if c.is_whitespace() => {
				if any || !word.is_empty() {
					out.push(std::mem::take(&mut word));
				}
				any = false;
			}
			None => word.push(c),
		}
	}
	if any || !word.is_empty() {
		out.push(word);
	}
	out
}

/// Called once the Core is being served: the login this computer carries is looked at, turns cut
/// by the last stop are taken up again, and what waited for an agent starts.
pub async fn start(core: &Arc<Core>) {
	claude::check(core, true).await;
	let core = core.clone();
	tokio::spawn(async move {
		// a session is handed the Core's own address, which is written down once it listens
		let announce = core.root.join(".zimmo").join("core.json");
		let mine = |text: String| serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|v| v.i("pid") == std::process::id() as i64);
		for _ in 0..400 {
			if std::fs::read_to_string(&announce).is_ok_and(mine) {
				break;
			}
			tokio::time::sleep(std::time::Duration::from_millis(25)).await;
		}
		core.with(|inner| {
			inner.chats_wake();
			let agents: Vec<String> = inner.sessions.agents.values().map(|a| a.s("id").to_string()).collect();
			for agent in agents {
				inner.chats_pick_up(&agent);
			}
		});
	});
}

/// Stops every conversation, a sign-in under way, the monitor and the sidecar: the Core is closing.
pub async fn stop_all(core: &Arc<Core>) {
	let sidecar = core.with(|inner| {
		inner.chats_stop_all();
		inner.claude_cancel_sign_in();
		inner.monitor_stop_all();
		inner.sidecar_let_go()
	});
	sidecar::ended(sidecar).await;
}
