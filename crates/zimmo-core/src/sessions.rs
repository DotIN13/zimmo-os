//! Who is here: the person's account and login, the agents, their keys, and how an agent signs in
//! (spec §6.1, §6.2, §6.4).
//!
//! An agent signs in with a public key. The person approves in the shell's sheet; the key the agent
//! gets back is bound to that keypair, and every later call is signed with the private half, so a
//! stolen key id alone is useless.
//!
//! The account is one record; each agent and each key is a row of its own.

use crate::can::{describe_capability, own_folder, Actor, MODES, RULES};
use crate::core::{Core, Inner};
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::util::{clip, id, now, random_bytes, set, sha256_hex, slug, Rec};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

const DAY: i64 = 86_400_000;
const AVATARS: [[&str; 2]; 6] = [["#ffb340", "#ff8a00"], ["#8fd16a", "#4ca83a"], ["#5ac8fa", "#007aff"], ["#ff8fb1", "#e0457b"], ["#b79cff", "#7a5af8"], ["#6fd6c8", "#1f9d8f"]];
pub const SECURITY_IMAGES: [&str; 6] = ["leaf", "anchor", "mountain", "feather", "shell", "moon"];
/// How hard a model thinks, where it can be told (spec §6.3).
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

pub struct Sessions {
	/// `{ person, tokens: { token: { created, device } }, locked, lockedAt }`
	pub account: Value,
	pub agents: Table,
	pub keys: Table,
	/// Whether agents made here were once given this machine's default model.
	pub wired: bool,
	/// Sign-in requests waiting on the person.
	pub requests: HashMap<String, Value>,
	/// address → times of recent denials.
	denials: HashMap<String, Vec<i64>>,
	/// key id → recent call times.
	rates: HashMap<String, Vec<i64>>,
}

impl Sessions {
	pub fn load(db: &Db) -> ZResult<Sessions> {
		let mut account = json!({ "person": null, "tokens": {}, "locked": false });
		if let Some(Value::Object(saved)) = db.get("account") {
			for (k, v) in saved {
				account[k] = v;
			}
		}
		Ok(Sessions { account, agents: Table::load(db, "agent")?, keys: Table::load(db, "key")?, wired: db.get("wired") == Some(json!(true)), requests: HashMap::new(), denials: HashMap::new(), rates: HashMap::new() })
	}

	pub fn person(&self) -> Option<&Value> {
		self.account.get("person").filter(|p| p.is_object())
	}
}

fn hash_password(password: &str, salt: &str) -> ZResult<Vec<u8>> {
	// the same as Node's scrypt with its defaults (N 16384, r 8, p 1), so an account moves between Cores
	let params = scrypt::Params::new(14, 8, 1, 32).map_err(ZError::internal)?;
	let mut out = vec![0u8; 32];
	scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out).map_err(ZError::internal)?;
	Ok(out)
}

/// An Ed25519 public key from the base64 of its SPKI form, as Node and the browser export it.
fn public_key(spki_base64: &str) -> Option<ed25519_dalek::VerifyingKey> {
	const PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
	let der = base64::engine::general_purpose::STANDARD.decode(spki_base64.trim()).ok()?;
	if der.len() != 44 || der[..12] != PREFIX {
		return None;
	}
	ed25519_dalek::VerifyingKey::from_bytes(der[12..].try_into().ok()?).ok()
}

/// fs.read and fs.write on one folder are one switch in the sheet: "Read and write Thesis".
fn group_capabilities(caps: &[String], home: &str) -> Vec<Value> {
	let mut rows = vec![];
	let mut used: Vec<&str> = vec![];
	for cap in caps {
		if used.contains(&cap.as_str()) {
			continue;
		}
		used.push(cap);
		let (read, write) = (cap.strip_prefix("fs.read:"), cap.strip_prefix("fs.write:"));
		if let Some(arg) = read.or(write) {
			let pair = if read.is_some() { format!("fs.write:{arg}") } else { format!("fs.read:{arg}") };
			if let Some(other) = caps.iter().find(|c| **c == pair) {
				used.push(other);
				let name = if arg == home { "your whole home" } else { arg.rsplit('/').next().unwrap_or(arg) };
				rows.push(json!({ "caps": [cap, pair], "label": format!("Read and write {name}"), "detail": arg.strip_prefix(&format!("{home}/")).unwrap_or(arg) }));
				continue;
			}
		}
		let mut row = json!({ "caps": [cap] });
		if let Value::Object(words) = describe_capability(cap, home) {
			for (k, v) in words {
				row[k] = v;
			}
		}
		rows.push(row);
	}
	rows
}

/// What a new agent is made from.
pub struct NewAgent<'a> {
	pub name: &'a str,
	pub role: &'a str,
	pub model: Option<String>,
	pub mode: &'a str,
	pub effort: Option<&'a str>,
	pub account: Option<&'a str>,
	pub capabilities: Vec<String>,
	pub colors: Option<Value>,
	pub built_in: bool,
	pub origin: &'a str,
	/// More about who it is than a role says (a persona, how it speaks, what it must not do):
	/// added to what its session is told when it starts, and shown nowhere.
	pub brief: Option<&'a str>,
	/// The app that made it, when one did (an app that holds `workers`): its worker, for its window.
	pub app: Option<&'a str>,
}

impl Default for NewAgent<'_> {
	fn default() -> Self {
		NewAgent { name: "", role: "", model: None, mode: "edit", effort: None, account: None, capabilities: vec![], colors: None, built_in: false, origin: "person", brief: None, app: None }
	}
}

