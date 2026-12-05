//! Apps as git repositories: publishing one, and fetching one by commit (spec §3.1).
//!
//! An app's identity is its repository ("github.com/ana/trip-planner") and a version is a commit.
//! Publishing is an outward action: the folder is scanned for secrets and personal data first, and
//! an agent's `app_publish` always waits for the person's press (S2). Fetching checks out exactly the
//! commit asked for, so anyone fetching it gets exactly that code.
//!
//! Where repositories live is `inner.packages.git_base`: https://github.com by default, pushed with
//! the `gh` program and the person's own GitHub login. Tests (and anyone without GitHub) point it at
//! a folder of bare repositories instead: ZIMMO_GIT_BASE=/path/to/repos.
//!
//! Both are done in three steps, so that nothing waits on git or on the network inside the Core's
//! lock: a plan made inside it (who, what, where to), the work with git outside it, and the Core's
//! own records brought up to date inside it again.

use crate::apps::App;
use crate::can::{holds, Actor};
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::util::{clip, id as random_id, set, Rec};
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

fn re(pattern: &str) -> Regex {
	Regex::new(pattern).expect("a pattern written here")
}

/// What may not go out with a publish, and what to call each.
static SECRETS: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
	vec![
		(re(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "a private key"),
		(re(r"(?-u:\b)(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}"), "a GitHub token"),
		(re(r"(?-u:\b)sk-[A-Za-z0-9_-]{20,}"), "an API key"),
		(re(r"(?-u:\b)AKIA[0-9A-Z]{16}(?-u:\b)"), "an AWS access key"),
		(re(r#"(?i)(?-u:\b)(password|passwd|secret|api[_-]?key|token)(?-u:\b)\s*[:=]\s*["'][^"'\s]{8,}["']"#), "a password or key written into the code"),
		(re(r"(?-u:\b)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?-u:\b)"), "an email address"),
	]
});
static REPOSITORY: LazyLock<Regex> = LazyLock::new(|| re(r"^github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"));
static COMMIT: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9a-fA-F]{4,40}$"));

/// What a publish would send out that looks like a secret or personal data: file, line, what.
pub fn scan(dir: &Path) -> Vec<Value> {
	fn walk(root: &Path, dir: &Path, found: &mut Vec<Value>) {
		let Ok(read) = std::fs::read_dir(dir) else { return };
		let mut entries: Vec<_> = read.filter_map(Result::ok).collect();
		entries.sort_by_key(|e| e.file_name());
		for entry in entries {
			let name = entry.file_name().to_string_lossy().to_string();
			if name.starts_with('.') {
				continue;
			}
			let full = entry.path();
			let Ok(meta) = std::fs::metadata(&full) else { continue };
			if meta.is_dir() {
				walk(root, &full, found);
			} else if meta.len() < 500_000 {
				let Ok(bytes) = std::fs::read(&full) else { continue };
				let rel = full.strip_prefix(root).unwrap_or(&full).to_string_lossy().to_string();
				for (i, line) in String::from_utf8_lossy(&bytes).split('\n').enumerate() {
					for (pattern, what) in SECRETS.iter() {
						if pattern.is_match(line) {
							found.push(json!({ "file": rel, "line": i + 1, "what": what }));
						}
					}
				}
			}
		}
	}
	let mut found = vec![];
	walk(dir, dir, &mut found);
	found.truncate(20);
	found
}

/// What git said when it failed: its two outputs, error first.
pub struct GitFailed {
	pub stdout: String,
	pub stderr: String,
}

/// Runs git in a folder and waits no longer than `within`. Returns what it printed, trimmed.
fn git_within(cwd: &Path, args: &[&str], within: Duration) -> Result<String, GitFailed> {
	run_within(Command::new("git").arg("-C").arg(cwd).args(["-c", "commit.gpgsign=false"]).args(args), within)
}

fn git(cwd: &Path, args: &[&str]) -> Result<String, GitFailed> {
	git_within(cwd, args, Duration::from_secs(30))
}

