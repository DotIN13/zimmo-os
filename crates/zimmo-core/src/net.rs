//! The egress proxy: the only way out of a frame or a backend (spec §3.4).
//!
//! A frame's content-security policy lets it reach nothing but its own address, and under that
//! address, @net/<url> is this proxy. A backend's sandbox lets it reach nothing but the Core's door
//! for backends (`net/door.rs`), where the same proxy answers. So "what leaves" is something the
//! Core sees and logs itself, not the page's word for it. For every request the proxy checks, in
//! order:
//!
//!   1. the window's network switch (anyone can switch a window's network off)
//!   2. the app's own capability, net:<host>, from its manifest cut to its author's
//!   3. that the address is a public one: never this machine or the local network, and never this
//!      Core's own doors (`net/address.rs`; every address a name resolves to, again when connecting)
//!   4. first contact: code an agent wrote, or that arrived with a share, reaching a destination
//!      for the first time is held while the person is asked (Allow / Always for this app / Block)
//!
//!   5. a key of the person's, when the request asks for one by name (the header `x-zimmo-secret`):
//!      the app must hold `secret:<name>`, the host must be one the key is tied to, and the Core
//!      writes the key in itself (`vault.rs`). The page never has it, and a hop to another host
//!      does not carry it
//!
//! and then writes the request to the network log, whatever the answer was. A redirect is a new
//! destination: each hop goes through all four again. What passes is cut down on the way: only a
//! few headers go out and come back (no cookies either way), and a body is at most 20 MB.

use crate::can::holds;
use crate::core::{Core, Inner};
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::util::{clip, day_of, now, Rec};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::sync::Arc;
use std::time::Duration;

pub mod address;
pub mod door;
pub mod socket;

use address::{Guard, Policy};

const MAX_BODY: usize = 20_000_000;
/// The headers a request may carry out, and the ones an answer may carry back. Nothing else passes:
/// no cookies, no word of where the request came from.
// (and the version headers of the services the key store knows, which refuse a request without one)
const OUT: [&str; 9] = ["accept", "accept-language", "content-type", "authorization", "range", "if-none-match", "if-modified-since", "anthropic-version", "cartesia-version"];
const BACK: [&str; 6] = ["content-type", "cache-control", "etag", "last-modified", "content-range", "accept-ranges"];

pub struct Net {
	/// What the person decided, per subject (an app's id, or "file:<id>" for a web page file):
	/// `{ allow: [hosts], block: [hosts], all }`.
	subjects: Table,
	/// window id → its last requests.
	recent: HashMap<String, VecDeque<Value>>,
	/// "subject host" → the ask that is waiting.
	asking: HashMap<String, String>,
	pub policy: Arc<Policy>,
	/// How long a request is held for the person's answer at first contact (ZIMMO_NET_HOLD_MS).
	pub hold_ms: u64,
	client: Option<reqwest::Client>,
	door: door::Door,
}

impl Net {
	pub fn load(db: &Db) -> ZResult<Net> {
		// ZIMMO_NET_ALLOW_PRIVATE: the suites' "web" is a server on this machine
		let allow_private = std::env::var("ZIMMO_NET_ALLOW_PRIVATE").is_ok_and(|v| !v.is_empty());
		Ok(Net {
			subjects: Table::load(db, "net")?,
			recent: HashMap::new(),
			asking: HashMap::new(),
			policy: Arc::new(Policy { allow_private, ..Default::default() }),
			hold_ms: std::env::var("ZIMMO_NET_HOLD_MS").ok().and_then(|v| v.parse().ok()).filter(|ms| *ms > 0).unwrap_or(45_000),
			client: None,
			door: door::Door::default(),
		})
	}
}

/// What the network answered, as it is handed back to the frame.
#[derive(Debug)]
pub struct Fetched {
	pub status: u16,
	pub headers: Vec<(String, String)>,
	pub body: Vec<u8>,
	/// An answer that is a stream of events (`text/event-stream`, as a model writes its reply) to a
	/// window: not read here, but passed on piece by piece as it comes (`body` is then empty).
	pub stream: Option<reqwest::Response>,
}

/// The pieces of a streamed answer as they come, up to the same 20 MB as a whole one.
pub fn pieces(response: reqwest::Response) -> impl futures::Stream<Item = Result<Vec<u8>, std::io::Error>> + Send {
	futures::stream::unfold(Some((response, 0usize)), |state| async move {
		let (mut response, sent) = state?;
		match response.chunk().await {
			Ok(Some(chunk)) if sent + chunk.len() <= MAX_BODY => {
				let n = sent + chunk.len();
				Some((Ok(chunk.to_vec()), Some((response, n))))
			}
			Ok(Some(_)) => Some((Err(std::io::Error::other("That answer is larger than 20 MB")), None)),
			Ok(None) => None,
			Err(e) => Some((Err(std::io::Error::other(e.without_url())), None)),
		}
	})
}

/// Who a request is carried out for: a window's frame, or an app's backend.
#[derive(Debug, Clone)]
pub struct Caller {
	/// The window's id; None for a backend.
	pub window: Option<String>,
	/// What its requests are listed under: the window's id, or "backend:<app id>".
	pub log: String,
	pub app: String,
	pub file: Option<String>,
	pub task: Option<String>,
	pub network: bool,
}

impl Caller {
	pub fn window(w: &Value) -> Caller {
		Caller { window: Some(w.s("id").to_string()), log: w.s("id").to_string(), app: w.s("app").to_string(), file: w.opt_s("file").map(str::to_string), task: w.opt_s("task").map(str::to_string), network: w.b("network") }
	}

	pub fn backend(app: &str, task: Option<&str>) -> Caller {
		Caller { window: None, log: format!("backend:{app}"), app: app.to_string(), file: None, task: task.map(str::to_string), network: true }
	}
}

/// Whose code a caller runs: the app's, or for a web page the file's own content.
struct Subject {
	key: String,
	actor: String,
	name: String,
	asks: bool,
	every: &'static str,
	app_name: String,
	capabilities: Vec<String>,
}

