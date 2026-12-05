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
fn parse(folder: &str, file: &str) -> Option<Skill> {
	let rest = file.strip_prefix("---\n")?;
	let (head, text) = rest.split_once("\n---\n")?;
	let field = |key: &str| head.lines().find_map(|line| line.strip_prefix(&format!("{key}:")).map(|v| v.trim().to_string()));
	let name = field("name").filter(|n| n == folder)?;
	Some(Skill { name, description: field("description").unwrap_or_default(), text: text.trim_start().to_string() })
}

/// One skill by its name.
pub fn one(install: &Path, name: &str) -> Option<Skill> {
	if !name_ok(name) {
		return None;
	}
	parse(name, &std::fs::read_to_string(plugin(install).join("skills").join(name).join("SKILL.md")).ok()?)
}

/// Every skill of this install, the index first, the rest by name.
pub fn all(install: &Path) -> Vec<Skill> {
	let mut names: Vec<String> = std::fs::read_dir(plugin(install).join("skills")).map(|read| read.filter_map(Result::ok).filter(|e| e.path().is_dir()).map(|e| e.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default();
	names.sort_by_key(|name| (name != INDEX, name.clone()));
	names.iter().filter_map(|name| one(install, name)).collect()
}

pub fn bind(r: &mut Registry) {
	r.sync("skill_list", list);
	r.sync("skill_read", read);
}

fn list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	let skills: Vec<Value> = all(&inner.install).iter().map(|s| json!({ "name": s.name, "description": s.description })).collect();
	Ok(json!({ "skills": skills, "first": INDEX, "read": "skill_read { name }" }))
}

fn read(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let name = args.opt_s("name").unwrap_or(INDEX).trim().trim_start_matches("zimmo:");
	let Some(skill) = one(&inner.install, name) else {
		let names: Vec<String> = all(&inner.install).into_iter().map(|s| s.name).collect();
		return Err(ZError::not_found(format!("There is no skill \"{}\". There are: {}", crate::util::clip(name, 60), names.join(", "))));
	};
	Ok(json!({ "name": skill.name, "description": skill.description, "text": skill.text }))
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
