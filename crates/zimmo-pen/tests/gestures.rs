//! Every gesture and command of the editor, driven the way the page drives it: pointer events in
//! screen pixels, commands by name. The view starts at zoom 1 with the stage's corner at the
//! screen's, so a screen point and a stage point are the same number unless a test says otherwise.

use serde_json::{Value, json};
use zimmo_pen::engine::{Engine, Tool};
use zimmo_pen::{Document, Edit, Mods};

const NONE: Mods = Mods { shift: false, alt: false, meta: false, space: false };
const SHIFT: Mods = Mods { shift: true, alt: false, meta: false, space: false };
const META: Mods = Mods { shift: false, alt: false, meta: true, space: false };

fn engine(file: Value) -> Engine {
	let mut e = Engine::new();
	e.load(file).unwrap();
	e.set_viewport(1000.0, 800.0);
	e
}

/// Three loose boxes and a frame with two things in it.
fn desk() -> Value {
	json!({"version":"2.14","children":[
		{"type":"rectangle","id":"a","x":0,"y":0,"width":100,"height":100,"fill":"#f00"},
		{"type":"rectangle","id":"b","x":200,"y":0,"width":100,"height":100,"fill":"#0f0"},
		{"type":"rectangle","id":"c","x":400,"y":300,"width":50,"height":50,"fill":"#00f"},
		{"type":"frame","id":"page","name":"Page","x":0,"y":400,"width":300,"height":300,"layout":"none","fill":"#fff","children":[
			{"type":"rectangle","id":"in","x":20,"y":20,"width":60,"height":60,"fill":"#888"},
			{"type":"text","id":"title","x":100,"y":20,"content":"Title","fontSize":20}
		]}
	]})
}

fn click(e: &mut Engine, x: f64, y: f64, mods: Mods) {
	e.pointer_down(x, y, mods, 0, 1);
	e.pointer_up(x, y, mods);
}

fn double_click(e: &mut Engine, x: f64, y: f64) {
	click(e, x, y, NONE);
	e.pointer_down(x, y, NONE, 0, 2);
	e.pointer_up(x, y, NONE);
}

fn field(e: &Engine, id: &str, key: &str) -> Value {
	e.doc.get(id).and_then(|n| n.get(key)).cloned().unwrap_or(Value::Null)
}

fn num(e: &Engine, id: &str, key: &str) -> f64 {
	field(e, id, key).as_f64().unwrap_or(f64::NAN)
}

fn ids(e: &Engine, parent: Option<&str>) -> Vec<String> {
	let parent = parent.map(|p| e.doc.find(p).unwrap());
	e.doc.children_of(parent).iter().map(|&h| e.doc.node(h).unwrap().id.clone()).collect()
}

/// The operations a gesture sent, applied to a copy of the file, must give what the engine holds:
/// the Core, and anyone else's screen, sees exactly what the person did.
fn same_as_sent(e: &mut Engine, before: Value) {
	let mut copy = Document::from_json(before).unwrap();
	while let Some(ops) = e.take_change() {
		copy.apply_ops(&ops).unwrap();
		e.ack(&ops);
	}
	assert_eq!(copy.to_json(), e.state());
}

// ── selecting ────────────────────────────────────────────────────────────────

#[test]
fn a_click_selects_and_a_click_on_nothing_clears() {
	let mut e = engine(desk());
	click(&mut e, 50.0, 50.0, NONE);
	assert_eq!(e.selection, vec!["a"]);
	click(&mut e, 250.0, 50.0, NONE);
	assert_eq!(e.selection, vec!["b"]);
	click(&mut e, 50.0, 50.0, SHIFT);
	assert_eq!(e.selection, vec!["b", "a"]);
	click(&mut e, 50.0, 50.0, SHIFT);
	assert_eq!(e.selection, vec!["b"]);
	click(&mut e, 700.0, 100.0, NONE);
	assert!(e.selection.is_empty());
	assert!(e.take_change().is_none(), "selecting changes nothing in the file");
}

#[test]
fn a_click_takes_the_top_level_item_and_a_double_click_goes_in() {
	let mut e = engine(desk());
	click(&mut e, 40.0, 440.0, NONE);
	assert_eq!(e.selection, vec!["page"], "a click on a frame's child selects the frame");
	double_click(&mut e, 40.0, 440.0);
	assert_eq!(e.selection, vec!["in"]);
	assert_eq!(e.scope.as_deref(), Some("page"));
	// inside the frame now, its other child is one click away
	click(&mut e, 110.0, 430.0, NONE);
	assert_eq!(e.selection, vec!["title"]);
	// a click outside steps out again
	click(&mut e, 50.0, 50.0, NONE);
	assert_eq!((e.selection.clone(), e.scope.clone()), (vec!["a".to_owned()], None));
	// Command-click picks the deepest item at once
	click(&mut e, 40.0, 440.0, META);
	assert_eq!(e.selection, vec!["in"]);
	// and a frame is taken by its name above it
	click(&mut e, 10.0, 390.0, NONE);
	assert_eq!(e.selection, vec!["page"]);
}

#[test]
fn a_marquee_selects_what_it_touches() {
	let mut e = engine(desk());
	e.drag((350.0, 150.0), (150.0, 50.0), NONE);
	assert_eq!(e.selection, vec!["b"]);
	e.drag((-20.0, -20.0), (320.0, 120.0), NONE);
	assert_eq!(e.selection, vec!["a", "b"]);
	// with Shift a marquee adds to what is selected
	e.drag((380.0, 280.0), (470.0, 370.0), SHIFT);
	assert_eq!(e.selection, vec!["a", "b", "c"]);
	e.command("selectAll", &Value::Null).unwrap();
	assert_eq!(e.selection.len(), 4);
	e.command("escape", &Value::Null).unwrap();
	assert!(e.selection.is_empty());
}

// ── moving ───────────────────────────────────────────────────────────────────

#[test]
fn a_drag_moves_an_item_and_is_one_step_of_undo() {
	let mut e = engine(desk());
	let before = e.state();
	e.drag((450.0, 320.0), (650.0, 137.0), META);
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (600.0, 117.0));
	assert_eq!(e.selection, vec!["c"]);
	same_as_sent(&mut e, before.clone());
	assert!(e.undo());
	assert_eq!(e.state(), before);
	assert!(!e.undo(), "the whole drag was one step");
	assert!(e.redo());
	assert_eq!(num(&e, "c", "x"), 600.0);
}

