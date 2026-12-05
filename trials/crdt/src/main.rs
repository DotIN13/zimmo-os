//! The trial the spec asks for before the Core is begun (§11.5): Loro against Automerge on the two
//! cases ZimmoOS depends on.
//!
//!   1. A note typed by two people at once: each types a sentence at the same place while apart, one
//!      also deletes a word elsewhere; then they sync. Both sentences must come out whole.
//!   2. A canvas item moved by two people at once into two different frames; and two frames each
//!      moved into the other. The item must end in exactly one frame, and no frame may be lost in a
//!      loop.
//!
//! Also measured: the bytes on disk and the time for one long writing session (20,000 keystrokes).
//!
//!   cargo run --release -p trial-crdt

use std::time::Instant;

const BASE: &str = "Trip plan. We leave on Friday. Pack light. The ferry is at nine.";
const ANA: &str = " Ana will book the hotel near the harbour.";
const BEN: &str = " Ben brings the maps and the old camera.";

struct Outcome {
	name: &'static str,
	note_same: bool,
	note_whole: bool,
	note_text: String,
	move_places: usize,
	move_same: bool,
	loop_lost: usize,
	loop_same: bool,
	session_bytes: usize,
	session_ms: u128,
	load_ms: u128,
	note: &'static str,
}

fn main() {
	let outcomes = [loro_trial(), automerge_trial(), automerge_parent_pointer()];
	println!("{}", "=".repeat(78));
	for o in &outcomes {
		println!("{}", o.name);
		println!("  note, two typing at one place : replicas agree {} · both sentences whole {}", yes(o.note_same), yes(o.note_whole));
		println!("    \"{}\"", o.note_text);
		println!("  item moved into two frames    : replicas agree {} · the item is in {} place(s)", yes(o.move_same), o.move_places);
		println!("  two frames, each into the other: replicas agree {} · frames lost from the canvas {}", yes(o.loop_same), o.loop_lost);
		println!("  20,000 keystrokes             : {} bytes saved · {} ms to type · {} ms to load", o.session_bytes, o.session_ms, o.load_ms);
		if !o.note.is_empty() {
			println!("  {}", o.note);
		}
		println!();
	}
}

fn yes(b: bool) -> &'static str {
	if b { "yes" } else { "NO" }
}

fn whole(text: &str) -> bool {
	text.contains(ANA.trim()) && text.contains(BEN.trim()) && !text.contains("Pack light.")
}

// ── Loro ─────────────────────────────────────────────────────────────────────

