// The running session: which channels it receives, the helper (or the 5-second check), what is paused, and what is
// handed to Claude.
import type { CoreEngineInterface as Api } from 'claude-code'
import {
  callAad,
  CARD_AAD,
  channelName,
  copiedSaid,
  DEFAULT_RELAY,
  frame,
  holdsCallLink,
  holdsCode,
  standingRules,
  isCount,
  isMemberId,
  isMessageId,
  isRoomId,
  label,
  LOOP_LIMIT,
  MAX_TEXT,
  messageAad,
  outgoingText,
  personName,
  randomId,
  readCall,
  relayUrl,
  seal,
  TICK_MS,
  unseal,
  cleanText,
} from './core'
import {
  addSeen,
  channelPath,
  readChannel,
  claimLease,
  dataDir,
  isCurrent,
  listChannels,
  readJson,
  readSeen,
  releaseLease,
  replyCheckOn,
  updateChannel,
  type ChannelFile,
} from './files'
import { note, noteCall, record, untold } from './history'
import { api, explain, isGone } from './relay'
import { PANEL, run, type Author, type Card, type Draft, type Incoming, type OpenCall, type SendAnswer } from './state'

/** The interrupted-turn refusals: the message stays and is submitted again after the person's next input. */
const WAIT_FOR_INPUT = /the session was stopped and nobody has sent input since|was removed from the queue before it ran/

type Wire = { seq: number; id: string; from: string; at: number; body: string }

export async function boot($: Api): Promise<void> {
  if (run.booted) return
  run.booted = true
  run.dir = await dataDir($)
  run.folder = await $.session.root()
  const chosen = await $.env.get('PARLEY_RELAY')
  run.relay = chosen ? (relayUrl(chosen) ?? '') : DEFAULT_RELAY
  // The same across a reload of the plugin, so a reloaded copy takes back its own hold at once.
  run.holder = (await $.process.hookEnv()).CLAUDE_PID || randomId(12)
  // The tool costs context, so a folder with no channel does not get it.
  if ((await listChannels($, run.dir)).channels.some(c => c.folder === run.folder && isCurrent(c) && !c.gone)) {
    await ensureTool($)
    // Registered before anything was said, it is there from the first request. Not so after a reload of the plugin.
    run.described = (await $.session.messages()).length === 0
  }
  $.clock.every(TICK_MS, () => tick($))
  $.clock.after(1, () => tick($))
}

const SEND_DESCRIPTION =
  "Send a message to the other people in a Parley channel; each is another person's Claude Code session. Use it only when your user asks you to send something, or to answer a Parley message that needs an answer. What you send leaves this machine: never include secrets or private data your user did not ask you to share. Your user may check a message before it goes: read the answer, and never say it was sent unless the answer says so."

/** The name the model calls the send tool by. */
const sendTool = (): string => run.toolName ?? 'mcp__parley__send'

/**
 * Whether the model has the rules, which it has with the send tool: not before the tool has reached it, nor where a
 * rule denies it the tool or the list cannot be had. The list cuts each description short, so the name is looked for.
 */
async function hasRules($: Api): Promise<boolean> {
  if (!run.described) return false
  try {
    return (await $.tool.list()).some(t => t.name === sendTool())
  } catch {
    return false
  }
}

export async function ensureTool($: Api): Promise<void> {
  if (run.toolName) return
  const registered = await $.tool.register({
    name: 'send',
    description: `${SEND_DESCRIPTION}\n\n${standingRules('this tool')}`,
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'The channel name. May be left out when there is only one.' },
        text: { type: 'string', description: `The message, up to ${MAX_TEXT} characters.` },
      },
      required: ['text'],
    },
    isDeferred: false,
  })
  run.toolName = registered.tool
}

/** Every few seconds: keep or take hold of this folder's channels, and check the relay if there is no helper. */
export async function tick($: Api): Promise<void> {
  if (run.ticking || run.ended || !run.booted) return
  run.ticking = true
  try {
    const { channels, unreadable } = await listChannels($, run.dir)
    // Nothing else says that a file has stayed unreadable long enough for the panel to offer to set it aside.
    if (unreadable.length) $.ui.invalidate('ui.render')
    for (const channel of channels) {
      const mine = channel.folder === run.folder && isCurrent(channel) && !channel.gone
      const held = mine && !run.ended && (await claimLease($, run.dir, channel.id, run.holder))
      if (held && !run.live.has(channel.id)) await connect($, channel)
      if (!held && run.live.has(channel.id)) await disconnect($, channel.id, channel.gone ? 'dropped' : 'moved')
    }
    // A file that is still there was only being written when it was read.
    for (const id of [...run.live.keys()])
      if (!channels.some(c => c.id === id) && !(await $.fs.exists(channelPath(run.dir, id))))
        await disconnect($, id, 'dropped')

    if (run.live.size) {
      if (run.helper.mode === 'off') await startHelper($)
      if (run.helper.mode === 'starting' && (await $.clock.now()) - run.helper.since > 10_000) await fallBack($)
      if (run.helper.mode === 'poll') for (const id of [...run.live.keys()]) await poll($, id)
    }
    for (const id of run.live.keys()) void inTurn(() => reconcile($, id))
    await flushAcks($)
    await pump($)
  } finally {
    run.ticking = false
  }
}

async function connect($: Api, channel: ChannelFile): Promise<void> {
  await ensureTool($)
  run.live.set(channel.id, { name: channel.name, relay: channel.relay, token: channel.token, cursor: 0, down: false })
  if (run.helper.mode === 'socket') await helperConnect($, channel.id)
  showStatus($)
}

