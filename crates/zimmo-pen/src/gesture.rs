//! The gesture machine: what a press, a drag and a release of the pointer do, tool by tool.
//!
//! The page hands over every pointer event in screen pixels with the keys held; nothing of a
//! gesture lives in the page. A press on a handle resizes or turns the selection, a press on an
//! item selects it and may carry it off, a press on nothing draws a marquee; the drawing tools make
//! an item of the box dragged out. A drag is one step of undo.
//!
//! A moving item that its parent places itself (a child in a row or a column) is lifted off the
//! page and carried by the pointer, and put back where it is dropped: at a new place in the row, or
//! in another frame. An item with a place of its own (`x`, `y`) moves in the document as it goes,
//! so a second screen sees it travel.

use serde_json::json;

use crate::edit::{Edit, num};
use crate::engine::{Engine, Guide, Lift, Tool};
use crate::geom::{Mat, Rect, normal_angle};
use crate::hit::{at_point, frame_at, in_box, is_locked, locked_in, slot_in};
use crate::scene::{TEXTY, layout_mode};

/// The keys held with a pointer event.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Mods {
	pub shift: bool,
	/// Option: duplicate on a move, resize from the centre.
	pub alt: bool,
	/// Command or Control: pick the deepest item, move without snapping.
	pub meta: bool,
	/// The space bar: the hand, for as long as it is held.
	pub space: bool,
}

impl Mods {
	pub fn from_bits(bits: u32) -> Mods {
		Mods { shift: bits & 1 != 0, alt: bits & 2 != 0, meta: bits & 4 != 0, space: bits & 8 != 0 }
	}
}

/// One of the eight places a selection is resized from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handle {
	N,
	NE,
	E,
	SE,
	S,
	SW,
	W,
	NW,
}

impl Handle {
	pub const ALL: [Handle; 8] = [Handle::NW, Handle::N, Handle::NE, Handle::E, Handle::SE, Handle::S, Handle::SW, Handle::W];
	pub fn west(self) -> bool {
		matches!(self, Handle::NW | Handle::W | Handle::SW)
	}
	pub fn east(self) -> bool {
		matches!(self, Handle::NE | Handle::E | Handle::SE)
	}
	pub fn north(self) -> bool {
		matches!(self, Handle::NW | Handle::N | Handle::NE)
	}
	pub fn south(self) -> bool {
		matches!(self, Handle::SW | Handle::S | Handle::SE)
	}
	pub fn named(name: &str) -> Option<Handle> {
		Some(match name {
			"n" => Handle::N,
			"ne" => Handle::NE,
			"e" => Handle::E,
			"se" => Handle::SE,
			"s" => Handle::S,
			"sw" => Handle::SW,
			"w" => Handle::W,
			"nw" => Handle::NW,
			_ => return None,
		})
	}
	/// Where the handle is on a box, as shares of its width and height.
	pub fn at(self) -> (f64, f64) {
		(if self.west() { 0.0 } else if self.east() { 1.0 } else { 0.5 }, if self.north() { 0.0 } else if self.south() { 1.0 } else { 0.5 })
	}
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Grab {
	Resize(Handle),
	Rotate(Handle),
}

#[derive(Clone, Debug)]
pub(crate) struct MoveItem {
	key: String,
	x: f64,
	y: f64,
	/// A step on the stage as a step in the item's parent.
	to_parent: Mat,
	flow: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct MoveG {
	start: (f64, f64),
	items: Vec<MoveItem>,
	bounds: Rect,
	targets: Vec<Rect>,
	/// The parent all of them share (`None`: the top level), when they share one.
	parent: Option<Option<String>>,
	/// Where a drop would put them: a new parent (`None`: the top level) and a place in its list.
	drop: Option<(Option<String>, Option<usize>)>,
}

#[derive(Clone, Debug)]
struct Kid {
	key: String,
	x: f64,
	y: f64,
	w: f64,
	h: f64,
	sized: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct ResizeItem {
	key: String,
	kind: String,
	x: f64,
	y: f64,
	w: f64,
	h: f64,
	/// The item's box offset in its own space: a group's children need not start at its corner.
	off: (f64, f64),
	rotation: f64,
	bounds: Rect,
	to_parent: Mat,
	/// The stage to the parent's space, places and all.
	into_parent: Mat,
	flow: bool,
	plain: bool,
	/// What is in a group, to be scaled with it.
	kids: Vec<Kid>,
}

#[derive(Clone, Debug)]
pub(crate) struct ResizeG {
	handle: Handle,
	start: (f64, f64),
	items: Vec<ResizeItem>,
	bounds: Rect,
	targets: Vec<Rect>,
}

#[derive(Clone, Debug)]
pub(crate) struct RotateItem {
	key: String,
	x: f64,
	y: f64,
	rotation: f64,
	into_parent: Mat,
	flow: bool,
}

#[derive(Clone, Debug)]
pub(crate) enum Gesture {
	None,
	/// A press on an item that has not moved yet: a click, or the start of a move.
	Press { screen: (f64, f64), stage: (f64, f64), key: String, narrow: bool },
	Move(MoveG),
	Marquee { start: (f64, f64), now: (f64, f64), base: Vec<String> },
	Resize(ResizeG),
	Rotate { centre: (f64, f64), start: f64, items: Vec<RotateItem> },
	Pan { last: (f64, f64) },
	Draw(crate::tools::DrawG),
	/// Pulling a curve's handle out of a point just placed with the pen.
	PenHandle,
	/// Dragging a point or a handle of a path being edited (points.rs).
	Points(crate::points::PDrag),
}

impl Gesture {
	pub fn is_active(&self) -> bool {
		!matches!(self, Gesture::None)
	}
}

// ── snapping ─────────────────────────────────────────────────────────────────

fn lines(b: &Rect, x_axis: bool) -> [f64; 3] {
	if x_axis { [b.x, b.cx(), b.right()] } else { [b.y, b.cy(), b.bottom()] }
}

/// The smallest shift that brings one of `values` onto a line of the targets, within `reach`.
pub fn snap_axis(values: &[f64], targets: &[Rect], x_axis: bool, reach: f64) -> Option<f64> {
	let mut best: Option<f64> = None;
	for t in targets {
		for b in lines(t, x_axis) {
			for a in values {
				let d = b - a;
				if d.abs() <= reach && best.is_none_or(|best| d.abs() < best.abs() - 1e-9) {
					best = Some(d);
				}
			}
		}
	}
	best
}

/// The guides to draw for lines that now sit on a target's line: from the moving box to the target.
pub fn guides_for(values: &[f64], moving: &Rect, targets: &[Rect], x_axis: bool) -> Vec<Guide> {
	let mut out = Vec::new();
	for &v in values {
		let (mut from, mut to) = (f64::INFINITY, f64::NEG_INFINITY);
		for t in targets {
			if lines(t, x_axis).iter().any(|b| (b - v).abs() < 0.01) {
				let (a, b) = if x_axis { (t.y, t.bottom()) } else { (t.x, t.right()) };
				from = from.min(a);
				to = to.max(b);
			}
		}
		if from.is_finite() {
			let (a, b) = if x_axis { (moving.y, moving.bottom()) } else { (moving.x, moving.right()) };
			let (from, to) = (from.min(a), to.max(b));
			out.push(if x_axis { Guide { a: (v, from), b: (v, to) } } else { Guide { a: (from, v), b: (to, v) } });
		}
	}
	out
}

// ── the selection's box and its handles ──────────────────────────────────────

/// The box drawn round the selection: one item's own box, turned as it is, or the upright box
/// round several.
#[derive(Clone, Debug, PartialEq)]
pub struct SelBox {
	/// Top-left, top-right, bottom-right, bottom-left, on the stage.
	pub corners: [(f64, f64); 4],
	/// Whether the selection can be resized and turned: nothing in it is locked or part of an instance.
	pub free: bool,
}

impl Engine {
	pub fn selection_box(&self) -> Option<SelBox> {
		let items: Vec<_> = self.selection.iter().filter_map(|k| self.locate(k)).collect();
		if items.is_empty() {
			return None;
		}
		let free = items.iter().all(|(root, i)| !locked_in(&self.doc, root, *i) && root.items[*i as usize].instance.is_none_or(|r| r == *i));
		if items.len() == 1 {
			let (root, i) = items[0];
			return Some(SelBox { corners: root.items[i as usize].corners(), free });
		}
		let b = self.selection_bounds()?;
		Some(SelBox { corners: [(b.x, b.y), (b.right(), b.y), (b.right(), b.bottom()), (b.x, b.bottom())], free })
	}

