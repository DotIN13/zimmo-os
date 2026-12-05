//! One file as a merging document (spec §2.1).
//!
//! A `Doc` holds a file's state twice: as plain JSON, which is what apps, agents and the file on
//! disk see, and as a Loro document, which is what merges. Every change goes to both, the JSON
//! first: it is where a wrong path or a state that does not fit the schema is refused before
//! anything is written.
//!
//! - `change` applies operations to the newest state.
//! - `merge` takes operations written against an older version. `patch::rebase` is the referee: it
//!   refuses what the field rules refuse and moves places in lists past what happened since. Typing
//!   into a `text` field that others typed into meanwhile is not placed by arithmetic: it is applied
//!   to a copy of the document as it was at the older version, and Loro merges the two.
//! - `import` takes a Loro update from another replica of the same document (the sync protocol,
//!   spec §8.2), after the same checks.
//!
//! A version is Loro's own (its frontiers), kept by the Core beside each revision number.

use crate::held;
use crate::patch::{self, annotate, apply_ops, diff, normalize, rebase, Carried, Op, PatchError, PatchResult, Rule};
use loro::{ExportMode, Frontiers, LoroDoc, VersionVector};
use serde_json::Value;

/// What a file's app says about its state: the schema, from which each field's merge rule comes, and
/// a check made on every new state before it is kept.
pub trait Rules {
	fn rule(&self, path: &str) -> Rule;
	/// Problems in plain words; empty when the state fits.
	fn problems(&self, state: &Value) -> Vec<String>;
}

/// The rules of a JSON Schema with "x-merge" marks, plus fields that are text whatever the schema
/// says (a Markdown file's `text`, a page's `source`).
pub struct SchemaRules<'a> {
	pub schema: Option<&'a Value>,
	pub text_fields: &'a [&'a str],
}

impl Rules for SchemaRules<'_> {
	fn rule(&self, path: &str) -> Rule {
		if self.text_fields.iter().any(|f| path.len() == f.len() + 1 && path.starts_with('/') && &path[1..] == *f) {
			return Rule::Text;
		}
		crate::schema::merge_rule(self.schema, path)
	}
	fn problems(&self, state: &Value) -> Vec<String> {
		self.schema.map(|s| crate::schema::validate(s, state)).unwrap_or_default()
	}
}

/// The same rules with the check left out: for a state the Core puts back as it was (a restore, an
/// undo), which was fit when it was first written.
pub struct Unchecked<'a>(pub &'a dyn Rules);

impl Rules for Unchecked<'_> {
	fn rule(&self, path: &str) -> Rule {
		self.0.rule(path)
	}
	fn problems(&self, _: &Value) -> Vec<String> {
		vec![]
	}
}

/// What a change did: the operations as they were applied to the newest state (what the log keeps
/// and every window is told), and the version the document is at now.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
	pub ops: Vec<Op>,
	pub version: Vec<u8>,
}

pub struct Doc {
	loro: LoroDoc,
	state: Value,
	saved: VersionVector,
}

fn broken(e: impl std::fmt::Display) -> PatchError {
	PatchError::invalid(format!("The document could not be read: {e}"))
}

fn fits(rules: &dyn Rules, state: &Value, what: &str) -> PatchResult<()> {
	let problems = rules.problems(state);
	if problems.is_empty() {
		return Ok(());
	}
	Err(PatchError::invalid(format!("{what}: {}", problems.iter().take(3).cloned().collect::<Vec<_>>().join("; "))))
}

impl Doc {
	/// A new document holding a first state.
	pub fn new(state: Value, rules: &dyn Rules) -> PatchResult<Doc> {
		let state = normalize(state);
		let loro = LoroDoc::new();
		held::put_root(&loro, &state, &|p| rules.rule(p) == Rule::Text)?;
		loro.commit();
		Ok(Doc { loro, state, saved: VersionVector::default() })
	}