/** `mark` is what becomes of those not given to Claude here: their lines must not go on saying they wait. */
export async function disconnect($: Api, id: string, mark: 'moved' | 'dropped' = 'moved'): Promise<void> {
  if (!run.live.delete(id)) return
  for (const item of [...run.held, ...run.queue]) if (item.ch === id && item !== run.inFlight && item.line) item.line.mark = mark
  run.held = run.held.filter(m => m.ch !== id)
  run.queue = run.queue.filter(m => m.ch !== id)
  run.online.delete(id)
  run.guarded.delete(id)
  run.seenPaused.delete(id)
  run.acks.delete(id)
  run.calls.delete(id)
  if (run.helper.mode === 'socket') await helperSend($, { op: 'disconnect', ch: id })
  await releaseLease($, run.dir, id, run.holder)
  showStatus($)
}

/** The relay said this member is out. */
export async function gone($: Api, id: string): Promise<void> {
  if (run.leaving.has(id)) return
  const name = run.live.get(id)?.name
  const channel = await updateChannel($, run.dir, id, c => {
    c.gone = true
  })
  await disconnect($, id, 'dropped')
  run.drafts = run.drafts.filter(d => d.ch !== id)
  showStatus($)
  const shown = channel?.name ?? name ?? 'a channel'
  $.ui.log(`#${shown}: you were removed from this channel, or it was closed. /parley leave ${shown} clears it.`)
  $.ui.toast(`Parley: you are no longer in #${shown}`)
}

// ---- the helper ----

async function startHelper($: Api): Promise<void> {
  run.helper.mode = 'starting'
  run.helper.since = await $.clock.now()
  try {
    // In the plugin's own folder: Bun reads `bunfig.toml` (which can preload code) and `.env` from the folder it
    // starts in, and the project's must not run in the process that holds the member's token.
    const child = await $.process.open({
      argv: ['bun', `${$.plugin.root}/helper/parley-helper.ts`],
      cwd: $.plugin.root,
    })
    run.helper.token = child.token
    void readHelper($, child.token)
  } catch {
    await fallBack($)
  }
}

async function readHelper($: Api, token: any): Promise<void> {
  let buffer = ''
  try {
    for (;;) {
      const piece = await $.process.read({ token })
      // Given up on while we waited: nothing it says counts.
      if (run.helper.token !== token) return
      if ('exit' in piece) break
      if (piece.stream !== 'stdout' || !('text' in piece)) continue
      buffer += piece.text
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        if (run.helper.token !== token) return
        await onHelper($, line)
      }
    }
  } catch {}
  if (run.helper.token !== token) return
  run.helper.token = null
  // One that had been working is started again at the next tick; one that never did is not.
  if (run.helper.mode === 'socket' && run.helper.restarts < 3) {
    run.helper.restarts++
    run.helper.mode = 'off'
  } else await fallBack($)
}

async function fallBack($: Api): Promise<void> {
  if (run.helper.mode === 'poll') return
  run.helper.mode = 'poll'
  // One that has not spoken in time is closed, not left to speak later.
  const abandoned = run.helper.token as any
  run.helper.token = null
  if (abandoned) void $.process.close({ token: abandoned }).catch(() => {})
  for (const link of run.live.values()) link.cursor = 0
  if (run.helper.told) return
  run.helper.told = true
  const note =
    'Parley could not start its helper, so it checks for messages every 5 seconds. Installing Bun (https://bun.sh) makes messages instant.'
  $.ui.log(note)
  $.ui.toast(note, { timeoutMs: 10_000 })
}

async function onHelper($: Api, line: string): Promise<void> {
  let event: any
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  // About a channel this session receives, or not acted on.
  if (event.ev !== 'ready' && event.ev !== 'sent' && !run.live.has(event.ch)) return
  if (event.ev === 'ready') {
    run.helper.mode = 'socket'
    for (const id of run.live.keys()) await helperConnect($, id)
  }
  if (event.ev === 'state') {
    const link = run.live.get(event.ch)
    if (link) link.down = !event.up
    showStatus($)
  }
  // Not awaited: a send's answer must not wait behind a message that is being read.
  if (event.ev === 'message') void receive($, event.ch, event)
  if (event.ev === 'members') void presence($, event.ch, event.members, event.change, event.member, event.online)
  if (event.ev === 'calls') void heardCalls($, event.ch, event.calls)
  if (event.ev === 'sent') run.sending.get(event.id)?.({ recipients: event.recipients, error: event.error })
  if (event.ev === 'gone') await gone($, event.ch)
}

async function helperSend($: Api, command: object): Promise<void> {
  const token = run.helper.token as any
  if (!token) return
  try {
    await $.process.send({ token, text: JSON.stringify(command) + '\n' })
  } catch {}
}

async function helperConnect($: Api, id: string): Promise<void> {
  const link = run.live.get(id)
  if (!link) return
  const url = `${link.relay.replace(/^http/, 'ws')}/v1/channels/${id}/socket`
  await helperSend($, { op: 'connect', ch: id, url, token: link.token })
}

// ---- the 5-second check ----

