//! Apps and parts as tools (spec §10.3): listing them, running an app's action on a file, installing,
//! switching off, going back a commit, publishing and fetching.
//!
//! What each of these does is in `packages.rs` and `packages/publish.rs`; here is who may ask for it.
//! Publishing and fetching wait on git and on the network, so they are calls that wait: they take
//! the Core's lock to plan and to finish, never while git runs.

use crate::can::{Actor, Resource};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::notices::Confirm;
use crate::packages::{action_ops, publish};
use crate::tools::{Ctx, Registry, Waiting};
use crate::util::Rec;
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub fn bind(r: &mut Registry) {
	r.sync("app_list", list);
	r.sync("app_actions", actions);
	r.sync("app_guide", guide);
	r.sync("app_call", call_action);
	r.sync("app_write", write);
	r.sync("app_disable", disable);
	r.sync("app_rollback", rollback);
	r.sync("part_list", part_list);
	r.sync("part_write", part_write);
	r.sync("part_rollback", part_rollback);
	r.sync("part_disable", part_disable);
	r.waits("app_publish", publish_app);
	r.waits("app_fetch", fetch_app);
}

fn owner_of(author: Option<&str>) -> Resource {
	match author {
		Some(author) => Resource::owner(author),
		None => Resource::none(),
	}
}

// ── apps ─────────────────────────────────────────────────────────────────────

fn list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	Ok(json!({ "apps": inner.apps_summaries() }))
}

fn actions(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let app = inner.apps.need(args.s("app"))?;
	let mut out = Map::new();
	for (name, def) in app.actions.as_object().into_iter().flatten() {
		let mut action = Map::new();
		if let Some(description) = def.get("description") {
			action.insert("description".into(), description.clone());
		}
		action.insert("input".into(), def.get("input").filter(|i| !i.is_null()).cloned().unwrap_or(json!({})));
		out.insert(name.clone(), Value::Object(action));
	}
	// the skills it brings: how to work in it well (skill_read { name })
	let skills = crate::tools::skills::names_of_app(&app);
	let mut answer = json!({ "app": app.app_ref(), "actions": out, "schema": app.schema });
	if !skills.is_empty() {
		answer["skills"] = json!(skills);
	}
	Ok(answer)
}

/// What an agent reads before it makes an app: the guide, and the starter app's files to copy.
/// Asked for the kit, it is the stylesheet every app's page starts from. They are read from this
/// install as they are, so what an agent learns is what this system runs on.
fn guide(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let lib = inner.install.join("system").join("lib");
	let read = |rel: &str| std::fs::read_to_string(lib.join(rel)).map_err(|_| ZError::not_found(format!("This install has no {rel}")));
	if args.opt_s("part") == Some("kit") {
		return Ok(json!({ "kit": read("frame.css")?, "from": "@lib/frame.css" }));
	}
	let mut starter = Map::new();
	for name in ["manifest.json", "index.html", "schema.json", "actions.json"] {
		starter.insert(name.into(), json!(read(&format!("starter.app/{name}"))?));
	}
	// the guide is the skill `app-creation` (tools/skills.rs): one text, whichever way it is asked for
	let guide = crate::tools::skills::one(&inner.install, "app-creation").ok_or_else(|| ZError::not_found("This install has no skill app-creation"))?;
	let more: Vec<Value> = crate::tools::skills::all(&inner.install).iter().filter(|s| ["ui-kit", "page-bridge", "workers", "network-and-keys", "pages"].contains(&s.name.as_str())).map(|s| json!({ "name": s.name, "description": s.description })).collect();
	Ok(json!({
		"guide": guide.text,
		"skills": more,
		"starter": starter,
		"next": "Write the starter's files into a folder ending in .app that you may write to, change them into your app (its id, name and file ending first), then call app_write with the folder and open a window on a new file to look at it.",
	}))
}