	/// The handle under a screen point: a corner or an edge to resize by, or just outside a corner
	/// to turn by.
	pub fn grab_at(&self, sx: f64, sy: f64) -> Option<Grab> {
		if self.tool != Tool::Select || self.editing.is_some() {
			return None;
		}
		let sel = self.selection_box().filter(|b| b.free)?;
		let c = sel.corners.map(|(x, y)| self.to_screen(x, y));
		let dist = |p: (f64, f64)| ((p.0 - sx).powi(2) + (p.1 - sy).powi(2)).sqrt();
		let corners = [Handle::NW, Handle::NE, Handle::SE, Handle::SW];
		// on a small box the corners give way, so that its edges can still be taken hold of
		let side = |a: (f64, f64), b: (f64, f64)| (b.0 - a.0).hypot(b.1 - a.1);
		let reach = (side(c[0], c[1]).min(side(c[1], c[2])) / 3.0).clamp(3.0, 7.0);
		for (i, h) in corners.iter().enumerate() {
			if dist(c[i]) <= reach {
				return Some(Grab::Resize(*h));
			}
		}
		let edges = [Handle::N, Handle::E, Handle::S, Handle::W];
		for (i, h) in edges.iter().enumerate() {
			let (a, b) = (c[i], c[(i + 1) % 4]);
			let (dx, dy) = (b.0 - a.0, b.1 - a.1);
			let len2 = dx * dx + dy * dy;
			if len2 < 144.0 {
				continue; // too short an edge to take hold of between its corners
			}
			let t = ((sx - a.0) * dx + (sy - a.1) * dy) / len2;
			if t > 0.0 && t < 1.0 && dist((a.0 + dx * t, a.1 + dy * t)) <= 4.0 {
				return Some(Grab::Resize(*h));
			}
		}
		// outside the box, close to a corner: turn
		let inside = {
			let mut sign = 0.0;
			let mut all = true;
			for i in 0..4 {
				let (a, b) = (c[i], c[(i + 1) % 4]);
				let cross = (b.0 - a.0) * (sy - a.1) - (b.1 - a.1) * (sx - a.0);
				if cross.abs() > 1e-9 {
					if sign == 0.0 {
						sign = cross.signum();
					} else if cross.signum() != sign {
						all = false;
					}
				}
			}
			all
		};
		if !inside {
			for (i, h) in corners.iter().enumerate() {
				if dist(c[i]) <= 22.0 {
					return Some(Grab::Rotate(*h));
				}
			}
		}
		None
	}

