//! The key store: the person's keys to other services (a Gemini key), kept by ZimmoOS itself.
//!
//! A key is used, never read. An app that holds `secret:<name>` asks the egress proxy to add the
//! key to a request (`net.rs`); the Core writes it into the request on its way out, and only to the
//! hosts the key is tied to. No page, backend or agent is ever handed a value, and no door gives
//! one back: the person can replace a key or remove it, not read it.
//!
//! The store is ZimmoOS's own, the same on every system: one file, `.zimmo/keys.json`. It uses no
//! keychain of the machine's.
//!
//!   the store key   32 random bytes. Every value is sealed with it (XChaCha20-Poly1305, the key's
//!                   name bound in), so the file holds names, hosts and dates in the clear and no
//!                   value.
//!   what opens it   the person's password: scrypt makes a key from it (the store's own salt, a
//!                   costlier setting than the login check's), and that key unwraps the store key.
//!                   A new password rewraps the one store key; nothing else is rewritten.
//!   when it is open from the person's first login after the Core starts, for as long as the Core
//!                   runs. Locking the screen does not close it: work in the background goes on.
//!   kept open       the person may choose that this machine keeps its keys open across restarts.
//!                   The store key then sits in `.zimmo/keys.open`, readable by this user only:
//!                   weaker, and said so where it is chosen.
//!
//! Every entry carries when it last changed, and a removed one leaves its date behind (`gone`), so
//! two machines' stores can later be brought together, the later change standing.

use crate::can::{holds, Actor};
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::sealed::{open, seal};
use crate::util::{clip, now, random_bytes, write_private, Rec};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;

/// Services whose key goes out in a known way: what Settings offers before "another service".
pub const KNOWN: [(&str, &str, &str, &str, &str); 6] = [
	("gemini", "Gemini", "generativelanguage.googleapis.com", "x-goog-api-key", ""),
	("openai", "OpenAI", "api.openai.com", "authorization", "Bearer "),
	("anthropic", "Anthropic", "api.anthropic.com", "x-api-key", ""),
	("elevenlabs", "ElevenLabs", "api.elevenlabs.io", "xi-api-key", ""),
	// (as Cartesia's own apps send it, from its version 2026-08-14; also in a socket's handshake)
	// (every Cartesia host: its voices' preview clips come from files.cartesia.ai)
	("cartesia", "Cartesia", "*.cartesia.ai", "authorization", "Bearer "),
	("github", "GitHub", "api.github.com", "authorization", "Bearer "),
];

/// Headers a key may never be written as: they steer the connection, not the request's meaning.
const NOT_A_KEY_HEADER: [&str; 12] = ["host", "content-length", "content-type", "connection", "upgrade", "transfer-encoding", "cookie", "origin", "referer", "accept", "range", "user-agent"];

pub struct Vault {
	file: PathBuf,
	open_file: PathBuf,
	/// The file as it is on disk: `{ v, salt, wrap, keep, keys: { name: { … } }, gone: { name: at } }`.
	kept: Value,
	/// The store key, while the store is open.
	key: Option<[u8; 32]>,
	/// "subject name" → the ask that is waiting for the person.
	asking: HashMap<String, String>,
	/// Whether the person has been told, since the store was last open, that it is closed.
	told_closed: bool,
}

/// How a key is written into a request.
#[derive(Debug, Clone, PartialEq)]
pub enum Attach {
	Header { name: String, value: String },
	Query { name: String, value: String },
}

fn b64(bytes: &[u8]) -> String {
	base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn unb64(text: &str) -> Option<Vec<u8>> {
	base64::engine::general_purpose::STANDARD.decode(text).ok()
}

/// The key that wraps the store key, from the person's password.
fn wrapping_key(password: &str, salt: &str) -> ZResult<[u8; 32]> {
	// N 2^15, r 8, p 1: about 32 MB and a tenth of a second for each guess
	let params = scrypt::Params::new(15, 8, 1, 32).map_err(ZError::internal)?;
	let mut out = [0u8; 32];
	scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut out).map_err(ZError::internal)?;
	Ok(out)
}


