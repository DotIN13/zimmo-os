//! Words: how a tool call, a failure, a mode and a moment in time are said to the person, and the
//! small text work a conversation needs (a banner's sentences, a command's hint).
//!
//! Ported from the ends of the reference's `core/session.mjs` and `core/chats.mjs`.

use crate::core::Inner;
use crate::util::Rec;
use regex::Regex;
use serde_json::Value;
use std::path::Path;
use std::sync::LazyLock;

/// Text cut to `n` characters, the last an ellipsis when it was longer.
pub fn cut(text: &str, n: usize) -> String {
	if text.chars().count() > n { format!("{}…", text.chars().take(n.saturating_sub(1)).collect::<String>()) } else { text.to_string() }
}

/// A JSON value as the words it would be in a sentence: a string as it is, nothing for null.
pub fn text_of(value: &Value) -> String {
	match value {
		Value::String(s) => s.clone(),
		Value::Null => String::new(),
		other => other.to_string(),
	}
}

pub fn mode_words(mode: Option<&str>) -> &str {
	match mode.unwrap_or("edit") {
		"ask" => "ask first",
		"edit" => "edit freely",
		"plan" => "plan only",
		"auto" => "auto",
		other => other,
	}
}

pub fn result_words(subtype: &str) -> &'static str {
	match subtype {
		"error_max_turns" => "The agent stopped after as many steps as one turn may take. Say “go on” to continue.",
		"error_during_execution" => "The turn ended with an error.",
		"error_max_budget_usd" => "The turn reached its spending limit.",
		"error_max_structured_output_retries" => "The agent could not produce the answer in the form asked for.",
		_ => "The turn ended with an error.",
	}
}

pub fn sdk_error(code: &str) -> String {
	match code {
		"authentication_failed" => "Claude is not signed in on this account. Sign in again from the composer's model menu.".into(),
		"billing_error" => "This account cannot be billed. Check its plan, or pick another account.".into(),
		"rate_limit" => "This account is at its limit for now. Pick another model or account, or wait for the limit to lift.".into(),
		"invalid_request" => "Claude refused the request as it was sent.".into(),
		"server_error" => "Claude's servers failed. Try again in a moment.".into(),
		"max_output_tokens" => "The answer ran past what one reply may hold.".into(),
		other => format!("Claude reported: {other}"),
	}
}

// ── words for what a tool is doing ────────────────────────────────────────────