	// ── picking ──────────────────────────────────────────────────────────────

	/// The item a click at a stage point means: the deepest one with `deep`, otherwise the child of
	/// the container the person has gone into, otherwise the top-level item.
	pub fn pick(&mut self, x: f64, y: f64, deep: bool) -> Option<String> {
		// a top-level frame is also taken by its name, drawn above it
		let label = self.label_at(x, y);
		let (handle, i) = match at_point(&self.doc, &self.scene, x, y, 3.0 * self.px()) {
			Some(hit) => hit,
			None => {
				if label.is_some() {
					self.scope = None;
				}
				return label;
			}
		};
		let root = &self.scene.roots[&handle];
		if deep {
			return Some(root.items[i as usize].key.clone());
		}
		// from the top-level item down to what was hit
		let mut chain = vec![i];
		while let Some(p) = root.items[*chain.last().expect("not empty") as usize].parent {
			chain.push(p);
		}
		chain.reverse();
		let within = self.scope.as_ref().and_then(|scope| chain.iter().position(|&c| root.items[c as usize].key == *scope));
		match within {
			Some(at) => Some(root.items[chain[(at + 1).min(chain.len() - 1)] as usize].key.clone()),
			None => {
				self.scope = None;
				Some(root.items[chain[0] as usize].key.clone())
			}
		}
	}

	/// The top-level frame whose name, drawn above it, is under a stage point.
	pub fn label_at(&self, x: f64, y: f64) -> Option<String> {
		let px = self.px();
		for &handle in self.doc.top.iter().rev() {
			let Some(item) = self.scene.roots.get(&handle).and_then(|r| r.items.first()) else { continue };
			if !item.visible || item.kind(&self.doc) != "frame" || !item.world.is_plain() {
				continue;
			}
			let name = crate::inspect::label_of(item.props(&self.doc));
			let w = (name.chars().count() as f64 * 6.5 + 8.0).min(item.bounds.w.max(40.0 * px) / px) * px;
			if Rect::new(item.bounds.x, item.bounds.y - 20.0 * px, w, 20.0 * px).contains(x, y) {
				return Some(item.key.clone());
			}
		}
		None
	}

	fn movable(&self, key: &str) -> bool {
		!self.in_instance(key) && self.locate(key).is_some_and(|(root, i)| !locked_in(&self.doc, root, i))
	}

	/// A stage step as a step in an item's parent, and the stage to that parent's space.
	fn parent_spaces(&self, key: &str) -> (Mat, Mat) {
		let into = self.locate(key).and_then(|(root, i)| root.items[i as usize].parent.map(|p| root.items[p as usize].world.invert())).unwrap_or(Mat::IDENTITY);
		let mut step = into;
		step.0[4] = 0.0;
		step.0[5] = 0.0;
		(step, into)
	}

	/// The boxes a moving selection snaps to: its siblings, the frame it is in, and at the top
	/// level whatever else is in view.
	fn snap_targets(&self, moving: &[String]) -> Vec<Rect> {
		let mut out = Vec::new();
		let view = self.view();
		let first = moving.first().and_then(|k| self.locate(k));
		match first.and_then(|(root, i)| root.items[i as usize].parent.map(|p| (root, p))) {
			Some((root, parent)) => {
				out.push(root.items[parent as usize].bounds);
				for &c in &root.items[parent as usize].children {
					let item = &root.items[c as usize];
					if item.visible && !moving.contains(&item.key) {
						out.push(item.bounds);
					}
				}
			}
			None => {
				for handle in &self.doc.top {
					let Some(item) = self.scene.roots.get(handle).and_then(|r| r.items.first()) else { continue };
					if item.visible && !moving.contains(&item.key) && item.bounds.intersects(&view) {
						out.push(item.bounds);
						if out.len() >= 300 {
							break;
						}
					}
				}
			}
		}
		out
	}

	// ── the pointer ──────────────────────────────────────────────────────────

	/// A press. `button` 1 is the middle one; `clicks` counts a double click as 2.
	pub fn pointer_down(&mut self, sx: f64, sy: f64, mods: Mods, button: u32, clicks: u32) {
		self.last_pointer = (sx, sy);
		let stage = self.to_stage(sx, sy);
		self.versions.overlay += 1;
		if button == 1 || mods.space || self.tool == Tool::Hand {
			self.gesture = Gesture::Pan { last: (sx, sy) };
			return;
		}
		if self.points.is_some() && self.tool == Tool::Select && self.points_down(stage) {
			return;
		}
		match self.tool {
			Tool::Select => {}
			Tool::Pen => return self.pen_down(stage, mods, clicks),
			_ => return self.draw_down(stage, mods),
		}
		if let Some(grab) = self.grab_at(sx, sy) {
			return match grab {
				Grab::Resize(handle) => self.begin_resize(handle, stage),
				Grab::Rotate(_) => self.begin_rotate(stage),
			};
		}
		let Some(key) = self.pick(stage.0, stage.1, mods.meta) else {
			let base = if mods.shift { self.selection.clone() } else { Vec::new() };
			if !mods.shift {
				self.select(Vec::new());
				self.scope = None;
			}
			self.gesture = Gesture::Marquee { start: stage, now: stage, base };
			return;
		};
		// two clicks go into a container or a text; on anything else the second is a press like the first, and may drag
		let opens = self.locate(&key).is_some_and(|(root, i)| {
			let item = &root.items[i as usize];
			(TEXTY.contains(&item.kind(&self.doc)) && !crate::display::is_comment(item.props(&self.doc))) || !item.children.is_empty()
		});
		if clicks >= 2 && opens {
			return self.enter(&key, stage);
		}
		// two clicks on a path show its points (points.rs)
		if clicks >= 2 && self.begin_points(&key) {
			return;
		}
		let was = self.selection.contains(&key) || self.selection.iter().any(|s| self.is_under(&key, s));
		if mods.shift {
			let mut next = self.selection.clone();
			match next.iter().position(|k| *k == key) {
				Some(at) => {
					next.remove(at);
				}
				None => next.push(key.clone()),
			}
			self.select(next);
			if !self.selection.contains(&key) {
				return;
			}
		} else if !was {
			self.select(vec![key.clone()]);
		}
		// a press on one of several selected items narrows to it on release, unless it turns into a move
		let narrow = was && !mods.shift && self.selection.len() > 1;
		self.gesture = Gesture::Press { screen: (sx, sy), stage, key, narrow };
	}

