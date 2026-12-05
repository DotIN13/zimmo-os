//! The tools that make things: the box tools (frame, rectangle, ellipse, polygon), the line and
//! the arrow, the pen, and text and notes with the typing that follows.
//!
//! A box tool makes its item on the first real movement of a drag and sizes it as the drag goes; a
//! click alone makes one of a usual size. What is drawn inside a frame becomes that frame's child.
//! The pen places a point with each click and pulls a curve's handles out of it with a drag; a
//! click on the first point closes the outline, Enter or a double click ends it open.

use serde_json::{Value, json};

use crate::doc::text_diff;
use crate::edit::{Edit, num};
use crate::engine::{Engine, Tool};
use crate::geom::{Mat, Rect, Seg, path_bounds, path_string};
use crate::gesture::{Gesture, Mods};
use crate::hit::frame_at;
use crate::scene::{NOTE_PAD, TEXTY, content_of, text_style};

/// What a new shape is filled with, and what a new line is drawn in: greys that read on a light
/// canvas and on a dark one.
pub const SHAPE_FILL: &str = "#D9D9D9";
pub const LINE_INK: &str = "#6E6E73";

#[derive(Clone, Debug)]
pub(crate) struct DrawG {
	tool: Tool,
	start: (f64, f64),
	parent: Option<String>,
	into_parent: Mat,
	id: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Anchor {
	p: (f64, f64),
	/// The handle leaving the point, as a step from it; the one arriving mirrors it.
	out: Option<(f64, f64)>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct PenDraft {
	anchors: Vec<Anchor>,
	hover: Option<(f64, f64)>,
}

fn map_path(segs: &[Seg], f: impl Fn(f64, f64) -> (f64, f64)) -> Vec<Seg> {
	segs.iter()
		.map(|seg| match *seg {
			Seg::M(x, y) => {
				let (x, y) = f(x, y);
				Seg::M(x, y)
			}
			Seg::L(x, y) => {
				let (x, y) = f(x, y);
				Seg::L(x, y)
			}
			Seg::C(x1, y1, x2, y2, x, y) => {
				let ((x1, y1), (x2, y2), (x, y)) = (f(x1, y1), f(x2, y2), f(x, y));
				Seg::C(x1, y1, x2, y2, x, y)
			}
			Seg::Z => Seg::Z,
		})
		.collect()
}

/// A line from one point to another, with an arrow's head at the far end when asked.
fn line_path(a: (f64, f64), b: (f64, f64), arrow: bool) -> Vec<Seg> {
	let mut segs = vec![Seg::M(a.0, a.1), Seg::L(b.0, b.1)];
	if arrow {
		let (dx, dy) = (b.0 - a.0, b.1 - a.1);
		let len = dx.hypot(dy).max(1e-6);
		let (ux, uy) = (dx / len, dy / len);
		let head = 12.0f64.min(len / 2.0);
		let wing = |side: f64| (b.0 - ux * head + -uy * head * 0.6 * side, b.1 - uy * head + ux * head * 0.6 * side);
		let (l, r) = (wing(1.0), wing(-1.0));
		segs.extend([Seg::M(l.0, l.1), Seg::L(b.0, b.1), Seg::L(r.0, r.1)]);
	}
	segs
}

/// The fields that place an outline: its box, and the outline moved to start at the box's corner.
fn placed_path(segs: &[Seg]) -> Vec<(&'static str, Value)> {
	let b = path_bounds(segs).unwrap_or_default();
	let local = map_path(segs, |x, y| (x - b.x, y - b.y));
	vec![("x", num(b.x)), ("y", num(b.y)), ("width", num(b.w)), ("height", num(b.h)), ("geometry", json!(path_string(&local)))]
}

impl Engine {
	// ── making items ─────────────────────────────────────────────────────────

	/// The next "Frame N", as pen names a new frame.
	pub(crate) fn frame_name(&self) -> String {
		let mut top = 0;
		for handle in self.doc.walk() {
			let name = self.doc.node(handle).and_then(|n| n.get("name")).and_then(Value::as_str).unwrap_or("");
			if let Some(n) = name.strip_prefix("Frame ").and_then(|n| n.parse::<u32>().ok()) {
				top = top.max(n);
			}
		}
		format!("Frame {}", top + 1)
	}

	/// A new item of a tool's kind, with a new id and no place yet.
	fn blank(&mut self, tool: Tool) -> Value {
		let id = self.new_id();
		match tool {
			Tool::Frame => json!({ "type": "frame", "id": id, "name": self.frame_name(), "x": 0, "y": 0, "width": 100, "height": 100, "layout": "none", "fill": "#FFFFFF", "children": [] }),
			Tool::Ellipse => json!({ "type": "ellipse", "id": id, "x": 0, "y": 0, "width": 100, "height": 100, "fill": SHAPE_FILL }),
			Tool::Polygon => json!({ "type": "polygon", "id": id, "x": 0, "y": 0, "width": 100, "height": 100, "polygonCount": 3, "fill": SHAPE_FILL }),
			Tool::Line | Tool::Arrow | Tool::Pen => json!({ "type": "path", "id": id, "x": 0, "y": 0, "width": 100, "height": 0, "geometry": "M0 0L100 0", "stroke": LINE_INK, "strokeWidth": 2, "strokeLinecap": "round", "strokeLinejoin": "round" }),
			Tool::Text => json!({ "type": "text", "id": id, "x": 0, "y": 0, "content": "", "fontFamily": "Inter", "fontSize": 16 }),
			Tool::Note => json!({ "type": "note", "id": id, "x": 0, "y": 0, "width": 240, "content": "" }),
			_ => json!({ "type": "rectangle", "id": id, "x": 0, "y": 0, "width": 100, "height": 100, "fill": SHAPE_FILL }),
		}
	}

	/// Puts a new item at the end of a parent's list (the front of the picture). Answers its id.
	pub fn insert(&mut self, parent: Option<&str>, node: Value) -> Option<String> {
		let id = node.get("id").and_then(Value::as_str)?.to_owned();
		let made = self.apply(vec![Edit::Insert { parent: parent.map(str::to_owned), index: usize::MAX, node }]);
		(made == 1).then_some(id)
	}

	/// The frame a new item drawn at a stage point goes into, and the stage to that frame's space.
	fn home_at(&self, stage: (f64, f64)) -> (Option<String>, Mat) {
		let parent = frame_at(&self.doc, &self.scene, stage.0, stage.1, &[]);
		let into = parent.as_ref().and_then(|p| self.item(p)).map(|p| p.world.invert()).unwrap_or(Mat::IDENTITY);
		(parent, into)
	}

	// ── the box tools, the line and the arrow ────────────────────────────────

	pub(crate) fn draw_down(&mut self, stage: (f64, f64), _mods: Mods) {
		if self.editing.is_some() {
			self.end_text();
		}
		let (parent, into_parent) = self.home_at(stage);
		self.history.open();
		self.gesture = Gesture::Draw(DrawG { tool: self.tool, start: stage, parent, into_parent, id: None });
	}

	fn draw_fields(&self, g: &DrawG, stage: (f64, f64), mods: Mods) -> Vec<(&'static str, Value)> {
		let (a, mut b) = (g.start, stage);
		if matches!(g.tool, Tool::Line | Tool::Arrow) {
			if mods.shift {
				// held to the eight directions of the compass
				let (dx, dy) = (b.0 - a.0, b.1 - a.1);
				let step = std::f64::consts::FRAC_PI_4;
				let angle = (dy.atan2(dx) / step).round() * step;
				let len = dx.hypot(dy);
				b = (a.0 + len * angle.cos(), a.1 + len * angle.sin());
			}
			let (pa, pb) = (g.into_parent.apply(a.0, a.1), g.into_parent.apply(b.0, b.1));
			let round = |p: (f64, f64)| (p.0.round(), p.1.round());
			return placed_path(&line_path(round(pa), round(pb), g.tool == Tool::Arrow));
		}
		let (mut dx, mut dy) = (b.0 - a.0, b.1 - a.1);
		if mods.shift {
			let side = dx.abs().max(dy.abs());
			dx = side * if dx < 0.0 { -1.0 } else { 1.0 };
			dy = side * if dy < 0.0 { -1.0 } else { 1.0 };
		}
		let area = if mods.alt { Rect::between((a.0 - dx, a.1 - dy), (a.0 + dx, a.1 + dy)) } else { Rect::between(a, (a.0 + dx, a.1 + dy)) };
		let (x, y) = g.into_parent.apply(area.x, area.y);
		vec![("x", num(x.round())), ("y", num(y.round())), ("width", num(area.w.round().max(1.0))), ("height", num(area.h.round().max(1.0)))]
	}

	pub(crate) fn draw_move(&mut self, mut g: DrawG, stage: (f64, f64), mods: Mods) -> DrawG {
		if matches!(g.tool, Tool::Text | Tool::Note) {
			return g;
		}
		let far = ((stage.0 - g.start.0).hypot(stage.1 - g.start.1)) * self.camera.zoom >= 3.0;
		if g.id.is_none() && far {
			let node = self.blank(g.tool);
			g.id = self.insert(g.parent.as_deref(), node);
			if let Some(id) = &g.id {
				self.select(vec![id.clone()]);
			}
		}
		if let Some(id) = &g.id {
			let edits = self.draw_fields(&g, stage, mods).into_iter().map(|(key, value)| Edit::set(id, key, value)).collect();
			self.apply(edits);
		}
		self.versions.overlay += 1;
		g
	}

	pub(crate) fn draw_up(&mut self, mut g: DrawG, stage: (f64, f64), _mods: Mods) {
		let typed = matches!(g.tool, Tool::Text | Tool::Note);
		if g.id.is_none() {
			// a click alone: one of a usual size, with its corner (a line's start) where the click was
			let mut node = self.blank(g.tool);
			let (x, y) = g.into_parent.apply(g.start.0, g.start.1);
			node["x"] = num(x.round());
			node["y"] = num(y.round());
			let dragged = (stage.0 - g.start.0).abs() * self.camera.zoom;
			if g.tool == Tool::Text && dragged >= 8.0 {
				// a text dragged out wraps at the width it was given
				node["textGrowth"] = json!("fixed-width");
				node["width"] = num((stage.0 - g.start.0).abs().round());
				node["x"] = num(g.into_parent.apply(g.start.0.min(stage.0), g.start.1).0.round());
			}
			g.id = self.insert(g.parent.as_deref(), node);
		}
		let Some(id) = g.id else {
			self.history.close();
			return;
		};
		self.select(vec![id.clone()]);
		self.set_tool(Tool::Select);
		if typed {
			// the item and the words typed into it are one step
			self.begin_text(&id);
		} else {
			self.history.close();
		}
	}

	// ── the pen ──────────────────────────────────────────────────────────────

	fn pen_segs(draft: &PenDraft, close: bool, with_hover: bool) -> Vec<Seg> {
		let mut segs = Vec::new();
		let join = |segs: &mut Vec<Seg>, from: &Anchor, to: &Anchor| {
			if from.out.is_none() && to.out.is_none() {
				segs.push(Seg::L(to.p.0, to.p.1));
			} else {
				let o = from.out.unwrap_or((0.0, 0.0));
				let i = to.out.unwrap_or((0.0, 0.0));
				segs.push(Seg::C(from.p.0 + o.0, from.p.1 + o.1, to.p.0 - i.0, to.p.1 - i.1, to.p.0, to.p.1));
			}
		};
		for (n, anchor) in draft.anchors.iter().enumerate() {
			if n == 0 {
				segs.push(Seg::M(anchor.p.0, anchor.p.1));
			} else {
				join(&mut segs, &draft.anchors[n - 1], anchor);
			}
		}
		if close && draft.anchors.len() > 1 {
			join(&mut segs, draft.anchors.last().expect("not empty"), &draft.anchors[0]);
			segs.push(Seg::Z);
		} else if let (true, Some(h), Some(last)) = (with_hover, draft.hover, draft.anchors.last()) {
			join(&mut segs, last, &Anchor { p: h, out: None });
		}
		segs
	}

	pub(crate) fn pen_down(&mut self, stage: (f64, f64), _mods: Mods, clicks: u32) {
		let reach = 8.0 * self.px();
		let draft = self.pen.get_or_insert_with(PenDraft::default);
		if clicks >= 2 && draft.anchors.len() >= 2 {
			// the first click of the two already placed the point
			return self.pen_finish(false);
		}
		if draft.anchors.len() >= 2 {
			let first = draft.anchors[0].p;
			if (first.0 - stage.0).hypot(first.1 - stage.1) <= reach {
				return self.pen_finish(true);
			}
		}
		draft.anchors.push(Anchor { p: stage, out: None });
		draft.hover = None;
		self.gesture = Gesture::PenHandle;
		self.versions.overlay += 1;
	}

	pub(crate) fn pen_drag(&mut self, stage: (f64, f64), _mods: Mods) {
		let far = 3.0 * self.px();
		if let Some(anchor) = self.pen.as_mut().and_then(|d| d.anchors.last_mut()) {
			let step = (stage.0 - anchor.p.0, stage.1 - anchor.p.1);
			anchor.out = (step.0.hypot(step.1) > far).then_some(step);
			self.versions.overlay += 1;
		}
	}

	pub(crate) fn pen_hover(&mut self, stage: (f64, f64)) {
		if let Some(draft) = &mut self.pen {
			draft.hover = Some(stage);
			self.versions.overlay += 1;
		}
	}

	/// Ends the outline being drawn: an item is made of it when it has two points or more.
	pub fn pen_finish(&mut self, close: bool) {
		let Some(draft) = self.pen.take() else { return };
		self.gesture = Gesture::None;
		self.versions.overlay += 1;
		if draft.anchors.len() < 2 {
			return;
		}
		let (parent, into) = self.home_at(draft.anchors[0].p);
		let segs = map_path(&Engine::pen_segs(&draft, close, false), |x, y| into.apply(x, y));
		let mut node = self.blank(Tool::Pen);
		for (key, value) in placed_path(&segs) {
			node[key] = value;
		}
		if close {
			node["fill"] = json!(SHAPE_FILL);
		}
		self.history.open();
		let id = self.insert(parent.as_deref(), node);
		self.history.close();
		if let Some(id) = id {
			self.select(vec![id]);
		}
		self.set_tool(Tool::Select);
	}

	/// The outline being drawn, for the page to show: its path on the stage and its points.
	pub(crate) fn pen_preview(&self) -> Option<Value> {
		let draft = self.pen.as_ref()?;
		let handles: Vec<Value> = draft.anchors.iter().filter_map(|a| a.out.map(|o| json!([a.p.0 - o.0, a.p.1 - o.1, a.p.0 + o.0, a.p.1 + o.1]))).collect();
		Some(json!({
			"d": path_string(&Engine::pen_segs(draft, false, true)),
			"points": draft.anchors.iter().map(|a| json!([a.p.0, a.p.1])).collect::<Vec<_>>(),
			"handles": handles,
		}))
	}

	// ── typing ───────────────────────────────────────────────────────────────

	/// Starts typing in a text or a note. The page shows a field over it; its words are not drawn
	/// meanwhile. Everything typed until [`Engine::end_text`] is one step of undo.
	pub fn begin_text(&mut self, key: &str) {
		if self.editing.as_deref() == Some(key) {
			return;
		}
		if self.editing.is_some() {
			self.end_text();
		}
		if !self.item(key).is_some_and(|i| TEXTY.contains(&i.kind(&self.doc))) {
			return;
		}
		self.history.open();
		self.editing = Some(key.to_owned());
		self.touch_all();
	}

	/// The words of the text being typed in become `content`: sent as the smallest splice, so that
	/// someone else typing in the same text lands too.
	pub fn set_text(&mut self, key: &str, content: &str) {
		let own = self.doc.get(key).and_then(|n| n.get("content")).and_then(Value::as_str).filter(|s| !(s.len() > 1 && s.starts_with('$')));
		let edit = match own {
			Some(before) => {
				let (at, del, ins) = text_diff(before, content);
				Edit::Text { id: key.to_owned(), path: vec!["content".into()], at, del, ins }
			}
			// inside an instance, or bound to a variable, or with no words yet: the field is set whole
			None => Edit::set(key, "content", json!(content)),
		};
		self.apply(vec![edit]);
	}

	/// Ends typing. A text left with no words is taken away again.
	pub fn end_text(&mut self) {
		let Some(key) = self.editing.take() else { return };
		let empty = self.item(&key).is_some_and(|i| i.kind(&self.doc) == "text" && content_of(i.props(&self.doc), &self.scene.vars, &i.theme).trim().is_empty());
		if empty && !self.in_instance(&key) {
			self.apply(vec![Edit::Remove { id: key }]);
		}
		self.history.close();
		self.touch_all();
	}

	/// What the page needs to put a field over the text being typed in.
	pub fn text_field(&self) -> Option<Value> {
		let key = self.editing.as_ref()?;
		let item = self.item(key)?;
		let props = item.props(&self.doc);
		let kind = item.kind(&self.doc);
		let style = text_style(props, &self.scene.vars, &item.theme);
		let pad = if kind == "text" { 0.0 } else { NOTE_PAD };
		let ink = crate::display::fills_of(props.get("fill"))
			.into_iter()
			.find_map(|f| crate::display::paint_of(&self.scene.vars, f, &item.theme, item.frame.w, item.frame.h))
			.and_then(|p| match p {
				crate::display::Paint::Solid(c) if kind == "text" => Some(c),
				_ => None,
			})
			.unwrap_or_else(|| if kind == "text" { crate::display::default_ink(self.scene.dark).to_owned() } else { "#1f2328".to_owned() });
		let auto = kind == "text" && props.get("textGrowth").and_then(Value::as_str).unwrap_or("auto") == "auto";
		Some(json!({
			"key": key,
			"kind": kind,
			"content": content_of(props, &self.scene.vars, &item.theme),
			"matrix": item.world.0,
			"width": item.frame.w,
			"height": item.frame.h,
			"pad": pad,
			"auto": auto,
			"font": style.font(),
			"size": style.size,
			"lineHeight": style.line(),
			"letterSpacing": style.letter_spacing,
			"align": props.get("textAlign").and_then(Value::as_str).unwrap_or("left"),
			"color": ink,
		}))
	}

	// ── copies ───────────────────────────────────────────────────────────────

	/// Gives an item's tree new ids throughout.
	pub(crate) fn fresh_ids(&mut self, node: &mut Value) {
		if !node.is_object() {
			return;
		}
		node["id"] = json!(self.new_id());
		if let Some(Value::Array(kids)) = node.get_mut("children") {
			let mut taken = std::mem::take(kids);
			for kid in taken.iter_mut() {
				self.fresh_ids(kid);
			}
			if let Some(Value::Array(kids)) = node.get_mut("children") {
				*kids = taken;
			}
		}
	}

	/// Copies items, each just in front of its original, moved by `offset` when it has a place of
	/// its own. A component's copy is an instance of it. Answers the copies' ids.
	pub fn duplicate(&mut self, keys: &[String], offset: f64) -> Vec<String> {
		let mut made = Vec::new();
		for key in keys {
			let Some(handle) = self.doc.find(key) else { continue };
			let mut copy = self.doc.subtree_json(handle);
			let free = self.item(key).is_none_or(|i| !i.flow);
			let (x, y) = (copy.get("x").and_then(Value::as_f64).unwrap_or(0.0), copy.get("y").and_then(Value::as_f64).unwrap_or(0.0));
			if copy.get("reusable").and_then(Value::as_bool) == Some(true) {
				copy = json!({ "type": "ref", "id": self.new_id(), "ref": key, "x": x, "y": y });
			} else {
				self.fresh_ids(&mut copy);
			}
			if free && offset != 0.0 {
				copy["x"] = num(x + offset);
				copy["y"] = num(y + offset);
			}
			let id = copy["id"].as_str().unwrap_or_default().to_owned();
			let index = self.doc.index_of(handle).unwrap_or(0) + 1;
			if self.apply(vec![Edit::Insert { parent: self.doc.parent_id(key), index, node: copy }]) == 1 {
				made.push(id);
			}
		}
		made
	}
}
