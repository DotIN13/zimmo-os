//! Which models an account may run, and under which name each is asked for.
//!
//! A Claude Code session lists the models of its login (`supportedModels()`): for a subscription
//! that list is whole. For an API key it is short, and the API itself knows better: the key is asked
//! directly (`GET /v1/models`) for every model in service, each with its real name, its window and
//! whether it takes an effort level, and that answer is laid over the session's list.
//!
//! One more thing differs by login. On an API key Claude Code writes a model's large window as a
//! mark on its name ("claude-fable-5-1[1m]"); asked for by its plain name the same model runs in
//! the small window. So a wanted model is always settled onto the name this login lists it under.
//!
//! This follows the reference build's `core/models.mjs`, which follows Decks
//! (apps/server/src/runtimes/claude/api-models.ts and listed-model.ts), case for case; the tests are
//! the same cases.

use crate::util::{sha256_hex, Rec};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

/// An account's list from the API is kept this long.
const FRESH_MS: i64 = 10 * 60_000;
const TIMEOUT_MS: u64 = 6_000;
const MAX_PAGES: usize = 5;
const SMALL_WINDOW: i64 = 200_000;
const DEFAULT_ROW: &str = "default";
const FAMILIES: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
/// "[1m]": the window, written on the name.
static MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]$").expect("a pattern"));

// ── asking the API ────────────────────────────────────────────────────────────

/// One model as the API serves it.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiModel {
	pub id: String,
	pub name: String,
	pub window: Option<i64>,
	pub effort: bool,
}

/// What is needed of an account to find its API key.
#[derive(Debug, Clone, Default)]
pub struct KeyHolder {
	/// "api" or "subscription"; None for an account that is not known.
	pub kind: Option<String>,
	/// Where Claude Code keeps `.claude.json` for it.
	pub config_dir: Option<PathBuf>,
	/// The folder whose name the keychain entry carries; "" is the default login's entry, which has no suffix.
	pub keychain_dir: Option<String>,
	/// A key it was handed directly.
	pub api_key: Option<String>,
}

type Fetched = Pin<Box<dyn Future<Output = Result<(u16, Value), String>> + Send>>;

/// The network, the keychain and the clock: what a test stands in for.
pub struct Deps {
	/// GET an address with headers: the status and the body as JSON.
	pub fetch: Box<dyn Fn(String, Vec<(String, String)>) -> Fetched + Send + Sync>,
	pub keychain: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
	pub platform: String,
	pub now: Box<dyn Fn() -> i64 + Send + Sync>,
	/// ANTHROPIC_BASE_URL, when the environment names one.
	pub base_url: Option<String>,
}

impl Deps {
	pub fn real() -> Deps {
		Deps {
			fetch: Box::new(|url, headers| {
				Box::pin(async move {
					let client = reqwest::Client::builder().timeout(std::time::Duration::from_millis(TIMEOUT_MS)).build().map_err(|e| e.to_string())?;
					let mut request = client.get(&url);
					for (name, value) in headers {
						request = request.header(name, value);
					}
					let response = request.send().await.map_err(|e| e.without_url().to_string())?;
					let status = response.status().as_u16();
					let text = response.text().await.map_err(|e| e.to_string())?;
					Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
				})
			}),
			keychain: Box::new(read_keychain),
			platform: if cfg!(target_os = "macos") { "darwin".into() } else { std::env::consts::OS.into() },
			now: Box::new(crate::util::now),
			base_url: std::env::var("ANTHROPIC_BASE_URL").ok().filter(|u| !u.is_empty()),
		}
	}
}

/// account id → when it was read, and what.
static READ: LazyLock<parking_lot::Mutex<HashMap<String, (i64, Vec<ApiModel>)>>> = LazyLock::new(Default::default);

/// The models the API serves an API-key account, asked with that account's own key. None for any
/// other kind of account, when no key is found, and when the API cannot be asked (then `warn` is
/// told why, and the session's own list stands).
pub async fn api_models(holder: Option<&KeyHolder>, account_id: &str, warn: &mut (dyn FnMut(String) + Send), deps: &Deps) -> Option<Vec<ApiModel>> {
	let holder = holder.filter(|h| h.kind.as_deref() == Some("api") && !account_id.is_empty())?;
	if let Some((at, models)) = READ.lock().get(account_id) {
		if (deps.now)() - at < FRESH_MS {
			return Some(models.clone());
		}
	}
	let key = api_key_of(holder, deps)?;
	match list_models(&key, deps).await {
		Ok(models) => {
			READ.lock().insert(account_id.to_string(), ((deps.now)(), models.clone()));
			Some(models)
		}
		Err(why) => {
			warn(format!("Could not read the API's own list of models, so Claude Code's list is shown: {why}"));
			None
		}
	}
}

/// Forgets what was read for an account (it signed out, or its key changed).
pub fn forget_api_models(account_id: &str) {
	READ.lock().remove(account_id);
}

