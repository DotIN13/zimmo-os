//! Every command by name, with its arguments as JSON: what a key, a menu, a panel or an agent
//! asks of the canvas. One door ([`Engine::command`]), so that whatever a person can do an action
//! can do too.
//!
//! ```text
//! delete  duplicate  selectAll  nudge {dx, dy}  group  frame  ungroup
//! order {how: front | back | forward | backward}
//! align {how: left | centre | right | top | middle | bottom}   distribute {axis: x | y}
//! flip {axis: x | y}   set {keys?, set: {field: value | null}}   setIn {key, path, value}
//! layout {mode: none | horizontal | vertical}
//! rename {key, name}   hide {key, hidden}   lock {key, locked}   reorder {keys, parent, index}
//! component {on}   instance {ref, at?}   detach
//! copy  cut  paste {data, at?}   insert {node, parent?, at?}
//! variable {name, value}   themes {themes}
//! select {keys}  scope {key}  tool {name}  escape  enter  undo  redo
//! zoom {to | by | fit: all | selection}   text {key, content}  endText   stepBegin  stepEnd
//! ```

use serde_json::{Map, Value, json};

use crate::edit::{Edit, num, split_key};
use crate::engine::{Engine, Tool};
use crate::geom::{Rect, normal_angle};
use crate::hit::locked_in;
use crate::scene::{TEXTY, layout_mode};

pub const CLIP_MARK: &str = "pen.clipboard";

type Done = Result<Value, String>;

fn ok() -> Done {
	Ok(json!({ "ok": true }))
}

fn text<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
	args.get(key).and_then(Value::as_str)
}

fn keys_of(args: &Value, key: &str) -> Option<Vec<String>> {
	Some(args.get(key)?.as_array()?.iter().filter_map(|k| k.as_str().map(str::to_owned)).collect())
}

