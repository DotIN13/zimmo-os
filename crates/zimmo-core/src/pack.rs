//! Opening an app without fetching it again.
//!
//! An app's page runs in a sandboxed frame with no origin of its own (spec §3.4), and a browser
//! keeps nothing for such a page: its scripts, styles, fonts and engine are fetched whole every time
//! a window opens. The shell is an ordinary page, and what it fetches the browser does keep. So a
//! built-in app's first document is served a little differently:
//!
//! - **Small things come inside the document**: its plain scripts (the bridge) and its stylesheets
//!   are put into the page itself. One answer, where there were four or five requests.
//! - **Large things come through the shell**: the app's modules, its WebAssembly, its fonts and the
//!   pictures its styles name are asked of the shell (the page's parent), which fetches them from
//!   `/api/asset` like any file a browser keeps, and holds them in memory for the next window. A
//!   small script at the top of the document does the asking (`BOOT`, below).
//! - **Nothing depends on it.** With no shell to ask (a page opened some other way), or no answer
//!   in time, the same script fetches each thing from the frame's own address, as before.
//!
//! Only apps that ship with ZimmoOS are served so: an app someone wrote loads exactly as it is
//! written.

use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// What is put into the document itself, at most (bytes of one file).
const INLINE_MOST: u64 = 96 * 1024;

static TAG_LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<link\b[^>]*>").expect("a pattern"));
static TAG_SCRIPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<script\b([^>]*)>(.*?)</script\s*>").expect("a pattern"));
static TAG_HEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<head\b[^>]*>").expect("a pattern"));
static FONT_FACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)@font-face\s*\{([^}]*)\}").expect("a pattern"));
static CSS_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)url\(\s*["']?([^"')\s]+)["']?\s*\)"#).expect("a pattern"));