	fn is_under(&self, key: &str, ancestor: &str) -> bool {
		match (self.locate(key), self.locate(ancestor)) {
			(Some((a, i)), Some((b, j))) => std::ptr::eq(a, b) && i != j && a.is_under(i, j),
			_ => false,
		}
	}

	/// A double click: into a container, or into a text to type.
	pub fn enter(&mut self, key: &str, stage: (f64, f64)) {
		let Some((root, i)) = self.locate(key) else { return };
		let item = &root.items[i as usize];
		let kind = item.kind(&self.doc).to_owned();
		if TEXTY.contains(&kind.as_str()) {
			if !is_locked(item.props(&self.doc)) {
				self.select(vec![key.to_owned()]);
				self.begin_text(key);
			}
			return;
		}
		if item.children.is_empty() {
			return;
		}
		self.scope = Some(key.to_owned());
		if let Some(child) = self.pick(stage.0, stage.1, false) {
			let text = self.item(&child).is_some_and(|c| TEXTY.contains(&c.kind(&self.doc)) && c.children.is_empty()) && child != key;
			self.select(vec![child.clone()]);
			// a button's label is two clicks away, not three
			if text && self.item(key).is_some_and(|c| c.children.len() == 1) {
				self.begin_text(&child);
			}
		}
		self.versions.selection += 1;
	}

	pub fn pointer_move(&mut self, sx: f64, sy: f64, mods: Mods) {
		self.last_pointer = (sx, sy);
		let stage = self.to_stage(sx, sy);
		if self.alt != mods.alt {
			self.alt = mods.alt;
			self.versions.overlay += 1;
		}
		match std::mem::replace(&mut self.gesture, Gesture::None) {
			Gesture::None => {
				if self.tool == Tool::Pen {
					self.pen_hover(stage);
				} else if self.tool == Tool::Select {
					let hover = if self.grab_at(sx, sy).is_some() { None } else { self.peek(stage, mods.meta) };
					if hover != self.hover {
						self.hover = hover;
						self.versions.overlay += 1;
					}
				}
			}
			Gesture::Pan { last } => {
				self.pan_by(sx - last.0, sy - last.1);
				self.gesture = Gesture::Pan { last: (sx, sy) };
			}
			Gesture::Press { screen, stage: from, key, narrow } => {
				if (sx - screen.0).hypot(sy - screen.1) < 3.0 {
					self.gesture = Gesture::Press { screen, stage: from, key, narrow };
				} else if let Some(g) = self.begin_move(from, mods) {
					self.gesture = Gesture::Move(g);
					self.drag_move(stage, mods);
				}
			}
			Gesture::Move(g) => {
				self.gesture = Gesture::Move(g);
				self.drag_move(stage, mods);
			}
			Gesture::Marquee { start, base, .. } => {
				let area = Rect::between(start, stage);
				let mut next = base.clone();
				for key in in_box(&self.doc, &self.scene, &area, self.scope.as_deref()) {
					if !next.contains(&key) {
						next.push(key);
					}
				}
				self.select(next);
				self.gesture = Gesture::Marquee { start, now: stage, base };
				self.versions.overlay += 1;
			}
			Gesture::Resize(g) => {
				self.drag_resize(&g, stage, mods);
				self.gesture = Gesture::Resize(g);
			}
			Gesture::Rotate { centre, start, items } => {
				self.drag_rotate(centre, start, &items, stage, mods);
				self.gesture = Gesture::Rotate { centre, start, items };
			}
			Gesture::Draw(g) => {
				let g = self.draw_move(g, stage, mods);
				self.gesture = Gesture::Draw(g);
			}
			Gesture::PenHandle => {
				self.pen_drag(stage, mods);
				self.gesture = Gesture::PenHandle;
			}
			Gesture::Points(drag) => {
				let drag = self.points_move(drag, stage, mods.alt);
				self.gesture = Gesture::Points(drag);
			}
		}
	}

	/// What a click here would pick, without changing the scope.
	fn peek(&mut self, stage: (f64, f64), deep: bool) -> Option<String> {
		let scope = self.scope.clone();
		let hit = self.pick(stage.0, stage.1, deep);
		self.scope = scope;
		hit
	}

