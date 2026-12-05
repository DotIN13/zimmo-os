//! Files: listing, reading, writing, moving, the Trash, history and bindings (spec §4, §10.3).
//!
//! Every tool here names a path, and asks the permission table about that path before it touches
//! anything.

use super::{Ctx, Registry};
use crate::can::{Actor, Resource};
use crate::core::Inner;
use crate::error::{ZError, ZResult};
use crate::notices::Confirm;
use crate::util::{set, Rec};
use base64::Engine;
use serde_json::{json, Value};

pub fn bind(r: &mut Registry) {
	r.sync("file_list", list);
	r.sync("file_read", read);
	r.sync("file_search", search);
	r.sync("file_write", write);
	r.sync("file_replace", replace);
	r.sync("file_move", move_);
	r.sync("file_copy", copy);
	r.sync("file_putback", put_back);
	r.sync("file_delete", delete);
	r.sync("file_purge", purge);
	r.sync("file_mkdir", mkdir);
	r.sync("file_meta", meta);
	r.sync("file_history", history);
	r.sync("file_restore", restore);
	r.sync("file_bind", bind_file);
}

/// The path a tool was given, made canonical, and allowed for a verb.
fn allowed(inner: &Inner, actor: &Actor, verb: &str, given: &str, ctx: &Ctx) -> ZResult<String> {
	let p = inner.store.norm(given)?;
	let resource = if verb == "file.read" { Resource::path(&p) } else { Resource::path(&p).task(ctx.task()) };
	inner.must(actor, verb, &resource)?;
	Ok(p)
}

fn list(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.read", args.s("path"), ctx)?;
	Ok(json!({ "path": p, "items": inner.store.list(&p)? }))
}

fn read(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.read", args.s("path"), ctx)?;
	inner.open(&p, None)?;
	let out = inner.store.read(&inner.db, &mut inner.apps, &p)?;
	if out.opt_s("content").or(out.opt_s("base64")).is_some_and(|c| c.encode_utf16().count() > 1_000_000) {
		return Err(ZError::new("too_large", format!("{p} is too large to return whole")));
	}
	Ok(out)
}

fn search(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let start = args.opt_s("in").map(str::to_string).unwrap_or(if actor.is_agent() { format!("~/Agents/{}", actor.id) } else { "~".into() });
	let within = allowed(inner, actor, "file.read", &start, ctx)?;
	let found = inner.store.search(args.s("query"), Some(&within), args.opt_s("type"))?;
	Ok(json!({ "matches": found.into_iter().filter(|m| inner.can(actor, "file.read", &Resource::path(m.s("path"))).ok()).collect::<Vec<_>>() }))
}

fn write(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.write", args.s("path"), ctx)?;
	let bytes = match args.opt_s("base64") {
		Some(b64) => base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|_| ZError::invalid("base64 is not base64"))?,
		None => args.s("content").as_bytes().to_vec(),
	};
	if bytes.len() > 50_000_000 {
		return Err(ZError::new("too_large", "A file write is at most 50 MB"));
	}
	if !inner.store.exists(&p) {
		let id = inner.create_file(&p, None, None, None, Some(&bytes), actor, ctx.task(), false)?;
		return Ok(json!({ "path": p, "version": inner.store.doc(&id).rev, "created": true }));
	}
	inner.open(&p, None)?;
	let (id, ops) = inner.store.write_ops(&inner.db, &mut inner.apps, &p, &bytes, args.get("baseVersion").and_then(Value::as_i64))?;
	let rev = inner.store.doc(&id).rev;
	if ops.is_empty() {
		return Ok(json!({ "path": p, "version": rev, "created": false, "unchanged": true }));
	}
	let done = inner.commit(&p, Some(rev), &ops, actor, ctx.task(), None, None)?;
	Ok(json!({ "path": p, "version": done.rev, "created": false }))
}

fn replace(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.write", args.s("path"), ctx)?;
	inner.open(&p, None)?;
	let (_, text) = inner.store.text(&inner.db, &mut inner.apps, &p)?;
	let (old, new) = (args.s("old"), args.s("new"));
	let count = if old.is_empty() { 0 } else { text.matches(old).count() };
	let shown: String = old.chars().take(60).collect();
	if count == 0 {
		return Err(ZError::new("no_match", format!("\"{shown}\" is not in {p}")));
	}
	if count > 1 && !args.b("all") {
		return Err(ZError::new("many_matches", format!("\"{shown}\" is in {p} {count} times; give more of the text around it, or set all")));
	}
	let next = if args.b("all") { text.replace(old, new) } else { text.replacen(old, new, 1) };
	let (id, ops) = inner.store.write_ops(&inner.db, &mut inner.apps, &p, next.as_bytes(), args.get("baseVersion").and_then(Value::as_i64))?;
	let rev = inner.store.doc(&id).rev;
	if ops.is_empty() {
		return Ok(json!({ "replaced": 0, "version": rev }));
	}
	let done = inner.commit(&p, Some(rev), &ops, actor, ctx.task(), None, None)?;
	Ok(json!({ "replaced": count, "version": done.rev }))
}

fn move_(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let a = allowed(inner, actor, "file.write", args.s("from"), ctx)?;
	let b = allowed(inner, actor, "file.write", args.s("to"), ctx)?;
	Ok(json!({ "path": inner.move_file(&a, &b, actor, ctx.task())? }))
}