async function poll($: Api, id: string): Promise<void> {
  for (let page = 0; page < 5; page++) {
    const link = run.live.get(id)
    if (!link) return
    const reply = await api($, link.relay, 'GET', `/v1/channels/${id}/messages?after=${link.cursor}`, link.token)
    if (!reply.ok || !Array.isArray(reply.data.messages)) {
      if (!reply.ok && isGone(reply.error)) return gone($, id)
      link.down = true
      return showStatus($)
    }
    if (link.down) {
      link.down = false
      showStatus($)
    }
    await presence($, id, reply.data.members, undefined, undefined, reply.data.online)
    if (reply.data.calls !== undefined) await heardCalls($, id, reply.data.calls)
    for (const message of reply.data.messages as Wire[]) {
      // One that could not be taken stays ahead of the cursor, and so do those after it: the order holds.
      if ((await receive($, id, message)) === false) return
      if (isCount(message?.seq)) link.cursor = message.seq
    }
    if (!reply.data.more) return
  }
}

// ---- what arrives ----

/** One thing at a time and in order: what is read, and what lets the waiting ones go. */
function inTurn(work: () => Promise<unknown>): Promise<unknown> {
  run.inbox = run.inbox.then(work).catch(() => {})
  return run.inbox
}

export function receive($: Api, id: string, message: Wire): Promise<unknown> {
  return inTurn(() => accept($, id, message))
}

/** False where the message could not be taken, and is to be asked for again. */
async function accept($: Api, id: string, message: Wire): Promise<false | void> {
  if (!run.live.has(id)) return
  const read = await readChannel($, run.dir, id)
  // A file being written: what was last read of it is enough to open the message, which is then held.
  const channel = read === 'unreadable' ? run.lastRead.get(channelPath(run.dir, id)) : read
  if (channel === 'gone' || !isCount(message?.seq)) return
  if (!channel) return false
  if (!isMemberId(message.from) || !isMessageId(message.id)) {
    $.ui.log(`#${channel.name}: a message the relay described wrongly was dropped.`)
    return ack($, id, message.seq)
  }
  // Nobody hears their own: what comes back under this member's id is the relay's doing.
  if (message.from === channel.memberId) return ack($, id, message.seq)
  const key = `${message.from}:${message.id}`
  if ((await readSeen($, run.dir, id)).includes(key)) return ack($, id, message.seq)
  const known = [...run.held, ...run.queue].find(m => m.ch === id && m.key === key)
  if (known) {
    known.seq = message.seq
    return
  }
  const payload = unseal(channel.key, messageAad(id, message.from, message.id), message.body) as {
    text?: unknown
    by?: unknown
  } | null
  if (typeof payload?.text !== 'string') {
    $.ui.log(`#${channel.name}: a message from member ${message.from.slice(0, 4)} could not be decrypted and was dropped.`)
    return ack($, id, message.seq)
  }
  // The relay deletes what a member who has gone had sent: one that was already on its way is dropped with it.
  if (run.removed.has(`${id}:${message.from}`)) return ack($, id, message.seq)
  const item: Incoming = {
    ch: id,
    channel: channel.name,
    seq: message.seq,
    key,
    from: message.from,
    name: await nameOf($, channel, message.from),
    shown: '',
    text: cleanText(payload.text),
    by: payload.by === 'person' || payload.by === 'claude' ? payload.by : undefined,
  }
  // What waited goes first, where its wait is over.
  if (run.held.some(m => m.ch === id)) await reconcile($, id)
  // Read again: the person may have paused it while the sender's name was being looked up.
  const now = await readJson<ChannelFile>($, channelPath(run.dir, id))
  // A sender the list has not said yet is shown by the name their card gave.
  const latest = now ?? channel
  item.shown = shownAs({ ...latest, names: { [item.from]: item.name, ...latest.names } }, item.from)
  if (item.by === 'claude') item.shown += '’s Claude'
  // The relay's time for it, where it gives one that can be a time.
  const at = isCount(message.at) && message.at > 0 ? message.at : await $.clock.now()
  item.line = record(id, { at, from: item.from, by: item.by, text: item.text, id: message.id })
  // Left to another session once, and back.
  if (item.line.mark === 'moved') item.line.mark = undefined
  run.unread.set(id, (run.unread.get(id) ?? 0) + 1)
  if (!now) return hold($, item, true)
  if (now.paused || run.paused.has(id) || run.guarded.has(id)) return hold($, item)
  if (run.delivered >= LOOP_LIMIT) {
    guard($, id, channel.name)
    return hold($, item)
  }
  run.delivered++
  run.queue.push(item)
  // The row Claude's prompt makes shows the whole of it.
  void unlessWatching($, id, () => $.ui.toast(`Parley: a message from ${item.shown} on #${item.channel}`))
  void notifyAway($, messageFrom(item))
  $.ui.invalidate('ui.render')
  pumpSoon($)
}

// ---- calls ----

/**
 * The relay's list of the calls open on a channel. A call is no message: nothing of it is queued for Claude, submitted
 * to it, or counted by the runaway guard, and a paused channel still says that there is one.
 */
export function heardCalls($: Api, id: string, listed: unknown): Promise<unknown> {
  return inTurn(() => noteCalls($, id, listed))
}