#[test]
fn a_moving_item_snaps_to_its_neighbours_and_shows_the_guide() {
	let mut e = engine(desk());
	// c's left edge comes within reach of b's left edge (x 200)
	e.pointer_down(420.0, 320.0, NONE, 0, 1);
	e.pointer_move(300.0, 320.0, NONE);
	e.pointer_move(223.0, 320.0, NONE);
	assert_eq!(num(&e, "c", "x"), 200.0, "three pixels off, pulled onto the line");
	let overlay = e.overlay();
	let guides = overlay["guides"].as_array().unwrap();
	assert!(guides.iter().any(|g| g[0] == 200.0 && g[2] == 200.0), "a guide down x = 200: {guides:?}");
	// with Command held nothing snaps
	e.pointer_move(223.0, 320.0, META);
	assert_eq!(num(&e, "c", "x"), 203.0);
	e.pointer_up(223.0, 320.0, META);
	assert!(e.overlay()["guides"].as_array().unwrap().is_empty());
	// Shift holds the move to one axis
	e.pointer_down(230.0, 320.0, NONE, 0, 1);
	e.pointer_move(330.0, 340.0, Mods { shift: true, meta: true, ..NONE });
	e.pointer_up(330.0, 340.0, Mods { shift: true, meta: true, ..NONE });
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (303.0, 300.0));
}

#[test]
fn several_items_move_together_and_option_drag_copies() {
	let mut e = engine(desk());
	click(&mut e, 50.0, 50.0, NONE);
	click(&mut e, 250.0, 50.0, SHIFT);
	e.drag((250.0, 50.0), (250.0, 150.0), META);
	assert_eq!((num(&e, "a", "y"), num(&e, "b", "y")), (100.0, 100.0));
	assert_eq!(e.selection.len(), 2, "a drag that started on a selected item keeps the selection");
	// Option: the copies are carried off, the originals stay
	let before = e.state();
	click(&mut e, 420.0, 320.0, NONE);
	e.drag((420.0, 320.0), (620.0, 320.0), Mods { alt: true, meta: true, ..NONE });
	assert_eq!(num(&e, "c", "x"), 400.0);
	let copy = e.selection[0].clone();
	assert_ne!(copy, "c");
	assert_eq!((num(&e, &copy, "x"), field(&e, &copy, "fill")), (600.0, json!("#00f")));
	assert_eq!(ids(&e, None), vec!["a", "b", "c", copy.as_str(), "page"], "the copy sits just in front of its original");
	same_as_sent(&mut e, before.clone());
	e.undo();
	assert_eq!(e.state(), before, "the copy and its move are one step");
}

#[test]
fn escape_drops_a_drag_where_it_started() {
	let mut e = engine(desk());
	let before = e.state();
	e.pointer_down(420.0, 320.0, NONE, 0, 1);
	e.pointer_move(520.0, 420.0, META);
	assert_eq!(num(&e, "c", "x"), 500.0);
	e.cancel();
	assert_eq!(e.state(), before);
	assert_eq!(e.gesture_name(), "none");
	assert!(!e.redo(), "an abandoned drag is not something to make again");
}

#[test]
fn nudging_with_the_arrow_keys() {
	let mut e = engine(desk());
	click(&mut e, 420.0, 320.0, NONE);
	e.command("nudge", &json!({"dx": 1, "dy": 0})).unwrap();
	e.command("nudge", &json!({"dx": 0, "dy": -10})).unwrap();
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (401.0, 290.0));
}

// ── into and out of frames ───────────────────────────────────────────────────

#[test]
fn an_item_dragged_into_a_frame_becomes_its_child_where_it_was_dropped() {
	let mut e = engine(desk());
	let before = e.state();
	e.pointer_down(420.0, 320.0, NONE, 0, 1);
	e.pointer_move(300.0, 400.0, META);
	e.pointer_move(220.0, 620.0, META);
	assert!(e.overlay()["target"].is_array(), "the frame it would drop into is marked");
	e.pointer_up(220.0, 620.0, META);
	assert_eq!(ids(&e, Some("page")), vec!["in", "title", "c"]);
	// dropped with its corner at stage (200, 600): that is (200, 200) in the frame
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (200.0, 200.0));
	assert_eq!(e.item("c").unwrap().bounds.x, 200.0);
	same_as_sent(&mut e, before.clone());
	e.undo();
	assert_eq!(e.state(), before);
	// and out again, onto the bare canvas
	e.redo();
	double_click(&mut e, 220.0, 620.0);
	assert_eq!(e.selection, vec!["c"]);
	e.drag((220.0, 620.0), (620.0, 220.0), META);
	assert_eq!(ids(&e, None), vec!["a", "b", "page", "c"]);
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (600.0, 200.0));
}

#[test]
fn with_the_move_switch_a_reparent_is_one_move() {
	let mut e = engine(desk());
	e.moves = true;
	e.drag((420.0, 320.0), (220.0, 620.0), META);
	let ops: Vec<Value> = std::iter::from_fn(|| e.take_change().inspect(|ops| e.ack(ops))).flatten().collect();
	assert_eq!(ops[0], json!({"op":"test","path":"/children/2/id","value":"c"}), "every change says which item it is meant for");
	let moves: Vec<&Value> = ops.iter().filter(|op| op["op"] == "move").collect();
	assert_eq!(moves, vec![&json!({"op":"move","from":"/children/2","path":"/children/2/children/2"})]);
	assert!(!ops.iter().any(|op| op["op"] == "remove" || (op["op"] == "add" && op["path"].as_str().unwrap().ends_with("/2"))));
}

#[test]
fn a_child_of_a_row_is_lifted_and_dropped_at_a_new_place() {
	let mut e = engine(json!({"children":[
		{"type":"frame","id":"row","x":0,"y":0,"width":400,"height":100,"gap":10,"padding":10,"children":[
			{"type":"rectangle","id":"one","width":50,"height":50},{"type":"rectangle","id":"two","width":50,"height":50},{"type":"rectangle","id":"three","width":50,"height":50}
		]},
		{"type":"frame","id":"free","x":0,"y":300,"width":400,"height":200,"layout":"none"}
	]}));
	let before = e.state();
	double_click(&mut e, 30.0, 30.0);
	assert_eq!(e.selection, vec!["one"]);
	e.pointer_down(30.0, 30.0, NONE, 0, 1);
	e.pointer_move(100.0, 40.0, NONE);
	e.pointer_move(180.0, 40.0, NONE);
	// while it is carried nothing in the file changes: the row places it, not x and y
	assert_eq!(e.state(), before);
	assert!(e.overlay()["slot"].is_array(), "the place it would land is marked");
	e.pointer_up(180.0, 40.0, NONE);
	assert_eq!(ids(&e, Some("row")), vec!["two", "three", "one"]);
	assert_eq!(e.item("one").unwrap().bounds.x, 130.0);
	same_as_sent(&mut e, before);
	// out of the row into a frame with no layout: it takes the place it was dropped at
	e.pointer_down(150.0, 30.0, NONE, 0, 1);
	e.pointer_move(150.0, 200.0, NONE);
	e.pointer_move(150.0, 330.0, NONE);
	e.pointer_up(150.0, 330.0, NONE);
	assert_eq!(ids(&e, Some("free")), vec!["one"]);
	assert_eq!((num(&e, "one", "x"), num(&e, "one", "y")), (130.0, 10.0));
	// and from there into the row again, between the two that stayed
	e.drag((150.0, 330.0), (75.0, 40.0), NONE);
	assert_eq!(ids(&e, Some("row")), vec!["two", "one", "three"]);
}

