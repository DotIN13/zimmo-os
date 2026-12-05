//! One agent's Claude Code session: the line to Claude, as the Core holds it.
//!
//! The conversation itself (its transcript, its queue, its turns) is chats.rs; the process that
//! drives the SDK is the sidecar. This file is everything in between that decides: what a session
//! is started with for an agent, what it is allowed to touch, how what it says is turned into items
//! of the transcript, and how its asks reach the person.
//!
//! An agent is a normal Claude Code agent with one addition and one limit. The addition is the
//! zimmo tools, through which it opens windows and changes what the person sees. The limit is its
//! reach: its own file tools and its shell work only in the folders its capabilities name (its own
//! folder always; in auto mode, the person's whole home). Every file tool is checked against the
//! same permission table as every other door of the Core, and the shell runs in the system's
//! sandbox with the same folders. A file it writes itself is taken into the Core's log as its change.

use super::claude::model_name;
use super::models;
use super::sidecar::last_chars;
use super::words::{cut, sdk_error, text_of, wants};
use crate::can::Actor;
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::sessions::EFFORTS;
use crate::util::{now, random_bytes, truthy, Rec};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// A process nobody has spoken to for this long is let go; the conversation stays.
const IDLE: u64 = 15 * 60_000;

/// Which field of a tool's input names the file it reads.
fn reads_field(tool: &str) -> Option<&'static str> {
	match tool {
		"Read" => Some("file_path"),
		"Glob" | "Grep" => Some("path"),
		_ => None,
	}
}

/// Which field of a tool's input names the file it writes.
fn writes_field(tool: &str) -> Option<&'static str> {
	match tool {
		"Write" | "Edit" | "MultiEdit" => Some("file_path"),
		"NotebookEdit" => Some("notebook_path"),
		_ => None,
	}
}

pub struct Session {
	/// The name the sidecar knows this session by.
	pub handle: String,
	/// The assistant item whose words are arriving.
	open: Option<i64>,
	/// tool use id → the tool call as an item.
	tools: HashMap<String, ToolRun>,
	/// Asks this session is waiting on.
	asks: Vec<Ask>,
	/// The last words of the process, for when it dies.
	pub errors: String,
	pub account: String,
	key: Option<String>,
	key_file: Option<PathBuf>,
	/// The name the process was opened on.
	started_on: Option<String>,
	/// Whether the session was already moved onto the name its login lists the model under.
	settled: bool,
	/// Counts each time it is spoken to: the idle timer of an earlier time does nothing.
	rest: u64,
	/// Where Claude keeps this account's own notes.
	config_dir: PathBuf,
	/// The sandbox it was started with (its mode and Mac folders, Settings): when that changes, it
	/// starts again.
	pub fence: String,
}

struct ToolRun {
	n: i64,
	name: String,
	at: i64,
	title: String,
	detail: String,
}

/// A question of the session's that waits for the person: the sidecar's question it answers, and
/// the notification and item that show it.
struct Ask {
	question: String,
	notice: String,
	item: i64,
	waiting_task: Option<String>,
	input: Value,
	kind: AskKind,
}

enum AskKind {
	/// May this tool run: Allow, Always allow, Deny.
	Permit,
	/// The agent's own questions, put one at a time.
	Questions { questions: Vec<Value>, at: usize, answers: Map<String, Value> },
	/// The plan, shown whole.
	Plan,
}

fn real(dir: &Path) -> PathBuf {
	dir.canonicalize().unwrap_or(dir.to_path_buf())
}

/// What of `base` to close so that only `keep` (and what leads to them) stays open: `base` itself
/// when nothing kept is in it; else each entry that neither is kept nor leads to something kept,
/// and the same again inside each entry that leads to one.
fn hide_except(base: &Path, keep: &[PathBuf]) -> Vec<PathBuf> {
	let inside: Vec<&PathBuf> = keep.iter().filter(|k| k.starts_with(base)).collect();
	if inside.is_empty() {
		return vec![base.to_path_buf()];
	}
	if inside.iter().any(|k| k.as_path() == base) {
		return vec![];
	}
	let mut out = Vec::new();
	for name in safe_list(base) {
		let entry = base.join(&name);
		if inside.iter().any(|k| **k == entry) {
			continue;
		}
		if inside.iter().any(|k| k.starts_with(&entry)) {
			out.extend(hide_except(&entry, keep));
		} else {
			out.push(entry);
		}
	}
	out
}

/// The machine's own home folder, by the name each system gives it (HOME on macOS and Linux,
/// USERPROFILE on Windows).
fn machine_home_var() -> Result<String, std::env::VarError> {
	std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE"))
}

/// Whether this machine can fence an agent's commands, and if not, why. Claude Code's sandbox is
/// Seatbelt on macOS and bubblewrap (with socat) on Linux; Windows has none.
pub fn command_fence() -> (bool, &'static str) {
	let on_path = |name: &str| std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(name).is_file()));
	match std::env::consts::OS {
		"macos" => (Path::new("/usr/bin/sandbox-exec").is_file(), "macOS has no sandbox-exec here"),
		"linux" => {
			if on_path("bwrap") && on_path("socat") {
				(true, "")
			} else {
				(false, "this Linux lacks bubblewrap or socat: install both to fence commands")
			}
		}
		"windows" => (false, "Windows has no sandbox for commands"),
		_ => (false, "this system has no sandbox for commands"),
	}
}