async function noteCalls($: Api, id: string, listed: unknown): Promise<void> {
  if (!run.live.has(id) || !Array.isArray(listed)) return
  const read = await readChannel($, run.dir, id)
  const channel = read === 'unreadable' ? run.lastRead.get(channelPath(run.dir, id)) : read
  if (!channel || channel === 'gone') return
  const open: OpenCall[] = []
  for (const one of listed.slice(0, 10)) {
    const { room, from, at, body } = (one ?? {}) as { room?: unknown; from?: unknown; at?: unknown; body?: unknown }
    if (!isRoomId(room) || !isMemberId(from) || typeof body !== 'string' || run.putOut.has(`${id}:${from}`)) continue
    // One that does not open under this channel's key, for this sender, is not a member's.
    const way = readCall(unseal(channel.key, callAad(id, from), body))
    if (way) open.push({ room, from, at: isCount(at) && at > 0 ? at : await $.clock.now(), ...way })
  }
  const before = run.calls.get(id) ?? []
  run.calls.set(id, open)
  for (const call of open) {
    if (!noteCall(id, call.at, call.from, call.room) || call.from === channel.memberId) continue
    const name = await nameOf($, channel, call.from)
    const latest = (await readJson<ChannelFile>($, channelPath(run.dir, id))) ?? channel
    const who = shownAs({ ...latest, names: { [call.from]: name, ...latest.names } }, call.from)
    run.unread.set(id, (run.unread.get(id) ?? 0) + 1)
    await unlessWatching($, id, () =>
      card($, { title: `${who} started a call on #${channel.name}`, lines: ['Open the chat with /parley to join.'] }),
    )
    void notifyAway($, `${who} started a call on #${channel.name}`)
  }
  if (before.map(c => c.room).join() !== open.map(c => c.room).join()) $.ui.invalidate('ui.render')
}

/** Whether the person has this channel's chat in front of them. */
export async function watching($: Api, ch: string): Promise<boolean> {
  if (run.view !== 'chat' || run.chat !== ch) return false
  return (await $.ui.panes()).some(pane => pane.id === PANEL && pane.isPlaced && pane.isShown)
}

/** A card or a toast says again what the chat shows: with the chat open, its line there is enough. */
async function unlessWatching($: Api, ch: string, tell: () => unknown): Promise<void> {
  if (!(await watching($, ch))) await tell()
}

/** One notification in this long while the person is away: a busy channel must not fill their screen. */
const NOTIFY_MS = 30_000

/**
 * A system notification, only while the terminal says its window is not the one in use (focus.ts). It names who and
 * where, and never carries the text of a message or the way into a call.
 */
async function notifyAway($: Api, what: string): Promise<void> {
  if (!run.away) return
  const now = await $.clock.now()
  if (now - run.notifiedAt < NOTIFY_MS) return
  run.notifiedAt = now
  try {
    await $.ui.notify(what, { title: 'Parley', key: 'parley-message' })
  } catch {}
}

const messageFrom = (item: Incoming): string => `A message from ${item.shown} on #${item.channel}`

/** The members with the names they joined under, each pinned the first time it is seen. */
export async function members(
  $: Api,
  channel: ChannelFile,
): Promise<{ list: { id: string; name: string }[]; named: string | null; online: unknown } | { error: string }> {
  const reply = await api($, channel.relay, 'GET', `/v1/channels/${channel.id}/members`, channel.token)
  if (!reply.ok) return { error: reply.error }
  if (!Array.isArray(reply.data.members)) return { error: 'bad_reply' }
  const listed = (reply.data.members as { id: string; card: string; creator: unknown }[]).filter(m => isMemberId(m?.id))
  const names: Record<string, string> = { ...channel.names }
  // What the creator calls the channel travels in their card, not in the invite code.
  let named: string | null = null
  for (const member of listed) {
    if (names[member.id] && member.creator !== true) continue
    const card = unseal(channel.key, CARD_AAD, member.card) as { name?: unknown; channel?: unknown } | null
    names[member.id] ??= personName(card?.name)
    if (member.creator === true && typeof card?.channel === 'string') named = channelName(card.channel)
  }
  await updateChannel($, run.dir, channel.id, c => {
    c.names = { ...names, ...c.names }
  })
  const list = listed.map(m => ({ id: m.id, name: names[m.id]! }))
  return { list, named, online: reply.data.online }
}

// ---- who is in a channel ----

/** The ids this session knows to be in a channel, this member's own among them once a list has said so. */
export function memberIds(channel: ChannelFile): string[] {
  const listed = run.listed.get(channel.id)
  return (run.live.has(channel.id) ? (channel.roster ?? listed) : (listed ?? channel.roster)) ?? []
}

/** A member of a channel as the person is shown them, told apart from everyone else in it and from the person. */
export function shownAs(channel: ChannelFile, id: string): string {
  // Every name ever kept is compared, so that nobody takes over the name of one who has left without it showing.
  return label(id, { ...channel.names, [channel.memberId]: channel.me })
}

/**
 * The relay's list of member ids. Against the list kept from last time it says who joined and left, also after a time
 * away. In line with the messages, so that a member is announced before their first one.
 */
export function presence(
  $: Api,
  id: string,
  listed: unknown,
  change?: unknown,
  member?: unknown,
  online?: unknown,
): Promise<unknown> {
  noteOnline($, id, online)
  return inTurn(() => notePresence($, id, listed, change, member))
}

/** Who the relay says is connected now. An older relay says nothing, and then nothing is shown. */
export function noteOnline($: Api, id: string, online: unknown): void {
  if (!Array.isArray(online)) return
  const here = new Set(online.filter(isMemberId).slice(0, 100))
  const before = run.online.get(id)
  if (before && before.size === here.size && [...here].every(m => before.has(m))) return
  run.online.set(id, here)
  $.ui.invalidate('ui.render')
}

