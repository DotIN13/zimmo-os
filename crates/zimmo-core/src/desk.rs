//! The desktop: windows, widgets, workspaces, what the person is looking at, and the shell's own
//! state (spec §5).
//!
//! A window is one view of one file through its app. Its state is the file's, kept by the Core, so a
//! window that is hidden, suspended or closed still takes changes. Two rules protect the person's
//! hands (U2): new windows open behind the focused one and never take focus, and an agent's change to
//! the focused window waits behind a bar until the person applies it.
//!
//! What is kept: each window, each workspace and each change waiting behind a bar is a record, one
//! row each; the workspace on screen and the focused window are one small record. The shell's own
//! state is a real file, `~/Settings/Shell.shell`, changed only through `commit`. The calls that
//! reach all this (desktop_*, workspace_*, window_*) are in `tools/desk.rs`.

use crate::apps::App;
use crate::can::{Actor, Resource};
use crate::core::{Committed, Core, Inner};
use crate::db::{Db, Table};
use crate::error::{ZError, ZResult};
use crate::packages::action_ops;
use crate::tools::{Ctx, Registry};
use crate::util::{clip, id, mtime_ms, now, set, truthy, unset, Rec};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use zimmo_doc::patch::{pointer, segments};
use zimmo_doc::Op;

#[path = "tools/desk.rs"]
mod calls;

#[cfg(test)]
#[path = "desk_tests.rs"]
mod tests;

pub struct Desk {
	/// window id → the window, as it is stored.
	pub windows: Table,
	/// workspace id → `{ id, name, creator }`, in the order the person sees them.
	pub workspaces: Table,
	/// One row, "view": `{ current, focus }`, the workspace on screen and the window the person is in.
	view: Table,
	/// Each change waiting behind a window's bar: `{ id, window, actor, task, baseRev, ops, at }`.
	held: Table,
	/// window id → `{ agents }`, the agents let to edit live there.
	live: Table,
	/// window id → the last snapshot its frame sent. Not kept across a restart.
	pub snapshots: HashMap<String, Value>,
	/// call id → the answer a window's page owes; None until it comes.
	page_calls: HashMap<String, Option<Value>>,
	/// How long a page has to answer, in ms (`ZIMMO_PAGE_WAIT_MS`, read when the Core starts).
	pub page_wait: u64,
	/// The file id of the shell's state, once it has been opened.
	shell_id: Option<String>,
}

impl Desk {
	pub fn load(db: &Db) -> ZResult<Desk> {
		Ok(Desk {
			windows: Table::load(db, "window")?,
			workspaces: Table::load(db, "workspace")?,
			view: Table::load(db, "desk")?,
			held: Table::load(db, "held")?,
			live: Table::load(db, "live")?,
			snapshots: HashMap::new(),
			page_calls: HashMap::new(),
			page_wait: std::env::var("ZIMMO_PAGE_WAIT_MS").ok().and_then(|v| v.trim().parse().ok()).filter(|ms| *ms > 0).unwrap_or(10_000),
			shell_id: None,
		})
	}

	/// The workspace on screen.
	pub fn current(&self) -> Option<&str> {
		self.view.get("view").and_then(|v| v.opt_s("current"))
	}

	/// The window the person is in.
	pub fn focus(&self) -> Option<&str> {
		self.view.get("view").and_then(|v| v.opt_s("focus"))
	}

	/// The changes waiting on a window, oldest first.
	fn queue(&self, window: &str) -> Vec<&Value> {
		self.held.values().filter(|h| h.s("window") == window).collect()
	}

	/// The agents let to edit a window live.
	fn live_of(&self, window: &str) -> Vec<String> {
		self.live.get(window).map(|l| l.strings("agents")).unwrap_or_default()
	}
}

pub fn bind(r: &mut Registry) {
	calls::bind(r);
}

fn shell_default() -> Value {
	json!({
		"theme": { "mode": "light", "accent": "#007aff", "corners": "soft", "font": "system", "density": "comfortable", "tokens": {} },
		"wallpaper": { "image": "/System/Art/wallpaper.jpg" },
		"menubar": { "left": ["zimmo.workspace-name"], "right": ["zimmo.battery", "zimmo.clock"] },
		"dock": { "items": ["~", "/System/Apps/doc.app", "/System/Apps/image.app", "zimmo.agent-work"], "position": "bottom", "size": 50, "autohide": false },
		"desktop": { "icons": ["~/Documents"] },
		"lock": { "image": null, "widgets": ["zimmo.task-report"] },
		"composer": { "position": "bottom", "suggestions": ["Make me a sticker that says hello", "Tidy my Desktop"] },
		"workspaces": {},
		"devices": {},
		"locked": [],
	})
}

/// A number rounded as a browser rounds it: halves go up.
fn round(n: f64) -> i64 {
	(n + 0.5).floor() as i64
}

/// One coordinate of a place on the desktop: a whole number of px, kept on any screen there could be.
fn coord(n: Option<&Value>) -> ZResult<i64> {
	let n = n.and_then(Value::as_f64).filter(|n| n.is_finite()).ok_or_else(|| ZError::invalid("A place is { x, y } in px"))?;
	Ok(round(n).clamp(0, 16000))
}

/// The x, y, w and h of a place that are numbers, as whole px.
fn pick(place: &Value) -> Vec<(&'static str, Value)> {
	["x", "y", "w", "h"].into_iter().filter_map(|k| place.get(k).and_then(Value::as_f64).map(|n| (k, json!(round(n))))).collect()
}

/// A file's name without its folders and its ending: what a window is called.
fn title_of(file: &str) -> &str {
	let base = file.rsplit('/').next().unwrap_or(file);
	match base.rfind('.') {
		Some(at) if at + 1 < base.len() => &base[..at],
		_ => base,
	}
}

fn z_of(w: &Value) -> f64 {
	w["z"].as_f64().unwrap_or(0.0)
}

/// The parts of the shell a change touches: "wallpaper", "dock", …; "*" stands for the whole.
fn shell_parts(ops: &[Op]) -> ZResult<Vec<String>> {
	let mut parts: Vec<String> = vec![];
	let mut add = |path: &str| -> ZResult<()> {
		let part = segments(path)?.into_iter().next().unwrap_or("*".into());
		if !parts.contains(&part) {
			parts.push(part);
		}
		Ok(())
	};
	for op in ops {
		add(op.path())?;
		// a move takes from one part what it puts in another
		if let Op::Move { from, .. } = op {
			add(from)?;
		}
	}
	Ok(parts)
}

fn cannot_open(message: impl Into<String>, reason: &str) -> ZError {
	ZError::new("cannot_open", message).with("reason", json!(reason))
}