/// An account's API key: what it was handed directly, else from its `.claude.json`, else (macOS)
/// from the keychain entry Claude Code keeps it in.
fn api_key_of(holder: &KeyHolder, deps: &Deps) -> Option<String> {
	if let Some(given) = holder.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
		return Some(given.to_string());
	}
	if let Some(dir) = &holder.config_dir {
		let config = std::fs::read_to_string(dir.join(".claude.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
		if let Some(key) = config.as_ref().and_then(|c| c.opt_s("primaryApiKey")).map(str::trim).filter(|k| !k.is_empty()) {
			return Some(key.to_string());
		}
	}
	if deps.platform != "darwin" {
		return None;
	}
	let named = holder.keychain_dir.as_deref()?;
	let service = format!("Claude Code{}", if named.is_empty() { String::new() } else { keychain_suffix(named) });
	(deps.keychain)(&service).map(|k| k.trim().to_string()).filter(|k| !k.is_empty())
}

async fn list_models(key: &str, deps: &Deps) -> Result<Vec<ApiModel>, String> {
	let base = deps.base_url.as_deref().unwrap_or("https://api.anthropic.com").trim_end_matches('/').to_string();
	let mut models = vec![];
	let mut after: Option<String> = None;
	for _ in 0..MAX_PAGES {
		let url = format!("{base}/v1/models?limit=1000{}", after.as_ref().map(|a| format!("&after_id={}", encode(a))).unwrap_or_default());
		let (status, body) = (deps.fetch)(url, vec![("x-api-key".into(), key.to_string()), ("anthropic-version".into(), "2023-06-01".into())]).await?;
		if !(200..300).contains(&status) {
			return Err(format!("the API answered {status}"));
		}
		models.extend(parse_api_models(&body));
		match (body.get("has_more"), body.opt_s("last_id")) {
			(Some(Value::Bool(true)), Some(last)) => after = Some(last.to_string()),
			_ => break,
		}
	}
	Ok(models)
}

/// A value as part of an address's query, as `encodeURIComponent` writes it.
fn encode(text: &str) -> String {
	text.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// The API's answer, read field by field: models in service only; what is missing is unknown,
/// what is not a model is skipped.
pub fn parse_api_models(body: &Value) -> Vec<ApiModel> {
	let mut models = vec![];
	for one in body.list("data") {
		let Some(id) = one.opt_s("id").filter(|i| !i.is_empty()) else { continue };
		if one.opt_s("lifecycle").is_some_and(|l| l != "active") {
			continue;
		}
		let display = one.opt_s("display_name").map(str::trim).filter(|d| !d.is_empty()).unwrap_or(id);
		let window = one.get("max_input_tokens").and_then(Value::as_f64).filter(|w| *w > 0.0).map(|w| w as i64);
		let effort = one["capabilities"]["effort"]["supported"] == json!(true);
		static CLAUDE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^Claude\s+").expect("a pattern"));
		models.push(ApiModel { id: id.to_string(), name: CLAUDE.replace(display, "").to_string(), window, effort });
	}
	models
}

/// The suffix Claude Code puts on a keychain entry's name for a configuration folder that is not
/// the default one.
pub fn keychain_suffix(dir: &str) -> String {
	format!("-{}", &sha256_hex(dir.nfc().collect::<String>())[..8])
}

fn read_keychain(service: &str) -> Option<String> {
	let user = std::env::var("USER").ok().filter(|u| !u.is_empty()).unwrap_or("claude-code-user".into());
	let out = std::process::Command::new("security").args(["find-generic-password", "-a", &user, "-w", "-s", service]).stderr(std::process::Stdio::null()).output().ok()?;
	if !out.status.success() {
		return None;
	}
	let text = String::from_utf8_lossy(&out.stdout);
	Some(text.strip_suffix('\n').unwrap_or(&text).to_string()).filter(|k| !k.is_empty())
}

// ── the session's list and the API's, as one ──────────────────────────────────
//
// A row is the SDK's ModelInfo: { value, resolvedModel?, displayName, description, supportsEffort? }.

fn row_of(model: &ApiModel, mark: Option<&str>) -> Value {
	let value = match mark {
		Some(mark) if model.window.unwrap_or(0) > SMALL_WINDOW => format!("{}{mark}", model.id),
		_ => model.id.clone(),
	};
	let mut row = json!({ "value": value, "resolvedModel": model.id, "displayName": model.name, "description": "" });
	if model.effort {
		row["supportsEffort"] = json!(true);
	}
	row
}

/// The API's list laid over the session's. The session's rows stand first and in their order, each
/// model under the API's name for it; every model the API serves that the session did not list
/// follows, by the name this login asks for it with (the large window's mark where the API says the
/// window is large).
pub fn with_api_models(listed: &[Value], api: Option<&[ApiModel]>) -> Vec<Value> {
	let Some(api) = api.filter(|a| !a.is_empty() && !listed.is_empty()) else { return listed.to_vec() };
	let mark = listed.iter().find_map(|row| MARK.find(row.s("value")).map(|m| m.as_str().to_string()));
	let mut stood: Vec<&str> = vec![];
	let mut rows: Vec<Value> = listed
		.iter()
		.map(|row| {
			let model = if row.s("value") == DEFAULT_ROW { None } else { api.iter().find(|m| m.id == model_of(row)) };
			let Some(model) = model else { return row.clone() };
			stood.push(&model.id);
			if row.s("value") == model.id {
				return row_of(model, mark.as_deref());
			}
			let mut named = row.clone();
			named["displayName"] = json!(model.name);
			named
		})
		.collect();
	rows.extend(api.iter().filter(|m| !stood.contains(&m.id.as_str())).map(|m| row_of(m, mark.as_deref())));
	rows
}

/// The API's list alone, as rows, for an account no session has listed yet.
pub fn api_rows(api: &[ApiModel]) -> Vec<Value> {
	api.iter().map(|m| row_of(m, None)).collect()
}

/// The name to ask this login for a wanted model with: the listed row for it, the wanted name with
/// the large window's mark when this login marks newer models of its family, the wanted name itself
/// for a Claude model the list does not have, and the list's first row for anything else.
pub fn listed_model(wanted: Option<&str>, listed: &[Value]) -> Option<String> {
	let first = listed.first()?.s("value").to_string();
	let Some(wanted) = wanted.filter(|w| !w.is_empty()) else { return Some(first) };
	if let Some(large) = in_large_window(wanted, listed) {
		return Some(large);
	}
	if listed.iter().any(|row| row.s("value") == wanted) {
		return Some(wanted.to_string());
	}
	let want = bare(wanted);
	let same = |row: &&Value| bare(row.s("value")) == want || row.opt_s("resolvedModel").is_some_and(|r| !r.is_empty() && bare(r) == want);
	let found = listed.iter().filter(|row| row.s("value") != DEFAULT_ROW).find(same).or_else(|| listed.iter().find(same));
	if let Some(found) = found {
		return Some(found.s("value").to_string());
	}
	Some(if family_of(&want).is_some() { wanted.to_string() } else { first })
}

/// Moves a session that was opened on a name this login lists differently onto the listed name.
/// Returns the name it is on.
pub async fn settle_on_list<F, Fut>(opened: Option<&str>, listed: &[Value], tell: F, warn: &mut (dyn FnMut(String) + Send)) -> Option<String>
where
	F: FnOnce(String) -> Fut,
	Fut: Future<Output = Result<(), String>>,
{
	let model = listed_model(opened, listed);
	let (Some(opened), Some(model)) = (opened.filter(|o| !o.is_empty()), model.clone()) else { return model };
	if model == opened {
		return Some(model);
	}
	match tell(model.clone()).await {
		Ok(()) => Some(model),
		Err(why) => {
			warn(format!("Claude could not be moved to {model}: {why}"));
			Some(opened.to_string())
		}
	}
}

/// The rows a picker shows: one per model, under the name a pick sends, and a row for the current
/// model when the list has none.
pub fn shown_models(listed: &[Value], current: Option<&str>) -> Vec<Value> {
	let mut rows: indexmap::IndexMap<String, Value> = indexmap::IndexMap::new();
	for row in listed {
		let large = in_large_window(row.s("value"), listed);
		let value = large.clone().unwrap_or(row.s("value").to_string());
		if rows.contains_key(&value) {
			continue;
		}
		let shown = match large {
			Some(_) => {
				let mut marked = row.clone();
				marked["value"] = json!(value);
				marked["displayName"] = json!(title_of(&value));
				marked
			}
			None => row.clone(),
		};
		rows.insert(value, shown);
	}
	if let Some(current) = current.filter(|c| !listed.is_empty() && !rows.contains_key(*c)) {
		let family = family_of(&bare(current));
		let kin = listed.iter().find(|row| row.s("value") != DEFAULT_ROW && family.is_some() && family_of(&model_of(row)) == family);
		let mut row = json!({ "value": current, "displayName": title_of(current), "description": "" });
		if kin.is_some_and(|k| k.b("supportsEffort")) {
			row["supportsEffort"] = json!(true);
		}
		rows.insert(current.to_string(), row);
	}
	rows.into_values().collect()
}

fn bare(name: &str) -> String {
	MARK.replace(&name.to_lowercase(), "").to_string()
}

fn model_of(row: &Value) -> String {
	bare(row.opt_s("resolvedModel").unwrap_or(row.s("value")))
}

fn family_of(name: &str) -> Option<&'static str> {
	FAMILIES.into_iter().find(|family| name.contains(family))
}

fn version_of(name: &str) -> Vec<u32> {
	name.split('-').filter(|part| (1..=2).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())).filter_map(|part| part.parse().ok()).collect()
}

