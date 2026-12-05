//! The display list: what the scene looks like, as a flat run of numbers a canvas can play back.
//!
//! One list per top-level item, in paint order. Every item starts with its box on the stage and how
//! many numbers its whole subtree takes, so whoever draws can skip what is out of view without
//! reading it. Words, colours, fonts and path outlines are named by their place in a table of
//! strings ([`Strings`]) that only grows, so a string crosses to the page once.
//!
//! The operations (each a number, then its arguments):
//!
//! ```text
//! ITEM x1 y1 x2 y2 skip          a subtree's box on the stage; `skip` numbers follow for it
//! MATRIX a b c d e f             the item's own space to the stage; opacity back to 1
//! OPACITY a                      for what this item draws itself
//! LAYER_BEGIN a blur … LAYER_END draw what is between apart, then lay it down faded or blurred
//! CLIP_BEGIN … CLIP_END          cut what is between to the current shape
//! RECT w h tl tr br bl           the current shape: a box with corner radii
//! ELLIPSE w h                    the current shape: an oval in a box
//! PATH d evenodd                 the current shape: an outline in the item's own pixels
//! FILL paint                     fill the current shape
//! STROKE width align cap join dash paint     align 0 centre 1 inner 2 outer; dash 0 none 1 dashed 2 dotted
//! SIDES top right bottom left paint          a box's outline, each side its own width, inside the edge
//! SHADOW dx dy blur spread colour            outside the current shape
//! INNER dx dy blur spread colour             inside it
//! TEXT font size spacing flags lineheight n paint (x y w words)×n      flags 1 underline 2 strikethrough
//! ICON name w h weight paint     an icon from a library, "lucide/rocket", fitted to the box
//! PLACEHOLDER w h label kind     0 a web page, 1 something this engine does not draw, 2 a broken instance
//! BACKDROP radius                blur what is already drawn under the current shape (a background blur)
//!
//! paint:  0 colour  |  1 x0 y0 x1 y1 n (at colour)×n  |  2 cx cy rx ry n (at colour)×n
//!         |  3 cx cy start n (at colour)×n  |  4 url mode opacity      mode 0 stretch 1 fill 2 fit
//!         |  5 w h n (x y colour)×n             a mesh gradient: colours at points of the box, blended
//! ```

use serde_json::Value;
use std::collections::HashMap;

use crate::doc::{Document, Props};
use crate::geom::{Rect, ellipse_path, fit_path, path_string, polygon_path};
use crate::scene::{Item, MISSING, NOTE_PAD, Root, text_style};
use crate::values::{Rgba, Theme, Vars, parse_color};

pub const ITEM: f32 = 1.0;
pub const MATRIX: f32 = 2.0;
pub const OPACITY: f32 = 3.0;
pub const LAYER_BEGIN: f32 = 4.0;
pub const LAYER_END: f32 = 5.0;
pub const CLIP_BEGIN: f32 = 6.0;
pub const CLIP_END: f32 = 7.0;
pub const RECT: f32 = 10.0;
pub const ELLIPSE: f32 = 11.0;
pub const PATH: f32 = 12.0;
pub const FILL: f32 = 20.0;
pub const STROKE: f32 = 21.0;
pub const SIDES: f32 = 22.0;
pub const SHADOW: f32 = 23.0;
pub const INNER: f32 = 24.0;
pub const TEXT: f32 = 30.0;
pub const ICON: f32 = 31.0;
pub const PLACEHOLDER: f32 = 32.0;
pub const BACKDROP: f32 = 25.0;

/// The strings a display list names, by number. It only grows, so the page keeps what it was sent.
#[derive(Default)]
pub struct Strings {
	map: HashMap<String, u32>,
	list: Vec<String>,
	sent: usize,
}

impl Strings {
	pub fn id(&mut self, s: &str) -> f32 {
		if let Some(&i) = self.map.get(s) {
			return i as f32;
		}
		let i = self.list.len() as u32;
		self.map.insert(s.to_owned(), i);
		self.list.push(s.to_owned());
		i as f32
	}
	pub fn get(&self, i: f32) -> &str {
		self.list.get(i as usize).map(String::as_str).unwrap_or("")
	}
	/// The strings added since this was last asked.
	pub fn take_new(&mut self) -> &[String] {
		let from = self.sent;
		self.sent = self.list.len();
		&self.list[from..]
	}
	pub fn len(&self) -> usize {
		self.list.len()
	}
	pub fn is_empty(&self) -> bool {
		self.list.is_empty()
	}
}

/// A colour as CSS writes it: `#rrggbb`, or `#rrggbbaa` when it is not solid.
pub fn css(c: Rgba) -> String {
	let b = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
	if c[3] >= 0.999 { format!("#{:02x}{:02x}{:02x}", b(c[0]), b(c[1]), b(c[2])) } else { format!("#{:02x}{:02x}{:02x}{:02x}", b(c[0]), b(c[1]), b(c[2]), b(c[3])) }
}

pub fn fills_of(value: Option<&Value>) -> Vec<&Value> {
	match value {
		None | Some(Value::Null) => Vec::new(),
		Some(Value::Array(list)) => list.iter().collect(),
		Some(one) => vec![one],
	}
}

