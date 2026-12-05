//! The Core's doors over HTTP (spec §10.1, §11.1): it serves the shell to the person, each window's
//! frame, and the MCP door to agents.
//!
//!   /              the shell, the top-level page (trusted chrome)
//!   /api/…         the person's own calls and their event stream, behind the login cookie
//!   /frame/<w>/…   one window's app, for its sandboxed frame; nothing else of the Core is in reach
//!   /mcp           agents: JSON-RPC, signed by their key; loopback only, browsers refused
//!
//! One function takes every request and sends it to its door, as the reference build does: the
//! doors are a contract, and reading them top to bottom in one place is how it is checked.

use crate::can::{Actor, Resource};
use crate::core::Core;
use crate::error::{ZError, ZResult};
use crate::store::type_of_name;
use crate::tools::{call, hears, Ctx};
use crate::util::{now, random_bytes, Rec};
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, Method};
use axum::response::Response;
use futures::StreamExt;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct Server {
	pub core: Arc<Core>,
	/// Hosts besides this machine the shell may be reached under (behind a proxy on the tailnet).
	pub allow_hosts: Vec<String>,
	secret: Vec<u8>,
}

/// What `serve` hands back: the port it listens on, and a way to stop.
pub struct Running {
	core: Arc<Core>,
	pub port: u16,
	pub url: String,
	stop: tokio::sync::oneshot::Sender<()>,
	done: tokio::task::JoinHandle<()>,
}

impl Running {
	/// Stops the agents, the backends and the server. Open event streams are not waited for longer
	/// than a moment: a screen left open must not keep a Core from stopping.
	pub async fn close(self) {
		crate::agents::stop_all(&self.core).await;
		crate::backends::stop_all(&self.core).await;
		let _ = self.stop.send(());
		let _ = tokio::time::timeout(std::time::Duration::from_millis(500), self.done).await;
	}
}

/// Starts serving a Core. `port` 0 takes any free port.
pub async fn serve(core: Arc<Core>, host: &str, port: u16, allow_hosts: Vec<String>) -> ZResult<Running> {
	// frame addresses stay good across a restart, so a Core can restart under open windows
	let secret_file = core.root.join(".zimmo").join("frame-secret");
	if !secret_file.exists() {
		std::fs::write(&secret_file, hex::encode(random_bytes(16)))?;
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			let _ = std::fs::set_permissions(&secret_file, std::fs::Permissions::from_mode(0o600));
		}
	}
	let secret = hex::decode(std::fs::read_to_string(&secret_file)?.trim()).map_err(ZError::internal)?;
	core.run_jobs();
	crate::agents::start(&core).await;
	crate::shares::start(&core);
	#[cfg(feature = "desktop")]
	{
		crate::cloud::link::start(&core);
		crate::cloud::sync::start(&core);
	}
	core.with(|inner| {
		if inner.relay_on() {
			inner.guest_tidy();
			// what was deleted from a home long ago leaves the cloud's Trash for good (cloud/home.rs)
			#[cfg(feature = "cloud")]
			inner.home_sweep();
		}
	});
	let server = Arc::new(Server { core: core.clone(), allow_hosts, secret });
	let app = axum::Router::new().fallback(handle).with_state(server);
	let listener = tokio::net::TcpListener::bind((host, port)).await?;
	let port = listener.local_addr()?.port();
	std::fs::write(core.root.join(".zimmo").join("core.json"), json!({ "port": port, "pid": std::process::id(), "started": now() }).to_string())?;
	let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
	let done = tokio::spawn(async move {
		let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
			.with_graceful_shutdown(async {
				let _ = stopped.await;
			})
			.await;
	});
	Ok(Running { core, port, url: format!("http://127.0.0.1:{port}"), stop, done })
}

// ── small helpers ────────────────────────────────────────────────────────────

fn send(status: u16, body: Value) -> Response {
	send_with(status, body, &[])
}

pub(crate) fn send_with(status: u16, body: Value, headers: &[(&str, String)]) -> Response {
	let mut out = Response::builder().status(status).header("content-type", "application/json; charset=utf-8").header("cache-control", "no-store");
	for (name, value) in headers {
		out = out.header(*name, value);
	}
	out.body(Body::from(body.to_string())).expect("a response")
}

fn refuse(status: u16, code: &str, message: &str) -> Response {
	send(status, json!({ "error": { "code": code, "message": message } }))
}

fn error_response(err: &ZError) -> Response {
	send(if err.code == "no_key" { 401 } else if err.code == "internal" { 500 } else { 400 }, json!({ "error": err.to_value() }))
}

pub(crate) fn head<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
	headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

fn is_loopback(host: &str) -> bool {
	let name = match host.rfind(':') {
		Some(at) if host[at + 1..].bytes().all(|b| b.is_ascii_digit()) && !host[at + 1..].is_empty() => &host[..at],
		_ => host,
	};
	matches!(name, "localhost" | "127.0.0.1" | "[::1]")
}

pub(crate) fn query(uri: &axum::http::Uri, key: &str) -> Option<String> {
	uri.query()?.split('&').find_map(|pair| {
		let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
		(k == key).then(|| percent_decode(&v.replace('+', " ")))
	})
}

fn percent_decode(text: &str) -> String {
	let bytes = text.as_bytes();
	let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
	let mut out = Vec::with_capacity(bytes.len());
	let mut i = 0;
	while i < bytes.len() {
		if bytes[i] == b'%' && i + 2 < bytes.len() {
			if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
				out.push(high * 16 + low);
				i += 3;
				continue;
			}
		}
		out.push(bytes[i]);
		i += 1;
	}
	String::from_utf8_lossy(&out).to_string()
}

pub(crate) async fn raw(body: Body, limit: usize) -> ZResult<Bytes> {
	axum::body::to_bytes(body, limit).await.map_err(|_| ZError::new("too_large", "That is too large"))
}

async fn json_body(body: Body) -> ZResult<Value> {
	let bytes = raw(body, 2_000_000).await?;
	if bytes.is_empty() {
		return Ok(json!({}));
	}
	serde_json::from_slice(&bytes).map_err(|_| ZError::invalid("That is not JSON"))
}

/// How long a browser may keep a file it was sent.
#[derive(Clone, Copy, PartialEq)]
enum Keep {
	/// Kept, and asked about every time: sent again only when it has changed (its size or its time).
	Check,
	/// Kept for good: its name changes when its content does (the shell's built files).
	Forever,
}

/// Files already packed for sending, by path: the tag they were packed at, and the bytes.
static PACKED: std::sync::LazyLock<parking_lot::Mutex<std::collections::HashMap<PathBuf, (String, Bytes)>>> = std::sync::LazyLock::new(Default::default);
/// What is kept packed at most, in bytes: past it the store is emptied and fills again as files are asked for.
const PACKED_MOST: usize = 96 * 1024 * 1024;

fn gzip(bytes: &[u8]) -> Option<Vec<u8>> {
	use std::io::Write;
	let mut packer = flate2::write::GzEncoder::new(Vec::with_capacity(bytes.len() / 3), flate2::Compression::new(6));
	packer.write_all(bytes).ok()?;
	packer.finish().ok()
}

/// A file on disk as a response. A browser keeps it and asks about it every time (or never again,
/// for a file whose name is its content): art that is drawn again shows on the next reload, and a
/// desktop that is opened again sends almost nothing. Text, scripts and WebAssembly go packed (gzip)
/// to a browser that takes it.
/// A file of the cloud's own pages (cloud/doors.rs): one named after its content is kept by the
/// browser for good, the page itself is asked for again each time.
#[cfg(feature = "cloud")]
pub(crate) async fn page_out(file: &Path, forever: bool, asked: &HeaderMap, extra: &[(&str, String)]) -> Response {
	file_out(file, if forever { Keep::Forever } else { Keep::Check }, asked, extra).await
}

