//! What is under a point, inside a box, or ready to take a dropped item.
//!
//! Items are tried from the front to the back. A frame is hit anywhere in its box and a group only
//! through what is in it; an ellipse, a polygon or a path is hit on its own outline, so the empty
//! corner of a circle's box lets the pointer through to what lies behind. What a clipping frame
//! cuts off cannot be hit, and neither can a locked item or anything in one.

use serde_json::Value;

use crate::display::{fills_of, stroke_of};
use crate::doc::{Document, NodeId, Props};
use crate::geom::{Rect, distance_to_runs, fit_path, flatten, parse_path, point_in_runs};
use crate::scene::{Item, Root, Scene, layout_mode};

pub fn is_locked(props: &Props) -> bool {
	props.get("metadata").and_then(|m| m.get("locked")).and_then(Value::as_bool) == Some(true)
}

/// Whether an item, or anything it is in, is locked.
pub fn locked_in(doc: &Document, root: &Root, mut i: u32) -> bool {
	loop {
		let item = &root.items[i as usize];
		if is_locked(item.props(doc)) {
			return true;
		}
		match item.parent {
			Some(p) => i = p,
			None => return false,
		}
	}
}

/// Whether a point of the stage lies on what the item draws, with `slack` stage units to spare.
pub fn on_item(doc: &Document, scene: &Scene, item: &Item, x: f64, y: f64, slack: f64) -> bool {
	let (lx, ly) = item.world.invert().apply(x, y);
	let f = item.frame;
	if !f.inflate(slack).contains(lx, ly) {
		return false;
	}
	let props = item.props(doc);
	let (w, h) = (f.w, f.h);
	let filled = !fills_of(props.get("fill")).is_empty();
	let stroke = stroke_of(&scene.vars, props, &item.theme, w, h).map_or(0.0, |s| s.widths[0]);
	let outline = |d: &str, view_box: Option<[f64; 4]>| {
		let segs = if view_box.is_some() || item.kind(doc) == "path" { fit_path(d, view_box, w, h) } else { parse_path(d) };
		let runs = flatten(&segs);
		if runs.is_empty() {
			return true;
		}
		let near = distance_to_runs(&runs, lx, ly) <= (stroke / 2.0).max(2.0) + slack;
		near || (filled && point_in_runs(&runs, lx, ly))
	};
	match item.kind(doc) {
		"group" => false,
		"ellipse" => {
			let (rx, ry) = (w / 2.0 + slack, h / 2.0 + slack);
			if rx <= 0.0 || ry <= 0.0 {
				return true;
			}
			((lx - w / 2.0) / rx).powi(2) + ((ly - h / 2.0) / ry).powi(2) <= 1.0
		}
		"polygon" => {
			let sides = scene.vars.num(props.get("polygonCount"), &item.theme, 3.0).round().max(3.0) as usize;
			outline(&crate::geom::polygon_path(w, h, sides, 0.0), None)
		}
		"path" => {
			let view_box = props.get("viewBox").and_then(Value::as_array).and_then(|vb| Some([vb.first()?.as_f64()?, vb.get(1)?.as_f64()?, vb.get(2)?.as_f64()?, vb.get(3)?.as_f64()?]));
			outline(props.get("geometry").and_then(Value::as_str).unwrap_or(""), view_box)
		}
		_ => true,
	}
}

/// Whether the clipping frames an item is in let a point of the stage show.
fn shows_through(doc: &Document, scene: &Scene, root: &Root, i: u32, x: f64, y: f64) -> bool {
	let mut at = root.items[i as usize].parent;
	while let Some(p) = at {
		let parent = &root.items[p as usize];
		let props = parent.props(doc);
		if parent.kind(doc) == "frame" && scene.vars.bool(props.get("clip"), &parent.theme, false) {
			let (lx, ly) = parent.world.invert().apply(x, y);
			if !parent.frame.contains(lx, ly) {
				return false;
			}
		}
		at = parent.parent;
	}
	true
}

/// The front-most item under a point: the tree it is in and its place there.
pub fn at_point(doc: &Document, scene: &Scene, x: f64, y: f64, slack: f64) -> Option<(NodeId, u32)> {
	for &handle in doc.top.iter().rev() {
		let Some(root) = scene.roots.get(&handle) else { continue };
		if !root.extent.inflate(slack).contains(x, y) {
			continue;
		}
		for i in (0..root.items.len() as u32).rev() {
			let item = &root.items[i as usize];
			if !item.visible || !item.bounds.inflate(slack).contains(x, y) {
				continue;
			}
			if on_item(doc, scene, item, x, y, slack) && shows_through(doc, scene, root, i, x, y) && !locked_in(doc, root, i) {
				return Some((handle, i));
			}
		}
	}
	None
}