impl Engine {
	pub fn command(&mut self, name: &str, args: &Value) -> Done {
		match name {
			"delete" => {
				if self.points.is_some() {
					self.points_delete();
					return ok();
				}
				self.delete()
			}
			"duplicate" => {
				let tops = self.own_tops();
				self.history.open();
				let made = self.duplicate(&tops, 10.0);
				self.history.close();
				self.select(made.clone());
				Ok(json!({ "ids": made }))
			}
			"selectAll" => {
				let all = crate::hit::in_box(&self.doc, &self.scene, &Rect::new(-1e12, -1e12, 2e12, 2e12), self.scope.as_deref());
				// a frame with things in it is taken whole here, whatever the marquee's rule
				let mut keys = all;
				let listed: Vec<String> = match self.scope.as_ref().and_then(|s| self.locate(s)) {
					Some((root, i)) => root.items[i as usize].children.iter().map(|&c| root.items[c as usize].key.clone()).collect(),
					None => self.doc.top.iter().filter_map(|&h| self.doc.node(h).map(|n| n.id.clone())).collect(),
				};
				for key in listed {
					let shown = self.locate(&key).is_some_and(|(root, i)| root.items[i as usize].visible && !locked_in(&self.doc, root, i));
					if shown && !keys.contains(&key) {
						keys.push(key);
					}
				}
				self.select(keys);
				ok()
			}
			"nudge" => {
				let (dx, dy) = (args.get("dx").and_then(Value::as_f64).unwrap_or(0.0), args.get("dy").and_then(Value::as_f64).unwrap_or(0.0));
				let edits = self.shift_edits(&self.own_tops(), |_| (dx, dy));
				self.apply_step(edits);
				ok()
			}
			"group" => self.wrap(false),
			"frame" => self.wrap(true),
			"ungroup" => self.ungroup(),
			"order" => self.order(text(args, "how").unwrap_or("front")),
			"align" => self.align(text(args, "how").unwrap_or("left")),
			"distribute" => self.distribute(text(args, "axis").unwrap_or("x") == "x"),
			"flip" => {
				let field = if text(args, "axis").unwrap_or("x") == "x" { "flipX" } else { "flipY" };
				let edits = self
					.own_tops()
					.iter()
					.map(|key| {
						let on = self.doc.get(key).and_then(|n| n.get(field)).and_then(Value::as_bool) == Some(true);
						if on { Edit::unset(key, field) } else { Edit::set(key, field, json!(true)) }
					})
					.collect();
				self.apply_step(edits);
				ok()
			}
			"set" => {
				let keys = keys_of(args, "keys").unwrap_or_else(|| self.selection.clone());
				let Some(fields) = args.get("set").and_then(Value::as_object) else { return Err("set needs the fields to set".into()) };
				let mut edits = Vec::new();
				for key in &keys {
					for (field, value) in fields {
						edits.push(Edit::Set { id: key.clone(), path: vec![field.clone()], value: if value.is_null() { None } else { Some(value.clone()) } });
					}
				}
				let made = self.apply_step(edits);
				Ok(json!({ "changed": made }))
			}
			"setIn" => {
				let (Some(key), Some(path)) = (text(args, "key"), keys_of(args, "path")) else { return Err("setIn needs a key and a path".into()) };
				let value = args.get("value").filter(|v| !v.is_null()).cloned();
				self.apply_step(vec![Edit::Set { id: key.to_owned(), path, value }]);
				ok()
			}
			"layout" => self.set_layout(text(args, "mode").unwrap_or("none")),
			"rename" => {
				let (Some(key), Some(name)) = (text(args, "key"), text(args, "name")) else { return Err("rename needs a key and a name".into()) };
				let edit = if name.trim().is_empty() { Edit::unset(key, "name") } else { Edit::set(key, "name", json!(name.trim())) };
				self.apply_step(vec![edit]);
				ok()
			}
			"hide" => {
				let keys = text(args, "key").map(|k| vec![k.to_owned()]).unwrap_or_else(|| self.selection.clone());
				let hidden = args.get("hidden").and_then(Value::as_bool);
				let edits = keys
					.iter()
					.map(|key| {
						let now = self.item(key).is_some_and(|i| i.props(&self.doc).get("enabled") == Some(&Value::Bool(false)));
						if hidden.unwrap_or(!now) { Edit::set(key, "enabled", json!(false)) } else { Edit::unset(key, "enabled") }
					})
					.collect();
				self.apply_step(edits);
				ok()
			}
			"lock" => {
				let keys = text(args, "key").map(|k| vec![k.to_owned()]).unwrap_or_else(|| self.selection.clone());
				let locked = args.get("locked").and_then(Value::as_bool);
				let mut edits = Vec::new();
				for key in &keys {
					let Some(item) = self.item(key) else { continue };
					let meta = item.props(&self.doc).get("metadata").and_then(Value::as_object);
					let now = meta.and_then(|m| m.get("locked")).and_then(Value::as_bool) == Some(true);
					// pen has no lock, so ours rides in `metadata`, the format's own place for what it has no field for
					edits.push(match (locked.unwrap_or(!now), meta) {
						(true, None) => Edit::set(key, "metadata", json!({ "type": "zimmo.item", "locked": true })),
						(true, Some(_)) => Edit::Set { id: key.clone(), path: vec!["metadata".into(), "locked".into()], value: Some(json!(true)) },
						(false, Some(m)) if m.len() <= 2 && m.get("type").and_then(Value::as_str) == Some("zimmo.item") => Edit::unset(key, "metadata"),
						(false, _) => Edit::Set { id: key.clone(), path: vec!["metadata".into(), "locked".into()], value: None },
					});
				}
				self.apply_step(edits);
				ok()
			}
			"reorder" => {
				let Some(keys) = keys_of(args, "keys") else { return Err("reorder needs the keys to move".into()) };
				let parent = text(args, "parent").map(str::to_owned);
				let index = args.get("index").and_then(Value::as_u64).map_or(usize::MAX, |i| i as usize);
				let edits = self.rehome(&keys, parent.as_deref(), index);
				self.apply_step(edits);
				ok()
			}
			"component" => {
				let on = args.get("on").and_then(Value::as_bool).unwrap_or(true);
				let edits = self.own_tops().iter().map(|key| if on { Edit::set(key, "reusable", json!(true)) } else { Edit::unset(key, "reusable") }).collect();
				self.apply_step(edits);
				ok()
			}
			"instance" => {
				let Some(of) = text(args, "ref").filter(|r| self.doc.has(r)) else { return Err("There is no such component".into()) };
				let size = self.item(of).map_or((100.0, 100.0), |i| (i.frame.w, i.frame.h));
				let at = self.point_arg(args).unwrap_or_else(|| {
					let v = self.view();
					(v.cx(), v.cy())
				});
				let node = json!({ "type": "ref", "id": self.new_id(), "ref": of, "x": num((at.0 - size.0 / 2.0).round()), "y": num((at.1 - size.1 / 2.0).round()) });
				self.history.open();
				let id = self.insert(None, node);
				self.history.close();
				self.select(id.iter().cloned().collect());
				Ok(json!({ "id": id }))
			}
			"detach" => self.detach(),
			"comments" => {
				self.comments = args.get("show").and_then(Value::as_bool).unwrap_or(!self.comments);
				self.doc.dirty.all = true;
				self.refresh();
				Ok(json!({ "show": self.comments }))
			}
			"boxes" => Ok(self.boxes(text(args, "key"))),
			"room" => {
				let (w, h) = (args.get("width").and_then(Value::as_f64).unwrap_or(400.0), args.get("height").and_then(Value::as_f64).unwrap_or(300.0));
				let at = self.room(w, h, text(args, "near"));
				Ok(json!({ "x": at.0, "y": at.1, "width": w, "height": h }))
			}
			"boolean" => self.boolean(text(args, "how").unwrap_or("union")),
			"editPath" => {
				let key = text(args, "key").map(str::to_owned).or_else(|| self.selection.first().cloned()).unwrap_or_default();
				if self.begin_points(&key) { ok() } else { Err("Only a path\u{2019}s points can be edited".into()) }
			}
			"reset" => {
				// a copy back to its component: a part loses what was changed in it; a copy's own
				// root loses every change, its own fields and all those inside it
				let keys = keys_of(args, "keys").unwrap_or_else(|| self.selection.clone());
				let mut edits = Vec::new();
				for key in &keys {
					if let Some((inst, rest)) = key.split_once('/') {
						edits.push(Edit::Set { id: inst.to_owned(), path: vec!["descendants".into(), rest.to_owned()], value: None });
					} else if let Some(node) = self.doc.get(key).filter(|n| n.kind() == "ref") {
						for field in node.props.keys() {
							if !matches!(field.as_str(), "type" | "id" | "ref" | "x" | "y" | "name") {
								edits.push(Edit::unset(key, field));
							}
						}
					}
				}
				let made = self.apply_step(edits);
				Ok(json!({ "changed": made }))
			}
			"goto" => {
				// from a copy, or a part of one, to the component it copies
				let Some(key) = text(args, "key").map(str::to_owned).or_else(|| self.selection.first().cloned()) else { return Err("goto needs a copy selected".into()) };
				let root = key.split('/').next().unwrap_or(&key).to_owned();
				let Some(of) = self.doc.get(&root).and_then(|n| n.get("ref")).and_then(Value::as_str).map(str::to_owned).filter(|r| self.doc.has(r)) else { return Err("That is not a copy of a component here".into()) };
				self.scope = self.parent_key(&of);
				self.select(vec![of.clone()]);
				self.fit(true);
				Ok(json!({ "component": of }))
			}
			"slot" => {
				// a frame of a component each copy fills with its own items
				let on = args.get("on").and_then(Value::as_bool).unwrap_or(true);
				let keys: Vec<String> = self.selection.iter().filter(|k| !self.in_instance(k) && self.item(k).is_some_and(|i| i.kind(&self.doc) == "frame")).cloned().collect();
				let edits = keys.iter().map(|key| if on { Edit::set(key, "slot", json!([])) } else { Edit::unset(key, "slot") }).collect();
				self.apply_step(edits);
				ok()
			}
			"fillSlot" => {
				// a copy of a component put into a copy's slot: kept in the copy's descendants
				let (Some(key), Some(of)) = (text(args, "key").map(str::to_owned).or_else(|| self.selection.first().cloned()), text(args, "ref").map(str::to_owned)) else { return Err("fillSlot needs the slot and a component".into()) };
				if !self.doc.has(&of) {
					return Err("There is no such component".into());
				}
				let Some((inst, rest)) = key.split_once('/').map(|(a, b)| (a.to_owned(), b.to_owned())) else { return Err("A slot is filled in a copy of its component".into()) };
				let had: Vec<Value> = self.doc.get(&inst).and_then(|n| n.get("descendants")).and_then(|d| d.get(&rest)).and_then(|o| o.get("children")).and_then(Value::as_array).cloned().unwrap_or_default();
				let id = self.new_id();
				let mut kids = had;
				kids.push(json!({ "type": "ref", "id": id, "ref": of }));
				self.apply_step(vec![Edit::Set { id: inst, path: vec!["descendants".into(), rest, "children".into()], value: Some(Value::Array(kids)) }]);
				Ok(json!({ "id": id }))
			}
			"preview" => {
				// the canvas shown in another theme, for looking: nothing in the file changes
				let Some(axis) = text(args, "axis").map(str::to_owned) else { return Err("preview needs an axis".into()) };
				self.scene.preview.retain(|(a, _)| a != &axis);
				if let Some(value) = text(args, "value") {
					self.scene.preview.push((axis, value.to_owned()));
				}
				self.doc.dirty.all = true;
				self.refresh();
				ok()
			}
			"copy" => Ok(self.clip()),
			"cut" => {
				let data = self.clip();
				self.delete()?;
				Ok(data)
			}
			"paste" => self.paste(args),
			"insert" => {
				let Some(node) = args.get("node").filter(|n| n.get("type").is_some_and(Value::is_string)) else { return Err("insert needs a node with a type".into()) };
				let mut node = node.clone();
				if !node.get("id").and_then(Value::as_str).is_some_and(|id| !id.is_empty() && !self.doc.has(id)) {
					self.fresh_ids(&mut node);
				}
				let parent = text(args, "parent").map(str::to_owned).or_else(|| self.scope.clone().filter(|s| !self.in_instance(s) && self.item(s).is_some_and(|i| i.kind(&self.doc) == "frame")));
				if let Some(at) = self.point_arg(args) {
					// its middle at the point asked for
					let into = parent.as_ref().and_then(|p| self.item(p)).map(|p| p.world.invert()).unwrap_or_default();
					let (x, y) = into.apply(at.0, at.1);
					let n = |k: &str| node.get(k).and_then(Value::as_f64).unwrap_or(0.0);
					let (w, h) = (n("width"), n("height"));
					node["x"] = num((x - w / 2.0).round());
					node["y"] = num((y - h / 2.0).round());
				}
				self.history.open();
				let id = self.insert(parent.as_deref(), node);
				self.history.close();
				if args.get("select").and_then(Value::as_bool) != Some(false) {
					self.select(id.iter().cloned().collect());
				}
				id.map(|id| json!({ "id": id })).ok_or_else(|| "That could not be added".into())
			}
			"variable" => {
				let Some(name) = text(args, "name").map(|n| n.trim_start_matches('$')).filter(|n| !n.is_empty()) else { return Err("variable needs a name".into()) };
				let mut edits = Vec::new();
				if !self.doc.meta.get("variables").is_some_and(Value::is_object) {
					edits.push(Edit::Meta { path: vec!["variables".into()], value: Some(json!({})) });
				}
				edits.push(Edit::Meta { path: vec!["variables".into(), name.to_owned()], value: args.get("value").filter(|v| !v.is_null()).cloned() });
				self.apply_step(edits);
				ok()
			}
			"themes" => {
				self.apply_step(vec![Edit::Meta { path: vec!["themes".into()], value: args.get("themes").filter(|v| v.is_object()).cloned() }]);
				ok()
			}
			"select" => {
				self.select(keys_of(args, "keys").unwrap_or_default());
				if let Some(first) = self.selection.first().cloned() {
					// the container it is in becomes the place clicks pick from
					self.scope = self.parent_key(&first);
				}
				ok()
			}
			"scope" => {
				self.scope = text(args, "key").map(str::to_owned);
				self.versions.overlay += 1;
				ok()
			}
			"tool" => {
				let Some(tool) = text(args, "name").and_then(Tool::named) else { return Err("There is no such tool".into()) };
				self.set_tool(tool);
				ok()
			}
			"escape" => {
				self.cancel();
				ok()
			}
			"enter" => {
				if self.points.is_some() {
					self.end_points();
				} else if self.selection.len() == 1 && self.begin_points(&self.selection[0].clone()) {
				} else if self.pen.is_some() {
					self.pen_finish(false);
				} else if let Some(key) = self.selection.first().cloned() {
					let Some(item) = self.item(&key) else { return ok() };
					if TEXTY.contains(&item.kind(&self.doc)) {
						self.begin_text(&key);
					} else if !item.children.is_empty() {
						let kids: Vec<String> = self.locate(&key).map(|(root, i)| root.items[i as usize].children.iter().map(|&c| root.items[c as usize].key.clone()).collect()).unwrap_or_default();
						self.scope = Some(key);
						self.select(kids);
					}
				}
				ok()
			}
			"parent" => {
				// up one level: the selection's parents are selected, and the scope is their parent
				let mut parents: Vec<String> = Vec::new();
				let mut scope: Option<String> = None;
				for key in self.selection.clone() {
					let Some((root, i)) = self.locate(&key) else { continue };
					let Some(p) = root.items[i as usize].parent else { continue };
					let parent = &root.items[p as usize];
					scope = parent.parent.map(|g| root.items[g as usize].key.clone());
					if !parents.contains(&parent.key) {
						parents.push(parent.key.clone());
					}
				}
				if !parents.is_empty() {
					self.scope = scope;
					self.select(parents);
				}
				ok()
			}
			"undo" => Ok(json!({ "done": self.undo() })),
			"redo" => Ok(json!({ "done": self.redo() })),
			"zoom" => {
				if let Some(to) = args.get("to").and_then(Value::as_f64) {
					self.zoom_to(to);
				} else if let Some(by) = args.get("by").and_then(Value::as_f64) {
					let (w, h) = self.viewport;
					self.zoom_at(w / 2.0, h / 2.0, by);
				} else {
					self.fit(text(args, "fit") == Some("selection"));
				}
				ok()
			}
			"text" => {
				let (Some(key), Some(content)) = (text(args, "key"), text(args, "content")) else { return Err("text needs a key and the words".into()) };
				self.set_text(key, content);
				ok()
			}
			"endText" => {
				self.end_text();
				ok()
			}
			"stepBegin" => {
				self.history.open();
				ok()
			}
			"stepEnd" => {
				self.history.close();
				ok()
			}
			other => Err(format!("There is no command \"{other}\"")),
		}
	}