async fn file_out(file: &Path, keep: Keep, asked: &HeaderMap, extra: &[(&str, String)]) -> Response {
	let Ok(meta) = tokio::fs::metadata(file).await else { return refuse(404, "not_found", "Nothing here") };
	if meta.is_dir() {
		return refuse(404, "not_found", "Nothing here");
	}
	let mime = type_of_name(&file.to_string_lossy()).unwrap_or("application/octet-stream");
	let textual = mime.starts_with("text/") || mime == "application/json" || mime == "application/javascript" || mime.ends_with("+json") || mime.contains("svg");
	let packs = (textual || mime == "application/wasm") && meta.len() > 1024 && head(asked, "accept-encoding").split(',').any(|e| e.trim().starts_with("gzip"));
	let tag = format!("\"{:x}-{:x}{}\"", meta.len(), crate::util::mtime_ms(file).round() as u64, if packs { "-gz" } else { "" });
	let kept = if keep == Keep::Forever { "public, max-age=31536000, immutable" } else { "private, no-cache" };
	if head(asked, "if-none-match") == tag {
		return Response::builder().status(304).header("etag", tag).header("cache-control", kept).header("vary", "accept-encoding").body(Body::empty()).expect("a response");
	}
	let mut out = Response::builder()
		.status(200)
		.header("content-type", if textual { format!("{mime}; charset=utf-8") } else { mime.to_string() })
		.header("cache-control", kept)
		.header("etag", &tag)
		.header("vary", "accept-encoding")
		.header("x-content-type-options", "nosniff");
	if let Some(headers) = out.headers_mut() {
		for (name, value) in extra {
			if let (Ok(name), Ok(value)) = (axum::http::HeaderName::from_bytes(name.as_bytes()), axum::http::HeaderValue::from_str(value)) {
				headers.insert(name, value);
			}
		}
	}
	if packs {
		if let Some(bytes) = PACKED.lock().get(file).filter(|(at, _)| *at == tag).map(|(_, bytes)| bytes.clone()) {
			return out.header("content-encoding", "gzip").body(Body::from(bytes)).expect("a response");
		}
	}
	let Ok(bytes) = tokio::fs::read(file).await else { return refuse(404, "not_found", "Nothing here") };
	if packs {
		// packing a large file takes a moment: off the threads that answer everyone else
		if let Ok(Some(packed)) = tokio::task::spawn_blocking(move || gzip(&bytes).map(Bytes::from)).await {
			let mut store = PACKED.lock();
			if store.values().map(|(_, b)| b.len()).sum::<usize>() + packed.len() > PACKED_MOST {
				store.clear();
			}
			store.insert(file.to_path_buf(), (tag, packed.clone()));
			return out.header("content-encoding", "gzip").body(Body::from(packed)).expect("a response");
		}
		return refuse(500, "internal", "That file could not be sent");
	}
	out.body(Body::from(bytes)).expect("a response")
}

impl Server {
	fn frame_token(&self, window: &str) -> String {
		let mut mac = Hmac::<Sha256>::new_from_slice(&self.secret).expect("any key length");
		mac.update(window.as_bytes());
		hex::encode(mac.finalize().into_bytes())[..20].to_string()
	}

	pub(crate) fn frame_address(&self, window: &str) -> String {
		format!("/frame/{window}.{}/", self.frame_token(window))
	}

	/// The person behind the request's login cookie.
	fn person(&self, headers: &HeaderMap) -> Option<Actor> {
		let cookie = head(headers, "cookie");
		let token = cookie.split(';').map(str::trim).find_map(|c| c.strip_prefix("zimmo_session="))?;
		if token.is_empty() || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
			return None;
		}
		self.core.with(|inner| inner.sessions_person_for(Some(token)))
	}
}

// ── every request ────────────────────────────────────────────────────────────

async fn handle(State(server): State<Arc<Server>>, ConnectInfo(remote): ConnectInfo<SocketAddr>, request: Request) -> Response {
	let (parts, body) = request.into_parts();
	let headers = &parts.headers.clone();
	// behind a proxy (tailscale serve) the page's own host arrives as x-forwarded-host
	let forwarded_host = head(headers, "x-forwarded-host");
	let host = head(headers, "host");
	let page_host = if forwarded_host.is_empty() { host } else { forwarded_host };
	if !(is_loopback(host) || server.allow_hosts.iter().any(|h| h == page_host.split(':').next().unwrap_or(""))) {
		return refuse(403, "no_key", "ZimmoOS answers only on this machine");
	}
	let path = parts.uri.path().to_string();
	if path == "/api/live" {
		return live(server, parts, page_host.to_string()).await;
	}
	if path == "/relay/live" {
		return relay_live(server, parts).await;
	}
	if path.starts_with("/frame/") && path.contains("/@ws/") {
		return frame_socket(server, parts).await;
	}
	// For measuring only (ZIMMO_TEST_LINK=<ms>,<kbit/s>): every answer waits as it would on a far,
	// narrow line, so what a change saves there can be counted on this machine.
	let slow = TEST_LINK.as_ref().copied();
	if let Some((ms, _)) = slow {
		tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
	}
	let out = if path == "/mcp" {
		mcp(&server, &parts.method, headers, remote, body).await
	} else if let Some(route) = path.strip_prefix("/api/") {
		api(&server, route, &parts, page_host, body).await
	} else if let Some(route) = path.strip_prefix("/relay/") {
		relay(&server, route, &parts, body).await
	} else if path.starts_with("/frame/") {
		frame(&server, &parts, body).await
	} else if path == "/cloud" || path.starts_with("/cloud/") {
		// Zimmo Cloud's accounts and their pages (cloud/doors.rs), on a Core run as the cloud
		Ok(cloud_doors(&server, &path, &parts, page_host, remote, body).await)
	} else if path == "/" && server.core.with(|inner| inner.relay_on()) {
		// nobody logs in to a cloud's own desktop: its front door is its accounts' pages
		Ok(Response::builder().status(302).header("location", "/cloud/").body(Body::empty()).expect("a response"))
	} else {
		Ok(statics(&server, &path, headers).await)
	};
	let answer = out.unwrap_or_else(|err| {
		if err.code == "internal" {
			eprintln!("[server] {}", err.message);
		}
		error_response(&err)
	});
	if let Some((_, kbits)) = slow {
		use axum::body::HttpBody;
		if let Some(bytes) = answer.body().size_hint().exact() {
			tokio::time::sleep(std::time::Duration::from_millis(bytes * 8 / kbits.max(1))).await;
		}
	}
	answer
}

/// ZIMMO_TEST_LINK: a wait before every answer (ms) and a width (kbit/s). Unset outside measuring.
pub(crate) static TEST_LINK: std::sync::LazyLock<Option<(u64, u64)>> = std::sync::LazyLock::new(|| {
	let given = std::env::var("ZIMMO_TEST_LINK").ok()?;
	let (ms, kbits) = given.split_once(',')?;
	Some((ms.trim().parse().ok()?, kbits.trim().parse().ok()?))
});

/// Text made for this answer (an app's first document), packed for a browser that takes it.
fn text_out(body: String, mime: &str, asked: &HeaderMap, extra: &[(&str, String)]) -> Response {
	let packs = body.len() > 1024 && head(asked, "accept-encoding").split(',').any(|e| e.trim().starts_with("gzip"));
	let mut out = Response::builder().status(200).header("content-type", format!("{mime}; charset=utf-8")).header("x-content-type-options", "nosniff").header("vary", "accept-encoding");
	if let Some(headers) = out.headers_mut() {
		for (name, value) in extra {
			if let (Ok(name), Ok(value)) = (axum::http::HeaderName::from_bytes(name.as_bytes()), axum::http::HeaderValue::from_str(value)) {
				headers.insert(name, value);
			}
		}
	}
	match packs.then(|| gzip(body.as_bytes())).flatten() {
		Some(packed) => out.header("content-encoding", "gzip").body(Body::from(packed)).expect("a response"),
		None => out.body(Body::from(body)).expect("a response"),
	}
}

