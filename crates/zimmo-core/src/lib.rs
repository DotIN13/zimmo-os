//! The Zimmo Core (spec §1, §11): the one owner of truth, as a library. `zimmod` runs it as a
//! program; tests and the native app hold it in-process.
//!
//! - `core`: the spine: actors, the permission decision, and `commit`, the one way a change reaches a file
//! - `store`, `apps`: the files as merging documents, their bindings, and the app packages
//! - `can`: the one permission table
//! - `sessions`, `tasks`, `notices`, `desk`: who is here, what was asked, what waits on the person, what is on screen
//! - `agents`: the agents the Core runs, through the sidecar, and the monitor
//! - `packages`, `backends`, `net`: apps as packages, their backends, and the one way out to the network
//! - `vault`: the person's keys to other services, used by the Core and never read
//! - `shares`, `relay`: sharing: this Core's shared files and its line to the web Core; the web Core itself
//! - `cloud`: the web Core as Zimmo Cloud: accounts, their sessions and installs, their mail
//! - `tools`: every call an agent or the shell makes
//! - `mcp`, `http`: the doors

#[cfg(feature = "desktop")]
pub mod agents;
pub mod apps;
#[cfg(feature = "desktop")]
pub mod backends;
pub mod blind;
pub mod can;
pub mod cloud;
pub mod core;
pub mod db;
pub mod desk;
pub mod error;
pub mod events;
pub mod guest;
pub mod http;
pub mod live;
#[cfg(feature = "desktop")]
pub mod machine;
pub mod mcp;
#[cfg(feature = "desktop")]
pub mod net;
pub mod notices;
pub mod pack;
pub mod pdf;
pub mod packages;
#[cfg(feature = "desktop")]
pub mod private;
pub mod relay;
pub mod sealed;
pub mod seed;
pub mod sessions;
#[cfg(feature = "desktop")]
pub mod shares;
pub mod store;
pub mod tasks;
pub mod tools;
#[cfg(not(feature = "desktop"))]
mod off;
#[cfg(not(feature = "desktop"))]
pub use off::{agents, backends, shares};
pub mod util;
#[cfg(feature = "desktop")]
pub mod vault;

pub use crate::core::{Core, Inner};

/// Is Zimmo Cloud's code built into this program? Only `zimmo-cloud` should have it; a
/// `zimmod` built in one go with `zimmo-cloud` gets it too (cargo joins the features of what
/// it builds together), and says so when it starts.
pub const HAS_CLOUD: bool = cfg!(feature = "cloud");

static IS_CLOUD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Said once by `zimmo-cloud` before it serves: only then do the cloud's doors answer, so a
/// `zimmod` that carries the cloud's code by accident still never acts as a cloud.
pub fn be_cloud() {
	IS_CLOUD.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// Is this program Zimmo Cloud?
pub fn is_cloud() -> bool {
	HAS_CLOUD && IS_CLOUD.load(std::sync::atomic::Ordering::SeqCst)
}
pub use crate::error::{ZError, ZResult};