fn loro_trial() -> Outcome {
	use loro::{ExportMode, LoroDoc, TreeParentId};

	let sync = |a: &LoroDoc, b: &LoroDoc| {
		a.commit();
		b.commit();
		b.import(&a.export(ExportMode::updates(&b.oplog_vv())).unwrap()).unwrap();
		a.import(&b.export(ExportMode::updates(&a.oplog_vv())).unwrap()).unwrap();
	};

	// 1. the note
	let ana = LoroDoc::new();
	ana.set_peer_id(1).unwrap();
	ana.get_text("text").insert(0, BASE).unwrap();
	let ben = LoroDoc::new();
	ben.set_peer_id(2).unwrap();
	sync(&ana, &ben);
	let at = BASE.find(" Pack").unwrap();
	for (i, c) in ANA.chars().enumerate() {
		ana.get_text("text").insert(at + i, &c.to_string()).unwrap();
	}
	for (i, c) in BEN.chars().enumerate() {
		ben.get_text("text").insert(at + i, &c.to_string()).unwrap();
	}
	let cut = BASE.find(" Pack light.").unwrap() + BEN.chars().count();
	ben.get_text("text").delete(cut, " Pack light.".len()).unwrap();
	sync(&ana, &ben);
	let (ta, tb) = (ana.get_text("text").to_string(), ben.get_text("text").to_string());

	// 2. the canvas: a tree of items
	let a = LoroDoc::new();
	a.set_peer_id(1).unwrap();
	let tree = a.get_tree("items");
	tree.enable_fractional_index(0);
	let f1 = tree.create(TreeParentId::Root).unwrap();
	let f2 = tree.create(TreeParentId::Root).unwrap();
	let f3 = tree.create(TreeParentId::Root).unwrap();
	let item = tree.create(f1).unwrap();
	tree.get_meta(item).unwrap().insert("name", "sticker").unwrap();
	let b = LoroDoc::new();
	b.set_peer_id(2).unwrap();
	sync(&a, &b);
	a.get_tree("items").mov(item, f2).unwrap();
	b.get_tree("items").mov(item, f3).unwrap();
	sync(&a, &b);
	let places = |d: &LoroDoc| {
		let t = d.get_tree("items");
		[f1, f2, f3].iter().filter(|f| t.children(**f).unwrap_or_default().contains(&item)).count()
	};
	let move_places = places(&a);
	let move_same = a.get_deep_value() == b.get_deep_value();

	// two frames, each moved into the other while apart
	a.get_tree("items").mov(f1, f2).unwrap();
	b.get_tree("items").mov(f2, f1).unwrap();
	sync(&a, &b);
	let reachable = |d: &LoroDoc| {
		let t = d.get_tree("items");
		let mut seen = 0;
		let mut stack = t.roots();
		while let Some(n) = stack.pop() {
			seen += 1;
			stack.extend(t.children(n).unwrap_or_default());
		}
		seen
	};
	let loop_lost = 4 - reachable(&a);
	let loop_same = a.get_deep_value() == b.get_deep_value();

	// 3. one long session
	let d = LoroDoc::new();
	let text = d.get_text("text");
	let started = Instant::now();
	for i in 0..20_000usize {
		text.insert(i, "a").unwrap();
		if i % 40 == 39 {
			d.commit(); // a commit about every sentence, as the Core would at each change it is sent
		}
	}
	d.commit();
	let session_ms = started.elapsed().as_millis();
	let saved = d.export(ExportMode::snapshot()).unwrap();
	let started = Instant::now();
	let again = LoroDoc::new();
	again.import(&saved).unwrap();
	assert_eq!(again.get_text("text").len_unicode(), 20_000);
	let load_ms = started.elapsed().as_millis();

	Outcome {
		name: "Loro 1.19 (text, and its moving tree for the canvas)",
		note_same: ta == tb,
		note_whole: whole(&ta),
		note_text: ta,
		move_places,
		move_same,
		loop_lost,
		loop_same,
		session_bytes: saved.len(),
		session_ms,
		load_ms,
		note: "",
	}
}

// ── Automerge, items held in each frame's list (the natural shape) ───────────

fn automerge_trial() -> Outcome {
	use automerge::{transaction::Transactable, AutoCommit, ObjType, ReadDoc, ROOT};

	let sync = |a: &mut AutoCommit, b: &mut AutoCommit| {
		a.merge(b).unwrap();
		b.merge(a).unwrap();
	};

	// 1. the note
	let mut ana = AutoCommit::new();
	let text = ana.put_object(ROOT, "text", ObjType::Text).unwrap();
	ana.splice_text(&text, 0, 0, BASE).unwrap();
	let mut ben = ana.fork();
	let at = BASE.find(" Pack").unwrap();
	for (i, c) in ANA.chars().enumerate() {
		ana.splice_text(&text, at + i, 0, &c.to_string()).unwrap();
	}
	for (i, c) in BEN.chars().enumerate() {
		ben.splice_text(&text, at + i, 0, &c.to_string()).unwrap();
	}
	let cut = BASE.find(" Pack light.").unwrap() + BEN.chars().count();
	ben.splice_text(&text, cut, " Pack light.".len() as isize, "").unwrap();
	sync(&mut ana, &mut ben);
	let (ta, tb) = (ana.text(&text).unwrap(), ben.text(&text).unwrap());

	// 2. the canvas: each frame holds a list of its children; a move is "take out here, put in there"
	let mut a = AutoCommit::new();
	let frames: Vec<_> = (0..3)
		.map(|i| {
			let f = a.put_object(ROOT, format!("f{}", i + 1), ObjType::Map).unwrap();
			a.put_object(&f, "children", ObjType::List).unwrap()
		})
		.collect();
	let put = |d: &mut AutoCommit, list: &automerge::ObjId, name: &str| {
		let o = d.insert_object(list, 0, ObjType::Map).unwrap();
		d.put(&o, "name", name).unwrap();
	};
	put(&mut a, &frames[0], "sticker");
	let mut b = a.fork();
	a.delete(&frames[0], 0).unwrap();
	put(&mut a, &frames[1], "sticker");
	b.delete(&frames[0], 0).unwrap();
	put(&mut b, &frames[2], "sticker");
	sync(&mut a, &mut b);
	let move_places = frames.iter().map(|f| a.length(f)).sum();
	let move_same = frames.iter().all(|f| a.length(f) == b.length(f));

	let (session_bytes, session_ms, load_ms) = automerge_session();
	Outcome {
		name: "Automerge 0.12, children kept in each frame's list",
		note_same: ta == tb,
		note_whole: whole(&ta),
		note_text: ta,
		move_places,
		move_same,
		loop_lost: 0,
		loop_same: true,
		session_bytes,
		session_ms,
		load_ms,
		note: "It has no move: a move is a delete and an insert, so two moves leave two copies. (Frames into each other: not tried in this shape.)",
	}
}

