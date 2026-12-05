//! The Zimmo Core: the one owner of truth (spec §1, principle 1). Everything else, the shell, the
//! frames and every agent, only asks it for changes.
//!
//! This file is the Core's spine: the directory of actors, the permission decision, and `commit`, the
//! one way any change reaches a file. The parts hang off it, each in its own file, as more methods
//! of the same `Inner`: sessions (people, agents, keys), desk (windows, workspaces, holds), tasks
//! (Stop, Undo), notices (asks, tells, grants), and the tools (the calls agents and the shell make).
//!
//! `Core` is what the doors hold: the state behind one lock, and what wakes those who wait. All of
//! the Core's state changes happen inside the lock, one at a time, which is what makes "the Core
//! applied it" one order for everyone. Nothing waits inside it: a call that must wait for the
//! person lets go of the lock and is woken.

use crate::apps::Apps;
use crate::can::{self, Actor, Answer, Resource, World};
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::events::Events;
use crate::store::{Credit, Store};
use crate::util::{now, Rec};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Notify;
use zimmo_doc::Op;

/// The actors that are part of ZimmoOS itself.
pub fn service(id: &str) -> Option<Actor> {
	let (kind, name, letter, colors) = match id {
		"zimmo.core" => ("core", "ZimmoOS", "Z", ["#3a3a3c", "#1d1d1f"]),
		"zimmo.monitor" => ("service", "Monitor", "M", ["#a0a4ad", "#6e727c"]),
		"disk" => ("service", "Disk", "D", ["#b9bcc4", "#8a8e97"]),
		_ => return None,
	};
	Some(Actor { id: id.into(), kind: kind.into(), name: name.into(), avatar: json!({ "letter": letter, "colors": colors }), ..Default::default() })
}

/// What a commit did: the file's new revision and the operations as they were applied.
pub struct Committed {
	pub id: String,
	pub path: String,
	pub rev: i64,
	pub ops: Vec<Op>,
}

/// Work the Core starts and does not wait for: it runs outside the lock, with the Core in hand.
pub type Job = Box<dyn FnOnce(Arc<Core>) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send>;

pub struct Core {
	pub inner: parking_lot::Mutex<Inner>,
	jobs: parking_lot::Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<Job>>>,
	/// Rung whenever something a waiting call may be waiting for has happened (a sign-in decided, a
	/// notification answered). Those who wait look again.
	pub wake: Arc<Notify>,
	pub root: PathBuf,
	pub install: PathBuf,
}

pub struct Inner {
	pub root: PathBuf,
	pub install: PathBuf,
	pub db: Db,
	pub store: Store,
	pub apps: Apps,
	pub events: Events,
	pub wake: Arc<Notify>,
	jobs: tokio::sync::mpsc::UnboundedSender<Job>,
	pub started: i64,
	/// Calls a key may make each second (spec §10.2).
	pub calls_per_second: usize,
	/// actor id → its newest change, so a tell that follows it can offer Undo.
	pub last_change: HashMap<String, Value>,
	/// The task of the tool call in hand, for what the call does without naming one.
	pub call_task: Option<String>,

	pub sessions: crate::sessions::Sessions,
	pub tasks: Table,
	pub notices: crate::notices::Notices,
	pub desk: crate::desk::Desk,
	#[cfg(feature = "desktop")]
	pub agents: crate::agents::Agents,
	pub packages: crate::packages::Packages,
	#[cfg(feature = "desktop")]
	pub backends: crate::backends::Backends,
	#[cfg(feature = "desktop")]
	pub net: crate::net::Net,
	#[cfg(feature = "desktop")]
	pub vault: crate::vault::Vault,
	#[cfg(feature = "cloud")]
	pub cloud: crate::cloud::Cloud,
	/// This ZimmoOS's own registration with a cloud, while it waits (cloud/link.rs).
	#[cfg(feature = "desktop")]
	pub cloud_link: crate::cloud::link::Link,
	/// This ZimmoOS's folders kept in step with its account's home on the cloud (cloud/sync.rs).
	#[cfg(feature = "desktop")]
	pub cloud_sync: crate::cloud::sync::Sync,
	#[cfg(feature = "desktop")]
	pub shares: crate::shares::Shares,
	pub relay: crate::relay::Relay,
	pub call_seq: u64,
}

