//! The Zimmo Core as a program (spec §11.1): it serves the shell to the person, each window's
//! frame, and the MCP door to agents.
//!
//!   zimmod            start (ZIMMO_ROOT, default ~/Zimmo; ZIMMO_PORT, default 4610)
//!   zimmod --demo     start on <install>/.demo-root with an account ready (Ana, password zimmo) on a new
//!                     desktop: the apps of the spec and two sticky notes
//!   zimmod --example  the same account on the example desktop (a trip plan, two more agents, two small
//!                     apps): the fixture the checks drive, and no part of what a person is given
//!   zimmod --relay    start as a small web Core (spec §8.2): it holds shared documents and passes their
//!                     updates between the Cores that share them. Its own files are its service account's.
//!                     Zimmo Cloud, with accounts and sync, is the program zimmo-cloud (spec §11.7).
//!
//!   ZIMMO_INSTALL     the install tree: shell/ and system/ (default: found beside the program)
//!   ZIMMO_HOST        the address to listen on (default 127.0.0.1)
//!   ZIMMO_ALLOW_HOSTS other hosts the shell may be reached under, comma separated
//!   ZIMMO_CALLS_PER_SECOND  calls a key may make each second (default 20)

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
	let example = std::env::args().any(|a| a == "--example");
	let demo = example || std::env::args().any(|a| a == "--demo");
	let relay = std::env::args().any(|a| a == "--relay") || std::env::var("ZIMMO_RELAY").is_ok_and(|v| v == "1");
	if relay {
		// SAFETY: set before any other thread of this program exists
		unsafe { std::env::set_var("ZIMMO_RELAY", "1") };
	}
	if zimmo_core::HAS_CLOUD {
		eprintln!("Note: this zimmod was built together with zimmo-cloud and carries the cloud's code (it does not act as a cloud). Build it alone: cargo build -p zimmod");
	}
	let install = install();
	let root = std::env::var("ZIMMO_ROOT").map(PathBuf::from).unwrap_or_else(|_| if demo { install.join(".demo-root") } else { PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Zimmo") });
	let port = std::env::var("ZIMMO_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4610);
	let host = std::env::var("ZIMMO_HOST").unwrap_or("127.0.0.1".into());
	let allow: Vec<String> = std::env::var("ZIMMO_ALLOW_HOSTS").unwrap_or_default().split(',').filter(|h| !h.is_empty()).map(str::to_string).collect();

	let core = match zimmo_core::Core::open(&root, &install) {
		Ok(core) => core,
		Err(e) => {
			eprintln!("ZimmoOS could not start: {}", e.message);
			std::process::exit(1);
		}
	};
	core.with(|inner| {
		// a web Core has an account of its own, whose files the shared documents are; nobody logs in to it
		if relay && inner.sessions.person().is_none() {
			let unguessable: String = (0..4).map(|_| format!("{:016x}", rand_u64())).collect();
			if let Err(e) = inner.sessions_setup("Web Core", &unguessable, None) {
				eprintln!("The web Core's own account could not be made: {}", e.message);
			}
		}
		inner.sessions_wire();
		inner.sessions_follow_default();
		inner.sweep_drafts();
		if demo && inner.sessions.person().is_none() {
			match if example { inner.seed_fixture() } else { inner.seed_demo() } {
				Ok(()) => println!("{} made: log in as Ana with the password “zimmo”.", if example { "Example desktop" } else { "A new desktop" }),
				Err(e) => eprintln!("The desktop could not be made: {}", e.message),
			}
		}
	});
	let running = match zimmo_core::http::serve(core.clone(), &host, port, allow).await {
		Ok(running) => running,
		Err(e) => {
			eprintln!("ZimmoOS could not listen on {host}:{port}: {}", e.message);
			std::process::exit(1);
		}
	};
	println!("ZimmoOS is at http://localhost:{}  (files in {})", running.port, root.display());

	let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signals");
	tokio::select! {
		_ = tokio::signal::ctrl_c() => {}
		_ = term.recv() => {}
	}
	running.close().await;
}