/// A fill as the display list writes it, resolved in a `w` × `h` box.
#[derive(Clone, Debug, PartialEq)]
pub enum Paint {
	Solid(String),
	Linear { from: (f64, f64), to: (f64, f64), stops: Vec<(f64, String)> },
	Radial { center: (f64, f64), radius: (f64, f64), stops: Vec<(f64, String)> },
	Conic { center: (f64, f64), start: f64, stops: Vec<(f64, String)> },
	Image { url: String, mode: u8, opacity: f64 },
	/// A mesh gradient: each colour at its point, in the box's own pixels.
	Mesh { size: (f64, f64), points: Vec<(f64, f64, String)> },
}

/// A fill as a paint over a `w` × `h` box, or `None` when it draws nothing.
pub fn paint_of(vars: &Vars, fill: &Value, theme: &Theme, w: f64, h: f64) -> Option<Paint> {
	if let Some(s) = fill.as_str() {
		return vars.color(Some(fill), theme).or_else(|| parse_color(s)).map(|c| Paint::Solid(css(c)));
	}
	let object = fill.as_object()?;
	if !vars.bool(object.get("enabled"), theme, true) {
		return None;
	}
	let alpha = vars.num(object.get("opacity"), theme, 1.0);
	match object.get("type").and_then(Value::as_str).unwrap_or("") {
		"color" | "solid" => vars.color(object.get("color"), theme).map(|c| Paint::Solid(css(c))),
		"mesh_gradient" => {
			let cols = object.get("columns").and_then(Value::as_u64).unwrap_or(2).max(2) as usize;
			let rows = object.get("rows").and_then(Value::as_u64).unwrap_or(2).max(2) as usize;
			let colors = object.get("colors").and_then(Value::as_array)?;
			let given = object.get("points").and_then(Value::as_array);
			let mut points = Vec::new();
			for (k, c) in colors.iter().enumerate().take(cols * rows) {
				let Some(mut rgba) = vars.color(Some(c), theme) else { continue };
				rgba[3] *= alpha as f32;
				// a point is [x, y], or { position: [x, y], handles }: the handles are left out here
				let at = given.and_then(|p| p.get(k)).and_then(|p| p.as_array().or_else(|| p.get("position").and_then(Value::as_array)));
				let (gx, gy) = ((k % cols) as f64 / (cols - 1) as f64, (k / cols) as f64 / (rows - 1) as f64);
				let x = at.and_then(|a| a.first()).and_then(Value::as_f64).unwrap_or(gx);
				let y = at.and_then(|a| a.get(1)).and_then(Value::as_f64).unwrap_or(gy);
				points.push((x * w, y * h, css(rgba)));
			}
			(!points.is_empty()).then_some(Paint::Mesh { size: (w, h), points })
		}
		"gradient" => {
			let mut stops: Vec<(f64, String)> = object
				.get("colors")
				.and_then(Value::as_array)
				.map(|list| {
					list.iter()
						.filter_map(|s| {
							let mut c = vars.color(s.get("color"), theme)?;
							c[3] *= alpha as f32;
							Some((vars.num(s.get("position"), theme, 0.0).clamp(0.0, 1.0), css(c)))
						})
						.collect()
				})
				.unwrap_or_default();
			stops.sort_by(|a, b| a.0.total_cmp(&b.0));
			if stops.is_empty() {
				return None;
			}
			if stops.len() == 1 {
				stops.push(stops[0].clone());
			}
			let (center, size) = (object.get("center"), object.get("size"));
			let cx = w * vars.num(center.and_then(|c| c.get("x")), theme, 0.5);
			let cy = h * vars.num(center.and_then(|c| c.get("y")), theme, 0.5);
			let sw = w * vars.num(size.and_then(|s| s.get("width")), theme, 1.0);
			let sh = h * vars.num(size.and_then(|s| s.get("height")), theme, 1.0);
			let turn = vars.num(object.get("rotation"), theme, 0.0).to_radians();
			match object.get("gradientType").and_then(Value::as_str).unwrap_or("linear") {
				"radial" => Some(Paint::Radial { center: (cx, cy), radius: ((sw / 2.0).max(1.0), (sh / 2.0).max(1.0)), stops }),
				// Clockwise round the centre from straight up, started turned counter-clockwise by the rotation.
				"angular" => Some(Paint::Conic { center: (cx, cy), start: -std::f64::consts::FRAC_PI_2 - turn, stops }),
				_ => {
					// 0° points up and angles run counter-clockwise; the length is the size's height.
					let (dx, dy) = (-turn.sin(), -turn.cos());
					let half = sh / 2.0;
					Some(Paint::Linear { from: (cx - dx * half, cy - dy * half), to: (cx + dx * half, cy + dy * half), stops })
				}
			}
		}
		"image" => {
			let url = object.get("url").and_then(Value::as_str).filter(|u| !u.is_empty())?;
			let mode = match object.get("mode").and_then(Value::as_str) {
				Some("stretch") => 0,
				Some("fit") | Some("contain") => 2,
				_ => 1,
			};
			Some(Paint::Image { url: url.to_owned(), mode, opacity: alpha })
		}
		_ => None,
	}
}

#[derive(Clone, Debug, PartialEq)]
pub struct Stroke {
	pub paint: Paint,
	/// Top, right, bottom, left.
	pub widths: [f64; 4],
	/// 0 centre, 1 inner, 2 outer.
	pub align: u8,
	/// 0 butt, 1 round, 2 square.
	pub cap: u8,
	/// 0 miter, 1 round, 2 bevel.
	pub join: u8,
	/// 0 none, 1 dashed, 2 dotted.
	pub dash: u8,
}