impl Core {
	/// Opens the Core on a root folder (the person's files and `.zimmo/`) and an install tree (the
	/// shell and `/System`).
	pub fn open(root: &Path, install: &Path) -> ZResult<Arc<Core>> {
		std::fs::create_dir_all(root.join(".zimmo"))?;
		let root = root.canonicalize()?;
		let install = install.canonicalize().map_err(|e| ZError::internal(format!("the install folder {}: {e}", install.display())))?;
		let db = Db::open(&root.join(".zimmo").join("core.sqlite"))?;
		let mut store = Store::new(&root, &install)?;
		let sessions = crate::sessions::Sessions::load(&db)?;
		if let Some(person) = sessions.person() {
			store.person = person.s("id").to_string();
		}
		let apps = Apps::new(&store);
		let wake = Arc::new(Notify::new());
		let (jobs, later) = tokio::sync::mpsc::unbounded_channel();
		let calls_per_second = std::env::var("ZIMMO_CALLS_PER_SECOND").ok().and_then(|v| v.parse().ok()).unwrap_or(20);
		let inner = Inner {
			root: root.clone(),
			install: install.clone(),
			events: Events::load(&db),
			tasks: Table::load(&db, "task")?,
			notices: crate::notices::Notices::load(&db)?,
			desk: crate::desk::Desk::load(&db)?,
			#[cfg(feature = "desktop")]
			agents: crate::agents::Agents::load(&db)?,
			packages: crate::packages::Packages::load(&db)?,
			#[cfg(feature = "desktop")]
			backends: crate::backends::Backends::load(&db)?,
			#[cfg(feature = "desktop")]
			net: crate::net::Net::load(&db)?,
			#[cfg(feature = "desktop")]
			vault: crate::vault::Vault::load(&root.join(".zimmo")),
			#[cfg(feature = "cloud")]
			cloud: crate::cloud::Cloud::load(&db, &root.join(".zimmo"))?,
			#[cfg(feature = "desktop")]
			cloud_link: Default::default(),
			#[cfg(feature = "desktop")]
			cloud_sync: crate::cloud::sync::Sync::load(&db),
			#[cfg(feature = "desktop")]
			shares: crate::shares::Shares::load(&db)?,
			relay: crate::relay::Relay::load(&db)?,
			sessions,
			db,
			store,
			apps,
			wake: wake.clone(),
			jobs,
			started: now(),
			calls_per_second,
			last_change: HashMap::new(),
			call_task: None,
			call_seq: 0,
		};
		Ok(Arc::new(Core { inner: parking_lot::Mutex::new(inner), jobs: parking_lot::Mutex::new(Some(later)), wake, root, install }))
	}

	/// Runs the work the Core defers, for as long as the Core lives. Called once, by whoever runs
	/// the Core on an async runtime.
	pub fn run_jobs(self: &Arc<Self>) {
		let Some(mut later) = self.jobs.lock().take() else { return };
		let core = self.clone();
		tokio::spawn(async move {
			while let Some(job) = later.recv().await {
				tokio::spawn(job(core.clone()));
			}
		});
	}

	/// Runs something on the Core's state, alone.
	pub fn with<T>(&self, f: impl FnOnce(&mut Inner) -> T) -> T {
		f(&mut self.inner.lock())
	}

	/// Waits until `ready` gives an answer or the time is up, looking again whenever the Core rings.
	pub async fn wait_for<T>(&self, ms: u64, mut ready: impl FnMut(&mut Inner) -> Option<T>) -> Option<T> {
		let until = tokio::time::Instant::now() + std::time::Duration::from_millis(ms);
		loop {
			let rung = self.wake.notified();
			tokio::pin!(rung);
			rung.as_mut().enable();
			if let Some(found) = self.with(&mut ready) {
				return Some(found);
			}
			if tokio::time::timeout_at(until, rung).await.is_err() {
				return self.with(&mut ready);
			}
		}
	}
}

impl Inner {
	pub fn home(&self) -> String {
		self.store.home()
	}

	pub fn core_actor(&self) -> Actor {
		service("zimmo.core").expect("the Core is an actor")
	}

