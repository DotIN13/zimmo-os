//! Changes to a file's state: JSON Patch operations, and how a change made on an old revision is
//! carried past what happened since (spec §2.1).
//!
//! An operation is one of JSON Patch's `add`, `remove`, `replace`, `test`, `move`, or ours, `text`: a
//! splice inside a string, `{ op: "text", path, at, del, ins }`. Positions in a text are counted in
//! UTF-16 units, as a browser counts them, since that is where they are typed.
//!
//! This module is the plain JSON half: it knows nothing of the merging document. `rebase` is the
//! Core's referee: it says where a change made on an old revision now points, and when two changes
//! truly clash under a field's rule.

use serde_json::{Map, Value};

/// A refusal the caller hands back as it is: `stale_rev` (a true clash) or `invalid_state`.
#[derive(Debug, Clone, PartialEq)]
pub struct PatchError {
	pub code: &'static str,
	pub message: String,
}

impl PatchError {
	pub fn stale(message: impl Into<String>) -> Self {
		Self { code: "stale_rev", message: message.into() }
	}
	pub fn invalid(message: impl Into<String>) -> Self {
		Self { code: "invalid_state", message: message.into() }
	}
}

impl std::fmt::Display for PatchError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "{}: {}", self.code, self.message)
	}
}
impl std::error::Error for PatchError {}

pub type PatchResult<T> = Result<T, PatchError>;

/// One operation. `list: Some(false)` on an add or a remove marks a numeric key of an object, so a
/// later merge does not take it for a place in a list (see `annotate`).
#[derive(Debug, Clone, PartialEq)]
pub enum Op {
	Add { path: String, value: Value, list: Option<bool> },
	Remove { path: String, list: Option<bool> },
	Replace { path: String, value: Value },
	Test { path: String, value: Option<Value> },
	Text { path: String, at: usize, del: usize, ins: String },
	Move { from: String, path: String },
}

impl Op {
	pub fn path(&self) -> &str {
		match self {
			Op::Add { path, .. } | Op::Remove { path, .. } | Op::Replace { path, .. } | Op::Test { path, .. } | Op::Text { path, .. } | Op::Move { path, .. } => path,
		}
	}

	fn with_path(&self, new: String) -> Op {
		let mut op = self.clone();
		match &mut op {
			Op::Add { path, .. } | Op::Remove { path, .. } | Op::Replace { path, .. } | Op::Test { path, .. } | Op::Text { path, .. } | Op::Move { path, .. } => *path = new,
		}
		op
	}

