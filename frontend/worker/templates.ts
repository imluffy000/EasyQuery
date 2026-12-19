export const templates = {
  counts:
    'SELECT status, count(*)::int AS orders FROM easyquery_demo.orders WHERE id >= $1 GROUP BY status ORDER BY orders DESC LIMIT 101',
  revenue:
    'SELECT sum(total_amount)::bigint AS revenue_inr FROM easyquery_demo.orders WHERE status = $1 LIMIT 101',
  orders:
    'SELECT id, total_amount FROM easyquery_demo.orders WHERE status = $1 ORDER BY id LIMIT 101',
} as const
export type Intent = keyof typeof templates
export function intentOf(value: unknown): Intent | null {
  return value === 'counts' || value === 'revenue' || value === 'orders' ? value : null
}
export function plan(intent: Intent) {
  return { sql: templates[intent], args: intent === 'counts' ? [1] : ['completed'] }
}
export function needsApproval(cost: unknown) {
  return typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0 || cost > 1000
}
export function bounded(rows: Record<string, unknown>[], started: number) {
  const result = {
    columns: Object.keys(rows[0] ?? {}),
    rows: rows.slice(0, 100),
    row_count: Math.min(rows.length, 100),
    truncated: rows.length > 100,
    duration_ms: Date.now() - started,
  }
  if (new TextEncoder().encode(JSON.stringify(result)).length > 128 * 1024)
    throw Error('Result too large')
  return result
}
