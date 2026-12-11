import type { D1Database, D1PreparedStatement, D1Result } from '../../worker/src/types'
import { DatabaseSync } from 'node:sqlite'

class FakeStatement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new FakeStatement(this.db, this.sql, values)
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.params as never[]))
    return (row ?? null) as T | null
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.sql).all(...(this.params as never[]))
    return {
      results: rows as T[],
      success: true,
      meta: { changes: 0 },
    }
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const result = this.db.prepare(this.sql).run(...(this.params as never[]))
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(result.changes),
      },
    }
  }
}

export interface FakeD1 extends D1Database {
  exec: (sql: string) => void
  query: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => T[]
  close: () => void
}

class FakeD1Database implements FakeD1 {
  private readonly db = new DatabaseSync(':memory:')

  prepare(sql: string): D1PreparedStatement {
    return new FakeStatement(this.db, sql)
  }

  async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<Array<D1Result<T>>> {
    const results: Array<D1Result<T>> = []
    this.db.exec('BEGIN')
    try {
      for (const statement of statements) {
        results.push(await (statement as FakeStatement).run<T>())
      }
      this.db.exec('COMMIT')
    }
    catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return results
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...(params as never[])) as T[]
  }

  close(): void {
    this.db.close()
  }
}

export function createFakeD1(): FakeD1 {
  return new FakeD1Database()
}