	pub fn name(&self) -> &'static str {
		match self {
			Op::Add { .. } => "add",
			Op::Remove { .. } => "remove",
			Op::Replace { .. } => "replace",
			Op::Test { .. } => "test",
			Op::Text { .. } => "text",
			Op::Move { .. } => "move",
		}
	}

	/// Reads an operation as an app or an agent sent it. What is left out takes the value a browser
	/// would give it (`at` 0, `del` 0, `ins` ""), and numbers are normalised (see `normalize`).
	pub fn from_value(v: &Value) -> PatchResult<Op> {
		let o = v.as_object().ok_or_else(|| PatchError::invalid("An operation is an object with op and path"))?;
		let name = o.get("op").and_then(Value::as_str).unwrap_or("");
		let path = match o.get("path") {
			Some(Value::String(s)) => s.clone(),
			None | Some(Value::Null) => String::new(),
			Some(_) => return Err(PatchError::invalid("An operation's path is a string")),
		};
		let value = || o.get("value").cloned().map(normalize);
		let count = |key: &str| o.get(key).and_then(Value::as_f64).map(|n| if n.is_finite() && n > 0.0 { n as usize } else { 0 }).unwrap_or(0);
		let list = o.get("list").and_then(Value::as_bool);
		Ok(match name {
			"add" => Op::Add { path, value: value().unwrap_or(Value::Null), list },
			"remove" => Op::Remove { path, list },
			"replace" => Op::Replace { path, value: value().unwrap_or(Value::Null) },
			"test" => Op::Test { path, value: value() },
			"text" => Op::Text { path, at: count("at"), del: count("del"), ins: o.get("ins").and_then(Value::as_str).unwrap_or("").to_string() },
			"move" => Op::Move { from: o.get("from").and_then(Value::as_str).ok_or_else(|| PatchError::invalid("A move names where from"))?.to_string(), path },
			other => return Err(PatchError::invalid(format!("Unknown operation \"{other}\""))),
		})
	}

	pub fn list_from_value(v: &Value) -> PatchResult<Vec<Op>> {
		v.as_array().ok_or_else(|| PatchError::invalid("Operations come as a list"))?.iter().map(Op::from_value).collect()
	}

	pub fn to_value(&self) -> Value {
		let mut o = Map::new();
		o.insert("op".into(), self.name().into());
		match self {
			Op::Add { path, value, list } => {
				o.insert("path".into(), path.clone().into());
				o.insert("value".into(), value.clone());
				if let Some(l) = list {
					o.insert("list".into(), (*l).into());
				}
			}
			Op::Remove { path, list } => {
				o.insert("path".into(), path.clone().into());
				if let Some(l) = list {
					o.insert("list".into(), (*l).into());
				}
			}
			Op::Replace { path, value } => {
				o.insert("path".into(), path.clone().into());
				o.insert("value".into(), value.clone());
			}
			Op::Test { path, value } => {
				o.insert("path".into(), path.clone().into());
				if let Some(v) = value {
					o.insert("value".into(), v.clone());
				}
			}
			Op::Text { path, at, del, ins } => {
				o.insert("path".into(), path.clone().into());
				o.insert("at".into(), (*at).into());
				o.insert("del".into(), (*del).into());
				o.insert("ins".into(), ins.clone().into());
			}
			Op::Move { from, path } => {
				o.insert("from".into(), from.clone().into());
				o.insert("path".into(), path.clone().into());
			}
		}
		Value::Object(o)
	}

	pub fn list_to_value(ops: &[Op]) -> Value {
		Value::Array(ops.iter().map(Op::to_value).collect())
	}
}

/// One spelling for each number, so two states that mean the same compare equal: a whole number that
/// arrived as a float (`3.0`, as some writers put it on disk) becomes the integer a browser would
/// send. Applied to everything that comes in from outside.
pub fn normalize(v: Value) -> Value {
	match v {
		Value::Number(n) => {
			if let Some(f) = n.as_f64().filter(|_| n.is_f64()) {
				if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
					return Value::Number((f as i64).into());
				}
			}
			Value::Number(n)
		}
		Value::Array(a) => Value::Array(a.into_iter().map(normalize).collect()),
		Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, normalize(v))).collect()),
		other => other,
	}
}

// ── paths ────────────────────────────────────────────────────────────────────

/// "/items/2/done" → ["items", "2", "done"]; "" is the root.
pub fn segments(path: &str) -> PatchResult<Vec<String>> {
	if path.is_empty() {
		return Ok(vec![]);
	}
	if !path.starts_with('/') {
		return Err(PatchError::invalid(format!("A path starts with \"/\": {path}")));
	}
	Ok(path[1..].split('/').map(|s| s.replace("~1", "/").replace("~0", "~")).collect())
}

pub fn pointer<S: AsRef<str>>(segs: &[S]) -> String {
	segs.iter().map(|s| format!("/{}", s.as_ref().replace('~', "~0").replace('/', "~1"))).collect()
}

/// A place in a list as a path writes it: digits only.
pub(crate) fn index_of(seg: &str) -> Option<usize> {
	if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
		return None;
	}
	seg.parse().ok()
}

pub fn value_at<'a>(state: &'a Value, path: &str) -> Option<&'a Value> {
	let mut at = state;
	for seg in segments(path).ok()? {
		at = match at {
			Value::Object(o) => o.get(&seg)?,
			Value::Array(a) => a.get(index_of(&seg)?)?,
			_ => return None,
		};
	}
	Some(at)
}

// ── text, counted as a browser counts it ─────────────────────────────────────

pub fn len16(s: &str) -> usize {
	s.encode_utf16().count()
}

