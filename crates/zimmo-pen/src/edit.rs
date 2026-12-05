//! Edits said by an item's id instead of its place in the tree: "set x of `card`", "move `card`
//! into `page`". Each becomes the small JSON Patch operations the Core keeps, and hands back the
//! edits that undo it.
//!
//! Said by id, an edit can be taken back later, after other people's changes have moved things
//! about: that is what makes Undo the person's own.
//!
//! An item inside an instance has no place of its own in the file. It is named by a path,
//! "<instance id>/<its id>", and an edit to it is kept in the instance's `descendants`, as pen
//! keeps it.

use serde_json::{Map, Value, json};

use crate::doc::{DocError, Document, fail, pointer, splice_text, value_get};
use crate::patch::{Passed, pass};

#[derive(Clone, Debug, PartialEq)]
pub enum Edit {
	/// One field of an item, or a field inside one (`["fill", "color"]`); `None` removes it. The
	/// path goes through objects only: a list (fills, effects) is set whole.
	Set { id: String, path: Vec<String>, value: Option<Value> },
	/// A splice inside a string field, in UTF-16 units.
	Text { id: String, path: Vec<String>, at: usize, del: usize, ins: String },
	/// A new item under `parent` (`None`: the top level) at `index`.
	Insert { parent: Option<String>, index: usize, node: Value },
	/// An item and everything under it.
	Remove { id: String },
	/// A new parent, or a new place among the siblings. `index` counts with the item taken out.
	Move { id: String, parent: Option<String>, index: usize },
	/// One of the document's own fields (`variables`, `themes`, …); `None` removes it.
	Meta { path: Vec<String>, value: Option<Value> },
	/// Takes an item's empty `children` list away: what undoes giving it one.
	Unlist { id: String },
}

impl Edit {
	pub fn set(id: &str, key: &str, value: Value) -> Edit {
		Edit::Set { id: id.to_owned(), path: vec![key.to_owned()], value: Some(value) }
	}
	pub fn unset(id: &str, key: &str) -> Edit {
		Edit::Set { id: id.to_owned(), path: vec![key.to_owned()], value: None }
	}
}

/// A number as the file holds it: whole numbers without a point, others to two decimals.
pub fn num(v: f64) -> Value {
	let r = (v * 100.0).round() / 100.0;
	if r.fract() == 0.0 && r.abs() < 9e15 { json!(r as i64) } else { json!(r) }
}

/// An item's key split into the instance it is in and its id path inside the copy.
pub fn split_key(key: &str) -> (&str, Option<&str>) {
	match key.split_once('/') {
		Some((instance, rest)) => (instance, Some(rest)),
		None => (key, None),
	}
}

impl Document {
	/// Applies one edit: appends the operations it made to `ops` and answers the edits that undo
	/// it, in the order to apply them. An edit that changes nothing answers nothing.
	pub fn edit(&mut self, edit: &Edit, moves: bool, ops: &mut Vec<Value>) -> Result<Vec<Edit>, DocError> {
		let mut made = Vec::new();
		let undo = self.plan(edit, moves, &mut made)?;
		if !made.is_empty() {
			let mut guarded = self.guards(edit);
			guarded.append(&mut made);
			made = guarded;
		}
		self.apply_ops(&made)?;
		ops.append(&mut made);
		Ok(undo)
	}

	/// The `test` operations that go before an edit's own: each says which item the paths that
	/// follow are meant for, by its id. Should a list have shifted under the change on its way (in a
	/// merge that reads the indices wrongly), the Core refuses it whole instead of changing another
	/// item, and the edit is made again by id.
	fn guards(&self, edit: &Edit) -> Vec<Value> {
		let named: Vec<&str> = match edit {
			Edit::Set { id, .. } => vec![split_key(id).0],
			Edit::Text { id, .. } | Edit::Remove { id } | Edit::Unlist { id } => vec![id.as_str()],
			Edit::Move { id, parent, .. } => std::iter::once(id.as_str()).chain(parent.as_deref()).collect(),
			Edit::Insert { parent, .. } => parent.as_deref().into_iter().collect(),
			Edit::Meta { .. } => Vec::new(),
		};
		named
			.into_iter()
			.filter_map(|id| {
				let handle = self.find(id)?;
				// an item the file gives no id of its own has nothing to be told by
				self.node(handle)?.get("id").and_then(Value::as_str).filter(|own| *own == id)?;
				Some(json!({ "op": "test", "path": format!("{}/id", self.path_of(handle)), "value": id }))
			})
			.collect()
	}