fn attr(tag: &str, name: &str) -> Option<String> {
	let pattern = Regex::new(&format!(r#"(?is)\b{name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)).ok()?;
	let found = pattern.captures(tag)?;
	found.get(1).or(found.get(2)).or(found.get(3)).map(|m| m.as_str().to_string())
}

/// A path named in the page, as a path inside the frame's own address; None when it leads elsewhere.
fn local(href: &str, from_dir: &str) -> Option<String> {
	let href = href.split(['?', '#']).next().unwrap_or("");
	if href.is_empty() || href.starts_with('/') || href.contains("://") || href.starts_with("data:") || href.starts_with("blob:") {
		return None;
	}
	let mut parts: Vec<&str> = from_dir.split('/').filter(|p| !p.is_empty()).collect();
	for part in href.split('/') {
		match part {
			"" | "." => {}
			".." => {
				parts.pop()?;
			}
			name => parts.push(name),
		}
	}
	Some(parts.join("/"))
}

fn dir_of(path: &str) -> &str {
	path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("")
}

/// A stylesheet made ready to stand in the document: its fonts and pictures are taken out to be
/// brought by the shell (the fonts by name, the pictures behind a variable each).
fn stylesheet(text: &str, path: &str, fonts: &mut Vec<Value>, pictures: &mut Vec<Value>) -> String {
	let dir = dir_of(path);
	let field = |block: &str, name: &str| Regex::new(&format!(r"(?is)\b{name}\s*:\s*([^;]+)")).ok().and_then(|p| p.captures(block).map(|c| c[1].trim().trim_matches(['"', '\'']).to_string()));
	let mut kept_faces = Vec::new();
	let without_faces = FONT_FACE.replace_all(text, |found: &regex::Captures| {
		let block = &found[1];
		let from = CSS_URL.captures(block).and_then(|u| local(&u[1], dir));
		match (field(block, "font-family"), from) {
			(Some(family), Some(from)) => {
				fonts.push(json!({ "family": family, "path": from, "weight": field(block, "font-weight"), "style": field(block, "font-style") }));
				String::new()
			}
			// a font this cannot bring (it is elsewhere, or has no name) stays as it was written, with its address made whole
			_ => {
				kept_faces.push(found[0].to_string());
				found[0].to_string()
			}
		}
	});
	CSS_URL
		.replace_all(&without_faces, |found: &regex::Captures| match local(&found[1], dir) {
			Some(from) if !kept_faces.iter().any(|face| face.contains(&found[0])) => {
				let name = format!("--zimmo-asset-{}", pictures.len() + 1);
				pictures.push(json!({ "name": name, "path": from }));
				format!("var({name}, none)")
			}
			Some(from) => format!("url(\"{from}\")"),
			None => found[0].to_string(),
		})
		.into_owned()
}

/// An app's first document, made to open fast. `find` gives the file behind a path of the frame's
/// own address (the app's files, `@lib/…`, `@art/…`).
pub fn document(html: &str, stamp: &str, find: &mut dyn FnMut(&str) -> Option<PathBuf>) -> String {
	let small = |file: &Path| std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.len() <= INLINE_MOST);
	let (mut fonts, mut pictures) = (Vec::new(), Vec::new());
	let mut any_module = false;

	// stylesheets: into the page
	let page = TAG_LINK.replace_all(html, |found: &regex::Captures| {
		let tag = &found[0];
		let rel = attr(tag, "rel").unwrap_or_default().to_lowercase();
		if rel == "modulepreload" {
			return String::new();
		}
		if rel != "stylesheet" {
			return tag.to_string();
		}
		let Some(path) = attr(tag, "href").and_then(|href| local(&href, "")) else { return tag.to_string() };
		let Some(text) = find(&path).filter(|file| small(file)).and_then(|file| std::fs::read_to_string(file).ok()) else { return tag.to_string() };
		format!("<style data-from=\"{path}\">\n{}\n</style>", stylesheet(&text, &path, &mut fonts, &mut pictures).replace("</style", "<\\/style"))
	});

	// scripts: plain ones into the page, modules set aside for the script at the top to start
	let page = TAG_SCRIPT.replace_all(&page, |found: &regex::Captures| {
		let (attrs, body) = (&found[1], &found[2]);
		let kind = attr(attrs, "type").unwrap_or_default().to_lowercase();
		let src = attr(attrs, "src");
		if kind == "module" {
			any_module = true;
			return match src.as_deref().and_then(|src| local(src, "")) {
				Some(path) => format!("<script type=\"zimmo/module\" data-src=\"{path}\"></script>"),
				None if src.is_none() => format!("<script type=\"zimmo/module\">{body}</script>"),
				None => found[0].to_string(),
			};
		}
		if !(kind.is_empty() || kind == "text/javascript") || attr(attrs, "nomodule").is_some() {
			return found[0].to_string();
		}
		let Some(path) = src.as_deref().and_then(|src| local(src, "")) else { return found[0].to_string() };
		match find(&path).filter(|file| small(file)).and_then(|file| std::fs::read_to_string(file).ok()) {
			// (a script's text may not hold the tag that ends it)
			Some(text) if !text.contains("<!--") => format!("<script data-from=\"{path}\">\n{}\n</script>", text.replace("</script", "<\\/script")),
			_ => found[0].to_string(),
		}
	});
	if !any_module && fonts.is_empty() && pictures.is_empty() {
		return page.into_owned();
	}

	let boot = format!("<script>\n(() => {{\nconst WANT = {};\n{BOOT}\n}})();\n</script>", json!({ "fonts": fonts, "pictures": pictures, "stamp": stamp }));
	match TAG_HEAD.find(&page) {
		Some(head) => format!("{}{boot}{}", &page[..head.end()], &page[head.end()..]),
		None => format!("{boot}{page}"),
	}
}

/// A word that changes whenever any file of an app's package does (their sizes and times, two
/// folders deep). The shell keeps an app's files under it, so a package that was built again is
/// fetched again by the next window, without the page being loaded anew.
pub fn stamp(dir: &Path) -> String {
	use std::hash::{Hash, Hasher};
	let mut seen: Vec<(String, u64, u128)> = Vec::new();
	let mut folders = vec![(dir.to_path_buf(), String::new(), 0)];
	while let Some((folder, prefix, depth)) = folders.pop() {
		for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
			let name = entry.file_name().to_string_lossy().to_string();
			let Ok(meta) = entry.metadata() else { continue };
			if meta.is_dir() {
				if depth < 2 && !name.starts_with('.') && name != "node_modules" {
					folders.push((entry.path(), format!("{prefix}{name}/"), depth + 1));
				}
			} else {
				let at = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
				seen.push((format!("{prefix}{name}"), meta.len(), at));
			}
		}
	}
	seen.sort();
	let mut hash = std::collections::hash_map::DefaultHasher::new();
	seen.hash(&mut hash);
	format!("{:x}", hash.finish())
}

