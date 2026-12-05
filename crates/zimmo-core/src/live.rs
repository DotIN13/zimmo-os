//! The live link (spec §10.1): one WebSocket from a screen to the Core, `/api/live`, carrying
//! everything the shell needs both ways. It stands beside the plain doors (`/api/call`,
//! `/api/events`), which stay: a tool call is still a request with an answer, here or there.
//!
//! Every message is one JSON object in a text frame.
//!
//!   screen → Core
//!     { id, call: { tool, input } }             a tool call           → { id, ok, result } | { id, ok: false, error }
//!     { id, events: { cursor? } }               start hearing events  → { id, ok, result: { cursor } }, then { event } for each
//!     { id, open: { file, have? } }             keep a replica of a file's document
//!                                               → { id, ok, result: { id, file, rev, update, have, rules } }, then
//!                                                 { doc: { id, file, rev, update, have } } whenever it changes
//!     { id, push: { file, update, task? } }     a replica's own changes → { id, ok, result: { rev, have } }
//!     { id, close: { file } }                   stop keeping it
//!
//! `update` and `have` are base64 of Loro's own bytes: an update is what a replica is missing, and
//! `have` is the Core's version vector, which a replica sends back to say what it already has. The
//! same two messages, `open` and `push`, are what one Core says to another when a file is shared
//! (spec §8.2): the sync protocol is one protocol from screen to Core and from Core to web Core.
//!
//! **Order.** What a screen is told arrives in the order it happened. Calls that run at once are
//! run one after another, as they were sent (a call that may wait runs beside the line). And a
//! call's answer is sent after every event the Core had made by the time the call was done: a
//! screen that hears "done" has already heard what was done, by itself and by anyone before it.
//!
//! A pushed update passes the Core's checks like any change: the permission table for the file, the
//! app's schema, and `reject` fields; it becomes one revision in the file's log.

use crate::can::{Actor, Resource};
use crate::core::Core;
use crate::error::{ZError, ZResult};
use crate::http::Server;
use crate::tools::{call, hears, Ctx};
use crate::util::Rec;
use axum::extract::ws::{Message, WebSocket};
use base64::Engine;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, Notify};