fn base_name(p: &str) -> String {
	Path::new(p).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

impl Inner {
	/// A real path as the person knows the file: ~/Desktop/Note.md.
	fn where_is(&self, p: &str) -> String {
		if p.is_empty() {
			return String::new();
		}
		match self.store.zpath(Path::new(p)) {
			Some(known) => known.replacen(&self.home(), "~", 1),
			None => p.to_string(),
		}
	}

	/// A tool call as a line a person can read: what it is, and on what. `(title, detail)`.
	pub fn describe_tool(&self, name: &str, input: &Value) -> (String, String) {
		if let Some(tool) = name.strip_prefix("mcp__zimmo__") {
			let named = input.opt_s("path").or(input.opt_s("file")).or(input.opt_s("to")).unwrap_or("");
			let last = named.rsplit('/').next().unwrap_or("");
			let on = if !last.is_empty() { last } else { input.opt_s("title").filter(|t| !t.is_empty()).or(input.opt_s("app")).unwrap_or("") };
			return (zimmo_words(tool, on), cut(&input.to_string(), 300));
		}
		let file = base_name(input.s("file_path"));
		match name {
			"Read" => (format!("Read {file}"), self.where_is(input.s("file_path"))),
			"Write" => (format!("Wrote {file}"), self.where_is(input.s("file_path"))),
			"Edit" | "MultiEdit" => (format!("Edited {file}"), self.where_is(input.s("file_path"))),
			"NotebookEdit" => (format!("Edited {}", base_name(input.s("notebook_path"))), self.where_is(input.s("notebook_path"))),
			"Bash" => (cut(input.opt_s("description").filter(|d| !d.is_empty()).unwrap_or("Ran a command"), 80), cut(input.s("command"), 600)),
			"Glob" => (format!("Looked for {}", cut(input.s("pattern"), 50)), self.where_is(input.s("path"))),
			"Grep" => (format!("Searched for {}", cut(input.s("pattern"), 50)), self.where_is(input.s("path"))),
			"WebFetch" => (format!("Read {}", host_of(input.s("url"))), input.s("url").to_string()),
			"WebSearch" => (format!("Searched the web for {}", cut(input.s("query"), 50)), String::new()),
			"Task" => (cut(input.opt_s("description").filter(|d| !d.is_empty()).unwrap_or("Handed a part to a helper"), 80), cut(input.s("prompt"), 400)),
			"TodoWrite" => (
				"Updated its list of steps".into(),
				input.list("todos").iter().map(|t| format!("{} {}", match t.s("status") { "completed" => "✓", "in_progress" => "›", _ => "·" }, t.s("content"))).collect::<Vec<_>>().join("\n"),
			),
			"EnterPlanMode" => ("Started planning".into(), String::new()),
			"Skill" => (format!("Read the skill {}", cut(input.opt_s("skill").unwrap_or("").trim_start_matches("zimmo:"), 40)), String::new()),
			_ => (name.to_string(), cut(&input.to_string(), 300)),
		}
	}
}

/// The same call as what the agent wants, for an ask: "wants to run a command".
pub fn wants(name: &str, title: &str) -> String {
	let known = match name {
		"Bash" => "run a command",
		"Write" => "write a file",
		"Edit" | "MultiEdit" => "edit a file",
		"NotebookEdit" => "edit a notebook",
		"Read" => "read a file",
		"WebFetch" => "read a web page",
		"WebSearch" => "search the web",
		"Task" => "hand a part to a helper",
		_ => "",
	};
	if !known.is_empty() {
		return known.to_string();
	}
	let tool = if name.starts_with("mcp__") { name.rsplit("__").next().unwrap_or(name).replace('_', " ") } else { name.to_string() };
	format!("use {tool}: {title}").chars().take(80).collect()
}

fn zimmo_words(tool: &str, on: &str) -> String {
	let verb = match tool {
		"window_create" => "Opened",
		"window_change" | "window_act" | "app_call" => "Changed",
		"window_arrange" | "file_move" => "Moved",
		"window_close" => "Closed",
		"window_get" => "Looked at",
		"file_write" => "Wrote",
		"file_replace" => "Edited",
		"file_read" => "Read",
		"file_list" => "Listed",
		"file_delete" => "Deleted",
		"file_mkdir" => "Made the folder",
		"file_search" => "Searched",
		"desktop_get" => "Looked at the desktop",
		"desktop_arrange" => "Moved the icon of",
		"app_actions" => "Read the actions of",
		"app_write" => "Wrote the app",
		"notify_send" => "Told you",
		"task_get" => "Checked a task",
		_ => "",
	};
	let verb = if verb.is_empty() { tool.replace('_', " ") } else { verb.to_string() };
	if !on.is_empty() && !verb.ends_with("desktop") { format!("{verb} {on}") } else { verb }
}

fn host_of(url: &str) -> String {
	url::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| match u.port() { Some(port) => format!("{h}:{port}"), None => h.to_string() })).unwrap_or("a page".into())
}

// ── text ──────────────────────────────────────────────────────────────────────

