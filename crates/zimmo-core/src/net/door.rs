//! The Core's door for backends (spec §3.5): the one address a fenced backend can reach.
//!
//! An app's backend runs in a sandbox whose network is a single loopback port: this one. Behind it
//! are the two things a backend may do outside its own folder, and nothing else of the Core (not the
//! shell's calls, not any window's frame):
//!
//!   POST /mcp                  the Core's tools, signed with the backend's own key, as the app
//!   ANY  /net/<token>/<url>    the egress proxy (`net.rs`), as the app: the same checks, first
//!                              contact and log as for a frame. The token is the backend's own,
//!                              given to it when it starts (ZIMMO_NET)
//!
//! It listens only while a backend runs, on a free port of this machine, and refuses anything that
//! comes from a web page.

use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::net::{carry, Caller};
use crate::util::id;
use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::response::Response;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

#[derive(Default)]
pub struct Door {
	pub port: Option<u16>,
	/// token → the backend it was given to: (app id, the task it runs under).
	tokens: HashMap<String, (String, Option<String>)>,
	stop: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Inner {
	/// A backend's own way to the egress proxy: the token its requests carry.
	pub fn net_door_token(&mut self, app: &str, task: Option<&str>) -> String {
		self.net_door_forget(app);
		let token = id("", 16);
		self.net.door.tokens.insert(token.clone(), (app.to_string(), task.map(str::to_string)));
		token
	}

	/// A backend ended: its token opens nothing any more.
	pub fn net_door_forget(&mut self, app: &str) {
		self.net.door.tokens.retain(|_, (held, _)| held != app);
	}

	/// The ports this Core listens on are never a destination of the proxy. The main door's port is
	/// read from what the Core wrote when it started to listen.
	pub fn net_own_ports(&mut self) {
		let known: Option<Value> = std::fs::read_to_string(self.store.inner.join("core.json")).ok().and_then(|text| serde_json::from_str(&text).ok());
		let mine = known.filter(|k| k["pid"] == json!(std::process::id())).and_then(|k| k["port"].as_u64()).map(|p| p as u16);
		let mut ports = self.net.policy.own_ports.lock();
		for port in mine.into_iter().chain(self.net.door.port) {
			if !ports.contains(&port) {
				ports.push(port);
			}
		}
	}
}

/// The door's port, opened now if it is not open yet.
pub async fn open(core: &Arc<Core>) -> ZResult<u16> {
	if let Some(port) = core.with(|inner| inner.net.door.port) {
		return Ok(port);
	}
	let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
	let port = listener.local_addr()?.port();
	let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
	// two backends starting at once: the first door stands, the second listener is let go
	let taken = core.with(|inner| match inner.net.door.port {
		Some(port) => Some(port),
		None => {
			inner.net.door.port = Some(port);
			inner.net.door.stop = Some(stop);
			inner.net_own_ports();
			None
		}
	});
	if let Some(port) = taken {
		return Ok(port);
	}
	let app = axum::Router::new().fallback(handle).with_state(core.clone());
	tokio::spawn(async move {
		let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
			.with_graceful_shutdown(async {
				let _ = stopped.await;
			})
			.await;
	});
	Ok(port)
}

/// Closes the door: the Core is closing, or no backend runs.
pub fn close(inner: &mut Inner) {
	if let Some(stop) = inner.net.door.stop.take() {
		let _ = stop.send(());
	}
	if let Some(port) = inner.net.door.port.take() {
		inner.net.policy.own_ports.lock().retain(|p| *p != port);
	}
	inner.net.door.tokens.clear();
}

fn send(status: u16, body: Value) -> Response {
	Response::builder().status(status).header("content-type", "application/json; charset=utf-8").header("cache-control", "no-store").body(Body::from(body.to_string())).expect("a response")
}

fn refuse(status: u16, code: &str, message: &str) -> Response {
	send(status, json!({ "error": { "code": code, "message": message } }))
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

async fn handle(State(core): State<Arc<Core>>, ConnectInfo(remote): ConnectInfo<SocketAddr>, request: Request) -> Response {
	let (parts, body) = request.into_parts();
	let head = |name: &str| parts.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("");
	// programs on this machine only, and never a web page: a browser says where it comes from
	if !remote.ip().is_loopback() || !head("origin").is_empty() || !head("x-forwarded-for").is_empty() {
		return refuse(403, "no_key", "This door is for app backends on this machine");
	}
	let path = parts.uri.path();
	if path == "/mcp" {
		return tools(&core, &parts, body, remote).await;
	}
	if let Some((token, url)) = path.strip_prefix("/net/").and_then(|rest| rest.split_once('/')) {
		let Some((app, task)) = core.with(|inner| inner.net.door.tokens.get(token).cloned()) else { return refuse(403, "no_key", "That is not a running backend's own address") };
		let url = format!("{}{}", percent_decode(url), parts.uri.query().map(|q| format!("?{q}")).unwrap_or_default());
		let method = parts.method.as_str();
		let asked: Vec<(String, String)> = parts.headers.iter().filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string()))).collect();
		let sent = if matches!(method, "GET" | "HEAD") {
			None
		} else {
			match axum::body::to_bytes(body, 20_000_000).await {
				Ok(bytes) => Some(bytes.to_vec()),
				Err(_) => return refuse(413, "too_large", "That request is larger than 20 MB"),
			}
		};
		return match carry(&core, &Caller::backend(&app, task.as_deref()), method, &url, &asked, sent).await {
			Ok(out) => {
				let mut answer = Response::builder().status(out.status);
				for (name, value) in &out.headers {
					answer = answer.header(name, value);
				}
				answer.header("x-content-type-options", "nosniff").body(Body::from(out.body)).unwrap_or_else(|_| refuse(502, "not_found", "The answer could not be passed on"))
			}
			Err(err) => send(if err.code == "not_found" { 502 } else { 403 }, json!({ "error": err.to_value() })),
		};
	}
	refuse(404, "not_found", "Nothing here")
}

