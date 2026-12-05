//! The engine: one document, its scene, the person's view of it and their selection, and the
//! changes on their way to the Core.
//!
//! Everything the person does becomes edits ([`Engine::apply`]), which change the document here at
//! once and leave as JSON Patch operations ([`Engine::take_change`], one change in flight at a
//! time). Everything anyone else does arrives as operations ([`Engine::apply_remote`]) and is
//! applied in place, read past whatever of ours has not been taken yet, so the selection and a
//! gesture in progress carry on.

use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;

use crate::display::{Painter, Strings};
use crate::doc::{DocError, Document, NodeId};
use crate::edit::{Edit, History};
use crate::geom::Rect;
use crate::gesture::Gesture;
use crate::patch::{coalesce, cross, fold, independent, structural};
use crate::scene::{Item, Root, Scene};
use crate::text::{Cached, Estimate, Measure};

/// The person's view: a point of the stage is on screen at `stage * zoom + (x, y)`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Camera {
	pub x: f64,
	pub y: f64,
	pub zoom: f64,
}

pub const MIN_ZOOM: f64 = 0.02;
pub const MAX_ZOOM: f64 = 64.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
	Select,
	Hand,
	Frame,
	Rectangle,
	Ellipse,
	Polygon,
	Line,
	Arrow,
	Pen,
	Text,
	Note,
}

impl Tool {
	pub fn named(name: &str) -> Option<Tool> {
		Some(match name {
			"select" => Tool::Select,
			"hand" => Tool::Hand,
			"frame" => Tool::Frame,
			"rectangle" => Tool::Rectangle,
			"ellipse" => Tool::Ellipse,
			"polygon" => Tool::Polygon,
			"line" => Tool::Line,
			"arrow" => Tool::Arrow,
			"pen" => Tool::Pen,
			"text" => Tool::Text,
			"note" => Tool::Note,
			_ => return None,
		})
	}
	pub fn name(&self) -> &'static str {
		match self {
			Tool::Select => "select",
			Tool::Hand => "hand",
			Tool::Frame => "frame",
			Tool::Rectangle => "rectangle",
			Tool::Ellipse => "ellipse",
			Tool::Polygon => "polygon",
			Tool::Line => "line",
			Tool::Arrow => "arrow",
			Tool::Pen => "pen",
			Tool::Text => "text",
			Tool::Note => "note",
		}
	}
}

/// What a drag has lifted off the page: items of one tree, carried by an offset on the stage.
#[derive(Clone, Debug, PartialEq)]
pub struct Lift {
	pub keys: Vec<String>,
	pub dx: f64,
	pub dy: f64,
}

/// A line the snapping drew, on the stage.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Guide {
	pub a: (f64, f64),
	pub b: (f64, f64),
}

/// One edit on its way to the Core, with the operations it made.
struct Unit {
	ops: Vec<Value>,
	edit: Edit,
	/// For an item moved by taking it out and putting it in again: the same as one `move`. What
	/// someone else changes inside the item meanwhile is read past this, so that it follows the
	/// item to its new place instead of being lost with the old one.
	moved: Option<Value>,
}

impl Unit {
	/// After someone else's typing passed this edit: a splice's place in the edit follows its
	/// operation's, so that the edit made again by id lands where the operation would have.
	fn follow(&mut self) {
		if let Edit::Text { at, del, .. } = &mut self.edit {
			if let Some(op) = self.ops.iter().find(|op| op["op"] == "text") {
				*at = op["at"].as_u64().unwrap_or(*at as u64) as usize;
				*del = op["del"].as_u64().unwrap_or(*del as u64) as usize;
			}
		}
	}
}

/// Whether two JSON values say the same: a number is the same whether it was written 1 or 1.0,
/// as it may be after a trip through another program.
pub fn same_json(a: &Value, b: &Value) -> bool {
	match (a, b) {
		(Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
		(Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same_json(p, q)),
		(Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, p)| y.get(k).is_some_and(|q| same_json(p, q))),
		_ => a == b,
	}
}

/// Counters that tell the page what to draw again.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Versions {
	/// The picture of the document.
	pub display: u64,
	/// The selection, the scope, the tool: what the panels show.
	pub selection: u64,
	/// What is drawn over the picture: outlines, handles, guides.
	pub overlay: u64,
	/// The document itself: layers and inspector.
	pub doc: u64,
}

pub struct Engine {
	pub doc: Document,
	pub scene: Scene,
	pub history: History,
	pub strings: Strings,
	measure: Box<dyn Measure>,
	widths: RefCell<HashMap<String, HashMap<String, f64>>>,

