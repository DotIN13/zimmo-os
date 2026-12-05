//! Zimmo Cloud (spec §8.5, §11.7), in two halves that are built into different programs:
//!
//! - **the cloud itself** (feature `cloud`, in `zimmo-cloud`): the accounts (`cloud/accounts.rs`),
//!   their homes (`cloud/home.rs`), the apps that sync (`cloud/home_apps.rs`), mail and the doors;
//! - **a ZimmoOS's side of it** (feature `desktop`, in `zimmod`): its registration
//!   (`cloud/link.rs`), the sync of its folders (`cloud/sync.rs`) and of its apps (`cloud/apps.rs`).
//!
//! What both halves must check alike is in the crate `zimmo-protocol`; this file keeps the few
//! helpers both use.

#[cfg(feature = "cloud")]
pub mod accounts;
#[cfg(feature = "desktop")]
pub mod apps;
#[cfg(feature = "cloud")]
pub mod doors;
#[cfg(feature = "cloud")]
pub mod home;
#[cfg(feature = "cloud")]
pub mod home_apps;
#[cfg(feature = "desktop")]
pub mod link;
#[cfg(feature = "cloud")]
pub mod mail;
#[cfg(feature = "desktop")]
pub mod sync;

#[cfg(feature = "cloud")]
pub use accounts::*;
pub use zimmo_protocol::{auth_ok, derive, email_ok, handle_ok, RESERVED};

#[allow(unused_imports)]
use crate::error::{ZError, ZResult};
#[allow(unused_imports)]
use crate::util::{clip, Rec};
#[allow(unused_imports)]
use serde_json::Value;
use zimmo_protocol::{hash_ok, place_ok, MOST_FILES};

/// The files of a version as they travel, checked: `[(place, fingerprint)]`.
pub(crate) fn listed(files: &[Value]) -> ZResult<Vec<(String, String)>> {
	if files.is_empty() || files.len() > MOST_FILES {
		return Err(ZError::invalid(format!("An app's version is between one file and {MOST_FILES}")));
	}
	let mut out: Vec<(String, String)> = Vec::with_capacity(files.len());
	let mut seen = std::collections::HashSet::new();
	for file in files {
		let (rel, hash) = (file.s("path"), file.s("hash"));
		if !place_ok(rel) || !hash_ok(hash) || !seen.insert(rel.to_lowercase()) {
			return Err(ZError::invalid(format!("\"{}\" is not a file an app's version can hold", clip(rel, 80))));
		}
		out.push((rel.to_string(), hash.to_string()));
	}
	if !seen.contains("manifest.json") {
		return Err(ZError::invalid("An app's version has its manifest.json"));
	}
	Ok(out)
}

