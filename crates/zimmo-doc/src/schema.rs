//! A small JSON Schema checker, enough for app state: types, properties, required, items, enum,
//! const and simple bounds. Each field may carry "x-merge": "path" | "last" | "text" | "reject", the
//! rule used when a change arrives on an old revision (spec §2.1).
//!
//! The problems it reports are plain sentences an agent or a person can act on.

use crate::patch::{index_of, len16, segments, Rule};
use serde_json::Value;

/// A list of problems in plain words; empty when the value fits the schema.
pub fn validate(schema: &Value, value: &Value) -> Vec<String> {
	let mut errors = Vec::new();
	check(schema, value, "", &mut errors);
	errors
}

fn check(schema: &Value, value: &Value, at: &str, errors: &mut Vec<String>) {
	let Some(schema) = schema.as_object() else { return };
	let place = if at.is_empty() { "the state" } else { at };
	if let Some(types) = schema.get("type") {
		let names: Vec<&str> = match types {
			Value::String(s) => vec![s.as_str()],
			Value::Array(a) => a.iter().filter_map(Value::as_str).collect(),
			_ => vec![],
		};
		if !names.is_empty() && !names.iter().any(|t| is_type(t, value)) {
			errors.push(format!("{place} should be {}", names.join(" or ")));
			return;
		}
	}
	if let Some(Value::Array(options)) = schema.get("enum") {
		if !options.contains(value) {
			let shown: Vec<String> = options.iter().map(Value::to_string).collect();
			errors.push(format!("{place} should be one of {}", shown.join(", ")));
		}
	}
	if let Some(only) = schema.get("const") {
		if only != value {
			errors.push(format!("{place} should be {only}"));
		}
	}
	let bound = |key: &str| schema.get(key).and_then(Value::as_f64);
	match value {
		Value::String(s) => {
			let length = len16(s) as f64;
			if let Some(max) = bound("maxLength").filter(|max| length > *max) {
				errors.push(format!("{place} is longer than {max} characters"));
			}
			if let Some(min) = bound("minLength").filter(|min| length < *min) {
				errors.push(format!("{place} is shorter than {min} characters"));
			}
			if let Some(pattern) = schema.get("pattern").and_then(Value::as_str) {
				// a pattern this checker cannot read is not held against the value
				if regex::Regex::new(pattern).is_ok_and(|re| !re.is_match(s)) {
					errors.push(format!("{place} does not match {pattern}"));
				}
			}
		}
		Value::Number(n) => {
			let n = n.as_f64().unwrap_or(0.0);
			if let Some(min) = bound("minimum").filter(|min| n < *min) {
				errors.push(format!("{place} is below {min}"));
			}
			if let Some(max) = bound("maximum").filter(|max| n > *max) {
				errors.push(format!("{place} is above {max}"));
			}
		}
		Value::Array(items) => {
			let length = items.len() as f64;
			if let Some(max) = bound("maxItems").filter(|max| length > *max) {
				errors.push(format!("{place} has more than {max} items"));
			}
			if let Some(min) = bound("minItems").filter(|min| length < *min) {
				errors.push(format!("{place} has fewer than {min} items"));
			}
			if let Some(each) = schema.get("items") {
				for (i, item) in items.iter().enumerate() {
					check(each, item, &format!("{at}/{i}"), errors);
				}
			}
		}
		Value::Object(fields) => {
			if let Some(Value::Array(required)) = schema.get("required") {
				for key in required.iter().filter_map(Value::as_str) {
					if !fields.contains_key(key) {
						errors.push(format!("{place} is missing \"{key}\""));
					}
				}
			}
			let properties = schema.get("properties").and_then(Value::as_object);
			let extra = schema.get("additionalProperties");
			for (key, child) in fields {
				let here = format!("{at}/{key}");
				if let Some(sub) = properties.and_then(|p| p.get(key)) {
					check(sub, child, &here, errors);
				} else if extra == Some(&Value::Bool(false)) {
					errors.push(format!("{place} has an unknown field \"{key}\""));
				} else if let Some(sub) = extra.filter(|e| e.is_object()) {
					check(sub, child, &here, errors);
				}
			}
		}
		_ => {}
	}
}

