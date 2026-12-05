//! The scene: every item of the document where it is drawn, with instances expanded.
//!
//! It is derived data, kept one top-level item at a time ([`Root`]) and built again only for the
//! top-level items a change touched, so dragging one item among thousands lays out one.
//!
//! pen's instance rules, as pen.dev applies them:
//!
//! - a `ref` becomes a copy of the reusable item it names, `reusable` dropped, with every field the
//!   ref sets itself (`x`, `width`, `fill`, …) laid over the copy's root;
//! - `descendants` changes items inside the copy by id path from its root (`"ok-button/label"`): an
//!   override with a `type` replaces the item, one without merges its fields;
//! - an item inside a copy is known as `"<ref id>/<path>"`, which is the key it is edited by;
//! - a ref that names nothing, or itself, is a `missing` placeholder of the ref's own size.
//!
//! pen's layout is a small flexbox:
//!
//! - a `frame` lays its children in a row by default (`layout: "horizontal"`), or a column, or not at
//!   all (`"none"`, where each child sits at its own `x`, `y` from the frame's corner);
//! - `gap`, `padding`, `justifyContent` and `alignItems` mean what they mean in CSS;
//! - a size is a number, `fit_content` (hug the children; a frame's default) or `fill_container`
//!   (the parent's room; only inside a layout), either with a number in brackets: for a hug the
//!   least it is however little it holds, for a fill a fallback;
//! - a child with `layoutPosition: "absolute"` leaves the flow and sits at its `x`, `y`;
//! - a `group` has no size of its own: it is the box around its children;
//! - text sizes itself by `textGrowth`: `auto` is one line, `fixed-width` wraps, `fixed-width-height`
//!   is the box it was given.

use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::OnceLock;

use crate::doc::{Document, NodeId, Props};
use crate::geom::{Mat, Rect, item_matrix, parse_path, path_bounds};
use crate::text::{Laid, Measure, TextStyle, lay};
use crate::values::{Theme, Vars};

pub const DEFAULT_FONT: &str = "Inter";
pub const DEFAULT_FONT_SIZE: f64 = 14.0;
/// A note's padding and default width: pen.dev draws a note as a card with its text inside.
pub const NOTE_PAD: f64 = 16.0;
pub const NOTE_WIDTH: f64 = 240.0;
pub const MISSING: &str = "missing";
pub const TEXTY: [&str; 4] = ["text", "note", "prompt", "context"];

fn empty_props() -> &'static Props {
	static EMPTY: OnceLock<Props> = OnceLock::new();
	EMPTY.get_or_init(Props::new)
}

/// Where an item's fields are: the document's own item, or a copy made for an instance.
#[derive(Clone, Debug)]
pub enum Src {
	Doc(NodeId),
	Own(Rc<Props>),
}

#[derive(Clone, Debug)]
pub struct Item {
	/// The item's id; inside an instance, its path from the instance: `"card-1/label"`.
	pub key: String,
	pub src: Src,
	/// The document item this is: every item outside instances, and an instance's own root.
	pub node: Option<NodeId>,
	pub parent: Option<u32>,
	pub children: Vec<u32>,
	/// The instance this item is a part of: its root's place in the list (itself, for the root).
	pub instance: Option<u32>,
	/// Where the item's own corner is, in its parent's space.
	pub pos: (f64, f64),
	/// The item's box in its own space: at the corner for everything but a group, whose box is
	/// wherever its children are.
	pub frame: Rect,
	/// The item's own space to the stage.
	pub world: Mat,
	/// The upright box round the item on the stage.
	pub bounds: Rect,
	pub visible: bool,
	/// Placed by its parent's layout: its own `x`, `y` are not used.
	pub flow: bool,
	pub theme: Rc<Theme>,
	/// A text's words in lines.
	pub laid: Option<Rc<Laid>>,
}

impl Item {
	pub fn props<'a>(&'a self, doc: &'a Document) -> &'a Props {
		match &self.src {
			Src::Doc(h) => doc.node(*h).map(|n| &n.props).unwrap_or(empty_props()),
			Src::Own(p) => p,
		}
	}
	pub fn kind<'a>(&'a self, doc: &'a Document) -> &'a str {
		self.props(doc).get("type").and_then(Value::as_str).unwrap_or("")
	}
	/// The box's four corners on the stage: top-left, top-right, bottom-right, bottom-left.
	pub fn corners(&self) -> [(f64, f64); 4] {
		let f = &self.frame;
		[self.world.apply(f.x, f.y), self.world.apply(f.right(), f.y), self.world.apply(f.right(), f.bottom()), self.world.apply(f.x, f.bottom())]
	}
	pub fn centre(&self) -> (f64, f64) {
		self.world.apply(self.frame.cx(), self.frame.cy())
	}
}

/// One top-level item and everything under it, in paint order: item 0 is the root.
#[derive(Clone, Debug, Default)]
pub struct Root {
	pub items: Vec<Item>,
	/// Each connection's two ends on the stage (by its place in the tree), each with the way it
	/// leaves its item.
	pub ends: HashMap<u32, [((f64, f64), (f64, f64)); 2]>,
	pub index: HashMap<String, u32>,
	/// Whether an instance was expanded here: such a tree depends on items elsewhere.
	pub has_refs: bool,
	/// The upright box round everything in the tree.
	pub extent: Rect,
	/// Counts each time this tree was built: what the display list keys its cache on.
	pub built: u64,
}

impl Root {
	pub fn get(&self, key: &str) -> Option<&Item> {
		self.index.get(key).map(|&i| &self.items[i as usize])
	}
	/// Whether item `i` is `ancestor` or under it.
	pub fn is_under(&self, mut i: u32, ancestor: u32) -> bool {
		loop {
			if i == ancestor {
				return true;
			}
			match self.items[i as usize].parent {
				Some(p) => i = p,
				None => return false,
			}
		}
	}
	/// The items from `i` to the end of its subtree: they are contiguous in paint order.
	pub fn subtree_end(&self, i: u32) -> u32 {
		let mut end = i + 1;
		while (end as usize) < self.items.len() && self.is_under(end, i) {
			end += 1;
		}
		end
	}
}

// ── instances ────────────────────────────────────────────────────────────────

struct Expand<'a> {
	doc: &'a Document,
}

