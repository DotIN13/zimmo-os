//! Backends: an app's own code, when a page alone is not enough (spec §3.5).
//!
//! The backend computes; the state stays in the Core and the window is still a page. It never draws.
//! One backend per app, started when its window asks for `backend/…` or an agent calls it, and
//! stopped after `idleMinutes` without a request. A backend with `jobs: true`, started as a job,
//! keeps running under its task until it ends, is stopped, or its wall-time budget runs out.
//!
//! It runs as an actor of its own, "Trip Planner (app)", with its own key and only the app's
//! capabilities, never its author's (S1). And it runs fenced, in one of two ways (spec §11.5):
//!
//!   WebAssembly   `"backend": { "wasm": "main.wasm" }`: a module run for each request, which can
//!                 reach its data folder and the Core and nothing else (`backends/wasm.rs`). The
//!                 same fence on every system.
//!   a process     `"backend": { "run": "node main.mjs" }`: for what cannot be WebAssembly. It runs
//!                 inside the system's own sandbox (`backends/sandbox.rs`): it reads its own folder,
//!                 writes its data folder, and its only network is the Core's door for backends.
//!                 Where the system has no such sandbox it is refused, never run unfenced.
//!
//! Either way its changes go through the Core's tools as the app, and its way to the web is the
//! egress proxy (`net.rs`). The contract an app's author writes against is docs/BACKENDS.md.

use crate::apps::App;
use crate::core::{Core, Inner};
use crate::db::Db;
use crate::error::{ZError, ZResult};
use crate::packages::encode;
use crate::tools::Registry;
use crate::util::{clip, id, now, random_bytes, Rec};
use base64::Engine as _;
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncBufReadExt;

pub mod sandbox;
#[cfg(feature = "wasm-backends")]
pub mod wasm;
#[path = "tools/backends.rs"]
mod tools;

const HOUR: f64 = 3_600_000.0;

pub struct Backends {
	/// app id → its running backend.
	running: IndexMap<String, Backend>,
	/// The apps whose backend is being started right now: a second request waits for the first.
	starting: HashSet<String>,
	/// app id → the log of its backend's last run.
	last: HashMap<String, VecDeque<Value>>,
	/// Is the round that stops idle backends and jobs past their budget going?
	sweeping: bool,
	client: Option<reqwest::Client>,
}

impl Backends {
	pub fn load(_: &Db) -> ZResult<Backends> {
		Ok(Backends { running: IndexMap::new(), starting: HashSet::new(), last: HashMap::new(), sweeping: false, client: None })
	}
}

pub fn bind(r: &mut Registry) {
	tools::bind(r);
}

/// How a backend runs.
enum Runs {
	Process { pid: u32, port: u16 },
	#[cfg(feature = "wasm-backends")]
	Wasm(Arc<wasm::Loaded>),
}

struct Backend {
	/// "j_…": what a job is stopped by.
	id: String,
	runs: Runs,
	key: String,
	started: i64,
	last_used: i64,
	logs: VecDeque<Value>,
	task: Option<String>,
	job: bool,
	by: Option<String>,
	/// Milliseconds without a request after which it is stopped, and the most a job may run.
	idle: f64,
	budget: f64,
}

/// How a backend is asked to start.
#[derive(Debug, Clone, Default)]
pub struct Start {
	pub task: Option<String>,
	pub job: bool,
	pub by: Option<String>,
}

/// What a backend answered a window's request with.
pub struct Answer {
	pub status: u16,
	pub mime: String,
	pub body: Vec<u8>,
}

/// A number as JSON writes it: whole when it is whole.
fn number(n: f64) -> Value {
	if n.fract() == 0.0 { json!(n as i64) } else { json!(n) }
}

// ── what is running ──────────────────────────────────────────────────────────

impl Inner {
	fn backends_dir(&self, app: &str) -> PathBuf {
		self.store.inner.join("backends").join(encode(app))
	}