	pub fn pointer_up(&mut self, sx: f64, sy: f64, mods: Mods) {
		self.last_pointer = (sx, sy);
		let stage = self.to_stage(sx, sy);
		match std::mem::replace(&mut self.gesture, Gesture::None) {
			Gesture::Press { key, narrow, .. } => {
				if narrow {
					self.select(vec![key]);
				}
			}
			Gesture::Move(g) => self.end_move(g),
			Gesture::Resize(_) | Gesture::Rotate { .. } => {
				self.history.close();
			}
			Gesture::Draw(g) => self.draw_up(g, stage, mods),
			Gesture::Points(_) => self.points_up(),
			Gesture::PenHandle | Gesture::Marquee { .. } | Gesture::Pan { .. } | Gesture::None => {}
		}
		self.guides.clear();
		self.target = None;
		self.slot = None;
		// a drop may have given the selection a new parent
		self.follow_scope();
		self.versions.overlay += 1;
		self.versions.selection += 1;
	}

	/// Escape: a gesture in progress is dropped where it stands; with none, the selection steps out.
	pub fn cancel(&mut self) {
		let was = std::mem::replace(&mut self.gesture, Gesture::None);
		self.guides.clear();
		self.target = None;
		self.slot = None;
		if self.lift.take().is_some() {
			self.versions.display += 1;
		}
		self.versions.overlay += 1;
		match was {
			Gesture::Move(_) | Gesture::Resize(_) | Gesture::Rotate { .. } | Gesture::Draw(_) | Gesture::Points(_) => {
				// what the gesture did so far is taken back
				if self.history.close() {
					self.undo();
					self.history.drop_redo();
				}
			}
			Gesture::None => {
				if self.points.is_some() {
					self.end_points();
				} else if self.pen.is_some() {
					self.pen_finish(false);
				} else if self.editing.is_some() {
					self.end_text();
				} else if self.tool != Tool::Select {
					self.set_tool(Tool::Select);
				} else if let Some(scope) = self.scope.take() {
					self.select(vec![scope]);
				} else {
					self.select(Vec::new());
				}
			}
			_ => {}
		}
	}

	pub fn set_tool(&mut self, tool: Tool) {
		if self.pen.is_some() && tool != Tool::Pen {
			self.pen_finish(false);
		}
		if self.tool != tool {
			self.tool = tool;
			self.hover = None;
			self.versions.selection += 1;
			self.versions.overlay += 1;
		}
	}

	// ── moving ───────────────────────────────────────────────────────────────

	fn begin_move(&mut self, from: (f64, f64), mods: Mods) -> Option<MoveG> {
		let mut keys: Vec<String> = self.selected_tops().into_iter().filter(|k| self.movable(k)).collect();
		if keys.is_empty() {
			return None;
		}
		self.history.open();
		if mods.alt {
			keys = self.duplicate(&keys, 0.0);
			self.select(keys.clone());
		}
		let mut items = Vec::new();
		let mut bounds: Option<Rect> = None;
		let mut parents: Vec<Option<String>> = Vec::new();
		for key in &keys {
			let Some(item) = self.item(key) else { continue };
			let (to_parent, _) = self.parent_spaces(key);
			bounds = Some(bounds.map_or(item.bounds, |b| b.union(&item.bounds)));
			items.push(MoveItem { key: key.clone(), x: item.pos.0, y: item.pos.1, to_parent, flow: item.flow });
			parents.push(self.parent_key(key));
		}
		let same = parents.windows(2).all(|w| w[0] == w[1]);
		let lifted: Vec<String> = items.iter().filter(|i| i.flow).map(|i| i.key.clone()).collect();
		if !lifted.is_empty() {
			self.lift = Some(Lift { keys: lifted, dx: 0.0, dy: 0.0 });
		}
		Some(MoveG { start: from, bounds: bounds?, targets: self.snap_targets(&keys), parent: if same { parents.into_iter().next() } else { None }, drop: None, items })
	}