fn newer(one: &[u32], than: &[u32]) -> bool {
	for at in 0..one.len().max(than.len()) {
		let (a, b) = (one.get(at).copied().unwrap_or(0), than.get(at).copied().unwrap_or(0));
		if a != b {
			return a > b;
		}
	}
	false
}

/// A full model name newer than the one this login marks with the large window is asked for with
/// the same mark.
fn in_large_window(wanted: &str, listed: &[Value]) -> Option<String> {
	let want = bare(wanted);
	let family = family_of(&want)?;
	if !want.starts_with("claude-") {
		return None;
	}
	if listed.iter().any(|row| row.s("value") != DEFAULT_ROW && bare(row.s("value")) != want && model_of(row) == want) {
		return None;
	}
	let older = listed.iter().find(|row| MARK.is_match(row.s("value")) && family_of(&model_of(row)) == Some(family) && newer(&version_of(&want), &version_of(&model_of(row))))?;
	Some(format!("{want}{}", MARK.find(older.s("value"))?.as_str()))
}

fn title_of(name: &str) -> String {
	let model = bare(name);
	let Some(family) = family_of(&model) else { return name.to_string() };
	let version = version_of(&model).iter().map(u32::to_string).collect::<Vec<_>>().join(".");
	let mut title = family[..1].to_uppercase() + &family[1..];
	if !version.is_empty() {
		title = format!("{title} {version}");
	}
	title
}