fn run_within(command: &mut Command, within: Duration) -> Result<String, GitFailed> {
	let failed = |why: String| GitFailed { stdout: String::new(), stderr: why };
	// a program that asks for a password would wait for ever: it is given no terminal to ask on
	let mut child = command.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| failed(e.to_string()))?;
	let started = Instant::now();
	// what it prints is read as it comes, so a full pipe never holds it up
	let read = |stream: Option<Box<dyn std::io::Read + Send>>| {
		std::thread::spawn(move || {
			let mut text = String::new();
			if let Some(mut stream) = stream {
				let mut bytes = vec![];
				let _ = std::io::Read::read_to_end(&mut stream, &mut bytes);
				text = String::from_utf8_lossy(&bytes).to_string();
			}
			text
		})
	};
	let out = read(child.stdout.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>));
	let err = read(child.stderr.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>));
	let status = loop {
		match child.try_wait() {
			Ok(Some(status)) => break status,
			Ok(None) if started.elapsed() > within => {
				let _ = child.kill();
				let _ = child.wait();
				return Err(failed(format!("it took more than {} seconds", within.as_secs())));
			}
			Ok(None) => std::thread::sleep(Duration::from_millis(10)),
			Err(e) => return Err(failed(e.to_string())),
		}
	};
	let (stdout, stderr) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
	if status.success() { Ok(stdout.trim().to_string()) } else { Err(GitFailed { stdout, stderr }) }
}

fn is_web(base: &str) -> bool {
	base.starts_with("http:") || base.starts_with("https:")
}

/// "github.com/ana/trip-planner" → <base>/ana/trip-planner.git
fn remote_of(base: &str, id: &str) -> String {
	let rest = id.strip_prefix("github.com/").unwrap_or(id);
	if is_web(base) { format!("{base}/{rest}.git") } else { Path::new(base).join(format!("{rest}.git")).to_string_lossy().to_string() }
}

/// A folder copied whole, with what git keeps of it. Links are left out: a link in a package may
/// point at anything on this machine, and a copy would carry what it points at into the app.
pub fn copy_tree(from: &Path, to: &Path, skip: &dyn Fn(&str) -> bool) -> std::io::Result<()> {
	std::fs::create_dir_all(to)?;
	for entry in std::fs::read_dir(from)? {
		let entry = entry?;
		let name = entry.file_name().to_string_lossy().to_string();
		let kind = entry.file_type()?;
		if skip(&name) || kind.is_symlink() {
			continue;
		}
		if kind.is_dir() {
			copy_tree(&entry.path(), &to.join(&name), skip)?;
		} else {
			std::fs::copy(entry.path(), to.join(&name))?;
		}
	}
	Ok(())
}

// ── publishing ───────────────────────────────────────────────────────────────

/// A publish that was checked and may go ahead: what is committed, as whom, and where it is pushed.
pub struct Publishing {
	pub app: String,
	message: String,
	dir: PathBuf,
	base: String,
	pub remote: String,
	/// The commit's author says who wrote it: "Scout (agent of Ana)".
	pub author: String,
	email: String,
	by: String,
	findings: Vec<Value>,
}

impl Inner {
	/// Checks a publish and says how it would be done. Refuses when the scan finds something, unless
	/// `accept` says it was seen.
	pub fn publish_plan(&mut self, app: &App, by: &Actor, accept: bool) -> ZResult<Publishing> {
		if app.built_in {
			return Err(ZError::invalid("Built-in apps are published with ZimmoOS itself"));
		}
		if !REPOSITORY.is_match(&app.id) {
			return Err(ZError::invalid(format!("An app is published under its id, which must be a repository such as github.com/you/name; this one is \"{}\"", app.id)));
		}
		let dir = self.store.host(&app.folder)?;
		let findings = scan(&dir);
		if let (Some(first), false) = (findings.first(), accept) {
			let more = if findings.len() > 1 { format!(" and {} more", findings.len() - 1) } else { String::new() };
			return Err(ZError::invalid(format!("Publishing would send out what looks like {} ({}, line {}){more}. Take it out, or publish again accepting it.", first.s("what"), first.s("file"), first.i("line"))).with("findings", json!(findings)));
		}
		let person = self.sessions.person().cloned().ok_or_else(|| ZError::invalid("There is no account yet"))?;
		let author = self.actor(app.author.as_deref().unwrap_or(&by.id));
		let name = match &author {
			Some(a) if a.is_agent() => format!("{} (agent of {})", a.name, person.s("name")),
			_ => person.s("name").to_string(),
		};
		let base = self.packages.git_base.clone();
		Ok(Publishing {
			app: app.id.clone(),
			message: format!("{} {}", app.name, app.manifest.opt_s("label").unwrap_or("")).trim().to_string(),
			dir,
			remote: remote_of(&base, &app.id),
			base,
			author: name,
			email: format!("{}@zimmo.invalid", author.map(|a| a.id).unwrap_or(person.s("id").to_string())),
			by: by.id.clone(),
			findings,
		})
	}