impl Expand<'_> {
	fn instance(&self, reference: &Value, stack: &[String]) -> Value {
		let id = reference.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
		let mut copy = self.instance_raw(reference, stack);
		prefix(&mut copy, &id);
		copy
	}

	fn instance_raw(&self, reference: &Value, stack: &[String]) -> Value {
		let named = reference.get("ref").and_then(Value::as_str).unwrap_or("").to_owned();
		let found = if named.is_empty() { None } else { self.doc.find(&named).map(|h| self.doc.subtree_json(h)) };
		let Some(target) = found.filter(|_| !stack.contains(&named)) else {
			let mut rest = reference.as_object().cloned().unwrap_or_default();
			rest.shift_remove("ref");
			rest.shift_remove("descendants");
			rest.insert("type".into(), Value::String(MISSING.into()));
			let why = if stack.contains(&named) { format!("{named} refers back to itself") } else { format!("no item \"{named}\" in this file") };
			rest.insert("why".into(), Value::String(why));
			return Value::Object(rest);
		};
		let mut inner = stack.to_vec();
		inner.push(named);
		let mut copy = if target.get("type").and_then(Value::as_str) == Some("ref") {
			self.instance_raw(&target, &inner)
		} else {
			let mut copy = target;
			if let Some(object) = copy.as_object_mut() {
				object.shift_remove("reusable");
			}
			self.expand_children(&mut copy, &inner);
			copy
		};
		if let (Some(object), Some(own)) = (copy.as_object_mut(), reference.as_object()) {
			for (key, value) in own {
				if matches!(key.as_str(), "type" | "id" | "ref" | "descendants" | "reusable" | "children") {
					continue;
				}
				object.insert(key.clone(), value.clone());
			}
			object.insert("id".into(), reference.get("id").cloned().unwrap_or(Value::Null));
		}
		if let Some(Value::Object(overrides)) = reference.get("descendants") {
			apply_overrides(&mut copy, overrides);
		}
		// What the overrides put in may itself hold refs, named in this file.
		self.expand_children(&mut copy, &inner);
		copy
	}

	fn expand_children(&self, node: &mut Value, stack: &[String]) {
		let Some(Value::Array(kids)) = node.get_mut("children") else { return };
		for child in kids.iter_mut() {
			if child.get("type").and_then(Value::as_str) == Some("ref") {
				*child = self.instance(child, stack);
			} else {
				self.expand_children(child, stack);
			}
		}
	}
}

fn apply_overrides(root: &mut Value, overrides: &serde_json::Map<String, Value>) {
	for (path, value) in overrides {
		let Some(fields) = value.as_object() else { continue };
		let Some(target) = find_relative(root, path) else { continue };
		if fields.get("type").is_some_and(Value::is_string) {
			let mut replacement = value.clone();
			replacement["id"] = Value::String(path.clone());
			*target = replacement;
		} else if let Some(object) = target.as_object_mut() {
			for (k, v) in fields {
				object.insert(k.clone(), v.clone());
			}
		}
	}
}

fn find_relative<'v>(node: &'v mut Value, path: &str) -> Option<&'v mut Value> {
	let kids = node.get_mut("children")?.as_array_mut()?;
	let at = kids.iter().position(|c| c.get("id").and_then(Value::as_str) == Some(path));
	match at {
		Some(i) => kids.get_mut(i),
		None => kids.iter_mut().find_map(|c| find_relative(c, path)),
	}
}

/// Give every item inside a copy its id path under the instance: `"card-1/label"`.
fn prefix(root: &mut Value, id: &str) {
	fn walk(node: &mut Value, id: &str) {
		let Some(Value::Array(kids)) = node.get_mut("children") else { return };
		for child in kids {
			let own = child.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
			child["id"] = Value::String(format!("{id}/{own}"));
			walk(child, id);
		}
	}
	walk(root, id);
}

/// The fields of an instance's root and of everything in it, as the copy has them. What the
/// inspector shows for a key inside an instance.
pub fn expanded(doc: &Document, handle: NodeId) -> Value {
	Expand { doc }.instance(&doc.subtree_json(handle), &[])
}

// ── the tree ─────────────────────────────────────────────────────────────────

struct Tree<'a> {
	doc: &'a Document,
	items: Vec<Item>,
	has_refs: bool,
	theme: Rc<Theme>,
}

impl Tree<'_> {
	fn blank(&self, key: String, src: Src, node: Option<NodeId>, parent: Option<u32>, instance: Option<u32>) -> Item {
		Item { key, src, node, parent, children: Vec::new(), instance, pos: (0.0, 0.0), frame: Rect::default(), world: Mat::IDENTITY, bounds: Rect::default(), visible: false, flow: false, theme: self.theme.clone(), laid: None }
	}

	fn add_doc(&mut self, handle: NodeId, parent: Option<u32>) {
		let doc = self.doc;
		let Some(node) = doc.node(handle) else { return };
		let at = self.items.len() as u32;
		if node.kind() == "ref" {
			self.has_refs = true;
			let copy = Expand { doc: self.doc }.instance(&self.doc.subtree_json(handle), &[]);
			self.add_json(copy, parent, at);
			self.items[at as usize].node = Some(handle);
			self.items[at as usize].key = node.id.clone();
			return;
		}
		let item = self.blank(node.id.clone(), Src::Doc(handle), Some(handle), parent, None);
		self.items.push(item);
		if let Some(p) = parent {
			self.items[p as usize].children.push(at);
		}
		for &child in node.kids() {
			self.add_doc(child, Some(at));
		}
	}

	fn add_json(&mut self, value: Value, parent: Option<u32>, instance: u32) {
		let mut props = match value {
			Value::Object(props) => props,
			_ => {
				let mut props = Props::new();
				props.insert("type".into(), Value::String(MISSING.into()));
				props
			}
		};
		let kids = props.shift_remove("children");
		let key = props.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
		let at = self.items.len() as u32;
		let item = self.blank(key, Src::Own(Rc::new(props)), None, parent, Some(instance));
		self.items.push(item);
		if let Some(p) = parent {
			self.items[p as usize].children.push(at);
		}
		if let Some(Value::Array(kids)) = kids {
			for kid in kids {
				self.add_json(kid, Some(at), instance);
			}
		}
	}
}

// ── layout ───────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Sizing {
	Fixed(f64),
	Hug(Option<f64>),
	Fill(Option<f64>),
}