// ── the live link ────────────────────────────────────────────────────────────

/// `/api/live`: the person's screen opens one WebSocket for calls, events and document sync
/// (`live.rs`). Only the shell's own page may open it, and only when logged in.
async fn live(server: Arc<Server>, mut parts: axum::http::request::Parts, page_host: String) -> Response {
	use axum::extract::FromRequestParts;
	let origin = head(&parts.headers, "origin");
	if !origin.is_empty() {
		let origin_host = origin.split_once("://").map(|(_, h)| h).unwrap_or(origin).trim_end_matches('/');
		if origin_host != head(&parts.headers, "host") && origin_host != page_host {
			return refuse(403, "no_key", "Calls come only from the ZimmoOS shell");
		}
	}
	let Some(person) = server.person(&parts.headers) else { return refuse(401, "no_key", "Log in first") };
	match axum::extract::ws::WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
		Ok(upgrade) => upgrade.max_message_size(64 * 1024 * 1024).on_upgrade(move |socket| crate::live::run(server, person, socket)),
		Err(_) => refuse(400, "invalid_state", "The live link is a WebSocket"),
	}
}

// ── the web Core's doors (spec §8.2; relay.rs says what each is) ─────────────

/// The account a request's bearer token belongs to.
fn relay_account(server: &Arc<Server>, parts: &axum::http::request::Parts) -> Option<Value> {
	let given = head(&parts.headers, "authorization").strip_prefix("Bearer ").map(str::to_string).or_else(|| query(&parts.uri, "token"))?;
	server.core.with(|inner| inner.relay_account(given.trim()))
}

async fn relay(server: &Arc<Server>, route: &str, parts: &axum::http::request::Parts, body: Body) -> ZResult<Response> {
	let core = &server.core;
	if !core.with(|inner| inner.relay_on()) {
		return Ok(refuse(404, "not_found", "This Core is not a web Core"));
	}
	let post = parts.method == Method::POST;
	// The bytes of a picture or a PDF, which travel beside the document that names them. Anyone
	// with an account may hand bytes over (they are kept under the name their content gives
	// them); only a share's members are given bytes, and only those its file names now.
	if route == "blob" {
		let Some(account) = relay_account(server, parts) else { return Ok(refuse(401, "no_key", "This web Core does not know that account")) };
		let hash = query(&parts.uri, "blob").unwrap_or_default();
		if post {
			let bytes = raw(body, 100_000_000).await?;
			if crate::util::sha256_hex(&bytes) != hash {
				return Err(ZError::invalid("Those are not the bytes of that name"));
			}
			core.with(|inner| inner.store.keep_blob(&bytes))?;
			return Ok(send(200, json!({ "blob": hash, "size": bytes.len() })));
		}
		if query(&parts.uri, "have").is_some() {
			return Ok(send(200, json!({ "have": core.with(|inner| inner.store.blob_file(&hash).is_ok()) })));
		}
		let share = query(&parts.uri, "share").unwrap_or_default();
		let file = core.with(|inner| -> ZResult<std::path::PathBuf> {
			let record = inner.relay_share_need(&share)?.clone();
			inner.relay_role_of(&record, account.s("id")).ok_or_else(|| ZError::not_found("There is no such share"))?;
			if inner.relay_blob_of(&share).as_deref() != Some(hash.as_str()) {
				return Err(ZError::not_found("That share's file does not name those bytes"));
			}
			inner.store.blob_file(&hash)
		})?;
		return Ok(file_out(&file, Keep::Check, &parts.headers, &[]).await);
	}
	// a document comes whole in one request: larger than a call's body may be
	let asked = if post { serde_json::from_slice::<Value>(&raw(body, 64_000_000).await?).map_err(|_| ZError::invalid("That is not JSON"))? } else { json!({}) };
	if route == "join" && post {
		return Ok(send(200, core.with(|inner| inner.relay_join(asked.s("name")))?));
	}
	// what a link leads to, for the page that asks who is coming
	if route == "link" && !post {
		return Ok(send(200, core.with(|inner| inner.guest_link(&query(&parts.uri, "code").unwrap_or_default()))?));
	}
	// a guest's page, by its session's secret alone (guest.rs)
	if let Some(door) = route.strip_prefix("guest/").filter(|d| *d != "open") {
		let session = query(&parts.uri, "session").unwrap_or_default();
		return match (door, post) {
			("mirror", false) => {
				let mut mirror = core.with(|inner| inner.guest_reach(&session).and_then(|reach| inner.guest_mirror(&reach)))?;
				for w in mirror["desktop"]["windows"].as_array_mut().into_iter().flatten() {
					let address = server.frame_address(w.s("id"));
					w["frame"] = json!(address);
				}
				Ok(send(200, mirror))
			}
			("state", false) => {
				let mut state = core.with(|inner| inner.guest_reach(&session).and_then(|reach| inner.guest_state(&reach).map(|s| (s, reach.guest.window))))?;
				state.0["frame"] = json!(server.frame_address(&state.1));
				Ok(send(200, state.0))
			}
			("call", true) => Ok(send(200, crate::guest::call(core, &session, asked.s("tool"), asked.get("input").cloned().unwrap_or(json!({}))).await)),
			("events", false) => guest_events(server, parts, &session),
			_ => Ok(refuse(404, "not_found", "The web Core has no such door")),
		};
	}
	let Some(account) = relay_account(server, parts) else { return Ok(refuse(401, "no_key", "This web Core does not know that account")) };
	let out = core.with(|inner| match (route, post) {
		("share", true) => inner.relay_share(&account, &asked),
		("accept", true) => inner.relay_accept(&account, &asked),
		("shares", false) => Ok(inner.relay_shares(&account)),
		("role", true) => inner.relay_role(&account, &asked),
		("invite", true) => inner.relay_invite(&account, &asked),
		("remove", true) => inner.relay_remove(&account, asked.s("share")),
		("note", true) => inner.relay_note(&account, &asked),
		("guest/open", true) => inner.guest_open(&account, asked.s("share")),
		// a private share's doors (blind.rs): the log as it is, a whole sealed copy, the owner's envelopes
		("entries", false) => inner.blind_open(&account, &query(&parts.uri, "share").unwrap_or_default(), query(&parts.uri, "after").and_then(|a| a.parse().ok()).unwrap_or(0)),
		("snapshot", true) => inner.blind_snapshot(&account, &asked),
		("envelopes", true) => inner.blind_envelopes(&account, &asked),
		("doc", false) => inner.relay_open(&account, &query(&parts.uri, "share").unwrap_or_default(), None).map(|(_, doc)| doc),
		_ => Err(ZError::not_found("The web Core has no such door")),
	})?;
	Ok(send(200, out))
}

