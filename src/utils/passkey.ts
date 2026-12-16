// Browser-side WebAuthn helpers. The server speaks base64url; the browser wants ArrayBuffers.

export function b64urlToBuf(str: string): ArrayBuffer {
  const pad = '='.repeat((4 - (str.length % 4)) % 4)
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export function bufToB64url(buf: ArrayBuffer): string {
  let s = ''
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials
}

async function post<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`)
  return data as T
}

function friendly(err: unknown): Error {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return new Error('Passkey request was cancelled or timed out.')
    if (err.name === 'InvalidStateError') return new Error('This device already has a passkey for your account.')
  }
  return err instanceof Error ? err : new Error('Passkey error')
}

/** Create a passkey for the currently signed-in user. */
export async function registerPasskey(label: string): Promise<void> {
  const opts = await post<{
    challenge: string
    rp: PublicKeyCredentialRpEntity
    user: { id: string; name: string; displayName: string }
    pubKeyCredParams: PublicKeyCredentialParameters[]
    authenticatorSelection: AuthenticatorSelectionCriteria
    excludeCredentials: { type: 'public-key'; id: string; transports?: AuthenticatorTransport[] }[]
    timeout: number
  }>('/api/auth/passkey/register/options')

  let cred: PublicKeyCredential
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        challenge: b64urlToBuf(opts.challenge),
        rp: opts.rp,
        user: { id: b64urlToBuf(opts.user.id), name: opts.user.name, displayName: opts.user.displayName },
        pubKeyCredParams: opts.pubKeyCredParams,
        authenticatorSelection: opts.authenticatorSelection,
        excludeCredentials: opts.excludeCredentials.map((c) => ({ ...c, id: b64urlToBuf(c.id) })),
        timeout: opts.timeout,
        attestation: 'none',
      },
    })) as PublicKeyCredential
  } catch (err) {
    throw friendly(err)
  }

  const r = cred.response as AuthenticatorAttestationResponse
  const publicKey = r.getPublicKey?.()
  if (!publicKey || !r.getAuthenticatorData || !r.getPublicKeyAlgorithm) {
    throw new Error('This browser is too old to register passkeys. Please update it.')
  }

  await post('/api/auth/passkey/register/verify', {
    id: cred.id,
    label,
    response: {
      clientDataJSON: bufToB64url(r.clientDataJSON),
      authenticatorData: bufToB64url(r.getAuthenticatorData()),
      publicKey: bufToB64url(publicKey),
      publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
      transports: r.getTransports?.() ?? [],
    },
  })
}

/** Sign in with an existing passkey. The server sets the session cookie. */
export async function authenticateWithPasskey(): Promise<void> {
  const opts = await post<{
    challenge: string
    rpId: string
    userVerification: UserVerificationRequirement
    timeout: number
  }>('/api/auth/passkey/login/options')

  let cred: PublicKeyCredential
  try {
    cred = (await navigator.credentials.get({
      publicKey: {
        challenge: b64urlToBuf(opts.challenge),
        rpId: opts.rpId,
        userVerification: opts.userVerification,
        timeout: opts.timeout,
      },
    })) as PublicKeyCredential
  } catch (err) {
    throw friendly(err)
  }

  const r = cred.response as AuthenticatorAssertionResponse
  await post('/api/auth/passkey/login/verify', {
    id: cred.id,
    response: {
      clientDataJSON: bufToB64url(r.clientDataJSON),
      authenticatorData: bufToB64url(r.authenticatorData),
      signature: bufToB64url(r.signature),
    },
  })
}
