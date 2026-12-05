//! Which files of an app's folder are its version (spec §3.1).
//!
//! A version is what runs, not what it was built with. Reading a folder, in this order:
//!
//!   1. names that start with a dot, and a short fixed list of package folders (`NEVER`), are
//!      never part of it
//!   2. what the folder's own `.gitignore` leaves out stays out (the rule file agents and people
//!      already know how to write; only the one at the top of the folder is read)
//!   3. `"sync": { "leave": [...] }` in the manifest says the same, for a folder with no .gitignore
//!
//! Everything that asks "what is this app" reads the folder through `files`: installing it, its
//! version's fingerprint, the copy kept of each version, and what travels when apps sync
//! (cloud/apps.rs). So a packages folder is neither installed, nor part of a version, nor sent.

use crate::util::Rec;
use regex::Regex;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Folders of packages and build output, at any depth: set up on each machine, never carried.
pub const NEVER: [&str; 4] = ["node_modules", "venv", "__pycache__", "target"];

struct Rule {
	fits: Regex,
	/// A line starting with `!`: what fits it is kept after all.
	keep: bool,
	/// A line ending in `/`: folders only.
	folder: bool,
}

pub struct Leave {
	rules: Vec<Rule>,
}

/// One line of a .gitignore as a rule. Git's own reading, for what apps use of it: `#` comments,
/// `!` to keep, a trailing `/` for folders, a `/` elsewhere ties the line to the top of the folder,
/// `*` and `?` within a name, `**` across folders.
fn rule(line: &str) -> Option<Rule> {
	let line = line.trim_end();
	if line.is_empty() || line.starts_with('#') {
		return None;
	}
	let (keep, line) = match line.strip_prefix('!') {
		Some(rest) => (true, rest),
		None => (false, line),
	};
	let (folder, line) = match line.strip_suffix('/') {
		Some(rest) => (true, rest),
		None => (false, line),
	};
	let tied = line.contains('/');
	let line = line.trim_start_matches('/');
	if line.is_empty() {
		return None;
	}
	let mut pattern = String::from(if tied { "^" } else { "^(?:.*/)?" });
	let chars: Vec<char> = line.chars().collect();
	let mut i = 0;
	while i < chars.len() {
		match chars[i] {
			'*' if chars.get(i + 1) == Some(&'*') => {
				// `**/` any folders, or none; `/**` everything inside
				if chars.get(i + 2) == Some(&'/') {
					pattern.push_str("(?:.*/)?");
					i += 3;
				} else {
					pattern.push_str(".*");
					i += 2;
				}
				continue;
			}
			'*' => pattern.push_str("[^/]*"),
			'?' => pattern.push_str("[^/]"),
			c => pattern.push_str(&regex::escape(&c.to_string())),
		}
		i += 1;
	}
	pattern.push('$');
	Some(Rule { fits: Regex::new(&pattern).ok()?, keep, folder })
}

impl Leave {
	/// The rules of one app folder: its .gitignore, then its manifest's `sync.leave`.
	pub fn of(dir: &Path) -> Leave {
		let mut lines: Vec<String> = std::fs::read_to_string(dir.join(".gitignore")).map(|text| text.lines().map(str::to_string).collect()).unwrap_or_default();
		let manifest: Value = std::fs::read_to_string(dir.join("manifest.json")).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null);
		lines.extend(manifest["sync"].strings("leave"));
		Leave { rules: lines.iter().filter_map(|line| rule(line)).collect() }
	}

	/// Is this file or folder, by its place in the app's folder ("lib/x.js"), left out of the version?
	pub fn out(&self, rel: &str, folder: bool) -> bool {
		let name = rel.rsplit('/').next().unwrap_or(rel);
		if name.starts_with('.') || (folder && NEVER.contains(&name)) {
			return true;
		}
		// the manifest is the app: no rule takes it out
		if rel == "manifest.json" {
			return false;
		}
		let mut out = false;
		for rule in &self.rules {
			if (!rule.folder || folder) && rule.fits.is_match(rel) {
				out = !rule.keep;
			}
		}
		out
	}
}

/// What an app's folder holds as a version.
pub struct Version {
	/// Every file of it: its place in the folder with `/` between names, and where it is on disk.
	/// In the order the version's fingerprint reads them.
	pub files: Vec<(String, PathBuf)>,
	/// What was left out by a rule, for telling whoever installs it (dot names are not told).
	pub left: Vec<String>,
}

