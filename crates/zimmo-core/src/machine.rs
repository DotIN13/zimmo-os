//! The computer ZimmoOS runs on, as the person browses it to choose a folder or a file of theirs
//! (spec §6.8): Settings' folders for agents, and any app that asks the shell for one.
//!
//! This is the person's own door (`/api/dirs`), never a tool: an agent reaches the computer only
//! through its session and the sandbox, and a guest not at all. It only lists: names, kinds, sizes
//! and dates, never what is in a file. The shell draws the chooser over it (ui/MachinePicker.tsx),
//! so it works the same from a phone on the tailnet as at the computer itself, where a native
//! dialog would open on a screen the person may not be at.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};

use crate::error::{ZError, ZResult};

/// At most this many entries in one folder's answer: enough to choose from, never a huge reply.
const MOST: usize = 3000;

/// The person's home folder on this computer: HOME on macOS and Linux, USERPROFILE on Windows.
pub fn home() -> Option<PathBuf> {
	std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).filter(|p| p.is_absolute())
}

/// A path as the person typed or the chooser sent it: `~` is the home folder, anything else must be
/// absolute. Nothing is resolved further: a link is shown where it is.
pub fn expand(path: &str) -> ZResult<PathBuf> {
	let path = path.trim();
	let home = home();
	let p = if path.is_empty() || path == "~" {
		home.ok_or_else(|| ZError::not_found("This computer has no home folder set"))?
	} else if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
		home.ok_or_else(|| ZError::not_found("This computer has no home folder set"))?.join(rest)
	} else {
		PathBuf::from(path)
	};
	if !p.is_absolute() {
		return Err(ZError::invalid("A folder of the computer is a whole path, from the top or from ~"));
	}
	if p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
		return Err(ZError::invalid("A path may not climb with \"..\""));
	}
	Ok(p)
}

/// The path written back the way the person reads it: under the home folder as `~/…`.
pub fn shorten(p: &Path) -> String {
	if let Some(home) = home() {
		if p == home {
			return "~".into();
		}
		if let Ok(rest) = p.strip_prefix(&home) {
			let sep = std::path::MAIN_SEPARATOR;
			return format!("~{sep}{}", rest.display());
		}
	}
	p.display().to_string()
}

/// A hidden name: a leading dot, and on Windows the system's own folders as well.
fn hidden(name: &str) -> bool {
	name.starts_with('.') || (cfg!(windows) && matches!(name.to_ascii_lowercase().as_str(), "$recycle.bin" | "system volume information" | "appdata" | "ntuser.dat"))
}

/// What is in one folder of the computer: its folders first, then its files, each by name. `files`
/// false leaves files out (choosing a folder); `hidden` true keeps names that start with a dot.
pub fn list(path: &str, files: bool, show_hidden: bool) -> ZResult<Value> {
	let dir = expand(path)?;
	let meta = std::fs::metadata(&dir).map_err(|_| ZError::not_found(format!("There is no folder {}", shorten(&dir))))?;
	if !meta.is_dir() {
		return Err(ZError::invalid(format!("{} is a file, not a folder", shorten(&dir))));
	}
	let read = std::fs::read_dir(&dir).map_err(|e| match e.kind() {
		std::io::ErrorKind::PermissionDenied => ZError::no_capability(format!("This computer does not let ZimmoOS look in {}", shorten(&dir))),
		_ => ZError::not_found(format!("{} could not be read", shorten(&dir))),
	})?;
	let mut entries: Vec<(bool, String, Value)> = Vec::new();
	let mut more = false;
	for entry in read.flatten() {
		let name = entry.file_name().to_string_lossy().to_string();
		if !show_hidden && hidden(&name) {
			continue;
		}
		let path = entry.path();
		let link = entry.file_type().map(|t| t.is_symlink()).unwrap_or(false);
		// a link counts as what it points to; one that points nowhere is left out
		let Ok(m) = std::fs::metadata(&path) else { continue };
		let is_dir = m.is_dir();
		// a macOS bundle (an app, a photo library) is one thing to the person, not a folder to go into
		let bundle = is_dir && cfg!(target_os = "macos") && [".app", ".photoslibrary", ".bundle", ".framework", ".pkg"].iter().any(|e| name.ends_with(e));
		if !files && !is_dir {
			continue;
		}
		if entries.len() >= MOST {
			more = true;
			break;
		}
		let modified = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
		entries.push((
			is_dir && !bundle,
			name.to_lowercase(),
			json!({ "name": name, "path": shorten(&path), "dir": is_dir && !bundle, "bundle": bundle, "link": link, "size": if is_dir { Value::Null } else { json!(m.len()) }, "modified": modified, "hidden": hidden(&name) }),
		));
	}
	entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
	Ok(json!({
		"path": shorten(&dir),
		"parent": dir.parent().map(shorten),
		"crumbs": crumbs(&dir),
		"entries": entries.into_iter().map(|e| e.2).collect::<Vec<_>>(),
		"more": more,
	}))
}