fn safe_list(dir: &Path) -> Vec<String> {
	std::fs::read_dir(dir).map(|d| d.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default()
}

fn path_strings(dirs: &[PathBuf]) -> Vec<String> {
	dirs.iter().map(|d| d.to_string_lossy().to_string()).collect()
}

impl Inner {
	fn session(&mut self, agent: &str) -> Option<&mut Session> {
		self.agents.chats.open.get_mut(agent)?.session.as_mut()
	}

	/// The agent whose live session the sidecar knows by this name.
	fn session_agent(&self, handle: &str) -> Option<String> {
		self.agents.chats.open.iter().find(|(_, chat)| chat.session.as_ref().is_some_and(|s| s.handle == handle)).map(|(agent, _)| agent.clone())
	}

	fn session_actor(&self, agent: &str) -> Option<Actor> {
		self.sessions.agents.get(agent).map(|a| self.as_actor(a))
	}

	fn person_name(&self) -> String {
		self.sessions.person().map(|p| p.s("name").to_string()).unwrap_or_default()
	}

	// ── starting ─────────────────────────────────────────────────────────────

	/// Starts a session for an agent, on its model, mode, effort and account; `resume` continues its
	/// conversation. The sidecar is asked to open it; what it cannot open fails the turn.
	pub fn session_start(&mut self, agent_id: &str) -> ZResult<()> {
		let agent = self.sessions_need(agent_id)?.clone();
		let account = self.claude_account_of(&agent).ok_or_else(|| ZError::invalid("No Claude account is signed in. Add one in the composer's model menu."))?;
		self.sidecar_ensure()?;
		let actor = self.as_actor(&agent);
		let home = self.home();
		let own = self.store.host(&format!("{home}/Agents/{agent_id}"))?;
		std::fs::create_dir_all(&own)?;
		let (reads, writes) = self.session_folders(&actor);
		let fenced = self.agents_fenced();
		let mac = self.agents_mac_folders();
		// the model under the name this account's login lists it with (models.rs)
		let model = self.claude_listed(&account, agent.opt_s("model"));
		let env: Map<String, Value> = self.claude_env(Some(&account)).into_iter().map(|(k, v)| (k, json!(v))).collect();
		let config_dir = env.get("CLAUDE_CONFIG_DIR").and_then(Value::as_str).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(machine_home_var().unwrap_or_default()).join(".claude"));
		let mut dirs: Vec<PathBuf> = vec![];
		for dir in reads.iter().chain(&writes) {
			if *dir != own && !dirs.contains(dir) {
				dirs.push(dir.clone());
			}
		}
		// the Mac's own folders it may use: the ones the person listed (Settings, Agents), and with no
		// sandbox the whole Mac home too, as in a terminal
		for (dir, _) in &mac {
			if !dirs.contains(dir) {
				dirs.push(dir.clone());
			}
		}
		if !fenced {
			if let Some(home) = machine_home_var().ok().map(PathBuf::from).filter(|h| h.is_dir()) {
				if !dirs.contains(&home) {
					dirs.push(home);
				}
			}
		}
		let mut sandbox_writes = writes.clone();
		sandbox_writes.extend(mac.iter().filter(|(_, w)| *w).map(|(d, _)| d.clone()));
		let mac_reads: Vec<PathBuf> = mac.iter().map(|(d, _)| d.clone()).collect();
		self.agents.sidecar.opened += 1;
		let handle = format!("{agent_id}#{}", self.agents.sidecar.opened);
		let (relay, key, key_file) = self.session_door(&agent)?;
		let mode = agent.opt_s("mode").unwrap_or("edit");
		let mut options = json!({
			"cwd": own,
			"dirs": path_strings(&dirs),
			"env": env,
			"mode": mode,
			"append": self.session_briefing(&agent, &reads, &writes, fenced, &mac),
			"relay": relay,
			// a shell command can write only in the agent's folders, so outside ask first it runs without a question
			// with the sandbox on (Settings, Agents), a command reaches only its folders; off, it runs as in a terminal
			"sandbox": { "enabled": fenced && command_fence().0, "autoAllowBash": mode != "ask", "allowWrite": path_strings(&sandbox_writes), "denyRead": path_strings(&self.session_hidden(&reads, &mac_reads)) },
		});
		// its skills (tools/skills.rs): the system's plugin, and the names of what is in it
		let skills: Vec<String> = crate::tools::skills::all(&self.install).iter().map(|s| format!("zimmo:{}", s.name)).collect();
		if !skills.is_empty() {
			options["plugin"] = json!(crate::tools::skills::plugin(&self.install));
			options["skills"] = json!(skills);
		}
		if let Some(executable) = self.claude_executable() {
			options["executable"] = json!(executable);
		}
		// Claude's own default is asked for by naming no model: Claude Code then chooses, as it would
		// in a terminal (docs/SIDECAR.md: "left out for the provider's own")
		if let Some(model) = model.as_deref().filter(|m| *m != super::claude::DEFAULT_MODEL) {
			options["model"] = json!(model);
		}
		if let Some(effort) = agent.opt_s("effort").filter(|e| EFFORTS.contains(e)) {
			options["effort"] = json!(effort);
		}
		if let Some(resume) = agent.opt_s("session").filter(|s| !s.is_empty()) {
			options["resume"] = json!(resume);
		}
		let opened = self.sidecar_request(json!({ "do": "open", "session": handle, "options": options }));
		let session = Session { handle: handle.clone(), open: None, tools: HashMap::new(), asks: vec![], errors: String::new(), account, key: Some(key), key_file: Some(key_file), started_on: model, settled: false, rest: 0, config_dir, fence: self.agents_fence_mark() };
		self.agents.chats.open.get_mut(agent_id).ok_or_else(|| ZError::not_found(format!("No agent \"{agent_id}\"")))?.session = Some(session);
		let agent_id = agent_id.to_string();
		self.defer(move |core| {
			Box::pin(async move {
				let why = match opened.await {
					Ok(Ok(_)) => return,
					Ok(Err(why)) => why,
					Err(_) => "The agent sidecar stopped.".to_string(),
				};
				core.with(|inner| inner.chats_would_not_start(&agent_id, &handle, &why));
			})
		});
		Ok(())
	}

	/// The real folders this agent may read and write: what its capabilities name, or the whole
	/// home in auto mode.
	fn session_folders(&self, actor: &Actor) -> (Vec<PathBuf>, Vec<PathBuf>) {
		let host = |z: &str| self.store.host(z).ok().and_then(|p| p.canonicalize().ok());
		if actor.mode == "auto" {
			let home: Vec<PathBuf> = host(&self.home()).into_iter().collect();
			return (home.clone(), home);
		}
		let folders = |name: &str| {
			let mut out: Vec<PathBuf> = vec![];
			for dir in actor.capabilities.iter().filter_map(|c| c.strip_prefix(&format!("{name}:"))).filter_map(host) {
				if !out.contains(&dir) {
					out.push(dir);
				}
			}
			out
		};
		let writes = folders("fs.write");
		let mut reads = folders("fs.read");
		for dir in &writes {
			if !reads.contains(dir) {
				reads.push(dir.clone());
			}
		}
		(reads, writes)
	}

	/// What a shell command must not read: the Core's own folder (keys, logs), and the rest of the
	/// person's real home.
	fn session_hidden(&self, reads: &[PathBuf], mac: &[PathBuf]) -> Vec<PathBuf> {
		let root = real(&self.root);
		let home = real(Path::new(&machine_home_var().unwrap_or_default()));
		let core_own = real(&self.root.join(".zimmo"));
		let mut hidden = vec![core_own.clone()];
		// the Mac home is closed but for ZimmoOS itself (when it lives there) and the folders the person
		// listed for agents (Settings, Agents)
		let mut keep: Vec<PathBuf> = mac.to_vec();
		if root.starts_with(&home) && root != home {
			keep.push(root.clone());
		}
		if root != home {
			hidden.extend(hide_except(&home, &keep));
		}
		// every other person's folder under the root, and the parts of this person's home the agent may not read
		for name in safe_list(&root) {
			let dir = root.join(name);
			if dir == core_own || reads.iter().any(|r| r.starts_with(&dir) || dir.starts_with(r)) {
				continue;
			}
			hidden.push(dir);
		}
		if let Ok(mine) = self.store.host(&self.home()).map(|p| real(&p)) {
			if !reads.contains(&mine) {
				for name in safe_list(&mine) {
					let dir = mine.join(name);
					if !reads.iter().any(|r| r.starts_with(&dir)) {
						hidden.push(dir);
					}
				}
			}
		}
		let mut once = vec![];
		for dir in hidden {
			if !once.contains(&dir) {
				once.push(dir);
			}
		}
		once
	}

	/// The zimmo tools: the Core's own MCP door, through the relay, with a key made for this
	/// process. Returns the relay as the sidecar is told of it, the key's id and the key's file.
	fn session_door(&mut self, agent: &Value) -> ZResult<(Value, String, PathBuf)> {
		const SPKI: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
		const PKCS8: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
		let b64 = base64::engine::general_purpose::STANDARD;
		let dir = self.root.join(".zimmo").join("workers");
		std::fs::create_dir_all(&dir)?;
		let seed: [u8; 32] = random_bytes(32).try_into().expect("32 bytes");
		let signing = ed25519_dalek::SigningKey::from_bytes(&seed);
		let public = b64.encode([&SPKI[..], signing.verifying_key().as_bytes()].concat());
		let private = format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n", b64.encode([&PKCS8[..], &seed[..]].concat()));
		let key = self.sessions_issue_key(agent.s("id"), &public, 30)?.s("id").to_string();
		let key_file = dir.join(format!("{}.key.json", agent.s("id")));
		let port = std::fs::read_to_string(self.root.join(".zimmo").join("core.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|v| v.i("port")).unwrap_or(4610);
		std::fs::write(&key_file, json!({ "url": format!("http://127.0.0.1:{port}/mcp"), "name": agent["name"], "key": key, "privateKey": private }).to_string())?;
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			let _ = std::fs::set_permissions(&key_file, std::fs::Permissions::from_mode(0o600));
		}
		// the relay: named for a test, else the program beside this one
		let words = match std::env::var("ZIMMO_RELAY_CMD").ok().map(|line| super::command_words(&line)).filter(|w| !w.is_empty()) {
			Some(words) => words,
			None => vec![std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("zimmo-mcp"))).unwrap_or(PathBuf::from("zimmo-mcp")).to_string_lossy().to_string()],
		};
		Ok((json!({ "command": words[0], "args": words[1..], "env": { "ZIMMO_KEY_FILE": key_file } }), key, key_file))
	}

	fn session_briefing(&self, agent: &Value, reads: &[PathBuf], writes: &[PathBuf], fenced: bool, mac: &[(PathBuf, bool)]) -> String {
		let person = self.person_name();
		let core_home = self.home();
		let home = self.store.host(&core_home).unwrap_or_default();
		let real_home = real(&home);
		let short = |dir: &PathBuf| if *dir == real_home { "the whole home".to_string() } else { dir.strip_prefix(&real_home).ok().map(|rel| rel.to_string_lossy().to_string()).filter(|rel| !rel.is_empty()).unwrap_or(dir.to_string_lossy().to_string()) };
		let list = |dirs: &[PathBuf]| if dirs.is_empty() { "only your own folder".to_string() } else { dirs.iter().map(short).collect::<Vec<_>>().join(", ") };
		let (name, id) = (agent.s("name"), agent.s("id"));
		let role = if agent.s("role").is_empty() { String::new() } else { format!(" Your role: {}.", agent.s("role")) };
		format!(
			"You are {name}, an agent on ZimmoOS, a desktop you share with {person}.{role}

ZimmoOS is {person}'s desktop. Its files are real files under {home} (Desktop, Documents, Pictures); your own folder, where you start, is {own}. The zimmo tools name the same files by ZimmoOS paths that start with {core_home}.
What {person} sees are windows on files. To show something, make a file and open a window on it with the zimmo tools (window_create): a .sticker for a short note on the desktop, a .md for writing, a .jui stateful page for lists and forms, a .html page, a .pen drawing. When none of these fits and an app of its own is wanted, read the skill zimmo:app-creation first; app_guide has a starter app to copy, built from the same pieces as the system's own apps. Read app_actions before changing an app's state, and change open windows with window_change or window_act so the person sees it happen. Files you write with your own file tools are picked up as well, and credited to you.
In ZimmoOS you may read: {reads}. You may write: {writes}. Anything else in ZimmoOS is refused. {mac} When something is refused, say so plainly instead of working around it; {person} can widen your reach or change your mode.
{person} reads your replies in a small panel above the composer: keep them short and plain, a sentence or two unless asked for more, and write file names, not long paths. When they must choose, ask with the AskUserQuestion tool. A monitor already tells them what you are doing as you work, so do not narrate your steps.
Your skills say how each kind of work is done well on this desktop. Read zimmo:desktop with the Skill tool before your first piece of work here: it says which form to give an answer and which skill to read for what (stateful pages, making an app, the kit of styles, the page bridge, the workers, the network and keys).{brief}",
			home = home.display(),
			own = home.join("Agents").join(id).display(),
			reads = list(reads),
			writes = list(writes),
			mac = self.session_mac_words(&person, fenced, mac),
			// who it is, in its maker's own words: last, so that it is what stands where the two differ
			brief = agent.opt_s("brief").filter(|b| !b.trim().is_empty()).map(|b| format!("\n\n{b}")).unwrap_or_default(),
		)
	}

	/// Whether the person keeps agents in a sandbox (Settings, Agents: `agents.sandbox` in
	/// Shell.shell). Off by default: agents reach the Mac's own files as in a terminal, and ZimmoOS's
	/// rules still hold for what is in ZimmoOS.
	pub fn agents_fenced(&self) -> bool {
		self.agents_sandbox() == "on"
	}

	/// The sandbox as the person set it: "on" (fenced to ZimmoOS and the listed Mac folders),
	/// "prefer" (no fence; agents are asked to keep to the listed folders) or "off". An older
	/// true or false reads as on or off.
	pub fn agents_sandbox(&self) -> &'static str {
		match self.desk_shell().map(|s| s["agents"]["sandbox"].clone()) {
			Some(Value::Bool(true)) => "on",
			Some(Value::String(m)) if m == "on" => "on",
			Some(Value::String(m)) if m == "prefer" => "prefer",
			_ => "off",
		}
	}

	/// The Mac folders the person listed for agents, each real and existing, with whether agents
	/// may change what is in them. ~ is the Mac’s own home.
	pub fn agents_mac_folders(&self) -> Vec<(PathBuf, bool)> {
		let home = machine_home_var().unwrap_or_default();
		let core_own = real(&self.root.join(".zimmo"));
		let listed = self.desk_shell().map(|s| s["agents"]["folders"].as_array().cloned().unwrap_or_default()).unwrap_or_default();
		let mut out: Vec<(PathBuf, bool)> = Vec::new();
		for entry in listed.iter().take(40) {
			let (path, write) = match entry {
				Value::String(p) => (p.as_str(), false),
				other => (other.get("path").and_then(Value::as_str).unwrap_or(""), other.get("write").and_then(Value::as_bool).unwrap_or(false)),
			};
			let path = path.trim();
			let path = if let Some(rest) = path.strip_prefix("~/") { format!("{home}/{rest}") } else if path == "~" { home.clone() } else { path.to_string() };
			let p = PathBuf::from(&path);
			if !p.is_absolute() || !p.is_dir() {
				continue;
			}
			// never a whole drive or the machine's root, on any system
			if p.parent().is_none() {
				continue;
			}
			let p = real(&p);
			// ZimmoOS’s own records never, whatever is listed
			if core_own.starts_with(&p) || p.starts_with(&core_own) || p.parent().is_none() {
				continue;
			}
			if !out.iter().any(|(d, _)| *d == p) {
				out.push((p, write));
			}
		}
		out
	}

	/// What the sandbox is now, to tell whether a running session was started another way.
	pub fn agents_fence_mark(&self) -> String {
		format!("{}|{:?}", self.agents_sandbox(), self.agents_mac_folders())
	}

	/// What an agent is told about the computer’s own files, by the sandbox the person chose.
	fn session_mac_words(&self, person: &str, _fenced: bool, mac: &[(PathBuf, bool)]) -> String {
		let listed = mac.iter().map(|(d, w)| format!("{}{}", d.display(), if *w { "" } else { " (read only)" })).collect::<Vec<_>>().join(", ");
		let words = match (self.agents_sandbox(), mac.is_empty()) {
			("on", true) => format!("The computer’s own files outside ZimmoOS are closed to you: {person} keeps agents in a sandbox."),
			("on", false) => format!("Outside ZimmoOS you may use only these folders of the computer\u{2019}s own: {listed}. Everything else outside ZimmoOS is closed: {person} keeps agents in a sandbox."),
			("prefer", false) => format!("Outside ZimmoOS your file tools and commands can reach the computer’s own files, but {person} wants you to work in these folders: {listed}. Keep to them unless {person} asks for something elsewhere, and say so before you touch anything outside them. Nothing changed outside ZimmoOS can be undone through it."),
			_ => format!("Outside ZimmoOS your file tools and commands reach the computer’s own files, as in a terminal. Nothing changed there can be undone through ZimmoOS: change files outside it only when {person} asked you to."),
		};
		words + &if self.agents_sandbox() == "on" && !command_fence().0 { format!(" This machine cannot fence your commands, so each one asks {person} first.") } else { String::new() }
	}

	/// For Settings: the system, and whether its agents' commands can be fenced.
	pub fn agents_machine(&self) -> Value {
		let (commands, why) = command_fence();
		json!({ "os": std::env::consts::OS, "fence": { "commands": commands, "why": why }, "home": machine_home_var().unwrap_or_default() })
	}

	/// The sandbox was switched: each running session started the other way starts again once its turn
	/// is over.
	pub fn agents_fence_changed(&mut self) {
		let now = self.agents_fence_mark();
		let ids: Vec<String> = self.sessions.agents.values().map(|a| a.s("id").to_string()).collect();
		for id in ids {
			if self.session(&id).is_some_and(|s| s.fence != now) {
				self.chats_restart_when_idle(&id);
			}
		}
	}

	// ── speaking to it ───────────────────────────────────────────────────────

	/// Hands the process a message from the person (or from another agent). It reads it at its next step.
	pub fn session_push(&mut self, agent: &str, text: &str, uuid: &str) {
		let Some(handle) = self.session(agent).map(|s| s.handle.clone()) else { return };
		let session_id = self.sessions.agents.get(agent).and_then(|a| a.opt_s("session")).unwrap_or("").to_string();
		self.sidecar_tell(json!({ "do": "push", "session": handle, "uuid": uuid, "text": text, "sessionId": session_id }));
		self.session_rest(agent);
	}

	pub fn session_interrupt(&mut self, agent: &str) {
		let Some(handle) = self.session(agent).map(|s| s.handle.clone()) else { return };
		for ask in self.session(agent).map(|s| std::mem::take(&mut s.asks)).unwrap_or_default() {
			self.session_ask_end(agent, ask, None, true);
		}
		self.sidecar_tell(json!({ "do": "interrupt", "session": handle }));
	}

	/// Live changes: each is tried on the running process; what it cannot take live applies when it
	/// next starts.
	pub fn session_set_model(&mut self, agent: &str, model: Option<&str>) {
		let Some((handle, account)) = self.session(agent).map(|s| (s.handle.clone(), s.account.clone())) else { return };
		if let Some(listed) = self.claude_listed(&account, model) {
			self.sidecar_tell(json!({ "do": "set_model", "session": handle, "model": listed }));
		}
	}

	pub fn session_set_mode(&mut self, agent: &str, mode: &str) {
		let Some(handle) = self.session(agent).map(|s| s.handle.clone()) else { return };
		self.sidecar_tell(json!({ "do": "set_mode", "session": handle, "mode": mode }));
	}

	pub fn session_set_effort(&mut self, agent: &str, effort: Option<&str>) {
		let Some(handle) = self.session(agent).map(|s| s.handle.clone()) else { return };
		if let Some(effort) = effort.filter(|e| EFFORTS.contains(e)) {
			self.sidecar_tell(json!({ "do": "set_effort", "session": handle, "effort": effort }));
		}
	}

	/// A process nobody speaks to for a while is let go.
	fn session_rest(&mut self, agent: &str) {
		let Some(session) = self.session(agent) else { return };
		session.rest += 1;
		let (rest, handle, agent) = (session.rest, session.handle.clone(), agent.to_string());
		self.defer(move |core| {
			Box::pin(async move {
				tokio::time::sleep(std::time::Duration::from_millis(IDLE)).await;
				core.with(|inner| {
					let still = inner.session(&agent).is_some_and(|s| s.handle == handle && s.rest == rest);
					if still && inner.chats_state_of(&agent) == "idle" && inner.chats_queue_is_empty(&agent) {
						inner.session_close(&agent);
					}
				});
			})
		});
	}

	/// Lets the process go. The conversation is kept by Claude under its session id, and continues
	/// when next spoken to.
	pub fn session_close(&mut self, agent: &str) {
		let Some(session) = self.agents.chats.open.get_mut(agent).and_then(|chat| chat.session.take()) else { return };
		for ask in session.asks {
			self.session_ask_end(agent, ask, None, false);
		}
		self.sidecar_tell(json!({ "do": "close", "session": session.handle }));
		if let Some(key) = &session.key {
			self.sessions_logout_key(key);
		}
		if let Some(file) = &session.key_file {
			let _ = std::fs::remove_file(file);
		}
	}

	// ── hearing it ───────────────────────────────────────────────────────────

	/// What a session said, as the sidecar passes it on (docs/SIDECAR.md, "Events").
	pub fn session_heard(&mut self, m: &Value) {
		let handle = m.s("session");
		let Some(agent) = self.session_agent(handle) else { return };
		let agent = agent.as_str();
		match m.s("ev") {
			"init" => {
				self.chats_session_is(agent, m.s("sessionId"));
				self.session_list(agent);
			}
			"status" => {
				if m.s("status") == "compacting" {
					self.chats_set_state(agent, "thinking");
				}
				if m.s("compact") == "failed" {
					self.chats_note(agent, "warn", "The conversation could not be compacted.");
				}
			}
			"compacted" => drop(self.chats_note(agent, "info", "Compacted the conversation.")),
			"note" => drop(self.chats_note(agent, "info", &cut(m.s("text"), 2000))),
			"commands_changed" => self.session_list(agent),
			"speaking" => {
				self.chats_spoke_up(agent);
				self.chats_set_state(agent, "streaming");
			}
			"delta" => self.session_words(agent, m.s("field"), m.s("text")),
			"said" => {
				for block in m.list("blocks") {
					match block.s("type") {
						"text" => self.session_said(agent, block.s("text")),
						"thinking" => {
							let thought = self.session(agent).and_then(|s| s.open).and_then(|n| self.chats_item(agent, n)).is_some_and(|item| !item.s("thinking").is_empty());
							if !block.s("thinking").is_empty() && !thought {
								self.session_words(agent, "thinking", block.s("thinking"));
							}
						}
						"tool_use" => self.session_tool_started(agent, block),
						_ => {}
					}
				}
				if truthy(m.get("error")) {
					self.chats_note(agent, "error", &sdk_error(&text_of(&m["error"])));
				}
			}
			"read" => self.chats_taken(agent, m.s("uuid")),
			"tool_result" => self.session_tool_ended(agent, m.s("use"), m.s("content"), m.b("error")),
			"result" => {
				self.session_settle(agent);
				self.chats_turn_ended(agent, handle, m);
			}
			"limit" => {
				let account = self.session(agent).map(|s| s.account.clone()).unwrap_or_default();
				self.chats_limit(agent, &account, &m["info"]);
			}
			"auth" => drop(self.chats_note(agent, "error", &cut(m.s("error"), 400))),
			"stderr" => {
				if let Some(session) = self.session(agent) {
					session.errors = last_chars(&format!("{}{}", session.errors, m.s("text")), 800);
				}
			}
			"ended" => self.chats_died(agent, handle, m.opt_s("error")),
			_ => {}
		}
	}

	/// Models and commands, as this session lists them.
	fn session_list(&mut self, agent: &str) {
		let Some((handle, account)) = self.session(agent).map(|s| (s.handle.clone(), s.account.clone())) else { return };
		let agent = agent.to_string();
		self.defer(move |core| {
			Box::pin(async move {
				let live = |inner: &mut Inner| inner.session(&agent).is_some_and(|s| s.handle == handle);
				// the session's list, with the API's own laid over it for an API key; then the session is moved
				// onto the name this login lists the agent's model under, if it was opened on another
				let listed = core.with(|inner| inner.sidecar_request(json!({ "do": "models", "session": handle }))).await;
				if let Ok(Ok(answer)) = listed {
					let mut warned: Vec<String> = vec![];
					let rows = super::claude::models_listed(&core, &account, answer.list("models"), &mut |text| warned.push(text)).await;
					let opened = core.with(|inner| {
						let wanted = model_name(inner.sessions.agents.get(&agent).and_then(|a| a.opt_s("model")));
						let session = inner.session(&agent).filter(|s| s.handle == handle && !s.settled)?;
						session.settled = true;
						wanted.map(|wanted| session.started_on.clone().unwrap_or(wanted))
					});
					if let Some(opened) = opened {
						let tell = |model: String| {
							let answered = core.with(|inner| inner.sidecar_request(json!({ "do": "set_model", "session": handle, "model": model })));
							async move {
								match answered.await {
									Ok(Ok(_)) => Ok(()),
									Ok(Err(why)) => Err(why),
									Err(_) => Err("the agent sidecar stopped".to_string()),
								}
							}
						};
						models::settle_on_list(Some(&opened), &rows, tell, &mut |text| warned.push(text)).await;
					}
					core.with(|inner| {
						if live(inner) {
							for text in &warned {
								inner.chats_note(&agent, "warn", text);
							}
						}
					});
				}
				let listed = core.with(|inner| inner.sidecar_request(json!({ "do": "commands", "session": handle }))).await;
				if let Ok(Ok(answer)) = listed {
					core.with(|inner| {
						if live(inner) {
							inner.chats_commands_are(&agent, answer.list("commands"));
						}
					});
				}
			})
		});
	}

	/// Words arriving: the answer itself, or its thinking. They join the item that is open, or open one.
	fn session_words(&mut self, agent: &str, field: &str, text: &str) {
		if text.is_empty() {
			return;
		}
		let n = match self.session(agent).and_then(|s| s.open) {
			Some(n) => n,
			None => {
				let n = self.chats_add(agent, json!({ "kind": "assistant", "text": "", "streaming": true }), false);
				if let Some(session) = self.session(agent) {
					session.open = Some(n);
				}
				n
			}
		};
		let Some(item) = self.chats_item_mut(agent, n) else { return };
		if field == "thinking" {
			if item.s("thinking").chars().count() > 6000 {
				return;
			}
			item["thinking"] = json!(format!("{}{text}", item.s("thinking")));
		} else {
			item["text"] = json!(format!("{}{text}", item.s("text")));
		}
		self.chats_delta(agent, n, field, text);
	}

	/// A whole block of the answer. What streamed is already there; this fills in whatever did not.
	fn session_said(&mut self, agent: &str, text: &str) {
		if text.trim().is_empty() {
			return;
		}
		match self.session(agent).and_then(|s| s.open) {
			Some(n) => {
				if let Some(item) = self.chats_item_mut(agent, n).filter(|item| item.s("text") != text) {
					item["text"] = json!(text);
				}
			}
			None => {
				let n = self.chats_add(agent, json!({ "kind": "assistant", "text": text }), false);
				if let Some(session) = self.session(agent) {
					session.open = Some(n);
				}
			}
		}
		self.chats_said(agent, text);
		self.session_settle(agent);
	}

	fn session_settle(&mut self, agent: &str) {
		let Some(n) = self.session(agent).and_then(|s| s.open.take()) else { return };
		let Some(item) = self.chats_item_mut(agent, n) else { return };
		crate::util::unset(item, "streaming");
		if !item.s("text").trim().is_empty() || !item.s("thinking").is_empty() {
			self.chats_settle(agent, n);
		} else {
			self.chats_drop(agent, n);
		}
	}

	fn session_tool_started(&mut self, agent: &str, block: &Value) {
		self.session_settle(agent);
		let (name, input) = (block.s("name"), &block["input"]);
		// not shown as tool calls: a question and a plan are shown as asks, and Claude's own bookkeeping (finding a tool,
		// its notes and plan files, which live with the account) is not the person's business
		if ["AskUserQuestion", "ExitPlanMode", "ToolSearch"].contains(&name) {
			return;
		}
		let own = reads_field(name).or(writes_field(name)).and_then(|field| input.opt_s(field));
		if own.is_some_and(|file| self.session_own_store(agent, file)) {
			return;
		}
		let (title, detail) = self.describe_tool(name, input);
		let n = self.chats_add(agent, json!({ "kind": "tool", "use": block["id"], "name": name, "title": title, "detail": detail, "state": "running" }), true);
		if let Some(session) = self.session(agent) {
			session.tools.insert(block.s("id").to_string(), ToolRun { n, name: name.to_string(), at: now(), title, detail });
		}
		self.chats_touched(agent);
		self.chats_set_state(agent, "tool");
	}

	fn session_tool_ended(&mut self, agent: &str, tool_use: &str, text: &str, failed: bool) {
		let Some(tool) = self.session(agent).and_then(|s| s.tools.remove(tool_use)) else { return };
		self.chats_tool_ended(agent, tool.n, if failed { "error" } else { "done" }, text);
		self.chats_set_state(agent, "thinking");
		// the monitor hears of the agent's own tools here; calls through the Core's door it hears of there
		if !tool.name.starts_with("mcp__zimmo__") && !["TodoWrite", "ToolSearch"].contains(&tool.name.as_str()) {
			let preview = cut(&if tool.detail.is_empty() { tool.title.clone() } else { format!("{}: {}", tool.title, tool.detail) }, 200);
			let mut entry = json!({ "actor": agent, "task": self.chats_task_of(agent), "tool": tool.name, "preview": preview, "ok": !failed });
			if failed {
				entry["code"] = json!(cut(text, 120));
			}
			self.monitor_saw(&entry);
		}
	}

	// ── the sidecar's questions (docs/SIDECAR.md, "Questions") ────────────────

	/// A question the sidecar passes on from the SDK: may this tool run, may this file be reached,
	/// a file was written.
	pub fn session_asked(&mut self, m: &Value) {
		let question = match &m["id"] {
			Value::String(id) => id.clone(),
			other => other.to_string(),
		};
		let Some(agent) = self.session_agent(m.s("session")) else {
			// a session that is no longer the Core's: nothing of its may run
			let closed = match m.s("ask") {
				"tool" => json!({ "allow": false, "message": "The question was closed without an answer." }),
				"reach" => json!({ "deny": "This conversation was closed." }),
				_ => json!({}),
			};
			return self.sidecar_answer(&question, closed);
		};
		let (name, input) = (m.s("name"), &m["input"]);
		match m.s("ask") {
			"reach" => {
				let answer = match self.session_before(&agent, name, input) {
					Some(reason) => json!({ "deny": reason }),
					None => json!({}),
				};
				self.sidecar_answer(&question, answer);
			}
			"wrote" => {
				self.session_after(&agent, name, input, m.opt_s("use"));
				self.sidecar_answer(&question, json!({}));
			}
			"tool" => self.session_ask(&agent, question, name, input, m),
			_ => self.sidecar_answer(&question, json!({})),
		}
	}

	// ── its reach: every file tool is checked against the Core's own permission table ──

	/// Before a tool runs: the reason to refuse it, or None to let it go on.
	fn session_before(&mut self, agent: &str, name: &str, input: &Value) -> Option<String> {
		let field = reads_field(name).or(writes_field(name))?;
		// a search with no folder named searches where it stands: its own folder
		let file = input.opt_s(field).filter(|f| !f.is_empty())?;
		let actor = self.session_actor(agent)?;
		let home = self.home();
		let own = self.store.host(&format!("{home}/Agents/{agent}")).ok()?;
		let absolute = if Path::new(file).is_absolute() { PathBuf::from(file) } else { own.join(file) };
		// ZimmoOS's own records (keys, tokens, the log) are never an agent's, sandbox or not
		let records = real(&self.root.join(".zimmo"));
		if real(&absolute).starts_with(&records) || absolute.starts_with(self.root.join(".zimmo")) {
			return Some("That is ZimmoOS\u{2019}s own record, not a file of yours".into());
		}
		let Some(z) = self.store.zpath(&absolute) else {
			// with no sandbox the Mac's own files are open, as in a terminal; with it, the folders the
			// person listed (Settings, Agents), to write in only those marked so
			if self.session_own_store(agent, file) || !self.agents_fenced() {
				return None;
			}
			let wants_write = writes_field(name).is_some();
			let seen = real(&absolute);
			if let Some((dir, write)) = self.agents_mac_folders().into_iter().find(|(d, _)| seen.starts_with(d) || absolute.starts_with(d)) {
				if wants_write && !write {
					return Some(format!("{} is open to read only. {} can let agents change it in Settings, Agents.", dir.display(), self.person_name()));
				}
				return None;
			}
			return Some(format!("{file} is outside ZimmoOS. You work in the folders under {}.", self.store.host(&home).unwrap_or_default().display()));
		};
		let task = self.chats_task_of(agent);
		let answer = self.reach(&actor, if writes_field(name).is_some() { "file.write" } else { "file.read" }, &z, task.as_deref());
		if !answer.ok() {
			return Some(format!("{}. {} can widen your reach in the roster; say what you needed.", answer.message(), self.person_name()));
		}
		None
	}

	/// Claude's own notes about this conversation (its memory, its plans) live with the account,
	/// outside ZimmoOS.
	fn session_own_store(&mut self, agent: &str, file: &str) -> bool {
		let Some(dir) = self.session(agent).map(|s| s.config_dir.clone()) else { return false };
		let file = if Path::new(file).is_absolute() { PathBuf::from(file) } else { std::env::current_dir().unwrap_or_default().join(file) };
		["projects", "plans", "todos"].iter().any(|part| file.starts_with(dir.join(part)) && file != dir.join(part))
	}

	/// After a tool ran: what it wrote on disk becomes the agent's change in the Core's log.
	fn session_after(&mut self, agent: &str, name: &str, input: &Value, tool_use: Option<&str>) {
		let Some(actor) = self.session_actor(agent) else { return };
		let task = self.chats_task_of(agent);
		if let Some(field) = writes_field(name) {
			if let Some(z) = input.opt_s(field).and_then(|file| self.store.zpath(Path::new(file))) {
				self.take_in(&z, &actor, task.as_deref());
			}
		} else if name == "Bash" {
			let since = tool_use.and_then(|id| self.session(agent).and_then(|s| s.tools.get(id).map(|t| t.at))).unwrap_or(now() - 60_000);
			let (_, writes) = self.session_folders(&actor);
			for file in changed_since(&writes, since - 1000) {
				if let Some(z) = self.store.zpath(&file) {
					self.take_in(&z, &actor, task.as_deref());
				}
			}
		}
	}

	// ── its asks: a permission, a question, a plan ───────────────────────────

	fn session_ask(&mut self, agent: &str, question: String, name: &str, input: &Value, m: &Value) {
		// the Core decides about its own tools itself, by the agent's capabilities and mode (can.rs)
		if name.starts_with("mcp__zimmo__") {
			return self.sidecar_answer(&question, json!({ "allow": true, "input": input }));
		}
		let agent_name = self.sessions.agents.get(agent).map(|a| a.s("name").to_string()).unwrap_or_default();
		// reading one of its own skills is no question for the person
		if name == "Skill" {
			return self.sidecar_answer(&question, json!({ "allow": true, "input": input }));
		}
		if name == "AskUserQuestion" {
			// each question is put to the person in turn; the labels they pick go back as the tool's answers
			let questions: Vec<Value> = input.list("questions").iter().filter(|q| !q.s("question").is_empty() && q["options"].is_array()).cloned().collect();
			if questions.is_empty() {
				return self.sidecar_answer(&question, json!({ "allow": true, "input": input }));
			}
			let ask = Ask { question, notice: String::new(), item: 0, waiting_task: None, input: input.clone(), kind: AskKind::Questions { questions, at: 0, answers: Map::new() } };
			return self.session_put_question(agent, ask);
		}
		if name == "ExitPlanMode" {
			// the plan, shown whole. Yes lets the agent carry it out, and moves it to edit freely
			let plan = input.s("plan").trim();
			self.chats_add(agent, json!({ "kind": "assistant", "text": if plan.is_empty() { "The plan is ready." } else { plan }, "plan": true }), true);
			let spec = json!({ "kind": "question", "title": format!("Carry out {agent_name}'s plan?"), "body": cut(input.s("plan"), 600), "actions": [{ "id": "yes", "label": "Go ahead", "style": "primary" }, { "id": "no", "label": "Keep planning" }, { "id": "other", "label": "Change it", "input": true }], "data": { "chat": agent, "plan": true } });
			let ask = Ask { question, notice: String::new(), item: 0, waiting_task: None, input: input.clone(), kind: AskKind::Plan };
			return self.session_put(agent, ask, spec, false);
		}
		let (title, detail) = self.describe_tool(name, input);
		let mut actions = vec![json!({ "id": "yes", "label": "Allow", "style": "primary" })];
		if m.b("canAlways") {
			actions.push(json!({ "id": "always", "label": "Always allow" }));
		}
		actions.push(json!({ "id": "no", "label": "Deny" }));
		let body = match m.opt_s("reason").filter(|r| !r.is_empty()) {
			Some(reason) => format!("{detail}\n{reason}"),
			None => detail,
		};
		let spec = json!({ "kind": "confirm", "title": format!("{agent_name} wants to {}", wants(name, &title)), "body": cut(&body, 600), "actions": actions, "data": { "chat": agent } });
		let ask = Ask { question, notice: String::new(), item: 0, waiting_task: None, input: input.clone(), kind: AskKind::Permit };
		self.session_put(agent, ask, spec, true);
	}

	/// Puts the question an ask stands at to the person.
	fn session_put_question(&mut self, agent: &str, ask: Ask) {
		let AskKind::Questions { questions, at, .. } = &ask.kind else { return };
		let q = &questions[*at];
		let mut actions: Vec<Value> = q.list("options").iter().take(6).enumerate().map(|(i, o)| json!({ "id": format!("o{i}"), "label": o["label"], "detail": o["description"] })).collect();
		actions.push(json!({ "id": "other", "label": "Something else", "input": true }));
		let spec = json!({ "kind": "question", "title": cut(q.s("question"), 140), "body": q["header"], "actions": actions, "data": { "chat": agent, "multiple": q.b("multiSelect") } });
		self.session_put(agent, ask, spec, false);
	}

	/// Sends an ask and leaves it waiting for the person, however long that takes. Their answer
	/// comes back through `session_answered`; a Stop closes it first.
	fn session_put(&mut self, agent: &str, mut ask: Ask, mut spec: Value, from_core: bool) {
		let task = self.chats_task_of(agent);
		let multiple = spec["data"].b("multiple");
		spec["task"] = json!(task);
		spec["priority"] = json!("normal");
		let from = if from_core {
			spec["about"] = json!(agent);
			Some(self.core_actor())
		} else {
			self.session_actor(agent)
		};
		let sent = from.ok_or_else(|| ZError::not_found("No such agent")).and_then(|from| self.notices_send(&from, &spec));
		let n = match sent {
			Ok(n) => n,
			Err(e) => return self.sidecar_answer(&ask.question, json!({ "allow": false, "message": e.message })),
		};
		ask.notice = n.s("id").to_string();
		let mut item = json!({ "kind": "ask", "notice": n["id"], "title": n["title"] });
		if let Some(body) = n.get("body") {
			item["body"] = body.clone();
		}
		item["actions"] = n["actions"].clone();
		item["multiple"] = json!(multiple);
		ask.item = self.chats_add(agent, item, true);
		self.chats_set_state(agent, "waiting");
		// the task waits on the person, which is what the roster and the menu bar say of the agent
		ask.waiting_task = task.filter(|t| self.tasks.get(t).is_some_and(|t| t.s("status") == "working"));
		if let Some(task) = &ask.waiting_task {
			let _ = self.tasks_set_status(task, "waiting", None);
		}
		// the answer is taken up once the call that brought it has finished its own work
		let (who, notice) = (agent.to_string(), ask.notice.clone());
		self.notices_after(
			&ask.notice,
			Box::new(move |inner, _| {
				inner.defer(move |core| Box::pin(async move { core.with(|inner| inner.session_answered(&who, &notice)) }));
			}),
		);
		match self.session(agent) {
			Some(session) => session.asks.push(ask),
			None => self.session_ask_end(agent, ask, None, false),
		}
	}

	/// The person answered an ask of this session's.
	fn session_answered(&mut self, agent: &str, notice: &str) {
		let Some(session) = self.session(agent) else { return };
		let Some(at) = session.asks.iter().position(|ask| ask.notice == notice) else { return };
		let ask = session.asks.remove(at);
		let answer = self.notices_get(notice).and_then(|n| n.get("answer")).filter(|a| a.is_object()).cloned();
		self.session_ask_end(agent, ask, answer, true);
	}

	/// The SDK withdrew a question (the turn was stopped): the ask is closed.
	pub fn session_ask_gone(&mut self, question: &str) {
		let found = self.agents.chats.open.iter().find_map(|(agent, chat)| chat.session.as_ref()?.asks.iter().position(|ask| ask.question == question).map(|at| (agent.clone(), at)));
		let Some((agent, at)) = found else { return };
		let Some(ask) = self.session(&agent).map(|s| s.asks.remove(at)) else { return };
		self.session_ask_end(&agent, ask, None, true);
	}

	/// An ask is over: answered, or closed with none (`answer` None). The transcript says which, and
	/// with `reply` the SDK is told what came of it; an answer to one question may put the next.
	fn session_ask_end(&mut self, agent: &str, mut ask: Ask, answer: Option<Value>, reply: bool) {
		let notice = self.notices_get(&ask.notice).cloned().unwrap_or(Value::Null);
		if answer.is_none() {
			self.notices_expire(&ask.notice);
		}
		if let Some(task) = ask.waiting_task.take().filter(|t| self.tasks.get(t).is_some_and(|t| t.s("status") == "waiting")) {
			let _ = self.tasks_set_status(&task, "working", None);
		}
		// what the person chose, in words: the buttons' labels, and their own words in place of the button that took them
		let text = answer.as_ref().and_then(|a| a.opt_s("text")).filter(|t| !t.is_empty()).map(str::to_string);
		let picked: Vec<String> = match &answer {
			Some(a) if !a.list("picked").is_empty() => a.strings("picked"),
			Some(a) => vec![a.s("action").to_string()],
			None => vec![],
		};
		let said = match &answer {
			Some(a) => {
				let mut words: Vec<String> = picked.iter().filter_map(|id| notice.list("actions").iter().find(|b| b.s("id") == id)).filter(|b| !(b.b("input") && text.is_some())).map(|b| b.s("label").to_string()).collect();
				words.extend(text.clone());
				json!({ "action": a["action"], "label": words.join(", ") })
			}
			None => json!({ "closed": true }),
		};
		self.chats_patch(agent, ask.item, json!({ "answer": said }));
		if reply && self.session(agent).is_some() {
			self.chats_set_state(agent, "thinking");
		}
		let person = self.person_name();
		let action = answer.as_ref().map(|a| a.s("action").to_string());
		let mut next = false;
		let out = match &mut ask.kind {
			AskKind::Permit => match action.as_deref() {
				Some("yes") => json!({ "allow": true, "input": ask.input }),
				Some("always") => json!({ "allow": true, "input": ask.input, "always": true }),
				Some(_) => json!({ "allow": false, "message": format!("{person} said no to this.") }),
				None => json!({ "allow": false, "message": "The question was closed without an answer." }),
			},
			AskKind::Questions { questions, at, answers } => {
				if answer.is_none() {
					json!({ "allow": false, "message": format!("{person} closed the question without answering.") })
				} else {
					let q = &questions[*at];
					let label = |id: &String| id.get(1..).and_then(|i| i.parse::<usize>().ok()).and_then(|i| q.list("options").get(i)).and_then(|o| o.opt_s("label")).map(str::to_string);
					let mut words: Vec<String> = picked.iter().filter(|id| *id != "other").filter_map(label).collect();
					words.extend(text.clone());
					answers.insert(q.s("question").to_string(), json!(if words.is_empty() { "No answer".to_string() } else { words.join(", ") }));
					*at += 1;
					if *at < questions.len() && reply {
						next = true;
					}
					let mut given = ask.input.clone();
					given["answers"] = Value::Object(answers.clone());
					json!({ "allow": true, "input": given })
				}
			}
			AskKind::Plan => match action.as_deref() {
				Some("yes") => {
					let _ = self.sessions_update_agent(agent, &json!({ "mode": "edit" }));
					json!({ "allow": true, "input": ask.input, "setMode": "edit" })
				}
				_ => json!({ "allow": false, "message": match &text { Some(text) => format!("{person} wants the plan changed: {text}"), None => format!("{person} wants you to keep planning. Ask what to change.") } }),
			},
		};
		// one question answered, and another to put before the tool has its answers
		if next && self.session(agent).is_some() {
			return self.session_put_question(agent, ask);
		}
		if reply {
			self.sidecar_answer(&ask.question, out);
		}
	}
}

