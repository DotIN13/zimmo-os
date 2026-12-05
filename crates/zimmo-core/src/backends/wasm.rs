//! A backend as WebAssembly (spec §3.5, §11.5): the same fence on every system.
//!
//! The module is a WASI command (preview 1). It is run once for each request, in a fresh instance:
//! the request arrives as a CGI request does (its method, path and query in the environment, its
//! body on standard input), and the answer is what the module writes to standard output: header
//! lines, an empty line, the body. What it writes to standard error goes to the app's log.
//!
//! What it can reach is what it is handed, and nothing else exists for it:
//!
//!   files     its own data folder, as /data
//!   the Core  three functions of the module "zimmo": `call` (one of the Core's tools, as the app),
//!             `fetch` (the egress proxy, as the app) and `take` (copy the answer into its memory)
//!   budget    memory (64 MB unless its manifest says otherwise), fuel for what it computes, and a
//!             time by which a request must have ended
//!
//! No sockets, no clock it can set, no other folder. The whole contract is in docs/BACKENDS.md.

use crate::core::Core;
use crate::error::{ZError, ZResult};
use crate::net::{carry, Caller as NetCaller};
use crate::tools::Ctx;
use crate::util::Rec;
use base64::Engine as _;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use wasmtime::{Caller, Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder, Trap};
use wasmtime_wasi::p1::WasiP1Ctx;
use wasmtime_wasi::p2::pipe::{MemoryInputPipe, MemoryOutputPipe};
use wasmtime_wasi::{FsPerms, I32Exit, WasiCtxBuilder};

/// How often the clock that ends a request ticks.
const TICK_MS: u64 = 50;
const MAX_ANSWER: usize = 20_000_000;
const MAX_LOG: usize = 64_000;

/// One engine for every module: fuel is counted, and a clock can end a run.
static ENGINE: LazyLock<Engine> = LazyLock::new(|| {
	let mut config = Config::new();
	config.consume_fuel(true).epoch_interruption(true);
	let engine = Engine::new(&config).expect("a WebAssembly engine");
	let clock = engine.clone();
	// the clock: a run is given a number of ticks, and is ended when they are spent
	std::thread::Builder::new()
		.name("zimmo-wasm-clock".into())
		.spawn(move || loop {
			std::thread::sleep(std::time::Duration::from_millis(TICK_MS));
			clock.increment_epoch();
		})
		.expect("a thread");
	engine
});

/// A backend's module, compiled, with its budget.
pub struct Loaded {
	module: Module,
	pub file: String,
	app: String,
	data: PathBuf,
	memory: usize,
	fuel: u64,
	seconds: u64,
}

/// One request to a backend.
pub struct Request {
	pub method: String,
	/// What followed `backend/` in the window's address, with its query.
	pub path_and_query: String,
	pub content_type: String,
	pub accept: String,
	pub body: Vec<u8>,
	pub task: Option<String>,
}

/// What the module answered, and what it wrote to its log meanwhile.
pub struct Reply {
	pub status: u16,
	pub mime: String,
	pub body: Vec<u8>,
	pub log: Vec<String>,
}

struct State {
	wasi: WasiP1Ctx,
	limits: StoreLimits,
	core: Arc<Core>,
	runtime: tokio::runtime::Handle,
	app: String,
	task: Option<String>,
	/// The answer to the last `call` or `fetch`, until the module takes it.
	answer: Vec<u8>,
}

fn number(spec: &Value, key: &str, default: u64, most: u64) -> u64 {
	spec.get(key).and_then(Value::as_f64).filter(|n| *n > 0.0).map(|n| n as u64).unwrap_or(default).min(most)
}