/// Each folder from the top down to `dir`, for the path bar: the home folder is one step, `~`.
fn crumbs(dir: &Path) -> Vec<Value> {
	let home = home();
	let mut out = Vec::new();
	let mut at = Some(dir);
	while let Some(p) = at {
		if home.as_deref() == Some(p) {
			out.push(json!({ "name": "Home", "path": "~" }));
			break;
		}
		let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| p.display().to_string());
		out.push(json!({ "name": name, "path": shorten(p) }));
		at = p.parent();
	}
	out.reverse();
	out
}

/// Where the chooser starts from: the home folder and its usual folders, then the computer's disks.
pub fn places() -> Value {
	let mut usual = Vec::new();
	if let Some(home) = home() {
		usual.push(json!({ "name": "Home", "path": "~", "kind": "home" }));
		for (name, kind) in [("Desktop", "desktop"), ("Documents", "documents"), ("Downloads", "downloads"), ("Pictures", "pictures"), ("Music", "music"), ("Movies", "movies"), ("Videos", "movies"), ("Developer", "code"), ("Code", "code"), ("Projects", "code")] {
			if home.join(name).is_dir() {
				usual.push(json!({ "name": name, "path": shorten(&home.join(name)), "kind": kind }));
			}
		}
	}
	let mut disks = Vec::new();
	match std::env::consts::OS {
		"windows" => {
			for letter in b'A'..=b'Z' {
				let root = format!("{}:\\", letter as char);
				if Path::new(&root).is_dir() {
					disks.push(json!({ "name": format!("{}:", letter as char), "path": root, "kind": "disk" }));
				}
			}
		}
		os => {
			disks.push(json!({ "name": if os == "macos" { "Macintosh HD".to_string() } else { "Computer".to_string() }, "path": "/", "kind": "disk" }));
			let mut mounts: Vec<PathBuf> = Vec::new();
			let user = std::env::var("USER").unwrap_or_default();
			let roots: Vec<PathBuf> = if os == "macos" { vec!["/Volumes".into()] } else { vec![PathBuf::from("/media").join(&user), PathBuf::from("/run/media").join(&user), "/mnt".into()] };
			for root in roots {
				for e in std::fs::read_dir(&root).into_iter().flatten().flatten() {
					let p = e.path();
					// on a Mac the start-up disk is in /Volumes too, as a link to /
					if p.is_dir() && std::fs::canonicalize(&p).ok().as_deref() != Some(Path::new("/")) {
						mounts.push(p);
					}
				}
			}
			for p in mounts.into_iter().take(20) {
				disks.push(json!({ "name": p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(), "path": p.display().to_string(), "kind": "disk" }));
			}
		}
	}
	json!({ "places": usual, "disks": disks, "os": std::env::consts::OS, "sep": std::path::MAIN_SEPARATOR.to_string() })
}

/// A new folder inside one the person is looking at, from the chooser's New folder.
pub fn make_folder(parent: &str, name: &str) -> ZResult<Value> {
	let name = name.trim();
	if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) || name.chars().count() > 200 {
		return Err(ZError::invalid("A folder's name is a plain name, without slashes"));
	}
	let dir = expand(parent)?;
	let made = dir.join(name);
	if made.exists() {
		return Err(ZError::invalid(format!("{} is there already", shorten(&made))));
	}
	std::fs::create_dir(&made).map_err(|e| match e.kind() {
		std::io::ErrorKind::PermissionDenied => ZError::no_capability(format!("This computer does not let ZimmoOS make a folder in {}", shorten(&dir))),
		_ => ZError::invalid(format!("The folder could not be made: {e}")),
	})?;
	Ok(json!({ "path": shorten(&made) }))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn lists_folders_first_and_hides_dots() {
		let base = std::env::temp_dir().join(format!("zimmo-machine-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&base);
		std::fs::create_dir_all(base.join("b-folder")).unwrap();
		std::fs::create_dir_all(base.join(".secret")).unwrap();
		std::fs::write(base.join("a-file.txt"), "hi").unwrap();
		let all = list(base.to_str().unwrap(), true, false).unwrap();
		let names: Vec<&str> = all["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
		assert_eq!(names, ["b-folder", "a-file.txt"]);
		let dirs = list(base.to_str().unwrap(), false, true).unwrap();
		let names: Vec<&str> = dirs["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
		assert_eq!(names, [".secret", "b-folder"]);
		assert!(list(base.join("a-file.txt").to_str().unwrap(), true, false).is_err());
		assert!(expand("relative/path").is_err());
		assert!(expand(&format!("{}/../x", base.display())).is_err());
		make_folder(base.to_str().unwrap(), "made").unwrap();
		assert!(base.join("made").is_dir());
		assert!(make_folder(base.to_str().unwrap(), "a/b").is_err());
		let _ = std::fs::remove_dir_all(&base);
	}
}
