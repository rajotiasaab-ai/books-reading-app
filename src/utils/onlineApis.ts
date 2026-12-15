import type { BookFormat } from './fileDetection'

export type ApiSourceId = 'gutenberg' | 'archive' | 'openlibrary' | 'wikisource' | 'panjabdigilib'

/**
 * Panjab Digital Library sits behind a Cloudflare challenge, so it cannot be
 * proxied. We link out to its own search page instead (query params are base64).
 */
export function panjabDigilibSearchUrl(query: string): string {
  const q = query.trim()
  if (!q) return 'https://www.panjabdigilib.org/'
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
  const params = new URLSearchParams({
    query: b64(q),
    categoryId: b64('0'),
    strictMode: b64('false'),
  })
  return `https://www.panjabdigilib.org/search?${params.toString()}`
}

export interface OnlineBookItem {
  uid: string
  source: ApiSourceId
  title: string
  author: string
  coverUrl?: string
  formatHint: string
  subtitle?: string
  payload: Record<string, unknown>
}

export interface SearchPageResult {
  items: OnlineBookItem[]
  totalCount: number
  hasNext: boolean
  hasPrev: boolean
}

export interface DownloadedBook {
  file: File
  format: BookFormat
  coverUrl?: string
  author?: string
}

// In-memory caches to make switching tabs/pages instant (0ms)
const catalogCache = new Map<string, SearchPageResult>()
const archiveMetaCache = new Map<string, ArchiveFileEntry[]>()
let gutenbergPrimaryDown = false

async function fetchViaProxy(
  targetUrl: string,
  signal?: AbortSignal,
  timeoutMs = 15000
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const proxyUrl = `/api/proxy?url=${encodeURIComponent(targetUrl)}`
    const res = await fetch(proxyUrl, { signal: controller.signal })
    if (res.status === 404) {
      return await fetch(targetUrl, { signal: controller.signal })
    }
    return res
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function fetchJsonViaProxy<T>(
  targetUrl: string,
  signal?: AbortSignal,
  timeoutMs = 15000
): Promise<T> {
  const res = await fetchViaProxy(targetUrl, signal, timeoutMs)
  if (!res.ok) {
    throw new Error(`API returned ${res.status}`)
  }
  return (await res.json()) as T
}

function makeSafeFilename(title: string, ext: string): string {
  const clean = title.replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 80) || 'book'
  return `${clean}.${ext}`
}

