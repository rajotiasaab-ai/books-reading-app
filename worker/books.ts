import { getUser } from './auth'
import { json, type Env } from './env'

import { CHUNK_BYTES, MAX_PARTS, deletePart, joinParts, telegramConfigured, uploadPart, type StoredPart } from './telegram'

const MAX_META_BYTES = 16 * 1024

/** Remove a book's stored parts from both Telegram (best effort) and D1. */
async function dropParts(env: Env, userId: string, bookId: string): Promise<void> {
  const rows = await env.DB.prepare('SELECT message_id FROM book_parts WHERE user_id = ? AND book_id = ?')
    .bind(userId, bookId)
    .all<{ message_id: number }>()
  await Promise.all(rows.results.map((r) => deletePart(env, r.message_id)))
  await env.DB.prepare('DELETE FROM book_parts WHERE user_id = ? AND book_id = ?').bind(userId, bookId).run()
  await env.DB.prepare('UPDATE books SET has_file = 0 WHERE user_id = ? AND id = ?').bind(userId, bookId).run()
}

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 200
}

export async function handleBooks(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method
  if (method !== 'GET' && method !== 'HEAD' && request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Bad origin' }, 403)
  }
  if (!env.DB || !telegramConfigured(env)) return json({ error: 'Storage not configured' }, 501)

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
      await dropParts(env, user.id, id)
      await env.DB.prepare('DELETE FROM books WHERE user_id = ? AND id = ?').bind(user.id, id).run()
      await env.DB.prepare('DELETE FROM bookmarks WHERE user_id = ? AND book_id = ?').bind(user.id, id).run()
      return json({ ok: true })
    }
    return json({ error: 'Method not allowed' }, 405)
  }

  // PUT /api/books/:id/file?part=i&total=n   (one <=18 MB chunk per request)
  // GET /api/books/:id/file                  (streams all parts back, joined)
  if (sub === 'file') {
    if (method === 'PUT') {
      const owned = await env.DB.prepare('SELECT 1 AS x FROM books WHERE user_id = ? AND id = ?')
        .bind(user.id, id)
        .first()
      if (!owned) return json({ error: 'Save book metadata first' }, 404)

      const part = Number(url.searchParams.get('part'))
      const total = Number(url.searchParams.get('total'))
      if (!Number.isInteger(part) || !Number.isInteger(total) || total < 1 || total > MAX_PARTS || part < 0 || part >= total) {
        return json({ error: `Invalid part (a book can have at most ${MAX_PARTS} parts)` }, 400)
      }
      const len = Number(request.headers.get('Content-Length') ?? 0)
      if (!len || len > CHUNK_BYTES) return json({ error: 'Chunk too large' }, 413)

      const data = await request.arrayBuffer()
      if (data.byteLength > CHUNK_BYTES) return json({ error: 'Chunk too large' }, 413)

      // Starting a fresh upload: drop whatever was stored before for this book.
      if (part === 0) await dropParts(env, user.id, id)

      const stored = await uploadPart(env, data, part)
      await env.DB.prepare(
        `INSERT INTO book_parts (user_id, book_id, idx, file_id, file_unique_id, message_id, size)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, book_id, idx) DO UPDATE SET
           file_id = excluded.file_id, file_unique_id = excluded.file_unique_id,
           message_id = excluded.message_id, size = excluded.size`
      )
        .bind(user.id, id, part, stored.file_id, stored.file_unique_id, stored.message_id, stored.size)
        .run()

      const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM book_parts WHERE user_id = ? AND book_id = ?')
        .bind(user.id, id)
        .first<{ n: number }>()
      const complete = count?.n === total
      if (complete) {
        await env.DB.prepare('UPDATE books SET has_file = 1 WHERE user_id = ? AND id = ?').bind(user.id, id).run()
      }
      return json({ ok: true, complete })
    }
    if (method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT file_id, file_unique_id, message_id, size FROM book_parts WHERE user_id = ? AND book_id = ? ORDER BY idx'
      )
        .bind(user.id, id)
        .all<StoredPart>()
      if (rows.results.length === 0) return json({ error: 'File not found' }, 404)
      const size = rows.results.reduce((n, p) => n + p.size, 0)
      return new Response(joinParts(env, rows.results), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
          'Cache-Control': 'private, no-store',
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