// ── the cases, as Decks has them ──────────────────────────────────────────────

#[cfg(test)]
mod tests {
	use super::*;
	use std::sync::atomic::{AtomicI64, Ordering};
	use std::sync::{Arc, Mutex};

	fn row(value: &str, resolved: &str, display: &str, effort: bool) -> Value {
		json!({ "value": value, "resolvedModel": resolved, "displayName": display, "description": "", "supportsEffort": effort })
	}

	fn api_key() -> Vec<Value> {
		vec![row("default", "claude-opus-5-5", "Default (recommended)", true), row("opus", "claude-opus-5-5", "Opus", true), row("claude-fable-5-1[1m]", "claude-fable-5-1", "Fable", true), row("sonnet", "claude-sonnet-5-5", "Sonnet", true), row("haiku", "claude-haiku-5-5", "Haiku", false)]
	}

	/// The same list as a session opened on Fable 5.2 has it: Claude Code adds the name it was given.
	fn api_key_on_5_2() -> Vec<Value> {
		let list = api_key();
		[&list[..3], &[row("claude-fable-5-2", "claude-fable-5-2", "Fable", true)], &list[3..]].concat()
	}

	fn subscription() -> Vec<Value> {
		vec![
			row("default", "claude-opus-5-5", "Default (recommended)", true),
			row("opus", "claude-opus-5-5", "Opus 5.5", true),
			row("claude-fable-5-2", "claude-fable-5-2", "Fable 5.2", true),
			row("sonnet", "claude-sonnet-5-5", "Sonnet 5.5", true),
			row("haiku", "claude-haiku-5-5", "Haiku 5.5", true),
			row("fable", "claude-fable-5-1", "Fable 5.1", true),
			row("claude-sonnet-5", "claude-sonnet-5", "Sonnet 5", true),
			row("claude-fable-5", "claude-fable-5", "Fable 5", true),
		]
	}

	fn api(id: &str, name: &str) -> ApiModel {
		ApiModel { id: id.into(), name: name.into(), window: Some(1_000_000), effort: true }
	}

	/// The API's own list for the same key: the thirteen models in service, newest first, each with its window.
	fn api_list() -> Vec<ApiModel> {
		let mut list: Vec<ApiModel> = [
			("claude-fable-5-2", "Fable 5.2"),
			("claude-haiku-5-5", "Haiku 5.5"),
			("claude-sonnet-5-5", "Sonnet 5.5"),
			("claude-opus-5-5", "Opus 5.5"),
			("claude-fable-5-1", "Fable 5.1"),
			("claude-opus-5", "Opus 5"),
			("claude-sonnet-5", "Sonnet 5"),
			("claude-fable-5", "Fable 5"),
			("claude-opus-4-8", "Opus 4.8"),
			("claude-opus-4-7", "Opus 4.7"),
			("claude-sonnet-4-6", "Sonnet 4.6"),
			("claude-opus-4-6", "Opus 4.6"),
		]
		.into_iter()
		.map(|(id, name)| api(id, name))
		.collect();
		list.push(ApiModel { id: "claude-haiku-4-5-20251001".into(), name: "Haiku 4.5".into(), window: Some(200_000), effort: false });
		list
	}

	fn shown(listed: &[Value], current: Option<&str>) -> Vec<(String, String, bool)> {
		shown_models(listed, current).iter().map(|one| (one.s("value").to_string(), one.s("displayName").to_string(), one.b("supportsEffort"))).collect()
	}

	fn listed(wanted: &str, list: &[Value]) -> String {
		listed_model(Some(wanted), list).unwrap_or_default()
	}

	// ── the name a model is asked for with ───────────────────────────────────

	#[test]
	fn a_model_the_account_lists_is_the_model_used_by_the_name_it_was_asked_for() {
		assert_eq!(listed("claude-fable-5-2", &subscription()), "claude-fable-5-2");
		assert_eq!(listed("claude-fable-5-1[1m]", &api_key()), "claude-fable-5-1[1m]");
		assert_eq!(listed("default", &api_key()), "default");
	}

