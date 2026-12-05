//! What the Core must query, in SQLite (spec §4.3): each file's log of operations, events and
//! their cursors, the call log, and the Core's own records (tasks, notifications, agents, keys,
//! windows), one row each. Every write is a transaction, so nothing is half-written if the Core dies.
//!
//! The person's content is not here: files are in the folders, their documents in `.zimmo/doc/`.
//! The schema is versioned with numbered migrations; a Core that finds a newer one than it knows
//! refuses to open it.

use crate::error::{ZError, ZResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::path::Path;

/// Each entry is run once, in order, inside a transaction; never edit one that has shipped.
const MIGRATIONS: &[&str] = &[
	// 1: the first schema
	"
	CREATE TABLE ops (
		file TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, task TEXT,
		base INTEGER, note TEXT, ops TEXT NOT NULL, version BLOB NOT NULL,
		PRIMARY KEY (file, rev)
	) WITHOUT ROWID;
	CREATE INDEX ops_task ON ops (task) WHERE task IS NOT NULL;
	CREATE TABLE events (cursor INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, body TEXT NOT NULL);
	CREATE TABLE calls (
		seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT, task TEXT,
		tool TEXT NOT NULL, ok INTEGER NOT NULL, body TEXT NOT NULL
	);
	CREATE INDEX calls_task ON calls (task) WHERE task IS NOT NULL;
	CREATE INDEX calls_actor ON calls (actor, at);
	CREATE TABLE records (kind TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind, id)) WITHOUT ROWID;
	CREATE INDEX records_order ON records (kind, seq);
	CREATE TABLE kv (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
	",
];

pub struct Db {
	conn: Connection,
	seq: i64,
}

/// One entry of a file's log.
#[derive(Debug, Clone)]
pub struct Entry {
	pub rev: i64,
	pub at: i64,
	pub actor: String,
	pub task: Option<String>,
	pub base: Option<i64>,
	pub note: Option<String>,
	pub ops: Value,
	pub version: Vec<u8>,
}

impl Db {
	pub fn open(file: &Path) -> ZResult<Db> {
		let conn = Connection::open(file)?;
		conn.pragma_update(None, "journal_mode", "WAL")?;
		conn.pragma_update(None, "synchronous", "NORMAL")?;
		conn.pragma_update(None, "foreign_keys", true)?;
		let at: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
		if at as usize > MIGRATIONS.len() {
			return Err(ZError::new("internal", format!("{} was written by a newer ZimmoOS (schema {at}; this one knows {}). It is left as it is: update ZimmoOS to open it.", file.display(), MIGRATIONS.len())));
		}
		for (i, sql) in MIGRATIONS.iter().enumerate().skip(at as usize) {
			conn.execute_batch(&format!("BEGIN; {sql} PRAGMA user_version = {}; COMMIT;", i + 1))?;
		}
		let seq: i64 = conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM records", [], |r| r.get(0))?;
		Ok(Db { conn, seq })
	}

	// ── a file's log ─────────────────────────────────────────────────────────

	pub fn append(&self, file: &str, e: &Entry) -> ZResult<()> {
		self.conn.execute(
			"INSERT INTO ops (file, rev, at, actor, task, base, note, ops, version) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
			params![file, e.rev, e.at, e.actor, e.task, e.base, e.note, e.ops.to_string(), e.version],
		)?;
		Ok(())
	}

	/// The newest revision of a file, 0 when it has no log yet.
	pub fn rev(&self, file: &str) -> ZResult<i64> {
		Ok(self.conn.query_row("SELECT COALESCE(MAX(rev), 0) FROM ops WHERE file = ?1", [file], |r| r.get(0))?)
	}

	/// The entries after revision `after`, oldest first.
	pub fn entries(&self, file: &str, after: i64) -> ZResult<Vec<Entry>> {
		let mut q = self.conn.prepare_cached("SELECT rev, at, actor, task, base, note, ops, version FROM ops WHERE file = ?1 AND rev > ?2 ORDER BY rev")?;
		let rows = q.query_map(params![file, after], Self::entry)?;
		Ok(rows.collect::<Result<_, _>>()?)
	}

	pub fn entry_at(&self, file: &str, rev: i64) -> ZResult<Option<Entry>> {
		Ok(self.conn.query_row("SELECT rev, at, actor, task, base, note, ops, version FROM ops WHERE file = ?1 AND rev = ?2", params![file, rev], Self::entry).optional()?)
	}

	fn entry(r: &rusqlite::Row) -> rusqlite::Result<Entry> {
		let ops: String = r.get(6)?;
		Ok(Entry { rev: r.get(0)?, at: r.get(1)?, actor: r.get(2)?, task: r.get(3)?, base: r.get(4)?, note: r.get(5)?, ops: serde_json::from_str(&ops).unwrap_or(Value::Array(vec![])), version: r.get(7)? })
	}

	/// Forgets a file's log (a file whose first state did not fit its app is not kept at all).
	pub fn drop_log(&self, file: &str) -> ZResult<()> {
		self.conn.execute("DELETE FROM ops WHERE file = ?1", [file])?;
		Ok(())
	}

	// ── events ───────────────────────────────────────────────────────────────

	pub fn put_event(&self, cursor: i64, at: i64, kind: &str, body: &Value) -> ZResult<()> {
		self.conn.execute("INSERT INTO events (cursor, at, type, body) VALUES (?1, ?2, ?3, ?4)", params![cursor, at, kind, body.to_string()])?;
		Ok(())
	}

	/// The newest `keep` events, oldest first; older ones are dropped from the table.
	pub fn recent_events(&self, keep: i64) -> ZResult<Vec<Value>> {
		self.conn.execute("DELETE FROM events WHERE cursor <= (SELECT MAX(cursor) FROM events) - ?1", [keep])?;
		let mut q = self.conn.prepare("SELECT body FROM events ORDER BY cursor")?;
		let rows = q.query_map([], |r| r.get::<_, String>(0))?;
		Ok(rows.filter_map(|r| r.ok()).filter_map(|s| serde_json::from_str(&s).ok()).collect())
	}

	// ── the call log ─────────────────────────────────────────────────────────

	pub fn put_call(&self, id: &str, at: i64, actor: Option<&str>, task: Option<&str>, tool: &str, ok: bool, body: &Value) -> ZResult<()> {
		self.conn.execute("INSERT INTO calls (id, at, actor, task, tool, ok, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)", params![id, at, actor, task, tool, ok, body.to_string()])?;
		Ok(())
	}

	/// The newest `limit` calls that fit, oldest first.
	pub fn calls(&self, task: Option<&str>, actor: Option<&str>, since: Option<i64>, limit: i64) -> ZResult<Vec<Value>> {
		let mut q = self.conn.prepare_cached(
			"SELECT body FROM (SELECT seq, body FROM calls WHERE (?1 IS NULL OR task = ?1) AND (?2 IS NULL OR actor = ?2) AND (?3 IS NULL OR at >= ?3) ORDER BY seq DESC LIMIT ?4) ORDER BY seq",
		)?;
		let rows = q.query_map(params![task, actor, since, limit], |r| r.get::<_, String>(0))?;
		Ok(rows.filter_map(|r| r.ok()).filter_map(|s| serde_json::from_str(&s).ok()).collect())
	}

	// ── the Core's own records: one row each ─────────────────────────────────

	/// Every record of a kind, in the order they were first put.
	pub fn records(&self, kind: &str) -> ZResult<Vec<(String, Value)>> {
		let mut q = self.conn.prepare_cached("SELECT id, body FROM records WHERE kind = ?1 ORDER BY seq")?;
		let rows = q.query_map([kind], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
		Ok(rows.filter_map(|r| r.ok()).filter_map(|(id, body)| Some((id, serde_json::from_str(&body).ok()?))).collect())
	}

	/// Writes one record; a record keeps the place in the order it was first given.
	pub fn put_record(&mut self, kind: &str, id: &str, body: &Value) -> ZResult<()> {
		self.seq += 1;
		self.conn.execute("INSERT INTO records (kind, id, seq, body) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (kind, id) DO UPDATE SET body = excluded.body", params![kind, id, self.seq, body.to_string()])?;
		Ok(())
	}

	pub fn drop_record(&self, kind: &str, id: &str) -> ZResult<()> {
		self.conn.execute("DELETE FROM records WHERE kind = ?1 AND id = ?2", params![kind, id])?;
		Ok(())
	}

	pub fn get(&self, name: &str) -> Option<Value> {
		let text: Option<String> = self.conn.query_row("SELECT value FROM kv WHERE name = ?1", [name], |r| r.get(0)).optional().ok()?;
		serde_json::from_str(&text?).ok()
	}

	pub fn put(&self, name: &str, value: &Value) -> ZResult<()> {
		self.conn.execute("INSERT INTO kv (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = excluded.value", params![name, value.to_string()])?;
		Ok(())
	}
}

/// Records of one kind, held in memory in their order and written through, one row a change:
/// the Core's tasks, notifications, agents, keys and windows.
pub struct Table {
	kind: &'static str,
	pub rows: indexmap::IndexMap<String, Value>,
}

impl Table {
	pub fn load(db: &Db, kind: &'static str) -> ZResult<Table> {
		Ok(Table { kind, rows: db.records(kind)?.into_iter().collect() })
	}

	pub fn get(&self, id: &str) -> Option<&Value> {
		self.rows.get(id)
	}

	pub fn get_mut(&mut self, id: &str) -> Option<&mut Value> {
		self.rows.get_mut(id)
	}

	pub fn values(&self) -> indexmap::map::Values<'_, String, Value> {
		self.rows.values()
	}

	/// Puts a record and writes it.
	pub fn put(&mut self, db: &mut Db, id: &str, value: Value) {
		if let Err(e) = db.put_record(self.kind, id, &value) {
			eprintln!("[core] could not save {} {id}: {e}", self.kind);
		}
		self.rows.insert(id.to_string(), value);
	}

	/// Writes a record that was changed in place.
	pub fn save(&self, db: &mut Db, id: &str) {
		if let Some(value) = self.rows.get(id) {
			if let Err(e) = db.put_record(self.kind, id, value) {
				eprintln!("[core] could not save {} {id}: {e}", self.kind);
			}
		}
	}

	pub fn remove(&mut self, db: &Db, id: &str) -> Option<Value> {
		let _ = db.drop_record(self.kind, id);
		self.rows.shift_remove(id)
	}
}

// Added for conversations (agents/chats.rs): a transcript is one record an item, and one item or
// one tool's whole output is read alone.
impl Db {
	/// One record, or None.
	pub fn record(&self, kind: &str, id: &str) -> Option<Value> {
		let text: Option<String> = self.conn.query_row("SELECT body FROM records WHERE kind = ?1 AND id = ?2", params![kind, id], |r| r.get(0)).optional().ok()?;
		serde_json::from_str(&text?).ok()
	}

	/// Removes every record of a kind.
	pub fn drop_records(&self, kind: &str) -> ZResult<()> {
		self.conn.execute("DELETE FROM records WHERE kind = ?1", [kind])?;
		Ok(())
	}
}
