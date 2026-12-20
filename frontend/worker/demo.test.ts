import { describe, expect, it } from 'vitest'
import { bounded, plan } from './templates'
import { config, explain, route } from './query'
import type { Env } from './auth'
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
  describe('Supabase through Hyperdrive', () => {
    const pooler = 'aws-1-eu-west-1.pooler.supabase.com'
    const form = {
      host: pooler,
      port: 5432,
      username: 'reader.ref',
      password: 'right-password',
      database_name: 'postgres',
      allowed_schemas: ['demo'],
      read_only: true,
    }
    const hd = {
      host: 'hd.local',
      port: 5432,
      user: 'proxy',
      password: 'rnd',
      database: 'postgres',
    }
    const env = {
      SUPABASE: hd,
      SUPABASE_HOST: pooler,
      SUPABASE_USER: 'reader.ref',
      SUPABASE_PASSWORD: 'right-password',
    } as unknown as Env
    const c = config(form)

    it('routes the configured database through Hyperdrive without client TLS', () => {
      expect(route(env, c)).toEqual({
        host: 'hd.local',
        port: 5432,
        username: 'proxy',
        database: 'postgres',
        password: 'rnd',
        ssl: false,
      })
    })
    it('keeps verified TLS for other providers', () => {
      const neon = config({ ...form, host: 'ep-x.neon.tech' })
      expect(route(env, neon)).toMatchObject({ host: 'ep-x.neon.tech', ssl: true })
    })
    it('refuses Supabase when Hyperdrive is not configured', () => {
      expect(() => route({} as Env, c)).toThrow(/not enabled/)
    })
    it('refuses any other Supabase login or a wrong password', () => {
      for (const patch of [
        { password: 'wrong-password' },
        { port: 6543 },
        { password: 'right-passwor' },
        { username: 'postgres.ref' },
        { host: 'db.other.supabase.co' },
        { database_name: 'other' },
      ])
        expect(() => route(env, config({ ...form, ...patch }))).toThrow(/only connects/)
    })
    it('names actionable failures without echoing server text', () => {
      expect(explain({ code: '28P01', message: 'secret detail' })).toBe(
        'Wrong username or password.',
      )
      expect(
        explain(new Error('TLS handshake failed: invalid peer certificate: UnknownIssuer')),
      ).toMatch(/certificate/)
      expect(explain({ code: 'CONNECT_TIMEOUT' })).toMatch(/reach/)
      expect(explain(new Error('anything else'))).not.toContain('anything')
    })
  })
})
