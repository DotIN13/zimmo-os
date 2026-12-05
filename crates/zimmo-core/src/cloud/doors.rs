//! Zimmo Cloud's doors for accounts: `/cloud/api/…` for its own pages and for a ZimmoOS that
//! registers, and the pages themselves under `/cloud/`.
//!
//! Who is asking is one of two: a **browser**, by its session cookie (`zimmo_cloud`, HttpOnly,
//! SameSite=Lax, Secure over https), or a **ZimmoOS install**, by its key (`Authorization: Bearer`),
//! at the doors under `install`. A change asked by a browser must come from the cloud's own pages
//! (its `Origin`), as JSON.
//!
//! The answers follow one rule about strangers: nothing here says whether an email has an
//! account, except making one (which has to say "taken").

use super::{auth_ok, cost_of, email_ok, handle_ok, hash, matches, Signup, COST, NOBODY};
use crate::core::Core;
use crate::error::{ZError, ZResult};
use crate::http::{head, query, raw, send_with};
use crate::util::{clip, id, now, random_bytes, sha256_hex, Rec};
use axum::body::Body;
use axum::http::request::Parts;
use axum::http::Method;
use axum::response::Response;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

const SESSION: &str = "zimmo_cloud";
const DEVICE: &str = "zimmo_device";
const MONTH: i64 = 30 * 24 * 3600;

/// One request, and what is known of where it came from.
struct Ask<'a> {
	core: &'a Arc<Core>,
	parts: &'a Parts,
	host: &'a str,
	/// The address that asked: the far end of the connection, or what a proxy on this machine says.
	from: String,
	secure: bool,
}

impl Ask<'_> {
	fn cookie(&self, name: &str) -> Option<String> {
		head(&self.parts.headers, "cookie").split(';').map(str::trim).find_map(|c| c.strip_prefix(&format!("{name}=")).map(str::to_string)).filter(|v| !v.is_empty())
	}

	fn set_cookie(&self, name: &str, value: &str, seconds: i64) -> (&'static str, String) {
		("set-cookie", format!("{name}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={seconds}{}", if self.secure { "; Secure" } else { "" }))
	}

	/// The address the cloud's pages are at, for a link in a mail.
	fn site(&self) -> String {
		self.core.with(|inner| inner.cloud.config.url.clone()).unwrap_or_else(|| format!("{}://{}", if self.secure { "https" } else { "http" }, self.host))
	}

	/// A change from a browser comes from the cloud's own pages. A request with no `Origin` is
	/// not a browser's cross-site one (a browser always says where such a request comes from).
	fn own_origin(&self) -> bool {
		let origin = head(&self.parts.headers, "origin");
		if origin.is_empty() {
			return true;
		}
		let host = origin.split_once("://").map(|(_, h)| h).unwrap_or(origin).trim_end_matches('/');
		origin != "null" && (host == self.host || host == head(&self.parts.headers, "host"))
	}

	/// The account behind the session cookie.
	fn user(&self) -> Option<Value> {
		let token = self.cookie(SESSION)?;
		self.core.with(|inner| inner.cloud_session(&token))
	}

	fn signed_in(&self) -> ZResult<Value> {
		self.user().ok_or_else(|| ZError::no_key("Sign in first"))
	}

	/// The install behind the request's key, and the account it is an install of.
	fn install(&self) -> ZResult<(Value, Value)> {
		let gone = || ZError::no_key("This ZimmoOS is not signed in to the cloud, or was signed out of it");
		let token = head(&self.parts.headers, "authorization").strip_prefix("Bearer ").map(str::trim).ok_or_else(gone)?;
		self.core.with(|inner| {
			let install = inner.relay_account(token).filter(|a| a.opt_s("user").is_some()).ok_or_else(gone)?;
			let user = inner.cloud_user(install.s("user")).filter(|u| !u.b("disabled")).cloned().ok_or_else(gone)?;
			Ok((install, user))
		})
	}

	/// The browser's own mark, kept a year: a sign-in from one the account has not used is told
	/// to its address. Returns the mark, and the cookie to set when it is new.
	fn device(&self) -> (String, Option<(&'static str, String)>) {
		match self.cookie(DEVICE).filter(|d| d.len() == 32 && d.bytes().all(|b| b.is_ascii_hexdigit())) {
			Some(known) => (known, None),
			None => {
				let fresh = hex::encode(random_bytes(16));
				let cookie = self.set_cookie(DEVICE, &fresh, 12 * MONTH);
				(fresh, Some(cookie))
			}
		}
	}

	/// What the browser calls itself, cut short: for the notice of a new sign-in.
	fn browser(&self) -> String {
		let agent = head(&self.parts.headers, "user-agent");
		let family = ["Firefox", "Edg", "Chrome", "Safari"].iter().find(|f| agent.contains(**f)).map(|f| if *f == "Edg" { "Edge" } else { f }).unwrap_or("a browser");
		let system = [("Mac OS", "a Mac"), ("Windows", "Windows"), ("Android", "Android"), ("iPhone", "an iPhone"), ("iPad", "an iPad"), ("Linux", "Linux")].iter().find(|(mark, _)| agent.contains(mark)).map(|(_, name)| *name).unwrap_or("an unknown system");
		format!("{family} on {system}")
	}
}

