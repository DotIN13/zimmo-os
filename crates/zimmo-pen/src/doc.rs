//! The document: a `.pen` file held so that an item is found by its id at any depth, and written
//! back as it was read.
//!
//! The file is pen.dev's own JSON: an object with `version`, `variables`, `themes` and `children`,
//! where each child is an item with a `type`, an `id` and, for frames and groups, `children` of its
//! own. Every field is kept, in the file's order, whether this engine knows it or not, so a file
//! from pen.dev survives a round trip untouched.
//!
//! The file's state changes only by JSON Patch operations ([`Document::apply_ops`]): `add`,
//! `remove`, `replace`, `move`, `copy`, `test`, and `text` (a splice inside a string, counted in
//! UTF-16 units as the Core counts them). The person's edits and other writers' changes both come
//! in through that one door.

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;

pub type Props = Map<String, Value>;

/// An item's handle inside one [`Document`]. A handle is reused after its item is removed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct NodeId(pub u32);

#[derive(Clone, Debug)]
pub struct Node {
	/// The file's id; a made-up key ("~7") when the file gives none or uses one twice.
	pub id: String,
	/// Every field of the item except `children`, in the order the file had them.
	pub props: Props,
	pub parent: Option<NodeId>,
	/// `None`: the item has no `children` field.
	pub children: Option<Vec<NodeId>>,
	/// Where `children` sat among the fields, so it is written back there.
	children_slot: Option<usize>,
	/// An entry of a children list that is not an object: kept as it is, never drawn.
	raw: Option<Value>,
}

impl Node {
	pub fn kind(&self) -> &str {
		self.props.get("type").and_then(Value::as_str).unwrap_or("")
	}
	pub fn get(&self, key: &str) -> Option<&Value> {
		self.props.get(key)
	}
	pub fn kids(&self) -> &[NodeId] {
		self.children.as_deref().unwrap_or(&[])
	}
}

#[derive(Debug, Clone, PartialEq)]
pub struct DocError(pub String);

impl fmt::Display for DocError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str(&self.0)
	}
}

impl std::error::Error for DocError {}

pub(crate) fn fail<T>(message: impl Into<String>) -> Result<T, DocError> {
	Err(DocError(message.into()))
}

/// What has changed since derived data (the scene) was last built.
#[derive(Clone, Debug, Default)]
pub struct Dirty {
	/// The document's own fields changed (variables, themes): anything may look different.
	pub all: bool,
	/// Top-level items with a change somewhere inside them.
	pub roots: HashSet<NodeId>,
	/// A reusable item changed: every instance may look different.
	pub components: bool,
	/// The list of top-level items changed.
	pub top: bool,
}

impl Dirty {
	pub fn any(&self) -> bool {
		self.all || self.components || self.top || !self.roots.is_empty()
	}
}

#[derive(Clone, Debug, Default)]
pub struct Document {
	/// The document's fields other than `children`, in the file's order.
	pub meta: Props,
	meta_children_slot: Option<usize>,
	nodes: Vec<Option<Node>>,
	free: Vec<u32>,
	by_id: HashMap<String, NodeId>,
	/// The top-level items, in drawing order: the first is at the back.
	pub top: Vec<NodeId>,
	next_key: u32,
	/// Counts every applied operation.
	pub generation: u64,
	/// Counts every item read whose id another item already had.
	pub twins: u64,
	pub dirty: Dirty,
}

// ── reading and writing ──────────────────────────────────────────────────────

impl Document {
	pub fn new() -> Document {
		let mut doc = Document::default();
		doc.meta.insert("version".into(), Value::String("2.14".into()));
		doc.dirty.all = true;
		doc
	}

	/// Read a `.pen` file's text.
	pub fn parse(text: &str) -> Result<Document, DocError> {
		let value: Value = serde_json::from_str(text).map_err(|e| DocError(format!("Not JSON: {e}")))?;
		Document::from_json(value)
	}

	pub fn from_json(value: Value) -> Result<Document, DocError> {
		let Value::Object(mut object) = value else {
			return fail("A .pen document is a JSON object with a children array.");
		};
		let slot = object.keys().position(|k| k == "children");
		let children = match object.shift_remove("children") {
			Some(Value::Array(list)) => list,
			None => Vec::new(),
			Some(_) => return fail("A .pen document's children is an array."),
		};
		let mut doc = Document { meta: object, meta_children_slot: slot, ..Default::default() };
		for item in children {
			let id = doc.build(item, None);
			doc.top.push(id);
		}
		doc.dirty.all = true;
		Ok(doc)
	}

