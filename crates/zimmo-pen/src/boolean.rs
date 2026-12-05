//! Union, subtract, intersect, exclude and flatten (spec CANVAS-CATCH-UP §1.4).
//!
//! pen.dev's format has no live boolean group, so each operation makes a path at once, as one step
//! of undo: the outlines of the selected shapes are laid on the stage, combined, and written as a
//! new path in the place of the bottom-most of them, wearing its fill, line and effects. Subtract
//! takes everything above from the bottom-most one. Flatten turns one shape into a path keeping its
//! curves, or several into their union.
//!
//! Curves are followed closely by short lines for the combining (the result is a polygon, a point
//! every few pixels at most), which is what the outline becomes after any boolean.

use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::float::single::SingleFloatOverlay;
use serde_json::{Map, Value, json};

use crate::edit::Edit;
use crate::engine::Engine;
use crate::geom::{Mat, Seg, ellipse_path, fit_path, parse_path, path_bounds, path_string, polygon_path};

type Contour = Vec<[f64; 2]>;

/// A shape's outline in its own pixels, or None for what has no outline to combine (a group, a text).
fn outline(kind: &str, props: &Map<String, Value>, w: f64, h: f64) -> Option<Vec<Seg>> {
	let num = |k: &str, d: f64| props.get(k).and_then(Value::as_f64).unwrap_or(d);
	match kind {
		"rectangle" | "frame" => {
			let r = match props.get("cornerRadius") {
				Some(Value::Array(four)) => four.iter().filter_map(Value::as_f64).fold(0.0_f64, f64::max),
				other => other.and_then(Value::as_f64).unwrap_or(0.0),
			}
			.clamp(0.0, w.min(h) / 2.0);
			if r <= 0.0 {
				return Some(vec![Seg::M(0.0, 0.0), Seg::L(w, 0.0), Seg::L(w, h), Seg::L(0.0, h), Seg::Z]);
			}
			// a rounded box, each corner a quarter circle in four cubic pieces
			let k = r * 0.552_284_8;
			Some(vec![
				Seg::M(r, 0.0),
				Seg::L(w - r, 0.0),
				Seg::C(w - r + k, 0.0, w, r - k, w, r),
				Seg::L(w, h - r),
				Seg::C(w, h - r + k, w - r + k, h, w - r, h),
				Seg::L(r, h),
				Seg::C(r - k, h, 0.0, h - r + k, 0.0, h - r),
				Seg::L(0.0, r),
				Seg::C(0.0, r - k, r - k, 0.0, r, 0.0),
				Seg::Z,
			])
		}
		"ellipse" => Some(parse_path(&ellipse_path(w, h, num("innerRadius", 0.0), num("startAngle", 0.0), num("sweepAngle", 360.0)))),
		"polygon" => Some(parse_path(&polygon_path(w, h, num("polygonCount", 3.0).round().max(3.0) as usize, num("cornerRadius", 0.0)))),
		"path" => {
			let view_box = props.get("viewBox").and_then(Value::as_array).and_then(|vb| Some([vb.first()?.as_f64()?, vb.get(1)?.as_f64()?, vb.get(2)?.as_f64()?, vb.get(3)?.as_f64()?]));
			Some(fit_path(props.get("geometry").and_then(Value::as_str).unwrap_or(""), view_box, w, h))
		}
		_ => None,
	}
}

/// An outline as closed polygons on the stage: lines kept, curves followed by short lines.
fn contours(segs: &[Seg], world: &Mat) -> Vec<Contour> {
	let mut out: Vec<Contour> = Vec::new();
	let mut at = (0.0, 0.0);
	for seg in segs {
		match *seg {
			Seg::M(x, y) => {
				out.push(vec![]);
				at = (x, y);
				let p = world.apply(x, y);
				out.last_mut().expect("contour").push([p.0, p.1]);
			}
			Seg::L(x, y) => {
				at = (x, y);
				let p = world.apply(x, y);
				if out.is_empty() {
					out.push(vec![]);
				}
				out.last_mut().expect("contour").push([p.0, p.1]);
			}
			Seg::C(x1, y1, x2, y2, x, y) => {
				let length = (x1 - at.0).hypot(y1 - at.1) + (x2 - x1).hypot(y2 - y1) + (x - x2).hypot(y - y2);
				let steps = (length / 3.0).ceil().clamp(4.0, 64.0) as usize;
				if out.is_empty() {
					out.push(vec![]);
				}
				for s in 1..=steps {
					let t = s as f64 / steps as f64;
					let u = 1.0 - t;
					let (a, b, c, d) = (u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t);
					let q = (a * at.0 + b * x1 + c * x2 + d * x, a * at.1 + b * y1 + c * y2 + d * y);
					let p = world.apply(q.0, q.1);
					out.last_mut().expect("contour").push([p.0, p.1]);
				}
				at = (x, y);
			}
			Seg::Z => {}
		}
	}
	out.retain(|c| c.len() >= 3);
	out
}