/// What a new window is opened on: a file, or an app to make one with.
#[derive(Default)]
pub struct Open<'a> {
	pub file: Option<&'a str>,
	pub app: Option<&'a str>,
	pub state: Option<&'a Value>,
	pub place: Option<&'a Value>,
	pub workspace: Option<&'a str>,
	pub title: Option<&'a str>,
}

impl Inner {
	/// The shell's state file.
	pub fn desk_shell_path(&self) -> String {
		format!("{}/Settings/Shell.shell", self.home())
	}

	pub fn desk_first_run(&mut self) -> ZResult<()> {
		let person = self.sessions.person().map(|p| p.s("id").to_string());
		let Some(person) = person.and_then(|p| self.actor(&p)) else { return Ok(()) };
		let shell = self.desk_shell_path();
		if !self.store.exists(&shell) {
			self.create_file(&shell, Some("zimmo.shell"), None, Some(&shell_default()), None, &person, None, false)?;
		}
		self.desk_shell_known();
		if self.desk.workspaces.rows.is_empty() {
			self.desk_create_workspace("Home", &person);
		}
		Ok(())
	}

	// ── the shell's own state: one file, changed like any other (spec §5.1) ──

	/// The shell's state, once there is one.
	pub fn desk_shell(&self) -> Option<Value> {
		let path = self.desk_shell_path();
		let file = self.store.host(&path).ok()?;
		let open = self.desk.shell_id.as_deref().and_then(|id| self.store.known(id)).filter(|doc| doc.path == path && doc.mtime == mtime_ms(&file));
		if let Some(doc) = open {
			return Some(doc.state().clone());
		}
		// not opened since the Core started, or edited outside since: what the file holds is its state
		let text = std::fs::read_to_string(&file).ok()?;
		Some(match serde_json::from_str::<Value>(&text) {
			Ok(mut value) => {
				unset(&mut value, "$app");
				zimmo_doc::normalize(value)
			}
			Err(_) => json!({ "text": text }),
		})
	}

	/// Opens the shell's state, so an edit made to its file outside is taken in and `desk_shell` reads
	/// it from memory.
	fn desk_shell_known(&mut self) {
		let path = self.desk_shell_path();
		self.desk.shell_id = self.open(&path, None).ok();
		// the apps the person chose for kinds of file (Settings) go with the apps themselves
		let chosen = self.desk_shell().map(|s| s["defaults"].clone()).unwrap_or(Value::Null);
		self.apps.by_ending = chosen.as_object().into_iter().flatten().filter_map(|(ending, id)| Some((ending.to_lowercase(), id.as_str()?.to_string()))).collect();
	}

	/// An agent changing Shell.shell needs shell.customize for each part, and the part not locked
	/// (spec §5.1).
	pub fn desk_guard_shell(&self, actor: &Actor, path: &str, ops: &[Op]) -> ZResult<()> {
		// (the Core itself only keeps the shell in step with the files: an icon's place follows its file)
		if actor.is_person() || actor.kind == "core" || path != self.desk_shell_path() {
			return Ok(());
		}
		let before = self.desk_shell().unwrap_or(json!({}));
		let keys = |v: &Value| v.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
		let mut parts: Vec<String> = shell_parts(ops)?.into_iter().filter(|part| part != "*").collect();
		// a change to the whole state touches the parts it leaves different
		for op in ops.iter().filter(|op| op.path().is_empty()) {
			let touched: Vec<String> = match op {
				Op::Add { value, .. } | Op::Replace { value, .. } => {
					let same = |k: &String| before.get(k).map(Value::to_string) == value.get(k).map(Value::to_string);
					keys(&before).into_iter().chain(keys(value)).filter(|k| !same(k)).collect()
				}
				Op::Test { .. } => vec![],
				_ => keys(&before),
			};
			for part in touched {
				if !parts.contains(&part) {
					parts.push(part);
				}
			}
		}
		// whether agents work in a sandbox is the person's alone, whatever an agent may customise
		if parts.iter().any(|p| p == "agents") {
			return Err(ZError::no_capability(format!("Only {} decides whether agents work in a sandbox", self.sessions.person().map(|p| p.s("name").to_string()).unwrap_or_else(|| "the person".into()))));
		}
		for part in parts {
			self.must(actor, "shell.customize", &Resource::part(part))?;
		}
		Ok(())
	}

	/// Agent changes to the shell apply live with a toast and an Undo of that one change.
	pub fn desk_shell_changed(&mut self, ops: &[Op], actor: &str, task: Option<&str>) {
		self.desk_shell_known();
		// the sandbox switched (Settings, Agents): sessions started the other way start again
		if ops.iter().any(|op| op.path().is_empty() || op.path().starts_with("/agents")) {
			self.agents_fence_changed();
		}
		let shell = self.desk_shell();
		self.emit("shell.changed", json!({ "actor": actor, "task": task, "shell": shell }));
		let Some(who) = self.actor(actor).filter(|a| a.is_agent()) else { return };
		let part = shell_parts(ops).ok().and_then(|p| p.into_iter().next()).unwrap_or_default();
		let what = match part.as_str() {
			"wallpaper" => "your wallpaper",
			"dock" => "the dock",
			"menubar" => "the menu bar",
			"theme" => "the theme",
			"composer" => "the composer",
			"lock" => "the lock screen",
			"desktop" => "the desktop",
			_ => "the desktop's look",
		};
		let path = self.desk_shell_path();
		let Some(rev) = self.desk.shell_id.as_deref().and_then(|id| self.store.known(id)).map(|doc| doc.rev) else { return };
		let core = self.core_actor();
		let told = self.notices_send(
			&core,
			&json!({
				"kind": "info",
				"title": format!("{} changed {what}", who.name),
				"about": actor,
				"task": task,
				"actions": [{ "id": "undo", "label": "Undo" }],
				"data": { "undo": { "path": path, "rev": rev } },
			}),
		);
		if let Err(e) = told {
			eprintln!("[core] a change to the shell could not be told: {}", e.message);
		}
	}

	// ── Desktop icons: where each one was put ────────────────────────────────
	//
	// An icon nobody has moved sits in the grid. A moved one has a place in the shell's state, under
	// /desktop/places, by the file's name: so it is in the log, credited, and can be undone like any
	// other change to the shell.

