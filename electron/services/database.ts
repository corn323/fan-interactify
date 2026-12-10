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

export interface LegacyDeviceRow {
  id: string
  rotation: number
  updatedAt: string | null
  source: string
}

export interface LegacyImportError {
  source: string
  error: string
  failedAt: string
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
  legacyDevices: () => LegacyDeviceRow[]
  legacyImports: () => LegacyImportResult[]
  legacyImportErrors: () => LegacyImportError[]
  close: () => void
}

const SCHEMA_VERSION = 2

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

  db.exec(`
    CREATE TABLE IF NOT EXISTS legacy_import_errors (
      source TEXT PRIMARY KEY,
      error TEXT NOT NULL,
      failed_at TEXT NOT NULL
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

function normalizeColumns(row: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {}
  for (const key of Object.keys(row)) {
    normalized[key.toLowerCase()] = row[key]
  }
  return normalized
}

function readLegacyRows(backup: string): Array<{ id: string, rotation: number, updatedAt: string | null }> {
  const legacy = new DatabaseSync(backup)
  try {
    const table = legacy.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) = 'userdata'
    `).get() as { name?: string } | undefined
    if (!table?.name) {
      return []
    }
    const rows = legacy.prepare(`SELECT * FROM "${table.name}"`).all() as Array<Record<string, unknown>>
    const mapped: Array<{ id: string, rotation: number, updatedAt: string | null }> = []
    for (const raw of rows) {
      const row = normalizeColumns(raw)
      const id = row.id
      if (typeof id !== 'string' || id.length === 0) {
        continue
      }
      const rotationValue = typeof row.rotation === 'number'
        ? row.rotation
        : Number(row.rotation)
      if (!Number.isFinite(rotationValue)) {
        continue
      }
      const rawDate = row.updatedat ?? row.updateat
      const updatedAt = typeof rawDate === 'string'
        ? rawDate
        : rawDate === null || rawDate === undefined
          ? null
          : String(rawDate)
      mapped.push({
        id: id.slice(0, 120),
        rotation: Math.max(-1, Math.min(1, Math.trunc(rotationValue))),
        updatedAt,
      })
    }
    return mapped
  }
  finally {
    legacy.close()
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
  const markError = db.prepare(`
    INSERT OR REPLACE INTO legacy_import_errors (source, error, failed_at) VALUES (?, ?, ?)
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
    catch (error) {
      // A broken legacy database must not prevent the app from starting.
      const message = error instanceof Error
        ? error.message
        : String(error)
      const failedAt = new Date().toISOString()
      mark.run(source, backup, 0, failedAt)
      markError.run(source, message.slice(0, 500), failedAt)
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
    legacyDevices() {
      const rows = db.prepare(`
        SELECT device_id, rotation, updated_at, source FROM legacy_device_data ORDER BY device_id
      `).all()
      return rows.map(row => ({
        id: String(row.device_id),
        rotation: Number(row.rotation),
        updatedAt: row.updated_at === null || row.updated_at === undefined
          ? null
          : String(row.updated_at),
        source: String(row.source),
      }))
    },
    legacyImports() {
      const rows = db.prepare('SELECT source, backup, rows FROM legacy_imports ORDER BY imported_at').all()
      return rows.map(row => ({
        source: String(row.source),
        backup: String(row.backup),
        rows: Number(row.rows),
      }))
    },
    legacyImportErrors() {
      const rows = db.prepare(`
        SELECT source, error, failed_at FROM legacy_import_errors ORDER BY failed_at
      `).all()
      return rows.map(row => ({
        source: String(row.source),
        error: String(row.error),
        failedAt: String(row.failed_at),
      }))
    },
    close() {
      db.close()
    },
  }
}
