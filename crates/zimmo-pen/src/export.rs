//! A picture of the canvas as SVG, made by playing back the display list: the same list the page
//! draws from, so the export and the screen cannot drift apart. (A PNG is the page drawing that
//! list onto a canvas of its own: the browser's fonts and pictures are the page's.)
//!
//! What SVG has no word for is left out and said here: inner shadows, and an angular gradient,
//! which takes its first colour.

use std::collections::HashMap;
use std::fmt::Write;

use crate::display::*;
use crate::geom::{Rect, rrect_path};

fn esc(s: &str) -> String {
	s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn n(v: f64) -> String {
	let r = (v * 1000.0).round() / 1000.0;
	if r.fract() == 0.0 { format!("{}", r as i64) } else { format!("{r}") }
}

#[derive(Clone)]
enum Shape {
	None,
	Rect(f64, f64, [f64; 4]),
	Ellipse(f64, f64),
	Path(String, bool),
}

/// Where a picture or an icon the list names is to be found.
#[derive(Default)]
pub struct Assets {
	/// An icon's inner SVG markup in a 24 by 24 box, by "library/name".
	pub icons: HashMap<String, String>,
	/// A picture's address as the SVG should name it (a data address, to stand alone), by its url in the file.
	pub images: HashMap<String, String>,
}

struct Writer<'a> {
	list: &'a [f32],
	strings: &'a Strings,
	assets: &'a Assets,
	defs: String,
	body: String,
	ids: u32,
	matrix: String,
	alpha: f64,
	shape: Shape,
}