	/// A stage point from `at: [x, y]` (the stage) or `screen: [x, y]`.
	fn point_arg(&self, args: &Value) -> Option<(f64, f64)> {
		let pair = |v: &Value| Some((v.get(0)?.as_f64()?, v.get(1)?.as_f64()?));
		args.get("at").and_then(pair).or_else(|| args.get("screen").and_then(pair).map(|(x, y)| self.to_stage(x, y)))
	}

	/// The selected items that are the document's own (not parts of an instance) and not locked,
	/// without anything inside another of them, in drawing order.
	pub(crate) fn own_tops(&self) -> Vec<String> {
		self.selected_tops().into_iter().filter(|k| self.locate(k).is_some_and(|(root, i)| !locked_in(&self.doc, root, i)) || (self.doc.has(k) && self.locate(k).is_none())).collect()
	}

	fn delete(&mut self) -> Done {
		if self.editing.is_some() {
			return ok();
		}
		// a part of an instance cannot be taken out of the copy: it is hidden there instead
		let parts: Vec<Edit> = self.selection.iter().filter(|k| self.in_instance(k)).map(|k| Edit::set(k, "enabled", json!(false))).collect();
		let edits: Vec<Edit> = self.own_tops().into_iter().map(|id| Edit::Remove { id }).chain(parts).collect();
		let made = self.apply_step(edits);
		self.select(Vec::new());
		Ok(json!({ "removed": made }))
	}

