//! How a JSON state is held in a Loro document, and how one operation is applied to it there.
//!
//!   an object   a Loro map
//!   a list      a Loro movable list (an item can be replaced or moved without being a new item)
//!   a string    a Loro text where the field's merge rule is `text`, a plain value elsewhere
//!   the rest    plain values
//!
//! The whole state sits under one key of one root map, so a state that is not an object (a bare
//! string, a list) is held the same way as one that is.

use crate::patch::{index_of, normalize, segments, Op, PatchError, PatchResult};
use loro::{Container, LoroDoc, LoroMap, LoroMovableList, LoroText, LoroValue, UpdateOptions, ValueOrContainer};
use serde_json::{Map, Number, Value};

const ROOT: &str = "root";
const KEY: &str = "v";

/// Says whether the string at a path is held as a merging text.
pub type IsText<'a> = &'a dyn Fn(&str) -> bool;

fn lost(e: impl std::fmt::Display) -> PatchError {
	PatchError::invalid(format!("The document could not take that change: {e}"))
}

// ── JSON in ──────────────────────────────────────────────────────────────────

fn plain(v: &Value) -> LoroValue {
	match v {
		Value::Null => LoroValue::Null,
		Value::Bool(b) => (*b).into(),
		Value::Number(n) => match n.as_i64() {
			Some(i) => i.into(),
			None => n.as_f64().unwrap_or(0.0).into(),
		},
		Value::String(s) => s.as_str().into(),
		// lists and objects are held as containers, never as values (see `put_*`)
		Value::Array(_) | Value::Object(_) => LoroValue::Null,
	}
}

fn fill_map(map: &LoroMap, fields: &Map<String, Value>, path: &str, is_text: IsText) -> PatchResult<()> {
	for (key, child) in fields {
		put_key(map, key, child, &format!("{path}/{}", escape(key)), is_text)?;
	}
	Ok(())
}

fn fill_list(list: &LoroMovableList, items: &[Value], path: &str, is_text: IsText) -> PatchResult<()> {
	for (i, child) in items.iter().enumerate() {
		put_item(list, i, child, &format!("{path}/{i}"), is_text, false)?;
	}
	Ok(())
}

fn escape(key: &str) -> String {
	key.replace('~', "~0").replace('/', "~1")
}

/// Sets a key of a map to a JSON value, as the right kind of thing.
fn put_key(map: &LoroMap, key: &str, v: &Value, path: &str, is_text: IsText) -> PatchResult<()> {
	match v {
		Value::Object(fields) => fill_map(&map.insert_container(key, LoroMap::new()).map_err(lost)?, fields, path, is_text),
		Value::Array(items) => fill_list(&map.insert_container(key, LoroMovableList::new()).map_err(lost)?, items, path, is_text),
		Value::String(s) if is_text(path) => map.insert_container(key, LoroText::new()).map_err(lost)?.insert(0, s).map_err(lost),
		other => map.insert(key, plain(other)).map_err(lost),
	}
}

/// Inserts a JSON value at a place in a list, or sets the item already there (`replace`).
fn put_item(list: &LoroMovableList, at: usize, v: &Value, path: &str, is_text: IsText, replace: bool) -> PatchResult<()> {
	match v {
		Value::Object(fields) => {
			let map = if replace { list.set_container(at, LoroMap::new()) } else { list.insert_container(at, LoroMap::new()) }.map_err(lost)?;
			fill_map(&map, fields, path, is_text)
		}
		Value::Array(items) => {
			let inner = if replace { list.set_container(at, LoroMovableList::new()) } else { list.insert_container(at, LoroMovableList::new()) }.map_err(lost)?;
			fill_list(&inner, items, path, is_text)
		}
		Value::String(s) if is_text(path) => {
			let text = if replace { list.set_container(at, LoroText::new()) } else { list.insert_container(at, LoroText::new()) }.map_err(lost)?;
			text.insert(0, s).map_err(lost)
		}
		other => if replace { list.set(at, plain(other)) } else { list.insert(at, plain(other)) }.map_err(lost),
	}
}

/// Makes the whole state `v`.
pub fn put_root(doc: &LoroDoc, v: &Value, is_text: IsText) -> PatchResult<()> {
	put_key(&doc.get_map(ROOT), KEY, v, "", is_text)
}

// ── JSON out ─────────────────────────────────────────────────────────────────