impl Stroke {
	pub fn even(&self) -> bool {
		let [t, r, b, l] = self.widths;
		t == r && r == b && b == l
	}
	/// How far the outline reaches outside the item's edge.
	pub fn reach(&self) -> f64 {
		let widest = self.widths.iter().copied().fold(0.0, f64::max);
		match self.align {
			1 => 0.0,
			2 => widest,
			_ => widest / 2.0,
		}
	}
}

/// The stroke an item draws, from either spelling pen.dev has used.
pub fn stroke_of(vars: &Vars, props: &Props, theme: &Theme, w: f64, h: f64) -> Option<Stroke> {
	let raw = props.get("stroke");
	let legacy = raw.and_then(Value::as_object).filter(|o| !o.contains_key("type") && (o.contains_key("thickness") || o.contains_key("align") || o.contains_key("fill")));
	let fills = match legacy {
		Some(l) => fills_of(l.get("fill")),
		None => fills_of(raw),
	};
	let paint = fills.iter().find_map(|f| paint_of(vars, f, theme, w, h))?;
	let width = if legacy.is_some() { legacy.and_then(|l| l.get("thickness")) } else { props.get("strokeWidth") };
	let widths = match width {
		Some(Value::Object(sides)) => ["top", "right", "bottom", "left"].map(|k| vars.num(sides.get(k), theme, 0.0)),
		other => [vars.num(other, theme, 1.0); 4],
	};
	if widths.iter().all(|w| *w <= 0.0) {
		return None;
	}
	let legacy_align = legacy.and_then(|l| l.get("align")).and_then(Value::as_str).map(|a| match a {
		"inside" => "inner",
		"outside" => "outer",
		_ => "center",
	});
	let align = match props.get("strokeAlignment").and_then(Value::as_str).or(legacy_align).unwrap_or("center") {
		"inner" => 1,
		"outer" => 2,
		_ => 0,
	};
	let text = |key: &str, old: &str| props.get(key).and_then(Value::as_str).or_else(|| legacy.and_then(|l| l.get(old)).and_then(Value::as_str));
	let cap = match text("strokeLinecap", "cap") {
		Some("round") => 1,
		Some("square") => 2,
		_ => 0,
	};
	let join = match text("strokeLinejoin", "join") {
		Some("round") => 1,
		Some("bevel") => 2,
		_ => 0,
	};
	let dash = match props.get("strokeDash").and_then(Value::as_str) {
		Some("dashed") => 1,
		Some("dotted") => 2,
		_ => 0,
	};
	Some(Stroke { paint, widths, align, cap, join, dash })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Shadow {
	pub inner: bool,
	pub dx: f64,
	pub dy: f64,
	pub blur: f64,
	pub spread: f64,
	pub color: String,
}

/// An item's shadows, and the radius of its layer blur.
pub fn effects_of(vars: &Vars, props: &Props, theme: &Theme) -> (Vec<Shadow>, f64) {
	let mut shadows = Vec::new();
	let mut blur = 0.0;
	for effect in fills_of(props.get("effect")) {
		if !vars.bool(effect.get("enabled"), theme, true) {
			continue;
		}
		match effect.get("type").and_then(Value::as_str) {
			Some("shadow") => {
				let color = vars.color(effect.get("color"), theme).unwrap_or([0.0, 0.0, 0.0, 0.25]);
				let off = effect.get("offset");
				shadows.push(Shadow {
					inner: effect.get("shadowType").and_then(Value::as_str) == Some("inner"),
					dx: vars.num(off.and_then(|o| o.get("x")), theme, 0.0),
					dy: vars.num(off.and_then(|o| o.get("y")), theme, 0.0),
					blur: vars.num(effect.get("blur"), theme, 0.0).max(0.0),
					spread: vars.num(effect.get("spread"), theme, 0.0),
					color: css(color),
				});
			}
			Some("blur") => blur = vars.num(effect.get("radius"), theme, 0.0).max(0.0),
			_ => {}
		}
	}
	(shadows, blur)
}

/// A background blur's radius: what lies under the item is blurred inside its shape.
pub fn backdrop_of(vars: &Vars, props: &Props, theme: &Theme) -> f64 {
	fills_of(props.get("effect"))
		.into_iter()
		.filter(|e| vars.bool(e.get("enabled"), theme, true) && e.get("type").and_then(Value::as_str) == Some("background_blur"))
		.map(|e| vars.num(e.get("radius"), theme, 0.0).max(0.0))
		.fold(0.0, f64::max)
}

/// The words' colour when a text names none.
pub fn default_ink(dark: bool) -> &'static str {
	if dark { "#e6e6e6" } else { "#1f2328" }
}

/// An icon's library and name, from either spelling pen.dev has used.
pub fn icon_of<'a>(vars: &'a Vars, props: &'a Props, theme: &Theme) -> Option<(String, &'a str)> {
	let font = props.get("type").and_then(Value::as_str) == Some("icon_font");
	let library = vars.str(props.get(if font { "iconFontFamily" } else { "library" }), theme).unwrap_or("lucide");
	let name = vars.str(props.get(if font { "iconFontName" } else { "icon" }), theme).filter(|n| !n.is_empty())?;
	Some((library.to_ascii_lowercase(), name))
}

/// What a painter needs to know besides the tree.
pub struct Painter<'a> {
	pub doc: &'a Document,
	pub vars: &'a Vars,
	pub dark: bool,
	pub strings: &'a mut Strings,
	/// Items left out, with everything under them: what a drag has lifted off the page.
	pub skip: &'a [u32],
	/// A text whose words are not drawn: the person is typing in it, in a field over the canvas.
	pub mute: Option<u32>,
	/// Added to every item's place: where a lifted item is being carried.
	pub offset: (f64, f64),
	/// Comments are drawn as pins; false leaves them out.
	pub comments: bool,
}

