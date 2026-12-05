//! One log, revisions and merging (spec §2.1): the rules each schema field declares, on the real
//! document. The first half is the reference build's `test/log.test.mjs`, case for case; the second
//! is what only a merging document can do.

use serde_json::{json, Value};
use zimmo_doc::patch::{apply_ops, inverse, rebase, text_diff};
use zimmo_doc::schema::validate;
use zimmo_doc::{Doc, Op, Rule, Rules, SchemaRules};

fn schema() -> Value {
	json!({
		"type": "object",
		"properties": {
			"title": { "type": "string", "x-merge": "text" },
			"color": { "enum": ["yellow", "mint"], "x-merge": "last" },
			"catalog": { "type": "string", "x-merge": "reject" },
			"items": { "type": "array", "items": { "type": "object", "properties": { "done": { "type": "boolean", "x-merge": "last" } } } },
			"meta": { "type": "object" }
		}
	})
}

fn base() -> Value {
	json!({ "title": "Trip plan", "color": "yellow", "catalog": "basic", "items": [{ "label": "a", "done": false }, { "label": "b", "done": false }], "meta": { "owner": "ana", "place": "Lisbon" } })
}

fn ops(v: Value) -> Vec<Op> {
	Op::list_from_value(&v).unwrap()
}

/// `theirs` is applied first, then `mine`, which was written before it: what the Core does for a
/// change on an old revision. Returns the state, or the refusal's code.
fn merge(mine: Value, theirs: Value) -> Result<Value, &'static str> {
	let schema = schema();
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	let mut doc = Doc::new(base(), &rules).unwrap();
	let seen = doc.version();
	let theirs = doc.change(&ops(theirs), &rules).unwrap().ops;
	doc.merge(&seen, &ops(mine), &theirs, &rules).map(|_| doc.state().clone()).map_err(|e| e.code)
}

#[test]
fn a_fields_rule_is_the_nearest_one_declared_at_or_above_it() {
	let schema = schema();
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	assert_eq!(rules.rule("/title"), Rule::Text);
	assert_eq!(rules.rule("/items/0/done"), Rule::Last);
	assert_eq!(rules.rule("/items/0/label"), Rule::Path);
	assert_eq!(rules.rule("/meta/owner"), Rule::Path);
}

#[test]
fn path_changes_to_different_paths_both_apply() {
	let out = merge(json!([{ "op": "replace", "path": "/meta/owner", "value": "scout" }]), json!([{ "op": "replace", "path": "/meta/place", "value": "Porto" }])).unwrap();
	assert_eq!(out["meta"], json!({ "owner": "scout", "place": "Porto" }));
}

#[test]
fn path_the_same_path_changed_by_both_is_a_true_clash() {
	let out = merge(json!([{ "op": "replace", "path": "/meta/owner", "value": "scout" }]), json!([{ "op": "replace", "path": "/meta/owner", "value": "echo" }]));
	assert_eq!(out, Err("stale_rev"));
}

#[test]
fn last_the_later_change_wins() {
	let out = merge(json!([{ "op": "replace", "path": "/color", "value": "mint" }]), json!([{ "op": "replace", "path": "/color", "value": "yellow" }])).unwrap();
	assert_eq!(out["color"], "mint");
}

#[test]
fn reject_a_change_made_on_an_old_revision_is_refused() {
	let out = merge(json!([{ "op": "replace", "path": "/catalog", "value": "other" }]), json!([{ "op": "replace", "path": "/color", "value": "mint" }]));
	assert_eq!(out, Err("stale_rev"));
	// made on the newest revision, the same change is taken
	let schema = schema();
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	let mut doc = Doc::new(base(), &rules).unwrap();
	doc.change(&ops(json!([{ "op": "replace", "path": "/catalog", "value": "other" }])), &rules).unwrap();
	assert_eq!(doc.state()["catalog"], "other");
}

#[test]
fn text_two_people_typing_in_one_string_both_keep_their_words() {
	let mine = text_diff("/title", "Trip plan", "Trip plan, Lisbon").to_value();
	let theirs = text_diff("/title", "Trip plan", "Our trip plan").to_value();
	assert_eq!(merge(json!([mine]), json!([theirs])).unwrap()["title"], "Our trip plan, Lisbon");
}