/// What the shell may fetch ahead for an app, before any window of it is open: the modules its
/// first document starts with (and those a module written in the page imports by name), and its
/// WebAssembly. The shell follows each module's own imports by itself.
pub fn ahead(dir: &Path, html: &str) -> Vec<String> {
	static IMPORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?:\bfrom|\bimport)\s*["'](\./[^"']+)["']"#).expect("a pattern"));
	let mut out: Vec<String> = Vec::new();
	let mut add = |path: String| {
		if !out.contains(&path) {
			out.push(path);
		}
	};
	for found in TAG_SCRIPT.captures_iter(html) {
		if attr(&found[1], "type").unwrap_or_default().to_lowercase() != "module" {
			continue;
		}
		match attr(&found[1], "src") {
			Some(src) => {
				if let Some(path) = local(&src, "") {
					add(path);
				}
			}
			None => IMPORT.captures_iter(&found[2]).filter_map(|i| local(&i[1], "")).for_each(&mut add),
		}
	}
	// its engine, wherever in the package the build put it (two folders deep at most)
	let mut folders = vec![(dir.to_path_buf(), String::new(), 0)];
	while let Some((folder, prefix, depth)) = folders.pop() {
		for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
			let name = entry.file_name().to_string_lossy().to_string();
			let path = entry.path();
			if path.is_dir() && depth < 2 && !name.starts_with('.') {
				folders.push((path, format!("{prefix}{name}/"), depth + 1));
			} else if name.ends_with(".wasm") {
				add(format!("{prefix}{name}"));
			}
		}
	}
	out
}

/// The script at the top of an app's document: it asks the shell for the app's large files, and
/// starts the app's modules once they are here. Everything it does has a plain way to fall back on.
const BOOT: &str = r#"
const base = document.baseURI;
const asks = new Map();
let count = 0;
let shell = parent !== window;
addEventListener("message", (e) => {
	const m = e.data;
	if (e.source !== parent || !m || m.zimmoPack === undefined) return;
	const ask = asks.get(m.zimmoPack);
	if (!ask) return;
	asks.delete(m.zimmoPack);
	if (m.never) shell = false;
	m.ok ? ask.resolve(m) : ask.reject(new Error("the shell has none"));
});
// one ask of the shell; with no answer in time the shell is not asked again
const ask = (what) =>
	!shell
		? Promise.reject(new Error("no shell"))
		: new Promise((resolve, reject) => {
				const id = ++count;
				asks.set(id, { resolve, reject });
				parent.postMessage({ zimmo: true, type: "pack", id, stamp: WANT.stamp, ...what }, "*");
				setTimeout(() => asks.delete(id) && ((shell = false), reject(new Error("no answer"))), 4000);
			});
const plain = (path) => realFetch(new URL(path, base)).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))));
const bytes = (path) => ask({ asset: path }).then((m) => m.body, () => plain(path));
const TYPES = { js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json", wasm: "application/wasm", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", woff2: "font/woff2", html: "text/html", txt: "text/plain" };
const typeOf = (path) => TYPES[path.split(".").pop().toLowerCase()] ?? "application/octet-stream";