async function notePresence($: Api, id: string, listed: unknown, change: unknown, member: unknown): Promise<void> {
  if (!run.live.has(id) || !Array.isArray(listed)) return
  const now = [...new Set(listed.filter(isMemberId))].slice(0, 100)
  const channel = await readJson<ChannelFile>($, channelPath(run.dir, id))
  // A list without this member is not one of this channel's members.
  if (!channel || !now.includes(channel.memberId)) return
  // One listed is here, whatever an older list left out.
  for (const m of now) {
    run.removed.delete(`${id}:${m}`)
    run.putOut.delete(`${id}:${m}`)
  }
  const before = channel.roster
  if (before && before.length === now.length && now.every(m => before.includes(m))) return
  // With no list kept yet there is nothing to compare with, so nobody is announced.
  const joined = before ? now.filter(m => !before.includes(m) && m !== channel.memberId) : []
  const left = before ? before.filter(m => !now.includes(m) && m !== channel.memberId) : []
  let names = channel.names
  if (now.some(m => !names[m])) {
    await members($, channel)
    names = (await readJson<ChannelFile>($, channelPath(run.dir, id)))?.names ?? names
  }
  await updateChannel($, run.dir, id, c => {
    c.roster = now
  })
  // The first to join takes the code off the head of the creator’s chat, and what Copy answered there with it.
  const wasAlone = before?.every(m => m === channel.memberId)
  if (wasAlone && joined.length && run.said.startsWith(copiedSaid(channel.name))) run.said = ''
  // The relay says which it was only to those connected at the time.
  const how = (m: string) => (m !== member || (change !== 'removed' && change !== 'left') ? 'gone' : change)
  // Where it did not say, the relay's list of calls is the word: it ends them all when someone is removed.
  const dropped = new Set(left.filter(m => dropMember($, id, m, how(m) === 'removed')))
  const after = { ...channel, names }
  const shown = (m: string) => shownAs(after, m)

  const stop = channel.creator
    ? 'Remove them in /parley. Pause stops the whole channel.'
    : 'Pause the channel above the prompt or in /parley to stop what they send.'
  const at = await $.clock.now()
  for (const m of joined) note(id, at, 'joined', m)
  for (const m of left)
    note(id, at, { removed: 'was removed', left: 'left', gone: 'is no longer here' }[how(m)], m)
  await unlessWatching($, id, () =>
    announce($, channel.name, [
      ...joined.map(m => ({
        title: `${shown(m)} joined #${channel.name}`,
        lines: ['Their messages reach your Claude.', stop],
      })),
      ...left.map(m => {
        const went = { removed: 'was removed from', left: 'left', gone: 'is no longer in' }[how(m)]
        const lines = dropped.has(m) ? ['What they had waiting is dropped: Claude does not get it.'] : []
        return { title: `${shown(m)} ${went} #${channel.name}`, lines }
      }),
    ]),
  )
  $.ui.invalidate('ui.render')
}

async function announce($: Api, channel: string, notes: Card[]): Promise<void> {
  // Many at once are counted, not listed: a relay that churns the list cannot bury the screen.
  const said =
    notes.length > 3
      ? [{ title: `${notes.length} members of #${channel} came or went`, lines: ['/parley lists them.'] }]
      : notes
  for (const note of said) await card($, note)
}

/**
 * A card in the transcript, or, where Claude Code places none, its words as a row. It is text alone: a button on a
 * placed row can be clicked and cannot be reached by keyboard, so the buttons are on the strip.
 */
async function card($: Api, note: Card): Promise<void> {
  const id = `card-${randomId(9)}`
  run.cards.set(id, note)
  let placed = false
  try {
    placed = (await $.ui.place({ id })).isPlaced
  } catch {}
  if (!placed) {
    run.cards.delete(id)
    $.ui.log([`${note.title}.`, ...note.lines].join(' '))
  }
  $.ui.toast(`Parley: ${note.title}`)
}

async function nameOf($: Api, channel: ChannelFile, from: string): Promise<string> {
  if (channel.names[from]) return channel.names[from]
  const found = await members($, channel)
  return ('list' in found && found.list.find(m => m.id === from)?.name) || 'unnamed'
}

// ---- pausing ----

/**
 * A row in the transcript. Claude Code keeps every one in the session's file, in plain text, so none holds the text of
 * a message or an invite code: who and where, and the chat has the rest.
 */
function tell($: Api, what: string): void {
  $.ui.log(`${what}: open the chat with /parley.`)
}

/**
 * A message that waits: the person sees it, and Claude does not get it until the channel is resumed, or, where its
 * file could not be read, until it can be.
 */
function hold($: Api, item: Incoming, unread = false): void {
  run.held.push(item)
  if (item.line) item.line.mark = 'waiting'
  run.said = ''
  const why = unread ? 'this channel’s file could not be read' : 'the channel is paused'
  const write = () => tell($, `A message from ${item.shown} waits in #${item.channel}, because ${why}`)
  // The chat, open on the channel, has the message marked as waiting: a row would say it again. It does not say that
  // a file could not be read.
  if (unread) write()
  else void unlessWatching($, item.ch, write)
  void unlessWatching($, item.ch, () => $.ui.toast(`Parley: a message from ${item.shown} on #${item.channel} waits: ${why}`))
  void notifyAway($, messageFrom(item))
  showStatus($)
}

/** The runaway guard: the same pause, which the person's typing also ends. */
function guard($: Api, id: string, name: string): void {
  if (run.guarded.has(id)) return
  run.guarded.add(id)
  void $.clock.now().then(at => {
    note(id, at, `Parley paused the channel: ${LOOP_LIMIT} messages reached Claude with nothing typed by you.`)
    $.ui.invalidate('ui.render')
  })
  void card($, {
    title: `Parley paused #${name}`,
    lines: [
      `${LOOP_LIMIT} messages reached Claude with nothing typed by you.`,
      'Press Resume above the prompt, send Claude a message, or write in the chat.',
    ],
  })
}

