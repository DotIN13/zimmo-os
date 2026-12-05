//! Apps as packages an agent or the person writes, and the parts of stateful pages (spec §3.1, §3.3).
//!
//! Three things live here, in the order a package meets them:
//!
//!   installing   `app_write`: an app's folder is copied into ~/Apps with its capabilities cut to its
//!                author's (S1). What is copied is its version (`packages/leave.rs`): packages
//!                folders and what its .gitignore names stay behind
//!   parts        one small module that draws one kind of node of a .jui spec. It lives in its
//!                author's catalog (agent/<name>), is versioned by commit like an app, and runs only
//!                inside a window's sandboxed frame, so what it can reach is what that frame can reach
//!   publishing   `packages/publish.rs`: an app's folder pushed to its repository, and fetched from
//!                one at exactly one commit
//!
//!   actions      an app's named actions are data: each is a list of operations with holes for the
//!                input, so the Core can carry one out on a file with no window open (`action_ops`)
//!
//! The app registry itself (which apps are installed, at which commit) is `apps.rs`; the tools that
//! call all of this are in `tools/apps.rs`.

use crate::apps::App;
use crate::can::{holds, Actor, Resource};
use crate::core::Inner;
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::tools::Registry;
use crate::util::{clip, now, set, Rec};
use regex::Regex;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::path::PathBuf;
use std::sync::LazyLock;
use zimmo_doc::Op;

pub mod leave;
pub mod publish;
#[path = "tools/apps.rs"]
mod tools;

/// What this part of the Core keeps between calls.
pub struct Packages {
	/// Every part, by its full name ("agent/scout/Countdown"):
	/// `{ author, commits: [{ commit, at }], current, disabled, about }`.
	pub parts: Table,
	/// Where repositories live: https://github.com, pushed with the `gh` program and the person's own
	/// GitHub login. Tests (and anyone without GitHub) point it at a folder of bare repositories
	/// instead: ZIMMO_GIT_BASE=/path/to/repos.
	pub git_base: String,
}

impl Packages {
	pub fn load(db: &Db) -> ZResult<Packages> {
		Ok(Packages { parts: Table::load(db, "part")?, git_base: std::env::var("ZIMMO_GIT_BASE").unwrap_or("https://github.com".into()) })
	}
}

pub fn bind(r: &mut Registry) {
	tools::bind(r);
}

