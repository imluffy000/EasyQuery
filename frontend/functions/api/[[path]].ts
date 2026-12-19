import postgres from 'postgres'
import { authorize, deny, type Env } from '../../worker/auth'
import { bounded, intentOf, needsApproval, plan, type Intent } from '../../worker/templates'
import type { ChatResponse, StreamEventName } from '../../src/types/api'

type Send = (event: StreamEventName, data?: unknown) => void
const labels = {
  counts: 'Order count by status',
  revenue: 'Completed revenue in INR',
  orders: 'Completed orders by ID',
}
async function turn(
  env: Env,
  ws: string,
  q: string,
  approval: string,
  send: Send,
  signal: AbortSignal,
) {
  const id = crypto.randomUUID()
  const response: ChatResponse = {
    query_id: id,
    conversation_id: id,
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
  const db = env.DB
  let intent: Intent | null = null
  const finish = async (outcome: string) => {
    await db.batch([
      db
        .prepare('INSERT INTO history VALUES(?,?,?,?,?,?)')
        .bind(id, ws, q, intent, outcome, Date.now()),
      db
        .prepare('INSERT INTO audit(workspace,event,created) VALUES(?,?,?)')
        .bind(ws, outcome, Date.now()),
    ])
    send('result', response)
    send('complete')
  }
  signal.throwIfAborted()
  let approved = false
  if (approval) {
    const prior = await db
      .prepare(
        'SELECT intent,query_key FROM history JOIN approvals USING(id,workspace) WHERE id=? AND workspace=? AND question=? AND expires>?',
      )
      .bind(approval, ws, q, Date.now())
      .first<{ intent: string; query_key: string }>()
    intent = intentOf(prior?.intent)
    if (!intent || prior?.query_key !== JSON.stringify(plan(intent))) throw Error()
    const used = await db
      .prepare('DELETE FROM approvals WHERE id=? AND workspace=? AND expires>?')
      .bind(approval, ws, Date.now())
      .run()
    if (used.meta.changes !== 1) throw Error()
    approved = true
  } else {
    send('understanding_question')
    const cap = Math.floor(Number(env.DAILY_AI_LIMIT) * 0.8)
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > 10) throw Error()
    const quota = await db
      .prepare(
        "INSERT INTO usage VALUES(date('now'),1) ON CONFLICT(day) DO UPDATE SET attempts=attempts+1 WHERE attempts<? RETURNING attempts",
      )
      .bind(cap)
      .first()
    if (!quota) throw Error()
    const output = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
      messages: [
        {
          role: 'system',
          content:
            'Return one word only. counts = count orders by status; revenue = total completed revenue in INR; orders = list completed orders in ID order. Return unknown for ambiguity, different filters or other questions.',
        },
        { role: 'user', content: q },
      ],
      max_tokens: 8,
      temperature: 0,
    })
    if (!('response' in output) || typeof output.response !== 'string') throw Error()
    intent = intentOf(output.response.trim())
    if (!intent) {
      response.awaiting_clarification = true
      response.answer =
        'Choose order counts by status, completed revenue, or a list of completed orders.'
      response.clarification = {
        question: response.answer,
        dimension: 'intent',
        allow_free_text: true,
        options: [],
      }
      send('clarification_required', response.clarification)
      return finish('clarification')
    }
  }
  signal.throwIfAborted()
  const { sql, args } = plan(intent)
  response.generated_sql = sql
  response.tables_used = ['easyquery_demo.orders']
  response.answer = labels[intent]
  const client = postgres(env.HYPERDRIVE.connectionString, {
    max: 1,
    prepare: false,
    fetch_types: false,
    connect_timeout: 4,
  })
  try {
    if (!approved) {
      send('checking_cost')
      let cost: unknown
      try {
        const [row] = await client.unsafe('EXPLAIN (FORMAT JSON) ' + sql, args)
        cost = row?.['QUERY PLAN']?.[0]?.Plan?.['Total Cost']
      } catch {
        cost = undefined
      }
      signal.throwIfAborted()
      if (needsApproval(cost)) {
        await db
          .prepare('INSERT INTO approvals VALUES(?,?,?,?)')
          .bind(id, ws, JSON.stringify(plan(intent)), Date.now() + 120000)
          .run()
        response.awaiting_confirmation = true
        response.warnings = [
          typeof cost === 'number' ? 'High estimated cost: ' + cost : 'Estimate unavailable',
        ]
        send('confirmation_required', response.warnings)
        return finish('confirmation')
      }
    }
    send('executing_query')
    const started = Date.now()
    await client.begin('read only', async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout='2s'")
      signal.throwIfAborted()
      const query = tx.unsafe(sql, args)
      const cancel = () => {
        void query.cancel()
      }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        response.result = bounded(await query, started)
        signal.throwIfAborted()
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    })
    response.executed_sql = sql
    return finish('ok')
  } finally {
    await client.end({ timeout: 1 })
  }
}

async function handle(req: Request, env: Env) {
  const path = new URL(req.url).pathname
  if (!path.startsWith('/api/v1/')) return deny(404)
  const route = path.slice(7)
  const live =
    env.DEMO_ENABLED === '1' &&
    !!env.DB &&
    !!env.HYPERDRIVE &&
    !!env.AI &&
    !!env.GITHUB_CLIENT_ID &&
    !!env.GITHUB_CLIENT_SECRET &&
    env.SITE === new URL(req.url).origin
  if (route === '/health') return Response.json({ mode: live ? 'restricted' : 'gallery' })
  if (!live) return deny(503)
  const ws = await authorize(req, env, route)
  if (typeof ws !== 'string') return ws
  if (route === '/auth/me') return Response.json({ workspace: ws })
  if (route === '/workspaces/' + ws + '/history' && req.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT question,intent,outcome,created FROM history WHERE workspace=? ORDER BY created DESC LIMIT 10',
    )
      .bind(ws)
      .all()
    return Response.json(rows.results)
  }
  if (route !== '/workspaces/' + ws + '/chat/stream' || req.method !== 'POST') return deny()
  if (
    !req.headers.get('Content-Type')?.startsWith('application/json') ||
    Number(req.headers.get('Content-Length') ?? Infinity) > 2048
  )
    return deny(413)
  const { question, approval } = await req.json<{ question: string; approval?: string }>()
  if (
    typeof question !== 'string' ||
    !question.trim() ||
    question.length > 240 ||
    (approval !== undefined && typeof approval !== 'string')
  )
    return deny(400)
  const control = new AbortController()
  req.signal.addEventListener('abort', () => control.abort(), { once: true })
  if (req.signal.aborted) return deny(400)
  const stream = new ReadableStream({
    start(controller) {
      const send: Send = (event, data = {}) => {
        if (!control.signal.aborted)
          controller.enqueue(
            new TextEncoder().encode(
              'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n',
            ),
          )
      }
      send('connected')
      void turn(env, ws, question, approval ?? '', send, control.signal)
        .catch(() => send('error', { message: 'Demo unavailable. Use the examples below.' }))
        .finally(() => {
          if (!control.signal.aborted) controller.close()
        })
    },
    cancel() {
      control.abort()
    },
  })
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
}
export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const res = await handle(request, env).catch(() => deny(503))
  res.headers.set('Cache-Control', 'no-store')
  return res
}
