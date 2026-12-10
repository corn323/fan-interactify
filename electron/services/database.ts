import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface OpenDatabaseOptions {
  file: string
  legacyFiles?: string[]
  backupDir?: string
  now?: () => number
}

export interface LegacyImportResult {
  source: string
  backup: string
  rows: number
}

export interface AppDatabase {
  readonly file: string
  getSetting: (key: string) => string | null
  getAllSettings: () => Record<string, string>
  setSetting: (key: string, value: string) => void
  deleteSetting: (key: string) => void
  clearSettings: () => void
  countLegacyDevices: () => number
  clearLegacyDevices: () => number
  legacyImports: () => LegacyImportResult[]
  close: () => void
}

const SCHEMA_VERSION = 1

function migrateSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS legacy_device_data (
      device_id TEXT PRIMARY KEY,
      rotation INTEGER NOT NULL,
      updated_at TEXT,
      imported_at TEXT NOT NULL,
      source TEXT NOT NULL
    );
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS legacy_imports (
      source TEXT PRIMARY KEY,
      backup TEXT NOT NULL,
      rows INTEGER NOT NULL,
      imported_at TEXT NOT NULL
    );
  `)

  const current = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number | null }
  if ((current.version ?? 0) < SCHEMA_VERSION) {
    db.prepare('INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(SCHEMA_VERSION, new Date().toISOString())
  }
}

function copyLegacyDatabase(source: string, backupDir: string): string {
  fs.mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const base = path.basename(source, path.extname(source))
  const backup = path.join(backupDir, `${base}-${stamp}.db`)
  fs.copyFileSync(source, backup)
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(source + suffix)) {
      fs.copyFileSync(source + suffix, backup + suffix)
    }
  }
  return backup
}

interface LegacyRow {
  id?: unknown
  rotation?: unknown
  updateAt?: unknown
  upDateAt?: unknown
}

function readLegacyRows(backup: string): Array<{ id: string, rotation: number, updatedAt: string | null }> {
  let legacy: DatabaseSync | null = null
  try {
    legacy = new DatabaseSync(backup)
    const table = legacy.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) = 'userdata'
    `).get() as { name?: string } | undefined
    if (!table?.name) {
      return []
    }
    const rows = legacy.prepare(`SELECT * FROM "${table.name}"`).all() as LegacyRow[]
    const mapped: Array<{ id: string, rotation: number, updatedAt: string | null }> = []
    for (const raw of rows) {
      if (typeof raw.id !== 'string' || raw.id.length === 0) {
        continue
      }
      const rotationValue = typeof raw.rotation === 'number'
        ? raw.rotation
        : Number(raw.rotation)
      if (!Number.isFinite(rotationValue)) {
        continue
      }
      const rawDate = raw.updateAt ?? raw.upDateAt
      const updatedAt = typeof rawDate === 'string'
        ? rawDate
        : rawDate === null || rawDate === undefined
          ? null
          : String(rawDate)
      mapped.push({
        id: raw.id.slice(0, 120),
        rotation: Math.max(-1, Math.min(1, Math.trunc(rotationValue))),
        updatedAt,
      })
    }
    return mapped
  }
  catch {
    return []
  }
  finally {
    legacy?.close()
  }
}

function importLegacyFiles(db: DatabaseSync, files: string[], backupDir: string): LegacyImportResult[] {
  const results: LegacyImportResult[] = []
  const inserted = db.prepare(`
    INSERT OR REPLACE INTO legacy_device_data (device_id, rotation, updated_at, imported_at, source)
    VALUES (?, ?, ?, ?, ?)
  `)
  const mark = db.prepare(`
    INSERT OR REPLACE INTO legacy_imports (source, backup, rows, imported_at) VALUES (?, ?, ?, ?)
  `)
  const existing = new Set(
    (db.prepare('SELECT source FROM legacy_imports').all() as Array<{ source: string }>).map(row => row.source),
  )

  for (const source of files) {
    if (existing.has(source) || !fs.existsSync(source)) {
      continue
    }
    let backup = ''
    try {
      backup = copyLegacyDatabase(source, backupDir)
      const rows = readLegacyRows(backup)
      const importedAt = new Date().toISOString()
      for (const row of rows) {
        inserted.run(row.id, row.rotation, row.updatedAt, importedAt, source)
      }
      mark.run(source, backup, rows.length, importedAt)
      results.push({ source, backup, rows: rows.length })
    }
    catch {
      // A broken legacy database must not prevent the app from starting.
    }
  }
  return results
}

export function openDatabase(options: OpenDatabaseOptions): AppDatabase {
  const file = options.file
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  }
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA synchronous = NORMAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  migrateSchema(db)

  if (options.legacyFiles && options.legacyFiles.length > 0 && options.backupDir) {
    importLegacyFiles(db, options.legacyFiles, options.backupDir)
  }

  return {
    file,
    getSetting(key) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
      return row?.value ?? null
    },
    getAllSettings() {
      const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string, value: string }>
      const result: Record<string, string> = {}
      for (const row of rows) {
        result[row.key] = row.value
      }
      return result
    },
    setSetting(key, value) {
      db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, value, new Date().toISOString())
    },
    deleteSetting(key) {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key)
    },
    clearSettings() {
      db.exec('DELETE FROM settings')
    },
    countLegacyDevices() {
      const row = db.prepare('SELECT COUNT(*) AS count FROM legacy_device_data').get() as { count: number }
      return row.count
    },
    clearLegacyDevices() {
      const result = db.prepare('DELETE FROM legacy_device_data').run()
      return Number(result.changes)
    },
    legacyImports() {
      const rows = db.prepare('SELECT source, backup, rows FROM legacy_imports ORDER BY imported_at').all()
      return rows.map(row => ({
        source: String(row.source),
        backup: String(row.backup),
        rows: Number(row.rows),
      }))
    },
    close() {
      db.close()
    },
  }
}
