//! Tasks: one request from the person, and everything done for it (spec §2.3).
//!
//! Every change carries a task id, which is what makes two promises possible: Stop halts the agents
//! working on tasks, and Undo restores every file a task changed to its revision before the task.
//! The task feed the person scrolls is this list with its steps; the steps come from what workers
//! report and change, and from the monitor's reading of the work (spec §6.5).
//!
//! A task is a JSON record, one row in the database, in the shape the doors return it.

use crate::can::Actor;
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::util::{clip, id, now, set, unset, Rec};
use serde_json::{json, Value};

/// What a new task is made from.
#[derive(Default)]
pub struct NewTask<'a> {
	pub title: &'a str,
	pub by: &'a str,
	pub worker: &'a str,
	pub workspace: Option<&'a str>,
	pub parent: Option<&'a str>,
	pub standing: bool,
	pub id: Option<String>,
	pub undo_of: Option<&'a str>,
}

fn file_name(zpath: &str) -> &str {
	let base = zpath.rsplit('/').next().unwrap_or(zpath);
	match base.rfind('.') {
		Some(at) if at > 0 => &base[..at],
		_ => base,
	}
}

const OPEN: [&str; 3] = ["asked", "working", "waiting"];

impl Inner {
	pub fn tasks_list(&self) -> Vec<Value> {
		let mut list: Vec<Value> = self.tasks.values().cloned().collect();
		list.sort_by_key(|t| t.i("created"));
		list
	}

	pub fn tasks_get(&self, id: &str) -> Option<&Value> {
		self.tasks.get(id)
	}

	pub fn tasks_need(&self, id: &str) -> ZResult<&Value> {
		self.tasks.get(id).ok_or_else(|| ZError::not_found(format!("No task \"{id}\"")))
	}

	/// The composer makes a task for each request, with one worker (spec §6.5).
	pub fn tasks_create(&mut self, new: NewTask) -> Value {
		let at = now();
		let task_id = new.id.unwrap_or_else(|| id("t_", 5));
		let task = json!({
			"id": task_id,
			"title": clip(new.title, 200),
			"by": new.by,
			"worker": new.worker,
			"workspace": new.workspace,
			"parent": new.parent,
			"standing": new.standing,
			"undoOf": new.undo_of,
			"status": if new.standing { "standing" } else { "asked" },
			"created": at,
			"updated": at,
			"changes": {}, // file id → { path, fromRev, created, count }
			"windows": [],
			"bindings": [],
			"apps": [],
			"steps": [],
			"undone": null,
		});
		self.tasks.put(&mut self.db, &task_id, task);
		self.tasks_changed(&task_id);
		self.tasks.get(&task_id).cloned().expect("just made")
	}

	/// Agents acting without a request act under a standing task of their own (spec §2.3).
	pub fn tasks_standing(&mut self, agent: &str) -> String {
		let task_id = format!("standing-{agent}");
		if self.tasks.get(&task_id).is_none() {
			let name = self.actor(agent).map(|a| a.name).unwrap_or(agent.to_string());
			self.tasks_create(NewTask { id: Some(task_id.clone()), title: &format!("{name}'s own work"), by: agent, worker: agent, standing: true, ..Default::default() });
		}
		task_id
	}

	/// The task a call belongs to: the one it names if that is the caller's, else its current one.
	pub fn tasks_resolve(&mut self, actor: &Actor, given: Option<&str>) -> ZResult<Option<String>> {
		let known = given.filter(|g| self.tasks.get(g).is_some());
		if actor.is_person() {
			return Ok(known.map(str::to_string));
		}
		// a backend works under the task that started it, else under a standing task of the app's own
		if actor.kind == "app" {
			return Ok(Some(match known {
				Some(task) => task.to_string(),
				None => self.tasks_standing(&actor.id),
			}));
		}
		if let Some(given) = given.filter(|g| !g.is_empty()) {
			if self.tasks.get(given).is_some_and(|t| t.s("worker") == actor.id) {
				self.tasks_working(given);
				return Ok(Some(given.to_string()));
			}
			return Err(ZError::not_found(format!("Task \"{given}\" is not one of {}'s", actor.name)));
		}
		let open = self.tasks_list().into_iter().filter(|t| t.s("worker") == actor.id && !t.b("standing") && OPEN.contains(&t.s("status"))).next_back();
		Ok(Some(match open {
			Some(task) => {
				let task_id = task.s("id").to_string();
				self.tasks_working(&task_id);
				task_id
			}
			None => self.tasks_standing(&actor.id),
		}))
	}

	fn tasks_working(&mut self, task_id: &str) {
		if self.tasks.get(task_id).is_some_and(|t| t.s("status") == "asked") {
			self.tasks_update(task_id, |t| set(t, "status", "working"));
			self.tasks_changed(task_id);
		}
	}

