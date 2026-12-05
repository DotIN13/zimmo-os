//! Zimmo Cloud as a program (spec §8.5, §8.6, §11.7): accounts, their homes, the apps that sync,
//! sharing between people and browser guests, for many ZimmoOS. It is built from the shared crates
//! without the desktop's parts, so it has no agents, no backends, no egress proxy and no key store.
//!
//!   zimmo-cloud       start (ZIMMO_ROOT, default ~/ZimmoCloud; ZIMMO_PORT, default 4630)
//!
//!   ZIMMO_INSTALL     the install tree: shell/, cloud/ and system/ (default: found beside the program)
//!   ZIMMO_HOST        the address to listen on (default 127.0.0.1; put the front gateway before it)
//!   ZIMMO_ALLOW_HOSTS other hosts it may be reached under, comma separated
//!   ZIMMO_CLOUD_URL, ZIMMO_CLOUD_NAME, ZIMMO_CLOUD_SIGNUP, ZIMMO_CLOUD_INVITES, ZIMMO_CLOUD_ALLOW,
//!   ZIMMO_CLOUD_MAIL, ZIMMO_CLOUD_QUOTA_MB   the cloud's own settings (docs/CLOUD.md)
//!
//! Its own files are a service account's, which nobody can log in to: its front door is its
//! accounts' pages (`/cloud/`).

use std::path::PathBuf;

/// The install tree: named, or the nearest folder above the program that holds system/.
fn install() -> PathBuf {
	if let Ok(named) = std::env::var("ZIMMO_INSTALL") {
		return PathBuf::from(named);
	}
	let mut at = std::env::current_exe().ok();
	while let Some(dir) = at {
		if dir.join("system").is_dir() {
			return dir;
		}
		at = dir.parent().map(PathBuf::from);
	}
	std::env::current_dir().unwrap_or_default()
}

/// Sixty-four bits nobody can guess, from the system.
fn rand_u64() -> u64 {
	let mut bytes = [0u8; 8];
	if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
		let _ = std::io::Read::read_exact(&mut file, &mut bytes);
	}
	u64::from_le_bytes(bytes) ^ std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0)
}

#[tokio::main]
async fn main() {
	// The shared code asks this to know it is a web Core (relay.rs, cloud/accounts.rs).
	// SAFETY: set before any other thread of this program exists
	unsafe { std::env::set_var("ZIMMO_RELAY", "1") };
	zimmo_core::be_cloud();
	let install = install();
	let root = std::env::var("ZIMMO_ROOT").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("ZimmoCloud"));
	let port = std::env::var("ZIMMO_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4630);
	let host = std::env::var("ZIMMO_HOST").unwrap_or("127.0.0.1".into());
	let allow: Vec<String> = std::env::var("ZIMMO_ALLOW_HOSTS").unwrap_or_default().split(',').filter(|h| !h.is_empty()).map(str::to_string).collect();

	let core = match zimmo_core::Core::open(&root, &install) {
		Ok(core) => core,
		Err(e) => {
			eprintln!("Zimmo Cloud could not start: {}", e.message);
			std::process::exit(1);
		}
	};
	core.with(|inner| {
		if inner.sessions.person().is_none() {
			let unguessable: String = (0..4).map(|_| format!("{:016x}", rand_u64())).collect();
			if let Err(e) = inner.sessions_setup("Zimmo Cloud", &unguessable, None) {
				eprintln!("The cloud's own account could not be made: {}", e.message);
			}
		}
		inner.sessions_wire();
	});
	let running = match zimmo_core::http::serve(core.clone(), &host, port, allow).await {
		Ok(running) => running,
		Err(e) => {
			eprintln!("Zimmo Cloud could not listen on {host}:{port}: {}", e.message);
			std::process::exit(1);
		}
	};
	println!("Zimmo Cloud is at http://localhost:{}/cloud/  (its store in {})", running.port, root.display());

	let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signals");
	tokio::select! {
		_ = tokio::signal::ctrl_c() => {}
		_ = term.recv() => {}
	}
	running.close().await;
}
