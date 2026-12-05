//! Editing a path's points (spec CANVAS-CATCH-UP §1.4).
//!
//! Two clicks on a path, or Enter with one selected, show its points: the anchors the outline
//! passes through and the handles that bend the curves on either side of them. A point or a handle
//! is dragged; a click on the outline puts a new point there, splitting the curve so its shape does
//! not change; Delete takes the chosen point away; Escape, Enter or a click elsewhere leaves.
//!
//! While editing, the outline is kept in the item's own pixels. Every change writes the path back
//! as pen keeps it: `geometry` in a `viewBox` the size of the outline, the item's box round it, and
//! its place moved by as much as the outline's corner moved, so nothing else on the canvas shifts.
//! A drag is one step of undo.

use serde_json::{Value, json};

use crate::edit::Edit;
use crate::engine::Engine;
use crate::geom::{Mat, Seg, fit_path, path_bounds, path_string};

/// A path being edited: which one, its outline in its own pixels, and the point chosen.
pub struct PointEdit {
	pub key: String,
	pub segs: Vec<Seg>,
	/// The chosen anchor, by the place of its segment.
	pub sel: Option<usize>,
}

/// What a press took hold of: an anchor, or the handle going into it or out of it (each named by
/// the segment the anchor ends).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Part {
	Anchor(usize),
	In(usize),
	Out(usize),
}

#[derive(Clone, Debug)]
pub struct PDrag {
	pub part: Part,
	/// Where the pointer was, in the path's own pixels.
	last: (f64, f64),
}

/// Where segment `i` ends, if it is a point (a close is not).
fn end_of(segs: &[Seg], i: usize) -> Option<(f64, f64)> {
	match segs.get(i)? {
		Seg::M(x, y) | Seg::L(x, y) => Some((*x, *y)),
		Seg::C(_, _, _, _, x, y) => Some((*x, *y)),
		Seg::Z => None,
	}
}

/// Where the segment before `i` left off: the start of a line or curve.
fn start_of(segs: &[Seg], i: usize) -> (f64, f64) {
	(0..i).rev().find_map(|k| end_of(segs, k)).unwrap_or((0.0, 0.0))
}

fn bezier(p0: (f64, f64), p1: (f64, f64), p2: (f64, f64), p3: (f64, f64), t: f64) -> (f64, f64) {
	let u = 1.0 - t;
	let (a, b, c, d) = (u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t);
	(a * p0.0 + b * p1.0 + c * p2.0 + d * p3.0, a * p0.1 + b * p1.1 + c * p2.1 + d * p3.1)
}

fn lerp(a: (f64, f64), b: (f64, f64), t: f64) -> (f64, f64) {
	(a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t)
}

/// Splits segment `i` at `t` into two, the shape unchanged; answers the new point's segment.
pub fn split(segs: &mut Vec<Seg>, i: usize, t: f64) -> Option<usize> {
	let p0 = start_of(segs, i);
	match segs.get(i).copied()? {
		Seg::L(x, y) => {
			let m = lerp(p0, (x, y), t);
			segs.insert(i, Seg::L(m.0, m.1));
			Some(i)
		}
		Seg::C(x1, y1, x2, y2, x, y) => {
			// de Casteljau: the two halves of the same curve
			let (p1, p2, p3) = ((x1, y1), (x2, y2), (x, y));
			let (a, b, c) = (lerp(p0, p1, t), lerp(p1, p2, t), lerp(p2, p3, t));
			let (d, e) = (lerp(a, b, t), lerp(b, c, t));
			let m = lerp(d, e, t);
			segs[i] = Seg::C(e.0, e.1, c.0, c.1, x, y);
			segs.insert(i, Seg::C(a.0, a.1, d.0, d.1, m.0, m.1));
			Some(i)
		}
		_ => None,
	}
}

/// Takes the point that segment `i` ends away. The outline keeps going to the next point; a
/// path keeps at least two points.
pub fn remove(segs: &mut Vec<Seg>, i: usize) -> bool {
	if segs.iter().filter(|s| !matches!(s, Seg::Z)).count() <= 2 {
		return false;
	}
	match segs.get(i).copied() {
		Some(Seg::M(..)) => {
			segs.remove(i);
			// the next point starts the outline
			if let Some(next) = end_of(segs, i) {
				segs[i] = Seg::M(next.0, next.1);
			}
			true
		}
		Some(Seg::L(..)) | Some(Seg::C(..)) => {
			let had_in = match segs[i] {
				Seg::C(x1, y1, ..) => Some((x1, y1)),
				_ => None,
			};
			segs.remove(i);
			// the curve that now reaches across keeps the handle that left the point before
			if let (Some((x1, y1)), Some(Seg::C(_, _, x2, y2, x, y))) = (had_in, segs.get(i).copied()) {
				segs[i] = Seg::C(x1, y1, x2, y2, x, y);
			}
			true
		}
		_ => false,
	}
}