	// ── what is on its way to the Core ──
	/// Whether a reorder leaves as one `move`, or as a removal and an insert.
	pub moves: bool,
	/// The change in flight: each edit with the operations it made. The edits, said by id, are
	/// what is made again on the Core's state when the Core refuses the change.
	flight: Option<Vec<Unit>>,
	/// The change in flight as it was sent, read past whatever arrived since: what the Core should
	/// answer that it applied. Where its answer differs, what is shown is built again from its state.
	sent: Vec<Value>,
	/// What has not left yet, in order.
	outbox: Vec<Unit>,
	/// How many changes in a row the Core has refused.
	refusals: u32,
	/// The document as the Core holds it: its state as last heard, kept up by every change it sends.
	/// What is shown is this plus our edits that are still on their way.
	shadow: Document,
	/// What is shown was built again from the Core's state while a change was in flight: it is built
	/// once more when the Core's answer to that change is in.
	rebuilt_in_flight: bool,
	/// The Core's changes could not be followed (one did not apply here): its whole state is needed.
	pub lost: bool,
	/// How often a comparison with the Core's state found this document different.
	pub repairs: u32,

	// ── the view ──
	pub camera: Camera,
	pub viewport: (f64, f64),

	// ── the editor ──
	pub selection: Vec<String>,
	/// The container the person has gone into (by double click, or by selecting something in it):
	/// its children are picked directly.
	pub scope: Option<String>,
	pub hover: Option<String>,
	/// Option is held: the overlay measures from the selection to what is under the pointer.
	pub alt: bool,
	/// Comments show as pins (the person can hide them).
	pub comments: bool,
	pub tool: Tool,
	pub(crate) gesture: Gesture,
	pub(crate) guides: Vec<Guide>,
	/// The frame a drag would drop into, and the line where it would land in a laid-out one.
	pub(crate) target: Option<String>,
	pub(crate) slot: Option<[(f64, f64); 2]>,
	pub(crate) lift: Option<Lift>,
	/// The text the person is typing in.
	pub editing: Option<String>,
	pub(crate) pen: Option<crate::tools::PenDraft>,
	/// A path whose points are being edited (points.rs).
	pub points: Option<crate::points::PointEdit>,
	pub(crate) last_pointer: (f64, f64),

	chunks: HashMap<NodeId, (u64, Vec<f32>)>,
	pub versions: Versions,
	seed: u64,
}

impl Default for Engine {
	fn default() -> Engine {
		Engine::new()
	}
}

impl Engine {
	pub fn new() -> Engine {
		Engine {
			doc: Document::new(),
			scene: Scene::default(),
			history: History::default(),
			strings: Strings::default(),
			measure: Box::new(Estimate),
			widths: RefCell::new(HashMap::new()),
			moves: false,
			flight: None,
			sent: Vec::new(),
			outbox: Vec::new(),
			refusals: 0,
			shadow: Document::new(),
			rebuilt_in_flight: false,
			lost: false,
			repairs: 0,
			camera: Camera { x: 0.0, y: 0.0, zoom: 1.0 },
			viewport: (800.0, 600.0),
			selection: Vec::new(),
			scope: None,
			hover: None,
			alt: false,
			comments: true,
			tool: Tool::Select,
			gesture: Gesture::None,
			guides: Vec::new(),
			target: None,
			slot: None,
			lift: None,
			editing: None,
			pen: None,
			points: None,
			last_pointer: (0.0, 0.0),
			chunks: HashMap::new(),
			versions: Versions::default(),
			seed: 0x9E3779B97F4A7C15,
		}
	}

	// ── the document ─────────────────────────────────────────────────────────

	/// Opens a document: the whole state, as the Core gives it.
	pub fn load(&mut self, state: Value) -> Result<(), DocError> {
		self.doc = Document::from_json(state)?;
		self.shadow = self.doc.clone();
		self.rebuilt_in_flight = false;
		self.lost = false;
		self.history.clear();
		self.flight = None;
		self.outbox.clear();
		self.selection.clear();
		self.scope = None;
		self.hover = None;
		self.editing = None;
		self.gesture = Gesture::None;
		self.lift = None;
		self.pen = None;
		self.chunks.clear();
		self.refresh();
		self.touch_all();
		Ok(())
	}

	pub fn state(&self) -> Value {
		self.doc.to_json()
	}

