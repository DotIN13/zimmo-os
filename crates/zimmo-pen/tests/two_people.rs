//! Two people on one canvas. Two engines edit at once through a Core that merges as the reference
//! Core does (its `rebase`, ported here with its one false clash), their changes crossing in every
//! order a network allows. One thing is the Rust Core's and not the reference's: a change with
//! several splices of one text has each carried across what the Core took as that text reads with
//! the change's earlier splices in it (`lift_splice`). The reference carried every splice as if it
//! were the first, and so could put one person's word inside another's (session 262 below). Whatever the order, both screens and the Core must
//! end with the same document, with nothing made twice and nothing lost that nobody removed.

use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use zimmo_pen::doc::{pointer, segments, text_diff};
use zimmo_pen::engine::Engine;
use zimmo_pen::{Document, Edit};

// ── the reference Core's merge, as core/patch.mjs has it ─────────────────────

fn kind(op: &Value) -> &str {
	op["op"].as_str().unwrap_or("")
}

fn path(op: &Value) -> &str {
	op["path"].as_str().unwrap_or("")
}

/// The schema's rule for a path: words merge as text, every other field of an item is the later one's.
fn rule(path: &str) -> &'static str {
	if path.ends_with("/content") { "text" } else { "last" }
}

fn overlap(a: &str, b: &str) -> &'static str {
	if a == b {
		"same"
	} else if a.starts_with(&format!("{b}/")) || b.is_empty() {
		"under"
	} else if b.starts_with(&format!("{a}/")) || a.is_empty() {
		"over"
	} else {
		"none"
	}
}

