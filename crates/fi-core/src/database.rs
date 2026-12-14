//! SQLite store (schema v2 compatible,
//! v3 additive). Legacy `userdata` import with file backup preserved.
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const SCHEMA_VERSION: i64 = 3; // v2 tables + v3 marker (additive only)

pub struct AppDatabase {
    pub file: String,
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone)]
pub struct LegacyDeviceRow {
    pub id: String,
    pub rotation: i64,
    pub updated_at: Option<String>,
    pub source: String,
}

fn migrate(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS legacy_device_data (device_id TEXT PRIMARY KEY, rotation INTEGER NOT NULL, updated_at TEXT, imported_at TEXT NOT NULL, source TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS legacy_imports (source TEXT PRIMARY KEY, backup TEXT NOT NULL, rows INTEGER NOT NULL, imported_at TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS legacy_import_errors (source TEXT PRIMARY KEY, error TEXT NOT NULL, failed_at TEXT NOT NULL);",
    )?;
    let cur: Option<i64> = db
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
            r.get(0)
        })
        .optional()?
        .flatten();
    if cur.unwrap_or(0) < SCHEMA_VERSION {
        db.execute(
            "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
            params![SCHEMA_VERSION, now_iso()],
        )?;
    }
    Ok(())
}

trait OptionalExt<T> {
    fn optional(self) -> rusqlite::Result<Option<T>>;
}
impl<T> OptionalExt<T> for rusqlite::Result<T> {
    fn optional(self) -> rusqlite::Result<Option<T>> {
        match self {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

pub fn now_iso() -> String {
    // Seconds-precision ISO8601 UTC from unix time (date math via days algorithm).
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    format_iso(secs)
}

pub fn format_iso(secs: i64) -> String {
    let (y, mo, d, h, mi, s) = civil(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.000Z")
}

fn civil(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, mi, s) = (
        (rem / 3600) as u32,
        ((rem % 3600) / 60) as u32,
        (rem % 60) as u32,
    );
    // Howard Hinnant civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d, h, mi, s)
}

fn copy_legacy_database(source: &Path, backup_dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(backup_dir)?;
    let stamp = now_iso().replace([':', '.'], "-");
    let base = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("legacy");
    let backup = backup_dir.join(format!("{base}-{stamp}.db"));
    std::fs::copy(source, &backup)?;
    for suffix in ["-wal", "-shm"] {
        let src = PathBuf::from(format!("{}{}", source.display(), suffix));
        if src.exists() {
            let dst = PathBuf::from(format!("{}{}", backup.display(), suffix));
            let _ = std::fs::copy(&src, &dst);
        }
    }
    Ok(backup)
}

fn read_legacy_rows(backup: &Path) -> rusqlite::Result<Vec<(String, i64, Option<String>)>> {
    let conn = Connection::open(backup)?;
    let table: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type='table' AND lower(name)='userdata'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let Some(table) = table else {
        return Ok(Vec::new());
    };
    let sql = format!("SELECT * FROM \"{}\"", table.replace('"', "\"\""));
    let mut stmt = conn.prepare(&sql)?;
    let cols: Vec<String> = stmt.column_names().map(|s| s.to_lowercase()).collect();
    let rows = stmt.query_map([], |row| {
        let get = |name: &str| -> Option<rusqlite::types::Value> {
            cols.iter()
                .position(|c| c == name)
                .and_then(|i| row.get::<_, rusqlite::types::Value>(i).ok())
        };
        let id = match get("id") {
            Some(rusqlite::types::Value::Text(s)) => s,
            _ => return Ok(None),
        };
        let rot = match get("rotation") {
            Some(rusqlite::types::Value::Integer(n)) => n as f64,
            Some(rusqlite::types::Value::Real(n)) => n,
            Some(rusqlite::types::Value::Text(s)) => s.parse().unwrap_or(f64::NAN),
            _ => f64::NAN,
        };
        if !id.is_empty() && rot.is_finite() {
            let updated = match get("updatedat").or_else(|| get("updateat")) {
                Some(rusqlite::types::Value::Text(s)) => Some(s),
                Some(rusqlite::types::Value::Null) | None => None,
                Some(rusqlite::types::Value::Integer(n)) => Some(n.to_string()),
                Some(rusqlite::types::Value::Real(n)) => Some(n.to_string()),
                Some(rusqlite::types::Value::Blob(b)) => {
                    Some(String::from_utf8_lossy(&b).to_string())
                }
            };
            Ok(Some((
                id.chars().take(120).collect(),
                (rot as i64).clamp(-1, 1),
                updated,
            )))
        } else {
            Ok(None)
        }
    })?;
    let mut out = Vec::new();
    for r in rows {
        if let Some(v) = r? {
            out.push(v);
        }
    }
    Ok(out)
}

fn import_legacy(
    db: &Connection,
    files: &[PathBuf],
    backup_dir: Option<&Path>,
) -> rusqlite::Result<()> {
    let Some(backup_dir) = backup_dir else {
        return Ok(());
    };
    let mut existing = std::collections::HashSet::new();
    {
        let mut stmt = db.prepare("SELECT source FROM legacy_imports")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for s in rows.flatten() {
            existing.insert(s);
        }
    }
    for source in files {
        let src_s = source.display().to_string();
        if existing.contains(&src_s) || !source.exists() {
            continue;
        }
        let mut backup_path = PathBuf::new();
        let now = now_iso();
        match copy_legacy_database(source, backup_dir).and_then(|b| {
            backup_path = b.clone();
            read_legacy_rows(&b).map_err(|e| std::io::Error::other(e.to_string()))
        }) {
            Ok(rows) => {
                for (id, rot, upd) in &rows {
                    db.execute(
                        "INSERT OR REPLACE INTO legacy_device_data (device_id, rotation, updated_at, imported_at, source) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![id, rot, upd, now, src_s],
                    )?;
                }
                db.execute(
                    "INSERT OR REPLACE INTO legacy_imports (source, backup, rows, imported_at) VALUES (?1, ?2, ?3, ?4)",
                    params![src_s, backup_path.display().to_string(), rows.len() as i64, now],
                )?;
            }
            Err(e) => {
                let msg: String = e.to_string().chars().take(500).collect();
                let _ = db.execute(
                    "INSERT OR REPLACE INTO legacy_imports (source, backup, rows, imported_at) VALUES (?1, ?2, 0, ?3)",
                    params![src_s, backup_path.display().to_string(), now],
                );
                let _ = db.execute(
                    "INSERT OR REPLACE INTO legacy_import_errors (source, error, failed_at) VALUES (?1, ?2, ?3)",
                    params![src_s, msg, now],
                );
            }
        }
    }
    Ok(())
}

impl AppDatabase {
    pub fn open(
        file: &str,
        legacy_files: &[PathBuf],
        backup_dir: Option<&Path>,
    ) -> rusqlite::Result<Self> {
        if file != ":memory:" {
            if let Some(parent) = Path::new(file).parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    rusqlite::Error::SqliteFailure(
                        rusqlite::ffi::Error::new(1),
                        Some(format!("mkdir failed: {e}")),
                    )
                })?;
            }
        }
        let conn = Connection::open(file)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
        )?;
        migrate(&conn)?;
        if !legacy_files.is_empty() {
            let _ = import_legacy(&conn, legacy_files, backup_dir);
        }
        Ok(Self {
            file: file.to_string(),
            conn: Mutex::new(conn),
        })
    }

    pub fn get_setting(&self, key: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
            r.get(0)
        })
        .optional()
        .ok()
        .flatten()
    }

    pub fn get_all_settings(&self) -> std::collections::HashMap<String, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare("SELECT key, value FROM settings") {
            Ok(s) => s,
            Err(_) => return Default::default(),
        };
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)));
        let mut out = HashMap::new();
        if let Ok(rows) = rows {
            for row in rows.flatten() {
                out.insert(row.0, row.1);
            }
        }
        out
    }

    pub fn set_setting(&self, key: &str, value: &str) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            params![key, value, now_iso()],
        );
    }

    pub fn delete_setting(&self, key: &str) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute("DELETE FROM settings WHERE key=?1", [key]);
    }

    pub fn clear_settings(&self) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute("DELETE FROM settings", []);
    }

    pub fn count_legacy_devices(&self) -> i64 {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM legacy_device_data", [], |r| r.get(0))
            .unwrap_or(0)
    }

    /// Delete only imported legacy device rows and report how many were
    /// removed. SQL errors propagate instead of being masked as `0`, so
    /// callers can distinguish "nothing to clear" from "delete failed".
    pub fn clear_legacy_devices(&self) -> rusqlite::Result<usize> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM legacy_device_data", [])
    }

    pub fn legacy_devices(&self) -> Vec<LegacyDeviceRow> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT device_id, rotation, updated_at, source FROM legacy_device_data ORDER BY device_id",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt.query_map([], |r| {
            Ok(LegacyDeviceRow {
                id: r.get(0)?,
                rotation: r.get(1)?,
                updated_at: r.get(2)?,
                source: r.get(3)?,
            })
        });
        match rows {
            Ok(rows) => rows.flatten().collect(),
            Err(_) => Vec::new(),
        }
    }
}