fn name_ok(name: &str) -> bool {
	let mut chars = name.chars();
	chars.next().is_some_and(|c| c.is_ascii_lowercase()) && name.len() <= 40 && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// A host a key may go to: a name with at least one dot, lower case, or `*.` before one.
fn host_ok(host: &str) -> bool {
	let name = host.strip_prefix("*.").unwrap_or(host);
	name.len() <= 253 && name.contains('.') && !name.starts_with('.') && !name.ends_with('.') && !name.contains("..") && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
}

/// A known key's hosts as they were once given by default, and what that default is now: a key
/// kept with the old default goes where the new one does (the person never chose the old one).
const WIDENED: &[(&str, &str, &str)] = &[("cartesia", "api.cartesia.ai", "*.cartesia.ai")];

/// The hosts a kept key goes to: as kept, or a known key's widened default.
fn hosts_of(name: &str, entry: &Value) -> Vec<String> {
	let hosts = entry.strings("hosts");
	match WIDENED.iter().find(|(n, old, _)| *n == name && hosts.len() == 1 && hosts[0] == *old) {
		Some((_, _, now)) => vec![now.to_string()],
		None => hosts,
	}
}

fn host_matches(pattern: &str, host: &str) -> bool {
	match pattern.strip_prefix("*.") {
		Some(rest) => host.len() > rest.len() + 1 && host.ends_with(rest) && host.as_bytes()[host.len() - rest.len() - 1] == b'.',
		None => pattern == host,
	}
}

impl Vault {
	pub fn load(inner_dir: &std::path::Path) -> Vault {
		let file = inner_dir.join("keys.json");
		let open_file = inner_dir.join("keys.open");
		let kept = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(Value::is_object).unwrap_or(Value::Null);
		let mut vault = Vault { file, open_file, kept, key: None, asking: HashMap::new(), told_closed: false };
		// a machine told to keep its keys open has the store key beside the store
		if vault.kept.b("keep") {
			let found = std::fs::read_to_string(&vault.open_file).ok().and_then(|text| unb64(text.trim())).and_then(|bytes| <[u8; 32]>::try_from(bytes).ok());
			vault.key = found.filter(|key| vault.fits(key));
		}
		vault
	}

	pub fn is_open(&self) -> bool {
		self.key.is_some()
	}

	/// Is this the store key? The store keeps a small sealed word to tell.
	fn fits(&self, key: &[u8; 32]) -> bool {
		self.kept.opt_s("check").and_then(unb64).is_some_and(|sealed| open(key, "zimmo.keys.check", &sealed).is_ok())
	}

	fn save(&self) -> ZResult<()> {
		write_private(&self.file, format!("{}\n", serde_json::to_string_pretty(&self.kept)?).as_bytes())?;
		Ok(())
	}

	fn entry(&self, name: &str) -> Option<&Value> {
		self.kept["keys"].get(name).filter(|e| e.is_object())
	}
}

impl Inner {
	// ── opening and closing ──────────────────────────────────────────────────

	/// The person's password, just checked by the login: it opens the store, and makes one the
	/// first time. A store that this password does not open (it was made under another) stays shut.
	pub fn vault_unlock(&mut self, password: &str) -> ZResult<()> {
		if self.vault.kept.is_null() {
			let key: [u8; 32] = random_bytes(32).try_into().expect("32 bytes");
			let salt = hex::encode(random_bytes(16));
			let wrap = seal(&wrapping_key(password, &salt)?, "zimmo.keys.wrap", &key);
			self.vault.kept = json!({ "v": 1, "salt": salt, "wrap": b64(&wrap), "check": b64(&seal(&key, "zimmo.keys.check", b"open")), "keep": false, "keys": {}, "gone": {} });
			self.vault.save()?;
			self.vault.key = Some(key);
			return Ok(());
		}
		if self.vault.key.is_some() {
			return Ok(());
		}
		let wrap = self.vault.kept.opt_s("wrap").and_then(unb64).ok_or_else(|| ZError::internal("the key store has no wrapped key"))?;
		let opened = open(&wrapping_key(password, self.vault.kept.s("salt"))?, "zimmo.keys.wrap", &wrap).map_err(|_| ZError::no_key("That password does not open your keys"))?;
		let key: [u8; 32] = opened.try_into().map_err(|_| ZError::internal("the key store's key is not 32 bytes"))?;
		self.vault.key = Some(key);
		self.vault.told_closed = false;
		self.vault_keep_file();
		Ok(())
	}

	/// A new password: the store key is wrapped again under it. Works on a closed store too, since
	/// the current password is in hand.
	pub fn vault_rewrap(&mut self, current: &str, next: &str) -> ZResult<()> {
		if self.vault.kept.is_null() {
			return Ok(());
		}
		let key = match self.vault.key {
			Some(key) => key,
			None => {
				let wrap = self.vault.kept.opt_s("wrap").and_then(unb64).ok_or_else(|| ZError::internal("the key store has no wrapped key"))?;
				let opened = open(&wrapping_key(current, self.vault.kept.s("salt"))?, "zimmo.keys.wrap", &wrap).map_err(|_| ZError::no_key("The current password does not open your keys"))?;
				opened.try_into().map_err(|_| ZError::internal("the key store's key is not 32 bytes"))?
			}
		};
		let salt = hex::encode(random_bytes(16));
		self.vault.kept["wrap"] = json!(b64(&seal(&wrapping_key(next, &salt)?, "zimmo.keys.wrap", &key)));
		self.vault.kept["salt"] = json!(salt);
		self.vault.save()
	}

	/// Closes the store: the key leaves the Core's memory, and the file that kept it open goes.
	pub fn vault_close(&mut self) {
		self.vault.key = None;
	}

	/// Whether this machine keeps its keys open across restarts.
	pub fn vault_keep(&mut self, on: bool) -> ZResult<()> {
		if self.vault.kept.is_null() {
			return Err(ZError::invalid("There is no key store yet: log in first"));
		}
		if on && self.vault.key.is_none() {
			return Err(ZError::new("needs_person", "Open your keys first"));
		}
		self.vault.kept["keep"] = json!(on);
		self.vault.save()?;
		self.vault_keep_file();
		Ok(())
	}

	fn vault_keep_file(&mut self) {
		let keep = self.vault.kept.b("keep");
		match self.vault.key.filter(|_| keep) {
			Some(key) => {
				if let Err(e) = write_private(&self.vault.open_file, b64(&key).as_bytes()) {
					eprintln!("[keys] the file that keeps the keys open could not be written: {e}");
				}
			}
			None => {
				let _ = std::fs::remove_file(&self.vault.open_file);
			}
		}
	}

	// ── what the person sees and does ────────────────────────────────────────

	/// The store without its values: what Settings draws, and what `secret_list` answers.
	pub fn vault_state(&self) -> Value {
		let app_name = |id: &str| self.apps.list().iter().find(|a| a.id == id).map(|a| a.name.clone()).unwrap_or_else(|| id.to_string());
		let mut keys: Vec<Value> = self
			.vault
			.kept
			.obj("keys")
			.into_iter()
			.flatten()
			.map(|(name, e)| {
				let attach = &e["attach"];
				let how = match attach.opt_s("query") {
					Some(q) => json!({ "query": q }),
					None => json!({ "header": attach.s("header"), "prefix": attach.opt_s("prefix").unwrap_or("") }),
				};
				// which apps ask for it in their manifest, and what the person said to each that had to ask
				let asks: Vec<Value> = self
					.apps
					.list()
					.iter()
					.filter(|a| holds(&a.capabilities, &format!("secret:{name}")))
					.map(|a| json!({ "id": a.id, "name": a.name, "used": e["used"].get(&a.id).cloned().unwrap_or(Value::Null), "said": e["apps"].get(&a.id).cloned().unwrap_or(Value::Null) }))
					.collect();
				let said: Vec<Value> = e.obj("apps").into_iter().flatten().filter(|(id, _)| !asks.iter().any(|a| a.s("id") == id.as_str())).map(|(id, v)| json!({ "id": id, "name": app_name(id), "said": v })).collect();
				let apps = [asks, said].concat();
				json!({ "name": name, "label": e.opt_s("label").unwrap_or(name), "hosts": hosts_of(name, e), "attach": how, "created": e["created"], "changed": e["changed"], "apps": apps })
			})
			.collect();
		keys.sort_by(|a, b| a.s("label").to_lowercase().cmp(&b.s("label").to_lowercase()));
		let known: Vec<Value> = KNOWN.iter().map(|(name, label, host, header, prefix)| json!({ "name": name, "label": label, "hosts": [host], "attach": { "header": header, "prefix": prefix } })).collect();
		json!({ "there": !self.vault.kept.is_null(), "open": self.vault.is_open(), "keep": self.vault.kept.b("keep"), "keys": keys, "known": known })
	}

	/// Adds a key, or replaces one: `{ name, value?, label?, hosts?, attach? }`. A value is needed
	/// for a new key; without one, an existing key keeps its value and only where it goes changes.
	/// The person's own, through the person's door: never a tool, so no value reaches the call log.
	pub fn vault_set(&mut self, actor: &Actor, spec: &Value) -> ZResult<Value> {
		if !actor.is_person() {
			return Err(ZError::no_capability("Keys are added and changed by the person, in Settings"));
		}
		let Some(store_key) = self.vault.key else { return Err(ZError::new("needs_person", "Your keys are closed: open them with your password first")) };
		let name = spec.s("name").trim().to_lowercase();
		if !name_ok(&name) {
			return Err(ZError::invalid("A key's name starts with a letter and has up to 40 lower-case letters, digits and hyphens: gemini, my-weather"));
		}
		let before = self.vault.entry(&name).cloned();
		let known = KNOWN.iter().find(|k| k.0 == name);
		// where it may go
		let hosts: Vec<String> = match spec.get("hosts").filter(|h| h.is_array()) {
			Some(_) => spec.strings("hosts").iter().map(|h| h.trim().to_lowercase()).filter(|h| !h.is_empty()).collect(),
			None => before.as_ref().map(|b| b.strings("hosts")).or_else(|| known.map(|k| vec![k.2.to_string()])).unwrap_or_default(),
		};
		if hosts.is_empty() || hosts.len() > 8 {
			return Err(ZError::invalid("A key is tied to between one and eight hosts: the sites it may be sent to"));
		}
		if let Some(bad) = hosts.iter().find(|h| !host_ok(h)) {
			return Err(ZError::invalid(format!("\"{}\" is not a host. Write a site's name, such as api.example.com, or *.example.com for all under it", clip(bad, 60))));
		}
		// how it is written into a request
		let attach = match spec.get("attach").filter(|a| a.is_object()) {
			Some(a) => a.clone(),
			None => before.as_ref().map(|b| b["attach"].clone()).or_else(|| known.map(|k| json!({ "header": k.3, "prefix": k.4 }))).unwrap_or(json!({ "header": "authorization", "prefix": "Bearer " })),
		};
		let attach = if let Some(q) = attach.opt_s("query") {
			if q.is_empty() || q.len() > 40 || !q.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)) {
				return Err(ZError::invalid("The name a key goes under in an address has up to 40 letters, digits, dots, hyphens and underscores"));
			}
			json!({ "query": q })
		} else {
			let header = attach.s("header").trim().to_lowercase();
			if header.is_empty() || header.len() > 64 || !header.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') || NOT_A_KEY_HEADER.contains(&header.as_str()) {
				return Err(ZError::invalid(format!("\"{}\" cannot carry a key. A key goes in a header such as authorization or x-api-key", clip(&header, 40))));
			}
			let prefix = attach.opt_s("prefix").unwrap_or("");
			if prefix.len() > 20 || prefix.chars().any(|c| c.is_control()) {
				return Err(ZError::invalid("What is written before a key (such as \"Bearer \") is at most 20 characters"));
			}
			json!({ "header": header, "prefix": prefix })
		};
		let at = now();
		let sealed = match spec.opt_s("value").map(str::trim).filter(|v| !v.is_empty()) {
			Some(value) => {
				if value.len() > 4096 || value.chars().any(|c| c.is_control()) {
					return Err(ZError::invalid("A key is one line of at most 4,096 characters"));
				}
				b64(&seal(&store_key, &format!("zimmo.key:{name}"), value.as_bytes()))
			}
			None => before.as_ref().map(|b| b.s("sealed").to_string()).ok_or_else(|| ZError::invalid("A new key needs its value"))?,
		};
		let label = spec.opt_s("label").map(str::trim).filter(|l| !l.is_empty()).map(|l| clip(l, 40)).or_else(|| before.as_ref().and_then(|b| b.opt_s("label").map(str::to_string))).or_else(|| known.map(|k| k.1.to_string())).unwrap_or_else(|| name.clone());
		let entry = json!({
			"label": label,
			"hosts": hosts,
			"attach": attach,
			"sealed": sealed,
			"created": before.as_ref().map(|b| b["created"].clone()).unwrap_or(json!(at)),
			"changed": at,
			"apps": before.as_ref().map(|b| b["apps"].clone()).filter(Value::is_object).unwrap_or(json!({})),
			"used": before.as_ref().map(|b| b["used"].clone()).filter(Value::is_object).unwrap_or(json!({})),
		});
		self.vault.kept["keys"][&name] = entry;
		if let Some(gone) = self.vault.kept["gone"].as_object_mut() {
			gone.remove(&name);
		}
		self.vault.save()?;
		Ok(json!({ "name": name }))
	}

	pub fn vault_remove(&mut self, actor: &Actor, name: &str) -> ZResult<()> {
		if !actor.is_person() {
			return Err(ZError::no_capability("Keys are removed by the person, in Settings"));
		}
		let removed = self.vault.kept["keys"].as_object_mut().and_then(|keys| keys.remove(name));
		if removed.is_none() {
			return Err(ZError::not_found(format!("There is no key named \"{}\"", clip(name, 40))));
		}
		self.vault.kept["gone"][name] = json!(now());
		self.vault.save()?;
		Ok(())
	}

	/// What the person said to one app about one key: "allow", "block", or nothing (forget it, so
	/// the app asks again).
	pub fn vault_say(&mut self, actor: &Actor, name: &str, app: &str, said: Option<&str>) -> ZResult<()> {
		if !actor.is_person() {
			return Err(ZError::no_capability("Who may use a key is the person's to say"));
		}
		if self.vault.entry(name).is_none() {
			return Err(ZError::not_found(format!("There is no key named \"{}\"", clip(name, 40))));
		}
		match said {
			Some(word @ ("allow" | "block")) => self.vault.kept["keys"][name]["apps"][app] = json!(word),
			None => {
				if let Some(apps) = self.vault.kept["keys"][name]["apps"].as_object_mut() {
					apps.remove(app);
				}
			}
			Some(other) => return Err(ZError::invalid(format!("\"{}\" is not allow or block", clip(other, 20)))),
		}
		self.vault.save()?;
		Ok(())
	}

	// ── use ──────────────────────────────────────────────────────────────────

	/// The keys an app may ask for, by name, and whether each can be used now: for a page to say
	/// "add your Gemini key in Settings" before it tries. No value.
	pub fn vault_for(&self, capabilities: &[String]) -> Vec<Value> {
		capabilities
			.iter()
			.filter_map(|c| c.strip_prefix("secret:"))
			.filter(|name| *name != "*")
			.map(|name| json!({ "name": name, "there": self.vault.entry(name).is_some(), "open": self.vault.is_open(), "hosts": self.vault.entry(name).map(|e| json!(hosts_of(name, e))).unwrap_or(json!([])) }))
			.collect()
	}

	/// May this code use this key for this host, and if so, how is it written in? The checks, in
	/// order: the app holds `secret:<name>`; there is such a key; the host is one the key is tied
	/// to; the connection is sealed (https), so the key is not readable on the way; the person has
	/// not blocked this app; code an agent wrote, or that came with a share, asks the first time
	/// (`Ok(Err(ask))`, the notification to wait on); the store is open.
	#[allow(clippy::too_many_arguments)]
	pub fn vault_attach(&mut self, subject_key: &str, subject_actor: &str, subject_name: &str, asks: bool, capabilities: &[String], window: Option<&str>, task: Option<&str>, name: &str, host: &str, sealed_line: bool) -> ZResult<Result<Attach, String>> {
		if !name_ok(name) || !holds(capabilities, &format!("secret:{name}")) {
			return Err(ZError::no_capability(format!("{subject_name} does not hold secret:{}; its manifest must ask for it", clip(name, 40))).with("capability", json!(format!("secret:{}", clip(name, 40)))));
		}
		let Some(entry) = self.vault.entry(name).cloned() else { return Err(ZError::new("needs_person", format!("There is no key named \"{name}\" yet. The person adds it in Settings, Keys"))) };
		let hosts = hosts_of(name, &entry);
		if !hosts.iter().any(|h| host_matches(h, host)) {
			return Err(ZError::no_capability(format!("The key \"{name}\" is not for {host}. It goes only to {}", hosts.join(", "))));
		}
		if !sealed_line {
			return Err(ZError::no_capability(format!("The key \"{name}\" goes out only over https")));
		}
		match entry["apps"].opt_s(subject_key) {
			Some("block") => return Err(ZError::no_capability(format!("The person blocked the key \"{name}\" for {subject_name}"))),
			Some("allow") => {}
			_ if !asks => {}
			_ => {
				let waiting = format!("{subject_key} {name}");
				if let Some(ask) = self.vault.asking.get(&waiting) {
					return Ok(Err(ask.clone()));
				}
				let from = self.core_actor();
				let mut spec = json!({
					"kind": "first-contact",
					"title": format!("Wants to use your key \"{}\" for the first time.", entry.opt_s("label").unwrap_or(name)),
					"body": format!("It would be sent to {host} and nowhere else. {subject_name} never sees the key itself."),
					"about": subject_actor,
					"task": task,
					"actions": [{ "id": "yes", "label": "Allow", "style": "primary" }, { "id": "no", "label": "Block" }],
					"data": { "key": name, "host": host, "window": window, "subject": subject_name },
				});
				if let Some(window) = window {
					spec["link"] = json!({ "window": window });
				}
				let ask = self.notices_send(&from, &spec)?.s("id").to_string();
				self.vault.asking.insert(waiting.clone(), ask.clone());
				let (subject_key, name) = (subject_key.to_string(), name.to_string());
				self.notices_after(
					&ask,
					Box::new(move |inner, action| {
						inner.vault.asking.remove(&waiting);
						let said = match action {
							"yes" => "allow",
							"no" => "block",
							_ => return,
						};
						if inner.vault.entry(&name).is_some() {
							inner.vault.kept["keys"][&name]["apps"][&subject_key] = json!(said);
							if let Err(e) = inner.vault.save() {
								eprintln!("[keys] the answer could not be kept: {}", e.message);
							}
						}
					}),
				);
				return Ok(Err(ask));
			}
		}
		let Some(store_key) = self.vault.key else {
			// said once, as a line to the person, until the store is next opened
			if !self.vault.told_closed {
				self.vault.told_closed = true;
				let from = self.core_actor();
				let _ = self.notices_send(&from, &json!({ "kind": "info", "title": "Your keys are closed", "body": format!("{subject_name} needs the key \"{name}\". Open your keys in Settings, Keys, with your password."), "about": subject_actor, "free": true }));
			}
			return Err(ZError::new("needs_person", format!("The person's keys are closed, so \"{name}\" cannot be used until they open them in Settings, Keys")));
		};
		let value = unb64(entry.s("sealed")).and_then(|sealed| open(&store_key, &format!("zimmo.key:{name}"), &sealed).ok()).and_then(|bytes| String::from_utf8(bytes).ok()).ok_or_else(|| ZError::internal(format!("the key \"{name}\" does not open")))?;
		// when it was last used, and by whom: kept in memory and written with the next change, so
		// that using a key does not write the store each time
		self.vault.kept["keys"][name]["used"][subject_key] = json!(now());
		let attach = &entry["attach"];
		Ok(Ok(match attach.opt_s("query") {
			Some(q) => Attach::Query { name: q.to_string(), value },
			None => Attach::Header { name: attach.s("header").to_string(), value: format!("{}{value}", attach.opt_s("prefix").unwrap_or("")) },
		}))
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::packages::tests::World;

	fn open_world(name: &str) -> World {
		let world = World::new(name);
		world.core.with(|inner| inner.vault_unlock("a long password")).expect("a store is made");
		world
	}

	fn caps(list: &[&str]) -> Vec<String> {
		list.iter().map(|c| c.to_string()).collect()
	}

	#[test]
	fn a_value_is_sealed_on_disk_and_comes_back_only_as_a_header() {
		let world = open_world("vault-sealed");
		let ana = world.person();
		world.core.with(|inner| inner.vault_set(&ana, &json!({ "name": "gemini", "value": "AIza-very-secret-0123456789" }))).expect("kept");
		let file = std::fs::read_to_string(world.core.root.join(".zimmo/keys.json")).unwrap();
		assert!(!file.contains("AIza-very-secret"), "the value is not in the file");
		assert!(file.contains("generativelanguage.googleapis.com"), "the known host was filled in");
		let state = world.core.with(|inner| inner.vault_state());
		assert!(!state.to_string().contains("AIza-very-secret"), "nor in what Settings is told");
		assert_eq!(state["keys"][0]["attach"]["header"], "x-goog-api-key");
		let got = world.core.with(|inner| inner.vault_attach("app.one", "app:app.one", "One", false, &caps(&["secret:gemini"]), None, None, "gemini", "generativelanguage.googleapis.com", true)).unwrap().unwrap();
		assert_eq!(got, Attach::Header { name: "x-goog-api-key".into(), value: "AIza-very-secret-0123456789".into() });
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			let mode = std::fs::metadata(world.core.root.join(".zimmo/keys.json")).unwrap().permissions().mode() & 0o777;
			assert_eq!(mode, 0o600, "the file is this user's alone");
		}
	}

	#[test]
	fn a_key_goes_only_where_it_is_tied_and_only_to_who_holds_it() {
		let world = open_world("vault-tied");
		let ana = world.person();
		world.core.with(|inner| inner.vault_set(&ana, &json!({ "name": "weather", "value": "w-123", "hosts": ["api.weather.example", "*.tiles.example"], "attach": { "query": "appid" } }))).expect("kept");
		let attach = |caps_: &[&str], host: &str, https: bool| world.core.with(|inner| inner.vault_attach("app.one", "app:app.one", "One", false, &caps(caps_), None, None, "weather", host, https));
		assert_eq!(attach(&["secret:weather"], "api.weather.example", true).unwrap().unwrap(), Attach::Query { name: "appid".into(), value: "w-123".into() });
		assert!(attach(&["secret:weather"], "a.tiles.example", true).unwrap().is_ok());
		assert_eq!(attach(&["secret:weather"], "tiles.example", true).unwrap_err().code, "no_capability", "*.x does not cover x itself");
		assert_eq!(attach(&["secret:weather"], "evil.example", true).unwrap_err().code, "no_capability");
		assert_eq!(attach(&["secret:weather"], "api.weather.example.evil.example", true).unwrap_err().code, "no_capability");
		assert_eq!(attach(&["secret:weather"], "api.weather.example", false).unwrap_err().message, "The key \"weather\" goes out only over https");
		assert_eq!(attach(&["secret:other", "net:*"], "api.weather.example", true).unwrap_err().code, "no_capability", "the app must hold it");
		let none = world.core.with(|inner| inner.vault_attach("app.one", "app:app.one", "One", false, &caps(&["secret:nothing"]), None, None, "nothing", "a.example", true));
		assert_eq!(none.unwrap_err().code, "needs_person", "a key that is not there yet is the person's to add");
	}

	#[test]
	fn the_password_opens_it_a_wrong_one_does_not_and_a_new_one_rewraps() {
		let world = open_world("vault-password");
		let ana = world.person();
		world.core.with(|inner| inner.vault_set(&ana, &json!({ "name": "gemini", "value": "g-1" }))).expect("kept");
		let closed = |inner: &mut Inner| {
			inner.vault = Vault::load(&inner.root.join(".zimmo"));
		};
		world.core.with(closed);
		assert!(!world.core.with(|inner| inner.vault.is_open()), "a Core that starts has its keys closed");
		let attach = |inner: &mut Inner| inner.vault_attach("app.one", "app:app.one", "One", false, &["secret:gemini".to_string()], None, None, "gemini", "generativelanguage.googleapis.com", true);
		assert_eq!(world.core.with(attach).unwrap_err().code, "needs_person");
		assert!(world.core.with(|inner| inner.vault_set(&ana, &json!({ "name": "other", "value": "x", "hosts": ["a.example"] }))).is_err(), "nothing is added to a closed store");
		assert_eq!(world.core.with(|inner| inner.vault_unlock("not it")).unwrap_err().code, "no_key");
		world.core.with(|inner| inner.vault_unlock("a long password")).expect("opens");
		assert!(world.core.with(attach).unwrap().is_ok());
		// a new password, given while closed
		world.core.with(closed);
		world.core.with(|inner| inner.vault_rewrap("a long password", "another one")).expect("rewrapped");
		assert_eq!(world.core.with(|inner| inner.vault_unlock("a long password")).unwrap_err().code, "no_key");
		world.core.with(|inner| inner.vault_unlock("another one")).expect("the new one opens");
		assert!(world.core.with(attach).unwrap().is_ok(), "and the value is the same");
	}

	#[test]
	fn kept_open_survives_a_restart_and_stops_when_switched_off() {
		let world = open_world("vault-keep");
		let ana = world.person();
		world.core.with(|inner| inner.vault_set(&ana, &json!({ "name": "gemini", "value": "g-1" }))).expect("kept");
		world.core.with(|inner| inner.vault_keep(true)).expect("kept open");
		let open_file = world.core.root.join(".zimmo/keys.open");
		assert!(open_file.exists());
		world.core.with(|inner| inner.vault = Vault::load(&inner.root.join(".zimmo")));
		assert!(world.core.with(|inner| inner.vault.is_open()), "open again with no password");
		world.core.with(|inner| inner.vault_keep(false)).expect("switched off");
		assert!(!open_file.exists(), "the file that kept it open is gone");
		world.core.with(|inner| inner.vault = Vault::load(&inner.root.join(".zimmo")));
		assert!(!world.core.with(|inner| inner.vault.is_open()));
	}

	#[test]
	fn a_known_key_kept_with_an_old_default_goes_where_the_new_one_does() {
		let old = json!({ "hosts": ["api.cartesia.ai"] });
		assert_eq!(hosts_of("cartesia", &old), vec!["*.cartesia.ai".to_string()]);
		assert!(host_matches(&hosts_of("cartesia", &old)[0], "files.cartesia.ai"));
		let chosen = json!({ "hosts": ["api.cartesia.ai", "x.example"] });
		assert_eq!(hosts_of("cartesia", &chosen).len(), 2, "hosts the person chose stay as they are");
		assert_eq!(hosts_of("other", &old), vec!["api.cartesia.ai".to_string()]);
	}

	#[test]
	fn names_hosts_and_headers_are_checked_and_only_the_person_changes_keys() {
		let world = open_world("vault-checked");
		let ana = world.person();
		let set = |spec: Value| world.core.with(|inner| inner.vault_set(&ana, &spec));
		assert!(set(json!({ "name": "Has Space", "value": "x", "hosts": ["a.example"] })).is_err());
		assert!(set(json!({ "name": "k", "value": "x", "hosts": ["*"] })).is_err(), "a key cannot go everywhere");
		assert!(set(json!({ "name": "k", "value": "x", "hosts": ["localhost"] })).is_err());
		assert!(set(json!({ "name": "k", "value": "x", "hosts": ["a.example"], "attach": { "header": "cookie" } })).is_err());
		assert!(set(json!({ "name": "k", "value": "line\nbreak", "hosts": ["a.example"] })).is_err());
		assert!(set(json!({ "name": "k", "hosts": ["a.example"] })).is_err(), "a new key needs a value");
		set(json!({ "name": "k", "value": "x", "hosts": ["A.Example"] })).expect("hosts are lower-cased");
		set(json!({ "name": "k", "hosts": ["b.example"] })).expect("where it goes can change without the value");
		let got = world.core.with(|inner| inner.vault_attach("a", "app:a", "A", false, &["secret:k".to_string()], None, None, "k", "b.example", true)).unwrap().unwrap();
		assert_eq!(got, Attach::Header { name: "authorization".into(), value: "Bearer x".into() });
		let scout = Actor { id: "scout".into(), kind: "agent".into(), name: "Scout".into(), ..Default::default() };
		assert_eq!(world.core.with(|inner| inner.vault_set(&scout, &json!({ "name": "mine", "value": "x", "hosts": ["a.example"] }))).unwrap_err().code, "no_capability");
		assert_eq!(world.core.with(|inner| inner.vault_remove(&scout, "k")).unwrap_err().code, "no_capability");
		world.core.with(|inner| inner.vault_remove(&ana, "k")).expect("removed");
		assert!(world.core.with(|inner| inner.vault_state())["keys"].as_array().unwrap().is_empty());
		assert!(world.core.with(|inner| inner.vault.kept["gone"]["k"].is_number()), "its going is dated, for another machine to learn of");
	}
}