	/// The edits that move items by a step on the stage, each in its own parent's space. Items their
	/// parent places are left where they are.
	fn shift_edits(&self, keys: &[String], step: impl Fn(&str) -> (f64, f64)) -> Vec<Edit> {
		let mut edits = Vec::new();
		for key in keys {
			let Some((root, i)) = self.locate(key) else { continue };
			let item = &root.items[i as usize];
			if item.flow {
				continue;
			}
			let (dx, dy) = step(key);
			let mut to_parent = item.parent.map(|p| root.items[p as usize].world.invert()).unwrap_or_default();
			to_parent.0[4] = 0.0;
			to_parent.0[5] = 0.0;
			let (px, py) = to_parent.apply_vector(dx, dy);
			if px != 0.0 {
				edits.push(Edit::set(key, "x", num(item.pos.0 + px)));
			}
			if py != 0.0 {
				edits.push(Edit::set(key, "y", num(item.pos.1 + py)));
			}
		}
		edits
	}

	/// The edits that put items into a parent (`None`: the top level) from `index` on, keeping each
	/// where it is on the stage.
	pub(crate) fn rehome(&self, keys: &[String], parent: Option<&str>, index: usize) -> Vec<Edit> {
		let home = parent.and_then(|p| self.item(p));
		let inverse = home.map(|p| p.world.invert()).unwrap_or_default();
		let home_turn = home.map_or(0.0, |p| p.world.rotation());
		let laid_out = home.is_some_and(|p| layout_mode(p.props(&self.doc)) != "none");
		let mut edits = Vec::new();
		let mut at = index;
		for key in keys {
			if self.in_instance(key) {
				continue;
			}
			edits.push(Edit::Move { id: key.clone(), parent: parent.map(str::to_owned), index: at });
			at = at.saturating_add(1);
			let Some(item) = self.item(key) else { continue };
			if self.parent_key(key).as_deref() == parent {
				continue;
			}
			if !laid_out {
				let corner = item.world.apply(0.0, 0.0);
				let (x, y) = inverse.apply(corner.0, corner.1);
				edits.push(Edit::set(key, "x", num(x)));
				edits.push(Edit::set(key, "y", num(y)));
			}
			let turn = normal_angle(item.world.rotation() - home_turn);
			let had = self.scene.vars.num(item.props(&self.doc).get("rotation"), &item.theme, 0.0);
			if (turn - had).abs() > 0.01 {
				edits.push(Edit::set(key, "rotation", num(turn)));
			}
		}
		edits
	}