	/// Starts work that is not waited for (finding out which program asked to sign in, telling a
	/// sidecar): it runs outside the lock.
	pub fn defer(&self, job: impl FnOnce(Arc<Core>) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + 'static) {
		let _ = self.jobs.send(Box::new(job));
	}

	pub fn emit(&mut self, kind: &str, payload: Value) {
		self.events.emit(&self.db, kind, payload);
	}

	/// Reads the app folders again, once there is a home to read them from.
	pub fn refresh(&mut self) {
		self.apps.scan(&self.store);
	}

	/// An app's folder moved (to the Trash, back from it, to another name): which apps are
	/// installed is read again, and the shell is told.
	fn apps_moved(&mut self, from: &str, to: &str) {
		if !from.ends_with(".app") && !to.ends_with(".app") {
			return;
		}
		let before: Vec<String> = self.apps.list().iter().map(|a| a.app_ref()).collect();
		self.apps.scan(&self.store);
		if before != self.apps.list().iter().map(|a| a.app_ref()).collect::<Vec<_>>() {
			let apps = self.apps_summaries();
			self.emit("shell.apps", json!({ "apps": apps }));
		}
	}

	// ── actors ───────────────────────────────────────────────────────────────

	/// Anyone who acts: a person, an agent, an app's backend, a service (spec §2).
	pub fn actor(&mut self, id: &str) -> Option<Actor> {
		if id.is_empty() {
			return None;
		}
		if let Some(person) = self.sessions.person().filter(|p| p.s("id") == id) {
			return Some(Actor { id: id.into(), kind: "person".into(), name: person.s("name").into(), avatar: person["avatar"].clone(), ..Default::default() });
		}
		if let Some(found) = service(id) {
			return Some(found);
		}
		if let Some(agent) = self.sessions.agents.get(id) {
			return Some(self.as_actor(agent));
		}
		// someone met through a share
		if let Some(met) = self.shares_person(id) {
			return Some(met);
		}
		if let Some(app_id) = id.strip_prefix("app:") {
			if let Some(app) = self.apps.get(app_id) {
				let letter = app.name.chars().next().map(String::from).unwrap_or_default();
				return Some(Actor { id: id.into(), kind: "app".into(), name: format!("{} (app)", app.name), avatar: json!({ "letter": letter, "colors": ["#5ac8fa", "#007aff"] }), capabilities: app.capabilities.clone(), stopped: app.disabled, ..Default::default() });
			}
		}
		let letter = id.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or("?".into());
		Some(Actor { id: id.into(), kind: "unknown".into(), name: id.into(), avatar: json!({ "letter": letter, "colors": ["#b9bcc4", "#8a8e97"] }), ..Default::default() })
	}

	/// The public face of an actor: `{ id, kind, name, avatar }`, or null.
	pub fn face(&mut self, id: Option<&str>) -> Value {
		id.and_then(|id| self.actor(id)).map(|a| a.face()).unwrap_or(Value::Null)
	}

	// ── permission ───────────────────────────────────────────────────────────

	pub fn world(&self) -> World {
		World { home: self.home(), locked: self.desk_shell().map(|s| s.strings("locked")).unwrap_or_default(), grants: self.notices_grants(), now: now(), allowed: false }
	}

	/// In ask first: has the person said yes to this agent's changes for this task?
	fn allowed_changes(&self, world: &World, actor: &Actor, task: Option<&str>) -> bool {
		world.grants.iter().any(|g| g.s("actor") == actor.id && g.s("allow") == "changes" && g.opt_s("task") == task)
	}

	pub fn can(&self, actor: &Actor, verb: &str, resource: &Resource) -> Answer {
		let mut world = self.world();
		// the task is that of the call in hand when the caller did not name one: what the person
		// allowed "for this task" then holds for every tool the task uses
		let mut resource = resource.clone();
		if resource.task.is_none() {
			resource.task = self.call_task.clone();
		}
		let answer = can::can(&world, actor, verb, &resource);
		if !actor.is_agent() {
			return answer;
		}
		world.allowed = self.allowed_changes(&world, actor, resource.task.as_deref());
		can::in_mode(answer, &world, actor, verb, &resource)
	}

