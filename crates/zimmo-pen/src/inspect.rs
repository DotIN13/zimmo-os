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