	fn drag_move(&mut self, stage: (f64, f64), mods: Mods) {
		let Gesture::Move(mut g) = std::mem::replace(&mut self.gesture, Gesture::None) else { return };
		let (mut dx, mut dy) = (stage.0 - g.start.0, stage.1 - g.start.1);
		if mods.shift {
			if dx.abs() >= dy.abs() { dy = 0.0 } else { dx = 0.0 }
		}
		self.guides.clear();
		let any_free = g.items.iter().any(|i| !i.flow);
		if any_free {
			let reach = 6.0 * self.px();
			let moved = Rect::new(g.bounds.x + dx, g.bounds.y + dy, g.bounds.w, g.bounds.h);
			let sx = if mods.meta { None } else { snap_axis(&lines(&moved, true), &g.targets, true, reach) };
			let sy = if mods.meta { None } else { snap_axis(&lines(&moved, false), &g.targets, false, reach) };
			// with nothing to snap to, the box lands on whole pixels
			dx = sx.map_or((g.bounds.x + dx).round() - g.bounds.x, |s| dx + s);
			dy = sy.map_or((g.bounds.y + dy).round() - g.bounds.y, |s| dy + s);
			let moved = Rect::new(g.bounds.x + dx, g.bounds.y + dy, g.bounds.w, g.bounds.h);
			if sx.is_some() {
				self.guides.extend(guides_for(&lines(&moved, true), &moved, &g.targets, true));
			}
			if sy.is_some() {
				self.guides.extend(guides_for(&lines(&moved, false), &moved, &g.targets, false));
			}
		}
		let mut edits = Vec::new();
		for item in g.items.iter().filter(|i| !i.flow) {
			let (px, py) = item.to_parent.apply_vector(dx, dy);
			edits.push(Edit::set(&item.key, "x", num(item.x + px)));
			edits.push(Edit::set(&item.key, "y", num(item.y + py)));
		}
		self.apply(edits);
		if let Some(lift) = &mut self.lift {
			lift.dx = dx;
			lift.dy = dy;
			self.versions.display += 1;
		}
		// where a drop would put them
		let keys: Vec<String> = g.items.iter().map(|i| i.key.clone()).collect();
		let moved = Rect::new(g.bounds.x + dx, g.bounds.y + dy, g.bounds.w, g.bounds.h);
		let under = frame_at(&self.doc, &self.scene, stage.0, stage.1, &keys).filter(|frame| {
			// a frame takes what fits in it; the frame they are already in keeps them whatever their size
			g.parent.as_ref().is_some_and(|p| p.as_deref() == Some(frame.as_str())) || self.item(frame).is_some_and(|f| f.frame.w >= moved.w * 0.5 && f.frame.h >= moved.h * 0.5 && f.bounds.w * f.bounds.h > moved.w * moved.h)
		});
		g.drop = None;
		self.target = None;
		self.slot = None;
		let changes = g.parent.as_ref().is_some_and(|p| *p != under);
		let slot = under.as_ref().and_then(|frame| {
			let (root, i) = self.locate(frame)?;
			let not: Vec<u32> = keys.iter().filter_map(|k| root.index.get(k).copied()).collect();
			slot_in(&self.doc, root, i, stage.0, stage.1, &not)
		});
		if changes {
			g.drop = Some((under.clone(), slot.map(|s| s.0)));
			self.target = under;
			self.slot = slot.map(|s| s.1);
		} else if let (Some(slot), true) = (slot, g.items.iter().any(|i| i.flow)) {
			// the same row or column: a new place in it
			g.drop = Some((under, Some(slot.0)));
			self.slot = Some(slot.1);
		}
		self.versions.overlay += 1;
		self.gesture = Gesture::Move(g);
	}

	fn end_move(&mut self, g: MoveG) {
		let lift = self.lift.take();
		if let Some((parent, index)) = g.drop {
			let offset = lift.as_ref().map_or((0.0, 0.0), |l| (l.dx, l.dy));
			let into = parent.as_ref().and_then(|p| self.item(p)).map(|p| (p.world.invert(), p.world.rotation(), layout_mode(p.props(&self.doc)) != "none"));
			let (inverse, parent_turn, laid_out) = into.unwrap_or((Mat::IDENTITY, 0.0, false));
			let mut edits = Vec::new();
			let mut at = index.unwrap_or(usize::MAX);
			for item in &g.items {
				let Some(now) = self.item(&item.key) else { continue };
				let lifted = if item.flow { offset } else { (0.0, 0.0) };
				let corner = now.world.apply(0.0, 0.0);
				let (x, y) = inverse.apply(corner.0 + lifted.0, corner.1 + lifted.1);
				let turn = normal_angle(now.world.rotation() - parent_turn);
				let had_turn = self.scene.vars.num(now.props(&self.doc).get("rotation"), &now.theme, 0.0);
				edits.push(Edit::Move { id: item.key.clone(), parent: parent.clone(), index: at });
				if !laid_out {
					edits.push(Edit::set(&item.key, "x", num(x)));
					edits.push(Edit::set(&item.key, "y", num(y)));
				}
				if (turn - had_turn).abs() > 0.01 {
					edits.push(Edit::set(&item.key, "rotation", num(turn)));
				}
				at = at.saturating_add(1);
			}
			self.apply(edits);
		}
		if lift.is_some() {
			self.versions.display += 1;
		}
		self.history.close();
	}

	// ── resizing ─────────────────────────────────────────────────────────────

	fn begin_resize(&mut self, handle: Handle, from: (f64, f64)) {
		let keys: Vec<String> = self.selected_tops().into_iter().filter(|k| self.movable(k)).collect();
		let mut items = Vec::new();
		for key in &keys {
			let Some((root, i)) = self.locate(key) else { continue };
			let item = &root.items[i as usize];
			let props = item.props(&self.doc);
			let (to_parent, into_parent) = self.parent_spaces(key);
			let kind = item.kind(&self.doc).to_owned();
			let mut kids = Vec::new();
			if kind == "group" {
				// everything in the group, through groups inside it, with the places it had
				let mut stack: Vec<u32> = item.children.clone();
				while let Some(c) = stack.pop() {
					let kid = &root.items[c as usize];
					let grouped = kid.kind(&self.doc) == "group";
					kids.push(Kid { key: kid.key.clone(), x: kid.pos.0, y: kid.pos.1, w: kid.frame.w, h: kid.frame.h, sized: !grouped });
					if grouped {
						stack.extend(kid.children.iter().copied());
					}
				}
			}
			items.push(ResizeItem {
				key: key.clone(),
				kind,
				x: item.pos.0,
				y: item.pos.1,
				w: item.frame.w,
				h: item.frame.h,
				off: (item.frame.x, item.frame.y),
				rotation: self.scene.vars.num(props.get("rotation"), &item.theme, 0.0),
				bounds: item.bounds,
				to_parent,
				into_parent,
				flow: item.flow,
				plain: item.world.is_plain(),
				kids,
			});
		}
		let Some(bounds) = items.iter().map(|i| i.bounds).reduce(|a, b| a.union(&b)) else { return };
		self.history.open();
		self.gesture = Gesture::Resize(ResizeG { handle, start: from, targets: self.snap_targets(&keys), items, bounds });
	}