fn answer(status: u16, body: Value) -> Response {
	send_with(status, body, &[])
}

fn refused(err: &ZError) -> Response {
	let status = match err.code.as_str() {
		"no_key" => 401,
		"no_capability" => 403,
		"not_found" => 404,
		"rate_limited" => 429,
		"too_large" => 413,
		"internal" => 500,
		_ if err.extra.contains_key("taken") => 409,
		_ => 400,
	};
	if status == 500 {
		eprintln!("[cloud] {}", err.message);
	}
	send_with(status, json!({ "error": err.to_value() }), &if status == 429 { vec![("retry-after", "900".to_string())] } else { vec![] })
}

fn too_many() -> ZError {
	ZError::new("rate_limited", "Too many tries. Wait a few minutes and try again")
}

/// Runs a slow hash off the Core's own lock, a few at a time: a flood waits its turn, and what
/// cannot be served soon is turned away rather than queued without end.
async fn slow<T: Send + 'static>(core: &Arc<Core>, work: impl FnOnce() -> T + Send + 'static) -> ZResult<T> {
	let room = core.with(|inner| inner.cloud.hashing.clone());
	let Ok(Ok(permit)) = tokio::time::timeout(std::time::Duration::from_secs(4), room.acquire_owned()).await else { return Err(ZError::new("rate_limited", "The cloud is busy. Try again in a moment")) };
	tokio::task::spawn_blocking(move || {
		let _held = permit;
		work()
	})
	.await
	.map_err(ZError::internal)
}

async fn json_of(body: Body) -> ZResult<Value> {
	let bytes = raw(body, 64_000).await?;
	if bytes.is_empty() {
		return Ok(json!({}));
	}
	serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_object).ok_or_else(|| ZError::invalid("That is not JSON"))
}

fn greet(user: &Value) -> String {
	format!("Hello {},", user.s("name"))
}

/// A new install of an account: a ZimmoOS, with a key of its own that is told once.
fn new_install(inner: &mut crate::core::Inner, user: &str, name: &str) -> Value {
	let (account, token) = (id("acct_", 6), format!("zci_{}", hex::encode(random_bytes(24))));
	let name = clip(name.trim(), 60);
	let name = if name.is_empty() { "ZimmoOS".to_string() } else { name };
	inner.relay.accounts.put(&mut inner.db, &account, json!({ "id": account, "name": name, "hash": sha256_hex(&token), "created": now(), "seen": now(), "user": user }));
	json!({ "account": account, "token": token, "name": name })
}

/// Every request under `/cloud`.
pub(crate) async fn route(core: &Arc<Core>, path: &str, parts: &Parts, host: &str, remote: SocketAddr, body: Body) -> Response {
	if !core.with(|inner| inner.relay_on()) {
		return answer(404, json!({ "error": { "code": "not_found", "message": "This ZimmoOS is not a Zimmo Cloud" } }));
	}
	let headers = &parts.headers;
	// behind a proxy on this machine (tailscale serve), the proxy says who asked and how
	let local = remote.ip().is_loopback();
	let forwarded = head(headers, "x-forwarded-for").split(',').next().map(str::trim).filter(|a| !a.is_empty() && local);
	let from = forwarded.map(str::to_string).unwrap_or_else(|| remote.ip().to_string());
	let secure = (local && head(headers, "x-forwarded-proto") == "https") || core.with(|inner| inner.cloud.config.url.as_deref().is_some_and(|u| u.starts_with("https://")));
	let ask = Ask { core, parts, host, from, secure };
	let Some(door) = path.strip_prefix("/cloud/api/") else { return pages(core, path, parts).await };
	if parts.method != Method::GET && !ask.own_origin() {
		return answer(403, json!({ "error": { "code": "no_key", "message": "Changes come only from the cloud's own pages" } }));
	}
	match doors(&ask, door, body).await {
		Ok(out) => out,
		Err(err) => refused(&err),
	}
}