// ── resizing and turning ─────────────────────────────────────────────────────

#[test]
fn each_of_the_eight_handles_moves_its_own_edges() {
	// the box is 100 by 100 at (200, 0); each handle is dragged 20 right and 10 down
	let cases = [
		("nw", (200.0, 0.0), (220.0, 10.0, 80.0, 90.0)),
		("n", (250.0, 0.0), (200.0, 10.0, 100.0, 90.0)),
		("ne", (300.0, 0.0), (200.0, 10.0, 120.0, 90.0)),
		("e", (300.0, 50.0), (200.0, 0.0, 120.0, 100.0)),
		("se", (300.0, 100.0), (200.0, 0.0, 120.0, 110.0)),
		("s", (250.0, 100.0), (200.0, 0.0, 100.0, 110.0)),
		("sw", (200.0, 100.0), (220.0, 0.0, 80.0, 110.0)),
		("w", (200.0, 50.0), (220.0, 0.0, 80.0, 100.0)),
	];
	for (name, at, want) in cases {
		let mut e = engine(desk());
		let before = e.state();
		click(&mut e, 250.0, 50.0, NONE);
		e.drag(at, (at.0 + 20.0, at.1 + 10.0), META);
		let got = (num(&e, "b", "x"), num(&e, "b", "y"), num(&e, "b", "width"), num(&e, "b", "height"));
		assert_eq!(got, want, "handle {name}");
		same_as_sent(&mut e, before.clone());
		e.undo();
		assert_eq!(e.state(), before, "handle {name}: one step of undo");
	}
}

#[test]
fn shift_keeps_the_shape_and_option_resizes_from_the_middle() {
	let mut e = engine(desk());
	click(&mut e, 250.0, 50.0, NONE);
	e.drag((300.0, 100.0), (350.0, 110.0), Mods { shift: true, meta: true, ..NONE });
	assert_eq!((num(&e, "b", "width"), num(&e, "b", "height")), (150.0, 150.0));
	e.undo();
	e.drag((300.0, 100.0), (310.0, 120.0), Mods { alt: true, meta: true, ..NONE });
	assert_eq!((num(&e, "b", "x"), num(&e, "b", "y"), num(&e, "b", "width"), num(&e, "b", "height")), (190.0, -20.0, 120.0, 140.0));
}

#[test]
fn a_resized_edge_snaps_to_a_neighbour() {
	let mut e = engine(desk());
	click(&mut e, 50.0, 50.0, NONE);
	// a's right edge is dragged to within reach of b's left edge at 200
	e.drag((100.0, 50.0), (197.0, 50.0), NONE);
	assert_eq!(num(&e, "a", "width"), 200.0);
}

#[test]
fn a_turned_item_resizes_along_its_own_axes() {
	let mut e = engine(json!({"children":[{"type":"rectangle","id":"r","x":300,"y":300,"width":100,"height":40,"rotation":90}]}));
	// turned a quarter counter-clockwise about its corner: its right edge is now its top, at y 200
	click(&mut e, 320.0, 250.0, NONE);
	assert_eq!(e.selection, vec!["r"]);
	// the east handle sits at the middle of that top edge; pulled 50 up, the box grows 50 wider
	e.drag((320.0, 200.0), (320.0, 150.0), META);
	assert_eq!((num(&e, "r", "width"), num(&e, "r", "height")), (150.0, 40.0));
	assert_eq!((num(&e, "r", "x"), num(&e, "r", "y")), (300.0, 300.0), "the opposite edge held still");
}

#[test]
fn several_items_resize_as_one_box() {
	let mut e = engine(desk());
	click(&mut e, 50.0, 50.0, NONE);
	click(&mut e, 250.0, 50.0, SHIFT);
	// the box round a and b is 300 wide; its right edge is dragged 300 further
	e.drag((300.0, 50.0), (600.0, 50.0), META);
	assert_eq!((num(&e, "a", "x"), num(&e, "a", "width")), (0.0, 200.0));
	assert_eq!((num(&e, "b", "x"), num(&e, "b", "width")), (400.0, 200.0));
	assert_eq!(num(&e, "b", "height"), 100.0);
}

#[test]
fn a_group_resized_scales_what_is_in_it_and_text_becomes_a_box() {
	let mut e = engine(json!({"children":[
		{"type":"group","id":"g","x":100,"y":100,"children":[{"type":"rectangle","id":"p","x":0,"y":0,"width":50,"height":50},{"type":"rectangle","id":"q","x":50,"y":50,"width":50,"height":50}]},
		{"type":"text","id":"t","x":400,"y":100,"content":"aaaa bbbb cccc","fontSize":10}
	]}));
	click(&mut e, 120.0, 120.0, NONE);
	assert_eq!(e.selection, vec!["g"]);
	e.drag((200.0, 200.0), (300.0, 300.0), META);
	assert_eq!((num(&e, "q", "x"), num(&e, "q", "y"), num(&e, "q", "width"), num(&e, "q", "height")), (100.0, 100.0, 100.0, 100.0));
	assert_eq!(num(&e, "p", "width"), 100.0);
	// the text is 77 wide and one line; made 40 wide it wraps and grows down
	click(&mut e, 410.0, 105.0, NONE);
	e.drag((477.0, 106.0), (440.0, 106.0), META);
	assert_eq!((field(&e, "t", "textGrowth"), num(&e, "t", "width")), (json!("fixed-width"), 40.0));
	assert_eq!(e.item("t").unwrap().laid.as_ref().unwrap().lines.len(), 3);
}

#[test]
fn turning_by_the_corner_about_the_middle() {
	let mut e = engine(desk());
	click(&mut e, 250.0, 50.0, NONE);
	// just outside the top-right corner; carried a quarter of the way round, clockwise on screen
	e.pointer_down(310.0, -10.0, NONE, 0, 1);
	assert_eq!(e.gesture_name(), "rotate");
	e.pointer_move(310.0, 110.0, NONE);
	e.pointer_up(310.0, 110.0, NONE);
	assert_eq!(num(&e, "b", "rotation"), -90.0);
	// the middle stayed at (250, 50)
	let (cx, cy) = e.item("b").unwrap().centre();
	assert!((cx - 250.0).abs() < 0.01 && (cy - 50.0).abs() < 0.01, "{cx} {cy}");
	// with Shift the turn goes in steps of fifteen degrees
	e.pointer_down(310.0, 110.0, NONE, 0, 1);
	e.pointer_move(330.0, 80.0, SHIFT);
	e.pointer_up(330.0, 80.0, SHIFT);
	assert_eq!(num(&e, "b", "rotation") % 15.0, 0.0);
	e.undo();
	e.undo();
	assert_eq!(field(&e, "b", "rotation"), Value::Null);
	assert_eq!(num(&e, "b", "x"), 200.0);
}