	fn drag_resize(&mut self, g: &ResizeG, stage: (f64, f64), mods: Mods) {
		let (mut dx, mut dy) = (stage.0 - g.start.0, stage.1 - g.start.1);
		let h = g.handle;
		self.guides.clear();
		let single = g.items.len() == 1;
		let upright = !single || g.items[0].plain;
		// the moving edges snap to what is about, when the box stands upright
		if upright && !mods.meta {
			let reach = 6.0 * self.px();
			if h.east() || h.west() {
				let edge = if h.east() { g.bounds.right() + dx } else { g.bounds.x + dx };
				if let Some(s) = snap_axis(&[edge], &g.targets, true, reach) {
					dx += s;
					let moving = Rect::new(edge + s, g.bounds.y, 0.0, g.bounds.h);
					self.guides.extend(guides_for(&[edge + s], &moving, &g.targets, true));
				}
			}
			if h.north() || h.south() {
				let edge = if h.south() { g.bounds.bottom() + dy } else { g.bounds.y + dy };
				if let Some(s) = snap_axis(&[edge], &g.targets, false, reach) {
					dy += s;
					let moving = Rect::new(g.bounds.x, edge + s, g.bounds.w, 0.0);
					self.guides.extend(guides_for(&[edge + s], &moving, &g.targets, false));
				}
			}
		}
		let mut edits = Vec::new();
		if single {
			let item = &g.items[0];
			// the pointer's step in the box's own axes
			let turn = Mat::turn(item.rotation);
			let (px, py) = item.to_parent.apply_vector(dx, dy);
			let (lx, ly) = turn.invert().apply_vector(px, py);
			let (mut x1, mut y1, mut x2, mut y2) = (0.0, 0.0, item.w, item.h);
			if h.east() {
				x2 += lx;
			}
			if h.west() {
				x1 += lx;
			}
			if h.south() {
				y2 += ly;
			}
			if h.north() {
				y1 += ly;
			}
			if mods.alt {
				if h.east() {
					x1 -= lx;
				}
				if h.west() {
					x2 -= lx;
				}
				if h.south() {
					y1 -= ly;
				}
				if h.north() {
					y2 -= ly;
				}
			}
			let (mut w, mut hh) = ((x2 - x1).max(1.0), (y2 - y1).max(1.0));
			if mods.shift && item.w > 0.0 && item.h > 0.0 {
				let k = item.w / item.h;
				let sideways = h.east() || h.west();
				let upways = h.north() || h.south();
				let by_width = sideways && (!upways || (w - item.w).abs() / item.w >= (hh - item.h).abs() / item.h);
				if by_width { hh = (w / k).max(1.0) } else { w = (hh * k).max(1.0) }
			}
			if upright {
				w = w.round().max(1.0);
				hh = hh.round().max(1.0);
			}
			// the box again from the edge that holds still
			let (ox, oy) = if mods.alt {
				(item.w / 2.0 - w / 2.0, item.h / 2.0 - hh / 2.0)
			} else {
				(if h.west() { item.w - w } else if h.east() { 0.0 } else { (item.w - w) / 2.0 }, if h.north() { item.h - hh } else if h.south() { 0.0 } else { (item.h - hh) / 2.0 })
			};
			let (sx, sy) = turn.apply_vector(ox, oy);
			self.size_edits(item, item.x + sx, item.y + sy, w, hh, h, &mut edits);
		} else {
			// several: the box round them is stretched, and each keeps its share of it
			let b = g.bounds;
			let (mut x1, mut y1, mut x2, mut y2) = (b.x, b.y, b.right(), b.bottom());
			if h.east() {
				x2 += dx;
			}
			if h.west() {
				x1 += dx;
			}
			if h.south() {
				y2 += dy;
			}
			if h.north() {
				y1 += dy;
			}
			let (mut kx, mut ky) = (((x2 - x1) / b.w.max(1e-6)).max(0.01), ((y2 - y1) / b.h.max(1e-6)).max(0.01));
			if mods.shift {
				let k = if (h.east() || h.west()) && !(h.north() || h.south()) { kx } else if !(h.east() || h.west()) { ky } else { kx.max(ky) };
				kx = k;
				ky = k;
			}
			let ax = if h.west() { b.right() } else { b.x };
			let ay = if h.north() { b.bottom() } else { b.y };
			for item in &g.items {
				let nb = Rect::new(ax + (item.bounds.x - ax) * kx, ay + (item.bounds.y - ay) * ky, item.bounds.w * kx, item.bounds.h * ky);
				if item.plain {
					let (x, y) = item.into_parent.apply(nb.x, nb.y);
					self.size_edits(item, x - item.off.0, y - item.off.1, nb.w, nb.h, h, &mut edits);
				} else if !item.flow {
					// a turned item keeps its size and goes where its middle goes
					let (cx, cy) = item.to_parent.apply_vector(nb.cx() - item.bounds.cx(), nb.cy() - item.bounds.cy());
					edits.push(Edit::set(&item.key, "x", num(item.x + cx)));
					edits.push(Edit::set(&item.key, "y", num(item.y + cy)));
				}
			}
		}
		self.apply(edits);
		self.versions.overlay += 1;
	}

