//! zimmo-protocol: what every Zimmo program must do alike (spec §11.7).
//!
//! ZimmoOS (`zimmod`) and Zimmo Cloud (`zimmo-cloud`) are two programs. They talk only through
//! their doors, and these are the rules both ends of a door must agree on: the protocol's version,
//! the roles and their order, what is sent in place of a password, and what an email, a handle, a
//! file id and a place in a home may be. One copy here, so neither side can drift.

use hmac::{Hmac, Mac};
use sha2::Sha256;

/// The protocol's version, said on every line and at every MCP connect. A change that breaks a
/// line between a desktop and a cloud of different ages raises it.
pub const PROTOCOL: &str = "zimmo/1.0";

// ── roles ────────────────────────────────────────────────────────────────────

/// The roles a person (or an agent) may hold in a share, lowest first.
pub const ROLES: [&str; 4] = ["viewer", "commenter", "editor", "owner"];

/// A role's place in [`ROLES`], from 1; 0 for a word that is not a role.
pub fn rank(role: &str) -> usize {
	ROLES.iter().position(|r| *r == role).map_or(0, |at| at + 1)
}

// ── what goes in place of a password (spec §8.5) ─────────────────────────────

/// What a page or a ZimmoOS sends in place of the password: 32 bytes as lower-case hex, made from
/// the password and the email ([`derive`]).
pub fn auth_ok(auth: &str) -> bool {
	auth.len() == 64 && auth.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Makes that value: PBKDF2-HMAC-SHA256 of the password, salted with the email, 600,000 rounds.
/// The cloud's own pages do the same with the browser's WebCrypto. Slow on purpose: run it off
/// any thread that answers others.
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

// ── accounts ─────────────────────────────────────────────────────────────────

pub fn email_ok(email: &str) -> bool {
	let Some((name, host)) = email.split_once('@') else { return false };
	email.len() <= 254 && !name.is_empty() && host.contains('.') && !host.starts_with('.') && !host.ends_with('.') && !email.chars().any(|c| c.is_whitespace() || c.is_control() || c == '<' || c == '>' || c == ',') && !host.contains('@')
}

/// Handles nobody may take.
pub const RESERVED: [&str; 14] = ["admin", "root", "zimmo", "zimmoos", "cloud", "support", "help", "system", "me", "you", "everyone", "nobody", "link", "guest"];

pub fn handle_ok(handle: &str) -> bool {
	(3..=30).contains(&handle.len()) && handle.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && !handle.starts_with('-') && !handle.ends_with('-') && !RESERVED.contains(&handle)
}

// ── a home's files ───────────────────────────────────────────────────────────

/// The folders that can sync.
pub const ROOTS: [&str; 3] = ["Desktop", "Documents", "Pictures"];

/// A path inside a home, as an install names it: under a folder that syncs, with no step that
/// leads elsewhere or is hidden.
pub fn path_ok(rel: &str) -> bool {
	let parts: Vec<&str> = rel.split('/').collect();
	rel.len() <= 800 && parts.len() >= 2 && parts.len() <= 24 && ROOTS.contains(&parts[0]) && !rel.contains('\\') && parts.iter().all(|s| !s.is_empty() && *s != "." && *s != ".." && !s.starts_with('.') && s.len() <= 200 && !s.chars().any(char::is_control))
}

/// A synced file's id: `f_` and 16 lower-case hex digits.
pub fn id_ok(id: &str) -> bool {
	id.len() == 18 && id.starts_with("f_") && id[2..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

// ── an app's version, as it travels between machines (spec §8.5 "Apps in sync") ──

/// An app's version is not a place for everything: files, and bytes in all.
pub const MOST_FILES: usize = 4000;
pub const MOST_BYTES: i64 = 500_000_000;

/// A file's place inside an app's folder, as it may travel: no climbing out, no hidden names.
pub fn place_ok(rel: &str) -> bool {
	let parts: Vec<&str> = rel.split('/').collect();
	rel.len() <= 400 && parts.len() <= 16 && !rel.contains('\\') && parts.iter().all(|s| !s.is_empty() && *s != "." && *s != ".." && !s.starts_with('.') && s.len() <= 200 && !s.chars().any(char::is_control))
}

/// An app folder's own name: "Fitness.app".
pub fn folder_ok(name: &str) -> bool {
	name.len() <= 120 && name.len() > 4 && name.ends_with(".app") && !name.starts_with('.') && !name.contains(['/', '\\']) && !name.chars().any(char::is_control)
}

pub fn app_id_ok(id: &str) -> bool {
	!id.is_empty() && id.len() <= 200 && !id.starts_with("zimmo.") && !id.chars().any(|c| c.is_control() || c.is_whitespace())
}

pub fn commit_ok(commit: &str) -> bool {
	(7..=40).contains(&commit.len()) && commit.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub fn hash_ok(hash: &str) -> bool {
	hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn roles_rank_in_order() {
		assert_eq!(rank("viewer"), 1);
		assert_eq!(rank("owner"), 4);
		assert_eq!(rank("muted"), 0);
	}

	#[test]
	fn derive_makes_what_auth_ok_accepts() {
		let made = derive("zimmo", "Ana@Example.com ");
		assert!(auth_ok(&made));
		assert_eq!(made, derive("zimmo", "ana@example.com"));
	}

	#[test]
	fn paths_stay_inside_a_home() {
		assert!(path_ok("Documents/Trip.md"));
		assert!(!path_ok("Documents/../etc"));
		assert!(!path_ok("Library/x"));
		assert!(id_ok("f_0123456789abcdef"));
		assert!(!handle_ok("admin"));
	}
}