#[test]
fn the_pointer_shows_what_a_press_would_do() {
	let mut e = engine(desk());
	click(&mut e, 250.0, 50.0, NONE);
	assert_eq!(e.cursor(300.0, 100.0), "nwse-resize");
	assert_eq!(e.cursor(300.0, 50.0), "ew-resize");
	assert_eq!(e.cursor(250.0, 0.0), "ns-resize");
	assert_eq!(e.cursor(300.0, 0.0), "nesw-resize");
	assert_eq!(e.cursor(312.0, -12.0), "rotate");
	assert_eq!(e.cursor(250.0, 50.0), "default");
	e.set_tool(Tool::Rectangle);
	assert_eq!(e.cursor(250.0, 50.0), "crosshair");
	e.set_tool(Tool::Hand);
	assert_eq!(e.cursor(250.0, 50.0), "grab");
}

// ── arranging ────────────────────────────────────────────────────────────────

#[test]
fn group_and_ungroup_keep_everything_where_it_is() {
	let mut e = engine(desk());
	let before = e.state();
	click(&mut e, 250.0, 50.0, NONE);
	click(&mut e, 420.0, 320.0, SHIFT);
	let made = e.command("group", &Value::Null).unwrap();
	let g = made["id"].as_str().unwrap().to_owned();
	assert_eq!(ids(&e, None), vec!["a", g.as_str(), "page"]);
	assert_eq!(ids(&e, Some(&g)), vec!["b", "c"]);
	assert_eq!((num(&e, &g, "x"), num(&e, &g, "y"), num(&e, "c", "x"), num(&e, "c", "y")), (200.0, 0.0, 200.0, 300.0));
	assert_eq!(e.item("c").unwrap().bounds.x, 400.0, "on the stage nothing moved");
	assert_eq!(e.selection, vec![g.clone()]);
	same_as_sent(&mut e, before.clone());
	// the group moves as one
	e.drag((250.0, 50.0), (250.0, 150.0), META);
	assert_eq!(e.item("c").unwrap().bounds.y, 400.0);
	e.command("ungroup", &Value::Null).unwrap();
	assert_eq!(ids(&e, None), vec!["a", "b", "c", "page"]);
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (400.0, 400.0));
	assert_eq!(e.selection, vec!["b", "c"]);
	assert!(e.command("group", &Value::Null).is_ok());
	e.undo();
	e.undo();
	e.undo();
	e.undo();
	assert_eq!(e.state(), before);
}

#[test]
fn framing_the_selection() {
	let mut e = engine(desk());
	click(&mut e, 50.0, 50.0, NONE);
	click(&mut e, 250.0, 50.0, SHIFT);
	let f = e.command("frame", &Value::Null).unwrap()["id"].as_str().unwrap().to_owned();
	assert_eq!((field(&e, &f, "type"), num(&e, &f, "width"), num(&e, &f, "height"), field(&e, &f, "layout")), (json!("frame"), 300.0, 100.0, json!("none")));
	assert_eq!(ids(&e, Some(&f)), vec!["a", "b"]);
	assert_eq!(e.item("b").unwrap().bounds.x, 200.0);
	// items of two different parents cannot be grouped, and say why
	double_click(&mut e, 40.0, 440.0);
	click(&mut e, 420.0, 320.0, Mods { shift: true, meta: true, ..NONE });
	assert!(e.command("group", &Value::Null).unwrap_err().contains("same frame"));
}

#[test]
fn order_front_back_forward_backward() {
	let mut e = engine(desk());
	click(&mut e, 50.0, 50.0, NONE);
	e.command("order", &json!({"how":"front"})).unwrap();
	assert_eq!(ids(&e, None), vec!["b", "c", "page", "a"]);
	e.command("order", &json!({"how":"backward"})).unwrap();
	assert_eq!(ids(&e, None), vec!["b", "c", "a", "page"]);
	e.command("order", &json!({"how":"back"})).unwrap();
	assert_eq!(ids(&e, None), vec!["a", "b", "c", "page"]);
	e.command("order", &json!({"how":"forward"})).unwrap();
	assert_eq!(ids(&e, None), vec!["b", "a", "c", "page"]);
	// two neighbours keep their order between them
	click(&mut e, 250.0, 50.0, SHIFT);
	e.command("order", &json!({"how":"forward"})).unwrap();
	assert_eq!(ids(&e, None), vec!["c", "b", "a", "page"]);
}

#[test]
fn align_and_distribute() {
	let mut e = engine(desk());
	e.command("select", &json!({"keys":["a","b","c"]})).unwrap();
	e.command("align", &json!({"how":"bottom"})).unwrap();
	assert_eq!((num(&e, "a", "y"), num(&e, "b", "y"), num(&e, "c", "y")), (250.0, 250.0, 300.0));
	e.command("align", &json!({"how":"centre"})).unwrap();
	assert_eq!((num(&e, "a", "x"), num(&e, "b", "x"), num(&e, "c", "x")), (175.0, 175.0, 200.0));
	e.undo();
	// a 0..100, b 200..300, c 400..450: the gaps are 100 each already; move b and they are not
	e.apply(vec![Edit::set("b", "x", json!(120))]);
	e.command("distribute", &json!({"axis":"x"})).unwrap();
	assert_eq!(num(&e, "b", "x"), 200.0);
	assert!(e.command("distribute", &json!({"axis":"x"})).is_ok());
	// one item aligns to the frame it is in
	e.command("select", &json!({"keys":["in"]})).unwrap();
	e.command("align", &json!({"how":"right"})).unwrap();
	assert_eq!(num(&e, "in", "x"), 240.0);
	e.command("align", &json!({"how":"middle"})).unwrap();
	assert_eq!(num(&e, "in", "y"), 120.0);
}

