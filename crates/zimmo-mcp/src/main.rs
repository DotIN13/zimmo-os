//! zimmo-mcp: the local relay (spec §10.1). It speaks MCP over stdio to an agent and carries each
//! message to the Zimmo Core, signed.
//!
//!   claude mcp add zimmo -- /path/to/zimmo-mcp
//!
//! The relay holds the agent's Ed25519 keypair. It adds the public key to `session_login`, keeps the
//! key the Core hands back once the person approves, and signs every later call with the private
//! half, which never leaves this machine's ~/.zimmo-mcp folder.
//!
//!   ZIMMO_URL       the Core's MCP address; found from <ZIMMO_ROOT or ~/Zimmo>/.zimmo/core.json when unset
//!   ZIMMO_AGENT     a name for this agent's key file, when one machine runs several (default "agent")
//!   ZIMMO_KEY_FILE  a key the Core already issued (used by the agents the Core runs itself):
//!                   `{ url, privateKey, key }`
//!
//! The key file is the same one the reference build's relay (bin/zimmo-mcp.mjs) writes and reads, so
//! an agent that signed in through one relay stays signed in through the other.

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
/// What stands before the 32 bytes of an Ed25519 key in its two standard wrappings.
const PKCS8: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
const SPKI: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

struct State {
	/// The private half, as PEM (PKCS#8).
	private_pem: String,
	/// The public half, as base64 of its SPKI form; None for a key the Core issued.
	public: Option<String>,
	/// The key id the Core handed back, once the person approved.
	key: Option<String>,
	file: Option<PathBuf>,
}

fn home() -> PathBuf {
	PathBuf::from(std::env::var("HOME").unwrap_or_default())
}

fn core_url(issued: Option<&Value>) -> String {
	if let Some(url) = issued.and_then(|i| i["url"].as_str()) {
		return url.to_string();
	}
	if let Ok(url) = std::env::var("ZIMMO_URL") {
		return url;
	}
	let root = std::env::var("ZIMMO_ROOT").map(PathBuf::from).unwrap_or_else(|_| home().join("Zimmo"));
	let port = std::fs::read_to_string(root.join(".zimmo").join("core.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v["port"].as_u64()).unwrap_or(4610);
	format!("http://127.0.0.1:{port}/mcp")
}

fn port_of(url: &str) -> String {
	let host = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url).split('/').next().unwrap_or("");
	host.rsplit_once(':').map(|(_, port)| port.to_string()).filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())).unwrap_or("80".into())
}

fn pem_of(seed: &[u8; 32]) -> String {
	let mut der = PKCS8.to_vec();
	der.extend(seed);
	format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n", B64.encode(der))
}

fn signing_key(pem: &str) -> Option<SigningKey> {
	let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
	let der = B64.decode(body.trim()).ok()?;
	if der.len() != 48 || der[..16] != PKCS8 {
		return None;
	}
	Some(SigningKey::from_bytes(der[16..].try_into().ok()?))
}

impl State {
	/// The keypair and, once approved, the key. Made on first run, kept readable only by this user.
	fn load(issued: Option<&Value>, url: &str) -> State {
		if let Some(issued) = issued {
			return State { private_pem: issued["privateKey"].as_str().unwrap_or_default().to_string(), public: None, key: issued["key"].as_str().map(str::to_string), file: None };
		}
		let agent: String = std::env::var("ZIMMO_AGENT").unwrap_or("agent".into()).chars().map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
		let file = home().join(".zimmo-mcp").join(format!("{agent}@{}.json", port_of(url)));
		if let Some(saved) = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
			if let Some(pem) = saved["privateKey"].as_str().filter(|pem| signing_key(pem).is_some()) {
				return State { private_pem: pem.to_string(), public: saved["publicKey"].as_str().map(str::to_string), key: saved["key"].as_str().map(str::to_string), file: Some(file) };
			}
		}
		let key = SigningKey::generate(&mut rand::rngs::OsRng);
		let mut spki = SPKI.to_vec();
		spki.extend(key.verifying_key().as_bytes());
		let state = State { private_pem: pem_of(&key.to_bytes()), public: Some(B64.encode(spki)), key: None, file: Some(file) };
		state.save();
		state
	}

	fn save(&self) {
		let Some(file) = &self.file else { return };
		if let Some(dir) = file.parent() {
			let _ = std::fs::create_dir_all(dir);
			#[cfg(unix)]
			{
				use std::os::unix::fs::PermissionsExt;
				let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
			}
		}
		let body = json!({ "privateKey": self.private_pem, "publicKey": self.public, "key": self.key }).to_string();
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;
			let written = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(file).and_then(|mut f| f.write_all(body.as_bytes()));
			if written.is_ok() {
				return;
			}
		}
		let _ = std::fs::write(file, body);
	}
}

