import { handleAuth } from './auth'
import { handleBooks, handleBookmarks } from './books'
import type { Env } from './env'

const EXACT_ALLOWED_HOSTS = new Set([
  'www.gutenberg.org',
  'gutenberg.org',
  'gutenberg.pglaf.org',
  'aleph.pglaf.org',
  'gutendex.com',
  'www.gutendex.com',
  'openlibrary.org',
  'www.openlibrary.org',
  'covers.openlibrary.org',
  'archive.org',
  'www.archive.org',
  'en.wikisource.org',
  'ws-export.wmcloud.org',
])

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (EXACT_ALLOWED_HOSTS.has(host)) return true
  if (host.endsWith('.archive.org')) return true
  if (host.endsWith('.gutenberg.org')) return true
  if (host.endsWith('.pglaf.org')) return true
  return false
}

const SAFE_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'etag',
  'last-modified',
]

async function fetchWithSafeRedirects(initialUrl: URL, maxRedirects = 5): Promise<Response> {
  let currentUrl = initialUrl
  for (let i = 0; i <= maxRedirects; i++) {
    if (currentUrl.protocol !== 'https:' || !isAllowedHost(currentUrl.hostname)) {
      return new Response(`Host not allowed: ${currentUrl.hostname}`, { status: 403 })
    }

    const res = await fetch(currentUrl.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(25000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) BookShelfReader/1.0',
      },
    })

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) return res
      currentUrl = new URL(location, currentUrl)
      continue
    }

    return res
  }

  return new Response('Too many redirects', { status: 502 })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname.startsWith('/api/auth/')) return handleAuth(request, env, url)
    if (url.pathname === '/api/bookmarks' || url.pathname.startsWith('/api/bookmarks/')) {
      return handleBookmarks(request, env, url)
    }
    if (url.pathname === '/api/books' || url.pathname.startsWith('/api/books/')) {
      return handleBooks(request, env, url)
    }

    if (url.pathname === '/api/proxy' || url.pathname === '/api/gutenberg') {
      const target = url.searchParams.get('url')
      if (!target) {
        return new Response('Missing url parameter', { status: 400 })
      }

      let targetUrl: URL
      try {
        targetUrl = new URL(target)
      } catch {
        return new Response('Invalid url parameter', { status: 400 })
      }

      if (targetUrl.protocol !== 'https:' || !isAllowedHost(targetUrl.hostname)) {
        return new Response(`Host not allowed: ${targetUrl.hostname}`, { status: 403 })
      }

      try {
        const upstream = await fetchWithSafeRedirects(targetUrl)

        if (!upstream.ok) {
          return new Response(`Upstream error: ${upstream.status}`, { status: upstream.status })
        }

        const headers = new Headers()
        for (const name of SAFE_RESPONSE_HEADERS) {
          const val = upstream.headers.get(name)
          if (val) headers.set(name, val)
        }
        headers.set('Access-Control-Allow-Origin', '*')
        headers.set('Cache-Control', 'public, max-age=3600')

        return new Response(upstream.body, {
          status: upstream.status,
          headers,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Upstream fetch failed'
        return new Response(`Proxy error: ${message}`, { status: 504 })
      }
    }

    return env.ASSETS.fetch(request)
  },
}
