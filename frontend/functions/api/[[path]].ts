import { auth, fail, quota, type Env } from '../../worker/auth'
import { config, inspect, ask, PublicError } from '../../worker/query'
import { model, instruction } from '../../worker/templates'

const message = (e: unknown) =>
  e instanceof PublicError
    ? e.message
    : 'Service unavailable. Check your connection or retry later.'
async function api(req: Request, env: Env) {
  const url = new URL(req.url)
  const path = url.pathname.slice('/api/v1'.length)
  if (!url.pathname.startsWith('/api/v1/')) return fail(404, 'Unknown endpoint.')
  if (path === '/health')
    return Response.json({
      app: 'EasyQuery',
      ai: !!env.AI,
      accounts: !!env.DB,
      github: !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    })
  if (!['GET', 'POST'].includes(req.method)) return fail(405, 'Unsupported method.')
  let data: Record<string, unknown> = {}
  if (req.method === 'POST') {
    if (
      req.headers.get('Origin') !== url.origin ||
      !req.headers.get('Content-Type')?.startsWith('application/json')
    )
      return fail(403, 'Same-origin JSON required.')
    if (Number(req.headers.get('Content-Length') ?? Infinity) > 16384)
      return fail(413, 'Payload too large.')
    data = await req.json()
    if (!data || typeof data !== 'object') return fail(400, 'Invalid request.')
  }
  const user = await auth(req, env, path, data)
  if (user instanceof Response) return user
  const { id, email, organization } = user
  if (path === '/auth/me')
    return Response.json({
      id,
      email,
      full_name: email.split('@')[0],
      is_active: true,
      is_superuser: false,
    })
  if (path === '/auth/memberships')
    return Response.json([
      {
        workspace: { id, name: organization, slug: id, max_rows: 100, query_timeout_seconds: 5 },
        role: 'owner',
        permissions: ['run_expensive_query'],
      },
    ])
  if (req.method !== 'POST' || !path.startsWith('/workspaces/' + id + '/'))
    return fail(403, 'Workspace access denied.')
  const action = path.slice(('/workspaces/' + id + '/').length)
  if (
    action === 'check-ai' &&
    url.hostname === 'staging.easyquery.pages.dev' &&
    (await quota(env.DB, 'check:' + new Date().toISOString().slice(0, 10), 3))
  ) {
    const out = await env.AI.run(model, {
      messages: [
        { role: 'system', content: instruction },
        {
          role: 'user',
          content: 'Schema: pg_catalog.pg_tables.tablename:text. How many tables are there?',
        },
      ],
      max_tokens: 140,
      temperature: 0,
    })
    return Response.json({ model, result: 'response' in out ? out.response : null })
  }
  const c = config(data.connection)
  if (!(await quota(env.DB, 'db:' + id + ':' + Math.floor(Date.now() / 60000), 12)))
    return fail(429, 'Wait a minute before reconnecting.')
  if (action === 'inspect') {
    const start = Date.now()
    const rows = await inspect(env, c)
    return Response.json({ rows, latency_ms: Date.now() - start })
  }
  if (action !== 'chat/stream') return fail(404, 'Unknown endpoint.')
  const stop = new AbortController()
  if (req.signal.aborted) return fail(400, 'Cancelled.')
  req.signal.addEventListener('abort', () => stop.abort(), { once: true })
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, value: unknown = {}) => {
        if (!stop.signal.aborted)
          controller.enqueue(
            new TextEncoder().encode(
              'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n',
            ),
          )
      }
      send('connected')
      void ask(env, user, c, data, stop.signal, send)
        .then((result) => {
          send('result', result)
          send('complete')
        })
        .catch((e) => send('error', { message: message(e) }))
        .finally(() => {
          if (!stop.signal.aborted) controller.close()
        })
    },
    cancel() {
      stop.abort()
    },
  })
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
}
export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const res = await api(request, env).catch((e) =>
    fail(e instanceof PublicError ? 400 : 503, message(e)),
  )
  res.headers.set('Cache-Control', 'no-store')
  res.headers.set('Referrer-Policy', 'no-referrer')
  return res
}