/// A comment: a note pen.dev keeps as it is, marked for Canvas to show as a pin (spec
/// CANVAS-CATCH-UP §2.5).
pub fn is_comment(props: &Props) -> bool {
	props.get("metadata").and_then(|m| m.get("type")).and_then(Value::as_str) == Some("zimmo.comment")
}

impl Painter<'_> {
	fn paint(&mut self, out: &mut Vec<f32>, paint: &Paint) {
		match paint {
			Paint::Solid(c) => out.extend([0.0, self.strings.id(c)]),
			Paint::Linear { from, to, stops } => {
				out.extend([1.0, from.0 as f32, from.1 as f32, to.0 as f32, to.1 as f32, stops.len() as f32]);
				self.stops(out, stops);
			}
			Paint::Radial { center, radius, stops } => {
				out.extend([2.0, center.0 as f32, center.1 as f32, radius.0 as f32, radius.1 as f32, stops.len() as f32]);
				self.stops(out, stops);
			}
			Paint::Conic { center, start, stops } => {
				out.extend([3.0, center.0 as f32, center.1 as f32, *start as f32, stops.len() as f32]);
				self.stops(out, stops);
			}
			Paint::Image { url, mode, opacity } => out.extend([4.0, self.strings.id(url), *mode as f32, *opacity as f32]),
			Paint::Mesh { size, points } => {
				out.extend([5.0, size.0 as f32, size.1 as f32, points.len() as f32]);
				for (x, y, c) in points {
					let c = self.strings.id(c);
					out.extend([*x as f32, *y as f32, c]);
				}
			}
		}
	}

	fn stops(&mut self, out: &mut Vec<f32>, stops: &[(f64, String)]) {
		for (at, color) in stops {
			out.push(*at as f32);
			out.push(self.strings.id(color));
		}
	}

	fn matrix(&self, out: &mut Vec<f32>, item: &Item) {
		let m = item.world.0;
		out.extend([MATRIX, m[0] as f32, m[1] as f32, m[2] as f32, m[3] as f32, (m[4] + self.offset.0) as f32, (m[5] + self.offset.1) as f32]);
	}

	fn shadows(&mut self, out: &mut Vec<f32>, shadows: &[Shadow], inner: bool) {
		for s in shadows.iter().filter(|s| s.inner == inner) {
			let color = self.strings.id(&s.color);
			out.extend([if inner { INNER } else { SHADOW }, s.dx as f32, s.dy as f32, s.blur as f32, s.spread as f32, color]);
		}
	}

	fn stroke(&mut self, out: &mut Vec<f32>, stroke: &Stroke, boxed: bool) {
		if boxed && !stroke.even() {
			let [t, r, b, l] = stroke.widths;
			out.extend([SIDES, t as f32, r as f32, b as f32, l as f32]);
		} else {
			out.extend([STROKE, stroke.widths[0] as f32, stroke.align as f32, stroke.cap as f32, stroke.join as f32, stroke.dash as f32]);
		}
		self.paint(out, &stroke.paint);
	}

	/// The shape's shadows, fills and inner shadows; the stroke goes to `closing` when the item has
	/// children, so that it is drawn over them, as pen.dev draws a frame's outline.
	fn shape(&mut self, out: &mut Vec<f32>, closing: &mut Vec<f32>, item: &Item, props: &Props, shape: &[f32], boxed: bool, centre_stroke: bool) {
		let (w, h) = (item.frame.w, item.frame.h);
		let theme = &item.theme;
		let (shadows, _) = effects_of(self.vars, props, theme);
		out.extend_from_slice(shape);
		self.shadows(out, &shadows, false);
		let backdrop = backdrop_of(self.vars, props, theme);
		if backdrop > 0.0 {
			out.extend([BACKDROP, backdrop as f32]);
		}
		for fill in fills_of(props.get("fill")) {
			if let Some(paint) = paint_of(self.vars, fill, theme, w, h) {
				out.push(FILL);
				self.paint(out, &paint);
			}
		}
		self.shadows(out, &shadows, true);
		if let Some(mut stroke) = stroke_of(self.vars, props, theme, w, h) {
			if centre_stroke {
				stroke.align = 0;
			}
			if item.children.is_empty() {
				self.stroke(out, &stroke, boxed);
			} else {
				self.matrix(closing, item);
				closing.extend_from_slice(shape);
				self.stroke(closing, &stroke, boxed);
			}
		}
	}

	fn words(&mut self, out: &mut Vec<f32>, item: &Item, props: &Props, pad: f64, ink: Paint) {
		let Some(laid) = &item.laid else { return };
		let theme = &item.theme;
		let style = text_style(props, self.vars, theme);
		let (w, h) = (item.frame.w - pad * 2.0, item.frame.h - pad * 2.0);
		let align = props.get("textAlign").and_then(Value::as_str).unwrap_or("left");
		let top = match props.get("textAlignVertical").and_then(Value::as_str) {
			Some("middle") => ((h - laid.height) / 2.0).max(0.0),
			Some("bottom") => (h - laid.height).max(0.0),
			_ => 0.0,
		};
		let flags = (self.vars.bool(props.get("underline"), theme, false) as u8) | ((self.vars.bool(props.get("strikethrough"), theme, false) as u8) << 1);
		let lines: Vec<_> = laid.lines.iter().enumerate().filter(|(_, l)| !l.text.is_empty()).collect();
		if lines.is_empty() {
			return;
		}
		let font = self.strings.id(&style.font());
		out.extend([TEXT, font, style.size as f32, style.letter_spacing as f32, flags as f32, laid.line_height as f32, lines.len() as f32]);
		self.paint(out, &ink);
		for (row, line) in lines {
			let x = match align {
				"center" => (w - line.width) / 2.0,
				"right" => w - line.width,
				_ => 0.0,
			};
			let words = self.strings.id(&line.text);
			out.extend([(pad + x) as f32, (pad + top + row as f64 * laid.line_height) as f32, line.width as f32, words]);
		}
	}

	/// What one item draws itself. Answers how far it reaches outside its box.
	fn own(&mut self, out: &mut Vec<f32>, closing: &mut Vec<f32>, root: &Root, i: u32) -> f64 {
		let item = &root.items[i as usize];
		let props = item.props(self.doc);
		let theme = item.theme.clone();
		let (w, h) = (item.frame.w, item.frame.h);
		let kind = item.kind(self.doc);
		let mut reach = stroke_of(self.vars, props, &theme, w, h).map_or(0.0, |s| s.reach());
		for s in effects_of(self.vars, props, &theme).0.iter().filter(|s| !s.inner) {
			reach = reach.max(s.dx.abs().max(s.dy.abs()) + s.blur + s.spread.max(0.0));
		}
		match kind {
			"frame" | "rectangle" => {
				let limit = (w.min(h) / 2.0).max(0.0);
				let r = self.vars.radii(props, &theme).map(|v| v.clamp(0.0, limit) as f32);
				self.shape(out, closing, item, props, &[RECT, w as f32, h as f32, r[0], r[1], r[2], r[3]], true, false);
			}
			"ellipse" => {
				let inner = self.vars.num(props.get("innerRadius"), &theme, 0.0).clamp(0.0, 1.0);
				let sweep = self.vars.num(props.get("sweepAngle"), &theme, 360.0).clamp(-360.0, 360.0);
				if inner > 0.0 || sweep.abs() < 360.0 {
					let start = self.vars.num(props.get("startAngle"), &theme, 0.0);
					let d = self.strings.id(&ellipse_path(w, h, inner, start, sweep));
					self.shape(out, closing, item, props, &[PATH, d, (inner > 0.0) as u8 as f32], false, true);
				} else {
					self.shape(out, closing, item, props, &[ELLIPSE, w as f32, h as f32], false, false);
				}
			}
			"polygon" => {
				let sides = self.vars.num(props.get("polygonCount"), &theme, 3.0).round().max(3.0) as usize;
				let d = self.strings.id(&polygon_path(w, h, sides, self.vars.radii(props, &theme)[0]));
				self.shape(out, closing, item, props, &[PATH, d, 0.0], false, true);
			}
			"path" => {
				let view_box = props.get("viewBox").and_then(Value::as_array).and_then(|vb| Some([vb.first()?.as_f64()?, vb.get(1)?.as_f64()?, vb.get(2)?.as_f64()?, vb.get(3)?.as_f64()?]));
				let segs = fit_path(props.get("geometry").and_then(Value::as_str).unwrap_or(""), view_box, w, h);
				if !segs.is_empty() {
					let d = self.strings.id(&path_string(&segs));
					let even_odd = props.get("fillRule").and_then(Value::as_str) == Some("evenodd");
					// Paths stroke on their line: an arrow's head would be cut away by an inner stroke.
					self.shape(out, closing, item, props, &[PATH, d, even_odd as u8 as f32], false, true);
				}
			}
			"note" if is_comment(props) => {
				// a pin: round, blue (grey once resolved), a speech mark in it
				let resolved = props.get("metadata").and_then(|m| m.get("resolved")).and_then(Value::as_bool) == Some(true);
				let d = w.min(h);
				let (fill, edge, shade) = (self.strings.id(if resolved { "#8e8e93" } else { "#0a84ff" }), self.strings.id("#ffffff"), self.strings.id("#00000040"));
				out.extend([ELLIPSE, d as f32, d as f32, SHADOW, 0.0, 2.0, 6.0, 0.0, shade, FILL, 0.0, fill, STROKE, 2.0, 1.0, 0.0, 0.0, 0.0, 0.0, edge]);
				let name = self.strings.id("lucide/message-circle");
				out.extend([ICON, name, d as f32, d as f32, 400.0, 0.0, edge]);
				reach = reach.max(8.0);
			}
			"note" | "prompt" | "context" => {
				let markdown = props.get("metadata").and_then(|m| m.get("type")).and_then(Value::as_str) == Some("decks.markdown");
				let paper = fills_of(props.get("fill")).into_iter().find_map(|f| paint_of(self.vars, f, &theme, w, h)).unwrap_or_else(|| {
					Paint::Solid(
						match (markdown, kind) {
							(true, _) => {
								if self.dark {
									"#242424"
								} else {
									"#ffffff"
								}
							}
							(_, "prompt") => "#ddd6fe",
							(_, "context") => "#bfdbfe",
							_ => "#fde68a",
						}
						.to_owned(),
					)
				});
				let shade = self.strings.id(if self.dark { "#00000066" } else { "#0000001f" });
				let edge = self.strings.id(if self.dark { "#ffffff1f" } else { "#00000014" });
				out.extend([RECT, w as f32, h as f32, 4.0, 4.0, 4.0, 4.0, SHADOW, 0.0, 4.0, 12.0, 0.0, shade, FILL]);
				self.paint(out, &paper);
				out.extend([STROKE, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0, edge]);
				reach = reach.max(16.0);
				if self.mute != Some(i) {
					let ink = if markdown { default_ink(self.dark) } else { "#1f2328" };
					self.words(out, item, props, NOTE_PAD, Paint::Solid(ink.to_owned()));
				}
			}
			"text" => {
				if self.mute != Some(i) {
					let ink = fills_of(props.get("fill")).into_iter().find_map(|f| paint_of(self.vars, f, &theme, w, h)).filter(|p| !matches!(p, Paint::Image { .. })).unwrap_or_else(|| Paint::Solid(default_ink(self.dark).to_owned()));
					self.words(out, item, props, 0.0, ink);
				}
			}
			"icon" | "icon_font" => {
				if let Some((library, name)) = icon_of(self.vars, props, &theme) {
					let ink = fills_of(props.get("fill")).into_iter().find_map(|f| paint_of(self.vars, f, &theme, w, h)).filter(|p| matches!(p, Paint::Solid(_))).unwrap_or_else(|| Paint::Solid(default_ink(self.dark).to_owned()));
					let name = self.strings.id(&format!("{library}/{name}"));
					out.extend([ICON, name, w as f32, h as f32, self.vars.num(props.get("weight"), &theme, 400.0) as f32]);
					self.paint(out, &ink);
				}
			}
			"group" => {}
			"connection" => {
				if let Some([a, b]) = root.ends.get(&i).copied() {
					// its world is a plain move to its first corner on the stage
					let (ox, oy) = (item.world.0[4], item.world.0[5]);
					let (a, b) = (((a.0).0 - ox, (a.0).1 - oy, a.1), ((b.0).0 - ox, (b.0).1 - oy, b.1));
					let reach_out = ((b.0 - a.0).hypot(b.1 - a.1) * 0.4).clamp(24.0, 160.0);
					let (c1, c2) = ((a.0 + a.2 .0 * reach_out, a.1 + a.2 .1 * reach_out), (b.0 + b.2 .0 * reach_out, b.1 + b.2 .1 * reach_out));
					let d = format!("M{} {}C{} {} {} {} {} {}", a.0, a.1, c1.0, c1.1, c2.0, c2.1, b.0, b.1);
					let stroke = stroke_of(self.vars, props, &theme, w, h);
					let width = stroke.as_ref().map_or(2.0, |s| s.widths[0]).max(0.5);
					let paint = stroke.map(|s| s.paint).unwrap_or_else(|| Paint::Solid(if self.dark { "#9a9aa0".into() } else { "#8e8e93".into() }));
					let id = self.strings.id(&d);
					out.extend([PATH, id, 0.0, STROKE, width as f32, 0.0, 1.0, 1.0, 0.0]);
					self.paint(out, &paint);
					// the head points the way the line arrives
					let (tx, ty) = (b.0 - c2.0, b.1 - c2.1);
					let len = tx.hypot(ty).max(1e-6);
					let (ux, uy) = (tx / len, ty / len);
					let size = 6.0 + width * 2.0;
					let (bx, by) = (b.0 - ux * size, b.1 - uy * size);
					let head = format!("M{} {}L{} {}L{} {}Z", b.0, b.1, bx - uy * size * 0.55, by + ux * size * 0.55, bx + uy * size * 0.55, by - ux * size * 0.55);
					let id = self.strings.id(&head);
					out.extend([PATH, id, 0.0, FILL]);
					self.paint(out, &paint);
					reach = reach.max(size + width);
				}
			}
			other => {
				let (label, which) = if other == "browser" {
					(props.get("name").or(props.get("url")).and_then(Value::as_str).unwrap_or("Web page").to_owned(), 0.0)
				} else if other == MISSING {
					(format!("Missing: {}", props.get("why").and_then(Value::as_str).unwrap_or(&item.key)), 2.0)
				} else {
					(other.to_owned(), 1.0)
				};
				let label = self.strings.id(&label);
				out.extend([PLACEHOLDER, w as f32, h as f32, label, which]);
			}
		}
		reach
	}

	/// One item and everything under it. Answers the box round all of it on the stage.
	fn item(&mut self, out: &mut Vec<f32>, root: &Root, i: u32) -> Option<Rect> {
		let item = &root.items[i as usize];
		if !item.visible || self.skip.contains(&i) || (!self.comments && is_comment(item.props(self.doc))) {
			return None;
		}
		let props = item.props(self.doc);
		let theme = item.theme.clone();
		let head = out.len();
		out.extend([ITEM, 0.0, 0.0, 0.0, 0.0, 0.0]);
		let opacity = self.vars.num(props.get("opacity"), &theme, 1.0).clamp(0.0, 1.0);
		let blur = effects_of(self.vars, props, &theme).1;
		let kids = !item.children.is_empty();
		let layer = blur > 0.0 || (opacity < 1.0 && kids);
		if layer {
			out.extend([LAYER_BEGIN, opacity as f32, blur as f32]);
		}
		self.matrix(out, item);
		if !layer && opacity < 1.0 {
			out.extend([OPACITY, opacity as f32]);
		}
		let mut closing = Vec::new();
		let reach = self.own(out, &mut closing, root, i) + blur * 2.0;
		let mut bounds = item.bounds.inflate(reach);
		if kids {
			let clip = item.kind(self.doc) == "frame" && self.vars.bool(props.get("clip"), &theme, false);
			if clip {
				out.push(CLIP_BEGIN);
			}
			for &child in &item.children {
				if let Some(b) = self.item(out, root, child) {
					if !clip {
						bounds = bounds.union(&b);
					}
				}
			}
			if clip {
				out.push(CLIP_END);
			}
		}
		out.append(&mut closing);
		if layer {
			out.push(LAYER_END);
		}
		let skip = out.len() - head - 6;
		out[head + 1] = (bounds.x + self.offset.0) as f32;
		out[head + 2] = (bounds.y + self.offset.1) as f32;
		out[head + 3] = (bounds.right() + self.offset.0) as f32;
		out[head + 4] = (bounds.bottom() + self.offset.1) as f32;
		out[head + 5] = skip as f32;
		Some(bounds)
	}

	/// The list for a whole tree.
	pub fn root(&mut self, root: &Root) -> Vec<f32> {
		let mut out = Vec::with_capacity(root.items.len() * 24);
		if !root.items.is_empty() {
			self.item(&mut out, root, 0);
		}
		out
	}

	/// The list for one item of a tree and what is under it, clear of its parents' clips.
	pub fn subtree(&mut self, root: &Root, i: u32) -> Vec<f32> {
		let mut out = Vec::new();
		self.item(&mut out, root, i);
		out
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::scene::Scene;
	use crate::text::Estimate;
	use serde_json::json;

	fn list(file: Value) -> (Vec<f32>, Strings) {
		let mut doc = Document::from_json(file).unwrap();
		let mut scene = Scene::default();
		scene.update(&mut doc, &Estimate);
		let mut strings = Strings::default();
		let mut out = Vec::new();
		for h in &doc.top {
			let mut p = Painter { doc: &doc, vars: &scene.vars, dark: false, strings: &mut strings, skip: &[], mute: None, offset: (0.0, 0.0), comments: true };
			out.extend(p.root(&scene.roots[h]));
		}
		(out, strings)
	}

	#[test]
	fn a_filled_box_is_a_shape_and_a_fill() {
		let (out, strings) = list(json!({"children":[{"type":"rectangle","id":"r","x":10,"y":20,"width":30,"height":40,"cornerRadius":4,"fill":"#ff0000","stroke":"#000","strokeWidth":2}]}));
		// the stroke lies on the edge: one pixel out on every side
		assert_eq!(&out[..6], &[ITEM, 9.0, 19.0, 41.0, 61.0, (out.len() - 6) as f32]);
		assert_eq!(&out[6..13], &[MATRIX, 1.0, 0.0, 0.0, 1.0, 10.0, 20.0]);
		assert_eq!(&out[13..20], &[RECT, 30.0, 40.0, 4.0, 4.0, 4.0, 4.0]);
		assert_eq!(&out[20..23], &[FILL, 0.0, strings.id_of("#ff0000")]);
		assert_eq!(&out[23..31], &[STROKE, 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, strings.id_of("#000000")]);
	}

	#[test]
	fn a_frame_s_outline_comes_after_its_children() {
		let (out, _) = list(json!({"children":[{"type":"frame","id":"f","width":50,"height":50,"clip":true,"stroke":"#000","children":[{"type":"rectangle","id":"r","width":500,"height":10,"fill":"#f00"}]}]}));
		let at = |op: f32| out.iter().position(|v| *v == op).unwrap();
		assert!(at(CLIP_BEGIN) < at(FILL) && at(FILL) < at(CLIP_END) && at(CLIP_END) < at(STROKE));
		// a clipping frame's box is its own: the child that pokes out does not widen it
		assert_eq!(&out[1..5], &[-0.5, -0.5, 50.5, 50.5]);
	}

	#[test]
	fn gradients_and_pictures() {
		let vars = Vars::default();
		let theme = Theme::default();
		let linear = paint_of(&vars, &json!({"type":"gradient","colors":[{"color":"#000","position":0},{"color":"#fff","position":1}]}), &theme, 100.0, 200.0).unwrap();
		// 0° points up: from the bottom middle to the top middle
		assert_eq!(linear, Paint::Linear { from: (50.0, 200.0), to: (50.0, 0.0), stops: vec![(0.0, "#000000".into()), (1.0, "#ffffff".into())] });
		assert!(matches!(paint_of(&vars, &json!({"type":"gradient","gradientType":"radial","colors":[{"color":"#000","position":0}]}), &theme, 100.0, 200.0), Some(Paint::Radial { radius: (50.0, 100.0), .. })));
		assert_eq!(paint_of(&vars, &json!({"type":"image","url":"a.png","mode":"fit"}), &theme, 1.0, 1.0), Some(Paint::Image { url: "a.png".into(), mode: 2, opacity: 1.0 }));
		assert_eq!(paint_of(&vars, &json!({"type":"color","color":"#f00","enabled":false}), &theme, 1.0, 1.0), None);
		assert_eq!(paint_of(&vars, &json!("#ff000080"), &theme, 1.0, 1.0), Some(Paint::Solid("#ff000080".into())));
	}

	#[test]
	fn strokes_in_both_spellings() {
		let vars = Vars::default();
		let theme = Theme::default();
		let new: Props = serde_json::from_value(json!({"stroke":"#000","strokeWidth":{"bottom":2},"strokeAlignment":"inner","strokeDash":"dashed"})).unwrap();
		let s = stroke_of(&vars, &new, &theme, 10.0, 10.0).unwrap();
		assert_eq!((s.widths, s.align, s.dash, s.even()), ([0.0, 0.0, 2.0, 0.0], 1, 1, false));
		let old: Props = serde_json::from_value(json!({"stroke":{"fill":"#000","thickness":3,"align":"outside","cap":"round"}})).unwrap();
		let s = stroke_of(&vars, &old, &theme, 10.0, 10.0).unwrap();
		assert_eq!((s.widths[0], s.align, s.cap, s.reach()), (3.0, 2, 1, 3.0));
		let none: Props = serde_json::from_value(json!({"stroke":"#000","strokeWidth":0})).unwrap();
		assert!(stroke_of(&vars, &none, &theme, 10.0, 10.0).is_none());
	}

	#[test]
	fn words_are_lines_with_their_places() {
		let (out, strings) = list(json!({"children":[{"type":"text","id":"t","content":"aaaa bbbb cccc","fontSize":10,"textGrowth":"fixed-width","width":60,"textAlign":"right","underline":true}]}));
		let at = out.iter().position(|v| *v == TEXT).unwrap();
		assert_eq!(strings.get(out[at + 1]), "400 10px \"Inter\", Inter, system-ui, sans-serif");
		assert_eq!(&out[at + 2..at + 7], &[10.0, 0.0, 1.0, 12.0, 2.0]);
		// the paint, then two lines pushed to the right edge
		assert_eq!(strings.get(out[at + 8]), "#1f2328");
		assert_eq!(&out[at + 9..at + 12], &[10.5, 0.0, 49.5]);
		assert_eq!(strings.get(out[at + 12]), "aaaa bbbb");
		assert_eq!(&out[at + 13..at + 16], &[38.0, 12.0, 22.0]);
	}

	#[test]
	fn a_faded_frame_is_a_layer_and_hidden_items_are_left_out() {
		let (out, _) = list(json!({"children":[{"type":"frame","id":"f","opacity":0.5,"children":[{"type":"rectangle","id":"r","fill":"#f00"},{"type":"rectangle","id":"h","enabled":false,"fill":"#0f0"}]}]}));
		assert_eq!(out.iter().filter(|v| **v == FILL).count(), 1, "the hidden box draws nothing");
		assert_eq!(&out[6..9], &[LAYER_BEGIN, 0.5, 0.0]);
		assert_eq!(out.last(), Some(&LAYER_END));
	}

	#[test]
	fn a_mesh_gradient_is_its_colours_at_their_points() {
		let (out, strings) = list(json!({"children":[{"type":"rectangle","id":"r","width":100,"height":50,"fill":{"type":"mesh_gradient","columns":2,"rows":2,"colors":["#ff0000","#00ff00","#0000ff","#ffffff"],"points":[[0,0],{"position":[1,0]},[0,1],[0.5,1]]}}]}));
		let at = out.iter().position(|v| *v == FILL).unwrap();
		assert_eq!(&out[at + 1..at + 5], &[5.0, 100.0, 50.0, 4.0]);
		assert_eq!(&out[at + 5..at + 7], &[0.0, 0.0]);
		assert_eq!(out[at + 7], strings.id_of("#ff0000"));
		assert_eq!(&out[at + 8..at + 10], &[100.0, 0.0], "a point given with its handles");
		assert_eq!(&out[at + 14..at + 16], &[50.0, 50.0], "points are shares of the box");
	}

	#[test]
	fn a_background_blur_blurs_what_is_under_the_shape_before_it_is_filled() {
		let (out, _) = list(json!({"children":[{"type":"rectangle","id":"r","width":40,"height":40,"fill":"#ffffff80","effect":[{"type":"background_blur","radius":12},{"type":"background_blur","radius":4,"enabled":false}]}]}));
		let back = out.iter().position(|v| *v == BACKDROP).unwrap();
		assert_eq!(out[back + 1], 12.0);
		assert!(back < out.iter().position(|v| *v == FILL).unwrap(), "blurred, then filled over");
	}

	#[test]
	fn a_connection_runs_from_side_to_side_and_follows_its_ends() {
		let file = json!({"children":[
			{"type":"rectangle","id":"a","x":0,"y":0,"width":100,"height":50,"fill":"#eee"},
			{"type":"rectangle","id":"b","x":300,"y":0,"width":100,"height":50,"fill":"#eee"},
			{"type":"connection","id":"c","x":0,"y":0,"source":{"path":"a","anchor":"center"},"target":{"path":"b","anchor":"left"}}
		]});
		let mut doc = Document::from_json(file).unwrap();
		let mut scene = Scene::default();
		scene.update(&mut doc, &Estimate);
		let c = doc.top[2];
		let ends = scene.roots[&c].ends[&0];
		assert_eq!(ends[0], ((100.0, 25.0), (1.0, 0.0)), "the centre takes the side facing the other end");
		assert_eq!(ends[1], ((300.0, 25.0), (-1.0, 0.0)));
		let (out, strings) = list(doc.to_json());
		let path = out.iter().enumerate().find(|(i, v)| **v == PATH && strings.get(out[i + 1]).starts_with("M0 0C") && strings.get(out[i + 1]).ends_with(" 200 0")).map(|(i, _)| i);
		assert!(path.is_some(), "a curve from one side to the other, in its own space at the first end");
		assert_eq!(out.iter().filter(|v| **v == STROKE).count(), 1);
	}

	impl Strings {
		fn id_of(&self, s: &str) -> f32 {
			self.map[s] as f32
		}
	}
}