fn is_type(name: &str, value: &Value) -> bool {
	match name {
		"string" => value.is_string(),
		"number" => value.is_number(),
		"integer" => value.as_f64().is_some_and(|n| n.fract() == 0.0),
		"boolean" => value.is_boolean(),
		"null" => value.is_null(),
		"array" => value.is_array(),
		"object" => value.is_object(),
		_ => true,
	}
}

/// The merge rule for a path: the nearest "x-merge" at or above it in the schema. With none declared
/// the rule is "path": changes to different paths both apply, the same path clashes.
pub fn merge_rule(schema: Option<&Value>, path: &str) -> Rule {
	let Some(schema) = schema else { return Rule::Path };
	let named = |s: &Value| s.get("x-merge").and_then(Value::as_str).map(Rule::parse);
	let mut rule = named(schema).unwrap_or(Rule::Path);
	let mut at = Some(schema);
	for seg in segments(path).unwrap_or_default() {
		let Some(here) = at.filter(|s| s.is_object()) else { break };
		at = here
			.get("properties")
			.and_then(|p| p.get(&seg))
			.or_else(|| if index_of(&seg).is_some() || seg == "-" { here.get("items") } else { None })
			.or_else(|| here.get("additionalProperties").filter(|e| e.is_object()));
		if let Some(found) = at.and_then(named) {
			rule = found;
		}
	}
	rule
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn says_what_is_wrong_in_plain_words() {
		let schema = json!({ "type": "object", "required": ["title"], "properties": {
			"title": { "type": "string", "maxLength": 5 },
			"color": { "enum": ["yellow", "green"] },
			"items": { "type": "array", "items": { "type": "object", "properties": { "done": { "type": "boolean" } } } },
			"count": { "type": "integer", "minimum": 0 }
		}, "additionalProperties": false });
		assert!(validate(&schema, &json!({ "title": "Trip" })).is_empty());
		assert_eq!(validate(&schema, &json!({})), ["the state is missing \"title\""]);
		assert_eq!(validate(&schema, &json!({ "title": "Trip", "color": "red" })), ["/color should be one of \"yellow\", \"green\""]);
		assert_eq!(validate(&schema, &json!({ "title": "Trip", "items": "none" })), ["/items should be array"]);
		assert_eq!(validate(&schema, &json!({ "title": "Trip", "items": [{ "done": 1 }] })), ["/items/0/done should be boolean"]);
		assert_eq!(validate(&schema, &json!({ "title": "A long one" })), ["/title is longer than 5 characters"]);
		assert_eq!(validate(&schema, &json!({ "title": "Trip", "more": 1 })), ["the state has an unknown field \"more\""]);
		assert_eq!(validate(&schema, &json!({ "title": "Trip", "count": -1 })), ["/count is below 0"]);
		assert_eq!(validate(&schema, &json!({ "title": "Trip", "count": 1.5 })), ["/count should be integer"]);
	}

	#[test]
	fn the_nearest_rule_above_a_path_is_its_rule() {
		let schema = json!({ "x-merge": "last", "properties": {
			"text": { "x-merge": "text" },
			"items": { "x-merge": "path", "items": { "properties": { "note": { "x-merge": "text" } } } },
			"byName": { "additionalProperties": { "x-merge": "reject" } }
		} });
		let s = Some(&schema);
		assert_eq!(merge_rule(s, ""), Rule::Last);
		assert_eq!(merge_rule(s, "/title"), Rule::Last);
		assert_eq!(merge_rule(s, "/text"), Rule::Text);
		assert_eq!(merge_rule(s, "/items/3/done"), Rule::Path);
		assert_eq!(merge_rule(s, "/items/-"), Rule::Path);
		assert_eq!(merge_rule(s, "/items/0/note"), Rule::Text);
		assert_eq!(merge_rule(s, "/byName/ana/x"), Rule::Reject);
		assert_eq!(merge_rule(None, "/anything"), Rule::Path);
	}
}