fn copy(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let a = allowed(inner, actor, "file.read", args.s("from"), ctx)?;
	let b = allowed(inner, actor, "file.write", args.s("to"), ctx)?;
	inner.copy_file(&a, &b, actor, ctx.task())
}

fn put_back(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.write", args.s("path"), ctx)?;
	Ok(json!({ "path": inner.put_back(&p, actor, ctx.task())? }))
}

fn delete(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.delete", args.s("path"), ctx)?;
	if !inner.store.exists(&p) {
		return Err(ZError::not_found(format!("Nothing at {p}")));
	}
	Ok(json!({ "trashed": inner.trash_file(&p, actor, ctx.task())? }))
}

fn purge(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let bin = format!("{}/Trash", inner.home());
	let targets: Vec<String> = match args.opt_s("path").filter(|p| !p.is_empty()) {
		Some(p) => vec![inner.store.norm(p)?],
		None => inner.store.list(&bin)?.iter().map(|i| i.s("path").to_string()).collect(),
	};
	for target in &targets {
		inner.store.purge(target)?;
	}
	inner.emit("file.changed", json!({ "path": bin, "change": "changed" }));
	Ok(json!({ "purged": targets.len() }))
}

fn mkdir(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.write", args.s("path"), ctx)?;
	inner.store.mkdir(&p)?;
	inner.emit("file.changed", json!({ "actor": actor.id, "task": ctx.task, "path": p, "change": "created" }));
	Ok(json!({ "path": p }))
}

fn meta_of(inner: &mut Inner, p: &str) -> ZResult<Value> {
	if inner.store.exists(p) && !inner.store.is_folder(p) {
		inner.open(p, None)?;
	}
	inner.store.meta(&inner.db, &mut inner.apps, p)
}

fn meta(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.read", args.s("path"), ctx)?;
	meta_of(inner, &p)
}

fn history(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.read", args.s("path"), ctx)?;
	inner.open(&p, None)?;
	let mut history = inner.store.history(&inner.db, &mut inner.apps, &p)?;
	for entry in &mut history {
		let by = inner.actor(entry.s("actor")).map(|a| a.name).unwrap_or(entry.s("actor").to_string());
		set(entry, "by", by);
	}
	Ok(json!({ "path": p, "history": history }))
}

fn restore(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.write", args.s("path"), ctx)?;
	let id = inner.open(&p, None)?;
	let before = inner.store.doc(&id).rev;
	let version = args.get("version").and_then(Value::as_i64).ok_or_else(|| ZError::invalid("file_restore needs \"version\""))?;
	let done = inner.restore_file(&p, version, actor, ctx.task(), None)?;
	if !done.ops.is_empty() {
		inner.tasks_record(ctx.task(), &done.id, &done.path, done.rev, before, actor, false);
	}
	meta_of(inner, &p)
}

/// Does the binding itself; kept apart so it can also run when the person says yes.
fn do_bind(inner: &mut Inner, p: &str, app_ref: &str, role: Option<&str>, actor: &Actor, task: Option<&str>) -> ZResult<Value> {
	let app = inner.apps.need(app_ref)?;
	let before = inner.store.binding(p, None)?;
	inner.tasks_record_binding(task, p, json!({ "app": before.get("app").cloned().unwrap_or(Value::Null), "role": before.get("role").cloned().unwrap_or(Value::Null) }));
	let mut fill = json!({ "app": if app.built_in { app.id.clone() } else { app.app_ref() } });
	if let Some(role) = role {
		set(&mut fill, "role", role);
	}
	let bound = inner.store.binding(p, Some(fill))?;
	for window in inner.desk_windows_of(p) {
		inner.desk_rebind(&window, &app.app_ref());
	}
	inner.emit("file.changed", json!({ "actor": actor.id, "task": task, "path": p, "change": "changed" }));
	Ok(json!({ "path": p, "app": app.app_ref(), "role": bound.get("role").cloned().unwrap_or(Value::Null) }))
}

fn bind_file(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = allowed(inner, actor, "file.bind", args.s("path"), ctx)?;
	let app = inner.apps.need(args.s("app"))?;
	let role = args.opt_s("role").map(str::to_string);
	let author = app.author.as_deref().and_then(|a| inner.actor(a));
	if actor.is_agent() && author.as_ref().is_some_and(|a| a.is_agent()) {
		let answer = inner.can(actor, "file.bind.agent-app", &Resource::none().task(ctx.task()));
		if !answer.ok() {
			let (path, app_ref, who, task) = (p.clone(), args.s("app").to_string(), actor.clone(), ctx.task.clone());
			let n = inner.notices_confirm(
				actor,
				Confirm {
					title: format!("Open {} with {}?", p.rsplit('/').next().unwrap_or(&p), app.name),
					body: format!("{} wrote {}. From then on the file opens in it.", author.map(|a| a.name).unwrap_or_default(), app.name),
					allow: "file.bind.agent-app",
					task: ctx.task(),
					yes: "Open with it",
					no: "Cancel",
					kind: "confirm",
					run: Box::new(move |inner| do_bind(inner, &path, &app_ref, role.as_deref(), &who, task.as_deref())),
				},
			)?;
			return Err(ZError::new("needs_person", answer.message()).with("notification", n["id"].clone()));
		}
	}
	do_bind(inner, &p, args.s("app"), role.as_deref(), actor, ctx.task())
}