pub fn to_json(v: &LoroValue) -> Value {
	match v {
		LoroValue::Null => Value::Null,
		LoroValue::Bool(b) => Value::Bool(*b),
		LoroValue::I64(i) => Value::Number((*i).into()),
		LoroValue::Double(f) => normalize(Number::from_f64(*f).map(Value::Number).unwrap_or(Value::Null)),
		LoroValue::String(s) => Value::String(s.to_string()),
		LoroValue::List(items) => Value::Array(items.iter().map(to_json).collect()),
		LoroValue::Map(fields) => {
			// a Loro map keeps no order of its own; sorted, the same state always reads the same
			let mut keys: Vec<&String> = fields.keys().collect();
			keys.sort();
			Value::Object(keys.into_iter().map(|k| (k.clone(), to_json(&fields[k]))).collect())
		}
		LoroValue::Binary(_) | LoroValue::Container(_) => Value::Null,
	}
}

/// The whole state as JSON (keys in sorted order: see `like`).
pub fn read_root(doc: &LoroDoc) -> Value {
	match doc.get_map(ROOT).get(KEY) {
		Some(held) => to_json(&held.get_deep_value()),
		None => Value::Null,
	}
}

/// `value` with its keys in the order `template` has them, new keys after: a file keeps the order
/// its writer gave it, though the document underneath has none.
pub fn like(value: Value, template: &Value) -> Value {
	match (value, template) {
		(Value::Object(mut fields), Value::Object(order)) => {
			let mut out = Map::new();
			for (key, shape) in order {
				if let Some(v) = fields.shift_remove(key) {
					out.insert(key.clone(), like(v, shape));
				}
			}
			out.extend(fields);
			Value::Object(out)
		}
		(Value::Array(items), Value::Array(shapes)) => Value::Array(items.into_iter().enumerate().map(|(i, v)| if let Some(shape) = shapes.get(i) { like(v, shape) } else { v }).collect()),
		(value, _) => value,
	}
}

// ── one operation, on the document ───────────────────────────────────────────

enum Held {
	Map(LoroMap),
	List(LoroMovableList),
	Text(LoroText),
	Plain(LoroValue),
}

fn held(found: Option<ValueOrContainer>) -> Option<Held> {
	Some(match found? {
		ValueOrContainer::Container(Container::Map(m)) => Held::Map(m),
		ValueOrContainer::Container(Container::MovableList(l)) => Held::List(l),
		ValueOrContainer::Container(Container::Text(t)) => Held::Text(t),
		ValueOrContainer::Container(_) => return None,
		ValueOrContainer::Value(v) => Held::Plain(v),
	})
}

fn step(from: &Held, seg: &str) -> Option<Held> {
	match from {
		Held::Map(m) => held(m.get(seg)),
		Held::List(l) => held(l.get(index_of(seg)?)),
		_ => None,
	}
}

/// Is the thing at a path held as a merging text?
pub fn is_held_text(doc: &LoroDoc, path: &str) -> bool {
	let Ok(segs) = segments(path) else { return false };
	let mut at = Held::Map(doc.get_map(ROOT));
	for seg in std::iter::once(KEY.to_string()).chain(segs) {
		match step(&at, &seg) {
			Some(next) => at = next,
			None => return false,
		}
	}
	matches!(at, Held::Text(_))
}

fn splice_text(text: &LoroText, at: usize, del: usize, ins: &str) -> PatchResult<()> {
	let len = text.len_utf16();
	let at = at.min(len);
	let del = del.min(len - at);
	text.splice_utf16(at, del, ins).map_err(lost)
}