/// A name as one safe folder name, as a browser's encodeURIComponent writes it.
pub fn encode(name: &str) -> String {
	name.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

fn re(pattern: &str) -> Regex {
	Regex::new(pattern).expect("a pattern written here")
}

static PART_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Z][A-Za-z0-9]{1,39}$"));
static PART_DEFAULT: LazyLock<Regex> = LazyLock::new(|| re(r"export\s+default"));
static PART_TREE: LazyLock<Regex> = LazyLock::new(|| re(r#"aria-|role\s*[:=]|createElement\(["'](button|label|h[1-6]|ul|li|input)"#));
static PAGE_EXPOSE: LazyLock<Regex> = LazyLock::new(|| re(r"expose\s*\("));
static PAGE_TREE: LazyLock<Regex> = LazyLock::new(|| re(r"aria-|role=|<button|<label|<h[1-6]"));
static HOLE: LazyLock<Regex> = LazyLock::new(|| re(r"\{(\$find:)?(\$?[A-Za-z0-9_]+)\}"));

// ── installing ───────────────────────────────────────────────────────────────

impl Inner {
	/// Every installed app as the shell and agents see it: what `shell.apps` carries.
	pub fn apps_summaries(&self) -> Vec<Value> {
		self.apps.list().iter().map(|a| a.summary()).collect()
	}

	/// `app_write`: copy an app folder into ~/Apps, with its capabilities cut to its author's (S1).
	pub fn packages_install(&mut self, actor: &Actor, folder: &str, task: Option<&str>) -> ZResult<Value> {
		self.must(actor, "file.read", &Resource::path(folder))?;
		if !folder.ends_with(".app") || !self.store.is_folder(folder) {
			return Err(ZError::invalid("An app is a folder ending in .app"));
		}
		let src = self.store.host(folder)?;
		let mut manifest: Value = std::fs::read_to_string(src.join("manifest.json")).ok().and_then(|text| serde_json::from_str(&text).ok()).filter(Value::is_object).ok_or_else(|| ZError::invalid("The folder needs a manifest.json that is valid JSON"))?;
		let id = manifest.s("id").to_string();
		if id.is_empty() || !manifest.b("name") {
			return Err(ZError::invalid("manifest.json needs an id and a name"));
		}
		if id.starts_with("zimmo.") {
			return Err(ZError::invalid("Ids starting with zimmo. are reserved for built-in apps"));
		}
		let existing = self.apps.get(&id);
		if existing.as_ref().is_some_and(|app| app.author.as_deref() != Some(&actor.id)) && !actor.is_person() {
			return Err(ZError::no_capability(format!("{id} was written by someone else")));
		}
		let mut warnings = vec![];
		let asked = manifest.strings("capabilities");
		let mine: Vec<String> = if actor.is_person() { asked.clone() } else { asked.iter().filter(|c| holds(&actor.capabilities, c)).cloned().collect() };
		for c in asked.iter().filter(|c| !mine.contains(c)) {
			warnings.push(format!("Capability {c} was left out: you do not hold it yourself. It would need a reach ask to the person."));
		}
		let entry_name = manifest.opt_s("entry").unwrap_or("index.html").to_string();
		let Ok(page) = std::fs::read(src.join(&entry_name)).map(|bytes| String::from_utf8_lossy(&bytes).to_string()) else {
			return Err(ZError::invalid(format!("The entry page {entry_name} is missing")));
		};
		if !PAGE_EXPOSE.is_match(&page) {
			warnings.push("The entry page never calls zimmo.expose, so agents can read this app only through its snapshot.".to_string());
		}
		if !PAGE_TREE.is_match(&page) {
			warnings.push("No accessibility tree was found in the entry page (no roles, labels, headings or buttons).".to_string());
		}
		if !manifest.b("schema") && !src.join("schema.json").exists() {
			warnings.push("No schema.json: the state is not checked and merges fall back to the path rule.".to_string());
		}
		let dest = format!("{}/Apps/{}", self.home(), folder.rsplit('/').next().unwrap_or(folder));
		let dest_host = self.store.host(&dest)?;
		// what is installed is the app's version: what it was built with stays behind, and is said
		let version = leave::files(&src);
		for left in &version.left {
			warnings.push(format!("{left} was left out: it is not part of the app's version (a packages folder, or named in its .gitignore or its manifest's sync.leave)."));
		}
		if folder != dest {
			let _ = std::fs::remove_dir_all(&dest_host);
			leave::copy(&version, &dest_host)?;
		}
		set(&mut manifest, "capabilities", json!(mine));
		set(&mut manifest, "author", actor.id.clone());
		std::fs::write(dest_host.join("manifest.json"), serde_json::to_string_pretty(&manifest)?)?;
		let before = existing.map(|app| app.commit.clone());
		self.apps.written(&self.store, &id);
		let app = self.apps.need(&id)?;
		self.tasks_record_app(task, &app.id, before.as_deref());
		let apps = self.apps_summaries();
		self.emit("shell.apps", json!({ "actor": actor.id, "task": task, "apps": apps }));
		Ok(json!({ "app": app.id, "commit": app.commit, "ref": app.app_ref(), "warnings": warnings }))
	}
}

// ── actions as data ──────────────────────────────────────────────────────────

/// A value as a browser writes it into a string.
fn as_text(v: &Value) -> String {
	match v {
		Value::String(s) => s.clone(),
		Value::Null => String::new(),
		other => other.to_string(),
	}
}

/// The place of the item with an id, anywhere in a tree of `children`, as a JSON pointer.
fn find_by_id(node: &Value, id: &str, at: &str) -> Option<String> {
	if !node.is_object() && !node.is_array() {
		return None;
	}
	if node.opt_s("id") == Some(id) {
		return Some(at.to_string());
	}
	node.list("children").iter().enumerate().find_map(|(i, kid)| find_by_id(kid, id, &format!("{at}/children/{i}")))
}

/// One of an app's named actions, run without its frame: each action in actions.json is a list of
/// operations with holes for the input, so the Core can carry it out even on a closed window.
///
/// `{name}` in a path is an input value; `{$find:name}` is the place of the item whose id is that
/// input, anywhere in a tree of `children`; `{$key}` is the key an "each" operation is at.
/// `{ "$input": name }` in a value is that input (or its `default`), `{ "$value": … }` the value an
/// "each" operation is at.
pub fn action_ops(app: &App, action: &str, input: &Value, state: Option<&Value>) -> ZResult<Vec<Op>> {
	let Some(def) = app.actions.get(action) else {
		let names = app.action_names();
		return Err(ZError::not_found(format!("{} has no action \"{action}\". It has: {}", app.name, if names.is_empty() { "none".to_string() } else { names.join(", ") })));
	};
	let Some(ops) = def.get("ops").and_then(Value::as_array) else {
		return Err(ZError::new("cannot_open", format!("\"{action}\" is carried out by the window's page: open a window on the file and use window_act")));
	};
	if let Some(schema) = def.get("input").filter(|s| !s.is_null()) {
		let problems = zimmo_doc::schema::validate(schema, input);
		if !problems.is_empty() {
			return Err(ZError::invalid(format!("\"{action}\" cannot take that input: {}", problems.iter().take(2).cloned().collect::<Vec<_>>().join("; ").replace("the state", "the input"))));
		}
	}
	let given = |name: &str| input.get(name).filter(|v| !v.is_null());
	let place = |template: &str, key: Option<&str>| -> ZResult<String> {
		let mut out = String::new();
		let mut last = 0;
		for hole in HOLE.captures_iter(template) {
			let (whole, name) = (hole.get(0).expect("a match"), &hole[2]);
			out.push_str(&template[last..whole.start()]);
			last = whole.end();
			if name == "$key" {
				out.push_str(&key.unwrap_or("undefined").replace('~', "~0").replace('/', "~1"));
			} else if hole.get(1).is_none() {
				out.push_str(&given(name).map(as_text).unwrap_or_default());
			} else if let Some(id) = given(name).map(as_text) {
				let found = state.and_then(|state| find_by_id(state, &id, "")).ok_or_else(|| ZError::not_found(format!("Nothing here has the id \"{id}\"")))?;
				out.push_str(&found);
			}
		}
		out.push_str(&template[last..]);
		Ok(out)
	};
	fn fill(v: &Value, input: &Value, each: Option<&Value>) -> Value {
		match v {
			Value::Object(o) if o.contains_key("$value") => each.cloned().unwrap_or(Value::Null),
			Value::Object(o) if o.contains_key("$input") => input.get(o["$input"].as_str().unwrap_or_default()).filter(|x| !x.is_null()).or(o.get("default").filter(|x| !x.is_null())).cloned().unwrap_or(Value::Null),
			Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), fill(x, input, each))).collect()),
			Value::Array(list) => Value::Array(list.iter().map(|x| fill(x, input, each)).collect()),
			other => other.clone(),
		}
	}
	let one = |op: &Value, key: Option<&str>, each: Option<&Value>| -> ZResult<Value> {
		let mut out = serde_json::Map::new();
		for (k, v) in op.as_object().into_iter().flatten() {
			match k.as_str() {
				"when" | "each" => {}
				"op" => drop(out.insert(k.clone(), v.clone())),
				"path" => drop(out.insert(k.clone(), json!(place(v.as_str().unwrap_or_default(), key)?))),
				_ => drop(out.insert(k.clone(), fill(v, input, each))),
			}
		}
		Ok(Value::Object(out))
	};
	let mut filled = vec![];
	for op in ops {
		if op.opt_s("when").is_some_and(|when| !when.is_empty() && input.get(when).is_none()) {
			continue;
		}
		match op.opt_s("each").filter(|e| !e.is_empty()) {
			None => filled.push(one(op, None, None)?),
			Some(each) => match given(each) {
				Some(Value::Object(items)) => {
					for (key, value) in items {
						filled.push(one(op, Some(key), Some(value))?);
					}
				}
				Some(Value::Array(items)) => {
					for (i, value) in items.iter().enumerate() {
						filled.push(one(op, Some(&i.to_string()), Some(value))?);
					}
				}
				_ => {}
			},
		}
	}
	Ok(Op::list_from_value(&Value::Array(filled))?)
}