fn segs_of(shapes: &[Vec<Contour>]) -> Vec<Seg> {
	let mut segs = Vec::new();
	for shape in shapes {
		for contour in shape {
			for (k, p) in contour.iter().enumerate() {
				segs.push(if k == 0 { Seg::M(p[0], p[1]) } else { Seg::L(p[0], p[1]) });
			}
			segs.push(Seg::Z);
		}
	}
	segs
}

impl Engine {
	/// One of `union`, `subtract`, `intersect`, `exclude`, `flatten` on the selection.
	pub fn boolean(&mut self, how: &str) -> Result<Value, String> {
		let mut keys = self.own_tops();
		if keys.is_empty() || (how != "flatten" && keys.len() < 2) {
			return Err(if how == "flatten" { "Select a shape to flatten".into() } else { "Select two shapes or more".into() });
		}
		// bottom-most first, as they are drawn
		let order = |k: &String| self.doc.find(k).map(|h| (self.doc.path_of(h), 0)).unwrap_or_default();
		keys.sort_by_key(order);
		let mut outlines = Vec::new();
		for key in &keys {
			let item = self.item(key).ok_or("An item is missing")?;
			let segs = outline(item.kind(&self.doc), item.props(&self.doc), item.frame.w, item.frame.h).ok_or_else(|| format!("{} has no outline to combine", crate::inspect::label_of(item.props(&self.doc))))?;
			outlines.push((segs, item.world.clone()));
		}
		let bottom = keys[0].clone();
		// the result in stage pixels
		let stage: Vec<Seg> = if how == "flatten" && keys.len() == 1 {
			// one shape keeps its curves
			let (segs, world) = &outlines[0];
			segs.iter()
				.map(|s| match *s {
					Seg::M(x, y) => {
						let p = world.apply(x, y);
						Seg::M(p.0, p.1)
					}
					Seg::L(x, y) => {
						let p = world.apply(x, y);
						Seg::L(p.0, p.1)
					}
					Seg::C(a, b, c, d, x, y) => {
						let (p1, p2, p3) = (world.apply(a, b), world.apply(c, d), world.apply(x, y));
						Seg::C(p1.0, p1.1, p2.0, p2.1, p3.0, p3.1)
					}
					Seg::Z => Seg::Z,
				})
				.collect()
		} else {
			let subject: Vec<Contour> = contours(&outlines[0].0, &outlines[0].1);
			let others: Vec<Contour> = outlines[1..].iter().flat_map(|(s, w)| contours(s, w)).collect();
			let rule = match how {
				"union" | "flatten" => OverlayRule::Union,
				"subtract" => OverlayRule::Difference,
				"intersect" => OverlayRule::Intersect,
				"exclude" => OverlayRule::Xor,
				_ => return Err(format!("There is no operation \"{how}\"")),
			};
			let shapes = subject.overlay(&others, rule, FillRule::NonZero);
			segs_of(&shapes)
		};
		let Some(b) = path_bounds(&stage).filter(|b| b.w > 0.0 || b.h > 0.0) else {
			return Err("Nothing is left of the shapes".into());
		};
		let local: Vec<Seg> = stage
			.iter()
			.map(|s| match *s {
				Seg::M(x, y) => Seg::M(x - b.x, y - b.y),
				Seg::L(x, y) => Seg::L(x - b.x, y - b.y),
				Seg::C(a, c, d, e, x, y) => Seg::C(a - b.x, c - b.y, d - b.x, e - b.y, x - b.x, y - b.y),
				Seg::Z => Seg::Z,
			})
			.collect();
		// where the bottom-most shape is: its parent, its place among its siblings, that parent's space
		let handle = self.doc.find(&bottom).ok_or("The bottom shape is missing")?;
		let parent = self.doc.parent_of(handle).and_then(|p| self.doc.node(p)).map(|n| n.id.clone());
		let index = self.doc.index_of(handle).unwrap_or(0);
		let parent_world = parent.as_deref().and_then(|p| self.item(p)).map(|i| i.world.clone()).unwrap_or(Mat::translate(0.0, 0.0));
		let corner = parent_world.invert().apply(b.x, b.y);
		let round = |v: f64| (v * 100.0).round() / 100.0;
		let props = self.doc.get(&bottom).map(|n| n.props.clone()).unwrap_or_default();
		let mut node = json!({
			"type": "path",
			"id": self.new_id(),
			"name": match how { "union" => "Union", "subtract" => "Subtraction", "intersect" => "Intersection", "exclude" => "Exclusion", _ => "Path" },
			"x": round(corner.0),
			"y": round(corner.1),
			"width": round(b.w.max(0.01)),
			"height": round(b.h.max(0.01)),
			"viewBox": [0, 0, round(b.w.max(0.01)), round(b.h.max(0.01))],
			"geometry": path_string(&local),
			"fillRule": "nonzero",
		});
		for key in ["fill", "stroke", "strokeWidth", "strokeAlignment", "strokeDash", "strokeLinecap", "strokeLinejoin", "effect", "opacity", "enabled"] {
			if let Some(v) = props.get(key) {
				node[key] = v.clone();
			}
		}
		if node.get("fill").is_none() && node.get("stroke").is_none() {
			node["fill"] = json!("#d9d9d9");
		}
		let id = node["id"].as_str().unwrap_or("").to_owned();
		let mut edits: Vec<Edit> = keys.iter().map(|k| Edit::Remove { id: k.clone() }).collect();
		edits.push(Edit::Insert { parent, index, node });
		self.apply_step(edits);
		self.select(vec![id.clone()]);
		Ok(json!({ "id": id }))
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	fn engine(children: Value) -> Engine {
		let mut e = Engine::new();
		e.load(json!({ "version": "2.14", "children": children })).unwrap();
		e.set_viewport(1000.0, 800.0);
		e
	}

	fn area(e: &Engine, id: &str) -> f64 {
		// the shoelace area of every contour of a path, holes taken away by their winding
		let n = e.doc.get(id).unwrap();
		let segs = parse_path(n.get("geometry").and_then(Value::as_str).unwrap());
		let mut total: f64 = 0.0;
		let mut start = (0.0, 0.0);
		let mut prev = (0.0, 0.0);
		let mut sum: f64 = 0.0;
		for s in segs {
			match s {
				Seg::M(x, y) => {
					total += sum.abs() / 2.0;
					sum = 0.0;
					start = (x, y);
					prev = (x, y);
				}
				Seg::L(x, y) => {
					sum += prev.0 * y - x * prev.1;
					prev = (x, y);
				}
				Seg::Z => {
					sum += prev.0 * start.1 - start.0 * prev.1;
					prev = start;
				}
				_ => {}
			}
		}
		total + sum.abs() / 2.0
	}

	fn two() -> Value {
		json!([
			{"type":"rectangle","id":"a","x":0,"y":0,"width":100,"height":100,"fill":"#f00"},
			{"type":"rectangle","id":"b","x":50,"y":50,"width":100,"height":100,"fill":"#00f"}
		])
	}

	#[test]
	fn union_subtract_intersect_and_exclude_make_one_path_with_the_right_area() {
		for (how, want, corner) in [("union", 17500.0, (0.0, 0.0)), ("subtract", 7500.0, (0.0, 0.0)), ("intersect", 2500.0, (50.0, 50.0)), ("exclude", 15000.0, (0.0, 0.0))] {
			let mut e = engine(two());
			e.command("selectAll", &Value::Null).unwrap();
			let done = e.boolean(how).unwrap();
			let id = done["id"].as_str().unwrap().to_owned();
			assert_eq!(e.doc.count(), 1, "{how}: the shapes became one");
			let n = e.doc.get(&id).unwrap();
			assert_eq!((n.get("x").and_then(Value::as_f64), n.get("y").and_then(Value::as_f64)), (Some(corner.0), Some(corner.1)), "{how}: where it lies");
			assert_eq!(n.get("fill"), Some(&json!("#f00")), "{how}: it wears the bottom shape\u{2019}s fill");
			assert!((area(&e, &id) - want).abs() < 1.0, "{how}: area {} not {want}", area(&e, &id));
			e.command("undo", &Value::Null).unwrap();
			assert_eq!(e.doc.count(), 2, "{how}: one step of undo brings both back");
		}
	}

	#[test]
	fn flatten_keeps_one_shape_s_curves() {
		let mut e = engine(json!([{"type":"ellipse","id":"o","x":10,"y":20,"width":100,"height":50,"fill":"#0f0"}]));
		e.command("select", &json!({"keys": ["o"]})).unwrap();
		let id = e.boolean("flatten").unwrap()["id"].as_str().unwrap().to_owned();
		let n = e.doc.get(&id).unwrap();
		assert_eq!(n.kind(), "path");
		assert!(n.get("geometry").and_then(Value::as_str).unwrap().contains('C'), "the oval stays curved");
		assert_eq!((n.get("x"), n.get("width")), (Some(&json!(10.0)), Some(&json!(100.0))));
	}
}