fn call_action(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let p = inner.store.norm(args.s("file"))?;
	inner.must(actor, "file.write", &Resource::path(&p).task(ctx.task()))?;
	let app = inner.apps.need(args.s("app"))?;
	let (_, _, _, state) = inner.read_state(&p)?;
	let ops = action_ops(&app, args.s("action"), args.get("input").filter(|i| !i.is_null()).unwrap_or(&json!({})), Some(&state))?;
	// a file that is open goes through its window, so the focus hold still protects the person
	let rev = match inner.desk_windows_of(&p).first() {
		Some(window) => inner.desk_change(window, None, &ops, None, actor, ctx.task())?.rev,
		None => inner.commit(&p, None, &ops, actor, ctx.task(), None, None)?.rev,
	};
	Ok(json!({ "file": p, "rev": rev, "action": args.s("action") }))
}

fn write(inner: &mut Inner, actor: &Actor, args: &Value, ctx: &Ctx) -> ZResult<Value> {
	let folder = inner.store.norm(args.s("folder"))?;
	inner.packages_install(actor, &folder, ctx.task())
}

fn disable(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let app = inner.apps.need(args.s("app"))?;
	inner.must(actor, "app.disable", &owner_of(app.author.as_deref()))?;
	if app.built_in && !actor.is_person() {
		return Err(ZError::no_capability("Built-in apps are switched off only by the person"));
	}
	let off = args.get("on") != Some(&Value::Bool(true));
	inner.apps.set_disabled(&app.id, off);
	if off {
		// an app that is switched off runs nowhere: its backend goes with it
		inner.backends_stop(&app.id);
	}
	let apps = inner.apps_summaries();
	inner.emit("shell.apps", json!({ "apps": apps }));
	Ok(json!({ "ok": true, "app": app.id, "disabled": off }))
}

fn rollback(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let app = inner.apps.need(args.s("app"))?;
	inner.must(actor, "app.disable", &owner_of(app.author.as_deref()))?;
	if args.b("list") {
		return Ok(json!({ "app": app.id, "versions": inner.apps.versions(&app.id) }));
	}
	let commit = inner.apps.rollback(&inner.store, &app.id, args.opt_s("commit").filter(|c| !c.is_empty()))?;
	let apps = inner.apps_summaries();
	inner.emit("shell.apps", json!({ "actor": actor.id, "apps": apps }));
	Ok(json!({ "ok": true, "app": app.id, "commit": commit, "versions": inner.apps.versions(&app.id) }))
}

// ── parts ────────────────────────────────────────────────────────────────────

fn part_list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	Ok(json!({ "parts": inner.parts_list() }))
}

fn part_write(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	inner.parts_write(actor, args.s("name"), args.opt_s("source"), args.opt_s("about"))
}

fn part_rollback(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let author = inner.parts_need(args.s("part"))?.s("author").to_string();
	inner.must(actor, "app.disable", &Resource::owner(author))?;
	inner.parts_rollback(args.s("part"), args.opt_s("commit").filter(|c| !c.is_empty()))
}

fn part_disable(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let author = inner.parts_need(args.s("part"))?.s("author").to_string();
	inner.must(actor, "app.disable", &Resource::owner(author))?;
	inner.parts_set_disabled(args.s("part"), args.get("on") != Some(&Value::Bool(true)))
}

// ── publishing and fetching ──────────────────────────────────────────────────

/// What git does for a publish or a fetch runs on a thread of its own, outside the lock.
async fn off_the_lock<T: Send + 'static>(work: impl FnOnce() -> ZResult<T> + Send + 'static) -> ZResult<T> {
	tokio::task::spawn_blocking(work).await.map_err(ZError::internal)?
}