impl Inner {
	fn save_account(&mut self) {
		if let Err(e) = self.db.put("account", &self.sessions.account) {
			eprintln!("[core] the account could not be saved: {e}");
		}
	}

	// ── the person ───────────────────────────────────────────────────────────

	/// First run: the account, its folders, the shell's state and Zimmo, the default agent (spec §6.1).
	pub fn sessions_setup(&mut self, name: &str, password: &str, security_image: Option<&str>) -> ZResult<Value> {
		if self.sessions.person().is_some() {
			return Err(ZError::invalid("This ZimmoOS already has its account"));
		}
		let person_id = slug(name);
		if person_id.is_empty() {
			return Err(ZError::invalid("A name is needed"));
		}
		if password.chars().count() < 4 {
			return Err(ZError::invalid("The password needs at least 4 characters"));
		}
		let name = name.trim();
		let salt = hex::encode(random_bytes(16));
		let image = security_image.filter(|i| SECURITY_IMAGES.contains(i)).unwrap_or("leaf");
		let person = json!({
			"id": person_id,
			"name": name,
			"avatar": { "letter": name.chars().next().map(|c| c.to_uppercase().to_string()), "colors": ["#8e9bff", "#5865f2"] },
			"salt": salt,
			"hash": hex::encode(hash_password(password, &salt)?),
			"securityImage": image,
			"created": now(),
		});
		self.sessions.account["person"] = person.clone();
		self.save_account();
		self.store.person = person_id;
		for dir in ["Desktop", "Documents", "Pictures", "Apps", "Agents", "Drafts", "Settings", "Shared with me", "Trash"] {
			self.store.mkdir(&format!("~/{dir}"))?;
		}
		self.refresh();
		self.desk_first_run()?;
		// Zimmo answers from the first minute: it runs on this machine's default model, when there is one
		let home = self.home();
		let model = self.agents_default_model();
		self.sessions_create_agent(NewAgent { name: "Zimmo", role: "A general helper for this desktop", model: model.clone(), capabilities: vec![format!("fs.read:{home}/Desktop"), format!("fs.write:{home}/Desktop")], built_in: true, ..Default::default() })?;
		if model.is_some() {
			self.sessions.wired = true;
			let _ = self.db.put("wired", &json!(true));
		}
		Ok(person)
	}

