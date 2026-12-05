//! Claude on this machine: the program, the accounts it is signed in with, and what they can run.
//!
//! Agents the person makes here are Claude Code sessions (chats.rs). This file is everything about
//! Claude that is not a conversation:
//!
//!   the program    the `claude` executable: ZIMMO_CLAUDE_PATH, else the one that comes with the
//!                  SDK in the sidecar's folder, else the one on the PATH
//!   accounts       each a folder of Claude's own configuration under `<root>/.zimmo/claude/`,
//!                  signed in from ZimmoOS (a subscription or an API key); plus "machine", the
//!                  login the Core's own environment already carries, when it has one
//!   models         the list an account may run, asked of a session and remembered
//!
//! Nothing here calls a model. What is kept (accounts, the chosen one, each account's list, the
//! last limit it reported) is one small record in the database.

use super::models::{self, ApiModel, KeyHolder};
use super::words::last_line;
use crate::core::{Core, Inner};
use crate::db::Db;
use crate::error::{ZError, ZResult};
use crate::util::{id, now, set, unset, Rec};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, OnceLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch, Notify};

pub const MACHINE: &str = "machine";

/// The models offered before any session has listed the real ones: Claude's own default first (the
/// row Claude Code itself lists first, under the same words), then its short names, which follow
/// the newest of each family.
const STARTING_MODELS: [(&str, &str, bool); 4] = [(DEFAULT_MODEL, "Default (recommended)", true), ("sonnet", "Sonnet", true), ("opus", "Opus", true), ("haiku", "Haiku", false)];

/// Claude's own default: no model is named to Claude Code, which then runs the one it would choose
/// for this login (its newest recommended model, or the one the login's own settings name).
pub const DEFAULT_MODEL: &str = "default";
/// What an agent made here ran on before the default was Claude's own.
pub const OLD_DEFAULT: &str = "anthropic/sonnet";

fn login_flag(method: &str) -> Option<&'static str> {
	match method {
		"subscription" => Some("--claudeai"),
		"api" => Some("--console"),
		_ => None,
	}
}

/// Text without the marks a terminal is sent to colour it.
fn plain(text: &str) -> String {
	static MARKS: LazyLock<Regex> = LazyLock::new(|| Regex::new("\x1b\\[[0-9;?]*[A-Za-z]|\x1b\\][^\x07]*\x07").expect("a pattern"));
	MARKS.replace_all(text, "").to_string()
}

pub struct Claude {
	/// `{ accounts: { id: { id, email, org, plan, kind, added } }, active, models: { account: rows }, machine, limits }`
	pub data: Value,
	binary: OnceLock<Option<PathBuf>>,
	/// A sign-in under way.
	pub flow: Option<Flow>,
	flows: u64,
	checked: i64,
	/// ZIMMO_NO_WORKERS: never start a model.
	pub off: bool,
}

/// A sign-in under way: `claude auth login` running, waiting for the code the browser ends with.
pub struct Flow {
	pub id: String,
	turn: u64,
	folder: PathBuf,
	pub method: String,
	pub url: Option<String>,
	said: String,
	errors: String,
	landing: bool,
	polling: bool,
	stdin: mpsc::UnboundedSender<String>,
	kill: Arc<Notify>,
	exited: watch::Receiver<Option<i32>>,
}

impl Claude {
	pub fn load(db: &Db) -> Claude {
		let mut data = json!({ "accounts": {}, "active": null, "models": {}, "machine": null });
		if let Some(Value::Object(saved)) = db.get("claude") {
			for (k, v) in saved {
				data[k] = v;
			}
		}
		Claude { data, binary: OnceLock::new(), flow: None, flows: 0, checked: 0, off: std::env::var("ZIMMO_NO_WORKERS").is_ok_and(|v| !v.is_empty()) }
	}
}