	fn plan(&self, edit: &Edit, moves: bool, ops: &mut Vec<Value>) -> Result<Vec<Edit>, DocError> {
		match edit {
			Edit::Set { id, path, value } => {
				// inside an instance: the change is kept on the instance
				if let (instance, Some(rest)) = split_key(id) {
					let mut inner = vec!["descendants".to_owned(), rest.to_owned()];
					inner.extend(path.iter().cloned());
					return self.plan(&Edit::Set { id: instance.to_owned(), path: inner, value: value.clone() }, moves, ops);
				}
				let Some(handle) = self.find(id) else { return fail(format!("No item \"{id}\"")) };
				let node = self.node(handle).expect("found");
				if path.is_empty() || path[0] == "children" || path[0] == "id" {
					return fail("That is not a field an edit can set");
				}
				let base = self.path_of(handle);
				plan_set(&Value::Object(node.props.clone()), &base, path, value, ops, |path, value| Edit::Set { id: id.clone(), path, value })
			}
			Edit::Meta { path, value } => {
				if path.is_empty() || path[0] == "children" {
					return fail("That is not a field of the document");
				}
				plan_set(&Value::Object(self.meta.clone()), "", path, value, ops, |path, value| Edit::Meta { path, value })
			}
			Edit::Text { id, path, at, del, ins } => {
				let Some(handle) = self.find(id) else { return fail(format!("No item \"{id}\"")) };
				let node = self.node(handle).expect("found");
				let Some(Value::String(text)) = path.first().and_then(|k| node.props.get(k.as_str())).and_then(|v| value_get(v, &path[1..])) else {
					return fail(format!("{} of \"{id}\" is not text", pointer(path)));
				};
				let units: Vec<u16> = text.encode_utf16().collect();
				let at = (*at).min(units.len());
				let del = (*del).min(units.len() - at);
				if del == 0 && ins.is_empty() {
					return Ok(Vec::new());
				}
				let removed = String::from_utf16_lossy(&units[at..at + del]);
				debug_assert_eq!(splice_text(&splice_text(text, at, del, ins), at, ins.encode_utf16().count(), &removed), *text);
				ops.push(json!({ "op": "text", "path": format!("{}{}", self.path_of(handle), pointer(path)), "at": at, "del": del, "ins": ins }));
				Ok(vec![Edit::Text { id: id.clone(), path: path.clone(), at, del: ins.encode_utf16().count(), ins: removed }])
			}
			Edit::Insert { parent, index, node } => {
				let Some(id) = node.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else { return fail("A new item needs an id") };
				if self.has(id) {
					return fail(format!("The id \"{id}\" is already used"));
				}
				let (base, list, len) = self.list_of(parent.as_deref())?;
				// An item put back by undo may hold things someone has since moved elsewhere: those
				// stay where they are now, and are left out of what goes in.
				let mut node = node.clone();
				self.leave_out_taken(&mut node);
				let node = &node;
				if !list {
					ops.push(json!({ "op": "add", "path": format!("{base}/children"), "value": [node] }));
					return Ok(vec![Edit::Unlist { id: parent.clone().unwrap_or_default() }, Edit::Remove { id: id.to_owned() }]);
				}
				ops.push(json!({ "op": "add", "path": format!("{base}/children/{}", (*index).min(len)), "value": node }));
				Ok(vec![Edit::Remove { id: id.to_owned() }])
			}
			Edit::Remove { id } => {
				let Some(handle) = self.find(id) else { return fail(format!("No item \"{id}\"")) };
				ops.push(json!({ "op": "remove", "path": self.path_of(handle) }));
				Ok(vec![Edit::Insert { parent: self.parent_id(id), index: self.index_of(handle).unwrap_or(0), node: self.subtree_json(handle) }])
			}
			Edit::Move { id, parent, index } => {
				let Some(handle) = self.find(id) else { return fail(format!("No item \"{id}\"")) };
				let old_parent = self.parent_id(id);
				let old_index = self.index_of(handle).unwrap_or(0);
				let (base, list, len) = self.list_of(parent.as_deref())?;
				if let Some(p) = parent.as_deref().and_then(|p| self.find(p)) {
					if self.is_inside(p, handle) {
						return fail("An item cannot be moved into itself");
					}
				}
				let same = old_parent == *parent;
				let index = (*index).min(if same { len.saturating_sub(1) } else { len });
				if same && index == old_index {
					return Ok(Vec::new());
				}
				let from = self.path_of(handle);
				if !list {
					ops.push(json!({ "op": "add", "path": format!("{base}/children"), "value": [] }));
				}
				// the place it goes to, as the document reads once it is out of its old place
				// (the index already counts without it; only the way to the list can shift)
				let there = json!({ "op": "add", "path": format!("{base}/children") });
				let Passed::Op(there) = pass(&there, &json!({ "op": "remove", "path": from }), true) else { return fail("An item cannot be moved there") };
				let to = format!("{}/{index}", there["path"].as_str().unwrap_or_default());
				if moves {
					ops.push(json!({ "op": "move", "from": from, "path": to }));
				} else {
					// Without `move`, the item is taken out and put in again as it is here. Should someone
					// have changed it meanwhile, putting this copy in would undo their change: the test
					// makes the Core refuse the whole change instead, and the move is made again.
					let whole = self.subtree_json(handle);
					ops.push(json!({ "op": "test", "path": from, "value": whole }));
					ops.push(json!({ "op": "remove", "path": from }));
					ops.push(json!({ "op": "add", "path": to, "value": whole }));
				}
				let back = Edit::Move { id: id.clone(), parent: old_parent, index: old_index };
				Ok(if list { vec![back] } else { vec![Edit::Unlist { id: parent.clone().unwrap_or_default() }, back] })
			}
			Edit::Unlist { id } => {
				let Some(handle) = self.find(id) else { return fail(format!("No item \"{id}\"")) };
				if self.node(handle).is_some_and(|n| n.children.as_ref().is_some_and(Vec::is_empty)) {
					ops.push(json!({ "op": "remove", "path": format!("{}/children", self.path_of(handle)) }));
				}
				Ok(Vec::new())
			}
		}
	}