	/// Group: the selection goes into a new group, or with `frame` into a new frame of its size.
	fn wrap(&mut self, frame: bool) -> Done {
		let tops = self.own_tops();
		let Some(first) = tops.first() else { return Err("Select something to group".into()) };
		let parent = self.parent_key(first);
		if tops.iter().any(|k| self.parent_key(k) != parent) {
			return Err("Select items that are in the same frame".into());
		}
		// the box round them in their parent's space
		let into = parent.as_ref().and_then(|p| self.item(p)).map(|p| p.world.invert()).unwrap_or_default();
		let mut area: Option<Rect> = None;
		for key in &tops {
			let Some(item) = self.item(key) else { continue };
			let corners = item.corners().map(|(x, y)| into.apply(x, y));
			let r = Rect::around(&corners);
			area = Some(area.map_or(r, |a| a.union(&r)));
		}
		let Some(area) = area else { return Err("Select something to group".into()) };
		let front = tops.last().and_then(|k| self.doc.find(k)).and_then(|h| self.doc.index_of(h)).unwrap_or(0);
		let id = self.new_id();
		let node = if frame {
			json!({ "type": "frame", "id": id, "name": self.frame_name(), "x": num(area.x), "y": num(area.y), "width": num(area.w), "height": num(area.h), "layout": "none", "children": [] })
		} else {
			json!({ "type": "group", "id": id, "name": "Group", "x": num(area.x), "y": num(area.y), "children": [] })
		};
		let mut edits = vec![Edit::Insert { parent: parent.clone(), index: front + 1, node }];
		for (n, key) in tops.iter().enumerate() {
			let Some(item) = self.item(key) else { continue };
			edits.push(Edit::Move { id: key.clone(), parent: Some(id.clone()), index: n });
			let origin = item.world.apply(0.0, 0.0);
			let corner = into.apply(origin.0, origin.1);
			edits.push(Edit::set(key, "x", num(corner.0 - area.x)));
			edits.push(Edit::set(key, "y", num(corner.1 - area.y)));
		}
		self.apply_step(edits);
		self.select(vec![id.clone()]);
		Ok(json!({ "id": id }))
	}

	/// Ungroup: what is in each selected group or frame takes its place in the parent, where it is.
	fn ungroup(&mut self) -> Done {
		let mut edits = Vec::new();
		let mut freed = Vec::new();
		for key in self.own_tops() {
			let Some((root, i)) = self.locate(&key) else { continue };
			let item = &root.items[i as usize];
			let kind = item.kind(&self.doc);
			let Some(handle) = self.doc.find(&key) else { continue };
			if !(kind == "group" || kind == "frame") || item.instance.is_some() || item.children.is_empty() {
				continue;
			}
			let parent = self.parent_key(&key);
			let index = self.doc.index_of(handle).unwrap_or(0);
			let kids: Vec<String> = item.children.iter().map(|&c| root.items[c as usize].key.clone()).collect();
			edits.extend(self.rehome(&kids, parent.as_deref(), index));
			edits.push(Edit::Remove { id: key.clone() });
			freed.extend(kids);
		}
		if edits.is_empty() {
			return Err("Select a group or a frame with things in it".into());
		}
		self.apply_step(edits);
		self.select(freed);
		ok()
	}