fn publish_app(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key("Sign in first: session_login, then session_wait")) };
		// the person publishes at once; an agent's publish is checked, and waits for the person's press
		let plan = core.with_task(&ctx, |inner| -> ZResult<publish::Publishing> {
			let app = inner.apps.need(args.s("app"))?;
			if actor.is_person() {
				return inner.publish_plan(&app, &actor, args.get("accept") == Some(&Value::Bool(true)));
			}
			inner.must(&actor, "app.disable", &owner_of(app.author.as_deref()))?;
			let answer = inner.can(&actor, "app.publish", &Resource::none().task(ctx.task()));
			let findings = publish::scan(&inner.store.host(&app.folder)?);
			if answer.ok() && findings.is_empty() {
				return inner.publish_plan(&app, &actor, false);
			}
			let body = if findings.is_empty() {
				"It becomes a public repository; anyone can fetch this commit. The scan found no secrets or personal data.".to_string()
			} else {
				let seen: Vec<String> = findings.iter().take(3).map(|f| format!("{} ({}, line {})", f.s("what"), f.s("file"), f.i("line"))).collect();
				format!("The scan found what looks like {}. Publishing sends it out.", seen.join("; "))
			};
			let (app_ref, who) = (app.id.clone(), actor.clone());
			let n = inner.notices_confirm(
				&actor,
				Confirm { title: format!("Publish {} to {}?", app.name, app.id), body, allow: "app.publish", task: ctx.task(), yes: "Publish", no: "Cancel", kind: "publish", run: Box::new(move |inner| publish_at_a_press(inner, &app_ref, &who)) },
			)?;
			Err(ZError::new("needs_person", "Publishing needs the person's press").with("notification", n["id"].clone()).with("findings", json!(findings)))
		})?;
		let (plan, commit) = off_the_lock(move || {
			let commit = plan.commit()?;
			plan.push()?;
			Ok((plan, commit))
		})
		.await?;
		Ok(core.with(|inner| inner.publish_done(&plan, &commit)))
	})
}

/// The person said yes to an agent's publish. The answer carries the commit, so the commit is made
/// here and now; a push to a folder of repositories too. A push over the network is not waited for
/// inside the Core: it goes on by itself, and the person is told if it fails.
fn publish_at_a_press(inner: &mut Inner, app_ref: &str, by: &Actor) -> ZResult<Value> {
	let app = inner.apps.need(app_ref)?;
	let plan = inner.publish_plan(&app, by, true)?;
	let commit = plan.commit()?;
	if !plan.over_network() {
		plan.push()?;
		return Ok(inner.publish_done(&plan, &commit));
	}
	let mut out = inner.publish_done(&plan, &commit);
	out["pushing"] = json!(true);
	let (name, about) = (app.name.clone(), by.id.clone());
	inner.defer(move |core| {
		Box::pin(async move {
			let remote = plan.remote.clone();
			let pushed = off_the_lock(move || plan.push()).await;
			core.with(|inner| {
				let from = inner.core_actor();
				let tell = match pushed {
					Ok(()) => json!({ "kind": "info", "title": format!("{name} is published"), "body": remote, "about": about }),
					Err(e) => json!({ "kind": "error", "title": format!("{name} could not be published"), "body": e.message, "about": about }),
				};
				let _ = inner.notices_send(&from, &tell);
			});
		})
	});
	Ok(out)
}

fn fetch_app(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key("Sign in first: session_login, then session_wait")) };
		let (plan, before) = core.with_task(&ctx, |inner| -> ZResult<(publish::Fetching, Option<String>)> {
			if actor.is_agent() {
				inner.must(&actor, "app.write", &Resource::path(format!("{}/Agents/{}", inner.home(), actor.id)).task(ctx.task()))?;
			}
			let plan = inner.fetch_plan(args.s("app"), &actor)?;
			let before = inner.apps.get(&plan.id).map(|app| app.commit.clone());
			Ok((plan, before))
		})?;
		let (plan, got) = off_the_lock(move || {
			let got = plan.download()?;
			Ok((plan, got))
		})
		.await?;
		core.with_task(&ctx, |inner| {
			let out = inner.fetch_install(&plan, got)?;
			inner.tasks_record_app(ctx.task(), out.s("app"), before.as_deref());
			Ok(out)
		})
	})
}
