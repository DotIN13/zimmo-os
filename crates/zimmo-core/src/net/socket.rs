//! A page's socket out (spec §3.4): a line that stays open both ways, for what a request and an
//! answer cannot do: a live conversation with a voice model, a feed of prices.
//!
//! A frame reaches nothing but its own address, so its socket is asked for there:
//! `@ws/<address>`, or `@ws/key:<name>/<address>` to have one of the person's keys go with it.
//! The Core opens the line itself and passes the messages on, both ways, as they are. Everything
//! a request out is held to (net.rs) holds here, once, when the line is opened:
//!
//!   - the app holds `net:<host>`, and the window's network is on
//!   - the host is on the public web, at an address looked up and checked here, and the line is
//!     made to that very address
//!   - code an agent wrote asks the person the first time it reaches a host
//!   - a key is added here and nowhere before: only one the app's manifest names, only to a host
//!     the key is tied to, only over a sealed line (wss). The page never sees it.
//!   - the line is written to the window's network log, with the key's name when one went
//!
//! `ZIMMO_NET_STANDIN="<host>=ws://127.0.0.1:<port>"` (for checks) has a host's lines, and its
//! requests, made to a stand-in on this machine instead: everything above is still decided for
//! the host's own name.

use super::Caller;
use crate::can::holds;
use crate::core::Core;
use crate::error::{ZError, ZResult};
use crate::util::{clip, now, Rec};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

pub type Upstream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

/// The largest message passed on, either way.
pub const MOST: usize = 16 * 1024 * 1024;

/// What followed `@ws/` in a frame's address: the key asked for by name, and the address.
pub fn asked(rest: &str) -> (Option<String>, String) {
	match rest.strip_prefix("key:").and_then(|named| named.split_once('/')) {
		Some((name, address)) => (Some(name.to_string()), address.to_string()),
		None => (None, rest.to_string()),
	}
}

/// Where a host is reached instead, when a check says so (its lines, and its requests: net.rs).
pub(super) fn stand_in(host: &str) -> Option<String> {
	let set = std::env::var("ZIMMO_NET_STANDIN").ok()?;
	set.split(',').filter_map(|pair| pair.trim().split_once('=')).find(|(name, _)| *name == host).map(|(_, at)| at.to_string())
}

/// Opens a window's socket out, and writes it to the network log whatever came of it.
pub async fn open(core: &Arc<Core>, window: &Value, address: &str, key: Option<&str>) -> ZResult<Upstream> {
	let caller = Caller::window(window);
	let started = now();
	let Ok(target) = url::Url::parse(address) else { return Err(ZError::invalid(format!("\"{}\" is not an address", clip(address, 80)))) };
	let mut entry = json!({ "method": "SOCKET", "host": target.host_str().unwrap_or(""), "path": clip(target.path(), 200) });
	if let Some(name) = key {
		entry["key"] = json!(clip(name, 40));
	}
	match connect(core, &caller, target, key).await {
		Ok((line, decision)) => {
			core.with(|inner| inner.net_write(&caller, &entry, json!({ "status": 101, "bytes": 0, "ms": now() - started, "decision": decision })));
			Ok(line)
		}
		Err(err) => {
			let decision = if err.code == "needs_person" { "waiting" } else { "refused" };
			core.with(|inner| inner.net_write(&caller, &entry, json!({ "status": 0, "bytes": 0, "ms": now() - started, "decision": decision, "why": clip(&err.message, 160) })));
			Err(err)
		}
	}
}