/// A `width` or `height` as the file writes it.
pub fn sizing(value: Option<&Value>, vars: &Vars, theme: &Theme, missing: Sizing) -> Sizing {
	match value {
		None | Some(Value::Null) => missing,
		Some(Value::Number(n)) => Sizing::Fixed(n.as_f64().unwrap_or(0.0)),
		Some(v) => {
			let text = v.as_str().map(str::trim).unwrap_or("");
			for (word, fill) in [("fit_content", false), ("hug_content", false), ("fill_container", true)] {
				if let Some(rest) = text.strip_prefix(word) {
					let fallback = rest.strip_prefix('(').and_then(|r| r.strip_suffix(')')).and_then(|n| n.trim().parse::<f64>().ok());
					if rest.is_empty() || fallback.is_some() {
						return if fill { Sizing::Fill(fallback) } else { Sizing::Hug(fallback) };
					}
				}
			}
			Sizing::Fixed(vars.num(Some(v), theme, 0.0))
		}
	}
}

fn fixed_or(s: Sizing, fallback: f64) -> f64 {
	match s {
		Sizing::Fixed(v) => v,
		Sizing::Hug(f) | Sizing::Fill(f) => f.unwrap_or(fallback),
	}
}

/// The text style an item draws its words in.
pub fn text_style(props: &Props, vars: &Vars, theme: &Theme) -> TextStyle {
	let family = vars.str(props.get("fontFamily"), theme).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_FONT);
	let italic = vars.str(props.get("fontStyle"), theme).is_some_and(|s| s.eq_ignore_ascii_case("italic"));
	TextStyle {
		family: family.to_owned(),
		size: vars.num(props.get("fontSize"), theme, DEFAULT_FONT_SIZE),
		weight: vars.font_weight(props, theme),
		italic,
		letter_spacing: vars.num(props.get("letterSpacing"), theme, 0.0),
		line_height: props.get("lineHeight").map(|v| vars.num(Some(v), theme, 1.2)),
	}
}

/// An item's words, with a variable resolved.
pub fn content_of(props: &Props, vars: &Vars, theme: &Theme) -> String {
	match vars.resolve(props.get("content"), theme) {
		Some(Value::String(s)) => s.clone(),
		Some(Value::Null) | None => String::new(),
		Some(other) => other.to_string(),
	}
}

/// How a container places its children: "none", "vertical" or "horizontal".
pub fn layout_mode(props: &Props) -> &'static str {
	match props.get("layout").and_then(Value::as_str) {
		Some("none") => "none",
		Some("vertical") => "vertical",
		Some("horizontal") => "horizontal",
		_ if props.get("type").and_then(Value::as_str) == Some("frame") => "horizontal",
		_ => "none",
	}
}

#[derive(Clone)]
struct Placed {
	pos: (f64, f64),
	size: (f64, f64),
	visible: bool,
	flow: bool,
	theme: Rc<Theme>,
}

struct Content {
	w: f64,
	h: f64,
	count: usize,
	locals: Vec<(u32, Rect, bool)>,
}

type Key = (u32, Option<u64>, Option<u64>);

struct Ctx<'a> {
	doc: &'a Document,
	items: &'a [Item],
	vars: &'a Vars,
	measure: &'a dyn Measure,
	sizes: RefCell<HashMap<Key, (f64, f64)>>,
	texts: RefCell<HashMap<(u32, Option<u64>), Rc<Laid>>>,
}