/// The items a marquee takes, among the children of `scope` (the top level for `None`): anything
/// the box touches, except that a frame with things in it has to lie wholly inside.
pub fn in_box(doc: &Document, scene: &Scene, area: &Rect, scope: Option<&str>) -> Vec<String> {
	let mut out = Vec::new();
	let mut take = |root: &Root, i: u32| {
		let item = &root.items[i as usize];
		if !item.visible || locked_in(doc, root, i) {
			return;
		}
		let holds = item.kind(doc) == "frame" && !item.children.is_empty();
		if if holds { item.bounds.inside(area) } else { item.bounds.intersects(area) } {
			out.push(item.key.clone());
		}
	};
	match scope.and_then(|key| scene.locate(doc, key)) {
		Some((root, i)) => {
			for &child in &root.items[i as usize].children {
				take(root, child);
			}
		}
		None => {
			for handle in &doc.top {
				if let Some(root) = scene.roots.get(handle) {
					if !root.items.is_empty() {
						take(root, 0);
					}
				}
			}
		}
	}
	out
}

/// The deepest frame under a point that could take a dropped item: a real frame of the document
/// (not a copy inside an instance), not locked, and none of `not` nor anything inside them.
pub fn frame_at(doc: &Document, scene: &Scene, x: f64, y: f64, not: &[String]) -> Option<String> {
	for &handle in doc.top.iter().rev() {
		let Some(root) = scene.roots.get(&handle) else { continue };
		if !root.extent.contains(x, y) {
			continue;
		}
		let barred: Vec<u32> = not.iter().filter_map(|k| root.index.get(k).copied()).collect();
		for i in (0..root.items.len() as u32).rev() {
			let item = &root.items[i as usize];
			if !item.visible || item.instance.is_some() || item.kind(doc) != "frame" || !item.bounds.contains(x, y) {
				continue;
			}
			let (lx, ly) = item.world.invert().apply(x, y);
			if !item.frame.contains(lx, ly) || barred.iter().any(|&b| root.is_under(i, b)) || locked_in(doc, root, i) || !shows_through(doc, scene, root, i, x, y) {
				continue;
			}
			return Some(item.key.clone());
		}
	}
	None
}

