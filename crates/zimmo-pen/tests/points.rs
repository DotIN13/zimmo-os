//! A path's points edited by hand (spec CANVAS-CATCH-UP §1.4), driven as the page drives it.

use serde_json::{Value, json};
use zimmo_pen::Mods;
use zimmo_pen::engine::Engine;

const NONE: Mods = Mods { shift: false, alt: false, meta: false, space: false };

fn engine() -> Engine {
	let mut e = Engine::new();
	e.load(json!({"version":"2.14","children":[
		{"type":"path","id":"p","x":100,"y":100,"width":200,"height":100,"geometry":"M0 100L100 0L200 100","viewBox":[0,0,200,100],"stroke":"#000","strokeWidth":2}
	]}))
	.unwrap();
	e.set_viewport(1000.0, 800.0);
	e
}

fn field(e: &Engine, key: &str) -> Value {
	e.doc.get("p").and_then(|n| n.get(key)).cloned().unwrap_or(Value::Null)
}

fn dbl(e: &mut Engine, x: f64, y: f64) {
	e.pointer_down(x, y, NONE, 0, 1);
	e.pointer_up(x, y, NONE);
	e.pointer_down(x, y, NONE, 0, 2);
	e.pointer_up(x, y, NONE);
}

#[test]
fn two_clicks_show_the_points_and_a_point_dragged_reshapes_the_path() {
	let mut e = engine();
	dbl(&mut e, 150.0, 150.0);
	assert!(e.points.is_some(), "two clicks on the line show its points");
	assert_eq!(e.overlay()["points"]["anchors"].as_array().map(Vec::len), Some(3));
	// the top point, at (200, 100) on the stage, dragged up by 50
	e.drag((200.0, 100.0), (200.0, 50.0), NONE);
	assert_eq!(field(&e, "y"), json!(50.0), "the box grows up with the point");
	assert_eq!(field(&e, "height"), json!(150.0));
	assert_eq!(field(&e, "geometry"), json!("M0 150L100 0L200 150"), "the others stay where they were on the stage");
	e.command("undo", &Value::Null).unwrap();
	assert_eq!(field(&e, "geometry"), json!("M0 100L100 0L200 100"), "the drag is one step of undo");
}

#[test]
fn a_click_on_the_outline_adds_a_point_and_delete_takes_it_away() {
	let mut e = engine();
	e.command("select", &json!({"keys": ["p"]})).unwrap();
	e.command("enter", &Value::Null).unwrap();
	assert!(e.points.is_some(), "Enter shows a path\u{2019}s points");
	// halfway along the first line
	e.pointer_down(150.0, 150.0, NONE, 0, 1);
	e.pointer_up(150.0, 150.0, NONE);
	assert_eq!(e.overlay()["points"]["anchors"].as_array().map(Vec::len), Some(4));
	assert_eq!(field(&e, "geometry"), json!("M0 100L50 50L100 0L200 100"));
	e.command("delete", &Value::Null).unwrap();
	assert_eq!(field(&e, "geometry"), json!("M0 100L100 0L200 100"), "Delete takes the chosen point away, not the path");
	assert!(e.doc.get("p").is_some());
	e.command("escape", &Value::Null).unwrap();
	assert!(e.points.is_none(), "Escape leaves the points");
}