	/// Changes a task in place (without saving or telling anyone: `tasks_changed` or `tasks_save`
	/// follows).
	pub fn tasks_update(&mut self, task_id: &str, change: impl FnOnce(&mut Value)) {
		if let Some(task) = self.tasks.get_mut(task_id) {
			change(task);
		}
	}

	pub fn tasks_save(&mut self, task_id: &str) {
		self.tasks.save(&mut self.db, task_id);
	}

	/// Saves a task and tells everyone it changed.
	pub fn tasks_changed(&mut self, task_id: &str) {
		self.tasks_update(task_id, |t| set(t, "updated", now()));
		self.tasks_save(task_id);
		if let Some(task) = self.tasks.get(task_id).cloned() {
			self.emit("task.changed", json!({ "actor": task["worker"], "task": task_id, "value": task }));
		}
	}

	// ── what a task did ──────────────────────────────────────────────────────

	#[allow(clippy::too_many_arguments)]
	pub fn tasks_record(&mut self, task: Option<&str>, doc_id: &str, path: &str, rev: i64, rev_before: i64, actor: &Actor, created: bool) {
		let Some(task_id) = task.filter(|t| self.tasks.get(t).is_some()) else { return };
		let mut log = None;
		self.tasks_update(task_id, |t| {
			let change = &mut t["changes"][doc_id];
			if change.is_null() {
				*change = json!({ "path": path, "fromRev": rev_before, "created": created, "count": 0 });
			}
			change["path"] = json!(path);
			change["count"] = json!(change.i("count") + 1);
			change["last"] = json!(rev);
			if !t.b("standing") && actor.is_agent() {
				log = Some(format!("{} {}", if created { "Made" } else { "Changed" }, file_name(path)));
			}
			set(t, "updated", now());
		});
		if let Some(text) = log {
			self.tasks_log(task_id, &text, path);
		}
		self.tasks_save(task_id);
		if let Some(value) = self.tasks.get(task_id).cloned() {
			self.emit("task.changed", json!({ "actor": actor.id, "task": task_id, "value": value }));
		}
	}

	pub fn tasks_record_window(&mut self, task: Option<&str>, window: &str) {
		let Some(task_id) = task.filter(|t| self.tasks.get(t).is_some()) else { return };
		self.tasks_update(task_id, |t| {
			if let Some(list) = t["windows"].as_array_mut() {
				list.push(json!(window));
			}
		});
		self.tasks_save(task_id);
	}

	pub fn tasks_record_binding(&mut self, task: Option<&str>, zpath: &str, before: Value) {
		let Some(task_id) = task.filter(|t| self.tasks.get(t).is_some()) else { return };
		self.tasks_update(task_id, |t| {
			if let Some(list) = t["bindings"].as_array_mut() {
				list.push(json!({ "path": zpath, "before": before }));
			}
		});
		self.tasks_save(task_id);
	}

	/// `before` is the commit the app was at, or None when the task installed it new.
	pub fn tasks_record_app(&mut self, task: Option<&str>, app: &str, before: Option<&str>) {
		let Some(task_id) = task.filter(|t| self.tasks.get(t).is_some()) else { return };
		self.tasks_update(task_id, |t| {
			if let Some(list) = t["apps"].as_array_mut() {
				if !list.iter().any(|a| a.s("id") == app) {
					list.push(json!({ "id": app, "before": before }));
				}
			}
		});
		self.tasks_save(task_id);
	}

	pub fn tasks_file_moved(&mut self, a: &str, b: &str) {
		let touched: Vec<String> = self.tasks.values().filter(|t| t.obj("changes").is_some_and(|c| c.values().any(|c| c.s("path") == a))).map(|t| t.s("id").to_string()).collect();
		for task_id in touched {
			self.tasks_update(&task_id, |t| {
				if let Some(changes) = t["changes"].as_object_mut() {
					for change in changes.values_mut().filter(|c| c.s("path") == a) {
						change["path"] = json!(b);
					}
				}
			});
			self.tasks_save(&task_id);
		}
	}

	// ── steps: the feed's reading of the work ────────────────────────────────

	fn close_active(task: &mut Value, as_status: &str) {
		if let Some(steps) = task["steps"].as_array_mut() {
			for step in steps.iter_mut().filter(|s| s.s("status") == "active") {
				step["status"] = json!(as_status);
			}
		}
	}

	/// A worker's progress report opens a step; its changes are logged under the newest step.
	pub fn tasks_step(&mut self, task: Option<&str>, title: &str, by: &str) {
		let Some(task_id) = task.filter(|t| self.tasks.get(t).is_some_and(|t| !t.b("standing"))) else { return };
		self.tasks_update(task_id, |t| {
			Self::close_active(t, "done");
			let next = t.list("steps").len() + 1;
			if let Some(steps) = t["steps"].as_array_mut() {
				steps.push(json!({ "id": next, "title": clip(title, 120), "status": "active", "at": now(), "by": by, "logs": [] }));
			}
		});
		self.tasks_changed(task_id);
	}

