//! A ZimmoOS's own side of Zimmo Cloud (spec §8.5): its account, registered with the cloud.
//!
//! The account a ZimmoOS makes at first run is the person's Zimmo Cloud account. This file takes
//! it there:
//!
//! - **With a cloud set and in reach**, the account is registered as soon as the password is in
//!   hand (first run, or the next login). An email that already has an account there, with this
//!   same password, is the person's own: this ZimmoOS becomes one more install of it.
//! - **With no cloud, or none in reach**, ZimmoOS works as it does alone. The account waits and is
//!   tried again each minute while the Core runs, and at each login.
//! - **An email taken by another password** is nobody's to merge: it is said in Settings, where the
//!   person signs in to that account or leaves it.
//!
//! The password never goes to the cloud: what goes is made from it (`cloud::derive`), and is kept
//! in memory only while a registration waits. What this ZimmoOS keeps of the cloud is its own key
//! (the same record a share's web Core account was kept in, `relay`) and its standing (`cloud`):
//!
//!   none         no cloud is set, or the account has no email
//!   waiting      the cloud could not be reached yet
//!   registered   this ZimmoOS is an install of the account
//!   mismatch     the email has an account there under another password
//!   refused      the cloud does not take new accounts (closed, or by invitation)
//!   signedout    this install's key was ended: removed on the account page, or the password changed
//!
//! A new password is the account's on every side: it is set on the cloud first, then here.

use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::util::{clip, now, Rec};
use serde_json::{json, Value};
use std::sync::Arc;

/// What a registration waits with, in memory only: the email, what was made from the password,
/// and an invitation code when the cloud asks for one.
#[derive(Default)]
pub struct Link {
	pending: Option<(String, String)>,
	invite: Option<String>,
}

impl Link {
	/// An invitation code given at first run, for a cloud that takes new accounts by invitation.
	pub fn set_invite(&mut self, code: &str) {
		self.invite = Some(code.trim().to_string());
	}
}

fn offline(url: &str, e: reqwest::Error) -> ZError {
	ZError::new("offline", format!("Zimmo Cloud at {url} could not be reached: {}", e.without_url()))
}

/// One call to the cloud's doors. `Ok((status, body))` whenever the cloud answered at all.
async fn ask(url: &str, method: reqwest::Method, door: &str, key: Option<&str>, body: Option<Value>) -> ZResult<(u16, Value)> {
	let client = reqwest::Client::builder().connect_timeout(std::time::Duration::from_secs(4)).timeout(std::time::Duration::from_secs(20)).build().map_err(ZError::internal)?;
	let mut request = client.request(method, format!("{}/cloud/api/{door}", url.trim_end_matches('/')));
	if let Some(key) = key {
		request = request.bearer_auth(key);
	}
	if let Some(body) = body {
		request = request.header("content-type", "application/json").body(body.to_string());
	}
	let answer = request.send().await.map_err(|e| offline(url, e))?;
	let status = answer.status().as_u16();
	let text = answer.text().await.map_err(|e| offline(url, e))?;
	let out: Value = serde_json::from_str(&text).map_err(|_| ZError::new("offline", format!("{url} did not answer as a Zimmo Cloud does")))?;
	Ok((status, out))
}

fn refusal(body: &Value) -> ZError {
	ZError::new(body["error"].opt_s("code").unwrap_or("invalid_state"), body["error"].opt_s("message").unwrap_or("The cloud refused"))
}

/// What is sent in place of the password, made off the Core's lock: it takes a moment by design.
async fn derived(password: &str, email: &str) -> ZResult<String> {
	let (password, email) = (password.to_string(), email.to_string());
	tokio::task::spawn_blocking(move || zimmo_protocol::derive(&password, &email)).await.map_err(ZError::internal)
}

impl Inner {
	/// The cloud this ZimmoOS is set to: what the person chose, else what it was started with.
	pub fn link_url(&self) -> Option<String> {
		let kept = self.db.get("cloud").and_then(|c| c.opt_s("url").map(str::to_string));
		kept.or_else(|| std::env::var("ZIMMO_CLOUD").ok()).map(|u| u.trim().trim_end_matches('/').to_string()).filter(|u| u.starts_with("https://") || u.starts_with("http://"))
	}

	fn link_kept(&self) -> Value {
		self.db.get("cloud").filter(Value::is_object).unwrap_or(json!({}))
	}

