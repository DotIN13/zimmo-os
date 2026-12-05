//! The cloud's mail: a confirmation, a reset, a notice of a sign-in from somewhere new.
//!
//! One sender behind one name, chosen where the cloud is run (`ZIMMO_CLOUD_MAIL`):
//!
//!   log               (the default) every mail is written to `.zimmo/mail.jsonl`, readable by this
//!                     user only, and nothing is sent. For a cloud with nobody to write to yet, and
//!                     for the suites, which read their links from that file.
//!   resend:<key>      sent through Resend's door, from `ZIMMO_CLOUD_MAIL_FROM`.
//!
//! A mail is plain words and one link. Sending never holds an answer up: it is handed off, and a
//! mail that could not be sent is said in the log.

use crate::util::now;
use serde_json::json;
use std::io::Write;
use std::path::{Path, PathBuf};

pub enum Mailer {
	Log(PathBuf),
	Resend { key: String, from: String },
}

impl Mailer {
	pub fn read(inner_dir: &Path) -> Mailer {
		let how = std::env::var("ZIMMO_CLOUD_MAIL").unwrap_or_default();
		let from = std::env::var("ZIMMO_CLOUD_MAIL_FROM").ok().filter(|f| f.contains('@'));
		match (how.trim().strip_prefix("resend:"), from) {
			(Some(key), Some(from)) if !key.is_empty() => Mailer::Resend { key: key.to_string(), from },
			_ => {
				if !how.trim().is_empty() && how.trim() != "log" {
					eprintln!("[cloud] ZIMMO_CLOUD_MAIL is not log or resend:<key> with ZIMMO_CLOUD_MAIL_FROM set: mails are written to the log");
				}
				Mailer::Log(inner_dir.join("mail.jsonl"))
			}
		}
	}

	/// Does a mail reach a mailbox, or only this machine's log?
	pub fn real(&self) -> bool {
		matches!(self, Mailer::Resend { .. })
	}

	pub fn send(&self, to: &str, subject: &str, text: &str) {
		match self {
			Mailer::Log(file) => {
				let line = json!({ "at": now(), "to": to, "subject": subject, "text": text });
				let mut options = std::fs::OpenOptions::new();
				options.create(true).append(true);
				#[cfg(unix)]
				{
					use std::os::unix::fs::OpenOptionsExt;
					options.mode(0o600);
				}
				if let Err(e) = options.open(file).and_then(|mut f| writeln!(f, "{line}")) {
					eprintln!("[cloud] a mail could not be written to the log: {e}");
				}
			}
			Mailer::Resend { key, from } => {
				let (key, body) = (key.clone(), json!({ "from": from, "to": [to], "subject": subject, "text": text }));
				tokio::spawn(async move {
					let sent = reqwest::Client::new().post("https://api.resend.com/emails").bearer_auth(key).header("content-type", "application/json").body(body.to_string()).timeout(std::time::Duration::from_secs(20)).send().await;
					match sent {
						Ok(answer) if answer.status().is_success() => {}
						Ok(answer) => eprintln!("[cloud] a mail was refused by the sender: {}", answer.status()),
						Err(e) => eprintln!("[cloud] a mail could not be sent: {}", e.without_url()),
					}
				});
			}
		}
	}
}