fn now_ms() -> u128 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn out(message: &Value) {
	let mut stdout = std::io::stdout().lock();
	let _ = writeln!(stdout, "{message}");
	let _ = stdout.flush();
}

/// Sends one message to the Core, signed when there is a key. None when the Core has nothing to say
/// back (a notification).
fn send(url: &str, state: &Mutex<State>, message: &Value) -> Result<Option<Value>, String> {
	let body = message.to_string();
	let mut request = ureq::post(url).header("content-type", "application/json");
	{
		let state = state.lock().map_err(|_| "the relay's own state is broken".to_string())?;
		if let (Some(key), Some(signer)) = (&state.key, signing_key(&state.private_pem)) {
			let time = now_ms().to_string();
			let digest = hex::encode(Sha256::digest(body.as_bytes()));
			let signature = signer.sign(format!("{key}.{time}.{digest}").as_bytes());
			request = request.header("x-zimmo-key", key).header("x-zimmo-time", &time).header("x-zimmo-signature", B64.encode(signature.to_bytes()));
		}
	}
	// the Core answers every refusal as JSON, whatever its status: read the body either way
	let mut response = request.config().http_status_as_error(false).build().send(body.as_bytes()).map_err(|e| e.to_string())?;
	if response.status().as_u16() == 202 {
		return Ok(None);
	}
	response.body_mut().with_config().limit(256 * 1024 * 1024).read_json::<Value>().map(Some).map_err(|e| e.to_string())
}

fn relay(url: &str, state: &Mutex<State>, issued: bool, mut message: Value) {
	let name = if message["method"] == "tools/call" { message["params"]["name"].as_str().map(str::to_string) } else { None };
	if name.as_deref() == Some("session_login") {
		let public = state.lock().ok().and_then(|s| s.public.clone());
		if !message["params"]["arguments"].is_object() {
			message["params"]["arguments"] = json!({});
		}
		message["params"]["arguments"]["publicKey"] = json!(public);
	}
	let mut answer = match send(url, state, &message) {
		Ok(Some(answer)) => answer,
		Ok(None) => return,
		Err(why) => {
			if let Some(id) = message.get("id") {
				out(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": format!("ZimmoOS is not answering at {url}. Is it running? ({why})") } }));
			}
			return;
		}
	};

	// the Core no longer knows this key: forget it, so the agent can sign in again
	let refused = answer["error"]["data"]["code"].as_str().map(str::to_string);
	if !issued && matches!(refused.as_deref(), Some("no_key" | "key_expired")) {
		if let Ok(mut state) = state.lock() {
			if state.key.take().is_some() {
				state.save();
				let said = answer["error"]["message"].as_str().unwrap_or_default().to_string();
				answer["error"]["message"] = json!(format!("{said} Sign in again with session_login."));
			}
		}
	}
	let result = &answer["result"]["structuredContent"];
	if name.as_deref() == Some("session_wait") && result["status"] == "approved" {
		if let Some(key) = result["key"].as_str() {
			if let Ok(mut state) = state.lock() {
				state.key = Some(key.to_string());
				state.save();
			}
			out(&answer);
			// with a key there are more tools to list
			return out(&json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }));
		}
	}
	if name.as_deref() == Some("session_logout") && !issued {
		if let Ok(mut state) = state.lock() {
			state.key = None;
			state.save();
		}
	}
	if message["method"] == "initialize" && answer["result"].is_object() {
		answer["result"]["capabilities"]["tools"] = json!({ "listChanged": true });
	}
	out(&answer);
}

fn main() {
	let issued: Option<Value> = std::env::var("ZIMMO_KEY_FILE").ok().and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| serde_json::from_str(&t).ok());
	let url = Arc::new(core_url(issued.as_ref()));
	let state = Arc::new(Mutex::new(State::load(issued.as_ref(), &url)));
	let issued = issued.is_some();
	let mut working = vec![];
	for line in std::io::stdin().lock().lines() {
		let Ok(line) = line else { break };
		if line.trim().is_empty() {
			continue;
		}
		let Ok(message) = serde_json::from_str::<Value>(&line) else {
			out(&json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "That is not JSON" } }));
			continue;
		};
		// a call may wait a minute for the person; the next message is not kept behind it
		let (url, state) = (url.clone(), state.clone());
		working.push(std::thread::spawn(move || relay(&url, &state, issued, message)));
		working.retain(|t| !t.is_finished());
	}
	// the agent closed its end: what is still on its way is finished, then the relay goes
	for thread in working {
		let _ = thread.join();
	}
}
