//! Zimmo Cloud: the web Core with accounts (spec §8.5). This file is the accounts themselves:
//! who has one, who is signed in, and the rules that keep both safe. Its doors are in
//! `cloud/doors.rs`, its mail in `cloud/mail.rs`.
//!
//! An account is a person: an email, a handle nobody else on this cloud has, a name. Every
//! ZimmoOS of theirs registers with it and is one of its installs; sync and sharing both hang
//! from it (relay.rs).
//!
//! The rules, each of them Decks Studio's:
//!
//! - **The password never comes here.** A page or a ZimmoOS sends a value made from the password
//!   and the email (PBKDF2), which cannot be turned back; the same password opens the person's own
//!   machine, so the cloud must not be able to learn it. What arrives is hashed again here (scrypt,
//!   a salt for each account) and compared in constant time.
//! - **An unknown email costs what a wrong password costs**, in time and in words, so nothing says
//!   who has an account. Asking for a reset answers the same either way.
//! - **Guessing is counted**, per address and per email, before the password is looked at: ten
//!   wrong in fifteen minutes, then a wait. Sign-ups and mails are counted too.
//! - **Sessions and keys are kept as fingerprints** (SHA-256), never as they are. A session ends
//!   after thirty idle days. A new password, a reset, or "sign out everywhere" ends every session
//!   and every install's key.
//! - **A link in a mail is good once**: a reset names the password it was made for and dies when
//!   that changes; every link runs out.
//! - **Who may sign up is the cloud's to say** (`ZIMMO_CLOUD_SIGNUP`): anyone, by invitation, or
//!   nobody new.

use crate::core::Inner;
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::util::{clip, id, now, random_bytes, sha256_hex, Rec};
use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

pub mod apps;
pub mod doors;
pub mod home;
pub mod link;
pub mod mail;
pub mod sync;

/// Wrong tries allowed in a window before a wait, and the window.
const TRIES: usize = 10;
const TRIES_WINDOW: i64 = 15 * 60_000;
/// A session unused this long is ended.
const IDLE: i64 = 30 * 24 * 3_600_000;
/// The cost of the hash kept here (scrypt's log N). A hash kept at a lower cost is made again
/// at the next sign-in.
pub const COST: u8 = 15;

/// Who may make an account here.
#[derive(Debug, Clone, PartialEq)]
pub enum Signup {
	Open,
	Invite,
	Closed,
}

pub struct Config {
	pub name: String,
	pub signup: Signup,
	/// Invitation codes, by fingerprint: how many accounts each may make (None: any number).
	pub invites: HashMap<String, Option<i64>>,
	/// Addresses, or whole domains ("@example.com"), that need no invitation.
	pub allow: Vec<String>,
	/// The address the cloud's pages are reached at, for the links in its mails.
	pub url: Option<String>,
}

impl Config {
	fn read() -> Config {
		let var = |name: &str| std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
		let signup = match var("ZIMMO_CLOUD_SIGNUP").as_deref().map(str::to_lowercase).as_deref() {
			Some("invite") => Signup::Invite,
			Some("closed") => Signup::Closed,
			_ => Signup::Open,
		};
		// "CODE" or "CODE:3", separated by commas
		let invites = var("ZIMMO_CLOUD_INVITES")
			.map(|list| list.split(',').filter_map(|one| {
				let (code, uses) = one.trim().split_once(':').map(|(c, n)| (c, n.trim().parse::<i64>().ok())).unwrap_or((one.trim(), None));
				(!code.is_empty()).then(|| (sha256_hex(code.trim()), uses))
			}).collect())
			.unwrap_or_default();
		let allow = var("ZIMMO_CLOUD_ALLOW").map(|list| list.split(',').map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty()).collect()).unwrap_or_default();
		Config { name: var("ZIMMO_CLOUD_NAME").unwrap_or("Zimmo Cloud".into()), signup, invites, allow, url: var("ZIMMO_CLOUD_URL").map(|u| u.trim_end_matches('/').to_string()) }
	}
}

pub struct Cloud {
	pub users: Table,
	/// A session, under the fingerprint of its token: `{ user, created, seen, device, from }`.
	pub sessions: Table,
	/// Every file of every account's home (cloud/home.rs), by its id.
	pub files: Table,
	/// An account's apps, a version each (cloud/apps.rs), by "<account>\n<app id>".
	pub apps: Table,
	/// What was counted, and when: "login ip:1.2.3.4" → times.
	counted: HashMap<String, Vec<i64>>,
	/// How fast each install has been sending changes, this last minute.
	pace: HashMap<String, Vec<i64>>,
	pub config: Config,
	/// Signs the links in mails. Made once, kept in `.zimmo/cloud.key`.
	key: Vec<u8>,
	pub mailer: mail::Mailer,
	/// How many slow hashes may run at once: a flood of sign-ins waits its turn, or is turned away.
	pub hashing: Arc<tokio::sync::Semaphore>,
}

