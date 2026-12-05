//! The desk, tested alone on a Core of its own: the order of windows, holds, icon places, the guard
//! on the shell's state, workspaces, and what comes back after a restart.

use super::*;
use crate::sessions::NewAgent;
use std::path::PathBuf;

/// A Core on a fresh root with its account made; the root goes when the test ends.
struct World {
	core: Option<Arc<Core>>,
	root: PathBuf,
}

impl World {
	fn new() -> World {
		let root = PathBuf::from("/tmp/zdesk/unit").join(id("core-", 6));
		let world = World { core: Some(Core::open(&root, &install()).expect("a Core opens")), root };
		world.with(|inner| inner.sessions_setup("Ana", "open sesame", None).map(|_| ())).expect("the account is made");
		world
	}

	fn with<T>(&self, f: impl FnOnce(&mut Inner) -> T) -> T {
		self.core.as_ref().expect("a Core").with(f)
	}

	/// Stops the Core and starts another on the same root.
	fn restart(&mut self) {
		self.core = None;
		self.core = Some(Core::open(&self.root, &install()).expect("the Core opens again"));
	}
}

impl Drop for World {
	fn drop(&mut self) {
		self.core = None;
		let _ = std::fs::remove_dir_all(&self.root);
	}
}

fn install() -> PathBuf {
	PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn ana(inner: &mut Inner) -> Actor {
	inner.actor("ana").expect("the person")
}

/// An agent made by the person, holding these capabilities.
fn agent(inner: &mut Inner, name: &str, capabilities: &[&str]) -> Actor {
	let made = inner.sessions_create_agent(NewAgent { name, capabilities: capabilities.iter().map(|c| c.to_string()).collect(), ..Default::default() }).expect("an agent");
	inner.actor(made.s("id")).expect("the agent as an actor")
}

fn ops(list: Value) -> Vec<Op> {
	Op::list_from_value(&list).expect("operations")
}

/// A checklist page in ~/Documents, opened by the person: the window they are in.
fn plan(inner: &mut Inner) -> String {
	let person = ana(inner);
	let state = json!({ "catalog": "zimmo/basic@1", "spec": { "type": "Checklist", "items": { "$bind": "/items" } }, "data": { "items": [{ "label": "Flights", "done": false }] } });
	let w = inner.desk_open(Open { file: Some("~/Documents/Plan.jui"), app: Some("zimmo.page"), state: Some(&state), ..Default::default() }, &person, None).expect("the plan opens");
	w.s("id").to_string()
}

fn items(inner: &mut Inner) -> Value {
	inner.read_state("~/Documents/Plan.jui").expect("the plan's state").3["data"]["items"].clone()
}

fn z(inner: &Inner, window: &str) -> i64 {
	inner.desk_window(window).expect("the window").i("z")
}

#[test]
fn first_run_makes_the_shells_state_and_one_workspace() {
	let world = World::new();
	world.with(|inner| {
		let shell = inner.desk_shell().expect("the shell's state");
		assert_eq!(shell["dock"]["position"], "bottom");
		assert_eq!(shell["locked"], json!([]));
		assert!(inner.store.exists("~/Settings/Shell.shell"));
		let desktop = inner.desk_describe(None);
		assert_eq!(desktop["workspaces"][0]["name"], "Home");
		assert_eq!(desktop["current"], desktop["workspaces"][0]["id"]);
		assert_eq!(desktop["focus"], Value::Null);
		assert_eq!(desktop["online"][0]["id"], "ana");
	});
}

#[test]
fn an_agents_window_opens_behind_the_one_the_person_is_in() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let scout = agent(inner, "Scout", &[]);
		let first = inner.desk_open(Open { app: Some("zimmo.doc"), title: Some("First"), ..Default::default() }, &person, None).unwrap();
		let mine = inner.desk_open(Open { app: Some("zimmo.doc"), title: Some("Mine"), ..Default::default() }, &person, None).unwrap();
		assert_eq!(inner.desk.focus(), mine.opt_s("id"), "the person's own window takes focus");
		assert_eq!((first.i("z"), mine.i("z")), (1, 2));
		assert_eq!(mine.s("file"), "/Users/ana/Drafts/Mine.md", "a new file starts as a draft");

		let theirs = inner.desk_open(Open { app: Some("zimmo.doc"), title: Some("Theirs"), ..Default::default() }, &scout, None).unwrap();
		assert_eq!(theirs.s("file"), "/Users/ana/Agents/scout/Theirs.md", "an agent's draft is in its own folder");
		assert_eq!(inner.desk.focus(), mine.opt_s("id"), "focus did not move");
		// behind the focused window, in front of what was behind it; numbered 1 up again
		assert_eq!((z(inner, first.s("id")), z(inner, theirs.s("id")), z(inner, mine.s("id"))), (1, 2, 3));

		inner.desk_focus(first.opt_s("id"), &person).unwrap();
		assert_eq!((z(inner, theirs.s("id")), z(inner, mine.s("id")), z(inner, first.s("id"))), (1, 2, 3), "focus brings a window to the front");
		assert_eq!(inner.desk.focus(), first.opt_s("id"));
	});
}