	/// Makes the items of a JSON subtree, not yet in any list.
	fn build(&mut self, value: Value, parent: Option<NodeId>) -> NodeId {
		let Value::Object(mut props) = value else {
			let key = self.made_up_key();
			return self.alloc(Node { id: key, props: Props::new(), parent, children: None, children_slot: None, raw: Some(value) });
		};
		let slot = props.keys().position(|k| k == "children");
		let kids = match props.get("children") {
			Some(Value::Array(_)) => match props.shift_remove("children") {
				Some(Value::Array(kids)) => Some(kids),
				_ => None,
			},
			_ => None,
		};
		let id = match props.get("id").and_then(Value::as_str) {
			Some(id) if !id.is_empty() && !self.by_id.contains_key(id) => id.to_owned(),
			Some(id) if !id.is_empty() => {
				self.twins += 1;
				self.made_up_key()
			}
			_ => self.made_up_key(),
		};
		let handle = self.alloc(Node { id, props, parent, children: kids.as_ref().map(|_| Vec::new()), children_slot: if kids.is_some() { slot } else { None }, raw: None });
		if let Some(kids) = kids {
			let list: Vec<NodeId> = kids.into_iter().map(|kid| self.build(kid, Some(handle))).collect();
			self.nodes[handle.0 as usize].as_mut().expect("just made").children = Some(list);
		}
		handle
	}

	fn made_up_key(&mut self) -> String {
		loop {
			self.next_key += 1;
			let key = format!("~{}", self.next_key);
			if !self.by_id.contains_key(&key) {
				return key;
			}
		}
	}

	fn alloc(&mut self, node: Node) -> NodeId {
		let id = node.id.clone();
		let handle = match self.free.pop() {
			Some(slot) => {
				self.nodes[slot as usize] = Some(node);
				NodeId(slot)
			}
			None => {
				self.nodes.push(Some(node));
				NodeId(self.nodes.len() as u32 - 1)
			}
		};
		self.by_id.insert(id, handle);
		handle
	}

	/// Drops an item and everything under it. The item is already out of its parent's list.
	fn drop_subtree(&mut self, handle: NodeId) {
		let Some(node) = self.nodes[handle.0 as usize].take() else { return };
		if self.by_id.get(&node.id) == Some(&handle) {
			self.by_id.remove(&node.id);
		}
		self.free.push(handle.0);
		self.dirty.roots.remove(&handle);
		if node.props.get("reusable").and_then(Value::as_bool) == Some(true) {
			self.dirty.components = true;
		}
		for kid in node.children.unwrap_or_default() {
			self.drop_subtree(kid);
		}
	}

	/// The document as `.pen` JSON, as it was read plus every change since.
	pub fn to_json(&self) -> Value {
		let mut out = self.meta.clone();
		let kids = Value::Array(self.top.iter().map(|&h| self.subtree_json(h)).collect());
		insert_at(&mut out, self.meta_children_slot, kids);
		Value::Object(out)
	}

	/// The text pen.dev saves: two-space indents and a closing newline.
	pub fn to_text(&self) -> String {
		let mut text = serde_json::to_string_pretty(&self.to_json()).unwrap_or_default();
		text.push('\n');
		text
	}

	pub fn subtree_json(&self, handle: NodeId) -> Value {
		let Some(node) = self.node(handle) else { return Value::Null };
		if let Some(raw) = &node.raw {
			return raw.clone();
		}
		let mut out = node.props.clone();
		if let Some(kids) = &node.children {
			let list = Value::Array(kids.iter().map(|&k| self.subtree_json(k)).collect());
			insert_at(&mut out, node.children_slot, list);
		}
		Value::Object(out)
	}
}

fn insert_at(map: &mut Props, slot: Option<usize>, value: Value) {
	match slot {
		Some(at) if at < map.len() => {
			map.shift_insert(at, "children".into(), value);
		}
		_ => {
			map.insert("children".into(), value);
		}
	}
}

// ── finding things ───────────────────────────────────────────────────────────

impl Document {
	pub fn node(&self, handle: NodeId) -> Option<&Node> {
		self.nodes.get(handle.0 as usize).and_then(Option::as_ref)
	}

	fn node_mut(&mut self, handle: NodeId) -> Option<&mut Node> {
		self.nodes.get_mut(handle.0 as usize).and_then(Option::as_mut)
	}

	pub fn find(&self, id: &str) -> Option<NodeId> {
		self.by_id.get(id).copied()
	}

	pub fn get(&self, id: &str) -> Option<&Node> {
		self.find(id).and_then(|h| self.node(h))
	}

