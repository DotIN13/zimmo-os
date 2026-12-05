//! The one kind of refusal a Core gives: a code from `contracts/errors.json`, a sentence in plain
//! words, and whatever the code carries with it (the current state with `stale_rev`, the
//! capability with `no_capability`).

use serde_json::{json, Map, Value};
use zimmo_doc::PatchError;

#[derive(Debug, Clone)]
pub struct ZError {
	pub code: String,
	pub message: String,
	pub extra: Map<String, Value>,
}

pub type ZResult<T> = Result<T, ZError>;

impl ZError {
	pub fn new(code: &str, message: impl Into<String>) -> Self {
		ZError { code: code.to_string(), message: message.into(), extra: Map::new() }
	}

	pub fn with(mut self, key: &str, value: Value) -> Self {
		self.extra.insert(key.to_string(), value);
		self
	}

	pub fn not_found(message: impl Into<String>) -> Self {
		Self::new("not_found", message)
	}
	pub fn invalid(message: impl Into<String>) -> Self {
		Self::new("invalid_state", message)
	}
	pub fn no_capability(message: impl Into<String>) -> Self {
		Self::new("no_capability", message)
	}
	pub fn no_key(message: impl Into<String>) -> Self {
		Self::new("no_key", message)
	}
	/// Something of the Core's own went wrong (the disk, the database). Logged, and told plainly.
	pub fn internal(what: impl std::fmt::Display) -> Self {
		Self::new("internal", format!("Something went wrong inside ZimmoOS: {what}"))
	}

	/// `{ code, message, …extra }`, as every door returns it.
	pub fn to_value(&self) -> Value {
		let mut out = Map::new();
		out.insert("code".into(), json!(self.code));
		out.insert("message".into(), json!(self.message));
		for (k, v) in &self.extra {
			out.insert(k.clone(), v.clone());
		}
		Value::Object(out)
	}
}

impl std::fmt::Display for ZError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "{}: {}", self.code, self.message)
	}
}
impl std::error::Error for ZError {}

impl From<PatchError> for ZError {
	fn from(e: PatchError) -> Self {
		ZError::new(e.code, e.message)
	}
}
impl From<std::io::Error> for ZError {
	fn from(e: std::io::Error) -> Self {
		ZError::internal(e)
	}
}
impl From<rusqlite::Error> for ZError {
	fn from(e: rusqlite::Error) -> Self {
		ZError::internal(e)
	}
}
impl From<serde_json::Error> for ZError {
	fn from(e: serde_json::Error) -> Self {
		ZError::internal(e)
	}
}