// ── parts ────────────────────────────────────────────────────────────────────

impl Inner {
	fn parts_file(&self, name: &str, commit: &str) -> PathBuf {
		self.store.inner.join("parts").join(encode(name)).join(format!("{commit}.js"))
	}

	pub fn parts_list(&self) -> Vec<Value> {
		self.packages.parts.rows.iter().map(|(name, p)| json!({ "part": name, "author": p["author"], "commit": p["current"], "disabled": p.b("disabled"), "commits": p.list("commits").len(), "about": p.opt_s("about").unwrap_or("") })).collect()
	}

	pub fn parts_need(&self, name: &str) -> ZResult<&Value> {
		self.packages.parts.get(name).ok_or_else(|| {
			let names: Vec<&str> = self.packages.parts.rows.keys().map(String::as_str).collect();
			ZError::not_found(format!("No part \"{name}\". There are: {}", if names.is_empty() { "none".to_string() } else { names.join(", ") }))
		})
	}

	/// Writes a part into the author's own catalog; a new source is a new commit.
	pub fn parts_write(&mut self, actor: &Actor, name: &str, source: Option<&str>, about: Option<&str>) -> ZResult<Value> {
		if !PART_NAME.is_match(name) {
			return Err(ZError::invalid("A part's name is one word starting with a capital, such as Countdown"));
		}
		let Some(source) = source.filter(|s| s.encode_utf16().count() <= 200_000) else { return Err(ZError::invalid("A part needs its source, up to 200 KB")) };
		let full = format!("{}/{}/{name}", if actor.is_person() { "person" } else { "agent" }, actor.id);
		let mut warnings = vec![];
		if !PART_DEFAULT.is_match(source) {
			return Err(ZError::invalid("A part is a module with `export default function (node, api) { … }` that returns an element"));
		}
		if !PART_TREE.is_match(source) {
			warnings.push("No roles, labels or headings were found: give the part an accessibility tree.");
		}
		let commit = hex::encode(Sha1::digest(source.as_bytes()))[..7].to_string();
		let mut part = self.packages.parts.get(&full).cloned().unwrap_or(json!({ "author": actor.id, "commits": [], "current": null, "disabled": false }));
		if part.s("author") != actor.id {
			return Err(ZError::no_capability(format!("{full} was written by someone else")));
		}
		let file = self.parts_file(&full, &commit);
		if let Some(dir) = file.parent() {
			std::fs::create_dir_all(dir)?;
		}
		std::fs::write(&file, source)?;
		if !part.list("commits").iter().any(|c| c.s("commit") == commit) {
			if let Some(commits) = part["commits"].as_array_mut() {
				commits.push(json!({ "commit": commit, "at": now() }));
			}
		}
		set(&mut part, "current", commit.clone());
		if let Some(about) = about.filter(|a| !a.is_empty()) {
			set(&mut part, "about", clip(about, 120));
		}
		self.packages.parts.put(&mut self.db, &full, part);
		self.emit("shell.parts", json!({ "actor": actor.id, "part": full, "commit": commit }));
		Ok(json!({ "part": full, "commit": commit, "warnings": warnings }))
	}

