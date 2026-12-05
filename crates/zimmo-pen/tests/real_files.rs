//! Real `.pen` files: Decks's own canvases, read and never written. Each must come back from the
//! engine as it went in, lay out and draw without a fault, and answer the editor's questions.
//!
//! The folder is the person's own; where it is not there (another machine) the tests pass with
//! nothing to check, and say so.

use serde_json::Value;
use std::path::PathBuf;
use zimmo_pen::engine::Engine;
use zimmo_pen::export::{Assets, needs, svg};
use zimmo_pen::{Document, Mods};

fn canvases() -> Vec<PathBuf> {
	let dir = std::env::var("PEN_CANVASES").unwrap_or_else(|_| "/Users/dotin13/Documents/DotGit/dotty-programs/decks/data/decks/canvases".into());
	let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
	let mut out: Vec<PathBuf> = entries.filter_map(|e| e.ok()).map(|e| e.path().join("canvas.pen")).filter(|p| p.exists()).collect();
	out.sort();
	out
}

#[test]
fn every_real_file_survives_a_round_trip() {
	let files = canvases();
	let (mut items, mut same_text) = (0, 0);
	for path in &files {
		let text = std::fs::read_to_string(path).unwrap();
		let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
		let doc = Document::from_json(value.clone()).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
		assert_eq!(doc.to_json(), value, "{} changed in a round trip", path.display());
		// through text and back, as a save and a reopen
		let again = Document::parse(&doc.to_text()).unwrap();
		assert_eq!(again.to_json(), value);
		items += doc.count();
		if doc.to_text() == text {
			same_text += 1;
		}
	}
	println!("{} real files, {items} items, {same_text} byte for byte as pen saves them", files.len());
}

#[test]
fn every_real_file_lays_out_draws_and_exports() {
	let files = canvases();
	let (mut drawn, mut numbers) = (0, 0);
	for path in &files {
		let text = std::fs::read_to_string(path).unwrap();
		let Ok(value) = serde_json::from_str::<Value>(&text) else { continue };
		let mut e = Engine::new();
		e.load(value.clone()).unwrap();
		e.set_viewport(1200.0, 800.0);
		e.fit(false);
		let list = e.display();
		assert!(list.iter().all(|v| v.is_finite()), "{}: a number in the picture is not finite", path.display());
		numbers += list.len();
		if !list.is_empty() {
			drawn += 1;
		}
		// the whole picture as SVG: every group that opens closes
		let (all, area) = e.display_of(&[]);
		let out = svg(&all, &e.strings, area, &Assets::default(), None);
		assert_eq!(out.matches("<g").count(), out.matches("</g>").count(), "{}", path.display());
		let _ = needs(&all, &e.strings);
		// the editor's questions, over a grid of the screen
		for gx in 0..12 {
			for gy in 0..8 {
				let (sx, sy) = (gx as f64 * 100.0 + 50.0, gy as f64 * 100.0 + 50.0);
				e.pointer_move(sx, sy, Mods::default());
				let _ = e.cursor(sx, sy);
			}
		}
		e.pointer_down(600.0, 400.0, Mods::default(), 0, 1);
		e.pointer_up(600.0, 400.0, Mods::default());
		let _ = (e.overlay(), e.layers(&[]), e.inspect(), e.describe());
		// looking changed nothing
		assert_eq!(e.state(), value, "{}", path.display());
		assert!(e.take_change().is_none());
	}
	println!("{} real files drawn, {numbers} numbers of display list", drawn);
}

#[test]
fn the_largest_real_file_is_quick_to_open_and_to_change() {
	let Some(path) = canvases().into_iter().max_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)) else { return };
	let value: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
	let mut e = Engine::new();
	let t = std::time::Instant::now();
	e.load(value).unwrap();
	let first = e.display();
	let opened = t.elapsed();
	// one top-level item moved: one tree laid out again, the rest of the picture kept
	let id = e.doc.node(e.doc.top[0]).unwrap().id.clone();
	let t = std::time::Instant::now();
	for step in 0..60 {
		e.apply(vec![zimmo_pen::Edit::set(&id, "x", serde_json::json!(step))]);
		let _ = e.display();
	}
	let per_frame = t.elapsed() / 60;
	println!("{}: {} items, {} numbers; opened in {opened:?}, a moved item redrawn in {per_frame:?}", path.display(), e.doc.count(), first.len());
	assert!(per_frame.as_millis() < 50, "a frame of a drag took {per_frame:?}");
}