	/// The items whose id another item has too: the later ones, by the keys made up for them.
	pub fn twin_keys(&self) -> Vec<String> {
		self.walk().into_iter().filter_map(|h| self.node(h)).filter(|n| n.raw.is_none() && n.get("id").and_then(Value::as_str).is_some_and(|id| !id.is_empty() && id != n.id)).map(|n| n.id.clone()).collect()
	}

	pub fn has(&self, id: &str) -> bool {
		self.by_id.contains_key(id)
	}

	pub fn count(&self) -> usize {
		self.by_id.len()
	}

	/// The children of an item, or the top-level items for `None`.
	pub fn children_of(&self, parent: Option<NodeId>) -> &[NodeId] {
		match parent {
			None => &self.top,
			Some(p) => self.node(p).map(Node::kids).unwrap_or(&[]),
		}
	}

	pub fn parent_of(&self, handle: NodeId) -> Option<NodeId> {
		self.node(handle).and_then(|n| n.parent)
	}

	/// The id of an item's parent; `None` at the top level.
	pub fn parent_id(&self, id: &str) -> Option<String> {
		let parent = self.parent_of(self.find(id)?)?;
		self.node(parent).map(|n| n.id.clone())
	}

	/// The top-level item an item lies in (itself, when it is one).
	pub fn root_of(&self, mut handle: NodeId) -> NodeId {
		while let Some(parent) = self.parent_of(handle) {
			handle = parent;
		}
		handle
	}

	pub fn index_of(&self, handle: NodeId) -> Option<usize> {
		self.children_of(self.parent_of(handle)).iter().position(|&h| h == handle)
	}

	/// Whether `handle` is `ancestor` or lies inside it.
	pub fn is_inside(&self, handle: NodeId, ancestor: NodeId) -> bool {
		let mut at = Some(handle);
		while let Some(h) = at {
			if h == ancestor {
				return true;
			}
			at = self.parent_of(h);
		}
		false
	}

	/// The JSON pointer to an item: "/children/4/children/0".
	pub fn path_of(&self, handle: NodeId) -> String {
		let mut steps = Vec::new();
		let mut at = handle;
		loop {
			steps.push(self.index_of(at).unwrap_or(0));
			match self.parent_of(at) {
				Some(p) => at = p,
				None => break,
			}
		}
		steps.iter().rev().map(|i| format!("/children/{i}")).collect()
	}

	/// Every item, parents before their children, in drawing order.
	pub fn walk(&self) -> Vec<NodeId> {
		let mut out = Vec::with_capacity(self.count());
		fn visit(doc: &Document, list: &[NodeId], out: &mut Vec<NodeId>) {
			for &h in list {
				out.push(h);
				visit(doc, doc.children_of(Some(h)), out);
			}
		}
		visit(self, &self.top, &mut out);
		out
	}

	/// Whether an item is a component or lies inside one.
	pub fn in_component(&self, handle: NodeId) -> bool {
		let mut at = Some(handle);
		while let Some(h) = at {
			if self.node(h).and_then(|n| n.get("reusable")).and_then(Value::as_bool) == Some(true) {
				return true;
			}
			at = self.parent_of(h);
		}
		false
	}

	fn touch(&mut self, handle: NodeId) {
		let root = self.root_of(handle);
		self.dirty.roots.insert(root);
		if self.in_component(handle) {
			self.dirty.components = true;
		}
	}

	pub fn take_dirty(&mut self) -> Dirty {
		std::mem::take(&mut self.dirty)
	}
}

// ── JSON pointers ────────────────────────────────────────────────────────────

/// "/items/2/done" → ["items", "2", "done"]; "" is the root.
pub fn segments(path: &str) -> Result<Vec<String>, DocError> {
	if path.is_empty() {
		return Ok(Vec::new());
	}
	if !path.starts_with('/') {
		return fail(format!("A path starts with \"/\": {path}"));
	}
	Ok(path[1..].split('/').map(|s| s.replace("~1", "/").replace("~0", "~")).collect())
}

pub fn pointer<S: AsRef<str>>(segs: &[S]) -> String {
	let mut out = String::new();
	for s in segs {
		out.push('/');
		out.push_str(&s.as_ref().replace('~', "~0").replace('/', "~1"));
	}
	out
}

fn list_index(seg: &str, len: usize, end_ok: bool) -> Result<usize, DocError> {
	if seg == "-" && end_ok {
		return Ok(len);
	}
	match seg.parse::<usize>() {
		Ok(i) if i < len || (end_ok && i == len) => Ok(i),
		_ => fail(format!("No item {seg} in a list of {len}")),
	}
}

