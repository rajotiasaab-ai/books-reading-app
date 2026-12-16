import type { BookMeta } from '../store/libraryStore'
import type { Bookmark } from '../store/readerStore'

export type CloudBook = BookMeta & { hasFile: boolean }

const enc = encodeURIComponent

async function ok(res: Response): Promise<Response> {
  if (!res.ok) throw new Error(`Sync request failed (${res.status})`)
  return res
}

export async function fetchCloudBooks(): Promise<CloudBook[]> {
  const res = await ok(await fetch('/api/books'))
  return ((await res.json()) as { books: CloudBook[] }).books
}

export async function pushMeta(meta: BookMeta): Promise<void> {
  await ok(
    await fetch(`/api/books/${enc(meta.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta),
    })
  )
}

export async function pushFile(id: string, file: File): Promise<void> {
  await ok(
    await fetch(`/api/books/${enc(id)}/file`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    })
  )
}

export async function deleteCloudBook(id: string): Promise<void> {
  await ok(await fetch(`/api/books/${enc(id)}`, { method: 'DELETE' }))
}

export async function downloadCloudFile(meta: BookMeta): Promise<File | undefined> {
  const res = await fetch(`/api/books/${enc(meta.id)}/file`)
  if (!res.ok) return undefined
  const blob = await res.blob()
  const ext = meta.format === 'unknown' ? '' : `.${meta.format}`
  const name = meta.name.toLowerCase().endsWith(ext) ? meta.name : `${meta.name}${ext}`
  return new File([blob], name, { type: blob.type })
}

export async function fetchCloudBookmarks(): Promise<Bookmark[]> {
  const res = await ok(await fetch('/api/bookmarks'))
  return ((await res.json()) as { bookmarks: Bookmark[] }).bookmarks
}

export async function pushBookmark(b: Bookmark): Promise<void> {
  await ok(
    await fetch(`/api/bookmarks/${enc(b.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    })
  )
}

export async function deleteCloudBookmark(id: string): Promise<void> {
  await ok(await fetch(`/api/bookmarks/${enc(id)}`, { method: 'DELETE' }))
}