impl Engine {
	/// Shows a path's points for editing. Answers whether it is a path.
	pub fn begin_points(&mut self, key: &str) -> bool {
		let Some(item) = self.item(key) else { return false };
		if item.kind(&self.doc) != "path" || self.in_instance(key) {
			return false;
		}
		let props = item.props(&self.doc);
		let view_box = props.get("viewBox").and_then(Value::as_array).and_then(|vb| Some([vb.first()?.as_f64()?, vb.get(1)?.as_f64()?, vb.get(2)?.as_f64()?, vb.get(3)?.as_f64()?]));
		let segs = fit_path(props.get("geometry").and_then(Value::as_str).unwrap_or(""), view_box, item.frame.w, item.frame.h);
		if segs.is_empty() {
			return false;
		}
		self.points = Some(PointEdit { key: key.to_owned(), segs, sel: None });
		self.select(vec![key.to_owned()]);
		self.versions.overlay += 1;
		true
	}

	pub fn end_points(&mut self) {
		if self.points.take().is_some() {
			self.versions.overlay += 1;
		}
	}

	fn path_world(&self) -> Option<Mat> {
		let edit = self.points.as_ref()?;
		self.item(&edit.key).map(|i| i.world.clone())
	}

	/// A press while points show: answers whether it was taken (otherwise editing ends and the
	/// press goes on as any other).
	pub(crate) fn points_down(&mut self, stage: (f64, f64)) -> bool {
		let Some(world) = self.path_world() else {
			self.end_points();
			return false;
		};
		let local = world.invert().apply(stage.0, stage.1);
		let reach = 7.0 * self.px() / world.apply_vector(1.0, 0.0).0.hypot(world.apply_vector(1.0, 0.0).1).max(1e-9);
		let edit = self.points.as_mut().expect("points");
		let near = |p: (f64, f64)| (p.0 - local.0).hypot(p.1 - local.1) <= reach;
		// a handle of the chosen point first, then any point
		let mut hit: Option<Part> = None;
		if let Some(s) = edit.sel {
			if let Some(Seg::C(_, _, x2, y2, ..)) = edit.segs.get(s) {
				if near((*x2, *y2)) {
					hit = Some(Part::In(s));
				}
			}
			if hit.is_none() {
				if let Some(Seg::C(x1, y1, ..)) = edit.segs.get(s + 1) {
					if near((*x1, *y1)) {
						hit = Some(Part::Out(s));
					}
				}
			}
		}
		if hit.is_none() {
			hit = (0..edit.segs.len()).find(|&i| end_of(&edit.segs, i).is_some_and(near)).map(Part::Anchor);
		}
		if hit.is_none() {
			// on the outline: a new point there
			let mut best: Option<(usize, f64, f64)> = None;
			for i in 0..edit.segs.len() {
				let p0 = start_of(&edit.segs, i);
				let at = |t: f64| match edit.segs[i] {
					Seg::L(x, y) => Some(lerp(p0, (x, y), t)),
					Seg::C(x1, y1, x2, y2, x, y) => Some(bezier(p0, (x1, y1), (x2, y2), (x, y), t)),
					_ => None,
				};
				for step in 1..48 {
					let t = step as f64 / 48.0;
					let Some(p) = at(t) else { break };
					let d = (p.0 - local.0).hypot(p.1 - local.1);
					if d <= reach && best.is_none_or(|b| d < b.2) {
						best = Some((i, t, d));
					}
				}
			}
			if let Some((i, t, _)) = best {
				if let Some(made) = split(&mut edit.segs, i, t) {
					hit = Some(Part::Anchor(made));
				}
			}
		}
		let Some(part) = hit else {
			self.end_points();
			return false;
		};
		if let Part::Anchor(i) = part {
			edit.sel = Some(i);
		}
		self.history.open();
		let (bx, by) = self.write_points();
		self.gesture = crate::gesture::Gesture::Points(PDrag { part, last: (local.0 - bx, local.1 - by) });
		self.versions.overlay += 1;
		true
	}

