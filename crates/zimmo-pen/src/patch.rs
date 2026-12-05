//! Operations that pass each other: what an operation written on one state means once another
//! operation has been applied first.
//!
//! The Core merges a change made on an old revision by moving its list indices past the inserts and
//! removals that happened since, and by shifting text splices past each other. This page does the
//! same sum from its own side: a change of someone else's arrives while changes made here are still
//! on their way, so it is read past those before it is applied here ([`pass`]), and those are read
//! past it before they leave ([`pass`] the other way round). Both sides then hold the same state.

use serde_json::{Value, json};

use crate::doc::{pointer, segments};

fn kind(op: &Value) -> &str {
	op.get("op").and_then(Value::as_str).unwrap_or("")
}

fn path(op: &Value) -> &str {
	op.get("path").and_then(Value::as_str).unwrap_or("")
}

fn with_path(op: &Value, key: &str, segs: &[String]) -> Value {
	let mut next = op.clone();
	next[key] = Value::String(pointer(segs));
	next
}

/// How two paths relate.
#[derive(PartialEq, Debug)]
enum Overlap {
	Same,
	/// The first is inside the second.
	Under,
	/// The second is inside the first.
	Over,
	None,
}

fn overlap(a: &str, b: &str) -> Overlap {
	if a == b {
		Overlap::Same
	} else if b.is_empty() || (a.starts_with(b) && a.as_bytes().get(b.len()) == Some(&b'/')) {
		Overlap::Under
	} else if a.is_empty() || (b.starts_with(a) && b.as_bytes().get(a.len()) == Some(&b'/')) {
		Overlap::Over
	} else {
		Overlap::None
	}
}

/// A list entry's index in a path, when its last step is one.
fn list_step(segs: &[String]) -> Option<usize> {
	segs.last()?.parse().ok()
}

/// One path of `op` (`path` or `from`) read past a list insert, removal or move made by `other`.
/// `None`: the entry it points at was removed.
fn shift_path(mine: &mut Vec<String>, inserting: bool, other: &Value, wins_tie: bool) -> Option<()> {
	let moved: Vec<(bool, Vec<String>)> = match kind(other) {
		"add" => vec![(true, segments(path(other)).ok()?)],
		"remove" => vec![(false, segments(path(other)).ok()?)],
		"move" => {
			let from = segments(other.get("from").and_then(Value::as_str).unwrap_or("")).ok()?;
			let to = segments(path(other)).ok()?;
			// what this points at went with the move: it is found at the new place
			if list_step(&from).is_some() && mine.len() >= from.len() && mine[..from.len()] == from[..] && !(inserting && mine.len() == from.len()) {
				let mut next = to;
				next.extend_from_slice(&mine[from.len()..]);
				*mine = next;
				return Some(());
			}
			vec![(false, from), (true, to)]
		}
		_ => return Some(()),
	};
	for (added, theirs) in moved {
		let Some(their_index) = list_step(&theirs) else { continue };
		if mine.len() < theirs.len() || mine[..theirs.len() - 1] != theirs[..theirs.len() - 1] {
			continue;
		}
		let slot = theirs.len() - 1;
		let Ok(my_index) = mine[slot].parse::<usize>() else { continue };
		let here = inserting && mine.len() == theirs.len();
		if added {
			if their_index < my_index || (their_index == my_index && !(here && wins_tie)) {
				mine[slot] = (my_index + 1).to_string();
			}
		} else if their_index < my_index {
			mine[slot] = (my_index - 1).to_string();
		} else if their_index == my_index && !here {
			return None;
		}
	}
	Some(())
}

/// Splice `a` read past splice `b`, which was applied first to the same string. Two insertions at
/// one place keep the order the Core gives them: the earlier change's words come first, so with
/// `a_first` (`a` is the earlier change, read past a later one of ours) `a` stays where it is.
fn shift_splice(a: &Value, b: &Value, a_first: bool) -> Value {
	let n = |op: &Value, key: &str| op.get(key).and_then(Value::as_i64).unwrap_or(0);
	let units = |op: &Value| op.get("ins").and_then(Value::as_str).map_or(0, |s| s.encode_utf16().count() as i64);
	let (a_at, a_del, b_at, b_del) = (n(a, "at"), n(a, "del"), n(b, "at"), n(b, "del"));
	let (a_end, b_end) = (a_at + a_del, b_at + b_del);
	let grown = units(b) - b_del;
	let mut next = a.clone();
	if a_first && a_del == 0 && b_del == 0 && a_at == b_at {
		// both typed at the same place
	} else if b_end <= a_at {
		next["at"] = json!(a_at + grown);
	} else if b_at >= a_end {
		// untouched
	} else {
		// the two ranges overlap: what `b` already deleted is not deleted twice
		let shared = a_end.min(b_end) - a_at.max(b_at);
		if a_at < b_at && a_end > b_end {
			next["del"] = json!(a_del + grown);
		} else if a_at < b_at {
			next["del"] = json!(a_del - shared);
		} else {
			next["at"] = json!(b_at + units(b));
			next["del"] = json!(a_del - shared);
		}
	}
	next
}