	fn link_set(&mut self, state: &str, more: Value) {
		let mut kept = self.link_kept();
		kept["state"] = json!(state);
		kept["at"] = json!(now());
		if let Some(o) = kept.as_object_mut() {
			o.shift_remove("message");
		}
		for (k, v) in more.as_object().into_iter().flatten() {
			kept[k] = v.clone();
		}
		if let Err(e) = self.db.put("cloud", &kept) {
			eprintln!("[cloud] this ZimmoOS's standing with the cloud could not be saved: {}", e.message);
		}
		let person = self.sessions.person().map(|p| p["id"].clone()).unwrap_or(Value::Null);
		let shown = self.link_state();
		self.emit("shell.cloud", json!({ "actor": person, "cloud": shown }));
	}

	/// This ZimmoOS's standing with the cloud, as Settings and the mirror show it. No key.
	pub fn link_state(&self) -> Value {
		let kept = self.link_kept();
		let url = self.link_url();
		let email = self.sessions.person().and_then(|p| p.opt_s("email").map(str::to_string));
		let state = match (&url, kept.opt_s("state")) {
			(None, _) => "none",
			(Some(_), Some(state)) => state,
			(Some(_), None) if email.is_some() => "waiting",
			_ => "none",
		};
		json!({ "url": url, "state": state, "email": email, "user": kept.get("user").cloned().unwrap_or(Value::Null), "install": kept.get("install").cloned().unwrap_or(Value::Null), "message": kept.get("message").cloned().unwrap_or(Value::Null), "at": kept.get("at").cloned().unwrap_or(Value::Null), "sync": self.csync_state() })
	}

	/// The key this ZimmoOS speaks to its cloud with, when it is registered there.
	pub(crate) fn link_key(&self) -> Option<(String, String)> {
		let url = self.link_url()?;
		let relay = self.shares_relay().filter(|r| r.s("url") == url)?;
		(self.link_kept().opt_s("state") == Some("registered")).then(|| (url, relay.s("token").to_string()))
	}

	/// What this machine is called among the account's installs, until the person names it.
	fn link_machine(&self) -> String {
		let mut buffer = [0u8; 256];
		// SAFETY: gethostname writes at most the buffer's length, and the buffer outlives the call
		let named = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0;
		let host = if named { String::from_utf8_lossy(&buffer[..buffer.iter().position(|b| *b == 0).unwrap_or(0)]).split('.').next().unwrap_or("").to_string() } else { String::new() };
		if host.is_empty() { "ZimmoOS".to_string() } else { clip(&format!("ZimmoOS on {host}"), 60) }
	}
}

/// Is the cloud there, and what does it say of itself? For first run and for Settings.
pub async fn reach(core: &Arc<Core>) -> Value {
	let Some(url) = core.with(|inner| inner.link_url()) else { return json!({ "url": null, "reach": false }) };
	match ask(&url, reqwest::Method::GET, "info", None, None).await {
		Ok((200, info)) => json!({ "url": url, "reach": true, "name": info["name"], "signup": info["signup"] }),
		_ => json!({ "url": url, "reach": false }),
	}
}

/// Takes the account to the cloud: registers it, or signs in to it when its email already has an
/// account under this same password. Whatever comes of it is kept as this ZimmoOS's standing.
async fn register(core: &Arc<Core>, email: &str, auth: &str, invite: Option<&str>) -> ZResult<Value> {
	let Some(url) = core.with(|inner| inner.link_url()) else { return Ok(core.with(|inner| inner.link_state())) };
	let (name, machine) = core.with(|inner| (inner.sessions.person().map(|p| p.s("name").to_string()).unwrap_or_default(), inner.link_kept().opt_s("install").map(str::to_string).unwrap_or_else(|| inner.link_machine())));
	let waiting = |core: &Arc<Core>, err: &ZError| {
		core.with(|inner| {
			inner.cloud_link.pending = Some((email.to_string(), auth.to_string()));
			inner.cloud_link.invite = invite.map(str::to_string);
			inner.link_set("waiting", json!({ "message": err.message }));
		})
	};
	// Signing in is tried first: an account the email already has, under this same password, is
	// the person's own. Only when there is none (the cloud says the same for "no such account" and
	// "another password") is one made; and then "taken" means: there is one, under another password.
	let signed = match ask(&url, reqwest::Method::POST, "auth/login", None, Some(json!({ "email": email, "auth": auth, "install": machine }))).await {
		Ok(signed) => signed,
		Err(err) => {
			waiting(core, &err);
			return Ok(core.with(|inner| inner.link_state()));
		}
	};
	let (status, body) = match signed {
		(401, _) => match ask(&url, reqwest::Method::POST, "auth/register", None, Some(json!({ "email": email, "name": name, "auth": auth, "install": machine, "invite": invite }))).await {
			Ok((409, _)) => (401, json!({})),
			Ok(made) => made,
			Err(err) => {
				waiting(core, &err);
				return Ok(core.with(|inner| inner.link_state()));
			}
		},
		other => other,
	};
	core.with(|inner| {
		inner.cloud_link.pending = None;
		match status {
			200 | 201 => {
				let install = &body["install"];
				let _ = inner.db.put("relay", &json!({ "url": url, "account": install["account"], "token": install["token"], "name": body["user"]["name"] }));
				inner.shares.wake.notify_waiters();
				inner.link_set("registered", json!({ "url": url, "user": body["user"], "install": install["name"] }));
			}
			401 => inner.link_set("mismatch", json!({ "message": "This email has a Zimmo Cloud account under another password" })),
			429 => {
				// tried again later, with what is in hand
				inner.cloud_link.pending = Some((email.to_string(), auth.to_string()));
				inner.link_set("waiting", json!({ "message": body["error"]["message"] }));
			}
			_ => inner.link_set("refused", json!({ "message": body["error"]["message"] })),
		}
		Ok(inner.link_state())
	})
}