	#[test]
	fn fable_5_2_on_an_api_key_stays_fable_5_2_under_the_mark_that_login_writes_the_large_window_with() {
		assert_eq!(listed("claude-fable-5-2", &api_key()), "claude-fable-5-2[1m]");
		assert_eq!(listed("claude-fable-5-2[1m]", &api_key()), "claude-fable-5-2[1m]");
		assert_eq!(listed("claude-fable-5-2", &api_key_on_5_2()), "claude-fable-5-2[1m]", "also where Claude Code has added its plain name to the list");
	}

	#[test]
	fn a_list_with_no_marks_marks_nothing() {
		assert_eq!(listed("claude-fable-5-2[1m]", &subscription()), "claude-fable-5-2");
		assert_eq!(listed("claude-fable-6", &subscription()), "claude-fable-6");
	}

	#[test]
	fn only_a_model_newer_than_the_one_the_list_marks_is_marked() {
		assert_eq!(listed("claude-fable-5", &api_key()), "claude-fable-5");
		assert_eq!(listed("claude-fable-5-1", &api_key()), "claude-fable-5-1[1m]", "the same model is the marked row itself");
		assert_eq!(listed("claude-fable-6", &api_key()), "claude-fable-6[1m]");
		assert_eq!(listed("claude-opus-6", &api_key()), "claude-opus-6", "no Opus is marked on this list");
	}

	#[test]
	fn the_same_model_under_another_name_is_that_model() {
		assert_eq!(listed("claude-fable-5[1m]", &subscription()), "claude-fable-5");
		assert_eq!(listed("opus[1m]", &api_key()), "opus");
		assert_eq!(listed("claude-opus-5-5", &api_key()), "opus");
		assert_eq!(listed("claude-fable-5-1", &subscription()), "fable");
		let key = api_key();
		assert_eq!(listed("claude-opus-5-5", &[key[0].clone(), key[3].clone()]), "default", "the default row only when no other resolves to it");
	}

	#[test]
	fn a_claude_model_the_list_does_not_have_is_asked_for_as_it_was_and_a_name_of_no_claude_family_is_the_lists_first() {
		assert_eq!(listed("fable", &api_key()), "fable");
		assert_eq!(listed("claude-sonnet-5", &api_key()), "claude-sonnet-5");
		assert_eq!(listed("claude-haiku-4-5-20251001", &api_key()), "claude-haiku-4-5-20251001");
		assert_eq!(listed("gpt-9", &api_key()), "default");
		assert_eq!(listed_model(None, &api_key()).as_deref(), Some("default"));
		assert_eq!(listed_model(Some("claude-fable-5-2"), &[]), None);
		assert_eq!(shown_models(&[], Some("claude-fable-5-2")), Vec::<Value>::new());
	}

	#[tokio::test]
	async fn a_session_opened_on_a_name_this_login_lists_differently_is_moved_to_the_listed_name_and_says_why_when_it_cannot_be() {
		async fn settled(opened: Option<&str>, failing: bool) -> (Option<String>, Vec<String>, Vec<String>) {
			let told = Arc::new(Mutex::new(vec![]));
			let mut warned = vec![];
			let list = if opened == Some("claude-fable-5-2") { api_key_on_5_2() } else { api_key() };
			let telling = told.clone();
			let tell = move |model: String| async move {
				if failing {
					return Err("no such model".to_string());
				}
				telling.lock().unwrap().push(model);
				Ok(())
			};
			let on = settle_on_list(opened, &list, tell, &mut |text| warned.push(text)).await;
			let told = told.lock().unwrap().clone();
			(on, told, warned)
		}
		let s = |x: &str| Some(x.to_string());
		assert_eq!(settled(Some("claude-fable-5-2"), false).await, (s("claude-fable-5-2[1m]"), vec!["claude-fable-5-2[1m]".to_string()], vec![]));
		assert_eq!(settled(Some("sonnet"), false).await, (s("sonnet"), vec![], vec![]));
		assert_eq!(settled(Some("claude-fable-5-2[1m]"), false).await, (s("claude-fable-5-2[1m]"), vec![], vec![]));
		assert_eq!(settled(None, false).await, (s("default"), vec![], vec![]));
		assert_eq!(settled(Some("claude-fable-5-2"), true).await, (s("claude-fable-5-2"), vec![], vec!["Claude could not be moved to claude-fable-5-2[1m]: no such model".to_string()]));
	}

	// ── what a picker shows ──────────────────────────────────────────────────

	fn t(value: &str, name: &str, effort: bool) -> (String, String, bool) {
		(value.to_string(), name.to_string(), effort)
	}