#[test]
fn text_a_whole_string_replace_on_an_old_revision_is_merged_as_the_splice_it_is() {
	let theirs = text_diff("/title", "Trip plan", "The Trip plan").to_value();
	let out = merge(json!([{ "op": "replace", "path": "/title", "value": "Trip plan!" }]), json!([theirs])).unwrap();
	assert_eq!(out["title"], "The Trip plan!");
}

fn labels(state: &Value) -> Vec<(String, Value)> {
	state["items"].as_array().unwrap().iter().map(|i| (i["label"].as_str().unwrap().to_string(), i.get("done").cloned().unwrap_or(Value::Null))).collect()
}

#[test]
fn text_two_whole_string_replaces_of_one_text_made_on_one_revision_both_stay() {
	let out = merge(json!([{ "op": "replace", "path": "/title", "value": "Trip plan!" }]), json!([{ "op": "replace", "path": "/title", "value": "The Trip plan" }])).unwrap();
	assert_eq!(out["title"], "The Trip plan!");
}

#[test]
fn lists_an_index_follows_the_item_when_someone_inserted_before_it() {
	let out = merge(json!([{ "op": "replace", "path": "/items/1/done", "value": true }]), json!([{ "op": "add", "path": "/items/0", "value": { "label": "new", "done": false } }])).unwrap();
	assert_eq!(labels(&out), [("new".to_string(), json!(false)), ("a".to_string(), json!(false)), ("b".to_string(), json!(true))]);
}

#[test]
fn lists_two_appends_are_two_items_not_a_clash() {
	let out = merge(json!([{ "op": "add", "path": "/items/-", "value": { "label": "mine" } }]), json!([{ "op": "add", "path": "/items/-", "value": { "label": "theirs" } }])).unwrap();
	let names: Vec<String> = labels(&out).into_iter().map(|(l, _)| l).collect();
	assert_eq!(names, ["a", "b", "theirs", "mine"]);
}

#[test]
fn lists_changing_an_item_someone_removed_is_a_clash_removing_it_twice_is_not() {
	assert_eq!(merge(json!([{ "op": "replace", "path": "/items/0/done", "value": true }]), json!([{ "op": "remove", "path": "/items/0" }])), Err("stale_rev"));
	let out = merge(json!([{ "op": "remove", "path": "/items/0" }]), json!([{ "op": "remove", "path": "/items/0" }])).unwrap();
	assert_eq!(out["items"].as_array().unwrap().len(), 1);
}

#[test]
fn a_change_inside_something_that_was_replaced_whole_is_a_clash() {
	assert_eq!(merge(json!([{ "op": "replace", "path": "/meta/owner", "value": "scout" }]), json!([{ "op": "replace", "path": "/meta", "value": {} }])), Err("stale_rev"));
}

#[test]
fn the_schema_refuses_a_state_that_does_not_fit_in_plain_words() {
	let schema = schema();
	assert!(validate(&schema, &base()).is_empty());
	let mut red = base();
	red["color"] = json!("red");
	assert!(validate(&schema, &red)[0].contains("/color should be one of"));
	let mut none = base();
	none["items"] = json!("none");
	assert!(validate(&schema, &none)[0].contains("/items should be array"));
	// and the document keeps what it had
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	let mut doc = Doc::new(base(), &rules).unwrap();
	let refused = doc.change(&ops(json!([{ "op": "replace", "path": "/color", "value": "red" }])), &rules).unwrap_err();
	assert_eq!(refused.code, "invalid_state");
	assert!(refused.message.contains("That change does not fit the app's state: /color should be one of"));
	assert_eq!(doc.state(), &base());
}