	/// The mode's word on a tool before it runs, from its verb alone: plan only refuses every change
	/// here, so no tool can forget to; ask first asks here for a tool that names no file (one that
	/// does is asked where its path is known, since an agent's own folder needs no asking).
	pub fn mode_first(&self, actor: &Actor, verb: Option<&str>, task: Option<&str>, names_file: bool) -> Answer {
		let yes = Answer::Yes { by: None };
		let Some(verb) = verb.filter(|_| actor.is_agent()) else { return yes };
		let mut world = self.world();
		world.allowed = self.allowed_changes(&world, actor, task);
		let answer = can::in_mode(yes.clone(), &world, actor, verb, &Resource::none());
		if answer.ok() || answer.code() == Some("plan_only") || !names_file { answer } else { yes }
	}

	/// The refusal as an error the caller can return: no_capability, needs_person, held, stopped,
	/// plan_only.
	pub fn must(&self, actor: &Actor, verb: &str, resource: &Resource) -> ZResult<()> {
		self.can(actor, verb, resource).into_result()
	}

	/// May this actor reach a file with a tool of its own, outside the Core's doors? The table's
	/// answer with the auto mode's widening, and without the asking of ask first and plan only: a
	/// Claude Code session does its own asking for its own tools.
	pub fn reach(&self, actor: &Actor, verb: &str, zpath: &str, task: Option<&str>) -> Answer {
		let mut world = self.world();
		let resource = Resource::path(zpath).task(task);
		let answer = can::can(&world, actor, verb, &resource);
		world.allowed = true;
		let mut as_if = actor.clone();
		as_if.mode = if actor.mode == "auto" { "auto".into() } else { "edit".into() };
		can::in_mode(answer, &world, &as_if, verb, &Resource::path(zpath))
	}

	// ── files, through the Core ──────────────────────────────────────────────

	/// Opens a file's document, and tells every window about an edit found on disk.
	pub fn open(&mut self, zpath: &str, credit: Option<&Credit>) -> ZResult<String> {
		let id = self.store.open(&self.db, &mut self.apps, zpath, credit)?;
		for found in std::mem::take(&mut self.store.outside) {
			let actor = found.credit.as_ref().map(|c| c.actor.clone()).unwrap_or("disk".into());
			let task = found.credit.as_ref().and_then(|c| c.task.clone());
			self.announce(&found.id, &found.ops, &actor, task.as_deref(), None);
		}
		Ok(id)
	}

	/// A file's state and revision: `(id, path, rev, state)`.
	pub fn read_state(&mut self, zpath: &str) -> ZResult<(String, String, i64, Value)> {
		let id = self.open(zpath, None)?;
		let doc = self.store.doc(&id);
		Ok((id.clone(), doc.path.clone(), doc.rev, doc.state().clone()))
	}

	/// The one way a change reaches a file: appends operations to its log for an actor and a task,
	/// records it on the task so it can be undone, and tells everyone. A draft moves out of Drafts
	/// at its first edit (spec §5).
	#[allow(clippy::too_many_arguments)]
	pub fn commit(&mut self, zpath: &str, base_rev: Option<i64>, ops: &[Op], actor: &Actor, task: Option<&str>, note: Option<&str>, origin: Option<&str>) -> ZResult<Committed> {
		let id = self.open(zpath, None)?;
		let (rev_before, path) = (self.store.doc(&id).rev, self.store.doc(&id).path.clone());
		// the shell's state is a file like any other, but each of its parts has its own permission
		self.desk_guard_shell(actor, &path, ops)?;
		// a shared file is changed only by those whose role in the share lets them
		self.shares_guard(&path, actor, origin)?;
		let done = self.store.change(&self.db, &mut self.apps, &path, base_rev, ops, &actor.id, task, note)?;
		if done.ops.is_empty() {
			return Ok(Committed { id, path, rev: done.rev, ops: vec![] });
		}
		self.tasks_record(task, &id, &path, done.rev, rev_before, actor, false);
		self.last_change.insert(actor.id.clone(), json!({ "path": path, "rev": done.rev, "task": task, "at": now() }));
		self.announce(&id, &done.ops, &actor.id, task, origin);
		let path = self.leave_drafts(&path, actor)?;
		Ok(Committed { id, path, rev: done.rev, ops: done.ops })
	}

