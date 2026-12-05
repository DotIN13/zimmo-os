//! What the page shows around the picture, read from the engine as JSON: the marks drawn over the
//! stage (outlines, handles, guides), the layers list, the inspector's facts about the selection,
//! and the pointer's shape.

use serde_json::{Value, json};

use crate::doc::{NodeId, Props};
use crate::engine::{Engine, Tool};
use crate::gesture::{Grab, Handle};
use crate::hit::is_locked;
use crate::scene::{TEXTY, layout_mode};

/// What the layers panel calls an item: its name, else a text's words, else its kind.
pub fn label_of(props: &Props) -> String {
	let text = |key: &str| props.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
	if let Some(name) = text("name") {
		return name.to_owned();
	}
	let kind = props.get("type").and_then(Value::as_str).unwrap_or("");
	if TEXTY.contains(&kind) {
		if let Some(words) = text("content") {
			return words.lines().next().unwrap_or("").chars().take(60).collect();
		}
	}
	if let Some(icon) = text("icon").or(text("iconFontName")) {
		return icon.to_owned();
	}
	match kind {
		"frame" => "Frame",
		"group" => "Group",
		"rectangle" => "Rectangle",
		"ellipse" => "Ellipse",
		"polygon" => "Polygon",
		"path" => "Path",
		"text" => "Text",
		"note" => "Note",
		"prompt" => "Prompt",
		"context" => "Context",
		"icon" | "icon_font" => "Icon",
		"script" => "Script",
		"connection" => "Connection",
		"line" => "Line",
		"browser" => "Web page",
		"ref" => "Instance",
		"missing" => "Missing",
		other if !other.is_empty() => other,
		_ => "Item",
	}
	.to_owned()
}

fn points(corners: &[(f64, f64)]) -> Value {
	Value::Array(corners.iter().map(|(x, y)| json!([x, y])).collect())
}

impl Engine {
	/// The marks over the picture, in stage units: the page turns them into screen pixels.
	pub fn overlay(&self) -> Value {
		let view = self.view();
		let outline = |key: &String| self.item(key).filter(|i| i.visible).map(|i| json!({ "key": key, "corners": points(&i.corners()) }));
		let selection: Vec<Value> = if self.editing.is_some() { Vec::new() } else { self.selection.iter().filter_map(outline).collect() };
		let sel_box = self.selection_box().filter(|_| self.editing.is_none());
		let size = match (&sel_box, self.selection.len()) {
			(Some(_), 1) => self.item(&self.selection[0]).map(|i| (i.frame.w, i.frame.h)),
			(Some(_), _) => self.selection_bounds().map(|b| (b.w, b.h)),
			_ => None,
		}
		.map(|(w, h)| {
			let n = |v: f64| {
				let r = (v * 100.0).round() / 100.0;
				if r.fract() == 0.0 { format!("{}", r as i64) } else { format!("{r}") }
			};
			format!("{} × {}", n(w), n(h))
		});
		let mut labels = Vec::new();
		for handle in &self.doc.top {
			let Some(item) = self.scene.roots.get(handle).and_then(|r| r.items.first()) else { continue };
			if !item.visible || item.kind(&self.doc) != "frame" || !item.world.is_plain() || !item.bounds.inflate(40.0 * self.px()).intersects(&view) {
				continue;
			}
			let props = item.props(&self.doc);
			labels.push(json!({
				"key": item.key,
				"x": item.bounds.x,
				"y": item.bounds.y,
				"w": item.bounds.w,
				"text": label_of(props),
				"selected": self.selection.contains(&item.key),
				"component": props.get("reusable").and_then(Value::as_bool) == Some(true),
			}));
			if labels.len() >= 200 {
				break;
			}
		}
		json!({
			"camera": [self.camera.x, self.camera.y, self.camera.zoom],
			"selection": selection,
			"box": sel_box.as_ref().map(|b| json!({ "corners": points(&b.corners), "free": b.free && self.tool == Tool::Select })),
			"size": size,
			"hover": self.hover.as_ref().filter(|h| !self.selection.contains(h) && !self.gesture.is_active()).and_then(|h| self.item(h)).map(|i| points(&i.corners())),
			"scope": self.scope.as_ref().and_then(|s| self.item(s)).map(|i| points(&i.corners())),
			"guides": self.guides.iter().map(|g| json!([g.a.0, g.a.1, g.b.0, g.b.1])).collect::<Vec<_>>(),
			"marquee": self.marquee().map(|r| json!([r.x, r.y, r.w, r.h])),
			"target": self.target.as_ref().and_then(|t| self.item(t)).map(|i| points(&i.corners())),
			"slot": self.slot.map(|s| json!([s[0].0, s[0].1, s[1].0, s[1].1])),
			"labels": labels,
			"pen": self.pen_preview(),
			"points": self.points_overlay(),
			"measure": self.measures(),
		})
	}