	pub fn backends_status(&self, app: &str) -> Value {
		let Some(b) = self.backends.running.get(app) else { return json!({ "app": app, "running": false }) };
		let (pid, port, wasm) = match &b.runs {
			Runs::Process { pid, port } => (json!(pid), json!(port), None),
			#[cfg(feature = "wasm-backends")]
			Runs::Wasm(loaded) => (Value::Null, Value::Null, Some(loaded.file.clone())),
		};
		let mut status = json!({ "app": app, "running": true, "pid": pid, "port": port, "started": b.started, "lastUsed": b.last_used, "job": b.job, "task": b.task, "sandboxed": true, "budgetHours": if b.job { number(b.budget / HOUR) } else { Value::Null } });
		if let Some(file) = wasm {
			status["wasm"] = json!(file);
		}
		status
	}

	/// Jobs: long-running backends under a task, with their budgets (spec §3.5, S9).
	pub fn backends_jobs(&self) -> Vec<Value> {
		self.backends.running.iter().filter(|(_, b)| b.job).map(|(app, b)| json!({ "id": b.id, "app": app, "task": b.task, "by": b.by, "started": b.started, "runningMinutes": ((now() - b.started) as f64 / 60_000.0).round() as i64, "budgetHours": number(b.budget / HOUR) })).collect()
	}

	/// What a backend wrote, newest last: its running log, or that of its last run.
	pub fn backends_logs(&self, app: &str, since: i64) -> Vec<Value> {
		let lines = self.backends.running.get(app).map(|b| &b.logs).or(self.backends.last.get(app));
		let after: Vec<Value> = lines.into_iter().flatten().filter(|l| l.i("at") > since).cloned().collect();
		after[after.len().saturating_sub(200)..].to_vec()
	}

	/// Adds what a backend wrote to its log, a line each; the log keeps its newest 500.
	fn backends_log(&mut self, app: &str, backend: &str, stream: &str, text: &str) {
		let Some(b) = self.backends.running.get_mut(app).filter(|b| b.id == backend) else { return };
		for line in text.split('\n').filter(|line| !line.is_empty()) {
			b.logs.push_back(json!({ "at": now(), "stream": stream, "line": clip(line, 500) }));
		}
		while b.logs.len() > 500 {
			b.logs.pop_front();
		}
	}

	/// Asks a backend to end. A process is asked first, and made to three seconds later.
	pub fn backends_stop(&mut self, app: &str) -> Value {
		let Some(b) = self.backends.running.get(app) else { return json!({ "app": app, "running": false }) };
		match &b.runs {
			Runs::Process { pid, .. } => {
				let (pid, backend, app_id) = (*pid, b.id.clone(), app.to_string());
				signal(pid, libc::SIGTERM);
				self.defer(move |core| {
					Box::pin(async move {
						tokio::time::sleep(Duration::from_secs(3)).await;
						core.with(|inner| {
							if inner.backends.running.get(&app_id).is_some_and(|b| b.id == backend) {
								signal(pid, libc::SIGKILL);
							}
						});
					})
				});
			}
			#[cfg(feature = "wasm-backends")]
			Runs::Wasm(_) => {
				let backend = b.id.clone();
				self.backends_ended(app, &backend, Some(0));
			}
		}
		json!({ "app": app, "running": false, "stopped": true })
	}

	pub fn backends_stop_job(&mut self, job: &str) -> ZResult<Value> {
		let app = self.backends.running.iter().find(|(_, b)| b.id == job).map(|(app, _)| app.clone()).ok_or_else(|| ZError::not_found(format!("No job \"{job}\"")))?;
		Ok(self.backends_stop(&app))
	}

	/// Stop halts the backends of apps an agent wrote, with the agent (spec §2.3).
	pub fn backends_stop_author(&mut self, agent: &str) {
		let running: Vec<String> = self.backends.running.keys().cloned().collect();
		for app in running {
			if self.apps.get(&app).is_some_and(|a| a.author.as_deref() == Some(agent)) {
				self.backends_stop(&app);
			}
		}
	}