/// What became of an operation read past another.
#[derive(Debug, PartialEq)]
pub enum Passed {
	/// It still applies, perhaps at another index.
	Op(Value),
	/// It has nothing left to do: its target is gone, or the other change stands in its place.
	Gone,
}

/// `op`, written before `other` was applied, as it reads after it.
///
/// `later` says which of the two the Core applies last: `true` when `op` is the later one (a change
/// of ours still on its way, read past someone's change that the Core already holds), `false` when
/// `op` is the earlier one (someone's change the Core already holds, read past a change of ours it
/// has yet to take). The later one wins a field both set, and takes the place both insert at.
pub fn pass(op: &Value, other: &Value, later: bool) -> Passed {
	let Ok(mut mine) = segments(path(op)) else { return Passed::Gone };
	let op_kind = kind(op);
	if shift_path(&mut mine, op_kind == "add" || op_kind == "move" || op_kind == "copy", other, later).is_none() {
		return Passed::Gone;
	}
	let mut next = with_path(op, "path", &mine);
	if op_kind == "move" || op_kind == "copy" {
		let Ok(mut from) = segments(op.get("from").and_then(Value::as_str).unwrap_or("")) else { return Passed::Gone };
		if shift_path(&mut from, false, other, later).is_none() {
			return Passed::Gone;
		}
		next = with_path(&next, "from", &from);
	}
	let other_kind = kind(other);
	if other_kind == "test" || op_kind == "test" {
		return Passed::Op(next);
	}
	// an insert into a list, or a removal from one, clashes with nothing once the indices are right
	let entry = |p: &str| segments(p).is_ok_and(|s| list_step(&s).is_some());
	if matches!(other_kind, "add" | "remove" | "move") && entry(path(other)) {
		return Passed::Op(next);
	}
	match overlap(path(&next), path(other)) {
		Overlap::None | Overlap::Over => Passed::Op(next),
		Overlap::Same if op_kind == "text" && other_kind == "text" => Passed::Op(shift_splice(&next, other, !later)),
		// the same field set twice: the later one stands
		Overlap::Same if later => Passed::Op(next),
		Overlap::Same => Passed::Gone,
		// the other change replaced or removed what holds this one's target
		Overlap::Under if other_kind == "text" => Passed::Op(next),
		Overlap::Under => Passed::Gone,
	}
}

/// One writer's operations and another's, each read past the other: the first as the Core's
/// earlier change, the second as the later one. Answers theirs as it applies here, and whether
/// one of ours was left with nothing to do (its item was taken out from under it): then what is
/// shown should be built again from the Core's state, with our edits made again by id.
pub fn cross(theirs: &[Value], ours: &mut Vec<Value>) -> (Vec<Value>, bool) {
	let mut out = Vec::with_capacity(theirs.len());
	let mut held = std::mem::take(ours);
	let mut lost = false;
	for their in theirs {
		let mut their = Some(their.clone());
		let mut next_held = Vec::with_capacity(held.len());
		for our in held {
			let Some(t) = their.as_ref() else {
				next_held.push(our);
				continue;
			};
			let ours_after = pass(&our, t, true);
			their = match pass(t, &our, false) {
				Passed::Op(op) => Some(op),
				Passed::Gone => None,
			};
			match ours_after {
				Passed::Op(op) => next_held.push(op),
				Passed::Gone => lost = true,
			}
		}
		held = next_held;
		if let Some(op) = their {
			out.push(op);
		}
	}
	*ours = held;
	(out, lost)
}

/// Whether an operation puts an entry into a list or takes one out: what shifts the indices after it.
pub fn structural(op: &Value) -> bool {
	matches!(kind(op), "add" | "remove" | "move" | "copy") && segments(path(op)).is_ok_and(|s| list_step(&s).is_some())
}