async fn connect(core: &Arc<Core>, caller: &Caller, mut target: url::Url, key: Option<&str>) -> ZResult<(Upstream, &'static str)> {
	if !matches!(target.scheme(), "ws" | "wss") {
		return Err(ZError::invalid("A socket's address starts with wss://"));
	}
	if !caller.network {
		return Err(ZError::no_capability("This window's network is switched off"));
	}
	if !target.username().is_empty() || target.password().is_some() {
		return Err(ZError::invalid("An address cannot carry a name and a password"));
	}
	let (subject, policy, hold_ms) = core.with(|inner| -> ZResult<_> {
		inner.net_own_ports();
		Ok((inner.net_subject(caller)?, inner.net.policy.clone(), inner.net.hold_ms))
	})?;
	let Some(host) = target.host() else { return Err(ZError::invalid("That address names no host")) };
	let name = target.host_str().unwrap_or("").to_string();
	if !holds(&subject.capabilities, &format!("net:{name}")) {
		return Err(ZError::no_capability(format!("{} does not hold net:{name}; its manifest must ask for it", subject.app_name)).with("capability", json!(format!("net:{name}"))));
	}
	let port = target.port_or_known_default().unwrap_or(443);
	let elsewhere = stand_in(&name);
	// the host's addresses, looked up and checked here: the line is made to one of these, so a
	// name cannot mean one address when it is checked and another when it is reached
	let addresses = match &elsewhere {
		Some(_) => vec![],
		None => policy.addresses(&host, Some(port)).await?,
	};
	let mut decision = match core.with(|inner| inner.net_first_contact(caller, &subject, &name))? {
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
	// a key of the person's, written in here and nowhere before
	let mut with_key: Option<(String, String)> = None;
	if let Some(key) = key {
		let sealed_line = target.scheme() == "wss" || policy.plain_keys();
		let mut tries = 0;
		let attach = loop {
			tries += 1;
			let asked = core.with(|inner| inner.vault_attach(&subject.key, &subject.actor, &subject.name, subject.asks, &subject.capabilities, caller.window.as_deref(), caller.task.as_deref(), key, &name, sealed_line));
			match asked? {
				Ok(attach) => break attach,
				Err(ask) => {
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
			crate::vault::Attach::Header { name, value } => with_key = Some((name, value)),
			crate::vault::Attach::Query { name, value } => {
				let rest: Vec<(String, String)> = target.query_pairs().filter(|(k, _)| *k != name).map(|(k, v)| (k.to_string(), v.to_string())).collect();
				target.query_pairs_mut().clear().extend_pairs(rest).append_pair(&name, &value);
			}
		}
	}

	// the line itself: to the stand-in when a check named one, else to an address checked above
	let unanswered = |why: String| ZError::not_found(format!("{name} did not answer: {why}"));
	let (to, reach): (url::Url, Vec<std::net::SocketAddr>) = match &elsewhere {
		Some(at) => {
			let mut to = url::Url::parse(at).map_err(|_| ZError::invalid("ZIMMO_NET_STANDIN names an address that is none"))?;
			to.set_path(target.path());
			to.set_query(target.query());
			let reach = tokio::net::lookup_host((to.host_str().unwrap_or("127.0.0.1").to_string(), to.port_or_known_default().unwrap_or(80))).await.map_err(|e| unanswered(e.to_string()))?.collect();
			(to, reach)
		}
		None => (target.clone(), addresses.into_iter().map(|ip| std::net::SocketAddr::new(ip, port)).collect()),
	};
	let mut stream = None;
	let mut last = String::from("no address");
	for at in reach {
		match tokio::time::timeout(Duration::from_secs(15), TcpStream::connect(at)).await {
			Ok(Ok(made)) => {
				stream = Some(made);
				break;
			}
			Ok(Err(e)) => last = e.to_string(),
			Err(_) => last = "it took too long".into(),
		}
	}
	let Some(stream) = stream else { return Err(unanswered(last)) };
	let _ = stream.set_nodelay(true);
	let mut request = to.as_str().into_client_request().map_err(|e| ZError::invalid(format!("That address cannot be a socket's: {e}")))?;
	request.headers_mut().insert("user-agent", HeaderValue::from_static(concat!("ZimmoOS/", env!("CARGO_PKG_VERSION"))));
	if let Some((header, value)) = with_key {
		if let (Ok(header), Ok(value)) = (HeaderName::from_bytes(header.as_bytes()), HeaderValue::from_str(&value)) {
			request.headers_mut().insert(header, value);
		}
	}
	let config = WebSocketConfig::default().max_message_size(Some(MOST)).max_frame_size(Some(MOST));
	// (an error here may quote the address, and the address may carry the key: only its kind is said)
	let made = tokio::time::timeout(Duration::from_secs(20), tokio_tungstenite::client_async_tls_with_config(request, stream, Some(config), None)).await;
	match made {
		Ok(Ok((line, _))) => Ok((line, decision)),
		Ok(Err(tokio_tungstenite::tungstenite::Error::Http(answer))) => Err(ZError::not_found(format!("{name} refused the line ({})", answer.status().as_u16()))),
		Ok(Err(_)) => Err(unanswered("the line could not be made".into())),
		Err(_) => Err(unanswered("it took too long".into())),
	}
}
