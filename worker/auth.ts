import { json, type Env } from './env'

// ---- helpers ----

const SESSION_COOKIE = 'bs_session'
const SESSION_TTL_S = 60 * 60 * 24 * 30 // 30 days
const CHALLENGE_TTL_MS = 5 * 60 * 1000

const enc = new TextEncoder()

function b64urlEncode(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(str: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (str.length % 4)) % 4)
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function sha256(data: Uint8Array<ArrayBuffer> | string): Promise<Uint8Array<ArrayBuffer>> {
  const buf = typeof data === 'string' ? enc.encode(data) : data
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf))
}

function randomToken(bytes = 32): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)))
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return null
}

function sessionCookie(value: string, maxAge: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

// ---- sessions ----

export interface User {
  id: string
  email: string
  name: string | null
  picture: string | null
}

export async function getUser(request: Request, env: Env): Promise<User | null> {
  const token = getCookie(request, SESSION_COOKIE)
  if (!token) return null
  const hash = b64urlEncode(await sha256(token))
  return env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.picture
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(hash, Date.now())
    .first<User>()
}

async function startSession(request: Request, env: Env, userId: string, body: unknown): Promise<Response> {
  const token = randomToken()
  const hash = b64urlEncode(await sha256(token))
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()).run()
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(hash, userId, Date.now() + SESSION_TTL_S * 1000)
    .run()
  const secure = new URL(request.url).protocol === 'https:'
  return json(body, 200, { 'Set-Cookie': sessionCookie(token, SESSION_TTL_S, secure) })
}

// ---- Google sign-in ----

interface GoogleTokenInfo {
  aud?: string
  iss?: string
  sub?: string
  email?: string
  email_verified?: string | boolean
  name?: string
  picture?: string
  exp?: string
}

async function verifyGoogleIdToken(idToken: string, clientId: string): Promise<GoogleTokenInfo | null> {
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
  )
  if (!res.ok) return null
  const info = (await res.json()) as GoogleTokenInfo
  if (info.aud !== clientId) return null
  if (info.iss !== 'accounts.google.com' && info.iss !== 'https://accounts.google.com') return null
  if (String(info.email_verified) !== 'true') return null
  if (!info.sub || !info.email) return null
  if (Number(info.exp) * 1000 < Date.now()) return null
  return info
}

async function handleGoogle(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_CLIENT_ID) return json({ error: 'Google sign-in is not configured' }, 501)
  const { credential } = (await request.json().catch(() => ({}))) as { credential?: string }
  if (!credential) return json({ error: 'Missing credential' }, 400)

  const info = await verifyGoogleIdToken(credential, env.GOOGLE_CLIENT_ID)
  if (!info) return json({ error: 'Invalid Google token' }, 401)

  const email = info.email!.toLowerCase()
  let user = await env.DB.prepare('SELECT id FROM users WHERE google_sub = ? OR email = ?')
    .bind(info.sub, email)
    .first<{ id: string }>()

  if (user) {
    await env.DB.prepare(
      'UPDATE users SET google_sub = ?, name = ?, picture = ? WHERE id = ?'
    )
      .bind(info.sub, info.name ?? null, info.picture ?? null, user.id)
      .run()
  } else {
    user = { id: crypto.randomUUID() }
    await env.DB.prepare(
      'INSERT INTO users (id, email, name, picture, google_sub, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(user.id, email, info.name ?? null, info.picture ?? null, info.sub, Date.now())
      .run()
  }

  return startSession(request, env, user.id, {
    user: { id: user.id, email, name: info.name ?? null, picture: info.picture ?? null },
  })
}

// ---- WebAuthn / passkeys ----

const ALG_ES256 = -7
const ALG_RS256 = -257

async function newChallenge(env: Env, purpose: 'register' | 'login', userId: string | null): Promise<string> {
  await env.DB.prepare('DELETE FROM challenges WHERE expires_at < ?').bind(Date.now()).run()
  const challenge = randomToken()
  await env.DB.prepare(
    'INSERT INTO challenges (challenge, purpose, user_id, expires_at) VALUES (?, ?, ?, ?)'
  )
    .bind(challenge, purpose, userId, Date.now() + CHALLENGE_TTL_MS)
    .run()
  return challenge
}

/** Single-use: deleting the row is what makes a challenge unreplayable. */
async function consumeChallenge(
  env: Env,
  challenge: string,
  purpose: 'register' | 'login'
): Promise<{ user_id: string | null } | null> {
  return env.DB.prepare(
    'DELETE FROM challenges WHERE challenge = ? AND purpose = ? AND expires_at > ? RETURNING user_id'
  )
    .bind(challenge, purpose, Date.now())
    .first<{ user_id: string | null }>()
}

