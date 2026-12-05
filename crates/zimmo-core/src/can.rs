//! can(actor, verb, resource): the single decision every Core call goes through (spec §9.3).
//!
//! It reads one declarative table, `contracts/rules.json`, and combines in this order: Stop; the
//! actor's capabilities (an app's are already the intersection of its manifest and its author's);
//! what the person locked; soft holds on the window the person is looking at; standing grants the
//! person gave. The same table gives `tools/list` and `session_capabilities`, and
//! `contracts/can-cases.json` is a list of allowed and refused cases every Core must answer alike.

use crate::error::ZError;
use crate::util::{truthy, Rec};
use serde_json::{json, Value};
use std::sync::LazyLock;

pub static RULES: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../../../contracts/rules.json")).expect("contracts/rules.json is JSON"));

/// Anyone who acts: a person, an agent, an app's backend, a service, the Core itself (spec §2).
#[derive(Debug, Clone, Default)]
pub struct Actor {
	pub id: String,
	pub kind: String,
	pub name: String,
	pub avatar: Value,
	pub capabilities: Vec<String>,
	pub stopped: bool,
	/// An agent's mode: ask, edit, plan, auto.
	pub mode: String,
	/// The key a call was signed with.
	pub key: Option<String>,
	/// A person's screen: desktop, tablet or phone, and its session token.
	pub device: Option<String>,
	pub token: Option<String>,
}

impl Actor {
	pub fn is_person(&self) -> bool {
		self.kind == "person"
	}
	pub fn is_agent(&self) -> bool {
		self.kind == "agent"
	}
	/// `{ id, kind, name, avatar }`: an actor's public face.
	pub fn face(&self) -> Value {
		json!({ "id": self.id, "kind": self.kind, "name": self.name, "avatar": self.avatar })
	}
	fn called(&self) -> &str {
		if self.name.is_empty() { &self.id } else { &self.name }
	}
}

/// What a decision is made about.
#[derive(Debug, Clone, Default)]
pub struct Resource {
	pub path: Option<String>,
	pub owner: Option<String>,
	pub part: Option<String>,
	pub task: Option<String>,
	pub held: bool,
	pub arg: Option<String>,
}

impl Resource {
	pub fn none() -> Resource {
		Resource::default()
	}
	pub fn path(p: impl Into<String>) -> Resource {
		Resource { path: Some(p.into()), ..Default::default() }
	}
	pub fn owner(o: impl Into<String>) -> Resource {
		Resource { owner: Some(o.into()), ..Default::default() }
	}
	pub fn part(p: impl Into<String>) -> Resource {
		Resource { part: Some(p.into()), ..Default::default() }
	}
	pub fn arg(a: impl Into<String>) -> Resource {
		Resource { arg: Some(a.into()), ..Default::default() }
	}
	pub fn task(mut self, t: Option<&str>) -> Resource {
		self.task = t.map(str::to_string);
		self
	}
	pub fn held(mut self, held: bool) -> Resource {
		self.held = held;
		self
	}
}

/// What a decision is made in: the person's home, what they locked, the grants in force.
#[derive(Debug, Clone, Default)]
pub struct World {
	pub home: String,
	pub locked: Vec<String>,
	/// Each `{ actor, allow, task, until }`.
	pub grants: Vec<Value>,
	pub now: i64,
	/// In ask first: the person said yes to this agent's changes for this task.
	pub allowed: bool,
}

/// The table's word: yes, perhaps saying by what (a grant, auto mode), or a refusal.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
	Yes { by: Option<&'static str> },
	No { code: &'static str, message: String, capability: Option<String>, ask: Option<&'static str> },
}

