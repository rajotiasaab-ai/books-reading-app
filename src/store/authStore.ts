import { create } from 'zustand'
import { authenticateWithPasskey, registerPasskey } from '../utils/passkey'

export interface AuthUser {
  id: string
  email: string
  name: string | null
  picture: string | null
}

export interface PasskeyInfo {
  id: string
  label: string | null
  createdAt: number
}

interface AuthState {
  user: AuthUser | null
  passkeys: PasskeyInfo[]
  /** false until the first /me call has finished, so the UI doesn't flash "Sign in". */
  ready: boolean
  /** Server has no database bound (e.g. plain `vite dev`) → hide account UI. */
  available: boolean
  refresh: () => Promise<void>
  signInWithGoogle: (credential: string) => Promise<void>
  signInWithPasskey: () => Promise<void>
  addPasskey: (label: string) => Promise<void>
  removePasskey: (id: string) => Promise<void>
  signOut: () => Promise<void>
}

async function call(path: string, init?: RequestInit) {
  const res = await fetch(path, init)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`)
  return data
}

export const useAuthStore = create<AuthState>()((set, get) => ({
  user: null,
  passkeys: [],
  ready: false,
  available: true,

  refresh: async () => {
    try {
      const data = await call('/api/auth/me')
      set({ user: data.user, passkeys: data.passkeys ?? [], ready: true, available: true })
    } catch {
      // No API (plain vite dev) or offline: stay signed-out, keep local-only behaviour.
      set({ ready: true, available: false })
    }
  },

  signInWithGoogle: async (credential) => {
    await call('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential }),
    })
    await get().refresh()
  },

  signInWithPasskey: async () => {
    await authenticateWithPasskey()
    await get().refresh()
  },

  addPasskey: async (label) => {
    await registerPasskey(label)
    await get().refresh()
  },

  removePasskey: async (id) => {
    await call(`/api/auth/passkey/${encodeURIComponent(id)}`, { method: 'DELETE' })
    await get().refresh()
  },

  signOut: async () => {
    await call('/api/auth/logout', { method: 'POST' }).catch(() => undefined)
    set({ user: null, passkeys: [] })
  },
}))