	/// Puts the icon of a file in ~/Desktop at { x, y } (px from the desktop's top left), or back in
	/// the grid (None).
	pub fn desk_place_icon(&mut self, zpath: &str, place: Option<&Value>, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let p = self.store.norm(zpath)?;
		let name = self.desk_icon_name(&p).filter(|_| self.store.exists(&p)).ok_or_else(|| ZError::not_found(format!("{zpath} is not a file on the Desktop")))?;
		let place = match place.filter(|p| !p.is_null()) {
			Some(place) => Some(json!({ "x": coord(place.get("x"))?, "y": coord(place.get("y"))? })),
			None => None,
		};
		let ops = self.desk_place_ops(&name, place.as_ref());
		if ops.is_empty() {
			return Ok(json!({ "path": p, "place": null }));
		}
		let shell = self.desk_shell_path();
		let done = self.commit(&shell, None, &ops, actor, task, None, None)?;
		let now = self.desk_shell().map(|s| s["desktop"]["places"][name.as_str()].clone()).unwrap_or(Value::Null);
		Ok(json!({ "path": p, "place": now, "rev": done.rev }))
	}

	/// A file's name when it sits directly in ~/Desktop, else None.
	fn desk_icon_name(&self, p: &str) -> Option<String> {
		let name = p.strip_prefix(&format!("{}/Desktop/", self.home()))?;
		(!name.is_empty() && !name.contains('/')).then(|| name.to_string())
	}

	fn desk_place_ops(&self, name: &str, place: Option<&Value>) -> Vec<Op> {
		let desktop = self.desk_shell().map(|s| s["desktop"].clone()).unwrap_or(Value::Null);
		let key = pointer(&["desktop", "places", name]);
		let Some(place) = place else {
			return if truthy(desktop["places"].get(name)) { vec![Op::Remove { path: key, list: None }] } else { vec![] };
		};
		let mut ops = vec![];
		if !truthy(Some(&desktop)) {
			ops.push(Op::Add { path: "/desktop".into(), value: json!({}), list: None });
		}
		if !truthy(desktop.get("places")) {
			ops.push(Op::Add { path: "/desktop/places".into(), value: json!({}), list: None });
		}
		ops.push(Op::Add { path: key, value: place.clone(), list: None });
		ops
	}

	/// A file moved, was renamed or went to the Trash (`to` None): its icon's place goes with it, or
	/// goes.
	pub fn desk_icon_moved(&mut self, from: &str, to: Option<&str>) {
		let Some(was) = self.desk_icon_name(from) else { return };
		let Some(place) = self.desk_shell().map(|s| s["desktop"]["places"][was.as_str()].clone()).filter(|p| truthy(Some(p))) else { return };
		let mut ops = self.desk_place_ops(&was, None);
		if let Some(now) = to.and_then(|to| self.desk_icon_name(to)) {
			ops.push(Op::Add { path: pointer(&["desktop", "places", now.as_str()]), value: place, list: None });
		}
		let (shell, core) = (self.desk_shell_path(), self.core_actor());
		if let Err(e) = self.commit(&shell, None, &ops, &core, None, None, None) {
			eprintln!("[core] the place of an icon could not follow {from}: {}", e.message);
		}
	}

	// ── workspaces (spec §5.2) ───────────────────────────────────────────────

	fn desk_workspaces(&self) -> Vec<Value> {
		self.desk.workspaces.values().cloned().collect()
	}

	/// Sets the workspace on screen ("current") or the window the person is in ("focus").
	fn desk_view_set(&mut self, key: &str, value: Option<&str>) {
		let mut view = self.desk.view.get("view").cloned().unwrap_or(json!({ "current": null, "focus": null }));
		if view.opt_s(key) == value {
			return;
		}
		set(&mut view, key, json!(value));
		self.desk.view.put(&mut self.db, "view", view);
	}

	fn desk_workspaces_changed(&mut self, actor: &Actor) {
		let workspaces = self.desk_workspaces();
		self.emit("workspace.changed", json!({ "actor": actor.id, "workspaces": workspaces }));
	}

	pub fn desk_create_workspace(&mut self, name: &str, actor: &Actor) -> Value {
		let ws = json!({ "id": id("w_", 4), "name": clip(if name.is_empty() { "Workspace" } else { name }, 40), "creator": actor.id });
		self.desk.workspaces.put(&mut self.db, ws.s("id"), ws.clone());
		if self.desk.current().is_none() {
			self.desk_view_set("current", ws.opt_s("id"));
		}
		self.desk_workspaces_changed(actor);
		ws
	}

	pub fn desk_workspace(&self, ws: &str) -> ZResult<&Value> {
		self.desk.workspaces.get(ws).ok_or_else(|| ZError::not_found(format!("No workspace \"{ws}\"")))
	}

	pub fn desk_rename_workspace(&mut self, ws: &str, name: &str, actor: &Actor) -> ZResult<Value> {
		let creator = self.desk_workspace(ws)?.s("creator").to_string();
		self.must(actor, "workspace.edit", &Resource::owner(creator))?;
		if let Some(row) = self.desk.workspaces.get_mut(ws) {
			set(row, "name", clip(name, 40));
		}
		self.desk.workspaces.save(&mut self.db, ws);
		self.desk_workspaces_changed(actor);
		Ok(self.desk_workspace(ws)?.clone())
	}

	/// Removing a workspace moves its windows to the one beside it; the last one stays.
	pub fn desk_remove_workspace(&mut self, ws: &str, actor: &Actor) -> ZResult<Value> {
		let creator = self.desk_workspace(ws)?.s("creator").to_string();
		self.must(actor, "workspace.edit", &Resource::owner(creator))?;
		if self.desk.workspaces.rows.len() < 2 {
			return Err(ZError::invalid("The last workspace cannot be removed"));
		}
		let at = self.desk.workspaces.rows.get_index_of(ws).unwrap_or(0);
		self.desk.workspaces.remove(&self.db, ws);
		let next = self.desk.workspaces.rows.get_index(at.saturating_sub(1)).map(|(id, _)| id.clone()).unwrap_or_default();
		let moved: Vec<String> = self.desk.windows.values().filter(|w| w.s("workspace") == ws).map(|w| w.s("id").to_string()).collect();
		for window in moved {
			self.desk_update(&window, |w| set(w, "workspace", next.clone()));
		}
		if self.desk.current() == Some(ws) {
			self.desk_view_set("current", Some(&next));
		}
		self.desk_workspaces_changed(actor);
		Ok(json!({ "removed": ws }))
	}

	/// Only the person switches their view (spec §5.2); the caller has checked.
	pub fn desk_switch_workspace(&mut self, ws: &str, actor: &Actor) -> ZResult<Value> {
		self.desk_workspace(ws)?;
		self.desk_view_set("current", Some(ws));
		self.desk_view_set("focus", None);
		self.emit("workspace.switched", json!({ "actor": actor.id, "workspace": ws }));
		Ok(json!({ "current": ws }))
	}

