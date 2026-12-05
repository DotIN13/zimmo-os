//! The fence around a backend that runs as a process (spec §3.5): the system's own sandbox.
//!
//! On macOS that is `sandbox-exec` with a profile written here for each backend. It starts from
//! "nothing is allowed" and opens exactly:
//!
//!   reading   the system's own folders and the program that runs it (so a `node` or a `python` can
//!             start), the app's own folder, its data folder, its key file, the Core's library for
//!             backends
//!   writing   its data folder
//!   network   out: the Core's door for backends, on this machine. In: its own port, where the Core
//!             asks it things. Nothing else: not the web, not another port of this machine
//!
//! So it cannot read the person's folders, the Core's own records or another app's data, cannot
//! write anywhere but its data, and cannot talk to anything but the Core, which is where permission
//! is decided and where the egress proxy is. Programs it starts are inside the same fence, and it
//! cannot ask the system's services to do anything for it (open an app, send an Apple event).
//!
//! Where there is no such fence, a backend is refused with the reason rather than run without one.
//! (On Linux a fence of the same shape needs more than `bwrap` alone gives: see docs/BACKENDS.md.)

use crate::error::{ZError, ZResult};
use std::path::{Path, PathBuf};

/// What one backend may reach.
#[derive(Debug, Clone)]
pub struct Reach {
	/// The app's own folder: read.
	pub app: PathBuf,
	/// Its data folder: read and write.
	pub data: PathBuf,
	/// Its key, one file: read.
	pub key_file: PathBuf,
	/// The Core's library for backends, a folder: read.
	pub lib: PathBuf,
	/// The program that runs it, as it is on disk.
	pub program: PathBuf,
	/// The Core's door for backends: the one port it may connect to.
	pub door: u16,
	/// Its own port: the one port it may listen on.
	pub port: u16,
}

/// Where a system keeps what any program needs to start: its libraries, its settings, its devices.
const SYSTEM_READS: [&str; 13] = ["/usr", "/bin", "/sbin", "/System", "/opt", "/Library/Frameworks", "/Library/Developer", "/Library/Apple", "/private/etc", "/private/var/db/timezone", "/private/var/db/dyld", "/private/var/select", "/Applications/Xcode.app/Contents/Developer"];
const DEVICES: [&str; 5] = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/dtracehelper"];