/// Reads an app's folder as a version. Links are not followed: a link in a package may point at
/// anything on this machine.
pub fn files(dir: &Path) -> Version {
	fn walk(root: &Path, dir: &Path, at: &str, leave: &Leave, version: &mut Version) {
		let Ok(read) = std::fs::read_dir(dir) else { return };
		let mut entries: Vec<_> = read.filter_map(Result::ok).collect();
		entries.sort_by_key(|e| e.file_name());
		for entry in entries {
			let name = entry.file_name().to_string_lossy().to_string();
			let Ok(kind) = entry.file_type() else { continue };
			if kind.is_symlink() {
				continue;
			}
			let rel = if at.is_empty() { name.clone() } else { format!("{at}/{name}") };
			if leave.out(&rel, kind.is_dir()) {
				if !name.starts_with('.') {
					version.left.push(rel);
				}
				continue;
			}
			if kind.is_dir() {
				walk(root, &entry.path(), &rel, leave, version);
			} else {
				version.files.push((rel, entry.path()));
			}
		}
	}
	let mut version = Version { files: vec![], left: vec![] };
	walk(dir, dir, "", &Leave::of(dir), &mut version);
	version
}

/// Copies a version's files to another folder, which is made.
pub fn copy(version: &Version, to: &Path) -> std::io::Result<()> {
	std::fs::create_dir_all(to)?;
	for (rel, from) in &version.files {
		let dest = to.join(rel);
		if let Some(parent) = dest.parent() {
			std::fs::create_dir_all(parent)?;
		}
		std::fs::copy(from, dest)?;
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn folder(name: &str, files: &[(&str, &str)]) -> PathBuf {
		let dir = std::env::temp_dir().join(format!("zleave-{name}-{}", crate::util::id("", 4)));
		for (rel, text) in files {
			let file = dir.join(rel);
			std::fs::create_dir_all(file.parent().unwrap()).unwrap();
			std::fs::write(file, text).unwrap();
		}
		dir
	}

	#[test]
	fn a_version_is_what_runs_not_what_it_was_built_with() {
		let dir = folder(
			"rules",
			&[
				("manifest.json", r#"{ "id": "you.fit", "name": "Fit", "sync": { "leave": ["cache/", "*.log"] } }"#),
				("index.html", "<p>"),
				("lib/draw.js", "1"),
				("lib/node_modules/x/index.js", "1"),
				("node_modules/y/index.js", "1"),
				("venv/bin/python", "1"),
				("__pycache__/a.pyc", "1"),
				(".env", "SECRET=1"),
				(".gitignore", "# built\n/dist/\nnotes/*.txt\n!notes/keep.txt\n**/tmp\ndocs/**/draft.md\n"),
				("dist/out.js", "1"),
				("src/dist/kept.js", "1"),
				("notes/a.txt", "1"),
				("notes/keep.txt", "1"),
				("notes/deep/b.txt", "1"),
				("a/tmp/x", "1"),
				("docs/one/two/draft.md", "1"),
				("docs/final.md", "1"),
				("cache/big.bin", "1"),
				("run.log", "1"),
			],
		);
		let version = files(&dir);
		let names: Vec<&str> = version.files.iter().map(|(rel, _)| rel.as_str()).collect();
		assert_eq!(names, vec!["docs/final.md", "index.html", "lib/draw.js", "manifest.json", "notes/deep/b.txt", "notes/keep.txt", "src/dist/kept.js"]);
		// (in the order the folder is read: by name, folder by folder; dot names are not told)
		assert_eq!(version.left, vec!["__pycache__", "a/tmp", "cache", "dist", "docs/one/two/draft.md", "lib/node_modules", "node_modules", "notes/a.txt", "run.log", "venv"]);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn the_manifest_is_never_left_out_and_a_file_named_like_a_packages_folder_stays() {
		let dir = folder("manifest", &[("manifest.json", r#"{ "id": "you.x", "name": "X", "sync": { "leave": ["*.json", "target"] } }"#), ("data.json", "1"), ("venv", "a file, not a folder"), ("target", "also a file")]);
		let version = files(&dir);
		let names: Vec<&str> = version.files.iter().map(|(rel, _)| rel.as_str()).collect();
		assert_eq!(names, vec!["manifest.json", "venv"], "target is left by the manifest's own line, venv the file stays");
		let _ = std::fs::remove_dir_all(dir);
	}
}