#[test]
fn duplicate_delete_hide_lock_rename_flip() {
	let mut e = engine(desk());
	click(&mut e, 420.0, 320.0, NONE);
	let copy = e.command("duplicate", &Value::Null).unwrap()["ids"][0].as_str().unwrap().to_owned();
	assert_eq!((num(&e, &copy, "x"), num(&e, &copy, "y")), (410.0, 310.0));
	assert_eq!(e.selection, vec![copy.clone()]);
	e.command("delete", &Value::Null).unwrap();
	assert!(!e.doc.has(&copy) && e.selection.is_empty());
	e.command("rename", &json!({"key":"c","name":" Blue box "})).unwrap();
	assert_eq!(field(&e, "c", "name"), json!("Blue box"));
	e.command("hide", &json!({"key":"c"})).unwrap();
	assert_eq!(field(&e, "c", "enabled"), json!(false));
	click(&mut e, 420.0, 320.0, NONE);
	assert!(e.selection.is_empty(), "a hidden item is not there to click");
	e.command("hide", &json!({"key":"c"})).unwrap();
	assert_eq!(field(&e, "c", "enabled"), Value::Null);
	e.command("lock", &json!({"key":"c"})).unwrap();
	assert_eq!(field(&e, "c", "metadata"), json!({"type":"zimmo.item","locked":true}));
	click(&mut e, 420.0, 320.0, NONE);
	assert!(e.selection.is_empty(), "a locked item lets the pointer through");
	e.command("lock", &json!({"key":"c"})).unwrap();
	assert_eq!(field(&e, "c", "metadata"), Value::Null);
	click(&mut e, 420.0, 320.0, NONE);
	e.command("flip", &json!({"axis":"x"})).unwrap();
	assert_eq!(field(&e, "c", "flipX"), json!(true));
	e.command("flip", &json!({"axis":"x"})).unwrap();
	assert_eq!(field(&e, "c", "flipX"), Value::Null);
}

#[test]
fn the_layers_list_and_reordering_by_it() {
	let mut e = engine(desk());
	let rows = e.layers(&[]);
	let labels: Vec<&str> = rows.as_array().unwrap().iter().map(|r| r["label"].as_str().unwrap()).collect();
	assert_eq!(labels, vec!["Page", "Rectangle", "Rectangle", "Rectangle"], "front-most first");
	let rows = e.layers(&["page".into()]);
	let rows = rows.as_array().unwrap();
	assert_eq!((rows[1]["key"].as_str(), rows[1]["depth"].as_u64(), rows[1]["label"].as_str()), (Some("title"), Some(1), Some("Title")));
	assert_eq!(rows[0]["open"], true);
	// dragged in the list: c goes into the frame, behind everything in it, and stays where it is on the stage
	e.command("reorder", &json!({"keys":["c"],"parent":"page","index":0})).unwrap();
	assert_eq!(ids(&e, Some("page")), vec!["c", "in", "title"]);
	assert_eq!((num(&e, "c", "x"), num(&e, "c", "y")), (400.0, -100.0));
	assert_eq!(e.item("c").unwrap().bounds.y, 300.0);
	e.command("reorder", &json!({"keys":["title"],"index":0})).unwrap();
	assert_eq!(ids(&e, None), vec!["title", "a", "b", "page"]);
	assert_eq!(e.ancestors("in"), vec!["page"]);
}

// ── the inspector ────────────────────────────────────────────────────────────

#[test]
fn the_inspector_reads_and_sets_fields() {
	let mut e = engine(desk());
	click(&mut e, 250.0, 50.0, NONE);
	let facts = e.inspect();
	let item = &facts["items"][0];
	assert_eq!((item["key"].as_str(), item["kind"].as_str(), item["w"].as_f64(), item["props"]["fill"].as_str()), (Some("b"), Some("rectangle"), Some(100.0), Some("#0f0")));
	e.command("set", &json!({"set":{"fill":{"type":"gradient","gradientType":"linear","colors":[{"color":"#fff","position":0},{"color":"#000","position":1}]},"cornerRadius":12,"opacity":0.5,
		"stroke":"#111","strokeWidth":2,"effect":[{"type":"shadow","offset":{"x":0,"y":4},"blur":12,"color":"#0004"}]}})).unwrap();
	assert_eq!(field(&e, "b", "cornerRadius"), json!(12));
	assert_eq!(field(&e, "b", "fill")["type"], "gradient");
	e.command("setIn", &json!({"key":"b","path":["fill","rotation"],"value":90})).unwrap();
	assert_eq!(field(&e, "b", "fill")["rotation"], 90);
	e.command("set", &json!({"set":{"opacity":null}})).unwrap();
	assert_eq!(field(&e, "b", "opacity"), Value::Null);
	// a slider dragged is one step: the page opens and closes it
	e.command("stepBegin", &Value::Null).unwrap();
	for r in [1, 2, 3, 4] {
		e.command("set", &json!({"set":{"cornerRadius":r}})).unwrap();
	}
	e.command("stepEnd", &Value::Null).unwrap();
	e.undo();
	assert_eq!(field(&e, "b", "cornerRadius"), json!(12));
	// the picture follows
	let list = e.display();
	assert!(list.len() > 20);
}

#[test]
fn auto_layout_on_and_off() {
	let mut e = engine(desk());
	e.command("select", &json!({"keys":["page"]})).unwrap();
	e.command("layout", &json!({"mode":"vertical"})).unwrap();
	e.command("set", &json!({"set":{"gap":10,"padding":[20,20],"alignItems":"center"}})).unwrap();
	assert_eq!(e.item("in").unwrap().bounds, zimmo_pen::geom::Rect::new(120.0, 420.0, 60.0, 60.0));
	assert!(e.item("in").unwrap().flow);
	assert_eq!(e.inspect()["items"][0]["layout"], "vertical");
	// off again: the children keep the places the layout gave them
	e.command("layout", &json!({"mode":"none"})).unwrap();
	assert_eq!((num(&e, "in", "x"), num(&e, "in", "y")), (120.0, 20.0));
	assert_eq!(num(&e, "title", "y"), 90.0);
	// a child's sizing: fill the frame across
	e.command("layout", &json!({"mode":"vertical"})).unwrap();
	e.command("set", &json!({"keys":["in"],"set":{"width":"fill_container"}})).unwrap();
	assert_eq!(e.item("in").unwrap().bounds.w, 260.0);
	e.command("set", &json!({"keys":["page"],"set":{"height":"fit_content"}})).unwrap();
	assert_eq!(e.item("page").unwrap().bounds.h, 20.0 + 60.0 + 10.0 + 24.0 + 20.0);
}

// ── drawing ──────────────────────────────────────────────────────────────────

