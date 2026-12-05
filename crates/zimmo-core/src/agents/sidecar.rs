//! The sidecar: the small program that drives the Claude Agent SDK for the Core (spec §6.7, §11.5),
//! its process, and the lines to and from it. The protocol is `docs/SIDECAR.md`.
//!
//! One sidecar serves the whole Core. It is started at the first need (ZIMMO_SIDECAR_CMD, else
//! `node <install>/src/sidecar/main.ts`) and let go when the Core stops. Every line it sends is
//! taken inside the Core's lock, one at a time and in order, which is what keeps a conversation's
//! events in the order the session said them. When it dies, every session it held has ended; the
//! next message starts a new one, and each conversation continues by its session id.

use super::command_words;
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::util::Rec;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch, Notify};

/// What the sidecar answered a request with, or why it could not.
pub type Answered = oneshot::Receiver<Result<Value, String>>;

#[derive(Default)]
pub struct Sidecar {
	/// Lines for the running sidecar; None when none runs.
	line: Option<mpsc::UnboundedSender<String>>,
	/// Which process this is: a line or an end from an earlier one is not this one's.
	turn: u64,
	asked: u64,
	/// Requests it has not answered yet.
	waiting: HashMap<String, oneshot::Sender<Result<Value, String>>>,
	/// The last words on its stderr, for when it dies.
	errors: String,
	kill: Option<Arc<Notify>>,
	gone: Option<watch::Receiver<bool>>,
	/// Sessions opened so far: each gets a name of its own.
	pub opened: u64,
}

/// A sidecar being let go: how to make it end, and how to know it has.
pub type Leaving = Option<(Arc<Notify>, watch::Receiver<bool>)>;

impl Inner {
	/// The command line that starts the sidecar.
	fn sidecar_command(&self) -> ZResult<Vec<String>> {
		if let Some(named) = std::env::var("ZIMMO_SIDECAR_CMD").ok().map(|line| command_words(&line)).filter(|words| !words.is_empty()) {
			return Ok(named);
		}
		let own = self.install.join("src").join("sidecar").join("main.ts");
		if !own.is_file() {
			return Err(ZError::invalid(format!("The agent sidecar is not installed ({} is missing), so agents made here cannot run.", own.display())));
		}
		Ok(vec!["node".into(), own.to_string_lossy().to_string()])
	}

	/// Starts the sidecar when none runs.
	pub fn sidecar_ensure(&mut self) -> ZResult<()> {
		if self.agents.sidecar.line.is_some() {
			return Ok(());
		}
		let words = self.sidecar_command()?;
		// its own environment is the Core's, less what marks the Core as a child of a Claude Code session
		let marks = |key: &str| key == "CLAUDECODE" || key.starts_with("CLAUDE_CODE_") || key == "CLAUDE_PID" || key == "CLAUDE_AGENT_SDK_VERSION";
		let mut child = tokio::process::Command::new(&words[0])
			.args(&words[1..])
			.current_dir(self.root.join(".zimmo"))
			.env_clear()
			.envs(std::env::vars().filter(|(key, _)| !marks(key)))
			.stdin(std::process::Stdio::piped())
			.stdout(std::process::Stdio::piped())
			.stderr(std::process::Stdio::piped())
			.kill_on_drop(true)
			.spawn()
			.map_err(|e| ZError::invalid(format!("The agent sidecar would not start ({}): {e}", words.join(" "))))?;
		let sidecar = &mut self.agents.sidecar;
		sidecar.turn += 1;
		sidecar.errors.clear();
		let turn = sidecar.turn;
		let (line, mut lines) = mpsc::unbounded_channel::<String>();
		let (left, gone) = watch::channel(false);
		let kill = Arc::new(Notify::new());
		(sidecar.line, sidecar.kill, sidecar.gone) = (Some(line), Some(kill.clone()), Some(gone));
		let (input, out, err) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
		self.defer(move |core| {
			Box::pin(async move {
				// when the Core lets go of its end the line closes, and the sidecar goes by itself
				let writing = tokio::spawn(async move {
					let Some(mut input) = input else { return };
					while let Some(text) = lines.recv().await {
						if input.write_all(text.as_bytes()).await.is_err() || input.write_all(b"\n").await.is_err() || input.flush().await.is_err() {
							break;
						}
					}
				});
				let hearing = core.clone();
				let reading = tokio::spawn(async move {
					let Some(out) = out else { return };
					let mut lines = tokio::io::BufReader::new(out).lines();
					while let Ok(Some(text)) = lines.next_line().await {
						hearing.with(|inner| inner.sidecar_heard(turn, &text));
					}
				});
				let erring = core.clone();
				tokio::spawn(async move {
					let Some(mut err) = err else { return };
					let mut chunk = vec![0u8; 4096];
					while let Ok(n) = err.read(&mut chunk).await {
						if n == 0 {
							break;
						}
						let text = String::from_utf8_lossy(&chunk[..n]).to_string();
						erring.with(|inner| {
							let sidecar = &mut inner.agents.sidecar;
							if sidecar.turn == turn {
								sidecar.errors = last_chars(&format!("{}{text}", sidecar.errors), 800);
							}
						});
					}
				});
				tokio::select! {
					_ = child.wait() => {}
					_ = kill.notified() => {
						let _ = child.kill().await;
					}
				}
				// what it said last is heard before its end is
				let _ = tokio::time::timeout(std::time::Duration::from_millis(500), reading).await;
				writing.abort();
				core.with(|inner| inner.sidecar_ended(turn));
				let _ = left.send(true);
			})
		});
		Ok(())
	}