	/// A document read back from what `take_update` and `snapshot` wrote, oldest first. `shape` is
	/// the same state as some writer ordered it (the file on disk), whose order of keys is kept.
	pub fn load(chunks: &[Vec<u8>], shape: Option<&Value>) -> PatchResult<Doc> {
		let loro = LoroDoc::new();
		loro.import_batch(chunks).map_err(broken)?;
		let read = held::read_root(&loro);
		let state = match shape {
			Some(shape) => held::like(read, shape),
			None => read,
		};
		let saved = loro.oplog_vv();
		Ok(Doc { loro, state, saved })
	}

	/// The version before anything was written: revision 0 of every file.
	pub fn empty_version() -> Vec<u8> {
		Frontiers::default().encode()
	}

	pub fn state(&self) -> &Value {
		&self.state
	}

	/// The version the document is at, to keep beside a revision number.
	pub fn version(&self) -> Vec<u8> {
		self.loro.oplog_frontiers().encode()
	}

	/// What was added since the last call, to append to the document's file; None when nothing was.
	pub fn take_update(&mut self) -> Option<Vec<u8>> {
		let now = self.loro.oplog_vv();
		if now == self.saved {
			return None;
		}
		let bytes = self.loro.export(ExportMode::updates(&self.saved)).ok()?;
		self.saved = now;
		Some(bytes)
	}

	/// The whole document with its history, to rewrite its file as one piece.
	pub fn snapshot(&mut self) -> Vec<u8> {
		self.saved = self.loro.oplog_vv();
		self.loro.export(ExportMode::snapshot()).unwrap_or_default()
	}

	/// The state as it was at a version.
	pub fn state_at(&self, version: &[u8]) -> PatchResult<Value> {
		let at = Frontiers::decode(version).map_err(broken)?;
		let then = self.loro.fork_at(&at).map_err(broken)?;
		Ok(held::like(held::read_root(&then), &self.state))
	}