async fn doors(ask: &Ask<'_>, door: &str, body: Body) -> ZResult<Response> {
	let core = ask.core;
	let method = ask.parts.method.as_str();
	let ip = format!("ip:{}", ask.from);
	match (method, door) {
		("GET", "info") => Ok(answer(200, core.with(|inner| {
			let c = &inner.cloud.config;
			json!({ "name": c.name, "signup": match c.signup { Signup::Open => "open", Signup::Invite => "invite", Signup::Closed => "closed" }, "mail": inner.cloud.mailer.real(), "version": env!("CARGO_PKG_VERSION") })
		}))),

		// ── making an account, signing in ───────────────────────────────────
		("POST", "auth/register") => {
			let b = json_of(body).await?;
			let email = b.s("email").trim().to_lowercase();
			if !email_ok(&email) || !auth_ok(b.s("auth")) {
				return Err(ZError::invalid("An email and a password are needed"));
			}
			let invite = core.with(|inner| -> ZResult<Option<String>> {
				let invite = inner.cloud_may_register(&email, b.opt_s("invite"))?;
				if !inner.cloud_allowed("signups", &ip) {
					return Err(too_many());
				}
				if inner.cloud_user_by_email(&email).is_some() {
					return Err(ZError::invalid("That email already has an account").with("taken", json!(true)));
				}
				Ok(invite)
			})?;
			let auth = b.s("auth").to_string();
			let hashed = slow(core, move || hash(&auth)).await??;
			let (device, device_cookie) = ask.device();
			let site = ask.site();
			let (user, token, install) = core.with(|inner| -> ZResult<_> {
				// the address is looked at again: nothing awaited between here and the account
				let user = inner.cloud_create(&email, b.s("name"), &hashed, invite.as_deref())?;
				let uid = user.s("id").to_string();
				inner.cloud_known_device(&uid, &device);
				let link = format!("{site}/cloud/verify?token={}", inner.cloud_mail_token("verify", &uid, &email, 3 * 24 * 60));
				inner.cloud.mailer.send(&email, &format!("Confirm your {} account", inner.cloud.config.name), &format!("{}\n\nOpen this link to confirm that this address is yours:\n\n{link}\n\nIt is good for three days. If you did not make this account, nothing more happens.", greet(&user)));
				// a ZimmoOS registering is given its own key and no browser session
				let install = b.opt_s("install").map(|name| new_install(inner, &uid, name));
				let token = install.is_none().then(|| inner.cloud_session_new(&uid, &device, &ask.from));
				Ok((inner.cloud_shown(&user), token, install))
			})?;
			let mut cookies = vec![];
			cookies.extend(token.map(|t| ask.set_cookie(SESSION, &t, MONTH)));
			cookies.extend(device_cookie);
			Ok(send_with(201, json!({ "user": user, "install": install }), &cookies))
		}
		("POST", "auth/login") => {
			let b = json_of(body).await?;
			let email = b.s("email").trim().to_lowercase();
			let by_email = format!("email:{email}");
			// counted before the password is looked at, and taken back when it was right: tries
			// sent together cannot all slip past the count
			let kept = core.with(|inner| -> ZResult<Option<(String, String)>> {
				if inner.cloud_over(&ip) || (!email.is_empty() && inner.cloud_over(&by_email)) {
					return Err(too_many());
				}
				inner.cloud_tried(&ip);
				if !email.is_empty() {
					inner.cloud_tried(&by_email);
				}
				Ok(inner.cloud_user_by_email(&email).filter(|u| !u.b("disabled")).map(|u| (u.s("id").to_string(), u.s("password").to_string())))
			})?;
			let auth = b.s("auth").to_string();
			// an unknown email costs the same hash, so how long the answer takes says nothing
			let against = kept.as_ref().map(|(_, hash)| hash.clone()).unwrap_or_else(|| NOBODY.clone());
			let given = auth.clone();
			let fits = auth_ok(&auth) && slow(core, move || matches(&given, &against)).await?;
			let Some((uid, kept_hash)) = kept.filter(|_| fits) else { return Err(ZError::no_key("That email and password do not match")) };
			// a hash kept at an older cost is made again at today's, now that the value is in hand
			let again = if cost_of(&kept_hash) < COST { slow(core, move || hash(&auth)).await?.ok() } else { None };
			let (device, device_cookie) = ask.device();
			let old = ask.cookie(SESSION);
			let (browser, from) = (ask.browser(), ask.from.clone());
			let (user, token, install) = core.with(|inner| {
				inner.cloud_undo(&ip);
				inner.cloud_clear(&by_email);
				if let (Some(again), Some(record)) = (again, inner.cloud.users.get_mut(&uid)) {
					record["password"] = json!(again);
					inner.cloud.users.save(&mut inner.db, &uid);
				}
				let user = inner.cloud_user(&uid).cloned().unwrap_or(Value::Null);
				let install = b.opt_s("install").map(|name| new_install(inner, &uid, name));
				if install.is_none() && !inner.cloud_known_device(&uid, &device) {
					inner.cloud.mailer.send(user.s("email"), &format!("New sign-in to your {} account", inner.cloud.config.name), &format!("{}\n\nYour account was just signed in to from {browser}, at the address {from}.\n\nIf this was you, there is nothing to do. If it was not, change your password now: every browser and every ZimmoOS signed in to the account is then signed out.", greet(&user)));
				}
				// the session is a new one: whatever token this browser held before is ended
				if let Some(old) = old {
					inner.cloud_session_end(&old);
				}
				let token = install.is_none().then(|| inner.cloud_session_new(&uid, &device, &from));
				(inner.cloud_shown(&user), token, install)
			});
			let mut cookies = vec![];
			cookies.extend(token.map(|t| ask.set_cookie(SESSION, &t, MONTH)));
			cookies.extend(device_cookie);
			Ok(send_with(200, json!({ "user": user, "install": install }), &cookies))
		}
		("POST", "auth/logout") => {
			if let Some(token) = ask.cookie(SESSION) {
				core.with(|inner| inner.cloud_session_end(&token));
			}
			Ok(send_with(200, json!({}), &[ask.set_cookie(SESSION, "", 0)]))
		}
		("POST", "auth/logout-everywhere") => {
			let user = ask.signed_in()?;
			core.with(|inner| inner.cloud_end_access(user.s("id"), None));
			eprintln!("[cloud] account.signed_out_everywhere user={}", user.s("id"));
			Ok(send_with(200, json!({}), &[ask.set_cookie(SESSION, "", 0)]))
		}

		// ── the links in mails ──────────────────────────────────────────────
		("POST", "auth/verify") => {
			let b = json_of(body).await?;
			let shown = core.with(|inner| -> ZResult<Value> {
				let gone = || ZError::invalid("This link has run out or is not for this account. Ask for a new one from your account page");
				let (kind, uid, mark) = inner.cloud_read_token(b.s("token")).ok_or_else(gone)?;
				let user = inner.cloud_user(&uid).cloned().ok_or_else(gone)?;
				match kind.as_str() {
					"verify" if user.s("email") == mark => {
						if let Some(record) = inner.cloud.users.get_mut(&uid) {
							record["verified"] = json!(true);
						}
						// what was shared with the address while it had no confirmed account is the account's now
						inner.home_invited(&mark, &uid);
					}
					// a new address, confirmed from its own mailbox: it takes the old one's place,
					// with the password made for it when the change was asked
					"email" if user["pendingEmail"].s("email") == mark => {
						if inner.cloud_user_by_email(&mark).is_some() {
							return Err(ZError::invalid("That email has an account of its own by now").with("taken", json!(true)));
						}
						let password = user["pendingEmail"].s("password").to_string();
						inner.cloud_end_access(&uid, None);
						if let Some(record) = inner.cloud.users.get_mut(&uid) {
							record["email"] = json!(mark);
							record["password"] = json!(password);
							record["verified"] = json!(true);
							if let Some(o) = record.as_object_mut() {
								o.shift_remove("pendingEmail");
							}
						}
						eprintln!("[cloud] account.email_changed user={uid}");
					}
					_ => return Err(gone()),
				}
				inner.cloud.users.save(&mut inner.db, &uid);
				Ok(inner.cloud_shown(inner.cloud_user(&uid).unwrap_or(&Value::Null)))
			})?;
			Ok(answer(200, json!({ "user": shown })))
		}
		("POST", "auth/verify/resend") => {
			let user = ask.signed_in()?;
			if user.b("verified") {
				return Ok(answer(200, json!({})));
			}
			let site = ask.site();
			core.with(|inner| -> ZResult<()> {
				if !inner.cloud_allowed("mails", &format!("email:{}", user.s("email"))) {
					return Err(too_many());
				}
				let link = format!("{site}/cloud/verify?token={}", inner.cloud_mail_token("verify", user.s("id"), user.s("email"), 3 * 24 * 60));
				inner.cloud.mailer.send(user.s("email"), &format!("Confirm your {} account", inner.cloud.config.name), &format!("{}\n\nOpen this link to confirm that this address is yours:\n\n{link}\n\nIt is good for three days.", greet(&user)));
				Ok(())
			})?;
			Ok(answer(200, json!({})))
		}
		// A reset link to an address that has an account; the same answer to one that has not.
		("POST", "auth/forgot") => {
			let b = json_of(body).await?;
			let email = b.s("email").trim().to_lowercase();
			let site = ask.site();
			core.with(|inner| -> ZResult<()> {
				if !inner.cloud_allowed("mails", &format!("email:{email}")) {
					return Err(too_many());
				}
				if let Some(user) = inner.cloud_user_by_email(&email).cloned() {
					let mark = inner.cloud_reset_mark(user.s("id")).unwrap_or_default();
					let link = format!("{site}/cloud/reset?token={}", inner.cloud_mail_token("reset", user.s("id"), &mark, 60));
					inner.cloud.mailer.send(&email, &format!("Reset your {} password", inner.cloud.config.name), &format!("{}\n\nSomeone, we hope you, asked to reset the password of your account. Open this link to choose a new one:\n\n{link}\n\nIt is good for an hour and for one use. If it was not you, nothing has changed and you need do nothing.", greet(&user)));
				}
				Ok(())
			})?;
			Ok(answer(200, json!({})))
		}
		// Whose reset a link is: the page needs the address to make the new password's value.
		("GET", "auth/reset") => {
			let token = query(&ask.parts.uri, "token").unwrap_or_default();
			let email = core.with(|inner| {
				let (kind, uid, mark) = inner.cloud_read_token(&token)?;
				(kind == "reset" && inner.cloud_reset_mark(&uid).as_deref() == Some(mark.as_str())).then(|| inner.cloud_user(&uid).map(|u| u.s("email").to_string())).flatten()
			});
			match email {
				Some(email) => Ok(answer(200, json!({ "email": email }))),
				None => Err(ZError::invalid("This reset link has run out or was used already. Ask for a new one")),
			}
		}
		("POST", "auth/reset") => {
			let b = json_of(body).await?;
			let gone = || ZError::invalid("This reset link has run out or was used already. Ask for a new one");
			let uid = core.with(|inner| {
				let (kind, uid, mark) = inner.cloud_read_token(b.s("token"))?;
				(kind == "reset" && inner.cloud_reset_mark(&uid).as_deref() == Some(mark.as_str())).then_some(uid)
			});
			let uid = uid.ok_or_else(gone)?;
			if !auth_ok(b.s("auth")) {
				return Err(ZError::invalid("A new password is needed"));
			}
			let auth = b.s("auth").to_string();
			let hashed = slow(core, move || hash(&auth)).await??;
			let (device, device_cookie) = ask.device();
			let (user, token) = core.with(|inner| -> ZResult<_> {
				// looked at again: of two uses of one link sent together, one finds the password changed
				let (_, _, mark) = inner.cloud_read_token(b.s("token")).ok_or_else(gone)?;
				if inner.cloud_reset_mark(&uid).as_deref() != Some(mark.as_str()) {
					return Err(gone());
				}
				// whoever had the account signed in loses it, on every browser and every ZimmoOS
				inner.cloud_end_access(&uid, None);
				if let Some(record) = inner.cloud.users.get_mut(&uid) {
					record["password"] = json!(hashed);
					// the link came to the address: it is theirs
					record["verified"] = json!(true);
				}
				inner.cloud.users.save(&mut inner.db, &uid);
				inner.cloud_clear(&format!("email:{}", inner.cloud_user(&uid).map(|u| u.s("email").to_string()).unwrap_or_default()));
				inner.cloud_known_device(&uid, &device);
				eprintln!("[cloud] account.password_reset user={uid}");
				let token = inner.cloud_session_new(&uid, &device, &ask.from);
				Ok((inner.cloud_shown(inner.cloud_user(&uid).unwrap_or(&Value::Null)), token))
			})?;
			let mut cookies = vec![ask.set_cookie(SESSION, &token, MONTH)];
			cookies.extend(device_cookie);
			Ok(send_with(200, json!({ "user": user }), &cookies))
		}

		// ── the account, by whoever is signed in to it ──────────────────────
		// How a page asks whether anyone is signed in: nobody is an answer, not a refusal.
		("GET", "me") => Ok(answer(200, json!({ "user": ask.user().map(|u| core.with(|inner| inner.cloud_shown(&u))) }))),
		("PATCH", "me") => {
			let user = ask.signed_in()?;
			let b = json_of(body).await?;
			let uid = user.s("id").to_string();
			let shown = core.with(|inner| -> ZResult<Value> {
				if let Some(name) = b.opt_s("name") {
					let name = name.trim();
					if name.is_empty() || name.chars().count() > 60 || name.chars().any(char::is_control) {
						return Err(ZError::invalid("A name is 1 to 60 characters"));
					}
					inner.cloud.users.get_mut(&uid).expect("signed in")["name"] = json!(name);
				}
				if let Some(handle) = b.opt_s("handle") {
					let handle = handle.trim().to_lowercase();
					if !handle_ok(&handle) {
						return Err(ZError::invalid("A handle is 3 to 30 lower-case letters, digits and hyphens, and not a word the cloud keeps for itself"));
					}
					if inner.cloud_user_by_handle(&handle).is_some_and(|other| other.s("id") != uid) {
						return Err(ZError::invalid("Someone else has that handle").with("taken", json!(true)));
					}
					inner.cloud.users.get_mut(&uid).expect("signed in")["handle"] = json!(handle);
				}
				inner.cloud.users.save(&mut inner.db, &uid);
				Ok(inner.cloud_shown(inner.cloud_user(&uid).unwrap_or(&Value::Null)))
			})?;
			Ok(answer(200, json!({ "user": shown })))
		}
		("POST", "me/password") => {
			let user = ask.signed_in()?;
			let b = json_of(body).await?;
			check_password(ask, &user, b.s("current")).await?;
			if !auth_ok(b.s("next")) {
				return Err(ZError::invalid("A new password is needed"));
			}
			let next = b.s("next").to_string();
			let hashed = slow(core, move || hash(&next)).await??;
			let (uid, session) = (user.s("id").to_string(), ask.cookie(SESSION));
			core.with(|inner| {
				// every other browser and every ZimmoOS signs in again, with the new password
				inner.cloud_end_access(&uid, session.as_deref());
				if let Some(record) = inner.cloud.users.get_mut(&uid) {
					record["password"] = json!(hashed);
				}
				inner.cloud.users.save(&mut inner.db, &uid);
			});
			eprintln!("[cloud] account.password_changed user={uid}");
			Ok(answer(200, json!({})))
		}
		// A new address: asked with the password, and with the value the password makes under the
		// new address. It takes effect when the link sent to the new address is opened.
		("POST", "me/email") => {
			let user = ask.signed_in()?;
			let b = json_of(body).await?;
			check_password(ask, &user, b.s("auth")).await?;
			let email = b.s("email").trim().to_lowercase();
			if !email_ok(&email) || !auth_ok(b.s("next")) {
				return Err(ZError::invalid("The new email, and the password again, are needed"));
			}
			let next = b.s("next").to_string();
			let hashed = slow(core, move || hash(&next)).await??;
			let (uid, site) = (user.s("id").to_string(), ask.site());
			core.with(|inner| -> ZResult<()> {
				if inner.cloud_user_by_email(&email).is_some() {
					return Err(ZError::invalid("That email already has an account").with("taken", json!(true)));
				}
				if !inner.cloud_allowed("mails", &format!("email:{email}")) {
					return Err(too_many());
				}
				if let Some(record) = inner.cloud.users.get_mut(&uid) {
					record["pendingEmail"] = json!({ "email": email, "password": hashed, "asked": now() });
				}
				inner.cloud.users.save(&mut inner.db, &uid);
				let link = format!("{site}/cloud/verify?token={}", inner.cloud_mail_token("email", &uid, &email, 60));
				inner.cloud.mailer.send(&email, &format!("Confirm your new address for {}", inner.cloud.config.name), &format!("{}\n\nOpen this link to make this the address of your account:\n\n{link}\n\nIt is good for an hour. Until then the account keeps its old address. Afterwards every browser and every ZimmoOS signs in again.", greet(&user)));
				Ok(())
			})?;
			Ok(answer(200, json!({ "pendingEmail": email })))
		}
		("DELETE", "me") => {
			let user = ask.signed_in()?;
			let b = json_of(body).await?;
			check_password(ask, &user, b.s("auth")).await?;
			core.with(|inner| inner.cloud_delete(user.s("id")));
			Ok(send_with(200, json!({}), &[ask.set_cookie(SESSION, "", 0)]))
		}
		("GET", "me/export") => {
			let user = ask.signed_in()?;
			let out = core.with(|inner| json!({ "exported": now(), "cloud": inner.cloud.config.name, "account": inner.cloud_shown(&user), "installs": inner.cloud_installs(user.s("id")) }));
			Ok(send_with(200, out, &[("content-disposition", "attachment; filename=\"zimmo-cloud-account.json\"".to_string())]))
		}

		// ── the account's files, in a browser (guest.rs) ────────────────────
		("GET", "files") => {
			let user = ask.signed_in()?;
			Ok(answer(200, core.with(|inner| inner.home_files(user.s("id")))))
		}
		// One file opened: a window on it here, and the secret its page speaks with. The page is
		// over when this sign-in is.
		("POST", "files/open") => {
			let user = ask.signed_in()?;
			let b = json_of(body).await?;
			let signed = sha256_hex(ask.cookie(SESSION).unwrap_or_default());
			Ok(answer(200, core.with(|inner| inner.guest_open_home(&user, &signed, b.s("id")))?))
		}
		// A file as it is on the cloud's disk, to keep. Always as something to save, never as a
		// page: a file is the person's own words, and is not run at the cloud's address.
		("GET", "files/raw") => {
			let user = ask.signed_in()?;
			let (file, _, path) = core.with(|inner| inner.home_place(user.s("id"), &query(&ask.parts.uri, "id").unwrap_or_default()))?;
			let host = core.with(|inner| inner.store.host(&path))?;
			let name: String = file.s("path").rsplit('/').next().unwrap_or("file").chars().filter(|c| !c.is_control() && !matches!(c, '"' | '\\' | '/')).collect();
			let headers = [
				("content-disposition", format!("attachment; filename*=UTF-8''{}", crate::packages::encode(&name))),
				("x-content-type-options", "nosniff".to_string()),
				("content-security-policy", "sandbox; default-src 'none'".to_string()),
				("cache-control", "no-store".to_string()),
			];
			Ok(crate::http::page_out(&host, false, &ask.parts.headers, &headers).await)
		}

		// ── the ZimmoOS installs of the account ─────────────────────────────
		("GET", "installs") => {
			let user = ask.signed_in()?;
			Ok(answer(200, json!({ "installs": core.with(|inner| inner.cloud_installs(user.s("id"))) })))
		}
		(_, door) if door.starts_with("installs/") => {
			let user = ask.signed_in()?;
			let install = &door["installs/".len()..];
			let b = if method == "PATCH" { json_of(body).await? } else { json!({}) };
			core.with(|inner| -> ZResult<()> {
				// one answer for "no such install" and "not yours"
				if inner.relay.accounts.get(install).is_none_or(|a| a.s("user") != user.s("id")) {
					return Err(ZError::not_found("No such install"));
				}
				match method {
					"PATCH" => {
						let name = b.s("name").trim();
						if name.is_empty() || name.chars().count() > 60 {
							return Err(ZError::invalid("A name is 1 to 60 characters"));
						}
						inner.relay.accounts.get_mut(install).expect("found above")["name"] = json!(name);
						inner.relay.accounts.save(&mut inner.db, install);
					}
					// its key is good for nothing from now
					"DELETE" => {
						inner.relay.accounts.remove(&inner.db, install);
					}
					_ => return Err(ZError::not_found("The cloud has no such door")),
				}
				Ok(())
			})?;
			Ok(answer(200, json!({ "installs": core.with(|inner| inner.cloud_installs(user.s("id"))) })))
		}

		// ── a ZimmoOS, by its own key ───────────────────────────────────────
		// Who it is an install of: how a ZimmoOS learns that its key is still good.
		("GET", "install") => {
			let (install, user) = ask.install()?;
			Ok(answer(200, json!({ "user": core.with(|inner| inner.cloud_shown(&user)), "install": { "account": install["id"], "name": install["name"] } })))
		}
		("PATCH", "install") => {
			let (install, _) = ask.install()?;
			let b = json_of(body).await?;
			let name = b.s("name").trim().to_string();
			if name.is_empty() || name.chars().count() > 60 {
				return Err(ZError::invalid("A name is 1 to 60 characters"));
			}
			core.with(|inner| {
				if let Some(record) = inner.relay.accounts.get_mut(install.s("id")) {
					record["name"] = json!(name);
				}
				inner.relay.accounts.save(&mut inner.db, install.s("id"));
			});
			Ok(answer(200, json!({ "install": { "account": install["id"], "name": name } })))
		}
		// This ZimmoOS signs out: its key ends here.
		("DELETE", "install") => {
			let (install, _) = ask.install()?;
			core.with(|inner| inner.relay.accounts.remove(&inner.db, install.s("id")));
			Ok(answer(200, json!({})))
		}
		// A new password, set from a ZimmoOS (its own password is the account's): the current one is
		// proved again, and every browser and every other ZimmoOS signs in again.
		("POST", "install/password") => {
			let (install, user) = ask.install()?;
			let b = json_of(body).await?;
			check_password(ask, &user, b.s("current")).await?;
			if !auth_ok(b.s("next")) {
				return Err(ZError::invalid("A new password is needed"));
			}
			let next = b.s("next").to_string();
			let hashed = slow(core, move || hash(&next)).await??;
			let uid = user.s("id").to_string();
			core.with(|inner| {
				inner.cloud_end_access_but(&uid, None, Some(install.s("id")));
				if let Some(record) = inner.cloud.users.get_mut(&uid) {
					record["password"] = json!(hashed);
				}
				inner.cloud.users.save(&mut inner.db, &uid);
			});
			eprintln!("[cloud] account.password_changed user={uid} from=install");
			Ok(answer(200, json!({})))
		}
		(_, door) if door.starts_with("home/") => home(ask, &door["home/".len()..], body).await,
		_ => Err(ZError::not_found("The cloud has no such door")),
	}
}