fn descend<'v>(mut at: &'v mut Value, segs: &[String]) -> Result<&'v mut Value, DocError> {
	for seg in segs {
		at = match at {
			Value::Object(map) => map.get_mut(seg.as_str()),
			Value::Array(list) => seg.parse::<usize>().ok().and_then(|i| list.get_mut(i)),
			_ => None,
		}
		.ok_or_else(|| DocError(format!("Nothing at {seg} to change")))?;
	}
	Ok(at)
}

pub fn value_get<'v>(mut at: &'v Value, segs: &[String]) -> Option<&'v Value> {
	for seg in segs {
		at = match at {
			Value::Object(map) => map.get(seg.as_str())?,
			Value::Array(list) => list.get(seg.parse::<usize>().ok()?)?,
			_ => return None,
		};
	}
	Some(at)
}

fn value_add(root: &mut Value, segs: &[String], value: Value) -> Result<(), DocError> {
	let Some((last, front)) = segs.split_last() else {
		*root = value;
		return Ok(());
	};
	match descend(root, front)? {
		Value::Object(map) => {
			map.insert(last.clone(), value);
		}
		Value::Array(list) => {
			let at = list_index(last, list.len(), true)?;
			list.insert(at, value);
		}
		_ => return fail(format!("Nothing at {} to add to", pointer(front))),
	}
	Ok(())
}

fn value_replace(root: &mut Value, segs: &[String], value: Value) -> Result<(), DocError> {
	let Some((last, front)) = segs.split_last() else {
		*root = value;
		return Ok(());
	};
	match descend(root, front)? {
		Value::Object(map) => match map.get_mut(last.as_str()) {
			Some(slot) => *slot = value,
			None => return fail(format!("Nothing at {} to replace", pointer(segs))),
		},
		Value::Array(list) => {
			let at = list_index(last, list.len(), false)?;
			list[at] = value;
		}
		_ => return fail(format!("Nothing at {} to replace", pointer(segs))),
	}
	Ok(())
}

fn value_remove(root: &mut Value, segs: &[String]) -> Result<Value, DocError> {
	let Some((last, front)) = segs.split_last() else {
		return fail("The whole state cannot be removed");
	};
	match descend(root, front)? {
		Value::Object(map) => map.shift_remove(last.as_str()).ok_or_else(|| DocError(format!("Nothing at {} to remove", pointer(segs)))),
		Value::Array(list) => {
			let at = list_index(last, list.len(), false)?;
			Ok(list.remove(at))
		}
		_ => fail(format!("Nothing at {} to remove", pointer(segs))),
	}
}

/// A splice inside a string, counted in UTF-16 units as JavaScript counts them.
pub fn splice_text(text: &str, at: usize, del: usize, ins: &str) -> String {
	let units: Vec<u16> = text.encode_utf16().collect();
	let at = at.min(units.len());
	let end = (at + del).min(units.len());
	let mut out: Vec<u16> = Vec::with_capacity(units.len() + ins.len());
	out.extend_from_slice(&units[..at]);
	out.extend(ins.encode_utf16());
	out.extend_from_slice(&units[end..]);
	String::from_utf16_lossy(&out)
}

/// The smallest splice that turns `before` into `after`: (at, del, ins), in UTF-16 units.
pub fn text_diff(before: &str, after: &str) -> (usize, usize, String) {
	let a: Vec<u16> = before.encode_utf16().collect();
	let b: Vec<u16> = after.encode_utf16().collect();
	let max = a.len().min(b.len());
	let mut start = 0;
	while start < max && a[start] == b[start] {
		start += 1;
	}
	let mut end = 0;
	while end < max - start && a[a.len() - 1 - end] == b[b.len() - 1 - end] {
		end += 1;
	}
	(start, a.len() - start - end, String::from_utf16_lossy(&b[start..b.len() - end]))
}

fn value_text(root: &mut Value, segs: &[String], op: &Value) -> Result<(), DocError> {
	let slot = descend(root, segs)?;
	let Value::String(text) = slot else {
		return fail(format!("{} is not text", pointer(segs)));
	};
	let n = |key: &str| op.get(key).and_then(Value::as_u64).unwrap_or(0) as usize;
	*text = splice_text(text, n("at"), n("del"), op.get("ins").and_then(Value::as_str).unwrap_or(""));
	Ok(())
}