impl Ctx<'_> {
	fn props(&self, i: u32) -> &Props {
		self.items[i as usize].props(self.doc)
	}

	fn kind(&self, i: u32) -> &str {
		self.props(i).get("type").and_then(Value::as_str).unwrap_or("")
	}

	fn visible(&self, i: u32, theme: &Rc<Theme>) -> bool {
		let props = self.props(i);
		self.vars.bool(props.get("enabled"), &theme.with(props), true)
	}

	fn default_sizing(&self, i: u32) -> Sizing {
		match self.kind(i) {
			"frame" | "group" => Sizing::Hug(None),
			k if TEXTY.contains(&k) => Sizing::Hug(None),
			"icon" | "icon_font" => Sizing::Fixed(24.0),
			_ => Sizing::Fixed(100.0),
		}
	}

	fn x_y(&self, i: u32) -> (f64, f64) {
		let props = self.props(i);
		let n = |k: &str| props.get(k).and_then(Value::as_f64).unwrap_or(0.0);
		(n("x"), n("y"))
	}

	fn lay_text(&self, i: u32, t: &Theme, max: Option<f64>) -> Rc<Laid> {
		let key = (i, max.map(f64::to_bits));
		if let Some(hit) = self.texts.borrow().get(&key) {
			return hit.clone();
		}
		let props = self.props(i);
		let laid = lay(&content_of(props, self.vars, t), &text_style(props, self.vars, t), max, self.measure);
		self.texts.borrow_mut().insert(key, laid.clone());
		laid
	}

	/// An item's own size, given what its parent decided for any filling dimension.
	fn size_of(&self, i: u32, theme: &Rc<Theme>, forced_w: Option<f64>, forced_h: Option<f64>) -> (f64, f64) {
		let key = (i, forced_w.map(f64::to_bits), forced_h.map(f64::to_bits));
		if let Some(hit) = self.sizes.borrow().get(&key) {
			return *hit;
		}
		let size = self.size_fresh(i, theme, forced_w, forced_h);
		self.sizes.borrow_mut().insert(key, size);
		size
	}

	fn size_fresh(&self, i: u32, theme: &Rc<Theme>, forced_w: Option<f64>, forced_h: Option<f64>) -> (f64, f64) {
		let props = self.props(i);
		let t = theme.with(props);
		let kind = self.kind(i);
		let size = |key: &str, missing: Sizing| sizing(props.get(key), self.vars, &t, missing);
		if kind == "group" {
			let (mut w, mut h) = (0.0f64, 0.0f64);
			for &child in &self.items[i as usize].children {
				if !self.visible(child, &t) {
					continue;
				}
				let (cw, ch) = self.size_of(child, &t, None, None);
				let (x, y) = self.x_y(child);
				w = w.max(x + cw);
				h = h.max(y + ch);
			}
			return (w, h);
		}
		if TEXTY.contains(&kind) {
			return self.text_size(i, &t, forced_w, forced_h);
		}
		if kind == "path" {
			let bounds = props
				.get("viewBox")
				.and_then(Value::as_array)
				.and_then(|vb| Some((vb.get(2)?.as_f64()?, vb.get(3)?.as_f64()?)))
				.or_else(|| path_bounds(&parse_path(props.get("geometry").and_then(Value::as_str)?)).map(|r| (r.w, r.h)));
			let (bw, bh) = bounds.unwrap_or((0.0, 0.0));
			let ws = size("width", Sizing::Fixed(bw));
			let hs = size("height", Sizing::Fixed(bh));
			return (forced_w.unwrap_or(fixed_or(ws, bw)), forced_h.unwrap_or(fixed_or(hs, bh)));
		}
		if kind == "frame" {
			let ws = size("width", Sizing::Hug(None));
			let hs = size("height", Sizing::Hug(None));
			let known = |s: Sizing, forced: Option<f64>| if let Sizing::Fixed(v) = s { Some(v) } else { forced };
			let (kw, kh) = (known(ws, forced_w), known(hs, forced_h));
			if let (Some(w), Some(h)) = (kw, kh) {
				return (w, h);
			}
			let inner = self.frame_content(i, &t, kw, kh);
			let pick = |s: Sizing, hug: f64| match s {
				Sizing::Fixed(v) => v,
				// A hug's number is its floor: as big as what it holds, never smaller.
				Sizing::Hug(floor) => match floor {
					None => hug,
					Some(f) if inner.count == 0 => f,
					Some(f) => f.max(hug),
				},
				Sizing::Fill(fallback) => fallback.unwrap_or(hug),
			};
			return (forced_w.unwrap_or_else(|| pick(ws, inner.w)), forced_h.unwrap_or_else(|| pick(hs, inner.h)));
		}
		// Rectangles, ellipses, polygons, browsers, icons, scripts, placeholders: the box they state.
		let fallback = if kind == MISSING {
			120.0
		} else if kind == "icon" || kind == "icon_font" {
			24.0
		} else {
			100.0
		};
		let ws = size("width", Sizing::Fixed(fallback));
		let hs = size("height", Sizing::Fixed(fallback));
		(forced_w.unwrap_or(fixed_or(ws, fallback)), forced_h.unwrap_or(fixed_or(hs, fallback)))
	}

	fn text_size(&self, i: u32, t: &Theme, forced_w: Option<f64>, forced_h: Option<f64>) -> (f64, f64) {
		let props = self.props(i);
		let size = |key: &str, missing: Sizing| sizing(props.get(key), self.vars, t, missing);
		if self.kind(i) != "text" {
			// A note, prompt or context is a card: its width, and a height that holds its words.
			let w = forced_w.unwrap_or(fixed_or(size("width", Sizing::Fixed(NOTE_WIDTH)), NOTE_WIDTH));
			let h = forced_h.unwrap_or_else(|| match size("height", Sizing::Hug(None)) {
				Sizing::Fixed(v) => v,
				_ => self.lay_text(i, t, Some((w - NOTE_PAD * 2.0).max(1.0))).height + NOTE_PAD * 2.0,
			});
			return (w, h);
		}
		match props.get("textGrowth").and_then(Value::as_str).unwrap_or("auto") {
			"fixed-width-height" => (forced_w.unwrap_or(fixed_or(size("width", Sizing::Fixed(100.0)), 100.0)), forced_h.unwrap_or(fixed_or(size("height", Sizing::Fixed(20.0)), 20.0))),
			"fixed-width" => {
				let w = forced_w.unwrap_or(fixed_or(size("width", Sizing::Fixed(100.0)), 100.0));
				(w, forced_h.unwrap_or_else(|| self.lay_text(i, t, Some(w)).height))
			}
			_ => {
				let laid = self.lay_text(i, t, None);
				(forced_w.unwrap_or(laid.width), forced_h.unwrap_or(laid.height))
			}
		}
	}

	/// The content a frame's children need and where each goes, relative to the frame. `w`/`h` are
	/// the frame's own size when known; the result's `w`/`h` are what it would hug to.
	fn frame_content(&self, i: u32, t: &Rc<Theme>, w: Option<f64>, h: Option<f64>) -> Content {
		let props = self.props(i);
		let kids: Vec<u32> = self.items[i as usize].children.iter().copied().filter(|&c| self.visible(c, t)).collect();
		let mode = layout_mode(props);
		let mut locals = Vec::with_capacity(kids.len());
		if mode == "none" {
			let (mut right, mut bottom) = (0.0f64, 0.0f64);
			for &child in &kids {
				let (cw, ch) = self.size_of(child, t, None, None);
				let (x, y) = self.x_y(child);
				locals.push((child, Rect { x, y, w: cw, h: ch }, false));
				right = right.max(x + cw);
				bottom = bottom.max(y + ch);
			}
			return Content { w: right, h: bottom, count: kids.len(), locals };
		}
		let [pt, pr, pb, pl] = self.vars.padding(props, t);
		let gap = self.vars.num(props.get("gap"), t, 0.0);
		let row = mode == "horizontal";
		// a connection is drawn between its ends, never placed by the layout
		let absolute = |c: u32| self.props(c).get("layoutPosition").and_then(Value::as_str) == Some("absolute") || self.props(c).get("type").and_then(Value::as_str) == Some("connection");
		let flow: Vec<u32> = kids.iter().copied().filter(|&c| !absolute(c)).collect();
		let inner_main = if row { w.map(|w| w - pl - pr) } else { h.map(|h| h - pt - pb) };
		let inner_cross = if row { h.map(|h| h - pt - pb) } else { w.map(|w| w - pl - pr) };
		let axis = |c: u32, main: bool| {
			let child = self.props(c);
			let key = if row == main { "width" } else { "height" };
			sizing(child.get(key), self.vars, &t.with(child), self.default_sizing(c))
		};
		let forced_cross = |c: u32| match (axis(c, false), inner_cross) {
			(Sizing::Fill(_), Some(cross)) => Some(cross.max(0.0)),
			_ => None,
		};
		let mut sizes: HashMap<u32, (f64, f64)> = HashMap::with_capacity(flow.len());
		let mut used = 0.0;
		let mut fillers = Vec::new();
		for &child in &flow {
			if matches!(axis(child, true), Sizing::Fill(_)) && inner_main.is_some() {
				fillers.push(child);
				continue;
			}
			let fc = forced_cross(child);
			let size = if row { self.size_of(child, t, None, fc) } else { self.size_of(child, t, fc, None) };
			sizes.insert(child, size);
			used += if row { size.0 } else { size.1 };
		}
		let gaps = flow.len().saturating_sub(1) as f64 * gap;
		if let (false, Some(main)) = (fillers.is_empty(), inner_main) {
			let share = ((main - used - gaps) / fillers.len() as f64).max(0.0);
			for &child in &fillers {
				let fc = forced_cross(child);
				let size = if row { self.size_of(child, t, Some(share), fc) } else { self.size_of(child, t, fc, Some(share)) };
				sizes.insert(child, size);
				used += if row { size.0 } else { size.1 };
			}
		}
		let content_main = used + gaps;
		let content_cross = flow.iter().map(|c| if row { sizes[c].1 } else { sizes[c].0 }).fold(0.0, f64::max);
		let main_box = inner_main.unwrap_or(content_main);
		let cross_box = inner_cross.unwrap_or(content_cross);
		let free = (main_box - content_main).max(0.0);
		let n = flow.len() as f64;
		let (mut cursor, between) = match props.get("justifyContent").and_then(Value::as_str).unwrap_or("start") {
			"center" => (free / 2.0, gap),
			"end" => (free, gap),
			"space_between" if flow.len() > 1 => (0.0, gap + free / (n - 1.0)),
			"space_around" if !flow.is_empty() => (free / n / 2.0, gap + free / n),
			_ => (0.0, gap),
		};
		let align = props.get("alignItems").and_then(Value::as_str).unwrap_or("start");
		for &child in &kids {
			if absolute(child) {
				let (cw, ch) = self.size_of(child, t, None, None);
				let (x, y) = self.x_y(child);
				locals.push((child, Rect { x, y, w: cw, h: ch }, false));
				continue;
			}
			let (cw, ch) = sizes[&child];
			let (child_main, child_cross) = if row { (cw, ch) } else { (ch, cw) };
			let cross_at = match align {
				"center" => (cross_box - child_cross) / 2.0,
				"end" => cross_box - child_cross,
				_ => 0.0,
			};
			let rect = if row { Rect { x: pl + cursor, y: pt + cross_at, w: cw, h: ch } } else { Rect { x: pl + cross_at, y: pt + cursor, w: cw, h: ch } };
			locals.push((child, rect, true));
			cursor += child_main + between;
		}
		let (hug_w, hug_h) = if row { (content_main + pl + pr, content_cross + pt + pb) } else { (content_cross + pl + pr, content_main + pt + pb) };
		Content { w: hug_w, h: hug_h, count: flow.len(), locals }
	}

	fn place(&self, i: u32, pos: (f64, f64), size: (f64, f64), flow: bool, theme: &Rc<Theme>, out: &mut [Placed]) {
		let props = self.props(i);
		let t = theme.with(props);
		out[i as usize] = Placed { pos, size, visible: true, flow, theme: t.clone() };
		let children = &self.items[i as usize].children;
		if children.is_empty() {
			return;
		}
		if self.kind(i) == "group" {
			for &child in children {
				if self.visible(child, &t) {
					let size = self.size_of(child, &t, None, None);
					self.place(child, self.x_y(child), size, false, &t, out);
				}
			}
			return;
		}
		let content = self.frame_content(i, &t, Some(size.0), Some(size.1));
		for (child, local, in_flow) in content.locals {
			self.place(child, (local.x, local.y), (local.w, local.h), in_flow, &t, out);
		}
	}
}