/// Compiles an app's module. `spec` is the manifest's `backend`. This takes a moment: call it off
/// the Core's lock.
pub fn load(app: &str, dir: &Path, spec: &Value, data: &Path) -> ZResult<Loaded> {
	let name = spec.s("wasm");
	if name.is_empty() || name.starts_with('/') || name.split(['/', '\\']).any(|part| part == "..") {
		return Err(ZError::invalid("A WebAssembly backend is a file inside the app's folder, such as \"main.wasm\""));
	}
	let file = dir.join(name);
	// a link inside the package that points out of it is not followed
	let inside = matches!((file.canonicalize(), dir.canonicalize()), (Ok(real), Ok(base)) if real.starts_with(&base));
	let bytes = std::fs::read(&file).ok().filter(|_| inside).ok_or_else(|| ZError::invalid(format!("The backend's module {name} is missing")))?;
	if bytes.len() > 100_000_000 {
		return Err(ZError::new("too_large", format!("{name} is larger than 100 MB")));
	}
	// the binary format, or its text form: an agent can write a small module by hand
	let module = Module::new(&ENGINE, &bytes).map_err(|e| ZError::invalid(format!("{name} is not a WebAssembly module: {}", first_line(&e))))?;
	if module.get_export("_start").and_then(|e| e.func().cloned()).is_none() {
		return Err(ZError::invalid(format!("{name} is not a WASI command: it exports no _start. Build it for wasm32-wasip1 as a program, not a library")));
	}
	Ok(Loaded { module, file: name.to_string(), app: app.to_string(), data: data.to_path_buf(), memory: number(spec, "memoryMB", 64, 1024) as usize * 1_048_576, fuel: number(spec, "fuel", 5_000_000_000, 500_000_000_000), seconds: number(spec, "seconds", 30, 300) })
}

fn first_line(e: &wasmtime::Error) -> String {
	format!("{e:#}").lines().next().unwrap_or_default().chars().take(200).collect()
}

fn encode(v: &Value) -> Vec<u8> {
	v.to_string().into_bytes()
}

/// The module's memory, read: `len` bytes at `ptr`.
fn read(caller: &mut Caller<'_, State>, ptr: i32, len: i32) -> Option<Vec<u8>> {
	let memory = caller.get_export("memory")?.into_memory()?;
	let (ptr, len) = (usize::try_from(ptr).ok()?, usize::try_from(len).ok()?);
	if len > MAX_ANSWER {
		return None;
	}
	let mut bytes = vec![0; len];
	memory.read(&*caller, ptr, &mut bytes).ok()?;
	Some(bytes)
}

/// Answers a call from the module: keeps the answer for `take`, and says how long it is.
fn answer(caller: &mut Caller<'_, State>, value: Value) -> i32 {
	let bytes = encode(&value);
	let bytes = if bytes.len() > MAX_ANSWER { encode(&json!({ "ok": false, "error": { "code": "too_large", "message": "That answer is larger than 20 MB" } })) } else { bytes };
	let len = bytes.len() as i32;
	caller.data_mut().answer = bytes;
	len
}

fn refused(err: &ZError) -> Value {
	json!({ "ok": false, "error": err.to_value() })
}

/// `zimmo.call`: one of the Core's tools, as the app. The request is `{ tool, input }`.
fn host_call(mut caller: Caller<'_, State>, ptr: i32, len: i32) -> i32 {
	let Some(asked) = read(&mut caller, ptr, len).and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) else { return -1 };
	let (core, runtime, app, task) = { (caller.data().core.clone(), caller.data().runtime.clone(), caller.data().app.clone(), caller.data().task.clone()) };
	let mut input = asked.get("input").filter(|i| i.is_object()).cloned().unwrap_or(json!({}));
	// what it does belongs to the task it was started under, unless it names another
	if let (Some(task), None) = (&task, input.get("task")) {
		input["task"] = json!(task);
	}
	let out = runtime.block_on(async {
		// the app as it is now: switched off, or gone, it may do nothing
		let actor = core.with(|inner| inner.actor(&format!("app:{app}")).filter(|a| a.kind == "app"));
		match actor {
			Some(actor) => crate::tools::call(&core, Some(actor), asked.s("tool"), input, Ctx { from: json!({ "address": "core" }), ..Default::default() }).await,
			None => refused(&ZError::no_key("That app is no longer installed")),
		}
	});
	answer(&mut caller, out)
}