	/// A line from the monitor about what the agent has just done. It names the step the agent's
	/// changes were logged under when that step has no name of its own yet; else it is a new step.
	/// A line that arrives after the task ended is filed as done, and does not reopen the task.
	pub fn tasks_narrate(&mut self, task: Option<&str>, title: &str) {
		let Some(task_id) = task.filter(|t| self.tasks.get(t).is_some_and(|t| !t.b("standing") && t.s("status") != "undone")) else { return };
		let text = clip(title, 120);
		let task = self.tasks.get(task_id).expect("checked");
		if task.list("steps").last().is_some_and(|s| s.s("title") == text) {
			return;
		}
		let over = ["done", "failed", "stopped"].contains(&task.s("status"));
		self.tasks_update(task_id, |t| {
			let unnamed = t.list("steps").last().is_some_and(|s| s.b("unnamed"));
			if unnamed {
				let last = t["steps"].as_array_mut().and_then(|s| s.last_mut()).expect("has a last step");
				last["title"] = json!(text);
				last["by"] = json!("zimmo.monitor");
				unset(last, "unnamed");
			} else {
				Self::close_active(t, "done");
				let next = t.list("steps").len() + 1;
				if let Some(steps) = t["steps"].as_array_mut() {
					steps.push(json!({ "id": next, "title": text, "status": if over { "done" } else { "active" }, "at": now(), "by": "zimmo.monitor", "logs": [] }));
				}
			}
			if let Some(steps) = t["steps"].as_array_mut() {
				if steps.len() > 60 {
					steps.drain(..steps.len() - 60);
				}
			}
		});
		self.tasks_changed(task_id);
	}

	fn tasks_log(&mut self, task_id: &str, text: &str, file: &str) {
		self.tasks_update(task_id, |t| {
			if t.list("steps").is_empty() {
				t["steps"] = json!([{ "id": 1, "title": "Working", "status": "active", "at": now(), "by": t["worker"], "logs": [], "unnamed": true }]);
			}
			let Some(step) = t["steps"].as_array_mut().and_then(|s| s.last_mut()) else { return };
			let Some(logs) = step["logs"].as_array_mut() else { return };
			// fold repeats into one line: "Changed Trip plan ×3"
			match logs.last_mut().filter(|l| l.s("text") == text) {
				Some(last) => last["times"] = json!(last.get("times").and_then(Value::as_i64).unwrap_or(1) + 1),
				None => logs.push(json!({ "at": now(), "text": text, "file": file })),
			}
			if logs.len() > 40 {
				logs.drain(..logs.len() - 40);
			}
		});
	}

	pub fn tasks_set_status(&mut self, task_id: &str, status: &str, note: Option<&str>) -> ZResult<Value> {
		let task = self.tasks_need(task_id)?.clone();
		if task.b("standing") {
			return Ok(task);
		}
		self.tasks_update(task_id, |t| {
			set(t, "status", status);
			if status == "done" || status == "failed" {
				Self::close_active(t, if status == "done" { "done" } else { "blocked" });
			}
			if let Some(note) = note.filter(|n| !n.is_empty()) {
				set(t, "result", clip(note, 300));
			}
		});
		// "allow for this task" ends with the task
		if ["done", "failed", "undone"].contains(&status) {
			for grant in self.notices_grants().iter().filter(|g| g.opt_s("task") == Some(task_id)) {
				self.notices_remove_grant(grant.s("id"));
			}
		}
		self.tasks_changed(task_id);
		Ok(self.tasks.get(task_id).cloned().expect("still there"))
	}

	/// Stop pauses the tasks of stopped agents; Resume puts them back (spec §2.3).
	pub fn tasks_agents_stopped(&mut self, ids: &[String], stopped: bool) {
		for task in self.tasks_list() {
			if !ids.iter().any(|i| i == task.s("worker")) || task.b("standing") {
				continue;
			}
			let (task_id, status) = (task.s("id"), task.s("status"));
			if stopped && OPEN.contains(&status) {
				self.tasks_update(task_id, |t| {
					set(t, "before", status);
					set(t, "status", "stopped");
				});
				self.tasks_changed(task_id);
			} else if !stopped && status == "stopped" {
				let before = task.opt_s("before").unwrap_or("working").to_string();
				self.tasks_update(task_id, |t| set(t, "status", before));
				self.tasks_changed(task_id);
			}
		}
	}

	// ── Undo this task (U1) ──────────────────────────────────────────────────