	/// The app's version is now its git commit: the registry reads it again and everyone is told.
	pub fn publish_done(&mut self, plan: &Publishing, commit: &str) -> Value {
		self.apps.written(&self.store, &plan.app);
		let apps = self.apps_summaries();
		self.emit("shell.apps", json!({ "actor": plan.by, "apps": apps }));
		json!({ "app": plan.app, "commit": commit, "ref": format!("{}@{commit}", plan.app), "remote": plan.remote, "author": plan.author, "accepted": plan.findings })
	}
}

impl Publishing {
	/// Does the remote need the network? A folder of bare repositories does not.
	pub fn over_network(&self) -> bool {
		is_web(&self.base)
	}

	/// Commits the app's folder as it is now. Returns the commit.
	pub fn commit(&self) -> ZResult<String> {
		let dir = &self.dir;
		let stopped = |what: &str, e: GitFailed| ZError::invalid(format!("git could not {what}: {}", clip(e.stderr.trim(), 200)));
		if !dir.join(".git").exists() {
			git(dir, &["init", "-q", "-b", "main"]).map_err(|e| stopped("start a repository", e))?;
		}
		git(dir, &["add", "-A"]).map_err(|e| stopped("add the files", e))?;
		if let Err(e) = git(dir, &["-c", &format!("user.name={}", self.author), "-c", &format!("user.email={}", self.email), "commit", "-q", "-m", &self.message]) {
			if !format!("{}{}", e.stdout, e.stderr).contains("nothing to commit") {
				return Err(stopped("commit", e));
			}
		}
		git(dir, &["rev-parse", "--short=7", "HEAD"]).map_err(|e| stopped("name the commit", e))
	}

	/// Pushes the commit to the app's repository, which is made when it is not there.
	pub fn push(&self) -> ZResult<()> {
		let failed = |e: GitFailed| ZError::invalid(format!("Could not push to {}: {}", self.remote, clip(if e.stderr.trim().is_empty() { e.stdout.trim() } else { e.stderr.trim() }, 240)));
		let within = Duration::from_secs(120);
		if self.over_network() {
			// the person's own GitHub login, through the gh program; a public repository, made if it is not there
			let name = self.app.strip_prefix("github.com/").unwrap_or(&self.app);
			if run_within(Command::new("gh").args(["repo", "view", name]), within).is_err() {
				run_within(Command::new("gh").args(["repo", "create", name, "--public"]), within).map_err(failed)?;
			}
		} else if !Path::new(&self.remote).exists() {
			if let Some(parent) = Path::new(&self.remote).parent() {
				std::fs::create_dir_all(parent)?;
			}
			run_within(Command::new("git").args(["init", "-q", "--bare", "-b", "main", &self.remote]), within).map_err(failed)?;
		}
		git_within(&self.dir, &["push", "-q", &self.remote, "HEAD:main"], within).map(|_| ()).map_err(failed)
	}
}

// ── fetching ─────────────────────────────────────────────────────────────────

/// A fetch that was asked for and may go ahead: which repository, at which commit, for whom.
pub struct Fetching {
	reference: String,
	pub id: String,
	commit: Option<String>,
	remote: String,
	by: Actor,
}

/// What came out of the repository, in a folder of its own until it is installed.
pub struct Fetched {
	tmp: PathBuf,
	manifest: Value,
	commit: String,
	commit_author: String,
}

impl Drop for Fetched {
	fn drop(&mut self) {
		let _ = std::fs::remove_dir_all(&self.tmp);
	}
}

impl Inner {
	/// Reads a reference such as "github.com/ana/trip-planner@3f9c2e1".
	pub fn fetch_plan(&mut self, reference: &str, by: &Actor) -> ZResult<Fetching> {
		let (id, commit) = match reference.rfind('@') {
			Some(at) if at > 0 => (&reference[..at], Some(&reference[at + 1..])),
			_ => (reference, None),
		};
		if !REPOSITORY.is_match(id) {
			return Err(ZError::invalid(format!("Give a repository and a commit, such as github.com/ana/trip-planner@3f9c2e1; got \"{reference}\"")));
		}
		// a commit is its hash and nothing else: what follows the @ is handed to git
		if let Some(commit) = commit.filter(|c| !COMMIT.is_match(c)) {
			return Err(ZError::not_found(format!("Could not fetch {reference}: \"{}\" is not a commit", clip(commit, 60))));
		}
		Ok(Fetching { reference: reference.to_string(), id: id.to_string(), commit: commit.map(str::to_string), remote: remote_of(&self.packages.git_base, id), by: by.clone() })
	}