	pub fn set_measure(&mut self, measure: Box<dyn Measure>) {
		self.measure = measure;
		self.widths.borrow_mut().clear();
		self.doc.dirty.all = true;
		self.refresh();
	}

	/// Fonts arrived, or the look changed: every width is asked again.
	pub fn remeasure(&mut self) {
		self.widths.borrow_mut().clear();
		self.doc.dirty.all = true;
		self.refresh();
	}

	pub fn set_dark(&mut self, dark: bool) {
		self.scene.set_dark(dark, &mut self.doc);
		self.refresh();
	}

	pub fn seed(&mut self, seed: u64) {
		self.seed ^= seed | 1;
	}

	/// A new id as pen makes them: five letters and digits, never starting with a digit, not yet in the document.
	pub fn new_id(&mut self) -> String {
		const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
		loop {
			let mut id = String::with_capacity(5);
			for i in 0..5 {
				self.seed ^= self.seed << 13;
				self.seed ^= self.seed >> 7;
				self.seed ^= self.seed << 17;
				let range = if i == 0 { 52 } else { ALPHABET.len() as u64 };
				id.push(ALPHABET[(self.seed % range) as usize] as char);
			}
			if !self.doc.has(&id) {
				return id;
			}
		}
	}

	/// Brings the scene up to the document, and drops from the selection what is no longer there.
	pub(crate) fn refresh(&mut self) {
		let cached = Cached { inner: self.measure.as_ref(), cache: &self.widths };
		if !self.scene.update(&mut self.doc, &cached) {
			return;
		}
		self.versions.display += 1;
		self.versions.doc += 1;
		self.versions.overlay += 1;
		let before = self.selection.len();
		let (doc, scene) = (&self.doc, &self.scene);
		self.selection.retain(|key| scene.item(doc, key).is_some() || doc.has(key));
		if self.selection.len() != before {
			self.versions.selection += 1;
		}
		if self.scope.as_ref().is_some_and(|key| scene.item(doc, key).is_none()) {
			self.scope = None;
		}
		if self.hover.as_ref().is_some_and(|key| scene.item(doc, key).is_none()) {
			self.hover = None;
		}
		if self.editing.as_ref().is_some_and(|key| scene.item(doc, key).is_none()) {
			self.editing = None;
			self.versions.selection += 1;
		}
	}

	pub(crate) fn touch_all(&mut self) {
		self.versions.display += 1;
		self.versions.selection += 1;
		self.versions.overlay += 1;
		self.versions.doc += 1;
	}

	// ── edits ────────────────────────────────────────────────────────────────

	/// Makes one edit: the document changes here at once and the operations wait to leave.
	/// Answers what undoes it.
	fn run(&mut self, edit: &Edit) -> Result<Vec<Edit>, DocError> {
		let mut ops = Vec::new();
		let undo = self.doc.edit(edit, self.moves, &mut ops)?;
		if !ops.is_empty() {
			let moved = match edit {
				Edit::Move { .. } => {
					let from = ops.iter().find(|op| op["op"] == "remove").map(|op| op["path"].clone());
					let to = ops.iter().rev().find(|op| op["op"] == "add").map(|op| op["path"].clone());
					from.zip(to).map(|(from, to)| serde_json::json!({ "op": "move", "from": from, "path": to }))
				}
				_ => None,
			};
			self.outbox.push(Unit { ops, edit: edit.clone(), moved });
		}
		Ok(undo)
	}

	/// Makes edits, and what undoes them joins the person's history. An edit that no longer
	/// applies is skipped. Answers how many were made.
	pub fn apply(&mut self, edits: Vec<Edit>) -> usize {
		let mut made = 0;
		for edit in &edits {
			if let Ok(undo) = self.run(edit) {
				made += 1;
				self.history.record(undo);
			}
		}
		self.refresh();
		made
	}

	/// The same, as one step of undo whatever is open.
	pub fn apply_step(&mut self, edits: Vec<Edit>) -> usize {
		let was_open = self.history.is_open();
		self.history.open();
		let made = self.apply(edits);
		if !was_open {
			self.history.close();
		}
		made
	}

	fn step(&mut self, again: bool) -> bool {
		let mut history = std::mem::take(&mut self.history);
		let done = history.step(again, &mut |edit| self.run(edit));
		self.history = history;
		self.refresh();
		self.versions.selection += 1;
		done
	}

	pub fn undo(&mut self) -> bool {
		self.step(false)
	}

	pub fn redo(&mut self) -> bool {
		self.step(true)
	}

