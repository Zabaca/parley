import type { CoreEngineInterface as Api } from 'claude-code'

export type Reply = { ok: true; data: any } | { ok: false; error: string }

/** The relay no longer knows this member: it was removed, or the channel was closed. */
export const isGone = (error: string): boolean => error === 'not_a_member' || error === 'no_channel'

export async function api(
  $: Api,
  relay: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<Reply> {
  try {
    const response = await $.http.fetch(relay + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: 10_000,
    })
    let data: any = null
    try {
      data = JSON.parse(response.text)
    } catch {}
    if (response.ok && data) return { ok: true, data }
    return { ok: false, error: typeof data?.error === 'string' ? data.error : `http_${response.status}` }
  } catch {
    return { ok: false, error: 'unreachable' }
  }
}

const REASONS: Record<string, string> = {
  unreachable: 'the relay could not be reached',
  rate_limited: 'too many messages in a minute (the limit is 20)',
  too_many_requests: 'the relay has had too many requests from your network in the last minute; try again shortly',
  too_large: 'the message is too large',
  relay_not_ready: 'the relay is not set up yet',
  channel_backlog_full: 'the channel is holding as many unread messages as it can (500)',
  channel_full: 'the channel already has as many members as it can (20)',
  call_limit: 'the channel already has as many calls open as it can (3)',
  bad_code: 'the invite code is wrong or has been replaced; ask the creator for the current one',
  bad_request: 'the relay did not understand the request. It may be running an older Parley',
  bad_create_key: 'the relay refused the create key',
  not_a_member: 'you are no longer a member of this channel',
  no_channel: 'the channel has been closed',
  not_creator: 'only the channel’s creator can do that',
  no_member: 'there is no such member',
}

/** A reason in our words. The relay's own are never passed on: they can end up in front of Claude. */
export function explain(error: unknown): string {
  if (typeof error === 'string' && Object.hasOwn(REASONS, error)) return REASONS[error]!
  if (typeof error === 'string' && /^http_\d{3}$/.test(error)) return `the relay answered with status ${error.slice(5)}`
  return 'the relay gave a reason this version of Parley does not know'
}
