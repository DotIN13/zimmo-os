//! A replica of one file's document, in the browser (spec §2.1, §10.1).
//!
//! The Core keeps each file as a merging document. A screen that wants to edit without waiting for
//! the Core (typing in a note, dragging on a canvas) keeps a replica: it opens the file on the live
//! link, builds a `Replica` from what the Core sends, applies its own changes to it as they are
//! made, and sends `outgoing()` to the Core; what the Core sends back goes into `incoming()`. Both
//! ends run this same code, so both merge to the same state.
//!
//! Everything crosses the boundary as JSON text or bytes: there is nothing here a page must learn
//! beyond JSON Patch.

use wasm_bindgen::prelude::*;
use zimmo_doc::{Doc, Op, SchemaRules};

#[wasm_bindgen]
pub struct Replica {
	doc: Doc,
	schema: Option<serde_json::Value>,
	text_fields: Vec<String>,
}

fn refusal(e: zimmo_doc::PatchError) -> JsError {
	JsError::new(&format!("{}: {}", e.code, e.message))
}

#[wasm_bindgen]
impl Replica {
	/// A replica from the Core's answer to `open`: its `update` bytes, the app's schema as JSON text
	/// (or nothing), and the names of the fields that are text whatever the schema says.
	#[wasm_bindgen(constructor)]
	pub fn new(update: &[u8], schema: Option<String>, text_fields: Vec<String>) -> Result<Replica, JsError> {
		let schema = match schema.filter(|s| !s.is_empty()) {
			Some(text) => Some(serde_json::from_str(&text).map_err(|e| JsError::new(&format!("The schema is not JSON: {e}")))?),
			None => None,
		};
		let mut doc = Doc::load(&[update.to_vec()], None).map_err(refusal)?;
		// what came from the Core is not ours to send back
		doc.take_update();
		Ok(Replica { doc, schema, text_fields })
	}

	fn with_rules<T>(&mut self, f: impl FnOnce(&mut Doc, &SchemaRules) -> T) -> T {
		let fields: Vec<&str> = self.text_fields.iter().map(String::as_str).collect();
		f(&mut self.doc, &SchemaRules { schema: self.schema.as_ref(), text_fields: &fields })
	}

	/// The state, as JSON text.
	pub fn state(&self) -> String {
		self.doc.state().to_string()
	}

	/// Applies this screen's own change (JSON Patch operations, as JSON text). Returns the
	/// operations as applied. Refused, with the same words as the Core's, when the result would not
	/// fit the schema.
	pub fn change(&mut self, ops: &str) -> Result<String, JsError> {
		let ops = Op::list_from_value(&serde_json::from_str(ops).map_err(|e| JsError::new(&format!("The operations are not JSON: {e}")))?).map_err(refusal)?;
		let done = self.with_rules(|doc, rules| doc.change(&ops, rules)).map_err(refusal)?;
		Ok(Op::list_to_value(&done.ops).to_string())
	}

	/// What this replica has that it has not handed out yet, to push to the Core; empty when there
	/// is nothing.
	pub fn outgoing(&mut self) -> Vec<u8> {
		self.doc.take_update().unwrap_or_default()
	}

	/// Takes an update from the Core. Returns the operations that turn the state before into the
	/// state after, as JSON text: what a page applies to what it shows.
	pub fn incoming(&mut self, update: &[u8]) -> Result<String, JsError> {
		// the Core has already checked what it sends; a replica does not check it again
		let unchecked = SchemaRules { schema: None, text_fields: &self.text_fields.iter().map(String::as_str).collect::<Vec<_>>() };
		let done = self.doc.import(update, &unchecked).map_err(refusal)?;
		// received changes are not ours to send back
		self.doc.take_update();
		Ok(Op::list_to_value(&done.ops).to_string())
	}

	/// What this replica has, to tell the Core when opening the file again after being away.
	pub fn have(&self) -> Vec<u8> {
		self.doc.have()
	}
}
