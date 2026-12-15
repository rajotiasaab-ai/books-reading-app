import dns from 'node:dns'
import net from 'node:net'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Fix Windows Node.js IPv6 Happy Eyeballs fetch timeouts
dns.setDefaultResultOrder('ipv4first')
net.setDefaultAutoSelectFamily?.(false)

const ALLOWED_HOSTS = new Set([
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
  return (
    ALLOWED_HOSTS.has(host) ||
    host.endsWith('.archive.org') ||
    host.endsWith('.gutenberg.org') ||
    host.endsWith('.pglaf.org')
  )
}

async function fetchWithSafeRedirects(initialUrl: URL, maxRedirects = 5): Promise<Response> {
  let currentUrl = initialUrl
  for (let i = 0; i <= maxRedirects; i++) {
    if (currentUrl.protocol !== 'https:' || !isAllowedHost(currentUrl.hostname)) {
      throw new Error(`Host not allowed: ${currentUrl.hostname}`)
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

  throw new Error('Too many redirects')
}

function devBookProxyPlugin(): Plugin {
  return {
    name: 'dev-book-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/proxy') && !req.url?.startsWith('/api/gutenberg')) {
          return next()
        }

        try {
          const parsed = new URL(req.url, 'http://localhost')
          const target = parsed.searchParams.get('url')
          if (!target) {
            res.statusCode = 400
            res.end('Missing url parameter')
            return
          }

          const targetUrl = new URL(target)
          if (targetUrl.protocol !== 'https:' || !isAllowedHost(targetUrl.hostname)) {
            res.statusCode = 403
            res.end(`Host not allowed: ${targetUrl.hostname}`)
            return
          }

          const upstream = await fetchWithSafeRedirects(targetUrl)

          res.statusCode = upstream.status
          const ct = upstream.headers.get('content-type')
          if (ct) res.setHeader('Content-Type', ct)
          res.setHeader('Access-Control-Allow-Origin', '*')

          const buf = Buffer.from(await upstream.arrayBuffer())
          res.end(buf)
        } catch (err) {
          res.statusCode = 502
          res.end(err instanceof Error ? err.message : 'Proxy error')
        }
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), devBookProxyPlugin()],
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  build: {
    target: 'es2022',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'pdf', test: /node_modules[\\/]pdfjs-dist[\\/]/ },
            { name: 'epub', test: /node_modules[\\/](epubjs|jszip|@xmldom)[\\/]/ },
            {
              name: 'vendor',
              test: /node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler|zustand)[\\/]/,
            },
          ],
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
})