	fn is_text<'a>(rules: &'a dyn Rules) -> impl Fn(&str) -> bool + 'a {
		move |p| rules.rule(p) == Rule::Text
	}

	/// Applies operations to the newest state.
	pub fn change(&mut self, ops: &[Op], rules: &dyn Rules) -> PatchResult<Change> {
		let ops = &self.as_typing(ops, rules)?;
		let next = apply_ops(&self.state, ops)?;
		fits(rules, &next, "That change does not fit the app's state")?;
		let applied = annotate(&self.state, ops);
		self.write(ops, next, rules);
		Ok(Change { ops: applied, version: self.version() })
	}

	/// A whole new string for a `text` field is the splice that makes it: that is what the log keeps
	/// and what a later change made on this revision is merged with.
	fn as_typing(&self, ops: &[Op], rules: &dyn Rules) -> PatchResult<Vec<Op>> {
		if !ops.iter().any(|op| matches!(op, Op::Replace { value: Value::String(_), .. })) {
			return Ok(ops.to_vec());
		}
		let mut at = self.state.clone();
		let mut out = Vec::with_capacity(ops.len());
		for op in ops {
			let typed = match op {
				Op::Replace { path, value: Value::String(after) } if rules.rule(path) == Rule::Text => match patch::value_at(&at, path) {
					Some(Value::String(before)) => Some(patch::text_diff(path, before, after)),
					_ => None,
				},
				_ => None,
			};
			let op = typed.unwrap_or_else(|| op.clone());
			patch::apply_one(&mut at, &op)?;
			out.push(op);
		}
		Ok(out)
	}

	/// Puts operations already applied to the JSON into the document too. Should the two ever fall
	/// apart (a path the document does not have), the document is rebuilt from the state: the file
	/// stays right, and only the fine grain of that one merge is lost.
	fn write(&mut self, ops: &[Op], next: Value, rules: &dyn Rules) {
		let is_text = Self::is_text(rules);
		let done = ops.iter().try_for_each(|op| held::apply(&self.loro, op, &is_text));
		self.state = next;
		let same = done.is_ok() && (!cfg!(debug_assertions) || held::read_root(&self.loro) == self.state);
		debug_assert!(same, "the document and the state fell apart: {done:?}");
		if !same {
			let _ = held::put_root(&self.loro, &self.state, &is_text);
		}
		self.loro.commit();
	}

	/// Applies operations written against the state at `base`, an older version; `since` are the
	/// operations applied after it. Refuses a true clash with `stale_rev`.
	pub fn merge(&mut self, base: &[u8], ops: &[Op], since: &[Op], rules: &dyn Rules) -> PatchResult<Change> {
		let at = Frontiers::decode(base).map_err(broken)?;
		let then = self.loro.fork_at(&at).map_err(broken)?;
		let base_state = held::read_root(&then);
		let carried = rebase(ops, since, &|p| rules.rule(p), &base_state)?;
		if carried.is_empty() {
			return Ok(Change { ops: vec![], version: self.version() });
		}
		let is_text = Self::is_text(rules);

		// Typing that met other typing goes onto the copy at the old version, where its positions
		// mean what the writer meant; the rest goes onto the newest state at its carried place.
		let by_document = |c: &Carried, earlier: &[Carried]| c.typed_together && held::is_held_text(&then, c.at_base.path()) && !earlier.iter().any(|e| !e.typed_together && touches(e.at_base.path(), c.at_base.path()));
		let mut typed = vec![];
		let mut placed = vec![];
		for (i, c) in carried.iter().enumerate() {
			if by_document(c, &carried[..i]) {
				typed.push(c.at_base.clone());
			} else {
				placed.push(c.now.clone());
			}
		}

		// a trial copy of the newest document takes the whole change first, so nothing reaches the
		// real one unless the result fits
		let trial = self.loro.fork();
		if !typed.is_empty() {
			for op in &typed {
				held::apply(&then, op, &is_text)?;
			}
			then.commit();
			let update = then.export(ExportMode::updates(&self.loro.oplog_vv())).map_err(broken)?;
			trial.import(&update).map_err(broken)?;
		}
		let after_typing = if typed.is_empty() { self.state.clone() } else { held::like(held::read_root(&trial), &self.state) };
		let merged = apply_ops(&after_typing, &placed)?;
		fits(rules, &merged, "That change does not fit the app's state")?;
		for op in &placed {
			held::apply(&trial, op, &is_text)?;
		}
		trial.commit();
		debug_assert_eq!(held::read_root(&trial), merged, "the trial document and the merged state fell apart");

		// the operations as the newest state saw them: the carried ones when they tell the whole
		// story, else whatever turns the old state into the merged one
		let carried_ops: Vec<Op> = carried.iter().map(|c| c.now.clone()).collect();
		let applied = match apply_ops(&self.state, &carried_ops) {
			Ok(same) if same == merged => annotate(&self.state, &carried_ops),
			_ => diff(&self.state, &merged, &is_text),
		};
		let update = trial.export(ExportMode::updates(&self.loro.oplog_vv())).map_err(broken)?;
		self.loro.import(&update).map_err(broken)?;
		self.state = merged;
		Ok(Change { ops: applied, version: self.version() })
	}

	/// Replaces the whole state by what was found on disk, as the smallest operations that do it
	/// (an edit made outside ZimmoOS, spec §4.3).
	pub fn take_in(&mut self, found: Value, rules: &dyn Rules) -> PatchResult<Change> {
		let found = normalize(found);
		let is_text = Self::is_text(rules);
		let ops = diff(&self.state, &found, &is_text);
		if ops.is_empty() {
			// the same state, perhaps in another order of keys: keep the writer's order
			self.state = found;
			return Ok(Change { ops, version: self.version() });
		}
		self.write(&ops, found, rules);
		Ok(Change { ops, version: self.version() })
	}

	// ── replicas: the sync protocol's two halves ─────────────────────────────

	/// Everything a replica that has `have` (its version vector, encoded) is missing.
	pub fn updates_since(&self, have: Option<&[u8]>) -> PatchResult<Vec<u8>> {
		let from = match have {
			Some(bytes) => VersionVector::decode(bytes).map_err(broken)?,
			None => VersionVector::default(),
		};
		self.loro.export(ExportMode::updates(&from)).map_err(broken)
	}

	/// This document's version vector, encoded, for a replica to say what it has.
	pub fn have(&self) -> Vec<u8> {
		self.loro.oplog_vv().encode()
	}

	/// Takes a replica's update. The document merges it; the Core's own checks come first: the
	/// result must fit the schema, and a `reject` field may not be changed by an update made without
	/// seeing the newest version.
	pub fn import(&mut self, update: &[u8], rules: &dyn Rules) -> PatchResult<Change> {
		let trial = self.loro.fork();
		let before = self.loro.oplog_vv();
		trial.import(update).map_err(|e| PatchError::invalid(format!("That update is not for this document: {e}")))?;
		let merged = held::like(held::read_root(&trial), &self.state);
		if merged == self.state {
			// nothing new to see, but the history may have grown (an edit and its undo)
			self.loro.import(update).map_err(broken)?;
			return Ok(Change { ops: vec![], version: self.version() });
		}
		fits(rules, &merged, "That update does not fit the app's state")?;
		let is_text = Self::is_text(rules);
		let ops = diff(&self.state, &merged, &is_text);
		// Did the sender see everything this document had? Then nothing of ours is still a newest
		// change once its update is in: each was followed by one of the sender's.
		let seen_all = trial.oplog_frontiers().iter().all(|id| !before.includes_id(id));
		if !seen_all {
			if let Some(op) = ops.iter().find(|op| rules.rule(op.path()) == Rule::Reject) {
				let named = if op.path().is_empty() { "The file" } else { op.path() };
				return Err(PatchError::stale(format!("{named} changed since the revision you read; read it again")));
			}
		}
		self.loro.import(update).map_err(broken)?;
		self.state = merged;
		Ok(Change { ops, version: self.version() })
	}
}