impl Writer<'_> {
	fn id(&mut self, prefix: &str) -> String {
		self.ids += 1;
		format!("{prefix}{}", self.ids)
	}

	fn at(&self, i: usize) -> f64 {
		self.list.get(i).copied().unwrap_or(0.0) as f64
	}

	fn text(&self, i: usize) -> &str {
		self.strings.get(self.list.get(i).copied().unwrap_or(0.0))
	}

	/// The current shape as an element, grown by `grow` on every side, with attributes.
	fn element(&self, grow: f64, attrs: &str, transform: &str) -> String {
		match &self.shape {
			Shape::None => String::new(),
			Shape::Rect(w, h, r) => {
				let (w, h) = ((w + grow * 2.0).max(0.0), (h + grow * 2.0).max(0.0));
				let r = r.map(|v| (v + grow).max(0.0));
				if r.iter().all(|v| (*v - r[0]).abs() < 1e-6) {
					format!("<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\"{} transform=\"{transform}\"{attrs}/>", n(-grow), n(-grow), n(w), n(h), if r[0] > 0.0 { format!(" rx=\"{}\"", n(r[0].min(w / 2.0).min(h / 2.0))) } else { String::new() })
				} else {
					format!("<path d=\"{}\" transform=\"{transform} translate({} {})\"{attrs}/>", rrect_path(w, h, r), n(-grow), n(-grow))
				}
			}
			Shape::Ellipse(w, h) => format!("<ellipse cx=\"{}\" cy=\"{}\" rx=\"{}\" ry=\"{}\" transform=\"{transform}\"{attrs}/>", n(w / 2.0), n(h / 2.0), n((w / 2.0 + grow).max(0.0)), n((h / 2.0 + grow).max(0.0))),
			Shape::Path(d, even_odd) => format!("<path d=\"{}\"{} transform=\"{transform}\"{attrs}/>", esc(d), if *even_odd { " fill-rule=\"evenodd\"" } else { "" }),
		}
	}

	fn stops(&self, at: usize, count: usize) -> String {
		let mut out = String::new();
		for k in 0..count {
			let _ = write!(out, "<stop offset=\"{}\" stop-color=\"{}\"/>", n(self.at(at + k * 2)), esc(self.text(at + k * 2 + 1)));
		}
		out
	}

	/// Reads a paint at `i`: what to write as a fill (or stroke) value, and how many numbers it took.
	/// A picture answers its url instead, for the caller to draw as an image.
	fn paint(&mut self, i: usize) -> (String, usize, Option<(String, u8, f64)>) {
		match self.at(i) as u8 {
			0 => (esc(self.text(i + 1)), 2, None),
			1 => {
				let count = self.at(i + 5) as usize;
				let id = self.id("g");
				let stops = self.stops(i + 6, count);
				let _ = write!(self.defs, "<linearGradient id=\"{id}\" gradientUnits=\"userSpaceOnUse\" x1=\"{}\" y1=\"{}\" x2=\"{}\" y2=\"{}\">{stops}</linearGradient>", n(self.at(i + 1)), n(self.at(i + 2)), n(self.at(i + 3)), n(self.at(i + 4)));
				(format!("url(#{id})"), 6 + count * 2, None)
			}
			2 => {
				let count = self.at(i + 5) as usize;
				let id = self.id("g");
				let stops = self.stops(i + 6, count);
				let (cx, cy, rx, ry) = (self.at(i + 1), self.at(i + 2), self.at(i + 3), self.at(i + 4));
				let _ = write!(self.defs, "<radialGradient id=\"{id}\" gradientUnits=\"userSpaceOnUse\" cx=\"{}\" cy=\"{}\" r=\"{}\" gradientTransform=\"translate({} {}) scale(1 {}) translate({} {})\">{stops}</radialGradient>", n(cx), n(cy), n(rx), n(cx), n(cy), n(ry / rx.max(1e-6)), n(-cx), n(-cy));
				(format!("url(#{id})"), 6 + count * 2, None)
			}
			3 => {
				let count = self.at(i + 4) as usize;
				let first = if count > 0 { esc(self.text(i + 6)) } else { "none".into() };
				(first, 5 + count * 2, None)
			}
			5 => {
				// SVG has no mesh: the first colour stands for it
				let count = self.at(i + 3) as usize;
				let first = if count > 0 { esc(self.text(i + 6)) } else { "none".into() };
				(first, 4 + count * 3, None)
			}
			_ => ("none".into(), 4, Some((self.text(i + 1).to_owned(), self.at(i + 2) as u8, self.at(i + 3)))),
		}
	}

	fn size(&self) -> (f64, f64) {
		match &self.shape {
			Shape::Rect(w, h, _) | Shape::Ellipse(w, h) => (*w, *h),
			_ => (0.0, 0.0),
		}
	}

	fn alpha_attr(&self) -> String {
		if self.alpha < 1.0 { format!(" opacity=\"{}\"", n(self.alpha)) } else { String::new() }
	}

	fn clip_def(&mut self) -> String {
		let id = self.id("c");
		let shape = self.element(0.0, "", &self.matrix.clone());
		let _ = write!(self.defs, "<clipPath id=\"{id}\">{shape}</clipPath>");
		id
	}

	fn run(&mut self) {
		let mut i = 0;
		while i < self.list.len() {
			let op = self.list[i];
			if op == ITEM {
				i += 6;
			} else if op == MATRIX {
				self.matrix = format!("matrix({} {} {} {} {} {})", n(self.at(i + 1)), n(self.at(i + 2)), n(self.at(i + 3)), n(self.at(i + 4)), n(self.at(i + 5)), n(self.at(i + 6)));
				self.alpha = 1.0;
				i += 7;
			} else if op == OPACITY {
				self.alpha = self.at(i + 1);
				i += 2;
			} else if op == BACKDROP {
				// an SVG cannot blur what lies under it: the backdrop is left sharp
				i += 2;
			} else if op == LAYER_BEGIN {
				let (alpha, blur) = (self.at(i + 1), self.at(i + 2));
				let mut attrs = String::new();
				if alpha < 1.0 {
					let _ = write!(attrs, " opacity=\"{}\"", n(alpha));
				}
				if blur > 0.0 {
					let id = self.id("f");
					let _ = write!(self.defs, "<filter id=\"{id}\" x=\"-50%\" y=\"-50%\" width=\"200%\" height=\"200%\"><feGaussianBlur stdDeviation=\"{}\"/></filter>", n(blur / 2.0));
					let _ = write!(attrs, " filter=\"url(#{id})\"");
				}
				let _ = write!(self.body, "<g{attrs}>");
				i += 3;
			} else if op == LAYER_END || op == CLIP_END {
				self.body.push_str("</g>");
				i += 1;
			} else if op == CLIP_BEGIN {
				let id = self.clip_def();
				let _ = write!(self.body, "<g clip-path=\"url(#{id})\">");
				i += 1;
			} else if op == RECT {
				self.shape = Shape::Rect(self.at(i + 1), self.at(i + 2), [self.at(i + 3), self.at(i + 4), self.at(i + 5), self.at(i + 6)]);
				i += 7;
			} else if op == ELLIPSE {
				self.shape = Shape::Ellipse(self.at(i + 1), self.at(i + 2));
				i += 3;
			} else if op == PATH {
				self.shape = Shape::Path(self.text(i + 1).to_owned(), self.at(i + 2) != 0.0);
				i += 3;
			} else if op == FILL {
				let (value, took, picture) = self.paint(i + 1);
				let matrix = self.matrix.clone();
				match picture {
					Some((url, mode, opacity)) => {
						let clip = self.clip_def();
						let (w, h) = self.size();
						let href = self.assets.images.get(&url).cloned().unwrap_or(url);
						let fit = ["none", "xMidYMid slice", "xMidYMid meet"][(mode as usize).min(2)];
						let _ = write!(self.body, "<g clip-path=\"url(#{clip})\"><image href=\"{}\" width=\"{}\" height=\"{}\" preserveAspectRatio=\"{fit}\" transform=\"{matrix}\" opacity=\"{}\"/></g>", esc(&href), n(w), n(h), n(opacity * self.alpha));
					}
					None => {
						let el = self.element(0.0, &format!(" fill=\"{value}\"{}", self.alpha_attr()), &matrix);
						self.body.push_str(&el);
					}
				}
				i += 1 + took;
			} else if op == STROKE {
				let (width, align, cap, join, dash) = (self.at(i + 1), self.at(i + 2) as u8, self.at(i + 3) as u8, self.at(i + 4) as u8, self.at(i + 5) as u8);
				let (value, took, _) = self.paint(i + 6);
				// a box or an oval is drawn inside or outside its edge by drawing a smaller or a larger one
				let boxed = matches!(self.shape, Shape::Rect(..) | Shape::Ellipse(..));
				let grow = match (boxed, align) {
					(true, 1) => -width / 2.0,
					(true, 2) => width / 2.0,
					_ => 0.0,
				};
				let mut attrs = format!(" fill=\"none\" stroke=\"{value}\" stroke-width=\"{}\"{}", n(width), self.alpha_attr());
				let _ = write!(attrs, " stroke-linecap=\"{}\" stroke-linejoin=\"{}\"", if dash == 2 { "round" } else { ["butt", "round", "square"][(cap as usize).min(2)] }, ["miter", "round", "bevel"][(join as usize).min(2)]);
				let w = width.max(1.0);
				match dash {
					1 => {
						let _ = write!(attrs, " stroke-dasharray=\"{} {}\"", n(w * 4.0), n(w * 3.0));
					}
					2 => {
						let _ = write!(attrs, " stroke-dasharray=\"0.01 {}\"", n(w * 2.5));
					}
					_ => {}
				}
				let el = self.element(grow, &attrs, &self.matrix.clone());
				self.body.push_str(&el);
				i += 6 + took;
			} else if op == SIDES {
				let (t, r, b, l) = (self.at(i + 1), self.at(i + 2), self.at(i + 3), self.at(i + 4));
				let (value, took, _) = self.paint(i + 5);
				let (w, h) = self.size();
				let clip = self.clip_def();
				let _ = write!(self.body, "<g clip-path=\"url(#{clip})\" fill=\"{value}\"{} transform=\"{}\">", self.alpha_attr(), self.matrix);
				for (x, y, bw, bh) in [(0.0, 0.0, w, t), (0.0, h - b, w, b), (0.0, 0.0, l, h), (w - r, 0.0, r, h)] {
					if bw > 0.0 && bh > 0.0 {
						let _ = write!(self.body, "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\"/>", n(x), n(y), n(bw), n(bh));
					}
				}
				self.body.push_str("</g>");
				i += 5 + took;
			} else if op == SHADOW {
				let (dx, dy, blur, spread) = (self.at(i + 1), self.at(i + 2), self.at(i + 3), self.at(i + 4));
				let color = esc(self.text(i + 5));
				let mut attrs = format!(" fill=\"{color}\"{}", self.alpha_attr());
				if blur > 0.0 {
					let id = self.id("f");
					let _ = write!(self.defs, "<filter id=\"{id}\" x=\"-100%\" y=\"-100%\" width=\"300%\" height=\"300%\"><feGaussianBlur stdDeviation=\"{}\"/></filter>", n(blur / 2.0));
					let _ = write!(attrs, " filter=\"url(#{id})\"");
				}
				let el = self.element(spread, &attrs, &format!("translate({} {}) {}", n(dx), n(dy), self.matrix));
				self.body.push_str(&el);
				i += 6;
			} else if op == INNER {
				i += 6;
			} else if op == TEXT {
				let (size, spacing, flags, line_height, count) = (self.at(i + 2), self.at(i + 3), self.at(i + 4) as u8, self.at(i + 5), self.at(i + 6) as usize);
				let font = esc(self.text(i + 1));
				let (value, took, _) = self.paint(i + 7);
				let lines = i + 7 + took;
				let deco = match flags & 3 {
					1 => " text-decoration=\"underline\"",
					2 => " text-decoration=\"line-through\"",
					3 => " text-decoration=\"underline line-through\"",
					_ => "",
				};
				let _ = write!(self.body, "<text transform=\"{}\" fill=\"{value}\"{} style=\"font: {font}; white-space: pre\"{}{deco}>", self.matrix, self.alpha_attr(), if spacing != 0.0 { format!(" letter-spacing=\"{}\"", n(spacing)) } else { String::new() });
				// the baseline within a line's box, for a font whose letters stand 0.97 em above it and hang 0.24 below
				let base = (line_height - size * 1.21) / 2.0 + size * 0.97;
				for k in 0..count {
					let at = lines + k * 4;
					let _ = write!(self.body, "<tspan x=\"{}\" y=\"{}\">{}</tspan>", n(self.at(at)), n(self.at(at + 1) + base), esc(self.text(at + 3)));
				}
				self.body.push_str("</text>");
				i = lines + count * 4;
			} else if op == ICON {
				let (w, h) = (self.at(i + 2), self.at(i + 3));
				let name = self.text(i + 1).to_owned();
				let (value, took, _) = self.paint(i + 5);
				let scale = w.min(h) / 24.0;
				if let Some(markup) = self.assets.icons.get(&name) {
					let _ = write!(self.body, "<g transform=\"{} translate({} {}) scale({})\" fill=\"none\" stroke=\"{value}\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"{}>{markup}</g>", self.matrix, n((w - 24.0 * scale) / 2.0), n((h - 24.0 * scale) / 2.0), n(scale), self.alpha_attr());
				}
				i += 5 + took;
			} else if op == PLACEHOLDER {
				let (w, h) = (self.at(i + 1), self.at(i + 2));
				let label = esc(self.text(i + 3));
				let _ = write!(self.body, "<g transform=\"{}\"><rect width=\"{}\" height=\"{}\" rx=\"12\" fill=\"#8881\" stroke=\"#8e8e93\" stroke-dasharray=\"6 4\"/><text x=\"{}\" y=\"{}\" text-anchor=\"middle\" fill=\"#8e8e93\" style=\"font: 400 13px Inter, system-ui, sans-serif\">{label}</text></g>", self.matrix, n(w), n(h), n(w / 2.0), n(h / 2.0 + 4.0));
				i += 5;
			} else {
				break; // not a list this engine wrote
			}
		}
	}
}