impl Answer {
	pub fn ok(&self) -> bool {
		matches!(self, Answer::Yes { .. })
	}
	pub fn code(&self) -> Option<&'static str> {
		match self {
			Answer::Yes { .. } => None,
			Answer::No { code, .. } => Some(code),
		}
	}
	pub fn message(&self) -> &str {
		match self {
			Answer::Yes { .. } => "",
			Answer::No { message, .. } => message,
		}
	}
	/// The refusal as the error a call returns.
	pub fn into_result(self) -> Result<(), ZError> {
		match self {
			Answer::Yes { .. } => Ok(()),
			Answer::No { code, message, capability, ask } => {
				let mut e = ZError::new(code, message);
				if let Some(c) = capability {
					e = e.with("capability", json!(c));
				}
				if let Some(a) = ask {
					e = e.with("ask", json!(a));
				}
				Err(e)
			}
		}
	}
}

const YES: Answer = Answer::Yes { by: None };

fn no(code: &'static str, message: impl Into<String>) -> Answer {
	Answer::No { code, message: message.into(), capability: None, ask: None }
}

pub fn inside(child: &str, parent: &str) -> bool {
	child == parent || child.starts_with(&if parent.ends_with('/') { parent.to_string() } else { format!("{parent}/") })
}

fn split(cap: &str) -> (&str, Option<&str>) {
	match cap.find(':') {
		Some(at) => (&cap[..at], Some(&cap[at + 1..])),
		None => (cap, None),
	}
}

/// Does a list of capability strings cover the one needed? "fs.write:/Users/ana/Documents" covers
/// files under it.
pub fn holds<S: AsRef<str>>(capabilities: &[S], need: &str) -> bool {
	let (name, arg) = split(need);
	capabilities.iter().any(|cap| {
		let (cap_name, cap_arg) = split(cap.as_ref());
		if cap_name != name {
			return false;
		}
		let Some(cap_arg) = cap_arg else { return true };
		if cap_arg == "*" || Some(cap_arg) == arg {
			return true;
		}
		let Some(arg) = arg else { return false };
		if name.starts_with("fs.") {
			return inside(arg, cap_arg);
		}
		if name == "net" {
			return cap_arg.starts_with("*.") && arg.ends_with(&cap_arg[1..]);
		}
		false
	})
}

pub fn rule_for<'a>(verb: &str, kind: &str) -> Option<&'a str> {
	RULES["verbs"].get(verb)?.get(kind)?.as_str()
}

pub fn can(world: &World, actor: &Actor, verb: &str, resource: &Resource) -> Answer {
	let Some(row) = RULES["verbs"].get(verb) else { return no("no_capability", format!("There is no rule for \"{verb}\", so it is refused")) };
	if actor.kind == "core" {
		return if row.s("core") == "no" { no("no_capability", format!("The Core does not {verb}")) } else { YES };
	}
	if actor.stopped {
		return no("stopped", format!("{} is stopped; the person pressed Stop", actor.called()));
	}
	let rule = row.opt_s(&actor.kind).unwrap_or("no");
	// standing grants the person gave this actor that are still in force, for this task where they name one
	let grants: Vec<&str> = world
		.grants
		.iter()
		.filter(|g| g.s("actor") == actor.id && (!truthy(g.get("until")) || g.i("until") > world.now) && (!truthy(g.get("task")) || g.opt_s("task") == resource.task.as_deref()))
		.map(|g| g.s("allow"))
		.collect();
	let dotted = verb.replacen('.', " ", 1);

	if rule == "no" {
		return no("no_capability", refusal(actor, verb));
	}
	if rule == "home" {
		let Some(p) = &resource.path else { return YES };
		if inside(p, &world.home) {
			return YES;
		}
		if inside(p, "/System") && matches!(verb, "file.read" | "window.open" | "window.read") {
			return YES;
		}
		return no("no_capability", format!("{p} is outside {}", world.home));
	}
	if rule == "own" {
		if resource.owner.as_deref() == Some(&actor.id) {
			return YES;
		}
		return no("no_capability", format!("{} can only {dotted} its own", actor.called()));
	}
	if rule == "ask" {
		if grants.contains(&verb) {
			return Answer::Yes { by: Some("grant") };
		}
		return no("needs_person", format!("{dotted} needs the person's press"));
	}
	if let Some(name) = rule.strip_prefix("cap:") {
		let arg = if name.starts_with("fs.") { resource.path.as_deref() } else { resource.part.as_deref().or(resource.arg.as_deref()) };
		let need = match arg {
			Some(a) => format!("{name}:{a}"),
			None => name.to_string(),
		};
		// everyone may read /System (spec §9.3)
		let system = name == "fs.read" && resource.path.as_deref().is_some_and(|p| inside(p, "/System"));
		let mut held: Vec<&str> = actor.capabilities.iter().map(String::as_str).collect();
		held.extend(&grants);
		if !system && !holds(&held, &need) {
			return Answer::No { code: "no_capability", message: format!("{} does not hold {need}", actor.called()), capability: Some(need), ask: None };
		}
		if name.starts_with("fs.") && name != "fs.read" && resource.path.as_deref().is_some_and(|p| inside(p, "/System")) {
			return no("no_capability", "/System is read-only");
		}
	}
	if verb == "shell.customize" && actor.kind != "person" {
		if let Some(part) = resource.part.as_deref().filter(|p| world.locked.iter().any(|l| l == p)) {
			return Answer::No { code: "no_capability", message: format!("The person locked the {part}"), capability: Some(format!("shell.customize:{part}")), ask: None };
		}
	}
	// the window the person is looking at is held, unless they let this agent edit live (spec §5)
	if row.b("holds") && resource.held && actor.kind != "person" {
		return no("held", "The person is working in that window; the change waits behind a bar until they apply it");
	}
	YES
}