/// Whether one path is the other, or inside it.
fn touches(a: &str, b: &str) -> bool {
	a == b || a.is_empty() || b.is_empty() || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

/// What a replica that only passes updates on is known to have, after one of its updates was taken
/// in here. Between `before` and `after` (this document's version vectors round the import) every
/// author that moved forward did so by that update, and an author's changes arrive in order: so the
/// other side has that author's changes up to `after`. Authors that did not move are left as they
/// were: what was written here meanwhile is still to be sent.
/// Do two records of what a replica has say the same? (The bytes of one may list the same
/// authors in another order: the bytes are not what is compared.)
pub fn have_same(a: &[u8], b: &[u8]) -> bool {
	let decode = |bytes: &[u8]| if bytes.is_empty() { Some(VersionVector::default()) } else { VersionVector::decode(bytes).ok() };
	matches!((decode(a), decode(b)), (Some(a), Some(b)) if a == b)
}

/// Does a replica that has `theirs` have everything in `mine`? (Then there is nothing to send it.)
pub fn have_covers(theirs: &[u8], mine: &[u8]) -> bool {
	let decode = |bytes: &[u8]| if bytes.is_empty() { Some(VersionVector::default()) } else { VersionVector::decode(bytes).ok() };
	match (decode(theirs), decode(mine)) {
		(Some(theirs), Some(mine)) => mine.iter().all(|(peer, counter)| theirs.get(peer).copied().unwrap_or(0) >= *counter),
		_ => false,
	}
}

pub fn have_advance(theirs: &[u8], before: &[u8], after: &[u8]) -> PatchResult<Vec<u8>> {
	let decode = |bytes: &[u8]| if bytes.is_empty() { Ok(VersionVector::default()) } else { VersionVector::decode(bytes).map_err(broken) };
	let (mut theirs, before, after) = (decode(theirs)?, decode(before)?, decode(after)?);
	for (peer, counter) in after.iter() {
		let was = before.get(peer).copied().unwrap_or(0);
		if *counter > was && *counter > theirs.get(peer).copied().unwrap_or(0) {
			theirs.insert(*peer, *counter);
		}
	}
	Ok(theirs.encode())
}