	/// The person changes their own account (spec §3.6, Settings "You"): the name, the picture, the
	/// security image, the password. A new password needs the current one, and ends every session
	/// but the one that asked (`keep`).
	pub fn sessions_update_person(&mut self, patch: &Value, keep: Option<&str>) -> ZResult<Value> {
		use subtle::ConstantTimeEq;
		let mut person = self.sessions.person().cloned().ok_or_else(|| ZError::invalid("No account yet"))?;
		if let Some(name) = patch.opt_s("name") {
			let name = name.trim();
			if name.is_empty() || name.chars().count() > 60 || name.chars().any(char::is_control) {
				return Err(ZError::invalid("A name is 1 to 60 characters"));
			}
			person["name"] = json!(name);
			person["avatar"]["letter"] = json!(name.chars().next().map(|c| c.to_uppercase().to_string()));
		}
		if let Some(image) = patch.opt_s("securityImage") {
			if !SECURITY_IMAGES.contains(&image) {
				return Err(ZError::invalid(format!("The security image is one of {}", SECURITY_IMAGES.join(", "))));
			}
			person["securityImage"] = json!(image);
		}
		if let Some(avatar) = patch.get("avatar").filter(|a| a.is_object()) {
			let colour = |c: &str| c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|d| d.is_ascii_hexdigit());
			if let Some(colors) = avatar.get("colors") {
				let pair = colors.as_array().filter(|p| p.len() == 2 && p.iter().all(|c| c.as_str().is_some_and(colour)));
				person["avatar"]["colors"] = pair.map(|p| json!(p)).ok_or_else(|| ZError::invalid("An avatar has two colours, each as #rrggbb"))?;
			}
			match avatar.get("image") {
				None => {}
				Some(Value::Null) => {
					if let Some(face) = person["avatar"].as_object_mut() {
						face.remove("image");
					}
				}
				// a small picture kept with the account, so every screen has it before any file can be read
				Some(Value::String(data)) if data.len() <= 120_000 && ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,"].iter().any(|p| data.starts_with(p)) => person["avatar"]["image"] = json!(data),
				Some(_) => return Err(ZError::invalid("A picture for the account is a small PNG, JPEG or WebP, at most 90 KB")),
			}
		}
		let mut ended = false;
		if let Some(password) = patch.get("password").filter(|p| p.is_object()) {
			let hash = hash_password(password.s("current"), person.s("salt"))?;
			if !bool::from(hash.ct_eq(&hex::decode(person.s("hash")).unwrap_or_default())) {
				return Err(ZError::no_key("The current password is not right"));
			}
			if password.s("next").chars().count() < 4 {
				return Err(ZError::invalid("The password needs at least 4 characters"));
			}
			// the key store is wrapped under the password: it follows to the new one first
			self.vault_rewrap(password.s("current"), password.s("next"))?;
			let salt = hex::encode(random_bytes(16));
			person["hash"] = json!(hex::encode(hash_password(password.s("next"), &salt)?));
			person["salt"] = json!(salt);
			ended = true;
		}
		self.sessions.account["person"] = person.clone();
		if ended {
			// every other screen logs in again with the new password
			let kept = keep.and_then(|t| self.sessions.account["tokens"].get(t).cloned().map(|v| (t.to_string(), v)));
			self.sessions.account["tokens"] = json!({});
			if let Some((token, value)) = kept {
				self.sessions.account["tokens"][&token] = value;
			}
		}
		self.save_account();
		let shown = json!({ "id": person["id"], "name": person["name"], "avatar": person["avatar"], "securityImage": person["securityImage"] });
		self.emit("shell.person", json!({ "actor": person["id"], "person": shown }));
		Ok(shown)
	}

	/// The person's email: the address their account is registered with Zimmo Cloud under.
	pub fn sessions_set_email(&mut self, email: &str) -> ZResult<()> {
		let email = email.trim().to_lowercase();
		if !zimmo_protocol::email_ok(&email) {
			return Err(ZError::invalid("That is not an email address"));
		}
		if self.sessions.person().is_none() {
			return Err(ZError::invalid("No account yet"));
		}
		self.sessions.account["person"]["email"] = json!(email);
		self.save_account();
		Ok(())
	}

	/// Is this the person's password? For what asks for it again without logging in (opening the keys).
	pub fn sessions_password_is(&self, password: &str) -> ZResult<bool> {
		use subtle::ConstantTimeEq;
		let person = self.sessions.person().ok_or_else(|| ZError::invalid("No account yet"))?;
		let hash = hash_password(password, person.s("salt"))?;
		Ok(bool::from(hash.ct_eq(&hex::decode(person.s("hash")).unwrap_or_default())))
	}

	/// Checks the password and opens a session for a screen. Returns its token.
	pub fn sessions_login(&mut self, password: &str, device: &str) -> ZResult<String> {
		use subtle::ConstantTimeEq;
		let person = self.sessions.person().cloned().ok_or_else(|| ZError::invalid("No account yet"))?;
		let hash = hash_password(password, person.s("salt"))?;
		let kept = hex::decode(person.s("hash")).unwrap_or_default();
		if !bool::from(hash.ct_eq(&kept)) {
			return Err(ZError::no_key("That password is not right"));
		}
		// the password that logs in opens the person's keys too (vault.rs)
		if let Err(e) = self.vault_unlock(password) {
			eprintln!("[keys] the key store did not open at login: {}", e.message);
		}
		let token = hex::encode(random_bytes(24));
		self.sessions.account["tokens"][&token] = json!({ "created": now(), "device": device });
		let was_locked = self.sessions.account.b("locked");
		self.sessions.account["locked"] = json!(false);
		self.save_account();
		if was_locked {
			self.emit("session.unlocked", json!({ "actor": person["id"] }));
		}
		Ok(token)
	}

	/// The person behind a session token, as an actor; None when the token is unknown.
	pub fn sessions_person_for(&mut self, token: Option<&str>) -> Option<Actor> {
		let token = token?;
		let device = self.sessions.account["tokens"].get(token)?.opt_s("device").map(str::to_string);
		let person_id = self.sessions.person()?.s("id").to_string();
		let mut actor = self.actor(&person_id)?;
		actor.device = device;
		actor.token = Some(token.to_string());
		Some(actor)
	}

	pub fn sessions_logout(&mut self, token: &str) {
		if let Some(tokens) = self.sessions.account["tokens"].as_object_mut() {
			tokens.shift_remove(token);
		}
		self.save_account();
	}

	/// Locking ends every screen's session; agents keep working (spec §6.1).
	pub fn sessions_lock(&mut self) {
		let Some(person_id) = self.sessions.person().map(|p| p["id"].clone()) else { return };
		self.sessions.account["tokens"] = json!({});
		self.sessions.account["locked"] = json!(true);
		self.sessions.account["lockedAt"] = json!(now());
		self.save_account();
		self.emit("session.locked", json!({ "actor": person_id }));
	}

	// ── agents ───────────────────────────────────────────────────────────────

	pub fn as_actor(&self, agent: &Value) -> Actor {
		let mut capabilities = own_folder(&self.home(), agent.s("id"));
		capabilities.extend(agent.strings("capabilities"));
		Actor {
			id: agent.s("id").into(),
			kind: "agent".into(),
			name: agent.s("name").into(),
			avatar: agent["avatar"].clone(),
			capabilities,
			stopped: agent.b("stopped") || agent.b("retired"),
			mode: agent.opt_s("mode").unwrap_or("edit").into(),
			..Default::default()
		}
	}

	fn check_mode_and_effort(mode: Option<&str>, effort: Option<&str>) -> ZResult<()> {
		if mode.is_some_and(|m| !MODES.contains(&m)) {
			return Err(ZError::invalid(format!("A mode is one of {}", MODES.join(", "))));
		}
		if effort.is_some_and(|e| !EFFORTS.contains(&e)) {
			return Err(ZError::invalid(format!("Effort is one of {}, or none", EFFORTS.join(", "))));
		}
		Ok(())
	}

	/// Only the person creates agents (spec §6.4); the caller has checked that.
	pub fn sessions_create_agent(&mut self, new: NewAgent) -> ZResult<Value> {
		Self::check_mode_and_effort(Some(new.mode), new.effort)?;
		let agent_id = slug(new.name);
		if agent_id.is_empty() {
			return Err(ZError::invalid("An agent needs a name"));
		}
		if self.sessions.agents.get(&agent_id).is_some() || self.sessions.person().is_some_and(|p| p.s("id") == agent_id) {
			return Err(ZError::invalid(format!("There is already someone called {}", new.name)));
		}
		// Zimmo, the built-in agent, wears the system's own dark mark; the others take turns through the colours
		let others = self.sessions.agents.values().filter(|a| !a.b("builtIn")).count();
		let colors = new.colors.unwrap_or_else(|| if new.built_in { json!(["#6e6e73", "#1d1d1f"]) } else { json!(AVATARS[others % AVATARS.len()]) });
		let name = new.name.trim();
		let agent = json!({
			"id": agent_id,
			"name": name,
			"avatar": { "letter": name.chars().next().map(|c| c.to_uppercase().to_string()), "colors": colors },
			"role": new.role,
			"model": new.model,
			"mode": new.mode,
			"effort": new.effort, // how hard the model thinks: low to max, or null for the model's own
			"account": new.account, // the Claude account it spends, or null for the first one
			"session": null, // its conversation, as Claude knows it
			"capabilities": self.sessions_clean_capabilities(&new.capabilities).0,
			"builtIn": new.built_in,
			"origin": new.origin,
			"brief": new.brief.map(|b| clip(b, 6000)),
			"app": new.app,
			"stopped": false,
			"retired": false,
			"live": [],
			"created": now(),
		});
		self.sessions.agents.put(&mut self.db, &agent_id, agent.clone());
		self.store.mkdir(&format!("~/Agents/{agent_id}"))?;
		self.sessions_changed();
		Ok(agent)
	}

	/// Once per desktop, when the Core starts: an agent made here with no model, and nobody signed in
	/// as it, gets this machine's default model, so a task sent to it is done instead of waiting for
	/// ever. After that the choice is the person's: "None" in the roster stays none.
	pub fn sessions_wire(&mut self) -> Vec<String> {
		let Some(model) = self.agents_default_model() else { return vec![] };
		if self.sessions.wired || self.sessions.person().is_none() {
			return vec![];
		}
		let at = now();
		let signed_in = |agent: &str| self.sessions.keys.values().any(|k| k.s("agent") == agent && k.i("expires") > at);
		let idle: Vec<String> = self.sessions.agents.values().filter(|a| a.opt_s("model").is_none() && !a.b("retired") && a.s("origin") == "person" && !signed_in(a.s("id"))).map(|a| a.s("id").to_string()).collect();
		for agent_id in &idle {
			self.sessions_update(agent_id, |a| set(a, "model", model.clone()));
		}
		self.sessions.wired = true;
		let _ = self.db.put("wired", &json!(true));
		if !idle.is_empty() {
			self.sessions_changed();
		}
		idle
	}

	/// Once per desktop, when the Core starts: the agents the system itself gave a model to (Zimmo)
	/// that still run on the old default move to Claude's own default. An agent the person made, or
	/// whose model they picked, is theirs and stays. Returns who was moved.
	pub fn sessions_follow_default(&mut self) -> Vec<String> {
		const FLAG: &str = "defaultModelIsClaudes";
		if self.db.get(FLAG) == Some(json!(true)) {
			return vec![];
		}
		let moved: Vec<String> = match self.agents_default_model() {
			Some(model) => {
				let old = crate::agents::claude::OLD_DEFAULT;
				let on_old: Vec<String> = self.sessions.agents.values().filter(|a| a.b("builtIn") && !a.b("retired") && a.opt_s("model") == Some(old)).map(|a| a.s("id").to_string()).collect();
				for agent_id in &on_old {
					self.sessions_update(agent_id, |a| set(a, "model", model.clone()));
				}
				on_old
			}
			None => vec![],
		};
		let _ = self.db.put(FLAG, &json!(true));
		if !moved.is_empty() {
			self.sessions_changed();
		}
		moved
	}

	/// Changes an agent's record in place and saves it.
	pub fn sessions_update(&mut self, agent_id: &str, change: impl FnOnce(&mut Value)) {
		if let Some(agent) = self.sessions.agents.get_mut(agent_id) {
			change(agent);
		}
		self.sessions.agents.save(&mut self.db, agent_id);
	}

	/// `patch`: any of `{ name, role, model, mode, effort, account, capabilities }`.
	pub fn sessions_update_agent(&mut self, agent_id: &str, patch: &Value) -> ZResult<Value> {
		let agent = self.sessions_need(agent_id)?.clone();
		let snapshot = |a: &Value| json!({ "model": a["model"], "mode": a.opt_s("mode").unwrap_or("edit"), "effort": a.get("effort").cloned().unwrap_or(Value::Null), "account": a.get("account").cloned().unwrap_or(Value::Null), "capabilities": a["capabilities"] });
		let before = snapshot(&agent);
		Self::check_mode_and_effort(patch.opt_s("mode"), patch.opt_s("effort"))?;
		if patch.get("mode").is_some_and(|m| !m.is_string()) {
			return Err(ZError::invalid(format!("A mode is one of {}", MODES.join(", "))));
		}
		let capabilities = patch.get("capabilities").filter(|c| c.is_array()).map(|_| self.sessions_clean_capabilities(&patch.strings("capabilities")).0);
		self.sessions_update(agent_id, |a| {
			for key in ["mode", "effort", "account", "role", "model", "brief"] {
				if let Some(value) = patch.get(key) {
					set(a, key, value.clone());
				}
			}
			if let Some(name) = patch.opt_s("name").map(str::trim).filter(|n| !n.is_empty()) {
				set(a, "name", name);
				a["avatar"]["letter"] = json!(name.chars().next().map(|c| c.to_uppercase().to_string()));
			}
			if let Some(caps) = capabilities {
				set(a, "capabilities", json!(caps));
			}
		});
		self.sessions_changed();
		let agent = self.sessions.agents.get(agent_id).cloned().expect("still there");
		// an open conversation takes the change at once, and says so
		self.chats_changed(agent_id, &before, &snapshot(&agent));
		// what was waiting for this agent to have something running it starts now
		if agent.opt_s("model").is_some() && before.opt_s("model").is_none() {
			self.chats_pick_up(agent_id);
		}
		Ok(agent)
	}

	/// A retired agent's keys end and its windows pass to the person (spec §6.4).
	pub fn sessions_retire(&mut self, agent_id: &str) -> ZResult<()> {
		self.sessions_need(agent_id)?;
		self.sessions_update(agent_id, |a| set(a, "retired", true));
		self.chats_close(agent_id);
		let keys: Vec<String> = self.sessions.keys.values().filter(|k| k.s("agent") == agent_id).map(|k| k.s("id").to_string()).collect();
		for key in keys {
			self.sessions_end_key(&key);
		}
		if let Some(person) = self.sessions.person().map(|p| p.s("id").to_string()) {
			self.desk_pass_windows(agent_id, &person);
		}
		self.sessions_changed();
		Ok(())
	}

	fn sessions_end_key(&mut self, key_id: &str) {
		if let Some(key) = self.sessions.keys.get_mut(key_id) {
			set(key, "expires", 0);
		}
		self.sessions.keys.save(&mut self.db, key_id);
	}

	pub fn sessions_need(&self, agent_id: &str) -> ZResult<&Value> {
		self.sessions.agents.get(agent_id).ok_or_else(|| ZError::not_found(format!("No agent \"{agent_id}\"")))
	}

	/// Stop pauses an agent's key: every call it makes answers `stopped` until Resume (spec §2.3).
	/// With no ids, every agent.
	pub fn sessions_stop(&mut self, ids: Option<&[String]>, stopped: bool) -> ZResult<()> {
		let all: Vec<String> = self.sessions.agents.values().map(|a| a.s("id").to_string()).collect();
		let chosen: Vec<String> = match ids {
			Some(ids) => {
				for agent_id in ids {
					self.sessions_need(agent_id)?;
				}
				ids.to_vec()
			}
			None => all,
		};
		for agent_id in &chosen {
			self.sessions_update(agent_id, |a| set(a, "stopped", stopped));
		}
		self.tasks_agents_stopped(&chosen, stopped);
		if stopped {
			for agent_id in &chosen {
				self.chats_agent_stopped(agent_id);
				self.backends_stop_author(agent_id);
			}
		}
		self.sessions_changed();
		Ok(())
	}

	/// Known capability names only, with ~ written out; the rest are named as dropped.
	pub fn sessions_clean_capabilities(&self, list: &[String]) -> (Vec<String>, Vec<String>) {
		let (mut kept, mut dropped) = (vec![], vec![]);
		for raw in list {
			let (name, arg) = match raw.find(':') {
				Some(at) => (&raw[..at], Some(&raw[at + 1..])),
				None => (raw.as_str(), None),
			};
			if RULES["capabilities"].get(name).is_none() {
				dropped.push(raw.clone());
				continue;
			}
			let arg = if name.starts_with("fs.") {
				match self.store.norm(arg.unwrap_or("~")) {
					Ok(p) => Some(p),
					Err(_) => {
						dropped.push(raw.clone());
						continue;
					}
				}
			} else {
				arg.map(str::to_string)
			};
			let cap = match arg {
				Some(a) => format!("{name}:{a}"),
				None => name.to_string(),
			};
			if !kept.contains(&cap) {
				kept.push(cap);
			}
		}
		(kept, dropped)
	}

	/// What the roster shows for each agent: status, tasks, windows, keys (spec §6.4).
	pub fn sessions_roster(&self) -> Vec<Value> {
		let at = now();
		let home = self.home();
		let tasks = self.tasks_list();
		let notices = self.notices_list();
		self.sessions
			.agents
			.values()
			.filter(|a| !a.b("retired"))
			.map(|a| {
				let agent_id = a.s("id");
				let keys: Vec<&Value> = self.sessions.keys.values().filter(|k| k.s("agent") == agent_id && k.i("expires") > at && k["from"].s("address") != "core").collect();
				let mine: Vec<&Value> = tasks.iter().filter(|t| t.s("worker") == agent_id && !t.b("standing")).collect();
				// waiting on the person: its conversation is at an ask, or a question of its own is unanswered
				let state = self.chats_state_of(agent_id);
				let waiting = state == "waiting" || notices.iter().any(|n| n.s("from") == agent_id && !n.list("actions").is_empty() && n.get("answer").is_none_or(Value::is_null) && !n.b("expired"));
				let working = mine.iter().any(|t| ["working", "asked"].contains(&t.s("status")));
				let stopped = a.b("stopped");
				json!({
					"id": agent_id,
					"name": a["name"],
					"avatar": a["avatar"],
					"role": a["role"],
					"model": a["model"],
					"mode": a.opt_s("mode").unwrap_or("edit"),
					"effort": a.get("effort").cloned().unwrap_or(Value::Null),
					"account": a.get("account").cloned().unwrap_or(Value::Null),
					// the app whose worker it is, when an app made it (its brief stays with its session)
					"app": a.get("app").cloned().unwrap_or(Value::Null),
					// how its conversation stands: idle, thinking, streaming, tool, waiting
					"state": state,
					"builtIn": a["builtIn"],
					"capabilities": a.strings("capabilities").iter().map(|c| { let mut row = json!({ "cap": c }); if let Value::Object(words) = describe_capability(c, &home) { for (k, v) in words { row[k] = v; } } row }).collect::<Vec<_>>(),
					"status": if stopped { "stopped" } else if waiting { "waiting on you" } else if working { "working" } else { "idle" },
					"stopped": stopped,
					"signedIn": !keys.is_empty(),
					"keys": keys.iter().map(|k| json!({ "id": k["id"], "expires": k["expires"], "from": k["from"], "remember": k["remember"] })).collect::<Vec<_>>(),
					"tasks": mine.iter().rev().take(5).rev().map(|t| t["id"].clone()).collect::<Vec<_>>(),
				})
			})
			.collect()
	}

	pub fn sessions_changed(&mut self) {
		let agents = self.sessions_roster();
		self.emit("shell.agents", json!({ "agents": agents }));
	}

	// ── an agent signs in (spec §6.2) ────────────────────────────────────────

	/// Step 1, ask. Returns a request id and a four-letter code; the person sees the same code.
	/// `args`: `{ name, purpose, capabilities, publicKey }`; `from`: `{ address, port, program }`.
	pub fn sessions_request_sign_in(&mut self, args: &Value, from: &Value) -> ZResult<Value> {
		let Some(person_id) = self.sessions.person().map(|p| p.s("id").to_string()) else { return Err(ZError::invalid("ZimmoOS has no account yet")) };
		let (name, public) = (args.s("name"), args.s("publicKey"));
		if name.is_empty() || public.is_empty() {
			return Err(ZError::invalid("session_login needs a name and a publicKey"));
		}
		let address = from.opt_s("address").unwrap_or("unknown").to_string();
		let at = now();
		let denied = self.sessions.denials.get(&address).map(|d| d.iter().filter(|t| at - **t < 3_600_000).count()).unwrap_or(0);
		if denied >= 3 {
			return Err(ZError::new("rate_limited", "Sign-ins from this address were denied several times; it is blocked for an hour"));
		}
		let pending = self.sessions.requests.values().filter(|r| r.s("status") == "pending" && r["from"].s("address") == address && at - r.i("created") < 600_000).count();
		if pending >= 3 {
			return Err(ZError::new("rate_limited", "Three sign-in requests are already waiting; wait for the person"));
		}
		if public_key(public).is_none() {
			return Err(ZError::invalid("publicKey is not an Ed25519 public key (base64 of its SPKI form)"));
		}
		let agent_id = slug(name);
		if agent_id.is_empty() || agent_id == person_id {
			return Err(ZError::invalid(format!("\"{name}\" is not a name an agent can use")));
		}
		let (kept, dropped) = self.sessions_clean_capabilities(&args.strings("capabilities"));
		let code: String = random_bytes(4).iter().map(|b| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[(b % 32) as usize] as char).collect();
		let request_id = id("r_", 8);
		let request = json!({
			"id": request_id,
			"code": code,
			"agent": agent_id,
			"name": clip(name.trim(), 40),
			"purpose": clip(args.s("purpose"), 200),
			"capabilities": kept,
			"dropped": dropped,
			"publicKey": public,
			"from": { "address": address, "port": from.get("port").cloned().unwrap_or(Value::Null), "program": from.get("program").cloned().unwrap_or(Value::Null), "verified": false },
			"status": "pending",
			"created": at,
		});
		self.sessions.requests.insert(request_id.clone(), request.clone());
		let answer = json!({ "request": request_id, "code": code });

		// Remember is tied to the keypair: the same key, asking for no more than before, needs no sheet
		let known = self.sessions.keys.values().find(|k| k.s("publicKey") == public && k.b("remember") && k.s("agent") == agent_id).cloned();
		let live = self.sessions.agents.get(&agent_id).is_some_and(|a| !a.b("retired"));
		if let Some(known) = known.filter(|k| live && kept.iter().all(|c| k.strings("capabilities").contains(c))) {
			self.sessions_grant(&request_id, &kept, known.get("days").and_then(Value::as_i64).unwrap_or(7), true, true)?;
			return Ok(answer);
		}

		let view = self.sessions_request_view(&request);
		let core = self.core_actor();
		let n = self.notices_send(
			&core,
			&json!({
				"kind": "sign-in",
				"title": format!("{} wants to sign in", request.s("name")),
				"body": request["purpose"],
				"priority": "urgent",
				"actions": [{ "id": "approve", "label": "Approve for 7 days", "style": "primary" }, { "id": "deny", "label": "Deny" }],
				"data": { "request": view },
				"expires": at + 600_000,
			}),
		)?;
		if let Some(held) = self.sessions.requests.get_mut(&request_id) {
			set(held, "notification", n["id"].clone());
		}
		if let Some(port) = from.get("port").and_then(Value::as_u64) {
			let request_id = request_id.clone();
			self.defer(move |core| Box::pin(identify(core, request_id, port as u16)));
		}
		Ok(answer)
	}

	/// What the sheet shows of a request: who, from where, what it wants, as switches.
	pub fn sessions_request_view(&self, r: &Value) -> Value {
		let agent = self.sessions.agents.get(r.s("agent"));
		let fresh = || {
			let others = self.sessions.agents.values().filter(|a| !a.b("builtIn")).count();
			json!({ "letter": r.s("name").chars().next().map(|c| c.to_uppercase().to_string()), "colors": AVATARS[others % AVATARS.len()] })
		};
		json!({
			"id": r["id"],
			"code": r["code"],
			"name": r["name"],
			"purpose": r["purpose"],
			"avatar": agent.map(|a| a["avatar"].clone()).unwrap_or_else(fresh),
			"known": agent.is_some(),
			"from": r["from"],
			"capabilities": group_capabilities(&r.strings("capabilities"), &self.home()),
			"dropped": r["dropped"],
		})
	}

	/// Step 2, the person approves, with the capabilities they left switched on.
	pub fn sessions_approve(&mut self, request_id: &str, capabilities: Option<&[String]>, days: i64, remember: bool) -> ZResult<()> {
		let request = self.sessions.requests.get(request_id).filter(|r| r.s("status") == "pending").ok_or_else(|| ZError::not_found("That sign-in request is no longer waiting"))?;
		let asked = request.strings("capabilities");
		let kept: Vec<String> = match capabilities {
			Some(left_on) => asked.into_iter().filter(|c| left_on.contains(c)).collect(),
			None => asked,
		};
		self.sessions_grant(request_id, &kept, days, remember, false)?;
		Ok(())
	}

	fn sessions_grant(&mut self, request_id: &str, capabilities: &[String], days: i64, remember: bool, silent: bool) -> ZResult<Value> {
		let request = self.sessions.requests.get(request_id).cloned().ok_or_else(|| ZError::not_found("No such sign-in request"))?;
		let key = self.sessions_make_key(request.s("agent"), request.s("name"), request.s("purpose"), request.s("publicKey"), request["from"].clone(), capabilities, days, remember)?;
		if let Some(held) = self.sessions.requests.get_mut(request_id) {
			set(held, "status", "approved");
			set(held, "key", key["id"].clone());
			set(held, "expires", key["expires"].clone());
		}
		self.wake.notify_waiters();
		self.sessions_changed();
		if silent {
			let core = self.core_actor();
			let name = self.sessions.agents.get(request.s("agent")).map(|a| a.s("name").to_string()).unwrap_or_default();
			self.notices_send(&core, &json!({ "kind": "info", "title": format!("{name} signed in again"), "body": "Remembered from before, with the same reach.", "priority": "quiet", "about": request["agent"] }))?;
		}
		Ok(key)
	}

	/// Makes the agent if it is new (or was retired), widens its reach to what was approved, and
	/// gives it a key bound to its keypair.
	#[allow(clippy::too_many_arguments)]
	fn sessions_make_key(&mut self, agent_id: &str, name: &str, purpose: &str, public: &str, from: Value, capabilities: &[String], days: i64, remember: bool) -> ZResult<Value> {
		let existing = self.sessions.agents.get(agent_id).cloned();
		match existing {
			Some(agent) if !agent.b("retired") => {
				let mut all = agent.strings("capabilities");
				for cap in capabilities {
					if !all.contains(cap) {
						all.push(cap.clone());
					}
				}
				self.sessions_update(agent_id, |a| set(a, "capabilities", json!(all)));
			}
			retired => {
				if retired.is_some() {
					self.sessions.agents.remove(&self.db, agent_id);
				}
				self.sessions_create_agent(NewAgent { name, role: purpose, capabilities: capabilities.to_vec(), origin: "sign-in", ..Default::default() })?;
			}
		}
		let at = now();
		// at most 10 keys per program (spec §6.2): the oldest gives way
		let mut mine: Vec<(i64, String)> = self.sessions.keys.values().filter(|k| k.s("agent") == agent_id && k.i("expires") > at).map(|k| (k.i("created"), k.s("id").to_string())).collect();
		mine.sort();
		for (_, old) in mine.iter().take(mine.len().saturating_sub(9)) {
			self.sessions_end_key(old);
		}
		let gone: Vec<String> = self.sessions.keys.values().filter(|k| k.s("publicKey") == public || (k.i("expires") < at - 30 * DAY && !k.b("remember"))).map(|k| k.s("id").to_string()).collect();
		for old in gone {
			self.sessions.keys.remove(&self.db, &old);
		}
		let key_id = id("k_", 12);
		let key = json!({ "id": key_id, "agent": agent_id, "publicKey": public, "capabilities": capabilities, "from": from, "created": at, "days": days, "expires": at + days * DAY, "remember": remember });
		self.sessions.keys.put(&mut self.db, &key_id, key.clone());
		Ok(key)
	}

	pub fn sessions_deny(&mut self, request_id: &str) {
		let Some(request) = self.sessions.requests.get_mut(request_id).filter(|r| r.s("status") == "pending") else { return };
		set(request, "status", "denied");
		let address = request["from"].s("address").to_string();
		self.sessions.denials.entry(address).or_default().push(now());
		self.wake.notify_waiters();
	}

	/// Step 3, join: what a long poll answers now, or None while the person has not decided.
	pub fn sessions_waited(&mut self, request_id: &str) -> ZResult<Option<Value>> {
		let request = self.sessions.requests.get(request_id).cloned().ok_or_else(|| ZError::not_found("No such sign-in request"))?;
		let mut status = request.s("status").to_string();
		if status == "pending" && now() - request.i("created") > 600_000 {
			status = "expired".into();
			if let Some(held) = self.sessions.requests.get_mut(request_id) {
				set(held, "status", "expired");
			}
			if let Some(n) = request.opt_s("notification") {
				self.notices_expire(n);
			}
		}
		Ok(match status.as_str() {
			"pending" => None,
			"approved" => Some(json!({ "status": "approved", "key": request["key"], "expires": request["expires"] })),
			other => Some(json!({ "status": other })),
		})
	}

	/// Who signed this call? Checks the key, that it has not expired, the Ed25519 signature over
	/// "<key>.<time>.<sha256 of the body>", and the per-key rate limit. Returns the agent as an actor.
	pub fn sessions_verify(&mut self, key_id: &str, time: &str, signature: &str, body: &[u8]) -> ZResult<Actor> {
		use ed25519_dalek::Verifier;
		let key = self.sessions.keys.get(key_id).cloned().ok_or_else(|| ZError::no_key("That key is not known; sign in with session_login"))?;
		let at = now();
		if key.i("expires") < at {
			return Err(ZError::new("key_expired", "That key has expired; sign in again with session_login"));
		}
		if time.parse::<f64>().map_or(true, |t| (at as f64 - t).abs() > 60_000.0) {
			return Err(ZError::no_key("The call's time is more than a minute off"));
		}
		let message = format!("{key_id}.{time}.{}", sha256_hex(body));
		let signed = base64::engine::general_purpose::STANDARD.decode(signature.trim()).ok().and_then(|s| ed25519_dalek::Signature::from_slice(&s).ok());
		let ok = match (public_key(key.s("publicKey")), signed) {
			(Some(public), Some(signature)) => public.verify(message.as_bytes(), &signature).is_ok(),
			_ => false,
		};
		if !ok {
			return Err(ZError::no_key("The call's signature does not match the key it signed in with"));
		}
		let limit = self.calls_per_second;
		let recent = self.sessions.rates.entry(key_id.to_string()).or_default();
		recent.retain(|t| at - *t < 1000);
		if recent.len() >= limit {
			return Err(ZError::new("rate_limited", format!("More than {limit} calls a second; slow down")));
		}
		recent.push(at);
		let holder = key.s("agent");
		// a backend's key belongs to its app, which acts with the app's capabilities (spec §3.5)
		if holder.starts_with("app:") {
			let mut app = self.actor(holder).filter(|a| a.kind == "app").ok_or_else(|| ZError::no_key("That app is no longer installed"))?;
			app.key = Some(key_id.to_string());
			return Ok(app);
		}
		let agent = self.sessions.agents.get(holder).filter(|a| !a.b("retired")).ok_or_else(|| ZError::no_key("That agent was retired"))?;
		let mut actor = self.as_actor(agent);
		actor.key = Some(key_id.to_string());
		Ok(actor)
	}

	pub fn sessions_logout_key(&mut self, key_id: &str) {
		self.sessions_end_key(key_id);
		self.sessions_changed();
	}

	/// A key for an app's backend: its own, for as long as the process runs.
	pub fn sessions_issue_app_key(&mut self, actor_id: &str, public: &str) -> Value {
		let old: Vec<String> = self.sessions.keys.values().filter(|k| k.s("agent") == actor_id).map(|k| k.s("id").to_string()).collect();
		for key in old {
			self.sessions.keys.remove(&self.db, &key);
		}
		let key_id = id("k_", 12);
		let key = json!({ "id": key_id, "agent": actor_id, "publicKey": public, "capabilities": [], "from": { "address": "core", "program": null, "verified": true }, "created": now(), "days": 1, "expires": now() + DAY, "remember": false });
		self.sessions.keys.put(&mut self.db, &key_id, key.clone());
		key
	}

	/// A key made by the Core for an agent the person created, so a session it starts needs no sheet.
	pub fn sessions_issue_key(&mut self, agent_id: &str, public: &str, days: i64) -> ZResult<Value> {
		let name = self.sessions_need(agent_id)?.s("name").to_string();
		let key = self.sessions_make_key(agent_id, &name, "", public, json!({ "address": "core", "program": null, "verified": true }), &[], days, false)?;
		self.sessions_changed();
		Ok(key)
	}
}