	// ── windows ──────────────────────────────────────────────────────────────

	pub fn desk_need(&self, window: &str) -> ZResult<&Value> {
		self.desk.windows.get(window).ok_or_else(|| ZError::not_found(format!("No window \"{window}\"")))
	}

	/// A window as it is stored: `{ id, file, app, … }`.
	/// The window the person is in, when it is still there.
	pub fn desk_focused(&self) -> Option<String> {
		let focus = self.desk.view.get("view")?.opt_s("focus")?.to_string();
		self.desk.windows.get(&focus).map(|_| focus)
	}

	pub fn desk_window(&self, window: &str) -> Option<Value> {
		self.desk.windows.get(window).cloned()
	}

	/// The ids of the windows showing a file.
	pub fn desk_windows_of(&self, path: &str) -> Vec<String> {
		self.desk.windows.values().filter(|w| w.s("file") == path).map(|w| w.s("id").to_string()).collect()
	}

	/// Changes a window's record in place and saves it.
	fn desk_update(&mut self, window: &str, change: impl FnOnce(&mut Value)) {
		if let Some(w) = self.desk.windows.get_mut(window) {
			change(w);
		}
		self.desk.windows.save(&mut self.db, window);
	}

	/// A window as others see it: the stored window plus its title, app name and what waits on it.
	pub fn desk_view(&mut self, w: &Value) -> Value {
		let app = self.apps.get(w.s("app"));
		let held = self.desk.queue(w.s("id"));
		let waiting = if held.is_empty() {
			Value::Null
		} else {
			let mut by: Vec<&str> = vec![];
			for h in &held {
				if !by.contains(&h.s("actor")) {
					by.push(h.s("actor"));
				}
			}
			json!({ "count": held.iter().map(|h| h.list("ops").len()).sum::<usize>(), "by": by })
		};
		let mut view = w.clone();
		set(&mut view, "title", title_of(w.s("file")));
		set(&mut view, "appName", json!(app.as_ref().map(|a| a.name.clone())));
		set(&mut view, "appId", json!(app.as_ref().map(|a| a.id.clone())));
		set(&mut view, "held", waiting);
		set(&mut view, "live", json!(self.desk.live_of(w.s("id"))));
		view
	}

	/// The view of a window by its id; null when it is gone.
	fn desk_view_of(&mut self, window: &str) -> Value {
		match self.desk.windows.get(window).cloned() {
			Some(w) => self.desk_view(&w),
			None => Value::Null,
		}
	}

	/// What `desktop_get` answers: workspaces, windows, widgets, focus, devices, who is here.
	pub fn desk_describe(&mut self, actor: Option<&Actor>) -> Value {
		// whoever draws the desktop draws the shell too: an edit made to its file outside is taken in here
		self.desk_shell_known();
		let visible: Vec<Value> = self.desk.windows.values().filter(|w| actor.is_none_or(|a| !a.is_agent() || self.can(a, "window.read", &Resource::path(w.s("file"))).ok())).cloned().collect();
		let all: Vec<Value> = visible.iter().map(|w| self.desk_view(w)).collect();
		let mut devices: Vec<Value> = vec![];
		for token in self.sessions.account.obj("tokens").into_iter().flat_map(|t| t.values()) {
			let device = token.get("device").cloned().unwrap_or(Value::Null);
			if !devices.contains(&device) {
				devices.push(device);
			}
		}
		let here = self.sessions.person().filter(|_| !self.sessions.account.b("locked")).map(|p| p.s("id").to_string());
		let agents: Vec<String> = self.sessions_roster().iter().filter(|a| a.b("signedIn") && !a.b("stopped")).map(|a| a.s("id").to_string()).collect();
		let online: Vec<Value> = here.into_iter().chain(agents).map(|who| self.face(Some(&who))).filter(|face| !face.is_null()).collect();
		let (widgets, windows): (Vec<Value>, Vec<Value>) = all.into_iter().partition(|w| w.b("widget"));
		json!({
			"workspaces": self.desk_workspaces(),
			"current": self.desk.current(),
			"focus": self.desk.focus(),
			"windows": windows,
			"widgets": widgets,
			"devices": devices,
			"online": online,
		})
	}

	/// Opens a window on a file, or on a new file made from an app's starting state. The person's
	/// windows open in front; anyone else's open behind the focused one (U2).
	pub fn desk_open(&mut self, what: Open, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let home = self.home();
		let file = what.file.filter(|f| !f.is_empty());
		let mut chosen = match what.app.filter(|a| !a.is_empty()) {
			Some(app) => Some(self.apps.get(app).ok_or_else(|| cannot_open(format!("No app \"{app}\" is installed here"), "missing_app"))?),
			None => None,
		};
		let zpath = match file.filter(|f| self.store.exists(f)) {
			Some(file) => {
				let p = self.store.norm(file)?;
				if self.store.is_folder(&p) {
					// (the reference build opened a folder for anyone; here it is asked about like any window)
					self.must(actor, "window.open", &Resource::path(&p).task(task))?;
					let folders = self.apps.get("zimmo.folders").ok_or_else(|| cannot_open("No app here opens folders", "no_app"))?;
					let view = self.desk_folder_view(&p, actor, task)?;
					return self.desk_place(&view, &folders, what.place, what.workspace, actor, task);
				}
				p
			}
			None => {
				if chosen.is_none() {
					if let Some(file) = file {
						let p = self.store.norm(file)?;
						chosen = self.apps.for_file(&p, None, None);
					}
				}
				let Some(app) = chosen.clone() else {
					return Err(match file {
						Some(file) => ZError::not_found(format!("Nothing at {file}")),
						None => ZError::invalid("window_create needs a file, or an app to make one with"),
					});
				};
				let ext = app.manifest["creates"].opt_s("ext").or(app.manifest.list("opens").first().and_then(|o| o.opt_s("ext"))).unwrap_or(".txt");
				// a new file starts as a draft: the person's in Drafts, an agent's in its own folder (spec §5)
				let drafts = if actor.is_agent() { format!("{home}/Agents/{}", actor.id) } else { format!("{home}/Drafts") };
				let mut stem = what.title.unwrap_or("Untitled").replace(['/', '\\'], " ");
				let cut = stem.len().saturating_sub(ext.len());
				if stem.is_char_boundary(cut) && stem[cut..].eq_ignore_ascii_case(ext) {
					stem.truncate(cut);
				}
				if stem.is_empty() {
					stem = "Untitled".into();
				}
				let zpath = match file {
					Some(file) => self.store.norm(file)?,
					None => self.store.free_name(&drafts, &format!("{stem}{ext}")),
				};
				self.must(actor, "file.write", &Resource::path(&zpath).task(task))?;
				let first = what.state.filter(|s| !s.is_null()).cloned().or(app.manifest["creates"].get("state").filter(|s| !s.is_null()).cloned()).unwrap_or(json!({}));
				// a file made by an installed app is bound to the commit that made it (spec §4.2)
				let bound = if app.built_in { app.id.clone() } else { app.app_ref() };
				self.create_file(&zpath, Some(&bound), None, Some(&first), None, actor, task, file.is_none())?;
				zpath
			}
		};
		self.must(actor, "window.open", &Resource::path(&zpath).task(task))?;
		let doc = self.open(&zpath, None)?;
		let mime = self.store.doc(&doc).mime.clone();
		let chosen = match chosen {
			Some(app) => app,
			None => {
				let binding = self.store.binding(&zpath, None)?;
				self.apps.for_file(&zpath, Some(&binding), mime.as_deref()).ok_or_else(|| {
					let refusal = cannot_open(format!("No app here opens {}", zpath.rsplit('/').next().unwrap_or(&zpath)), "no_app");
					match &mime {
						Some(mime) => refusal.with("type", json!(mime)),
						None => refusal,
					}
				})?
			}
		};
		if chosen.disabled {
			return Err(cannot_open(format!("{} is switched off", chosen.name), "disabled_app"));
		}
		self.desk_place(&zpath, &chosen, what.place, what.workspace, actor, task)
	}