#[test]
fn the_box_tools_draw_what_is_dragged_out() {
	for (tool, kind) in [(Tool::Rectangle, "rectangle"), (Tool::Ellipse, "ellipse"), (Tool::Polygon, "polygon"), (Tool::Frame, "frame")] {
		let mut e = engine(desk());
		let before = e.state();
		e.set_tool(tool);
		e.drag((600.0, 100.0), (750.0, 180.0), NONE);
		let id = e.selection[0].clone();
		assert_eq!((field(&e, &id, "type"), num(&e, &id, "x"), num(&e, &id, "y"), num(&e, &id, "width"), num(&e, &id, "height")), (json!(kind), 600.0, 100.0, 150.0, 80.0));
		assert_eq!(e.tool, Tool::Select, "after one shape the pointer is back");
		assert_eq!(ids(&e, None).last().unwrap(), &id, "a new item is in front");
		same_as_sent(&mut e, before.clone());
		e.undo();
		assert_eq!(e.state(), before, "{kind}: drawing is one step");
	}
	// dragged up and to the left, with Shift for a square
	let mut e = engine(desk());
	e.set_tool(Tool::Rectangle);
	e.drag((700.0, 200.0), (640.0, 170.0), SHIFT);
	let id = e.selection[0].clone();
	assert_eq!((num(&e, &id, "x"), num(&e, &id, "y"), num(&e, &id, "width"), num(&e, &id, "height")), (640.0, 140.0, 60.0, 60.0));
	// a click alone makes one of a usual size
	e.set_tool(Tool::Ellipse);
	click(&mut e, 800.0, 600.0, NONE);
	let id = e.selection[0].clone();
	assert_eq!((num(&e, &id, "x"), num(&e, &id, "width")), (800.0, 100.0));
}

#[test]
fn a_shape_drawn_inside_a_frame_is_its_child() {
	let mut e = engine(desk());
	e.set_tool(Tool::Rectangle);
	e.drag((150.0, 550.0), (250.0, 650.0), NONE);
	let id = e.selection[0].clone();
	assert_eq!(e.doc.parent_id(&id).as_deref(), Some("page"));
	assert_eq!((num(&e, &id, "x"), num(&e, &id, "y")), (150.0, 150.0));
	// a new frame is named after the ones there are
	e.set_tool(Tool::Frame);
	e.drag((600.0, 400.0), (800.0, 500.0), NONE);
	assert_eq!(field(&e, &e.selection[0].clone(), "name"), json!("Frame 1"));
}

#[test]
fn lines_and_arrows_are_paths() {
	let mut e = engine(desk());
	e.set_tool(Tool::Line);
	e.drag((600.0, 100.0), (700.0, 150.0), NONE);
	let id = e.selection[0].clone();
	assert_eq!((field(&e, &id, "type"), field(&e, &id, "geometry"), num(&e, &id, "x"), num(&e, &id, "width"), num(&e, &id, "height")), (json!("path"), json!("M0 0L100 50"), 600.0, 100.0, 50.0));
	assert!(field(&e, &id, "fill").is_null() && field(&e, &id, "stroke").is_string());
	// drawn up and to the left, the line still starts where the press was
	e.set_tool(Tool::Line);
	e.drag((700.0, 300.0), (640.0, 260.0), NONE);
	assert_eq!(field(&e, &e.selection[0].clone(), "geometry"), json!("M60 40L0 0"));
	// with Shift a line keeps to the compass
	e.set_tool(Tool::Line);
	e.drag((600.0, 500.0), (700.0, 510.0), SHIFT);
	assert_eq!(num(&e, &e.selection[0].clone(), "height"), 0.0);
	e.set_tool(Tool::Arrow);
	e.drag((600.0, 600.0), (700.0, 600.0), NONE);
	let arrow = field(&e, &e.selection[0].clone(), "geometry");
	assert_eq!(arrow.as_str().unwrap().matches('M').count(), 2, "a shaft and a head: {arrow}");
	// the line can be picked again by a click on it, and not by a click in the empty part of its box
	click(&mut e, 650.0, 125.0, NONE);
	assert_eq!(e.selection, vec![id]);
	click(&mut e, 690.0, 105.0, NONE);
	assert!(e.selection.is_empty());
}

#[test]
fn the_pen_places_points_and_pulls_curves() {
	let mut e = engine(desk());
	let before = e.state();
	e.set_tool(Tool::Pen);
	click(&mut e, 600.0, 100.0, NONE);
	click(&mut e, 700.0, 100.0, NONE);
	// a press dragged pulls the handles of a curve out of the point
	e.pointer_down(700.0, 200.0, NONE, 0, 1);
	e.pointer_move(730.0, 200.0, NONE);
	e.pointer_up(730.0, 200.0, NONE);
	e.pointer_move(650.0, 250.0, NONE);
	let preview = e.overlay()["pen"].clone();
	assert_eq!(preview["points"].as_array().unwrap().len(), 3);
	assert!(preview["d"].as_str().unwrap().contains('C'), "{preview}");
	assert!(e.take_change().is_none(), "nothing is in the file until the outline ends");
	e.command("enter", &Value::Null).unwrap();
	let id = e.selection[0].clone();
	let d = field(&e, &id, "geometry");
	assert!(d.as_str().unwrap().starts_with("M0 0L100 0C"), "{d}");
	assert!(field(&e, &id, "fill").is_null(), "an open outline has no fill");
	assert_eq!((num(&e, &id, "x"), num(&e, &id, "y")), (600.0, 100.0));
	assert_eq!(e.tool, Tool::Select);
	same_as_sent(&mut e, before);
	// a click on the first point closes the outline, and a closed one is filled
	e.set_tool(Tool::Pen);
	click(&mut e, 800.0, 100.0, NONE);
	click(&mut e, 900.0, 100.0, NONE);
	click(&mut e, 850.0, 200.0, NONE);
	click(&mut e, 802.0, 101.0, NONE);
	let id = e.selection[0].clone();
	assert_eq!(field(&e, &id, "geometry"), json!("M0 0L100 0L50 100L0 0Z"));
	assert!(field(&e, &id, "fill").is_string());
	// Escape with one point placed leaves nothing behind
	e.set_tool(Tool::Pen);
	click(&mut e, 500.0, 500.0, NONE);
	let count = e.doc.count();
	e.cancel();
	assert_eq!(e.doc.count(), count);
	assert!(e.overlay()["pen"].is_null());
}