/// Where a sign-in really comes from: the process on the other end of the loopback connection, found
/// by its port. This is the Core's own finding, not the agent's word (spec §6.2 step 2).
async fn identify(core: Arc<Core>, request_id: String, port: u16) {
	let run = |program: &'static str, args: Vec<String>| async move {
		let out = tokio::time::timeout(std::time::Duration::from_secs(2), tokio::process::Command::new(program).args(args).output()).await.ok()?.ok()?;
		Some(String::from_utf8_lossy(&out.stdout).to_string())
	};
	let Some(out) = run("lsof", vec!["-nP".into(), format!("-iTCP:{port}"), "-sTCP:ESTABLISHED".into(), "-Fpc".into()]).await else { return };
	let own = std::process::id();
	let mut peer: Option<(u32, String)> = None;
	let mut pid = None;
	for line in out.lines() {
		if let Some(p) = line.strip_prefix('p') {
			pid = p.parse::<u32>().ok();
		} else if let (Some(command), Some(p)) = (line.strip_prefix('c'), pid) {
			if p != own && peer.is_none() {
				peer = Some((p, command.to_string()));
			}
		}
	}
	let Some((pid, command)) = peer else { return };
	let ps = run("ps", vec!["-o".into(), "ppid=,comm=".into(), "-p".into(), pid.to_string()]).await.unwrap_or_default();
	let parsed = ps.trim().split_once(char::is_whitespace).map(|(ppid, exe)| (ppid.trim().to_string(), exe.trim().to_string()));
	let (executable, parent) = match parsed {
		Some((ppid, exe)) => {
			let parent = run("ps", vec!["-o".into(), "comm=".into(), "-p".into(), ppid]).await.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());
			(exe, parent)
		}
		None => (command, None),
	};
	core.with(|inner| {
		let Some(request) = inner.sessions.requests.get_mut(&request_id) else { return };
		request["from"]["program"] = json!({ "pid": pid, "executable": executable, "parent": parent });
		request["from"]["verified"] = json!(true);
		let request = request.clone();
		if let Some(n) = request.opt_s("notification") {
			let view = inner.sessions_request_view(&request);
			inner.notices_update(n, json!({ "data": { "request": view } }));
		}
	});
}