	/// Goes back to an earlier commit of a part: the one named, or the one before the current.
	pub fn parts_rollback(&mut self, name: &str, commit: Option<&str>) -> ZResult<Value> {
		let part = self.parts_need(name)?;
		let commits = part.list("commits");
		let target = match commit {
			Some(c) => commits.iter().find(|x| x.s("commit") == c),
			None => commits.iter().position(|x| x.s("commit") == part.s("current")).and_then(|at| at.checked_sub(1)).and_then(|at| commits.get(at)),
		};
		let Some(target) = target.map(|t| t.s("commit").to_string()) else {
			return Err(ZError::not_found(format!("{name} has no {}", commit.map(|c| format!("commit {c}")).unwrap_or("earlier commit".into()))));
		};
		if let Some(part) = self.packages.parts.get_mut(name) {
			set(part, "current", target.clone());
		}
		self.packages.parts.save(&mut self.db, name);
		self.emit("shell.parts", json!({ "part": name, "commit": target }));
		Ok(json!({ "part": name, "commit": target }))
	}

	pub fn parts_set_disabled(&mut self, name: &str, off: bool) -> ZResult<Value> {
		self.parts_need(name)?;
		if let Some(part) = self.packages.parts.get_mut(name) {
			set(part, "disabled", off);
		}
		self.packages.parts.save(&mut self.db, name);
		self.emit("shell.parts", json!({ "part": name, "disabled": off }));
		Ok(json!({ "part": name, "disabled": off }))
	}