	/// The pointer's shape at a screen point, as a CSS cursor (or "rotate", which the page draws).
	pub fn cursor(&self, sx: f64, sy: f64) -> &'static str {
		match self.gesture_name() {
			"pan" => return "grabbing",
			"rotate" => return "rotate",
			"move" => return "default",
			_ => {}
		}
		match self.tool {
			Tool::Hand => return "grab",
			Tool::Select => {}
			Tool::Text => return "text",
			_ => return "crosshair",
		}
		match self.grab_at(sx, sy) {
			Some(Grab::Rotate(_)) => "rotate",
			Some(Grab::Resize(handle)) => {
				// the way the handle points on screen, with the box's own turn
				let turn = self.selection_box().map_or(0.0, |b| {
					let (a, c) = (b.corners[0], b.corners[1]);
					(c.1 - a.1).atan2(c.0 - a.0).to_degrees()
				});
				let base = match handle {
					Handle::E | Handle::W => 0.0,
					Handle::SE | Handle::NW => 45.0,
					Handle::S | Handle::N => 90.0,
					Handle::SW | Handle::NE => 135.0,
				};
				match (((base + turn).rem_euclid(180.0) / 45.0).round() as i64) % 4 {
					0 => "ew-resize",
					1 => "nwse-resize",
					2 => "ns-resize",
					_ => "nesw-resize",
				}
			}
			None => "default",
		}
	}

	// ── layers ───────────────────────────────────────────────────────────────

	/// The layers list as rows, front-most first: every top-level item, and the children of the
	/// items named in `open`. What is inside an instance is listed from its copy.
	pub fn layers(&self, open: &[String]) -> Value {
		let mut rows = Vec::new();
		for &handle in self.doc.top.iter().rev() {
			self.layer_rows(handle, 0, open, &mut rows);
		}
		Value::Array(rows)
	}

	fn layer_rows(&self, handle: NodeId, depth: u32, open: &[String], rows: &mut Vec<Value>) {
		let Some(node) = self.doc.node(handle) else { return };
		let kind = node.kind();
		if kind.is_empty() {
			return;
		}
		let instance = kind == "ref";
		let copy = if instance { self.locate(&node.id) } else { None };
		let has_kids = !node.kids().is_empty() || copy.is_some_and(|(root, i)| !root.items[i as usize].children.is_empty());
		let is_open = has_kids && open.contains(&node.id);
		rows.push(json!({
			"key": node.id,
			"depth": depth,
			"kind": copy.map_or(kind, |(root, i)| root.items[i as usize].kind(&self.doc)),
			"label": if instance && node.get("name").is_none() { copy.map_or_else(|| label_of(&node.props), |(root, i)| label_of(root.items[i as usize].props(&self.doc))) } else { label_of(&node.props) },
			"hidden": node.get("enabled") == Some(&Value::Bool(false)),
			"locked": is_locked(&node.props),
			"kids": has_kids,
			"open": is_open,
			"component": node.get("reusable").and_then(Value::as_bool) == Some(true),
			"instance": instance,
			"part": false,
			"selected": self.selection.contains(&node.id),
		}));
		if !is_open {
			return;
		}
		if let Some((root, i)) = copy {
			for &child in root.items[i as usize].children.iter().rev() {
				self.part_rows(root, child, depth + 1, open, rows);
			}
			return;
		}
		for &child in node.kids().iter().rev() {
			self.layer_rows(child, depth + 1, open, rows);
		}
	}

	/// The rows of what is inside an instance: they can be picked and changed, not moved.
	fn part_rows(&self, root: &crate::scene::Root, i: u32, depth: u32, open: &[String], rows: &mut Vec<Value>) {
		let item = &root.items[i as usize];
		let props = item.props(&self.doc);
		let is_open = !item.children.is_empty() && open.contains(&item.key);
		rows.push(json!({
			"key": item.key,
			"depth": depth,
			"kind": item.kind(&self.doc),
			"label": label_of(props),
			"hidden": props.get("enabled") == Some(&Value::Bool(false)),
			"locked": is_locked(props),
			"kids": !item.children.is_empty(),
			"open": is_open,
			"component": false,
			"instance": false,
			"part": true,
			"selected": self.selection.contains(&item.key),
		}));
		if is_open {
			for &child in item.children.iter().rev() {
				self.part_rows(root, child, depth + 1, open, rows);
			}
		}
	}

	/// The keys to open in the layers list so that an item's row shows: everything it is in.
	pub fn ancestors(&self, key: &str) -> Vec<String> {
		let mut out = Vec::new();
		if let Some((root, i)) = self.locate(key) {
			let mut at = root.items[i as usize].parent;
			while let Some(p) = at {
				out.push(root.items[p as usize].key.clone());
				at = root.items[p as usize].parent;
			}
		}
		out
	}

	// ── the inspector ────────────────────────────────────────────────────────

	/// The facts of each selected item: its fields as the file has them (inside an instance, as
	/// the copy has them), where layout put it, and what it is to its parent.
	pub fn inspect(&self) -> Value {
		let mut items = Vec::new();
		for key in &self.selection {
			let Some((root, i)) = self.locate(key) else { continue };
			let item = &root.items[i as usize];
			let props = item.props(&self.doc);
			let parent = item.parent.map(|p| &root.items[p as usize]);
			let own = self.doc.get(key);
			let kind = item.kind(&self.doc);
			items.push(json!({
				"key": key,
				"kind": kind,
				"label": label_of(props),
				"props": Value::Object(props.clone()),
				// what the file itself says for this item: an instance's own fields are only its overrides
				"own": own.map(|n| Value::Object(n.props.clone())),
				"x": item.pos.0,
				"y": item.pos.1,
				"w": item.frame.w,
				"h": item.frame.h,
				"flow": item.flow,
				"parent": parent.map(|p| json!({ "key": p.key, "kind": p.kind(&self.doc), "layout": layout_mode(p.props(&self.doc)) })),
				"layout": if kind == "frame" { Some(layout_mode(props)) } else { None },
				"children": item.children.len(),
				"locked": is_locked(props),
				"component": props.get("reusable").and_then(Value::as_bool) == Some(true),
				"instance": own.is_some_and(|n| n.kind() == "ref"),
				"ref": own.and_then(|n| n.get("ref")).cloned(),
				"part": self.in_instance(key),
				"slot": props.get("slot").is_some_and(|s| s.is_array()),
				"slotIn": self.in_instance(key) && props.get("slot").is_some_and(|s| s.is_array()),
				"changed": key.split_once('/').is_some_and(|(inst, rest)| self.doc.get(inst).and_then(|n| n.get("descendants")).and_then(|d| d.get(rest)).is_some()) || own.is_some_and(|n| n.kind() == "ref" && n.props.keys().any(|k| !matches!(k.as_str(), "type" | "id" | "ref" | "x" | "y" | "name"))),
				"text": TEXTY.contains(&kind),
			}));
		}
		let components: Vec<Value> = self
			.doc
			.walk()
			.into_iter()
			.filter_map(|h| self.doc.node(h))
			.filter(|n| n.get("reusable").and_then(Value::as_bool) == Some(true))
			.map(|n| json!({ "id": n.id, "label": label_of(&n.props) }))
			.collect();
		json!({
			"items": items,
			"variables": self.doc.meta.get("variables").cloned().unwrap_or_else(|| json!({})),
			"themes": self.doc.meta.get("themes").cloned().unwrap_or_else(|| json!({})),
			"preview": self.scene.preview.iter().map(|(a, v)| (a.clone(), json!(v))).collect::<serde_json::Map<String, Value>>(),
			"theme": self.scene.theme.0.iter().map(|(a, v)| (a.clone(), json!(v))).collect::<serde_json::Map<String, Value>>(),
			"components": components,
			"count": self.doc.count(),
			"canUndo": self.history.can_undo(),
			"canRedo": self.history.can_redo(),
			"tool": self.tool.name(),
			"scope": self.scope,
			"editing": self.editing,
			"zoom": self.camera.zoom,
		})
	}

	/// Every item's box after layout, on the stage, for an agent to check a design without
	/// drawing it: each with its parent, and what goes wrong: `cut` when a frame that cuts off
	/// what sticks out hides part of it, `outside` when it reaches past its frame, `squeezed` when
	/// layout left it no room, and on a frame `overflows` when its children need more than it has.
	pub fn boxes(&self, under: Option<&str>) -> Value {
		let mut out = Vec::new();
		let round = |v: f64| (v * 100.0).round() / 100.0;
		for handle in &self.doc.top {
			let Some(root) = self.scene.roots.get(handle) else { continue };
			for (i, item) in root.items.iter().enumerate() {
				if !item.visible {
					continue;
				}
				if let Some(top) = under {
					let inside = root.index.get(top).is_some_and(|&t| root.is_under(i as u32, t));
					if !inside {
						continue;
					}
				}
				let props = item.props(&self.doc);
				let parent = item.parent.map(|p| &root.items[p as usize]);
				let b = item.bounds;
				let mut entry = json!({ "id": item.key, "kind": item.kind(&self.doc), "name": label_of(props), "x": round(b.x), "y": round(b.y), "width": round(b.w), "height": round(b.h) });
				if let Some(p) = parent {
					entry["parent"] = json!(p.key);
					let pb = p.bounds;
					let past = b.x < pb.x - 0.5 || b.y < pb.y - 0.5 || b.right() > pb.right() + 0.5 || b.bottom() > pb.bottom() + 0.5;
					if past {
						let clips = p.kind(&self.doc) == "frame" && p.props(&self.doc).get("clip").and_then(Value::as_bool) == Some(true);
						entry[if clips { "cut" } else { "outside" }] = json!(true);
					}
				}
				if (item.frame.w < 0.5 || item.frame.h < 0.5) && !matches!(item.kind(&self.doc), "path" | "connection" | "group") {
					entry["squeezed"] = json!(true);
				}
				if item.kind(&self.doc) == "frame" && !item.children.is_empty() {
					let kids = item.children.iter().map(|&c| root.items[c as usize].bounds).reduce(|a, c| a.union(&c));
					if kids.is_some_and(|k| k.right() > b.right() + 0.5 || k.bottom() > b.bottom() + 0.5) {
						entry["overflows"] = json!(true);
					}
				}
				out.push(entry);
				if out.len() >= 2000 {
					break;
				}
			}
		}
		json!({ "items": out })
	}

	/// Where a box of `w` × `h` fits without touching anything on the top level, keeping 100 px
	/// clear: to the right of `near` (or of everything), else below it.
	pub fn room(&self, w: f64, h: f64, near: Option<&str>) -> (f64, f64) {
		const GAP: f64 = 100.0;
		let tops: Vec<crate::geom::Rect> = self.doc.top.iter().filter_map(|h| self.scene.roots.get(h)).map(|r| r.extent).filter(|e| e.w > 0.0 || e.h > 0.0).collect();
		let Some(all) = tops.iter().copied().reduce(|a, b| a.union(&b)) else { return (0.0, 0.0) };
		let anchor = near.and_then(|k| self.item(k)).map(|i| i.bounds).unwrap_or(all);
		let free = |x: f64, y: f64| {
			let r = crate::geom::Rect::new(x - GAP / 2.0, y - GAP / 2.0, w + GAP, h + GAP);
			!tops.iter().any(|t| t.intersects(&r))
		};
		let round = |v: f64| v.round();
		// along the row to the right, then rows below
		let mut y = anchor.y;
		for _ in 0..50 {
			let mut x = anchor.right() + GAP;
			for _ in 0..50 {
				if free(x, y) {
					return (round(x), round(y));
				}
				x += (w + GAP).max(50.0);
			}
			y += (h + GAP).max(50.0);
		}
		(round(all.right() + GAP), round(all.y))
	}

	/// With Option held: the distances from what is selected to what is under the pointer, or to
	/// the frame it is in, each a line on the stage with its length in pixels.
	pub fn measures(&self) -> Value {
		if !self.alt || self.selection.is_empty() || self.gesture.is_active() {
			return json!([]);
		}
		let Some(s) = self.selection_bounds() else { return json!([]) };
		let target = self
			.hover
			.as_ref()
			.filter(|h| !self.selection.contains(h))
			.and_then(|h| self.item(h))
			.map(|i| i.bounds)
			.or_else(|| self.parent_key(&self.selection[0]).and_then(|p| self.item(&p)).map(|i| i.bounds));
		let Some(t) = target else { return json!([]) };
		let n = |v: f64| {
			let r = (v * 100.0).round() / 100.0;
			if r.fract() == 0.0 { format!("{}", r as i64) } else { format!("{r}") }
		};
		let mut lines = Vec::new();
		let mut line = |a: (f64, f64), b: (f64, f64)| {
			let d = (b.0 - a.0).abs() + (b.1 - a.1).abs();
			if d > 0.01 {
				lines.push(json!({ "a": [a.0, a.1], "b": [b.0, b.1], "label": n(d) }));
			}
		};
		let (cy, cx) = (s.y + s.h / 2.0, s.x + s.w / 2.0);
		let inside = t.x <= s.x && t.y <= s.y && t.right() >= s.right() && t.bottom() >= s.bottom();
		if inside {
			line((t.x, cy), (s.x, cy));
			line((s.right(), cy), (t.right(), cy));
			line((cx, t.y), (cx, s.y));
			line((cx, s.bottom()), (cx, t.bottom()));
		} else {
			let my = (s.y.max(t.y) + s.bottom().min(t.bottom())) / 2.0;
			let my = if s.y.max(t.y) <= s.bottom().min(t.bottom()) { my } else { cy };
			let mx = (s.x.max(t.x) + s.right().min(t.right())) / 2.0;
			let mx = if s.x.max(t.x) <= s.right().min(t.right()) { mx } else { cx };
			if s.right() <= t.x {
				line((s.right(), my), (t.x, my));
			} else if t.right() <= s.x {
				line((t.right(), my), (s.x, my));
			}
			if s.bottom() <= t.y {
				line((mx, s.bottom()), (mx, t.y));
			} else if t.bottom() <= s.y {
				line((mx, t.bottom()), (mx, s.y));
			}
		}
		json!(lines)
	}

	/// One line under 80 characters saying what the canvas holds, for the window's summary.
	pub fn describe(&self) -> String {
		let count = self.doc.count();
		let first = self.doc.walk().into_iter().filter_map(|h| self.doc.node(h)).find_map(|n| n.get("content").and_then(Value::as_str).filter(|s| !s.trim().is_empty() && !s.starts_with('$')));
		let mut line = format!("Canvas: {count} item{}", if count == 1 { "" } else { "s" });
		if let Some(words) = first {
			let short: String = words.lines().next().unwrap_or("").chars().take(30).collect();
			line.push_str(&format!(", starting \"{short}\""));
		}
		line.chars().take(80).collect()
	}
}