/// Builds one top-level item's tree and lays it out.
pub fn build_root(doc: &Document, handle: NodeId, vars: &Vars, theme: &Rc<Theme>, measure: &dyn Measure) -> Root {
	let mut tree = Tree { doc, items: Vec::new(), has_refs: false, theme: theme.clone() };
	tree.add_doc(handle, None);
	let (mut items, has_refs) = (tree.items, tree.has_refs);
	if items.is_empty() {
		return Root::default();
	}
	let hidden = Placed { pos: (0.0, 0.0), size: (0.0, 0.0), visible: false, flow: false, theme: theme.clone() };
	let mut placed = vec![hidden; items.len()];
	let mut laid: Vec<Option<Rc<Laid>>> = vec![None; items.len()];
	{
		let ctx = Ctx { doc, items: &items, vars, measure, sizes: RefCell::new(HashMap::new()), texts: RefCell::new(HashMap::new()) };
		if ctx.visible(0, theme) {
			let size = ctx.size_of(0, theme, None, None);
			ctx.place(0, ctx.x_y(0), size, false, theme, &mut placed);
		}
		// a text's lines, at the width it ended up with
		for i in 0..items.len() as u32 {
			let p = &placed[i as usize];
			let kind = ctx.kind(i);
			if !p.visible || !TEXTY.contains(&kind) {
				continue;
			}
			let auto = kind == "text" && ctx.props(i).get("textGrowth").and_then(Value::as_str).unwrap_or("auto") == "auto";
			let max = if kind != "text" {
				(p.size.0 - NOTE_PAD * 2.0).max(1.0)
			} else if auto {
				// one more pixel than measured, so a line measured to fit does not wrap on rounding
				p.size.0 + 1.0
			} else {
				p.size.0
			};
			laid[i as usize] = Some(ctx.lay_text(i, &p.theme, Some(max)));
		}
	}
	// each item's own space on the stage: parents come before their children in the list
	let mut extent: Option<Rect> = None;
	for i in 0..items.len() {
		let p = &placed[i];
		let props = items[i].props(doc);
		let turn = vars.num(props.get("rotation"), &p.theme, 0.0);
		let (fx, fy) = (vars.bool(props.get("flipX"), &p.theme, false), vars.bool(props.get("flipY"), &p.theme, false));
		let own = item_matrix(p.pos.0, p.pos.1, p.size.0, p.size.1, turn, fx, fy);
		let world = match items[i].parent {
			Some(parent) => items[parent as usize].world.then(&own),
			None => own,
		};
		let item = &mut items[i];
		item.pos = p.pos;
		item.frame = Rect::new(0.0, 0.0, p.size.0, p.size.1);
		item.world = world;
		item.visible = p.visible;
		item.flow = p.flow;
		item.theme = p.theme.clone();
		item.laid = laid[i].take();
		item.bounds = world.bounds(p.size.0, p.size.1);
	}
	// a group is the box round what is in it, wherever that starts: children first, so from the end
	for i in (0..items.len()).rev() {
		if items[i].kind(doc) != "group" {
			continue;
		}
		let mut frame: Option<Rect> = None;
		for &child in &items[i].children {
			let c = &items[child as usize];
			if !c.visible {
				continue;
			}
			// the child's box in the group's space
			let own = items[i].world.invert().then(&c.world);
			let corners = [own.apply(c.frame.x, c.frame.y), own.apply(c.frame.right(), c.frame.y), own.apply(c.frame.right(), c.frame.bottom()), own.apply(c.frame.x, c.frame.bottom())];
			let r = Rect::around(&corners);
			frame = Some(frame.map_or(r, |f| f.union(&r)));
		}
		let frame = frame.unwrap_or_default();
		let item = &mut items[i];
		item.frame = frame;
		item.bounds = Rect::around(&item.corners());
	}
	for item in &items {
		if item.visible {
			extent = Some(extent.map_or(item.bounds, |e| e.union(&item.bounds)));
		}
	}
	let index = items.iter().enumerate().map(|(i, item)| (item.key.clone(), i as u32)).collect();
	Root { items, ends: HashMap::new(), index, has_refs, extent: extent.unwrap_or_default(), built: 0 }
}