/// A guest page's live line: what happens to its window, its file and its share, as server-sent
/// events. While it is open the guest is there; when it ends, they are gone.
fn guest_events(server: &Arc<Server>, parts: &axum::http::request::Parts, session: &str) -> ZResult<Response> {
	let core = server.core.clone();
	let session = session.to_string();
	let (mut live, backlog, guest, path) = core.with(|inner| -> ZResult<_> {
		let reach = inner.guest_reach(&session)?;
		let path = reach.path.clone();
		let from = head(&parts.headers, "last-event-id").parse::<i64>().ok().or_else(|| query(&parts.uri, "cursor").and_then(|c| c.parse().ok())).unwrap_or(inner.events.cursor);
		let backlog: Vec<Value> = inner.events.since(from, &|_| true).iter().filter_map(|e| inner.guest_hears(&reach.guest, &path, e)).collect();
		inner.guest_arrived(&session);
		Ok((inner.events.listen(), backlog, reach.guest, path))
	})?;
	let write = |e: &Value| Bytes::from(format!("id: {}\ndata: {}\n\n", e.i("cursor"), e));
	let stream = async_stream(move |tx| async move {
		// whatever ends this (the page closed, the share ended, the line fell behind), the guest is gone
		struct Leave(Arc<Core>, String);
		impl Drop for Leave {
			fn drop(&mut self) {
				let (core, session) = (self.0.clone(), self.1.clone());
				core.with(|inner| inner.guest_left(&session));
				// its window goes when the page has not come back
				if let Ok(runtime) = tokio::runtime::Handle::try_current() {
					runtime.spawn(async move {
						tokio::time::sleep(std::time::Duration::from_secs(31)).await;
						core.with(|inner| inner.guest_sweep());
					});
				}
			}
		}
		let _leave = Leave(core.clone(), session.clone());
		for e in backlog {
			if tx.send(write(&e)).await.is_err() {
				return;
			}
		}
		let mut beat = tokio::time::interval(std::time::Duration::from_secs(20));
		beat.tick().await;
		loop {
			tokio::select! {
				_ = beat.tick() => {
					if tx.send(Bytes::from_static(b": beat\n\n")).await.is_err() {
						return;
					}
				}
				got = live.recv() => match got {
					Ok(e) => {
						let Some(heard) = core.with(|inner| inner.guest_hears(&guest, &path, &e)) else { continue };
						if tx.send(write(&heard)).await.is_err() {
							return;
						}
						// taken out of the share, or the share ended: this page's line ends with it
						if heard.s("type") == "share.changed" && heard.b("ended") || heard.s("type") == "window.closed" {
							core.with(|inner| inner.guest_sweep());
							return;
						}
					}
					Err(_) => return,
				}
			}
		}
	});
	Ok(Response::builder()
		.status(200)
		.header("content-type", "text/event-stream")
		.header("cache-control", "no-store")
		.header("x-accel-buffering", "no")
		.body(Body::from_stream(stream.map(Ok::<_, std::convert::Infallible>)))
		.expect("a response"))
}

/// `/relay/live`: one Core's line to the web Core, a WebSocket speaking the sync protocol.
async fn relay_live(server: Arc<Server>, mut parts: axum::http::request::Parts) -> Response {
	use axum::extract::FromRequestParts;
	if !server.core.with(|inner| inner.relay_on()) {
		return refuse(404, "not_found", "This Core is not a web Core");
	}
	let Some(account) = relay_account(&server, &parts) else { return refuse(401, "no_key", "This web Core does not know that account") };
	match axum::extract::ws::WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
		Ok(upgrade) => upgrade.max_message_size(64 * 1024 * 1024).on_upgrade(move |socket| crate::relay::run(server, account, socket)),
		Err(_) => refuse(400, "invalid_state", "The relay's line is a WebSocket"),
	}
}

// ── the person ───────────────────────────────────────────────────────────────

