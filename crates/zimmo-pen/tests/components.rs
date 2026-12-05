//! Components by hand (spec CANVAS-CATCH-UP §1.2, §1.3): a copy's changes reset, a copy leads to its
//! component, slots a copy fills with its own items, and a theme looked at without changing the file.

use serde_json::{Value, json};
use zimmo_pen::engine::Engine;

fn engine(file: Value) -> Engine {
	let mut e = Engine::new();
	e.load(file).unwrap();
	e.set_viewport(1000.0, 800.0);
	e
}

fn field(e: &Engine, id: &str, key: &str) -> Value {
	e.doc.get(id).and_then(|n| n.get(key)).cloned().unwrap_or(Value::Null)
}

fn file() -> Value {
	json!({"version":"2.14","variables":{"ink":{"type":"color","value":[{"value":"#111111","theme":{"mode":"light"}},{"value":"#eeeeee","theme":{"mode":"dark"}}]}},"themes":{"mode":["light","dark"]},"children":[
		{"type":"frame","id":"card","reusable":true,"x":0,"y":0,"width":200,"height":120,"layout":"vertical","children":[
			{"type":"text","id":"title","content":"Title","fill":"$ink"},
			{"type":"frame","id":"body","slot":[],"width":"fill_container","height":40,"layout":"horizontal","children":[]}
		]},
		{"type":"frame","id":"chip","reusable":true,"x":0,"y":200,"width":60,"height":24,"fill":"#ddd"},
		{"type":"ref","id":"c1","ref":"card","x":300,"y":0,"fill":"#ff0000","descendants":{"title":{"content":"Hello"}}}
	]})
}

#[test]
fn a_part_resets_to_its_component_and_the_copy_resets_whole() {
	let mut e = engine(file());
	e.command("select", &json!({"keys": ["c1/title"]})).unwrap();
	assert_eq!(e.inspect()["items"][0]["changed"], json!(true));
	e.command("reset", &Value::Null).unwrap();
	assert_eq!(field(&e, "c1", "descendants"), json!({}), "the part\x27s change is gone");
	e.command("select", &json!({"keys": ["c1"]})).unwrap();
	assert_eq!(e.inspect()["items"][0]["changed"], json!(true), "its own fill is still a change");
	e.command("reset", &Value::Null).unwrap();
	assert_eq!(field(&e, "c1", "fill"), Value::Null);
	assert_eq!(field(&e, "c1", "x"), json!(300), "where it is stays");
	assert_eq!(e.inspect()["items"][0]["changed"], json!(false));
	e.command("undo", &Value::Null).unwrap();
	assert_eq!(field(&e, "c1", "fill"), json!("#ff0000"), "one step of undo");
}

#[test]
fn a_copy_leads_to_its_component() {
	let mut e = engine(file());
	e.command("select", &json!({"keys": ["c1/title"]})).unwrap();
	let done = e.command("goto", &Value::Null).unwrap();
	assert_eq!(done["component"], json!("card"));
	assert_eq!(e.inspect()["items"][0]["key"], json!("card"));
}

#[test]
fn a_slot_is_made_and_a_copy_fills_it_with_its_own_items() {
	let mut e = engine(file());
	e.command("select", &json!({"keys": ["c1/body"]})).unwrap();
	assert_eq!(e.inspect()["items"][0]["slotIn"], json!(true));
	e.command("fillSlot", &json!({"ref": "chip"})).unwrap();
	e.command("fillSlot", &json!({"ref": "chip"})).unwrap();
	let kids = field(&e, "c1", "descendants")["body"]["children"].clone();
	assert_eq!(kids.as_array().map(Vec::len), Some(2));
	assert_eq!(kids[0]["ref"], json!("chip"));
	let first = format!("c1/{}", kids[0]["id"].as_str().unwrap());
	assert!(e.scene.item(&e.doc, &first).is_some_and(|i| i.frame.w == 60.0), "what fills the slot is drawn as a copy of its own");
	e.command("select", &json!({"keys": ["chip"]})).unwrap();
	e.command("slot", &json!({"on": true})).unwrap();
	assert_eq!(field(&e, "chip", "slot"), json!([]));
	e.command("slot", &json!({"on": false})).unwrap();
	assert_eq!(field(&e, "chip", "slot"), Value::Null);
}

#[test]
fn a_theme_is_looked_at_without_changing_the_file() {
	let mut e = engine(file());
	let before = e.doc.to_json();
	assert_eq!(e.inspect()["theme"]["mode"], json!("light"));
	e.command("preview", &json!({"axis": "mode", "value": "dark"})).unwrap();
	assert_eq!(e.inspect()["theme"]["mode"], json!("dark"));
	assert_eq!(e.inspect()["preview"]["mode"], json!("dark"));
	assert_eq!(e.doc.to_json(), before, "nothing in the file changed");
	e.command("preview", &json!({"axis": "mode"})).unwrap();
	assert_eq!(e.inspect()["theme"]["mode"], json!("light"));
}