/// Splices a string at UTF-16 positions, clamped to its length. A position inside a character that
/// takes two units (an emoji) is refused: a string here cannot hold half of one, and the bridge
/// never sends such a position.
pub fn splice16(text: &str, at: usize, del: usize, ins: &str) -> PatchResult<String> {
	let units: Vec<u16> = text.encode_utf16().collect();
	let at = at.min(units.len());
	let end = at.saturating_add(del).min(units.len());
	for cut in [at, end] {
		if cut > 0 && cut < units.len() && HIGH.contains(&units[cut - 1]) && LOW.contains(&units[cut]) {
			return Err(PatchError::invalid(format!("A text change may not cut a character in two (position {cut})")));
		}
	}
	let mut out: Vec<u16> = Vec::with_capacity(units.len() + ins.len());
	out.extend_from_slice(&units[..at]);
	out.extend(ins.encode_utf16());
	out.extend_from_slice(&units[end..]);
	Ok(String::from_utf16_lossy(&out))
}

fn slice16(text: &str, from: usize, to: usize) -> String {
	let units: Vec<u16> = text.encode_utf16().collect();
	let from = from.min(units.len());
	let to = to.clamp(from, units.len());
	String::from_utf16_lossy(&units[from..to])
}

const HIGH: std::ops::RangeInclusive<u16> = 0xD800..=0xDBFF;
const LOW: std::ops::RangeInclusive<u16> = 0xDC00..=0xDFFF;

/// The smallest splice that turns `before` into `after`. It never cuts a character in two.
pub fn text_diff(path: &str, before: &str, after: &str) -> Op {
	let a: Vec<u16> = before.encode_utf16().collect();
	let b: Vec<u16> = after.encode_utf16().collect();
	let max = a.len().min(b.len());
	let mut start = 0;
	while start < max && a[start] == b[start] {
		start += 1;
	}
	if start > 0 && HIGH.contains(&a[start - 1]) {
		start -= 1;
	}
	let mut end = 0;
	while end < max - start && a[a.len() - 1 - end] == b[b.len() - 1 - end] {
		end += 1;
	}
	if end > 0 && LOW.contains(&a[a.len() - end]) {
		end -= 1;
	}
	Op::Text { path: path.to_string(), at: start, del: a.len() - start - end, ins: String::from_utf16_lossy(&b[start..b.len() - end]) }
}

// ── applying ─────────────────────────────────────────────────────────────────

/// Applies operations to a state and returns the new state; the old one is left as it was.
pub fn apply_ops(state: &Value, ops: &[Op]) -> PatchResult<Value> {
	let mut next = state.clone();
	for op in ops {
		apply_one(&mut next, op)?;
	}
	Ok(next)
}

/// Where a path ends: the thing that holds its last step, and that step.
enum Slot<'a> {
	Key(&'a mut Map<String, Value>, String),
	Index(&'a mut Vec<Value>, usize),
}

fn slot<'a>(state: &'a mut Value, path: &str, segs: &[String]) -> PatchResult<Slot<'a>> {
	let nothing = || PatchError::invalid(format!("Nothing at {path} to change"));
	let (key, above) = segs.split_last().expect("the root has no slot");
	let mut parent = state;
	for seg in above {
		parent = match parent {
			Value::Object(o) => o.get_mut(seg).ok_or_else(nothing)?,
			Value::Array(a) => index_of(seg).and_then(|i| a.get_mut(i)).ok_or_else(nothing)?,
			_ => return Err(nothing()),
		};
	}
	match parent {
		Value::Object(o) => Ok(Slot::Key(o, key.clone())),
		Value::Array(a) => {
			let index = if key == "-" { Some(a.len()) } else { index_of(key) };
			match index {
				Some(i) if i <= a.len() => Ok(Slot::Index(a, i)),
				_ => Err(PatchError::invalid(format!("No item {key} in the list at {path}"))),
			}
		}
		_ => Err(nothing()),
	}
}