async fn api(server: &Arc<Server>, route: &str, parts: &axum::http::request::Parts, page_host: &str, body: Body) -> ZResult<Response> {
	let (core, headers, uri) = (&server.core, &parts.headers, &parts.uri);
	let post = parts.method == Method::POST;
	// a page on another site cannot drive the person's session: writes must come from the shell itself
	let origin = head(headers, "origin");
	if post && !origin.is_empty() {
		let origin_host = origin.split_once("://").map(|(_, h)| h).unwrap_or(origin).trim_end_matches('/');
		if origin_host != head(headers, "host") && origin_host != page_host {
			return Ok(refuse(403, "no_key", "Calls come only from the ZimmoOS shell"));
		}
	}
	let person = server.person(headers);

	match (route, post) {
		("boot", _) => {
			return Ok(send(
				200,
				core.with(|inner| {
					let p = inner.sessions.person().cloned();
					let mut boot = json!({
						"setup": p.is_none(),
						"signedIn": person.is_some(),
						"person": p.as_ref().map(|p| json!({ "name": p["name"], "avatar": p["avatar"], "securityImage": p["securityImage"] })),
						"away": p.as_ref().map(|_| inner.tasks_away_report()),
						// what is behind the login window: the lock screen's own picture when one is set, else the wallpaper
						"wallpaper": inner
							.desk_shell()
							.and_then(|s| Some(&s["lock"]).filter(|_| person.is_none()).and_then(|l| l.opt_s("image")).or(s["wallpaper"].opt_s("image")).map(str::to_string))
							.unwrap_or("/System/Art/wallpaper.jpg".into()),
						// which Core answers, and what it can do beyond the first contract
						"core": { "build": "rust", "version": env!("CARGO_PKG_VERSION"), "features": ["move", "live", "sidecar", "sandbox", "wasm-backends", "sharing", "fast-open", "pdf", "app-guide", "workers", "keys", "cloud", "sockets", "skills"] },
					});
					// first run offers the model providers found on this machine (spec §6.1), and says
					// which Zimmo Cloud the account will be registered with, when one is set
					if p.is_none() {
						boot["providers"] = inner.agents_providers();
						boot["cloud"] = json!(inner.link_url());
					}
					boot
				}),
			));
		}
		("setup", true) => {
			let body = json_body(body).await?;
			core.with(|inner| -> ZResult<()> {
				inner.sessions_setup(body.s("name"), body.s("password"), body.opt_s("securityImage"))?;
				let offered = |model: &str| inner.agents_providers().as_array().is_some_and(|ps| ps.iter().any(|p| p.strings("models").iter().any(|m| m == model)));
				if let Some(model) = body.opt_s("model").filter(|m| offered(m)) {
					inner.sessions_update_agent("zimmo", &json!({ "model": model }))?;
				}
				// the example desktop is the checks' fixture; a person's new desktop has two sticky notes
				if body.b("example") {
					inner.seed_example()?;
				} else if body.b("welcome") {
					inner.seed_welcome()?;
				}
				// the account's email: what it is registered with Zimmo Cloud under (cloud/link.rs)
				if let Some(email) = body.opt_s("email").filter(|e| !e.trim().is_empty()) {
					inner.sessions_set_email(email)?;
				}
				Ok(())
			})?;
			#[cfg(feature = "desktop")]
			{
				if let Some(cloud) = body.opt_s("cloud").filter(|c| !c.trim().is_empty()) {
					crate::cloud::link::set_url(core, cloud).await?;
				}
				if let Some(invite) = body.opt_s("invite").filter(|i| !i.trim().is_empty()) {
					core.with(|inner| inner.cloud_link.set_invite(invite));
				}
				// registered at once when the cloud is in reach; first run does not wait long for one that is not
				let _ = tokio::time::timeout(std::time::Duration::from_secs(8), crate::cloud::link::offer(core, body.s("password"))).await;
			}
			return login(server, body.s("password"), body.opt_s("device"));
		}
		("login", true) => {
			let body = json_body(body).await?;
			let done = login(server, body.s("password"), body.opt_s("device"))?;
			// the password is in hand: an account that waits to be registered with the cloud is tried now
			#[cfg(feature = "desktop")]
			{
				let (core, password) = (core.clone(), body.s("password").to_string());
				tokio::spawn(async move { crate::cloud::link::offer(&core, &password).await });
			}
			return Ok(done);
		}
		// Before there is an account: is the cloud this ZimmoOS is set to there? For first run to say.
		#[cfg(feature = "desktop")]
		("cloud", false) if person.is_none() => {
			if core.with(|inner| inner.sessions.person().is_some()) {
				return Ok(refuse(401, "no_key", "Log in first"));
			}
			return Ok(send(200, crate::cloud::link::reach(core).await));
		}
		("art", false) => {
			// before login only the lock screen's own pictures are served: /System/Art and the chosen wallpaper
			let file = core.with(|inner| -> ZResult<Option<PathBuf>> {
				let wanted = inner.store.norm(&query(uri, "path").unwrap_or("/System/Art/wallpaper.jpg".into()))?;
				let shell = inner.desk_shell().unwrap_or(Value::Null);
				let chosen = [shell["wallpaper"].opt_s("image"), shell["lock"].opt_s("image")].into_iter().flatten().filter_map(|p| inner.store.norm(p).ok()).any(|p| p == wanted);
				if !(wanted.starts_with("/System/Art/") || chosen || person.is_some()) {
					return Ok(None);
				}
				Ok(Some(inner.store.host(&wanted)?))
			})?;
			return Ok(match file {
				Some(file) => file_out(&file, Keep::Check, headers, &[]).await,
				None => refuse(401, "no_key", "Log in first"),
			});
		}
		_ => {}
	}

	let Some(person) = person else { return Ok(refuse(401, "no_key", "Log in first")) };

	match (route, post) {
		("logout", true) => {
			core.with(|inner| inner.sessions_logout(person.token.as_deref().unwrap_or("")));
			Ok(send_with(200, json!({ "ok": true }), &[("set-cookie", "zimmo_session=; Path=/; Max-Age=0".into())]))
		}
		("person", true) => {
			let body = json_body(body).await?;
			// a new password is the account's on every side: Zimmo Cloud takes it first (cloud/link.rs)
			if let Some(password) = body.get("password").filter(|p| p.is_object()) {
				if !core.with(|inner| inner.sessions_password_is(password.s("current")))? {
					return Err(ZError::no_key("The current password is not right"));
				}
				if password.s("next").chars().count() < 4 {
					return Err(ZError::invalid("The password needs at least 4 characters"));
				}
				#[cfg(feature = "desktop")]
				crate::cloud::link::change_password(core, password.s("current"), password.s("next")).await?;
			}
			let shown = core.with(|inner| inner.sessions_update_person(&body, person.token.as_deref()))?;
			Ok(send(200, json!({ "ok": true, "person": shown })))
		}
		("mirror", _) => {
			let mut mirror = core.with(|inner| inner.mirror());
			for list in ["windows", "widgets"] {
				for w in mirror["desktop"][list].as_array_mut().into_iter().flatten() {
					let address = server.frame_address(w.s("id"));
					w["frame"] = json!(address);
				}
			}
			Ok(send(200, mirror))
		}
		("state", _) => {
			// a window's file state, for its frame: the shell hands it over the bridge
			let window = query(uri, "window").unwrap_or_default();
			let state = core.with(|inner| -> ZResult<Value> {
				let w = inner.desk_window(&window).ok_or_else(|| ZError::not_found(format!("No window \"{window}\"")))?;
				let (id, path, rev, state) = inner.read_state(w.s("file"))?;
				let mime = inner.store.doc(&id).mime.clone();
				let meta = inner.store.binding(&path, None)?;
				Ok(json!({ "rev": rev, "state": state, "file": path, "type": mime, "madeBy": inner.face(meta.opt_s("madeBy")), "changedBy": inner.face(meta.opt_s("changedBy")), "frame": server.frame_address(w.s("id")) }))
			})?;
			Ok(send(200, state))
		}
		("file", false) => {
			let file = core.with(|inner| -> ZResult<PathBuf> {
				let p = inner.store.norm(&query(uri, "path").unwrap_or_default())?;
				inner.must(&person, "file.read", &Resource::path(&p))?;
				inner.store.host(&p)
			})?;
			Ok(file_out(&file, Keep::Check, &parts.headers, &[]).await)
		}
		("asset", false) => {
			// One file of an app, or of what every app's page shares (@lib, @art), for the shell to
			// hand to that app's windows (pack.rs). The shell is an ordinary page, so the browser keeps
			// what it fetches here, as it cannot for a sandboxed page.
			let (app, rel) = (query(uri, "app").unwrap_or_default(), query(uri, "path").unwrap_or_default());
			let file = frame_file(core, &app, &rel).ok_or_else(|| ZError::not_found("No such file in the app"))?;
			Ok(file_out(&file, Keep::Check, &parts.headers, &[]).await)
		}
		("upload", true) => {
			let bytes = raw(body, 50_000_000).await?;
			let made = core.with(|inner| -> ZResult<String> {
				let dir = inner.store.norm(&query(uri, "dir").unwrap_or("~/Desktop".into()))?;
				let given = query(uri, "name").unwrap_or("Upload".into());
				let name = given.rsplit(['/', '\\']).next().filter(|n| !n.is_empty()).unwrap_or("Upload");
				let target = inner.store.free_name(&dir, name);
				inner.must(&person, "file.write", &Resource::path(&target))?;
				let id = inner.create_file(&target, None, None, None, Some(&bytes), &person, None, false)?;
				Ok(inner.store.doc(&id).path.clone())
			})?;
			Ok(send(200, json!({ "path": made })))
		}
		("blob", true) => {
			// Bytes for a file that keeps its content apart from its state (a PDF as it came): kept
			// among the blobs and named by their hash. The file changes when its state names them.
			let bytes = raw(body, 100_000_000).await?;
			let kept = core.with(|inner| -> ZResult<Value> {
				let path = inner.store.norm(&query(uri, "path").unwrap_or_default())?;
				inner.must(&person, "file.write", &Resource::path(&path))?;
				let hash = inner.store.keep_blob(&bytes)?;
				Ok(json!({ "blob": hash, "size": bytes.len(), "type": crate::store::sniff(&path, &bytes) }))
			})?;
			Ok(send(200, kept))
		}
		("pdfkey", true) => {
			// The password of a locked PDF the person has just opened: with it the Core can write the
			// file's marks into it, enciphered as the PDF is (pdf.rs). Answers whether it opens the PDF.
			let body = json_body(body).await?;
			let ok = core.with(|inner| -> ZResult<bool> {
				let path = inner.store.norm(body.s("path"))?;
				inner.must(&person, "file.write", &Resource::path(&path))?;
				inner.store.pdf_unlock(&inner.db, &mut inner.apps, &path, body.s("password"))
			})?;
			Ok(send(200, json!({ "ok": ok })))
		}
		#[cfg(feature = "desktop")]
		("dirs", _) => {
			// The computer's own folders, as the person chooses one (machine.rs), at /api/dirs: their door, never a
			// tool's, so no agent browses the computer through it.
			if post {
				let body = json_body(body).await?;
				return match body.s("do") {
					"folder" => Ok(send(200, crate::machine::make_folder(body.s("in"), body.s("name"))?)),
					other => Err(ZError::invalid(format!("The dirs door does not know \"{}\"", crate::util::clip(other, 20)))),
				};
			}
			if query(uri, "places").is_some() {
				return Ok(send(200, crate::machine::places()));
			}
			let path = query(uri, "path").unwrap_or_else(|| "~".into());
			let files = query(uri, "files").is_some_and(|f| f != "0");
			let hidden = query(uri, "hidden").is_some_and(|f| f != "0");
			Ok(send(200, crate::machine::list(&path, files, hidden)?))
		}
		#[cfg(feature = "desktop")]
		("keys", _) => {
			// The person's keys to other services (vault.rs). A door of its own and not a tool, so
			// that neither a key nor the password that opens the store is ever written to the call
			// log. It answers the store without its values; no call gives a value back.
			if post {
				let body = json_body(body).await?;
				core.with(|inner| -> ZResult<()> {
					match body.s("do") {
						// the store is the account's: only the password that logs in opens it, or makes it
						"open" => {
							if !inner.sessions_password_is(body.s("password"))? {
								return Err(ZError::no_key("That password is not right"));
							}
							inner.vault_unlock(body.s("password"))
						}
						"close" => {
							inner.vault_close();
							Ok(())
						}
						"keep" => inner.vault_keep(body.b("on")),
						"set" => inner.vault_set(&person, &body).map(|_| ()),
						"remove" => inner.vault_remove(&person, body.s("name")),
						"say" => inner.vault_say(&person, body.s("name"), body.s("app"), body.opt_s("said")),
						other => Err(ZError::invalid(format!("The keys door does not know \"{}\"", crate::util::clip(other, 20)))),
					}
				})?;
			}
			Ok(send(200, core.with(|inner| inner.vault_state())))
		}
		#[cfg(feature = "desktop")]
		("cloud", _) => {
			// This ZimmoOS's account with Zimmo Cloud (cloud/link.rs). The person's own door: a
			// password passes through it, which is never a tool's input.
			if !post {
				let mut state = core.with(|inner| inner.link_state());
				if query(uri, "reach").is_some() {
					state["cloud"] = crate::cloud::link::reach(core).await;
				}
				return Ok(send(200, state));
			}
			let body = json_body(body).await?;
			let out = match body.s("do") {
				"set" => crate::cloud::link::set_url(core, body.s("url")).await?,
				"signin" => crate::cloud::link::sign_in(core, body.s("email"), body.s("password"), body.opt_s("local").filter(|l| !l.is_empty()), body.opt_s("invite").filter(|i| !i.trim().is_empty()), person.token.as_deref()).await?,
				"signout" => crate::cloud::link::sign_out(core).await?,
				"rename" => crate::cloud::link::rename(core, body.s("name")).await?,
				"check" => {
					crate::cloud::link::check(core).await;
					core.with(|inner| inner.link_state())
				}
				// which folders sync here, and one round now, waited for
				"folders" => core.with(|inner| crate::cloud::sync::folders(inner, &body.strings("folders")).map(|()| inner.link_state()))?,
				"sync" => {
					let _ = crate::cloud::sync::round_noted(core).await;
					core.with(|inner| inner.link_state())
				}
				other => return Err(ZError::invalid(format!("The cloud door does not know \"{}\"", crate::util::clip(other, 20)))),
			};
			Ok(send(200, out))
		}
		("call", true) => {
			let body = json_body(body).await?;
			let tool = body.s("tool").to_string();
			let mut out = call(core, Some(person), &tool, body.get("input").cloned().unwrap_or(json!({})), Ctx { from: json!({ "address": "shell" }), ..Default::default() }).await;
			if tool == "window_create" && out.b("ok") {
				if let Some(id) = out["result"].opt_s("id").map(str::to_string) {
					out["result"]["frame"] = json!(server.frame_address(&id));
				}
			}
			Ok(send(200, out))
		}
		("events", _) => Ok(events(server, parts, person)),
		_ => Ok(refuse(404, "not_found", "No such call")),
	}
}