	// ── to and from the Core ─────────────────────────────────────────────────

	/// The next change to send, if none is in flight: the edits made since the last one, as far as
	/// they may travel together.
	///
	/// The Core merges each operation of a change by itself, as if all of them were written on the
	/// state the change started from. That is exact only when no operation of the change shifts an
	/// index a later one names. So a change ends before the first edit that leans on a list change
	/// earlier in it, except that changes to an item just inserted are folded into the insert.
	pub fn take_change(&mut self) -> Option<Vec<Value>> {
		if self.flight.is_some() || self.outbox.is_empty() {
			return None;
		}
		let mut ops: Vec<Value> = Vec::new();
		let mut taken = 0;
		for unit in &self.outbox {
			// An item moved by taking it out and putting it in again carries a test of the whole
			// item, which fails whenever someone else is changing it: it travels alone, so that it
			// does not hold other edits back with it when the Core refuses it.
			if unit.moved.is_some() {
				if taken == 0 {
					ops.extend(unit.ops.iter().cloned());
					taken = 1;
				}
				break;
			}
			let free = unit.ops.iter().all(|op| ops.iter().all(|earlier| independent(op, earlier)));
			if free {
				ops.extend(unit.ops.iter().cloned());
				taken += 1;
				continue;
			}
			// what changes the item the last list change put in becomes part of that item
			let Some(last) = ops.iter().rposition(structural) else { break };
			let mut folded = ops[last].clone();
			let rest_free = unit.ops.iter().all(|op| ops[last + 1..].iter().all(|earlier| independent(op, earlier)) && ops[..last].iter().all(|earlier| independent(op, earlier)));
			if rest_free && unit.ops.iter().all(|op| fold(&mut folded, op)) {
				ops[last] = folded;
				taken += 1;
			} else {
				break;
			}
		}
		self.flight = Some(self.outbox.drain(..taken).collect());
		self.sent = coalesce(ops);
		Some(self.sent.clone())
	}

	/// The Core took the change in flight, as these operations (ours, as it merged them): the next
	/// may leave.
	pub fn ack(&mut self, ops: &[Value]) {
		let twins = self.shadow.twins;
		if self.shadow.apply_ops(ops).is_err() {
			self.lost = true;
		}
		let doubled = self.shadow.twins > twins;
		self.flight = None;
		self.refusals = 0;
		// the Core merged our change differently than it was read here (a reorder among other
		// changes to the same list, say): its version is the one that stands
		let differs = !same_json(&Value::Array(std::mem::take(&mut self.sent)), &Value::Array(ops.to_vec()));
		if std::mem::take(&mut self.rebuilt_in_flight) || differs || doubled {
			self.rebuild();
		}
		if doubled {
			// What we put in, someone else put in at the same moment (both took back the removal
			// of one item): the Core holds it twice. Ours, the later one, is taken out again.
			let extra: Vec<Edit> = self.doc.twin_keys().into_iter().map(|id| Edit::Remove { id }).collect();
			for edit in &extra {
				let _ = self.run(edit);
			}
			self.refresh();
		}
	}

	/// The edits on their way, in order, for tests and for looking into a session: "flight" or
	/// "waiting", then the edit.
	pub fn pending_edits(&self) -> Vec<String> {
		let flight = self.flight.iter().flatten().map(|u| format!("flight {:?}", u.edit));
		flight.chain(self.outbox.iter().map(|u| format!("waiting {:?}", u.edit))).collect()
	}

	pub fn pending(&self) -> bool {
		self.flight.is_some() || !self.outbox.is_empty()
	}

