import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Cloud, CloudOff, KeyRound, Loader2, LogOut, Trash2, X } from 'lucide-react'
import { useAuthStore } from '../../store/authStore'
import { useLibraryStore } from '../../store/libraryStore'
import { passkeysSupported } from '../../utils/passkey'

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (cfg: { client_id: string; callback: (r: { credential: string }) => void }) => void
          renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void
        }
      }
    }
  }
}

let gsiPromise: Promise<void> | null = null
function loadGsi(): Promise<void> {
  if (window.google?.accounts) return Promise.resolve()
  gsiPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://accounts.google.com/gsi/client'
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => {
      gsiPromise = null
      reject(new Error('Could not load Google sign-in'))
    }
    document.head.appendChild(s)
  })
  return gsiPromise
}

function SignInModal({ onClose }: { onClose: () => void }) {
  const { signInWithGoogle, signInWithPasskey } = useAuthStore()
  const [clientId, setClientId] = useState<string | null | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const btnRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    fetch('/api/auth/config')
      .then((r) => r.json())
      .then((d: { googleClientId: string | null }) => setClientId(d.googleClientId || null))
      .catch(() => setClientId(null))
  }, [])

  useEffect(() => {
    if (!clientId || !btnRef.current) return
    let cancelled = false
    loadGsi()
      .then(() => {
        if (cancelled || !btnRef.current || !window.google) return
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: async ({ credential }) => {
            setBusy(true)
            setError('')
            try {
              await signInWithGoogle(credential)
              onCloseRef.current()
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Sign-in failed')
              setBusy(false)
            }
          },
        })
        window.google.accounts.id.renderButton(btnRef.current, {
          theme: 'filled_black',
          size: 'large',
          text: 'continue_with',
          shape: 'pill',
          width: 280,
        })
      })
      .catch((e: Error) => setError(e.message))
    return () => {
      cancelled = true
    }
  }, [clientId, signInWithGoogle])

  const passkeyLogin = async () => {
    setBusy(true)
    setError('')
    try {
      await signInWithPasskey()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Passkey sign-in failed')
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/70 flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Sign in"
    >
      <div
        className="w-full max-w-sm bg-gray-900 border border-gray-800 rounded-2xl p-6 relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button onClick={onClose} className="absolute top-3 right-3 btn-ghost" aria-label="Close">
          <X className="w-4 h-4" />
        </button>
        <h2 className="text-lg font-semibold text-white">Sign in to BookShelf</h2>
        <p className="text-sm text-gray-400 mt-1 mb-5">
          Your library and reading progress will be waiting for you on every device.
        </p>

        <div className="flex flex-col items-center gap-3">
          {clientId === undefined && <Loader2 className="w-5 h-5 text-gray-500 animate-spin" />}
          {clientId === null && (
            <p className="text-xs text-amber-400 text-center">
              Google sign-in isn’t configured yet (set GOOGLE_CLIENT_ID).
            </p>
          )}
          <div ref={btnRef} className={busy ? 'opacity-50 pointer-events-none' : ''} />

          {passkeysSupported() && (
            <>
              <div className="flex items-center gap-3 w-full text-xs text-gray-600">
                <span className="flex-1 h-px bg-gray-800" />
                or
                <span className="flex-1 h-px bg-gray-800" />
              </div>
              <button
                onClick={passkeyLogin}
                disabled={busy}
                className="btn-ghost w-[280px] justify-center border border-gray-700 rounded-full py-2.5 text-sm text-white"
              >
                <KeyRound className="w-4 h-4" /> Sign in with a passkey
              </button>
            </>
          )}
        </div>

        {error && (
          <p className="mt-4 text-sm text-red-400 text-center" role="alert">
            {error}
          </p>
        )}
        <p className="mt-5 text-[11px] text-gray-500 text-center">
          Passkeys are added from your account menu after your first Google sign-in.
        </p>
      </div>
    </div>
  )
}