	/// Restores every file the task changed to its revision before the task, as new operations under
	/// an undo task of its own, so the undo can itself be undone. Files the task made go to the
	/// Trash; bindings it changed are reverted; apps it installed are switched off. A file the
	/// person edited since is left alone and listed, unless its path is in `force`.
	pub fn tasks_undo(&mut self, task_id: &str, actor: &Actor, force: &[String]) -> ZResult<Value> {
		let task = self.tasks_need(task_id)?.clone();
		if task.b("standing") {
			return Err(ZError::invalid("A standing task has no single request to undo"));
		}
		// a second pass is only for the files left for the person to choose, named in `force`
		let again = !task["undone"].is_null();
		if again && force.is_empty() {
			return Err(ZError::invalid("That task was already undone"));
		}
		let person = self.sessions.person().cloned().unwrap_or(Value::Null);
		let (person_id, person_name) = (person.s("id").to_string(), person.s("name").to_string());
		let title = format!("Undo “{}”", task.s("title"));
		let undo = self.tasks_create(NewTask { title: &title, by: &actor.id, worker: &actor.id, workspace: task.opt_s("workspace"), undo_of: Some(task_id), ..Default::default() });
		let undo_id = undo.s("id").to_string();
		let (mut restored, mut trashed, mut left) = (vec![], vec![], vec![]);
		for change in task.obj("changes").map(|c| c.values().cloned().collect::<Vec<_>>()).unwrap_or_default() {
			let path = change.s("path").to_string();
			let forced = force.contains(&path);
			if !self.store.exists(&path) || (again && !forced) {
				continue;
			}
			let doc_id = self.open(&path, None)?;
			let from_rev = change.i("fromRev");
			let person_edited = self.db.entries(&doc_id, from_rev)?.iter().any(|e| e.actor == person_id && e.task.as_deref() != Some(task_id));
			if person_edited && !forced && task.s("worker") != person_id {
				left.push(json!({ "path": path, "reason": format!("{person_name} edited it since") }));
				continue;
			}
			if change.b("created") {
				let to = self.trash_file(&path, actor, Some(&undo_id))?;
				trashed.push(json!({ "from": path, "to": to }));
				continue;
			}
			let before = self.store.doc(&doc_id).rev;
			let note = format!("undo of task {task_id}");
			let done = self.restore_file(&path, from_rev, actor, Some(&undo_id), Some(&note))?;
			if !done.ops.is_empty() {
				self.tasks_record(Some(&undo_id), &done.id, &done.path, done.rev, before, actor, false);
				restored.push(json!({ "path": path, "to": from_rev }));
			}
		}
		if !again {
			for b in task.list("bindings") {
				if self.store.exists(b.s("path")) {
					self.store.binding(b.s("path"), Some(json!({ "app": b["before"].get("app").cloned().unwrap_or(Value::Null), "role": b["before"].get("role").cloned().unwrap_or(Value::Null) })))?;
				}
			}
			// an app version the task installed is taken back: to the commit before it, or switched
			// off when it was new
			for a in task.list("apps") {
				match a.opt_s("before") {
					Some(before) => {
						let _ = self.apps.rollback(&self.store, a.s("id"), Some(before));
					}
					None => self.apps.set_disabled(a.s("id"), true),
				}
			}
		}
		self.tasks_update(task_id, |t| {
			set(t, "undone", json!({ "at": now(), "by": actor.id, "undo": undo_id }));
			set(t, "status", "undone");
		});
		self.tasks_changed(task_id);
		let result = format!("{} restored, {} to the Trash{}", restored.len(), trashed.len(), if left.is_empty() { String::new() } else { format!(", {} left for you to choose", left.len()) });
		self.tasks_update(&undo_id, |t| {
			set(t, "status", "done");
			set(t, "result", result);
		});
		self.tasks_changed(&undo_id);
		Ok(json!({ "task": task_id, "undo": undo_id, "restored": restored, "trashed": trashed, "left": left, "bindings": task.list("bindings").len(), "apps": task.list("apps").iter().map(|a| a["id"].clone()).collect::<Vec<_>>() }))
	}

	/// The monitor's report for the lock screen: what finished and what waits (spec §6.1).
	pub fn tasks_away_report(&self) -> Value {
		let since = self.sessions.account.get("lockedAt").and_then(Value::as_i64).unwrap_or(self.started);
		let done = self.tasks.values().filter(|t| !t.b("standing") && t["undoOf"].is_null() && t.s("status") == "done" && t.i("updated") >= since).count();
		let waiting = self.notices_list().iter().filter(|n| !n.list("actions").is_empty() && n.get("answer").is_none_or(Value::is_null) && !n.b("expired") && n.s("kind") != "info").count();
		json!({ "since": since, "done": done, "waiting": waiting })
	}
}