#[test]
fn undo_of_one_change_its_opposite_carried_past_what_happened_since() {
	let schema = schema();
	let rule_of = |p: &str| zimmo_doc::schema::merge_rule(Some(&schema), p);
	let mine = ops(json!([{ "op": "replace", "path": "/items/1/done", "value": true }, { "op": "add", "path": "/items/-", "value": { "label": "c" } }, { "op": "text", "path": "/title", "at": 0, "del": 4, "ins": "Journey" }]));
	let after = apply_ops(&base(), &mine).unwrap();
	assert_eq!(apply_ops(&after, &inverse(&base(), &mine).unwrap()).unwrap(), base());
	// someone inserts at the front afterwards; the undo still finds the right item
	let later = ops(json!([{ "op": "add", "path": "/items/0", "value": { "label": "first" } }]));
	let state_then = apply_ops(&base(), &mine[..1]).unwrap();
	let undo = rebase(&inverse(&base(), &mine[..1]).unwrap(), &later, &rule_of, &state_then).unwrap();
	let now: Vec<Value> = undo.iter().map(|c| c.now.to_value()).collect();
	assert_eq!(now, [json!({ "op": "replace", "path": "/items/2/done", "value": false })]);
}

// ── what the merging document adds ───────────────────────────────────────────

fn note_rules() -> SchemaRules<'static> {
	SchemaRules { schema: None, text_fields: &["text"] }
}

#[test]
fn two_writers_typing_whole_sentences_at_one_place_both_come_out_whole() {
	// each types letter by letter, as an editor sends it; the other's letters arrive in between
	let rules = note_rules();
	let start = "Trip plan. We leave on Friday. Pack light.";
	let mut doc = Doc::new(json!({ "text": start }), &rules).unwrap();
	let at = start.find(" Pack").unwrap();
	let (ana, ben) = (" Ana books the hotel.", " Ben brings the maps.");
	// Ana's screen and Ben's screen both show `start`; each sends its letters against what it has seen
	let seen = doc.version();
	let mut since: Vec<Op> = vec![];
	for (i, c) in ana.chars().enumerate() {
		since.extend(doc.change(&[Op::Text { path: "/text".into(), at: at + i, del: 0, ins: c.to_string() }], &rules).unwrap().ops);
	}
	// Ben typed the whole time without seeing Ana: his letters build on his own, not on hers
	let ben_ops: Vec<Op> = ben.chars().enumerate().map(|(i, c)| Op::Text { path: "/text".into(), at: at + i, del: 0, ins: c.to_string() }).collect();
	let done = doc.merge(&seen, &ben_ops, &since, &rules).unwrap();
	let text = doc.state()["text"].as_str().unwrap().to_string();
	assert!(text.contains(ana.trim()), "{text}");
	assert!(text.contains(ben.trim()), "{text}");
	assert!(text.starts_with("Trip plan. We leave on Friday.") && text.ends_with(" Pack light."), "{text}");
	// what every window is told turns the state before into the state after
	let before = format!("{}{}{}", &start[..at], ana, &start[at..]);
	assert_eq!(apply_ops(&json!({ "text": before }), &done.ops).unwrap(), *doc.state());
}

#[test]
fn a_changes_second_splice_is_carried_as_written_after_its_first() {
	// The reference Core carried every splice of a change as if it were the first, and put one
	// writer's word inside the other's here (found by the canvas engine's two-screen sessions).
	let rules = note_rules();
	let mut doc = Doc::new(json!({ "text": "Shared words" }), &rules).unwrap();
	let seen = doc.version();
	let since = doc.change(&[Op::Text { path: "/text".into(), at: 12, del: 0, ins: "<b.1>".into() }], &rules).unwrap().ops;
	// written on "Shared words": a word after "Shared", then one more right after it
	let mine = [Op::Text { path: "/text".into(), at: 6, del: 0, ins: "<a.1>".into() }, Op::Text { path: "/text".into(), at: 11, del: 0, ins: "<a.2>".into() }];
	let done = doc.merge(&seen, &mine, &since, &rules).unwrap();
	assert_eq!(doc.state()["text"], json!("Shared<a.1><a.2> words<b.1>"));
	assert_eq!(apply_ops(&json!({ "text": "Shared words<b.1>" }), &done.ops).unwrap(), *doc.state());
}

#[test]
fn typing_meets_a_deletion_of_the_same_words() {
	let rules = note_rules();
	let mut doc = Doc::new(json!({ "text": "Pack light and early." }), &rules).unwrap();
	let seen = doc.version();
	// one deletes " and early"; the other, not having seen that, types inside the words that went
	let since = doc.change(&[Op::Text { path: "/text".into(), at: 10, del: 10, ins: String::new() }], &rules).unwrap().ops;
	doc.merge(&seen, &[Op::Text { path: "/text".into(), at: 14, del: 0, ins: " very".into() }], &since, &rules).unwrap();
	// the typed words are kept; nothing of the deleted ones comes back
	assert_eq!(doc.state()["text"], "Pack light very.");
}

