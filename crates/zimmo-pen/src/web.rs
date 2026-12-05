//! The engine as a WebAssembly module: what the Canvas app's page calls.
//!
//! Everything crosses as numbers, strings of JSON, or a `Float32Array` (the display list). The page
//! gives one function back, the measurer: how wide a run of words is in a font, asked once per run.

use js_sys::Function;
use serde_json::Value;
use wasm_bindgen::prelude::*;

use crate::engine::Engine;
use crate::export::{Assets, needs, svg};
use crate::gesture::Mods;
use crate::text::Measure;

struct PageMeasure(Function);

impl Measure for PageMeasure {
	fn width(&self, text: &str, font: &str, letter_spacing: f64) -> f64 {
		self.0.call3(&JsValue::NULL, &JsValue::from_str(text), &JsValue::from_str(font), &JsValue::from_f64(letter_spacing)).ok().and_then(|v| v.as_f64()).unwrap_or(0.0)
	}
}

fn parse(text: &str) -> Result<Value, JsValue> {
	serde_json::from_str(text).map_err(|e| JsValue::from_str(&format!("Not JSON: {e}")))
}

fn keys(text: &str) -> Vec<String> {
	serde_json::from_str::<Vec<String>>(text).unwrap_or_default()
}

#[wasm_bindgen]
pub struct Pen {
	engine: Engine,
}

#[wasm_bindgen]
impl Pen {
	#[wasm_bindgen(constructor)]
	pub fn new(seed: f64) -> Pen {
		console_error_panic_hook::set_once();
		let mut engine = Engine::new();
		engine.seed(seed as u64);
		Pen { engine }
	}

	// ── the document ──

	pub fn load(&mut self, state: &str) -> Result<(), JsValue> {
		self.engine.load(parse(state)?).map_err(|e| JsValue::from_str(&e.0))
	}

	pub fn state(&self) -> String {
		self.engine.state().to_string()
	}

	/// The file as pen.dev saves it: two-space indents and a closing newline.
	pub fn file(&self) -> String {
		self.engine.doc.to_text()
	}

	pub fn set_measure(&mut self, measure: Function) {
		self.engine.set_measure(Box::new(PageMeasure(measure)));
	}

	pub fn remeasure(&mut self) {
		self.engine.remeasure();
	}

	pub fn set_dark(&mut self, dark: bool) {
		self.engine.set_dark(dark);
	}

	/// Whether a reorder leaves as one `move`, or as a removal and an insert.
	pub fn set_moves(&mut self, moves: bool) {
		self.engine.moves = moves;
	}

	// ── to and from the Core ──

	pub fn take_change(&mut self) -> Option<String> {
		self.engine.take_change().map(|ops| Value::Array(ops).to_string())
	}

	/// The Core took the change in flight, as these operations.
	pub fn ack(&mut self, ops: &str) -> Result<(), JsValue> {
		let Value::Array(ops) = parse(ops)? else { return Err(JsValue::from_str("Operations come as a list")) };
		self.engine.ack(&ops);
		Ok(())
	}

	/// With nothing on its way, makes what is shown what the Core holds; answers whether it differed.
	pub fn settle(&mut self) -> bool {
		self.engine.settle()
	}

	/// Whether the Core's changes could not be followed, so that its whole state is needed (`reconcile`).
	pub fn lost(&self) -> bool {
		self.engine.lost
	}

	pub fn pending(&self) -> bool {
		self.engine.pending()
	}

	pub fn apply_remote(&mut self, ops: &str) -> Result<(), JsValue> {
		let Value::Array(ops) = parse(ops)? else { return Err(JsValue::from_str("Operations come as a list")) };
		self.engine.apply_remote(&ops);
		Ok(())
	}

	pub fn reconcile(&mut self, state: &str) -> Result<bool, JsValue> {
		Ok(self.engine.reconcile(parse(state)?))
	}

	/// The Core refused the change in flight, and this is its state: what was on its way is made again on it.
	/// `again`: the Core said the change was written on a state that has moved on, so it is worth making again.
	pub fn refused(&mut self, state: &str, again: bool) -> Result<(), JsValue> {
		self.engine.refused(parse(state)?, again);
		Ok(())
	}

	pub fn repairs(&self) -> u32 {
		self.engine.repairs
	}

	// ── the view ──

	pub fn set_viewport(&mut self, w: f64, h: f64) {
		self.engine.set_viewport(w, h);
	}