/// What `claude auth status` said of a login.
#[derive(Debug, Clone)]
pub enum Identity {
	/// The program gave no answer (it timed out, or could not start): that says nothing about the login.
	Unknown,
	SignedOut,
	SignedIn { email: Value, org: Value, plan: Value, kind: &'static str },
}

fn identity_from(stdout: &str) -> Identity {
	let Ok(data) = serde_json::from_str::<Value>(stdout) else { return Identity::Unknown };
	match data.get("loggedIn") {
		Some(Value::Bool(true)) => {
			let method = data.opt_s("authMethod").unwrap_or("");
			let kind = if method == "claude.ai" { "subscription" } else if method.to_lowercase().contains("api") { "api" } else { "subscription" };
			Identity::SignedIn { email: data.get("email").cloned().unwrap_or(Value::Null), org: data.get("orgName").cloned().unwrap_or(Value::Null), plan: data.get("subscriptionType").cloned().unwrap_or(Value::Null), kind }
		}
		Some(Value::Bool(false)) => Identity::SignedOut,
		_ => Identity::Unknown,
	}
}

/// Runs `claude <args>` to its end with an environment: `(exit code, stdout, stderr)`.
pub async fn run(binary: Option<PathBuf>, env: Vec<(String, String)>, args: &[&str], timeout_ms: u64) -> (Option<i32>, String, String) {
	let Some(binary) = binary else { return (Some(1), String::new(), "Claude Code is not installed on this machine.".into()) };
	let child = tokio::process::Command::new(binary).args(args).env_clear().envs(env).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true).spawn();
	let Ok(child) = child else { return (Some(1), String::new(), String::new()) };
	match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), child.wait_with_output()).await {
		Ok(Ok(out)) => (out.status.code(), String::from_utf8_lossy(&out.stdout).to_string(), String::from_utf8_lossy(&out.stderr).to_string()),
		_ => (None, String::new(), String::new()),
	}
}

impl Inner {
	// ── the program ──────────────────────────────────────────────────────────

	fn claude_dir(&self) -> PathBuf {
		self.root.join(".zimmo").join("claude")
	}

	fn claude_folder(&self, id: &str) -> PathBuf {
		self.claude_dir().join(id)
	}

	pub fn claude_off(&self) -> bool {
		self.agents.claude.off
	}

	/// The `claude` executable: ZIMMO_CLAUDE_PATH, else the one the SDK brings (in the sidecar's
	/// own packages), else the one on the PATH. None when there is none.
	pub fn claude_executable(&self) -> Option<PathBuf> {
		self.agents
			.claude
			.binary
			.get_or_init(|| {
				let mut candidates: Vec<PathBuf> = std::env::var("ZIMMO_CLAUDE_PATH").ok().filter(|p| !p.is_empty()).map(PathBuf::from).into_iter().collect();
				let platform = if cfg!(target_os = "macos") { "darwin" } else if cfg!(target_os = "windows") { "win32" } else { std::env::consts::OS };
				let arch = match std::env::consts::ARCH {
					"aarch64" => "arm64",
					"x86_64" => "x64",
					other => other,
				};
				let libc = if cfg!(all(target_os = "linux", target_env = "musl")) { "-musl" } else { "" };
				candidates.push(self.install.join("src/sidecar/node_modules/@anthropic-ai").join(format!("claude-agent-sdk-{platform}-{arch}{libc}")).join("claude"));
				if let Some(path) = std::env::var_os("PATH") {
					candidates.extend(std::env::split_paths(&path).map(|dir| dir.join("claude")));
				}
				candidates.into_iter().find(|file| file.is_file())
			})
			.clone()
	}

	// ── accounts ─────────────────────────────────────────────────────────────