	/// A backend ended, by itself or because it was stopped: its key is good for nothing more.
	fn backends_ended(&mut self, app: &str, backend: &str, code: Option<i32>) {
		self.backends_log(app, backend, "err", &format!("ended with code {}", code.map(|c| c.to_string()).unwrap_or("null".into())));
		if !self.backends.running.get(app).is_some_and(|b| b.id == backend) {
			return;
		}
		let Some(b) = self.backends.running.shift_remove(app) else { return };
		self.backends.last.insert(app.to_string(), b.logs);
		self.sessions_logout_key(&b.key);
		self.net_door_forget(app);
		let _ = std::fs::remove_file(self.backends_dir(app).join("key.json"));
		if self.backends.running.is_empty() && self.backends.starting.is_empty() {
			crate::net::door::close(self);
		}
		self.emit("shell.backends", json!({ "app": app, "running": false }));
		self.wake.notify_waiters();
	}

	/// The round, every 20 seconds while anything runs: a job past its budget is stopped and the
	/// person told; a backend nobody asked anything of for its idle time is stopped.
	fn backends_sweep(&mut self) -> bool {
		let at = now();
		let (mut over, mut idle) = (vec![], vec![]);
		for (app, b) in &self.backends.running {
			if b.job && (at - b.started) as f64 > b.budget {
				over.push((app.clone(), b.budget, b.task.clone()));
			} else if !b.job && (at - b.last_used) as f64 > b.idle {
				idle.push(app.clone());
			}
		}
		for (app, budget, task) in over {
			self.backends_stop(&app);
			let name = self.apps.get(&app).map(|a| a.name.clone()).unwrap_or(app.clone());
			let from = self.core_actor();
			let _ = self.notices_send(&from, &json!({ "kind": "error", "title": format!("{name}'s job was stopped: it ran past its {} hours", number(budget / HOUR)), "about": format!("app:{app}"), "task": task }));
		}
		for app in idle {
			self.backends_stop(&app);
		}
		self.backends.sweeping = !self.backends.running.is_empty();
		self.backends.sweeping
	}

	fn backends_keep_sweeping(&mut self) {
		if std::mem::replace(&mut self.backends.sweeping, true) {
			return;
		}
		self.defer(|core| {
			Box::pin(async move {
				loop {
					tokio::time::sleep(Duration::from_secs(20)).await;
					if !core.with(|inner| inner.backends_sweep()) {
						return;
					}
				}
			})
		});
	}

	fn backends_client(&mut self) -> ZResult<reqwest::Client> {
		if let Some(client) = &self.backends.client {
			return Ok(client.clone());
		}
		let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(30)).build().map_err(ZError::internal)?;
		self.backends.client = Some(client.clone());
		Ok(client)
	}
}

fn signal(pid: u32, how: i32) {
	// 0 would mean "every process of this group", the Core among them
	if pid == 0 || pid > i32::MAX as u32 {
		return;
	}
	// SAFETY: asks the system to signal one process by its number; nothing of ours is touched
	unsafe {
		libc::kill(pid as i32, how);
	}
}

// ── starting ─────────────────────────────────────────────────────────────────

/// What the first look at a start found.
enum Begin {
	Running(Value),
	/// Someone else is starting it: wait, and look again.
	Wait,
	Go { data: PathBuf, spec: Value },
}