/// The password is in hand (first run, a login): a registration that waits is tried now.
pub async fn offer(core: &Arc<Core>, password: &str) {
	let wanted = core.with(|inner| {
		let state = inner.link_state();
		let email = state.opt_s("email").map(str::to_string)?;
		matches!(state.s("state"), "waiting").then_some(email)
	});
	let Some(email) = wanted else { return };
	let Ok(auth) = derived(password, &email).await else { return };
	let invite = core.with(|inner| inner.cloud_link.invite.clone());
	let _ = register(core, &email, &auth, invite.as_deref()).await;
}

/// Which cloud this ZimmoOS is set to. Changing it leaves the old one: its key is forgotten here.
pub async fn set_url(core: &Arc<Core>, url: &str) -> ZResult<Value> {
	let url = url.trim().trim_end_matches('/').to_string();
	if !url.is_empty() && !(url.starts_with("https://") || url.starts_with("http://")) {
		return Err(ZError::invalid("A cloud's address starts with https://"));
	}
	if core.with(|inner| inner.link_key().is_some_and(|(now_url, _)| now_url != url)) {
		sign_out(core).await?;
	}
	core.with(|inner| {
		let mut kept = json!({});
		if !url.is_empty() {
			kept["url"] = json!(url);
		}
		let _ = inner.db.put("cloud", &kept);
		inner.cloud_link.pending = None;
		Ok(inner.link_state())
	})
}

/// From Settings: register this ZimmoOS's account, or sign it in to the account its email has.
/// `password` is the account's. When it is not this ZimmoOS's own, `local` must be: on success
/// this ZimmoOS opens with the account's password from then on, so that there is one.
pub async fn sign_in(core: &Arc<Core>, email: &str, password: &str, local: Option<&str>, invite: Option<&str>, screen: Option<&str>) -> ZResult<Value> {
	let email = email.trim().to_lowercase();
	if !zimmo_protocol::email_ok(&email) {
		return Err(ZError::invalid("Type the email of your account"));
	}
	if core.with(|inner| inner.link_url()).is_none() {
		return Err(ZError::invalid("No Zimmo Cloud is set. Give its address first"));
	}
	let same = core.with(|inner| inner.sessions_password_is(password))?;
	if !same && !core.with(|inner| local.map(|l| inner.sessions_password_is(l)).unwrap_or(Ok(false)))? {
		return Err(ZError::no_key("To sign in with another password than this ZimmoOS's own, give this ZimmoOS's password too"));
	}
	core.with(|inner| inner.sessions_set_email(&email))?;
	let auth = derived(password, &email).await?;
	let state = register(core, &email, &auth, invite).await?;
	if state.s("state") == "registered" && !same {
		// one password: this ZimmoOS now opens with the account's
		core.with(|inner| inner.sessions_update_person(&json!({ "password": { "current": local.unwrap_or(""), "next": password } }), screen))?;
	}
	Ok(core.with(|inner| inner.link_state()))
}