	/// A change that arrives as a replica's update (the sync protocol) rather than as operations:
	/// the same checks, the same record on the task, the same telling of everyone.
	pub fn commit_update(&mut self, zpath: &str, update: &[u8], actor: &Actor, task: Option<&str>, origin: Option<&str>) -> ZResult<Committed> {
		let id = self.open(zpath, None)?;
		let (rev_before, path) = (self.store.doc(&id).rev, self.store.doc(&id).path.clone());
		// the shell's state is not synced as a document: each of its parts has its own permission,
		// which is decided per operation
		if path == self.desk_shell_path() {
			return Err(ZError::no_capability("The shell's state is changed with operations, part by part"));
		}
		self.shares_guard(&path, actor, origin)?;
		let done = self.store.sync_push(&self.db, &mut self.apps, &path, update, &actor.id, task)?;
		if done.ops.is_empty() {
			return Ok(Committed { id, path, rev: done.rev, ops: vec![] });
		}
		self.tasks_record(task, &id, &path, done.rev, rev_before, actor, false);
		self.last_change.insert(actor.id.clone(), json!({ "path": path, "rev": done.rev, "task": task, "at": now() }));
		self.announce(&id, &done.ops, &actor.id, task, origin);
		let path = self.leave_drafts(&path, actor)?;
		Ok(Committed { id, path, rev: done.rev, ops: done.ops })
	}

	/// A file an agent changed on disk with its own tools (a Claude Code session writes files itself)
	/// is taken into its log as that agent's change, under its task: logged, shown live and undone
	/// like any other. Returns the file's path, or None when there was nothing new to take in.
	pub fn take_in(&mut self, zpath: &str, actor: &Actor, task: Option<&str>) -> Option<String> {
		let p = self.store.norm(zpath).ok()?;
		if !self.store.exists(&p) || self.store.is_folder(&p) {
			return None;
		}
		let known_id = self.store.binding(&p, None).ok()?.s("id").to_string();
		let before = match self.store.known(&known_id) {
			Some(doc) => Some(doc.rev),
			None => self.db.rev(&known_id).ok().filter(|r| *r > 0),
		};
		let id = self.open(&p, Some(&Credit { actor: actor.id.clone(), task: task.map(str::to_string) })).ok()?;
		let (rev, path) = (self.store.doc(&id).rev, self.store.doc(&id).path.clone());
		if before == Some(rev) {
			return None;
		}
		let created = before.is_none() && rev == 1 && self.db.entry_at(&id, 1).ok().flatten().is_some_and(|e| e.actor == actor.id);
		self.tasks_record(task, &id, &path, rev, if created { 0 } else { before.unwrap_or(rev - 1) }, actor, created);
		self.last_change.insert(actor.id.clone(), json!({ "path": path, "rev": rev, "task": task, "at": now() }));
		if created {
			self.emit("file.changed", json!({ "actor": actor.id, "task": task, "path": path, "change": "created" }));
		}
		Some(path)
	}

	/// Makes a file, under a task. Returns its id.
	#[allow(clippy::too_many_arguments)]
	pub fn create_file(&mut self, zpath: &str, app: Option<&str>, role: Option<&str>, state: Option<&Value>, bytes: Option<&[u8]>, actor: &Actor, task: Option<&str>, draft: bool) -> ZResult<String> {
		let id = self.store.create(&self.db, &mut self.apps, zpath, app, role, state, bytes, &actor.id, task, draft)?;
		let (path, rev) = (self.store.doc(&id).path.clone(), self.store.doc(&id).rev);
		self.tasks_record(task, &id, &path, rev, 0, actor, true);
		self.emit("file.changed", json!({ "actor": actor.id, "task": task, "path": path, "change": "created" }));
		Ok(id)
	}

	/// Takes back one change: the opposite operations, written against the revision that change
	/// made, so later changes to other parts of the file stay (the toast's Undo, spec §5.1).
	pub fn undo_change(&mut self, zpath: &str, rev: i64, actor: &Actor) -> ZResult<Committed> {
		let id = self.open(zpath, None)?;
		let path = self.store.doc(&id).path.clone();
		let entry = self.db.entry_at(&id, rev)?.ok_or_else(|| ZError::not_found(format!("{path} has no revision {rev}")))?;
		let before = self.store.state_at(&self.db, &id, rev - 1)?;
		let ops = zimmo_doc::patch::inverse(&before, &Op::list_from_value(&entry.ops)?)?;
		self.commit(&path, Some(rev), &ops, actor, None, Some(&format!("undo of revision {rev}")), None)
	}