	/// Someone else's change, as the Core applied it.
	///
	/// Most changes simply pass ours: theirs is read past our changes the Core has not taken yet,
	/// those are read past it, and it is applied here in place. When theirs takes an item out from
	/// under one of ours (they moved or removed what we were changing), what is shown is built
	/// again instead: the Core's state, with our edits made again on it by id.
	pub fn apply_remote(&mut self, ops: &[Value]) {
		let twins = self.shadow.twins;
		if self.shadow.apply_ops(ops).is_err() {
			self.lost = true;
		}
		let _ = cross(ops, &mut self.sent);
		let mut theirs = ops.to_vec();
		// an item of theirs with the id of one of ours: ours, made again on the Core's state, gives way
		let mut lost = self.shadow.twins > twins;
		let doc_twins = self.doc.twins;
		for unit in self.flight.iter_mut().flatten().chain(self.outbox.iter_mut()) {
			let (next, gone) = cross(&theirs, &mut unit.ops);
			lost |= gone;
			match &mut unit.moved {
				// an item we are moving, as a copy made before their change: what they change inside
				// it goes with it, and the copy we were going to put in is stale
				Some(moved) => {
					let from = format!("{}/", moved["from"].as_str().unwrap_or_default());
					lost |= theirs.iter().any(|t| t["path"].as_str().is_some_and(|p| p.starts_with(&from)));
					let mut as_move = vec![moved.clone()];
					theirs = cross(&theirs, &mut as_move).0;
					match as_move.pop() {
						Some(op) => *moved = op,
						None => lost = true,
					}
				}
				None => theirs = next,
			}
			unit.follow();
		}
		if !lost {
			lost = theirs.iter().any(|op| self.doc.apply_op(op).is_err()) || self.doc.twins > doc_twins;
		}
		if lost {
			self.rebuild();
		} else {
			self.refresh();
		}
	}

	/// What is shown, built again: the Core's state, with what is in flight and what is waiting
	/// made again on it by id.
	fn rebuild(&mut self) {
		let flight = self.flight.take();
		let waiting = std::mem::take(&mut self.outbox);
		self.doc = self.shadow.clone();
		self.doc.dirty.all = true;
		self.doc.generation += 1;
		self.chunks.clear();
		if let Some(flight) = flight {
			// the Core has its own copy of what is in flight; here it is made again so it stays on screen
			for unit in &flight {
				if self.run(&unit.edit).is_err() {
					// it makes no operation here any more, and is still the Core's to answer
					self.outbox.push(Unit { ops: Vec::new(), edit: unit.edit.clone(), moved: None });
				}
			}
			self.flight = Some(std::mem::take(&mut self.outbox));
			self.rebuilt_in_flight = true;
		}
		for unit in &waiting {
			let _ = self.run(&unit.edit);
		}
		self.refresh();
		self.touch_all();
	}

	/// With nothing on its way, what is shown should be what the Core holds. Where it is not, the
	/// Core's is taken; the selection and the history stay. Answers whether it differed.
	pub fn settle(&mut self) -> bool {
		if self.pending() || self.gesture.is_active() || self.lost {
			return false;
		}
		if same_json(&self.doc.to_json(), &self.shadow.to_json()) {
			return false;
		}
		self.rebuild();
		self.repairs += 1;
		true
	}

	/// Compares what the Core holds, as this engine has followed it, with the Core's state given
	/// whole, when nothing of ours is on its way; takes the given state where they differ.
	pub fn reconcile(&mut self, state: Value) -> bool {
		if self.pending() || self.gesture.is_active() {
			return false;
		}
		if !self.lost && same_json(&self.doc.to_json(), &state) {
			return false;
		}
		self.replace(state);
		self.repairs += 1;
		true
	}

	/// The Core refused the change in flight, and this is its state. With `again` (the Core said
	/// the change was written on a state that has moved on), what was on its way is made again on
	/// the new state, edit by edit and by id, so a change refused because the list had shifted
	/// under it still lands; a change the Core would never take is let go, and so is one refused
	/// twenty times in a row.
	pub fn refused(&mut self, state: Value, again: bool) {
		let Ok(shadow) = Document::from_json(state) else { return };
		self.shadow = shadow;
		self.lost = false;
		self.rebuilt_in_flight = false;
		self.refusals += 1;
		// what was in flight waits again, before what was already waiting
		let flight = self.flight.take().filter(|_| again && self.refusals <= 20).unwrap_or_default();
		self.outbox.splice(0..0, flight);
		self.rebuild();
	}

	fn replace(&mut self, state: Value) {
		if let Ok(doc) = Document::from_json(state) {
			self.shadow = doc;
			self.lost = false;
			self.rebuild();
		}
	}

	// ── the view ─────────────────────────────────────────────────────────────

	pub fn set_viewport(&mut self, w: f64, h: f64) {
		self.viewport = (w.max(1.0), h.max(1.0));
		self.versions.overlay += 1;
	}

	pub fn to_stage(&self, sx: f64, sy: f64) -> (f64, f64) {
		((sx - self.camera.x) / self.camera.zoom, (sy - self.camera.y) / self.camera.zoom)
	}

	pub fn to_screen(&self, x: f64, y: f64) -> (f64, f64) {
		(x * self.camera.zoom + self.camera.x, y * self.camera.zoom + self.camera.y)
	}

