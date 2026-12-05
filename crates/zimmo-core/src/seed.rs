//! What a desktop starts with.
//!
//! - **A new desktop** (`--demo`, and first run in the shell) has the apps of the spec and nothing
//!   else but two sticky notes, so it is not an empty one (`seed_welcome`).
//! - **The example desktop**: Ana planning a Lisbon trip with two agents, as in the drawn screens,
//!   with two small apps of its own, files, tasks and asks. It is the fixture the checks and the
//!   suites drive (`zimmod --example`, or `example: true` at setup), and is no part of what a person
//!   is given.
//!
//! Everything here is made through the Core's own doors (create_file, commit, the desk, notices), so
//! the example's logs, authorship, held changes and Undo are real. Two of its asks are samples only:
//! the "post to Mastodon" confirm and the "first contact" ask stand for what the egress proxy sends,
//! so answering them records the answer and does nothing else.

use crate::can::Actor;
use crate::core::Inner;
use crate::desk::Open;
use crate::error::{ZError, ZResult};
use crate::sessions::NewAgent;
use crate::tasks::NewTask;
use crate::util::{day_of, now, set, Rec};
use serde_json::{json, Value};
use std::io::Write;
use zimmo_doc::Op;

/// The example's own operations, written here as JSON.
fn ops(list: Value) -> Vec<Op> {
	Op::list_from_value(&list).expect("the example's operations are well formed")
}

impl Inner {
	/// A fresh account, Ana with the password "zimmo", on a new desktop.
	pub fn seed_demo(&mut self) -> ZResult<()> {
		self.sessions_setup("Ana", "zimmo", Some("leaf"))?;
		self.seed_welcome()
	}

	/// The same account on the example desktop: the checks' fixture.
	pub fn seed_fixture(&mut self) -> ZResult<()> {
		self.sessions_setup("Ana", "zimmo", Some("leaf"))?;
		self.seed_example()
	}

	/// Two sticky notes on a new desktop, the person's own.
	pub fn seed_welcome(&mut self) -> ZResult<()> {
		let home = self.home();
		let person = self.sessions.person().map(|p| p.s("id").to_string()).ok_or_else(|| ZError::invalid("No account yet"))?;
		let me = self.actor(&person).ok_or_else(|| ZError::invalid("No account yet"))?;
		for (name, text, color, place) in [("Keep thinking", "Keep thinking.\nBook the tram.", "yellow", json!({ "x": 26, "y": 22 })), ("Adapter", "Pack the type F adapter.", "mint", json!({ "x": 34, "y": 226 }))] {
			let file = format!("{home}/Desktop/{name}.sticker");
			if !self.store.exists(&file) {
				self.desk_open(Open { file: Some(&file), app: Some("zimmo.sticker"), state: Some(&json!({ "text": text, "color": color, "font": "hand", "size": 24 })), place: Some(&place), ..Default::default() }, &me, None)?;
			}
		}
		Ok(())
	}

	/// In the example, Scout stands for an agent that signed in from outside, and no program is behind
	/// it. So that a task sent to Scout is done all the same, the Core runs it on this machine's
	/// default model: once, for an example desktop made before agents had a default. Called at each
	/// start with `--demo`.
	pub fn seed_wire_example(&mut self) {
		let Some(model) = self.agents_default_model() else { return };
		let Some(scout) = self.sessions.agents.get("scout").cloned() else { return };
		if self.db.get("exampleWired") == Some(json!(true)) {
			return;
		}
		let at = now();
		let signed_in = self.sessions.keys.values().any(|k| k.s("agent") == "scout" && k.i("expires") > at);
		if scout.opt_s("model").is_none_or(str::is_empty) && !scout.b("retired") && !signed_in {
			if let Err(e) = self.sessions_update_agent("scout", &json!({ "model": model })) {
				eprintln!("[core] the example's Scout could not be given a model: {}", e.message);
			}
		}
		if let Err(e) = self.db.put("exampleWired", &json!(true)) {
			eprintln!("[core] the example's wiring could not be saved: {e}");
		}
	}