	// a folder opens in the folder browser, whose state is its own small file: { path, view }
	fn desk_folder_view(&mut self, folder: &str, actor: &Actor, task: Option<&str>) -> ZResult<String> {
		let dir = format!("{}/Settings/Views", self.home());
		let name = folder.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("Home");
		let file = self.store.free_name(&dir, &format!("{name}.folder"));
		let id = self.store.create(&self.db, &mut self.apps, &file, Some("zimmo.folders"), None, Some(&json!({ "path": folder, "view": "list", "filter": "all" })), None, &actor.id, task, false)?;
		Ok(self.store.doc(&id).path.clone())
	}

	fn desk_place(&mut self, zpath: &str, chosen: &App, place: Option<&Value>, workspace: Option<&str>, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let doc = self.open(zpath, None)?;
		let rev = self.store.doc(&doc).rev;
		let shape = &chosen.manifest["window"];
		let widget = shape.b("widget");
		let count = self.desk.windows.values().filter(|w| w.b("widget") == widget).count() as i64;
		let (x, y) = if widget { (26 + (count % 3) * 14, 22 + count * 204) } else { (250 + (count % 6) * 36, 64 + (count % 6) * 30) };
		let size = |side: &str, usual: i64| shape.get(side).filter(|n| !n.is_null()).cloned().unwrap_or(json!(usual));
		let mut spot = json!({ "x": x, "y": y, "w": size("w", 520), "h": size("h", 420) });
		for (key, value) in place.and_then(Value::as_object).into_iter().flatten() {
			spot[key.as_str()] = value.clone();
		}
		let top = self.desk.windows.values().map(z_of).fold(0.0, f64::max);
		let mine = actor.is_person();
		let focused = self.desk.focus().and_then(|f| self.desk.windows.get(f)).map(z_of);
		let z = match focused {
			Some(focused) if !mine => json!(focused - 0.5),
			_ => json!(top as i64 + 1),
		};
		let workspace = if widget {
			Some("*".to_string())
		} else {
			match workspace.filter(|ws| self.desk.workspaces.get(ws).is_some()) {
				Some(ws) => Some(ws.to_string()),
				None => self.desk_workspace_for(task),
			}
		};
		let window = id("win_", 5);
		let turn = [json!(-3), json!(2.5), json!(-1.5), json!(3)];
		let w = json!({
			"id": window,
			"file": zpath,
			"rev": rev,
			"app": chosen.app_ref(),
			"workspace": workspace,
			"place": { "desktop": spot },
			"z": z,
			"minimized": false,
			"maximized": false,
			"suspended": false,
			"opener": actor.id,
			"summary": title_of(zpath),
			"exposes": chosen.manifest.get("exposes") != Some(&Value::Bool(false)),
			"widget": widget,
			"network": true,
			"task": task,
			"rotation": if widget { turn[(count % 4) as usize].clone() } else { json!(0) },
		});
		self.desk.windows.put(&mut self.db, &window, w);
		let focus = mine && !widget;
		if focus {
			self.desk_view_set("focus", Some(&window));
		}
		self.desk_renumber();
		self.tasks_record_window(task, &window);
		let view = self.desk_view_of(&window);
		let order = self.desk_order();
		self.emit("window.opened", json!({ "actor": actor.id, "task": task, "window": view, "order": order }));
		if focus {
			self.emit("person.focus", json!({ "actor": actor.id, "window": window, "workspace": view["workspace"], "order": self.desk_order() }));
		}
		Ok(view)
	}

	// agents open windows on the workspace where their task was asked (spec §5.2)
	fn desk_workspace_for(&self, task: Option<&str>) -> Option<String> {
		let asked = task.and_then(|t| self.tasks_get(t)).and_then(|t| t.opt_s("workspace")).filter(|ws| self.desk.workspaces.get(ws).is_some());
		asked.or(self.desk.current()).map(str::to_string)
	}

	/// The windows from the back to the front, by id. Every event that may have changed how they lie
	/// carries it, so a screen never has to work the order out from one window's number.
	pub fn desk_order(&self) -> Vec<String> {
		let mut order: Vec<(String, f64)> = self.desk.windows.values().filter(|w| !w.b("widget")).map(|w| (w.s("id").to_string(), z_of(w))).collect();
		order.sort_by(|a, b| a.1.total_cmp(&b.1));
		order.into_iter().map(|(id, _)| id).collect()
	}

	/// Windows are numbered from the back, 1 up, in the order they lie.
	fn desk_renumber(&mut self) {
		let mut order: Vec<(String, f64)> = self.desk.windows.values().map(|w| (w.s("id").to_string(), z_of(w))).collect();
		order.sort_by(|a, b| a.1.total_cmp(&b.1));
		for (at, (window, _)) in order.iter().enumerate() {
			let z = json!(at + 1);
			if self.desk.windows.get(window).is_some_and(|w| w["z"] != z) {
				self.desk_update(window, |w| set(w, "z", z));
			}
		}
	}