	/// How many stage units a screen pixel is.
	pub fn px(&self) -> f64 {
		1.0 / self.camera.zoom
	}

	pub fn pan_by(&mut self, dx: f64, dy: f64) {
		self.camera.x += dx;
		self.camera.y += dy;
		self.versions.overlay += 1;
	}

	/// Zooms by `factor`, keeping the stage point under a screen point where it is.
	pub fn zoom_at(&mut self, sx: f64, sy: f64, factor: f64) {
		let zoom = (self.camera.zoom * factor).clamp(MIN_ZOOM, MAX_ZOOM);
		let (x, y) = self.to_stage(sx, sy);
		self.camera = Camera { x: sx - x * zoom, y: sy - y * zoom, zoom };
		self.versions.overlay += 1;
	}

	pub fn zoom_to(&mut self, zoom: f64) {
		let (w, h) = self.viewport;
		self.zoom_at(w / 2.0, h / 2.0, zoom / self.camera.zoom);
	}

	/// Shows a box of the stage whole, with a margin, never closer than `most`.
	pub fn show(&mut self, area: Rect, margin: f64, most: f64) {
		let (w, h) = self.viewport;
		let zoom = ((w - margin * 2.0).max(40.0) / area.w.max(1.0)).min((h - margin * 2.0).max(40.0) / area.h.max(1.0)).clamp(MIN_ZOOM, most);
		self.camera = Camera { x: w / 2.0 - area.cx() * zoom, y: h / 2.0 - area.cy() * zoom, zoom };
		self.versions.overlay += 1;
	}

	/// Shows everything, or the selection when there is one and `selection` is asked.
	pub fn fit(&mut self, selection: bool) {
		let area = if selection { self.selection_bounds() } else { None }.or_else(|| self.scene.extent(&self.doc));
		match area {
			Some(area) => self.show(area, 64.0, 2.0),
			None => {
				self.camera = Camera { x: self.viewport.0 / 2.0, y: self.viewport.1 / 2.0, zoom: 1.0 };
				self.versions.overlay += 1;
			}
		}
	}

	/// The part of the stage in view.
	pub fn view(&self) -> Rect {
		let (x, y) = self.to_stage(0.0, 0.0);
		Rect::new(x, y, self.viewport.0 / self.camera.zoom, self.viewport.1 / self.camera.zoom)
	}

	// ── finding things in the scene ──────────────────────────────────────────

	pub fn item(&self, key: &str) -> Option<&Item> {
		self.scene.item(&self.doc, key)
	}

	pub fn locate(&self, key: &str) -> Option<(&Root, u32)> {
		self.scene.locate(&self.doc, key)
	}

	/// The key of an item's parent in the scene; `None` at the top level.
	pub fn parent_key(&self, key: &str) -> Option<String> {
		let (root, i) = self.locate(key)?;
		root.items[i as usize].parent.map(|p| root.items[p as usize].key.clone())
	}

	/// Whether an item is a copy inside an instance (and so cannot be moved or removed by itself).
	pub fn in_instance(&self, key: &str) -> bool {
		key.contains('/')
	}

	/// The selection without anything that lies inside another selected item, in drawing order.
	pub fn selected_tops(&self) -> Vec<String> {
		let mut out: Vec<(Vec<usize>, String)> = Vec::new();
		for key in &self.selection {
			let Some(handle) = self.doc.find(key) else { continue };
			let inside = self.selection.iter().any(|other| other != key && self.doc.find(other).is_some_and(|o| self.doc.is_inside(handle, o)));
			if !inside {
				let path: Vec<usize> = self.doc.path_of(handle).split("/children/").skip(1).filter_map(|s| s.parse().ok()).collect();
				out.push((path, key.clone()));
			}
		}
		out.sort();
		out.into_iter().map(|(_, key)| key).collect()
	}

	pub fn selection_bounds(&self) -> Option<Rect> {
		let mut out: Option<Rect> = None;
		for key in &self.selection {
			if let Some(item) = self.item(key) {
				out = Some(out.map_or(item.bounds, |b| b.union(&item.bounds)));
			}
		}
		out
	}

	pub fn select(&mut self, keys: Vec<String>) {
		let keys: Vec<String> = keys.into_iter().filter(|k| self.item(k).is_some() || self.doc.has(k)).collect();
		if keys != self.selection {
			self.selection = keys;
			self.versions.selection += 1;
			self.versions.overlay += 1;
		}
		self.follow_scope();
	}

