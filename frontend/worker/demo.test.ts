import { describe, expect, it } from 'vitest'
import { bounded, plan } from './templates'
import { config } from './query'
import { onRequest } from '../functions/api/[[path]]'
const columns = ['amount', 'region'].map((column_name, i) => ({
  schema_name: 'public',
  table_name: 'sales',
  column_name,
  data_type: i ? 'text' : 'int4',
}))
const query = { table: 'public.sales', op: 'sum', column: 'amount', group: 'region', limit: 100 }
const compile = (v: unknown) => plan(JSON.stringify(v), columns, 100)
describe('Cloudflare read-only analytics', () => {
  it('builds bounded, qualified SQL from schema metadata', () => {
    expect(compile(query)?.sql).toContain(
      'FROM "public"."sales" GROUP BY "region" ORDER BY value DESC NULLS LAST LIMIT 101',
    )
    expect(compile({ ...query, column: 'region' })).toBeNull()
  })
  it('rejects unknown tables, identifiers and raw model SQL', () => {
    for (const patch of [
      { op: 'delete' },
      { table: 'other.sales' },
      { column: 'bad' },
      { group: 'secret' },
      { limit: 101 },
      { sort: 'other' },
    ])
      expect(compile({ ...query, ...patch })).toBeNull()
    expect(plan('SELECT 1', columns, 100)).toBeNull()
  })
  it('binds all filter literals', () => {
    const p = compile({ ...query, where: { column: 'region', test: 'eq', value: "O'Brien" } })
    expect(p?.sql).toContain('"region" = $1')
    expect(p?.sql).not.toContain("O'Brien")
    expect(p?.args).toEqual(["O'Brien"])
  })
  it('checks probe row and bytes', () => {
    const rows = Array.from({ length: 101 }, (_, id) => ({ id }))
    expect(bounded(rows.slice(0, 100), 0).truncated).toBe(false)
    expect(bounded(rows, 0)).toMatchObject({ truncated: true, row_count: 100 })
    expect(() => bounded([{ v: '€'.repeat(50000) }], 0)).toThrow()
  })
  it('uses public managed endpoints and read-only roles only', () => {
    const c = {
      host: 'ep-valid.neon.tech',
      port: 5432,
      username: 'report',
      password: 'test',
      database_name: 'app',
      allowed_schemas: ['public'],
      read_only: true,
    }
    expect(config(c).max).toBe(100)
    for (const patch of [
      { host: 'localhost' },
      { host: 'example.org' },
      { port: 123 },
      { read_only: false },
      { allowed_schemas: ['pg_catalog'] },
    ])
      expect(() => config({ ...c, ...patch })).toThrow()
  })
  it('requires a valid session and matching origin', async () => {
    const url = 'https://easyquery.pages.dev/api/v1/auth/me'
    const call = (request: Request) => onRequest({ request, env: {} } as never)
    expect((await call(new Request(url))).status).toBe(401)
    expect((await call(new Request(url, { method: 'POST' }))).status).toBe(403)
  })
  it('does not connect when the request is cancelled', async () => {
    const { ask } = await import('./query')
    const args = [
      {},
      {},
      {},
      { question: 'count' },
      AbortSignal.abort(),
      () => {},
    ] as unknown as Parameters<typeof ask>
    await expect(ask(...args)).rejects.toThrow()
  })
})