	/// A file's revision moved; its windows show the new one.
	pub fn desk_touch(&mut self, window: &str, rev: i64) {
		if self.desk.windows.get(window).is_some_and(|w| w.i("rev") != rev) {
			self.desk_update(window, |w| set(w, "rev", rev));
		}
	}

	// ── changes, and the hold on the window the person is in ─────────────────

	/// A change to a window's state. The person's change lands at once. An agent's change to the window
	/// the person is focused on is queued behind a bar ("Scout has 3 changes"), unless the person
	/// ticked "let Scout edit live here" (spec §5).
	pub fn desk_change(&mut self, window: &str, base_rev: Option<i64>, ops: &[Op], origin: Option<&str>, actor: &Actor, task: Option<&str>) -> ZResult<Committed> {
		let w = self.desk_need(window)?;
		let (file, base) = (w.s("file").to_string(), base_rev.unwrap_or(w.i("rev")));
		let held = !actor.is_person() && self.desk.focus() == Some(window) && !self.sessions.account.b("locked") && !self.desk.live_of(window).contains(&actor.id);
		self.desk_guard_shell(actor, &file, ops)?;
		let answer = self.can(actor, "window.change", &Resource::path(&file).task(task).held(held));
		if answer.code() == Some("held") {
			let entry = id("", 4);
			self.desk.held.put(&mut self.db, &entry, json!({ "id": entry, "window": window, "actor": actor.id, "task": task, "baseRev": base, "ops": Op::list_to_value(ops), "at": now() }));
			let position = self.desk.queue(window).len();
			let view = self.desk_view_of(window);
			self.emit("shell.held", json!({ "actor": actor.id, "task": task, "window": view, "order": self.desk_order() }));
			return Err(ZError::new("held", format!("{}. Queued at position {position}.", answer.message())).with("queued", json!(true)).with("position", json!(position)));
		}
		answer.into_result()?;
		self.commit(&file, Some(base), ops, actor, task, None, origin)
	}

	/// Takes the changes waiting on a window out of the queue.
	fn desk_take_queue(&mut self, window: &str) -> Vec<Value> {
		let queue: Vec<Value> = self.desk.queue(window).into_iter().cloned().collect();
		for h in &queue {
			self.desk.held.remove(&self.db, h.s("id"));
		}
		queue
	}

	/// The person presses Apply (or throws the waiting changes away).
	pub fn desk_apply_held(&mut self, window: &str, discard: bool) -> ZResult<Value> {
		self.desk_need(window)?;
		let queue = self.desk_take_queue(window);
		let mut results = vec![];
		if !discard {
			for h in &queue {
				// (the file is read each time: a draft moves out of Drafts at its first change)
				let Some(file) = self.desk.windows.get(window).map(|w| w.s("file").to_string()) else { break };
				let done = match (self.actor(h.s("actor")), Op::list_from_value(&h["ops"])) {
					(Some(actor), Ok(ops)) => self.commit(&file, Some(h.i("baseRev")), &ops, &actor, h.opt_s("task"), None, None),
					(_, Err(e)) => Err(e.into()),
					(None, _) => Err(ZError::invalid("Nobody is behind that change any more")),
				};
				results.push(match done {
					Ok(done) => json!({ "actor": h["actor"], "rev": done.rev, "ops": done.ops.len() }),
					Err(e) => json!({ "actor": h["actor"], "error": e.code, "message": e.message }),
				});
			}
		}
		let view = self.desk_view_of(window);
		self.emit("shell.held", json!({ "window": view, "applied": results, "discarded": discard, "order": self.desk_order() }));
		Ok(json!({ "applied": results, "discarded": if discard { queue.len() } else { 0 } }))
	}

	/// What the waiting changes would do, for Show: each operation with who wants it.
	pub fn desk_held_preview(&mut self, window: &str) -> Vec<Value> {
		let queue: Vec<Value> = self.desk.queue(window).into_iter().cloned().collect();
		let mut out = vec![];
		for h in &queue {
			let actor = self.face(h.opt_s("actor"));
			out.extend(h.list("ops").iter().map(|op| json!({ "actor": actor, "op": op })));
		}
		out
	}

	/// "Let Scout edit live here": the hold no longer stops this agent on this window, and what it had
	/// waiting is applied.
	pub fn desk_set_live(&mut self, window: &str, agent: &str, on: bool) -> ZResult<Value> {
		self.desk_need(window)?;
		let mut list = self.desk.live_of(window);
		list.retain(|a| a != agent);
		if on {
			list.push(agent.to_string());
		}
		self.desk.live.put(&mut self.db, window, json!({ "agents": list }));
		if on && self.desk.queue(window).iter().any(|h| h.s("actor") == agent) {
			return self.desk_apply_held(window, false);
		}
		let view = self.desk_view_of(window);
		self.emit("shell.held", json!({ "window": view, "order": self.desk_order() }));
		Ok(json!({ "live": list }))
	}

	// ── an app's actions, run on a window ────────────────────────────────────

	/// Runs an app's action on a window, as far as the Core can by itself. Most actions are operations
	/// the Core fills in; one that names a `file` field writes the file's bytes. An action marked
	/// `page` is carried out by the window's page (a click, a crop): whether the one who asked may do
	/// it is settled here, and None is returned for `act` to ask the page.
	pub fn desk_act(&mut self, window: &str, action: &str, input: &Value, actor: &Actor, task: Option<&str>) -> ZResult<Option<Value>> {
		let w = self.desk_need(window)?;
		let (file, rev, app) = (w.s("file").to_string(), w.i("rev"), w.s("app").to_string());
		let app = self.apps.need(&app)?;
		let def = action_of(&app, action)?;
		for key in def["input"].list("required").iter().filter_map(Value::as_str) {
			if input.get(key).is_none() {
				return Err(ZError::invalid(format!("\"{action}\" needs \"{key}\"")));
			}
		}
		if let Some(field) = def.opt_s("file").filter(|f| !f.is_empty()) {
			// the action writes the file's bytes from one input field, base64
			self.must(actor, "window.change", &Resource::path(&file).task(task))?;
			let rev = self.desk_write_bytes(&file, &base64_bytes(&js_string(&input[field])), actor, task)?;
			return Ok(Some(json!({ "rev": rev, "action": action })));
		}
		if !def.b("page") {
			let state = self.read_state(&file)?.3;
			let ops = action_ops(&app, action, input, Some(&state))?;
			let done = self.desk_change(window, Some(rev), &ops, None, actor, task)?;
			return Ok(Some(json!({ "rev": done.rev, "action": action })));
		}
		self.must(actor, if def.b("reads") { "window.read" } else { "window.change" }, &Resource::path(&file).task(task))?;
		Ok(None)
	}

