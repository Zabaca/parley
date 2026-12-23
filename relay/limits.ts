// What one channel and one call accept. Production sets none of the LIMIT_ variables; the tests lower them.
export type Limits = {
  /** Characters of one message's ciphertext (base64url). 8,000 characters of text fit with room to spare. */
  body: number
  /** Characters of a member's encrypted name. */
  card: number
  /** Messages one member may send in a minute. Starting a call counts as one. */
  perMinute: number
  members: number
  /** Messages kept for members who have not acknowledged them. */
  stored: number
  /** Sockets one member may hold; the oldest closes when another opens. */
  sockets: number
  /** How long an unacknowledged message is kept. */
  ttlMs: number
  /** Calls one channel may have open at once. */
  calls: number
  /** Characters of what a call's starter sealed for the other members. */
  callBody: number
  /** People on one call. */
  people: number
  /** A call nobody is on ends after this long. */
  callIdleMs: number
  /** A call ends after this long, whoever is on it. */
  callMaxMs: number
  /** Signalling messages one person on a call may send in a minute. */
  signalsPerMinute: number
  /** Characters of one sealed signalling message. A call's offer is a few thousand. */
  signal: number
}

export type LimitVars = Partial<
  Record<
    | 'LIMIT_PER_MINUTE'
    | 'LIMIT_MEMBERS'
    | 'LIMIT_STORED'
    | 'LIMIT_TTL_MS'
    | 'LIMIT_CALLS'
    | 'LIMIT_CALL_IDLE_MS'
    | 'LIMIT_CALL_MAX_MS'
    | 'LIMIT_SIGNALS_PER_MINUTE',
    string
  >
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
    calls: over(env.LIMIT_CALLS, 3),
    callBody: 1024,
    people: 4,
    callIdleMs: over(env.LIMIT_CALL_IDLE_MS, 5 * 60 * 1000),
    callMaxMs: over(env.LIMIT_CALL_MAX_MS, 12 * 60 * 60 * 1000),
    signalsPerMinute: over(env.LIMIT_SIGNALS_PER_MINUTE, 600),
    signal: 32_000,
  }
}