impl Cloud {
	pub fn load(db: &Db, inner_dir: &Path) -> ZResult<Cloud> {
		// the key that signs the links in mails is a cloud's: a ZimmoOS that is no cloud keeps none
		let key_file = inner_dir.join("cloud.key");
		let is_cloud = std::env::var("ZIMMO_RELAY").is_ok_and(|v| v == "1");
		let key = match std::fs::read_to_string(&key_file).ok().and_then(|text| hex::decode(text.trim()).ok()).filter(|k| k.len() == 32) {
			Some(key) => key,
			None => {
				let key = random_bytes(32);
				if is_cloud {
					crate::vault::write_private(&key_file, hex::encode(&key).as_bytes())?;
				}
				key
			}
		};
		let counted = db.get("cloud_counted").and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
		Ok(Cloud { users: Table::load(db, "cloud_user")?, sessions: Table::load(db, "cloud_session")?, files: Table::load(db, "cloud_file")?, apps: Table::load(db, "cloud_app")?, counted, pace: HashMap::new(), config: Config::read(), key, mailer: mail::Mailer::read(inner_dir), hashing: Arc::new(tokio::sync::Semaphore::new(4)) })
	}
}

// ── what arrives in place of a password ──────────────────────────────────────

/// What a page or a ZimmoOS sends in place of the password: 32 bytes as hex, made from the
/// password and the email (`derive`).
pub fn auth_ok(auth: &str) -> bool {
	auth.len() == 64 && auth.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Makes that value on a ZimmoOS: PBKDF2-HMAC-SHA256 of the password, salted with the email,
/// 600,000 rounds. The cloud's own page does the same with the browser's own WebCrypto.
pub fn derive(password: &str, email: &str) -> String {
	let salt = format!("zimmo-cloud:{}", email.trim().to_lowercase());
	// PBKDF2 with one block of output: U1 = PRF(salt || 1), Ui = PRF(Ui-1), all XORed together
	let prf = <Hmac<Sha256> as Mac>::new_from_slice(password.as_bytes()).expect("any key length");
	let mut first = prf.clone();
	first.update(salt.as_bytes());
	first.update(&1u32.to_be_bytes());
	let mut u: [u8; 32] = first.finalize().into_bytes().into();
	let mut out = u;
	for _ in 1..600_000 {
		let mut next = prf.clone();
		next.update(&u);
		u = next.finalize().into_bytes().into();
		for (o, b) in out.iter_mut().zip(u.iter()) {
			*o ^= b;
		}
	}
	hex::encode(out)
}

/// The hash kept for an account: `scrypt$<log N>$<salt>$<hash>`, of the value that arrived.
pub fn hash(auth: &str) -> ZResult<String> {
	let salt = hex::encode(random_bytes(16));
	Ok(format!("scrypt${COST}${salt}${}", hex::encode(scrypt_of(auth, &salt, COST)?)))
}

fn scrypt_of(auth: &str, salt: &str, cost: u8) -> ZResult<Vec<u8>> {
	let params = scrypt::Params::new(cost, 8, 1, 32).map_err(ZError::internal)?;
	let mut out = vec![0u8; 32];
	scrypt::scrypt(auth.as_bytes(), salt.as_bytes(), &params, &mut out).map_err(ZError::internal)?;
	Ok(out)
}

/// Does what arrived fit the hash kept? In constant time. A hash that cannot be read fits nothing.
pub fn matches(auth: &str, kept: &str) -> bool {
	use subtle::ConstantTimeEq;
	let parts: Vec<&str> = kept.split('$').collect();
	let [_, cost, salt, hash] = parts[..] else { return false };
	let (Ok(cost), Ok(hash)) = (cost.parse::<u8>(), hex::decode(hash)) else { return false };
	scrypt_of(auth, salt, cost).is_ok_and(|made| bool::from(made.ct_eq(&hash)))
}

pub fn cost_of(kept: &str) -> u8 {
	kept.split('$').nth(1).and_then(|c| c.parse().ok()).unwrap_or(0)
}

/// A hash no value fits, to spend the same time on an email that has no account.
pub static NOBODY: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| hash(&hex::encode(random_bytes(32))).expect("a hash"));