	/// The environment that makes a Claude process spend one account. The Core's own environment is
	/// passed on, less what marks it as a child of another Claude Code session; an account signed in
	/// here points Claude at its own folder, for its configuration and for where its token is kept.
	pub fn claude_env(&self, account: Option<&str>) -> Vec<(String, String)> {
		let marks = |key: &str| key == "CLAUDECODE" || key.starts_with("CLAUDE_CODE_") || key == "CLAUDE_PID" || key == "CLAUDE_AGENT_SDK_VERSION";
		let mut env: Vec<(String, String)> = std::env::vars().filter(|(key, _)| !marks(key)).collect();
		let data = &self.agents.claude.data;
		let chosen = account.filter(|a| data["accounts"].get(*a).is_some()).or(data.opt_s("active"));
		if let Some(account) = chosen.filter(|a| *a != MACHINE && data["accounts"].get(*a).is_some()) {
			let folder = self.claude_folder(account).to_string_lossy().to_string();
			env.retain(|(key, _)| !["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "ANTHROPIC_API_KEY"].contains(&key.as_str()));
			env.push(("CLAUDE_CONFIG_DIR".into(), folder.clone()));
			env.push(("CLAUDE_SECURESTORAGE_CONFIG_DIR".into(), folder));
		}
		env
	}

	fn claude_known(&self, account: Option<&str>) -> bool {
		let data = &self.agents.claude.data;
		match account {
			Some(MACHINE) => data["machine"].is_object(),
			Some(account) => !account.is_empty() && data["accounts"].get(account).is_some(),
			None => false,
		}
	}

	/// The accounts, the one new agents use first.
	pub fn claude_list(&self) -> Value {
		let data = &self.agents.claude.data;
		let mut accounts = vec![];
		if let Some(machine) = data["machine"].as_object() {
			let mut one = json!({ "id": MACHINE });
			for (k, v) in machine {
				one[k] = v.clone();
			}
			one["where"] = json!("Signed in on this computer");
			accounts.push(one);
		}
		for a in data.obj("accounts").into_iter().flat_map(|a| a.values()) {
			accounts.push(json!({ "id": a["id"], "email": a["email"], "org": a["org"], "plan": a["plan"], "kind": a["kind"], "where": "Signed in from ZimmoOS" }));
		}
		for one in &mut accounts {
			let account = one.s("id").to_string();
			one["limit"] = data["limits"].get(&account).cloned().unwrap_or(Value::Null);
			one["models"] = json!(self.claude_models(Some(&account)));
		}
		let active = json!(self.claude_active());
		let installed = self.claude_executable().is_some() && !self.claude_off();
		let signing_in = self.agents.claude.flow.as_ref().map(|flow| json!({ "method": flow.method, "url": flow.url })).unwrap_or(Value::Null);
		json!({ "accounts": accounts, "active": active, "installed": installed, "signingIn": signing_in })
	}

	/// The account new agents use first: the chosen one while it is still here, else the first there is.
	fn claude_active(&self) -> Option<String> {
		let data = &self.agents.claude.data;
		if self.claude_known(data.opt_s("active")) {
			return data.opt_s("active").map(str::to_string);
		}
		if data["machine"].is_object() {
			return Some(MACHINE.to_string());
		}
		data.obj("accounts").and_then(|a| a.values().next()).map(|a| a.s("id").to_string())
	}

	/// The account an agent spends: its own choice while that account is still here, else the first.
	pub fn claude_account_of(&self, agent: &Value) -> Option<String> {
		if self.claude_known(agent.opt_s("account")) {
			return agent.opt_s("account").map(str::to_string);
		}
		self.claude_active()
	}

	/// An account as the list shows it.
	pub fn claude_account(&self, account: &str) -> Option<Value> {
		self.claude_list().list("accounts").iter().find(|a| a.s("id") == account).cloned()
	}

	pub fn claude_use(&mut self, account: &str) -> ZResult<()> {
		if !self.claude_known(Some(account)) {
			return Err(ZError::not_found("No such account"));
		}
		self.agents.claude.data["active"] = json!(account);
		self.claude_changed();
		Ok(())
	}

	fn claude_save(&mut self) {
		if let Err(e) = self.db.put("claude", &self.agents.claude.data) {
			eprintln!("[core] the Claude accounts could not be saved: {e}");
		}
	}

	fn claude_changed(&mut self) {
		self.claude_save();
		self.claude_tell();
		self.sessions_changed();
	}

	/// Every screen hears of a change to the accounts, and to what they can run.
	fn claude_tell(&mut self) {
		let (accounts, providers) = (self.claude_list(), self.agents_providers());
		self.emit("shell.accounts", json!({ "accounts": accounts, "providers": providers }));
	}

	/// What an account's limit window says, from a session's rate limit event.
	pub fn claude_note_limit(&mut self, account: &str, limit: Value) {
		let data = &mut self.agents.claude.data;
		if !data["limits"].is_object() {
			data["limits"] = json!({});
		}
		data["limits"][account] = limit;
		self.claude_save();
	}

	// ── signing in (the page shows an address; the person pastes back the code it ends with) ──

	fn claude_flow(&mut self, turn: u64) -> Option<&mut Flow> {
		self.agents.claude.flow.as_mut().filter(|flow| flow.turn == turn)
	}

	pub fn claude_cancel_sign_in(&mut self) {
		if let Some(turn) = self.agents.claude.flow.as_ref().map(|flow| flow.turn) {
			self.claude_drop(turn);
		}
	}

	/// Gives a sign-in up: its process is stopped and the folder made for it removed.
	fn claude_drop(&mut self, turn: u64) {
		let Some(flow) = self.agents.claude.flow.take_if(|flow| flow.turn == turn) else { return };
		flow.kill.notify_one();
		let _ = std::fs::remove_dir_all(&flow.folder);
		self.claude_tell();
		self.wake.notify_waiters();
	}

	/// The sign-in ended with an account: it is kept, and becomes the first when there was none.
	fn claude_land(&mut self, turn: u64, who: &Identity) -> Option<Value> {
		let Identity::SignedIn { email, org, plan, .. } = who else { return None };
		let flow = self.agents.claude.flow.take_if(|flow| flow.turn == turn)?;
		flow.kill.notify_one();
		let kind = if flow.method == "api" { "api" } else { "subscription" };
		// signing in again as someone already here replaces that account's folder with the new one
		let same = self.agents.claude.data.obj("accounts").into_iter().flat_map(|a| a.values()).find(|a| a.opt_s("email").is_some_and(|e| !e.is_empty() && Some(e) == email.as_str()) && a.s("kind") == kind).map(|a| a.s("id").to_string());
		if let Some(same) = same {
			let _ = std::fs::remove_dir_all(self.claude_folder(&same));
			unset(&mut self.agents.claude.data["accounts"], &same);
			let moved: Vec<String> = self.sessions.agents.values().filter(|a| a.opt_s("account") == Some(&same)).map(|a| a.s("id").to_string()).collect();
			for agent in moved {
				self.sessions_update(&agent, |a| set(a, "account", flow.id.clone()));
			}
			if self.agents.claude.data.opt_s("active") == Some(&same) {
				self.agents.claude.data["active"] = json!(flow.id);
			}
		}
		let account = json!({ "id": flow.id, "email": email, "org": org, "plan": plan, "kind": kind, "added": now() });
		self.agents.claude.data["accounts"][&flow.id] = account.clone();
		if !self.claude_known(self.agents.claude.data.opt_s("active")) {
			self.agents.claude.data["active"] = json!(flow.id);
		}
		self.claude_changed();
		self.wake.notify_waiters();
		if kind == "api" {
			let account = flow.id.clone();
			self.defer(move |core| Box::pin(async move { ask_api(&core, &account).await }));
		}
		Some(account)
	}

	// ── models (models.rs has the rules; this is where an account's list is kept) ──

	/// The models an account may run, for a picker: what a session of it last listed, with the API's
	/// own list laid over it when the account is an API key; Claude's short names until either exists.
	pub fn claude_models(&self, account: Option<&str>) -> Vec<Value> {
		let rows = self.claude_rows(account);
		if rows.is_empty() {
			return STARTING_MODELS.iter().map(|(model, label, effort)| json!({ "model": model, "label": label, "effort": effort, "id": format!("anthropic/{model}") })).collect();
		}
		models::shown_models(&rows, None)
			.iter()
			.map(|row| {
				let label = Some(row.s("displayName")).filter(|l| !l.is_empty()).unwrap_or(row.s("value"));
				let mut shown = json!({ "id": format!("anthropic/{}", row.s("value")), "model": row["value"], "label": label, "note": row.opt_s("description").unwrap_or(""), "effort": row.b("supportsEffort"), "levels": row.get("supportedEffortLevels").cloned().unwrap_or(Value::Null) });
				if let Some(resolved) = row.opt_s("resolvedModel").filter(|r| !r.is_empty()) {
					shown["resolved"] = json!(resolved);
				}
				shown
			})
			.collect()
	}

	/// An account's list as rows of the SDK's kind (`{ value, resolvedModel, displayName, … }`).
	fn claude_rows(&self, account: Option<&str>) -> Vec<Value> {
		let Some(account) = account.map(str::to_string).or_else(|| self.claude_active()) else { return vec![] };
		self.agents.claude.data["models"].list(&account).iter().filter(|row| !row.s("value").is_empty()).cloned().collect()
	}

	/// What models.rs needs to know of an account to find its API key.
	fn claude_key_holder(&self, account: &str) -> KeyHolder {
		let data = &self.agents.claude.data;
		let described = if account == MACHINE { data.get("machine") } else { data["accounts"].get(account) }.filter(|d| d.is_object());
		let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
		let machine = account == MACHINE;
		KeyHolder {
			kind: described.and_then(|d| d.opt_s("kind")).map(str::to_string),
			// where Claude Code keeps `.claude.json`: in the account's folder, or for this computer's own login beside ~/.claude
			config_dir: Some(if machine { env("CLAUDE_CONFIG_DIR").or(env("HOME")).map(PathBuf::from).unwrap_or_default() } else { self.claude_folder(account) }),
			// the folder whose name the keychain entry carries; "" is the default login's entry, which has no suffix
			keychain_dir: Some(if machine { env("CLAUDE_SECURESTORAGE_CONFIG_DIR").or(env("CLAUDE_CONFIG_DIR")).unwrap_or_default() } else { self.claude_folder(account).to_string_lossy().to_string() }),
			api_key: if machine { env("ANTHROPIC_API_KEY") } else { None },
		}
	}

	fn claude_keep(&mut self, account: &str, rows: &[Value]) {
		let list: Vec<Value> = rows.iter().map(kept_row).collect();
		if list.is_empty() || self.agents.claude.data["models"].get(account) == Some(&json!(list)) {
			return;
		}
		self.agents.claude.data["models"][account] = json!(list);
		self.claude_save();
		self.sessions_changed();
		self.claude_tell();
	}

	/// The name this account's login lists a model under, to ask a session for it with
	/// ("claude-fable-5-2" → "claude-fable-5-2[1m]" on an API key).
	pub fn claude_listed(&self, account: &str, model: Option<&str>) -> Option<String> {
		let name = model_name(model)?;
		let rows = self.claude_rows(Some(account));
		if rows.is_empty() {
			return Some(name);
		}
		Some(models::listed_model(Some(&name), &rows).unwrap_or(name))
	}

	/// Can this machine run agents at all?
	pub fn claude_ready(&self) -> bool {
		!self.claude_off() && self.claude_executable().is_some() && !self.claude_list().list("accounts").is_empty()
	}

	// ── what the rest of the Core asks ───────────────────────────────────────

	/// The model an agent made here runs on unless the person picks another: Claude's own default,
	/// whatever that is for the login it spends. None when this machine cannot run Claude Code at all
	/// (then such an agent waits for someone to sign in as it from outside). An account need not be
	/// signed in yet: the first message says to sign one in.
	pub fn agents_default_model(&self) -> Option<String> {
		if self.claude_off() || self.claude_executable().is_none() { None } else { Some(format!("anthropic/{DEFAULT_MODEL}")) }
	}

	/// For the shell: what can be picked for an agent of a given account.
	pub fn agents_providers(&self) -> Value {
		if self.claude_off() || self.claude_executable().is_none() {
			return json!([]);
		}
		let list = self.claude_models(self.claude_active().as_deref());
		json!([{ "id": "anthropic", "kind": "anthropic", "via": "Claude Code", "models": list.iter().map(|m| m["id"].clone()).collect::<Vec<_>>(), "list": list }])
	}

	pub fn agents_accounts(&self) -> Value {
		self.claude_list()
	}
}

/// The name to hand Claude for a model an agent was given: "anthropic/sonnet" → "sonnet".
pub fn model_name(model: Option<&str>) -> Option<String> {
	model.filter(|m| !m.is_empty()).map(|m| m.strip_prefix("anthropic/").unwrap_or(m).to_string())
}

/// A model in words, for a line to the person: its name, or "Claude's default" for no model named.
pub fn model_words(model: Option<&str>) -> Option<String> {
	model_name(model).map(|name| if name == DEFAULT_MODEL { "Claude's default".to_string() } else { name })
}

/// A model row as it is kept: only what the pickers and the settling need.
fn kept_row(m: &Value) -> Value {
	let mut row = Map::new();
	row.insert("value".into(), m["value"].clone());
	if let Some(resolved) = m.opt_s("resolvedModel").filter(|r| !r.is_empty()) {
		row.insert("resolvedModel".into(), json!(resolved));
	}
	row.insert("displayName".into(), json!(Some(m.s("displayName")).filter(|d| !d.is_empty()).unwrap_or(m.s("value"))));
	row.insert("description".into(), json!(m.opt_s("description").unwrap_or("")));
	if m.b("supportsEffort") {
		row.insert("supportsEffort".into(), json!(true));
	}
	if !m.list("supportedEffortLevels").is_empty() {
		row.insert("supportedEffortLevels".into(), m["supportedEffortLevels"].clone());
	}
	Value::Object(row)
}

// ── what waits: the program is run, the API is asked ──────────────────────────

/// Who an account is, from `claude auth status`.
pub async fn identity(core: &Arc<Core>, account: &str) -> Identity {
	let (binary, env) = core.with(|inner| (inner.claude_executable(), inner.claude_env(Some(account))));
	identity_from(&run(binary, env, &["auth", "status"], 30_000).await.1)
}

/// Looks at the login the Core's own environment carries, and keeps it as the account "machine"
/// when it is signed in. Run when the Core starts and when the account list is opened (at most
/// once a minute): the person may sign `claude` in or out in a terminal at any time.
pub async fn check(core: &Arc<Core>, force: bool) -> Value {
	let skip = core.with(|inner| {
		let claude = &inner.agents.claude;
		if claude.off || inner.claude_executable().is_none() || (!force && now() - claude.checked < 60_000) {
			return true;
		}
		inner.agents.claude.checked = now();
		false
	});
	if skip {
		return core.with(|inner| inner.claude_list());
	}
	let who = identity(core, MACHINE).await;
	let keyed: Vec<String> = core.with(|inner| {
		let before = inner.agents.claude.data["machine"].clone();
		match &who {
			Identity::Unknown => {}
			Identity::SignedOut => inner.agents.claude.data["machine"] = Value::Null,
			Identity::SignedIn { email, org, plan, kind } => inner.agents.claude.data["machine"] = json!({ "email": email, "org": org, "plan": plan, "kind": kind }),
		}
		if !inner.claude_known(inner.agents.claude.data.opt_s("active")) {
			let first = inner.agents.claude.data.obj("accounts").and_then(|a| a.keys().next().cloned());
			inner.agents.claude.data["active"] = if inner.agents.claude.data["machine"].is_object() { json!(MACHINE) } else { json!(first) };
		}
		if inner.agents.claude.data["machine"] != before {
			inner.claude_changed();
		} else {
			inner.claude_save();
		}
		inner.claude_list().list("accounts").iter().filter(|a| a.s("kind") == "api").map(|a| a.s("id").to_string()).collect()
	});
	// an API key's picker has every model the API serves it, before any session has listed any
	for account in keyed {
		ask_api(core, &account).await;
	}
	core.with(|inner| inner.claude_list())
}

/// Forgets an account signed in from ZimmoOS: signs it out and removes its folder.
pub async fn forget(core: &Arc<Core>, account: &str) -> ZResult<()> {
	let (binary, env) = core.with(|inner| -> ZResult<_> {
		if inner.agents.claude.data["accounts"].get(account).is_none() {
			return Err(if account == MACHINE { ZError::invalid("That login belongs to this computer: sign it out with `claude auth logout` in a terminal") } else { ZError::not_found("No such account") });
		}
		Ok((inner.claude_executable(), inner.claude_env(Some(account))))
	})?;
	run(binary, env, &["auth", "logout"], 15_000).await;
	core.with(|inner| {
		unset(&mut inner.agents.claude.data["accounts"], account);
		unset(&mut inner.agents.claude.data["models"], account);
		models::forget_api_models(account);
		let _ = std::fs::remove_dir_all(inner.claude_folder(account));
		if inner.agents.claude.data.opt_s("active") == Some(account) {
			inner.agents.claude.data["active"] = Value::Null;
			inner.agents.claude.data["active"] = inner.claude_list().list("accounts").first().map(|a| a["id"].clone()).unwrap_or(Value::Null);
		}
		inner.claude_changed();
	});
	Ok(())
}

/// The API's own list for an account, when it is an API key: asked outside the lock.
async fn api_list(core: &Arc<Core>, account: &str, warn: &mut (dyn FnMut(String) + Send)) -> Option<Vec<ApiModel>> {
	let holder = core.with(|inner| inner.claude_key_holder(account));
	models::api_models(Some(&holder), account, warn, &models::Deps::real()).await
}

/// A session's own list (`supportedModels()`), with the API's laid over it for an API-key account,
/// remembered for the picker. Returns the rows, for settling the session onto the listed name.
pub async fn models_listed(core: &Arc<Core>, account: &str, infos: &[Value], warn: &mut (dyn FnMut(String) + Send)) -> Vec<Value> {
	let listed: Vec<Value> = infos.iter().filter(|m| !m.s("value").is_empty()).map(kept_row).collect();
	let api = api_list(core, account, warn).await;
	let merged = models::with_api_models(&listed, api.as_deref());
	core.with(|inner| inner.claude_keep(account, &merged));
	merged
}

/// For an API-key account no session has listed yet, the API's own list is the picker's. Asked
/// when the accounts are looked at and when such an account signs in; kept ten minutes.
pub async fn ask_api(core: &Arc<Core>, account: &str) {
	if core.with(|inner| inner.claude_off() || inner.claude_key_holder(account).kind.as_deref() != Some("api")) {
		return;
	}
	let Some(api) = api_list(core, account, &mut |_| {}).await.filter(|a| !a.is_empty()) else { return };
	core.with(|inner| {
		let known = inner.claude_rows(Some(account));
		let rows = if known.is_empty() { models::api_rows(&api) } else { models::with_api_models(&known, Some(&api)) };
		inner.claude_keep(account, &rows);
	});
}

/// Who is signed in to the folder of a sign-in under way.
async fn identity_in(core: &Arc<Core>, folder: &std::path::Path) -> Identity {
	let (binary, mut env) = core.with(|inner| (inner.claude_executable(), inner.claude_env(Some(MACHINE))));
	env.retain(|(key, _)| key != "CLAUDE_CONFIG_DIR" && key != "CLAUDE_SECURESTORAGE_CONFIG_DIR");
	let folder = folder.to_string_lossy().to_string();
	env.push(("CLAUDE_CONFIG_DIR".into(), folder.clone()));
	env.push(("CLAUDE_SECURESTORAGE_CONFIG_DIR".into(), folder));
	match identity_from(&run(binary, env, &["auth", "status"], 15_000).await.1) {
		Identity::Unknown => Identity::SignedOut,
		known => known,
	}
}

/// Starts `claude auth login` for a new account and returns the address to open.
pub async fn sign_in(core: &Arc<Core>, method: &str) -> ZResult<Value> {
	let flag = login_flag(method).ok_or_else(|| ZError::invalid("Sign in with a subscription or an API key"))?;
	let (turn, folder) = core.with(|inner| -> ZResult<_> {
		inner.claude_cancel_sign_in();
		let binary = inner.claude_executable().filter(|_| !inner.claude_off()).ok_or_else(|| ZError::new("not_supported", "Claude Code is not installed on this machine, so there is nothing to sign in with. Run npm install in the src/sidecar folder of ZimmoOS."))?;
		let account = id("a_", 4);
		let folder = inner.claude_folder(&account);
		std::fs::create_dir_all(&folder)?;
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			let _ = std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700));
		}
		let mut env = inner.claude_env(Some(MACHINE));
		env.retain(|(key, _)| !["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "ANTHROPIC_API_KEY"].contains(&key.as_str()));
		env.push(("CLAUDE_CONFIG_DIR".into(), folder.to_string_lossy().to_string()));
		env.push(("CLAUDE_SECURESTORAGE_CONFIG_DIR".into(), folder.to_string_lossy().to_string()));
		let mut child = tokio::process::Command::new(binary)
			.args(["auth", "login", flag])
			.env_clear()
			.envs(env)
			.stdin(std::process::Stdio::piped())
			.stdout(std::process::Stdio::piped())
			.stderr(std::process::Stdio::piped())
			.kill_on_drop(true)
			.spawn()
			.map_err(|_| ZError::invalid("Claude's sign-in would not start."))?;
		inner.agents.claude.flows += 1;
		let turn = inner.agents.claude.flows;
		let (stdin, typed) = mpsc::unbounded_channel::<String>();
		let (ended, exited) = watch::channel(None);
		let kill = Arc::new(Notify::new());
		inner.agents.claude.flow = Some(Flow { id: account, turn, folder: folder.clone(), method: method.to_string(), url: None, said: String::new(), errors: String::new(), landing: false, polling: true, stdin, kill: kill.clone(), exited });
		let (out, err, input) = (child.stdout.take(), child.stderr.take(), child.stdin.take());
		inner.defer(move |core| Box::pin(follow_sign_in(core, turn, child, out, err, input, typed, ended, kill)));
		Ok((turn, folder))
	})?;

	// the address shows within a moment; a sign-in that would not start says why
	let shown = core.wait_for(20_000, |inner| inner.claude_flow(turn).map(|flow| (flow.url.clone(), *flow.exited.borrow())).filter(|(url, exited)| url.is_some() || exited.is_some()).or(if inner.agents.claude.flow.as_ref().is_none_or(|f| f.turn != turn) { Some((None, Some(1))) } else { None })).await;
	let url = shown.and_then(|(url, _)| url);
	let Some(url) = url else {
		return Err(core.with(|inner| {
			let why = inner.claude_flow(turn).map(|flow| last_line(&flow.errors, None).or(Some(flow.said.clone()).filter(|s| !s.is_empty()))).unwrap_or_default();
			inner.claude_drop(turn);
			ZError::invalid(why.unwrap_or("Claude's sign-in would not start.".into()))
		}));
	};
	// some sign-ins finish in the browser alone: the account is then signed in before any code is pasted
	let polled = core.clone();
	tokio::spawn(async move {
		loop {
			tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
			if !polled.with(|inner| inner.claude_flow(turn).is_some_and(|flow| flow.polling && !flow.landing)) {
				return;
			}
			let who = identity_in(&polled, &folder).await;
			if matches!(who, Identity::SignedIn { .. }) && polled.with(|inner| inner.claude_flow(turn).is_some_and(|flow| flow.polling && !flow.landing) && inner.claude_land(turn, &who).is_some()) {
				return;
			}
		}
	});
	core.with(|inner| inner.claude_tell());
	Ok(json!({ "url": url, "method": method }))
}

/// The sign-in's process: what it prints is read for the address, what the person pastes is typed
/// into it, and its end is told.
#[allow(clippy::too_many_arguments)]
async fn follow_sign_in(core: Arc<Core>, turn: u64, mut child: tokio::process::Child, out: Option<tokio::process::ChildStdout>, err: Option<tokio::process::ChildStderr>, input: Option<tokio::process::ChildStdin>, mut typed: mpsc::UnboundedReceiver<String>, ended: watch::Sender<Option<i32>>, kill: Arc<Notify>) {
	static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"https?://\S+").expect("a pattern"));
	let reading = core.clone();
	let read_out = tokio::spawn(async move {
		let Some(mut out) = out else { return };
		let mut chunk = vec![0u8; 4096];
		while let Ok(n) = out.read(&mut chunk).await {
			if n == 0 {
				break;
			}
			let text = plain(&String::from_utf8_lossy(&chunk[..n]));
			reading.with(|inner| {
				let Some(flow) = inner.claude_flow(turn) else { return };
				for raw in text.split('\n').map(|l| l.trim_end_matches('\r')) {
					if let Some(link) = LINK.find(raw) {
						flow.url.get_or_insert(link.as_str().to_string());
					} else if !raw.trim().is_empty() && !raw.to_lowercase().contains("paste code") {
						flow.said = raw.trim().to_string();
					}
				}
				inner.wake.notify_waiters();
			});
		}
	});
	let erring = core.clone();
	let read_err = tokio::spawn(async move {
		let Some(mut err) = err else { return };
		let mut chunk = vec![0u8; 4096];
		while let Ok(n) = err.read(&mut chunk).await {
			if n == 0 {
				break;
			}
			let text = plain(&String::from_utf8_lossy(&chunk[..n]));
			erring.with(|inner| {
				if let Some(flow) = inner.claude_flow(turn) {
					let all = format!("{}{text}", flow.errors);
					flow.errors = all.chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
				}
			});
		}
	});
	let typing = tokio::spawn(async move {
		let Some(mut input) = input else { return };
		while let Some(text) = typed.recv().await {
			if input.write_all(text.as_bytes()).await.is_err() || input.flush().await.is_err() {
				break;
			}
		}
	});
	let code = tokio::select! {
		status = child.wait() => status.ok().and_then(|s| s.code()).unwrap_or(1),
		_ = kill.notified() => {
			let _ = child.kill().await;
			1
		}
	};
	// what it said last is read before its end is told
	let _ = tokio::time::timeout(std::time::Duration::from_millis(500), async {
		let _ = read_out.await;
		let _ = read_err.await;
	})
	.await;
	typing.abort();
	let _ = ended.send(Some(code));
	core.wake.notify_waiters();
}

