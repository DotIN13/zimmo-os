//! Words into lines. The engine does not shape text itself: whoever draws it (the browser's
//! canvas, in the app) says how wide a run of words is, through [`Measure`], and the lines are
//! broken here so that layout, drawing, hit testing and export all agree on them.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Clone, Debug, PartialEq)]
pub struct TextStyle {
	pub family: String,
	pub size: f64,
	pub weight: f64,
	pub italic: bool,
	pub letter_spacing: f64,
	/// A multiple of the size; `None` is the font's own, taken as 1.2.
	pub line_height: Option<f64>,
}

impl TextStyle {
	/// The style as a CSS `font` value, which is also what the measurer is asked with.
	pub fn font(&self) -> String {
		let size = (self.size * 100.0).round() / 100.0;
		format!("{}{} {}px \"{}\", Inter, system-ui, sans-serif", if self.italic { "italic " } else { "" }, self.weight.round() as i64, size, self.family.replace('"', ""))
	}

	pub fn line(&self) -> f64 {
		self.size * self.line_height.unwrap_or(1.2)
	}
}

/// How wide one line of words is, in a font, with extra space between letters.
pub trait Measure {
	fn width(&self, text: &str, font: &str, letter_spacing: f64) -> f64;
}

/// A rough measure for where there is no font: 0.55 em a character, 1 em for wide scripts.
pub struct Estimate;

fn wide(c: char) -> bool {
	matches!(c as u32, 0x1100..=0x115F | 0x2E80..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFF60 | 0xFFE0..=0xFFE6 | 0x1F300..=0x1FAFF)
}

impl Measure for Estimate {
	fn width(&self, text: &str, font: &str, letter_spacing: f64) -> f64 {
		// the size is the number before "px"
		let em = font.split("px").next().and_then(|s| s.rsplit(' ').next()).and_then(|s| s.parse::<f64>().ok()).unwrap_or(14.0);
		text.chars().map(|c| (if wide(c) { em } else { em * 0.55 }) + letter_spacing).sum()
	}
}

/// A measurer that asks once for each run of words in each font.
pub struct Cached<'a> {
	pub inner: &'a dyn Measure,
	pub cache: &'a RefCell<HashMap<String, HashMap<String, f64>>>,
}

impl Measure for Cached<'_> {
	fn width(&self, text: &str, font: &str, letter_spacing: f64) -> f64 {
		if text.is_empty() {
			return 0.0;
		}
		let key = if letter_spacing == 0.0 { None } else { Some(format!("{font}|{letter_spacing}")) };
		let key = key.as_deref().unwrap_or(font);
		if let Some(w) = self.cache.borrow().get(key).and_then(|m| m.get(text)) {
			return *w;
		}
		let w = self.inner.width(text, font, letter_spacing);
		let mut cache = self.cache.borrow_mut();
		// a long session of typing would keep every word ever measured
		if cache.values().map(HashMap::len).sum::<usize>() > 60_000 {
			cache.clear();
		}
		cache.entry(key.to_owned()).or_default().insert(text.to_owned(), w);
		w
	}
}

#[derive(Clone, Debug, PartialEq)]
pub struct Line {
	pub text: String,
	pub width: f64,
}

/// Words laid out: its lines, the widest of them, and the height they take.
#[derive(Clone, Debug, PartialEq)]
pub struct Laid {
	pub lines: Vec<Line>,
	pub width: f64,
	pub height: f64,
	pub line_height: f64,
}