	/// Takes out of a tree about to be inserted every item under its root whose id is already in the document.
	fn leave_out_taken(&self, node: &mut Value) {
		let Some(Value::Array(kids)) = node.get_mut("children") else { return };
		kids.retain(|kid| !kid.get("id").and_then(Value::as_str).is_some_and(|id| self.has(id)));
		for kid in kids {
			self.leave_out_taken(kid);
		}
	}

	/// A parent's path, whether it has a children list yet, and how long the list is.
	fn list_of(&self, parent: Option<&str>) -> Result<(String, bool, usize), DocError> {
		match parent {
			None => Ok((String::new(), true, self.top.len())),
			Some(id) => {
				if id.contains('/') {
					return fail("What is inside an instance cannot be rearranged; detach the instance first");
				}
				let Some(handle) = self.find(id) else { return fail(format!("No item \"{id}\"")) };
				let node = self.node(handle).expect("found");
				Ok((self.path_of(handle), node.children.is_some(), node.kids().len()))
			}
		}
	}
}

/// Plans one field's change inside `whole` (an item's fields, or the document's).
fn plan_set(whole: &Value, base: &str, path: &[String], value: &Option<Value>, ops: &mut Vec<Value>, undo: impl Fn(Vec<String>, Option<Value>) -> Edit) -> Result<Vec<Edit>, DocError> {
	let current = value_get(whole, path);
	match value {
		Some(v) if current == Some(v) => Ok(Vec::new()),
		Some(v) if current.is_some() => {
			ops.push(json!({ "op": "replace", "path": format!("{base}{}", pointer(path)), "value": v }));
			Ok(vec![undo(path.to_vec(), current.cloned())])
		}
		Some(v) => {
			// the first step of the path that is not there yet: it is added with the rest inside it
			let mut have = 0;
			while have < path.len() - 1 && value_get(whole, &path[..=have]).is_some_and(Value::is_object) {
				have += 1;
			}
			if let Some(blocking) = value_get(whole, &path[..=have]).filter(|_| have < path.len() - 1) {
				return fail(format!("{} holds {blocking}, not fields", pointer(&path[..=have])));
			}
			let mut nested = v.clone();
			for step in path[have + 1..].iter().rev() {
				let mut map = Map::new();
				map.insert(step.clone(), nested);
				nested = Value::Object(map);
			}
			ops.push(json!({ "op": "add", "path": format!("{base}{}", pointer(&path[..=have])), "value": nested }));
			Ok(vec![undo(path[..=have].to_vec(), None)])
		}
		None if current.is_none() => Ok(Vec::new()),
		None => {
			ops.push(json!({ "op": "remove", "path": format!("{base}{}", pointer(path)) }));
			Ok(vec![undo(path.to_vec(), current.cloned())])
		}
	}
}

