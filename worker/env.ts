// Minimal local typings so the worker needn't depend on @cloudflare/workers-types.
export interface D1Result<T> {
  results: T[]
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>
  run(): Promise<unknown>
}
export interface D1Database {
  prepare(query: string): D1PreparedStatement
}

export interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> }
  DB: D1Database
  /** Telegram bot token + chat id used as the book-file store (set as Pages secrets). */
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  /** Google OAuth Web client ID (public value; set as a Pages variable). */
  GOOGLE_CLIENT_ID?: string
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers)
  h.set('Content-Type', 'application/json')
  h.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(data), { status, headers: h })
}