pub fn apply_one(state: &mut Value, op: &Op) -> PatchResult<()> {
	let path = op.path();
	let segs = segments(path)?;
	match op {
		Op::Test { value, .. } => {
			if value_at(state, path) != value.as_ref() {
				let at = if path.is_empty() { "/" } else { path };
				return Err(PatchError::stale(format!("The value at {at} is not what the change expected")));
			}
			return Ok(());
		}
		Op::Move { from, .. } => {
			let moved = value_at(state, from).cloned().ok_or_else(|| PatchError::invalid(format!("Nothing at {from} to move")))?;
			if path == from {
				return Ok(());
			}
			if path.starts_with(&format!("{from}/")) {
				return Err(PatchError::invalid(format!("{from} cannot be moved into itself")));
			}
			apply_one(state, &Op::Remove { path: from.clone(), list: None })?;
			return apply_one(state, &Op::Add { path: path.to_string(), value: moved, list: None });
		}
		_ => {}
	}
	if segs.is_empty() {
		return match op {
			Op::Replace { value, .. } | Op::Add { value, .. } => {
				*state = value.clone();
				Ok(())
			}
			Op::Text { at, del, ins, .. } => {
				let text = state.as_str().ok_or_else(|| PatchError::invalid("/ is not text"))?;
				*state = Value::String(splice16(text, *at, *del, ins)?);
				Ok(())
			}
			_ => Err(PatchError::invalid(format!("Cannot {} the whole state", op.name()))),
		};
	}
	match (slot(state, path, &segs)?, op) {
		(Slot::Key(o, key), Op::Add { value, .. }) => {
			o.insert(key, value.clone());
		}
		(Slot::Index(a, i), Op::Add { value, .. }) => a.insert(i, value.clone()),
		(Slot::Key(o, key), Op::Replace { value, .. }) => {
			let held = o.get_mut(&key).ok_or_else(|| PatchError::invalid(format!("Nothing at {path} to replace")))?;
			*held = value.clone();
		}
		(Slot::Index(a, i), Op::Replace { value, .. }) => {
			let held = a.get_mut(i).ok_or_else(|| PatchError::invalid(format!("Nothing at {path} to replace")))?;
			*held = value.clone();
		}
		(Slot::Key(o, key), Op::Remove { .. }) => {
			// shift_remove keeps the order of the keys that stay, as deleting a key does in a browser
			o.shift_remove(&key).ok_or_else(|| PatchError::invalid(format!("Nothing at {path} to remove")))?;
		}
		(Slot::Index(a, i), Op::Remove { .. }) => {
			if i >= a.len() {
				return Err(PatchError::invalid(format!("Nothing at {path} to remove")));
			}
			a.remove(i);
		}
		(found, Op::Text { at, del, ins, .. }) => {
			let held = match found {
				Slot::Key(o, key) => o.get_mut(&key),
				Slot::Index(a, i) => a.get_mut(i),
			};
			match held {
				Some(Value::String(s)) => *s = splice16(s, *at, *del, ins)?,
				_ => return Err(PatchError::invalid(format!("{path} is not text"))),
			}
		}
		(_, Op::Test { .. } | Op::Move { .. }) => unreachable!("handled above"),
	}
	Ok(())
}

// ── carrying a change past what happened since ───────────────────────────────
//
// `incoming` was written against the state at its base revision; `since` are the operations applied
// after it, in order. Each field's merge rule decides what happens (spec §2.1):
//   path    changes to different paths both apply; the same path is a clash
//   last    the later change wins, the earlier one stays in history
//   text    concurrent splices in one string both apply
//   reject  a change made on an old revision is refused
// A clash is `stale_rev`; the caller returns the current state with it.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rule {
	Path,
	Last,
	Text,
	Reject,
}

impl Rule {
	pub fn parse(s: &str) -> Rule {
		match s {
			"last" => Rule::Last,
			"text" => Rule::Text,
			"reject" => Rule::Reject,
			_ => Rule::Path,
		}
	}
}

/// One operation of a change, carried to the current revision.
#[derive(Debug, Clone, PartialEq)]
pub struct Carried {
	/// As it applies to the state at the base revision (a whole-string replace of a `text` field
	/// has become the splice that makes it).
	pub at_base: Op,
	/// As it applies now: its place in a list moved past inserts and removals, its splice past
	/// splices made meanwhile.
	pub now: Op,
	/// A splice in a `text` field that others spliced meanwhile: the merging document places it
	/// better than arithmetic can, from `at_base` (see `Doc::merge`).
	pub typed_together: bool,
}