	pub fn restore_file(&mut self, zpath: &str, rev: i64, actor: &Actor, task: Option<&str>, note: Option<&str>) -> ZResult<crate::store::Changed> {
		let done = self.store.restore(&self.db, &mut self.apps, zpath, rev, &actor.id, task, note)?;
		if !done.ops.is_empty() {
			self.announce(&done.id, &done.ops, &actor.id, task, None);
		}
		Ok(done)
	}

	/// Tells everyone a file changed. `origin` is a tag the caller chose, echoed in the event so a
	/// frame knows its own change.
	pub fn announce(&mut self, id: &str, ops: &[Op], actor: &str, task: Option<&str>, origin: Option<&str>) {
		let Some(doc) = self.store.known(id) else { return };
		let (path, rev) = (doc.path.clone(), doc.rev);
		let windows = self.desk_windows_of(&path);
		for window in &windows {
			self.desk_touch(window, rev);
		}
		let mut event = json!({ "actor": actor, "task": task, "file": path, "id": id, "rev": rev, "ops": Op::list_to_value(ops), "windows": windows });
		if let Some(origin) = origin {
			event["origin"] = json!(origin);
		}
		self.emit("state.changed", event);
		self.emit("file.changed", json!({ "actor": actor, "task": task, "path": path, "change": "changed" }));
		if path == self.desk_shell_path() {
			self.desk_shell_changed(ops, actor, task);
		}
	}

	/// Returns where the file is afterwards.
	fn leave_drafts(&mut self, path: &str, actor: &Actor) -> ZResult<String> {
		let home = self.home();
		if !path.starts_with(&format!("{home}/Drafts/")) {
			return Ok(path.to_string());
		}
		let dir = if actor.is_agent() { format!("{home}/Agents/{}", actor.id) } else { format!("{home}/Desktop") };
		let to = self.store.free_name(&dir, path.rsplit('/').next().unwrap_or(path));
		self.move_file(path, &to, actor, None)
	}

	pub fn move_file(&mut self, from: &str, to: &str, actor: &Actor, task: Option<&str>) -> ZResult<String> {
		let a = self.store.norm(from)?;
		// a file moved out of the folders that sync is said to the cloud as gone (cloud/sync.rs)
		if let Ok(target) = self.store.norm(to) {
			self.csync_moved(&a, &target);
		}
		let b = self.store.move_(&a, to)?;
		self.csync_put(&a, &b);
		self.apps_moved(&a, &b);
		self.desk_file_moved(&a, &b);
		self.desk_icon_moved(&a, Some(&b));
		self.tasks_file_moved(&a, &b);
		self.emit("file.changed", json!({ "actor": actor.id, "task": task, "path": b, "from": a, "change": "moved" }));
		Ok(b)
	}

	/// Copies a file, or a folder with what is in it, to a place that is still free. Each copy is a
	/// new file made by whoever copied it, opening in the app the original opens in; its history
	/// starts here.
	pub fn copy_file(&mut self, from: &str, to: &str, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let (a, b) = (self.store.norm(from)?, self.store.norm(to)?);
		if !self.store.exists(&a) {
			return Err(ZError::not_found(format!("Nothing at {a}")));
		}
		if self.store.exists(&b) {
			return Err(ZError::invalid(format!("{b} already exists")));
		}
		if b == a || b.starts_with(&format!("{a}/")) {
			return Err(ZError::invalid("A folder cannot be copied into itself"));
		}
		let mut count = 0;
		self.copy_one(&a, &b, actor, task, &mut count)?;
		self.emit("file.changed", json!({ "actor": actor.id, "task": task, "path": b, "from": a, "change": "created" }));
		Ok(json!({ "path": b, "copied": count }))
	}