/// `zimmo.fetch`: a request to the web through the egress proxy, as the app. The request is
/// `{ url, method, headers, body | bodyBase64 }`; the answer `{ ok, status, headers, body | bodyBase64 }`.
fn host_fetch(mut caller: Caller<'_, State>, ptr: i32, len: i32) -> i32 {
	let Some(asked) = read(&mut caller, ptr, len).and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) else { return -1 };
	let (core, runtime, app, task) = { (caller.data().core.clone(), caller.data().runtime.clone(), caller.data().app.clone(), caller.data().task.clone()) };
	let headers: Vec<(String, String)> = asked.obj("headers").map(|h| h.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default();
	let body = match (asked.opt_s("bodyBase64"), asked.opt_s("body")) {
		(Some(b64), _) => match base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
			Ok(bytes) => Some(bytes),
			Err(_) => return answer(&mut caller, refused(&ZError::invalid("bodyBase64 is not base64"))),
		},
		(None, Some(text)) => Some(text.as_bytes().to_vec()),
		(None, None) => None,
	};
	let out = runtime.block_on(carry(&core, &NetCaller::backend(&app, task.as_deref()), asked.opt_s("method").unwrap_or("GET"), asked.s("url"), &headers, body));
	let value = match out {
		Ok(got) => {
			let mut value = json!({ "ok": true, "status": got.status, "headers": got.headers.iter().map(|(k, v)| (k.clone(), json!(v))).collect::<serde_json::Map<String, Value>>() });
			match String::from_utf8(got.body) {
				Ok(text) => value["body"] = json!(text),
				Err(not_text) => value["bodyBase64"] = json!(base64::engine::general_purpose::STANDARD.encode(not_text.as_bytes())),
			}
			value
		}
		Err(err) => refused(&err),
	};
	answer(&mut caller, value)
}

/// `zimmo.take`: copies the last answer into the module's memory, at most `cap` bytes of it.
fn host_take(mut caller: Caller<'_, State>, ptr: i32, cap: i32) -> i32 {
	let Some(memory) = caller.get_export("memory").and_then(|e| e.into_memory()) else { return -1 };
	let (Ok(ptr), Ok(cap)) = (usize::try_from(ptr), usize::try_from(cap)) else { return -1 };
	let held = std::mem::take(&mut caller.data_mut().answer);
	let n = held.len().min(cap);
	if memory.write(&mut caller, ptr, &held[..n]).is_err() {
		return -1;
	}
	n as i32
}

fn linker() -> ZResult<Linker<State>> {
	let mut linker: Linker<State> = Linker::new(&ENGINE);
	let built = (|| -> wasmtime::Result<()> {
		wasmtime_wasi::p1::add_to_linker_sync(&mut linker, |state: &mut State| &mut state.wasi)?;
		linker.func_wrap("zimmo", "call", host_call)?;
		linker.func_wrap("zimmo", "fetch", host_fetch)?;
		linker.func_wrap("zimmo", "take", host_take)?;
		Ok(())
	})();
	built.map_err(ZError::internal)?;
	Ok(linker)
}

/// What a module wrote, read as a CGI answer: header lines, an empty line, the body. When it does
/// not start with a header line, all of it is the body.
fn parse(out: &[u8]) -> (u16, String, Vec<u8>) {
	let plain = || (200, "application/octet-stream".to_string(), out.to_vec());
	let Some((head_len, skip)) = out.windows(2).position(|w| w == b"\n\n").map(|at| (at, 2)).into_iter().chain(out.windows(4).position(|w| w == b"\r\n\r\n").map(|at| (at, 4))).min() else { return plain() };
	let Ok(head) = std::str::from_utf8(&out[..head_len]) else { return plain() };
	let (mut status, mut mime) = (200, "application/octet-stream".to_string());
	for line in head.lines() {
		let Some((name, value)) = line.split_once(':').filter(|(name, _)| !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) else { return plain() };
		match name.to_ascii_lowercase().as_str() {
			"status" => status = value.trim().split(' ').next().and_then(|code| code.parse().ok()).filter(|code| (100..600).contains(code)).unwrap_or(200),
			"content-type" => mime = value.trim().to_string(),
			_ => {}
		}
	}
	(status, mime, out[head_len + skip..].to_vec())
}