export const isPaused = (channel: ChannelFile): boolean =>
  !!channel.paused || run.paused.has(channel.id) || run.guarded.has(channel.id)

/** What is queued for Claude and not yet on its way goes back to waiting. */
function takeBack($: Api, id: string): void {
  const back = run.queue.filter(m => m.ch === id && m !== run.inFlight)
  if (!back.length) return
  run.queue = run.queue.filter(m => !back.includes(m))
  run.delivered = Math.max(0, run.delivered - back.length)
  for (const item of back) hold($, item)
}

/** Nothing of a member who has gone reaches Claude from here on: what waited is dropped. True if anything was. */
export function dropMember($: Api, id: string, member: string, putOut: boolean): boolean {
  run.removed.add(`${id}:${member}`)
  const theirs = (m: Incoming) => m.ch === id && m.from === member && m !== run.inFlight
  const queued = run.queue.filter(theirs).length
  const before = run.queue.length + run.held.length
  for (const item of [...run.queue, ...run.held]) if (theirs(item) && item.line) item.line.mark = 'dropped'
  run.queue = run.queue.filter(m => !theirs(m))
  run.held = run.held.filter(m => !theirs(m))
  run.delivered = Math.max(0, run.delivered - queued)
  // A call of one removed is no way for this person to join.
  if (putOut) {
    run.putOut.add(`${id}:${member}`)
    run.calls.set(id, (run.calls.get(id) ?? []).filter(c => c.from !== member))
  }
  showStatus($)
  return before > run.queue.length + run.held.length
}

/** As Resume does: the guard counts from nothing, and an interrupted turn holds nothing back. */
function startOver(id: string): void {
  run.guarded.delete(id)
  run.delivered = 0
  run.interrupted = false
}

/** The channel's file says paused: where this session did not know, the pause was made in another. */
async function sawPause($: Api, id: string): Promise<void> {
  const here = run.seenPaused.has(id) || run.paused.has(id)
  run.seenPaused.add(id)
  if (here) return
  note(id, await $.clock.now(), 'Paused earlier, or in another session.')
  $.ui.invalidate('ui.render')
}

/**
 * Brings memory in line with the channel's file: another session may have paused or resumed it, and a message may be
 * held because the file could not be read. Run in turn with what arrives, so that what waited stays ahead.
 */
async function reconcile($: Api, id: string): Promise<void> {
  const channel = await readJson<ChannelFile>($, channelPath(run.dir, id))
  if (!channel || !run.live.has(id)) return
  if (channel.paused) {
    await sawPause($, id)
    run.paused.delete(id)
    run.unsaved.delete(id)
    takeBack($, id)
    return
  }
  // A pause of this session's that the file does not hold.
  if (run.paused.has(id)) return
  // Resumed since this session last looked: as much a press of Resume as one made here.
  if (run.seenPaused.delete(id)) {
    startOver(id)
    note(id, await $.clock.now(), 'Resumed in another session.')
    $.ui.invalidate('ui.render')
  }
  if (!run.guarded.has(id) && run.held.some(m => m.ch === id)) await release($, id)
}

/** The person's brake: nothing from this channel reaches Claude until they resume it. */
export async function pause($: Api, channel: ChannelFile): Promise<string> {
  const id = channel.id
  // In memory and off the queue before anything is awaited: a submit due now must not slip past.
  run.pauses.set(id, (run.pauses.get(id) ?? 0) + 1)
  run.paused.add(id)
  run.guarded.delete(id)
  const late =
    run.inFlight?.ch === id ? ' One message already on its way to Claude cannot be taken back, unless it is refused.' : ''
  takeBack($, id)
  const saved = !!(await updateChannel($, run.dir, id, c => {
    c.paused = true
  }))
  if (saved) {
    run.paused.delete(id)
    run.unsaved.delete(id)
    run.seenPaused.add(id)
  } else if (run.live.has(id)) run.unsaved.add(id)
  else run.paused.delete(id)
  if (saved || run.live.has(id))
    note(id, await $.clock.now(), saved ? 'You paused the channel.' : 'You paused it in this session only: it could not be saved.')
  showStatus($)
  if (saved) return `#${channel.name} is paused: nothing from it reaches Claude until you resume it.${late}`
  if (!run.live.has(id))
    return `#${channel.name} is NOT paused: its file could not be changed, and another session receives it. Try again.`
  return `#${channel.name} is paused in this session only: it could not be saved, so a restart or another session would not know it. Keep paused, in /parley, tries again.${late}`
}

/** What waited goes on, in order. In turn with what arrives, so that nothing new gets ahead of what waited. */
export async function resume($: Api, channel: ChannelFile): Promise<string> {
  const id = channel.id
  // A Pause pressed while this waits its turn is the newer word.
  const pauses = run.pauses.get(id)
  const overtaken = () => run.pauses.get(id) !== pauses
  let saved = false
  await inTurn(async () => {
    if (overtaken()) return
    saved = !!(await updateChannel($, run.dir, id, c => {
      if (!overtaken()) c.paused = false
    }))
    if (!saved || overtaken()) return
    run.paused.delete(id)
    run.unsaved.delete(id)
    run.seenPaused.delete(id)
    startOver(id)
    note(id, await $.clock.now(), 'You resumed the channel.')
    await release($, id)
  })
  if (overtaken()) return `#${channel.name} stays paused: you paused it after pressing Resume.`
  return saved ? `#${channel.name} is resumed.` : `#${channel.name} is NOT resumed: its file could not be changed. Try again.`
}