/// This ZimmoOS signs out of the cloud: its key ends there and is forgotten here. Its files stay.
pub async fn sign_out(core: &Arc<Core>) -> ZResult<Value> {
	if let Some((url, key)) = core.with(|inner| inner.link_key()) {
		let _ = ask(&url, reqwest::Method::DELETE, "install", Some(&key), Some(json!({}))).await;
	}
	core.with(|inner| {
		if inner.shares_relay().is_some_and(|r| Some(r.s("url").to_string()) == inner.link_url()) {
			let _ = inner.db.put("relay", &Value::Null);
		}
		inner.cloud_link.pending = None;
		inner.link_set("signedout", json!({ "user": null, "message": "You signed this ZimmoOS out" }));
		Ok(inner.link_state())
	})
}

/// A new password, before it is set here: the cloud takes it first, so that the account has one
/// password on every side. Nothing happens when this ZimmoOS is not registered.
pub async fn change_password(core: &Arc<Core>, current: &str, next: &str) -> ZResult<()> {
	let Some((url, key)) = core.with(|inner| inner.link_key()) else { return Ok(()) };
	let Some(email) = core.with(|inner| inner.link_kept()["user"].opt_s("email").map(str::to_string)) else { return Ok(()) };
	let (now_auth, next_auth) = (derived(current, &email).await?, derived(next, &email).await?);
	let (status, body) = ask(&url, reqwest::Method::POST, "install/password", Some(&key), Some(json!({ "current": now_auth, "next": next_auth }))).await.map_err(|e| ZError::new("offline", format!("{} So the password was not changed: it is changed on both sides or not at all", e.message)))?;
	match status {
		200 => Ok(()),
		401 => {
			core.with(|inner| inner.link_set("signedout", json!({ "message": "This ZimmoOS was signed out of the cloud" })));
			Err(ZError::no_key("This ZimmoOS was signed out of Zimmo Cloud. Sign in again in Settings, then change the password"))
		}
		403 => Err(ZError::no_key("The current password is not right")),
		_ => Err(refusal(&body)),
	}
}

/// Asks the cloud whether this ZimmoOS's key is still good, and takes the account's name, handle
/// and email as they are there now.
pub async fn check(core: &Arc<Core>) {
	let Some((url, key)) = core.with(|inner| inner.link_key()) else { return };
	match ask(&url, reqwest::Method::GET, "install", Some(&key), None).await {
		Ok((200, body)) => core.with(|inner| {
			if inner.link_kept()["user"] != body["user"] || inner.link_kept()["install"] != body["install"]["name"] {
				inner.link_set("registered", json!({ "user": body["user"], "install": body["install"]["name"] }));
			}
		}),
		Ok((401, _)) => core.with(|inner| {
			let _ = inner.db.put("relay", &Value::Null);
			inner.link_set("signedout", json!({ "message": "This ZimmoOS was signed out of the cloud: it was removed on your account page, or the password was changed elsewhere" }));
		}),
		_ => {}
	}
}

/// Gives this install a name of the person's own, here and on the account page.
pub async fn rename(core: &Arc<Core>, name: &str) -> ZResult<Value> {
	let name = name.trim();
	if name.is_empty() || name.chars().count() > 60 {
		return Err(ZError::invalid("A name is 1 to 60 characters"));
	}
	if let Some((url, key)) = core.with(|inner| inner.link_key()) {
		let (status, body) = ask(&url, reqwest::Method::PATCH, "install", Some(&key), Some(json!({ "name": name }))).await?;
		if status != 200 {
			return Err(refusal(&body));
		}
	}
	core.with(|inner| {
		let state = inner.link_kept().opt_s("state").unwrap_or("none").to_string();
		inner.link_set(&state, json!({ "install": name }));
		Ok(inner.link_state())
	})
}

/// For as long as the Core lives: a registration that waits is tried each minute, and a
/// registered install asks now and then whether its key still stands.
pub fn start(core: &Arc<Core>) {
	let core = core.clone();
	tokio::spawn(async move {
		let mut round = 0u64;
		// ZIMMO_CLOUD_RETRY_MS: the suites do not wait a minute
		let every = std::env::var("ZIMMO_CLOUD_RETRY_MS").ok().and_then(|v| v.parse::<u64>().ok()).map_or(60_000, |ms| ms.max(50));
		loop {
			tokio::time::sleep(std::time::Duration::from_millis(every)).await;
			round += 1;
			let waiting = core.with(|inner| (inner.link_state().s("state") == "waiting").then(|| (inner.cloud_link.pending.clone(), inner.cloud_link.invite.clone())).and_then(|(pending, invite)| pending.map(|p| (p, invite))));
			if let Some(((email, auth), invite)) = waiting {
				let _ = register(&core, &email, &auth, invite.as_deref()).await;
			} else if round % 10 == 0 {
				check(&core).await;
			}
		}
	});
}
