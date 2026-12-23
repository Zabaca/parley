// Starting and joining a call, which is a page in the person's own browser. The link to it lets anyone who has it in,
// so like the invite code it goes to the browser, the clipboard or the panel, and never into a row of the transcript,
// a command's answer or anything Claude reads.
import type { CoreEngineInterface as Api, RenderSurface } from 'claude-code'
import { callAad, callLink, isRoomId, randomId, seal } from './core'
import type { ChannelFile } from './files'
import { noteCall } from './history'
import { gone } from './live'
import { api, explain, isGone } from './relay'
import { run, type OpenCall } from './state'

/** How long the opener is watched for saying it could not. */
const OPENING_MS = 3000

const ENDED = 'That call has ended.'
/** What a relay from before calls answers: to the creator one way, to anyone else another. */
const BEFORE_CALLS = ['not_creator', 'not_found', 'http_404']

/**
 * What opens an address in this person's browser, where one can be opened on the computer they are at. The address
 * is one argument of the program's: no shell reads it.
 */
async function opener($: Api): Promise<string[] | null> {
  const { platform, isHosted, isWorkspaceRemote } = await $.session.info()
  if (isHosted || isWorkspaceRemote) return null
  // Over ssh a browser would open on the computer at the far end.
  if ((await $.env.get('SSH_CONNECTION')) || (await $.env.get('SSH_TTY'))) return null
  if (platform === 'macos') return ['open']
  if (platform === 'windows' || platform === 'wsl') return ['rundll32.exe', 'url.dll,FileProtocolHandler']
  if (platform === 'linux' && ((await $.env.get('DISPLAY')) || (await $.env.get('WAYLAND_DISPLAY')))) return ['xdg-open']
  return null
}

async function openInBrowser($: Api, url: string): Promise<boolean> {
  try {
    const argv = await opener($)
    if (!argv) return false
    // Some openers stay as long as the browser they started, and one killed for its time could take that with it: it
    // is given the longest there is, and only its first moments are waited for.
    const ran = $.process.run([...argv, url], { cwd: $.plugin.root, timeoutMs: 600_000 }).then(
      done => done.exitCode === 0,
      () => false,
    )
    const giveUp = new AbortController()
    const still = $.clock.sleep(OPENING_MS, { signal: giveUp.signal }).then(
      () => true,
      () => true,
    )
    const opened = await Promise.race([ran, still])
    giveUp.abort()
    return opened
  } catch {
    return false
  }
}

const find = (channel: ChannelFile, room: string): OpenCall | undefined =>
  run.calls.get(channel.id)?.find(c => c.room === room)

/** The link to a call, with this person's name filled in where it is for their own browser. */
export function linkOf(channel: ChannelFile, call: OpenCall, name: string): string | null {
  return callLink(channel.relay, { room: call.room, secret: call.secret, key: call.key, name, channel: channel.name })
}

const NO_LINK = 'This channel’s relay address is not one a call can be opened on.'

export async function joinCall($: Api, channel: ChannelFile, room: string): Promise<string> {
  const call = find(channel, room)
  if (!call) return ENDED
  const url = linkOf(channel, call, channel.me)
  if (!url) return NO_LINK
  run.linkShown = ''
  if (await openInBrowser($, url)) return 'Opening the call in your browser. If nothing opens, press Copy link under the call.'
  run.linkShown = room
  return 'No browser can be opened here. Open the link under the call on your own computer: anyone who has it can join.'
}

export async function copyCallLink($: Api, channel: ChannelFile, room: string, surface?: RenderSurface): Promise<string> {
  const call = find(channel, room)
  if (!call) return ENDED
  // With no name in it: it may be given to someone else.
  const url = linkOf(channel, call, '')
  if (!url) return NO_LINK
  let copied = false
  try {
    copied = (await $.ui.copy({ text: url, surface })).isCopied
  } catch {}
  if (copied) return 'The call link is on your clipboard. Anyone who has it can join the call.'
  run.linkShown = room
  return 'The clipboard did not take it: select the link under the call.'
}

/** The Call button: the newest call that is open on the channel, or a new one, opened in the person's browser. */
export async function startCall($: Api, channel: ChannelFile): Promise<string> {
  const newest = run.calls.get(channel.id)?.at(-1)
  if (newest) return joinCall($, channel, newest.room)
  if (run.calling.has(channel.id)) return ''
  run.calling.add(channel.id)
  try {
    // Made here: the relay is given the secret's hash, and never the key.
    const secret = randomId(12)
    const key = randomId(32)
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    const body = seal(channel.key, callAad(channel.id, channel.memberId), { secret, key })
    const reply = await api($, channel.relay, 'POST', `/v1/channels/${channel.id}/calls`, channel.token, { hash, body })
    if (!reply.ok) {
      if (isGone(reply.error)) await gone($, channel.id)
      const why = BEFORE_CALLS.includes(reply.error) ? 'this relay runs an older Parley, which has no calls' : explain(reply.error)
      return `No call: ${why}.`
    }
    const { room } = reply.data
    if (!isRoomId(room)) return 'No call: the relay’s answer made no sense.'
    const at = await $.clock.now()
    const call = { room, from: channel.memberId, at, secret, key }
    // Its line and its buttons are there at once, also where the relay's own word of it is still on its way.
    run.calls.set(channel.id, [...(run.calls.get(channel.id) ?? []).filter(c => c.room !== room), call])
    noteCall(channel.id, at, channel.memberId, room)
    $.ui.invalidate('ui.render')
    return joinCall($, channel, room)
  } finally {
    run.calling.delete(channel.id)
  }
}