#[test]
fn text_is_made_typed_in_and_taken_away_when_left_empty() {
	let mut e = engine(desk());
	let before = e.state();
	e.set_tool(Tool::Text);
	click(&mut e, 600.0, 100.0, NONE);
	let id = e.selection[0].clone();
	assert_eq!(e.editing.as_deref(), Some(id.as_str()));
	let field_now = e.text_field().unwrap();
	assert_eq!((field_now["key"].as_str(), field_now["auto"].as_bool(), field_now["size"].as_f64()), (Some(id.as_str()), Some(true), Some(16.0)));
	// the new text leaves for the Core, as the page sends what there is on every frame
	let mut copy = Document::from_json(before.clone()).unwrap();
	let mut sent = Vec::new();
	let drain = |e: &mut Engine, copy: &mut Document, sent: &mut Vec<Value>| {
		while let Some(ops) = e.take_change() {
			copy.apply_ops(&ops).unwrap();
			e.ack(&ops);
			sent.extend(ops);
		}
	};
	drain(&mut e, &mut copy, &mut sent);
	for words in ["H", "He", "Hel", "Hello"] {
		e.command("text", &json!({"key": id, "content": words})).unwrap();
	}
	e.command("endText", &Value::Null).unwrap();
	assert_eq!(field(&e, &id, "content"), json!("Hello"));
	// each keystroke left as the smallest splice
	drain(&mut e, &mut copy, &mut sent);
	assert_eq!(copy.to_json(), e.state());
	assert!(sent.iter().any(|op| *op == json!({"op":"text","path":"/children/4/content","at":3,"del":0,"ins":"lo"})), "{sent:?}");
	e.undo();
	assert_eq!(e.state(), before, "the text and the words typed into it are one step");
	// typing in a text that is there: a double click
	double_click(&mut e, 110.0, 430.0);
	assert_eq!((e.selection.clone(), e.editing.clone()), (vec!["title".to_owned()], None), "the first double click goes into the frame");
	double_click(&mut e, 110.0, 430.0);
	assert_eq!(e.editing.as_deref(), Some("title"));
	assert!(e.overlay()["box"].is_null(), "no handles while typing");
	e.command("text", &json!({"key":"title","content":"Titles"})).unwrap();
	e.cancel();
	assert_eq!((field(&e, "title", "content"), e.editing.clone()), (json!("Titles"), None));
	// a new text left empty is taken away, and nothing is left to undo but what was there
	e.set_tool(Tool::Text);
	click(&mut e, 600.0, 300.0, NONE);
	let empty = e.selection[0].clone();
	e.command("endText", &Value::Null).unwrap();
	assert!(!e.doc.has(&empty));
	// a text dragged out wraps at the width it was given
	e.set_tool(Tool::Text);
	e.drag((600.0, 500.0), (760.0, 520.0), NONE);
	let wide = e.selection[0].clone();
	assert_eq!((field(&e, &wide, "textGrowth"), num(&e, &wide, "width")), (json!("fixed-width"), 160.0));
	// a note is a card to type in
	e.command("text", &json!({"key": wide, "content": "kept"})).unwrap();
	e.set_tool(Tool::Note);
	click(&mut e, 700.0, 650.0, NONE);
	let note = e.selection[0].clone();
	assert_eq!((field(&e, &note, "type"), num(&e, &note, "width"), e.editing.clone()), (json!("note"), 240.0, Some(note.clone())));
	assert!(e.doc.has(&wide), "starting another text ended the one before, which had words");
}

// ── components ───────────────────────────────────────────────────────────────

#[test]
fn components_instances_overrides_and_detach() {
	let mut e = engine(json!({"children":[
		{"type":"frame","id":"btn","x":0,"y":0,"padding":[8,16],"fill":"#06f","cornerRadius":8,"children":[{"type":"text","id":"label","content":"OK","fontSize":10,"fill":"#fff"}]}
	]}));
	click(&mut e, 10.0, 10.0, NONE);
	e.command("component", &Value::Null).unwrap();
	assert_eq!(field(&e, "btn", "reusable"), json!(true));
	assert_eq!(e.inspect()["components"], json!([{"id":"btn","label":"Frame"}]));
	// an instance, placed with its middle at a point
	let made = e.command("instance", &json!({"ref":"btn","at":[300, 200]})).unwrap();
	let inst = made["id"].as_str().unwrap().to_owned();
	assert_eq!(field(&e, &inst, "type"), json!("ref"));
	assert_eq!(e.item(&inst).unwrap().bounds.w, 43.0, "the copy is as big as its component");
	// a change to the component reaches the instance
	e.command("set", &json!({"keys":["label"],"set":{"content":"Save"}})).unwrap();
	assert_eq!(e.item(&inst).unwrap().bounds.w, 54.0);
	// into the instance: its label is picked and changed there only
	let (x, y) = e.item(&format!("{inst}/label")).unwrap().centre();
	double_click(&mut e, x, y);
	assert_eq!(e.selection, vec![format!("{inst}/label")]);
	assert_eq!(e.inspect()["items"][0]["part"], true);
	e.cancel();
	e.command("set", &json!({"keys":[format!("{inst}/label")],"set":{"content":"Cancel","fill":"#000"}})).unwrap();
	assert_eq!(field(&e, &inst, "descendants"), json!({"label":{"content":"Cancel","fill":"#000"}}));
	assert_eq!(field(&e, "label", "content"), json!("Save"));
	assert_eq!(e.item(&format!("{inst}/label")).unwrap().laid.as_ref().unwrap().lines[0].text, "Cancel");
	// a part of an instance cannot be dragged out of it or deleted: deleting hides it in this copy
	let at = e.item(&inst).unwrap().bounds;
	e.command("select", &json!({"keys":[format!("{inst}/label")]})).unwrap();
	e.drag((x, y), (x + 100.0, y), META);
	assert_eq!(e.item(&inst).unwrap().bounds, at);
	// the layers list shows the copy's parts under the instance
	let rows = e.layers(&[inst.clone()]);
	assert_eq!(rows[0]["instance"], true);
	assert_eq!((rows[1]["key"].as_str(), rows[1]["part"].as_bool()), (Some(format!("{inst}/label").as_str()), Some(true)));
	// a duplicate of a component is an instance of it
	e.command("select", &json!({"keys":["btn"]})).unwrap();
	let twin = e.command("duplicate", &Value::Null).unwrap()["ids"][0].as_str().unwrap().to_owned();
	assert_eq!((field(&e, &twin, "type"), field(&e, &twin, "ref")), (json!("ref"), json!("btn")));
	// detached, the instance is a plain copy with its changes kept and ids of its own
	e.command("select", &json!({"keys":[inst]})).unwrap();
	let plain = e.command("detach", &Value::Null).unwrap()["ids"][0].as_str().unwrap().to_owned();
	assert_eq!((field(&e, &plain, "type"), field(&e, &plain, "reusable")), (json!("frame"), Value::Null));
	let kid = ids(&e, Some(&plain))[0].clone();
	assert_ne!(kid, "label");
	assert_eq!(field(&e, &kid, "content"), json!("Cancel"));
	assert!(e.command("detach", &Value::Null).is_err(), "what is selected now is no instance");
}