#[test]
fn a_sticker_is_a_widget_on_every_workspace_and_takes_no_focus() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let a = inner.desk_open(Open { file: Some("~/Desktop/A.sticker"), app: Some("zimmo.sticker"), place: Some(&json!({ "x": 40 })), ..Default::default() }, &person, None).unwrap();
		let b = inner.desk_open(Open { file: Some("~/Desktop/B.sticker"), app: Some("zimmo.sticker"), ..Default::default() }, &person, None).unwrap();
		assert_eq!((a.b("widget"), a.s("workspace")), (true, "*"));
		assert_eq!(a["place"]["desktop"], json!({ "x": 40, "y": 22, "w": 200, "h": 200 }), "the place asked for lies over the usual one");
		assert_eq!(b["place"]["desktop"], json!({ "x": 40, "y": 226, "w": 200, "h": 200 }));
		assert_eq!((a["rotation"].clone(), b["rotation"].clone()), (json!(-3), json!(2.5)));
		assert_eq!(inner.desk.focus(), None);
		let desktop = inner.desk_describe(Some(&person));
		assert_eq!((desktop.list("widgets").len(), desktop.list("windows").len()), (2, 0));
	});
}

#[test]
fn an_agents_change_to_the_focused_window_waits_until_applied() {
	let world = World::new();
	world.with(|inner| {
		let scout = agent(inner, "Scout", &["fs.read:~/Documents", "fs.write:~/Documents"]);
		let window = plan(inner);
		let tick = ops(json!([{ "op": "replace", "path": "/data/items/0/done", "value": true }]));
		let add = ops(json!([{ "op": "add", "path": "/data/items/-", "value": { "label": "Hotel", "done": false } }, { "op": "add", "path": "/data/items/-", "value": { "label": "Tram", "done": false } }]));

		let held = inner.desk_change(&window, None, &tick, None, &scout, None).err().expect("held");
		assert_eq!((held.code.as_str(), held.extra["position"].clone(), held.extra["queued"].clone()), ("held", json!(1), json!(true)));
		assert!(held.message.ends_with("Queued at position 1."), "{}", held.message);
		assert_eq!(inner.desk_change(&window, None, &add, None, &scout, None).err().expect("held").extra["position"], 2);
		assert_eq!(items(inner).as_array().map(Vec::len), Some(1), "nothing changed yet");
		let view = inner.desk_view_of(&window);
		assert_eq!(view["held"], json!({ "count": 3, "by": ["scout"] }));
		let shown = inner.desk_held_preview(&window);
		assert_eq!((shown.len(), shown[0]["actor"]["name"].clone(), shown[1]["op"]["path"].clone()), (3, json!("Scout"), json!("/data/items/-")));

		let applied = inner.desk_apply_held(&window, false).unwrap();
		assert_eq!(applied["applied"], json!([{ "actor": "scout", "rev": 2, "ops": 1 }, { "actor": "scout", "rev": 3, "ops": 2 }]));
		assert_eq!(items(inner), json!([{ "label": "Flights", "done": true }, { "label": "Hotel", "done": false }, { "label": "Tram", "done": false }]));
		assert_eq!(inner.desk_view_of(&window)["held"], Value::Null);
		assert_eq!(inner.desk_view_of(&window)["rev"], 3, "the window shows the file's newest revision");

		// thrown away
		inner.desk_change(&window, None, &tick, None, &scout, None).err().expect("held");
		assert_eq!(inner.desk_apply_held(&window, true).unwrap(), json!({ "applied": [], "discarded": 1 }));
		assert_eq!(items(inner).as_array().map(Vec::len), Some(3));
	});
}