/// Where a connection leaves a box: the middle of the side its anchor names, and the way out of
/// it. `center` (or nothing) takes the side that faces `other`.
fn anchor_point(r: &Rect, anchor: &str, other: &Rect) -> ((f64, f64), (f64, f64)) {
	let (cx, cy) = (r.x + r.w / 2.0, r.y + r.h / 2.0);
	let side = match anchor {
		"top" | "bottom" | "left" | "right" => anchor,
		_ => {
			let (dx, dy) = (other.x + other.w / 2.0 - cx, other.y + other.h / 2.0 - cy);
			if dx.abs() * r.h >= dy.abs() * r.w {
				if dx >= 0.0 { "right" } else { "left" }
			} else if dy >= 0.0 {
				"bottom"
			} else {
				"top"
			}
		}
	};
	match side {
		"top" => ((cx, r.y), (0.0, -1.0)),
		"bottom" => ((cx, r.y + r.h), (0.0, 1.0)),
		"left" => ((r.x, cy), (-1.0, 0.0)),
		_ => ((r.x + r.w, cy), (1.0, 0.0)),
	}
}

// ── the whole scene ──────────────────────────────────────────────────────────

#[derive(Default)]
pub struct Scene {
	pub roots: HashMap<NodeId, Root>,
	pub vars: Vars,
	pub theme: Rc<Theme>,
	pub dark: bool,
	/// Themes picked by hand to look at the canvas in, axis by axis: not kept in the file.
	pub preview: Vec<(String, String)>,
	/// Counts every build of any tree.
	pub builds: u64,
	/// Counts every update that changed anything.
	pub version: u64,
}

impl Scene {
	/// Brings the scene up to the document: builds the trees of the top-level items that changed.
	/// Answers whether anything was built or dropped.
	pub fn update(&mut self, doc: &mut Document, measure: &dyn Measure) -> bool {
		let dirty = doc.take_dirty();
		if !dirty.any() {
			return false;
		}
		if dirty.all {
			self.vars = Vars::from_meta(&doc.meta);
			let mut theme = self.vars.base_theme(self.dark);
			for (axis, value) in &self.preview {
				theme.0.retain(|(a, _)| a != axis);
				theme.0.push((axis.clone(), value.clone()));
			}
			self.theme = Rc::new(theme);
			self.roots.clear();
		}
		if dirty.top {
			let alive: std::collections::HashSet<NodeId> = doc.top.iter().copied().collect();
			self.roots.retain(|h, _| alive.contains(h));
		}
		for &handle in &doc.top {
			let stale = match self.roots.get(&handle) {
				None => true,
				Some(root) => dirty.roots.contains(&handle) || (dirty.components && root.has_refs),
			};
			if stale {
				let mut root = build_root(doc, handle, &self.vars, &self.theme, measure);
				self.builds += 1;
				root.built = self.builds;
				self.roots.insert(handle, root);
			}
		}
		self.connect(doc);
		self.version += 1;
		true
	}

	/// Ties every connection to what it connects: its ends follow the items they name, on the side
	/// each anchor says (`center` takes the side facing the other end).
	fn connect(&mut self, doc: &Document) {
		// every connection, at any depth: a top-level one or one inside a frame
		let mut found = Vec::new();
		for (&handle, root) in &self.roots {
			for (i, item) in root.items.iter().enumerate() {
				let props = item.props(doc);
				if props.get("type").and_then(Value::as_str) != Some("connection") || !item.visible {
					continue;
				}
				let end = |key: &str| props.get(key).and_then(|e| Some((e.get("path")?.as_str()?.to_owned(), e.get("anchor").and_then(Value::as_str).unwrap_or("center").to_owned())));
				let (Some(s), Some(t)) = (end("source"), end("target")) else { continue };
				let (Some(a), Some(b)) = (self.item(doc, &s.0).map(|i| i.bounds), self.item(doc, &t.0).map(|i| i.bounds)) else { continue };
				found.push((handle, i as u32, anchor_point(&a, &s.1, &b), anchor_point(&b, &t.1, &a)));
			}
		}
		for (handle, i, a, b) in found {
			let Some(root) = self.roots.get_mut(&handle) else { continue };
			let ends = [a, b];
			if root.ends.get(&i) == Some(&ends) {
				continue;
			}
			root.ends.insert(i, ends);
			let bx = Rect::around(&[a.0, b.0]);
			let parent_world = root.items[i as usize].parent.map(|p| root.items[p as usize].world.clone()).unwrap_or(Mat::translate(0.0, 0.0));
			let corner = parent_world.invert().apply(bx.x, bx.y);
			let item = &mut root.items[i as usize];
			item.pos = corner;
			item.frame = Rect::new(0.0, 0.0, bx.w.max(1.0), bx.h.max(1.0));
			item.world = Mat::translate(bx.x, bx.y);
			item.bounds = Rect::around(&item.corners());
			let bounds = item.bounds;
			root.extent = if i == 0 { bounds } else { root.extent.union(&bounds) };
			self.builds += 1;
			root.built = self.builds;
		}
	}