/// One operation applied inside a plain JSON value, at a path from its root: what folds a change
/// to a new item into the item itself before it is sent.
pub fn apply_in_value(root: &mut Value, segs: &[String], op: &Value) -> Result<(), DocError> {
	match op.get("op").and_then(Value::as_str).unwrap_or("") {
		"add" => value_add(root, segs, op.get("value").cloned().unwrap_or(Value::Null)),
		"replace" => value_replace(root, segs, op.get("value").cloned().unwrap_or(Value::Null)),
		"remove" => value_remove(root, segs).map(|_| ()),
		"text" => value_text(root, segs, op),
		other => fail(format!("\"{other}\" cannot be folded into a new item")),
	}
}

// ── applying operations ──────────────────────────────────────────────────────

/// Where a path leads.
#[derive(Debug)]
enum Loc {
	/// The whole document.
	Root,
	/// Inside the document's own fields, from this step of the path on.
	Meta(usize),
	/// The children list of an item (or of the document).
	List(Option<NodeId>),
	/// One entry of a children list: the step that names it.
	Slot(Option<NodeId>, usize),
	/// Inside an item's fields, from this step on.
	Prop(NodeId, usize),
}

impl Document {
	fn locate(&self, segs: &[String]) -> Result<Loc, DocError> {
		let mut at: Option<NodeId> = None;
		let mut i = 0;
		loop {
			if i == segs.len() {
				return if at.is_none() { Ok(Loc::Root) } else { fail("A path to an item is named through its parent's list") };
			}
			let has_list = match at {
				None => true,
				Some(h) => self.node(h).is_some_and(|n| n.children.is_some()),
			};
			if segs[i] == "children" && (has_list || i + 1 == segs.len()) {
				if i + 1 == segs.len() {
					return Ok(Loc::List(at));
				}
				if i + 2 == segs.len() {
					return Ok(Loc::Slot(at, i + 1));
				}
				let list = self.children_of(at);
				let index = list_index(&segs[i + 1], list.len(), false)?;
				at = Some(list[index]);
				i += 2;
				continue;
			}
			return match at {
				None => Ok(Loc::Meta(i)),
				Some(h) if self.node(h).is_some_and(|n| n.raw.is_none()) => Ok(Loc::Prop(h, i)),
				Some(_) => fail(format!("Nothing at {} to change", pointer(segs))),
			};
		}
	}

	/// The value at a path, as JSON.
	pub fn value_at(&self, path: &str) -> Option<Value> {
		let segs = segments(path).ok()?;
		match self.locate(&segs).ok()? {
			Loc::Root => Some(self.to_json()),
			Loc::Meta(i) => value_get(&Value::Object(self.meta.clone()), &segs[i..]).cloned(),
			Loc::List(p) => {
				if p.is_some_and(|h| self.node(h).is_some_and(|n| n.children.is_none())) {
					return None;
				}
				Some(Value::Array(self.children_of(p).iter().map(|&h| self.subtree_json(h)).collect()))
			}
			Loc::Slot(p, i) => {
				let list = self.children_of(p);
				let index = list_index(&segs[i], list.len(), false).ok()?;
				Some(self.subtree_json(list[index]))
			}
			Loc::Prop(h, i) => {
				let node = self.node(h)?;
				let first = node.props.get(segs[i].as_str())?;
				value_get(first, &segs[i + 1..]).cloned()
			}
		}
	}

	/// Applies operations in order. On an error the ones before it stay applied.
	pub fn apply_ops(&mut self, ops: &[Value]) -> Result<(), DocError> {
		for op in ops {
			self.apply_op(op)?;
		}
		Ok(())
	}

	pub fn apply_op(&mut self, op: &Value) -> Result<(), DocError> {
		let kind = op.get("op").and_then(Value::as_str).unwrap_or("");
		let path = op.get("path").and_then(Value::as_str).unwrap_or("");
		let segs = segments(path)?;
		self.generation += 1;
		match kind {
			"test" => {
				if self.value_at(path).as_ref() != op.get("value") {
					return fail(format!("The value at {path} is not what the change expected"));
				}
				Ok(())
			}
			"add" | "replace" => {
				let Some(value) = op.get("value") else { return fail(format!("{kind} needs a value")) };
				self.put(&segs, value.clone(), kind == "replace")
			}
			"remove" => self.take(&segs).map(|_| ()),
			"text" => self.splice(&segs, op),
			"move" | "copy" => {
				let from = segments(op.get("from").and_then(Value::as_str).unwrap_or(""))?;
				if kind == "move" {
					if let (Loc::Slot(fp, fi), Ok(Loc::Slot(..))) = (self.locate(&from)?, self.locate(&segs)) {
						return self.move_item(fp, &from[fi], &segs);
					}
					let value = self.take(&from)?;
					self.put(&segs, value, false)
				} else {
					let value = self.value_at(&pointer(&from)).ok_or_else(|| DocError("Nothing to copy".into()))?;
					self.put(&segs, value, false)
				}
			}
			other => fail(format!("Unknown operation \"{other}\"")),
		}
	}