	fn order(&mut self, how: &str) -> Done {
		let tops = self.own_tops();
		let mut edits = Vec::new();
		let place = |key: &String| {
			let handle = self.doc.find(key)?;
			Some((self.doc.parent_id(key), self.doc.index_of(handle)?, self.doc.children_of(self.doc.parent_of(handle)).len()))
		};
		match how {
			"front" => {
				for key in &tops {
					if let Some((parent, _, _)) = place(key) {
						edits.push(Edit::Move { id: key.clone(), parent, index: usize::MAX });
					}
				}
			}
			"back" => {
				for key in tops.iter().rev() {
					if let Some((parent, _, _)) = place(key) {
						edits.push(Edit::Move { id: key.clone(), parent, index: 0 });
					}
				}
			}
			how => {
				// one step at a time, in a copy of each list, so that neighbours in the selection keep their order
				let forward = how == "forward";
				let mut lists: Vec<(Option<String>, Vec<String>)> = Vec::new();
				let keys: Vec<&String> = if forward { tops.iter().rev().collect() } else { tops.iter().collect() };
				for key in keys {
					let Some((parent, _, _)) = place(key) else { continue };
					if !lists.iter().any(|l| l.0 == parent) {
						let handle = parent.as_ref().and_then(|p| self.doc.find(p));
						lists.push((parent.clone(), self.doc.children_of(handle).iter().filter_map(|&h| self.doc.node(h).map(|n| n.id.clone())).collect()));
					}
					let list = &mut lists.iter_mut().find(|l| l.0 == parent).expect("just added").1;
					let Some(at) = list.iter().position(|k| k == key) else { continue };
					let to = if forward { at + 1 } else { at.wrapping_sub(1) };
					if to < list.len() && !tops.contains(&list[to]) {
						list.swap(at, to);
						edits.push(Edit::Move { id: key.clone(), parent, index: to });
					}
				}
			}
		}
		self.apply_step(edits);
		ok()
	}

	/// Align: several items to the box round them; one item to the frame it is in.
	fn align(&mut self, how: &str) -> Done {
		let tops = self.own_tops();
		let boxes: Vec<(String, Rect)> = tops.iter().filter_map(|k| self.item(k).map(|i| (k.clone(), i.bounds))).collect();
		let to = if boxes.len() == 1 {
			self.parent_key(&boxes[0].0).and_then(|p| self.item(&p).map(|i| i.bounds))
		} else {
			boxes.iter().map(|b| b.1).reduce(|a, b| a.union(&b))
		};
		let Some(to) = to else { return Err("Select two items or more, or one inside a frame".into()) };
		let edits = self.shift_edits(&tops, |key| {
			let Some((_, b)) = boxes.iter().find(|b| b.0 == key) else { return (0.0, 0.0) };
			match how {
				"left" => (to.x - b.x, 0.0),
				"centre" | "center" => (to.cx() - b.cx(), 0.0),
				"right" => (to.right() - b.right(), 0.0),
				"top" => (0.0, to.y - b.y),
				"middle" => (0.0, to.cy() - b.cy()),
				_ => (0.0, to.bottom() - b.bottom()),
			}
		});
		self.apply_step(edits);
		ok()
	}

	/// Distribute: the gaps between three items or more are made the same, the outer two staying.
	fn distribute(&mut self, x_axis: bool) -> Done {
		let tops = self.own_tops();
		let mut boxes: Vec<(String, Rect)> = tops.iter().filter_map(|k| self.item(k).map(|i| (k.clone(), i.bounds))).collect();
		if boxes.len() < 3 {
			return Err("Select three items or more".into());
		}
		let start = |r: &Rect| if x_axis { r.x } else { r.y };
		let size = |r: &Rect| if x_axis { r.w } else { r.h };
		boxes.sort_by(|a, b| (start(&a.1) + size(&a.1) / 2.0).total_cmp(&(start(&b.1) + size(&b.1) / 2.0)));
		let (first, last) = (boxes[0].1, boxes[boxes.len() - 1].1);
		let used: f64 = boxes.iter().map(|b| size(&b.1)).sum();
		let gap = (start(&last) + size(&last) - start(&first) - used) / (boxes.len() - 1) as f64;
		let mut at = start(&first);
		let mut steps = Vec::new();
		for (key, b) in &boxes {
			steps.push((key.clone(), at - start(b)));
			at += size(b) + gap;
		}
		let edits = self.shift_edits(&tops, |key| {
			let d = steps.iter().find(|s| s.0 == key).map_or(0.0, |s| s.1);
			if x_axis { (d, 0.0) } else { (0.0, d) }
		});
		self.apply_step(edits);
		ok()
	}

	/// Auto layout on or off for the selected frames. Turned off, each child keeps the place the
	/// layout had given it.
	fn set_layout(&mut self, mode: &str) -> Done {
		if !matches!(mode, "none" | "horizontal" | "vertical") {
			return Err("A layout is none, horizontal or vertical".into());
		}
		let mut edits = Vec::new();
		for key in self.selection.clone() {
			let Some((root, i)) = self.locate(&key) else { continue };
			let item = &root.items[i as usize];
			if item.kind(&self.doc) != "frame" {
				continue;
			}
			let was = layout_mode(item.props(&self.doc));
			if mode == "none" && was != "none" {
				for &c in &item.children {
					let child = &root.items[c as usize];
					if child.visible {
						edits.push(Edit::set(&child.key, "x", num(child.pos.0)));
						edits.push(Edit::set(&child.key, "y", num(child.pos.1)));
					}
				}
				// the frame keeps the size it had hugged to
				edits.push(Edit::set(&key, "width", num(item.frame.w)));
				edits.push(Edit::set(&key, "height", num(item.frame.h)));
			}
			edits.push(Edit::set(&key, "layout", json!(mode)));
		}
		self.apply_step(edits);
		ok()
	}

