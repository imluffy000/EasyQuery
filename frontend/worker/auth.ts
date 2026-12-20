export interface Env {
  DB: D1Database
  AI: Ai
  DAILY_AI_LIMIT: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  /** Hyperdrive config pointing at one Supabase database, with Supabase's CA. */
  SUPABASE?: Hyperdrive
  /** That database's pooler host, as users type it in the connection form. */
  SUPABASE_HOST?: string
  SUPABASE_USER?: string
  /** Pages secret: the same read-only login's password. */
  SUPABASE_PASSWORD?: string
}
export type Account = { id: string; email: string; organization: string; signer: string }
export function fail(status: number, message: string) {
  return Response.json({ error: { code: 'REQUEST_FAILED', message } }, { status })
}
const encoder = new TextEncoder()
const encode = (v: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(v)))
async function digest(s: string) {
  return encode(await crypto.subtle.digest('SHA-256', encoder.encode(s)))
}
async function passwordHash(s: string, salt: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(s), 'PBKDF2', false, [
    'deriveBits',
  ])
  return encode(
    await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000 },
      key,
      256,
    ),
  )
}
export async function quota(db: D1Database, bucket: string, max: number) {
  if (!Number.isSafeInteger(max) || max < 1) return false
  return !!(await db
    .prepare(
      'INSERT INTO quotas VALUES(?,1) ON CONFLICT(bucket) DO UPDATE SET n=n+1 WHERE n<? RETURNING n',
    )
    .bind(bucket, max)
    .first())
}
const cookie = (name: string, key: string, seconds: number) =>
  '__Host-' + name + '=' + key + '; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=' + seconds
function read(req: Request, name: string) {
  return req.headers
    .get('Cookie')
    ?.split(/;\s*/)
    .find((x) => x.startsWith('__Host-' + name + '='))
    ?.split('=')[1]
}
async function login(db: D1Database, id: string, oauth = false) {
  const token = crypto.randomUUID() + crypto.randomUUID()
  await db.batch([
    db.prepare('DELETE FROM logins WHERE expires<?').bind(Date.now()),
    db
      .prepare('INSERT INTO logins VALUES(?,?,?,?)')
      .bind(await digest(token), id, Date.now() + 86400000, crypto.randomUUID()),
  ])
  // The browser receives an HttpOnly cookie. Only a non-secret UI flag goes into localStorage.
  const res = oauth
    ? new Response(null, {
        status: 303,
        headers: { location: '/oauth/callback#access_token=session&refresh_token=unused' },
      })
    : Response.json({
        access_token: 'session',
        refresh_token: '',
        token_type: 'bearer',
        expires_in: 86400,
      })
  res.headers.append('Set-Cookie', cookie('session', token, 86400))
  if (oauth) res.headers.append('Set-Cookie', cookie('state', '', 0))
  return res
}
export async function auth(
  req: Request,
  env: Env,
  path: string,
  data: Record<string, unknown>,
): Promise<Response | Account> {
  const db = env.DB
  const url = new URL(req.url)
  if (req.method === 'POST' && ['/auth/register', '/auth/login'].includes(path)) {
    const bucket =
      'auth:' +
      Math.floor(Date.now() / 600000) +
      ':' +
      (await digest(req.headers.get('CF-Connecting-IP') ?? 'test'))
    if (!(await quota(db, bucket, 15)))
      return fail(429, 'Please wait ten minutes before trying again.')
    const email = String(data.email ?? '')
      .trim()
      .toLowerCase()
    const pw = data.password
    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254 ||
      email.endsWith('.invalid') ||
      typeof pw !== 'string' ||
      pw.length < 12 ||
      pw.length > 256
    )
      return fail(400, 'Use an email address and a password of 12 to 256 characters.')
    if (path === '/auth/login') {
      const row = await db
        .prepare('SELECT id,password_hash FROM accounts WHERE email=?')
        .bind(email)
        .first<{ id: string; password_hash: string }>()
      const hash = await passwordHash(String(pw), row?.id ?? crypto.randomUUID())
      if (
        !row ||
        !crypto.subtle.timingSafeEqual(encoder.encode(hash), encoder.encode(row.password_hash))
      )
        return fail(401, 'Incorrect email or password.')
      return login(db, row.id)
    }
    const id = crypto.randomUUID()
    const created = await db
      .prepare('INSERT OR IGNORE INTO accounts VALUES (?,?,?,?,?)')
      .bind(
        id,
        email,
        await passwordHash(String(pw), id),
        String(data.organization_name || 'My workspace').slice(0, 80),
        new Date().toISOString(),
      )
      .run()
    if (!created.meta.changes) return fail(409, 'Account already exists. Sign in instead.')
    return login(db, id)
  }
  if (
    path.startsWith('/auth/oauth/github/') &&
    env.GITHUB_CLIENT_ID &&
    env.GITHUB_CLIENT_SECRET &&
    url.origin === 'https://easyquery.pages.dev' &&
    req.method === 'GET'
  ) {
    const callback = url.origin + '/api/v1/auth/oauth/github/callback'
    if (path === '/auth/oauth/github/start') {
      const state = crypto.randomUUID()
      const location =
        'https://github.com/login/oauth/authorize?' +
        new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, state, redirect_uri: callback })
      return new Response(null, {
        status: 303,
        headers: { location, 'Set-Cookie': cookie('state', state, 300) },
      })
    }
    const code = url.searchParams.get('code')
    if (!code || !read(req, 'state') || read(req, 'state') !== url.searchParams.get('state'))
      return new Response(null, {
        status: 303,
        headers: { location: '/login?notice=oauth_cancelled' },
      })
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
    if (!token.ok || !access_token) return fail(401, 'GitHub authorization failed.')
    const user = await fetch('https://api.github.com/user', {
      headers: { Authorization: 'Bearer ' + access_token, 'User-Agent': 'EasyQuery' },
    })
    const { id } = await user.json<{ id: number }>()
    if (!user.ok || !Number.isSafeInteger(id)) return fail(401, 'GitHub account unavailable.')
    const email = 'github-' + id + '@github.invalid'
    await db
      .prepare('INSERT OR IGNORE INTO accounts VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(), email, '', 'GitHub workspace', new Date().toISOString())
      .run()
    const account = await db
      .prepare('SELECT id FROM accounts WHERE email=?')
      .bind(email)
      .first<string>('id')
    if (account) return login(db, account, true)
  }
  const key = read(req, 'session')
  if (!key) return fail(401, 'Please sign in.')
  const hash = await digest(key)
  if (path === '/auth/logout' && req.method === 'POST') {
    await db.prepare('DELETE FROM logins WHERE digest=?').bind(hash).run()
    return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie('session', '', 0) } })
  }
  return (
    (await db
      .prepare(
        'SELECT id,email,organization,signer FROM accounts JOIN logins ON accounts.id=logins.account WHERE digest=? AND expires>?',
      )
      .bind(hash, Date.now())
      .first<Account>()) ?? fail(401, 'Session expired.')
  )
}