	/// `add` or `replace` at a path.
	fn put(&mut self, segs: &[String], value: Value, must_exist: bool) -> Result<(), DocError> {
		match self.locate(segs)? {
			Loc::Root => {
				let mut next = Document::from_json(value)?;
				next.generation = self.generation;
				*self = next;
				Ok(())
			}
			Loc::Meta(i) => {
				self.dirty.all = true;
				let mut whole = Value::Object(std::mem::take(&mut self.meta));
				let done = if must_exist { value_replace(&mut whole, &segs[i..], value) } else { value_add(&mut whole, &segs[i..], value) };
				if let Value::Object(map) = whole {
					self.meta = map;
				}
				done
			}
			Loc::List(parent) => {
				let Value::Array(items) = value else { return fail("children is an array") };
				for old in self.children_of(parent).to_vec() {
					self.drop_subtree(old);
				}
				let list: Vec<NodeId> = items.into_iter().map(|item| self.build(item, parent)).collect();
				match parent {
					None => {
						self.top = list;
						self.dirty.top = true;
						for h in self.top.clone() {
							self.dirty.roots.insert(h);
						}
					}
					Some(p) => {
						if let Some(node) = self.node_mut(p) {
							node.children = Some(list);
						}
						self.touch(p);
					}
				}
				Ok(())
			}
			Loc::Slot(parent, i) => {
				let len = self.children_of(parent).len();
				let index = list_index(&segs[i], len, !must_exist)?;
				if must_exist {
					let old = self.detach(parent, index);
					self.drop_subtree(old);
				}
				let made = self.build(value, parent);
				self.attach(made, parent, index);
				Ok(())
			}
			Loc::Prop(h, i) => {
				let key = segs[i].clone();
				let node = self.node_mut(h).expect("located");
				if i + 1 == segs.len() {
					if must_exist && !node.props.contains_key(key.as_str()) {
						return fail(format!("Nothing at {} to replace", pointer(segs)));
					}
					node.props.insert(key.clone(), value);
				} else {
					let Some(first) = node.props.get_mut(key.as_str()) else { return fail(format!("Nothing at {} to change", pointer(segs))) };
					if must_exist {
						value_replace(first, &segs[i + 1..], value)?;
					} else {
						value_add(first, &segs[i + 1..], value)?;
					}
				}
				self.after_prop(h, &key);
				Ok(())
			}
		}
	}

	/// `remove` at a path: what was there.
	fn take(&mut self, segs: &[String]) -> Result<Value, DocError> {
		match self.locate(segs)? {
			Loc::Root => fail("The whole state cannot be removed"),
			Loc::Meta(i) => {
				self.dirty.all = true;
				let mut whole = Value::Object(std::mem::take(&mut self.meta));
				let done = value_remove(&mut whole, &segs[i..]);
				if let Value::Object(map) = whole {
					self.meta = map;
				}
				done
			}
			Loc::List(parent) => {
				let Some(p) = parent else { return fail("A document keeps its children list") };
				let was = self.value_at(&pointer(segs)).ok_or_else(|| DocError("Nothing to remove".into()))?;
				for old in self.children_of(parent).to_vec() {
					self.drop_subtree(old);
				}
				if let Some(node) = self.node_mut(p) {
					node.children = None;
					node.children_slot = None;
				}
				self.touch(p);
				Ok(was)
			}
			Loc::Slot(parent, i) => {
				let len = self.children_of(parent).len();
				let index = list_index(&segs[i], len, false)?;
				let old = self.detach(parent, index);
				let was = self.subtree_json(old);
				self.drop_subtree(old);
				Ok(was)
			}
			Loc::Prop(h, i) => {
				let key = segs[i].clone();
				let node = self.node_mut(h).expect("located");
				let was = if i + 1 == segs.len() {
					node.props.shift_remove(key.as_str()).ok_or_else(|| DocError(format!("Nothing at {} to remove", pointer(segs))))?
				} else {
					let Some(first) = node.props.get_mut(key.as_str()) else { return fail(format!("Nothing at {} to remove", pointer(segs))) };
					value_remove(first, &segs[i + 1..])?
				};
				self.after_prop(h, &key);
				Ok(was)
			}
		}
	}