fn b64(bytes: &[u8]) -> String {
	base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(text: &str) -> ZResult<Vec<u8>> {
	base64::engine::general_purpose::STANDARD.decode(text.trim()).map_err(|_| ZError::invalid("That is not base64"))
}

/// What one screen keeps open on this line.
#[derive(Default)]
struct Line {
	/// Hearing events, from this cursor on.
	events: bool,
	/// file id → what this screen's replica has (a version vector).
	docs: HashMap<String, Vec<u8>>,
}

/// How far the line's teller has got: the cursor of the last event it took off the Core's stream.
struct Told {
	at: AtomicI64,
	moved: Notify,
}

/// Sends a call's answer once the teller has passed every event made up to now.
async fn answer_in_order(core: &Arc<Core>, told: &Arc<Told>, out: &mpsc::Sender<Value>, answer: Value) {
	let upto = core.with(|inner| inner.events.cursor);
	let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(500);
	loop {
		let moved = told.moved.notified();
		tokio::pin!(moved);
		moved.as_mut().enable();
		if told.at.load(Ordering::SeqCst) >= upto || tokio::time::timeout_at(deadline, moved).await.is_err() {
			break;
		}
	}
	let _ = out.send(answer).await;
}

/// An event as a screen is told it: a window that opened comes with the address of its frame, which
/// only the Core's doors can make.
fn for_screen(server: &Arc<Server>, event: &Value) -> Value {
	let mut event = event.clone();
	if event.s("type") == "window.opened" && event["window"].is_object() {
		let address = server.frame_address(event["window"].s("id"));
		event["window"]["frame"] = json!(address);
	}
	event
}

/// One screen's line, from the moment the socket is open until it closes.
pub async fn run(server: Arc<Server>, person: Actor, socket: WebSocket) {
	let core = server.core.clone();
	let (mut sink, mut stream) = socket.split();
	let (out, mut outbox) = mpsc::channel::<Value>(256);
	let line = Arc::new(parking_lot::Mutex::new(Line::default()));
	// this screen's own name for its changes, so it can tell them from everyone else's
	let screen = crate::util::id("s_", 4);

	// one task writes; everything else hands it messages, so frames never interleave.
	// (For measuring only, ZIMMO_TEST_LINK: each message leaves that many ms after it was handed
	// over, in order, as on a far line.)
	let slow = crate::http::TEST_LINK.as_ref().map(|(ms, _)| *ms).unwrap_or(0);
	let (due_tx, mut due_rx) = mpsc::unbounded_channel::<(tokio::time::Instant, Value)>();
	tokio::spawn(async move {
		while let Some(message) = outbox.recv().await {
			if due_tx.send((tokio::time::Instant::now() + std::time::Duration::from_millis(slow), message)).is_err() {
				break;
			}
		}
	});
	let writer = tokio::spawn(async move {
		while let Some((due, message)) = due_rx.recv().await {
			if slow > 0 {
				tokio::time::sleep_until(due).await;
			}
			if sink.send(Message::Text(message.to_string().into())).await.is_err() {
				break;
			}
		}
		let _ = sink.close().await;
	});

	// what happens in the Core, told to this screen as it happens
	let (mut live, started_at) = core.with(|inner| (inner.events.listen(), inner.events.cursor));
	let told = Arc::new(Told { at: AtomicI64::new(started_at), moved: Notify::new() });
	let telling = {
		let (core, server, person, out, line, told) = (core.clone(), server.clone(), person.clone(), out.clone(), line.clone(), told.clone());
		tokio::spawn(async move {
			// when the telling ends (the screen locked, the line closed), no answer waits for it any more
			struct Ended(Arc<Told>);
			impl Drop for Ended {
				fn drop(&mut self) {
					self.0.at.store(i64::MAX, Ordering::SeqCst);
					self.0.moved.notify_waiters();
				}
			}
			let _ended = Ended(told.clone());
			let mut passed: Option<i64> = None;
			loop {
				// the event before this one has been handed to the writer: answers that waited for it may go
				if let Some(cursor) = passed.take() {
					told.at.fetch_max(cursor, Ordering::SeqCst);
					told.moved.notify_waiters();
				}
				let event = match live.recv().await {
					Ok(event) => event,
					// a screen that fell this far behind is told so, and reads the desktop again
					Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
						passed = Some(core.with(|inner| inner.events.cursor));
						let _ = out.send(json!({ "lagged": true })).await;
						continue;
					}
					Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
				};
				passed = event.get("cursor").and_then(Value::as_i64);
				let (wants_events, doc_have) = {
					let line = line.lock();
					(line.events, event.opt_s("id").filter(|_| event.s("type") == "state.changed").and_then(|id| line.docs.get(id).cloned()))
				};
				if let Some(have) = doc_have {
					let file_id = event.s("id").to_string();
					if let Some((rev, update, now_have)) = core.with(|inner| inner.store.sync_since(&file_id, &have)) {
						line.lock().docs.insert(file_id.clone(), now_have.clone());
						if out.send(json!({ "doc": { "id": file_id, "file": event["file"], "rev": rev, "update": b64(&update), "have": b64(&now_have), "origin": event.get("origin") } })).await.is_err() {
							return;
						}
					}
				}
				if wants_events && core.with(|inner| hears(inner, &person, &event)) {
					let event = for_screen(&server, &event);
					let locked = event.s("type") == "session.locked";
					if out.send(json!({ "event": event })).await.is_err() || locked {
						// when the person locks or logs out, this screen's line ends
						return;
					}
				}
			}
		})
	};

	while let Some(Ok(frame)) = stream.next().await {
		let text = match frame {
			Message::Text(text) => text.to_string(),
			Message::Close(_) => break,
			_ => continue,
		};
		let Ok(message) = serde_json::from_str::<Value>(&text) else {
			let _ = out.send(json!({ "ok": false, "error": { "code": "invalid_state", "message": "That is not JSON" } })).await;
			continue;
		};
		let id = message.get("id").cloned().unwrap_or(Value::Null);
		// a call may wait (for the person, for an event): it runs beside the line, not on it
		if let Some(asked) = message.get("call") {
			let (core, server, person, out, told, tool, input) = (core.clone(), server.clone(), person.clone(), out.clone(), told.clone(), asked.s("tool").to_string(), asked.get("input").cloned().unwrap_or(json!({})));
			let waits = crate::tools::may_wait(&tool);
			let run = async move {
				let mut answer = call(&core, Some(person), &tool, input, Ctx { from: json!({ "address": "shell" }), ..Default::default() }).await;
				if tool == "window_create" && answer.b("ok") {
					if let Some(window) = answer["result"].opt_s("id").map(str::to_string) {
						answer["result"]["frame"] = json!(server.frame_address(&window));
					}
				}
				answer["id"] = id;
				answer_in_order(&core, &told, &out, answer).await;
			};
			// a call that runs at once runs here, so two of them are never done in the other order
			if waits {
				tokio::spawn(run);
			} else {
				run.await;
			}
			continue;
		}
		let done = handle(&server, &person, &line, &screen, &message);
		let answer = match done {
			Ok(result) => json!({ "id": id, "ok": true, "result": result }),
			Err(err) => json!({ "id": id, "ok": false, "error": err.to_value() }),
		};
		if out.send(answer).await.is_err() {
			break;
		}
	}
	telling.abort();
	drop(out);
	let _ = writer.await;
}