export default function AccountMenu() {
  const { user, passkeys, ready, available, addPasskey, removePasskey, signOut } = useAuthStore()
  const syncStatus = useLibraryStore((s) => s.syncStatus)
  const [showSignIn, setShowSignIn] = useState(false)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  if (!available || !ready) return null

  if (!user) {
    return (
      <>
        <button onClick={() => setShowSignIn(true)} className="btn-primary text-sm">
          Sign in
        </button>
        {/* Portal: the navbar's backdrop-blur would otherwise become the containing block for `fixed`. */}
        {showSignIn && createPortal(<SignInModal onClose={() => setShowSignIn(false)} />, document.body)}
      </>
    )
  }

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong')
    } finally {
      setBusy(false)
    }
  }

  const handleSignOut = async () => {
    await signOut()
    await useLibraryStore.getState().clearLocal()
    setOpen(false)
  }

  const initial = (user.name ?? user.email)[0]?.toUpperCase()

  return (
    <div className="relative" ref={rootRef}>
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-2 btn-ghost"
        aria-label="Account"
        aria-expanded={open}
      >
        {syncStatus === 'syncing' ? (
          <Loader2 className="w-4 h-4 text-indigo-400 animate-spin" aria-label="Syncing" />
        ) : syncStatus === 'error' ? (
          <CloudOff className="w-4 h-4 text-amber-400" aria-label="Sync problem" />
        ) : (
          <Cloud className="w-4 h-4 text-green-400" aria-label="Synced" />
        )}
        {user.picture ? (
          <img src={user.picture} alt="" referrerPolicy="no-referrer" className="w-7 h-7 rounded-full" />
        ) : (
          <span className="w-7 h-7 rounded-full bg-indigo-600 text-white text-xs flex items-center justify-center">
            {initial}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-72 bg-gray-900 border border-gray-800 rounded-xl shadow-xl p-3 text-sm z-50">
          <div className="px-1 pb-3 border-b border-gray-800">
            <div className="text-white font-medium truncate">{user.name ?? user.email}</div>
            <div className="text-gray-500 text-xs truncate">{user.email}</div>
            <div className="text-xs mt-1 text-gray-400">
              {syncStatus === 'syncing'
                ? 'Syncing your library…'
                : syncStatus === 'error'
                  ? 'Sync problem — will retry on next change'
                  : 'Library synced to your account'}
            </div>
          </div>

          {passkeysSupported() && (
            <div className="py-3 border-b border-gray-800">
              <div className="text-xs uppercase tracking-wide text-gray-500 mb-2 px-1">Passkeys</div>
              {passkeys.length === 0 && (
                <p className="text-xs text-gray-500 px-1 mb-2">
                  Add one to sign in with your fingerprint, face or device PIN.
                </p>
              )}
              {passkeys.map((p) => (
                <div key={p.id} className="flex items-center justify-between px-1 py-1 text-gray-300">
                  <span className="truncate">
                    <KeyRound className="inline w-3.5 h-3.5 mr-1.5 text-gray-500" />
                    {p.label ?? 'Passkey'}
                  </span>
                  <button
                    onClick={() => run(() => removePasskey(p.id))}
                    className="text-gray-500 hover:text-red-400"
                    aria-label={`Remove passkey ${p.label ?? ''}`}
                    disabled={busy}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
              <button
                onClick={() =>
                  run(() =>
                    addPasskey(
                      (navigator.userAgent.match(/(Windows|Mac|Android|iPhone|iPad|Linux)/)?.[1] ?? 'This device') +
                        ' passkey'
                    )
                  )
                }
                disabled={busy}
                className="btn-ghost w-full justify-start mt-1 text-indigo-300"
              >
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                Add a passkey
              </button>
            </div>
          )}

          {error && (
            <p className="text-xs text-red-400 pt-2" role="alert">
              {error}
            </p>
          )}

          <button onClick={handleSignOut} className="btn-ghost w-full justify-start mt-2 text-gray-300">
            <LogOut className="w-4 h-4" /> Sign out
          </button>
        </div>
      )}
    </div>
  )
}