fn login(server: &Arc<Server>, password: &str, device: Option<&str>) -> ZResult<Response> {
	let device = device.filter(|d| ["desktop", "tablet", "phone"].contains(d)).unwrap_or("desktop");
	let token = server.core.with(|inner| inner.sessions_login(password, device))?;
	Ok(send_with(200, json!({ "ok": true }), &[("set-cookie", format!("zimmo_session={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000"))]))
}

/// The shell's live line: every event as it happens (server-sent events).
fn events(server: &Arc<Server>, parts: &axum::http::request::Parts, person: Actor) -> Response {
	let core = server.core.clone();
	let (mut live, backlog) = core.with(|inner| {
		let from = head(&parts.headers, "last-event-id").parse::<i64>().ok().or_else(|| query(&parts.uri, "cursor").and_then(|c| c.parse().ok())).unwrap_or(inner.events.cursor);
		(inner.events.listen(), inner.events.since(from, &|e| hears(inner, &person, e)))
	});
	let server = server.clone();
	let write = move |e: &Value| {
		let mut e = e.clone();
		if e.s("type") == "window.opened" && e["window"].is_object() {
			let address = server.frame_address(e["window"].s("id"));
			e["window"]["frame"] = json!(address);
		}
		Bytes::from(format!("id: {}\ndata: {}\n\n", e.i("cursor"), e))
	};
	let stream = async_stream(move |tx| async move {
		for e in backlog {
			if tx.send(write(&e)).await.is_err() {
				return;
			}
		}
		let mut beat = tokio::time::interval(std::time::Duration::from_secs(20));
		beat.tick().await;
		loop {
			tokio::select! {
				_ = beat.tick() => {
					if tx.send(Bytes::from_static(b": beat\n\n")).await.is_err() {
						return;
					}
				}
				got = live.recv() => match got {
					Ok(e) => {
						if tx.send(write(&e)).await.is_err() {
							return;
						}
						// when the person locks or logs out, this screen's line ends
						if e.s("type") == "session.locked" {
							return;
						}
					}
					// a screen that fell this far behind reads the desktop again
					Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return,
					Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
				}
			}
		}
	});
	Response::builder()
		.status(200)
		.header("content-type", "text/event-stream")
		.header("cache-control", "no-store")
		.header("x-accel-buffering", "no")
		.body(Body::from_stream(stream.map(Ok::<_, std::convert::Infallible>)))
		.expect("a response")
}

/// A stream fed by a task: the task ends when the reader goes away.
fn async_stream<F, Fut>(feed: F) -> impl futures::Stream<Item = Bytes>
where
	F: FnOnce(tokio::sync::mpsc::Sender<Bytes>) -> Fut + Send + 'static,
	Fut: std::future::Future<Output = ()> + Send + 'static,
{
	let (tx, rx) = tokio::sync::mpsc::channel(64);
	tokio::spawn(feed(tx));
	futures::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) })
}

// ── a window's frame ─────────────────────────────────────────────────────────

/// A frame's socket out: /frame/<window>.<token>/@ws/[key:<name>/]<address> (net/socket.rs).
/// The Core opens the line for the page and passes what is said on, both ways, as it is.
#[cfg(not(feature = "desktop"))]
async fn frame_socket(_server: Arc<Server>, _parts: axum::http::request::Parts) -> Response {
	refuse(403, "no_capability", "A page on a web Core has no network")
}

#[cfg(feature = "desktop")]
async fn frame_socket(server: Arc<Server>, mut parts: axum::http::request::Parts) -> Response {
	use axum::extract::FromRequestParts;
	let path = parts.uri.path().to_string();
	let found = path.strip_prefix("/frame/").and_then(|rest| {
		let (name, rel) = rest.split_once('/')?;
		let (window, token) = name.split_once('.')?;
		Some((window.to_string(), token.to_string(), percent_decode(rel.strip_prefix("@ws/")?)))
	});
	let Some((window, token, rest)) = found else { return refuse(404, "not_found", "No such window") };
	let known = server.core.with(|inner| inner.desk_window(&window));
	let Some(w) = known.filter(|_| window.starts_with("win_") && token == server.frame_token(&window)) else { return refuse(404, "not_found", "No such window") };
	let (key, address) = crate::net::socket::asked(&rest);
	let address = format!("{address}{}", parts.uri.query().map(|q| format!("?{q}")).unwrap_or_default());
	match axum::extract::ws::WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
		Ok(upgrade) => upgrade.max_message_size(crate::net::socket::MOST).on_upgrade(move |page| frame_line(server, w, address, key, page)),
		Err(_) => refuse(400, "invalid_state", "A socket's address is opened as a WebSocket"),
	}
}