/// The Core's tools for a backend: JSON-RPC signed with the backend's own key, as on the main door.
async fn tools(core: &Arc<Core>, parts: &axum::http::request::Parts, body: Body, remote: SocketAddr) -> Response {
	let head = |name: &str| parts.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("");
	if parts.method != axum::http::Method::POST {
		return refuse(405, "not_found", "POST JSON-RPC here");
	}
	let Ok(body) = axum::body::to_bytes(body, 60_000_000).await else { return refuse(413, "too_large", "That is too large") };
	let Ok(message) = serde_json::from_slice::<Value>(&body) else {
		return send(400, json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "That is not JSON" } }));
	};
	let failed = |err: &ZError| send(200, json!({ "jsonrpc": "2.0", "id": message.get("id").cloned().unwrap_or(Value::Null), "error": { "code": -32001, "message": err.message, "data": { "code": err.code } } }));
	// this door knows only backends: a call here is signed by an app's key, or it is refused
	let actor = match core.with(|inner| inner.sessions_verify(head("x-zimmo-key"), head("x-zimmo-time"), head("x-zimmo-signature"), &body)) {
		Ok(actor) if actor.kind == "app" => actor,
		Ok(_) => return failed(&ZError::no_key("This door is for app backends; agents sign in on the Core's own")),
		Err(err) => return failed(&err),
	};
	let from = json!({ "address": remote.ip().to_string(), "port": remote.port() });
	let out = match &message {
		Value::Array(batch) => {
			let answers: Vec<Value> = futures::future::join_all(batch.iter().map(|m| crate::mcp::handle(core, m, Some(actor.clone()), from.clone()))).await.into_iter().flatten().collect();
			(!answers.is_empty()).then_some(Value::Array(answers))
		}
		one => crate::mcp::handle(core, one, Some(actor), from).await,
	};
	match out {
		Some(out) => send(200, out),
		None => Response::builder().status(202).body(Body::empty()).expect("a response"),
	}
}
