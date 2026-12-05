//! Small things many parts need: the time, random ids, digests, names as ids, and reading fields of
//! the JSON records the Core keeps (a task, a notification, an agent are JSON objects, in the shape
//! the doors return them).

use crate::error::{ZError, ZResult};
use rand::RngCore;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

/// Now, in milliseconds since 1970, as every record keeps its times.
pub fn now() -> i64 {
	SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn random_bytes(n: usize) -> Vec<u8> {
	let mut bytes = vec![0u8; n];
	rand::rng().fill_bytes(&mut bytes);
	bytes
}

/// `n` random bytes as hex: `id("t_", 5)` is a task id.
pub fn id(prefix: &str, n: usize) -> String {
	format!("{prefix}{}", hex::encode(random_bytes(n)))
}

pub fn sha256_hex(data: impl AsRef<[u8]>) -> String {
	hex::encode(Sha256::digest(data.as_ref()))
}

/// A name as an id: "Scout the 2nd" → "scout-the-2nd", at most 32 characters.
pub fn slug(name: &str) -> String {
	let mut out = String::new();
	let mut gap = false;
	for c in name.to_lowercase().nfkd() {
		if c.is_ascii_lowercase() || c.is_ascii_digit() {
			if gap && !out.is_empty() {
				out.push('-');
			}
			gap = false;
			out.push(c);
		} else {
			gap = true;
		}
	}
	out.chars().take(32).collect()
}

/// A day as the call log names its files: "2026-12-03" (UTC).
pub fn day_of(ms: i64) -> String {
	let days = ms.div_euclid(86_400_000);
	// civil-from-days (Howard Hinnant's algorithm)
	let z = days + 719_468;
	let era = z.div_euclid(146_097);
	let doe = z.rem_euclid(146_097);
	let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
	let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
	let mp = (5 * doy + 2) / 153;
	let d = doy - (153 * mp + 2) / 5 + 1;
	let m = if mp < 10 { mp + 3 } else { mp - 9 };
	let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
	format!("{y:04}-{m:02}-{d:02}")
}

/// A file's time of change in milliseconds, with its fraction: two writes within a millisecond
/// still differ.
pub fn mtime_ms(path: &Path) -> f64 {
	std::fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Text cut to a number of characters, as the Core cuts titles and bodies.
pub fn clip(text: &str, max: usize) -> String {
	text.chars().take(max).collect()
}

// ── reading the Core's JSON records ──────────────────────────────────────────

pub trait Rec {
	fn s(&self, key: &str) -> &str;
	fn opt_s(&self, key: &str) -> Option<&str>;
	fn i(&self, key: &str) -> i64;
	fn b(&self, key: &str) -> bool;
	fn list(&self, key: &str) -> &[Value];
	fn strings(&self, key: &str) -> Vec<String>;
	fn obj(&self, key: &str) -> Option<&Map<String, Value>>;
}

static NONE: Vec<Value> = Vec::new();

impl Rec for Value {
	/// A string field; "" when it is missing or not a string.
	fn s(&self, key: &str) -> &str {
		self.get(key).and_then(Value::as_str).unwrap_or("")
	}
	fn opt_s(&self, key: &str) -> Option<&str> {
		self.get(key).and_then(Value::as_str)
	}
	fn i(&self, key: &str) -> i64 {
		self.get(key).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).unwrap_or(0)
	}
	/// Truthy, as a browser reads it: missing, null, false, 0 and "" are false.
	fn b(&self, key: &str) -> bool {
		truthy(self.get(key))
	}
	fn list(&self, key: &str) -> &[Value] {
		self.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&NONE)
	}
	fn strings(&self, key: &str) -> Vec<String> {
		self.list(key).iter().filter_map(|v| v.as_str().map(str::to_string)).collect()
	}
	fn obj(&self, key: &str) -> Option<&Map<String, Value>> {
		self.get(key).and_then(Value::as_object)
	}
}

pub fn truthy(v: Option<&Value>) -> bool {
	match v {
		None | Some(Value::Null) => false,
		Some(Value::Bool(b)) => *b,
		Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
		Some(Value::String(s)) => !s.is_empty(),
		Some(_) => true,
	}
}

/// Sets a field of a JSON object record.
pub fn set(record: &mut Value, key: &str, value: impl Into<Value>) {
	if let Some(o) = record.as_object_mut() {
		o.insert(key.to_string(), value.into());
	}
}

/// Removes a field of a JSON object record, keeping the order of the rest.
pub fn unset(record: &mut Value, key: &str) {
	if let Some(o) = record.as_object_mut() {
		o.shift_remove(key);
	}
}

/// JSON as the reference writes its small files: one space a level.
pub fn pretty1(value: &Value) -> String {
	let mut out = Vec::new();
	let formatter = serde_json::ser::PrettyFormatter::with_indent(b" ");
	let mut ser = serde_json::Serializer::with_formatter(&mut out, formatter);
	let _ = serde::Serialize::serialize(value, &mut ser);
	String::from_utf8(out).unwrap_or_default()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn names_become_ids() {
		assert_eq!(slug("Scout"), "scout");
		assert_eq!(slug("  Scout the 2nd! "), "scout-the-2nd");
		// as the reference build has it: an accent split from its letter leaves a gap
		assert_eq!(slug("Zoë Ångström"), "zoe-a-ngstro-m");
		assert_eq!(slug("!!!"), "");
		assert_eq!(slug("a-very-long-name-that-goes-on-and-on-and-on"), "a-very-long-name-that-goes-on-an");
	}

	#[test]
	fn days_are_named_as_a_calendar_names_them() {
		assert_eq!(day_of(0), "1970-01-01");
		assert_eq!(day_of(1_800_000_000_000), "2027-01-15");
		assert_eq!(day_of(951_782_400_000), "2000-02-29");
	}
}

/// Writes a file only its owner may read (0600), whole: to a .part beside it, then into place.
pub fn write_private(file: &std::path::PathBuf, bytes: &[u8]) -> std::io::Result<()> {
	let part = file.with_extension("part");
	{
		let mut options = std::fs::OpenOptions::new();
		options.create(true).write(true).truncate(true);
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;
			options.mode(0o600);
		}
		use std::io::Write;
		let mut out = options.open(&part)?;
		out.write_all(bytes)?;
		out.sync_all()?;
	}
	std::fs::rename(&part, file)
}

/// Bytes as standard base64, as documents' updates travel in JSON.
pub fn b64(bytes: &[u8]) -> String {
	use base64::Engine;
	base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn unb64(text: &str) -> ZResult<Vec<u8>> {
	use base64::Engine;
	base64::engine::general_purpose::STANDARD.decode(text.trim()).map_err(|_| ZError::invalid("That is not base64"))
}
