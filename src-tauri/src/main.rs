//! ZimmoOS as a native app (spec §11.1, R4): one program with the Zimmo Core inside it and the
//! shell in its window. The Core is the same code `zimmod` runs; here it listens on this
//! machine only, and the window is a web view on it. A ZimmoOS window can be taken out of the
//! desktop into a window of the system's own: a web view on that one window (`/?window=<id>`).
//!
//!   ZIMMO_ROOT     where the person's files are (default ~/Zimmo, or with --demo a folder in the temp dir)
//!   ZIMMO_INSTALL  the install tree: shell/ and system/ (default: the app's resources, else found above the program)
//!   ZIMMO_PORT     the port the Core listens on (default 4611; if it is taken, any free one)
//!   --demo         start with an account ready (Ana, password zimmo) on a new desktop

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// The install tree: named, the app's own resources, or the nearest folder above the program that holds system/.
fn install(resources: Option<PathBuf>) -> PathBuf {
	if let Ok(named) = std::env::var("ZIMMO_INSTALL") {
		return PathBuf::from(named);
	}
	if let Some(dir) = resources.filter(|d| d.join("system").is_dir()) {
		return dir;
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

/// Starts the Core and answers the address the shell is at.
async fn start(install: PathBuf, demo: bool) -> Result<(zimmo_core::http::Running, String), String> {
	let root = std::env::var("ZIMMO_ROOT").map(PathBuf::from).unwrap_or_else(|_| if demo { std::env::temp_dir().join("zimmo-demo-root") } else { PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Zimmo") });
	let core = zimmo_core::Core::open(&root, &install).map_err(|e| e.message)?;
	core.with(|inner| {
		inner.sessions_wire();
		inner.sweep_drafts();
		if demo && inner.sessions.person().is_none() {
			if let Err(e) = inner.seed_demo() {
				eprintln!("The example desktop could not be made: {}", e.message);
			}
		}
	});
	let wanted: u16 = std::env::var("ZIMMO_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4611);
	// the port is kept from one start to the next when it can be, so what the shell keeps in the web view stays
	let running = match zimmo_core::http::serve(core.clone(), "127.0.0.1", wanted, vec![]).await {
		Ok(running) => running,
		Err(_) => zimmo_core::http::serve(core, "127.0.0.1", 0, vec![]).await.map_err(|e| e.message)?,
	};
	let url = format!("http://127.0.0.1:{}/", running.port);
	println!("ZimmoOS is at {url}  (files in {})", root.display());
	Ok((running, url))
}

/// Takes one ZimmoOS window out into a window of the system's own (or brings that one forward).
#[tauri::command]
fn window_out(app: tauri::AppHandle, id: String, title: String, width: f64, height: f64) -> Result<(), String> {
	if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') || id.len() > 64 {
		return Err("That is not a window".into());
	}
	let label = format!("win-{id}");
	if let Some(open) = app.get_webview_window(&label) {
		return open.set_focus().map_err(|e| e.to_string());
	}
	let base = app.state::<Shell>().0.clone();
	let url = format!("{base}?window={id}").parse().map_err(|_| "No address".to_string())?;
	WebviewWindowBuilder::new(&app, label, WebviewUrl::External(url))
		.title(title.chars().take(120).collect::<String>())
		.inner_size(width.clamp(240.0, 3000.0), height.clamp(160.0, 2000.0))
		.min_inner_size(220.0, 140.0)
		.build()
		.map(|_| ())
		.map_err(|e| e.to_string())
}

/// Closes the system window a ZimmoOS window was taken out into.
#[tauri::command]
fn window_in(app: tauri::AppHandle, id: String) {
	if let Some(open) = app.get_webview_window(&format!("win-{id}")) {
		let _ = open.close();
	}
}

/// The address the shell is at, for the commands that open more windows on it.
struct Shell(String);

fn main() {
	let demo = std::env::args().any(|a| a == "--demo");
	tauri::Builder::default()
		.invoke_handler(tauri::generate_handler![window_out, window_in])
		.setup(move |app| {
			let install = install(app.path().resource_dir().ok());
			let (running, url) = match tauri::async_runtime::block_on(start(install, demo)) {
				Ok(started) => started,
				Err(why) => {
					eprintln!("ZimmoOS could not start: {why}");
					// the page that says so is the app's own
					WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into())).title("ZimmoOS").inner_size(560.0, 320.0).build()?;
					return Ok(());
				}
			};
			app.manage(Shell(url.clone()));
			app.manage(std::sync::Mutex::new(Some(running)));
			WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse().expect("an address")))
				.title("ZimmoOS")
				.inner_size(1440.0, 900.0)
				.min_inner_size(360.0, 480.0)
				.build()?;
			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("ZimmoOS could not start its window")
		.run(|app, event| {
			// the Core stops with the app: what it holds is written before the program ends
			if let tauri::RunEvent::Exit = event {
				let held = app.try_state::<std::sync::Mutex<Option<zimmo_core::http::Running>>>().and_then(|m| m.lock().ok().and_then(|mut r| r.take()));
				if let Some(running) = held {
					tauri::async_runtime::block_on(running.close());
				}
			}
		});
}