// ── modes: how much an agent does before asking (the person sets one for each agent) ──────────────
//
//   ask    ask first: its first change in a task waits for the person's press, which lasts the task
//   edit   edit freely: it changes what its capabilities reach, without asking
//   plan   plan only: it looks and says what it would do, and changes nothing
//   auto   it reaches anything in the person's home without asking; locked parts stay locked
//
// The words are the ones Decks uses for the same choice.

pub const MODES: [&str; 4] = ["ask", "edit", "plan", "auto"];

/// What an agent may do in plan only, and never has to ask for in ask first: look, and talk to the person.
const LOOKS: [&str; 10] = ["file.read", "app.read", "desktop.read", "window.read", "notify.question", "notify.tell", "notify.read", "task.read", "log.read", "event.read"];

/// Lays an agent's mode over the table's answer.
pub fn in_mode(answer: Answer, world: &World, actor: &Actor, verb: &str, resource: &Resource) -> Answer {
	if actor.kind != "agent" || RULES["verbs"].get(verb).is_none() {
		return answer;
	}
	let mode = if actor.mode.is_empty() { "edit" } else { &actor.mode };
	let who = actor.called();
	let looks = LOOKS.contains(&verb);
	if mode == "plan" && !looks {
		return no("plan_only", format!("{who} is on plan only: look at what you need, then say what you would do, as short numbered steps. Nothing is changed in this mode; the person switches it when they want the plan carried out."));
	}
	if mode == "auto" {
		if let Answer::No { code: "no_capability", capability: Some(cap), .. } = &answer {
			let (name, arg) = split(cap);
			let reach = if name == "shell.customize" { !world.locked.iter().any(|l| Some(l.as_str()) == arg) } else { name.starts_with("fs.") && arg.is_some_and(|a| inside(a, &world.home)) };
			if reach {
				return Answer::Yes { by: Some("auto") };
			}
		}
	}
	if mode == "ask" && answer.ok() && !looks && !world.allowed {
		let own = resource.path.as_deref().is_some_and(|p| inside(p, &format!("{}/Agents/{}", world.home, actor.id)));
		if !own {
			return Answer::No { code: "needs_person", message: format!("{who} is on ask first: the person is asked once for this task."), capability: None, ask: Some("changes") };
		}
	}
	answer
}