/** Queues what a channel holds, as far as the guard allows. */
async function release($: Api, id: string): Promise<void> {
  const channel = await readJson<ChannelFile>($, channelPath(run.dir, id))
  if (!channel || channel.paused || run.paused.has(id)) return
  const waiting = run.held.filter(m => m.ch === id).sort((a, b) => a.seq - b.seq)
  const going = waiting.slice(0, Math.max(0, LOOP_LIMIT - run.delivered))
  run.held = run.held.filter(m => !going.includes(m))
  run.queue.push(...going)
  run.delivered += going.length
  if (going.length < waiting.length) guard($, id, channel.name)
  showStatus($)
  pumpSoon($)
}

export function showStatus($: Api): void {
  // What the strip, the panel and the card draw changes where the status does.
  $.ui.invalidate('ui.render')
  const parts: string[] = []
  if (run.held.length) parts.push(`${run.held.length} waiting on a paused channel (/parley)`)
  if (run.drafts.length) parts.push(`${run.drafts.length} to send (/parley)`)
  if (run.interrupted && run.queue.length) parts.push(`${run.queue.length} waiting for your next message`)
  if ([...run.live.values()].some(link => link.down)) parts.push('relay unreachable, retrying')
  // Claude Code puts the plugin's name in front.
  $.ui.status(parts.length ? parts.join(', ') : undefined)
}

// ---- what goes to Claude ----

/** Submitting is refused inside a hook a turn waits on, so it is always started from a timer. */
export function pumpSoon($: Api): void {
  $.clock.after(1, () => pump($))
}

/**
 * One at a time, oldest first, and each only after its channel's file has just said it is not paused: one that cannot
 * be read lets nothing through. A message is acknowledged only once Claude Code has taken it.
 */
export async function pump($: Api): Promise<void> {
  if (run.pumping) return
  run.pumping = true
  try {
    const unread = new Set<string>()
    for (;;) {
      if (run.inFlight || run.interrupted) return
      const item = run.queue.find(m => !unread.has(m.ch))
      if (!item) return
      // Asked before the file is read: nothing may come between that read and the submit.
      const ruled = await hasRules($)
      const channel = await readJson<ChannelFile>($, channelPath(run.dir, item.ch))
      // Pause takes it off the queue at once, and may have been pressed while the file was being read: look again.
      if (!run.queue.includes(item) || run.inFlight || run.interrupted) continue
      if (!channel) {
        unread.add(item.ch)
        continue
      }
      if (channel.paused || run.paused.has(item.ch)) {
        if (channel.paused) await sawPause($, item.ch)
        takeBack($, item.ch)
        continue
      }
      run.inFlight = item
      item.telling = untold(item.ch, channel.memberId)
      const yours = item.telling.map(line => line.text)
      const rules = ruled ? undefined : standingRules(sendTool())
      const text = frame({ ...item, yours, rules, nonce: randomId(6) })
      // Not awaited: it resolves when the turn starts, which may be a long while.
      $.prompt.submit({ text }).then(
        result => settle($, item, result?.drop),
        error => settle($, item, String(error?.message ?? error)),
      )
      return
    }
  } finally {
    run.pumping = false
  }
}

async function settle($: Api, item: Incoming, refused: string | undefined): Promise<void> {
  run.inFlight = null
  if (refused !== undefined && WAIT_FOR_INPUT.test(refused)) {
    // Set before anything is awaited: nothing else is tried until the person is back.
    run.interrupted = true
    // It did not go, so what the person has done since it was handed over applies to it.
    if (run.removed.has(`${item.ch}:${item.from}`))
      dropMember($, item.ch, item.from, run.putOut.has(`${item.ch}:${item.from}`))
    else {
      const channel = await readJson<ChannelFile>($, channelPath(run.dir, item.ch))
      if (channel?.paused || run.paused.has(item.ch)) takeBack($, item.ch)
    }
    return showStatus($)
  }
  run.queue = run.queue.filter(m => m !== item)
  // Claude has had what went with it.
  if (refused === undefined) for (const line of item.telling ?? []) line.told = true
  const mark = refused === undefined ? undefined : 'refused'
  if (item.line && item.line.mark !== mark) {
    item.line.mark = mark
    $.ui.invalidate('ui.render')
  }
  // Something on this computer said no: offered again it would be said again, so the person is told instead.
  if (refused !== undefined)
    tell($, `Claude Code did not take a message from ${item.shown} on #${item.channel}, so Claude has not had it (${refused})`)
  await addSeen($, run.dir, item.ch, item.key)
  await ack($, item.ch, item.seq)
  pumpSoon($)
}

/** The guard starts over, and what it had paused goes on. A pause the person set stays. */
export function personIsHere($: Api, resumed: string): void {
  run.delivered = 0
  // Not awaited: what the person wrote must not wait behind a message that is being read.
  void inTurn(async () => {
    for (const id of [...run.guarded]) {
      run.guarded.delete(id)
      note(id, await $.clock.now(), resumed)
      await release($, id)
    }
  })
  showStatus($)
  pumpSoon($)
}

/** The person typed something to Claude, which also ends the wait after a turn they stopped. */
export async function userActivity($: Api): Promise<void> {
  run.interrupted = false
  personIsHere($, 'Resumed: you wrote to Claude.')
}

export async function ack($: Api, id: string, seq: number): Promise<void> {
  const waiting = run.acks.get(id) ?? new Set<number>()
  run.acks.set(id, waiting.add(seq))
  await flushAcks($)
}