	/// Light or dark: every tree is built again in the other theme.
	pub fn set_dark(&mut self, dark: bool, doc: &mut Document) {
		if self.dark != dark {
			self.dark = dark;
			doc.dirty.all = true;
		}
	}

	/// The tree an item is in, and its place there.
	pub fn locate<'a>(&'a self, doc: &Document, key: &str) -> Option<(&'a Root, u32)> {
		let first = key.split('/').next().unwrap_or(key);
		let root = self.roots.get(&doc.root_of(doc.find(first)?))?;
		root.index.get(key).map(|&i| (root, i))
	}

	pub fn item<'a>(&'a self, doc: &Document, key: &str) -> Option<&'a Item> {
		self.locate(doc, key).map(|(root, i)| &root.items[i as usize])
	}

	/// The upright box round everything drawn.
	pub fn extent(&self, doc: &Document) -> Option<Rect> {
		let mut out: Option<Rect> = None;
		for handle in &doc.top {
			let Some(root) = self.roots.get(handle) else { continue };
			if root.items.first().is_some_and(|i| i.visible) {
				out = Some(out.map_or(root.extent, |e| e.union(&root.extent)));
			}
		}
		out
	}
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

	fn rect(doc: &Document, scene: &Scene, key: &str) -> Rect {
		scene.item(doc, key).unwrap_or_else(|| panic!("no item {key}")).bounds
	}

	#[test]
	fn a_row_with_gap_padding_and_alignment() {
		let (doc, scene) = scene(json!({"children":[{"type":"frame","id":"row","x":100,"y":50,"gap":10,"padding":[8,16],"alignItems":"center","children":[
			{"type":"rectangle","id":"a","width":40,"height":20},
			{"type":"rectangle","id":"b","width":60,"height":40}
		]}]}));
		// hugs: 16 + 40 + 10 + 60 + 16 wide, 8 + 40 + 8 tall
		assert_eq!(rect(&doc, &scene, "row"), Rect::new(100.0, 50.0, 142.0, 56.0));
		assert_eq!(rect(&doc, &scene, "a"), Rect::new(116.0, 68.0, 40.0, 20.0));
		assert_eq!(rect(&doc, &scene, "b"), Rect::new(166.0, 58.0, 60.0, 40.0));
		assert!(scene.item(&doc, "a").unwrap().flow);
	}

	#[test]
	fn a_column_shares_room_among_fillers() {
		let (doc, scene) = scene(json!({"children":[{"type":"frame","id":"col","layout":"vertical","width":200,"height":300,"gap":20,"children":[
			{"type":"rectangle","id":"head","width":"fill_container","height":40},
			{"type":"frame","id":"body","width":"fill_container","height":"fill_container"},
			{"type":"rectangle","id":"foot","width":50,"height":"fill_container"}
		]}]}));
		assert_eq!(rect(&doc, &scene, "head"), Rect::new(0.0, 0.0, 200.0, 40.0));
		// 300 - 40 - two gaps of 20 = 220, shared by two
		assert_eq!(rect(&doc, &scene, "body"), Rect::new(0.0, 60.0, 200.0, 110.0));
		assert_eq!(rect(&doc, &scene, "foot"), Rect::new(0.0, 190.0, 50.0, 110.0));
	}

	#[test]
	fn justify_spreads_the_spare_room() {
		let file = |justify: &str| json!({"children":[{"type":"frame","id":"row","width":100,"height":10,"justifyContent":justify,"children":[
			{"type":"rectangle","id":"a","width":10,"height":10},{"type":"rectangle","id":"b","width":10,"height":10},{"type":"rectangle","id":"c","width":10,"height":10}
		]}]});
		let xs = |justify: &str| {
			let (doc, scene) = scene(file(justify));
			["a", "b", "c"].map(|k| rect(&doc, &scene, k).x)
		};
		assert_eq!(xs("start"), [0.0, 10.0, 20.0]);
		assert_eq!(xs("center"), [35.0, 45.0, 55.0]);
		assert_eq!(xs("end"), [70.0, 80.0, 90.0]);
		assert_eq!(xs("space_between"), [0.0, 45.0, 90.0]);
		let around = xs("space_around");
		assert!((around[0] - 35.0 / 3.0).abs() < 1e-9 && (around[2] - (100.0 - 10.0 - 35.0 / 3.0)).abs() < 1e-9);
	}

	#[test]
	fn absolute_children_and_free_frames_use_x_y() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"frame","id":"row","width":100,"height":100,"children":[
				{"type":"rectangle","id":"badge","layoutPosition":"absolute","x":80,"y":-5,"width":20,"height":20},
				{"type":"rectangle","id":"a","width":10,"height":10}
			]},
			{"type":"frame","id":"free","layout":"none","x":200,"children":[{"type":"rectangle","id":"f","x":30,"y":40,"width":10,"height":10}]}
		]}));
		assert_eq!(rect(&doc, &scene, "badge"), Rect::new(80.0, -5.0, 20.0, 20.0));
		assert_eq!(rect(&doc, &scene, "a").x, 0.0);
		assert!(!scene.item(&doc, "badge").unwrap().flow);
		assert_eq!(rect(&doc, &scene, "f"), Rect::new(230.0, 40.0, 10.0, 10.0));
		// a free frame hugs to its furthest child
		assert_eq!(rect(&doc, &scene, "free"), Rect::new(200.0, 0.0, 40.0, 50.0));
	}

	#[test]
	fn hug_floors_and_hidden_children() {
		let (doc, scene) = scene(json!({"children":[{"type":"frame","id":"f","width":"fit_content(120)","height":"fit_content(30)","children":[
			{"type":"rectangle","id":"a","width":40,"height":50},
			{"type":"rectangle","id":"gone","width":400,"height":400,"enabled":false}
		]}]}));
		assert_eq!(rect(&doc, &scene, "f"), Rect::new(0.0, 0.0, 120.0, 50.0));
		assert!(!scene.item(&doc, "gone").unwrap().visible);
	}

	#[test]
	fn text_sizes_itself_by_its_growth() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"text","id":"auto","content":"aaaa bbbb","fontSize":10},
			{"type":"text","id":"wrap","y":100,"content":"aaaa bbbb cccc","fontSize":10,"textGrowth":"fixed-width","width":60},
			{"type":"text","id":"box","y":200,"content":"aaaa bbbb cccc","fontSize":10,"textGrowth":"fixed-width-height","width":60,"height":15},
			{"type":"note","id":"note","y":300,"content":"hello","fontSize":10}
		]}));
		assert_eq!(rect(&doc, &scene, "auto"), Rect::new(0.0, 0.0, 49.5, 12.0));
		assert_eq!(rect(&doc, &scene, "wrap"), Rect::new(0.0, 100.0, 60.0, 24.0));
		assert_eq!(scene.item(&doc, "wrap").unwrap().laid.as_ref().unwrap().lines.len(), 2);
		assert_eq!(rect(&doc, &scene, "box"), Rect::new(0.0, 200.0, 60.0, 15.0));
		assert_eq!(rect(&doc, &scene, "note"), Rect::new(0.0, 300.0, 240.0, 44.0));
	}

	#[test]
	fn a_group_is_the_box_round_its_children() {
		let (doc, scene) = scene(json!({"children":[{"type":"group","id":"g","x":100,"y":100,"children":[
			{"type":"rectangle","id":"a","x":10,"y":20,"width":30,"height":30},
			{"type":"rectangle","id":"b","x":50,"y":0,"width":10,"height":10}
		]}]}));
		assert_eq!(rect(&doc, &scene, "g"), Rect::new(110.0, 100.0, 50.0, 50.0));
		assert_eq!(rect(&doc, &scene, "a"), Rect::new(110.0, 120.0, 30.0, 30.0));
	}

	#[test]
	fn a_turned_frame_carries_its_children() {
		let (doc, scene) = scene(json!({"children":[{"type":"frame","id":"f","layout":"none","x":100,"y":100,"width":100,"height":50,"rotation":90,"children":[
			{"type":"rectangle","id":"a","x":100,"y":0,"width":10,"height":10}
		]}]}));
		// a quarter turn counter-clockwise about the corner: the frame's right edge points up
		let (x, y) = scene.item(&doc, "a").unwrap().world.apply(0.0, 0.0);
		assert!((x - 100.0).abs() < 1e-9 && (y - 0.0).abs() < 1e-9, "{x} {y}");
		let b = rect(&doc, &scene, "f");
		assert!((b.x - 100.0).abs() < 1e-9 && (b.y - 0.0).abs() < 1e-9 && (b.w - 50.0).abs() < 1e-9 && (b.h - 100.0).abs() < 1e-9);
	}

	#[test]
	fn an_instance_is_a_copy_with_paths_and_overrides() {
		let (doc, scene) = scene(json!({"children":[
			{"type":"frame","id":"btn","reusable":true,"padding":10,"children":[{"type":"text","id":"label","content":"OK","fontSize":10}]},
			{"type":"ref","id":"b1","ref":"btn","x":200,"descendants":{"label":{"content":"Cancel"}}},
			{"type":"ref","id":"lost","ref":"nope","y":300,"width":10},
			{"type":"ref","id":"loop","ref":"loop","y":400}
		]}));
		let (root, i) = scene.locate(&doc, "b1/label").unwrap();
		assert!(root.has_refs);
		assert_eq!(root.items[i as usize].instance, Some(0));
		assert_eq!(root.items[0].node, doc.find("b1"));
		assert_eq!(root.items[i as usize].laid.as_ref().unwrap().lines[0].text, "Cancel");
		// "Cancel" is 6 letters of 5.5: the copy hugs its own words
		assert_eq!(rect(&doc, &scene, "b1"), Rect::new(200.0, 0.0, 53.0, 32.0));
		assert_eq!(rect(&doc, &scene, "btn").w, 31.0);
		assert_eq!(scene.item(&doc, "lost").unwrap().kind(&doc), MISSING);
		assert_eq!(scene.item(&doc, "loop").unwrap().kind(&doc), MISSING);
	}

	#[test]
	fn only_what_changed_is_built_again() {
		let (mut doc, mut scene) = scene(json!({"children":[
			{"type":"frame","id":"btn","reusable":true,"children":[{"type":"text","id":"label","content":"OK"}]},
			{"type":"ref","id":"b1","ref":"btn","x":200},
			{"type":"rectangle","id":"r","x":400}
		]}));
		assert_eq!(scene.builds, 3);
		doc.apply_op(&json!({"op":"replace","path":"/children/2/x","value":500})).unwrap();
		assert!(scene.update(&mut doc, &Estimate));
		assert_eq!(scene.builds, 4, "one tree for one moved item");
		assert_eq!(rect(&doc, &scene, "r").x, 500.0);
		// a component's change reaches its instances
		doc.apply_op(&json!({"op":"replace","path":"/children/0/children/0/content","value":"Go on"})).unwrap();
		scene.update(&mut doc, &Estimate);
		assert_eq!(scene.builds, 6);
		assert_eq!(scene.item(&doc, "b1/label").unwrap().laid.as_ref().unwrap().lines[0].text, "Go on");
		assert!(!scene.update(&mut doc, &Estimate));
		doc.apply_op(&json!({"op":"remove","path":"/children/2"})).unwrap();
		scene.update(&mut doc, &Estimate);
		assert_eq!(scene.roots.len(), 2);
	}

	#[test]
	fn themes_choose_a_variable_s_value() {
		let file = json!({"themes":{"mode":["light","dark"]},"variables":{"paper":{"type":"color","value":[{"value":"#fff"},{"value":"#111","theme":{"mode":"dark"}}]}},
			"children":[{"type":"frame","id":"a","width":10,"height":10,"fill":"$paper","children":[{"type":"frame","id":"b","theme":{"mode":"dark"},"width":5,"height":5,"fill":"$paper"}]}]});
		let (doc, mut scene) = scene(file);
		let fill = |scene: &Scene, key: &str| {
			let item = scene.item(&doc, key).unwrap();
			scene.vars.str(item.props(&doc).get("fill"), &item.theme).map(str::to_owned)
		};
		assert_eq!(fill(&scene, "a").as_deref(), Some("#fff"));
		assert_eq!(fill(&scene, "b").as_deref(), Some("#111"));
		let mut doc2 = doc.clone();
		scene.set_dark(true, &mut doc2);
		scene.update(&mut doc2, &Estimate);
		assert_eq!(fill(&scene, "a").as_deref(), Some("#111"));
	}
}