/// The code the browser showed at the end of the sign-in.
pub async fn finish_sign_in(core: &Arc<Core>, code: &str) -> ZResult<Value> {
	let text = code.trim().to_string();
	let (turn, account, folder, mut exited) = core.with(|inner| -> ZResult<_> {
		let flow = inner.agents.claude.flow.as_mut().ok_or_else(|| ZError::invalid("No sign-in is under way. Start again."))?;
		if text.is_empty() {
			return Err(ZError::invalid("Paste the code the browser showed at the end of the sign-in."));
		}
		flow.polling = false;
		let _ = flow.stdin.send(format!("{text}\n"));
		Ok((flow.turn, flow.id.clone(), flow.folder.clone(), flow.exited.clone()))
	})?;
	let ended = tokio::time::timeout(std::time::Duration::from_secs(60), exited.wait_for(|code| code.is_some())).await.ok().and_then(|r| r.ok().map(|code| code.unwrap_or(1)));
	let stopped = core.with(|inner| -> Option<ZResult<Value>> {
		if inner.claude_flow(turn).is_some() {
			return None;
		}
		// the browser finished it first
		Some(inner.agents.claude.data["accounts"].get(&account).cloned().ok_or_else(|| ZError::invalid("This sign-in was stopped. Start again.")))
	});
	if let Some(out) = stopped {
		return out;
	}
	if ended != Some(0) {
		return Err(core.with(|inner| {
			let why = if ended.is_none() { Some("Claude's sign-in did not finish. Start again.".to_string()) } else { inner.claude_flow(turn).and_then(|flow| last_line(&flow.errors, None).or(Some(flow.said.clone()).filter(|s| !s.is_empty()))) };
			inner.claude_drop(turn);
			ZError::invalid(why.unwrap_or("Claude's sign-in failed.".into()))
		}));
	}
	let who = identity_in(core, &folder).await;
	core.with(|inner| {
		if !matches!(who, Identity::SignedIn { .. }) {
			inner.claude_drop(turn);
			return Err(ZError::invalid("Claude's sign-in ended without an account. Start again."));
		}
		if let Some(flow) = inner.claude_flow(turn) {
			flow.landing = true;
		}
		inner.claude_land(turn, &who).or_else(|| inner.agents.claude.data["accounts"].get(&account).cloned()).ok_or_else(|| ZError::invalid("This sign-in was stopped. Start again."))
	})
}