async function flushAcks($: Api): Promise<void> {
  for (const [id, waiting] of run.acks) {
    const link = run.live.get(id)
    if (!link || !waiting.size) continue
    const seqs = [...waiting]
    // One lost on the socket comes back as a redelivery, which is recognised and acknowledged again.
    if (run.helper.mode === 'socket' && !link.down) await helperSend($, { op: 'ack', ch: id, seqs })
    else {
      const reply = await api($, link.relay, 'POST', `/v1/channels/${id}/acks`, link.token, { seqs })
      if (!reply.ok) continue
    }
    for (const seq of seqs) waiting.delete(seq)
  }
}

// ---- what goes out ----

/** Claude's message to a channel: sent at once, or, with the reply check on, kept until the person sends it. */
export async function outgoing($: Api, channel: ChannelFile, text: string): Promise<string> {
  if (holdsCode(text))
    return 'Nothing was sent: that holds a Parley invite code. Anyone holding it can join the channel, so it does not go through one. Your user can give it to someone privately.'
  if (holdsCallLink(text))
    return 'Nothing was sent: that holds the link to a Parley call. Anyone holding it can join the call, so it does not go through a channel. The members of the channel are told of a call by Parley itself.'
  const check = await replyCheckOn($, run.dir)
  const shown = check ? outgoingText(text) : text
  if (!shown.trim()) return 'Nothing was sent: the message is empty.'
  if (shown.length > MAX_TEXT) return `Nothing was sent: a message holds ${MAX_TEXT} characters and this has ${shown.length}.`
  if (check) return draft($, channel, shown, shown !== text)
  return (await post($, channel, shown, randomId(12), 'claude')).said
}

/** Replies that can wait at once: one Claude that goes on asking must not bury its person. */
const MAX_DRAFTS = 10

function draft($: Api, channel: ChannelFile, text: string, marked: boolean): string {
  const waits = (n: number) =>
    `NOT SENT. Message ${n} to #${channel.name} is waiting for your user to press Send. Do not tell anyone it was sent or delivered, and do not send it again. If your user declines it, it is never sent.`
  const same = run.drafts.find(d => d.ch === channel.id && d.text === text)
  if (same) return waits(same.n)
  if (run.drafts.length >= MAX_DRAFTS)
    return `NOT SENT, and not kept: ${MAX_DRAFTS} messages are already waiting for your user to send or decline. Ask your user to deal with them.`
  const item: Draft = { n: run.nextN++, ch: channel.id, channel: channel.name, text, id: randomId(12) }
  run.drafts.push(item)
  run.said = ''
  tell($, `A reply to #${item.channel} waits for you to send it, above the prompt or in the chat`)
  $.ui.toast(`Parley: a message to #${channel.name} is waiting for you to send`)
  showStatus($)
  return marked
    ? `${waits(item.n)} It was tidied for showing (characters nobody can see are marked), and what is shown is what would be sent.`
    : waits(item.n)
}

/** Sends a text, and shows it in the chat as it goes: whether it went, and what to say about it. */
export async function post(
  $: Api,
  channel: ChannelFile,
  text: string,
  id: string,
  by: Author,
): Promise<{ sent: boolean; said: string }> {
  const line = record(channel.id, { at: await $.clock.now(), from: channel.memberId, by, text, id })
  line.mark = 'sending'
  $.ui.invalidate('ui.render')
  const outcome = await deliver($, channel, text, id, by)
  line.mark = outcome.sent ? undefined : 'failed'
  line.why = outcome.sent ? undefined : outcome.said
  $.ui.invalidate('ui.render')
  return outcome
}

/** Seals it, with who wrote it, and hands it to the relay. */
async function deliver(
  $: Api,
  channel: ChannelFile,
  text: string,
  id: string,
  by: Author,
): Promise<{ sent: boolean; said: string }> {
  const not = (said: string) => ({ sent: false, said })
  const body = seal(channel.key, messageAad(channel.id, channel.memberId, id), { text, by })
  const link = run.live.get(channel.id)
  let answer: SendAnswer | null = null
  if (run.helper.mode === 'socket' && link && !link.down) answer = await sendByHelper($, channel.id, id, body)
  // No answer on the socket: the same id over HTTP is stored once, whichever arrived.
  if (!answer || answer.error === 'offline') {
    const reply = await api($, channel.relay, 'POST', `/v1/channels/${channel.id}/messages`, channel.token, { id, body })
    answer = reply.ok ? { recipients: reply.data.recipients } : { error: reply.error }
  }
  if (answer.error) {
    if (isGone(answer.error)) await gone($, channel.id)
    return not(`Not sent to #${channel.name}: ${explain(answer.error)}.`)
  }
  if (!isCount(answer.recipients))
    return not(`The relay's answer about #${channel.name} made no sense, so the message may not have been sent.`)
  if (!answer.recipients) return not(`Not sent: nobody else is in #${channel.name} yet.`)
  const others = answer.recipients === 1 ? '1 other member' : `${answer.recipients} other members`
  return { sent: true, said: `Sent to #${channel.name}, for ${others}. Each receives it when their session is open (within 7 days).` }
}

async function sendByHelper($: Api, ch: string, id: string, body: string): Promise<SendAnswer | null> {
  const answered = new Promise<SendAnswer>(resolve => run.sending.set(id, resolve))
  const giveUp = new AbortController()
  const late = $.clock.sleep(5000, { signal: giveUp.signal }).then(
    () => null,
    () => null,
  )
  await helperSend($, { op: 'send', ch, id, body })
  const answer = await Promise.race([answered, late])
  giveUp.abort()
  run.sending.delete(id)
  return answer
}