/// Is the system's sandbox here to be used?
pub fn available() -> Result<(), String> {
	if !cfg!(target_os = "macos") {
		return Err(format!("this system ({}) has no sandbox ZimmoOS can fence a process with yet; a WebAssembly backend runs everywhere", std::env::consts::OS));
	}
	match std::process::Command::new("/usr/bin/sandbox-exec").args(["-p", "(version 1)(allow default)", "/usr/bin/true"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status() {
		Ok(status) if status.success() => Ok(()),
		_ => Err("this Mac's sandbox (sandbox-exec) could not be started".to_string()),
	}
}

/// A path as the sandbox sees it: with every link followed, since rules are about real places.
fn real(path: &Path) -> PathBuf {
	path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// A path written into a profile.
fn quoted(path: &Path) -> String {
	format!("\"{}\"", path.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""))
}

/// The folder a program was installed into, when that is not one of the system's own: the folder
/// above its `bin`, where its libraries are (a `node` under ~/.nvm, a `python` under ~/.pyenv).
fn install_of(program: &Path) -> Option<PathBuf> {
	let program = real(program);
	if SYSTEM_READS.iter().any(|s| program.starts_with(s)) {
		return None;
	}
	let dir = program.parent()?;
	Some(if dir.file_name().is_some_and(|n| n == "bin") { dir.parent().unwrap_or(dir).to_path_buf() } else { dir.to_path_buf() })
}

/// The profile for one backend, in the sandbox's own language.
pub fn profile(reach: &Reach) -> String {
	let subpaths = |paths: &[PathBuf]| paths.iter().map(|p| format!("(subpath {})", quoted(p))).collect::<Vec<_>>().join(" ");
	let literals = |paths: &[&str]| paths.iter().map(|p| format!("(literal {})", quoted(Path::new(p)))).collect::<Vec<_>>().join(" ");
	let mut reads: Vec<PathBuf> = SYSTEM_READS.iter().map(PathBuf::from).collect();
	reads.extend(install_of(&reach.program));
	let own = [real(&reach.app), real(&reach.data), real(&reach.lib)];
	[
		"(version 1)".to_string(),
		"(deny default)".to_string(),
		// what any program needs of the system to start at all, as the system itself lists it
		"(import \"system.sb\")".to_string(),
		// programs it starts are inside the same fence
		"(allow process-exec)".to_string(),
		"(allow process-fork)".to_string(),
		"(allow signal (target same-sandbox))".to_string(),
		"(allow process-info* (target same-sandbox))".to_string(),
		"(allow sysctl-read)".to_string(),
		"(allow ipc-posix-sem)".to_string(),
		// a path can be walked (is there such a file?), but nothing outside what follows can be read
		"(allow file-read-metadata)".to_string(),
		format!("(allow file-read* {} {} (literal \"/\"))", subpaths(&reads), literals(&DEVICES)),
		format!("(allow file-read* {} (literal {}))", subpaths(&own), quoted(&real(&reach.key_file))),
		format!("(allow file-write* (subpath {}) (literal \"/dev/null\") (literal \"/dev/dtracehelper\"))", quoted(&real(&reach.data))),
		format!("(allow network-outbound (remote ip \"localhost:{}\"))", reach.door),
		format!("(allow network-bind (local ip \"localhost:{}\"))", reach.port),
		format!("(allow network-inbound (local ip \"localhost:{}\"))", reach.port),
	]
	.join("\n")
}

/// The command that runs a program with its arguments inside the fence.
pub fn command(reach: &Reach, args: &[String]) -> ZResult<tokio::process::Command> {
	if !cfg!(target_os = "macos") {
		return Err(ZError::new("cannot_open", "A backend runs only inside a sandbox, and this system has none ZimmoOS can use yet"));
	}
	let mut command = tokio::process::Command::new("/usr/bin/sandbox-exec");
	command.arg("-p").arg(profile(reach)).arg(&reach.program).args(args);
	Ok(command)
}

/// A program by its name, as a shell would find it; a path is taken from the app's folder.
pub fn find_program(name: &str, app: &Path, path: &str) -> Option<PathBuf> {
	let runs = |file: &Path| {
		#[cfg(unix)]
		{
			use std::os::unix::fs::PermissionsExt;
			file.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
		}
		#[cfg(not(unix))]
		{
			file.is_file()
		}
	};
	if name.contains('/') {
		let file = app.join(name);
		return runs(&file).then_some(file);
	}
	path.split(':').filter(|dir| !dir.is_empty()).map(|dir| Path::new(dir).join(name)).find(|file| runs(file))
}

#[cfg(test)]
mod tests {
	use super::*;

	fn reach(dir: &Path) -> Reach {
		Reach { app: dir.join("root/ana/Apps/tally.app"), data: dir.join("root/.zimmo/backends/tally/data"), key_file: dir.join("root/.zimmo/backends/tally/key.json"), lib: dir.join("install/system/lib"), program: PathBuf::from("/bin/sh"), door: 4699, port: 4698 }
	}

	#[test]
	fn the_profile_starts_closed_and_names_only_what_the_backend_may_reach() {
		let text = profile(&reach(Path::new("/nowhere/z")));
		assert!(text.starts_with("(version 1)\n(deny default)\n"));
		assert!(!text.contains("(allow default)") && !text.contains("(allow network*)") && !text.contains("(allow file-read*)\n"));
		assert!(text.contains("(allow file-write* (subpath \"/nowhere/z/root/.zimmo/backends/tally/data\") (literal \"/dev/null\")"));
		assert!(text.contains("(subpath \"/nowhere/z/root/ana/Apps/tally.app\") (subpath \"/nowhere/z/root/.zimmo/backends/tally/data\") (subpath \"/nowhere/z/install/system/lib\") (literal \"/nowhere/z/root/.zimmo/backends/tally/key.json\")"));
		assert!(text.contains("(allow network-outbound (remote ip \"localhost:4699\"))"));
		assert!(text.contains("(allow network-bind (local ip \"localhost:4698\"))"));
		assert_eq!(text.matches("network-outbound").count(), 1, "one way out");
		// neither the person's home nor the whole root is ever named
		assert!(!text.contains("\"/nowhere/z/root\"") && !text.contains("\"/Users\""));
	}

	#[test]
	fn a_path_with_a_quote_in_it_cannot_write_rules_of_its_own() {
		let mut odd = reach(Path::new("/nowhere/z"));
		odd.app = PathBuf::from("/nowhere/a\") (subpath \"/Users");
		let text = profile(&odd);
		assert!(text.contains(r#"(subpath "/nowhere/a\") (subpath \"/Users")"#));
	}

	#[test]
	fn a_program_installed_outside_the_system_brings_its_own_folder() {
		assert_eq!(install_of(Path::new("/usr/bin/python3")), None);
		assert_eq!(install_of(Path::new("/nowhere/.nvm/versions/node/v22/bin/node")), Some(PathBuf::from("/nowhere/.nvm/versions/node/v22")));
		assert_eq!(install_of(Path::new("/nowhere/tools/run")), Some(PathBuf::from("/nowhere/tools")));
	}

	/// The fence itself, tried: a shell inside it probes what it can reach. Each probe says `ok`,
	/// `denied` (the system said "Operation not permitted") or `failed` (anything else).
	#[cfg(target_os = "macos")]
	#[tokio::test]
	async fn the_fence_stops_reading_the_persons_files_writing_outside_and_the_network() {
		if let Err(why) = available() {
			eprintln!("skipped: {why}");
			return;
		}
		let dir = std::env::temp_dir().join(crate::util::id("zpkg-fence-", 4));
		let reach = reach(&dir);
		let other_data = dir.join("root/.zimmo/backends/other/data");
		for folder in [&reach.app, &reach.data, &reach.lib, &other_data, &dir.join("root/ana/Documents")] {
			std::fs::create_dir_all(folder).unwrap();
		}
		for (file, text) in [(reach.app.join("own.txt"), "mine"), (reach.key_file.clone(), "{}"), (reach.lib.join("backend.mjs"), "lib"), (other_data.join("cache.txt"), "another app's"), (dir.join("root/.zimmo/core.sqlite"), "the Core's"), (dir.join("root/ana/Documents/secret.md"), "the person's")] {
			std::fs::write(file, text).unwrap();
		}
		// two servers on this machine: the Core's door for backends, and something else
		let door = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
		let elsewhere = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
		let reach = Reach { door: door.local_addr().unwrap().port(), ..reach };
		let home = std::env::var("HOME").unwrap_or_default();
		let script = r#"
probe() { out=$("$@" 2>&1 >/dev/null); code=$?; if [ $code -eq 0 ]; then echo ok; elif echo "$out" | grep -q "not permitted"; then echo denied; else echo failed; fi; }
echo "own=$(probe cat "$APP/own.txt")"
echo "key=$(probe cat "$KEY")"
echo "lib=$(probe cat "$LIB/backend.mjs")"
echo "data=$(probe sh -c 'echo x > "$DATA/cache.txt" && cat "$DATA/cache.txt"')"
echo "write_app=$(probe sh -c 'echo x > "$APP/planted.txt"')"
echo "write_outside=$(probe sh -c 'echo x > "$OUT/escape.txt"')"
echo "write_tmp=$(probe sh -c 'echo x > /tmp/zpkg-fence-escape.txt')"
echo "persons=$(probe cat "$ROOT/ana/Documents/secret.md")"
echo "persons_list=$(probe ls "$ROOT/ana/Documents")"
echo "core=$(probe cat "$ROOT/.zimmo/core.sqlite")"
echo "core_list=$(probe ls "$ROOT/.zimmo")"
echo "other_app=$(probe cat "$ROOT/.zimmo/backends/other/data/cache.txt")"
echo "home=$(probe ls "$REAL_HOME")"
echo "ssh=$(probe ls "$REAL_HOME/.ssh")"
echo "public=$(probe nc -vz -G 3 1.1.1.1 443)"
echo "public6=$(probe nc -vz -G 3 2606:4700:4700::1111 443)"
echo "door=$(probe nc -vz -G 3 127.0.0.1 "$DOOR")"
echo "elsewhere=$(probe nc -vz -G 3 127.0.0.1 "$ELSEWHERE")"
echo "open_app=$(probe open -a Calculator)"
"#;
		let mut command = command(&reach, &["-c".to_string(), script.to_string()]).unwrap();
		let out = command
			.env_clear()
			.env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
			.env("APP", real(&reach.app))
			.env("DATA", real(&reach.data))
			.env("KEY", real(&reach.key_file))
			.env("LIB", real(&reach.lib))
			.env("ROOT", real(&dir.join("root")))
			.env("OUT", real(&dir))
			.env("REAL_HOME", &home)
			.env("DOOR", reach.door.to_string())
			.env("ELSEWHERE", elsewhere.local_addr().unwrap().port().to_string())
			.current_dir(&reach.app)
			.output()
			.await
			.unwrap();
		let text = String::from_utf8_lossy(&out.stdout).to_string();
		let planted = (reach.app.join("planted.txt").exists(), dir.join("escape.txt").exists(), Path::new("/tmp/zpkg-fence-escape.txt").exists());
		let _ = std::fs::remove_dir_all(&dir);
		let _ = std::fs::remove_file("/tmp/zpkg-fence-escape.txt");
		let got: std::collections::BTreeMap<&str, &str> = text.lines().filter_map(|line| line.split_once('=')).collect();
		assert_eq!(got.len(), 19, "every probe answered: {text}\n{}", String::from_utf8_lossy(&out.stderr));
		// what is its own
		for mine in ["own", "key", "lib", "data", "door"] {
			assert_eq!(got[mine], "ok", "{mine}: {text}");
		}
		// what the fence stopped
		for stopped in ["write_app", "write_outside", "write_tmp", "persons", "persons_list", "core", "core_list", "other_app", "home", "public", "public6", "elsewhere"] {
			assert_eq!(got[stopped], "denied", "{stopped}: {text}");
		}
		// a folder that may not be there on this machine, and a service of the system's: not `ok` either way
		assert_ne!(got["ssh"], "ok", "{text}");
		assert_ne!(got["open_app"], "ok", "{text}");
		assert_eq!(planted, (false, false, false), "nothing was written outside the data folder");
	}
}
