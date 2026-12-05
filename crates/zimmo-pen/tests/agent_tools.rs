//! What agents ask a drawing to check their work (spec CANVAS-CATCH-UP §2.7): every box after
//! layout with what goes wrong, and a free place for a new frame.

use serde_json::{Value, json};
use zimmo_pen::engine::Engine;

fn engine(children: Value) -> Engine {
	let mut e = Engine::new();
	e.load(json!({ "version": "2.14", "children": children })).unwrap();
	e.set_viewport(1000.0, 800.0);
	e
}

#[test]
fn the_boxes_say_where_layout_put_each_item_and_what_sticks_out() {
	let e = engine(json!([
		{"type":"frame","id":"screen","x":0,"y":0,"width":200,"height":100,"clip":true,"layout":"vertical","gap":10,"padding":10,"children":[
			{"type":"rectangle","id":"a","width":"fill_container","height":50},
			{"type":"rectangle","id":"b","width":"fill_container","height":50}
		]},
		{"type":"frame","id":"loose","x":300,"y":0,"width":100,"height":100,"layout":"none","children":[{"type":"rectangle","id":"far","x":80,"y":10,"width":60,"height":20}]}
	]));
	let boxes = e.boxes(None);
	let get = |id: &str| boxes["items"].as_array().unwrap().iter().find(|b| b["id"] == id).cloned().unwrap();
	assert_eq!((get("a")["x"].clone(), get("a")["y"].clone(), get("a")["width"].clone()), (json!(10.0), json!(10.0), json!(180.0)), "layout placed it");
	assert_eq!(get("b")["y"], json!(70.0));
	assert_eq!(get("b")["cut"], json!(true), "the second box is cut off by the screen");
	assert_eq!(get("screen")["overflows"], json!(true));
	assert_eq!(get("far")["outside"], json!(true), "reaches past a frame that does not cut");
	assert_eq!(e.boxes(Some("loose"))["items"].as_array().map(Vec::len), Some(2), "only what is under one item");
}

#[test]
fn room_is_found_beside_what_is_there_without_touching_it() {
	let mut e = engine(json!([{"type":"frame","id":"one","x":0,"y":0,"width":400,"height":300}]));
	let at = e.command("room", &json!({"width": 400, "height": 300})).unwrap();
	assert_eq!((at["x"].clone(), at["y"].clone()), (json!(500.0), json!(0.0)));
	let at = e.command("room", &json!({"width": 100, "height": 100, "near": "one"})).unwrap();
	assert_eq!(at["x"], json!(500.0));
}

#[test]
fn option_measures_from_the_selection_to_what_is_under_the_pointer() {
	use zimmo_pen::Mods;
	let alt = Mods { shift: false, alt: true, meta: false, space: false };
	let mut e = engine(json!([
		{"type":"rectangle","id":"a","x":0,"y":0,"width":100,"height":100},
		{"type":"rectangle","id":"b","x":160,"y":20,"width":50,"height":50}
	]));
	e.command("select", &json!({"keys": ["a"]})).unwrap();
	e.pointer_move(180.0, 40.0, alt);
	let m = e.overlay()["measure"].clone();
	assert_eq!(m.as_array().map(Vec::len), Some(1), "{m}");
	assert_eq!(m[0]["label"], json!("60"), "the gap across");
	e.pointer_move(180.0, 40.0, Mods { alt: false, ..alt });
	assert_eq!(e.overlay()["measure"], json!([]), "gone when Option is let go");
}