	fn sidecar_send(&mut self, line: &Value) -> bool {
		self.agents.sidecar.line.as_ref().is_some_and(|to| to.send(line.to_string()).is_ok())
	}

	/// Asks the sidecar for something. The answer comes later, outside the lock.
	pub fn sidecar_request(&mut self, mut body: Value) -> Answered {
		let (answer, answered) = oneshot::channel();
		self.agents.sidecar.asked += 1;
		let id = format!("c{}", self.agents.sidecar.asked);
		body["id"] = json!(id);
		if self.sidecar_send(&body) {
			self.agents.sidecar.waiting.insert(id, answer);
		} else {
			let _ = answer.send(Err("The agent sidecar is not running.".into()));
		}
		answered
	}

	/// Tells the sidecar something nobody waits on the answer of.
	pub fn sidecar_tell(&mut self, mut body: Value) {
		self.agents.sidecar.asked += 1;
		body["id"] = json!(format!("c{}", self.agents.sidecar.asked));
		self.sidecar_send(&body);
	}

	/// The Core's answer to a question the sidecar asked.
	pub fn sidecar_answer(&mut self, question: &str, mut body: Value) {
		body["re"] = json!(question);
		self.sidecar_send(&body);
	}

	/// One line from the sidecar: an answer to a request, a question for the Core, or what a session said.
	fn sidecar_heard(&mut self, turn: u64, text: &str) {
		if turn != self.agents.sidecar.turn {
			return;
		}
		let Ok(m) = serde_json::from_str::<Value>(text) else { return };
		if let Some(re) = m.opt_s("re") {
			if let Some(waiting) = self.agents.sidecar.waiting.remove(re) {
				let _ = waiting.send(if m.b("ok") { Ok(m) } else { Err(m.opt_s("error").unwrap_or("The agent sidecar refused.").to_string()) });
			}
			return;
		}
		if m.opt_s("ask").is_some() && m.get("ev").is_none() {
			return self.session_asked(&m);
		}
		match m.s("ev") {
			"" => {}
			"ready" => {
				if m.i("protocol") != 1 {
					eprintln!("[core] the agent sidecar speaks protocol {}; this Core speaks 1", m["protocol"]);
				}
			}
			"gone" => self.session_ask_gone(m.s("ask")),
			_ => self.session_heard(&m),
		}
		self.wake.notify_waiters();
	}

	/// The sidecar's process ended. Every session it held ended with it.
	fn sidecar_ended(&mut self, turn: u64) {
		if turn != self.agents.sidecar.turn || self.agents.sidecar.line.is_none() {
			return;
		}
		let sidecar = &mut self.agents.sidecar;
		(sidecar.line, sidecar.kill, sidecar.gone) = (None, None, None);
		for (_, waiting) in sidecar.waiting.drain() {
			let _ = waiting.send(Err("The agent sidecar stopped.".into()));
		}
		let said = super::words::last_line(&sidecar.errors, None).unwrap_or("the agent sidecar stopped".into());
		let held: Vec<(String, String)> = self.agents.chats.open.iter().filter_map(|(agent, chat)| chat.session.as_ref().map(|s| (agent.clone(), s.handle.clone()))).collect();
		for (agent, handle) in held {
			self.chats_died(&agent, &handle, Some(&said));
		}
	}

	/// Lets the sidecar go: its line is closed, and it ends by itself.
	pub fn sidecar_let_go(&mut self) -> Leaving {
		let sidecar = &mut self.agents.sidecar;
		sidecar.line = None;
		for (_, waiting) in sidecar.waiting.drain() {
			let _ = waiting.send(Err("ZimmoOS is stopping.".into()));
		}
		Some((sidecar.kill.take()?, sidecar.gone.take()?))
	}
}

/// Waits for a sidecar that was let go; one that does not end within a moment is made to.
pub async fn ended(leaving: Leaving) {
	let Some((kill, mut gone)) = leaving else { return };
	if tokio::time::timeout(std::time::Duration::from_millis(1500), gone.wait_for(|g| *g)).await.is_err() {
		kill.notify_one();
		let _ = tokio::time::timeout(std::time::Duration::from_millis(1500), gone.wait_for(|g| *g)).await;
	}
}

pub(crate) fn last_chars(text: &str, n: usize) -> String {
	let count = text.chars().count();
	text.chars().skip(count.saturating_sub(n)).collect()
}

/// Waits for an answer of the sidecar's, as a Core call's result.
pub async fn answer(answered: Answered) -> ZResult<Value> {
	match answered.await {
		Ok(Ok(value)) => Ok(value),
		Ok(Err(why)) => Err(ZError::invalid(why)),
		Err(_) => Err(ZError::invalid("The agent sidecar stopped.")),
	}
}

/// Kept for callers that hold the Core: asks the sidecar, starting it when none runs.
pub async fn request(core: &Arc<Core>, body: Value) -> ZResult<Value> {
	let answered = core.with(|inner| -> ZResult<Answered> {
		inner.sidecar_ensure()?;
		Ok(inner.sidecar_request(body))
	})?;
	answer(answered).await
}