#[test]
fn the_hold_is_only_on_the_focused_window_and_not_for_an_agent_let_in() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let scout = agent(inner, "Scout", &["fs.read:~/Documents", "fs.write:~/Documents"]);
		let window = plan(inner);
		let rename = |to: &str| ops(json!([{ "op": "replace", "path": "/data/items/0/label", "value": to }]));

		// waiting changes go in when the person lets the agent edit live, and later ones go straight in
		inner.desk_change(&window, None, &rename("One"), None, &scout, None).err().expect("held");
		let let_in = inner.desk_set_live(&window, "scout", true).unwrap();
		assert_eq!(let_in["applied"][0]["rev"], 2);
		assert_eq!(inner.desk_view_of(&window)["live"], json!(["scout"]));
		assert_eq!(inner.desk_change(&window, None, &rename("Two"), None, &scout, None).unwrap().rev, 3);
		assert_eq!(inner.desk_set_live(&window, "scout", false).unwrap(), json!({ "live": [] }));
		inner.desk_change(&window, None, &rename("Three"), None, &scout, None).err().expect("held again");
		inner.desk_apply_held(&window, true).unwrap();

		// the person looks elsewhere: the change lands at once
		inner.desk_focus(None, &person).unwrap();
		assert_eq!(inner.desk_change(&window, None, &rename("Four"), None, &scout, None).unwrap().rev, 4);
		// the person's own change is never held
		inner.desk_focus(Some(&window), &person).unwrap();
		assert_eq!(inner.desk_change(&window, None, &rename("Five"), None, &person, None).unwrap().rev, 5);
		// and what an agent may not write is refused, not queued
		let echo = agent(inner, "Echo", &[]);
		assert_eq!(inner.desk_change(&window, None, &rename("Six"), None, &echo, None).err().map(|e| e.code), Some("no_capability".into()));
		assert_eq!(inner.desk_view_of(&window)["held"], Value::Null);
	});
}

#[test]
fn windows_workspaces_focus_and_what_waits_come_back_after_a_restart() {
	let mut world = World::new();
	let (window, before) = world.with(|inner| {
		let person = ana(inner);
		let scout = agent(inner, "Scout", &["fs.read:~/Documents", "fs.write:~/Documents"]);
		inner.desk_create_workspace("Thesis", &person);
		let window = plan(inner);
		inner.desk_arrange(&window, &json!({ "place": { "x": 300.4, "y": 80, "w": 640 }, "maximized": true }), &person, None).unwrap();
		inner.desk_change(&window, None, &ops(json!([{ "op": "replace", "path": "/data/items/0/done", "value": true }])), None, &scout, None).err().expect("held");
		inner.desk_set_live(&window, "echo", true).unwrap();
		(window, inner.desk_describe(Some(&person)))
	});
	world.restart();
	world.with(|inner| {
		let person = ana(inner);
		let after = inner.desk_describe(Some(&person));
		assert_eq!(after, before);
		let w = &after["windows"][0];
		assert_eq!(w["place"]["desktop"], json!({ "x": 300, "y": 80, "w": 640, "h": 520 }));
		assert_eq!((w["maximized"].clone(), w["held"]["count"].clone(), w["live"].clone()), (json!(true), json!(1), json!(["echo"])));
		assert_eq!(after["focus"], json!(window));
		assert_eq!(after.list("workspaces").len(), 2);
		// and what waited can still be applied
		assert_eq!(inner.desk_apply_held(&window, false).unwrap()["applied"][0]["rev"], 2);
	});
}