pub fn rebase(incoming: &[Op], since: &[Op], rule_of: &dyn Fn(&str) -> Rule, base_state: &Value) -> PatchResult<Vec<Carried>> {
	// a move among what happened since is, for places in lists, a removal and then an insert
	let since: Vec<Op> = since
		.iter()
		.flat_map(|o| match o {
			Op::Move { from, path } => vec![Op::Remove { path: from.clone(), list: None }, Op::Add { path: path.clone(), value: Value::Null, list: None }],
			other => vec![other.clone()],
		})
		.collect();
	let mut out = Vec::new();
	for op in incoming {
		if let Op::Move { from, path } = op {
			// both ends of a move are carried; if what it moves is gone, so is the move
			let taken = carry(&Op::Remove { path: from.clone(), list: None }, &since, rule_of(from), base_state)?;
			let put = carry(&Op::Add { path: path.clone(), value: Value::Null, list: None }, &since, rule_of(path), base_state)?;
			if let (Some(taken), Some(put)) = (taken, put) {
				out.push(Carried { at_base: op.clone(), now: Op::Move { from: taken.now.path().to_string(), path: put.now.path().to_string() }, typed_together: false });
			}
			continue;
		}
		if let Some(carried) = carry(op, &since, rule_of(op.path()), base_state)? {
			out.push(carried);
		}
	}
	Ok(out)
}

fn carry(op: &Op, since: &[Op], rule: Rule, base_state: &Value) -> PatchResult<Option<Carried>> {
	let mut op = op.clone();
	if rule == Rule::Text {
		if let Op::Replace { path, value: Value::String(after) } = &op {
			if let Some(Value::String(before)) = value_at(base_state, path) {
				op = text_diff(path, before, after);
			}
		}
	}
	let at_base = op.clone();
	let named = |p: &str| if p.is_empty() { "The file".to_string() } else { p.to_string() };
	if !since.is_empty() && rule == Rule::Reject {
		return Err(PatchError::stale(format!("{} changed since the revision you read; read it again", named(op.path()))));
	}
	let mut typed_together = false;
	for other in since {
		match shift_for_list(&op, other) {
			Some(moved) => op = moved,
			None => {
				// what this change pointed at was removed meanwhile
				if matches!(op, Op::Remove { .. }) {
					return Ok(None);
				}
				return Err(PatchError::stale(format!("{} was removed by another change", op.path())));
			}
		}
		let how = overlap(op.path(), other.path());
		if how == Overlap::None {
			continue;
		}
		if rule == Rule::Text && how == Overlap::Same {
			if let (Op::Text { .. }, Op::Text { .. }) = (&op, other) {
				op = shift_splice(&op, other);
				typed_together = true;
				continue;
			}
		}
		if how == Overlap::Under && !matches!(other, Op::Text { .. } | Op::Test { .. }) {
			return Err(PatchError::stale(format!("{} was replaced by another change", named(other.path()))));
		}
		if rule == Rule::Last {
			continue;
		}
		if is_list_insert(&op, other) {
			continue;
		}
		return Err(PatchError::stale(format!("{} was changed by someone else too", named(op.path()))));
	}
	Ok(Some(Carried { at_base, now: op, typed_together }))
}

#[derive(PartialEq)]
enum Overlap {
	Same,
	Under,
	Over,
	None,
}

/// How two paths relate: the same, `a` inside `b` (under), `b` inside `a` (over), or apart.
fn overlap(a: &str, b: &str) -> Overlap {
	if a == b {
		Overlap::Same
	} else if b.is_empty() || a.starts_with(&format!("{b}/")) {
		Overlap::Under
	} else if a.is_empty() || b.starts_with(&format!("{a}/")) {
		Overlap::Over
	} else {
		Overlap::None
	}
}