	pub(crate) fn points_move(&mut self, mut drag: PDrag, stage: (f64, f64), alt: bool) -> PDrag {
		let Some(world) = self.path_world() else { return drag };
		let local = world.invert().apply(stage.0, stage.1);
		let (dx, dy) = (local.0 - drag.last.0, local.1 - drag.last.1);
		drag.last = local;
		let edit = self.points.as_mut().expect("points");
		let segs = &mut edit.segs;
		let shift = |p: &mut f64, q: &mut f64| {
			*p += dx;
			*q += dy;
		};
		match drag.part {
			Part::Anchor(i) => {
				// the point and its two handles move together
				match segs.get_mut(i) {
					Some(Seg::M(x, y)) | Some(Seg::L(x, y)) => shift(x, y),
					Some(Seg::C(_, _, x2, y2, x, y)) => {
						shift(x2, y2);
						shift(x, y);
					}
					_ => {}
				}
				if let Some(Seg::C(x1, y1, ..)) = segs.get_mut(i + 1) {
					shift(x1, y1);
				}
			}
			Part::In(i) | Part::Out(i) => {
				let anchor = end_of(segs, i).unwrap_or((0.0, 0.0));
				let moved = if let Part::In(_) = drag.part {
					if let Some(Seg::C(_, _, x2, y2, ..)) = segs.get_mut(i) {
						shift(x2, y2);
						Some((*x2, *y2))
					} else {
						None
					}
				} else if let Some(Seg::C(x1, y1, ..)) = segs.get_mut(i + 1) {
					shift(x1, y1);
					Some((*x1, *y1))
				} else {
					None
				};
				// the other handle turns to stay in line, at its own length; with Option it is left
				if let (Some(h), false) = (moved, alt) {
					let other = if let Part::In(_) = drag.part {
						match segs.get_mut(i + 1) {
							Some(Seg::C(x1, y1, ..)) => Some((x1, y1)),
							_ => None,
						}
					} else {
						match segs.get_mut(i) {
							Some(Seg::C(_, _, x2, y2, ..)) => Some((x2, y2)),
							_ => None,
						}
					};
					if let Some((ox, oy)) = other {
						let len = (*ox - anchor.0).hypot(*oy - anchor.1);
						let (vx, vy) = (anchor.0 - h.0, anchor.1 - h.1);
						let n = vx.hypot(vy).max(1e-9);
						*ox = anchor.0 + vx / n * len;
						*oy = anchor.1 + vy / n * len;
					}
				}
			}
		}
		let (bx, by) = self.write_points();
		drag.last = (drag.last.0 - bx, drag.last.1 - by);
		drag
	}

	pub(crate) fn points_up(&mut self) {
		self.history.close();
		self.versions.overlay += 1;
	}

	/// Delete with a point chosen: the point goes, as one step of undo.
	pub(crate) fn points_delete(&mut self) -> bool {
		let Some(edit) = self.points.as_mut() else { return false };
		let Some(i) = edit.sel else { return false };
		if !remove(&mut edit.segs, i) {
			return false;
		}
		edit.sel = None;
		self.history.open();
		self.write_points();
		self.history.close();
		true
	}

	/// Writes the outline back to the file, the box fitted round it and its place kept on the stage.
	/// Answers how far the outline's own corner moved, in its old pixels.
	fn write_points(&mut self) -> (f64, f64) {
		let Some(edit) = self.points.as_ref() else { return (0.0, 0.0) };
		let key = edit.key.clone();
		let Some(b) = path_bounds(&edit.segs) else { return (0.0, 0.0) };
		let Some(item) = self.item(&key) else { return (0.0, 0.0) };
		let (pos, world, flow) = (item.pos, item.world.clone(), item.flow);
		let parent_world = item.parent.and_then(|_| self.parent_key(&key)).and_then(|p| self.item(&p)).map(|p| p.world.clone()).unwrap_or(Mat::translate(0.0, 0.0));
		let shifted: Vec<Seg> = edit
			.segs
			.iter()
			.map(|s| match *s {
				Seg::M(x, y) => Seg::M(x - b.x, y - b.y),
				Seg::L(x, y) => Seg::L(x - b.x, y - b.y),
				Seg::C(a, c, d, e, x, y) => Seg::C(a - b.x, c - b.y, d - b.x, e - b.y, x - b.x, y - b.y),
				Seg::Z => Seg::Z,
			})
			.collect();
		let (w, h) = (b.w.max(0.01), b.h.max(0.01));
		let round = |v: f64| (v * 100.0).round() / 100.0;
		let mut edits = vec![Edit::set(&key, "geometry", json!(path_string(&shifted))), Edit::set(&key, "viewBox", json!([0, 0, round(w), round(h)])), Edit::set(&key, "width", json!(round(w))), Edit::set(&key, "height", json!(round(h)))];
		if !flow {
			let on_stage = world.apply_vector(b.x, b.y);
			let (vx, vy) = parent_world.invert().apply_vector(on_stage.0, on_stage.1);
			edits.push(Edit::set(&key, "x", json!(round(pos.0 + vx))));
			edits.push(Edit::set(&key, "y", json!(round(pos.1 + vy))));
		}
		self.apply(edits);
		if let Some(edit) = self.points.as_mut() {
			edit.segs = shifted;
		}
		self.versions.overlay += 1;
		(b.x, b.y)
	}