	/// The container clicks pick from is the one the selection is in: with a child of a frame
	/// selected, its siblings are one click away.
	pub(crate) fn follow_scope(&mut self) {
		if let Some(first) = self.selection.first() {
			self.scope = self.parent_key(first);
		}
	}

	// ── the picture ──────────────────────────────────────────────────────────

	/// The display list of the whole document, back to front; what a drag has lifted comes last,
	/// clear of the frames it was in.
	pub fn display(&mut self) -> Vec<f32> {
		let mut out = Vec::new();
		let lift_root = self.lift.as_ref().and_then(|l| l.keys.first()).and_then(|k| self.doc.find(crate::edit::split_key(k).0)).map(|h| self.doc.root_of(h));
		let mute_root = self.editing.as_ref().and_then(|k| self.doc.find(crate::edit::split_key(k).0)).map(|h| self.doc.root_of(h));
		let mut lifted = Vec::new();
		for &handle in &self.doc.top {
			let Some(root) = self.scene.roots.get(&handle) else { continue };
			let special = lift_root == Some(handle) || mute_root == Some(handle);
			if !special {
				if let Some((built, chunk)) = self.chunks.get(&handle) {
					if *built == root.built {
						out.extend_from_slice(chunk);
						continue;
					}
				}
			}
			let skip: Vec<u32> = match (&self.lift, lift_root == Some(handle)) {
				(Some(lift), true) => lift.keys.iter().filter_map(|k| root.index.get(k).copied()).collect(),
				_ => Vec::new(),
			};
			let mute = if mute_root == Some(handle) { self.editing.as_ref().and_then(|k| root.index.get(k).copied()) } else { None };
			let chunk = Painter { doc: &self.doc, vars: &self.scene.vars, dark: self.scene.dark, strings: &mut self.strings, skip: &skip, mute, offset: (0.0, 0.0), comments: self.comments }.root(root);
			out.extend_from_slice(&chunk);
			if special {
				self.chunks.remove(&handle);
				if let Some(lift) = &self.lift {
					for &i in &skip {
						let mut p = Painter { doc: &self.doc, vars: &self.scene.vars, dark: self.scene.dark, strings: &mut self.strings, skip: &[], mute: None, offset: (lift.dx, lift.dy), comments: self.comments };
						lifted.extend(p.subtree(root, i));
					}
				}
			} else {
				self.chunks.insert(handle, (root.built, chunk));
			}
		}
		if self.chunks.len() > self.doc.top.len() + 64 {
			let alive: std::collections::HashSet<NodeId> = self.doc.top.iter().copied().collect();
			self.chunks.retain(|h, _| alive.contains(h));
		}
		out.extend(lifted);
		out
	}