/// The person's own steps: each a list of edits that undo it, newest last.
#[derive(Default)]
pub struct History {
	undo: Vec<Vec<Edit>>,
	redo: Vec<Vec<Edit>>,
	/// A step being made (a drag): edits join it until it closes.
	open: Option<Vec<Edit>>,
}

impl History {
	/// Starts a step that takes every edit until [`History::close`].
	pub fn open(&mut self) {
		if self.open.is_none() {
			self.open = Some(Vec::new());
		}
	}

	pub fn is_open(&self) -> bool {
		self.open.is_some()
	}

	/// Records what undoes an edit just made.
	pub fn record(&mut self, undo: Vec<Edit>) {
		if undo.is_empty() {
			return;
		}
		self.redo.clear();
		match &mut self.open {
			Some(step) => step.extend(undo),
			None => self.undo.push(undo),
		}
	}

	/// Closes the open step. Answers whether it held anything, and so became a step of undo.
	pub fn close(&mut self) -> bool {
		let Some(step) = self.open.take() else { return false };
		let step = tidy(step);
		if step.is_empty() {
			return false;
		}
		self.undo.push(step);
		true
	}

	/// Forgets what was undone: it cannot be made again.
	pub fn drop_redo(&mut self) {
		self.redo.clear();
	}

	pub fn can_undo(&self) -> bool {
		!self.undo.is_empty()
	}

	pub fn can_redo(&self) -> bool {
		!self.redo.is_empty()
	}

	/// Takes back the last step, or with `again` makes the last undone one once more, through
	/// `run`, which makes one edit and answers what undoes it. What no longer applies (its item was
	/// removed by someone else) is skipped.
	pub fn step(&mut self, again: bool, run: &mut dyn FnMut(&Edit) -> Result<Vec<Edit>, DocError>) -> bool {
		self.close();
		let Some(step) = (if again { self.redo.pop() } else { self.undo.pop() }) else { return false };
		let mut back = Vec::new();
		for edit in step.iter().rev() {
			if let Ok(undo) = run(edit) {
				back.extend(undo);
			}
		}
		if !back.is_empty() {
			if again { self.undo.push(back) } else { self.redo.push(back) }
		}
		true
	}

	pub fn clear(&mut self) {
		*self = History::default();
	}
}

/// A drag sets the same fields many times: only the first undo of each is needed.
fn tidy(step: Vec<Edit>) -> Vec<Edit> {
	let mut seen: std::collections::HashSet<(String, Vec<String>)> = std::collections::HashSet::new();
	step.into_iter()
		.filter(|edit| match edit {
			Edit::Set { id, path, .. } => seen.insert((id.clone(), path.clone())),
			// anything else may change what a later set of that field means
			Edit::Remove { .. } | Edit::Insert { .. } | Edit::Move { .. } => {
				seen.clear();
				true
			}
			_ => true,
		})
		.collect()
}

#[cfg(test)]
mod tests {
	use super::*;

	fn doc() -> Document {
		Document::from_json(json!({"children":[
			{"type":"frame","id":"page","layout":"none","children":[
				{"type":"text","id":"title","content":"Hello"},
				{"type":"rectangle","id":"box","width":10,"fill":{"type":"color","color":"#f00"}}
			]},
			{"type":"note","id":"memo","content":"one"},
			{"type":"frame","id":"empty"},
			{"type":"frame","id":"button","reusable":true,"children":[{"type":"text","id":"label","content":"OK"}]},
			{"type":"ref","id":"b1","ref":"button"}
		]}))
		.unwrap()
	}