function encodeArchivePath(name: string): string {
  return name
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

function rewriteGutenbergCover(url?: string): string | undefined {
  if (!url) return undefined
  // Rewrite www.gutenberg.org/cache/... -> gutenberg.pglaf.org/cache/... (bypasses 503 maintenance)
  if (url.includes('www.gutenberg.org/cache/')) {
    return url.replace('https://www.gutenberg.org/cache/', 'https://gutenberg.pglaf.org/cache/')
  }
  return url
}

async function tryFetchBookBinary(
  url: string,
  expectedFormat: BookFormat,
  timeoutMs = 15000
): Promise<Blob | null> {
  try {
    const res = await fetchViaProxy(url, undefined, timeoutMs)
    if (!res.ok) return null
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if (expectedFormat !== 'html' && ct.includes('text/html')) {
      return null
    }
    const blob = await res.blob()
    if (blob.size < 200) return null
    return blob
  } catch {
    return null
  }
}

interface BinaryCandidate {
  url: string
  format: BookFormat
  mime: string
}

// Fetches all candidates at once and resolves with the first one that succeeds (null if all fail).
function firstSuccessfulBinary(
  candidates: BinaryCandidate[],
  timeoutMs: number
): Promise<{ blob: Blob; candidate: BinaryCandidate } | null> {
  return new Promise((resolve) => {
    let pending = candidates.length
    let settled = false
    if (pending === 0) {
      resolve(null)
      return
    }
    for (const candidate of candidates) {
      void tryFetchBookBinary(candidate.url, candidate.format, timeoutMs).then((blob) => {
        if (settled) return
        if (blob) {
          settled = true
          resolve({ blob, candidate })
        } else if (--pending === 0) {
          settled = true
          resolve(null)
        }
      })
    }
  })
}

// ============================================================================
// 1. PROJECT GUTENBERG (GUTENDEX + PGLAF MIRROR + FAST ARCHIVE FALLBACK)
// ============================================================================
interface GutendexBook {
  id: number
  title: string
  authors: { name: string }[]
  download_count: number
  formats: Record<string, string>
}

interface GutendexResponse {
  count: number
  next: string | null
  previous: string | null
  results: GutendexBook[]
}

function pickGutenbergFormat(formats: Record<string, string>): {
  url: string
  format: BookFormat
  mime: string
} | null {
  if (formats['application/epub+zip']) {
    return { url: formats['application/epub+zip'], format: 'epub', mime: 'application/epub+zip' }
  }
  if (formats['text/plain; charset=utf-8']) {
    return { url: formats['text/plain; charset=utf-8'], format: 'txt', mime: 'text/plain' }
  }
  const plain = formats['text/plain; charset=us-ascii'] || formats['text/plain']
  if (plain) return { url: plain, format: 'txt', mime: 'text/plain' }
  const html = formats['text/html'] || formats['text/html; charset=utf-8']
  if (html) return { url: html, format: 'html', mime: 'text/html' }
  return null
}

async function searchGutenberg(
  query: string,
  topic: string,
  page: number,
  signal?: AbortSignal
): Promise<SearchPageResult> {
  try {
    const params = new URLSearchParams({ page: String(page) })
    if (query.trim()) params.set('search', query.trim())
    if (topic) params.set('topic', topic)

    const data = await fetchJsonViaProxy<GutendexResponse>(
      `https://gutendex.com/books?${params.toString()}`,
      signal,
      10000
    )

    return {
      items: (data.results || []).map((b) => {
        const picked = pickGutenbergFormat(b.formats || {})
        return {
          uid: `gutenberg-${b.id}`,
          source: 'gutenberg',
          title: b.title,
          author: b.authors?.[0]?.name?.replace(/,\s*/g, ' ').trim() || 'Unknown Author',
          coverUrl: rewriteGutenbergCover(b.formats?.['image/jpeg']),
          formatHint: picked?.format.toUpperCase() || 'EPUB',
          subtitle: `${(b.download_count || 0).toLocaleString()} reads`,
          payload: b as unknown as Record<string, unknown>,
        }
      }),
      totalCount: data.count || 0,
      hasNext: Boolean(data.next),
      hasPrev: Boolean(data.previous),
    }
  } catch (err) {
    if (signal?.aborted) throw err
    return searchArchive(query, topic, page, signal, 'collection:gutenberg')
  }
}

async function downloadGutenbergMirrored(
  id: string | number,
  title: string,
  author?: string,
  coverUrl?: string,
  formats?: Record<string, string>
): Promise<DownloadedBook> {
  const numId = String(id).trim()

  // Race every candidate source in parallel and use whichever answers first, instead of
  // trying them one at a time with a short timeout (which pushed users onto the slow
  // Archive fallback and marked the mirror "down" for the whole session).
  if (!gutenbergPrimaryDown) {
    const primaryCandidates: { url: string; format: BookFormat; mime: string }[] = [
      {
        url: `https://gutenberg.pglaf.org/cache/epub/${numId}/pg${numId}-images-3.epub`,
        format: 'epub',
        mime: 'application/epub+zip',
      },
      {
        url: `https://gutenberg.pglaf.org/cache/epub/${numId}/pg${numId}-images.epub`,
        format: 'epub',
        mime: 'application/epub+zip',
      },
    ]
    if (formats) {
      const picked = pickGutenbergFormat(formats)
      if (picked) primaryCandidates.push(picked)
    }

    const winner = await firstSuccessfulBinary(primaryCandidates, 15000)
    if (winner) {
      return {
        file: new File([winner.blob], makeSafeFilename(title, winner.candidate.format), {
          type: winner.candidate.mime,
        }),
        format: winner.candidate.format,
        coverUrl,
        author,
      }
    }

    gutenbergPrimaryDown = true
  }

  // Fast Internet Archive Gutenberg mirror lookup (~1.5s)
  const padded5 = numId.padStart(5, '0')
  const cleanTitle = title
    .split(/[;:(]/)[0]
    .replace(/["'\\/:*?<>|!^~[\]{}()]/g, ' ')
    .trim()
  const combinedQuery = cleanTitle
    ? `collection:gutenberg AND (identifier:*${padded5}gut OR title:"${cleanTitle}")`
    : `collection:gutenberg AND identifier:*${padded5}gut`

  const params = new URLSearchParams({
    q: combinedQuery,
    rows: '4',
    output: 'json',
  })
  params.append('fl[]', 'identifier')
  params.append('fl[]', 'title')
  params.append('sort[]', 'downloads desc')

  const data = await fetchJsonViaProxy<ArchiveSearchResponse>(
    `https://archive.org/advancedsearch.php?${params.toString()}`,
    undefined,
    12000
  )

  const docs = data.response?.docs || []
  // Prefer exact ID match first
  const sortedDocs = [...docs].sort((a, b) => {
    const aExact = a.identifier.includes(`${padded5}gut`) ? 0 : 1
    const bExact = b.identifier.includes(`${padded5}gut`) ? 0 : 1
    return aExact - bExact
  })

  for (const doc of sortedDocs) {
    try {
      const book = await downloadArchiveItem(doc.identifier, title, author)
      return { ...book, coverUrl: coverUrl || book.coverUrl }
    } catch {
      // try next match
    }
  }

  throw new Error(
    'Project Gutenberg is temporarily in maintenance and no mirror edition matched this title.'
  )
}

async function downloadGutenbergById(id: string | number): Promise<DownloadedBook> {
  const data = await fetchJsonViaProxy<GutendexBook>(
    `https://gutendex.com/books/${id}`,
    undefined,
    8000
  )
  const author = data.authors?.[0]?.name?.replace(/,\s*/g, ' ').trim()
  return downloadGutenbergMirrored(
    data.id,
    data.title,
    author,
    rewriteGutenbergCover(data.formats?.['image/jpeg']),
    data.formats
  )
}

// ============================================================================
// 2. INTERNET ARCHIVE (PUBLIC DOMAIN PDFs & EPUBs)
// ============================================================================
interface ArchiveDoc {
  identifier: string
  title?: string | string[]
  creator?: string | string[]
  downloads?: number
  year?: string
}

interface ArchiveSearchResponse {
  response: {
    numFound: number
    docs: ArchiveDoc[]
  }
}

interface ArchiveFileEntry {
  name: string
  source?: string
  format?: string
  size?: string
  private?: string
}

async function searchArchive(
  query: string,
  topic: string,
  page: number,
  signal?: AbortSignal,
  extraCollection?: string
): Promise<SearchPageResult> {
  const positiveParts = ['mediatype:texts', '(format:EPUB OR format:"Text PDF")']
  if (extraCollection) positiveParts.push(extraCollection)
  if (query.trim()) {
    const safeQ = query.trim().replace(/["\\/:*?<>|!^~[\]{}()]/g, ' ').trim()
    if (safeQ) positiveParts.push(`(${safeQ})`)
  }
  if (topic) positiveParts.push(`subject:(${topic})`)

  const params = new URLSearchParams({
    q: `${positiveParts.join(' AND ')} -collection:inlibrary -collection:printdisabled`,
    rows: '24',
    page: String(page),
    output: 'json',
  })
  params.append('fl[]', 'identifier')
  params.append('fl[]', 'title')
  params.append('fl[]', 'creator')
  params.append('fl[]', 'downloads')
  params.append('fl[]', 'year')
  params.append('sort[]', 'downloads desc')

  const data = await fetchJsonViaProxy<ArchiveSearchResponse>(
    `https://archive.org/advancedsearch.php?${params.toString()}`,
    signal
  )

  const docs = data.response?.docs || []
  const totalCount = data.response?.numFound || 0

  return {
    items: docs.map((d) => {
      const title = Array.isArray(d.title) ? d.title[0] : d.title || d.identifier
      const creator = Array.isArray(d.creator) ? d.creator[0] : d.creator || 'Internet Archive'
      return {
        uid: `archive-${d.identifier}`,
        source: extraCollection === 'collection:gutenberg' ? 'gutenberg' : 'archive',
        title,
        author: creator,
        coverUrl: `https://archive.org/services/img/${d.identifier}`,
        formatHint: 'PDF / EPUB',
        subtitle: d.downloads ? `${d.downloads.toLocaleString()} reads` : d.year,
        payload: { identifier: d.identifier, title, creator, isArchiveMirror: true },
      }
    }),
    totalCount,
    hasNext: page * 24 < totalCount,
    hasPrev: page > 1,
  }
}

async function getArchiveFiles(identifier: string): Promise<ArchiveFileEntry[]> {
  const cached = archiveMetaCache.get(identifier)
  if (cached) return cached

  const meta = await fetchJsonViaProxy<{ result?: ArchiveFileEntry[] }>(
    `https://archive.org/metadata/${encodeURIComponent(identifier)}/files`,
    undefined,
    12000
  )
  const files = meta.result || []
  archiveMetaCache.set(identifier, files)
  return files
}

async function downloadArchiveItem(
  identifier: string,
  title: string,
  author?: string
): Promise<DownloadedBook> {
  const files = await getArchiveFiles(identifier)

  const maxBytes = 25 * 1024 * 1024
  const eligible = files.filter((f) => {
    if (f.private === 'true') return false
    const size = Number(f.size || 0)
    return size === 0 || size <= maxBytes
  })

  const isEpub = (f: ArchiveFileEntry) => f.name.toLowerCase().endsWith('.epub')
  const isPdf = (f: ArchiveFileEntry) =>
    f.name.toLowerCase().endsWith('.pdf') && !f.name.toLowerCase().includes('_encrypted')
  const isTxt = (f: ArchiveFileEntry) =>
    f.name.toLowerCase().endsWith('.txt') &&
    !f.name.toLowerCase().endsWith('_meta.txt') &&
    !f.name.toLowerCase().endsWith('_djvu.txt')

  const ordered: { entry: ArchiveFileEntry; format: BookFormat; mime: string }[] = []
  const pushUnique = (entry: ArchiveFileEntry | undefined, format: BookFormat, mime: string) => {
    if (entry && !ordered.some((o) => o.entry.name === entry.name)) {
      ordered.push({ entry, format, mime })
    }
  }

  pushUnique(
    eligible.find((f) => isEpub(f) && f.source === 'original'),
    'epub',
    'application/epub+zip'
  )
  pushUnique(
    eligible.find((f) => isPdf(f) && f.source === 'original'),
    'pdf',
    'application/pdf'
  )
  pushUnique(eligible.find(isEpub), 'epub', 'application/epub+zip')
  pushUnique(eligible.find(isPdf), 'pdf', 'application/pdf')
  pushUnique(eligible.find(isTxt), 'txt', 'text/plain')
  pushUnique(
    eligible.find((f) => f.name.toLowerCase().endsWith('_djvu.txt')),
    'txt',
    'text/plain'
  )

  if (ordered.length === 0) {
    throw new Error('No open EPUB, PDF, or TXT file under 25 MB found in this item.')
  }

  for (const candidate of ordered) {
    const fileUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeArchivePath(candidate.entry.name)}`
    const blob = await tryFetchBookBinary(fileUrl, candidate.format, 25000)
    if (blob) {
      return {
        file: new File([blob], makeSafeFilename(title, candidate.format), {
          type: candidate.mime,
        }),
        format: candidate.format,
        coverUrl: `https://archive.org/services/img/${identifier}`,
        author,
      }
    }
  }

  throw new Error('This Archive item is borrow-only or protected and cannot be downloaded directly.')
}

// ============================================================================
// 3. OPEN LIBRARY (FAST SUBJECTS BROWSE ~3s + SLIM SEARCH)
// ============================================================================
interface OpenLibraryDoc {
  key: string
  title: string
  author_name?: string[]
  cover_i?: number
  first_publish_year?: number
  lending_identifier_s?: string
  ia?: string[]
  id_project_gutenberg?: string[]
}

interface OpenLibrarySearchResponse {
  numFound: number
  docs: OpenLibraryDoc[]
}

interface OpenLibrarySubjectWork {
  key: string
  title: string
  cover_id?: number
  first_publish_year?: number
  authors?: { name: string }[]
  ia?: string | string[]
  lending_identifier?: string
  availability?: {
    status?: string
    identifier?: string
  }
}

interface OpenLibrarySubjectsResponse {
  work_count: number
  works: OpenLibrarySubjectWork[]
}

async function searchOpenLibrary(
  query: string,
  topic: string,
  page: number,
  signal?: AbortSignal
): Promise<SearchPageResult> {
  // Fast subjects API (~3s) when browsing topics/default without a search keyword
  if (!query.trim()) {
    const subjectSlug = (topic || 'classic').toLowerCase().replace(/\s+/g, '_')
    const offset = (page - 1) * 16
    const data = await fetchJsonViaProxy<OpenLibrarySubjectsResponse>(
      `https://openlibrary.org/subjects/${encodeURIComponent(subjectSlug)}.json?ebooks=true&limit=16&offset=${offset}`,
      signal,
      15000
    )

    const works = data.works || []
    return {
      items: works.map((w) => {
        const iaArr = Array.isArray(w.ia) ? w.ia : w.ia ? [w.ia] : []
        return {
          uid: `openlibrary-${w.key.replace(/\//g, '_')}`,
          source: 'openlibrary',
          title: w.title,
          author: w.authors?.[0]?.name || 'Unknown Author',
          coverUrl: w.cover_id ? `https://covers.openlibrary.org/b/id/${w.cover_id}-M.jpg` : undefined,
          formatHint: 'PDF / EPUB',
          subtitle: w.first_publish_year ? `Published ${w.first_publish_year}` : 'Public Domain',
          payload: {
            key: w.key,
            title: w.title,
            author_name: w.authors?.map((a) => a.name) || [],
            cover_i: w.cover_id,
            lending_identifier_s: w.lending_identifier,
            ia: iaArr,
          },
        }
      }),
      totalCount: data.work_count || works.length,
      hasNext: offset + 16 < (data.work_count || 0),
      hasPrev: page > 1,
    }
  }

  // Keyword search via slim search.json
  const q = [query.trim(), topic].filter(Boolean).join(' ')
  const params = new URLSearchParams({
    q,
    has_fulltext: 'true',
    ebook_access: 'public',
    fields:
      'key,title,author_name,cover_i,first_publish_year,lending_identifier_s,id_project_gutenberg,ia',
    limit: '16',
    page: String(page),
  })

  const data = await fetchJsonViaProxy<OpenLibrarySearchResponse>(
    `https://openlibrary.org/search.json?${params.toString()}`,
    signal,
    22000
  )

  const docs = (data.docs || []).filter(
    (d) => (d.id_project_gutenberg && d.id_project_gutenberg.length > 0) || (d.ia && d.ia.length > 0)
  )

  return {
    items: docs.map((d) => ({
      uid: `openlibrary-${d.key.replace(/\//g, '_')}`,
      source: 'openlibrary',
      title: d.title,
      author: d.author_name?.[0] || 'Unknown Author',
      coverUrl: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : undefined,
      formatHint: d.id_project_gutenberg?.length ? 'EPUB' : 'PDF / EPUB',
      subtitle: d.first_publish_year ? `Published ${d.first_publish_year}` : 'Public Domain',
      payload: d as unknown as Record<string, unknown>,
    })),
    totalCount: data.numFound || docs.length,
    hasNext: page * 16 < (data.numFound || 0),
    hasPrev: page > 1,
  }
}

async function downloadOpenLibraryItem(doc: OpenLibraryDoc): Promise<DownloadedBook> {
  const coverUrl = doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-M.jpg` : undefined
  const author = doc.author_name?.[0]

  if (doc.id_project_gutenberg?.length) {
    try {
      const book = await downloadGutenbergById(doc.id_project_gutenberg[0])
      return { ...book, coverUrl: coverUrl || book.coverUrl, author: author || book.author }
    } catch {
      // fall through
    }
  }

  const iaList = (doc.ia || []).filter(
    (id) => id !== doc.lending_identifier_s && !id.startsWith('bwb_')
  )
  const sortedIa = [...iaList].sort((a, b) => {
    const score = (id: string) =>
      id.endsWith('gut') ? 0 : id.endsWith('goog') || id.endsWith('uoft') ? 1 : 2
    return score(a) - score(b)
  })

  for (const iaId of sortedIa.slice(0, 4)) {
    try {
      const book = await downloadArchiveItem(iaId, doc.title, author)
      return { ...book, coverUrl: coverUrl || book.coverUrl }
    } catch {
      // try next scan
    }
  }

  // Fallback: find open text edition on Archive by title (+ author)
  const cleanDocTitle = doc.title.split(/[;:(]/)[0].replace(/["'\\/:*?<>|!^~[\]{}()]/g, ' ').trim()
  const lastAuthor = author?.split(/[\s,]+/).filter(Boolean).pop()?.replace(/["'\\/:*?<>|!^~[\]{}()]/g, '')
  const searchQuery = [cleanDocTitle, lastAuthor].filter(Boolean).join(' ')
  const res = await searchArchive(searchQuery, '', 1)
  for (const item of res.items.slice(0, 3)) {
    try {
      const p = item.payload as { identifier: string; title: string; creator?: string }
      const book = await downloadArchiveItem(p.identifier, doc.title, author || p.creator)
      return { ...book, coverUrl: coverUrl || book.coverUrl }
    } catch {
      // try next
    }
  }

  throw new Error('Could not find an open-access EPUB/PDF scan for this Open Library book.')
}

// ============================================================================
// 4. WIKISOURCE (GENERATOR SEARCH WITH THUMBNAILS + EPUB EXPORT)
// ============================================================================
interface WikisourcePage {
  pageid: number
  title: string
  index?: number
  length?: number
  thumbnail?: {
    source: string
  }
}

interface WikisourceGeneratorResponse {
  query?: {
    pages?: Record<string, WikisourcePage>
  }
}

async function searchWikisource(
  query: string,
  topic: string,
  page: number,
  signal?: AbortSignal
): Promise<SearchPageResult> {
  const q = query.trim() || topic || 'Shakespeare'
  const offset = (page - 1) * 24
  const params = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: q,
    gsrnamespace: '0',
    gsrlimit: '24',
    gsroffset: String(offset),
    prop: 'pageimages|info',
    piprop: 'thumbnail',
    pithumbsize: '400',
    format: 'json',
  })

  const data = await fetchJsonViaProxy<WikisourceGeneratorResponse>(
    `https://en.wikisource.org/w/api.php?${params.toString()}`,
    signal,
    12000
  )

  const pagesMap = data.query?.pages || {}
  const pages = Object.values(pagesMap)
    .filter((p) => (p.length ?? 0) > 400 && p.title !== 'Shakespeare')
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))

  return {
    items: pages.map((w) => ({
      uid: `wikisource-${w.pageid}`,
      source: 'wikisource',
      title: w.title,
      author: 'Wikisource Public Domain',
      coverUrl: w.thumbnail?.source,
      formatHint: 'EPUB',
      subtitle: w.length ? `${Math.max(1, Math.round(w.length / 1024))} KB text` : 'Public Domain',
      payload: w as unknown as Record<string, unknown>,
    })),
    totalCount: offset + pages.length + (pages.length === 24 ? 24 : 0),
    hasNext: pages.length === 24,
    hasPrev: page > 1,
  }
}