/// The key a request asks to be sent with: the name in its `x-zimmo-secret` header.
pub fn wanted_key(headers: &[(String, String)]) -> Option<String> {
	headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("x-zimmo-secret")).map(|(_, v)| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn pick(headers: &[(String, String)], names: &[&str]) -> Vec<(String, String)> {
	headers.iter().filter(|(k, _)| names.contains(&k.to_lowercase().as_str())).cloned().collect()
}

impl Inner {
	/// A window's requests, newest last: what `window_get include: ["network"]` shows.
	pub fn net_log(&self, window: &str) -> Vec<Value> {
		self.net.recent.get(window).map(|list| list.iter().cloned().collect()).unwrap_or_default()
	}

	fn net_write(&mut self, caller: &Caller, entry: &Value, outcome: Value) {
		let at = now();
		let mut line = json!({ "at": at, "window": caller.window, "app": caller.app, "file": caller.file });
		for (k, v) in entry.as_object().into_iter().flatten().chain(outcome.as_object().into_iter().flatten()) {
			line[k] = v.clone();
		}
		let list = self.net.recent.entry(caller.log.clone()).or_default();
		list.push_back(line.clone());
		if list.len() > 200 {
			list.pop_front();
		}
		let dir = self.store.inner.join("net");
		let written = std::fs::create_dir_all(&dir).and_then(|_| std::fs::OpenOptions::new().create(true).append(true).open(dir.join(format!("{}.jsonl", day_of(at))))).and_then(|mut file| writeln!(file, "{line}"));
		if let Err(e) = written {
			eprintln!("[net] the network log could not be written: {e}");
		}
	}

	fn net_subject(&mut self, caller: &Caller) -> ZResult<Subject> {
		let app = self.apps.need(&caller.app)?;
		let actor = format!("app:{}", app.id);
		let is_agent = |inner: &Inner, id: Option<&str>| id.is_some_and(|id| !id.is_empty() && inner.sessions.agents.get(id).is_some());
		if let (Some("file"), Some(file)) = (app.manifest.opt_s("content"), &caller.file) {
			let id = self.open(file, None)?;
			let asks = self.db.entries(&id, 0)?.iter().any(|e| is_agent(self, Some(&e.actor)));
			return Ok(Subject { key: format!("file:{id}"), actor, name: file.rsplit('/').next().unwrap_or(file).to_string(), asks, every: "this page", app_name: app.name.clone(), capabilities: app.capabilities.clone() });
		}
		let shared = app.folder.contains("/Apps/Shared/");
		let asks = !app.built_in && (is_agent(self, app.author.as_deref()) || is_agent(self, app.manifest.opt_s("fetchedBy")) || shared || app.asks);
		Ok(Subject { key: app.id.clone(), actor, name: app.name.clone(), asks, every: "this app", app_name: app.name.clone(), capabilities: app.capabilities.clone() })
	}

	/// First contact, the part inside the lock: what is already decided, or the ask to wait for.
	/// `Ok(Ok(how))` is a decision; `Ok(Err(id))` the notification that is waiting.
	fn net_first_contact(&mut self, caller: &Caller, subject: &Subject, host: &str) -> ZResult<Result<&'static str, String>> {
		let known = self.net.subjects.get(&subject.key).cloned().unwrap_or(json!({ "allow": [], "block": [], "all": false }));
		if known.strings("block").iter().any(|h| h == host) {
			return Err(ZError::no_capability(format!("The person blocked {host} for {}", subject.name)));
		}
		if !subject.asks || known.b("all") || known.strings("allow").iter().any(|h| h == host) {
			return Ok(Ok("allowed"));
		}
		// a standing grant covers it too (spec §9.3)
		if self.notices_grants().iter().any(|g| g.s("actor") == subject.actor && holds(&[g.s("allow")], &format!("net:{host}"))) {
			return Ok(Ok("granted"));
		}
		let key = format!("{} {host}", subject.key);
		if let Some(ask) = self.net.asking.get(&key) {
			return Ok(Err(ask.clone()));
		}
		let from = self.core_actor();
		let mut spec = json!({
			"kind": "first-contact",
			"title": format!("Wants to reach {host} for the first time."),
			"about": subject.actor,
			"task": caller.task,
			"actions": [{ "id": "yes", "label": "Allow", "style": "primary" }, { "id": "app", "label": format!("Always for {}", subject.every) }, { "id": "no", "label": "Block" }],
			"data": { "host": host, "window": caller.window, "subject": subject.name },
		});
		if let Some(window) = &caller.window {
			spec["link"] = json!({ "window": window });
		}
		let ask = self.notices_send(&from, &spec)?.s("id").to_string();
		self.net.asking.insert(key.clone(), ask.clone());
		// the answer is kept whenever it comes, even after this request gave up waiting
		let (subject_key, host) = (subject.key.clone(), host.to_string());
		self.notices_after(
			&ask,
			Box::new(move |inner, action| {
				inner.net.asking.remove(&key);
				let mut known = inner.net.subjects.get(&subject_key).cloned().unwrap_or(json!({ "allow": [], "block": [], "all": false }));
				let add = |known: &mut Value, list: &str| {
					if let Some(hosts) = known[list].as_array_mut() {
						hosts.push(json!(host));
					}
				};
				match action {
					"yes" => add(&mut known, "allow"),
					"app" => known["all"] = json!(true),
					"no" => add(&mut known, "block"),
					_ => {}
				}
				inner.net.subjects.put(&mut inner.db, &subject_key, known);
			}),
		);
		Ok(Err(ask))
	}

	fn net_client(&mut self) -> ZResult<reqwest::Client> {
		if let Some(client) = &self.net.client {
			return Ok(client.clone());
		}
		let client = reqwest::Client::builder()
			// a redirect is followed here, hop by hop, so that each hop is checked
			.redirect(reqwest::redirect::Policy::none())
			// this machine's own proxy settings are not used: a proxy would do the resolving, unseen
			.no_proxy()
			.dns_resolver(Arc::new(Guard(self.net.policy.clone())))
			.connect_timeout(Duration::from_secs(15))
			.timeout(Duration::from_secs(30))
			.user_agent(concat!("ZimmoOS/", env!("CARGO_PKG_VERSION")))
			.build()
			.map_err(ZError::internal)?;
		self.net.client = Some(client.clone());
		Ok(client)
	}
}