	/// One of the example's two small apps: a stateful page under its own name.
	fn seed_page_app(&mut self, folder: &str, manifest: Value) -> ZResult<()> {
		let page = |title: &str| format!("<!doctype html>\n<html lang=\"en\">\n<meta charset=\"utf-8\" />\n<title>{title}</title>\n<link rel=\"stylesheet\" href=\"@lib/frame.css\" />\n<link rel=\"stylesheet\" href=\"@lib/page.css\" />\n<div id=\"root\" style=\"height: 100%\"></div>\n<script src=\"@lib/zimmo.js\"></script>\n<script type=\"module\">\n\timport {{ mount }} from \"./@lib/page.js\"; // zimmo.expose is called by the page renderer\n\tmount(document.getElementById(\"root\"));\n</script>\n</html>\n");
		let dir = self.store.host(&format!("{}/Apps/{folder}", self.home()))?;
		std::fs::create_dir_all(&dir)?;
		let mut whole = json!({ "schema": "schema.json", "actions": "actions.json", "entry": "index.html", "file": { "codec": "json" }, "capabilities": [] });
		for (key, value) in manifest.as_object().into_iter().flatten() {
			set(&mut whole, key, value.clone());
		}
		std::fs::write(dir.join("manifest.json"), serde_json::to_string_pretty(&whole)?)?;
		std::fs::write(dir.join("index.html"), page(whole.s("name")))?;
		for file in ["schema.json", "actions.json"] {
			std::fs::copy(self.install.join("system").join("apps").join("page.app").join(file), dir.join(file))?;
		}
		Ok(())
	}

	/// A text file of the example, made by one of its people.
	fn seed_text(&mut self, path: &str, content: &str, by: &Actor) -> ZResult<()> {
		self.create_file(path, None, None, None, Some(content.as_bytes()), by, None, false)?;
		Ok(())
	}