/// The display list as an SVG document showing `area` of the stage.
pub fn svg(list: &[f32], strings: &Strings, area: Rect, assets: &Assets, background: Option<&str>) -> String {
	let mut w = Writer { list, strings, assets, defs: String::new(), body: String::new(), ids: 0, matrix: "matrix(1 0 0 1 0 0)".into(), alpha: 1.0, shape: Shape::None };
	w.run();
	let mut out = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"{} {} {} {}\">", n(area.w.max(1.0)), n(area.h.max(1.0)), n(area.x), n(area.y), n(area.w.max(1.0)), n(area.h.max(1.0)));
	if !w.defs.is_empty() {
		let _ = write!(out, "<defs>{}</defs>", w.defs);
	}
	if let Some(color) = background {
		let _ = write!(out, "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"{}\"/>", n(area.x), n(area.y), n(area.w), n(area.h), esc(color));
	}
	out.push_str(&w.body);
	out.push_str("</svg>");
	out
}

/// The icons and pictures a display list names: ("library/name" list, url list).
pub fn needs(list: &[f32], strings: &Strings) -> (Vec<String>, Vec<String>) {
	// the list is walked as it is played, reading only what names an icon or a picture
	let (mut icons, mut images) = (Vec::new(), Vec::new());
	let at = |i: usize| list.get(i).copied().unwrap_or(0.0);
	let paint = |i: usize, images: &mut Vec<String>| match at(i) as u8 {
		0 => 2,
		1 | 2 => 6 + at(i + 5) as usize * 2,
		3 => 5 + at(i + 4) as usize * 2,
		5 => 4 + at(i + 3) as usize * 3,
		_ => {
			let url = strings.get(at(i + 1)).to_owned();
			if !images.contains(&url) {
				images.push(url);
			}
			4
		}
	};
	let mut i = 0;
	while i < list.len() {
		let op = list[i];
		i += if op == ITEM || op == SHADOW || op == INNER {
			6
		} else if op == MATRIX || op == RECT {
			7
		} else if op == OPACITY || op == BACKDROP {
			2
		} else if op == LAYER_BEGIN || op == ELLIPSE || op == PATH {
			3
		} else if op == LAYER_END || op == CLIP_BEGIN || op == CLIP_END {
			1
		} else if op == FILL {
			1 + paint(i + 1, &mut images)
		} else if op == STROKE {
			6 + paint(i + 6, &mut images)
		} else if op == SIDES {
			5 + paint(i + 5, &mut images)
		} else if op == TEXT {
			let took = paint(i + 7, &mut images);
			7 + took + at(i + 6) as usize * 4
		} else if op == ICON {
			let name = strings.get(at(i + 1)).to_owned();
			if !icons.contains(&name) {
				icons.push(name);
			}
			5 + paint(i + 5, &mut images)
		} else if op == PLACEHOLDER {
			5
		} else {
			break;
		};
	}
	(icons, images)
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::engine::Engine;
	use serde_json::json;

	#[test]
	fn a_frame_with_words_a_gradient_and_an_icon() {
		let mut e = Engine::new();
		e.load(json!({"children":[{"type":"frame","id":"card","x":10,"y":20,"width":200,"height":100,"layout":"none","cornerRadius":12,"clip":true,
			"fill":{"type":"gradient","colors":[{"color":"#fff","position":0},{"color":"#ddd","position":1}]},"stroke":"#000","strokeAlignment":"inner","effect":{"type":"shadow","offset":{"x":0,"y":4},"blur":8,"color":"#0003"},
			"children":[
				{"type":"text","id":"t","x":16,"y":16,"content":"Hello <you> & me","fontSize":20,"fill":"#111"},
				{"type":"icon","id":"i","x":160,"y":60,"library":"lucide","icon":"rocket"},
				{"type":"ellipse","id":"e","x":100,"y":50,"width":40,"height":40,"fill":"#f00","opacity":0.5}
			]}]}))
			.unwrap();
		let (list, area) = e.display_of(&["card".into()]);
		assert_eq!(area, Rect::new(10.0, 20.0, 200.0, 100.0));
		let (icons, images) = needs(&list, &e.strings);
		assert_eq!(icons, vec!["lucide/rocket"]);
		assert!(images.is_empty());
		let mut assets = Assets::default();
		assets.icons.insert("lucide/rocket".into(), "<path d=\"M1 1\"/>".into());
		let out = svg(&list, &e.strings, area, &assets, Some("#fff"));
		assert!(out.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"200\" height=\"100\" viewBox=\"10 20 200 100\">"));
		assert!(out.contains("<linearGradient"), "{out}");
		assert!(out.contains("rx=\"12\""));
		assert!(out.contains("Hello &lt;you&gt; &amp; me"));
		assert!(out.contains("<path d=\"M1 1\"/>"));
		assert!(out.contains("<ellipse") && out.contains("opacity=\"0.5\""));
		assert!(out.contains("clip-path"));
		// the outline, drawn inside the edge, after the children
		assert!(out.rfind("stroke=\"#000000\"").unwrap() > out.find("<ellipse").unwrap());
		assert_eq!(out.matches("<g").count(), out.matches("</g>").count());
	}
}