// Two inserts into one list are different items, never a clash, though their paths can be equal.
fn is_list_insert(op: &Op, other: &Op) -> bool {
	let (Op::Add { path: a, .. }, Op::Add { path: b, .. }) = (op, other) else { return false };
	let last = a.rsplit('/').next().unwrap_or("");
	a == b && (last == "-" || index_of(last).is_some())
}

/// `other` inserted into or removed from a list; move `op`'s place in that list to match. None when
/// the item `op` points at is the one that was removed.
fn shift_for_list(op: &Op, other: &Op) -> Option<Op> {
	let (their_path, added) = match other {
		Op::Add { path, list, .. } if *list != Some(false) => (path, true),
		Op::Remove { path, list } if *list != Some(false) => (path, false),
		_ => return Some(op.clone()),
	};
	let Ok(theirs) = segments(their_path) else { return Some(op.clone()) };
	let Some(their_index) = theirs.last().and_then(|s| index_of(s)) else { return Some(op.clone()) };
	let Ok(mut mine) = segments(op.path()) else { return Some(op.clone()) };
	if mine.len() < theirs.len() || mine[..theirs.len() - 1] != theirs[..theirs.len() - 1] {
		return Some(op.clone());
	}
	let slot = theirs.len() - 1;
	let Some(my_index) = index_of(&mine[slot]) else { return Some(op.clone()) }; // "-" stays the end
	let mut next = my_index;
	if added {
		let same_list_insert = matches!(op, Op::Add { .. }) && mine.len() == theirs.len();
		if their_index < my_index || (their_index == my_index && !same_list_insert) {
			next += 1;
		}
	} else if their_index < my_index {
		next -= 1;
	} else if their_index == my_index {
		return None;
	}
	if next == my_index {
		return Some(op.clone());
	}
	mine[slot] = next.to_string();
	Some(op.with_path(pointer(&mine)))
}

/// Moves splice `a` past splice `b`, which was applied first to the same string.
fn shift_splice(a: &Op, b: &Op) -> Op {
	let (Op::Text { path, at, del, ins }, Op::Text { at: b_at, del: b_del, ins: b_ins, .. }) = (a, b) else { return a.clone() };
	let (at, del, b_at, b_del) = (*at as i64, *del as i64, *b_at as i64, *b_del as i64);
	let (a_end, b_end) = (at + del, b_at + b_del);
	let grown = len16(b_ins) as i64 - b_del;
	let (at, del) = if b_end <= at {
		(at + grown, del)
	} else if b_at >= a_end {
		(at, del)
	} else {
		// the two ranges overlap: what `b` already deleted is not deleted twice
		let shared = a_end.min(b_end) - at.max(b_at);
		if at < b_at && a_end > b_end {
			(at, del + grown)
		} else if at < b_at {
			(at, del - shared)
		} else {
			(b_at + len16(b_ins) as i64, del - shared)
		}
	};
	Op::Text { path: path.clone(), at: at.max(0) as usize, del: del.max(0) as usize, ins: ins.clone() }
}

/// Marks an add or a remove whose last step is a key of an object, so later merges know a numeric
/// key from a place in a list.
pub fn annotate(state: &Value, ops: &[Op]) -> Vec<Op> {
	let mut at = state.clone();
	ops.iter()
		.map(|op| {
			let marked = match op {
				Op::Add { path, value, .. } if !in_list(&at, path) => Op::Add { path: path.clone(), value: value.clone(), list: Some(false) },
				Op::Remove { path, .. } if !in_list(&at, path) => Op::Remove { path: path.clone(), list: Some(false) },
				Op::Add { path, value, .. } => Op::Add { path: path.clone(), value: value.clone(), list: None },
				Op::Remove { path, .. } => Op::Remove { path: path.clone(), list: None },
				other => other.clone(),
			};
			let _ = apply_one(&mut at, op);
			marked
		})
		.collect()
}

fn in_list(state: &Value, path: &str) -> bool {
	let Ok(segs) = segments(path) else { return false };
	if segs.is_empty() {
		return true; // the root: nothing to mark
	}
	matches!(value_at(state, &pointer(&segs[..segs.len() - 1])), Some(Value::Array(_)))
}