	/// Puts the example files, windows and agents on the desktop of an account that exists.
	pub fn seed_example(&mut self) -> ZResult<()> {
		let home = self.home();
		let person = self.sessions.person().map(|p| p.s("id").to_string()).ok_or_else(|| ZError::invalid("No account yet"))?;
		let ana = self.actor(&person).ok_or_else(|| ZError::invalid("No account yet"))?;

		// ── two more agents ──────────────────────────────────────────────────
		let model = self.agents_default_model();
		self.sessions_create_agent(NewAgent {
			name: "Scout",
			model: model.clone(),
			role: "Plans trips: flights, hotels, places to eat",
			capabilities: vec![format!("fs.read:{home}/Documents/Trip"), format!("fs.write:{home}/Documents/Trip"), format!("fs.read:{home}/Desktop"), format!("fs.write:{home}/Desktop"), "net:*".into(), "shell.customize:menubar".into()],
			origin: "sign-in",
			..Default::default()
		})?;
		self.sessions_create_agent(NewAgent { name: "Echo", model, role: "Keeps reading lists and notes in order", capabilities: vec![format!("fs.read:{home}/Documents"), format!("fs.write:{home}/Documents")], colors: Some(json!(["#8fd16a", "#4ca83a"])), ..Default::default() })?;
		let scout = self.actor("scout").ok_or_else(|| ZError::internal("the example's Scout is missing"))?;
		let echo = self.actor("echo").ok_or_else(|| ZError::internal("the example's Echo is missing"))?;
		let core = self.core_actor();

		// ── two small apps: one Ana's, one Scout wrote ───────────────────────
		self.seed_page_app(
			"trip-planner.app",
			json!({ "id": "github.com/ana/trip-planner", "name": "Trip Planner", "label": "v3", "icon": "icon-trip", "author": ana.id, "opens": [{ "ext": ".trip", "role": "edit" }], "creates": { "ext": ".trip", "state": { "catalog": "zimmo/basic@1", "spec": { "type": "Stack", "children": [] }, "data": {} } }, "window": { "w": 720, "h": 520 }, "capabilities": ["net:*"] }),
		)?;
		self.seed_page_app("trip-countdown.app", json!({ "id": "github.com/scout/trip-countdown", "name": "Trip countdown", "label": "v1", "icon": "icon-trip", "author": scout.id, "opens": [{ "ext": ".glance", "role": "view" }], "window": { "widget": true, "slot": "menubar", "w": 70, "h": 24 }, "slots": ["menubar"] }))?;
		self.refresh();

		// ── the task everything hangs from ───────────────────────────────────
		let trip = self.desk.workspaces.rows.keys().next().cloned().ok_or_else(|| ZError::internal("the desktop has no workspace"))?;
		self.desk_rename_workspace(&trip, "Trip", &ana)?;
		self.desk_create_workspace("Thesis", &ana);
		self.desk_create_workspace("Scout's trip plan", &scout);
		let plan = self.tasks_create(NewTask { title: "Plan the Lisbon trip", by: &ana.id, worker: &scout.id, workspace: Some(&trip), ..Default::default() }).s("id").to_string();
		self.tasks_update(&plan, |t| set(t, "status", "working"));
		self.tasks_save(&plan);

		// ── files ────────────────────────────────────────────────────────────
		for dir in ["Documents/Trip", "Documents/Thesis", "Desktop/Projects"] {
			self.store.mkdir(&format!("~/{dir}"))?;
		}
		let trip_plan = format!("{home}/Desktop/Trip plan.trip");
		let first = json!({
			"catalog": "zimmo/basic@1",
			"spec": {
				"type": "Split",
				"summary": "Trip plan: {done:/items} of {count:/items} done",
				"sidebar": { "search": true, "items": [{ "id": "plan", "label": "Trip plan" }, { "id": "packing", "label": "Packing" }, { "id": "reading", "label": "Reading" }], "selected": { "$bind": "/view" } },
				"toolbar": [{ "icon": "plus", "label": "Add an item", "focus": "add" }, { "icon": "share", "label": "Share", "action": "share" }],
				"panes": {
					"plan": { "type": "Stack", "children": [{ "type": "Heading", "text": "Trip plan" }, { "type": "Byline", "actor": "scout", "text": "Made with Scout, {done:/items} of {count:/items} done" }, { "type": "Checklist", "items": { "$bind": "/items" }, "addable": true }] },
					"packing": { "type": "Stack", "children": [{ "type": "Heading", "text": "Packing" }, { "type": "Byline", "text": "{done:/packing} of {count:/packing} packed" }, { "type": "Checklist", "items": { "$bind": "/packing" }, "addable": true }] },
					"reading": { "type": "Stack", "children": [{ "type": "Heading", "text": "Reading" }, { "type": "Text", "tone": "muted", "text": "For the flight and the tram." }, { "type": "List", "items": { "$bind": "/reading" } }] },
				},
			},
			"data": {
				"view": "plan",
				"items": [
					{ "label": "Book flights", "done": false },
					{ "label": "Hotel in Alfama", "done": false },
					{ "label": "Tram 28 tickets", "done": false },
					{ "label": "Dinner on Friday", "done": false },
					{ "label": "Tile museum, Saturday", "done": false },
				],
				"packing": [{ "label": "Passport", "done": true }, { "label": "Adapter, type F", "done": false }, { "label": "Light jacket", "done": false }],
				"reading": [{ "label": "The Night Train to Lisbon", "note": "Pascal Mercier" }, { "label": "The Book of Disquiet", "note": "Fernando Pessoa" }],
			},
		});
		self.create_file(&trip_plan, Some("github.com/ana/trip-planner"), None, Some(&first), None, &ana, None, false)?;
		// Scout's work so far, under the task, so "Undo task" has something real to undo
		self.tasks_step(Some(&plan), "Booked the morning flight", &scout.id);
		self.commit(&trip_plan, None, &ops(json!([{ "op": "replace", "path": "/data/items/0/done", "value": true }, { "op": "add", "path": "/data/items/0/note", "value": "Morning flight, 08:10" }])), &scout, Some(&plan), None, None)?;
		self.tasks_step(Some(&plan), "Booked the Alfama hotel", &scout.id);
		let hotel = self.commit(&trip_plan, None, &ops(json!([{ "op": "replace", "path": "/data/items/1/done", "value": true }])), &scout, Some(&plan), None, None)?;
		self.tasks_step(Some(&plan), "Comparing dinner places", &scout.id);
		self.commit(&trip_plan, None, &ops(json!([{ "op": "add", "path": "/data/items/3/note", "value": "Scout is comparing three places" }])), &scout, Some(&plan), None, None)?;

		let packing = format!("{home}/Documents/Trip/Packing list.md");
		self.seed_text(&packing, "Packing list\nPassport\nAdapter, type F\nLight jacket\n", &ana)?;
		let reading = format!("{home}/Documents/Reading list.md");
		self.seed_text(&reading, "Reading list\nThe Book of Disquiet\nThe Night Train to Lisbon\nA Small Death in Lisbon\nThe Year of the Death of Ricardo Reis\n", &ana)?;
		let sunset = format!("{home}/Pictures/sunset.png");
		self.create_file(&sunset, None, None, None, Some(&sunset_png(760, 460)), &ana, None, false)?;
		self.seed_text(&format!("{home}/Documents/Thesis/Outline.md"), "Thesis outline\n1. Why shared desktops\n2. State as data\n3. A study with twelve people\n", &ana)?;

		// a canvas and a web page, for the two apps that open them
		let board = json!({
			"version": "2.14",
			"children": [
				{ "type": "text", "id": "title", "x": 0, "y": 0, "content": "Lisbon, three days", "fontSize": 32, "fontWeight": "700" },
				{ "type": "note", "id": "fri", "x": 0, "y": 70, "content": "Friday\nArrive 10:40\nAlfama on foot" },
				{ "type": "note", "id": "sat", "x": 270, "y": 70, "content": "Saturday\nTile museum\nTram 28 before ten", "fill": "#d7f5dd" },
				{ "type": "note", "id": "sun", "x": 540, "y": 70, "content": "Sunday\nBelém\nFly home 19:05", "fill": "#ffe0ea" },
				{ "type": "frame", "id": "budget", "x": 0, "y": 250, "layout": "vertical", "gap": 6, "padding": 16, "cornerRadius": 12, "fill": "#ffffff", "stroke": "#e3ddd3", "strokeWidth": 1, "children": [{ "type": "text", "id": "budget-h", "content": "Budget", "fontSize": 18, "fontWeight": "700" }, { "type": "text", "id": "budget-b", "content": "Flights 180, hotel 240, food 150", "fontSize": 14, "fill": "#6e6e73" }] },
			],
		});
		self.seed_text(&format!("{home}/Documents/Trip/Lisbon board.pen"), &board.to_string(), &ana)?;
		self.seed_text(
			&format!("{home}/Documents/Trip/Tram 28.html"),
			"<title>Tram 28</title>\n<style>body{font-family:system-ui;max-width:32em} h1{color:#0a6cff} li{margin:.3em 0}</style>\n<h1>Tram 28</h1>\n<p>The yellow one. It climbs from Martim Moniz through Graça and Alfama to Campo de Ourique.</p>\n<ul><li>First tram: 05:40</li><li>Day pass: 6.60 euros</li><li>Go before ten, or it is full</li></ul>\n<label>Stop <input id=\"stop\" placeholder=\"Graça\"></label> <button onclick=\"document.getElementById('out').textContent = 'Next at ' + (document.getElementById('stop').value || 'your stop') + ': 6 minutes'\">Next tram</button>\n<p id=\"out\"></p>\n",
			&ana,
		)?;

		// Echo's finished task
		let sort = self.tasks_create(NewTask { title: "Sort my reading list by topic", by: &ana.id, worker: &echo.id, workspace: Some(&trip), ..Default::default() }).s("id").to_string();
		self.tasks_step(Some(&sort), "Grouped the four books", &echo.id);
		self.commit(&reading, None, &ops(json!([{ "op": "replace", "path": "/text", "value": "Reading list\n\nLisbon, fiction\nThe Night Train to Lisbon\nA Small Death in Lisbon\n\nPessoa and Saramago\nThe Book of Disquiet\nThe Year of the Death of Ricardo Reis\n" }])), &echo, Some(&sort), None, None)?;
		self.tasks_set_status(&sort, "done", Some("Sorted your reading list by topic."))?;

		// ── windows, widgets, a menu bar item ────────────────────────────────
		let keep = format!("{home}/Desktop/Keep thinking.sticker");
		self.desk_open(Open { file: Some(&keep), app: Some("zimmo.sticker"), state: Some(&json!({ "text": "Keep thinking.\nBook the tram.", "color": "yellow", "font": "hand", "size": 24 })), place: Some(&json!({ "x": 26, "y": 22 })), ..Default::default() }, &ana, None)?;
		let adapter = format!("{home}/Desktop/Adapter.sticker");
		self.desk_open(Open { file: Some(&adapter), app: Some("zimmo.sticker"), state: Some(&json!({ "text": "Pack the type F adapter.", "color": "mint", "font": "hand", "size": 24 })), place: Some(&json!({ "x": 34, "y": 226 })), ..Default::default() }, &scout, Some(&plan))?;
		let countdown = format!("{home}/Agents/scout/Countdown.glance");
		let glance = json!({ "catalog": "zimmo/basic@1", "spec": { "type": "Glance", "icon": "plane", "text": "{days:/date} days", "summary": "{days:/date} days to the trip" }, "data": { "date": day_of(now() + 9 * 86_400_000) } });
		self.desk_open(Open { file: Some(&countdown), app: Some("github.com/scout/trip-countdown"), state: Some(&glance), ..Default::default() }, &scout, Some(&plan))?;
		let shot = self.desk_open(Open { file: Some(&sunset), place: Some(&json!({ "x": 530, "y": 300, "w": 380, "h": 230 })), ..Default::default() }, &ana, None)?;
		self.desk_arrange(shot.s("id"), &json!({ "minimized": true }), &ana, None)?;
		self.desk_open(Open { file: Some(&packing), place: Some(&json!({ "x": 1000, "y": 110, "w": 300, "h": 360 })), ..Default::default() }, &ana, None)?;
		let plan_window = self.desk_open(Open { file: Some(&trip_plan), place: Some(&json!({ "x": 250, "y": 64, "w": 720, "h": 520 })), ..Default::default() }, &ana, None)?.s("id").to_string();

		// ── what waits on Ana ────────────────────────────────────────────────
		// three changes from Scout, held because Ana is in the Trip plan window
		for held in [
			json!([{ "op": "replace", "path": "/data/items/2/done", "value": true }]),
			json!([{ "op": "add", "path": "/data/items/2/note", "value": "Two day passes, bought" }]),
			json!([{ "op": "add", "path": "/data/items/-", "value": { "label": "Sunset at Miradouro da Graça", "note": "Added by Scout", "done": false } }]),
		] {
			match self.desk_change(&plan_window, None, &ops(held), None, &scout, Some(&plan)) {
				Err(e) if e.code != "held" => return Err(e),
				_ => {}
			}
		}

		self.notices_send(&echo, &json!({ "kind": "done", "title": "Sorted your reading list by topic.", "task": sort, "priority": "quiet", "link": { "file": reading } }))?;
		self.notices_send(&core, &json!({ "kind": "first-contact", "title": "Wants to reach api.carris.pt for the first time.", "about": "app:github.com/ana/trip-planner", "task": plan, "priority": "quiet", "actions": [{ "id": "yes", "label": "Allow", "style": "primary" }, { "id": "app", "label": "Always for this app" }, { "id": "no", "label": "Block" }], "data": { "allow": "net:api.carris.pt", "sample": true } }))?;
		self.notices_send(&scout, &json!({ "kind": "question", "title": "Two flights fit. Which one?", "task": plan, "priority": "quiet", "actions": [{ "id": "0810", "label": "08:10", "style": "primary" }, { "id": "1140", "label": "11:40" }] }))?;
		self.notices_send(&core, &json!({ "kind": "confirm", "title": "Post the itinerary to Mastodon?", "about": scout.id, "task": plan, "priority": "quiet", "actions": [{ "id": "yes", "label": "Post", "style": "primary" }, { "id": "no", "label": "Cancel" }], "data": { "allow": "net:mastodon.social", "verb": "wants to post", "grantLabel": "Allow posts for this task", "sample": true } }))?;
		self.notices_send(&scout, &json!({ "kind": "info", "title": "Booked the Alfama hotel.", "task": plan, "link": { "window": plan_window }, "actions": [{ "id": "undo", "label": "Undo" }], "data": { "undo": { "path": trip_plan, "rev": hotel.rev } } }))?;
		self.tasks_set_status(&plan, "waiting", None)?;

		// the shell as in the drawings: dock and desktop icons
		let shell = self.desk_shell_path();
		let dock = json!(["~", format!("{home}/Apps/trip-planner.app"), "/System/Apps/doc.app", "/System/Apps/image.app", "zimmo.agent-work"]);
		self.commit(&shell, None, &ops(json!([{ "op": "replace", "path": "/dock/items", "value": dock }, { "op": "replace", "path": "/composer/suggestions", "value": ["Continue the trip plan", "What is left to book?"] }])), &ana, None, None, None)?;
		Ok(())
	}
}

