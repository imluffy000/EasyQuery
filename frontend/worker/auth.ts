export interface Env {
  DB: D1Database
  HYPERDRIVE: Hyperdrive
  AI: Ai
  SITE: string
  GITHUB_CLIENT_ID: string
  GITHUB_CLIENT_SECRET: string
  DEMO_ENABLED: string
  DAILY_AI_LIMIT: string
}
export const deny = (status = 403) =>
  Response.json({ error: { code: 'UNAVAILABLE', message: 'Demo access unavailable' } }, { status })
const cookie = (key: string, value: string, age: number) =>
  '__Host-' + key + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + age
function read(req: Request, key: string) {
  return req.headers
    .get('Cookie')
    ?.split('; ')
    .find((x) => x.startsWith('__Host-' + key + '='))
    ?.split('=')[1]
}
async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}
export async function authorize(req: Request, env: Env, path: string): Promise<string | Response> {
  const url = new URL(req.url)
  if (url.origin !== env.SITE || (req.method === 'POST' && req.headers.get('Origin') !== env.SITE))
    return deny()
  const callback = env.SITE + '/api/v1/auth/oauth/github/callback'
  const redirect = (location: string) =>
    new Response(null, { status: 303, headers: { location, 'Cache-Control': 'no-store' } })
  if (path === '/auth/oauth/github/start' && req.method === 'GET') {
    const state = crypto.randomUUID()
    const res = redirect(
      'https://github.com/login/oauth/authorize?' +
        new URLSearchParams({
          client_id: env.GITHUB_CLIENT_ID,
          redirect_uri: callback,
          state,
        }),
    )
    res.headers.append('Set-Cookie', cookie('state', state, 300))
    return res
  }
  if (path === '/auth/oauth/github/callback' && req.method === 'GET') {
    const code = url.searchParams.get('code')
    if (!code || !read(req, 'state') || read(req, 'state') !== url.searchParams.get('state'))
      return deny()
    const token = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: callback,
      }),
    })
    const { access_token } = await token.json<{ access_token?: string }>()
    if (!token.ok || !access_token) return deny()
    const user = await fetch('https://api.github.com/user', {
      headers: { Authorization: 'Bearer ' + access_token, 'User-Agent': 'EasyQuery-demo' },
    })
    const { id } = await user.json<{ id: number }>()
    if (!user.ok || !Number.isSafeInteger(id)) return deny()
    const ws = await env.DB.prepare(
      'SELECT workspace FROM identities WHERE github_id=? AND enabled=1',
    )
      .bind(String(id))
      .first<string>('workspace')
    if (!ws) return deny()
    const key = crypto.randomUUID()
    await env.DB.prepare('INSERT INTO sessions VALUES(?,?,?)')
      .bind(await digest(key), ws, Date.now() + 3600000)
      .run()
    const res = redirect(env.SITE + '/')
    res.headers.append('Set-Cookie', cookie('session', key, 3600))
    res.headers.append('Set-Cookie', cookie('state', '', 0))
    return res
  }
  const key = read(req, 'session')
  if (!key) return deny(401)
  const hash = await digest(key)
  if (path === '/auth/logout' && req.method === 'POST') {
    await env.DB.prepare('DELETE FROM sessions WHERE digest=?').bind(hash).run()
    return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie('session', '', 0) } })
  }
  const ws = await env.DB.prepare(
    'SELECT workspace FROM sessions JOIN identities USING(workspace) WHERE digest=? AND expires>? AND enabled=1',
  )
    .bind(hash, Date.now())
    .first<string>('workspace')
  return ws ?? deny(401)
}