/// Everything on the line that is answered at once.
fn handle(server: &Arc<Server>, person: &Actor, line: &Arc<parking_lot::Mutex<Line>>, screen: &str, message: &Value) -> ZResult<Value> {
	let core = &server.core;
	if let Some(asked) = message.get("events") {
		// events kept since the cursor are told first, in order, then the line is live
		let backlog = core.with(|inner| {
			let from = asked.get("cursor").and_then(Value::as_i64).unwrap_or(inner.events.cursor);
			line.lock().events = true;
			(inner.events.since(from, &|e| hears(inner, person, e)), inner.events.cursor)
		});
		// (kept events are told as live ones are: a window that opened meanwhile comes with its frame's address)
		return Ok(json!({ "cursor": backlog.1, "events": backlog.0.iter().map(|e| for_screen(server, e)).collect::<Vec<_>>(), "screen": screen }));
	}
	if let Some(asked) = message.get("open") {
		let have = asked.opt_s("have").map(unb64).transpose()?;
		return core.with(|inner| {
			let p = inner.store.norm(asked.s("file"))?;
			inner.must(person, "file.read", &Resource::path(&p))?;
			inner.open(&p, None)?;
			let (id, rev, update, now_have) = inner.store.sync_pull(&inner.db, &mut inner.apps, &p, have.as_deref())?;
			line.lock().docs.insert(id.clone(), now_have.clone());
			let rules = inner.store.rules_of(&mut inner.apps, &id);
			Ok(json!({ "id": id, "file": p, "rev": rev, "update": b64(&update), "have": b64(&now_have), "rules": rules }))
		});
	}
	if let Some(asked) = message.get("push") {
		let update = unb64(asked.s("update"))?;
		return core.with(|inner| {
			let p = inner.store.norm(asked.s("file"))?;
			let task = inner.tasks_resolve(person, asked.opt_s("task"))?;
			inner.must(person, "file.write", &Resource::path(&p).task(task.as_deref()))?;
			let done = inner.commit_update(&p, &update, person, task.as_deref(), Some(screen))?;
			// What this screen is known to have is left as it was: the change comes back to it with
			// everyone else's as a `doc` message, which costs a few bytes and can never skip a change
			// another writer made in the same moment.
			let have = inner.store.known(&done.id).map(|d| d.doc.have()).unwrap_or_default();
			Ok(json!({ "rev": done.rev, "have": b64(&have), "ops": zimmo_doc::Op::list_to_value(&done.ops) }))
		});
	}
	if let Some(asked) = message.get("close") {
		let closed = core.with(|inner| inner.store.norm(asked.s("file")).and_then(|p| inner.store.binding(&p, None)));
		if let Ok(binding) = closed {
			line.lock().docs.remove(binding.s("id"));
		}
		return Ok(json!({}));
	}
	Err(ZError::invalid("The live link takes call, events, open, push or close"))
}