	/// Every edit, undone, leaves the file as it was; and the operations alone, applied to a copy, give the same file.
	fn check(edits: &[Edit], moves: bool) -> (Document, Vec<Value>) {
		let mut d = doc();
		let before = d.to_json();
		let mut copy = doc();
		let mut ops = Vec::new();
		let mut undo = Vec::new();
		for edit in edits {
			undo.push(d.edit(edit, moves, &mut ops).unwrap());
		}
		copy.apply_ops(&ops).unwrap();
		assert_eq!(copy.to_json(), d.to_json(), "the operations say what the edits did");
		// the tests that say which item each change is meant for are left out of what the cases compare
		ops.retain(|op| op["op"] != "test");
		let mut back = d.clone();
		for step in undo.iter().rev() {
			for edit in step.iter().rev() {
				back.edit(edit, moves, &mut Vec::new()).unwrap();
			}
		}
		assert_eq!(back.to_json(), before, "undone, the file is as it was");
		(d, ops)
	}

	#[test]
	fn setting_fields() {
		let (d, ops) = check(&[Edit::set("box", "width", json!(20)), Edit::set("box", "height", json!(5)), Edit::unset("box", "fill"), Edit::set("box", "width", json!(20))], false);
		assert_eq!(ops.len(), 3, "a set to the value already there is no operation");
		assert_eq!(ops[0], json!({"op":"replace","path":"/children/0/children/1/width","value":20}));
		assert_eq!(ops[1]["op"], "add");
		assert_eq!(ops[2]["op"], "remove");
		assert!(d.get("box").unwrap().get("fill").is_none());
	}

	#[test]
	fn a_field_inside_a_field() {
		let (d, ops) = check(&[Edit::Set { id: "box".into(), path: vec!["fill".into(), "color".into()], value: Some(json!("#00f")) }, Edit::Set { id: "box".into(), path: vec!["metadata".into(), "locked".into()], value: Some(json!(true)) }], false);
		assert_eq!(ops[0]["path"], "/children/0/children/1/fill/color");
		assert_eq!(ops[1], json!({"op":"add","path":"/children/0/children/1/metadata","value":{"locked":true}}));
		assert_eq!(d.get("box").unwrap().get("metadata"), Some(&json!({"locked":true})));
	}

	#[test]
	fn an_edit_inside_an_instance_is_kept_on_the_instance() {
		let (d, ops) = check(&[Edit::set("b1/label", "content", json!("Go")), Edit::set("b1/label", "fill", json!("#fff"))], false);
		assert_eq!(ops[0], json!({"op":"add","path":"/children/4/descendants","value":{"label":{"content":"Go"}}}));
		assert_eq!(ops[1], json!({"op":"add","path":"/children/4/descendants/label/fill","value":"#fff"}));
		assert_eq!(d.get("b1").unwrap().get("descendants"), Some(&json!({"label":{"content":"Go","fill":"#fff"}})));
	}

	#[test]
	fn inserting_and_removing() {
		let node = json!({"type":"ellipse","id":"dot"});
		let (d, ops) = check(&[Edit::Insert { parent: Some("page".into()), index: 1, node: node.clone() }, Edit::Insert { parent: Some("empty".into()), index: 0, node: json!({"type":"ellipse","id":"dot2"}) }, Edit::Remove { id: "memo".into() }], false);
		assert_eq!(ops[0], json!({"op":"add","path":"/children/0/children/1","value":node}));
		assert_eq!(ops[1]["path"], "/children/2/children", "a frame with no list gets one");
		assert_eq!(ops[2], json!({"op":"remove","path":"/children/1"}));
		assert_eq!(d.parent_id("dot2").as_deref(), Some("empty"));
		assert!(doc().edit(&Edit::Insert { parent: None, index: 0, node: json!({"type":"text","id":"title"}) }, false, &mut Vec::new()).is_err());
	}