#[test]
fn an_icon_keeps_the_place_it_was_put_and_its_place_follows_the_file() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		inner.create_file("~/Desktop/Note.md", None, None, None, Some(b"A note\n"), &person, None, false).unwrap();
		inner.create_file("~/Documents/Far.md", None, None, None, Some(b"Elsewhere\n"), &person, None, false).unwrap();
		let places = |inner: &Inner| inner.desk_shell().expect("the shell")["desktop"]["places"].clone();

		let put = inner.desk_place_icon("~/Desktop/Note.md", Some(&json!({ "x": 120.5, "y": 99999 })), &person, None).unwrap();
		assert_eq!(put, json!({ "path": "/Users/ana/Desktop/Note.md", "place": { "x": 121, "y": 16000 }, "rev": 2 }));
		assert_eq!(places(inner), json!({ "Note.md": { "x": 121, "y": 16000 } }));
		assert_eq!(inner.desk_place_icon("~/Documents/Far.md", Some(&json!({ "x": 1, "y": 1 })), &person, None).err().map(|e| e.code), Some("not_found".into()));
		assert_eq!(inner.desk_place_icon("~/Desktop/Note.md", Some(&json!({ "x": "left" })), &person, None).err().map(|e| e.message), Some("A place is { x, y } in px".into()));

		// renamed: the place goes with it
		inner.move_file("~/Desktop/Note.md", "~/Desktop/Renamed.md", &person, None).unwrap();
		assert_eq!(places(inner), json!({ "Renamed.md": { "x": 121, "y": 16000 } }));
		// moved off the Desktop: the place is given up
		inner.move_file("~/Desktop/Renamed.md", "~/Documents/Renamed.md", &person, None).unwrap();
		assert_eq!(places(inner), json!({}));
		// back in the grid when it has no place: nothing to change
		inner.move_file("~/Documents/Renamed.md", "~/Desktop/Note.md", &person, None).unwrap();
		assert_eq!(inner.desk_place_icon("~/Desktop/Note.md", None, &person, None).unwrap(), json!({ "path": "/Users/ana/Desktop/Note.md", "place": null }));
		// trashed: the place goes
		inner.desk_place_icon("~/Desktop/Note.md", Some(&json!({ "x": 10, "y": 20 })), &person, None).unwrap();
		inner.trash_file("~/Desktop/Note.md", &person, None).unwrap();
		assert_eq!(places(inner), json!({}));
	});
}

#[test]
fn an_agent_arranges_icons_only_with_the_desktops_capability() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		inner.create_file("~/Desktop/Note.md", None, None, None, Some(b"A note\n"), &person, None, false).unwrap();
		let scout = agent(inner, "Scout", &[]);
		let refused = inner.desk_place_icon("~/Desktop/Note.md", Some(&json!({ "x": 5, "y": 5 })), &scout, None).err().expect("refused");
		assert_eq!((refused.code.as_str(), refused.extra["capability"].clone()), ("no_capability", json!("shell.customize:desktop")));
		let tidy = agent(inner, "Tidy", &["shell.customize:desktop"]);
		assert_eq!(inner.desk_place_icon("~/Desktop/Note.md", Some(&json!({ "x": 5, "y": 5 })), &tidy, None).unwrap()["place"], json!({ "x": 5, "y": 5 }));
		// the person is told, with an Undo of that one change
		let told = inner.notices_list().pop().expect("a notification");
		assert_eq!((told.s("title"), told["data"]["undo"]["rev"].clone()), ("Tidy changed the desktop", json!(2)));
	});
}