	fn splice(&mut self, segs: &[String], op: &Value) -> Result<(), DocError> {
		match self.locate(segs)? {
			Loc::Meta(i) => {
				self.dirty.all = true;
				let mut whole = Value::Object(std::mem::take(&mut self.meta));
				let done = value_text(&mut whole, &segs[i..], op);
				if let Value::Object(map) = whole {
					self.meta = map;
				}
				done
			}
			Loc::Prop(h, i) => {
				let key = segs[i].clone();
				let node = self.node_mut(h).expect("located");
				let Some(first) = node.props.get_mut(key.as_str()) else { return fail(format!("{} is not text", pointer(segs))) };
				value_text(first, &segs[i + 1..], op)?;
				self.touch(h);
				Ok(())
			}
			_ => fail(format!("{} is not text", pointer(segs))),
		}
	}

	/// An item moved from one list place to another, kept as the same item.
	fn move_item(&mut self, from_parent: Option<NodeId>, from_seg: &str, to: &[String]) -> Result<(), DocError> {
		let len = self.children_of(from_parent).len();
		let index = list_index(from_seg, len, false)?;
		let moving = self.children_of(from_parent)[index];
		// the destination is read in the document as it is once the item is out
		let held = self.detach(from_parent, index);
		let (to_parent, to_index) = match self.locate(to) {
			Ok(Loc::Slot(p, i)) => match list_index(&to[i], self.children_of(p).len(), true) {
				Ok(at) if !p.is_some_and(|p| self.is_inside(p, moving)) => (p, at),
				_ => {
					self.attach(held, from_parent, index);
					return fail("An item cannot be moved there");
				}
			},
			_ => {
				self.attach(held, from_parent, index);
				return fail("An item cannot be moved there");
			}
		};
		self.attach(held, to_parent, to_index);
		Ok(())
	}

	/// Takes an item out of its parent's list, leaving it (and what is under it) alive.
	fn detach(&mut self, parent: Option<NodeId>, index: usize) -> NodeId {
		match parent {
			None => {
				self.dirty.top = true;
				let h = self.top.remove(index);
				self.dirty.roots.remove(&h);
				if self.in_component(h) {
					self.dirty.components = true;
				}
				h
			}
			Some(p) => {
				self.touch(p);
				let node = self.node_mut(p).expect("a parent exists");
				node.children.as_mut().expect("a parent has a list").remove(index)
			}
		}
	}

	fn attach(&mut self, handle: NodeId, parent: Option<NodeId>, index: usize) {
		if let Some(node) = self.node_mut(handle) {
			node.parent = parent;
		}
		match parent {
			None => {
				self.dirty.top = true;
				self.top.insert(index.min(self.top.len()), handle);
			}
			Some(p) => {
				let node = self.node_mut(p).expect("a parent exists");
				let list = node.children.get_or_insert_with(Vec::new);
				list.insert(index.min(list.len()), handle);
			}
		}
		self.touch(handle);
		if self.has_component(handle) {
			self.dirty.components = true;
		}
	}

	fn has_component(&self, handle: NodeId) -> bool {
		let Some(node) = self.node(handle) else { return false };
		node.get("reusable").and_then(Value::as_bool) == Some(true) || node.kids().iter().any(|&k| self.has_component(k))
	}