	/// The display list of some items alone (for a picture of them), and the box it covers.
	pub fn display_of(&mut self, keys: &[String]) -> (Vec<f32>, Rect) {
		let mut out = Vec::new();
		let mut area: Option<Rect> = None;
		let keys: Vec<String> = if keys.is_empty() { self.doc.top.iter().filter_map(|&h| self.doc.node(h).map(|n| n.id.clone())).collect() } else { keys.to_vec() };
		for key in &keys {
			let Some((root, i)) = self.scene.locate(&self.doc, key) else { continue };
			let from = out.len();
			let mut p = Painter { doc: &self.doc, vars: &self.scene.vars, dark: self.scene.dark, strings: &mut self.strings, skip: &[], mute: None, offset: (0.0, 0.0), comments: self.comments };
			out.extend(p.subtree(root, i));
			if out.len() >= from + 6 {
				// a frame is pictured as its own box, anything else with its shadows and strokes
				let item = &root.items[i as usize];
				let b = if item.kind(&self.doc) == "frame" { item.bounds } else { Rect::new(out[from + 1] as f64, out[from + 2] as f64, (out[from + 3] - out[from + 1]) as f64, (out[from + 4] - out[from + 2]) as f64) };
				area = Some(area.map_or(b, |a| a.union(&b)));
			}
		}
		(out, area.unwrap_or_default())
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	fn engine(file: Value) -> Engine {
		let mut e = Engine::new();
		e.load(file).unwrap();
		e
	}

	fn two() -> Value {
		json!({"children":[{"type":"rectangle","id":"a","x":0,"y":0,"width":10,"height":10},{"type":"rectangle","id":"b","x":100,"y":0,"width":10,"height":10}]})
	}

	#[test]
	fn an_edit_changes_the_document_and_waits_to_leave() {
		let mut e = engine(two());
		assert_eq!(e.apply(vec![Edit::set("a", "x", json!(5)), Edit::set("a", "x", json!(7)), Edit::set("nobody", "x", json!(1))]), 2);
		assert_eq!(e.item("a").unwrap().bounds.x, 7.0);
		let change = e.take_change().unwrap();
		assert_eq!(change, vec![json!({"op":"test","path":"/children/0/id","value":"a"}), json!({"op":"replace","path":"/children/0/x","value":7})], "which item is meant, said once; two sets of one field leave as one");
		assert!(e.take_change().is_none(), "one change in flight at a time");
		e.apply(vec![Edit::set("a", "y", json!(3))]);
		assert!(e.take_change().is_none());
		e.ack(&change);
		assert_eq!(e.take_change().unwrap().len(), 2);
	}

	#[test]
	fn undo_is_a_change_like_any_other() {
		let mut e = engine(two());
		e.apply_step(vec![Edit::set("a", "x", json!(5)), Edit::set("a", "y", json!(6))]);
		let sent = e.take_change().unwrap();
		e.ack(&sent);
		assert!(e.undo());
		assert_eq!(e.take_change().unwrap()[1..], [json!({"op":"replace","path":"/children/0/y","value":0}), json!({"op":"replace","path":"/children/0/x","value":0})]);
		assert!(e.redo());
		assert_eq!(e.item("a").unwrap().bounds.x, 5.0);
		assert!(!e.redo());
	}

	#[test]
	fn someone_else_s_change_lands_past_ours() {
		let mut e = engine(two());
		e.select(vec!["b".into()]);
		// ours, not yet taken by the Core: `a` is removed
		e.apply(vec![Edit::Remove { id: "a".into() }]);
		e.take_change();
		// theirs, written before they saw that: `b` (index 1 to them) moves, and a new item goes in front
		e.apply_remote(&[json!({"op":"replace","path":"/children/1/x","value":300}), json!({"op":"add","path":"/children/0","value":{"type":"text","id":"t","content":"hi"}})]);
		assert_eq!(e.item("b").unwrap().bounds.x, 300.0);
		assert_eq!(e.state()["children"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect::<Vec<_>>(), vec!["t", "b"]);
		assert_eq!(e.selection, vec!["b"], "the selection carries on");
	}

	#[test]
	fn the_core_s_state_mends_a_difference() {
		let mut e = engine(two());
		e.select(vec!["b".into()]);
		assert!(!e.reconcile(two()));
		let mut other = two();
		other["children"][1]["x"] = json!(50);
		assert!(e.reconcile(other.clone()));
		assert_eq!(e.repairs, 1);
		assert_eq!(e.state(), other);
		assert_eq!(e.selection, vec!["b"]);
		// with a change of ours on its way, the comparison waits
		e.apply(vec![Edit::set("a", "x", json!(1))]);
		assert!(!e.reconcile(two()));
	}

	#[test]
	fn the_view_keeps_the_point_under_the_pointer() {
		let mut e = engine(two());
		e.set_viewport(1000.0, 500.0);
		e.pan_by(100.0, 50.0);
		let before = e.to_stage(400.0, 300.0);
		e.zoom_at(400.0, 300.0, 2.0);
		let after = e.to_stage(400.0, 300.0);
		assert!((before.0 - after.0).abs() < 1e-9 && (before.1 - after.1).abs() < 1e-9);
		assert_eq!(e.camera.zoom, 2.0);
		e.fit(false);
		// the two boxes span 110 by 10: shown whole in the middle, no closer than 2
		assert_eq!(e.camera.zoom, 2.0);
		let (sx, sy) = e.to_screen(55.0, 5.0);
		assert!((sx - 500.0).abs() < 1e-9 && (sy - 250.0).abs() < 1e-9);
	}

	#[test]
	fn the_picture_is_kept_for_what_did_not_change() {
		let mut e = engine(two());
		let first = e.display();
		assert_eq!(e.scene.builds, 2);
		e.apply(vec![Edit::set("b", "x", json!(50))]);
		let second = e.display();
		assert_eq!(e.scene.builds, 3);
		assert_eq!(first.len(), second.len());
		assert_ne!(first, second);
		let ids = (0..50).map(|_| e.new_id()).collect::<std::collections::HashSet<_>>();
		assert_eq!(ids.len(), 50);
		assert!(ids.iter().all(|id| id.len() == 5 && id.chars().next().unwrap().is_ascii_alphabetic()));
	}
}