async function downloadWikisourceItem(item: WikisourcePage): Promise<DownloadedBook> {
  const pageSlug = item.title.replace(/ /g, '_')
  const epubUrl = `https://ws-export.wmcloud.org/?lang=en&format=epub&page=${encodeURIComponent(pageSlug)}`

  const epubBlob = await tryFetchBookBinary(epubUrl, 'epub', 8000)
  if (epubBlob) {
    return {
      file: new File([epubBlob], makeSafeFilename(item.title, 'epub'), {
        type: 'application/epub+zip',
      }),
      format: 'epub',
      coverUrl: item.thumbnail?.source,
      author: 'Wikisource',
    }
  }

  const params = new URLSearchParams({
    action: 'query',
    titles: item.title,
    prop: 'extracts',
    explaintext: '1',
    format: 'json',
  })
  const extractData = await fetchJsonViaProxy<{
    query?: { pages?: Record<string, { extract?: string }> }
  }>(`https://en.wikisource.org/w/api.php?${params.toString()}`)

  const pages = extractData.query?.pages || {}
  const firstPage = Object.values(pages)[0]
  const text = firstPage?.extract?.trim()
  if (!text) {
    throw new Error('This Wikisource page has no downloadable text or EPUB content.')
  }

  const blob = new Blob([`${item.title}\n\n${text}`], { type: 'text/plain' })
  return {
    file: new File([blob], makeSafeFilename(item.title, 'txt'), { type: 'text/plain' }),
    format: 'txt',
    coverUrl: item.thumbnail?.source,
    author: 'Wikisource',
  }
}

