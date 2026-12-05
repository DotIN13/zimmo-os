//! Geometry: boxes, matrices, SVG paths, and the outlines of the shapes that are not boxes.
//!
//! A pen item is placed by  T(x, y) · R(rotation) · flip about its middle:  `rotation` is degrees
//! counter-clockwise about the item's own top-left corner, and y runs down the screen.

use std::fmt::Write;

// ── boxes ────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Rect {
	pub x: f64,
	pub y: f64,
	pub w: f64,
	pub h: f64,
}

impl Rect {
	pub fn new(x: f64, y: f64, w: f64, h: f64) -> Rect {
		Rect { x, y, w, h }
	}
	pub fn right(&self) -> f64 {
		self.x + self.w
	}
	pub fn bottom(&self) -> f64 {
		self.y + self.h
	}
	pub fn cx(&self) -> f64 {
		self.x + self.w / 2.0
	}
	pub fn cy(&self) -> f64 {
		self.y + self.h / 2.0
	}
	pub fn union(&self, o: &Rect) -> Rect {
		let x = self.x.min(o.x);
		let y = self.y.min(o.y);
		Rect { x, y, w: self.right().max(o.right()) - x, h: self.bottom().max(o.bottom()) - y }
	}
	pub fn contains(&self, px: f64, py: f64) -> bool {
		px >= self.x && px <= self.right() && py >= self.y && py <= self.bottom()
	}
	pub fn intersects(&self, o: &Rect) -> bool {
		self.x <= o.right() && self.right() >= o.x && self.y <= o.bottom() && self.bottom() >= o.y
	}
	pub fn inside(&self, o: &Rect) -> bool {
		self.x >= o.x && self.right() <= o.right() && self.y >= o.y && self.bottom() <= o.bottom()
	}
	pub fn inflate(&self, d: f64) -> Rect {
		Rect { x: self.x - d, y: self.y - d, w: self.w + d * 2.0, h: self.h + d * 2.0 }
	}
	/// The upright box round some points.
	pub fn around(points: &[(f64, f64)]) -> Rect {
		let mut it = points.iter();
		let Some(&(x, y)) = it.next() else { return Rect::default() };
		let (mut x1, mut y1, mut x2, mut y2) = (x, y, x, y);
		for &(x, y) in it {
			x1 = x1.min(x);
			y1 = y1.min(y);
			x2 = x2.max(x);
			y2 = y2.max(y);
		}
		Rect { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
	}
	/// The box between two corners, whichever way round they are.
	pub fn between(a: (f64, f64), b: (f64, f64)) -> Rect {
		Rect::around(&[a, b])
	}
}

// ── matrices: [a, b, c, d, e, f], (x, y) goes to (a·x + c·y + e, b·x + d·y + f) ─────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mat(pub [f64; 6]);

impl Default for Mat {
	fn default() -> Mat {
		Mat::IDENTITY
	}
}

impl Mat {
	pub const IDENTITY: Mat = Mat([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

	pub fn translate(x: f64, y: f64) -> Mat {
		Mat([1.0, 0.0, 0.0, 1.0, x, y])
	}
	pub fn scale(sx: f64, sy: f64) -> Mat {
		Mat([sx, 0.0, 0.0, sy, 0.0, 0.0])
	}
	/// A turn by `degrees` counter-clockwise on a screen whose y runs down.
	pub fn turn(degrees: f64) -> Mat {
		if degrees == 0.0 {
			return Mat::IDENTITY;
		}
		let t = -degrees.to_radians();
		let (sin, cos) = t.sin_cos();
		Mat([cos, sin, -sin, cos, 0.0, 0.0])
	}
	/// This matrix after `inner`: a point goes through `inner` first.
	pub fn then(&self, inner: &Mat) -> Mat {
		let (m, n) = (&self.0, &inner.0);
		Mat([
			m[0] * n[0] + m[2] * n[1],
			m[1] * n[0] + m[3] * n[1],
			m[0] * n[2] + m[2] * n[3],
			m[1] * n[2] + m[3] * n[3],
			m[0] * n[4] + m[2] * n[5] + m[4],
			m[1] * n[4] + m[3] * n[5] + m[5],
		])
	}
	pub fn apply(&self, x: f64, y: f64) -> (f64, f64) {
		let m = &self.0;
		(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
	}
	/// A direction through the matrix: no translation.
	pub fn apply_vector(&self, x: f64, y: f64) -> (f64, f64) {
		let m = &self.0;
		(m[0] * x + m[2] * y, m[1] * x + m[3] * y)
	}
	pub fn invert(&self) -> Mat {
		let m = &self.0;
		let mut det = m[0] * m[3] - m[1] * m[2];
		if det.abs() < 1e-12 {
			det = 1e-12;
		}
		Mat([m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det])
	}
	/// The four corners of a `w` by `h` box under the matrix: top-left, top-right, bottom-right, bottom-left.
	pub fn corners(&self, w: f64, h: f64) -> [(f64, f64); 4] {
		[self.apply(0.0, 0.0), self.apply(w, 0.0), self.apply(w, h), self.apply(0.0, h)]
	}
	pub fn bounds(&self, w: f64, h: f64) -> Rect {
		Rect::around(&self.corners(w, h))
	}
	/// Whether the matrix only moves things: no turn, no flip, no scale.
	pub fn is_plain(&self) -> bool {
		let m = &self.0;
		(m[0] - 1.0).abs() < 1e-9 && m[1].abs() < 1e-9 && m[2].abs() < 1e-9 && (m[3] - 1.0).abs() < 1e-9
	}
	/// The counter-clockwise turn in the matrix, in degrees.
	pub fn rotation(&self) -> f64 {
		-self.0[1].atan2(self.0[0]).to_degrees()
	}
}

/// The matrix that places an item in its parent: moved, turned about its corner, mirrored about its middle.
pub fn item_matrix(x: f64, y: f64, w: f64, h: f64, rotation: f64, flip_x: bool, flip_y: bool) -> Mat {
	let mut m = Mat::translate(x, y);
	if rotation != 0.0 {
		m = m.then(&Mat::turn(rotation));
	}
	if flip_x || flip_y {
		let flip = Mat::translate(w / 2.0, h / 2.0).then(&Mat::scale(if flip_x { -1.0 } else { 1.0 }, if flip_y { -1.0 } else { 1.0 })).then(&Mat::translate(-w / 2.0, -h / 2.0));
		m = m.then(&flip);
	}
	m
}

/// An angle brought into (-180, 180], rounded to hundredths.
pub fn normal_angle(degrees: f64) -> f64 {
	let mut a = degrees % 360.0;
	if a > 180.0 {
		a -= 360.0;
	}
	if a <= -180.0 {
		a += 360.0;
	}
	let r = (a * 100.0).round() / 100.0;
	if r == 0.0 { 0.0 } else { r }
}

/// A number as a file or a path holds it: at most `places` decimals, no trailing zeros.
pub fn round_to(v: f64, places: i32) -> f64 {
	let k = 10f64.powi(places);
	let r = (v * k).round() / k;
	if r == 0.0 { 0.0 } else { r }
}

fn fmt(out: &mut String, v: f64) {
	let r = round_to(v, 3);
	if r.fract() == 0.0 && r.abs() < 1e15 {
		let _ = write!(out, "{}", r as i64);
	} else {
		let _ = write!(out, "{r}");
	}
}

// ── SVG paths ────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Seg {
	M(f64, f64),
	L(f64, f64),
	C(f64, f64, f64, f64, f64, f64),
	Z,
}

/// Reads an SVG path's `d` into absolute moves, lines, cubic curves and closes. Arcs and quadratic
/// curves become cubics; the short forms (H, V, S, T, relative letters) are written out.
pub fn parse_path(d: &str) -> Vec<Seg> {
	let mut out = Vec::new();
	let bytes = d.as_bytes();
	let mut i = 0;
	let (mut cx, mut cy) = (0.0f64, 0.0f64);
	let (mut sx, mut sy) = (0.0f64, 0.0f64);
	// the last control point, for the smooth forms
	let mut last_ctrl: Option<(f64, f64, char)> = None;
	let mut cmd = ' ';
	let mut first_of_cmd = true;

	fn skip(bytes: &[u8], i: &mut usize) {
		while *i < bytes.len() && (bytes[*i].is_ascii_whitespace() || bytes[*i] == b',') {
			*i += 1;
		}
	}
	fn number(bytes: &[u8], i: &mut usize) -> Option<f64> {
		skip(bytes, i);
		let start = *i;
		if *i < bytes.len() && (bytes[*i] == b'-' || bytes[*i] == b'+') {
			*i += 1;
		}
		let mut dot = false;
		while *i < bytes.len() && (bytes[*i].is_ascii_digit() || (bytes[*i] == b'.' && !dot)) {
			dot |= bytes[*i] == b'.';
			*i += 1;
		}
		if *i < bytes.len() && (bytes[*i] == b'e' || bytes[*i] == b'E') {
			let mark = *i;
			*i += 1;
			if *i < bytes.len() && (bytes[*i] == b'-' || bytes[*i] == b'+') {
				*i += 1;
			}
			if *i < bytes.len() && bytes[*i].is_ascii_digit() {
				while *i < bytes.len() && bytes[*i].is_ascii_digit() {
					*i += 1;
				}
			} else {
				*i = mark;
			}
		}
		std::str::from_utf8(&bytes[start..*i]).ok()?.parse().ok()
	}
	/// An arc's flag is one digit, and may run straight into the next number.
	fn flag(bytes: &[u8], i: &mut usize) -> Option<bool> {
		skip(bytes, i);
		let b = *bytes.get(*i)?;
		if b == b'0' || b == b'1' {
			*i += 1;
			Some(b == b'1')
		} else {
			None
		}
	}

	loop {
		skip(bytes, &mut i);
		if i >= bytes.len() {
			break;
		}
		let b = bytes[i] as char;
		if b.is_ascii_alphabetic() {
			cmd = b;
			i += 1;
			first_of_cmd = true;
			if cmd == 'Z' || cmd == 'z' {
				out.push(Seg::Z);
				cx = sx;
				cy = sy;
				last_ctrl = None;
				continue;
			}
		} else if cmd == ' ' || cmd == 'Z' || cmd == 'z' {
			break; // numbers with no command: not a path
		}
		let rel = cmd.is_ascii_lowercase();
		let (ox, oy) = if rel { (cx, cy) } else { (0.0, 0.0) };
		macro_rules! num {
			() => {
				match number(bytes, &mut i) {
					Some(v) => v,
					None => return out,
				}
			};
		}
		match cmd.to_ascii_uppercase() {
			'M' => {
				let (x, y) = (num!() + ox, num!() + oy);
				if first_of_cmd {
					out.push(Seg::M(x, y));
					sx = x;
					sy = y;
				} else {
					out.push(Seg::L(x, y));
				}
				cx = x;
				cy = y;
				last_ctrl = None;
			}
			'L' => {
				let (x, y) = (num!() + ox, num!() + oy);
				out.push(Seg::L(x, y));
				cx = x;
				cy = y;
				last_ctrl = None;
			}
			'H' => {
				let x = num!() + ox;
				out.push(Seg::L(x, cy));
				cx = x;
				last_ctrl = None;
			}
			'V' => {
				let y = num!() + oy;
				out.push(Seg::L(cx, y));
				cy = y;
				last_ctrl = None;
			}
			'C' => {
				let (x1, y1, x2, y2, x, y) = (num!() + ox, num!() + oy, num!() + ox, num!() + oy, num!() + ox, num!() + oy);
				out.push(Seg::C(x1, y1, x2, y2, x, y));
				last_ctrl = Some((x2, y2, 'C'));
				cx = x;
				cy = y;
			}
			'S' => {
				let (x2, y2, x, y) = (num!() + ox, num!() + oy, num!() + ox, num!() + oy);
				let (x1, y1) = match last_ctrl {
					Some((px, py, 'C')) => (2.0 * cx - px, 2.0 * cy - py),
					_ => (cx, cy),
				};
				out.push(Seg::C(x1, y1, x2, y2, x, y));
				last_ctrl = Some((x2, y2, 'C'));
				cx = x;
				cy = y;
			}
			'Q' => {
				let (qx, qy, x, y) = (num!() + ox, num!() + oy, num!() + ox, num!() + oy);
				out.push(quad(cx, cy, qx, qy, x, y));
				last_ctrl = Some((qx, qy, 'Q'));
				cx = x;
				cy = y;
			}
			'T' => {
				let (x, y) = (num!() + ox, num!() + oy);
				let (qx, qy) = match last_ctrl {
					Some((px, py, 'Q')) => (2.0 * cx - px, 2.0 * cy - py),
					_ => (cx, cy),
				};
				out.push(quad(cx, cy, qx, qy, x, y));
				last_ctrl = Some((qx, qy, 'Q'));
				cx = x;
				cy = y;
			}
			'A' => {
				let (rx, ry, turn) = (num!(), num!(), num!());
				let (Some(large), Some(sweep)) = (flag(bytes, &mut i), flag(bytes, &mut i)) else { return out };
				let (x, y) = (num!() + ox, num!() + oy);
				arc(&mut out, cx, cy, rx, ry, turn, large, sweep, x, y);
				cx = x;
				cy = y;
				last_ctrl = None;
			}
			_ => return out,
		}
		first_of_cmd = false;
	}
	out
}

fn quad(x0: f64, y0: f64, qx: f64, qy: f64, x: f64, y: f64) -> Seg {
	Seg::C(x0 + (qx - x0) * 2.0 / 3.0, y0 + (qy - y0) * 2.0 / 3.0, x + (qx - x) * 2.0 / 3.0, y + (qy - y) * 2.0 / 3.0, x, y)
}

/// An SVG arc as cubic curves, a quarter turn at most each.
#[allow(clippy::too_many_arguments)]
fn arc(out: &mut Vec<Seg>, x0: f64, y0: f64, rx: f64, ry: f64, turn: f64, large: bool, sweep: bool, x: f64, y: f64) {
	let (mut rx, mut ry) = (rx.abs(), ry.abs());
	if rx < 1e-9 || ry < 1e-9 || ((x0 - x).abs() < 1e-12 && (y0 - y).abs() < 1e-12) {
		out.push(Seg::L(x, y));
		return;
	}
	let phi = turn.to_radians();
	let (sin, cos) = phi.sin_cos();
	let (dx, dy) = ((x0 - x) / 2.0, (y0 - y) / 2.0);
	let (x1, y1) = (cos * dx + sin * dy, -sin * dx + cos * dy);
	let lambda = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
	if lambda > 1.0 {
		let s = lambda.sqrt();
		rx *= s;
		ry *= s;
	}
	let num = (rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1).max(0.0);
	let den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
	let mut k = if den == 0.0 { 0.0 } else { (num / den).sqrt() };
	if large == sweep {
		k = -k;
	}
	let (cxp, cyp) = (k * rx * y1 / ry, -k * ry * x1 / rx);
	let (cx, cy) = (cos * cxp - sin * cyp + (x0 + x) / 2.0, sin * cxp + cos * cyp + (y0 + y) / 2.0);
	let angle = |ux: f64, uy: f64, vx: f64, vy: f64| {
		let a = (ux * vy - uy * vx).atan2(ux * vx + uy * vy);
		a
	};
	let t1 = angle(1.0, 0.0, (x1 - cxp) / rx, (y1 - cyp) / ry);
	let mut dt = angle((x1 - cxp) / rx, (y1 - cyp) / ry, (-x1 - cxp) / rx, (-y1 - cyp) / ry);
	if !sweep && dt > 0.0 {
		dt -= std::f64::consts::TAU;
	} else if sweep && dt < 0.0 {
		dt += std::f64::consts::TAU;
	}
	let n = (dt.abs() / std::f64::consts::FRAC_PI_2 - 1e-9).ceil().max(1.0) as usize;
	let step = dt / n as f64;
	let handle = 4.0 / 3.0 * (step / 4.0).tan();
	let point = |t: f64| {
		let (s, c) = t.sin_cos();
		(cx + rx * c * cos - ry * s * sin, cy + rx * c * sin + ry * s * cos)
	};
	let tangent = |t: f64| {
		let (s, c) = t.sin_cos();
		(-rx * s * cos - ry * c * sin, -rx * s * sin + ry * c * cos)
	};
	let mut t = t1;
	for _ in 0..n {
		let (p0, d0) = (point(t), tangent(t));
		let (p1, d1) = (point(t + step), tangent(t + step));
		out.push(Seg::C(p0.0 + d0.0 * handle, p0.1 + d0.1 * handle, p1.0 - d1.0 * handle, p1.1 - d1.1 * handle, p1.0, p1.1));
		t += step;
	}
}

pub fn path_string(segs: &[Seg]) -> String {
	let mut out = String::with_capacity(segs.len() * 16);
	for seg in segs {
		match *seg {
			Seg::M(x, y) => {
				out.push('M');
				fmt(&mut out, x);
				out.push(' ');
				fmt(&mut out, y);
			}
			Seg::L(x, y) => {
				out.push('L');
				fmt(&mut out, x);
				out.push(' ');
				fmt(&mut out, y);
			}
			Seg::C(x1, y1, x2, y2, x, y) => {
				out.push('C');
				for (i, v) in [x1, y1, x2, y2, x, y].into_iter().enumerate() {
					if i > 0 {
						out.push(' ');
					}
					fmt(&mut out, v);
				}
			}
			Seg::Z => out.push('Z'),
		}
	}
	out
}

pub fn transform_path(segs: &[Seg], sx: f64, sy: f64, tx: f64, ty: f64) -> Vec<Seg> {
	let p = |x: f64, y: f64| (x * sx + tx, y * sy + ty);
	segs.iter()
		.map(|seg| match *seg {
			Seg::M(x, y) => {
				let (x, y) = p(x, y);
				Seg::M(x, y)
			}
			Seg::L(x, y) => {
				let (x, y) = p(x, y);
				Seg::L(x, y)
			}
			Seg::C(x1, y1, x2, y2, x, y) => {
				let ((x1, y1), (x2, y2), (x, y)) = (p(x1, y1), p(x2, y2), p(x, y));
				Seg::C(x1, y1, x2, y2, x, y)
			}
			Seg::Z => Seg::Z,
		})
		.collect()
}

/// The tight box round a path, curves' bulges included.
pub fn path_bounds(segs: &[Seg]) -> Option<Rect> {
	let mut pts: Vec<(f64, f64)> = Vec::new();
	let (mut cx, mut cy) = (0.0, 0.0);
	for seg in segs {
		match *seg {
			Seg::M(x, y) | Seg::L(x, y) => {
				pts.push((x, y));
				cx = x;
				cy = y;
			}
			Seg::C(x1, y1, x2, y2, x, y) => {
				pts.push((cx, cy));
				pts.push((x, y));
				for axis in 0..2 {
					let (p0, p1, p2, p3) = if axis == 0 { (cx, x1, x2, x) } else { (cy, y1, y2, y) };
					let a = -p0 + 3.0 * p1 - 3.0 * p2 + p3;
					let b = 2.0 * (p0 - 2.0 * p1 + p2);
					let c = p1 - p0;
					let mut roots = Vec::new();
					if a.abs() < 1e-12 {
						if b.abs() > 1e-12 {
							roots.push(-c / b);
						}
					} else {
						let disc = b * b - 4.0 * a * c;
						if disc >= 0.0 {
							let s = disc.sqrt();
							roots.push((-b + s) / (2.0 * a));
							roots.push((-b - s) / (2.0 * a));
						}
					}
					for t in roots {
						if t > 0.0 && t < 1.0 {
							pts.push(cubic_at((cx, cy), (x1, y1), (x2, y2), (x, y), t));
						}
					}
				}
				cx = x;
				cy = y;
			}
			Seg::Z => {}
		}
	}
	if pts.is_empty() { None } else { Some(Rect::around(&pts)) }
}

fn cubic_at(p0: (f64, f64), p1: (f64, f64), p2: (f64, f64), p3: (f64, f64), t: f64) -> (f64, f64) {
	let u = 1.0 - t;
	let (a, b, c, d) = (u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t);
	(a * p0.0 + b * p1.0 + c * p2.0 + d * p3.0, a * p0.1 + b * p1.1 + c * p2.1 + d * p3.1)
}

/// A path as runs of straight lines: each run's points, and whether it closes.
pub fn flatten(segs: &[Seg]) -> Vec<(Vec<(f64, f64)>, bool)> {
	let mut out: Vec<(Vec<(f64, f64)>, bool)> = Vec::new();
	let mut cur: Vec<(f64, f64)> = Vec::new();
	let (mut cx, mut cy) = (0.0, 0.0);
	for seg in segs {
		match *seg {
			Seg::M(x, y) => {
				if cur.len() > 1 {
					out.push((std::mem::take(&mut cur), false));
				}
				cur.clear();
				cur.push((x, y));
				cx = x;
				cy = y;
			}
			Seg::L(x, y) => {
				cur.push((x, y));
				cx = x;
				cy = y;
			}
			Seg::C(x1, y1, x2, y2, x, y) => {
				for i in 1..=12 {
					cur.push(cubic_at((cx, cy), (x1, y1), (x2, y2), (x, y), i as f64 / 12.0));
				}
				cx = x;
				cy = y;
			}
			Seg::Z => {
				if cur.len() > 1 {
					let start = cur[0];
					out.push((std::mem::take(&mut cur), true));
					cur.push(start);
					cx = start.0;
					cy = start.1;
				}
			}
		}
	}
	if cur.len() > 1 {
		out.push((cur, false));
	}
	out
}

pub fn path_is_open(segs: &[Seg]) -> bool {
	!segs.iter().any(|s| matches!(s, Seg::Z))
}

/// Whether a point is inside the runs' filled area (every run taken as closed), by the even-odd rule.
pub fn point_in_runs(runs: &[(Vec<(f64, f64)>, bool)], px: f64, py: f64) -> bool {
	let mut inside = false;
	for (pts, _) in runs {
		let n = pts.len();
		let mut j = n - 1;
		for i in 0..n {
			let (xi, yi) = pts[i];
			let (xj, yj) = pts[j];
			if (yi > py) != (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi {
				inside = !inside;
			}
			j = i;
		}
	}
	inside
}

/// How far a point is from the nearest line of the runs.
pub fn distance_to_runs(runs: &[(Vec<(f64, f64)>, bool)], px: f64, py: f64) -> f64 {
	let mut best = f64::INFINITY;
	for (pts, closed) in runs {
		let n = pts.len();
		let count = if *closed { n } else { n - 1 };
		for i in 0..count {
			let (a, b) = (pts[i], pts[(i + 1) % n]);
			let (dx, dy) = (b.0 - a.0, b.1 - a.1);
			let len2 = dx * dx + dy * dy;
			let t = if len2 == 0.0 { 0.0 } else { (((px - a.0) * dx + (py - a.1) * dy) / len2).clamp(0.0, 1.0) };
			let (qx, qy) = (a.0 + dx * t, a.1 + dy * t);
			best = best.min(((px - qx).powi(2) + (py - qy).powi(2)).sqrt());
		}
	}
	best
}

/// A path item's outline in the item's own pixels. pen stretches the part of the path's coordinates
/// named by `viewBox` (or, with none, the outline's own tight box) to the item's width and height,
/// each axis by itself, and strokes afterwards, so the stroke keeps its width.
pub fn fit_path(geometry: &str, view_box: Option<[f64; 4]>, w: f64, h: f64) -> Vec<Seg> {
	let segs = parse_path(geometry);
	if segs.is_empty() {
		return segs;
	}
	let b = match view_box {
		Some([x, y, bw, bh]) => Rect::new(x, y, bw, bh),
		None => path_bounds(&segs).unwrap_or_default(),
	};
	let sx = if b.w.abs() > 1e-9 { w / b.w } else { 1.0 };
	let sy = if b.h.abs() > 1e-9 { h / b.h } else { 1.0 };
	transform_path(&segs, sx, sy, -b.x * sx, -b.y * sy)
}

// ── the outlines of the shapes that are not boxes ────────────────────────────

/// An ellipse's outline: whole, a ring (`inner`, the hole's share of the radius), a slice closed to
/// the centre, or a slice of a ring. Angles are degrees counter-clockwise from 3 o'clock.
pub fn ellipse_path(w: f64, h: f64, inner: f64, start: f64, sweep: f64) -> String {
	let (rx, ry) = (w / 2.0, h / 2.0);
	let inner = inner.clamp(0.0, 1.0);
	let sweep = sweep.clamp(-360.0, 360.0);
	let at = |out: &mut String, deg: f64, k: f64| {
		let t = (-deg).to_radians();
		fmt(out, rx + rx * k * t.cos());
		out.push(' ');
		fmt(out, ry + ry * k * t.sin());
	};
	let arc_to = |out: &mut String, k: f64, large: bool, dir: bool, deg: f64| {
		out.push('A');
		fmt(out, rx * k);
		out.push(' ');
		fmt(out, ry * k);
		let _ = write!(out, " 0 {} {} ", large as u8, dir as u8);
		at(out, deg, k);
	};
	let mut d = String::new();
	let ring = |d: &mut String, k: f64, reverse: bool| {
		d.push('M');
		at(d, 0.0, k);
		arc_to(d, k, true, reverse, 180.0);
		arc_to(d, k, true, reverse, 360.0);
		d.push('Z');
	};
	if sweep.abs() >= 360.0 {
		ring(&mut d, 1.0, false);
		if inner > 0.0 {
			ring(&mut d, inner, true);
		}
		return d;
	}
	if sweep == 0.0 {
		return d;
	}
	let end = start + sweep;
	let large = sweep.abs() > 180.0;
	// counter-clockwise on a screen whose y runs down is SVG's sweep flag 0
	let dir = sweep < 0.0;
	d.push('M');
	at(&mut d, start, 1.0);
	arc_to(&mut d, 1.0, large, dir, end);
	if inner > 0.0 {
		d.push('L');
		at(&mut d, end, inner);
		arc_to(&mut d, inner, large, !dir, start);
	} else {
		d.push('L');
		fmt(&mut d, rx);
		d.push(' ');
		fmt(&mut d, ry);
	}
	d.push('Z');
	d
}

/// A regular polygon in its box: the first corner at the top centre, going clockwise, on the oval
/// that fills the box.
pub fn polygon_path(w: f64, h: f64, count: usize, radius: f64) -> String {
	let n = count.max(3);
	let pts: Vec<(f64, f64)> = (0..n)
		.map(|i| {
			let a = -std::f64::consts::FRAC_PI_2 + i as f64 * std::f64::consts::TAU / n as f64;
			(w / 2.0 + w / 2.0 * a.cos(), h / 2.0 + h / 2.0 * a.sin())
		})
		.collect();
	let mut d = String::new();
	if radius <= 0.0 {
		for (i, p) in pts.iter().enumerate() {
			d.push(if i == 0 { 'M' } else { 'L' });
			fmt(&mut d, p.0);
			d.push(' ');
			fmt(&mut d, p.1);
		}
		d.push('Z');
		return d;
	}
	for i in 0..n {
		let (prev, cur, next) = (pts[(i + n - 1) % n], pts[i], pts[(i + 1) % n]);
		let (a, b) = ((prev.0 - cur.0, prev.1 - cur.1), (next.0 - cur.0, next.1 - cur.1));
		let (la, lb) = (a.0.hypot(a.1).max(1e-9), b.0.hypot(b.1).max(1e-9));
		let half = (((a.0 * b.0 + a.1 * b.1) / (la * lb)).clamp(-1.0, 1.0)).acos() / 2.0;
		// how far along each edge the round corner starts, never more than half an edge
		let cut = (radius / half.tan().max(1e-6)).min(la / 2.0).min(lb / 2.0);
		let rr = cut * half.tan();
		let p1 = (cur.0 + a.0 / la * cut, cur.1 + a.1 / la * cut);
		let p2 = (cur.0 + b.0 / lb * cut, cur.1 + b.1 / lb * cut);
		d.push(if i == 0 { 'M' } else { 'L' });
		fmt(&mut d, p1.0);
		d.push(' ');
		fmt(&mut d, p1.1);
		d.push('A');
		fmt(&mut d, rr);
		d.push(' ');
		fmt(&mut d, rr);
		d.push_str(" 0 0 1 ");
		fmt(&mut d, p2.0);
		d.push(' ');
		fmt(&mut d, p2.1);
	}
	d.push('Z');
	d
}

/// A box with rounded corners (top-left, top-right, bottom-right, bottom-left), as a path.
pub fn rrect_path(w: f64, h: f64, radii: [f64; 4]) -> String {
	let limit = (w.min(h) / 2.0).max(0.0);
	let [tl, tr, br, bl] = radii.map(|r| r.clamp(0.0, limit));
	let mut d = String::new();
	let mut p = |c: char, v: &[f64]| {
		d.push(c);
		for (i, x) in v.iter().enumerate() {
			if i > 0 {
				d.push(' ');
			}
			fmt(&mut d, *x);
		}
	};
	p('M', &[tl, 0.0]);
	p('L', &[w - tr, 0.0]);
	if tr > 0.0 {
		p('A', &[tr, tr, 0.0, 0.0, 1.0, w, tr]);
	}
	p('L', &[w, h - br]);
	if br > 0.0 {
		p('A', &[br, br, 0.0, 0.0, 1.0, w - br, h]);
	}
	p('L', &[bl, h]);
	if bl > 0.0 {
		p('A', &[bl, bl, 0.0, 0.0, 1.0, 0.0, h - bl]);
	}
	p('L', &[0.0, tl]);
	if tl > 0.0 {
		p('A', &[tl, tl, 0.0, 0.0, 1.0, tl, 0.0]);
	}
	d.push('Z');
	d
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_turn_is_counter_clockwise_on_screen() {
		// a quarter turn takes the point one to the right to one up (y runs down)
		let (x, y) = Mat::turn(90.0).apply(1.0, 0.0);
		assert!(x.abs() < 1e-9 && (y + 1.0).abs() < 1e-9);
	}

	#[test]
	fn a_matrix_and_its_inverse_cancel() {
		let m = item_matrix(30.0, 40.0, 100.0, 50.0, 33.0, true, false);
		let (x, y) = m.apply(12.0, 7.0);
		let (bx, by) = m.invert().apply(x, y);
		assert!((bx - 12.0).abs() < 1e-9 && (by - 7.0).abs() < 1e-9);
	}

	#[test]
	fn a_flip_keeps_the_box_where_it_is() {
		let m = item_matrix(10.0, 20.0, 100.0, 50.0, 0.0, true, true);
		assert_eq!(m.bounds(100.0, 50.0), Rect::new(10.0, 20.0, 100.0, 50.0));
		assert_eq!(m.apply(0.0, 0.0), (110.0, 70.0));
	}

	#[test]
	fn paths_are_read_in_every_form() {
		let segs = parse_path("M10 10h20v20h-20z");
		assert_eq!(segs, vec![Seg::M(10.0, 10.0), Seg::L(30.0, 10.0), Seg::L(30.0, 30.0), Seg::L(10.0, 30.0), Seg::Z]);
		assert_eq!(path_bounds(&segs), Some(Rect::new(10.0, 10.0, 20.0, 20.0)));
		// numbers run together, and an arc's flags with them
		let segs = parse_path("M0 0a5 5 0 0110 0");
		assert!(matches!(segs.last(), Some(Seg::C(.., x, y)) if (x - 10.0).abs() < 1e-9 && y.abs() < 1e-9));
		let b = path_bounds(&segs).unwrap();
		assert!((b.h - 5.0).abs() < 1e-6, "a half circle of radius 5 is 5 tall, got {}", b.h);
		let segs = parse_path("M0 0 Q 10 20 20 0 T 40 0");
		assert_eq!(segs.len(), 3);
		assert_eq!(parse_path("M1.5.5-3-4").len(), 2);
	}

	#[test]
	fn a_curve_s_box_holds_its_bulge() {
		let b = path_bounds(&parse_path("M0 0 C 0 100 100 100 100 0")).unwrap();
		assert!((b.h - 75.0).abs() < 1e-9);
	}

	#[test]
	fn a_path_is_fitted_to_its_box() {
		let segs = fit_path("M0 0L10 10", Some([0.0, 0.0, 10.0, 10.0]), 200.0, 50.0);
		assert_eq!(segs, vec![Seg::M(0.0, 0.0), Seg::L(200.0, 50.0)]);
		assert_eq!(path_string(&segs), "M0 0L200 50");
	}

	#[test]
	fn points_in_and_near_outlines() {
		let runs = flatten(&parse_path("M0 0L10 0L10 10L0 10Z"));
		assert!(point_in_runs(&runs, 5.0, 5.0));
		assert!(!point_in_runs(&runs, 15.0, 5.0));
		assert!((distance_to_runs(&runs, 13.0, 5.0) - 3.0).abs() < 1e-9);
	}

	#[test]
	fn shapes_as_paths() {
		assert_eq!(polygon_path(100.0, 100.0, 4, 0.0), "M50 0L100 50L50 100L0 50Z");
		assert!(ellipse_path(100.0, 50.0, 0.0, 0.0, 360.0).starts_with("M100 25A50 25 0 1 0 0 25"));
		assert!(ellipse_path(100.0, 100.0, 0.5, 0.0, 90.0).ends_with('Z'));
		assert_eq!(rrect_path(10.0, 10.0, [0.0; 4]), "M0 0L10 0L10 10L0 10L0 0Z");
		assert_eq!(normal_angle(270.0), -90.0);
	}
}