/// What a reset link names of the password it was made for: it stops working when that changes.
fn password_mark(kept: &str) -> String {
	sha256_hex(kept)[..16].to_string()
}

// ── small rules ──────────────────────────────────────────────────────────────

pub fn email_ok(email: &str) -> bool {
	let Some((name, host)) = email.split_once('@') else { return false };
	email.len() <= 254 && !name.is_empty() && host.contains('.') && !host.starts_with('.') && !host.ends_with('.') && !email.chars().any(|c| c.is_whitespace() || c.is_control() || c == '<' || c == '>' || c == ',') && !host.contains('@')
}

const RESERVED: [&str; 14] = ["admin", "root", "zimmo", "zimmoos", "cloud", "support", "help", "system", "me", "you", "everyone", "nobody", "link", "guest"];

pub fn handle_ok(handle: &str) -> bool {
	(3..=30).contains(&handle.len()) && handle.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && !handle.starts_with('-') && !handle.ends_with('-') && !RESERVED.contains(&handle)
}

fn b64url(bytes: &[u8]) -> String {
	base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

impl Inner {
	// ── accounts ─────────────────────────────────────────────────────────────

	pub fn cloud_user(&self, id: &str) -> Option<&Value> {
		self.cloud.users.get(id)
	}

	pub fn cloud_user_by_email(&self, email: &str) -> Option<&Value> {
		let email = email.trim().to_lowercase();
		self.cloud.users.values().find(|u| u.s("email") == email)
	}

	pub fn cloud_user_by_handle(&self, handle: &str) -> Option<&Value> {
		self.cloud.users.values().find(|u| u.s("handle") == handle)
	}

	/// An account as it is told to its owner: never the hash.
	pub fn cloud_shown(&self, user: &Value) -> Value {
		json!({ "id": user["id"], "email": user["email"], "handle": user["handle"], "name": user["name"], "created": user["created"], "verified": user.b("verified"), "pendingEmail": user.get("pendingEmail").and_then(|p| p.opt_s("email")) })
	}

	/// A handle nobody has, from a name or the email's own: "ana", then "ana-2".
	fn cloud_free_handle(&self, name: &str, email: &str) -> String {
		let from = |text: &str| crate::util::slug(text).chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-').take(24).collect::<String>().trim_matches('-').to_string();
		let mut base = from(name);
		if base.len() < 3 {
			base = from(email.split('@').next().unwrap_or(""));
		}
		if base.len() < 3 || RESERVED.contains(&base.as_str()) {
			base = format!("user-{}", &hex::encode(random_bytes(3)));
		}
		let mut handle = base.clone();
		let mut n = 2;
		while !handle_ok(&handle) || self.cloud_user_by_handle(&handle).is_some() {
			handle = format!("{base}-{n}");
			n += 1;
		}
		handle
	}

	/// May this address make an account, with this invitation? `Ok(Some(fingerprint))` when an
	/// invitation was used, to be counted once the account is made.
	pub fn cloud_may_register(&self, email: &str, invite: Option<&str>) -> ZResult<Option<String>> {
		let config = &self.cloud.config;
		if config.signup == Signup::Closed {
			return Err(ZError::no_capability(format!("Sign-up is closed on this {}", config.name)));
		}
		let listed = config.allow.iter().any(|a| a == email || (a.starts_with('@') && email.ends_with(a.as_str())));
		if config.signup == Signup::Open || listed {
			return Ok(None);
		}
		let Some(code) = invite.map(str::trim).filter(|c| !c.is_empty()) else { return Err(ZError::no_capability("Sign-up here is by invitation: enter your invitation code").with("capability", json!("invite"))) };
		let print = sha256_hex(code);
		let good = config.invites.get(&print).is_some_and(|uses| uses.is_none_or(|uses| self.db.get("cloud_invites").and_then(|used| used.get(&print).and_then(Value::as_i64)).unwrap_or(0) < uses));
		if !good {
			return Err(ZError::no_capability("That invitation code is not valid, or has made all the accounts it was good for"));
		}
		Ok(Some(print))
	}

	/// Makes the account. The caller has checked the address, the policy and that it is free.
	pub fn cloud_create(&mut self, email: &str, name: &str, password: &str, invite: Option<&str>) -> ZResult<Value> {
		let email = email.trim().to_lowercase();
		if self.cloud_user_by_email(&email).is_some() {
			return Err(ZError::invalid("That email already has an account").with("taken", json!(true)));
		}
		let given = name.trim();
		let name = if given.is_empty() { email.split('@').next().unwrap_or("").to_string() } else { clip(given, 60) };
		let user = json!({ "id": id("u_", 6), "email": email, "handle": self.cloud_free_handle(&name, &email), "name": name, "password": password, "created": now(), "verified": false, "devices": [] });
		let user_id = user.s("id").to_string();
		self.cloud.users.put(&mut self.db, &user_id, user.clone());
		if let Some(print) = invite {
			let mut used = self.db.get("cloud_invites").filter(Value::is_object).unwrap_or(json!({}));
			used[print] = json!(used.get(print).and_then(Value::as_i64).unwrap_or(0) + 1);
			let _ = self.db.put("cloud_invites", &used);
		}
		eprintln!("[cloud] account.created user={user_id} by={}", if invite.is_some() { "invite" } else { "open" });
		// On a cloud that cannot send mail no address is ever confirmed: what was shared with the
		// address is the account's from the start. (With mail, it waits for the confirming link.)
		if !self.cloud.mailer.real() {
			self.home_invited(&email, &user_id);
		}
		Ok(user)
	}

	/// Everything of an account goes: its sessions, its installs and their keys, the account.
	pub fn cloud_delete(&mut self, user: &str) {
		self.cloud_end_access(user, None);
		self.home_forget(user);
		self.cloud.users.remove(&self.db, user);
		eprintln!("[cloud] account.deleted user={user}");
	}

	// ── sessions ─────────────────────────────────────────────────────────────

	/// A new session for a browser. Returns its token, which is told once and kept nowhere.
	pub fn cloud_session_new(&mut self, user: &str, device: &str, from: &str) -> String {
		let token = hex::encode(random_bytes(32));
		self.cloud.sessions.put(&mut self.db, &sha256_hex(&token), json!({ "user": user, "created": now(), "seen": now(), "device": device, "from": from }));
		token
	}

	/// The account a session's token belongs to. A session idle too long is ended here.
	pub fn cloud_session(&mut self, token: &str) -> Option<Value> {
		if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
			return None;
		}
		let print = sha256_hex(token);
		let session = self.cloud.sessions.get(&print)?.clone();
		if now() - session.i("seen") > IDLE {
			self.cloud.sessions.remove(&self.db, &print);
			return None;
		}
		// when it was last used, noted at most once a minute: a page that asks often writes little
		if now() - session.i("seen") > 60_000 {
			if let Some(s) = self.cloud.sessions.get_mut(&print) {
				s["seen"] = json!(now());
			}
			self.cloud.sessions.save(&mut self.db, &print);
		}
		self.cloud.users.get(session.s("user")).filter(|u| !u.b("disabled")).cloned()
	}

	pub fn cloud_session_end(&mut self, token: &str) {
		self.cloud.sessions.remove(&self.db, &sha256_hex(token));
	}

	/// Ends everything that was given out in an account's name: every session (but `keep`, the
	/// one that asked) and every install's key.
	pub fn cloud_end_access(&mut self, user: &str, keep: Option<&str>) {
		self.cloud_end_access_but(user, keep, None);
	}

	/// The same, keeping one install too: the ZimmoOS a new password was set from.
	pub fn cloud_end_access_but(&mut self, user: &str, keep: Option<&str>, keep_install: Option<&str>) {
		let keep = keep.map(sha256_hex);
		let ended: Vec<String> = self.cloud.sessions.rows.iter().filter(|(print, s)| s.s("user") == user && Some(*print) != keep.as_ref()).map(|(print, _)| print.clone()).collect();
		for print in ended {
			self.cloud.sessions.remove(&self.db, &print);
		}
		let installs: Vec<String> = self.relay.accounts.values().filter(|a| a.s("user") == user && Some(a.s("id")) != keep_install).map(|a| a.s("id").to_string()).collect();
		for install in installs {
			self.relay.accounts.remove(&self.db, &install);
		}
	}

	/// Is this browser one the account has signed in from before? Noted when it was not.
	pub fn cloud_known_device(&mut self, user: &str, device: &str) -> bool {
		let Some(record) = self.cloud.users.get_mut(user) else { return true };
		let known = record.strings("devices");
		if known.iter().any(|d| d == device) {
			return true;
		}
		let first = known.is_empty();
		let mut kept: Vec<String> = known.into_iter().rev().take(19).rev().collect();
		kept.push(device.to_string());
		record["devices"] = json!(kept);
		self.cloud.users.save(&mut self.db, user);
		// the browser the account was made in is not news
		first
	}

	// ── counting ─────────────────────────────────────────────────────────────

	fn cloud_recent(&mut self, key: &str, window: i64) -> usize {
		let since = now() - window;
		match self.cloud.counted.get_mut(key) {
			Some(times) => {
				times.retain(|t| *t > since);
				times.len()
			}
			None => 0,
		}
	}

	fn cloud_counted_save(&mut self) {
		// what has run out everywhere is dropped, so the list is as long as the guessing going on
		let since = now() - 3_600_000;
		self.cloud.counted.retain(|_, times| times.iter().any(|t| *t > since));
		let _ = self.db.put("cloud_counted", &json!(self.cloud.counted));
	}

	/// Too many wrong tries for this key lately?
	pub fn cloud_over(&mut self, key: &str) -> bool {
		self.cloud_recent(&format!("try {key}"), TRIES_WINDOW) >= TRIES
	}

	/// A try, counted before the password is looked at; `cloud_undo` takes it back when it was right.
	pub fn cloud_tried(&mut self, key: &str) {
		self.cloud.counted.entry(format!("try {key}")).or_default().push(now());
		self.cloud_counted_save();
	}

	pub fn cloud_undo(&mut self, key: &str) {
		if let Some(times) = self.cloud.counted.get_mut(&format!("try {key}")) {
			times.pop();
		}
		self.cloud_counted_save();
	}

	pub fn cloud_clear(&mut self, key: &str) {
		self.cloud.counted.remove(&format!("try {key}"));
		self.cloud_counted_save();
	}

	/// May one more of this kind happen for this key now? Counted when it may. `signups`: five an
	/// hour from one address; `mails`: three an hour to one address.
	pub fn cloud_allowed(&mut self, kind: &str, key: &str) -> bool {
		let most = match kind {
			"signups" => 5,
			"mails" => 3,
			_ => 30,
		};
		let name = format!("{kind} {key}");
		if self.cloud_recent(&name, 3_600_000) >= most {
			return false;
		}
		self.cloud.counted.entry(name).or_default().push(now());
		self.cloud_counted_save();
		true
	}

	/// May this install send one more change this minute? Counted in memory only: it paces a
	/// ZimmoOS that runs away, it guards no secret.
	pub fn cloud_paced(&mut self, install: &str, a_minute: usize) -> bool {
		let since = now() - 60_000;
		let times = self.cloud.pace.entry(install.to_string()).or_default();
		times.retain(|t| *t > since);
		if times.len() >= a_minute {
			return false;
		}
		times.push(now());
		true
	}

	// ── links in mails ───────────────────────────────────────────────────────

	/// A token for a link in a mail: what it is for, whose it is, a mark, and when it runs out,
	/// signed with the cloud's own key.
	pub fn cloud_mail_token(&self, kind: &str, user: &str, mark: &str, minutes: i64) -> String {
		let body = b64url(json!([kind, user, mark, now() + minutes * 60_000]).to_string().as_bytes());
		let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&self.cloud.key).expect("any key length");
		mac.update(body.as_bytes());
		format!("{body}.{}", b64url(&mac.finalize().into_bytes()))
	}

	/// Reads a token back: `(kind, user, mark)`, when it was signed here and has not run out.
	pub fn cloud_read_token(&self, token: &str) -> Option<(String, String, String)> {
		let (body, signature) = token.trim().split_once('.')?;
		let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&self.cloud.key).expect("any key length");
		mac.update(body.as_bytes());
		mac.verify_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(signature).ok()?).ok()?;
		let words: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(body).ok()?).ok()?;
		let list = words.as_array()?;
		if list.len() != 4 || list[3].as_i64()? < now() {
			return None;
		}
		Some((list[0].as_str()?.to_string(), list[1].as_str()?.to_string(), list[2].as_str()?.to_string()))
	}

	/// The mark a reset link carries for an account, as its password is now.
	pub fn cloud_reset_mark(&self, user: &str) -> Option<String> {
		self.cloud.users.get(user).map(|u| password_mark(u.s("password")))
	}

	// ── installs ─────────────────────────────────────────────────────────────

	/// The ZimmoOS installs of an account, as its account page lists them.
	pub fn cloud_installs(&self, user: &str) -> Vec<Value> {
		let mut list: Vec<Value> = self.relay.accounts.values().filter(|a| a.s("user") == user).map(|a| json!({ "id": a["id"], "name": a["name"], "created": a["created"], "seen": a.get("seen").cloned().unwrap_or(Value::Null) })).collect();
		list.sort_by_key(|i| i.i("created"));
		list
	}
}
