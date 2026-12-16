import type { Env } from './env'

// Telegram bots can upload up to 50 MB but can only DOWNLOAD up to 20 MB per file (getFile).
// So books are stored as parts of at most CHUNK_BYTES each, and re-joined on download.
export const CHUNK_BYTES = 18 * 1024 * 1024
export const MAX_PARTS = 6 // ~108 MB per book

export interface StoredPart {
  file_id: string
  file_unique_id: string
  message_id: number
  size: number
}

function creds(env: Env): { token: string; chat: string } {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) throw new Error('Telegram storage not configured')
  return { token: env.TELEGRAM_BOT_TOKEN, chat: env.TELEGRAM_CHAT_ID }
}

export function telegramConfigured(env: Env): boolean {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)
}

interface TgResponse<T> {
  ok: boolean
  result?: T
  description?: string
}

async function tg<T>(token: string, method: string, body: BodyInit): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body })
  const data = (await res.json().catch(() => ({}))) as TgResponse<T>
  if (!res.ok || !data.ok || !data.result) {
    // Never include the URL (it contains the bot token) in the error.
    throw new Error(`Telegram ${method} failed: ${data.description ?? res.status}`)
  }
  return data.result
}

/** Upload one part as an opaque document. Filenames carry no user or book info. */
export async function uploadPart(env: Env, data: ArrayBuffer, index: number): Promise<StoredPart> {
  const { token, chat } = creds(env)
  const form = new FormData()
  form.set('chat_id', chat)
  form.set('disable_notification', 'true')
  form.set('document', new Blob([data], { type: 'application/octet-stream' }), `part-${index}.bin`)
  const msg = await tg<{
    message_id: number
    document: { file_id: string; file_unique_id: string; file_size?: number }
  }>(token, 'sendDocument', form)
  return {
    file_id: msg.document.file_id,
    file_unique_id: msg.document.file_unique_id,
    message_id: msg.message_id,
    size: msg.document.file_size ?? data.byteLength,
  }
}

/** Stream one stored part back from Telegram. */
export async function downloadPart(env: Env, fileId: string): Promise<ReadableStream<Uint8Array>> {
  const { token } = creds(env)
  const info = await tg<{ file_path?: string }>(token, 'getFile', new URLSearchParams({ file_id: fileId }))
  if (!info.file_path) throw new Error('Telegram returned no file path')
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${info.file_path}`)
  if (!res.ok || !res.body) throw new Error(`Telegram download failed: ${res.status}`)
  return res.body
}

/** Best-effort removal of the stored message (frees the chat; ignores already-deleted). */
export async function deletePart(env: Env, messageId: number): Promise<void> {
  try {
    const { token, chat } = creds(env)
    await tg(token, 'deleteMessage', new URLSearchParams({ chat_id: chat, message_id: String(messageId) }))
  } catch {
    /* already gone or too old to delete — nothing to do */
  }
}

/** Concatenate parts into a single streaming body, fetching each part lazily. */
export function joinParts(env: Env, parts: StoredPart[]): ReadableStream<Uint8Array> {
  let i = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          if (!reader) {
            if (i >= parts.length) return controller.close()
            reader = (await downloadPart(env, parts[i++].file_id)).getReader()
          }
          const { done, value } = await reader.read()
          if (done) {
            reader = null
            continue
          }
          return controller.enqueue(value)
        }
      } catch (err) {
        controller.error(err)
      }
    },
    cancel() {
      return reader?.cancel()
    },
  })
}
