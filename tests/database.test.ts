import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../electron/services/database'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fan-interactify-db-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('database', () => {
  it('stores and removes settings', () => {
    const db = openDatabase({ file: ':memory:' })
    db.setSetting('example', 'value')
    expect(db.getSetting('example')).toBe('value')
    expect(db.getAllSettings()).toEqual({ example: 'value' })

    db.deleteSetting('example')
    expect(db.getSetting('example')).toBeNull()
    db.close()
  })

  it('backs up and imports legacy user data once', () => {
    const dir = tempDir()
    const legacyFile = path.join(dir, 'userData.db')
    const legacy = new DatabaseSync(legacyFile)
    legacy.exec('CREATE TABLE userData (id TEXT PRIMARY KEY, rotation INTEGER, updateAt TEXT)')
    legacy.prepare('INSERT INTO userData (id, rotation, updateAt) VALUES (?, ?, ?)')
      .run('old-device', 1, '2025-01-01T00:00:00.000Z')
    legacy.close()

    const backupDir = path.join(dir, 'backups')
    const db = openDatabase({
      file: path.join(dir, 'current.db'),
      legacyFiles: [legacyFile],
      backupDir,
    })

    expect(db.countLegacyDevices()).toBe(1)
    const imports = db.legacyImports()
    expect(imports).toHaveLength(1)
    expect(imports[0]?.rows).toBe(1)
    expect(fs.existsSync(imports[0]!.backup)).toBe(true)

    db.close()
    const reopened = openDatabase({
      file: path.join(dir, 'current.db'),
      legacyFiles: [legacyFile],
      backupDir,
    })
    expect(reopened.legacyImports()).toHaveLength(1)
    expect(reopened.countLegacyDevices()).toBe(1)
    reopened.close()
  })

  it('ignores corrupt legacy databases', () => {
    const dir = tempDir()
    const corrupt = path.join(dir, 'userData.db')
    fs.writeFileSync(corrupt, 'not a database')

    const db = openDatabase({
      file: path.join(dir, 'current.db'),
      legacyFiles: [corrupt],
      backupDir: path.join(dir, 'backups'),
    })
    expect(db.countLegacyDevices()).toBe(0)
    const imports = db.legacyImports()
    expect(imports).toHaveLength(1)
    expect(imports[0]?.rows).toBe(0)
    db.close()
  })
})
