//! Skills: what an agent reads to work well on this desktop (spec §10.5).
//!
//! A skill is a folder under `system/plugin/skills/` with one file, SKILL.md: a few lines at its
//! head (its name, and a description that says when to read it), then the guide itself. One of
//! them, `desktop`, is the index: how to help the person, and which skill to read for what.
//!
//! Every agent gets the same skills, each by the way its kind of agent reads:
//!
//!   a worker        a Claude session the Core runs: the folder is a plugin of its session
//!                   (`system/plugin`), so the skills are listed to it and read with its own Skill
//!                   tool, as `zimmo:<name>` (agents/session.rs)
//!   any agent       through the Core's door: the tools here, `skill_list` and `skill_read`, the
//!                   resources `zimmo://skill/<name>`, and the index named in what an agent is
//!                   told when it connects (mcp.rs)
//!
//! The files are the one source: `app_guide` answers the skill `app-creation` with the starter
//! app's files beside it (tools/apps.rs).
//!
//! **Apps bring skills too** (spec §3.7): an app's manifest names a folder of them (`"skills":
//! "skills"`), laid out the same way. They are listed and read beside the system's, each saying
//! which app it comes from and who made that app. An app's skill is named after the app (the
//! Canvas's are `canvas-…`), so it can never stand in for a system skill or another app's. A
//! skill may keep more pages beside its SKILL.md (`guide/screens.md`): `skill_read { name, page }`
//! reads one, and the skill lists them.

use super::{Ctx, Registry};
use crate::can::Actor;
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::util::Rec;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The skill every agent is pointed at first.
pub const INDEX: &str = "desktop";

pub struct Skill {
	pub name: String,
	/// The app it comes from, and who made that app; None for the system's own.
	pub app: Option<(String, String)>,
	/// Its folder, for the pages kept beside SKILL.md.
	pub dir: PathBuf,
	/// When to read it, in a sentence or two.
	pub description: String,
	/// The guide, without the lines at its head.
	pub text: String,
}

/// The plugin the skills are in: what a worker's session is given whole.
pub fn plugin(install: &Path) -> PathBuf {
	install.join("system").join("plugin")
}