	/// After a field of an item changed: its id may be a new one, and what shows it is stale.
	fn after_prop(&mut self, handle: NodeId, key: &str) {
		if key == "id" {
			let (old, new) = {
				let node = self.node(handle).expect("located");
				(node.id.clone(), node.props.get("id").and_then(Value::as_str).unwrap_or("").to_owned())
			};
			if new != old {
				if self.by_id.get(&old) == Some(&handle) {
					self.by_id.remove(&old);
				}
				let id = if new.is_empty() || self.by_id.contains_key(&new) { self.made_up_key() } else { new };
				self.by_id.insert(id.clone(), handle);
				self.node_mut(handle).expect("located").id = id;
				self.dirty.components = true;
			}
		}
		if key == "reusable" {
			self.dirty.components = true;
		}
		self.touch(handle);
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	fn sample() -> Value {
		json!({"version":"2.14","unknown":{"kept":true},"children":[
			{"type":"frame","id":"page","x":0,"y":0,"children":[
				{"type":"text","id":"title","content":"Hello","madeUp":[1,2.5,"x"]},
				{"type":"rectangle","id":"box","width":10}
			],"name":"Page"},
			{"type":"note","id":"n1","content":"héllo 😀 there"}
		],"variables":{"ink":{"type":"color","value":"#111"}}})
	}

	#[test]
	fn a_file_comes_back_as_it_was_read() {
		let doc = Document::from_json(sample()).unwrap();
		assert_eq!(doc.to_json(), sample());
		// field order too: `children` between `y` and `name`, `variables` after `children`
		assert_eq!(serde_json::to_string(&doc.to_json()).unwrap(), serde_json::to_string(&sample()).unwrap());
		assert_eq!(doc.count(), 4);
		assert_eq!(doc.path_of(doc.find("box").unwrap()), "/children/0/children/1");
		assert_eq!(doc.parent_id("box").as_deref(), Some("page"));
		assert_eq!(doc.parent_id("page"), None);
	}

	#[test]
	fn items_without_ids_and_twins_are_kept() {
		let file = json!({"children":[{"type":"text"},{"type":"text","id":"a"},{"type":"text","id":"a"},"stray"]});
		let doc = Document::from_json(file.clone()).unwrap();
		assert_eq!(doc.to_json(), file);
		assert_eq!(doc.top.len(), 4);
	}

	#[test]
	fn operations_change_fields_and_lists() {
		let mut doc = Document::from_json(sample()).unwrap();
		doc.apply_ops(&[
			json!({"op":"replace","path":"/children/0/children/1/width","value":20}),
			json!({"op":"add","path":"/children/0/children/1/fill","value":{"type":"color","color":"#f00"}}),
			json!({"op":"replace","path":"/children/0/children/1/fill/color","value":"#0f0"}),
			json!({"op":"add","path":"/children/0/children/0","value":{"type":"ellipse","id":"dot"}}),
			json!({"op":"remove","path":"/children/1"}),
			json!({"op":"add","path":"/variables/paper","value":{"type":"color","value":"#fff"}}),
			json!({"op":"test","path":"/children/0/children/2/width","value":20}),
		])
		.unwrap();
		assert_eq!(doc.get("box").unwrap().get("fill"), Some(&json!({"type":"color","color":"#0f0"})));
		assert_eq!(doc.path_of(doc.find("box").unwrap()), "/children/0/children/2");
		assert!(!doc.has("n1"));
		assert!(doc.meta["variables"].get("paper").is_some());
		assert!(doc.apply_op(&json!({"op":"replace","path":"/children/9/x","value":1})).is_err());
		assert!(doc.apply_op(&json!({"op":"test","path":"/version","value":"0"})).is_err());
	}

	#[test]
	fn a_move_carries_an_item_and_what_is_in_it() {
		let mut doc = Document::from_json(sample()).unwrap();
		doc.apply_op(&json!({"op":"move","from":"/children/1","path":"/children/0/children/0"})).unwrap();
		assert_eq!(doc.parent_id("n1").as_deref(), Some("page"));
		assert_eq!(doc.path_of(doc.find("n1").unwrap()), "/children/0/children/0");
		// into itself: refused, and nothing changes
		let before = doc.to_json();
		assert!(doc.apply_op(&json!({"op":"move","from":"/children/0","path":"/children/0/children/0"})).is_err());
		assert_eq!(doc.to_json(), before);
	}

	#[test]
	fn text_is_spliced_in_utf16_units() {
		let mut doc = Document::from_json(sample()).unwrap();
		// "héllo 😀 there": the face is two units, so " there" starts at 8
		doc.apply_op(&json!({"op":"text","path":"/children/1/content","at":9,"del":5,"ins":"you"})).unwrap();
		assert_eq!(doc.get("n1").unwrap().get("content"), Some(&json!("héllo 😀 you")));
		assert_eq!(text_diff("héllo 😀 there", "héllo 😀 you"), (9, 5, "you".into()));
		assert_eq!(splice_text("abc", 1, 1, "XY"), "aXYc");
	}

	#[test]
	fn a_changed_id_is_found_by_its_new_name() {
		let mut doc = Document::from_json(sample()).unwrap();
		doc.apply_op(&json!({"op":"replace","path":"/children/1/id","value":"memo"})).unwrap();
		assert!(doc.has("memo") && !doc.has("n1"));
	}

	#[test]
	fn dirt_names_the_top_level_item_that_changed() {
		let mut doc = Document::from_json(sample()).unwrap();
		doc.take_dirty();
		doc.apply_op(&json!({"op":"replace","path":"/children/0/children/1/width","value":20})).unwrap();
		let dirty = doc.take_dirty();
		assert!(!dirty.all && !dirty.top);
		assert_eq!(dirty.roots.into_iter().collect::<Vec<_>>(), vec![doc.find("page").unwrap()]);
	}
}