fn shift_for_list(op: &Value, other: &Value) -> Option<Value> {
	if kind(other) != "add" && kind(other) != "remove" {
		return Some(op.clone());
	}
	let theirs = segments(path(other)).unwrap();
	let Some(their_index) = theirs.last().and_then(|s| s.parse::<i64>().ok()) else { return Some(op.clone()) };
	let mut mine = segments(path(op)).unwrap();
	if mine.len() < theirs.len() || mine[..theirs.len() - 1] != theirs[..theirs.len() - 1] {
		return Some(op.clone());
	}
	let slot = theirs.len() - 1;
	let Ok(my_index) = mine[slot].parse::<i64>() else { return Some(op.clone()) };
	let mut next = my_index;
	if kind(other) == "add" {
		if their_index < my_index || (their_index == my_index && !(kind(op) == "add" && mine.len() == theirs.len())) {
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
	let mut out = op.clone();
	out["path"] = json!(pointer(&mine));
	Some(out)
}

fn shift_splice(a: &Value, b: &Value) -> Value {
	let n = |op: &Value, key: &str| op[key].as_i64().unwrap_or(0);
	let len = |op: &Value| op["ins"].as_str().unwrap_or("").encode_utf16().count() as i64;
	let (a_at, a_del, b_at, b_del) = (n(a, "at"), n(a, "del"), n(b, "at"), n(b, "del"));
	let (a_end, b_end) = (a_at + a_del, b_at + b_del);
	let grown = len(b) - b_del;
	let mut out = a.clone();
	if b_end <= a_at {
		out["at"] = json!(a_at + grown);
	} else if b_at >= a_end {
	} else {
		let shared = a_end.min(b_end) - a_at.max(b_at);
		if a_at < b_at && a_end > b_end {
			out["del"] = json!(a_del + grown);
		} else if a_at < b_at {
			out["del"] = json!(a_del - shared);
		} else {
			out["at"] = json!(b_at + len(b));
			out["del"] = json!(a_del - shared);
		}
	}
	out
}

/// A change the Core already took, as it reads once a splice of the incoming change is in the text
/// before it: the incoming change's later splices were written on a text that had the earlier ones,
/// so what they are carried across must have them too. Where both put words at one place, the
/// Core's own stay first, as `shift_splice` has it the other way round.
fn lift_splice(a: &Value, b: &Value) -> Value {
	let n = |op: &Value, key: &str| op[key].as_i64().unwrap_or(0);
	let (a_at, b_at, b_del) = (n(a, "at"), n(b, "at"), n(b, "del"));
	if b_del == 0 && b_at == a_at {
		return a.clone();
	}
	shift_splice(a, b)
}

fn rebase(incoming: &[Value], since: &[Value], base: &Document) -> Result<Vec<Value>, String> {
	let mut out = Vec::new();
	let mut since = since.to_vec();
	for op in incoming {
		let mut op = op.clone();
		let rule = rule(path(&op));
		if rule == "text" && kind(&op) == "replace" && op["value"].is_string() {
			if let Some(Value::String(before)) = base.value_at(path(&op)) {
				let (at, del, ins) = text_diff(&before, op["value"].as_str().unwrap());
				op = json!({ "op": "text", "path": path(&op), "at": at, "del": del, "ins": ins });
			}
		}
		let mut dropped = false;
		for other in since.iter_mut() {
			let Some(moved) = shift_for_list(&op, other) else {
				if kind(&op) == "remove" {
					dropped = true;
					break;
				}
				return Err(format!("{} was removed by another change", path(&op)));
			};
			op = moved;
			let how = overlap(path(&op), path(other));
			if how == "none" {
				continue;
			}
			if rule == "text" && kind(&op) == "text" && kind(other) == "text" && how == "same" {
				let carried = shift_splice(&op, other);
				*other = lift_splice(other, &op);
				op = carried;
				continue;
			}
			if how == "under" && kind(other) != "text" && kind(other) != "test" {
				return Err(format!("{} was replaced by another change", path(other)));
			}
			if rule == "last" {
				continue;
			}
			let numbered = |p: &str| p.rsplit('/').next().is_some_and(|s| s == "-" || s.parse::<u32>().is_ok());
			if kind(&op) == "add" && kind(other) == "add" && numbered(path(&op)) && path(&op) == path(other) {
				continue;
			}
			return Err(format!("{} was changed by someone else too", path(&op)));
		}
		if !dropped {
			out.push(op);
		}
	}
	Ok(out)
}

// ── a Core, and two screens on it ────────────────────────────────────────────

enum Msg {
	/// A change the Core took, as it applied it.
	Sync { rev: usize, ops: Vec<Value>, own: bool },
	/// The Core refused this screen's change: here is its state.
	Refused { rev: usize, state: Value },
}

struct Core {
	doc: Document,
	states: Vec<Document>,
	log: Vec<Vec<Value>>,
	refusals: usize,
}

impl Core {
	fn new(file: &Value) -> Core {
		let doc = Document::from_json(file.clone()).unwrap();
		Core { states: vec![doc.clone()], doc, log: Vec::new(), refusals: 0 }
	}

	fn rev(&self) -> usize {
		self.log.len()
	}

	/// One change, written against `base`. Answers the messages for the sender and for the other screen.
	fn change(&mut self, base: usize, ops: &[Value]) -> (Msg, Option<Msg>) {
		let since: Vec<Value> = self.log[base..].iter().flatten().cloned().collect();
		if let Ok(watch) = std::env::var("PEN_TRACE") {
			let where_now = self.doc.find(&watch).map(|h| self.doc.path_of(h));
			println!("core rev {} takes (base {base}) {} ; {watch} at {where_now:?}", self.rev(), Value::Array(ops.to_vec()));
		}
		let merged = rebase(ops, &since, &self.states[base]).and_then(|merged| {
			let mut next = self.doc.clone();
			next.apply_ops(&merged).map_err(|e| e.0)?;
			Ok((merged, next))
		});
		match merged {
			Ok((merged, _)) if merged.is_empty() => (Msg::Sync { rev: self.rev(), ops: Vec::new(), own: true }, None),
			Ok((merged, next)) => {
				self.doc = next;
				self.states.push(self.doc.clone());
				self.log.push(merged.clone());
				(Msg::Sync { rev: self.rev(), ops: merged.clone(), own: true }, Some(Msg::Sync { rev: self.rev(), ops: merged, own: false }))
			}
			Err(_) => {
				self.refusals += 1;
				(Msg::Refused { rev: self.rev(), state: self.doc.to_json() }, None)
			}
		}
	}
}

struct Screen {
	e: Engine,
	/// The Core's revision this screen has caught up with.
	rev: usize,
	inbox: VecDeque<Msg>,
}

impl Screen {
	fn new(file: &Value, seed: u64, moves: bool) -> Screen {
		let mut e = Engine::new();
		e.seed(seed);
		e.moves = moves;
		e.load(file.clone()).unwrap();
		Screen { e, rev: 0, inbox: VecDeque::new() }
	}

	fn receive(&mut self) -> bool {
		let Some(msg) = self.inbox.pop_front() else { return false };
		match msg {
			Msg::Sync { rev, ops, own } => {
				if std::env::var("PEN_WATCH").is_ok() {
					println!("  a screen at rev {} receives rev {rev} own {own}: {}", self.rev, Value::Array(ops.clone()).to_string().chars().take(700).collect::<String>());
				}
				if own {
					self.e.ack(&ops);
				} else if rev > self.rev {
					self.e.apply_remote(&ops);
				}
				self.rev = self.rev.max(rev);
			}
			Msg::Refused { rev, state } => {
				let watch = std::env::var("PEN_TRACE").ok();
				let had = watch.as_ref().map(|w| self.e.doc.has(w));
				self.e.refused(state, true);
				if let Some(w) = &watch {
					println!("  a screen was refused at rev {rev}: had {w} {had:?}, has it after making its changes again: {}", self.e.doc.has(w));
				}
				self.rev = self.rev.max(rev);
			}
		}
		true
	}
}

struct Rng(u64);

impl Rng {
	fn next(&mut self) -> u64 {
		self.0 ^= self.0 << 13;
		self.0 ^= self.0 >> 7;
		self.0 ^= self.0 << 17;
		self.0
	}
	fn below(&mut self, n: usize) -> usize {
		(self.next() % n.max(1) as u64) as usize
	}
}

fn starting_file() -> Value {
	json!({"version":"2.14","children":[
		{"type":"rectangle","id":"a","x":0,"y":0,"width":100,"height":100,"fill":"#f00"},
		{"type":"rectangle","id":"b","x":200,"y":0,"width":100,"height":100,"fill":"#0f0"},
		{"type":"note","id":"memo","x":400,"y":0,"content":"Shared words"},
		{"type":"frame","id":"page","x":0,"y":300,"width":400,"height":300,"layout":"none","children":[
			{"type":"rectangle","id":"in","x":20,"y":20,"width":60,"height":60},
			{"type":"text","id":"title","x":100,"y":20,"content":"Title"}
		]},
		{"type":"frame","id":"row","x":500,"y":300,"gap":8,"padding":8,"children":[
			{"type":"rectangle","id":"r1","width":40,"height":40},{"type":"rectangle","id":"r2","width":40,"height":40}
		]}
	]})
}

/// What the test keeps count of, to say afterwards that nothing was lost or made twice.
#[derive(Default)]
struct Ledger {
	/// Items made at the top level.
	made: HashSet<String>,
	removed: HashSet<String>,
	/// Items that changed parent: they may have gone with a frame someone else removed.
	rehomed: HashSet<String>,
	typed: Vec<String>,
}

fn all_ids(e: &Engine) -> Vec<String> {
	e.doc.walk().into_iter().map(|h| e.doc.node(h).unwrap().id.clone()).collect()
}

/// One thing a person might do, picked at random.
fn act(screen: &mut Screen, rng: &mut Rng, ledger: &mut Ledger, who: usize, step: usize, undo: bool) {
	let e = &mut screen.e;
	let ids = all_ids(e);
	let pick = |rng: &mut Rng| ids.get(rng.below(ids.len())).cloned();
	match rng.below(if undo { 10 } else { 9 }) {
		// move something
		0..=2 => {
			if let Some(id) = pick(rng) {
				e.apply(vec![Edit::set(&id, "x", json!(rng.below(800))), Edit::set(&id, "y", json!(rng.below(600)))]);
			}
		}
		3 => {
			if let Some(id) = pick(rng) {
				e.apply(vec![Edit::set(&id, "fill", json!(format!("#{:06x}", rng.below(0xffffff))))]);
			}
		}
		// make something, at the top or in a frame
		4 | 5 => {
			let id = format!("p{who}s{step}");
			let frames: Vec<&String> = ids.iter().filter(|id| e.doc.get(id).is_some_and(|n| n.kind() == "frame")).collect();
			let parent = if rng.below(2) == 0 { None } else { frames.get(rng.below(frames.len())).map(|s| (*s).clone()) };
			let index = rng.below(4);
			let top = parent.is_none();
			if e.apply(vec![Edit::Insert { parent, index, node: json!({"type":"rectangle","id":id,"x":rng.below(500),"y":rng.below(500),"width":30,"height":30}) }]) == 1 && top {
				ledger.made.insert(id);
			}
		}
		// remove something, with all that is in it
		6 => {
			if let (Some(id), true) = (pick(rng), ids.len() > 4) {
				let handle = e.doc.find(&id).unwrap();
				for inner in e.doc.walk() {
					if e.doc.is_inside(inner, handle) {
						ledger.removed.insert(e.doc.node(inner).unwrap().id.clone());
					}
				}
				e.apply(vec![Edit::Remove { id }]);
			}
		}
		// reorder, or move into another frame or out to the top
		7 => {
			if let Some(id) = pick(rng) {
				let frames: Vec<&String> = ids.iter().filter(|f| e.doc.get(f).is_some_and(|n| n.kind() == "frame") && **f != id).collect();
				let parent = if rng.below(2) == 0 { e.doc.parent_id(&id) } else if rng.below(2) == 0 { None } else { frames.get(rng.below(frames.len())).map(|s| (*s).clone()) };
				if parent != e.doc.parent_id(&id) {
					ledger.rehomed.insert(id.clone());
					let handle = e.doc.find(&id).unwrap();
					for inner in e.doc.walk() {
						if e.doc.is_inside(inner, handle) {
							ledger.rehomed.insert(e.doc.node(inner).unwrap().id.clone());
						}
					}
				}
				e.apply(vec![Edit::Move { id, parent, index: rng.below(4) }]);
			}
		}
		// type a word into the shared note
		8 => {
			if let Some(Value::String(now)) = e.doc.get("memo").and_then(|n| n.get("content")).cloned() {
				let word = format!("<{who}.{step}>");
				// between words, never inside one: a word typed is then found whole afterwards
				let units: Vec<u16> = now.encode_utf16().collect();
				let mut gaps: Vec<usize> = units.iter().enumerate().filter(|(_, u)| **u == b' ' as u16).map(|(i, _)| i).collect();
				gaps.extend([0, units.len()]);
				let at = gaps[rng.below(gaps.len())];
				let next = format!("{}{word}{}", String::from_utf16_lossy(&units[..at]), String::from_utf16_lossy(&units[at..]));
				e.set_text("memo", &next);
				ledger.typed.push(word);
			}
		}
		// take the last step back
		_ => {
			e.undo();
		}
	}
}

/// Sends a screen's next change to the Core, if none is in flight.
fn send(screens: &mut [Screen; 2], core: &mut Core, who: usize) -> bool {
	let Some(ops) = screens[who].e.take_change() else { return false };
	if let Ok(w) = std::env::var("PEN_TRACE") {
		println!("screen {who} sends at its rev {}; it has {w}: {}", screens[who].rev, screens[who].e.doc.has(&w));
	}
	let (mine, theirs) = core.change(screens[who].rev, &ops);
	screens[who].inbox.push_back(mine);
	if let Some(theirs) = theirs {
		screens[1 - who].inbox.push_back(theirs);
	}
	true
}

fn run(seed: u64, steps: usize, undo: bool) -> (usize, usize) {
	let file = starting_file();
	let mut core = Core::new(&file);
	let mut screens = [Screen::new(&file, seed, false), Screen::new(&file, seed + 77, false)];
	let mut rng = Rng(seed * 2654435761 + 1);
	let mut ledger = Ledger::default();
	let watch = std::env::var("PEN_WATCH").ok();
	let mut had = [false, false];
	for step in 0..steps {
		if let Some(w) = &watch {
			for n in 0..2 {
				let has = screens[n].e.state().to_string().contains(w.as_str());
				if has != had[n] {
					println!("step {step}: screen {n} {} {w}; pending {}", if has { "now has" } else { "LOST" }, screens[n].e.pending());
					had[n] = has;
				}
			}
		}
		let who = rng.below(2);
		match rng.below(6) {
			0..=2 => act(&mut screens[who], &mut rng, &mut ledger, who, step, undo),
			3 => {
				send(&mut screens, &mut core, who);
			}
			_ => {
				screens[who].receive();
			}
		}
	}
	// the network drains: everything sent arrives, everything waiting is sent
	loop {
		let mut busy = false;
		for who in 0..2 {
			if let Some(w) = &watch {
				let texts = |s: &Screen| s.e.pending_edits().into_iter().filter(|e| e.contains("Text") || e.contains("memo")).map(|e| e.chars().take(110).collect::<String>()).collect::<Vec<_>>();
				let before = texts(&screens[who]);
				busy |= screens[who].receive();
				let after = texts(&screens[who]);
				if before != after {
					println!("drain: screen {who} had {before:?}\n       and has {after:?}; shows {w}: {}", screens[who].e.state().to_string().contains(w.as_str()));
				}
			} else {
				busy |= screens[who].receive();
			}
			busy |= send(&mut screens, &mut core, who);
		}
		if !busy {
			break;
		}
	}
	let truth = core.doc.to_json();
	if std::env::var("PEN_TRACE").is_ok() {
		fn ids_in(v: &Value, out: &mut Vec<String>) {
			if let Some(id) = v.get("id").and_then(Value::as_str) {
				out.push(id.to_owned());
			}
			for c in v.get("children").and_then(Value::as_array).into_iter().flatten() {
				ids_in(c, out);
			}
		}
		for handle in core.doc.walk() {
			let node = core.doc.node(handle).unwrap();
			if node.id.starts_with('~') {
				println!("NO ID: {} under {:?}", core.doc.subtree_json(handle), core.doc.parent_of(handle).and_then(|p| core.doc.node(p)).map(|p| p.id.clone()));
			}
		}
		let mut all = Vec::new();
		ids_in(&truth, &mut all);
		let mut seen = HashSet::new();
		for id in &all {
			if !seen.insert(id) {
				println!("TWICE: {id}");
			}
		}
		let order = |d: &Document| d.walk().into_iter().map(|h| format!("{}{}", "  ".repeat(d.path_of(h).matches("children").count() - 1), d.node(h).unwrap().id)).collect::<Vec<_>>().join(" | ");
		println!("ORDER core: {}", order(&core.doc));
		for (n, screen) in screens.iter().enumerate() {
			println!("ORDER scr{n}: {}", order(&screen.e.doc));
			for handle in screen.e.doc.walk() {
				let node = screen.e.doc.node(handle).unwrap();
				let theirs = core.doc.get(&node.id).map(|c| serde_json::Value::Object(c.props.clone()));
				if theirs != Some(serde_json::Value::Object(node.props.clone())) {
					println!("screen {n} has {} as {} where the Core has {:?}", node.id, serde_json::Value::Object(node.props.clone()), theirs.map(|t| t.to_string()));
				}
			}
		}
	}
	for (n, screen) in screens.iter_mut().enumerate() {
		assert!(!screen.e.pending(), "seed {seed}: screen {n} still has a change on its way");
		assert_eq!(screen.e.state(), truth, "seed {seed}: screen {n} does not show what the Core holds");
		assert!(!screen.e.lost && !screen.e.settle() && !screen.e.reconcile(truth.clone()), "seed {seed}: screen {n} needed mending");
	}
	// nothing twice
	let ids = all_ids(&screens[0].e);
	let unique: HashSet<&String> = ids.iter().collect();
	assert_eq!(unique.len(), ids.len(), "seed {seed}: an id is there twice");
	assert!(ids.iter().all(|id| !id.starts_with('~')), "seed {seed}: an item lost its id");
	if !undo {
		// nothing lost: what one of them made at the top, and nobody removed or moved elsewhere, is there
		for id in ledger.made.iter().filter(|id| !ledger.removed.contains(*id) && !ledger.rehomed.contains(*id)) {
			assert!(screens[0].e.doc.has(id), "seed {seed}: {id} was made and is gone");
		}
		// every word typed into the note is there once, when the note is
		if let Some(Value::String(words)) = screens[0].e.doc.get("memo").and_then(|n| n.get("content")) {
			for word in &ledger.typed {
				assert_eq!(words.matches(word.as_str()).count(), 1, "seed {seed}: {word} in \"{words}\"");
			}
		}
	}
	(core.rev(), core.refusals)
}

#[test]
fn two_screens_end_the_same_whatever_crosses() {
	let (mut changes, mut refusals) = (0, 0);
	// PEN_SEED=<n> runs one session alone, to look at it
	let only = std::env::var("PEN_SEED").ok().and_then(|s| s.parse::<u64>().ok());
	for seed in only.map_or(1..=400, |s| s..=s) {
		let (c, r) = run(seed, 120, false);
		changes += c;
		refusals += r;
	}
	println!("400 sessions, {changes} changes taken by the Core, {refusals} refused and made again");
	assert!(only.is_some() || changes > 4000);
}

#[test]
fn two_screens_end_the_same_with_undo_in_the_mix() {
	for seed in 1000..=1300 {
		run(seed, 120, true);
	}
}

// ── the cases the brief names, one by one ────────────────────────────────────

fn pair() -> (Core, [Screen; 2]) {
	let file = starting_file();
	(Core::new(&file), [Screen::new(&file, 1, false), Screen::new(&file, 2, false)])
}

fn settle(core: &mut Core, screens: &mut [Screen; 2]) {
	loop {
		let mut busy = false;
		for who in 0..2 {
			busy |= screens[who].receive();
			busy |= send(screens, core, who);
		}
		if !busy {
			break;
		}
	}
	let truth = core.doc.to_json();
	assert_eq!(screens[0].e.state(), truth);
	assert_eq!(screens[1].e.state(), truth);
}

#[test]
fn different_items_at_once_both_land() {
	let (mut core, mut screens) = pair();
	screens[0].e.apply(vec![Edit::set("a", "x", json!(50))]);
	screens[1].e.apply(vec![Edit::set("b", "fill", json!("#00f"))]);
	send(&mut screens, &mut core, 0);
	send(&mut screens, &mut core, 1);
	settle(&mut core, &mut screens);
	assert_eq!(core.doc.get("a").unwrap().get("x"), Some(&json!(50)));
	assert_eq!(core.doc.get("b").unwrap().get("fill"), Some(&json!("#00f")));
	assert_eq!(core.refusals, 0);
}

#[test]
fn the_same_item_moved_by_both_ends_where_the_later_one_put_it() {
	let (mut core, mut screens) = pair();
	// both drag `a`, frame by frame, their changes crossing
	for step in 1..=5 {
		screens[0].e.apply(vec![Edit::set("a", "x", json!(step * 10))]);
		screens[1].e.apply(vec![Edit::set("a", "x", json!(500 + step * 10)), Edit::set("a", "y", json!(step))]);
		send(&mut screens, &mut core, 0);
		send(&mut screens, &mut core, 1);
		screens[step % 2].receive();
	}
	settle(&mut core, &mut screens);
	assert_eq!(core.doc.get("a").unwrap().get("y"), Some(&json!(5)));
	let x = core.doc.get("a").unwrap().get("x").unwrap().as_i64().unwrap();
	assert!(x == 50 || x == 550, "one of the two last places, on both screens: {x}");
	assert_eq!(core.refusals, 0);
}

#[test]
fn one_types_in_a_text_while_the_other_moves_it() {
	let (mut core, mut screens) = pair();
	screens[0].e.begin_text("memo");
	for (n, words) in ["Shared words!", "Shared words!!", "Our shared words!!"].iter().enumerate() {
		screens[0].e.set_text("memo", words);
		screens[1].e.apply(vec![Edit::set("memo", "x", json!(410 + n * 10)), Edit::set("memo", "y", json!(n * 5))]);
		send(&mut screens, &mut core, n % 2);
		send(&mut screens, &mut core, 1 - n % 2);
		screens[n % 2].receive();
	}
	// the typist is still typing when the other's moves arrive: the text being edited stays the one edited
	assert_eq!(screens[0].e.editing.as_deref(), Some("memo"));
	screens[0].e.end_text();
	settle(&mut core, &mut screens);
	let memo = core.doc.get("memo").unwrap();
	assert_eq!((memo.get("content"), memo.get("x"), memo.get("y")), (Some(&json!("Our shared words!!")), Some(&json!(430)), Some(&json!(10))));
	assert_eq!(core.refusals, 0);
}

#[test]
fn both_type_in_one_text_and_every_word_lands() {
	let (mut core, mut screens) = pair();
	screens[0].e.set_text("memo", "Shared words, ours");
	screens[1].e.set_text("memo", "All shared words");
	send(&mut screens, &mut core, 0);
	send(&mut screens, &mut core, 1);
	settle(&mut core, &mut screens);
	assert_eq!(core.doc.get("memo").unwrap().get("content"), Some(&json!("All shared words, ours")));
}

#[test]
fn a_change_the_core_refuses_is_made_again_and_lands() {
	// the reference Core's false clash: one removes an item while the other changes the one after it
	let (mut core, mut screens) = pair();
	screens[0].e.apply(vec![Edit::Remove { id: "a".into() }]);
	screens[1].e.apply(vec![Edit::set("b", "x", json!(250))]);
	send(&mut screens, &mut core, 0);
	send(&mut screens, &mut core, 1);
	assert_eq!(core.refusals, 1, "the reference Core takes the neighbour's index for the removed item's");
	settle(&mut core, &mut screens);
	assert_eq!(core.doc.get("b").unwrap().get("x"), Some(&json!(250)), "made again by id, the change landed");
	assert!(!core.doc.has("a"));
}

#[test]
fn a_selection_and_a_drag_survive_someone_else_s_changes() {
	let (mut core, mut screens) = pair();
	use zimmo_pen::Mods;
	let none = Mods::default();
	let meta = Mods { meta: true, ..none };
	screens[0].e.set_viewport(1000.0, 800.0);
	// the first person is in the middle of dragging `b`
	screens[0].e.pointer_down(250.0, 50.0, none, 0, 1);
	screens[0].e.pointer_move(300.0, 100.0, meta);
	send(&mut screens, &mut core, 0);
	// meanwhile the second removes `a` (before it in the list) and adds something
	screens[1].e.apply(vec![Edit::Remove { id: "a".into() }, Edit::Insert { parent: None, index: 0, node: json!({"type":"ellipse","id":"new","x":0,"y":0}) }]);
	send(&mut screens, &mut core, 1);
	while screens[0].receive() {}
	assert_eq!(screens[0].e.gesture_name(), "move", "the drag carries on");
	assert_eq!(screens[0].e.selection, vec!["b"]);
	screens[0].e.pointer_move(400.0, 200.0, meta);
	screens[0].e.pointer_up(400.0, 200.0, meta);
	settle(&mut core, &mut screens);
	let b = core.doc.get("b").unwrap();
	assert_eq!((b.get("x"), b.get("y")), (Some(&json!(350)), Some(&json!(150))));
	assert!(core.doc.has("new") && !core.doc.has("a"));
	// and the drag is still one step of the first person's undo, after all that
	screens[0].e.undo();
	settle(&mut core, &mut screens);
	assert_eq!(core.doc.get("b").unwrap().get("x"), Some(&json!(200)));
	assert!(core.doc.has("new"), "undo took back the person's own step, not the other's");
}

#[test]
#[ignore]
fn trace_one_seed() {
	let seed: u64 = std::env::var("PEN_SEED").ok().and_then(|s| s.parse().ok()).unwrap_or(5);
	run(seed, 120, std::env::var("PEN_UNDO").is_ok());
}
