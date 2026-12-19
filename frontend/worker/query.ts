import postgres from 'postgres'
import { bounded, instruction, model, plan, validName, type Column } from './templates'
import { quota, type Account, type Env } from './auth'
import type { ChatResponse, StreamEventName } from '../src/types/api'

export class PublicError extends Error {}
type Input = Record<string, unknown>
type Send = (name: StreamEventName, data?: unknown) => void
const deny = (reason: string): never => {
  throw new PublicError(reason)
}
export function config(input: unknown) {
  const d = input as Input
  const { host, port, username, password, database_name, allowed_schemas } = d ?? {}
  if (
    typeof host !== 'string' ||
    host.length > 250 ||
    !/^([a-z0-9][-a-z0-9]*\.)+(neon\.tech|supabase\.co|pooler\.supabase\.com|render\.com)$/.test(
      host,
    ) ||
    ![5432, 6543].includes(Number(port))
  )
    return deny(
      'Use a public PostgreSQL endpoint on Neon, Supabase or Render with port 5432 or 6543.',
    )
  if (
    typeof username !== 'string' ||
    !/^[a-zA-Z0-9_.-]{1,100}$/.test(username) ||
    typeof password !== 'string' ||
    !password ||
    password.length > 512 ||
    !validName(database_name) ||
    d.read_only !== true
  )
    return deny('Enter a dedicated read-only login and database name.')
  if (
    !Array.isArray(allowed_schemas) ||
    !allowed_schemas.length ||
    allowed_schemas.length > 4 ||
    !allowed_schemas.every(
      (s) => validName(s) && !/^(_|pg_|information_schema$|auth$|vault$|storage$)/i.test(s),
    )
  )
    return deny('Choose up to four application schemas.')
  return {
    host,
    port: Number(port),
    username,
    password,
    database: database_name,
    schemas: allowed_schemas as string[],
    max: Math.max(1, Math.min(100, Math.trunc(Number(d.max_rows)) || 100)),
    timeout: Math.min(5, Math.max(1, Math.trunc(Number(d.query_timeout_seconds)) || 5)),
  }
}
type Config = ReturnType<typeof config>
async function connect<T>(c: Config, fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  const client = postgres({
    host: c.host,
    port: c.port,
    username: c.username,
    password: c.password,
    database: c.database,
    ssl: true,
    max: 1,
    prepare: false,
    fetch_types: false,
    connect_timeout: 7,
    onnotice: () => {},
  })
  try {
    return (await client.begin('read only', async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = '" + c.timeout + "s'")
      await tx.unsafe('SET LOCAL search_path = pg_catalog')
      const [role] = await tx.unsafe(
        "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR has_database_privilege(current_database(),'CREATE') AS elevated FROM pg_roles WHERE rolname=current_user",
      )
      if (!role || role.elevated)
        deny('Use a dedicated read-only account without administrative privileges.')
      return fn(tx)
    })) as T
  } catch (e) {
    if (e instanceof PublicError) throw e
    return deny(
      'PostgreSQL request failed. Check TLS, host, port, permissions and the five-second query timeout.',
    )
  } finally {
    await client.end({ timeout: 1 })
  }
}
export async function inspect(c: Config) {
  return connect(c, async (tx) => {
    const rows = await tx.unsafe<Column[]>(
      `SELECT n.nspname AS schema_name,c.relname AS table_name,a.attname AS column_name,t.typname AS data_type,
 has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') OR has_schema_privilege(n.oid,'CREATE') AS writable,
 NOT a.attnotnull AS nullable, EXISTS(SELECT 1 FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary AND a.attnum=ANY(i.indkey)) AS pk
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid JOIN pg_type t ON t.oid=a.atttypid
 WHERE c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped AND has_table_privilege(c.oid,'SELECT')
 AND n.nspname IN (${c.schemas.map((_, i) => '$' + (i + 1)).join(',')}) AND t.typnamespace='pg_catalog'::regnamespace
 AND t.typname IN ('int2','int4','int8','float4','float8','numeric','varchar','text','bpchar','date','timestamp','timestamptz','bool','uuid')
 ORDER BY n.nspname,c.relname,a.attnum LIMIT 301`,
      c.schemas,
    )
    if (rows.some((r) => (r as Column & { writable: boolean }).writable))
      deny('This role can write. Use a role with SELECT only and no CREATE on the chosen schemas.')
    if (rows.length > 300) deny('Restrict the role to at most 300 visible columns.')
    if (!rows.length) deny('No supported tables visible. Check schema names and SELECT grants.')
    return Array.from(rows) as (Column & { pk: boolean; nullable: boolean })[]
  })
}
const encoder = new TextEncoder()
async function signature(key: string, data: unknown) {
  const secret = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return btoa(
    String.fromCharCode(
      ...new Uint8Array(
        await crypto.subtle.sign('HMAC', secret, encoder.encode(JSON.stringify(data))),
      ),
    ),
  )
}
export async function ask(
  env: Env,
  user: Account,
  c: Config,
  data: Input,
  signal: AbortSignal,
  send: Send,
) {
  const question = data.question
  if (typeof question !== 'string' || !question.trim() || question.length > 600)
    return deny('Ask a question of up to 600 characters.')
  const id = crypto.randomUUID()
  const response: ChatResponse = {
    conversation_id: typeof data.conversation_id === 'string' ? data.conversation_id : id,
    query_id: id,
    answer: null,
    generated_sql: null,
    executed_sql: null,
    awaiting_clarification: false,
    clarification: null,
    awaiting_confirmation: false,
    cost: null,
    result: null,
    visualization: null,
    warnings: [],
    errors: [],
    tables_used: [],
  }
  signal.throwIfAborted()
  send('retrieving_schema')
  const columns = await inspect(c)
  const schema = columns
    .map((r) => r.schema_name + '.' + r.table_name + '.' + r.column_name + ':' + r.data_type)
    .join('\n')
  if (schema.length > 10000) deny('Choose a smaller schema for live AI queries.')
  const approval = data.approval as { raw: string; expires: number; mac: string } | undefined
  let raw: string
  if (approval) {
    if (
      typeof approval.raw !== 'string' ||
      approval.expires <= Date.now() ||
      approval.mac !==
        (await signature(user.signer, [user.id, c, question, approval.raw, approval.expires]))
    )
      deny('Approval expired. Ask again.')
    raw = approval.raw
  } else {
    signal.throwIfAborted()
    send('understanding_question')
    const day = new Date().toISOString().slice(0, 10)
    if (
      !(await quota(env.DB, 'ai:' + user.id + ':' + day, 20)) ||
      !(await quota(env.DB, 'ai:' + day, Math.min(90, Number(env.DAILY_AI_LIMIT))))
    )
      deny('Free daily AI limit reached. Try again tomorrow.')
    send('generating_sql')
    const out = await env.AI.run(model, {
      messages: [
        { role: 'system', content: instruction },
        {
          role: 'user',
          content: JSON.stringify({
            schema,
            question,
            glossary: String(data.glossary ?? '').slice(0, 1500),
            clarification: String(data.clarification_answer ?? '').slice(0, 250),
          }),
        },
      ],
      temperature: 0,
      max_tokens: 170,
    })
    if (!('response' in out) || !out.response)
      return deny('The AI model is unavailable. Try again later.')
    raw = typeof out.response === 'string' ? out.response : JSON.stringify(out.response)
  }
  signal.throwIfAborted()
  send('validating_sql')
  const p = plan(raw, columns, c.max)
  if (!p) {
    response.awaiting_clarification = true
    response.clarification = {
      question:
        'Which single table, measure and optional group should I use? Try a count, sum or average.',
      dimension: 'query',
      options: [],
      allow_free_text: true,
    }
    send('clarification_required', response.clarification)
    return response
  }
  response.generated_sql = p.sql
  response.tables_used = [p.table]
  if (p.args.length) response.warnings.push('Bound filter value: ' + p.args[0])
  send('checking_cost')
  const estimate = await connect(c, async (tx) => {
    const [row] = await tx.unsafe('EXPLAIN (FORMAT JSON) ' + p.sql, p.args)
    return row?.['QUERY PLAN']?.[0]?.Plan
  }).catch(() => null)
  const cost = estimate?.['Total Cost']
  const known = typeof cost === 'number' && Number.isFinite(cost)
  const expensive = !known || cost > 10000
  response.cost = {
    estimate_available: known,
    total_cost: known ? cost : 0,
    estimated_rows: estimate?.['Plan Rows'] ?? 0,
    is_expensive: expensive,
    has_sequential_scan: false,
    warnings: [],
    scanned_relations: [p.table],
  }
  if (expensive && !approval) {
    const expires = Date.now() + 120000
    response.awaiting_confirmation = true
    send('confirmation_required', response.cost)
    return {
      ...response,
      approval: {
        raw,
        expires,
        mac: await signature(user.signer, [user.id, c, question, raw, expires]),
      },
    }
  }
  signal.throwIfAborted()
  send('executing_query')
  const started = Date.now()
  response.result = await connect(c, async (tx) => {
    signal.throwIfAborted()
    const query = tx.unsafe(p.sql, p.args)
    const cancel = () => {
      void query.cancel()
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const rows = await query
      signal.throwIfAborted()
      return bounded(
        rows.map((row) => ({ ...row })),
        started,
        p.cap,
      )
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  })
  response.executed_sql = p.sql
  const title =
    p.op + ' ' + (p.column ?? 'rows') + ' in ' + p.table + (p.group ? ' by ' + p.group : '')
  response.answer =
    title +
    ' · ' +
    (p.group || p.op === 'list'
      ? response.result.row_count + ' rows'
      : String(response.result.rows[0]?.value ?? 'No matching values'))
  response.visualization = {
    type: p.group ? 'bar' : p.op === 'list' ? 'table' : 'kpi',
    x: p.group ? 'category' : null,
    y: 'value',
    title,
    series: null,
  }
  return response
}