	/// What a window's page answered to an action is carried out: the Core makes the change as the
	/// actor who asked, so authorship stays true.
	pub fn desk_acted(&mut self, window: &str, action: &str, result: &Value, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let w = self.desk_need(window)?;
		let (file, rev) = (w.s("file").to_string(), w.i("rev"));
		let with_value = |mut out: Value| {
			if let Some(value) = result.get("value") {
				set(&mut out, "value", value.clone());
			}
			// a picture the page made reaches an agent as an image (mcp.rs)
			if let Some(picture) = result.opt_s("picture").filter(|p| p.starts_with("data:image/")) {
				set(&mut out, "$image", json!(picture));
			}
			out
		};
		if !result.list("ops").is_empty() {
			let done = self.desk_change(window, Some(rev), &Op::list_from_value(&result["ops"])?, None, actor, task)?;
			return Ok(with_value(json!({ "rev": done.rev, "action": action })));
		}
		if let Some(bytes) = result.opt_s("write").filter(|w| !w.is_empty()) {
			let rev = self.desk_write_bytes(&file, &base64_bytes(bytes), actor, task)?;
			return Ok(with_value(json!({ "rev": rev, "action": action })));
		}
		Ok(with_value(json!({ "action": action, "value": result.get("value").cloned().unwrap_or(Value::Null) })))
	}

	/// Makes a file hold new bytes, as one change by an actor. Returns the file's revision.
	fn desk_write_bytes(&mut self, file: &str, bytes: &[u8], actor: &Actor, task: Option<&str>) -> ZResult<i64> {
		self.open(file, None)?;
		let (doc, ops) = self.store.write_ops(&self.db, &mut self.apps, file, bytes, None)?;
		let rev = self.store.doc(&doc).rev;
		if ops.is_empty() {
			return Ok(rev);
		}
		Ok(self.commit(file, Some(rev), &ops, actor, task, None, None)?.rev)
	}

	/// A window's page answered a call the Core made to it (`window_report { acted }`).
	pub fn desk_page_answered(&mut self, call: &str, answer: &Value) {
		if let Some(owed) = self.desk.page_calls.get_mut(call) {
			*owed = Some(answer.clone());
			self.wake.notify_waiters();
		}
	}

	// ── arranging, closing, focus ────────────────────────────────────────────

	/// Moves, sizes, minimises or maximises a window, switches its network, moves it to another
	/// workspace, or moves its file. `how`: any of `{ place, minimized, maximized, network, workspace,
	/// path }`.
	pub fn desk_arrange(&mut self, window: &str, how: &Value, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let w = self.desk_need(window)?;
		let (file, widget) = (w.s("file").to_string(), w.b("widget"));
		if !actor.is_person() {
			self.must(actor, "window.arrange", &Resource::path(&file).task(task))?;
		}
		// what cannot be done is found before anything is changed
		let workspace = match how.opt_s("workspace").filter(|ws| !ws.is_empty() && !widget) {
			Some(ws) => Some(self.desk_workspace(ws)?.s("id").to_string()),
			None => None,
		};
		if let Some(to) = how.opt_s("path").filter(|p| !p.is_empty()) {
			let to = self.store.norm(to)?;
			self.must(actor, "file.write", &Resource::path(&to).task(task))?;
			self.move_file(&file, &to, actor, task)?;
		}
		self.desk_update(window, |w| {
			for (key, value) in how.get("place").map(pick).unwrap_or_default() {
				w["place"]["desktop"][key] = value;
			}
			for key in ["minimized", "maximized", "network"] {
				if let Some(value) = how.get(key) {
					set(w, key, truthy(Some(value)));
				}
			}
			if let Some(ws) = workspace {
				set(w, "workspace", ws);
			}
		});
		if self.desk.windows.get(window).is_some_and(|w| w.b("minimized")) && self.desk.focus() == Some(window) {
			self.desk_view_set("focus", None);
		}
		let view = self.desk_view_of(window);
		self.emit("window.arranged", json!({ "actor": actor.id, "task": task, "window": view, "order": self.desk_order() }));
		Ok(view)
	}

	pub fn desk_close(&mut self, window: &str, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
		let file = self.desk_need(window)?.s("file").to_string();
		self.desk.windows.remove(&self.db, window);
		self.desk_take_queue(window);
		self.desk.live.remove(&self.db, window);
		self.desk.snapshots.remove(window);
		if self.desk.focus() == Some(window) {
			self.desk_view_set("focus", None);
		}
		// a folder window's view file is only that window's; it goes with it
		if file.starts_with(&format!("{}/Settings/Views/", self.home())) {
			let _ = self.store.remove(&file);
		}
		self.emit("window.closed", json!({ "actor": actor.id, "task": task, "window": window, "file": file, "order": self.desk_order() }));
		Ok(json!({ "closed": window }))
	}

	/// Closes the windows on a file, or on anything inside a folder.
	pub fn desk_close_windows_under(&mut self, path: &str, actor: &Actor, task: Option<&str>) {
		let inside = format!("{path}/");
		let on: Vec<String> = self.desk.windows.values().filter(|w| w.s("file") == path || w.s("file").starts_with(&inside)).map(|w| w.s("id").to_string()).collect();
		for window in on {
			let _ = self.desk_close(&window, actor, task);
		}
	}

	/// Only the person focuses a window: there is no `window_focus` for agents (spec §10.3).
	pub fn desk_focus(&mut self, window: Option<&str>, actor: &Actor) -> ZResult<()> {
		if let Some(window) = window {
			if !self.desk_need(window)?.b("widget") {
				let top = self.desk.windows.values().map(z_of).fold(0.0, f64::max);
				self.desk_update(window, |w| {
					set(w, "z", top as i64 + 1);
					set(w, "minimized", false);
				});
				self.desk_renumber();
			}
		}
		if self.desk.focus() == window {
			return Ok(());
		}
		self.desk_view_set("focus", window);
		let workspace = self.desk.current().map(str::to_string);
		self.emit("person.focus", json!({ "actor": actor.id, "window": window, "workspace": workspace, "order": self.desk_order() }));
		Ok(())
	}

	/// What the person did in a window comes back to its opener as an event (principle 4).
	pub fn desk_ui_action(&mut self, window: &str, action: &str, input: Option<&Value>, actor: &Actor) -> ZResult<()> {
		let w = self.desk_need(window)?;
		let event = json!({ "actor": actor.id, "task": w["task"], "window": window, "file": w["file"], "action": action, "input": input, "to": w["opener"] });
		self.emit("ui.action", event);
		Ok(())
	}