/// A small picture made here, so the example needs no file from outside: a sunset over the sea.
fn sunset_png(w: usize, h: usize) -> Vec<u8> {
	let mix = |a: [f64; 3], b: [f64; 3], t: f64| -> [f64; 3] { [0, 1, 2].map(|i| (a[i] + (b[i] - a[i]) * t + 0.5).floor()) };
	let sky = [[248.0, 201.0, 138.0], [238.0, 154.0, 122.0]];
	let sea = [[74.0, 79.0, 117.0], [53.0, 58.0, 92.0]];
	let mut rows = Vec::with_capacity(h * (1 + w * 3));
	for y in 0..h {
		let t = y as f64 / (h - 1) as f64;
		let c = if t < 0.625 { mix(sky[0], sky[1], t / 0.625) } else { mix(sea[0], sea[1], (t - 0.625) / 0.375) };
		rows.push(0u8);
		for x in 0..w {
			// a low sun and its reflection
			let dx = (x as f64 - w as f64 * 0.5) / w as f64;
			let dy = (y as f64 - h as f64 * 0.6) / h as f64;
			let glow = (1.0 - (dx * 1.2).hypot(dy * 2.4) * 3.2).max(0.0);
			let lit = mix(c, [255.0, 236.0, 190.0], glow * if t < 0.625 { 0.85 } else { 0.3 });
			rows.extend(lit.map(|v| v as u8));
		}
	}
	let chunk = |kind: &[u8; 4], data: &[u8]| -> Vec<u8> {
		let mut crc = flate2::Crc::new();
		crc.update(kind);
		crc.update(data);
		let mut out = (data.len() as u32).to_be_bytes().to_vec();
		out.extend(kind);
		out.extend(data);
		out.extend(crc.sum().to_be_bytes());
		out
	};
	let mut head = (w as u32).to_be_bytes().to_vec();
	head.extend((h as u32).to_be_bytes());
	head.extend([8, 2, 0, 0, 0]);
	let mut packed = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
	packed.write_all(&rows).expect("writing to memory");
	let packed = packed.finish().expect("writing to memory");
	let mut png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	png.extend(chunk(b"IHDR", &head));
	png.extend(chunk(b"IDAT", &packed));
	png.extend(chunk(b"IEND", &[]));
	png
}