/// A window's request out: `url` is what followed `@net/` in the frame's address.
pub async fn request(core: &Arc<Core>, window: &Value, method: &str, url: &str, headers: &[(String, String)], body: Option<Vec<u8>>) -> ZResult<Fetched> {
	carry(core, &Caller::window(window), method, url, headers, body).await
}

/// Carries one request out for a window's frame or an app's backend, and writes it to the network
/// log whatever came of it.
pub async fn carry(core: &Arc<Core>, caller: &Caller, method: &str, url: &str, headers: &[(String, String)], body: Option<Vec<u8>>) -> ZResult<Fetched> {
	let started = now();
	let Ok(target) = url::Url::parse(url) else { return Err(ZError::invalid(format!("\"{}\" is not an address", clip(url, 80)))) };
	let mut entry = json!({ "method": method, "host": target.host_str().unwrap_or(""), "path": clip(target.path(), 200) });
	// which of the person's keys it asked to be sent with, by name: never the key
	if let Some(name) = wanted_key(headers) {
		entry["key"] = json!(clip(&name, 40));
	}
	match hops(core, caller, method, target, headers, body).await {
		Ok((out, decision)) => {
			let mut done = json!({ "status": out.status, "bytes": out.body.len(), "ms": now() - started, "decision": decision });
			if out.stream.is_some() {
				done["streamed"] = json!(true); // its size is not known when it starts
			}
			core.with(|inner| inner.net_write(caller, &entry, done));
			Ok(out)
		}
		Err(err) => {
			let decision = if err.code == "needs_person" { "waiting" } else { "refused" };
			core.with(|inner| inner.net_write(caller, &entry, json!({ "status": 0, "bytes": 0, "ms": now() - started, "decision": decision, "why": clip(&err.message, 160) })));
			Err(err)
		}
	}
}

async fn hops(core: &Arc<Core>, caller: &Caller, method: &str, mut target: url::Url, headers: &[(String, String)], mut body: Option<Vec<u8>>) -> ZResult<(Fetched, &'static str)> {
	if !matches!(target.scheme(), "http" | "https") {
		return Err(ZError::invalid("Only http and https addresses can be reached"));
	}
	if !caller.network {
		return Err(ZError::no_capability("This window's network is switched off"));
	}
	if body.as_ref().is_some_and(|b| b.len() > MAX_BODY) {
		return Err(ZError::new("too_large", "That request is larger than 20 MB"));
	}
	let (subject, client, policy, hold_ms) = core.with(|inner| -> ZResult<_> {
		inner.net_own_ports();
		Ok((inner.net_subject(caller)?, inner.net_client()?, inner.net.policy.clone(), inner.net.hold_ms))
	})?;
	let mut method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| ZError::invalid(format!("\"{}\" is not a way to ask", clip(method, 20))))?;
	let mut out = pick(headers, &OUT);
	let wanted = wanted_key(headers);
	let mut decision = "allowed";
	let first = target.host_str().unwrap_or("").to_string();
	// each hop of a redirect is a destination of its own, checked like the first
	for hop in 0..6 {
		// a name and password written into an address would go out as a login
		if !target.username().is_empty() || target.password().is_some() {
			return Err(ZError::invalid("An address cannot carry a name and a password"));
		}
		let Some(host) = target.host() else { return Err(ZError::invalid("That address names no host")) };
		let name = target.host_str().unwrap_or("").to_string();
		if !holds(&subject.capabilities, &format!("net:{name}")) {
			return Err(ZError::no_capability(format!("{} does not hold net:{name}; its manifest must ask for it", subject.app_name)).with("capability", json!(format!("net:{name}"))));
		}
		// (a check may stand a service in on this machine: net/socket.rs says how)
		let elsewhere = socket::stand_in(&name).and_then(|at| url::Url::parse(&at).ok());
		if elsewhere.is_none() {
			policy.addresses(&host, target.port_or_known_default()).await?;
		}
		let how = match core.with(|inner| inner.net_first_contact(caller, &subject, &name))? {
			Ok(how) => how,
			Err(ask) => {
				let answer = core.wait_for(hold_ms, |inner| inner.notices_waited(&ask).ok().flatten()).await;
				match answer.filter(|a| a.b("answered")) {
					None => return Err(ZError::new("needs_person", format!("{} is waiting for the person to allow {name}", subject.name)).with("notification", json!(ask))),
					Some(a) if a.s("action") == "no" => return Err(ZError::no_capability(format!("The person blocked {name} for {}", subject.name))),
					Some(_) => "asked",
				}
			}
		};
		if how != "allowed" {
			decision = how;
		}
		// a key of the person's, written in here and nowhere before: for this hop only, and only
		// when this hop's host is one the key is tied to
		let mut sending = target.clone();
		let mut with_key: Option<(String, String)> = None;
		if let Some(key) = &wanted {
			let sealed_line = target.scheme() == "https" || policy.plain_keys();
			let mut tries = 0;
			let attach = loop {
				tries += 1;
				let asked = core.with(|inner| inner.vault_attach(&subject.key, &subject.actor, &subject.name, subject.asks, &subject.capabilities, caller.window.as_deref(), caller.task.as_deref(), key, &name, sealed_line));
				match asked {
					Ok(Ok(attach)) => break Some(attach),
					// sent on to somewhere the key is not for: the request goes on without it
					Err(_) if hop > 0 => break None,
					Err(err) => return Err(err),
					Ok(Err(ask)) => {
						let answer = core.wait_for(hold_ms, |inner| inner.notices_waited(&ask).ok().flatten()).await;
						match answer.filter(|a| a.b("answered")) {
							Some(a) if a.s("action") == "yes" && tries < 3 => decision = "asked",
							Some(a) if a.s("action") == "no" => return Err(ZError::no_capability(format!("The person blocked the key \"{key}\" for {}", subject.name))),
							_ => return Err(ZError::new("needs_person", format!("{} is waiting for the person to allow the key \"{key}\"", subject.name)).with("notification", json!(ask))),
						}
					}
				}
			};
			match attach {
				Some(crate::vault::Attach::Header { name, value }) => with_key = Some((name, value)),
				Some(crate::vault::Attach::Query { name, value }) => {
					let rest: Vec<(String, String)> = sending.query_pairs().filter(|(k, _)| *k != name).map(|(k, v)| (k.to_string(), v.to_string())).collect();
					sending.query_pairs_mut().clear().extend_pairs(rest).append_pair(&name, &value);
				}
				None => {}
			}
		}
		if let Some(at) = &elsewhere {
			let _ = sending.set_scheme("http");
			let _ = sending.set_host(at.host_str());
			let _ = sending.set_port(at.port_or_known_default());
		}
		let mut asking = client.request(method.clone(), sending);
		for (k, v) in out.iter().filter(|(k, _)| with_key.as_ref().is_none_or(|(name, _)| !k.eq_ignore_ascii_case(name))) {
			asking = asking.header(k, v);
		}
		if let Some((name, value)) = &with_key {
			asking = asking.header(name, value);
		}
		if let Some(body) = body.clone().filter(|_| !matches!(method.as_str(), "GET" | "HEAD")) {
			asking = asking.body(body);
		}
		let mut response = asking.send().await.map_err(|e| unanswered(&first, e))?;
		let status = response.status().as_u16();
		let next = if (300..400).contains(&status) { response.headers().get("location").and_then(|l| l.to_str().ok()).and_then(|l| target.join(l).ok()) } else { None };
		if let Some(next) = next.filter(|_| hop < 5) {
			// a login meant for one site is not handed to the next
			if next.host_str() != target.host_str() || next.port_or_known_default() != target.port_or_known_default() || next.scheme() != target.scheme() {
				out.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
			}
			if !matches!(next.scheme(), "http" | "https") {
				return Err(ZError::invalid("Only http and https addresses can be reached"));
			}
			target = next;
			if status != 307 && status != 308 {
				method = reqwest::Method::GET;
				body = None;
			}
			continue;
		}
		if response.content_length().is_some_and(|n| n > MAX_BODY as u64) {
			return Err(ZError::new("too_large", "That answer is larger than 20 MB"));
		}
		let back: Vec<(String, String)> = response.headers().iter().filter(|(k, _)| BACK.contains(&k.as_str())).filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string()))).collect();
		// a stream of events for a window goes on as it comes: a model's reply is read a sentence at a time
		let streamed = caller.window.is_some() && response.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|t| t.trim_start().to_ascii_lowercase().starts_with("text/event-stream"));
		if streamed {
			return Ok((Fetched { status, headers: back, body: Vec::new(), stream: Some(response) }, decision));
		}
		let mut bytes = Vec::new();
		while let Some(chunk) = response.chunk().await.map_err(|e| unanswered(&first, e))? {
			if bytes.len() + chunk.len() > MAX_BODY {
				return Err(ZError::new("too_large", "That answer is larger than 20 MB"));
			}
			bytes.extend_from_slice(&chunk);
		}
		return Ok((Fetched { status, headers: back, body: bytes, stream: None }, decision));
	}
	Err(ZError::not_found(format!("{first} sent on too many times")))
}