#[test]
fn each_part_of_the_shell_has_its_own_permission() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let echo = agent(inner, "Echo", &["fs.read:~/Settings", "fs.write:~/Settings", "shell.customize:composer"]);
		let shell = inner.desk_shell_path();
		let state = inner.desk_shell().expect("the shell");
		let guard = |inner: &Inner, who: &Actor, list: Value| inner.desk_guard_shell(who, &shell, &ops(list)).err().map(|e| (e.code, e.extra.get("capability").cloned().unwrap_or(Value::Null)));
		let refused = |part: &str| Some(("no_capability".to_string(), json!(format!("shell.customize:{part}"))));

		assert_eq!(guard(inner, &echo, json!([{ "op": "replace", "path": "/composer/suggestions", "value": ["Plan my week"] }])), None);
		assert_eq!(guard(inner, &echo, json!([{ "op": "replace", "path": "/theme/accent", "value": "#ff9500" }])), refused("theme"));
		assert_eq!(guard(inner, &echo, json!([{ "op": "replace", "path": "/composer/position", "value": "top" }, { "op": "replace", "path": "/dock/size", "value": 40 }])), refused("dock"));
		// the whole state at once: the parts it leaves different are the parts it touches
		let mut next = state.clone();
		next["composer"]["position"] = json!("top");
		assert_eq!(guard(inner, &echo, json!([{ "op": "replace", "path": "", "value": next }])), None);
		next["wallpaper"]["image"] = json!("/Users/ana/Pictures/sunset.png");
		assert_eq!(guard(inner, &echo, json!([{ "op": "replace", "path": "", "value": next }])), refused("wallpaper"));
		// a change to the whole that changes nothing does not carry another part in with it
		assert_eq!(guard(inner, &echo, json!([{ "op": "replace", "path": "", "value": state }, { "op": "replace", "path": "/dock/size", "value": 40 }])), refused("dock"));
		// a move takes from one part and puts in another: both are asked about
		assert_eq!(guard(inner, &echo, json!([{ "op": "move", "from": "/dock/items/0", "path": "/composer/suggestions/0" }])), refused("dock"));
		// other files are no business of this guard, and neither are the person and the Core itself
		assert!(inner.desk_guard_shell(&echo, "/Users/ana/Settings/Other.shell", &ops(json!([{ "op": "replace", "path": "/theme", "value": {} }]))).is_ok());
		assert_eq!(guard(inner, &person, json!([{ "op": "replace", "path": "/theme/accent", "value": "#ff9500" }])), None);
		let core = inner.core_actor();
		assert_eq!(guard(inner, &core, json!([{ "op": "replace", "path": "/desktop/places", "value": {} }])), None);

		// a part the person locked refuses even an agent that holds its capability
		inner.commit(&shell, None, &ops(json!([{ "op": "replace", "path": "/locked", "value": ["composer"] }])), &person, None, None, None).unwrap();
		let locked = inner.desk_guard_shell(&echo, &shell, &ops(json!([{ "op": "replace", "path": "/composer/position", "value": "top" }]))).err().expect("locked");
		assert_eq!((locked.code.as_str(), locked.message.as_str()), ("no_capability", "The person locked the composer"));
	});
}

#[test]
fn an_edit_to_the_shells_file_made_outside_is_read_at_once() {
	let world = World::new();
	world.with(|inner| {
		let file = inner.store.host("~/Settings/Shell.shell").unwrap();
		let mut state: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
		assert_eq!(state["$app"], "zimmo.shell");
		state["locked"] = json!(["dock"]);
		std::thread::sleep(std::time::Duration::from_millis(20));
		std::fs::write(&file, serde_json::to_string_pretty(&state).unwrap()).unwrap();
		let shell = inner.desk_shell().expect("the shell");
		assert_eq!(shell["locked"], json!(["dock"]), "the permission table sees what the file holds");
		assert_eq!(shell.get("$app"), None);
		assert_eq!(inner.world().locked, vec!["dock".to_string()]);
		// and whoever next draws the desktop takes it into the file's log, credited to disk
		let cursor = inner.events.cursor;
		inner.desk_describe(None);
		let heard: Vec<String> = inner.events.since(cursor, &|_| true).iter().map(|e| format!("{} {}", e.s("type"), e.s("actor"))).collect();
		assert_eq!(heard, ["state.changed disk", "file.changed disk", "shell.changed disk"]);
	});
}

#[test]
fn workspaces_are_made_renamed_and_removed_and_only_by_who_made_them() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let scout = agent(inner, "Scout", &[]);
		let home = inner.desk.current().expect("a workspace").to_string();
		let thesis = inner.desk_create_workspace("Thesis", &person).s("id").to_string();
		let theirs = inner.desk_create_workspace("", &scout).s("id").to_string();
		assert_eq!(inner.desk_workspace(&theirs).unwrap().s("name"), "Workspace");
		assert_eq!(inner.desk.current(), Some(home.as_str()), "the person's view does not move");
		assert_eq!(inner.desk_rename_workspace(&thesis, "Mine", &scout).err().map(|e| e.code), Some("no_capability".into()));
		assert_eq!(inner.desk_rename_workspace(&theirs, &"x".repeat(60), &scout).unwrap().s("name").len(), 40);

		// a window on a workspace that goes moves to the one beside it
		let window = inner.desk_open(Open { app: Some("zimmo.doc"), workspace: Some(&thesis), ..Default::default() }, &person, None).unwrap().s("id").to_string();
		assert_eq!(inner.desk_window(&window).unwrap().s("workspace"), thesis);
		assert_eq!(inner.desk_switch_workspace(&thesis, &person).unwrap(), json!({ "current": thesis }));
		assert_eq!(inner.desk.focus(), None, "switching leaves no window in focus");
		assert_eq!(inner.desk_remove_workspace(&thesis, &person).unwrap(), json!({ "removed": thesis }));
		assert_eq!(inner.desk_window(&window).unwrap().s("workspace"), home);
		assert_eq!(inner.desk.current(), Some(home.as_str()));
		assert_eq!(inner.desk_switch_workspace(&thesis, &person).err().map(|e| e.code), Some("not_found".into()));

		inner.desk_remove_workspace(&theirs, &scout).unwrap();
		assert_eq!(inner.desk_remove_workspace(&home, &person).err().map(|e| e.message), Some("The last workspace cannot be removed".into()));
	});
}