	/// A window's file was bound to another app or commit: its frame loads that one.
	pub fn desk_rebind(&mut self, window: &str, app_ref: &str) {
		if self.desk.windows.get(window).is_none() {
			return;
		}
		self.desk_update(window, |w| set(w, "app", app_ref));
		let view = self.desk_view_of(window);
		self.emit("window.arranged", json!({ "window": view, "reload": true, "order": self.desk_order() }));
	}

	/// The one line a window's page says about itself.
	pub fn desk_set_summary(&mut self, window: &str, text: &str) {
		if self.desk.windows.get(window).is_some() {
			self.desk_update(window, |w| set(w, "summary", clip(text, 80)));
		}
	}

	pub fn desk_file_moved(&mut self, from: &str, to: &str) {
		// a window on the file itself, or on a file inside a folder that moved
		let inside = format!("{from}/");
		let on: Vec<String> = self.desk.windows.values().filter(|w| w.s("file") == from || w.s("file").starts_with(&inside)).map(|w| w.s("id").to_string()).collect();
		for window in on {
			self.desk_update(&window, |w| {
				let now = format!("{to}{}", &w.s("file")[from.len()..]);
				set(w, "file", now);
			});
			let view = self.desk_view_of(&window);
			self.emit("window.arranged", json!({ "window": view, "order": self.desk_order() }));
		}
	}

	/// The windows one actor opened become another's (a retired agent's pass to the person).
	pub fn desk_pass_windows(&mut self, from: &str, to: &str) {
		let theirs: Vec<String> = self.desk.windows.values().filter(|w| w.s("opener") == from).map(|w| w.s("id").to_string()).collect();
		for window in theirs {
			self.desk_update(&window, |w| set(w, "opener", to));
		}
	}
}

// ── an app's actions ─────────────────────────────────────────────────────────
//
// (What an action's operations are, filled in from its input, is `packages::action_ops`: `app_call`
// runs the same actions on a file with no window open.)

fn action_of<'a>(app: &'a App, action: &str) -> ZResult<&'a Value> {
	app.actions.get(action).filter(|def| def.is_object()).ok_or_else(|| {
		let names = app.action_names();
		ZError::not_found(format!("{} has no action \"{action}\". It has: {}", app.name, if names.is_empty() { "none".to_string() } else { names.join(", ") }))
	})
}

/// A value as a browser writes it into text: 2 for 2.0, nothing for a null inside a list.
fn js_string(v: &Value) -> String {
	match v {
		Value::Null => "null".into(),
		Value::Bool(b) => b.to_string(),
		Value::Number(n) => n.as_i64().map(|i| i.to_string()).or(n.as_u64().map(|u| u.to_string())).unwrap_or_else(|| format!("{}", n.as_f64().unwrap_or(0.0))),
		Value::String(s) => s.clone(),
		Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
		Value::Object(_) => "[object Object]".into(),
	}
}

/// Bytes from base64 as a page sends it: either alphabet, padded or not, and whatever is not base64
/// skipped.
fn base64_bytes(text: &str) -> Vec<u8> {
	let mut clean: Vec<u8> = text
		.bytes()
		.filter_map(|b| match b {
			b'-' => Some(b'+'),
			b'_' => Some(b'/'),
			b if b.is_ascii_alphanumeric() || b == b'+' || b == b'/' => Some(b),
			_ => None,
		})
		.collect();
	if clean.len() % 4 == 1 {
		clean.pop();
	}
	base64::engine::general_purpose::STANDARD_NO_PAD.decode(&clean).unwrap_or_default()
}

// ── asking a window's page ───────────────────────────────────────────────────

/// Forgets a call to a page when the wait for it ends, however it ends.
struct Asked {
	core: Arc<Core>,
	call: String,
}

impl Drop for Asked {
	fn drop(&mut self) {
		self.core.with(|inner| {
			inner.desk.page_calls.remove(&self.call);
		});
	}
}

/// Asks the page of a window, on whichever screen has it loaded, to do something and answer.
pub async fn ask_page(core: &Arc<Core>, window: &str, action: &str, input: &Value, ms: Option<u64>) -> ZResult<Value> {
	let (call, ms) = core.with(|inner| {
		let call = id("", 6);
		inner.desk.page_calls.insert(call.clone(), None);
		inner.emit("shell.act", json!({ "window": window, "call": call, "action": action, "input": if input.is_object() { input.clone() } else { json!({}) } }));
		(call, ms.unwrap_or(inner.desk.page_wait))
	});
	let asked = Asked { core: core.clone(), call };
	let answer = core.wait_for(ms, |inner| inner.desk.page_calls.get_mut(&asked.call).and_then(Option::take)).await;
	let Some(answer) = answer else {
		return Err(ZError::new("cannot_open", "No screen has this window's page loaded right now, so it cannot carry that out"));
	};
	if truthy(answer.get("error")) {
		return Err(ZError::invalid(clip(&js_string(&answer["error"]), 300)));
	}
	Ok(answer.get("result").cloned().unwrap_or(Value::Null))
}

/// Runs an app's action on a window. Most are operations the Core fills in itself; an action marked
/// `page` is carried out by the window's page (a click, a crop), which answers with what to
/// change; the Core then makes that change as the actor who asked, so authorship stays true.
pub async fn act(core: &Arc<Core>, ctx: &Ctx, window: &str, action: &str, input: &Value, actor: &Actor) -> ZResult<Value> {
	if let Some(done) = core.with_task(ctx, |inner| inner.desk_act(window, action, input, actor, ctx.task()))? {
		return Ok(done);
	}
	let result = ask_page(core, window, action, input, None).await?;
	core.with_task(ctx, |inner| inner.desk_acted(window, action, &result, actor, ctx.task()))
}

/// A picture of a window, made by its page; None when no screen has it loaded.
pub async fn picture(core: &Arc<Core>, window: &str) -> Option<String> {
	let wait = core.with(|inner| inner.desk.page_wait.min(6000));
	let made = ask_page(core, window, "@picture", &json!({}), Some(wait)).await;
	core.with(|inner| match made {
		Ok(made) => {
			let picture = made.opt_s("picture").filter(|p| !p.is_empty())?.to_string();
			let snapshot = inner.desk.snapshots.entry(window.to_string()).or_insert(json!({}));
			set(snapshot, "picture", picture.clone());
			set(snapshot, "picturedAt", now());
			Some(picture)
		}
		// no screen answered: the last picture one made stands in
		Err(_) => inner.desk.snapshots.get(window).and_then(|s| s.opt_s("picture")).map(str::to_string),
	})
}
