import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { describe, expect, it } from 'vitest'
import { createFakeD1 } from './helpers/fakeD1'

function migration(name: string): string {
  return fs.readFileSync(path.join(process.cwd(), 'worker', 'migrations', name), 'utf8')
}

describe('worker migrations', () => {
  it('keeps existing sessions when adding provisioning recovery columns', async () => {
    const db = createFakeD1()
    db.exec(migration('0001_init.sql'))
    const id = 'c'.repeat(32)
    await db.prepare(`
      INSERT INTO sessions (id, tunnel_id, hostname, secret_hash, status, created_at, expires_at)
      VALUES (?1, 'tunnel-old', 'fi-old.tunnel.test', 'hash', 'active', 1000, 2000)
    `).bind(id).run()

    db.exec(migration('0002_tunnel_provisioning.sql'))

    const row = db.query<{ tunnel_id: string, tunnel_name: string, status: string }>(
      'SELECT tunnel_id, tunnel_name, status FROM sessions',
    )[0]
    expect(row).toEqual({
      tunnel_id: 'tunnel-old',
      tunnel_name: `fan-interactify-${id}`,
      status: 'active',
    })
    expect(db.query<{ active: number }>('SELECT active FROM quota_state')[0]?.active).toBe(0)
    db.close()
  })
})