/// Runs the module for one request, start to finish. It computes: call it off the Core's lock and
/// off the threads that serve the doors (`tokio::task::spawn_blocking`).
pub fn run(core: &Arc<Core>, loaded: &Loaded, request: Request) -> ZResult<Reply> {
	let (path, query) = request.path_and_query.split_once('?').unwrap_or((&request.path_and_query, ""));
	let (stdout, stderr) = (MemoryOutputPipe::new(MAX_ANSWER), MemoryOutputPipe::new(MAX_LOG));
	let mut wasi = WasiCtxBuilder::new();
	wasi.arg(&loaded.file)
		.env("GATEWAY_INTERFACE", "CGI/1.1")
		.env("SERVER_SOFTWARE", concat!("ZimmoOS/", env!("CARGO_PKG_VERSION")))
		.env("REQUEST_METHOD", &request.method)
		.env("PATH_INFO", format!("/{path}"))
		.env("QUERY_STRING", query)
		.env("CONTENT_TYPE", &request.content_type)
		.env("CONTENT_LENGTH", request.body.len().to_string())
		.env("HTTP_ACCEPT", &request.accept)
		.env("ZIMMO_APP", &loaded.app)
		.env("ZIMMO_TASK", request.task.as_deref().unwrap_or(""))
		.env("ZIMMO_APP_DATA", "/data")
		.stdin(MemoryInputPipe::new(request.body))
		.stdout(stdout.clone())
		.stderr(stderr.clone());
	wasi.preopened_dir(&loaded.data, "/data", FsPerms::ReadWrite).map_err(ZError::internal)?;
	let state = State {
		wasi: wasi.build_p1(),
		limits: StoreLimitsBuilder::new().memory_size(loaded.memory).instances(4).tables(16).memories(4).trap_on_grow_failure(false).build(),
		core: core.clone(),
		runtime: tokio::runtime::Handle::current(),
		app: loaded.app.clone(),
		task: request.task.clone(),
		answer: vec![],
	};
	let mut store = Store::new(&ENGINE, state);
	store.limiter(|state| &mut state.limits);
	store.set_fuel(loaded.fuel).map_err(ZError::internal)?;
	store.set_epoch_deadline(loaded.seconds * 1000 / TICK_MS);
	let ran = linker()?.instantiate(&mut store, &loaded.module).and_then(|instance| instance.get_typed_func::<(), ()>(&mut store, "_start")).and_then(|start| start.call(&mut store, ()));
	drop(store);
	let log: Vec<String> = String::from_utf8_lossy(&stderr.contents()).lines().filter(|line| !line.is_empty()).map(|line| line.chars().take(500).collect()).collect();
	let stopped = |status: u16, why: String| Ok(Reply { status, mime: "application/json".into(), body: encode(&json!({ "error": why })), log: log.iter().cloned().chain([why.clone()]).collect() });
	if let Err(e) = ran {
		match (e.downcast_ref::<I32Exit>(), e.downcast_ref::<Trap>()) {
			// a program that ends by saying "0" ended well
			(Some(I32Exit(0)), _) => {}
			(Some(I32Exit(code)), _) => return stopped(500, format!("{} ended with code {code}", loaded.file)),
			(_, Some(Trap::OutOfFuel)) => return stopped(503, format!("{} was stopped: it computed past its budget", loaded.file)),
			(_, Some(Trap::Interrupt)) => return stopped(504, format!("{} was stopped: it took more than {} seconds", loaded.file, loaded.seconds)),
			_ => return stopped(500, format!("{} failed: {}", loaded.file, first_line(&e))),
		}
	}
	let (status, mime, body) = parse(&stdout.contents());
	Ok(Reply { status, mime, body, log })
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn what_a_module_writes_is_read_as_headers_an_empty_line_and_a_body() {
		assert_eq!(parse(b"Status: 201 Created\nContent-Type: application/json\n\n{\"a\":1}"), (201, "application/json".into(), b"{\"a\":1}".to_vec()));
		assert_eq!(parse(b"content-type: text/plain\r\n\r\nhi\n\nthere"), (200, "text/plain".into(), b"hi\n\nthere".to_vec()));
		assert_eq!(parse(b"Content-Type: text/plain\n\n"), (200, "text/plain".into(), vec![]));
		// no header line at the start: all of it is the body
		assert_eq!(parse(b"{\"a\": 1}\n\nmore"), (200, "application/octet-stream".into(), b"{\"a\": 1}\n\nmore".to_vec()));
		assert_eq!(parse(b"just words"), (200, "application/octet-stream".into(), b"just words".to_vec()));
		assert_eq!(parse(b"Status: 9000\n\nx").0, 200, "a status that is not one is left out");
	}
}