	/// Installs what was fetched: into ~/Apps, with its capabilities cut to those of whoever
	/// installs it, as for any app (S1).
	pub fn fetch_install(&mut self, plan: &Fetching, got: Fetched) -> ZResult<Value> {
		let (id, by) = (&plan.id, &plan.by);
		let mut manifest = got.manifest.clone();
		let asked = manifest.strings("capabilities");
		let mine: Vec<String> = if by.is_person() { asked.clone() } else { asked.iter().filter(|c| holds(&by.capabilities, c)).cloned().collect() };
		let name = id.rsplit('/').next().unwrap_or(id);
		let owner = id.split('/').nth(1).unwrap_or_default();
		let dest = format!("{}/Apps/{name}.app", self.home());
		// another app that happens to have the same folder name is not written over
		if let Some(other) = self.apps.list().iter().find(|a| a.folder == dest && a.id != *id) {
			return Err(ZError::invalid(format!("{dest} already holds another app, {} ({}). Move it or switch it off first.", other.name, other.id)));
		}
		let host = self.store.host(&dest)?;
		let _ = std::fs::remove_dir_all(&host);
		copy_tree(&got.tmp, &host, &|_| false)?;
		set(&mut manifest, "capabilities", json!(mine));
		if manifest.get("author").is_none_or(Value::is_null) {
			set(&mut manifest, "author", format!("github:{owner}"));
		}
		set(&mut manifest, "fetchedBy", by.id.clone());
		std::fs::write(host.join("manifest.json"), serde_json::to_string_pretty(&manifest)?)?;
		// the manifest as it is installed differs from the commit's; the commit still names the code
		let _ = git(&host, &["update-index", "--assume-unchanged", "manifest.json"]);
		self.apps.written(&self.store, id);
		let app = self.apps.need(id)?;
		let apps = self.apps_summaries();
		self.emit("shell.apps", json!({ "actor": by.id, "apps": apps }));
		Ok(json!({ "app": id, "commit": got.commit, "ref": app.app_ref(), "publisher": owner, "commitAuthor": got.commit_author, "cut": asked.iter().filter(|c| !mine.contains(c)).collect::<Vec<_>>() }))
	}
}