/// Where among a laid-out frame's children a point falls: the index a dropped item would take, and
/// the line to draw there (two points on the stage).
pub fn slot_in(doc: &Document, root: &Root, frame: u32, x: f64, y: f64, not: &[u32]) -> Option<(usize, [(f64, f64); 2])> {
	let parent = &root.items[frame as usize];
	let mode = layout_mode(parent.props(doc));
	if mode == "none" {
		return None;
	}
	let row = mode == "horizontal";
	let (lx, ly) = parent.world.invert().apply(x, y);
	let along = if row { lx } else { ly };
	let kids: Vec<&Item> = parent.children.iter().filter(|c| !not.contains(c)).map(|&c| &root.items[c as usize]).filter(|c| c.visible && c.flow).collect();
	// the place in the document's list: children that are not in the flow still count there
	let list: Vec<u32> = parent.children.iter().copied().filter(|c| !not.contains(c)).collect();
	let mut index = list.len();
	let mut edge = None;
	for (n, kid) in kids.iter().enumerate() {
		let (start, size) = if row { (kid.pos.0, kid.frame.w) } else { (kid.pos.1, kid.frame.h) };
		if along < start + size / 2.0 {
			index = list.iter().position(|&c| std::ptr::eq(&root.items[c as usize], *kid)).unwrap_or(n);
			edge = Some(start - 2.0);
			break;
		}
	}
	let edge = edge.unwrap_or_else(|| kids.last().map_or(4.0, |k| if row { k.pos.0 + k.frame.w + 2.0 } else { k.pos.1 + k.frame.h + 2.0 }));
	let (a, b) = if row { ((edge, 4.0), (edge, parent.frame.h - 4.0)) } else { ((4.0, edge), (parent.frame.w - 4.0, edge)) };
	Some((index, [parent.world.apply(a.0, a.1), parent.world.apply(b.0, b.1)]))
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::text::Estimate;
	use serde_json::json;

	fn scene(file: Value) -> (Document, Scene) {
		let mut doc = Document::from_json(file).unwrap();
		let mut scene = Scene::default();
		scene.update(&mut doc, &Estimate);
		(doc, scene)
	}

	fn key_at(doc: &Document, scene: &Scene, x: f64, y: f64) -> Option<String> {
		at_point(doc, scene, x, y, 0.0).map(|(h, i)| scene.roots[&h].items[i as usize].key.clone())
	}

	#[test]
	fn the_front_most_item_is_hit() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"rectangle","id":"back","x":0,"y":0,"width":100,"height":100,"fill":"#000"},
			{"type":"frame","id":"f","x":50,"y":50,"width":100,"height":100,"layout":"none","children":[{"type":"rectangle","id":"in","x":10,"y":10,"width":20,"height":20}]}
		]}));
		assert_eq!(key_at(&doc, &scene, 10.0, 10.0).as_deref(), Some("back"));
		assert_eq!(key_at(&doc, &scene, 70.0, 70.0).as_deref(), Some("in"));
		assert_eq!(key_at(&doc, &scene, 55.0, 55.0).as_deref(), Some("f"));
		assert_eq!(key_at(&doc, &scene, 500.0, 500.0), None);
	}

	#[test]
	fn shapes_are_hit_on_their_outline() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"ellipse","id":"dot","x":0,"y":0,"width":100,"height":100,"fill":"#000"},
			{"type":"path","id":"line","x":200,"y":0,"width":100,"height":100,"geometry":"M0 0L100 100","stroke":"#000","strokeWidth":2},
			{"type":"group","id":"g","x":400,"y":0,"children":[{"type":"rectangle","id":"a","x":0,"y":0,"width":10,"height":10},{"type":"rectangle","id":"b","x":90,"y":90,"width":10,"height":10}]}
		]}));
		assert_eq!(key_at(&doc, &scene, 50.0, 50.0).as_deref(), Some("dot"));
		assert_eq!(key_at(&doc, &scene, 3.0, 3.0), None, "the corner of a circle's box is empty");
		assert_eq!(key_at(&doc, &scene, 250.0, 51.0).as_deref(), Some("line"));
		assert_eq!(key_at(&doc, &scene, 290.0, 10.0), None, "far from the line, inside its box");
		assert_eq!(key_at(&doc, &scene, 450.0, 50.0), None, "a group is hit only through what is in it");
		assert_eq!(key_at(&doc, &scene, 405.0, 5.0).as_deref(), Some("a"));
	}

	#[test]
	fn turned_clipped_and_locked_items() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"rectangle","id":"turned","x":100,"y":100,"width":100,"height":20,"rotation":90},
			{"type":"frame","id":"clip","x":300,"y":0,"width":50,"height":50,"clip":true,"layout":"none","children":[{"type":"rectangle","id":"wide","x":0,"y":0,"width":500,"height":10}]},
			{"type":"rectangle","id":"locked","x":0,"y":300,"width":50,"height":50,"metadata":{"type":"zimmo.item","locked":true}}
		]}));
		// turned a quarter counter-clockwise about its corner: it now stands up from y 100 to y 0
		assert_eq!(key_at(&doc, &scene, 110.0, 50.0).as_deref(), Some("turned"));
		assert_eq!(key_at(&doc, &scene, 150.0, 110.0), None);
		assert_eq!(key_at(&doc, &scene, 320.0, 5.0).as_deref(), Some("wide"));
		assert_eq!(key_at(&doc, &scene, 400.0, 5.0), None, "what the frame cuts off is not there to hit");
		assert_eq!(key_at(&doc, &scene, 10.0, 310.0), None);
	}

	#[test]
	fn a_marquee_takes_what_it_touches() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"rectangle","id":"a","x":0,"y":0,"width":50,"height":50},
			{"type":"frame","id":"f","x":100,"y":0,"width":100,"height":100,"layout":"none","children":[{"type":"rectangle","id":"in","x":10,"y":10,"width":20,"height":20}]},
			{"type":"rectangle","id":"far","x":900,"y":0,"width":50,"height":50}
		]}));
		assert_eq!(in_box(&doc, &scene, &Rect::new(-10.0, -10.0, 130.0, 60.0), None), vec!["a"], "a frame with things in it has to be inside whole");
		assert_eq!(in_box(&doc, &scene, &Rect::new(-10.0, -10.0, 300.0, 300.0), None), vec!["a", "f"]);
		assert_eq!(in_box(&doc, &scene, &Rect::new(100.0, 0.0, 15.0, 15.0), Some("f")), vec!["in"]);
	}

	#[test]
	fn the_frame_under_a_drop_and_the_slot_in_a_row() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"frame","id":"row","x":0,"y":0,"width":300,"height":100,"gap":10,"children":[
				{"type":"rectangle","id":"a","width":50,"height":50},{"type":"rectangle","id":"b","width":50,"height":50},
				{"type":"frame","id":"inner","width":50,"height":50}
			]},
			{"type":"rectangle","id":"loose","x":500,"y":0,"width":10,"height":10}
		]}));
		assert_eq!(frame_at(&doc, &scene, 130.0, 20.0, &[]).as_deref(), Some("inner"));
		assert_eq!(frame_at(&doc, &scene, 130.0, 20.0, &["inner".into()]).as_deref(), Some("row"));
		assert_eq!(frame_at(&doc, &scene, 130.0, 20.0, &["row".into()]), None);
		assert_eq!(frame_at(&doc, &scene, 505.0, 5.0, &[]), None);
		let (root, i) = scene.locate(&doc, "row").unwrap();
		assert_eq!(slot_in(&doc, root, i, 10.0, 10.0, &[]).unwrap().0, 0);
		assert_eq!(slot_in(&doc, root, i, 70.0, 10.0, &[]).unwrap().0, 1);
		assert_eq!(slot_in(&doc, root, i, 290.0, 10.0, &[]).unwrap().0, 3);
		// with `a` lifted out, the slot counts what is left
		let a = root.index["a"];
		assert_eq!(slot_in(&doc, root, i, 290.0, 10.0, &[a]).unwrap().0, 2);
	}
}