impl Inner {
	fn backends_begin(&mut self, app: &App, how: &Start) -> ZResult<Begin> {
		let spec = app.manifest.get("backend").cloned().unwrap_or(Value::Null);
		if !spec.b("run") && !spec.b("wasm") {
			return Err(ZError::invalid(format!("{} has no backend: its manifest has no \"backend\": {{ \"run\": … }}", app.name)));
		}
		if how.job && !spec.b("jobs") {
			return Err(ZError::invalid(format!("{}'s backend does not run jobs (\"jobs\": true in its manifest)", app.name)));
		}
		if how.job && spec.b("wasm") {
			return Err(ZError::invalid(format!("{}'s backend is WebAssembly: it answers requests, and does not run as a job", app.name)));
		}
		// made for other systems than this one (`runsOn.systems`): said, not tried
		if let Some(systems) = app.manifest["runsOn"].get("systems").and_then(Value::as_array) {
			let here = std::env::consts::OS;
			if !systems.iter().any(|s| s.as_str() == Some(here)) {
				let made_for: Vec<&str> = systems.iter().filter_map(Value::as_str).collect();
				return Err(ZError::new("cannot_open", format!("{}'s backend does not run on this machine: it was made for {}, and this is {here}", app.name, if made_for.is_empty() { "no system".to_string() } else { made_for.join(", ") })));
			}
		}
		if app.disabled {
			return Err(ZError::new("cannot_open", format!("{} is switched off", app.name)));
		}
		if let Some(existing) = self.backends.running.get_mut(&app.id) {
			existing.last_used = now();
			return Ok(Begin::Running(self.backends_status(&app.id)));
		}
		if !self.backends.starting.insert(app.id.clone()) {
			return Ok(Begin::Wait);
		}
		let data = self.backends_dir(&app.id).join("data");
		if let Err(e) = std::fs::create_dir_all(&data) {
			self.backends.starting.remove(&app.id);
			return Err(e.into());
		}
		Ok(Begin::Go { data, spec })
	}

	/// The backend is up: it is written down as running, and everyone is told.
	fn backends_began(&mut self, app: &App, how: &Start, spec: &Value, runs: Runs, key: String) -> String {
		let at = now();
		let backend = id("j_", 4);
		let hours = spec.get("budgetHours").and_then(Value::as_f64).unwrap_or(8.0).min(8.0);
		let minutes = spec.get("idleMinutes").and_then(Value::as_f64).unwrap_or(10.0);
		self.backends.running.insert(app.id.clone(), Backend { id: backend.clone(), runs, key, started: at, last_used: at, logs: VecDeque::new(), task: how.task.clone(), job: how.job, by: how.by.clone(), idle: minutes * 60_000.0, budget: hours * HOUR });
		self.backends.starting.remove(&app.id);
		self.emit("shell.backends", json!({ "app": app.id, "running": true }));
		self.backends_keep_sweeping();
		self.wake.notify_waiters();
		backend
	}

	/// A key of its own for a backend, as the app's actor. Returns the key's id and the private half.
	fn backends_key(&mut self, app: &str) -> (String, String) {
		let pair = ed25519_dalek::SigningKey::from_bytes(&random_bytes(32).try_into().expect("32 bytes"));
		let b64 = base64::engine::general_purpose::STANDARD;
		// the two halves as the usual files hold them (SPKI and PKCS#8)
		let public = b64.encode([&[0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00][..], pair.verifying_key().as_bytes()].concat());
		let private = b64.encode([&[0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20][..], &pair.to_bytes()].concat());
		let key = self.sessions_issue_app_key(&format!("app:{app}"), &public);
		(key.s("id").to_string(), format!("-----BEGIN PRIVATE KEY-----\n{private}\n-----END PRIVATE KEY-----\n"))
	}
}

/// Starts an app's backend, or says how the one that runs stands.
pub async fn start(core: &Arc<Core>, app: &Arc<App>, how: Start) -> ZResult<Value> {
	let (data, spec) = loop {
		match core.with(|inner| inner.backends_begin(app, &how))? {
			Begin::Running(status) => return Ok(status),
			Begin::Go { data, spec } => break (data, spec),
			Begin::Wait => {
				let app_id = app.id.clone();
				core.wait_for(15_000, |inner| (!inner.backends.starting.contains(&app_id)).then_some(())).await;
			}
		}
	};
	let begun = if spec.b("wasm") { start_wasm(core, app, &how, &spec, &data).await } else { start_process(core, app, &how, &spec, &data).await };
	if begun.is_err() {
		// whoever waited for this start looks again, and tries for themselves
		core.with(|inner| {
			inner.backends.starting.remove(&app.id);
			if inner.backends.running.is_empty() && inner.backends.starting.is_empty() {
				crate::net::door::close(inner);
			}
			inner.wake.notify_waiters();
		});
	}
	begun
}