// ============================================================================
// UNIFIED PUBLIC EXPORTS (WITH IN-MEMORY CACHE)
// ============================================================================
export async function searchOnlineCatalog(
  source: ApiSourceId,
  query: string,
  topic: string,
  page: number,
  signal?: AbortSignal,
  bypassCache = false
): Promise<SearchPageResult> {
  const cacheKey = `${source}|${query.trim().toLowerCase()}|${topic}|${page}`
  if (!bypassCache) {
    const hit = catalogCache.get(cacheKey)
    if (hit) return hit
  }

  let result: SearchPageResult
  switch (source) {
    case 'gutenberg':
      result = await searchGutenberg(query, topic, page, signal)
      break
    case 'archive':
      result = await searchArchive(query, topic, page, signal)
      break
    case 'openlibrary':
      result = await searchOpenLibrary(query, topic, page, signal)
      break
    case 'wikisource':
      result = await searchWikisource(query, topic, page, signal)
      break
    case 'panjabdigilib':
      return { items: [], totalCount: 0, hasNext: false, hasPrev: false }
  }

  catalogCache.set(cacheKey, result)
  return result
}

export async function downloadOnlineBook(item: OnlineBookItem): Promise<DownloadedBook> {
  switch (item.source) {
    case 'gutenberg': {
      if ((item.payload as { isArchiveMirror?: boolean }).isArchiveMirror) {
        const p = item.payload as { identifier: string; title: string; creator?: string }
        return downloadArchiveItem(p.identifier, p.title, p.creator)
      }
      const b = item.payload as unknown as GutendexBook
      return downloadGutenbergMirrored(
        b.id,
        item.title,
        item.author,
        item.coverUrl,
        b.formats || {}
      )
    }
    case 'archive': {
      const p = item.payload as { identifier: string; title: string; creator?: string }
      return downloadArchiveItem(p.identifier, p.title, p.creator)
    }
    case 'openlibrary':
      return downloadOpenLibraryItem(item.payload as unknown as OpenLibraryDoc)
    case 'wikisource':
      return downloadWikisourceItem(item.payload as unknown as WikisourcePage)
    case 'panjabdigilib':
      throw new Error('Panjab Digital Library books open on its own website.')
  }
}