/// Breaks words into lines: one line a paragraph when `max_width` is `None`, wrapped at it
/// otherwise. A word longer than a line is broken where it has to be.
pub fn lay(text: &str, style: &TextStyle, max_width: Option<f64>, measure: &dyn Measure) -> Rc<Laid> {
	let font = style.font();
	let width = |s: &str| measure.width(s, &font, style.letter_spacing);
	let mut lines: Vec<Line> = Vec::new();
	for paragraph in text.split('\n') {
		let paragraph = paragraph.strip_suffix('\r').unwrap_or(paragraph);
		let Some(max) = max_width else {
			lines.push(Line { text: paragraph.to_owned(), width: width(paragraph) });
			continue;
		};
		// the paragraph as pieces that stay whole: words, runs of spaces, single wide characters
		let mut pieces: Vec<&str> = Vec::new();
		let mut start = 0;
		let mut prev: Option<(bool, bool)> = None;
		for (i, c) in paragraph.char_indices() {
			let class = (c.is_whitespace(), wide(c));
			if let Some(p) = prev {
				if p.0 != class.0 || p.1 || class.1 {
					pieces.push(&paragraph[start..i]);
					start = i;
				}
			}
			prev = Some(class);
		}
		if start < paragraph.len() {
			pieces.push(&paragraph[start..]);
		}
		let mut line = String::new();
		let mut line_w = 0.0;
		let push = |line: &mut String, line_w: &mut f64, lines: &mut Vec<Line>| {
			let kept = line.trim_end();
			let w = if kept.len() == line.len() { *line_w } else { width(kept) };
			lines.push(Line { text: kept.to_owned(), width: w });
			line.clear();
			*line_w = 0.0;
		};
		for piece in pieces {
			let space = piece.chars().all(char::is_whitespace);
			let w = width(piece);
			// a space at a line's end hangs over the edge, and is dropped when the line closes
			if line_w + w <= max + 0.01 || space {
				line.push_str(piece);
				line_w += w;
				continue;
			}
			if !line.is_empty() {
				push(&mut line, &mut line_w, &mut lines);
			}
			if w <= max + 0.01 {
				line.push_str(piece);
				line_w = w;
				continue;
			}
			// a word wider than the line: letter by letter
			for c in piece.chars() {
				let mut buf = [0u8; 4];
				let cw = width(c.encode_utf8(&mut buf));
				if !line.is_empty() && line_w + cw > max + 0.01 {
					push(&mut line, &mut line_w, &mut lines);
				}
				line.push(c);
				line_w += cw;
			}
		}
		push(&mut line, &mut line_w, &mut lines);
	}
	if lines.is_empty() {
		lines.push(Line { text: String::new(), width: 0.0 });
	}
	let widest = lines.iter().map(|l| l.width).fold(0.0, f64::max);
	let line_height = style.line();
	Rc::new(Laid { width: max_width.map_or(widest, |m| widest.min(m)), height: lines.len() as f64 * line_height, lines, line_height })
}

#[cfg(test)]
mod tests {
	use super::*;

	fn style(size: f64) -> TextStyle {
		TextStyle { family: "Inter".into(), size, weight: 400.0, italic: false, letter_spacing: 0.0, line_height: None }
	}

	#[test]
	fn one_line_is_as_long_as_its_words() {
		let laid = lay("Hello there", &style(10.0), None, &Estimate);
		assert_eq!(laid.lines.len(), 1);
		assert!((laid.width - 11.0 * 5.5).abs() < 1e-9);
		assert!((laid.height - 12.0).abs() < 1e-9);
	}

	#[test]
	fn words_wrap_at_the_width() {
		// 5.5 px a letter: "aaaa bbbb cccc" at 60 px holds "aaaa bbbb" (49.5) and not " cccc"
		let laid = lay("aaaa bbbb cccc", &style(10.0), Some(60.0), &Estimate);
		assert_eq!(laid.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), vec!["aaaa bbbb", "cccc"]);
		let laid = lay("one\n\ntwo", &style(10.0), Some(60.0), &Estimate);
		assert_eq!(laid.lines.len(), 3);
		assert_eq!(laid.lines[1].text, "");
	}

	#[test]
	fn a_long_word_is_broken_and_wide_scripts_break_anywhere() {
		let laid = lay("abcdefghij", &style(10.0), Some(22.0), &Estimate);
		assert_eq!(laid.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), vec!["abcd", "efgh", "ij"]);
		let laid = lay("知墨知墨知", &style(10.0), Some(20.0), &Estimate);
		assert_eq!(laid.lines.len(), 3);
	}

	#[test]
	fn the_font_is_a_css_font() {
		let mut s = style(16.0);
		s.italic = true;
		s.weight = 600.0;
		assert_eq!(s.font(), "italic 600 16px \"Inter\", Inter, system-ui, sans-serif");
		assert_eq!(Estimate.width("ab", &s.font(), 1.0), 2.0 * (8.8 + 1.0));
	}

	#[test]
	fn a_cached_measure_asks_once() {
		struct Counting(RefCell<u32>);
		impl Measure for Counting {
			fn width(&self, text: &str, _: &str, _: f64) -> f64 {
				*self.0.borrow_mut() += 1;
				text.len() as f64
			}
		}
		let inner = Counting(RefCell::new(0));
		let cache = RefCell::new(HashMap::new());
		let cached = Cached { inner: &inner, cache: &cache };
		assert_eq!(cached.width("abc", "f", 0.0), 3.0);
		assert_eq!(cached.width("abc", "f", 0.0), 3.0);
		assert_eq!(*inner.0.borrow(), 1);
	}
}