	#[test]
	fn the_picker_has_one_row_per_model_and_a_row_for_the_sessions_model_where_the_list_has_none() {
		assert_eq!(
			shown(&api_key_on_5_2(), Some("claude-fable-5-2[1m]")),
			vec![t("default", "Default (recommended)", true), t("opus", "Opus", true), t("claude-fable-5-1[1m]", "Fable", true), t("claude-fable-5-2[1m]", "Fable 5.2", true), t("sonnet", "Sonnet", true), t("haiku", "Haiku", false)]
		);
		assert_eq!(shown(&api_key(), Some("claude-fable-5-2[1m]")).last(), Some(&t("claude-fable-5-2[1m]", "Fable 5.2", true)));
		assert_eq!(shown(&api_key(), Some("fable")).last(), Some(&t("fable", "Fable", true)));
		assert_eq!(shown(&api_key(), Some("claude-haiku-4-5-20251001")).last(), Some(&t("claude-haiku-4-5-20251001", "Haiku 4.5", false)));
		assert_eq!(shown_models(&subscription(), Some("claude-fable-5-2")), subscription());
		assert_eq!(shown_models(&api_key(), None), api_key());
	}

	/// What the picker shows once the API's list is laid over the session's.
	fn key_picker() -> Vec<(String, String, bool)> {
		vec![
			t("default", "Default (recommended)", true),
			t("opus", "Opus 5.5", true),
			t("claude-fable-5-1[1m]", "Fable 5.1", true),
			t("claude-fable-5-2[1m]", "Fable 5.2", true),
			t("sonnet", "Sonnet 5.5", true),
			t("haiku", "Haiku 5.5", false),
			t("claude-opus-5[1m]", "Opus 5", true),
			t("claude-sonnet-5[1m]", "Sonnet 5", true),
			t("claude-fable-5[1m]", "Fable 5", true),
			t("claude-opus-4-8[1m]", "Opus 4.8", true),
			t("claude-opus-4-7[1m]", "Opus 4.7", true),
			t("claude-sonnet-4-6[1m]", "Sonnet 4.6", true),
			t("claude-opus-4-6[1m]", "Opus 4.6", true),
			t("claude-haiku-4-5-20251001", "Haiku 4.5", false),
		]
	}

	#[test]
	fn an_api_keys_picker_has_every_model_the_api_serves_it_each_under_the_apis_name_the_sessions_rows_first() {
		let merged = with_api_models(&api_key_on_5_2(), Some(&api_list()));
		assert_eq!(shown(&merged, Some("claude-fable-5-2[1m]")), key_picker());
		assert_eq!(merged[3], json!({ "value": "claude-fable-5-2[1m]", "resolvedModel": "claude-fable-5-2", "displayName": "Fable 5.2", "description": "", "supportsEffort": true }));
		// a session opened on another model has Fable 5.2 too, after the session's rows
		let picker = key_picker();
		let expected = [&picker[..3], &picker[4..6], &picker[3..4], &picker[6..]].concat();
		assert_eq!(shown(&with_api_models(&api_key(), Some(&api_list())), Some("sonnet")), expected);
	}

	#[test]
	fn a_model_the_api_gives_the_small_window_is_named_plainly_and_one_it_says_nothing_of_as_well() {
		let mut list = api_list();
		list.push(ApiModel { id: "claude-opus-6".into(), name: "Opus 6".into(), window: None, effort: true });
		let merged = with_api_models(&api_key(), Some(&list));
		assert_eq!(merged.iter().find(|one| one.s("resolvedModel") == "claude-haiku-4-5-20251001").map(|one| one.s("value")), Some("claude-haiku-4-5-20251001"));
		assert_eq!(merged.last().map(|one| one.s("value")), Some("claude-opus-6"));
	}

	#[test]
	fn the_names_the_merged_list_settles_on_are_the_marked_ones_by_the_apis_word_and_not_by_a_guess_from_the_version() {
		let merged = with_api_models(&api_key_on_5_2(), Some(&api_list()));
		assert_eq!(listed("claude-fable-5-2", &merged), "claude-fable-5-2[1m]");
		assert_eq!(listed("claude-opus-4-8", &api_key()), "claude-opus-4-8", "without the API's list an Opus by its full name is kept plain");
		assert_eq!(listed("claude-opus-4-8", &merged), "claude-opus-4-8[1m]");
		assert_eq!(listed("claude-haiku-4-5-20251001", &merged), "claude-haiku-4-5-20251001");
		assert_eq!(listed("claude-opus-5-5", &merged), "opus");
	}

	#[test]
	fn with_no_session_list_or_no_api_list_the_other_stands_as_it_is() {
		assert_eq!(with_api_models(&api_key(), None), api_key());
		assert_eq!(with_api_models(&api_key(), Some(&[])), api_key());
		assert_eq!(with_api_models(&[], Some(&api_list())), Vec::<Value>::new());
		assert_eq!(api_rows(&api_list()[..1]), vec![json!({ "value": "claude-fable-5-2", "resolvedModel": "claude-fable-5-2", "displayName": "Fable 5.2", "description": "", "supportsEffort": true })]);
	}

	// ── asking the API ───────────────────────────────────────────────────────

	fn entry(id: &str, display_name: &str, max_input_tokens: i64, effort: bool, lifecycle: &str) -> Value {
		json!({ "type": "model", "id": id, "display_name": display_name, "created_at": "2026-11-09T00:00:00Z", "max_input_tokens": max_input_tokens, "max_tokens": 128_000, "capabilities": { "effort": { "supported": effort, "low": { "supported": effort } }, "thinking": { "supported": true } }, "lifecycle": lifecycle })
	}