	/// Detach: each selected instance becomes a plain copy of its component, with ids of its own.
	fn detach(&mut self) -> Done {
		let mut made = Vec::new();
		self.history.open();
		for key in self.own_tops() {
			let Some(handle) = self.doc.find(&key).filter(|h| self.doc.node(*h).is_some_and(|n| n.kind() == "ref")) else { continue };
			let mut copy = crate::scene::expanded(&self.doc, handle);
			if copy.get("type").and_then(Value::as_str) == Some(crate::scene::MISSING) {
				continue;
			}
			self.fresh_ids(&mut copy);
			let id = copy["id"].as_str().unwrap_or_default().to_owned();
			let (parent, index) = (self.doc.parent_id(&key), self.doc.index_of(handle).unwrap_or(0));
			self.apply(vec![Edit::Remove { id: key }, Edit::Insert { parent, index, node: copy }]);
			made.push(id);
		}
		self.history.close();
		if made.is_empty() {
			return Err("Select an instance to detach".into());
		}
		self.select(made.clone());
		Ok(json!({ "ids": made }))
	}

	// ── the clipboard ────────────────────────────────────────────────────────

	/// What Copy puts on the clipboard: the items as they are in the file, with the components and
	/// variables they lean on, so they can be pasted into another canvas.
	pub fn clip(&self) -> Value {
		let tops = self.own_tops();
		let mut nodes = Vec::new();
		let mut components = Map::new();
		let mut variables = Map::new();
		let mut area: Option<Rect> = None;
		for key in &tops {
			let Some(handle) = self.doc.find(key) else { continue };
			let mut node = self.doc.subtree_json(handle);
			// an item copied out of a layout takes the place it was drawn at with it
			if let Some(item) = self.item(key).filter(|i| i.flow) {
				node["x"] = num(item.pos.0);
				node["y"] = num(item.pos.1);
			}
			self.leans_on(&node, &mut components, &mut variables);
			nodes.push(node);
			// the box round them, in their parent's space: an instance does not say its size itself
			if let Some(item) = self.item(key) {
				let r = Rect::new(item.pos.0 + item.frame.x, item.pos.1 + item.frame.y, item.frame.w, item.frame.h);
				area = Some(area.map_or(r, |a: Rect| a.union(&r)));
			}
		}
		let mut out = Map::new();
		out.insert(CLIP_MARK.into(), json!(1));
		out.insert("version".into(), self.doc.meta.get("version").cloned().unwrap_or(json!("2.14")));
		out.insert("parent".into(), json!(tops.first().and_then(|k| self.parent_key(k))));
		if let Some(a) = area {
			out.insert("box".into(), json!([a.x, a.y, a.w, a.h]));
		}
		out.insert("nodes".into(), Value::Array(nodes));
		if !components.is_empty() {
			out.insert("components".into(), Value::Object(components));
		}
		if !variables.is_empty() {
			out.insert("variables".into(), Value::Object(variables));
			if let Some(themes) = self.doc.meta.get("themes") {
				out.insert("themes".into(), themes.clone());
			}
		}
		Value::Object(out)
	}

	fn leans_on(&self, node: &Value, components: &mut Map<String, Value>, variables: &mut Map<String, Value>) {
		let Some(object) = node.as_object() else { return };
		if object.get("type").and_then(Value::as_str) == Some("ref") {
			if let Some(target) = object.get("ref").and_then(Value::as_str).filter(|r| !components.contains_key(*r)) {
				if let Some(handle) = self.doc.find(target) {
					let copy = self.doc.subtree_json(handle);
					components.insert(target.to_owned(), copy.clone());
					self.leans_on(&copy, components, variables);
				}
			}
		}
		fn scan(doc: &crate::doc::Document, value: &Value, variables: &mut Map<String, Value>) {
			match value {
				Value::String(s) if s.len() > 1 && s.starts_with('$') => {
					if let Some(def) = doc.meta.get("variables").and_then(|v| v.get(&s[1..])) {
						variables.insert(s[1..].to_owned(), def.clone());
					}
				}
				Value::Array(list) => list.iter().for_each(|v| scan(doc, v, variables)),
				Value::Object(map) => map.values().for_each(|v| scan(doc, v, variables)),
				_ => {}
			}
		}
		for (key, value) in object {
			if key == "children" {
				for child in value.as_array().into_iter().flatten() {
					self.leans_on(child, components, variables);
				}
			} else if key != "content" || value.as_str().is_some_and(|s| s.starts_with('$')) {
				scan(&self.doc, value, variables);
			}
		}
	}