	pub fn pan_by(&mut self, dx: f64, dy: f64) {
		self.engine.pan_by(dx, dy);
	}

	pub fn zoom_at(&mut self, sx: f64, sy: f64, factor: f64) {
		self.engine.zoom_at(sx, sy, factor);
	}

	/// The view as [x, y, zoom]: a stage point is on screen at `stage * zoom + (x, y)`.
	pub fn camera(&self) -> Vec<f64> {
		vec![self.engine.camera.x, self.engine.camera.y, self.engine.camera.zoom]
	}

	// ── the pointer and commands ──

	pub fn pointer_down(&mut self, x: f64, y: f64, mods: u32, button: u32, clicks: u32) {
		self.engine.pointer_down(x, y, Mods::from_bits(mods), button, clicks);
	}

	pub fn pointer_move(&mut self, x: f64, y: f64, mods: u32) {
		self.engine.pointer_move(x, y, Mods::from_bits(mods));
	}

	pub fn pointer_up(&mut self, x: f64, y: f64, mods: u32) {
		self.engine.pointer_up(x, y, Mods::from_bits(mods));
	}

	/// Runs a command by name with JSON arguments; answers JSON, or throws what went wrong in words.
	pub fn command(&mut self, name: &str, args: &str) -> Result<String, JsValue> {
		let args = if args.is_empty() { Value::Null } else { parse(args)? };
		self.engine.command(name, &args).map(|v| v.to_string()).map_err(|e| JsValue::from_str(&e))
	}

	// ── what to draw ──

	/// Counters that tell what changed: [picture, selection, marks over the picture, document].
	pub fn versions(&self) -> Vec<f64> {
		let v = self.engine.versions;
		vec![v.display as f64, v.selection as f64, v.overlay as f64, v.doc as f64]
	}

	pub fn display(&mut self) -> Vec<f32> {
		self.engine.display()
	}

	/// The strings the display lists name that the page has not been given yet, in order.
	pub fn new_strings(&mut self) -> Vec<String> {
		self.engine.strings.take_new().to_vec()
	}

	/// The display list of some items alone (all, for an empty list), after four numbers: the box
	/// it covers, as x, y, width, height.
	pub fn display_of(&mut self, keys_json: &str) -> Vec<f32> {
		let (list, area) = self.engine.display_of(&keys(keys_json));
		let mut out = vec![area.x as f32, area.y as f32, area.w as f32, area.h as f32];
		out.extend(list);
		out
	}

	/// The icons and pictures some items draw: { icons: ["lucide/rocket"], images: [url] }.
	pub fn needs(&mut self, keys_json: &str) -> String {
		let (list, _) = self.engine.display_of(&keys(keys_json));
		let (icons, images) = needs(&list, &self.engine.strings);
		serde_json::json!({ "icons": icons, "images": images }).to_string()
	}

	/// Some items (all, for an empty list) as an SVG document. `assets` is
	/// { icons: { "lucide/rocket": markup }, images: { url: address } }.
	pub fn svg(&mut self, keys_json: &str, assets: &str, background: Option<String>) -> String {
		let (list, area) = self.engine.display_of(&keys(keys_json));
		let given: Value = serde_json::from_str(assets).unwrap_or(Value::Null);
		let map = |key: &str| given.get(key).and_then(Value::as_object).map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect()).unwrap_or_default();
		svg(&list, &self.engine.strings, area, &Assets { icons: map("icons"), images: map("images") }, background.as_deref())
	}

	pub fn overlay(&self) -> String {
		self.engine.overlay().to_string()
	}

	pub fn cursor(&self, x: f64, y: f64) -> String {
		self.engine.cursor(x, y).to_owned()
	}

	pub fn layers(&self, open_json: &str) -> String {
		self.engine.layers(&keys(open_json)).to_string()
	}

	pub fn ancestors(&self, key: &str) -> String {
		serde_json::json!(self.engine.ancestors(key)).to_string()
	}

	pub fn inspect(&self) -> String {
		self.engine.inspect().to_string()
	}

	pub fn describe(&self) -> String {
		self.engine.describe()
	}

	/// The text being typed in, for the page to put a field over it; nothing when there is none.
	pub fn text_field(&self) -> Option<String> {
		self.engine.text_field().map(|v| v.to_string())
	}

	pub fn gesture(&self) -> String {
		self.engine.gesture_name().to_owned()
	}
}