#[test]
fn arranging_a_window_changes_only_what_is_named() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let window = plan(inner);
		let before = inner.desk_window(&window).unwrap();
		// a workspace that is not there: nothing is changed
		assert_eq!(inner.desk_arrange(&window, &json!({ "place": { "x": 1 }, "workspace": "w_nope" }), &person, None).err().map(|e| e.code), Some("not_found".into()));
		assert_eq!(inner.desk_window(&window).unwrap(), before);

		let moved = inner.desk_arrange(&window, &json!({ "place": { "x": 10.5, "y": -4.5, "colour": "red" }, "network": false }), &person, None).unwrap();
		assert_eq!(moved["place"]["desktop"], json!({ "x": 11, "y": -4, "w": 720, "h": 520 }));
		assert_eq!((moved["network"].clone(), moved["minimized"].clone()), (json!(false), json!(false)));
		// minimised: the person is no longer in it
		inner.desk_arrange(&window, &json!({ "minimized": true }), &person, None).unwrap();
		assert_eq!(inner.desk.focus(), None);
		// focused again: it is back on screen
		inner.desk_focus(Some(&window), &person).unwrap();
		assert_eq!(inner.desk_window(&window).unwrap()["minimized"], false);

		// an agent arranges only windows on files it may read
		let scout = agent(inner, "Scout", &[]);
		assert_eq!(inner.desk_arrange(&window, &json!({ "maximized": true }), &scout, None).err().map(|e| e.code), Some("no_capability".into()));
	});
}

#[test]
fn a_window_follows_its_file_and_goes_with_it() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let window = plan(inner);
		// moved by arranging the window, or with its folder
		inner.desk_arrange(&window, &json!({ "path": "~/Documents/Trip/Plan.jui" }), &person, None).unwrap();
		assert_eq!(inner.desk_window(&window).unwrap().s("file"), "/Users/ana/Documents/Trip/Plan.jui");
		inner.move_file("~/Documents/Trip", "~/Documents/Lisbon", &person, None).unwrap();
		let view = inner.desk_view_of(&window);
		assert_eq!((view.s("file"), view.s("title"), view.s("appName")), ("/Users/ana/Documents/Lisbon/Plan.jui", "Plan", "Page"));
		assert_eq!(inner.desk_windows_of("/Users/ana/Documents/Lisbon/Plan.jui"), vec![window.clone()]);
		// the folder goes to the Trash: the window on what was in it closes
		inner.trash_file("~/Documents/Lisbon", &person, None).unwrap();
		assert_eq!(inner.desk_window(&window), None);
		assert_eq!(inner.desk.focus(), None);
	});
}

#[test]
fn a_folder_opens_in_the_folder_browser_and_its_view_goes_with_its_window() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let scout = agent(inner, "Scout", &[]);
		assert_eq!(inner.desk_open(Open { file: Some("~/Documents"), ..Default::default() }, &scout, None).err().map(|e| e.code), Some("no_capability".into()));
		let w = inner.desk_open(Open { file: Some("~/Documents"), ..Default::default() }, &person, None).unwrap();
		assert_eq!((w.s("file"), w.s("appId")), ("/Users/ana/Settings/Views/Documents.folder", "zimmo.folders"));
		assert_eq!(inner.read_state(w.s("file")).unwrap().3, json!({ "path": "/Users/ana/Documents", "view": "list", "filter": "all" }));
		inner.desk_close(w.s("id"), &person, None).unwrap();
		assert!(!inner.store.exists("~/Settings/Views/Documents.folder"));
	});
}