	fn copy_one(&mut self, src: &str, dest: &str, actor: &Actor, task: Option<&str>, count: &mut usize) -> ZResult<()> {
		*count += 1;
		if *count > 5000 {
			return Err(ZError::new("too_large", "That is more than 5,000 things; copy it in parts"));
		}
		if self.store.is_folder(src) {
			// what is in the folder is read before the copy is made, so a copy never holds itself
			let items = self.store.list(src)?;
			self.store.mkdir(dest)?;
			for item in items {
				self.copy_one(item.s("path"), &format!("{dest}/{}", item.s("name")), actor, task, count)?;
			}
			return Ok(());
		}
		let binding = self.store.binding(src, None)?;
		let bytes = std::fs::read(self.store.host(src)?)?;
		let id = self.store.create(&self.db, &mut self.apps, dest, binding.opt_s("app"), binding.opt_s("role"), None, Some(&bytes), &actor.id, task, false)?;
		let (path, rev) = (self.store.doc(&id).path.clone(), self.store.doc(&id).rev);
		self.tasks_record(task, &id, &path, rev, 0, actor, true);
		Ok(())
	}

	/// Puts something in the Trash back where it was; under another name when that place is taken.
	pub fn put_back(&mut self, zpath: &str, actor: &Actor, task: Option<&str>) -> ZResult<String> {
		let p = self.store.norm(zpath)?;
		let name = p.rsplit('/').next().unwrap_or(&p).to_string();
		let was = self.store.trashed_from(&p)?.unwrap_or(format!("{}/Desktop/{name}", self.home()));
		let dir = was.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_default();
		self.must(actor, "file.write", &Resource::path(&was).task(task))?;
		let to = if self.store.exists(&was) { self.store.free_name(&dir, was.rsplit('/').next().unwrap_or(&was)) } else { was };
		self.move_file(&p, &to, actor, task)
	}

	pub fn trash_file(&mut self, zpath: &str, actor: &Actor, task: Option<&str>) -> ZResult<String> {
		let p = self.store.norm(zpath)?;
		// a window on the file goes with it, and so do windows on what is inside a folder
		self.desk_close_windows_under(&p, actor, task);
		// deleted through ZimmoOS: said to the cloud, so that it goes from the person's other machines (cloud/sync.rs)
		self.csync_said(&p);
		let to = self.store.trash(&p)?;
		self.apps_moved(&p, &to);
		self.desk_icon_moved(&p, None);
		self.tasks_file_moved(&p, &to);
		self.emit("file.changed", json!({ "actor": actor.id, "task": task, "path": to, "from": p, "change": "trashed" }));
		Ok(to)
	}

	/// Drafts never edited are cleared after 7 days, to the Trash (U6). Run when the Core starts.
	pub fn sweep_drafts(&mut self) -> usize {
		let drafts = format!("{}/Drafts", self.home());
		if self.sessions.person().is_none() || !self.store.is_folder(&drafts) {
			return 0;
		}
		let old: Vec<String> = self.store.list(&drafts).unwrap_or_default().iter().filter(|i| i.s("kind") == "file" && i.b("draft") && now() - i.i("changed") > 7 * 86_400_000).map(|i| i.s("path").to_string()).collect();
		let core = self.core_actor();
		old.iter().filter(|p| self.trash_file(p, &core, None).is_ok()).count()
	}

	// ── what the shell shows ─────────────────────────────────────────────────

	/// Everything the person's shell needs to draw the desktop, in one answer.
	pub fn mirror(&mut self) -> Value {
		let person = self.sessions.person().cloned();
		let person_actor = person.as_ref().and_then(|p| self.actor(p.s("id")));
		json!({
			"person": person.as_ref().map(|p| json!({ "id": p["id"], "name": p["name"], "avatar": p["avatar"], "securityImage": p["securityImage"] })),
			"locked": self.sessions.account.b("locked"),
			"home": self.home(),
			"cursor": self.events.cursor,
			"desktop": self.desk_describe(person_actor.as_ref()),
			"shell": self.desk_shell(),
			"apps": self.apps.list().iter().map(|a| a.summary()).collect::<Vec<_>>(),
			"agents": self.sessions_roster(),
			"notifications": self.notices_list(),
			"grants": self.notices_grants(),
			"tasks": self.tasks_list(),
			"dnd": self.notices.dnd,
			"away": self.tasks_away_report(),
			"providers": self.agents_providers(),
			"accounts": self.agents_accounts(),
			"monitor": { "model": self.agents_monitor_model() },
			// the system it runs on, and whether its agents' commands can be fenced (Settings, Agents)
			"machine": self.agents_machine(),
		})
	}
}