// the app's own files it fetches by itself (its engine, a catalog) come the same way
const realFetch = window.fetch.bind(window);
const own = (input, init) => {
	if (init && init.method && init.method !== "GET") return null;
	if (typeof input !== "string" && !(input instanceof URL)) return null;
	let url;
	try {
		url = new URL(input, base);
	} catch {
		return null;
	}
	if (!url.href.startsWith(base) || url.search) return null;
	const path = decodeURIComponent(url.pathname.slice(new URL(base).pathname.length));
	// (not the window's file, the proxy, a backend or a part: those are this window's alone)
	if (!path || /^(@file|@net\/|@part\/|backend\/)/.test(path) || !/\.[a-z0-9]+$/i.test(path)) return null;
	return path;
};
window.fetch = (input, init) => {
	const path = shell ? own(input, init) : null;
	if (!path) return realFetch(input, init);
	return ask({ asset: path }).then(
		(m) => new Response(m.body, { status: 200, headers: { "content-type": typeOf(path) } }),
		() => realFetch(input, init),
	);
};

// fonts and the pictures the styles name
for (const font of WANT.fonts)
	bytes(font.path).then((data) => {
		const face = new FontFace(font.family, data, { weight: font.weight ?? "normal", style: font.style ?? "normal", display: "swap" });
		document.fonts.add(face);
		return face.load();
	}, () => {});
for (const picture of WANT.pictures)
	bytes(picture.path).then((data) => document.documentElement.style.setProperty(picture.name, `url("${URL.createObjectURL(new Blob([data], { type: typeOf(picture.path) }))}")`), () => {});

// A module started here runs after the page was read, a moment later than one the browser starts
// itself: whoever waits for the page to be read, or loaded, is told at once when that is past.
for (const [target, type, past] of [[document, "DOMContentLoaded", () => document.readyState !== "loading"], [window, "load", () => document.readyState === "complete"]]) {
	const add = target.addEventListener.bind(target);
	target.addEventListener = (name, fn, options) => {
		if (name === type && past() && typeof fn === "function") return void setTimeout(() => fn.call(target, new Event(type)));
		return add(name, fn, options);
	};
}

// the modules: brought whole by the shell, each under its own address, then started in their order
const start = async () => {
	const waiting = [...document.querySelectorAll('script[type="zimmo/module"]')];
	if (!waiting.length) return;
	const run = (text, src) => {
		const s = document.createElement("script");
		s.type = "module";
		s.async = false;
		if (src) s.src = src;
		else s.textContent = text;
		document.head.append(s);
	};
	const entries = waiting.map((s) => (s.dataset.src ? { src: s.dataset.src } : { text: s.textContent }));
	try {
		performance.mark("zimmo:modules-asked");
		const pack = await ask({ modules: entries });
		performance.mark("zimmo:modules-here");
		const imports = {};
		for (const m of pack.modules) imports[m.url] = URL.createObjectURL(new Blob([m.text], { type: "text/javascript" }));
		const map = document.createElement("script");
		map.type = "importmap";
		map.textContent = JSON.stringify({ imports });
		document.head.append(map);
		for (const s of waiting) s.dataset.src ? run(`import ${JSON.stringify(new URL(s.dataset.src, base).href)};`) : run(s.textContent);
	} catch {
		// no shell, or it could not pack them: each module loads from its own address, as written
		for (const s of waiting) s.dataset.src ? run(null, s.dataset.src) : run(s.textContent);
	}
};
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
else start();
"#;

#[cfg(test)]
mod tests {
	use super::*;