#[test]
fn what_cannot_be_opened_says_why() {
	let world = World::new();
	world.with(|inner| {
		let person = ana(inner);
		let why = |inner: &mut Inner, what: Open| inner.desk_open(what, &person, None).err().map(|e| (e.code, e.message, e.extra.get("reason").cloned().unwrap_or(Value::Null)));
		assert_eq!(why(inner, Open { app: Some("zimmo.nope"), ..Default::default() }), Some(("cannot_open".into(), "No app \"zimmo.nope\" is installed here".into(), json!("missing_app"))));
		assert_eq!(why(inner, Open::default()), Some(("invalid_state".into(), "window_create needs a file, or an app to make one with".into(), Value::Null)));
		assert_eq!(why(inner, Open { file: Some("~/Documents/gone.xyz"), ..Default::default() }), Some(("not_found".into(), "Nothing at ~/Documents/gone.xyz".into(), Value::Null)));
		let doc = inner.apps.need("zimmo.doc").unwrap().name.clone();
		inner.apps.set_disabled("zimmo.doc", true);
		assert_eq!(why(inner, Open { app: Some("zimmo.doc"), ..Default::default() }), Some(("cannot_open".into(), format!("{doc} is switched off"), json!("disabled_app"))));
	});
}

#[test]
fn small_things_read_as_the_reference_reads_them() {
	assert_eq!((title_of("/Users/ana/Desktop/Trip plan.trip"), title_of("/a/archive.tar.gz"), title_of("/a/README"), title_of("/a/.hidden"), title_of("/a/dot.")), ("Trip plan", "archive.tar", "README", "", "dot."));
	assert_eq!((round(2.5), round(-2.5), round(2.4), round(-0.4)), (3, -2, 2, 0));
	assert_eq!(pick(&json!({ "x": 1.5, "h": 9, "y": "2", "z": 4 })), vec![("x", json!(2)), ("h", json!(9))]);
	assert_eq!(base64_bytes("aGVsbG8="), b"hello");
	assert_eq!(base64_bytes("aGVs\nbG8"), b"hello", "no padding, and a line break in the middle");
	assert_eq!(base64_bytes("-_-_"), base64_bytes("+/+/"));
	assert_eq!((js_string(&json!(2.0)), js_string(&json!(1.5)), js_string(&json!([1, null, "a"])), js_string(&json!(true))), ("2".to_string(), "1.5".to_string(), "1,,a".to_string(), "true".to_string()));
}

#[test]
fn the_systems_own_agent_follows_the_default_to_claudes_own_once() {
	let world = World::new();
	world.with(|inner| {
		// (on a machine with no Claude Code there is no default to follow)
		let Some(default) = inner.agents_default_model() else { return };
		assert_eq!(default, "anthropic/default");
		assert_eq!(inner.sessions.agents.get("zimmo").and_then(|a| a.opt_s("model")), Some("anthropic/default"), "a new desktop's Zimmo starts on Claude's default");
		// a desktop made before the default was Claude's own: Zimmo, and an agent the person made, on the old one
		let mine = inner.sessions_create_agent(NewAgent { name: "Mine", model: Some("anthropic/sonnet".into()), ..Default::default() }).expect("an agent").s("id").to_string();
		inner.sessions_update("zimmo", |a| crate::util::set(a, "model", "anthropic/sonnet"));
		assert_eq!(inner.sessions_follow_default(), vec!["zimmo".to_string()]);
		assert_eq!(inner.sessions.agents.get("zimmo").and_then(|a| a.opt_s("model")), Some("anthropic/default"));
		assert_eq!(inner.sessions.agents.get(&mine).and_then(|a| a.opt_s("model")), Some("anthropic/sonnet"), "an agent the person made keeps its model");
		// once: a model the person picks for Zimmo afterwards stays
		inner.sessions_update("zimmo", |a| crate::util::set(a, "model", "anthropic/sonnet"));
		assert!(inner.sessions_follow_default().is_empty());
		assert_eq!(inner.sessions.agents.get("zimmo").and_then(|a| a.opt_s("model")), Some("anthropic/sonnet"));
	});
}