/// Whether `op`, written after `earlier` in one change, reads the same before it: `earlier` does
/// not shift any index `op` names, nor make what `op` points into.
///
/// A Core that merges each operation of a change by itself, as if all were written on the state
/// the change started from, is exact only for changes whose operations are independent this way.
pub fn independent(op: &Value, earlier: &Value) -> bool {
	if !structural(earlier) {
		return true;
	}
	let unmoved = |p: &str, inserting: bool| {
		let Ok(segs) = segments(p) else { return false };
		let mut shifted = segs.clone();
		shift_path(&mut shifted, inserting, earlier, true).is_some() && shifted == segs
	};
	let k = kind(op);
	// an insert at the very index of an earlier insert would land before it
	if (k == "add" || k == "move") && structural(op) && path(op) == path(earlier) {
		return false;
	}
	unmoved(path(op), k == "add" || k == "move" || k == "copy") && (!(k == "move" || k == "copy") || unmoved(op.get("from").and_then(Value::as_str).unwrap_or(""), false))
}

/// Folds `op` into the value of `add`, an insert made earlier in the same change, when `op` changes
/// something inside the item it inserted. Answers whether it did.
pub fn fold(add: &mut Value, op: &Value) -> bool {
	if kind(add) != "add" || !matches!(kind(op), "add" | "replace" | "remove" | "text" | "test") {
		return false;
	}
	let (Ok(base), Ok(segs)) = (segments(path(add)), segments(path(op))) else { return false };
	if segs.len() <= base.len() || segs[..base.len()] != base[..] {
		return false;
	}
	let Some(value) = add.get_mut("value") else { return false };
	if kind(op) == "test" {
		// a test of the new item itself is settled here and now: it says what the insert says
		return crate::doc::value_get(value, &segs[base.len()..]) == op.get("value");
	}
	let mut next = value.clone();
	if crate::doc::apply_in_value(&mut next, &segs[base.len()..], op).is_err() {
		return false;
	}
	*value = next;
	true
}

/// Fewer operations that do the same: a field replaced again and again keeps its last value, and
/// splices typed one after another in one string join.
pub fn coalesce(ops: Vec<Value>) -> Vec<Value> {
	let mut out: Vec<Value> = Vec::with_capacity(ops.len());
	for op in ops {
		let k = kind(&op);
		if k == "test" && out.iter().rev().take_while(|prev| !structural(prev)).any(|prev| *prev == op) {
			continue; // said already, and no list has changed since
		}
		if k == "replace" {
			// the last operation on this very path, if nothing structural came between
			let mut merged = false;
			for prev in out.iter_mut().rev() {
				let pk = kind(prev);
				if pk == "replace" && path(prev) == path(&op) {
					prev["value"] = op["value"].clone();
					merged = true;
					break;
				}
				if pk != "replace" && pk != "test" {
					break;
				}
			}
			if merged {
				continue;
			}
		}
		out.push(op);
	}
	out
}

#[cfg(test)]
mod tests {
	use super::*;

	fn op(text: &str) -> Value {
		serde_json::from_str(text).unwrap()
	}