// ── Automerge, each item naming its parent (the workaround) ──────────────────

fn automerge_parent_pointer() -> Outcome {
	use automerge::{transaction::Transactable, AutoCommit, ObjType, ReadDoc, ScalarValue, Value, ROOT};

	let sync = |a: &mut AutoCommit, b: &mut AutoCommit| {
		a.merge(b).unwrap();
		b.merge(a).unwrap();
	};
	let mut a = AutoCommit::new();
	let ids = ["f1", "f2", "f3", "item"];
	let objs: Vec<_> = ids
		.iter()
		.map(|id| {
			let o = a.put_object(ROOT, *id, ObjType::Map).unwrap();
			a.put(&o, "parent", if *id == "item" { "f1" } else { "root" }).unwrap();
			o
		})
		.collect();
	let parent = |d: &AutoCommit, o: &automerge::ObjId| match d.get(o, "parent").unwrap() {
		Some((Value::Scalar(s), _)) => match s.as_ref() {
			ScalarValue::Str(s) => s.to_string(),
			_ => String::new(),
		},
		_ => String::new(),
	};
	let mut b = a.fork();
	a.put(&objs[3], "parent", "f2").unwrap();
	b.put(&objs[3], "parent", "f3").unwrap();
	sync(&mut a, &mut b);
	let move_same = parent(&a, &objs[3]) == parent(&b, &objs[3]);

	a.put(&objs[0], "parent", "f2").unwrap();
	b.put(&objs[1], "parent", "f1").unwrap();
	sync(&mut a, &mut b);
	let reachable = |d: &AutoCommit| {
		let mut seen = 0;
		let mut stack = vec!["root".to_string()];
		while let Some(p) = stack.pop() {
			for (i, id) in ids.iter().enumerate() {
				if parent(d, &objs[i]) == p {
					seen += 1;
					stack.push(id.to_string());
				}
			}
		}
		seen
	};
	let loop_lost = 4 - reachable(&a);
	let loop_same = (0..4).all(|i| parent(&a, &objs[i]) == parent(&b, &objs[i]));

	Outcome {
		name: "Automerge 0.12, each item naming its parent (the workaround)",
		note_same: true,
		note_whole: true,
		note_text: "(the same text type as above)".into(),
		move_places: 1,
		move_same,
		loop_lost,
		loop_same,
		session_bytes: 0,
		session_ms: 0,
		load_ms: 0,
		note: "The item stays single, but nothing stops a loop: the Core would have to find and break it, and the order of children needs a scheme of its own.",
	}
}

fn automerge_session() -> (usize, u128, u128) {
	use automerge::{transaction::Transactable, AutoCommit, ObjType, ReadDoc, ROOT};
	let mut d = AutoCommit::new();
	let text = d.put_object(ROOT, "text", ObjType::Text).unwrap();
	let started = Instant::now();
	for i in 0..20_000usize {
		d.splice_text(&text, i, 0, "a").unwrap();
		if i % 40 == 39 {
			d.commit();
		}
	}
	d.commit();
	let ms = started.elapsed().as_millis();
	let saved = d.save();
	let started = Instant::now();
	let again = AutoCommit::load(&saved).unwrap();
	assert_eq!(again.length(&text), 20_000);
	(saved.len(), ms, started.elapsed().as_millis())
}
