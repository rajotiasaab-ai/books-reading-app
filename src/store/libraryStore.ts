import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { BookFile, BookFormat } from '../utils/fileDetection'
import { saveBookFile, getBookFile, deleteBookFile, clearBookFiles } from '../utils/bookStorage'
import {
  fetchCloudBooks,
  pushMeta,
  pushFile,
  deleteCloudBook,
  downloadCloudFile,
} from '../utils/cloudSync'
import { useAuthStore } from './authStore'
import { useReaderStore } from './readerStore'

export interface BookMeta {
  id: string
  name: string
  author?: string
  format: BookFormat
  size: number
  addedAt: number
  lastRead?: number
  progress: number
  currentPage: number
  totalPages: number
  coverUrl?: string
}

export type SyncStatus = 'idle' | 'syncing' | 'error'

interface LibraryState {
  books: BookMeta[]
  // In-memory map: id -> File (backed by IndexedDB for persistence across refreshes)
  fileMap: Record<string, File>
  syncStatus: SyncStatus
  addBook: (book: BookFile) => void
  removeBook: (id: string) => void
  updateProgress: (id: string, page: number, total: number) => void
  getFile: (id: string) => File | undefined
  loadFile: (id: string) => Promise<File | undefined>
  /** Merge this device's library with the signed-in account's library (both directions). */
  syncWithCloud: () => Promise<void>
  /** Wipe the local copy (used on sign-out so the next person on this device sees nothing). */
  clearLocal: () => Promise<void>
  sortBy: 'addedAt' | 'lastRead' | 'name' | 'progress'
  setSortBy: (sort: LibraryState['sortBy']) => void
  filterFormat: BookFormat | 'all'
  setFilterFormat: (f: LibraryState['filterFormat']) => void
}

const signedIn = () => useAuthStore.getState().user !== null

// Reading progress changes on every page turn; coalesce uploads per book.
const progressTimers = new Map<string, ReturnType<typeof setTimeout>>()

export const useLibraryStore = create<LibraryState>()(
  persist(
    (set, get) => {
      const track = async (work: () => Promise<void>) => {
        try {
          await work()
          set({ syncStatus: 'idle' })
        } catch (err) {
          console.warn('Cloud sync failed:', err)
          set({ syncStatus: 'error' })
        }
      }

      return {
        books: [],
        fileMap: {},
        syncStatus: 'idle',
        sortBy: 'addedAt',
        filterFormat: 'all',

        addBook: (book) => {
          const meta: BookMeta = {
            id: book.id,
            name: book.name,
            author: book.author,
            format: book.format,
            size: book.size,
            addedAt: book.addedAt,
            lastRead: book.lastRead,
            progress: book.progress,
            currentPage: book.currentPage,
            totalPages: book.totalPages,
            coverUrl: book.coverUrl,
          }
          void saveBookFile(book.id, book.file)
          set((s) => ({
            books: [meta, ...s.books.filter((b) => b.id !== book.id)],
            fileMap: { ...s.fileMap, [book.id]: book.file },
          }))
          if (signedIn()) {
            set({ syncStatus: 'syncing' })
            void track(async () => {
              await pushMeta(meta)
              await pushFile(meta.id, book.file)
            })
          }
        },

        removeBook: (id) => {
          void deleteBookFile(id)
          clearTimeout(progressTimers.get(id))
          progressTimers.delete(id)
          // Server drops the book's bookmarks with the book; mirror that locally.
          useReaderStore.getState().removeBookmarksForBook(id)
          set((s) => {
            const newFileMap = { ...s.fileMap }
            delete newFileMap[id]
            return {
              books: s.books.filter((b) => b.id !== id),
              fileMap: newFileMap,
            }
          })
          if (signedIn()) void track(() => deleteCloudBook(id))
        },

        updateProgress: (id, page, total) => {
          set((s) => ({
            books: s.books.map((b) =>
              b.id === id
                ? {
                    ...b,
                    currentPage: page,
                    totalPages: total,
                    progress: total > 0 ? Math.round((page / total) * 100) : 0,
                    lastRead: Date.now(),
                  }
                : b
            ),
          }))
          if (!signedIn()) return
          clearTimeout(progressTimers.get(id))
          progressTimers.set(
            id,
            setTimeout(() => {
              progressTimers.delete(id)
              const meta = get().books.find((b) => b.id === id)
              if (meta && signedIn()) void track(() => pushMeta(meta))
            }, 2000)
          )
        },

        getFile: (id) => get().fileMap[id],

        loadFile: async (id) => {
          const cached = get().fileMap[id]
          if (cached) return cached
          let file = await getBookFile(id)
          if (!file && signedIn()) {
            const meta = get().books.find((b) => b.id === id)
            if (meta) {
              try {
                file = await downloadCloudFile(meta)
                if (file) void saveBookFile(id, file)
              } catch (err) {
                console.warn('Could not download book from your account:', err)
              }
            }
          }
          if (file) {
            const found = file
            set((s) => ({ fileMap: { ...s.fileMap, [id]: found } }))
          }
          return file
        },

        syncWithCloud: async () => {
          if (!signedIn()) return
          set({ syncStatus: 'syncing' })
          await track(async () => {
            const cloud = await fetchCloudBooks()
            const cloudById = new Map(cloud.map((c) => [c.id, c]))
            const local = get().books
            const localById = new Map(local.map((b) => [b.id, b]))

            // 1. Upload anything the account doesn't have yet (books added while signed out,
            //    or uploads that failed earlier).
            for (const meta of local) {
              const remote = cloudById.get(meta.id)
              const newer = remote && (meta.lastRead ?? 0) > (remote.lastRead ?? 0)
              if (!remote || newer) await pushMeta(meta)
              if (!remote || !remote.hasFile) {
                const file = get().fileMap[meta.id] ?? (await getBookFile(meta.id))
                if (file) await pushFile(meta.id, file)
              }
            }

            // 2. Adopt anything this device doesn't have, and newer progress from other devices.
            const merged: BookMeta[] = [...local]
            for (const remote of cloud) {
              const { hasFile: _hasFile, ...meta } = remote
              const mine = localById.get(remote.id)
              if (!mine) merged.push(meta)
              else if ((remote.lastRead ?? 0) > (mine.lastRead ?? 0)) {
                merged[merged.findIndex((b) => b.id === remote.id)] = { ...mine, ...meta }
              }
            }
            merged.sort((a, b) => b.addedAt - a.addedAt)
            set({ books: merged })

            await useReaderStore.getState().syncBookmarks()
          })
        },

        clearLocal: async () => {
          progressTimers.forEach((t) => clearTimeout(t))
          progressTimers.clear()
          await clearBookFiles()
          useReaderStore.getState().clearBookmarks()
          set({ books: [], fileMap: {}, syncStatus: 'idle' })
        },

        setSortBy: (sort) => set({ sortBy: sort }),
        setFilterFormat: (f) => set({ filterFormat: f }),
      }
    },
    {
      name: 'bookshelf-library',
      partialize: (state) => ({
        books: state.books,
        sortBy: state.sortBy,
        filterFormat: state.filterFormat,
      }),
    }
  )
)