fn refusal(actor: &Actor, verb: &str) -> String {
	let who = match actor.kind.as_str() {
		"agent" => "Agents",
		"app" => "Apps",
		"service" => "Services",
		_ => "People",
	};
	let what = match verb {
		"window.focus" => "never take focus",
		"workspace.switch" => "never switch the person's view",
		"session.approve" => "cannot approve sign-ins",
		"session.unlock" => "cannot unlock",
		"key.create" => "cannot make keys",
		"agent.create" => "cannot create agents",
		"agent.edit" => "cannot change capabilities",
		"file.purge" => "delete to the Trash only",
		"notify.ask" => "cannot send asks of the Core's kinds",
		"share.link" => "never make link shares",
		_ => return format!("{who} may not {}", verb.replacen('.', " ", 1)),
	};
	format!("{who} {what}")
}

/// Every capability an agent always holds: its own folder (spec §9.2).
pub fn own_folder(home: &str, agent: &str) -> Vec<String> {
	vec![format!("fs.read:{home}/Agents/{agent}"), format!("fs.write:{home}/Agents/{agent}")]
}

/// A capability in plain words for the sign-in sheet: `{ label, detail }`.
pub fn describe_capability(cap: &str, home: &str) -> Value {
	let (name, arg) = split(cap);
	let Some(entry) = RULES["capabilities"].get(name) else { return json!({ "label": cap, "detail": "" }) };
	let short = arg.map(|a| a.strip_prefix(&format!("{home}/")).unwrap_or(a));
	let named = match arg {
		Some(a) if a == home => "your whole home",
		Some(a) => a.rsplit('/').next().unwrap_or(""),
		None => "",
	};
	let fill = |text: &str| text.replacen("{name}", named, 1).replacen("{short}", short.unwrap_or(""), 1).replacen("{arg}", arg.unwrap_or(""), 1);
	json!({ "label": fill(entry.s("label")).trim(), "detail": fill(entry.s("detail")) })
}

#[cfg(test)]
mod tests {
	use super::*;

	fn actor_of(v: &Value) -> Actor {
		Actor { id: v.s("id").into(), kind: v.s("kind").into(), name: v.s("name").into(), capabilities: v.strings("capabilities"), stopped: v.b("stopped"), mode: v.s("mode").into(), ..Default::default() }
	}

	fn world_of(v: &Value, now: i64) -> World {
		World { home: v.s("home").into(), locked: v.strings("locked"), grants: v.list("grants").to_vec(), now: v.get("now").and_then(Value::as_i64).unwrap_or(now), allowed: v.b("allowed") }
	}

	/// Every Core must answer these alike (spec §11.4).
	#[test]
	fn the_conformance_cases() {
		let cases: Value = serde_json::from_str(include_str!("../../../contracts/can-cases.json")).unwrap();
		let now = cases.i("now");
		let mut ran = 0;
		for case in cases.list("cases") {
			let actor = match case.get("actor") {
				Some(Value::String(name)) => actor_of(&cases["actors"][name]),
				Some(inline) => actor_of(inline),
				None => panic!("a case with no actor: {case}"),
			};
			let world = world_of(case.get("world").unwrap_or(&cases["world"]), now);
			let r = case.get("resource").cloned().unwrap_or(json!({}));
			let resource = Resource { path: r.opt_s("path").map(Into::into), owner: r.opt_s("owner").map(Into::into), part: r.opt_s("part").map(Into::into), task: r.opt_s("task").map(Into::into), held: r.b("held"), arg: r.opt_s("arg").map(Into::into) };
			let verb = case.s("verb");
			let mut answer = can(&world, &actor, verb, &resource);
			if case.b("mode") || !actor.mode.is_empty() {
				answer = in_mode(answer, &world, &actor, verb, &resource);
			}
			let got = answer.code().unwrap_or("ok");
			assert_eq!(got, case.s("expected"), "{case}");
			if let Some(cap) = case.opt_s("capability") {
				assert!(matches!(&answer, Answer::No { capability: Some(c), .. } if c == cap), "{case}: {answer:?}");
			}
			ran += 1;
		}
		assert!(ran > 20, "only {ran} cases ran");
		for case in cases.list("holds") {
			assert_eq!(holds(&case.strings("capabilities"), case.s("need")), case.b("expected"), "{case}");
		}
	}
}
