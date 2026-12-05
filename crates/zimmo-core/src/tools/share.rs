//! Sharing (spec §8, §10.3): a file shared through the person's web Core, who it is shared with,
//! and taking a share back. People share freely; an agent's ask to share is the person's to press.

use super::{Ctx, Registry, Waiting};
use crate::can::{Actor, Resource};
use crate::core::Core;
use crate::error::{ZError, ZResult};
use crate::notices::Confirm;
use crate::shares;
use crate::util::Rec;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn bind(r: &mut Registry) {
	r.waits("share_create", create);
	r.waits("share_list", list);
	r.waits("share_remove", remove);
}

const SIGN_IN: &str = "Sign in first: session_login, then session_wait";

fn create(core: Arc<Core>, actor: Option<Actor>, args: Value, ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key(SIGN_IN)) };
		// taking up an invitation, and changing a share of one's own, are the person's
		if args.opt_s("accept").is_some() {
			if !actor.is_person() {
				return Err(ZError::new("needs_person", "An invitation is taken up by the person"));
			}
			return shares::accept(&core, &actor, &args).await;
		}
		let path = core.with(|inner| inner.store.norm(args.s("path")))?;
		// by account (people: emails or handles): through the person's Zimmo Cloud account, on the
		// same file its installs sync. The person's own to do: it says who may read their file.
		if args.get("people").is_some() {
			if !actor.is_person() {
				return Err(ZError::new("needs_person", "Sharing a file with someone's account is the person's to do, in the share sheet"));
			}
			return crate::cloud::sync::share(&core, &args).await;
		}
		let already = core.with(|inner| inner.shares_of(&path).cloned());
		let link = args.list("with").iter().any(|w| w.opt_s("who") == Some("link") || w.as_str() == Some("link"));
		if !actor.is_person() {
			// S2: an agent never shares alone, and never makes a link at all
			if link {
				return Err(ZError::no_capability("Agents do not make links anyone can open; the person does").with("capability", json!("share.create")));
			}
			core.with_task(&ctx, |inner| -> ZResult<()> {
				inner.must(&actor, "file.read", &Resource::path(&path))?;
				let _ = inner.can(&actor, "share.create", &Resource::path(&path).task(ctx.task()));
				Ok(())
			})?;
			let (who, asked, shared) = (actor.clone(), args.clone(), core.clone());
			let name = path.rsplit('/').next().unwrap_or("this file").to_string();
			let n = core.with(|inner| {
				inner.notices_confirm(
					&actor,
					Confirm {
						title: format!("Share {name}?"),
						body: format!("{} wants to share it through your web Core. Only this file leaves this machine.", actor.name),
						allow: "share.create",
						task: ctx.task(),
						yes: "Share",
						no: "Cancel",
						kind: "confirm",
						run: Box::new(move |inner| {
							// the person agreed: the share is made in their name, and the agent hears through the notification
							let (core, who, asked) = (shared.clone(), who.clone(), asked.clone());
							inner.defer(move |_| {
								Box::pin(async move {
									// made in the person's name: it is their share, the agent only asked
									let person = core.with(|inner| inner.sessions.person().map(|p| p.s("id").to_string()).and_then(|id| inner.actor(&id)));
									let Some(person) = person else { return };
									let _ = who;
									if let Err(e) = shares::create(&core, &person, &asked).await {
										eprintln!("[share] a share the person agreed to could not be made: {}", e.message);
									}
								})
							});
							Ok(json!({ "sharing": true }))
						}),
					},
				)
			})?;
			return Err(ZError::new("needs_person", "Sharing needs the person's press").with("notification", n["id"].clone()));
		}
		match already {
			// already shared: one more invitation, a role set, a note left
			Some(share) => {
				if share.s("role") != "owner" && args.get("note").is_none() {
					return Err(ZError::no_capability("Only the owner of a share invites people or changes what they may do"));
				}
				shares::change(&core, &share, &args).await
			}
			None => shares::create(&core, &actor, &args).await,
		}
	})
}

fn list(core: Arc<Core>, actor: Option<Actor>, args: Value, _ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key(SIGN_IN)) };
		core.with(|inner| {
			let only = args.opt_s("path").map(|p| inner.store.norm(p)).transpose()?;
			let shares: Vec<Value> = inner
				.shares
				.list
				.values()
				.filter(|s| only.as_deref().is_none_or(|p| s.s("path") == p))
				// an agent hears of the shares of files it may read
				.filter(|s| actor.is_person() || inner.can(&actor, "file.read", &Resource::path(s.s("path"))).ok())
				.map(|s| inner.shares_view(s))
				.collect();
			// by account: one's own files with who each is shared with, and what others shared with this account
			let (mut by_account, mut with_me) = inner.csync_shares(only.as_deref());
			if !actor.is_person() {
				by_account.retain(|s| inner.can(&actor, "file.read", &Resource::path(s.s("path"))).ok());
				with_me.retain(|s| inner.can(&actor, "file.read", &Resource::path(s.s("path"))).ok());
			}
			let cloud = inner.link_state();
			Ok(json!({ "shares": shares, "byAccount": by_account, "withMe": with_me, "account": if cloud.s("state") == "registered" { cloud["user"].clone() } else { Value::Null }, "cloud": cloud["state"], "syncs": inner.csync_places(), "relay": inner.shares_relay().map(|r| json!({ "url": r["url"], "account": r["account"], "name": r["name"] })), "connected": inner.shares.up }))
		})
	})
}

fn remove(core: Arc<Core>, actor: Option<Actor>, args: Value, _ctx: Ctx) -> Waiting {
	Box::pin(async move {
		let Some(actor) = actor else { return Err(ZError::no_key(SIGN_IN)) };
		if !actor.is_person() {
			return Err(ZError::new("needs_person", "A share is ended, and people are taken out of it, by the person"));
		}
		// shared by account (cloud/sync.rs): one person taken out, everyone, or someone else's file left
		if args.opt_s("share").is_none() {
			let by_code = core.with(|inner| inner.store.norm(args.s("path")).is_ok_and(|p| inner.shares.list.values().any(|s| s.s("path") == p)));
			if !by_code || args.opt_s("person").is_some() {
				if let Some(done) = crate::cloud::sync::unshare(&core, &actor, &args).await? {
					return Ok(done);
				}
			}
		}
		let share = core.with(|inner| -> ZResult<Value> {
			// by its id: a private share this Core was not let into yet has no file to name
			if let Some(id) = args.opt_s("share") {
				return inner.shares.list.get(id).cloned().ok_or_else(|| ZError::not_found("There is no such share"));
			}
			let path = inner.store.norm(args.s("path"))?;
			inner.shares.list.values().find(|s| s.s("path") == path).cloned().ok_or_else(|| ZError::not_found(format!("{path} is not shared")))
		})?;
		// `with` names one member to take out; without it the whole share ends (or, someone else's, is left)
		if let Some(who) = args.opt_s("with") {
			return shares::change(&core, &share, &json!({ "set": { "account": who, "role": null } })).await;
		}
		shares::remove(&core, &share).await
	})
}
