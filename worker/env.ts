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
export interface R2ObjectBody {
  body: ReadableStream
  size: number
  httpEtag: string
  httpMetadata?: { contentType?: string }
}
export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | string | null,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<unknown>
  delete(key: string): Promise<void>
}

export interface Env {
  ASSETS: { fetch: (request: Request) => Promise<Response> }
  DB: D1Database
  BOOKS: R2Bucket
  /** Google OAuth Web client ID (public value; set as a Pages variable). */
  GOOGLE_CLIENT_ID?: string
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const h = new Headers(headers)
  h.set('Content-Type', 'application/json')
  h.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(data), { status, headers: h })
}
