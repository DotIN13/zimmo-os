//! What actors hear (spec §2.4). Every event has a cursor that survives a restart; the newest few
//! thousand are kept, in the database and in memory, so a listener that was away catches up.
//!
//! An event is a JSON object: `{ cursor, type, at, actor, task, … }`. Whoever listens gets each one
//! as it happens over a broadcast channel; who may hear which is decided where they are sent
//! (`tools::hears`).

use crate::db::Db;
use crate::util::now;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use tokio::sync::broadcast;

const KEEP: usize = 6000;

pub type Event = Arc<Value>;

pub struct Events {
	pub cursor: i64,
	list: Vec<Event>,
	tx: broadcast::Sender<Event>,
}

impl Events {
	pub fn load(db: &Db) -> Events {
		let list: Vec<Event> = db.recent_events(5000).unwrap_or_default().into_iter().map(Arc::new).collect();
		let cursor = list.last().and_then(|e| e.get("cursor")).and_then(Value::as_i64).unwrap_or(0);
		Events { cursor, list, tx: broadcast::channel(4096).0 }
	}

	fn build(cursor: i64, kind: &str, payload: Value, passing: bool) -> Value {
		let mut e = Map::new();
		e.insert("cursor".into(), json!(cursor));
		e.insert("type".into(), json!(kind));
		e.insert("at".into(), json!(now()));
		e.insert("actor".into(), Value::Null);
		e.insert("task".into(), Value::Null);
		if passing {
			e.insert("passing".into(), json!(true));
		}
		if let Value::Object(fields) = payload {
			for (k, v) in fields {
				e.insert(k, v);
			}
		}
		Value::Object(e)
	}

	/// An event that is kept, with the next cursor.
	pub fn emit(&mut self, db: &Db, kind: &str, payload: Value) -> Event {
		self.cursor += 1;
		let event = Self::build(self.cursor, kind, payload, false);
		if let Err(e) = db.put_event(self.cursor, event["at"].as_i64().unwrap_or(0), kind, &event) {
			eprintln!("[core] an event could not be saved: {e}");
		}
		let event = Arc::new(event);
		self.list.push(event.clone());
		if self.list.len() > KEEP {
			self.list.drain(..1000);
		}
		let _ = self.tx.send(event.clone());
		event
	}

	/// An event for whoever is listening now, and nobody later: it is not kept and has no cursor of
	/// its own (it carries the last kept one). For what is only worth seeing live, like the words of
	/// an agent's answer as they come.
	pub fn whisper(&self, kind: &str, payload: Value) -> Event {
		let event = Arc::new(Self::build(self.cursor, kind, payload, true));
		let _ = self.tx.send(event.clone());
		event
	}

	/// The kept events after a cursor that `keep` lets through.
	pub fn since(&self, cursor: i64, keep: &dyn Fn(&Value) -> bool) -> Vec<Event> {
		let from = self.list.partition_point(|e| e["cursor"].as_i64().unwrap_or(0) <= cursor);
		self.list[from..].iter().filter(|e| keep(e)).cloned().collect()
	}

	pub fn listen(&self) -> broadcast::Receiver<Event> {
		self.tx.subscribe()
	}
}