	/// The points as the overlay draws them, on the stage: the outline, each anchor, the chosen
	/// one\u{2019}s handles.
	pub fn points_overlay(&self) -> Value {
		let Some(edit) = self.points.as_ref() else { return Value::Null };
		let Some(world) = self.item(&edit.key).map(|i| i.world.clone()) else { return Value::Null };
		let on = |p: (f64, f64)| {
			let s = world.apply(p.0, p.1);
			json!([s.0, s.1])
		};
		let anchors: Vec<Value> = (0..edit.segs.len()).filter_map(|i| end_of(&edit.segs, i).map(|p| json!({ "at": on(p), "seg": i, "on": edit.sel == Some(i) }))).collect();
		let mut handles = Vec::new();
		if let Some(s) = edit.sel {
			let anchor = end_of(&edit.segs, s).unwrap_or((0.0, 0.0));
			if let Some(Seg::C(_, _, x2, y2, ..)) = edit.segs.get(s) {
				handles.push(json!([on(anchor), on((*x2, *y2))]));
			}
			if let Some(Seg::C(x1, y1, ..)) = edit.segs.get(s + 1) {
				handles.push(json!([on(anchor), on((*x1, *y1))]));
			}
		}
		let stage: Vec<Seg> = edit
			.segs
			.iter()
			.map(|s| {
				let p = |x: f64, y: f64| world.apply(x, y);
				match *s {
					Seg::M(x, y) => {
						let q = p(x, y);
						Seg::M(q.0, q.1)
					}
					Seg::L(x, y) => {
						let q = p(x, y);
						Seg::L(q.0, q.1)
					}
					Seg::C(a, b, c, d, x, y) => {
						let (q1, q2, q3) = (p(a, b), p(c, d), p(x, y));
						Seg::C(q1.0, q1.1, q2.0, q2.1, q3.0, q3.1)
					}
					Seg::Z => Seg::Z,
				}
			})
			.collect();
		json!({ "key": edit.key, "d": path_string(&stage), "anchors": anchors, "handles": handles })
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_split_keeps_the_curve_and_a_removal_keeps_it_going() {
		let mut segs = vec![Seg::M(0.0, 0.0), Seg::C(0.0, 50.0, 100.0, 50.0, 100.0, 0.0), Seg::L(100.0, 100.0)];
		let before = bezier((0.0, 0.0), (0.0, 50.0), (100.0, 50.0), (100.0, 0.0), 0.25);
		assert_eq!(split(&mut segs, 1, 0.5), Some(1));
		assert_eq!(segs.len(), 4);
		let Seg::C(x1, y1, x2, y2, x, y) = segs[1] else { panic!() };
		let half = bezier((0.0, 0.0), (x1, y1), (x2, y2), (x, y), 0.5);
		assert!((half.0 - before.0).abs() < 1e-9 && (half.1 - before.1).abs() < 1e-9, "the first half follows the old curve");
		assert!((x - 50.0).abs() < 1e-9 && (y - 37.5).abs() < 1e-9, "the new point is on the old curve");
		assert!(remove(&mut segs, 1));
		assert_eq!(segs.len(), 3);
		assert!(matches!(segs[1], Seg::C(x1, y1, ..) if x1 == 0.0 && (y1 - 25.0).abs() < 1e-9), "the curve keeps the handle that left the first point");
		assert!(remove(&mut segs, 0));
		assert!(matches!(segs[0], Seg::M(x, y) if x == 100.0 && y == 0.0), "the next point starts the outline");
		assert!(!remove(&mut segs, 0), "a path keeps two points");
	}
}