	fn page() -> Value {
		json!({
			"data": [entry("claude-fable-5-2", "Claude Fable 5.2", 1_000_000, true, "active"), entry("claude-opus-5-5", "Claude Opus 5.5", 1_000_000, true, "active"), entry("claude-haiku-4-5-20251001", "Claude Haiku 4.5", 200_000, false, "active"), entry("claude-sonnet-4-5-20250929", "Claude Sonnet 4.5", 1_000_000, false, "deprecated")],
			"first_id": "claude-fable-5-2",
			"has_more": false,
			"last_id": "claude-sonnet-4-5-20250929",
		})
	}

	fn read() -> Vec<ApiModel> {
		vec![
			ApiModel { id: "claude-fable-5-2".into(), name: "Fable 5.2".into(), window: Some(1_000_000), effort: true },
			ApiModel { id: "claude-opus-5-5".into(), name: "Opus 5.5".into(), window: Some(1_000_000), effort: true },
			ApiModel { id: "claude-haiku-4-5-20251001".into(), name: "Haiku 4.5".into(), window: Some(200_000), effort: false },
		]
	}

	const KEY: &str = "sk-ant-api03-a-key-for-a-test";

	type Asked = Arc<Mutex<Vec<(String, Vec<(String, String)>)>>>;

	struct World {
		asked: Asked,
		warned: Vec<String>,
		clock: Arc<AtomicI64>,
		deps: Deps,
	}

	/// An account by its name in a test: "key…" is an API key, "sub…" a subscription, the rest unknown.
	fn holder(id: &str) -> KeyHolder {
		KeyHolder { kind: if id.starts_with("key") { Some("api".into()) } else if id.starts_with("sub") { Some("subscription".into()) } else { None }, config_dir: Some(PathBuf::from(format!("/nowhere/{id}"))), keychain_dir: Some(format!("/nowhere/{id}")), api_key: None }
	}

	fn world(answer: impl Fn(&str) -> Result<(u16, Value), String> + Send + Sync + 'static) -> World {
		let asked: Asked = Arc::new(Mutex::new(vec![]));
		let clock = Arc::new(AtomicI64::new(1_000_000));
		let (seen, time) = (asked.clone(), clock.clone());
		let deps = Deps {
			fetch: Box::new(move |url, headers| {
				seen.lock().unwrap().push((url.clone(), headers));
				let out = answer(&url);
				Box::pin(async move { out })
			}),
			keychain: Box::new(|service| (service.starts_with("Claude Code-") && !service.contains("credentials")).then(|| KEY.to_string())),
			platform: "darwin".into(),
			now: Box::new(move || time.load(Ordering::SeqCst)),
			base_url: None,
		};
		World { asked, warned: vec![], clock, deps }
	}

	fn plain() -> World {
		world(|_| Ok((200, page())))
	}

	async fn ask(w: &mut World, id: &str) -> Option<Vec<ApiModel>> {
		let held = holder(id);
		api_models(Some(&held), id, &mut |text| w.warned.push(text), &w.deps).await
	}

	#[tokio::test]
	async fn the_apis_answer_is_read_as_the_models_in_service() {
		let mut w = plain();
		assert_eq!(ask(&mut w, "key-read").await, Some(read()));
		assert_eq!(parse_api_models(&page()), read());
	}

	#[test]
	fn an_answer_is_read_field_by_field_what_is_missing_is_unknown_and_what_is_not_a_model_is_skipped() {
		let odd = json!({ "data": [{ "id": "claude-opus-6" }, { "display_name": "No id" }, null, { "id": "claude-old-1", "lifecycle": "retired" }, { "id": "claude-x-1", "display_name": " ", "max_input_tokens": -1, "capabilities": null }] });
		assert_eq!(parse_api_models(&odd), vec![ApiModel { id: "claude-opus-6".into(), name: "claude-opus-6".into(), window: None, effort: false }, ApiModel { id: "claude-x-1".into(), name: "claude-x-1".into(), window: None, effort: false }]);
		for body in [Value::Null, json!(""), json!({}), json!({ "data": "none" }), json!({ "error": { "type": "authentication_error" } })] {
			assert_eq!(parse_api_models(&body), vec![]);
		}
	}

	#[tokio::test]
	async fn an_api_key_account_is_asked_once_with_its_own_key_from_the_keychain_and_the_list_is_kept_for_ten_minutes() {
		let mut w = plain();
		assert_eq!(ask(&mut w, "key-kept").await, Some(read()));
		assert_eq!(w.asked.lock().unwrap().len(), 1);
		let (url, headers) = w.asked.lock().unwrap()[0].clone();
		assert_eq!(url, "https://api.anthropic.com/v1/models?limit=1000");
		assert_eq!(headers, vec![("x-api-key".to_string(), KEY.to_string()), ("anthropic-version".to_string(), "2023-06-01".to_string())]);
		w.clock.fetch_add(9 * 60_000, Ordering::SeqCst);
		ask(&mut w, "key-kept").await;
		assert_eq!(w.asked.lock().unwrap().len(), 1, "within ten minutes the kept list answers");
		w.clock.fetch_add(2 * 60_000, Ordering::SeqCst);
		ask(&mut w, "key-kept").await;
		assert_eq!(w.asked.lock().unwrap().len(), 2);
	}