	fn files(root: &Path) -> impl FnMut(&str) -> Option<PathBuf> + '_ {
		move |path| Some(root.join(path)).filter(|f| f.is_file())
	}

	#[test]
	fn a_document_takes_its_small_files_in_and_sets_its_modules_aside() {
		let root = std::env::temp_dir().join(format!("zimmo-pack-{}", std::process::id()));
		std::fs::create_dir_all(root.join("@lib")).unwrap();
		std::fs::create_dir_all(root.join("assets")).unwrap();
		std::fs::write(root.join("@lib/frame.css"), "@font-face { font-family: \"Inter\"; src: url(\"inter.woff2\") format(\"woff2\"); font-weight: 100 900; }\nbody { background: #fff url(../@art/paper.png) no-repeat; mask: url(#clip) }\n").unwrap();
		std::fs::write(root.join("@lib/zimmo.js"), "window.zimmo = { closing: '</script>' };").unwrap();
		std::fs::write(root.join("assets/app.css"), "a { color: red }").unwrap();
		let html = r#"<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="@lib/frame.css" /><script src="@lib/zimmo.js"></script><script type="module" crossorigin src="./assets/index-abc.js"></script><link rel="modulepreload" href="./assets/x.js"><link rel="stylesheet" crossorigin href="./assets/app.css"><link rel="icon" href="i.png"></head><body><script type="module">import "./editor.js"; const re = /<script[\s>]/;</script><script src="https://elsewhere.example/a.js"></script></body></html>"#;
		let out = document(html, "s1", &mut files(&root));
		assert!(out.contains("\"stamp\":\"s1\""));
		let before = stamp(&root);
		// the bridge and the styles are in the page; the tag that would end a script is not
		assert!(out.contains("<script data-from=\"@lib/zimmo.js\">") && out.contains("closing: '<\\/script>'"), "{out}");
		assert!(out.contains("<style data-from=\"@lib/frame.css\">") && out.contains("<style data-from=\"assets/app.css\">"));
		assert!(!out.contains("rel=\"stylesheet\"") && !out.contains("modulepreload"));
		// the font is brought by name, the picture behind a variable; what is not a file stays
		assert!(!out.contains("@font-face") && out.contains("\"family\":\"Inter\"") && out.contains("\"path\":\"@lib/inter.woff2\"") && out.contains("\"weight\":\"100 900\""), "{out}");
		assert!(out.contains("background: #fff var(--zimmo-asset-1, none) no-repeat") && out.contains("\"path\":\"@art/paper.png\"") && out.contains("mask: url(#clip)"), "{out}");
		// modules wait for the script at the top, which is the first thing in the head
		assert!(out.contains("<script type=\"zimmo/module\" data-src=\"assets/index-abc.js\"></script>"));
		assert!(out.contains("<script type=\"zimmo/module\">import \"./editor.js\"; const re = /<script[\\s>]/;</script>"));
		assert!(out.find("const WANT =").unwrap() < out.find("data-from").unwrap());
		// what is elsewhere, or is not a script or a stylesheet, is left alone
		assert!(out.contains("<script src=\"https://elsewhere.example/a.js\"></script>") && out.contains("<link rel=\"icon\" href=\"i.png\">"));
		// what the shell may fetch ahead: the modules the page starts with, and its engine
		std::fs::write(root.join("assets/engine.wasm"), [0u8; 4]).unwrap();
		assert_eq!(ahead(&root, html), ["assets/index-abc.js", "editor.js", "assets/engine.wasm"]);
		assert_ne!(stamp(&root), before, "a file added to the package changes its stamp");
		assert_eq!(stamp(&root), stamp(&root));
		std::fs::remove_dir_all(&root).unwrap();
	}

	#[test]
	fn a_page_with_nothing_to_bring_is_left_as_it_is_but_for_what_fits_inside() {
		let root = std::env::temp_dir().join(format!("zimmo-pack-plain-{}", std::process::id()));
		std::fs::create_dir_all(&root).unwrap();
		let html = "<html><head><title>Plain</title></head><body><p>Hello</p></body></html>";
		assert_eq!(document(html, "s", &mut files(&root)), html);
		std::fs::remove_dir_all(&root).unwrap();
	}

	#[test]
	fn a_path_stays_inside_the_frames_own_address() {
		assert_eq!(local("./assets/a.js", ""), Some("assets/a.js".into()));
		assert_eq!(local("inter.woff2", "@lib"), Some("@lib/inter.woff2".into()));
		assert_eq!(local("../@art/p.png?x#y", "@lib"), Some("@art/p.png".into()));
		assert_eq!(local("../../etc/passwd", "@lib"), None);
		assert_eq!(local("/api/file", ""), None);
		assert_eq!(local("https://a.example/x.js", ""), None);
		assert_eq!(local("data:text/css,a", ""), None);
	}
}