/// One open line between a page and a service. A line that cannot be opened is closed at once
/// with the reason in the closing words, which is all a page is told of a socket that failed:
/// 4401 the person is asked first, 4403 not allowed, 4404 the service did not answer.
#[cfg(feature = "desktop")]
async fn frame_line(server: Arc<Server>, w: Value, address: String, key: Option<String>, mut page: axum::extract::ws::WebSocket) {
	use axum::extract::ws::{CloseFrame, Message as ToPage};
	use futures::SinkExt;
	use tokio_tungstenite::tungstenite::Message as ToService;
	// (a closing reason holds 123 bytes at most)
	let words = |text: &str| -> String {
		let mut cut = text.len().min(120);
		while !text.is_char_boundary(cut) {
			cut -= 1;
		}
		text[..cut].to_string()
	};
	let line = match crate::net::socket::open(&server.core, &w, &address, key.as_deref()).await {
		Ok(line) => line,
		Err(err) => {
			let code = match err.code.as_str() {
				"needs_person" => 4401,
				"no_capability" => 4403,
				"not_found" => 4404,
				_ => 4400,
			};
			let _ = page.send(ToPage::Close(Some(CloseFrame { code, reason: words(&err.message).into() }))).await;
			return;
		}
	};
	let (mut to_service, mut from_service) = line.split();
	let (mut to_page, mut from_page) = page.split();
	loop {
		tokio::select! {
			said = from_page.next() => match said {
				Some(Ok(ToPage::Text(text))) => {
					if to_service.send(ToService::Text(text.as_str().into())).await.is_err() {
						break;
					}
				}
				Some(Ok(ToPage::Binary(bytes))) => {
					if to_service.send(ToService::Binary(bytes)).await.is_err() {
						break;
					}
				}
				Some(Ok(ToPage::Ping(_) | ToPage::Pong(_))) => {}
				_ => break,
			},
			heard = from_service.next() => match heard {
				Some(Ok(ToService::Text(text))) => {
					if to_page.send(ToPage::Text(text.as_str().into())).await.is_err() {
						break;
					}
				}
				Some(Ok(ToService::Binary(bytes))) => {
					if to_page.send(ToPage::Binary(bytes)).await.is_err() {
						break;
					}
				}
				Some(Ok(ToService::Ping(_) | ToService::Pong(_) | ToService::Frame(_))) => {}
				// the service ended the line: the page is told in the service's own words
				Some(Ok(ToService::Close(frame))) => {
					let frame = frame.map(|f| CloseFrame { code: f.code.into(), reason: words(f.reason.as_str()).into() });
					let _ = to_page.send(ToPage::Close(frame)).await;
					return;
				}
				Some(Err(_)) | None => {
					let _ = to_page.send(ToPage::Close(Some(CloseFrame { code: 4404, reason: "The line to the service was lost".into() }))).await;
					return;
				}
			},
		}
	}
	let _ = to_service.send(ToService::Close(None)).await;
}

/// /frame/<window>.<token>/<file of the app>, plus @file (the window's own file) and @lib/…
async fn frame(server: &Arc<Server>, parts: &axum::http::request::Parts, body: Body) -> ZResult<Response> {
	let core = &server.core;
	let path = parts.uri.path();
	let Some((window, token, rel)) = path.strip_prefix("/frame/").and_then(|rest| {
		let (name, rel) = rest.split_once('/')?;
		let (window, token) = name.split_once('.')?;
		Some((window, token, percent_decode(rel)))
	}) else {
		return Ok(refuse(404, "not_found", "No such window"));
	};
	let known = core.with(|inner| inner.desk_window(window));
	let Some(w) = known.filter(|_| window.starts_with("win_") && token == server.frame_token(window)) else { return Ok(refuse(404, "not_found", "No such window")) };
	// a frame reaches nothing but its own address: its app's files, and under @net/ the Core's
	// egress proxy, which is the only way out (spec §3.4). No other window, no other site.
	// (WebAssembly may be compiled there: an app's engine is part of its own package. And a page may
	// read back what it made itself, a blob or a data address: neither is anywhere on a network.)
	let frame_headers = [
		("content-security-policy", "default-src 'self' data: blob: 'unsafe-inline' 'wasm-unsafe-eval'; connect-src 'self' data: blob:; frame-src 'self' data: blob:; form-action 'none'; base-uri 'self'".to_string()),
		("cache-control", "no-store".to_string()),
		("referrer-policy", "no-referrer".to_string()),
		// a sandboxed frame has no origin of its own, so its fonts and modules are fetched as from elsewhere
		("access-control-allow-origin", "*".to_string()),
	];
	if parts.method == Method::OPTIONS {
		return Ok(Response::builder().status(204).header("access-control-allow-origin", "*").header("access-control-allow-headers", "*").header("access-control-allow-methods", "*").body(Body::empty()).expect("a response"));
	}
	let open = [("access-control-allow-origin", "*".to_string())];
	let method = parts.method.as_str();
	let with_query = |rest: &str| format!("{rest}{}", parts.uri.query().map(|q| format!("?{q}")).unwrap_or_default());
	let sent = if matches!(method, "GET" | "HEAD") { None } else { Some(raw(body, 20_000_000).await?.to_vec()) };
	#[cfg(not(feature = "desktop"))]
	if rel.starts_with("@net/") || rel.starts_with("backend/") {
		let _ = (with_query, sent);
		return Ok(send_with(403, json!({ "error": { "code": "no_capability", "message": "A page on a web Core has no network and no backend" } }), &open));
	}
	#[cfg(feature = "desktop")]
	if let Some(url) = rel.strip_prefix("@net/") {
		let asked: Vec<(String, String)> = parts.headers.iter().filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string()))).collect();
		return Ok(match crate::net::request(core, &w, method, &with_query(url), &asked, sent).await {
			Ok(out) => {
				let mut answer = Response::builder().status(out.status);
				for (name, value) in &out.headers {
					answer = answer.header(name, value);
				}
				let body = match out.stream {
					Some(stream) => Body::from_stream(crate::net::pieces(stream)),
					None => Body::from(out.body),
				};
				answer.header("access-control-allow-origin", "*").header("x-content-type-options", "nosniff").body(body).unwrap_or_else(|_| refuse(502, "not_found", "The answer could not be passed on"))
			}
			Err(err) => send_with(if err.code == "not_found" { 502 } else { 403 }, json!({ "error": err.to_value() }), &open),
		});
	}
	#[cfg(feature = "desktop")]
	if let Some(rest) = rel.strip_prefix("backend/") {
		// the app's own backend, started when first asked (spec §3.5)
		return Ok(match crate::backends::route(core, &w, &with_query(rest), method, sent).await {
			Ok(out) => Response::builder().status(out.status).header("content-type", out.mime).header("access-control-allow-origin", "*").header("cache-control", "no-store").body(Body::from(out.body)).expect("a response"),
			Err(err) => send_with(502, json!({ "error": { "code": err.code, "message": err.message } }), &open),
		});
	}
	if let Some(name) = rel.strip_prefix("@part/") {
		// a part's module, by its full name: @part/agent/scout/Countdown.js
		let mut headers = frame_headers.to_vec();
		headers.push(("content-type", "text/javascript; charset=utf-8".to_string()));
		return Ok(match core.with(|inner| inner.parts_source(name.trim_end_matches(".js"))) {
			Some(file) => file_out(&file, Keep::Check, &parts.headers, &headers).await,
			None => send_with(404, json!({ "error": { "code": "not_found", "message": "No such part, or it is switched off" } }), &open),
		});
	}
	if rel == "@file" {
		let file = core.with(|inner| inner.store.host(w.s("file")))?;
		return Ok(file_out(&file, Keep::Check, &parts.headers, &frame_headers).await);
	}
	if rel == "@base" {
		// the bytes the window's file keeps apart from what is laid over them: a PDF as it came (pdf.rs)
		let file = core.with(|inner| -> ZResult<std::path::PathBuf> {
			let id = inner.store.open(&inner.db, &mut inner.apps, w.s("file"), None)?;
			inner.store.blob_file(inner.store.doc(&id).state().s("blob"))
		})?;
		return Ok(file_out(&file, Keep::Check, &parts.headers, &frame_headers).await);
	}
	if rel.starts_with("@lib/") || rel.starts_with("@art/") {
		return Ok(match frame_file(core, w.s("app"), &rel) {
			Some(file) => file_out(&file, Keep::Check, &parts.headers, &frame_headers).await,
			None => send(404, json!({})),
		});
	}
	// The first document of an app that ships with ZimmoOS is made to open fast (pack.rs): its
	// small files are inside it, and its large ones are asked of the shell, which the browser lets
	// keep them. `?plain` gives the document as it is written.
	if rel.is_empty() && query(&parts.uri, "plain").is_none() && std::env::var("ZIMMO_PACK").as_deref() != Ok("off") {
		let app = w.s("app").to_string();
		let found = core.with(|inner| {
			let dir = inner.apps.get(&app).filter(|a| a.built_in)?.dir.clone();
			inner.apps.asset(&app, "").filter(|(_, mime)| mime == "text/html").map(|(file, _)| (file, dir))
		});
		if let Some((html, dir)) = found.and_then(|(file, dir)| std::fs::read_to_string(file).ok().map(|html| (html, dir))) {
			let made = crate::pack::document(&html, &crate::pack::stamp(&dir), &mut |path| frame_file(core, &app, path));
			return Ok(text_out(made, "text/html", &parts.headers, &frame_headers));
		}
	}
	match core.with(|inner| inner.apps.asset(w.s("app"), &rel)) {
		Some((file, _)) => Ok(file_out(&file, Keep::Check, &parts.headers, &frame_headers).await),
		None => Ok(refuse(404, "not_found", "No such file in the app")),
	}
}