	#[test]
	fn moving_is_a_move_or_a_removal_and_an_insert() {
		for moves in [false, true] {
			let (d, ops) = check(&[Edit::Move { id: "memo".into(), parent: Some("page".into()), index: 0 }, Edit::Move { id: "box".into(), parent: None, index: 0 }, Edit::Move { id: "title".into(), parent: Some("page".into()), index: 0 }], moves);
			assert_eq!(d.path_of(d.find("memo").unwrap()), "/children/1/children/1");
			assert_eq!(d.path_of(d.find("box").unwrap()), "/children/0");
			if moves {
				assert_eq!(ops[0], json!({"op":"move","from":"/children/1","path":"/children/0/children/0"}));
				assert_eq!(ops.len(), 3);
			} else {
				assert_eq!(ops[0], json!({"op":"remove","path":"/children/1"}));
				assert_eq!(ops[1]["path"], "/children/0/children/0");
				assert_eq!(ops.len(), 6);
			}
		}
		// out of an earlier top-level item into a later one: the later one's index is one less once it is out
		let mut d = doc();
		let mut ops = Vec::new();
		d.edit(&Edit::Move { id: "memo".into(), parent: Some("empty".into()), index: 0 }, true, &mut ops).unwrap();
		assert_eq!(ops[0], json!({"op":"test","path":"/children/1/id","value":"memo"}), "first, which item is meant");
		assert_eq!(ops[1], json!({"op":"test","path":"/children/2/id","value":"empty"}), "and which frame it goes into");
		assert_eq!(ops[3], json!({"op":"move","from":"/children/1","path":"/children/1/children/0"}));
		assert!(d.edit(&Edit::Move { id: "page".into(), parent: Some("title".into()), index: 0 }, true, &mut ops).is_err());
	}

	#[test]
	fn text_splices_and_their_undo() {
		let (d, ops) = check(&[Edit::Text { id: "memo".into(), path: vec!["content".into()], at: 3, del: 0, ins: " two".into() }, Edit::Text { id: "memo".into(), path: vec!["content".into()], at: 0, del: 3, ins: "1".into() }], false);
		assert_eq!(d.get("memo").unwrap().get("content"), Some(&json!("1 two")));
		assert_eq!(ops[0], json!({"op":"text","path":"/children/1/content","at":3,"del":0,"ins":" two"}));
	}

	#[test]
	fn a_drag_is_one_step_and_undo_survives_other_changes() {
		let mut d = doc();
		let mut h = History::default();
		let mut ops = Vec::new();
		h.open();
		for x in [1, 2, 3] {
			let undo = d.edit(&Edit::set("memo", "x", json!(x)), false, &mut ops).unwrap();
			h.record(undo);
		}
		h.close();
		// someone else puts an item in front and moves the memo's y
		d.apply_ops(&[json!({"op":"add","path":"/children/0","value":{"type":"text","id":"theirs"}}), json!({"op":"add","path":"/children/2/y","value":50})]).unwrap();
		ops.clear();
		fn step(h: &mut History, d: &mut Document, again: bool, ops: &mut Vec<Value>) -> bool {
			h.step(again, &mut |edit| d.edit(edit, false, ops))
		}
		assert!(step(&mut h, &mut d, false, &mut ops));
		assert_eq!(ops, vec![json!({"op":"test","path":"/children/2/id","value":"memo"}), json!({"op":"remove","path":"/children/2/x"})], "one step back, found by id at its new index");
		assert_eq!(d.get("memo").unwrap().get("y"), Some(&json!(50)));
		assert!(step(&mut h, &mut d, true, &mut ops));
		assert_eq!(d.get("memo").unwrap().get("x"), Some(&json!(3)));
		// an undo whose item is gone does nothing, and does not fail
		d.apply_ops(&[json!({"op":"remove","path":"/children/2"})]).unwrap();
		assert!(step(&mut h, &mut d, false, &mut ops));
		assert!(!h.can_undo());
	}

	#[test]
	fn numbers_are_written_plainly() {
		assert_eq!(num(3.0).to_string(), "3");
		assert_eq!(num(3.14159).to_string(), "3.14");
		assert_eq!(num(-0.0).to_string(), "0");
	}
}