/// Markdown marks taken off, for a banner.
pub fn plain_words(text: &str) -> String {
	static FENCED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").expect("a pattern"));
	static MARKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[*_`#>]+").expect("a pattern"));
	static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").expect("a pattern"));
	let text = FENCED.replace_all(text, " ");
	let text = MARKS.replace_all(&text, "");
	LINK.replace_all(&text, "$1").trim().to_string()
}

/// A text as its sentences: parted at the space after a full stop, a question or an exclamation
/// mark, and at line ends.
pub fn sentences(text: &str) -> Vec<String> {
	let chars: Vec<char> = text.chars().collect();
	let mut parts = vec![];
	let mut current = String::new();
	let mut at = 0;
	while at < chars.len() {
		let c = chars[at];
		let after_stop = at > 0 && matches!(chars[at - 1], '.' | '!' | '?');
		if c.is_whitespace() && after_stop {
			while at < chars.len() && chars[at].is_whitespace() {
				at += 1;
			}
			parts.push(std::mem::take(&mut current));
		} else if c == '\n' {
			while at < chars.len() && chars[at] == '\n' {
				at += 1;
			}
			parts.push(std::mem::take(&mut current));
		} else {
			current.push(c);
			at += 1;
		}
	}
	parts.push(current);
	parts.into_iter().filter(|p| !p.is_empty()).collect()
}

/// A command's hint is its first sentence: Claude's descriptions are written for a model and run
/// to paragraphs.
pub fn hint(text: &str) -> String {
	let chars: Vec<char> = text.chars().collect();
	let mut end = chars.len();
	for at in 0..chars.len() {
		let after_stop = at > 0 && matches!(chars[at - 1], '.' | '!' | '?');
		let dash = chars[at] == ' ' && chars.get(at + 1) == Some(&'—') && chars.get(at + 2) == Some(&' ');
		if (chars[at].is_whitespace() && after_stop) || chars[at] == '\n' || dash {
			end = at;
			break;
		}
	}
	let mut first: String = chars[..end].iter().collect();
	if first.ends_with('.') || first.ends_with(':') {
		first.pop();
	}
	first.chars().take(90).collect()
}

/// The last line of a process's last words that says something.
pub fn last_line(text: &str, skip: Option<&str>) -> Option<String> {
	text.lines().map(str::trim).filter(|l| !l.is_empty() && skip.is_none_or(|s| !l.contains(s))).next_back().map(str::to_string)
}

/// A number with its thousands parted: 200,000.
pub fn thousands(n: i64) -> String {
	let digits = n.abs().to_string();
	let mut out = String::new();
	for (i, c) in digits.chars().enumerate() {
		if i > 0 && (digits.len() - i) % 3 == 0 {
			out.push(',');
		}
		out.push(c);
	}
	if n < 0 { format!("-{out}") } else { out }
}

// ── time ──────────────────────────────────────────────────────────────────────

/// A reset time in milliseconds, whichever unit it arrived in (Claude sends seconds).
pub fn epoch_ms(value: &Value) -> Option<i64> {
	let v = value.as_f64().filter(|v| v.is_finite() && *v > 0.0)?;
	Some(if v < 1e12 { (v * 1000.0).round() as i64 } else { v as i64 })
}

/// A moment on this machine's clock: (year, day of the year, month 0 to 11, day, hour, minute).
fn local(ms: i64) -> (i32, i32, usize, i32, i32, i32) {
	let secs = (ms / 1000) as libc::time_t;
	// SAFETY: localtime_r fills the struct it is given and keeps nothing.
	let tm = unsafe {
		let mut tm: libc::tm = std::mem::zeroed();
		libc::localtime_r(&secs, &mut tm);
		tm
	};
	(tm.tm_year, tm.tm_yday, tm.tm_mon as usize, tm.tm_mday, tm.tm_hour, tm.tm_min)
}

/// ", which resets at 03:45 PM", with the day when it is not today; nothing when no time is known.
pub fn reset_words(at: Option<i64>) -> String {
	let Some(at) = at.filter(|a| *a > 0) else { return String::new() };
	let (year, yday, month, day, hour, minute) = local(at);
	let (now_year, now_yday, ..) = local(crate::util::now());
	let time = format!("{:02}:{minute:02} {}", if hour % 12 == 0 { 12 } else { hour % 12 }, if hour < 12 { "AM" } else { "PM" });
	if (year, yday) == (now_year, now_yday) {
		return format!(", which resets at {time}");
	}
	const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	format!(", which resets on {} {day} at {time}", MONTHS[month.min(11)])
}

/// How long ago, in words: "40 seconds", "2 minutes", "3 hours".
pub fn ago(at: i64) -> String {
	let s = (((crate::util::now() - at) as f64) / 1000.0).round().max(1.0);
	if s < 90.0 {
		format!("{s} seconds")
	} else if s < 5400.0 {
		format!("{} minutes", (s / 60.0).round())
	} else {
		format!("{} hours", (s / 3600.0).round())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_text_is_parted_into_its_sentences() {
		assert_eq!(sentences("Done. I made the list.\nIt has two lines"), vec!["Done.", "I made the list.", "It has two lines"]);
		assert_eq!(sentences("One thing"), vec!["One thing"]);
		assert_eq!(sentences(""), Vec::<String>::new());
		assert_eq!(plain_words("**Done.** See [the list](x.md) and `this`"), "Done. See the list and this");
	}

	#[test]
	fn a_commands_hint_is_its_first_sentence() {
		assert_eq!(hint("Review code. Looks at every file and says what is wrong."), "Review code");
		assert_eq!(hint("Summarise"), "Summarise");
		assert_eq!(hint("Clear the screen — and more"), "Clear the screen");
		assert_eq!(thousands(200_000), "200,000");
		assert_eq!(thousands(1000), "1,000");
		assert_eq!(thousands(12), "12");
	}
}