#[cfg(feature = "wasm-backends")]
async fn start_wasm(core: &Arc<Core>, app: &Arc<App>, how: &Start, spec: &Value, data: &std::path::Path) -> ZResult<Value> {
	let (id, dir, spec_owned, data) = (app.id.clone(), app.dir.clone(), spec.clone(), data.to_path_buf());
	let loaded = tokio::task::spawn_blocking(move || wasm::load(&id, &dir, &spec_owned, &data)).await.map_err(ZError::internal)??;
	Ok(core.with(|inner| {
		// nothing signs with this key: the module's calls are made by the Core itself, as the app
		let (key, _) = inner.backends_key(&app.id);
		let file = loaded.file.clone();
		let backend = inner.backends_began(app, how, spec, Runs::Wasm(Arc::new(loaded)), key);
		inner.backends_log(&app.id, &backend, "out", &format!("loaded {file}"));
		inner.backends_status(&app.id)
	}))
}

#[cfg(not(feature = "wasm-backends"))]
async fn start_wasm(_: &Arc<Core>, app: &Arc<App>, _: &Start, _: &Value, _: &std::path::Path) -> ZResult<Value> {
	Err(ZError::new("not_supported", format!("{}'s backend is WebAssembly, and this ZimmoOS was built without it", app.name)))
}