/// The operations that take back `ops`, given the state they were applied to. Committed against the
/// revision the change made, the usual rules carry the undo past whatever happened since.
pub fn inverse(state_before: &Value, ops: &[Op]) -> PatchResult<Vec<Op>> {
	let mut out: Vec<Op> = Vec::new();
	let mut state = state_before.clone();
	for op in ops {
		let before = value_at(&state, op.path()).cloned();
		match op {
			Op::Replace { path, .. } => out.insert(0, Op::Replace { path: path.clone(), value: before.unwrap_or(Value::Null) }),
			Op::Remove { path, .. } => out.insert(0, Op::Add { path: path.clone(), value: before.unwrap_or(Value::Null), list: None }),
			Op::Text { path, at, del, ins } => {
				let was = before.as_ref().and_then(Value::as_str).unwrap_or("");
				out.insert(0, Op::Text { path: path.clone(), at: *at, del: len16(ins), ins: slice16(was, *at, at + del) });
			}
			Op::Add { path, .. } => {
				let segs = segments(path)?;
				let parent = if segs.is_empty() { None } else { value_at(&state, &pointer(&segs[..segs.len() - 1])) };
				if let Some(Value::Array(list)) = parent {
					let last = segs.last().expect("a list has a place");
					let place = if last == "-" { list.len().to_string() } else { last.clone() };
					let mut at = segs[..segs.len() - 1].to_vec();
					at.push(place);
					out.insert(0, Op::Remove { path: pointer(&at), list: None });
				} else {
					match before {
						None => out.insert(0, Op::Remove { path: path.clone(), list: None }),
						Some(was) => out.insert(0, Op::Replace { path: path.clone(), value: was }),
					}
				}
			}
			Op::Move { from, path } => out.insert(0, Op::Move { from: path.clone(), path: from.clone() }),
			Op::Test { .. } => {}
		}
		apply_one(&mut state, op)?;
	}
	Ok(out)
}

/// The operations that turn `a` into `b`, as small as is cheap to find: fields one by one, a string
/// that `is_text` as a splice, a list by what its ends share.
pub fn diff(a: &Value, b: &Value, is_text: &dyn Fn(&str) -> bool) -> Vec<Op> {
	let mut out = Vec::new();
	diff_at(a, b, "", is_text, &mut out);
	out
}

fn diff_at(a: &Value, b: &Value, path: &str, is_text: &dyn Fn(&str) -> bool, out: &mut Vec<Op>) {
	if a == b {
		return;
	}
	let child = |seg: &str| format!("{path}/{}", seg.replace('~', "~0").replace('/', "~1"));
	match (a, b) {
		(Value::Object(x), Value::Object(y)) => {
			for key in x.keys().filter(|k| !y.contains_key(*k)) {
				out.push(Op::Remove { path: child(key), list: Some(false) });
			}
			for (key, after) in y {
				match x.get(key) {
					None => out.push(Op::Add { path: child(key), value: after.clone(), list: Some(false) }),
					Some(before) => diff_at(before, after, &child(key), is_text, out),
				}
			}
		}
		(Value::String(x), Value::String(y)) if is_text(path) => out.push(text_diff(path, x, y)),
		(Value::Array(x), Value::Array(y)) => {
			let max = x.len().min(y.len());
			let mut head = 0;
			while head < max && x[head] == y[head] {
				head += 1;
			}
			let mut tail = 0;
			while tail < max - head && x[x.len() - 1 - tail] == y[y.len() - 1 - tail] {
				tail += 1;
			}
			let (gone, come) = (&x[head..x.len() - tail], &y[head..y.len() - tail]);
			if gone.len() == come.len() {
				for (i, (before, after)) in gone.iter().zip(come).enumerate() {
					diff_at(before, after, &child(&(head + i).to_string()), is_text, out);
				}
			} else {
				for i in (0..gone.len()).rev() {
					out.push(Op::Remove { path: child(&(head + i).to_string()), list: None });
				}
				for (i, value) in come.iter().enumerate() {
					out.push(Op::Add { path: child(&(head + i).to_string()), value: value.clone(), list: None });
				}
			}
		}
		_ => out.push(Op::Replace { path: path.to_string(), value: b.clone() }),
	}
}
