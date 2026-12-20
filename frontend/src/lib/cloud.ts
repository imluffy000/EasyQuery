import type {
  ChatResponse,
  DatabaseConnection,
  SchemaTree,
  QueryRecord,
  SavedQuery,
  GlossaryTerm,
} from '@/types/api'
export const cloud = import.meta.env.VITE_CLOUDFLARE === '1'
type Row = {
  schema_name: string
  table_name: string
  column_name: string
  data_type: string
  pk: boolean
  nullable: boolean
}
type Entry = { connection: DatabaseConnection & { password: string }; tree: SchemaTree }
const entries = new Map<string, Entry>()
const history: QueryRecord[] = []
let owner = ''
export function resetCloud() {
  entries.clear()
  history.length = 0
  owner = ''
}
export function connection(id: string) {
  return entries.get(id)?.connection
}
export function track(body: { question: string; database_id: string }, response: ChatResponse) {
  history.unshift({
    id: response.query_id,
    question: body.question,
    database_id: body.database_id,
    generated_sql: response.generated_sql,
    executed_sql: response.executed_sql,
    status: response.awaiting_confirmation
      ? 'needs_confirmation'
      : response.awaiting_clarification
        ? 'needs_clarification'
        : response.errors.length
          ? 'failed'
          : 'success',
    error_code: null,
    error_message: null,
    row_count: response.result?.row_count ?? null,
    duration_ms: response.result?.duration_ms ?? null,
    was_blocked: false,
    required_clarification: response.awaiting_clarification,
    tables_used: response.tables_used,
    assumptions: [],
    retry_count: 0,
    cost_usd: 0,
    model: response.planner ?? 'Workers AI',
    created_at: new Date().toISOString(),
  })
  if (history.length > 100) history.pop()
}
function publicInfo(c: Entry['connection']) {
  const { password, ...info } = c
  void password
  return info
}
function tree(id: string, rows: Row[]): SchemaTree {
  const names = [...new Set(rows.map((r) => r.schema_name))]
  return {
    database_id: id,
    last_synced_at: new Date().toISOString(),
    schema_version: 1,
    schemas: names.map((name) => {
      const cols = rows.filter((r) => r.schema_name === name)
      return {
        name,
        tables: [...new Set(cols.map((r) => r.table_name))].map((table) => {
          const fields = cols.filter((r) => r.table_name === table)
          return {
            name: table,
            kind: 'table',
            description: '',
            estimated_rows: null,
            column_count: fields.length,
            foreign_keys: [],
            indexes: [],
            columns: fields.map((r) => ({
              name: r.column_name,
              data_type: r.data_type,
              nullable: r.nullable,
              is_primary_key: r.pk,
              is_unique: false,
              comment: null,
              sensitivity: 'none',
            })),
          }
        }),
      }
    }),
  }
}
function analytics(days: number) {
  const list = history.filter((h) => Date.parse(h.created_at) > Date.now() - days * 86400000)
  const times = list.flatMap((h) => h.duration_ms == null ? [] : [h.duration_ms]).sort((a, b) => a - b)
  const counts: Record<string, number> = {},
    tables: Record<string, number> = {},
    daily: Record<string, number> = {}
  for (const h of list) {
    const day = h.created_at.slice(0, 10)
    daily[day] = (daily[day] ?? 0) + 1
    counts[h.status] = (counts[h.status] ?? 0) + 1
    for (const t of h.tables_used) tables[t] = (tables[t] ?? 0) + 1
  }
  const n = list.length || 1
  return {
    summary: {
      queries_today: daily[new Date().toISOString().slice(0, 10)] ?? 0,
      success_rate: Math.round((100 * (counts.success ?? 0)) / n),
      avg_latency_ms: times.reduce((a, b) => a + b, 0) / (times.length || 1),
      p95_latency_ms: times[Math.ceil(times.length * 0.95) - 1] ?? 0,
      avg_llm_latency_ms: 0,
      llm_cost_usd: 0,
      clarification_rate: Math.round((100 * (counts.needs_clarification ?? 0)) / n),
      correction_rate: 0,
      blocked_count: 0,
      timeout_count: 0,
      error_count: counts.failed ?? 0,
    },
    query_volume: Object.entries(daily)
      .reverse()
      .map(([bucket, value]) => ({ bucket, value })),
    latency_distribution: times.length
      ? [
          { bucket: '<1s', value: times.filter((t) => t < 1000).length },
          { bucket: '≥1s', value: times.filter((t) => t >= 1000).length },
        ]
      : [],
    status_breakdown: counts,
    top_tables: Object.entries(tables).map(([table, count]) => ({ table, count })),
  }
}
export async function cloudRequest(
  path: string,
  init: RequestInit,
  inspect: (ws: string, connection: unknown) => Promise<{ rows: Row[]; latency_ms: number }>,
) {
  const url = new URL(path, location.origin)
  const [, , ws, resource, id, action, term] = url.pathname.split('/')
  if (!ws) throw Error('Missing workspace.')
  if (owner !== ws) {
    resetCloud()
    owner = ws
  }
  const data = typeof init.body === 'string' ? JSON.parse(init.body) : {}
  const now = new Date().toISOString()
  const method = init.method ?? 'GET'
  if (resource === 'history') {
    const q = url.searchParams.get('search')?.toLowerCase(),
      status = url.searchParams.get('status')
    return history
      .filter(
        (h) => (!q || h.question.toLowerCase().includes(q)) && (!status || h.status === status),
      )
      .slice(0, Number(url.searchParams.get('limit') ?? 100))
  }
  if (resource === 'queries') return history.find((r) => r.id === id)
  if (resource === 'analytics') return analytics(Number(url.searchParams.get('days') ?? 7))
  if (resource === 'saved-queries' || action === 'glossary') {
    const key = 'easyquery:' + ws + ':' + (action === 'glossary' ? 'glossary:' + id : 'saved')
    const storage = action === 'glossary' ? sessionStorage : localStorage
    const saved: (SavedQuery | GlossaryTerm)[] = JSON.parse(storage.getItem(key) ?? '[]')
    if (method === 'GET') return saved
    if (method === 'DELETE') {
      storage.setItem(key, JSON.stringify(saved.filter((s) => s.id !== (term ?? id))))
      return
    }
    const item = {
      ...data,
      id: crypto.randomUUID(),
      created_at: now,
      run_count: 0,
      last_run_at: null,
    }
    storage.setItem(key, JSON.stringify([item, ...saved].slice(0, 100)))
    return item
  }
  if (resource !== 'databases') throw Error('Unsupported operation.')
  if (!id && method === 'GET') return [...entries.values()].map((e) => publicInfo(e.connection))
  if (id && method === 'DELETE') {
    entries.delete(id)
    return
  }
  const entry = id ? entries.get(id) : undefined
  if (id && id !== 'test' && !entry) throw Error('Reconnect the database for this tab.')
  if (method === 'GET' && entry)
    return action === 'schema' ? entry.tree : publicInfo(entry.connection)
  const c = entry?.connection ?? data
  const { rows, latency_ms } = await inspect(ws, c)
  if (action === 'test' || id === 'test')
    return {
      ok: true,
      message: 'Read-only connection verified.',
      latency_ms,
      is_read_only_role: true,
    }
  const databaseId = id ?? crypto.randomUUID()
  const schema = tree(databaseId, rows)
  const db = {
    ...c,
    id: databaseId,
    status: 'connected',
    last_tested_at: now,
    last_synced_at: now,
    created_at: c.created_at ?? now,
    schema_version: 1,
  }
  entries.set(databaseId, { connection: db, tree: schema })
  if (action === 'sync-schema')
    return {
      tables: schema.schemas.reduce((n, s) => n + s.tables.length, 0),
      columns: rows.length,
      schema_changed: true,
      schema_version: 1,
      synced_at: now,
    }
  return publicInfo(db)
}