interface ClientData {
  type: string
  challenge: string
  origin: string
}

function parseClientData(b64: string): { data: ClientData; raw: Uint8Array<ArrayBuffer> } | null {
  try {
    const raw = b64urlDecode(b64)
    const data = JSON.parse(new TextDecoder().decode(raw)) as ClientData
    return { data, raw }
  } catch {
    return null
  }
}

/** Checks rpIdHash + user-present flag; returns the signature counter. */
async function checkAuthData(authData: Uint8Array, rpId: string): Promise<number | null> {
  if (authData.length < 37) return null
  const rpIdHash = await sha256(rpId)
  if (!equalBytes(authData.slice(0, 32), rpIdHash)) return null
  if ((authData[32] & 0x01) === 0) return null // user present
  return new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false)
}

async function importPublicKey(spki: Uint8Array<ArrayBuffer>, alg: number): Promise<CryptoKey | null> {
  try {
    if (alg === ALG_ES256) {
      return await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    }
    if (alg === ALG_RS256) {
      return await crypto.subtle.importKey(
        'spki',
        spki,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      )
    }
  } catch {
    /* fallthrough */
  }
  return null
}

/** WebAuthn ES256 signatures are ASN.1 DER; WebCrypto wants raw r||s. */
function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  let i = 0
  if (der[i++] !== 0x30) return null
  if (der[i] & 0x80) i += der[i] & 0x7f
  i++
  const readInt = (): Uint8Array | null => {
    if (der[i++] !== 0x02) return null
    const len = der[i++]
    let v = der.slice(i, i + len)
    i += len
    while (v.length > 32 && v[0] === 0) v = v.slice(1)
    if (v.length > 32) return null
    const out = new Uint8Array(32)
    out.set(v, 32 - v.length)
    return out
  }
  const r = readInt()
  const s = r && readInt()
  if (!r || !s) return null
  const raw = new Uint8Array(64)
  raw.set(r, 0)
  raw.set(s, 32)
  return raw
}

async function registerOptions(request: Request, env: Env, user: User): Promise<Response> {
  const url = new URL(request.url)
  const challenge = await newChallenge(env, 'register', user.id)
  const existing = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?')
    .bind(user.id)
    .all<{ id: string; transports: string | null }>()

  return json({
    challenge,
    rp: { id: url.hostname, name: 'BookShelf' },
    user: { id: b64urlEncode(enc.encode(user.id)), name: user.email, displayName: user.name ?? user.email },
    pubKeyCredParams: [
      { type: 'public-key', alg: ALG_ES256 },
      { type: 'public-key', alg: ALG_RS256 },
    ],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
    excludeCredentials: existing.results.map((c) => ({
      type: 'public-key',
      id: c.id,
      transports: c.transports ? c.transports.split(',') : undefined,
    })),
    timeout: 60000,
    attestation: 'none',
  })
}

interface RegisterBody {
  id?: string
  label?: string
  response?: {
    clientDataJSON?: string
    authenticatorData?: string
    publicKey?: string
    publicKeyAlgorithm?: number
    transports?: string[]
  }
}

async function registerVerify(request: Request, env: Env, user: User): Promise<Response> {
  const url = new URL(request.url)
  const body = (await request.json().catch(() => ({}))) as RegisterBody
  const r = body.response
  if (!body.id || !r?.clientDataJSON || !r.authenticatorData || !r.publicKey || r.publicKeyAlgorithm === undefined) {
    return json({ error: 'Malformed registration' }, 400)
  }

  const cd = parseClientData(r.clientDataJSON)
  if (!cd || cd.data.type !== 'webauthn.create' || cd.data.origin !== url.origin) {
    return json({ error: 'Invalid client data' }, 400)
  }
  const ch = await consumeChallenge(env, cd.data.challenge, 'register')
  if (!ch || ch.user_id !== user.id) return json({ error: 'Challenge expired or invalid' }, 400)

  if ((await checkAuthData(b64urlDecode(r.authenticatorData), url.hostname)) === null) {
    return json({ error: 'Invalid authenticator data' }, 400)
  }

  const spki = b64urlDecode(r.publicKey)
  if (!(await importPublicKey(spki, r.publicKeyAlgorithm))) {
    return json({ error: 'Unsupported public key' }, 400)
  }

  const taken = await env.DB.prepare('SELECT 1 AS x FROM passkeys WHERE id = ?').bind(body.id).first()
  if (taken) return json({ error: 'Passkey already registered' }, 409)

  const label = (body.label ?? '').toString().slice(0, 60) || 'Passkey'
  await env.DB.prepare(
    `INSERT INTO passkeys (id, user_id, public_key, alg, counter, transports, label, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`
  )
    .bind(body.id, user.id, r.publicKey, r.publicKeyAlgorithm, (r.transports ?? []).join(','), label, Date.now())
    .run()

  return json({ ok: true })
}

