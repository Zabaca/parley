export const json = (data: unknown, status = 200): Response => Response.json(data, { status })

export const fail = (status: number, error: string): Response => json({ error }, status)

export const bearer = (request: Request): string => {
  const header = request.headers.get('authorization') ?? ''
  return header.startsWith('Bearer ') ? header.slice(7) : ''
}

export const randomId = (bytes: number): string => base64url(crypto.getRandomValues(new Uint8Array(bytes)))

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

const RANDOM = 10
const MARK = 6

const base64url = (raw: Uint8Array): string =>
  btoa(String.fromCharCode(...raw))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

/** What an id is for. A channel's mark is over its random bytes alone; a call's is over the word too. */
type Kind = '' | 'call'

async function mark(secret: string, random: Uint8Array, kind: Kind): Promise<Uint8Array> {
  const algorithm = { name: 'HMAC', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), algorithm, false, ['sign'])
  const marked = new Uint8Array([...new TextEncoder().encode(kind), ...random])
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, marked)).subarray(0, MARK)
}

async function newId(secret: string, kind: Kind): Promise<string> {
  const random = crypto.getRandomValues(new Uint8Array(RANDOM))
  return base64url(new Uint8Array([...random, ...(await mark(secret, random, kind))]))
}

async function isId(secret: string, id: string, kind: Kind): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{22}$/.test(id)) return false
  const raw = Uint8Array.from(atob(id.replaceAll('-', '+').replaceAll('_', '/') + '=='), c => c.charCodeAt(0))
  // The last character has four bits to spare. Another spelling would name another Durable Object.
  if (base64url(raw) !== id) return false
  const expected = await mark(secret, raw.subarray(0, RANDOM), kind)
  // Every byte is compared, so that the time taken says nothing about how many were right.
  return expected.reduce((differences, byte, i) => differences | (byte ^ raw[RANDOM + i]!), 0) === 0
}

/**
 * A channel id is 10 random bytes and a 6-byte HMAC of them, 22 characters: the Worker can tell an id it made from
 * a made-up one without asking any Durable Object. A call's room id is made the same way, and neither passes for the
 * other.
 */
export const newChannelId = (secret: string): Promise<string> => newId(secret, '')
export const isChannelId = (secret: string, id: string): Promise<boolean> => isId(secret, id, '')
export const newRoomId = (secret: string): Promise<string> => newId(secret, 'call')
export const isRoomId = (secret: string, id: string): Promise<boolean> => isId(secret, id, 'call')

/** Ids, a code's secret and ciphertext are all base64url. */
export const isToken = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value)

export async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown> | null> {
  if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return null
  const text = await request.text()
  if (text.length > maxBytes) return null
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}