/// Files under these folders changed since a moment, the Core's own folders left out; at most 200,
/// a shell command's worth.
fn changed_since(folders: &[PathBuf], since: i64) -> Vec<PathBuf> {
	fn walk(dir: &Path, depth: usize, since: i64, found: &mut Vec<PathBuf>) {
		if found.len() >= 200 || depth > 6 {
			return;
		}
		let Ok(entries) = std::fs::read_dir(dir) else { return };
		for entry in entries.filter_map(|e| e.ok()) {
			let name = entry.file_name();
			if name == ".zimmo" || name == "node_modules" || name == ".git" {
				continue;
			}
			let file = entry.path();
			let Ok(kind) = entry.file_type() else { continue };
			if kind.is_dir() {
				walk(&file, depth + 1, since, found);
			} else if kind.is_file() && crate::util::mtime_ms(&file) >= since as f64 {
				found.push(file);
			}
			if found.len() >= 200 {
				return;
			}
		}
	}
	let mut found = vec![];
	for dir in folders {
		walk(dir, 0, since, &mut found);
	}
	found
}

#[cfg(test)]
mod fence_tests {
	use super::*;

	#[test]
	fn the_home_is_closed_but_for_what_is_kept_and_what_leads_to_it() {
		let base = std::env::temp_dir().join(format!("zimmo-fence-{}", std::process::id()));
		for dir in ["Code/app", "Code/other", "Documents", "Music"] {
			std::fs::create_dir_all(base.join(dir)).unwrap();
		}
		let base = real(&base);
		let hidden = hide_except(&base, &[base.join("Code").join("app")]);
		assert!(hidden.contains(&base.join("Documents")) && hidden.contains(&base.join("Music")), "{hidden:?}");
		assert!(hidden.contains(&base.join("Code").join("other")), "a sibling of what is kept is closed");
		assert!(!hidden.iter().any(|h| base.join("Code").join("app").starts_with(h)), "nothing above or at what is kept is closed");
		assert_eq!(hide_except(&base, &[]), vec![base.clone()], "with nothing kept the whole folder is closed");
		assert!(hide_except(&base, &[base.clone()]).is_empty(), "kept whole, nothing is closed");
		let _ = std::fs::remove_dir_all(&base);
	}

	#[test]
	fn the_machine_says_whether_it_can_fence_commands() {
		let (can, why) = command_fence();
		if cfg!(target_os = "windows") {
			assert!(!can && !why.is_empty());
		}
		if !can {
			assert!(!why.is_empty(), "a reason is given when it cannot");
		}
		assert!(machine_home_var().is_ok(), "the machine's home is found");
	}
}
