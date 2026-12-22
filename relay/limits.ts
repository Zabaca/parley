// What one channel accepts. Production sets none of the LIMIT_ variables; the tests lower them.
export type Limits = {
  /** Characters of one message's ciphertext (base64url). 8,000 characters of text fit with room to spare. */
  body: number
  /** Characters of a member's encrypted name. */
  card: number
  /** Messages one member may send in a minute. */
  perMinute: number
  members: number
  /** Messages kept for members who have not acknowledged them. */
  stored: number
  /** Sockets one member may hold; the oldest closes when another opens. */
  sockets: number
  /** How long an unacknowledged message is kept. */
  ttlMs: number
}

export type LimitVars = Partial<
  Record<'LIMIT_PER_MINUTE' | 'LIMIT_MEMBERS' | 'LIMIT_STORED' | 'LIMIT_TTL_MS', string>
>

const over = (value: string | undefined, fallback: number): number => (value ? Number(value) : fallback)

export function limits(env: LimitVars): Limits {
  return {
    body: 48_000,
    card: 512,
    perMinute: over(env.LIMIT_PER_MINUTE, 20),
    members: over(env.LIMIT_MEMBERS, 20),
    stored: over(env.LIMIT_STORED, 500),
    sockets: 3,
    ttlMs: over(env.LIMIT_TTL_MS, 7 * 24 * 60 * 60 * 1000),
  }
}