/// An account's home (cloud/home.rs), for its ZimmoOS installs: each by its own key.
async fn home(ask: &Ask<'_>, door: &str, body: Body) -> ZResult<Response> {
	let core = ask.core;
	let (install, user) = ask.install()?;
	let (uid, iid) = (user.s("id").to_string(), install.s("id").to_string());
	let uri = &ask.parts.uri;
	// an install that pushes without pause is asked to wait: 600 changes a minute is far above use
	// (bytes are counted apart: an app's version is many small files, each sent once)
	let (paced, most) = if door == "blob" { (format!("{iid}:bytes"), 6000) } else { (iid.clone(), 600) };
	if ask.parts.method != Method::GET && !core.with(|inner| inner.cloud_paced(&paced, most)) {
		return Err(ZError::new("rate_limited", "This ZimmoOS is sending changes faster than the cloud takes them. It tries again in a moment"));
	}
	match (ask.parts.method.as_str(), door) {
		// Everything after a number, in order. With `wait`, the answer holds until there is something.
		("GET", "changes") => {
			let since = query(uri, "since").and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
			let wait = query(uri, "wait").and_then(|s| s.parse::<u64>().ok()).unwrap_or(0).min(50);
			let first = core.with(|inner| inner.home_changes(&uid, since));
			if wait == 0 || !first.list("entries").is_empty() || first.i("seq") < since {
				return Ok(answer(200, first));
			}
			let news = core
				.wait_for(wait * 1000, |inner| {
					// an install signed out while it waits is told so, not left waiting
					if inner.relay.accounts.get(&iid).is_none() {
						return Some(Err(ZError::no_key("This ZimmoOS was signed out of the cloud")));
					}
					let now = inner.home_changes(&uid, since);
					(!now.list("entries").is_empty()).then_some(Ok(now))
				})
				.await;
			Ok(answer(200, news.unwrap_or(Ok(first))?))
		}
		("GET", "doc") => {
			let have = query(uri, "have").filter(|h| !h.is_empty()).map(|h| crate::shares::unb64(&h)).transpose()?;
			Ok(answer(200, core.with(|inner| inner.home_doc(&uid, &query(uri, "id").unwrap_or_default(), have.as_deref()))?))
		}
		("POST", "push") => {
			let b: Value = serde_json::from_slice(&raw(body, 64_000_000).await?).map_err(|_| ZError::invalid("That is not JSON"))?;
			Ok(answer(200, core.with(|inner| inner.home_push(&user, &iid, &b))?))
		}
		("POST", "move") => {
			let b = json_of(body).await?;
			Ok(answer(200, core.with(|inner| inner.home_move(&user, &iid, b.s("id"), b.s("path")))?))
		}
		("POST", "delete") => {
			let b = json_of(body).await?;
			Ok(answer(200, core.with(|inner| inner.home_delete(&user, &iid, b.s("id")))?))
		}
		("GET", "usage") => Ok(answer(200, core.with(|inner| inner.home_usage(&uid)))),
		// A file of the account's shared with another account, by email or handle; or taken back.
		("POST", "share") => {
			let b = json_of(body).await?;
			Ok(answer(200, core.with(|inner| inner.home_share(&user, b.s("id"), b.s("who"), b.opt_s("role")))?))
		}
		// A version of one of the account's apps (cloud/apps.rs), and an app deleted.
		("POST", "app") => {
			let b: Value = serde_json::from_slice(&raw(body, 4_000_000).await?).map_err(|_| ZError::invalid("That is not JSON"))?;
			Ok(answer(200, core.with(|inner| inner.home_app_put(&user, &iid, &b))?))
		}
		("POST", "app-delete") => {
			let b = json_of(body).await?;
			Ok(answer(200, core.with(|inner| inner.home_app_delete(&user, &iid, b.s("id")))?))
		}
		// An account leaves a file that was shared with it.
		("POST", "leave") => {
			let b = json_of(body).await?;
			core.with(|inner| inner.home_leave(&uid, b.s("id")))?;
			Ok(answer(200, json!({})))
		}
		// The bytes a file names, by their fingerprint: taken from anyone with an account (they are
		// kept under the name their content gives them), handed only to the account whose file names them.
		(method, "blob") => {
			let hash = query(uri, "hash").unwrap_or_default();
			if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
				return Err(ZError::invalid("Bytes are named by their fingerprint"));
			}
			if method == "POST" {
				let bytes = raw(body, 200_000_000).await?;
				if sha256_hex(&bytes) != hash {
					return Err(ZError::invalid("Those are not the bytes of that name"));
				}
				core.with(|inner| -> ZResult<()> {
					let usage = inner.home_usage(&uid);
					if usage.i("bytes") + bytes.len() as i64 > usage.i("quota") {
						return Err(ZError::new("too_large", "Your Zimmo Cloud is full"));
					}
					inner.store.keep_blob(&bytes).map(|_| ())
				})?;
				return Ok(answer(200, json!({ "blob": hash, "size": bytes.len() })));
			}
			if query(uri, "have").is_some() {
				return Ok(answer(200, json!({ "have": core.with(|inner| inner.store.blob_file(&hash).is_ok()) })));
			}
			let file = core.with(|inner| if inner.home_names_blob(&uid, &hash) { inner.store.blob_file(&hash) } else { Err(ZError::not_found("No file of yours names those bytes")) })?;
			Ok(crate::http::page_out(&file, false, &ask.parts.headers, &[]).await)
		}
		_ => Err(ZError::not_found("The cloud has no such door")),
	}
}