#[test]
fn positions_count_as_a_browser_counts_them() {
	let rules = note_rules();
	let mut doc = Doc::new(json!({ "text": "a😀b" }), &rules).unwrap();
	// the emoji is two UTF-16 units: "b" is at 3
	doc.change(&[Op::Text { path: "/text".into(), at: 3, del: 1, ins: "c".into() }], &rules).unwrap();
	assert_eq!(doc.state()["text"], "a😀c");
	// half an emoji is not a place
	assert_eq!(doc.change(&[Op::Text { path: "/text".into(), at: 2, del: 0, ins: "x".into() }], &rules).unwrap_err().code, "invalid_state");
	assert_eq!(doc.state()["text"], "a😀c");
	doc.change(&ops(json!([{ "op": "replace", "path": "/text", "value": "a😁c" }])), &rules).unwrap();
	assert_eq!(doc.state()["text"], "a😁c");
	let d = text_diff("/t", "a😀c", "a😁c");
	assert_eq!(d.to_value(), json!({ "op": "text", "path": "/t", "at": 1, "del": 2, "ins": "😁" }));
}

#[test]
fn a_documents_file_is_read_back_as_it_was_with_its_history() {
	let rules = note_rules();
	let mut doc = Doc::new(json!({ "zeta": 1, "text": "one", "alpha": [3, 2.5, { "k": null }] }), &rules).unwrap();
	let mut chunks = vec![doc.snapshot()];
	let first = doc.version();
	doc.change(&ops(json!([{ "op": "text", "path": "/text", "at": 3, "del": 0, "ins": " two" }, { "op": "add", "path": "/alpha/-", "value": true }])), &rules).unwrap();
	chunks.push(doc.take_update().unwrap());
	assert!(doc.take_update().is_none());

	// the state on disk gives the order of keys; the document gives the content and the history
	let again = Doc::load(&chunks, Some(&json!({ "zeta": 0, "text": "", "alpha": [] }))).unwrap();
	assert_eq!(again.state(), doc.state());
	assert_eq!(serde_json::to_string(again.state()).unwrap(), r#"{"zeta":1,"text":"one two","alpha":[3,2.5,{"k":null},true]}"#);
	assert_eq!(again.state_at(&first).unwrap(), json!({ "zeta": 1, "text": "one", "alpha": [3, 2.5, { "k": null }] }));
	assert_eq!(again.version(), doc.version());
}

#[test]
fn an_edit_made_outside_is_taken_in_as_the_smallest_change() {
	let rules = note_rules();
	let mut doc = Doc::new(json!({ "text": "Hello world" }), &rules).unwrap();
	let done = doc.take_in(json!({ "text": "Hello, wide world" }), &rules).unwrap();
	assert_eq!(Op::list_to_value(&done.ops), json!([{ "op": "text", "path": "/text", "at": 5, "del": 0, "ins": ", wide" }]));
	// a number written as 3.0 by another program is the same 3
	let rules = SchemaRules { schema: None, text_fields: &[] };
	let mut doc = Doc::new(json!({ "n": 3, "list": [1, 2, 3, 4] }), &rules).unwrap();
	assert!(doc.take_in(serde_json::from_str(r#"{ "list": [1, 2, 3, 4], "n": 3.0 }"#).unwrap(), &rules).unwrap().ops.is_empty());
	let done = doc.take_in(json!({ "n": 3, "list": [1, 9, 8, 3, 4] }), &rules).unwrap();
	assert_eq!(Op::list_to_value(&done.ops), json!([{ "op": "remove", "path": "/list/1" }, { "op": "add", "path": "/list/1", "value": 9 }, { "op": "add", "path": "/list/2", "value": 8 }]));
	assert_eq!(doc.state()["list"], json!([1, 9, 8, 3, 4]));
}

#[test]
fn a_move_inside_a_list_keeps_the_item_and_what_was_changed_in_it_meanwhile() {
	let schema = schema();
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	let mut doc = Doc::new(base(), &rules).unwrap();
	let done = doc.change(&ops(json!([{ "op": "move", "from": "/items/0", "path": "/items/1" }])), &rules).unwrap();
	assert_eq!(labels(doc.state()).into_iter().map(|(l, _)| l).collect::<Vec<_>>(), ["b", "a"]);
	assert_eq!(Op::list_to_value(&done.ops), json!([{ "op": "move", "from": "/items/0", "path": "/items/1" }]));
	// and it can be taken back
	let back = inverse(&base(), &done.ops).unwrap();
	doc.change(&back, &rules).unwrap();
	assert_eq!(doc.state(), &base());
}

#[test]
fn two_replicas_of_one_file_sync_and_the_cores_checks_still_hold() {
	let schema = schema();
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	let mut core = Doc::new(base(), &rules).unwrap();
	// a second replica starts from everything the Core has
	let mut far = Doc::load(&[core.updates_since(None).unwrap()], Some(&base())).unwrap();
	assert_eq!(far.state(), core.state());

	// both type in the title while apart, and each changes something else
	far.change(&ops(json!([{ "op": "text", "path": "/title", "at": 9, "del": 0, "ins": ", Lisbon" }, { "op": "replace", "path": "/meta/place", "value": "Porto" }])), &rules).unwrap();
	core.change(&ops(json!([{ "op": "text", "path": "/title", "at": 0, "del": 4, "ins": "Our trip" }, { "op": "replace", "path": "/items/0/done", "value": true }])), &rules).unwrap();
	let from_far = far.updates_since(Some(&core.have())).unwrap();
	let from_core = core.updates_since(Some(&far.have())).unwrap();
	let told = core.import(&from_far, &rules).unwrap();
	far.import(&from_core, &rules).unwrap();
	assert_eq!(core.state(), far.state());
	assert_eq!(core.state()["title"], "Our trip plan, Lisbon");
	assert_eq!(core.state()["meta"]["place"], "Porto");
	assert_eq!(core.state()["items"][0]["done"], true);
	assert_eq!(Op::list_to_value(&told.ops), json!([{ "op": "text", "path": "/title", "at": 13, "del": 0, "ins": ", Lisbon" }, { "op": "replace", "path": "/meta/place", "value": "Porto" }]));

	// a state that does not fit the schema is refused whole, and the Core keeps what it had
	let kept = core.state().clone();
	far.change(&ops(json!([{ "op": "replace", "path": "/meta", "value": { "owner": "x" } }])), &SchemaRules { schema: None, text_fields: &[] }).unwrap();
	let mut bad = Doc::load(&[far.updates_since(None).unwrap()], None).unwrap();
	bad.change(&ops(json!([{ "op": "replace", "path": "/items", "value": "none" }])), &SchemaRules { schema: None, text_fields: &[] }).unwrap();
	assert_eq!(core.import(&bad.updates_since(Some(&core.have())).unwrap(), &rules).unwrap_err().code, "invalid_state");
	assert_eq!(core.state(), &kept);

	// a `reject` field changed by a replica that had not seen the newest version is refused;
	// changed after seeing it, it is taken
	let mut late = Doc::load(&[core.updates_since(None).unwrap()], None).unwrap();
	core.change(&ops(json!([{ "op": "replace", "path": "/color", "value": "mint" }])), &rules).unwrap();
	late.change(&ops(json!([{ "op": "replace", "path": "/catalog", "value": "other" }])), &rules).unwrap();
	let unseen = late.updates_since(Some(&core.have())).unwrap();
	assert_eq!(core.import(&unseen, &rules).unwrap_err().code, "stale_rev");
	assert_eq!(core.state()["catalog"], "basic");
	let mut fresh = Doc::load(&[core.updates_since(None).unwrap()], None).unwrap();
	fresh.change(&ops(json!([{ "op": "replace", "path": "/catalog", "value": "other" }])), &rules).unwrap();
	core.import(&fresh.updates_since(Some(&core.have())).unwrap(), &rules).unwrap();
	assert_eq!(core.state()["catalog"], "other");
}

#[test]
fn many_random_changes_by_two_writers_never_part_the_document_from_its_state() {
	// a small generator, the same every run
	let mut seed: u64 = 0x5EED;
	let mut next = move |n: usize| {
		seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
		((seed >> 33) as usize) % n.max(1)
	};
	let rules = note_rules();
	let mut doc = Doc::new(json!({ "text": "The quick brown fox jumps over the lazy dog.", "list": [1, 2, 3] }), &rules).unwrap();
	let mut log: Vec<(Vec<u8>, Vec<Op>)> = vec![(doc.version(), vec![])];
	for round in 0..300 {
		// a writer who last saw the document a few changes ago
		let behind = next(4).min(log.len() - 1);
		let seen = log.len() - 1 - behind;
		let base = doc.state_at(&log[seen].0).unwrap();
		// a place between two characters of what that writer saw, counted in UTF-16 units
		let text = base["text"].as_str().unwrap().to_string();
		let chars: Vec<char> = text.chars().collect();
		let place = |upto: usize| chars[..upto].iter().map(|c| c.len_utf16()).sum::<usize>();
		let from = next(chars.len() + 1);
		let to = (from + next(3)).min(chars.len());
		let op = match next(5) {
			0 => Op::Add { path: "/list/-".into(), value: json!(round), list: None },
			1 if base["list"].as_array().unwrap().len() > 1 => Op::Remove { path: "/list/0".into(), list: None },
			2 => Op::Text { path: "/text".into(), at: place(from), del: place(to) - place(from), ins: String::new() },
			_ => Op::Text { path: "/text".into(), at: place(from), del: 0, ins: ["é", "ok ", "😀", "\n", "x"][next(5)].to_string() },
		};
		let since: Vec<Op> = log[seen + 1..].iter().flat_map(|(_, ops)| ops.clone()).collect();
		let done = if behind == 0 { doc.change(&[op], &rules) } else { doc.merge(&log[seen].0, &[op], &since, &rules) };
		match done {
			Ok(change) => log.push((change.version, change.ops)),
			// a true clash (the item was removed by the other writer) is a fair answer
			Err(e) => assert_eq!(e.code, "stale_rev", "{e}"),
		}
	}
	// the history replays to the same state, and the file reads back the same
	let mut again = Doc::load(&[doc.snapshot()], None).unwrap();
	assert_eq!(again.state(), doc.state());
	assert!(again.take_update().is_none());
}

/// A relay that only passes updates on cannot say what it has (private shares): the sender keeps
/// count. After taking in someone else's update, what is still to send is only what was written here.
#[test]
fn what_a_blind_relay_has_is_counted_by_the_sender() {
	let schema = schema();
	let rules = SchemaRules { schema: Some(&schema), text_fields: &[] };
	let mut ana = Doc::new(base(), &rules).unwrap();
	let whole = ana.updates_since(None).unwrap();
	let mut ben = Doc::load(&[whole.clone()], None).unwrap();
	let mut relay = Doc::load(&[whole], None).unwrap();
	let mut theirs = ana.have();
	// Ben writes; the relay has it and passes it on. Ana wrote something meanwhile, not yet sent.
	let from_ben = {
		let have = ben.have();
		ben.change(&ops(json!([{ "op": "replace", "path": "/meta/place", "value": "Porto" }])), &rules).unwrap();
		ben.updates_since(Some(&have)).unwrap()
	};
	relay.import(&from_ben, &rules).unwrap();
	ana.change(&ops(json!([{ "op": "replace", "path": "/meta/owner", "value": "scout" }])), &rules).unwrap();
	let before = ana.have();
	ana.import(&from_ben, &rules).unwrap();
	let after = ana.have();
	let resend_all = ana.updates_since(Some(&theirs)).unwrap();
	theirs = zimmo_doc::have_advance(&theirs, &before, &after).unwrap();
	let only_mine = ana.updates_since(Some(&theirs)).unwrap();
	assert!(only_mine.len() < resend_all.len(), "Ben's change is not sent back to the relay");
	relay.import(&only_mine, &rules).unwrap();
	assert_eq!(relay.state(), ana.state(), "and Ana's own change, written before his arrived, is not lost");
	// once the relay took it, there is nothing to send
	theirs = zimmo_doc::have_advance(&theirs, &[], &ana.have()).unwrap();
	assert!(zimmo_doc::have_same(&theirs, &ana.have()), "what the relay is known to have is what Ana has");
}