	/// The edits that give an item a new corner and size; a group's children are scaled with it.
	fn size_edits(&self, item: &ResizeItem, x: f64, y: f64, w: f64, h: f64, handle: Handle, edits: &mut Vec<Edit>) {
		if item.kind == "group" {
			let (kx, ky) = (w / item.w.max(1e-6), h / item.h.max(1e-6));
			if !item.flow {
				// the group's own corner: its box may start away from it
				edits.push(Edit::set(&item.key, "x", num(x + item.off.0 * (1.0 - kx))));
				edits.push(Edit::set(&item.key, "y", num(y + item.off.1 * (1.0 - ky))));
			}
			for kid in &item.kids {
				edits.push(Edit::set(&kid.key, "x", num(kid.x * kx)));
				edits.push(Edit::set(&kid.key, "y", num(kid.y * ky)));
				if kid.sized {
					edits.push(Edit::set(&kid.key, "width", num(kid.w * kx)));
					edits.push(Edit::set(&kid.key, "height", num(kid.h * ky)));
				}
			}
			return;
		}
		if !item.flow {
			edits.push(Edit::set(&item.key, "x", num(x)));
			edits.push(Edit::set(&item.key, "y", num(y)));
		}
		let sideways = handle.east() || handle.west();
		let upways = handle.north() || handle.south();
		if item.kind == "text" {
			// a text made narrower wraps; made shorter or taller it becomes a box
			edits.push(Edit::set(&item.key, "textGrowth", json!(if upways { "fixed-width-height" } else { "fixed-width" })));
			edits.push(Edit::set(&item.key, "width", num(w)));
			if upways {
				edits.push(Edit::set(&item.key, "height", num(h)));
			}
			return;
		}
		if sideways || (w - item.w).abs() > 1e-6 {
			edits.push(Edit::set(&item.key, "width", num(w)));
		}
		if upways || (h - item.h).abs() > 1e-6 {
			edits.push(Edit::set(&item.key, "height", num(h)));
		}
	}

	// ── turning ──────────────────────────────────────────────────────────────

	fn begin_rotate(&mut self, from: (f64, f64)) {
		let keys: Vec<String> = self.selected_tops().into_iter().filter(|k| self.movable(k)).collect();
		let mut items = Vec::new();
		for key in &keys {
			let Some(item) = self.item(key) else { continue };
			let (_, into_parent) = self.parent_spaces(key);
			let rotation = self.scene.vars.num(item.props(&self.doc).get("rotation"), &item.theme, 0.0);
			items.push(RotateItem { key: key.clone(), x: item.pos.0, y: item.pos.1, rotation, into_parent, flow: item.flow });
		}
		let centre = if keys.len() == 1 { self.item(&keys[0]).map(|i| i.centre()) } else { self.selection_bounds().map(|b| (b.cx(), b.cy())) };
		let Some(centre) = centre else { return };
		self.history.open();
		self.gesture = Gesture::Rotate { centre, start: (from.1 - centre.1).atan2(from.0 - centre.0), items };
	}

	fn drag_rotate(&mut self, centre: (f64, f64), start: f64, items: &[RotateItem], stage: (f64, f64), mods: Mods) {
		let now = (stage.1 - centre.1).atan2(stage.0 - centre.0);
		// pen's degrees run counter-clockwise; the screen's angle runs clockwise
		let mut by = -(now - start).to_degrees();
		if mods.shift {
			let first = items.first().map_or(0.0, |i| i.rotation);
			by = ((first + by) / 15.0).round() * 15.0 - first;
		} else if items.len() == 1 {
			by = (items[0].rotation + by).round() - items[0].rotation;
		}
		let mut edits = Vec::new();
		for item in items {
			edits.push(Edit::set(&item.key, "rotation", num(normal_angle(item.rotation + by))));
			if item.flow {
				continue;
			}
			let (px, py) = item.into_parent.apply(centre.0, centre.1);
			let t = (-by).to_radians();
			let (dx, dy) = (item.x - px, item.y - py);
			edits.push(Edit::set(&item.key, "x", num(px + dx * t.cos() - dy * t.sin())));
			edits.push(Edit::set(&item.key, "y", num(py + dx * t.sin() + dy * t.cos())));
		}
		self.apply(edits);
		self.versions.overlay += 1;
	}

	/// What the page reads to draw a gesture's own marks: the marquee's box.
	pub(crate) fn marquee(&self) -> Option<Rect> {
		match &self.gesture {
			Gesture::Marquee { start, now, .. } => Some(Rect::between(*start, *now)),
			_ => None,
		}
	}

	/// The gesture's name, for the page's cursor and for tests.
	pub fn gesture_name(&self) -> &'static str {
		match &self.gesture {
			Gesture::None => "none",
			Gesture::Press { .. } => "press",
			Gesture::Move(_) => "move",
			Gesture::Marquee { .. } => "marquee",
			Gesture::Resize(_) => "resize",
			Gesture::Rotate { .. } => "rotate",
			Gesture::Pan { .. } => "pan",
			Gesture::Draw(_) => "draw",
			Gesture::PenHandle => "pen",
			Gesture::Points(_) => "points",
		}
	}

	/// A whole drag in one call, for tests and for agents: press, move in steps, release.
	pub fn drag(&mut self, from: (f64, f64), to: (f64, f64), mods: Mods) {
		self.pointer_down(from.0, from.1, mods, 0, 1);
		for step in 1..=4 {
			let t = step as f64 / 4.0;
			self.pointer_move(from.0 + (to.0 - from.0) * t, from.1 + (to.1 - from.1) * t, mods);
		}
		self.pointer_up(to.0, to.1, mods);
	}
}