async function loginOptions(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const challenge = await newChallenge(env, 'login', null)
  return json({ challenge, rpId: url.hostname, userVerification: 'preferred', timeout: 60000 })
}

interface LoginBody {
  id?: string
  response?: {
    clientDataJSON?: string
    authenticatorData?: string
    signature?: string
  }
}

async function loginVerify(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const body = (await request.json().catch(() => ({}))) as LoginBody
  const r = body.response
  if (!body.id || !r?.clientDataJSON || !r.authenticatorData || !r.signature) {
    return json({ error: 'Malformed assertion' }, 400)
  }
  const fail = () => json({ error: 'Passkey sign-in failed' }, 401)

  const cd = parseClientData(r.clientDataJSON)
  if (!cd || cd.data.type !== 'webauthn.get' || cd.data.origin !== url.origin) return fail()
  if (!(await consumeChallenge(env, cd.data.challenge, 'login'))) return fail()

  const cred = await env.DB.prepare(
    'SELECT id, user_id, public_key, alg, counter FROM passkeys WHERE id = ?'
  )
    .bind(body.id)
    .first<{ id: string; user_id: string; public_key: string; alg: number; counter: number }>()
  if (!cred) return fail()

  const authData = b64urlDecode(r.authenticatorData)
  const counter = await checkAuthData(authData, url.hostname)
  if (counter === null) return fail()
  if ((counter !== 0 || cred.counter !== 0) && counter <= cred.counter) return fail() // cloned authenticator

  const key = await importPublicKey(b64urlDecode(cred.public_key), cred.alg)
  if (!key) return fail()

  const clientHash = await sha256(cd.raw)
  const signed = new Uint8Array(authData.length + clientHash.length)
  signed.set(authData, 0)
  signed.set(clientHash, authData.length)

  const sig = b64urlDecode(r.signature)
  let ok = false
  try {
    if (cred.alg === ALG_ES256) {
      const raw = derToRaw(sig)
      if (!raw) return fail()
      ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, signed)
    } else {
      ok = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, sig, signed)
    }
  } catch {
    ok = false
  }
  if (!ok) return fail()

  await env.DB.prepare('UPDATE passkeys SET counter = ? WHERE id = ?').bind(counter, cred.id).run()

  const user = await env.DB.prepare('SELECT id, email, name, picture FROM users WHERE id = ?')
    .bind(cred.user_id)
    .first<User>()
  if (!user) return fail()
  return startSession(request, env, user.id, { user })
}

// ---- router ----

export async function handleAuth(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/^\/api\/auth/, '')
  const method = request.method

  // CSRF defence-in-depth on top of SameSite=Lax: mutations must be same-origin.
  if (method !== 'GET' && method !== 'HEAD' && request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Bad origin' }, 403)
  }

  if (!env.DB) return json({ error: 'Database not configured' }, 501)

  if (method === 'GET' && path === '/config') {
    return json({ googleClientId: env.GOOGLE_CLIENT_ID ?? null })
  }

  if (method === 'GET' && path === '/me') {
    const user = await getUser(request, env)
    if (!user) return json({ user: null, passkeys: [] })
    const keys = await env.DB.prepare(
      'SELECT id, label, created_at AS createdAt FROM passkeys WHERE user_id = ? ORDER BY created_at'
    )
      .bind(user.id)
      .all()
    return json({ user, passkeys: keys.results })
  }

  if (method === 'POST' && path === '/google') return handleGoogle(request, env)
  if (method === 'POST' && path === '/passkey/login/options') return loginOptions(request, env)
  if (method === 'POST' && path === '/passkey/login/verify') return loginVerify(request, env)

  if (method === 'POST' && path === '/logout') {
    const token = getCookie(request, SESSION_COOKIE)
    if (token) {
      const hash = b64urlEncode(await sha256(token))
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(hash).run()
    }
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0, url.protocol === 'https:') })
  }

  // Everything below requires a signed-in user.
  const user = await getUser(request, env)
  if (!user) return json({ error: 'Not signed in' }, 401)

  if (method === 'POST' && path === '/passkey/register/options') return registerOptions(request, env, user)
  if (method === 'POST' && path === '/passkey/register/verify') return registerVerify(request, env, user)

  const del = path.match(/^\/passkey\/([^/]+)$/)
  if (method === 'DELETE' && del) {
    await env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?')
      .bind(decodeURIComponent(del[1]), user.id)
      .run()
    return json({ ok: true })
  }

  return json({ error: 'Not found' }, 404)
}