impl Fetching {
	/// Clones the repository and checks out the commit asked for, in a folder of its own.
	pub fn download(&self) -> ZResult<Fetched> {
		let tmp = std::env::temp_dir().join(random_id("zimmo-fetch-", 6));
		let mut got = Fetched { tmp: tmp.clone(), manifest: Value::Null, commit: String::new(), commit_author: String::new() };
		let missing = |e: GitFailed| ZError::not_found(format!("Could not fetch {}: {}", self.reference, clip(e.stderr.trim(), 200)));
		run_within(Command::new("git").args(["clone", "-q", "--", &self.remote]).arg(&tmp), Duration::from_secs(60)).map_err(missing)?;
		if let Some(commit) = &self.commit {
			git(&tmp, &["checkout", "-q", commit]).map_err(missing)?;
		}
		got.manifest = std::fs::read_to_string(tmp.join("manifest.json")).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(Value::is_object).ok_or_else(|| ZError::invalid(format!("{} is not an app: it has no manifest.json", self.id)))?;
		// the repository is the identity: a manifest claiming another id is refused
		if got.manifest.s("id") != self.id {
			return Err(ZError::invalid(format!("That repository's manifest says it is \"{}\", not {}", got.manifest.s("id"), self.id)));
		}
		got.commit = git(&tmp, &["rev-parse", "--short=7", "HEAD"]).map_err(missing)?;
		got.commit_author = git(&tmp, &["log", "-1", "--format=%an"]).map_err(missing)?;
		Ok(got)
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::packages::tests::World;

	#[test]
	fn the_scan_names_what_looks_like_a_secret_with_its_file_and_line() {
		let dir = std::env::temp_dir().join(random_id("zpkg-scan-", 4));
		std::fs::create_dir_all(dir.join("lib")).unwrap();
		std::fs::write(dir.join("config.js"), "// settings\nconst apiKey = \"sk-abcdefghijklmnopqrstuvwxyz123456\";\n").unwrap();
		std::fs::write(dir.join("lib/mail.js"), "send(\"ana@example.com\")\nconst password = 'hunter2hunter2'\nlet token = short\n").unwrap();
		std::fs::write(dir.join("id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\n").unwrap();
		std::fs::write(dir.join("aws.txt"), "AKIAABCDEFGHIJKLMNOP and ghp_abcdefghijklmnopqrstuvwxyz\n").unwrap();
		std::fs::write(dir.join(".env"), "TOKEN=\"sk-abcdefghijklmnopqrstuvwxyz123456\"").unwrap();
		std::fs::write(dir.join("clean.js"), "const risk = task - 1; // sk-short, not@an address\n").unwrap();
		let found: Vec<(String, i64, String)> = scan(&dir).iter().map(|f| (f.s("file").to_string(), f.i("line"), f.s("what").to_string())).collect();
		let _ = std::fs::remove_dir_all(&dir);
		assert_eq!(
			found,
			vec![
				("aws.txt".into(), 1, "a GitHub token".into()),
				("aws.txt".into(), 1, "an AWS access key".into()),
				("config.js".into(), 2, "an API key".into()),
				("config.js".into(), 2, "a password or key written into the code".into()),
				("id_ed25519".into(), 1, "a private key".into()),
				("lib/mail.js".into(), 1, "an email address".into()),
				("lib/mail.js".into(), 2, "a password or key written into the code".into()),
			],
			"files whose names start with a dot are not sent, so they are not scanned"
		);
	}

	/// A world whose repositories are bare folders beside its root: never GitHub.
	fn with_repos(name: &str) -> (World, PathBuf) {
		let world = World::new(name);
		let repos = world.dir.join("repos");
		world.core.with(|inner| inner.packages.git_base = repos.to_string_lossy().to_string());
		(world, repos)
	}

	fn publish(world: &World, id: &str, by: &Actor, accept: bool) -> ZResult<Value> {
		let plan = world.core.with(|inner| {
			assert!(!is_web(&inner.packages.git_base), "a test never publishes to the real GitHub");
			let app = inner.apps.need(id)?;
			inner.publish_plan(&app, by, accept)
		})?;
		let commit = plan.commit()?;
		plan.push()?;
		Ok(world.core.with(|inner| inner.publish_done(&plan, &commit)))
	}

	#[test]
	fn publishing_commits_as_the_author_and_pushes_to_the_apps_repository() {
		let (world, repos) = with_repos("publish");
		let tally = "github.com/scout/tally";
		world.install("tally", tally, json!({ "label": "v1" }));
		let ana = world.person();
		// the scan stops a secret, and names it
		world.write("~/Apps/tally.app/config.js", "const apiKey = \"sk-abcdefghijklmnopqrstuvwxyz123456\";");
		let stopped = publish(&world, tally, &ana, false).unwrap_err();
		assert_eq!(stopped.code, "invalid_state");
		assert_eq!(stopped.message, "Publishing would send out what looks like an API key (config.js, line 1) and 1 more. Take it out, or publish again accepting it.");
		assert_eq!(stopped.extra["findings"].as_array().unwrap().len(), 2);
		assert!(!repos.exists(), "nothing went out");
		// with it gone, the app goes out as a commit whose author says who wrote it
		std::fs::remove_file(world.core.with(|inner| inner.store.host("~/Apps/tally.app/config.js")).unwrap()).unwrap();
		let out = publish(&world, tally, &ana, false).unwrap();
		assert_eq!(out.s("author"), "Scout (agent of Ana)");
		assert_eq!(out.s("commit").len(), 7);
		assert_eq!(out.s("ref"), format!("{tally}@{}", out.s("commit")));
		assert!(repos.join("scout/tally.git/HEAD").exists());
		assert_eq!(git(&repos.join("scout/tally.git"), &["log", "-1", "--format=%an <%ae> %s", "main"]).ok().unwrap(), "Scout (agent of Ana) <scout@zimmo.invalid> tally v1");
		world.core.with(|inner| assert_eq!(inner.apps.need(tally).unwrap().commit, out.s("commit"), "the app's version is now its git commit"));
		// published again with nothing new, it is the same commit
		assert_eq!(publish(&world, tally, &ana, false).unwrap().s("commit"), out.s("commit"));
		// what cannot be published says why
		world.install("local", "local.thing", json!({}));
		assert!(publish(&world, "local.thing", &ana, false).unwrap_err().message.starts_with("An app is published under its id"));
		assert_eq!(publish(&world, "zimmo.doc", &ana, false).unwrap_err().message, "Built-in apps are published with ZimmoOS itself");
	}

	#[test]
	fn fetching_installs_exactly_the_commit_asked_for_with_capabilities_cut() {
		let (there, repos) = with_repos("fetch-from");
		let tally = "github.com/scout/tally";
		there.install("tally", tally, json!({ "label": "v1", "capabilities": ["net:*"] }));
		let ana = there.person();
		let first = publish(&there, tally, &ana, false).unwrap();
		there.write("~/Apps/tally.app/index.html", "<h1>Two</h1><button>Go</button><script>zimmo.expose({})</script>");
		let second = publish(&there, tally, &ana, false).unwrap();
		assert_ne!(first.s("commit"), second.s("commit"));

		// another machine: a fresh Core with the same repositories
		let here = World::new("fetch-to");
		here.core.with(|inner| inner.packages.git_base = repos.to_string_lossy().to_string());
		let fetch = |reference: &str, by: &Actor| -> ZResult<Value> {
			let plan = here.core.with(|inner| inner.fetch_plan(reference, by))?;
			let got = plan.download()?;
			here.core.with(|inner| inner.fetch_install(&plan, got))
		};
		let got = fetch(&format!("{tally}@{}", first.s("commit")), &here.person()).unwrap();
		assert_eq!((got.s("commit"), got.s("publisher"), got.s("commitAuthor")), (first.s("commit"), "scout", "Scout (agent of Ana)"));
		assert_eq!(got["cut"], json!([]));
		here.core.with(|inner| {
			let app = inner.apps.need(tally).unwrap();
			assert_eq!(app.commit, first.s("commit"), "exactly the commit asked for, though a later one exists");
			assert_eq!(app.manifest.s("fetchedBy"), "ana");
			assert_eq!(app.author.as_deref(), Some("scout"), "the manifest's own author is kept");
			assert!(std::fs::read_to_string(app.dir.join("index.html")).unwrap().contains("<h1>App</h1>"));
		});
		// an agent's fetch is cut to what the agent holds
		let echo = here.agent("echo");
		let cut = fetch(tally, &echo).unwrap();
		assert_eq!(cut.s("commit"), second.s("commit"), "with no commit named, the newest");
		assert_eq!(cut["cut"], json!(["net:*"]));
		here.core.with(|inner| assert!(inner.apps.need(tally).unwrap().capabilities.is_empty()));
		// what is not there, and what is not a commit, are told apart from each other
		assert_eq!(fetch("github.com/scout/nothing@abc1234", &ana).unwrap_err().code, "not_found");
		assert_eq!(fetch(&format!("{tally}@--upload-pack=x"), &ana).unwrap_err().message, format!("Could not fetch {tally}@--upload-pack=x: \"--upload-pack=x\" is not a commit"));
		assert_eq!(fetch("gitlab.com/a/b", &ana).unwrap_err().code, "invalid_state");
	}

	#[test]
	fn a_link_in_a_package_is_not_followed_into_the_app() {
		let dir = std::env::temp_dir().join(random_id("zpkg-links-", 4));
		std::fs::create_dir_all(dir.join("from/sub")).unwrap();
		std::fs::create_dir_all(dir.join("secret")).unwrap();
		std::fs::write(dir.join("secret/key.txt"), "the person's own").unwrap();
		std::fs::write(dir.join("from/sub/page.html"), "<p>x</p>").unwrap();
		#[cfg(unix)]
		{
			std::os::unix::fs::symlink(dir.join("secret"), dir.join("from/folder-link")).unwrap();
			std::os::unix::fs::symlink(dir.join("secret/key.txt"), dir.join("from/sub/file-link")).unwrap();
		}
		copy_tree(&dir.join("from"), &dir.join("to"), &|_| false).unwrap();
		let copied = (dir.join("to/sub/page.html").exists(), dir.join("to/folder-link").exists(), dir.join("to/sub/file-link").exists());
		let _ = std::fs::remove_dir_all(&dir);
		assert_eq!(copied, (true, false, false));
	}
}