#[test]
fn variables_and_themes() {
	let mut e = engine(desk());
	e.command("themes", &json!({"themes":{"mode":["light","dark"]}})).unwrap();
	e.command("variable", &json!({"name":"brand","value":{"type":"color","value":[{"value":"#4f46e5"},{"value":"#818cf8","theme":{"mode":"dark"}}]}})).unwrap();
	e.command("set", &json!({"keys":["a"],"set":{"fill":"$brand"}})).unwrap();
	let colour = |e: &mut Engine| {
		let list = e.display();
		let at = list.iter().position(|v| *v == zimmo_pen::display::FILL).unwrap();
		e.strings.get(list[at + 2]).to_owned()
	};
	assert_eq!(colour(&mut e), "#4f46e5");
	e.set_dark(true);
	assert_eq!(colour(&mut e), "#818cf8");
	// a frame may name its own theme, whatever the window's
	e.set_dark(false);
	e.command("set", &json!({"keys":["a"],"set":{"theme":{"mode":"dark"}}})).unwrap();
	assert_eq!(colour(&mut e), "#818cf8");
	assert_eq!(e.inspect()["variables"]["brand"]["type"], "color");
	e.command("variable", &json!({"name":"brand","value":null})).unwrap();
	assert!(e.inspect()["variables"].get("brand").is_none());
	e.undo();
	assert!(e.inspect()["variables"].get("brand").is_some());
}

// ── the clipboard ────────────────────────────────────────────────────────────

#[test]
fn copy_and_paste_within_a_canvas_and_into_another() {
	let mut e = engine(json!({"themes":{"mode":["light","dark"]},"variables":{"ink":{"type":"color","value":"#123"}},"children":[
		{"type":"frame","id":"btn","reusable":true,"x":0,"y":0,"width":80,"height":30,"fill":"$ink","children":[{"type":"text","id":"label","content":"OK"}]},
		{"type":"ref","id":"use","ref":"btn","x":200,"y":0},
		{"type":"rectangle","id":"box","x":0,"y":100,"width":50,"height":50,"fill":"$ink"}
	]}));
	e.command("select", &json!({"keys":["use","box"]})).unwrap();
	let clip = e.command("copy", &Value::Null).unwrap();
	assert_eq!(clip["pen.clipboard"], 1);
	assert_eq!(clip["nodes"].as_array().unwrap().len(), 2);
	assert!(clip["components"]["btn"].is_object() && clip["variables"]["ink"].is_object());
	// pasted where it came from: new ids, a little way off
	let made = e.command("paste", &json!({"data": clip})).unwrap();
	let pasted: Vec<String> = made["ids"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect();
	assert_eq!(pasted.len(), 2);
	assert!(!pasted.contains(&"use".to_owned()));
	assert_eq!((num(&e, &pasted[1], "x"), num(&e, &pasted[1], "y")), (20.0, 120.0));
	assert_eq!(e.selection, pasted);
	assert_eq!(e.doc.count(), 6, "the component was already here: it is not brought twice");
	// into an empty canvas: the component and the variable come too
	let mut other = engine(json!({"version":"2.14","children":[]}));
	let made = other.command("paste", &json!({"data": clip, "at": [500, 400]})).unwrap();
	assert_eq!(made["ids"].as_array().unwrap().len(), 2);
	assert!(other.doc.has("btn"));
	assert_eq!(other.inspect()["variables"]["ink"]["value"], "#123");
	let inst = made["ids"][0].as_str().unwrap();
	assert_eq!(other.item(inst).unwrap().kind(&other.doc), "frame", "the pasted instance finds its component");
	// centred on the point asked for: the two span (0..280, 0..150), so their middle (140, 75) goes to (500, 400)
	assert_eq!(num(&other, inst, "x"), 560.0);
	// cut is copy and delete; what is pasted from plain pen JSON goes in too
	e.command("select", &json!({"keys":["box"]})).unwrap();
	e.command("cut", &Value::Null).unwrap();
	assert!(!e.doc.has("box"));
	assert!(e.command("paste", &json!({"data": {"type":"ellipse","id":"box","width":10,"height":10}})).is_ok());
	assert!(e.command("paste", &json!({"data": "words"})).is_err());
}

// ── the view ─────────────────────────────────────────────────────────────────

#[test]
fn the_hand_the_space_bar_and_zoom() {
	let mut e = engine(desk());
	let before = e.state();
	e.set_tool(Tool::Hand);
	e.drag((500.0, 400.0), (400.0, 350.0), NONE);
	assert_eq!((e.camera.x, e.camera.y), (-100.0, -50.0));
	e.set_tool(Tool::Select);
	e.drag((50.0, 50.0), (150.0, 100.0), Mods { space: true, ..NONE });
	assert_eq!((e.camera.x, e.camera.y), (0.0, 0.0));
	// the middle button pans whatever the tool
	e.pointer_down(10.0, 10.0, NONE, 1, 1);
	e.pointer_move(20.0, 30.0, NONE);
	e.pointer_up(20.0, 30.0, NONE);
	assert_eq!((e.camera.x, e.camera.y), (10.0, 20.0));
	e.command("zoom", &json!({"to": 2})).unwrap();
	assert_eq!(e.camera.zoom, 2.0);
	e.command("zoom", &json!({"by": 0.5})).unwrap();
	assert_eq!(e.camera.zoom, 1.0);
	e.command("zoom", &json!({"fit": "all"})).unwrap();
	// everything spans 450 by 700: the height decides, with the margin
	assert!((e.camera.zoom - (800.0 - 128.0) / 700.0).abs() < 1e-9);
	e.command("select", &json!({"keys":["c"]})).unwrap();
	e.command("zoom", &json!({"fit": "selection"})).unwrap();
	assert_eq!(e.camera.zoom, 2.0);
	assert_eq!(e.state(), before, "looking about changes nothing in the file");
	// zoomed in, a drag still moves by stage units and handles stay the same size on screen
	let (sx, sy) = e.to_screen(425.0, 325.0);
	e.drag((sx, sy), (sx + 100.0, sy), META);
	assert_eq!(num(&e, "c", "x"), 450.0);
}

#[test]
fn every_command_has_a_name_and_an_unknown_one_says_so() {
	let mut e = engine(desk());
	assert!(e.command("nope", &Value::Null).unwrap_err().contains("no command"));
	assert!(e.command("tool", &json!({"name":"lasso"})).is_err());
	assert!(e.command("tool", &json!({"name":"frame"})).is_ok());
	assert_eq!(e.tool, Tool::Frame);
	assert!(e.command("insert", &json!({"node":{"type":"icon","library":"lucide","icon":"rocket","width":24,"height":24},"at":[500,500]})).is_ok());
	let id = e.selection[0].clone();
	assert_eq!((num(&e, &id, "x"), num(&e, &id, "y")), (488.0, 488.0));
	assert!(e.command("insert", &json!({"node":{"content":"no type"}})).is_err());
	assert!(e.describe().starts_with("Canvas: 7 items"));
}