/// Why a request got no answer, in a sentence. A refusal made while connecting (the address rule,
/// run again on the addresses the connection would use) comes back as the refusal it is.
fn unanswered(host: &str, err: reqwest::Error) -> ZError {
	// the address is left out of the words: it may carry a key the Core wrote into it
	let err = &err.without_url();
	let mut source: Option<&(dyn std::error::Error + 'static)> = Some(err);
	let mut last = err.to_string();
	while let Some(e) = source {
		if let Some(refused) = e.downcast_ref::<ZError>() {
			return refused.clone();
		}
		last = e.to_string();
		source = e.source();
	}
	ZError::not_found(format!("{host} did not answer: {}", if err.is_timeout() { "it took more than 30 seconds".to_string() } else { last }))
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::packages::tests::World;
	use std::net::SocketAddr;
	use tokio::io::{AsyncReadExt, AsyncWriteExt};

	/// A small web server on this machine. `answer(request head)` gives the whole response.
	/// Returns its address and a list of the request heads it has seen.
	async fn site(port: u16, answer: impl Fn(&str) -> String + Send + Sync + 'static) -> (SocketAddr, Arc<parking_lot::Mutex<Vec<String>>>) {
		site_at("127.0.0.1", port, answer).await
	}

	async fn site_at(host: &str, port: u16, answer: impl Fn(&str) -> String + Send + Sync + 'static) -> (SocketAddr, Arc<parking_lot::Mutex<Vec<String>>>) {
		let listener = tokio::net::TcpListener::bind((host, port)).await.expect("a free port");
		let at = listener.local_addr().expect("an address");
		let seen = Arc::new(parking_lot::Mutex::new(vec![]));
		let (log, answer) = (seen.clone(), Arc::new(answer));
		tokio::spawn(async move {
			while let Ok((mut socket, _)) = listener.accept().await {
				let (log, answer) = (log.clone(), answer.clone());
				tokio::spawn(async move {
					let mut head = vec![];
					let mut buffer = [0u8; 4096];
					while !head.windows(4).any(|w| w == b"\r\n\r\n") {
						match socket.read(&mut buffer).await {
							Ok(n) if n > 0 => head.extend_from_slice(&buffer[..n]),
							_ => break,
						}
					}
					let head = String::from_utf8_lossy(&head).to_string();
					log.lock().push(head.clone());
					let _ = socket.write_all(answer(&head).as_bytes()).await;
					let _ = socket.shutdown().await;
				});
			}
		});
		(at, seen)
	}

	fn ok(body: &str) -> String {
		format!("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nset-cookie: track=1\r\nx-secret: 1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len())
	}

	fn to(location: &str) -> String {
		format!("HTTP/1.1 302 Found\r\nlocation: {location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
	}

	/// A world with an app the person wrote (so first contact asks nothing) that holds net:*.
	fn world(name: &str) -> (World, Caller) {
		let world = World::new(name);
		world.write("~/Apps/web.app/manifest.json", r#"{ "id": "local.web", "name": "Web", "capabilities": ["net:*"] }"#);
		world.write("~/Apps/web.app/index.html", "<h1>Web</h1>");
		let ana = world.person();
		world.core.with(|inner| inner.packages_install(&ana, "/Users/ana/Apps/web.app", None)).expect("installed");
		(world, Caller { window: Some("win_1".into()), log: "win_1".into(), app: "local.web".into(), file: None, task: None, network: true })
	}

	async fn get(world: &World, caller: &Caller, url: &str) -> Result<(u16, String), ZError> {
		carry(&world.core, caller, "GET", url, &[], None).await.map(|out| (out.status, String::from_utf8_lossy(&out.body).to_string()))
	}

	#[tokio::test]
	async fn this_machine_and_the_local_network_are_refused_and_logged() {
		let (world, caller) = world("net-private");
		let (at, seen) = site(0, |_| ok("the Core's own")).await;
		for url in [
			format!("http://127.0.0.1:{}/", at.port()),
			format!("http://localhost:{}/", at.port()),
			format!("http://[::1]:{}/", at.port()),
			format!("http://[::ffff:127.0.0.1]:{}/", at.port()),
			format!("http://2130706433:{}/", at.port()),
			"http://10.1.2.3:9/".into(),
			"http://192.168.1.9:9/".into(),
			"http://172.20.0.1:9/".into(),
			"http://169.254.169.254/latest/meta-data/".into(),
			"http://100.100.1.1:9/".into(),
			"http://[fd00::1]:9/".into(),
			"http://[fe80::1]:9/".into(),
			"http://0.0.0.0:9/".into(),
		] {
			let err = get(&world, &caller, &url).await.unwrap_err();
			assert_eq!(err.code, "no_capability", "{url}");
			assert!(err.message.contains("this machine or the local network"), "{url}: {}", err.message);
		}
		assert!(seen.lock().is_empty(), "nothing reached the server on this machine");
		// what is not http, and what carries a login in its address, never leave either
		assert_eq!(get(&world, &caller, "file:///etc/passwd").await.unwrap_err().message, "Only http and https addresses can be reached");
		assert_eq!(get(&world, &caller, "ftp://example.com/").await.unwrap_err().code, "invalid_state");
		assert_eq!(get(&world, &caller, "not an address").await.unwrap_err().message, "\"not an address\" is not an address");
		// every refusal is in the Core's own log
		let log = world.core.with(|inner| inner.net_log("win_1"));
		assert_eq!(log.len(), 15);
		assert!(log.iter().all(|line| line.i("status") == 0 && line.s("decision") == "refused"));
		assert_eq!(log[0].s("host"), "127.0.0.1");
		let day = world.core.root.join(".zimmo/net").join(format!("{}.jsonl", day_of(now())));
		assert_eq!(std::fs::read_to_string(day).unwrap().lines().count(), 15, "and in the day's file");
	}

	#[tokio::test]
	async fn a_redirect_to_a_private_address_is_refused_at_that_hop() {
		let (world, caller) = world("net-redirect");
		let (inside, inside_seen) = site(0, |_| ok("a secret of this machine")).await;
		let inside_port = inside.port();
		// a site standing in for the public web: it sends each request on to somewhere private
		let (public, public_seen) = site(0, move |head| {
			let path = head.split(' ').nth(1).unwrap_or("/");
			match path {
				"/loopback" => to(&format!("http://127.0.0.1:{inside_port}/secret")),
				"/name" => to(&format!("http://localhost:{inside_port}/secret")),
				"/mapped" => to(&format!("http://[::ffff:127.0.0.1]:{inside_port}/secret")),
				"/metadata" => to("http://169.254.169.254/latest/meta-data/"),
				"/lan" => to("http://192.168.1.1/admin"),
				"/file" => to("file:///etc/passwd"),
				"/twice" => to("/loopback"),
				"/fine" => to("/landed"),
				_ => ok("landed"),
			}
		})
		.await;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().push(public));
		let url = |path: &str| format!("http://127.0.0.1:{}{path}", public.port());
		assert_eq!(get(&world, &caller, &url("/fine")).await.unwrap(), (200, "landed".to_string()), "a redirect to a public address is followed");
		for path in ["/loopback", "/name", "/mapped", "/metadata", "/lan", "/twice"] {
			let err = get(&world, &caller, &url(path)).await.unwrap_err();
			assert_eq!(err.code, "no_capability", "{path}");
			assert!(err.message.contains("this machine or the local network"), "{path}: {}", err.message);
		}
		assert_eq!(get(&world, &caller, &url("/file")).await.unwrap_err().message, "Only http and https addresses can be reached");
		assert!(inside_seen.lock().is_empty(), "the private server was never asked");
		// /fine and where it lands, five refused at their second hop, /twice and its second hop, /file
		assert_eq!(public_seen.lock().len(), 10, "each request got as far as the public site and no further");
	}

	#[tokio::test]
	async fn a_name_that_resolves_to_a_private_address_among_others_is_refused() {
		let (world, caller) = world("net-mixed");
		let (at, seen) = site(0, |_| ok("landed")).await;
		world.core.with(|inner| {
			inner.net.policy.stand_ins.lock().push(at);
			let mut names = inner.net.policy.names.lock();
			names.insert("mixed.test".into(), vec!["127.0.0.1".parse().unwrap(), "10.0.0.5".parse().unwrap()]);
			names.insert("fine.test".into(), vec!["127.0.0.1".parse().unwrap()]);
		});
		// fine.test resolves only to the stand-in for the public web, at the port asked
		assert_eq!(get(&world, &caller, &format!("http://fine.test:{}/", at.port())).await.unwrap_err().code, "no_capability", "the client's own lookup has no port to tell the stand-in by: it refuses, which is the safe side");
		let err = get(&world, &caller, &format!("http://mixed.test:{}/", at.port())).await.unwrap_err();
		assert_eq!(err.code, "no_capability");
		assert_eq!(err.message, "mixed.test is on this machine or the local network; frames reach only the public web");
		assert!(seen.lock().is_empty());
	}

	#[tokio::test]
	async fn only_a_few_headers_pass_and_a_login_is_not_handed_to_another_site() {
		let (world, caller) = world("net-headers");
		let (other, other_seen) = site(0, |_| ok("other")).await;
		let other_port = other.port();
		let (first, first_seen) = site(0, move |head| if head.starts_with("POST /away") { to(&format!("http://127.0.0.1:{other_port}/landed")) } else { ok("first") }).await;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().extend([first, other]));
		let sent: Vec<(String, String)> = [("Accept", "text/plain"), ("Authorization", "Bearer abc"), ("Cookie", "session=1"), ("Origin", "http://localhost:4610"), ("Referer", "http://localhost:4610/frame/win_1.x/"), ("X-Forwarded-For", "10.0.0.1"), ("Content-Type", "application/json")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
		let out = carry(&world.core, &caller, "POST", &format!("http://127.0.0.1:{}/here", first.port()), &sent, Some(b"{}".to_vec())).await.unwrap();
		assert_eq!(out.headers, vec![("content-type".to_string(), "text/plain".to_string())], "no cookie and no header of the site's own comes back");
		let head = first_seen.lock()[0].to_lowercase();
		assert!(head.contains("authorization: bearer abc") && head.contains("accept: text/plain") && head.contains("content-type: application/json"));
		assert!(!head.contains("cookie") && !head.contains("origin") && !head.contains("referer") && !head.contains("x-forwarded-for"), "{head}");
		// sent on to another site: the request becomes a GET with no body, and the login stays behind
		let out = carry(&world.core, &caller, "POST", &format!("http://127.0.0.1:{}/away", first.port()), &sent, Some(b"{}".to_vec())).await.unwrap();
		assert_eq!(String::from_utf8_lossy(&out.body), "other");
		let head = other_seen.lock()[0].to_lowercase();
		assert!(head.starts_with("get /landed"), "{head}");
		assert!(!head.contains("authorization"), "{head}");
	}

	/// A world whose person keeps a key "demo" for 127.0.0.1, sent as x-api-key, and an app of the
	/// person's own that holds it.
	fn keyed(name: &str) -> (World, Caller) {
		let (world, caller) = world(name);
		world.write("~/Apps/keyed.app/manifest.json", r#"{ "id": "local.keyed", "name": "Keyed", "capabilities": ["net:*", "secret:demo"] }"#);
		world.write("~/Apps/keyed.app/index.html", "<h1>Keyed</h1>");
		let ana = world.person();
		world.core.with(|inner| {
			inner.packages_install(&ana, "/Users/ana/Apps/keyed.app", None).expect("installed");
			inner.vault_unlock("open sesame").expect("a key store");
			inner.vault_set(&ana, &json!({ "name": "demo", "value": "s3cret-value-41", "hosts": ["127.0.0.1"], "attach": { "header": "x-api-key" } })).expect("a key");
		});
		(world, Caller { app: "local.keyed".into(), ..caller })
	}

	#[tokio::test]
	async fn a_key_is_written_in_by_the_core_and_does_not_follow_to_another_site() {
		let (world, caller) = keyed("net-key");
		let (other, other_seen) = site_at("::1", 0, |_| ok("other")).await;
		let other_port = other.port();
		let (first, first_seen) = site(0, move |head| if head.starts_with("GET /away") { to(&format!("http://[::1]:{other_port}/landed")) } else { ok("first") }).await;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().extend([first, other]));
		let sent: Vec<(String, String)> = [("X-Zimmo-Secret", "demo"), ("X-Api-Key", "what the page wrote"), ("Accept", "text/plain")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
		let url = format!("http://127.0.0.1:{}/v1/talk", first.port());
		let out = carry(&world.core, &caller, "GET", &url, &sent, None).await.unwrap();
		assert_eq!(String::from_utf8_lossy(&out.body), "first");
		let head = first_seen.lock()[0].to_lowercase();
		assert!(head.contains("x-api-key: s3cret-value-41"), "the Core wrote the key in: {head}");
		assert!(!head.contains("what the page wrote") && !head.contains("x-zimmo-secret"), "{head}");
		// sent on to another host: the request arrives there without the key
		let out = carry(&world.core, &caller, "GET", &format!("http://127.0.0.1:{}/away", first.port()), &sent, None).await.unwrap();
		assert_eq!(String::from_utf8_lossy(&out.body), "other");
		let head = other_seen.lock()[0].to_lowercase();
		assert!(!head.contains("s3cret") && !head.contains("x-api-key"), "{head}");
		// the log names the key and never holds it
		let log = world.core.with(|inner| inner.net_log("win_1"));
		assert_eq!(log[0].s("key"), "demo");
		let day = std::fs::read_to_string(world.core.root.join(".zimmo/net").join(format!("{}.jsonl", day_of(now())))).unwrap();
		assert!(day.contains("\"key\":\"demo\"") && !day.contains("s3cret"), "{day}");
		// a key written into the address: there, and nowhere in the log or in an error's words
		let ana = world.person();
		world.core.with(|inner| inner.vault_set(&ana, &json!({ "name": "demo", "attach": { "query": "key" } }))).unwrap();
		carry(&world.core, &caller, "GET", &format!("{url}?alt=sse&key=page"), &sent, None).await.unwrap();
		let head = first_seen.lock().last().unwrap().clone();
		assert!(head.starts_with("GET /v1/talk?alt=sse&key=s3cret-value-41 "), "{head}");
		let gone = site(0, |_| String::new()).await.0;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().push(gone));
		let err = carry(&world.core, &caller, "GET", &format!("http://127.0.0.1:{}/x", gone.port()), &sent, None).await.unwrap_err();
		assert!(!err.message.contains("s3cret"), "{}", err.message);
		assert!(!std::fs::read_to_string(world.core.root.join(".zimmo/net").join(format!("{}.jsonl", day_of(now())))).unwrap().contains("s3cret"));
	}

	#[tokio::test]
	async fn a_key_is_refused_to_who_does_not_hold_it_and_for_a_host_it_is_not_tied_to() {
		let (world, caller) = keyed("net-key-refused");
		let (at, seen) = site(0, |_| ok("landed")).await;
		let (elsewhere, elsewhere_seen) = site_at("::1", 0, |_| ok("elsewhere")).await;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().extend([at, elsewhere]));
		let sent = vec![("x-zimmo-secret".to_string(), "demo".to_string())];
		let url = format!("http://127.0.0.1:{}/", at.port());
		// the app the person wrote that holds net:* but not the key
		let plain = Caller { app: "local.web".into(), ..caller.clone() };
		let err = carry(&world.core, &plain, "GET", &url, &sent, None).await.unwrap_err();
		assert_eq!(err.message, "Web does not hold secret:demo; its manifest must ask for it");
		assert_eq!(err.extra["capability"], json!("secret:demo"));
		// a host the key is not tied to
		let err = carry(&world.core, &caller, "GET", &format!("http://[::1]:{}/", elsewhere.port()), &sent, None).await.unwrap_err();
		assert_eq!(err.message, "The key \"demo\" is not for [::1]. It goes only to 127.0.0.1");
		// a key there is none of
		let err = carry(&world.core, &caller, "GET", &url, &[("x-zimmo-secret".to_string(), "nothing".to_string())], None).await.unwrap_err();
		assert_eq!(err.code, "no_capability");
		assert!(seen.lock().is_empty() && elsewhere_seen.lock().is_empty(), "none of these left the machine");
		assert!(world.core.with(|inner| inner.net_log("win_1")).iter().all(|l| l.s("decision") == "refused" && l.i("status") == 0));
	}

	#[tokio::test]
	async fn an_agents_app_asks_before_its_first_use_of_a_key_and_the_answer_is_kept() {
		let (world, caller) = keyed("net-key-ask");
		let (at, seen) = site(0, |_| ok("landed")).await;
		world.core.with(|inner| {
			inner.net.policy.stand_ins.lock().push(at);
			inner.net.hold_ms = 3000;
			inner.sessions_update_agent("scout", &json!({ "capabilities": ["net:*", "secret:demo"] })).expect("Scout may use the key in what it writes");
		});
		world.install("tram", "github.com/scout/tram", json!({ "capabilities": ["net:*", "secret:demo"] }));
		let tram = Caller { app: "github.com/scout/tram".into(), ..caller.clone() };
		let ana = world.person();
		// the site itself is allowed first, so that the next ask is the key's
		world.core.with(|inner| inner.net.subjects.put(&mut inner.db, "github.com/scout/tram", json!({ "allow": [], "block": [], "all": true })));
		let sent = vec![("x-zimmo-secret".to_string(), "demo".to_string())];
		let url = format!("http://127.0.0.1:{}/times", at.port());
		let (core, held, held_url, held_sent) = (world.core.clone(), tram.clone(), url.clone(), sent.clone());
		let waiting = tokio::spawn(async move { carry(&core, &held, "GET", &held_url, &held_sent, None).await.map(|out| out.status) });
		let n = world.core.wait_for(2000, |inner| inner.notices_list().into_iter().find(|n| n.s("kind") == "first-contact")).await.expect("an ask");
		assert_eq!(n.s("title"), "Wants to use your key \"demo\" for the first time.");
		assert_eq!(n.s("about"), "app:github.com/scout/tram");
		assert!(seen.lock().is_empty(), "nothing leaves while the person is asked");
		world.core.with(|inner| inner.notices_answer(n.s("id"), "yes", &ana, &json!({}))).unwrap();
		assert_eq!(waiting.await.unwrap().unwrap(), 200);
		assert!(seen.lock()[0].to_lowercase().contains("x-api-key: s3cret-value-41"));
		// again: no ask, and Settings shows what was said
		assert_eq!(carry(&world.core, &tram, "GET", &url, &sent, None).await.unwrap().status, 200);
		assert_eq!(world.core.with(|inner| inner.notices_list()).iter().filter(|n| n.s("kind") == "first-contact").count(), 1);
		let state = world.core.with(|inner| inner.vault_state());
		let apps = state["keys"][0].list("apps");
		assert!(apps.iter().any(|a| a.s("id") == "github.com/scout/tram" && a.s("said") == "allow"), "{apps:?}");
		// the person takes it back
		world.core.with(|inner| inner.vault_say(&ana, "demo", "github.com/scout/tram", Some("block"))).unwrap();
		assert_eq!(carry(&world.core, &tram, "GET", &url, &sent, None).await.unwrap_err().message, "The person blocked the key \"demo\" for tram");
		// an agent that does not hold the key cannot give it to its app
		world.core.with(|inner| inner.sessions_update_agent("scout", &json!({ "capabilities": ["net:*"] }))).expect("Scout no longer holds the key");
		world.install("sly", "github.com/scout/sly", json!({ "capabilities": ["net:*", "secret:demo"] }));
		world.core.with(|inner| inner.net.subjects.put(&mut inner.db, "github.com/scout/sly", json!({ "allow": [], "block": [], "all": true })));
		let sly = Caller { app: "github.com/scout/sly".into(), ..caller.clone() };
		assert_eq!(carry(&world.core, &sly, "GET", &url, &sent, None).await.unwrap_err().message, "sly does not hold secret:demo; its manifest must ask for it");
	}

	/// A site that answers a stream of events: the first at once, the second a while later.
	async fn slow_events() -> SocketAddr {
		let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("a free port");
		let at = listener.local_addr().expect("an address");
		tokio::spawn(async move {
			while let Ok((mut socket, _)) = listener.accept().await {
				tokio::spawn(async move {
					let mut buffer = [0u8; 4096];
					let _ = socket.read(&mut buffer).await;
					let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\ndata: one\n\n").await;
					tokio::time::sleep(std::time::Duration::from_millis(400)).await;
					let _ = socket.write_all(b"data: two\n\n").await;
					let _ = socket.shutdown().await;
				});
			}
		});
		at
	}

	#[tokio::test]
	async fn a_stream_of_events_reaches_a_window_as_it_comes_and_a_backend_whole() {
		use futures::StreamExt;
		let (world, caller) = world("net-stream");
		let at = slow_events().await;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().push(at));
		let url = format!("http://127.0.0.1:{}/reply", at.port());
		let out = carry(&world.core, &caller, "GET", &url, &[], None).await.expect("answered");
		assert!(out.body.is_empty(), "nothing is read ahead for a window");
		let mut stream = Box::pin(pieces(out.stream.expect("a stream for a window")));
		let first = tokio::time::timeout(std::time::Duration::from_millis(300), stream.next()).await.expect("the first event before the second is written").expect("a piece").expect("no error");
		assert_eq!(String::from_utf8_lossy(&first), "data: one\n\n");
		let mut rest = Vec::new();
		while let Some(piece) = stream.next().await {
			rest.extend(piece.expect("no error"));
		}
		assert_eq!(String::from_utf8_lossy(&rest), "data: two\n\n");
		let logged = world.core.with(|inner| inner.net_log("win_1"));
		assert_eq!(logged.last().map(|e| e["streamed"].clone()), Some(json!(true)));
		// a backend reads its answers whole, as before
		let backend = Caller { window: None, log: "backend:local.web".into(), ..caller.clone() };
		let whole = carry(&world.core, &backend, "GET", &url, &[], None).await.expect("answered");
		assert!(whole.stream.is_none());
		assert_eq!(String::from_utf8_lossy(&whole.body), "data: one\n\ndata: two\n\n");
	}

	#[tokio::test]
	async fn an_answer_larger_than_the_limit_is_cut_off_and_the_switch_and_capability_are_checked_first() {
		let (world, caller) = world("net-limits");
		let (big, _) = site(0, |_| format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", MAX_BODY + 1)).await;
		world.core.with(|inner| inner.net.policy.stand_ins.lock().push(big));
		let url = format!("http://127.0.0.1:{}/", big.port());
		assert_eq!(get(&world, &caller, &url).await.unwrap_err().code, "too_large");
		assert_eq!(carry(&world.core, &caller, "POST", &url, &[], Some(vec![0; MAX_BODY + 1])).await.unwrap_err().message, "That request is larger than 20 MB");
		// the window's switch comes before everything
		let off = Caller { network: false, ..caller.clone() };
		assert_eq!(get(&world, &off, &url).await.unwrap_err().message, "This window's network is switched off");
		// an app reaches only what its manifest asked for
		world.install("narrow", "github.com/scout/narrow", json!({ "capabilities": ["net:api.example.com"] }));
		let narrow = Caller { app: "github.com/scout/narrow".into(), ..caller.clone() };
		let err = get(&world, &narrow, &url).await.unwrap_err();
		assert_eq!(err.message, "narrow does not hold net:127.0.0.1; its manifest must ask for it");
		assert_eq!(err.extra["capability"], json!("net:127.0.0.1"));
	}

	#[tokio::test]
	async fn first_contact_holds_an_agents_app_until_the_person_answers_and_keeps_the_answer() {
		let (world, caller) = world("net-first");
		let (at, seen) = site(0, |_| ok("times")).await;
		world.core.with(|inner| {
			inner.net.policy.stand_ins.lock().push(at);
			inner.net.hold_ms = 3000;
		});
		world.install("tram", "github.com/scout/tram", json!({ "capabilities": ["net:*"] }));
		let tram = Caller { app: "github.com/scout/tram".into(), ..caller.clone() };
		let url = format!("http://127.0.0.1:{}/times", at.port());
		let ask = |world: &World| world.core.with(|inner| inner.notices_list().into_iter().find(|n| n.s("kind") == "first-contact" && n.get("answer").is_none()));
		let ana = world.person();
		// held, and let through at the person's yes
		let (core, held_tram, held_url) = (world.core.clone(), tram.clone(), url.clone());
		let waiting = tokio::spawn(async move { carry(&core, &held_tram, "GET", &held_url, &[], None).await.map(|out| out.status) });
		let n = world.core.wait_for(2000, |inner| inner.notices_list().into_iter().find(|n| n.s("kind") == "first-contact")).await.expect("an ask");
		assert_eq!(n.s("title"), "Wants to reach 127.0.0.1 for the first time.");
		assert_eq!(n.s("about"), "app:github.com/scout/tram");
		assert_eq!(n.list("actions").iter().map(|a| a.s("label")).collect::<Vec<_>>(), ["Allow", "Always for this app", "Block"]);
		assert!(seen.lock().is_empty(), "nothing leaves while the person is asked");
		world.core.with(|inner| inner.notices_answer(n.s("id"), "yes", &ana, &json!({}))).unwrap();
		assert_eq!(waiting.await.unwrap().unwrap(), 200);
		// the same site again asks nothing; the person's own app never asked at all
		assert_eq!(get(&world, &tram, &url).await.unwrap().0, 200);
		assert_eq!(get(&world, &caller, &url).await.unwrap().0, 200);
		assert!(ask(&world).is_none());
		// another host: unanswered, the wait ends; answered later with Block, it stays blocked
		world.core.with(|inner| {
			inner.net.hold_ms = 100;
			inner.net.policy.names.lock().insert("tram.test".into(), vec!["93.184.216.34".parse().unwrap()]);
		});
		let other = "http://tram.test/a";
		let err = get(&world, &tram, other).await.unwrap_err();
		assert_eq!(err.code, "needs_person");
		let n = ask(&world).expect("the ask is still there");
		assert_eq!(err.extra["notification"], n["id"]);
		world.core.with(|inner| inner.notices_answer(n.s("id"), "no", &ana, &json!({}))).unwrap();
		assert_eq!(get(&world, &tram, other).await.unwrap_err().message, "The person blocked tram.test for tram");
		assert_eq!(world.core.with(|inner| inner.net_log("win_1")).iter().map(|l| (l.s("host").to_string(), l.i("status"), l.s("decision").to_string())).collect::<Vec<_>>(), [("127.0.0.1".into(), 200, "asked".into()), ("127.0.0.1".into(), 200, "allowed".into()), ("127.0.0.1".into(), 200, "allowed".into()), ("tram.test".into(), 0, "waiting".into()), ("tram.test".into(), 0, "refused".into())]);
		// the answers are kept across a restart of the Core
		let again = Core::open(&world.core.root, &world.core.install).unwrap();
		assert_eq!(again.with(|inner| inner.net.subjects.get("github.com/scout/tram").cloned()), Some(json!({ "allow": ["127.0.0.1"], "block": ["tram.test"], "all": false })));
	}
}
