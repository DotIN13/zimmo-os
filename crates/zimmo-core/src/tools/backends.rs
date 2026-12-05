//! Backends and jobs as tools (spec §10.3): starting, stopping and checking an app's backend,
//! reading what it wrote, and the long jobs that run under a task.
//!
//! What a backend is and how it is fenced is in `backends.rs`; here is who may ask for what.

use crate::backends::{start, Start};
use crate::can::{Actor, Resource};
use crate::core::{Core, Inner};
use crate::error::{ZError, ZResult};
use crate::tools::{Ctx, Registry, Waiting};
use crate::util::Rec;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn bind(r: &mut Registry) {
	r.waits("app_backend", backend);
	r.sync("app_logs", logs);
	r.sync("job_list", job_list);
	r.sync("job_stop", job_stop);
}

/// Starting waits for the backend to come up, so this is a call that waits.
fn backend(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key("Sign in first: session_login, then session_wait")) };
		let job = args.get("job") == Some(&Value::Bool(true));
		let (app, done) = core.with_task(&ctx, |inner| -> ZResult<_> {
			let app = inner.apps.need(args.s("app"))?;
			if args.s("do") == "status" {
				return Ok((app.clone(), Some(inner.backends_status(&app.id))));
			}
			inner.must(&actor, "backend.run", &Resource::none())?;
			if job {
				inner.must(&actor, "job.run", &Resource::none())?;
			}
			match args.s("do") {
				"stop" => Ok((app.clone(), Some(inner.backends_stop(&app.id)))),
				"start" => Ok((app, None)),
				other => Err(ZError::invalid(format!("app_backend does start, stop or status; not \"{other}\""))),
			}
		})?;
		match done {
			Some(done) => Ok(done),
			None => start(&core, &app, Start { task: ctx.task.clone(), job, by: Some(actor.id.clone()) }).await,
		}
	})
}

fn logs(inner: &mut Inner, _: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let app = inner.apps.need(args.s("app"))?;
	Ok(json!({ "app": app.id, "lines": inner.backends_logs(&app.id, args.i("since")) }))
}

fn job_list(inner: &mut Inner, _: &Actor, _: &Value, _: &Ctx) -> ZResult<Value> {
	Ok(json!({ "jobs": inner.backends_jobs() }))
}

fn job_stop(inner: &mut Inner, actor: &Actor, args: &Value, _: &Ctx) -> ZResult<Value> {
	let id = args.s("id");
	let job = inner.backends_jobs().into_iter().find(|j| j.s("id") == id).ok_or_else(|| ZError::not_found(format!("No job \"{id}\"")))?;
	if !actor.is_person() {
		inner.must(actor, "app.disable", &Resource::owner(job.s("by")))?;
	}
	inner.backends_stop_job(id)
}