	#[tokio::test]
	async fn the_key_is_taken_from_the_accounts_own_claude_json_before_the_keychain_and_from_the_key_it_was_handed_before_either() {
		let dir = std::env::temp_dir().join(format!("zimmo-key-{}", crate::util::id("", 6)));
		std::fs::create_dir_all(&dir).unwrap();
		std::fs::write(dir.join(".claude.json"), json!({ "primaryApiKey": " sk-from-file " }).to_string()).unwrap();
		let mut w = plain();
		let mut held = holder("key-file");
		held.config_dir = Some(dir.clone());
		api_models(Some(&held), "key-file", &mut |t| w.warned.push(t), &w.deps).await;
		assert_eq!(w.asked.lock().unwrap()[0].1[0].1, "sk-from-file");
		held.api_key = Some("sk-handed".into());
		api_models(Some(&held), "key-handed", &mut |t| w.warned.push(t), &w.deps).await;
		assert_eq!(w.asked.lock().unwrap()[1].1[0].1, "sk-handed");
		std::fs::remove_dir_all(&dir).unwrap();
		// the keychain entry is named for the account's folder; the default login's entry has no suffix
		assert!(Regex::new("^-[0-9a-f]{8}$").unwrap().is_match(&keychain_suffix("/nowhere/key-1")));
		let seen = Arc::new(Mutex::new(vec![]));
		let mut plain_world = plain();
		let saw = seen.clone();
		plain_world.deps.keychain = Box::new(move |service| {
			saw.lock().unwrap().push(service.to_string());
			Some(KEY.to_string())
		});
		let mut default_login = holder("key-default");
		default_login.keychain_dir = Some(String::new());
		api_models(Some(&default_login), "key-default", &mut |t| plain_world.warned.push(t), &plain_world.deps).await;
		assert_eq!(*seen.lock().unwrap(), vec!["Claude Code".to_string()]);
	}

	#[tokio::test]
	async fn a_subscription_is_never_asked_nor_an_account_with_no_key_and_off_macos_only_the_file_holds_a_key() {
		let mut w = plain();
		assert_eq!(ask(&mut w, "sub-1").await, None);
		assert_eq!(ask(&mut w, "who").await, None);
		assert_eq!(api_models(None, "key-none", &mut |t| w.warned.push(t), &w.deps).await, None);
		w.deps.keychain = Box::new(|_| None);
		assert_eq!(ask(&mut w, "key-nokey").await, None);
		let mut linux = plain();
		linux.deps.platform = "linux".into();
		assert_eq!(ask(&mut linux, "key-linux").await, None);
		assert_eq!(w.asked.lock().unwrap().len() + linux.asked.lock().unwrap().len(), 0);
	}

	#[tokio::test]
	async fn when_the_api_cannot_be_asked_the_sessions_list_stands_and_the_person_is_told_why() {
		let mut refused = world(|_| Ok((401, json!({ "error": { "type": "authentication_error" } }))));
		assert_eq!(ask(&mut refused, "key-refused").await, None);
		assert_eq!(refused.warned, vec!["Could not read the API's own list of models, so Claude Code's list is shown: the API answered 401".to_string()]);
		let mut down = world(|_| Err("fetch failed".into()));
		assert_eq!(ask(&mut down, "key-down").await, None);
		assert!(down.warned[0].ends_with("fetch failed"));
		// a failure is not kept: the next look asks again
		down.deps.fetch = Box::new(|_, _| Box::pin(async { Ok((200, page())) }));
		assert_eq!(ask(&mut down, "key-down").await, Some(read()));
	}

	#[tokio::test]
	async fn a_long_list_is_read_page_by_page_and_another_base_address_is_honoured() {
		let mut w = world(|url| {
			let all = page();
			let data = all.list("data");
			Ok((200, if url.contains("after_id=claude-opus-5-5") { json!({ "data": data[2..], "has_more": false, "last_id": "x" }) } else { json!({ "data": data[..2], "has_more": true, "last_id": "claude-opus-5-5" }) }))
		});
		w.deps.base_url = Some("https://gateway.example.com/anthropic/".into());
		assert_eq!(ask(&mut w, "key-pages").await, Some(read()));
		let urls: Vec<String> = w.asked.lock().unwrap().iter().map(|a| a.0.clone()).collect();
		assert_eq!(urls, vec!["https://gateway.example.com/anthropic/v1/models?limit=1000".to_string(), "https://gateway.example.com/anthropic/v1/models?limit=1000&after_id=claude-opus-5-5".to_string()]);
	}
}