/// The password again, for what must not be done by whoever finds a browser signed in: counted
/// like a sign-in, per account.
async fn check_password(ask: &Ask<'_>, user: &Value, auth: &str) -> ZResult<()> {
	let key = format!("password:{}", user.s("id"));
	ask.core.with(|inner| {
		if inner.cloud_over(&key) {
			return Err(too_many());
		}
		inner.cloud_tried(&key);
		Ok(())
	})?;
	let (given, kept) = (auth.to_string(), user.s("password").to_string());
	if !auth_ok(auth) || !slow(ask.core, move || matches(&given, &kept)).await? {
		return Err(ZError::no_capability("That password is not right"));
	}
	ask.core.with(|inner| inner.cloud_clear(&key));
	Ok(())
}

/// The cloud's own pages: one small app, the same page for every address under `/cloud/` that
/// is not one of its files. Never framed by another site, and loading nothing from elsewhere.
async fn pages(core: &Arc<Core>, path: &str, parts: &Parts) -> Response {
	let rel = path.strip_prefix("/cloud").unwrap_or("").trim_start_matches('/');
	if rel.split(['/', '\\']).any(|part| part == ".." || part == ".") {
		return answer(404, json!({ "error": { "code": "not_found", "message": "Nothing here" } }));
	}
	let dir = core.install.join("cloud");
	let asset = rel.starts_with("assets/");
	let file = if asset { dir.join(rel) } else { dir.join("index.html") };
	let headers = [
		("content-security-policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'".to_string()),
		("x-frame-options", "DENY".to_string()),
		("referrer-policy", "no-referrer".to_string()),
	];
	crate::http::page_out(&file, asset, &parts.headers, &headers).await
}