	#[test]
	fn an_index_moves_past_inserts_and_removals() {
		let set = op(r#"{"op":"replace","path":"/children/3/x","value":1}"#);
		let insert = op(r#"{"op":"add","path":"/children/1","value":{}}"#);
		let remove = op(r#"{"op":"remove","path":"/children/1"}"#);
		assert_eq!(pass(&set, &insert, true), Passed::Op(op(r#"{"op":"replace","path":"/children/4/x","value":1}"#)));
		assert_eq!(pass(&set, &remove, true), Passed::Op(op(r#"{"op":"replace","path":"/children/2/x","value":1}"#)));
		assert_eq!(pass(&set, &op(r#"{"op":"remove","path":"/children/3"}"#), true), Passed::Gone);
		// another list, or a later entry of this one: untouched
		assert_eq!(pass(&set, &op(r#"{"op":"remove","path":"/children/5"}"#), true), Passed::Op(set.clone()));
		assert_eq!(pass(&set, &op(r#"{"op":"add","path":"/children/0/children/0","value":{}}"#), true), Passed::Op(set.clone()));
	}

	#[test]
	fn two_inserts_at_one_place_keep_one_order_on_both_sides() {
		let mine = op(r#"{"op":"add","path":"/children/2","value":{"id":"mine"}}"#);
		let theirs = op(r#"{"op":"add","path":"/children/2","value":{"id":"theirs"}}"#);
		// the Core applies theirs, then mine: mine takes the place, theirs is pushed on
		assert_eq!(pass(&mine, &theirs, true), Passed::Op(mine.clone()));
		assert_eq!(pass(&theirs, &mine, false), Passed::Op(op(r#"{"op":"add","path":"/children/3","value":{"id":"theirs"}}"#)));
	}

	#[test]
	fn the_later_change_to_one_field_stands() {
		let mine = op(r#"{"op":"replace","path":"/children/0/x","value":5}"#);
		let theirs = op(r#"{"op":"replace","path":"/children/0/x","value":9}"#);
		assert_eq!(pass(&mine, &theirs, true), Passed::Op(mine.clone()));
		assert_eq!(pass(&theirs, &mine, false), Passed::Gone);
	}

	#[test]
	fn splices_in_one_string_shift() {
		let a = op(r#"{"op":"text","path":"/children/0/content","at":5,"del":0,"ins":"!"}"#);
		let b = op(r#"{"op":"text","path":"/children/0/content","at":0,"del":0,"ins":"Oh, "}"#);
		assert_eq!(pass(&a, &b, true), Passed::Op(op(r#"{"op":"text","path":"/children/0/content","at":9,"del":0,"ins":"!"}"#)));
		assert_eq!(pass(&b, &a, false), Passed::Op(b.clone()));
		// both type at one place: the Core puts the earlier change's words first, and so does each screen
		let mine = op(r#"{"op":"text","path":"/children/0/content","at":3,"del":0,"ins":"mine"}"#);
		let theirs = op(r#"{"op":"text","path":"/children/0/content","at":3,"del":0,"ins":"theirs"}"#);
		assert_eq!(pass(&mine, &theirs, true), Passed::Op(op(r#"{"op":"text","path":"/children/0/content","at":9,"del":0,"ins":"mine"}"#)));
		assert_eq!(pass(&theirs, &mine, false), Passed::Op(theirs.clone()));
	}

	#[test]
	fn crossing_keeps_what_still_applies() {
		let mut ours = vec![op(r#"{"op":"replace","path":"/children/2/x","value":1}"#), op(r#"{"op":"remove","path":"/children/0"}"#)];
		let theirs = vec![op(r#"{"op":"add","path":"/children/0","value":{"id":"new"}}"#), op(r#"{"op":"replace","path":"/children/3/y","value":7}"#)];
		let (applied, lost) = cross(&theirs, &mut ours);
		assert!(!lost);
		// ours, after theirs: indices one further on
		assert_eq!(ours[0]["path"], "/children/3/x");
		assert_eq!(ours[1]["path"], "/children/1");
		// theirs, after ours here: our removal of the first entry pulled their second target back
		assert_eq!(applied[0]["path"], "/children/0");
		assert_eq!(applied[1]["path"], "/children/2/y");
	}

	#[test]
	fn what_may_travel_in_one_change() {
		let insert = op(r#"{"op":"add","path":"/children/5","value":{"id":"new","x":0}}"#);
		// a field of the new item: it leans on the insert, but can be folded into it
		let mut folded = insert.clone();
		let set = op(r#"{"op":"replace","path":"/children/5/x","value":40}"#);
		assert!(!independent(&set, &insert));
		assert!(fold(&mut folded, &set));
		assert!(fold(&mut folded, &op(r##"{"op":"add","path":"/children/5/fill","value":"#f00"}"##)));
		assert_eq!(folded, op(r##"{"op":"add","path":"/children/5","value":{"id":"new","x":40,"fill":"#f00"}}"##));
		assert!(!fold(&mut folded, &op(r#"{"op":"replace","path":"/children/4/x","value":1}"#)));
		// something before it in the list, or in another list: independent
		assert!(independent(&op(r#"{"op":"replace","path":"/children/2/x","value":1}"#), &insert));
		assert!(independent(&op(r#"{"op":"replace","path":"/children/0/children/9/x","value":1}"#), &insert));
		// something after it: its index was written with the insert already there
		assert!(!independent(&op(r#"{"op":"replace","path":"/children/7/x","value":1}"#), &insert));
		// removals from the end backwards do not disturb each other; forwards they do
		let last = op(r#"{"op":"remove","path":"/children/6"}"#);
		assert!(independent(&op(r#"{"op":"remove","path":"/children/3"}"#), &last));
		assert!(!independent(&op(r#"{"op":"remove","path":"/children/6"}"#), &op(r#"{"op":"remove","path":"/children/3"}"#)));
		assert!(!independent(&insert, &insert));
		assert!(independent(&insert, &set), "what changes no list disturbs nothing after it");
	}

	#[test]
	fn replaces_of_one_field_join() {
		let ops = vec![
			op(r#"{"op":"replace","path":"/children/0/x","value":1}"#),
			op(r#"{"op":"replace","path":"/children/0/y","value":1}"#),
			op(r#"{"op":"replace","path":"/children/0/x","value":2}"#),
			op(r#"{"op":"add","path":"/children/1","value":{}}"#),
			op(r#"{"op":"replace","path":"/children/0/x","value":3}"#),
		];
		let out = coalesce(ops);
		assert_eq!(out.len(), 4);
		assert_eq!(out[0]["value"], 2);
		assert_eq!(out[3]["value"], 3);
	}
}
