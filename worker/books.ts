import { getUser } from './auth'
import { json, type Env } from './env'

const MAX_FILE_BYTES = 100 * 1024 * 1024 // Workers request body limit
const MAX_META_BYTES = 16 * 1024

function fileKey(userId: string, bookId: string): string {
  return `${userId}/${bookId}`
}

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 200
}

export async function handleBooks(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method
  if (method !== 'GET' && method !== 'HEAD' && request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Bad origin' }, 403)
  }
  if (!env.DB || !env.BOOKS) return json({ error: 'Storage not configured' }, 501)

  const user = await getUser(request, env)
  if (!user) return json({ error: 'Not signed in' }, 401)

  const parts = url.pathname.replace(/^\/api\/books\/?/, '').split('/').filter(Boolean)

  // GET /api/books
  if (parts.length === 0) {
    if (method !== 'GET') return json({ error: 'Method not allowed' }, 405)
    const rows = await env.DB.prepare('SELECT meta, has_file FROM books WHERE user_id = ?')
      .bind(user.id)
      .all<{ meta: string; has_file: number }>()
    return json({
      books: rows.results.map((r) => ({ ...JSON.parse(r.meta), hasFile: r.has_file === 1 })),
    })
  }

  const id = decodeURIComponent(parts[0])
  if (!validId(id)) return json({ error: 'Invalid book id' }, 400)
  const sub = parts[1]

  // PUT|DELETE /api/books/:id
  if (!sub) {
    if (method === 'PUT') {
      const text = await request.text()
      if (text.length > MAX_META_BYTES) return json({ error: 'Metadata too large' }, 413)
      let meta: Record<string, unknown>
      try {
        meta = JSON.parse(text)
      } catch {
        return json({ error: 'Invalid JSON' }, 400)
      }
      if (typeof meta !== 'object' || meta === null || meta.id !== id) {
        return json({ error: 'Metadata id mismatch' }, 400)
      }
      await env.DB.prepare(
        `INSERT INTO books (user_id, id, meta, has_file, updated_at) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT (user_id, id) DO UPDATE SET meta = excluded.meta, updated_at = excluded.updated_at`
      )
        .bind(user.id, id, text, Date.now())
        .run()
      return json({ ok: true })
    }
    if (method === 'DELETE') {
      await env.BOOKS.delete(fileKey(user.id, id))
      await env.DB.prepare('DELETE FROM books WHERE user_id = ? AND id = ?').bind(user.id, id).run()
      await env.DB.prepare('DELETE FROM bookmarks WHERE user_id = ? AND book_id = ?').bind(user.id, id).run()
      return json({ ok: true })
    }
    return json({ error: 'Method not allowed' }, 405)
  }

  // PUT|GET /api/books/:id/file
  if (sub === 'file') {
    if (method === 'PUT') {
      const owned = await env.DB.prepare('SELECT 1 AS x FROM books WHERE user_id = ? AND id = ?')
        .bind(user.id, id)
        .first()
      if (!owned) return json({ error: 'Save book metadata first' }, 404)

      const len = Number(request.headers.get('Content-Length') ?? 0)
      if (!len || len > MAX_FILE_BYTES) return json({ error: 'File too large (max 100 MB)' }, 413)

      await env.BOOKS.put(fileKey(user.id, id), request.body, {
        httpMetadata: { contentType: request.headers.get('Content-Type') ?? 'application/octet-stream' },
      })
      await env.DB.prepare('UPDATE books SET has_file = 1 WHERE user_id = ? AND id = ?').bind(user.id, id).run()
      return json({ ok: true })
    }
    if (method === 'GET') {
      const obj = await env.BOOKS.get(fileKey(user.id, id))
      if (!obj) return json({ error: 'File not found' }, 404)
      return new Response(obj.body, {
        headers: {
          'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
          'Content-Length': String(obj.size),
          'Cache-Control': 'private, no-store',
          ETag: obj.httpEtag,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
  }

  return json({ error: 'Not found' }, 404)
}

export async function handleBookmarks(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method
  if (method !== 'GET' && request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Bad origin' }, 403)
  }
  if (!env.DB) return json({ error: 'Storage not configured' }, 501)

  const user = await getUser(request, env)
  if (!user) return json({ error: 'Not signed in' }, 401)

  const rest = url.pathname.replace(/^\/api\/bookmarks\/?/, '')

  if (!rest) {
    if (method !== 'GET') return json({ error: 'Method not allowed' }, 405)
    const rows = await env.DB.prepare('SELECT data FROM bookmarks WHERE user_id = ?')
      .bind(user.id)
      .all<{ data: string }>()
    return json({ bookmarks: rows.results.map((r) => JSON.parse(r.data)) })
  }

  const id = decodeURIComponent(rest)
  if (!validId(id)) return json({ error: 'Invalid bookmark id' }, 400)

  if (method === 'PUT') {
    const text = await request.text()
    if (text.length > MAX_META_BYTES) return json({ error: 'Bookmark too large' }, 413)
    let b: { id?: unknown; bookId?: unknown }
    try {
      b = JSON.parse(text)
    } catch {
      return json({ error: 'Invalid JSON' }, 400)
    }
    if (!b || b.id !== id || typeof b.bookId !== 'string' || !validId(b.bookId)) {
      return json({ error: 'Invalid bookmark' }, 400)
    }
    await env.DB.prepare(
      `INSERT INTO bookmarks (user_id, id, book_id, data) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, id) DO UPDATE SET data = excluded.data`
    )
      .bind(user.id, id, b.bookId, text)
      .run()
    return json({ ok: true })
  }

  if (method === 'DELETE') {
    await env.DB.prepare('DELETE FROM bookmarks WHERE user_id = ? AND id = ?').bind(user.id, id).run()
    return json({ ok: true })
  }

  return json({ error: 'Method not allowed' }, 405)
}