	/// Paste: the items go in with new ids. An instance whose component is not in this document
	/// brings the component with it; a variable this document lacks comes too.
	fn paste(&mut self, args: &Value) -> Done {
		let data = args.get("data").unwrap_or(args);
		let is_node = |n: &Value| n.get("type").is_some_and(Value::is_string);
		// our own clipboard, a whole pen document, one item, or a list of items
		let nodes: Vec<Value> = if let Some(list) = data.as_array() {
			list.clone()
		} else if let Some(list) = data.get("nodes").and_then(Value::as_array) {
			list.clone()
		} else if let Some(list) = data.get("children").and_then(Value::as_array).filter(|_| data.get("type").is_none()) {
			list.clone()
		} else {
			vec![data.clone()]
		};
		if nodes.is_empty() || !nodes.iter().all(is_node) {
			return Err("That is not something a canvas can paste".into());
		}
		self.history.open();
		let mut edits = Vec::new();
		// what the items lean on and this document lacks
		if let Some(variables) = data.get("variables").and_then(Value::as_object) {
			if !self.doc.meta.get("variables").is_some_and(Value::is_object) {
				edits.push(Edit::Meta { path: vec!["variables".into()], value: Some(json!({})) });
			}
			for (name, def) in variables {
				if self.doc.meta.get("variables").and_then(|v| v.get(name)).is_none() {
					edits.push(Edit::Meta { path: vec!["variables".into(), name.clone()], value: Some(def.clone()) });
				}
			}
			if let (Some(themes), None) = (data.get("themes"), self.doc.meta.get("themes")) {
				edits.push(Edit::Meta { path: vec!["themes".into()], value: Some(themes.clone()) });
			}
		}
		if let Some(components) = data.get("components").and_then(Value::as_object) {
			let mut x = self.scene.extent(&self.doc).map_or(0.0, |e| e.right() + 200.0);
			let y = self.scene.extent(&self.doc).map_or(0.0, |e| e.y);
			for (id, node) in components {
				if self.doc.has(id) {
					continue;
				}
				let mut node = node.clone();
				node["x"] = num(x.round());
				node["y"] = num(y.round());
				x += node.get("width").and_then(Value::as_f64).unwrap_or(200.0) + 80.0;
				// ids inside it that this document already uses get new ones; the component keeps its own
				if let Some(Value::Array(kids)) = node.get_mut("children") {
					let mut taken = std::mem::take(kids);
					for kid in taken.iter_mut() {
						self.fresh_ids(kid);
					}
					node["children"] = Value::Array(taken);
				}
				edits.push(Edit::Insert { parent: None, index: usize::MAX, node });
			}
		}
		self.apply(edits);
		// where they go: into the frame the person is in, or the one frame selected, or the top level
		let frame_key = |e: &Engine, k: &String| !e.in_instance(k) && e.item(k).is_some_and(|i| i.kind(&e.doc) == "frame");
		let from = data.get("parent").and_then(Value::as_str).map(str::to_owned);
		let parent = self.scope.clone().filter(|s| frame_key(self, s)).or_else(|| match self.selection.as_slice() {
			[one] if frame_key(self, one) && from.as_deref() != self.parent_key(one).as_deref() => Some(one.clone()),
			[one] => self.parent_key(one).filter(|p| frame_key(self, p)),
			_ => None,
		});
		let n = |node: &Value, k: &str| node.get(k).and_then(Value::as_f64).unwrap_or(0.0);
		let given = data.get("box").and_then(|b| Some(Rect::new(b.get(0)?.as_f64()?, b.get(1)?.as_f64()?, b.get(2)?.as_f64()?, b.get(3)?.as_f64()?)));
		let area = given.or_else(|| nodes.iter().map(|node| Rect::new(n(node, "x"), n(node, "y"), n(node, "width"), n(node, "height"))).reduce(|a, b| a.union(&b))).unwrap_or_default();
		let same_home = data.get(CLIP_MARK).is_some() && from == parent && from.as_ref().is_none_or(|p| self.doc.has(p));
		let shift = match self.point_arg(args) {
			Some(at) => {
				let into = parent.as_ref().and_then(|p| self.item(p)).map(|p| p.world.invert()).unwrap_or_default();
				let (x, y) = into.apply(at.0, at.1);
				((x - area.cx()).round(), (y - area.cy()).round())
			}
			None if same_home => (20.0, 20.0),
			None => match &parent {
				Some(_) => (16.0 - area.x, 16.0 - area.y),
				None => {
					let v = self.view();
					((v.cx() - area.cx()).round(), (v.cy() - area.cy()).round())
				}
			},
		};
		let mut made = Vec::new();
		for mut node in nodes {
			self.fresh_ids(&mut node);
			if node.get("reusable").is_some() && data.get(CLIP_MARK).is_some() {
				// a pasted component is a copy of its own, not a second component of the same name
				if let Some(object) = node.as_object_mut() {
					object.shift_remove("reusable");
				}
			}
			node["x"] = num(n(&node, "x") + shift.0);
			node["y"] = num(n(&node, "y") + shift.1);
			if let Some(id) = self.insert(parent.as_deref(), node) {
				made.push(id);
			}
		}
		self.history.close();
		self.select(made.clone());
		Ok(json!({ "ids": made }))
	}

	/// The key of the instance an item is a part of, if it is one.
	pub fn instance_of(&self, key: &str) -> Option<String> {
		split_key(key).1.map(|_| split_key(key).0.to_owned())
	}
}