fn name_ok(name: &str) -> bool {
	!name.is_empty() && name.len() <= 60 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// One skill's file, read: the `name` and `description` between the two `---` lines, then the guide.
#[cfg(test)]
fn parse(folder: &str, file: &str) -> Option<Skill> {
	parse_in(folder, file, PathBuf::new())
}

fn parse_in(folder: &str, file: &str, dir: PathBuf) -> Option<Skill> {
	let rest = file.strip_prefix("---\n")?;
	let (head, text) = rest.split_once("\n---\n")?;
	let field = |key: &str| head.lines().find_map(|line| line.strip_prefix(&format!("{key}:")).map(|v| v.trim().to_string()));
	let name = field("name").filter(|n| n == folder)?;
	Some(Skill { name, app: None, dir, description: field("description").unwrap_or_default(), text: text.trim_start().to_string() })
}

/// One skill by its name.
pub fn one(install: &Path, name: &str) -> Option<Skill> {
	if !name_ok(name) {
		return None;
	}
	let dir = plugin(install).join("skills").join(name);
	parse_in(name, &std::fs::read_to_string(dir.join("SKILL.md")).ok()?, dir)
}

/// Every skill of this install, the index first, the rest by name.
pub fn all(install: &Path) -> Vec<Skill> {
	let mut names: Vec<String> = std::fs::read_dir(plugin(install).join("skills")).map(|read| read.filter_map(Result::ok).filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default();
	names.sort_by_key(|name| (name != INDEX, name.clone()));
	names.iter().filter_map(|name| one(install, name)).collect()
}

/// What an app's skills must be named after: the last part of its id ("zimmo.canvas" is "canvas").
fn app_slug(id: &str) -> String {
	id.rsplit('.').next().unwrap_or(id).to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// The skills one app brings: its manifest's `skills` folder, each named after the app.
fn of_app(app: &crate::apps::App) -> Vec<Skill> {
	let Some(folder) = app.manifest.opt_s("skills").filter(|f| !f.is_empty() && !f.contains("..") && !f.starts_with('/')) else { return vec![] };
	let base = app.dir.join(folder);
	let prefix = format!("{}-", app_slug(&app.id));
	let mut names: Vec<String> = std::fs::read_dir(&base).map(|read| read.filter_map(Result::ok).filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default();
	names.sort();
	let by = app.author.clone().unwrap_or_else(|| "the person".into());
	names
		.into_iter()
		.filter(|name| name_ok(name) && name.starts_with(&prefix))
		.filter_map(|name| {
			let dir = base.join(&name);
			let mut skill = parse_in(&name, &std::fs::read_to_string(dir.join("SKILL.md")).ok()?, dir)?;
			skill.app = Some((app.name.clone(), by.clone()));
			Some(skill)
		})
		.collect()
}

/// The names of the skills an app brings, for its actions' answer to point at.
pub fn names_of_app(app: &crate::apps::App) -> Vec<String> {
	of_app(app).into_iter().map(|s| s.name).collect()
}

/// Every skill an agent can read here: the system's (the index first), then each app's.
pub fn every(inner: &Inner) -> Vec<Skill> {
	let mut out = all(&inner.install);
	let mut apps = inner.apps.list();
	apps.sort_by(|a, b| a.id.cmp(&b.id));
	for app in apps.iter().filter(|a| !a.disabled) {
		for skill in of_app(app) {
			if !out.iter().any(|s| s.name == skill.name) {
				out.push(skill);
			}
		}
	}
	out
}

/// One skill by its name, the system's or an app's.
pub fn find(inner: &Inner, name: &str) -> Option<Skill> {
	one(&inner.install, name).or_else(|| every(inner).into_iter().find(|s| s.name == name))
}

/// The pages kept beside a skill's SKILL.md, as `skill_read { name, page }` names them.
fn pages(dir: &Path) -> Vec<String> {
	let mut out = vec![];
	let mut walk = vec![(dir.to_path_buf(), String::new())];
	while let Some((at, rel)) = walk.pop() {
		for e in std::fs::read_dir(&at).into_iter().flatten().filter_map(Result::ok) {
			let name = e.file_name().to_string_lossy().to_string();
			let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
			if e.path().is_dir() && rel.is_empty() && name_ok(&name) {
				walk.push((e.path(), path));
			} else if name.ends_with(".md") && name != "SKILL.md" {
				out.push(path);
			}
		}
	}
	out.sort();
	out
}

/// A page's name is plain: one folder at most, lower case, ending in .md.
fn page_ok(file: &str) -> bool {
	let parts: Vec<&str> = file.split('/').collect();
	file.ends_with(".md") && parts.len() <= 2 && parts.iter().all(|p| name_ok(p.trim_end_matches(".md")))
}

pub fn bind(r: &mut Registry) {
	r.sync("skill_list", list);
	r.sync("skill_read", read);
}

fn list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	let skills: Vec<Value> = every(inner)
		.iter()
		.map(|s| match &s.app {
			Some((app, by)) => json!({ "name": s.name, "description": s.description, "app": app, "madeBy": by }),
			None => json!({ "name": s.name, "description": s.description }),
		})
		.collect();
	Ok(json!({ "skills": skills, "first": INDEX, "read": "skill_read { name }, and skill_read { name, page } for a page it lists" }))
}

fn read(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let name = args.opt_s("name").unwrap_or(INDEX).trim().trim_start_matches("zimmo:");
	let Some(skill) = find(inner, name) else {
		let names: Vec<String> = every(inner).into_iter().map(|s| s.name).collect();
		return Err(ZError::not_found(format!("There is no skill \"{}\". There are: {}", crate::util::clip(name, 60), names.join(", "))));
	};
	if let Some(file) = args.opt_s("page").filter(|f| !f.is_empty()) {
		let listed = pages(&skill.dir);
		if !page_ok(file) || !listed.iter().any(|p| p == file) {
			return Err(ZError::not_found(format!("The skill {} has no page \"{}\". It has: {}", skill.name, crate::util::clip(file, 60), if listed.is_empty() { "none".into() } else { listed.join(", ") })));
		}
		let text = std::fs::read_to_string(skill.dir.join(file)).map_err(|_| ZError::not_found("That page could not be read"))?;
		return Ok(json!({ "name": skill.name, "page": file, "text": text }));
	}
	let mut out = json!({ "name": skill.name, "description": skill.description, "text": skill.text, "pages": pages(&skill.dir) });
	if let Some((app, by)) = &skill.app {
		out["app"] = json!(app);
		out["madeBy"] = json!(by);
	}
	Ok(out)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn install() -> PathBuf {
		Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
	}

	#[test]
	fn every_skill_reads_and_the_index_names_the_others() {
		let skills = all(&install());
		assert_eq!(skills[0].name, INDEX, "the index comes first");
		assert!(skills.len() >= 8, "{} skills", skills.len());
		for skill in &skills {
			assert!(skill.description.len() > 60 && skill.description.len() < 500, "{}: a description that says when to read it", skill.name);
			assert!(skill.text.starts_with("# "), "{}: begins with its title", skill.name);
			assert!(!skill.text.contains('\u{2014}'), "{}: no long dashes", skill.name);
			if skill.name != INDEX {
				assert!(skills[0].text.contains(&format!("| {} |", skill.name)), "the index names {}", skill.name);
			}
		}
	}

	#[test]
	fn a_skill_is_named_plainly_and_nothing_outside_the_folder_is_read() {
		for bad in ["", "../../Cargo", "desktop/SKILL", "Desktop", "a b", ".git"] {
			assert!(one(&install(), bad).is_none(), "{bad}");
		}
		assert!(parse("desktop", "no head").is_none());
		assert!(parse("desktop", "---\nname: other\ndescription: x\n---\n# T").is_none(), "a file that names another skill is not this one");
		let read = parse("x", "---\nname: x\ndescription: When to read it.\n---\n\n# Title\nwords").unwrap();
		assert_eq!((read.description.as_str(), read.text.as_str()), ("When to read it.", "# Title\nwords"));
	}

	/// Every tool a skill names is a tool there is: a guide that names one that is gone sends an agent wrong.
	#[test]
	fn the_tools_the_skills_name_exist() {
		let contract: Value = serde_json::from_str(&std::fs::read_to_string(install().join("contracts/tools.json")).unwrap()).unwrap();
		let known: Vec<&str> = contract.list("tools").iter().map(|t| t.s("name")).collect();
		let groups = ["session", "desktop", "workspace", "window", "event", "task", "chat", "account", "agent", "secret", "log", "file", "app", "part", "job", "share", "notify", "skill"];
		let word = regex::Regex::new(r"`([a-z]+_[a-z_]+)\b").unwrap();
		for skill in all(&install()) {
			for found in word.captures_iter(&skill.text) {
				let name = &found[1];
				let group = name.split('_').next().unwrap_or("");
				if groups.contains(&group) {
					assert!(known.contains(&name), "{} names the tool {name}, which there is not", skill.name);
				}
			}
		}
	}
}