/// Applies one operation to the document. The caller has already applied it to the plain JSON state,
/// so a path that does not exist was refused there; an error here means the two fell apart, and the
/// caller rebuilds the document from the state.
pub fn apply(doc: &LoroDoc, op: &Op, is_text: IsText) -> PatchResult<()> {
	if let Op::Test { .. } = op {
		return Ok(());
	}
	if let Op::Move { from, path } = op {
		return move_item(doc, from, path, is_text);
	}
	let path = op.path();
	let mut segs = vec![KEY.to_string()];
	segs.extend(segments(path)?);
	let (last, above) = segs.split_last().expect("there is always the root key");
	let mut parent = Held::Map(doc.get_map(ROOT));
	for seg in above {
		parent = step(&parent, seg).ok_or_else(|| lost(format!("nothing at {path}")))?;
	}
	match (&parent, op) {
		(Held::Map(map), Op::Add { value, .. }) => put_key(map, last, value, path, is_text),
		(Held::Map(map), Op::Replace { value, .. }) => match (held(map.get(last)), value) {
			// a merging text takes a new whole string as the edits that make it, so typing made
			// meanwhile elsewhere in it stays
			(Some(Held::Text(text)), Value::String(s)) => text.update(s, UpdateOptions::default()).map_err(lost),
			_ => put_key(map, last, value, path, is_text),
		},
		(Held::Map(map), Op::Remove { .. }) => map.delete(last).map_err(lost),
		(Held::List(list), Op::Add { value, .. }) => {
			let at = if last == "-" { list.len() } else { index_of(last).ok_or_else(|| lost(format!("no place {last}")))? };
			put_item(list, at.min(list.len()), value, path, is_text, false)
		}
		(Held::List(list), Op::Replace { value, .. }) => {
			let at = index_of(last).filter(|i| *i < list.len()).ok_or_else(|| lost(format!("no item {last}")))?;
			match (held(list.get(at)), value) {
				(Some(Held::Text(text)), Value::String(s)) => text.update(s, UpdateOptions::default()).map_err(lost),
				_ => put_item(list, at, value, path, is_text, true),
			}
		}
		(Held::List(list), Op::Remove { .. }) => {
			let at = index_of(last).filter(|i| *i < list.len()).ok_or_else(|| lost(format!("no item {last}")))?;
			list.delete(at, 1).map_err(lost)
		}
		(_, Op::Text { at, del, ins, .. }) => {
			let target = step(&parent, last).ok_or_else(|| lost(format!("nothing at {path}")))?;
			match target {
				Held::Text(text) => splice_text(&text, *at, *del, ins),
				// a string that is a plain value is replaced by its new self
				Held::Plain(LoroValue::String(s)) => {
					let next = Value::String(crate::patch::splice16(&s, *at, *del, ins)?);
					match &parent {
						Held::Map(map) => put_key(map, last, &next, path, &|_| false),
						Held::List(list) => put_item(list, index_of(last).unwrap_or(0), &next, path, &|_| false, true),
						_ => Err(lost("text outside a map or a list")),
					}
				}
				_ => Err(lost(format!("{path} is not text"))),
			}
		}
		_ => Err(lost(format!("{} cannot be applied at {path}", op.name()))),
	}
}

/// A move inside one list keeps the item itself (so a change made to it meanwhile follows it); any
/// other move takes the value out and puts it in again.
fn move_item(doc: &LoroDoc, from: &str, to: &str, is_text: IsText) -> PatchResult<()> {
	if from == to {
		return Ok(());
	}
	let (a, b) = (segments(from)?, segments(to)?);
	if let (Some((a_last, a_above)), Some((b_last, b_above))) = (a.split_last(), b.split_last()) {
		if a_above == b_above {
			let mut parent = Held::Map(doc.get_map(ROOT));
			for seg in std::iter::once(&KEY.to_string()).chain(a_above) {
				parent = step(&parent, seg).ok_or_else(|| lost(format!("nothing at {from}")))?;
			}
			if let Held::List(list) = &parent {
				let source = index_of(a_last).filter(|i| *i < list.len()).ok_or_else(|| lost(format!("no item {a_last}")))?;
				// the place is counted after the item was taken out, as JSON Patch counts it
				let target = if b_last == "-" { list.len() - 1 } else { index_of(b_last).ok_or_else(|| lost(format!("no place {b_last}")))?.min(list.len() - 1) };
				return list.mov(source, target).map_err(lost);
			}
		}
	}
	let mut at = Held::Map(doc.get_map(ROOT));
	for seg in std::iter::once(KEY.to_string()).chain(a) {
		at = step(&at, &seg).ok_or_else(|| lost(format!("nothing at {from}")))?;
	}
	let value = match &at {
		Held::Map(m) => to_json(&m.get_deep_value()),
		Held::List(l) => to_json(&l.get_deep_value()),
		Held::Text(t) => Value::String(t.to_string()),
		Held::Plain(v) => to_json(v),
	};
	apply(doc, &Op::Remove { path: from.to_string(), list: None }, is_text)?;
	apply(doc, &Op::Add { path: to.to_string(), value, list: None }, is_text)
}