async fn start_process(core: &Arc<Core>, app: &Arc<App>, how: &Start, spec: &Value, data: &std::path::Path) -> ZResult<Value> {
	let words: Vec<String> = spec.s("run").split_whitespace().map(str::to_string).collect();
	let Some((name, args)) = words.split_first() else { return Err(ZError::invalid(format!("{}'s backend has nothing to run", app.name))) };
	let path = std::env::var("PATH").unwrap_or("/usr/bin:/bin".into());
	let program = sandbox::find_program(name, &app.dir, &path).ok_or_else(|| ZError::invalid(format!("{}'s backend needs \"{name}\", which is not on this machine", app.name)))?;
	sandbox::available().map_err(|why| ZError::new("cannot_open", format!("{}'s backend was not started: a backend runs only inside a sandbox, and {why}", app.name)))?;
	let door = crate::net::door::open(core).await?;
	let port = free_port().await?;

	// its own key, as the app's actor, and its own way to the egress proxy
	let dir = core.with(|inner| inner.backends_dir(&app.id));
	let key_file = dir.join("key.json");
	let (key, token) = core.with(|inner| -> ZResult<(String, String)> {
		let (key, private) = inner.backends_key(&app.id);
		write_private(&key_file, &json!({ "url": format!("http://127.0.0.1:{door}/mcp"), "name": app.name, "key": key, "privateKey": private }).to_string())?;
		Ok((key, inner.net_door_token(&app.id, how.task.as_deref())))
	})?;
	let lib = core.install.join("system").join("lib");
	let reach = sandbox::Reach { app: app.dir.clone(), data: data.to_path_buf(), key_file: key_file.clone(), lib: lib.clone(), program, door, port };
	let mut command = sandbox::command(&reach, args)?;
	// a cut-down environment: nothing of the Core's own, or of whoever started the Core
	command
		.env_clear()
		.env("PATH", &path)
		.env("HOME", data)
		.env("TMPDIR", data)
		.env("PORT", port.to_string())
		.env("ZIMMO_KEY_FILE", &key_file)
		.env("ZIMMO_APP_DATA", data)
		.env("ZIMMO_LIB", lib.join("backend.mjs"))
		.env("ZIMMO_NET", format!("http://127.0.0.1:{door}/net/{token}/"))
		.env("ZIMMO_TASK", how.task.as_deref().unwrap_or(""))
		.current_dir(&app.dir)
		.stdin(std::process::Stdio::null())
		.stdout(std::process::Stdio::piped())
		.stderr(std::process::Stdio::piped())
		.kill_on_drop(true);
	let mut child = match command.spawn() {
		Ok(child) => child,
		Err(e) => {
			core.with(|inner| inner.sessions_logout_key(&key));
			return Err(ZError::invalid(format!("{}'s backend could not start: {e}", app.name)));
		}
	};
	let pid = child.id().unwrap_or(0);
	let backend = core.with(|inner| inner.backends_began(app, how, spec, Runs::Process { pid, port }, key));

	// what it writes is its log; when it ends, it is no longer running
	let mut readers = vec![];
	let streams: [(&'static str, Option<Box<dyn tokio::io::AsyncRead + Send + Unpin>>); 2] = [("out", child.stdout.take().map(|s| Box::new(s) as _)), ("err", child.stderr.take().map(|s| Box::new(s) as _))];
	for (stream, pipe) in streams {
		let Some(pipe) = pipe else { continue };
		let (core, app_id, backend) = (core.clone(), app.id.clone(), backend.clone());
		readers.push(tokio::spawn(async move {
			let mut lines = tokio::io::BufReader::new(pipe);
			let mut line = vec![];
			while lines.read_until(b'\n', &mut line).await.is_ok_and(|n| n > 0) {
				let text = String::from_utf8_lossy(&line).to_string();
				core.with(|inner| inner.backends_log(&app_id, &backend, stream, &text));
				line.clear();
			}
		}));
	}
	{
		let (core, app_id, backend) = (core.clone(), app.id.clone(), backend.clone());
		tokio::spawn(async move {
			let code = child.wait().await.ok().and_then(|status| status.code());
			// its last words are read before it is written off
			let _ = tokio::time::timeout(Duration::from_secs(1), futures::future::join_all(readers)).await;
			core.with(|inner| inner.backends_ended(&app_id, &backend, code));
		});
	}

	// it is ready when it listens on its port
	let still_running = |inner: &mut Inner| inner.backends.running.get(&app.id).is_some_and(|b| b.id == backend);
	for _ in 0..50 {
		if !core.with(&still_running) {
			break;
		}
		if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
			return Ok(core.with(|inner| inner.backends_status(&app.id)));
		}
		tokio::time::sleep(Duration::from_millis(100)).await;
	}
	core.with(|inner| {
		if still_running(inner) {
			return Ok(inner.backends_status(&app.id));
		}
		let said: Vec<String> = inner.backends.last.get(&app.id).into_iter().flatten().filter(|l| l.s("stream") == "err").map(|l| l.s("line").to_string()).collect();
		Err(ZError::invalid(format!("{}'s backend ended at once: {}", app.name, said[said.len().saturating_sub(3)..].join(" | "))))
	})
}

async fn free_port() -> ZResult<u16> {
	Ok(tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?.local_addr()?.port())
}

/// Writes a file only this user can read.
fn write_private(file: &std::path::Path, text: &str) -> ZResult<()> {
	use std::io::Write;
	let mut options = std::fs::OpenOptions::new();
	options.write(true).create(true).truncate(true);
	#[cfg(unix)]
	{
		use std::os::unix::fs::OpenOptionsExt;
		options.mode(0o600);
	}
	let _ = std::fs::remove_file(file);
	options.open(file)?.write_all(text.as_bytes())?;
	Ok(())
}

// ── asking a backend ─────────────────────────────────────────────────────────

/// A window's `fetch("backend/…")`: carried to the app's backend, started if it is not running.
pub async fn route(core: &Arc<Core>, window: &Value, path_and_query: &str, method: &str, body: Option<Vec<u8>>) -> ZResult<Answer> {
	let app = core.with(|inner| inner.apps.need(window.s("app")))?;
	ask(core, &app, window.opt_s("task"), path_and_query, method, "application/json", "*/*", body).await
}

/// One request to an app's backend, started first if it is not running.
#[allow(clippy::too_many_arguments)]
pub async fn ask(core: &Arc<Core>, app: &Arc<App>, task: Option<&str>, path_and_query: &str, method: &str, content_type: &str, accept: &str, body: Option<Vec<u8>>) -> ZResult<Answer> {
	enum Way {
		Port(u16, reqwest::Client),
		#[cfg(feature = "wasm-backends")]
		Module(Arc<wasm::Loaded>, String, Option<String>),
	}
	let way = |inner: &mut Inner| -> ZResult<Option<Way>> {
		let Some(b) = inner.backends.running.get_mut(&app.id) else { return Ok(None) };
		b.last_used = now();
		Ok(Some(match &b.runs {
			Runs::Process { port, .. } => Way::Port(*port, inner.backends_client()?),
			#[cfg(feature = "wasm-backends")]
			Runs::Wasm(loaded) => Way::Module(loaded.clone(), b.id.clone(), b.task.clone()),
		}))
	};
	let found = match core.with(&way)? {
		Some(found) => found,
		None => {
			start(core, app, Start { task: task.map(str::to_string), ..Default::default() }).await?;
			core.with(&way)?.ok_or_else(|| ZError::not_found(format!("{}'s backend did not answer: it ended", app.name)))?
		}
	};
	match found {
		Way::Port(port, client) => {
			let silent = |why: String| ZError::not_found(format!("{}'s backend did not answer: {why}", app.name));
			let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| ZError::invalid("That is not a way to ask"))?;
			let asking = client.request(method, format!("http://127.0.0.1:{port}/{path_and_query}")).header("content-type", content_type).header("accept", accept).body(body.unwrap_or_default());
			let response = asking.send().await.map_err(|e| silent(if e.is_timeout() { "it took more than 30 seconds".into() } else { clip(&e.to_string(), 200) }))?;
			let status = response.status().as_u16();
			let mime = response.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
			let body = response.bytes().await.map_err(|e| silent(clip(&e.to_string(), 200)))?.to_vec();
			Ok(Answer { status, mime, body })
		}
		#[cfg(feature = "wasm-backends")]
		Way::Module(loaded, backend, started_under) => {
			let request = wasm::Request { method: method.to_string(), path_and_query: path_and_query.to_string(), content_type: content_type.to_string(), accept: accept.to_string(), body: body.unwrap_or_default(), task: started_under.or(task.map(str::to_string)) };
			let running = core.clone();
			let reply = tokio::task::spawn_blocking(move || wasm::run(&running, &loaded, request)).await.map_err(ZError::internal)??;
			core.with(|inner| inner.backends_log(&app.id, &backend, "err", &reply.log.join("\n")));
			Ok(Answer { status: reply.status, mime: reply.mime, body: reply.body })
		}
	}
}

/// Stops every backend and job: the Core is closing. A process is given three seconds to end.
pub async fn stop_all(core: &Arc<Core>) {
	let pids = core.with(|inner| {
		let running: Vec<String> = inner.backends.running.keys().cloned().collect();
		let pids: Vec<u32> = inner.backends.running.values().filter_map(|b| if let Runs::Process { pid, .. } = &b.runs { Some(*pid) } else { None }).collect();
		for app in running {
			inner.backends_stop(&app);
		}
		pids
	});
	if core.wait_for(3000, |inner| inner.backends.running.is_empty().then_some(())).await.is_none() {
		for pid in pids {
			signal(pid, libc::SIGKILL);
		}
	}
	core.with(crate::net::door::close);
}

#[cfg(test)]
#[path = "backends_tests.rs"]
mod tests;