/// The file behind a path of a frame's own address: one of its app's files, or what every app's
/// page shares (`@lib/…`, `@art/…`).
fn frame_file(core: &Arc<Core>, app: &str, rel: &str) -> Option<PathBuf> {
	if rel.starts_with("@lib/") || rel.starts_with("@art/") {
		let name = rel.rsplit('/').next().filter(|n| !n.is_empty() && *n != "..")?;
		return Some(core.install.join("system").join(&rel[1..4]).join(name)).filter(|file| file.is_file());
	}
	core.with(|inner| inner.apps.asset(app, rel)).map(|(file, _)| file)
}

// ── agents ───────────────────────────────────────────────────────────────────

async fn mcp(server: &Arc<Server>, method: &Method, headers: &HeaderMap, remote: SocketAddr, body: Body) -> ZResult<Response> {
	let core = &server.core;
	// the local endpoint takes only requests with a loopback Host and no browser Origin (spec §6.2),
	// nor anything that came through a proxy: other devices use the shell, never this door
	let forwarded = ["x-forwarded-for", "x-forwarded-host", "tailscale-user-login"].iter().any(|h| !head(headers, h).is_empty());
	if !is_loopback(head(headers, "host")) || !head(headers, "origin").is_empty() || forwarded {
		return Ok(refuse(403, "no_key", "The MCP endpoint is for local programs, not web pages"));
	}
	if method != Method::POST {
		return Ok(send_with(405, json!({ "error": { "code": "not_found", "message": "POST JSON-RPC here" } }), &[("allow", "POST".into())]));
	}
	let body = raw(body, 60_000_000).await?;
	let Ok(message) = serde_json::from_slice::<Value>(&body) else {
		return Ok(send(400, json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "That is not JSON" } })));
	};
	let mut actor = None;
	let key = head(headers, "x-zimmo-key");
	if !key.is_empty() {
		match core.with(|inner| inner.sessions_verify(key, head(headers, "x-zimmo-time"), head(headers, "x-zimmo-signature"), &body)) {
			Ok(found) => actor = Some(found),
			Err(err) => return Ok(send(200, json!({ "jsonrpc": "2.0", "id": message.get("id").cloned().unwrap_or(Value::Null), "error": { "code": -32001, "message": err.message, "data": { "code": err.code } } }))),
		}
	}
	let from = json!({ "address": remote.ip().to_string().trim_start_matches("::ffff:"), "port": remote.port() });
	let out = match &message {
		Value::Array(batch) => {
			let answers: Vec<Value> = futures::future::join_all(batch.iter().map(|m| crate::mcp::handle(core, m, actor.clone(), from.clone()))).await.into_iter().flatten().collect();
			(!answers.is_empty()).then_some(Value::Array(answers))
		}
		one => crate::mcp::handle(core, one, actor, from).await,
	};
	Ok(match out {
		Some(out) => send(200, out),
		None => Response::builder().status(202).body(Body::empty()).expect("a response"),
	})
}

// ── the shell's own files ────────────────────────────────────────────────────

async fn statics(server: &Arc<Server>, path: &str, headers: &HeaderMap) -> Response {
	let mut rel = percent_decode(path);
	// a share's link (`/s/<code>`) opens the shell too: it asks the web Core for that one file (guest.rs);
	// and so does a file of one's own home on Zimmo Cloud (`/f/<file>`)
	let one_file = |prefix: &str| rel.strip_prefix(prefix).is_some_and(|code| !code.is_empty() && code.len() <= 64 && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
	if rel == "/" || one_file("/s/") || one_file("/f/") {
		rel = "/shell/index.html".into();
	}
	let Some((prefix, dir)) = [("/shell/", "shell"), ("/art/", "system/art"), ("/lib/", "system/lib")].into_iter().find(|(p, _)| rel.starts_with(p)) else { return refuse(404, "not_found", "Nothing here") };
	let inside = &rel[prefix.len()..];
	if inside.split(['/', '\\']).any(|part| part == ".." || part == ".") {
		return refuse(404, "not_found", "Nothing here");
	}
	let file = server.core.install.join(dir).join(inside);
	let csp: Vec<(&str, String)> = if prefix == "/shell/" && rel.ends_with(".html") { vec![("content-security-policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-src 'self'; connect-src 'self'".into())] } else { vec![] };
	// the shell's built files are named after their content: a browser never asks for one twice
	file_out(&file, if rel.starts_with("/shell/assets/") { Keep::Forever } else { Keep::Check }, headers, &csp).await
}

/// Zimmo Cloud's accounts and their pages (cloud/doors.rs), on a program built as the cloud.
#[cfg(feature = "cloud")]
async fn cloud_doors(server: &Arc<Server>, path: &str, parts: &axum::http::request::Parts, page_host: &str, remote: SocketAddr, body: Body) -> Response {
	if !crate::is_cloud() {
		return refuse(404, "not_found", "This is a ZimmoOS, not a Zimmo Cloud");
	}
	crate::cloud::doors::route(&server.core, path, parts, page_host, remote, body).await
}

/// A desktop has no accounts of its own to serve.
#[cfg(not(feature = "cloud"))]
async fn cloud_doors(_server: &Arc<Server>, _path: &str, _parts: &axum::http::request::Parts, _page_host: &str, _remote: SocketAddr, _body: Body) -> Response {
	refuse(404, "not_found", "This is a ZimmoOS, not a Zimmo Cloud")
}