	/// A part's module on disk, by its full name ("agent/scout/Countdown"): its current commit. None
	/// when there is no such part or it is switched off.
	pub fn parts_source(&mut self, name: &str) -> Option<PathBuf> {
		let part = self.packages.parts.get(name)?;
		if part.b("disabled") {
			return None;
		}
		Some(self.parts_file(name, part.opt_s("current")?))
	}
}

#[cfg(test)]
pub(crate) mod tests {
	use super::*;
	use crate::core::Core;
	use std::path::Path;
	use std::sync::Arc;

	/// A Core on a fresh root under the system's scratch folder, with Ana set up and the agents Scout
	/// (who holds the web and backends) and Echo made. The folder is removed when this goes.
	pub(crate) struct World {
		pub core: Arc<Core>,
		pub dir: PathBuf,
	}

	impl Drop for World {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.dir);
		}
	}

	impl World {
		pub fn new(name: &str) -> World {
			let dir = std::env::temp_dir().join(format!("zpkg-{name}-{}", crate::util::id("", 4)));
			let install = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
			std::fs::create_dir_all(dir.join("root")).expect("a scratch folder");
			let core = Core::open(&dir.join("root"), &install).expect("a Core");
			core.with(|inner| {
				inner.sessions_setup("Ana", "open sesame", None).expect("an account");
				inner.sessions_create_agent(crate::sessions::NewAgent { name: "Scout", capabilities: vec!["net:*".to_string(), "backend.run".to_string()], ..Default::default() }).expect("Scout");
				inner.sessions_create_agent(crate::sessions::NewAgent { name: "Echo", ..Default::default() }).expect("Echo");
			});
			World { core, dir }
		}

		pub fn person(&self) -> Actor {
			self.core.with(|inner| inner.actor("ana").expect("Ana"))
		}

		pub fn agent(&self, id: &str) -> Actor {
			self.core.with(|inner| inner.actor(id).expect("an agent"))
		}

		/// Writes a file under the person's home straight to disk.
		pub fn write(&self, zpath: &str, content: &str) {
			let file = self.core.with(|inner| inner.store.host(zpath)).expect("a path of the person's");
			std::fs::create_dir_all(file.parent().expect("a folder")).expect("folders");
			std::fs::write(file, content).expect("a file");
		}

		/// Scout's app folder with a manifest and an entry page, installed by Scout.
		pub fn install(&self, name: &str, id: &str, manifest_more: Value) -> Value {
			let folder = format!("~/Agents/scout/{name}.app");
			let mut manifest = json!({ "id": id, "name": name, "opens": [{ "ext": format!(".{name}"), "role": "edit" }], "capabilities": [] });
			for (k, v) in manifest_more.as_object().into_iter().flatten() {
				manifest[k] = v.clone();
			}
			self.write(&format!("{folder}/manifest.json"), &manifest.to_string());
			self.write(&format!("{folder}/index.html"), "<h1>App</h1><button>Go</button><script>zimmo.expose({})</script>");
			let scout = self.agent("scout");
			self.core.with(|inner| {
				let folder = inner.store.norm(&folder).expect("a path");
				inner.packages_install(&scout, &folder, None).expect("installed")
			})
		}
	}

	#[test]
	fn an_app_is_installed_with_its_capabilities_cut_to_its_authors() {
		let world = World::new("install");
		let out = world.install("tram", "github.com/scout/tram", json!({ "capabilities": ["net:*", "fs.write:/Users/ana/Documents"] }));
		assert_eq!(out.s("app"), "github.com/scout/tram");
		assert_eq!(out.list("warnings").len(), 2, "one capability left out, and no schema: {out}");
		assert!(out.list("warnings")[0].as_str().unwrap().starts_with("Capability fs.write:/Users/ana/Documents was left out"));
		world.core.with(|inner| {
			let app = inner.apps.need("github.com/scout/tram").unwrap();
			assert_eq!(app.capabilities, vec!["net:*"]);
			assert_eq!(app.author.as_deref(), Some("scout"));
			assert_eq!(app.folder, "/Users/ana/Apps/tram.app");
		});
		// someone else's app is not overwritten, and the reserved prefix stays reserved
		let echo = world.agent("echo");
		world.write("~/Agents/echo/tram.app/manifest.json", r#"{ "id": "github.com/scout/tram", "name": "Mine now" }"#);
		world.write("~/Agents/echo/tram.app/index.html", "<p>x</p>");
		world.write("~/Agents/echo/z.app/manifest.json", r#"{ "id": "zimmo.fake", "name": "Fake" }"#);
		world.core.with(|inner| {
			assert_eq!(inner.packages_install(&echo, "/Users/ana/Agents/echo/tram.app", None).unwrap_err().code, "no_capability");
			assert_eq!(inner.packages_install(&echo, "/Users/ana/Agents/echo/z.app", None).unwrap_err().message, "Ids starting with zimmo. are reserved for built-in apps");
			assert_eq!(inner.packages_install(&echo, "/Users/ana/Agents/echo", None).unwrap_err().message, "An app is a folder ending in .app");
		});
	}

	#[test]
	fn an_action_is_operations_with_holes_for_the_input() {
		let world = World::new("actions");
		world.write(
			"~/Agents/scout/list.app/actions.json",
			&json!({
				"rename": { "input": { "type": "object", "properties": { "title": { "type": "string" } }, "required": ["title"] }, "ops": [{ "op": "replace", "path": "/title", "value": { "$input": "title" } }] },
				"style": { "ops": [{ "when": "color", "op": "replace", "path": "/color", "value": { "$input": "color" } }, { "when": "size", "op": "replace", "path": "/size", "value": { "$input": "size" } }] },
				"check": { "ops": [{ "op": "replace", "path": "{$find:id}/done", "value": { "$input": "done", "default": true } }] },
				"set": { "ops": [{ "each": "fields", "op": "add", "path": "/data/{$key}", "value": { "wrapped": { "$value": true } } }] },
				"at": { "ops": [{ "op": "remove", "path": "/items/{index}" }] },
				"crop": { "page": true },
			})
			.to_string(),
		);
		world.install("list", "github.com/scout/list", json!({}));
		let app = world.core.with(|inner| inner.apps.need("github.com/scout/list").unwrap());
		let state = json!({ "id": "root", "children": [{ "id": "a" }, { "id": "b", "children": [{ "id": "c", "done": false }] }] });
		let ops = |action: &str, input: Value| action_ops(&app, action, &input, Some(&state)).map(|ops| Op::list_to_value(&ops));
		assert_eq!(ops("rename", json!({ "title": "Trip" })).unwrap(), json!([{ "op": "replace", "path": "/title", "value": "Trip" }]));
		assert_eq!(ops("rename", json!({})).unwrap_err().message, "\"rename\" cannot take that input: the input is missing \"title\"");
		assert_eq!(ops("style", json!({ "size": 14 })).unwrap(), json!([{ "op": "replace", "path": "/size", "value": 14 }]), "an operation whose `when` input is absent is left out");
		assert_eq!(ops("check", json!({ "id": "c" })).unwrap(), json!([{ "op": "replace", "path": "/children/1/children/0/done", "value": true }]));
		assert_eq!(ops("check", json!({ "id": "z" })).unwrap_err().message, "Nothing here has the id \"z\"");
		assert_eq!(ops("set", json!({ "fields": { "a/b": 1, "n~": "x" } })).unwrap(), json!([{ "op": "add", "path": "/data/a~1b", "value": { "wrapped": 1 } }, { "op": "add", "path": "/data/n~0", "value": { "wrapped": "x" } }]));
		assert_eq!(ops("at", json!({ "index": 2 })).unwrap(), json!([{ "op": "remove", "path": "/items/2" }]));
		assert_eq!(ops("crop", json!({})).unwrap_err().code, "cannot_open");
		assert_eq!(ops("fly", json!({})).unwrap_err().message, "list has no action \"fly\". It has: rename, style, check, set, at, crop");
	}

	#[test]
	fn a_part_is_versioned_by_commit_switched_off_and_rolled_back() {
		let world = World::new("parts");
		let (scout, echo) = (world.agent("scout"), world.agent("echo"));
		world.core.with(|inner| {
			assert!(inner.parts_write(&scout, "Meter", Some("function x() {}"), None).unwrap_err().message.contains("export default"));
			assert_eq!(inner.parts_write(&scout, "meter", Some("export default 1"), None).unwrap_err().code, "invalid_state");
			let one = inner.parts_write(&scout, "Meter", Some(r#"export default (node, api) => api.h("div", { role: "meter" })"#), Some("A bar for a number")).unwrap();
			assert_eq!(one.s("part"), "agent/scout/Meter");
			assert!(one.list("warnings").is_empty());
			let two = inner.parts_write(&scout, "Meter", Some("export default (node, api) => api.h(\"div\")"), None).unwrap();
			assert_ne!(two.s("commit"), one.s("commit"));
			assert_eq!(two.list("warnings").len(), 1, "no roles: a warning");
			let file = inner.parts_source("agent/scout/Meter").unwrap();
			assert!(std::fs::read_to_string(&file).unwrap().contains("api.h(\"div\")"), "the frame loads the current commit");
			// back one commit; and there is nothing before the first
			assert_eq!(inner.parts_rollback("agent/scout/Meter", None).unwrap().s("commit"), one.s("commit"));
			assert_eq!(inner.parts_rollback("agent/scout/Meter", None).unwrap_err().message, "agent/scout/Meter has no earlier commit");
			assert_eq!(inner.parts_rollback("agent/scout/Meter", Some("abc")).unwrap_err().message, "agent/scout/Meter has no commit abc");
			assert!(std::fs::read_to_string(inner.parts_source("agent/scout/Meter").unwrap()).unwrap().contains("role: \"meter\""));
			// only its author (or the person) may switch it off: the table's "own" rule
			let owner = inner.parts_need("agent/scout/Meter").unwrap().s("author").to_string();
			assert_eq!(inner.must(&echo, "app.disable", &Resource::owner(owner.clone())).unwrap_err().code, "no_capability");
			assert!(inner.must(&scout, "app.disable", &Resource::owner(owner)).is_ok());
			inner.parts_set_disabled("agent/scout/Meter", true).unwrap();
			assert!(inner.parts_source("agent/scout/Meter").is_none(), "switched off, it loads nowhere");
			assert_eq!(inner.parts_list(), vec![json!({ "part": "agent/scout/Meter", "author": "scout", "commit": one["commit"], "disabled": true, "commits": 2, "about": "A bar for a number" })]);
			assert_eq!(inner.parts_need("agent/echo/None").unwrap_err().message, "No part \"agent/echo/None\". There are: agent/scout/Meter");
		});
		// parts are kept: a Core opened again on the same root has them
		let again = Core::open(&world.core.root, &world.core.install).unwrap();
		assert_eq!(again.with(|inner| inner.parts_list().len()), 1);
	}
}
