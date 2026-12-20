import postgres from 'postgres'
import { faithful, interpret } from './intent'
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
const isSupabase = (host: string) => /(^|\.)supabase\.(co|com)$/.test(host)
const sameText = (a: string, b: string) => {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}
/**
 * Where to open the socket for this connection.
 *
 * Supabase signs its PostgreSQL certificates with its own CA, which the Workers
 * runtime does not trust and cannot be told to trust ("UnknownIssuer"). The
 * only verified path is Hyperdrive, configured with Supabase's CA. That binding
 * points at one database, so the submitted login must match it exactly, and
 * the password is checked against a Pages secret holding the same credential.
 */
export function route(env: Env, c: Config) {
  if (!isSupabase(c.host))
    return { host: c.host, port: c.port, username: c.username, password: c.password, ssl: true }
  const hd = env.SUPABASE
  if (!hd || !env.SUPABASE_HOST || !env.SUPABASE_USER || !env.SUPABASE_PASSWORD)
    return deny('Supabase connections are not enabled on this deployment.')
  if (
    c.host !== env.SUPABASE_HOST ||
    c.port !== 5432 ||
    c.username !== env.SUPABASE_USER ||
    c.database !== 'postgres' ||
    !sameText(c.password, env.SUPABASE_PASSWORD)
  )
    return deny(
      'This deployment only connects to its configured Supabase database. Check host, database, username and password.',
    )
  // Hyperdrive's local endpoint holds the verified TLS session to Supabase.
  return {
    host: hd.host,
    port: hd.port,
    username: hd.user,
    password: hd.password,
    database: hd.database,
    ssl: false,
  }
}
/** A cause the user can act on, without echoing server text. */
export function explain(e: unknown) {
  const err = e as { code?: string; message?: string }
  const text = String(err?.message ?? '')
  if (err?.code === '28P01' || err?.code === '28000') return 'Wrong username or password.'
  if (err?.code === '3D000') return 'That database does not exist.'
  if (err?.code === '57014') return 'The query took longer than the five-second limit.'
  if (err?.code === '42501') return 'This login lacks SELECT or USAGE on the chosen schemas.'
  if (/certificate|UnknownIssuer|TLS|SSL/i.test(text))
    return 'The database TLS certificate could not be verified.'
  if (/CONNECT_TIMEOUT|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|connect/i.test(text + (err?.code ?? '')))
    return 'Could not reach the database. Check the host and port.'
  return 'PostgreSQL request failed. Check host, port, permissions and the five-second query timeout.'
}
async function connect<T>(
  env: Env,
  c: Config,
  fn: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  const target = route(env, c)
  const client = postgres({
    host: target.host,
    port: target.port,
    username: target.username,
    password: target.password,
    database: target.database ?? c.database,
    ssl: target.ssl,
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
        "SELECT current_user AS login, current_database() AS db, rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR has_database_privilege(current_database(),'CREATE') AS elevated FROM pg_roles WHERE rolname=current_user",
      )
      if (!role || role.elevated)
        return deny('Use a dedicated read-only account without administrative privileges.')
      if (isSupabase(c.host) && (role.login !== c.username.split('.')[0] || role.db !== c.database))
        deny('The configured Supabase connection does not match the requested role or database.')
      return fn(tx)
    })) as T
  } catch (e) {
    if (e instanceof PublicError) throw e
    return deny(explain(e))
  } finally {
    await client.end({ timeout: 1 })
  }
}
export async function inspect(env: Env, c: Config) {
  return connect(env, c, async (tx) => {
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
  const start = Date.now()
  const columns = await inspect(env, c)
  const inspected = Date.now()
  const schema = columns
    .map((r) => r.schema_name + '.' + r.table_name + '.' + r.column_name + ':' + r.data_type)
    .join('\n')
  if (schema.length > 10000) deny('Choose a smaller schema for live AI queries.')
  const approval = data.approval as { raw: string; expires: number; mac: string } | undefined
  const intent = question + ' ' + String(data.clarification_answer ?? '').slice(0, 250)
  const direct =
    data.glossary || data.clarification_answer ? undefined : interpret(question, columns)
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
  } else if (direct !== undefined) {
    send('understanding_question')
    send('generating_sql')
    raw = direct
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
  const planned = Date.now()
  response.planner = approval
    ? 'Approved plan'
    : direct === undefined
      ? 'Workers AI'
      : 'Schema rules'
  response.timings = { schema: inspected - start, planning: planned - inspected }
  if (!p || !faithful(intent, p)) {
    response.awaiting_clarification = true
    response.clarification = {
      question:
        'I could not verify the full request against one visible table. Please restate the measure, filters and grouping using the available columns.',
      dimension: 'query',
      options: [],
      allow_free_text: true,
    }
    send('clarification_required', response.clarification)
    return response
  }
  response.generated_sql = p.sql
  response.tables_used = [p.table]
  p.args.forEach((value, i) => response.warnings.push('Bound filter $' + (i + 1) + ': ' + value))
  send('checking_cost')
  const estimate = await connect(env, c, async (tx) => {
    const [row] = await tx.unsafe('EXPLAIN (FORMAT JSON) ' + p.sql, p.args)
    return row?.['QUERY PLAN']?.[0]?.Plan
  }).catch(() => null)
  const cost = estimate?.['Total Cost']
  response.timings.cost = Date.now() - planned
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
  response.result = await connect(env, c, async (tx) => {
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
    p.op +
    ' ' +
    (p.column ?? 'rows') +
    ' in ' +
    p.table +
    (p.group ? ' by ' + p.group : '') +
    (p.filters.length
      ? ' where ' +
        p.filters
          .map((w: { column: string; test: string; value: unknown }) =>
            [w.column, w.test, w.value].join(' '),
          )
          .join(' and ')
      : '')
  response.answer =
    title +
    ' · ' +
    (p.group || p.op === 'list'
      ? response.result.row_count + ' rows'
      : String(response.result.rows[0]?.value ?? 'No matching values') +
        (p.op === 'percentage' && response.result.rows[0]?.value != null ? '%' : ''))
  response.visualization = {
    type: p.group ? 'bar' : p.op === 'list' ? 'table' : 'kpi',
    x: p.group ? 'category' : null,
    y: 'value',
    title,
    series: null,
  }
  return response
}
