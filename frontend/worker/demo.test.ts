import { describe, it, expect, vi } from 'vitest'
import { bounded, intentOf, needsApproval, plan } from './templates'
import { onRequest } from '../functions/api/[[path]]'

const origin = 'https://test.pages.dev'
function call(
  route: string,
  settings: Record<string, unknown> = {},
  session = true,
  aborted = false,
) {
  const token = session ? { Cookie: '__Host-session=fake' } : {}
  const request = new Request(origin + '/api/v1/' + route, {
    method: 'POST',
    body: JSON.stringify({ question: 'orders?' }),
    headers: {
      ...token,
      Origin: origin,
      'Content-Type': 'application/json',
      'Content-Length': '22',
    } as HeadersInit,
    signal: aborted ? AbortSignal.abort() : undefined,
  })
  const db = {
    prepare: (s: string) => ({
      bind: () => ({ first: () => (s.startsWith('SELECT workspace') ? 'demo' : { attempts: 1 }) }),
    }),
    batch: vi.fn(),
  }
  const env = {
    SITE: origin,
    DEMO_ENABLED: '1',
    GITHUB_CLIENT_ID: 'test',
    GITHUB_CLIENT_SECRET: 'test',
    DB: db,
    HYPERDRIVE: {},
    AI: { run: async () => ({ response: 'unknown' }) },
    DAILY_AI_LIMIT: '10',
    ...settings,
  }
  return onRequest({ request, env } as never)
}
const route = 'workspaces/demo/chat/stream'
describe('guarded demo', () => {
  it('keeps the probe outside the result', () => {
    const rows = Array.from({ length: 101 }, (_, id) => ({ id }))
    expect(bounded(rows.slice(0, 100), 0).truncated).toBe(false)
    expect(bounded(rows, 0)).toMatchObject({ row_count: 100, truncated: true })
    expect(bounded(rows, 0).rows).toHaveLength(100)
    expect(() => bounded([{ v: '€'.repeat(50000) }], 0)).toThrow()
  })
  it('only selects closed templates', () => {
    expect(intentOf('SELECT 1')).toBeNull()
    expect(intentOf('constructor')).toBeNull()
    expect(plan('orders').args).toEqual(['completed'])
    expect(plan('counts').sql).toContain('LIMIT 101')
  })
  it('requires confirmation on failed or expensive estimates', () => {
    for (const cost of [null, undefined, NaN, '0', 1001]) expect(needsApproval(cost)).toBe(true)
    expect(needsApproval(1000)).toBe(false)
  })
  it('denies missing sessions and other workspaces', async () => {
    expect((await call(route, {}, false)).status).toBe(401)
    expect((await call('workspaces/other/chat/stream')).status).toBe(403)
    expect((await call('workspaces/demo/databases')).status).toBe(403)
    expect((await call(route, { DEMO_ENABLED: '0' })).status).toBe(503)
  })
  it('does not run cancelled requests', async () => {
    const run = vi.fn()
    expect((await call(route, { AI: { run } }, true, true)).status).toBe(400)
    expect(run).not.toHaveBeenCalled()
  })
  it('streams clarification on ambiguity', async () => {
    expect(await (await call(route)).text()).toContain('event: clarification_required')
  })
  it('fails closed on outages and exhausted budget', async () => {
    const run = vi.fn().mockRejectedValue(Error('private error'))
    const body = await (await call(route, { AI: { run } })).text()
    expect(body).toContain('event: error')
    expect(body).not.toContain('private error')
    expect(await (await call(route, { AI: { run }, DAILY_AI_LIMIT: '0' })).text()).toContain(
      'event: error',
    )
    expect(run).toHaveBeenCalledTimes(1)
  })
})