use std::collections::HashMap;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_roundtrip_and_schema() {
        let db = AppDatabase::open(":memory:", &[], None).unwrap();
        db.set_setting("app.settings", "{}");
        assert_eq!(db.get_setting("app.settings").as_deref(), Some("{}"));
        db.delete_setting("app.settings");
        assert!(db.get_setting("app.settings").is_none());
        let _ = format_iso(0);
        assert!(format_iso(1_700_000_000).starts_with("2023-11-14"));
    }

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "fi-core-dbtest-{name}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn max_schema_version(file: &Path) -> i64 {
        let conn = Connection::open(file).unwrap();
        conn.query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
            r.get::<_, Option<i64>>(0)
        })
        .unwrap()
        .unwrap_or(0)
    }

    #[test]
    fn file_db_wal_reopen_and_migration_idempotent() {
        let dir = temp_dir("reopen");
        let file = dir.join("fan-interactify.db");
        let file_s = file.display().to_string();
        {
            let db = AppDatabase::open(&file_s, &[], None).unwrap();
            db.set_setting("app.settings", "{\"theme\":\"dark\"}");
        }
        // WAL mode persisted on the file.
        {
            let conn = Connection::open(&file).unwrap();
            let mode: String = conn
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap();
            assert_eq!(mode, "wal");
        }
        // Reopen twice: settings survive, migration does not duplicate/corrupt.
        for _ in 0..2 {
            let db = AppDatabase::open(&file_s, &[], None).unwrap();
            assert_eq!(
                db.get_setting("app.settings").as_deref(),
                Some("{\"theme\":\"dark\"}")
            );
        }
        assert_eq!(max_schema_version(&file), SCHEMA_VERSION);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_database_remains_compatible() {
        let dir = temp_dir("v2compat");
        let file = dir.join("fan-interactify.db");
        // Build a schema-v2 database exactly as the legacy writer did.
        {
            let conn = Connection::open(&file).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
                 INSERT INTO schema_migrations VALUES (2, '2024-01-01T00:00:00.000Z');
                 INSERT INTO settings VALUES ('app.settings', '{\"legacy\":true}', '2024-01-01T00:00:00.000Z');",
            )
            .unwrap();
        }
        let file_s = file.display().to_string();
        for _ in 0..2 {
            let db = AppDatabase::open(&file_s, &[], None).unwrap();
            assert_eq!(
                db.get_setting("app.settings").as_deref(),
                Some("{\"legacy\":true}")
            );
        }
        assert_eq!(max_schema_version(&file), SCHEMA_VERSION);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_legacy_devices_success_empty_and_error() {
        let db = AppDatabase::open(":memory:", &[], None).unwrap();
        // Empty table: successful no-op reported as Ok(0).
        assert_eq!(db.clear_legacy_devices().unwrap(), 0);
        // Success: only legacy rows are deleted, settings survive.
        db.set_setting("app.settings", "{\"theme\":\"dark\"}");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO legacy_device_data (device_id, rotation, updated_at, imported_at, source) VALUES ('dev1', 1, NULL, '2024-01-01T00:00:00.000Z', 'legacy.db')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO legacy_device_data (device_id, rotation, updated_at, imported_at, source) VALUES ('dev2', -1, NULL, '2024-01-01T00:00:00.000Z', 'legacy.db')",
                [],
            )
            .unwrap();
        }
        assert_eq!(db.clear_legacy_devices().unwrap(), 2);
        assert_eq!(db.count_legacy_devices(), 0);
        assert_eq!(
            db.get_setting("app.settings").as_deref(),
            Some("{\"theme\":\"dark\"}")
        );
        // Error: dropping the table makes DELETE fail and the error must
        // propagate instead of being masked as Ok(0).
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("DROP TABLE legacy_device_data", []).unwrap();
        }
        assert!(db.clear_legacy_devices().is_err());
    }

    #[test]
    fn legacy_userdata_import_is_idempotent() {
        let dir = temp_dir("legacyimport");
        let legacy = dir.join("legacy.db");
        {
            let conn = Connection::open(&legacy).unwrap();
            conn.execute_batch(
                "CREATE TABLE userdata (id TEXT, rotation REAL, updatedAt TEXT);
                 INSERT INTO userdata VALUES ('dev1', 1, '2024-01-01T00:00:00.000Z');
                 INSERT INTO userdata VALUES ('dev2', -1, NULL);",
            )
            .unwrap();
        }
        let file = dir.join("fan-interactify.db");
        let file_s = file.display().to_string();
        let backup_dir = dir.join("backups");
        for _ in 0..2 {
            let db = AppDatabase::open(&file_s, std::slice::from_ref(&legacy), Some(&backup_dir))
                .unwrap();
            assert_eq!(db.count_legacy_devices(), 2);
            assert_eq!(db.legacy_devices().len(), 2);
        }
        let backups: Vec<_> = std::fs::read_dir(&backup_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert!(!backups.is_empty(), "legacy import must keep a backup copy");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
