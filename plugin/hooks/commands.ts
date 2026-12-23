// What `/parley` and the buttons do. A command's answer is shown to the person and kept from Claude, and nothing
// secret is ever a command argument, because arguments do reach Claude: the invite code and the create key are typed
// into a pane.
import type { CoreEngineInterface as Api, RenderSurface } from 'claude-code'
import {
  CARD_AAD,
  channelName,
  copiedSaid,
  decodeCode,
  drawnName,
  DEFAULT_RELAY,
  encodeCode,
  holdsCallLink,
  holdsCode,
  isChannelId,
  isCodeSecret,
  isMemberId,
  isOldInvite,
  isSecret,
  keyFrom,
  looksLikeCommand,
  MAX_TEXT,
  newSeed,
  outgoingText,
  personName,
  randomId,
  seal,
} from './core'
import {
  channelPath,
  claimLease,
  forgetChannel,
  isCurrent,
  isStuck,
  listChannels,
  readChannel,
  readJson,
  releaseLease,
  remove,
  replyCheckOn,
  setReplyCheck,
  updateChannel,
  writeJson,
  type ChannelFile,
} from './files'
import {
  disconnect,
  dropMember,
  ensureTool,
  isPaused,
  members,
  noteOnline,
  personIsHere,
  post,
  presence,
  showStatus,
  shownAs,
  tick,
} from './live'
import { forgetHistory, unrecord } from './history'
import { forgetRing, ringMoved } from './ring'
import { api, explain, isGone } from './relay'
import { PANEL, run, type MessageLine } from './state'

export const PANE = 'parley-ask'
/** A button acted on this long ago takes no other: a second click would reach what moved under the pointer. */
const DOUBLE_PRESS_MS = 700

const NONSENSE = 'the relay’s answer made no sense'
/** Said wherever an invite code is shown, and before one is used: joining is the consent. */
export const CODE_WARNING = 'Anyone holding it can join, and send requests straight to everyone’s Claude.'

export const USAGE = [
  '/parley                          your channels, in a panel, where Call starts a call',
  '/parley create <channel> <name>  make a channel and get its invite code',
  '/parley join <name>              join with a code, typed into a pane',
  '/parley leave <channel>          leave; its creator closes it for everyone',
  '/parley help                     this',
  'Buttons: click (fullscreen), or Ctrl+X then Tab, Tab to move, Enter, Esc. The panel by keyboard: open it with /parley.',
].join('\n')

export async function command($: Api, args: string): Promise<string> {
  if (holdsCode(args))
    return 'An invite code typed after a command is part of the conversation. Do not use that one: ask the creator for a new code, then run /parley join <your-name> and paste it into the pane.'
  const [verb = '', first = '', ...rest] = args.trim().split(/\s+/)
  const { channels, unreadable } = await listChannels($, run.dir)

  if (verb === '') {
    if (!channels.length && !unreadable.length) return `You are in no channel.\n\n${USAGE}`
    run.confirm = ''
    await openPanel($)
    return status(channels)
  }
  if (verb === 'create') return create($, first, rest.join(' '))
  if (verb === 'join') return askCode($, [first, ...rest].join(' '))
  if (verb !== 'leave') return USAGE

  const channel = channels.find(c => c.name === channelName(first))
  if (!channel) return first ? `You have no channel named "${first}". /parley lists yours.` : USAGE
  // Closing a channel puts everyone out: asked for again, in the panel.
  if (channel.creator && !channel.gone && isCurrent(channel)) {
    await openPanel($)
    run.view = 'settings'
    run.chat = channel.id
    run.confirm = channel.id
    $.ui.invalidate('ui.render')
    return `You made #${channel.name}, so leaving closes it for everyone. Confirm in the panel.`
  }
  return leave($, channel)
}

/** Where a channel's messages are received. */
export function where(channel: ChannelFile): string {
  if (channel.gone) return 'removed or closed: leave it to clear it'
  if (!isCurrent(channel)) return 'made by an older Parley and no longer received: leave it, then make or join a new one'
  const link = run.live.get(channel.id)
  if (link) return link.down ? 'relay unreachable, retrying' : 'receiving in this session'
  if (channel.folder === run.folder) return 'being received by another session in this folder'
  return `received in ${channel.folder}`
}

function status(channels: ChannelFile[]): string {
  const paused = (c: ChannelFile) => (!isPaused(c) ? '' : run.unsaved.has(c.id) ? ', paused (not saved)' : ', paused')
  const lines = channels.map(c => `#${c.name}  as @${drawnName(c.me)}${c.creator ? ', creator' : ''}: ${where(c)}${paused(c)}`)
  if (run.helper.mode === 'poll') lines.push('Checking every 5 seconds. Installing Bun (https://bun.sh) makes messages instant.')
  if (run.drafts.length) lines.push(`${run.drafts.length} waiting for you to send.`)
  lines.push('/parley help lists the commands.')
  return lines.join('\n')
}

// ---- the panel ----

/**
 * Opens on the chat: only the Settings button, and a creator's `leave`, which asks there, turn it to Settings. Says
 * whether the panel could be placed: the command answers in text as well, so one that cannot loses nothing.
 */
export async function openPanel($: Api): Promise<boolean> {
  run.said = ''
  run.view = 'chat'
  const channel = shownChannel((await listChannels($, run.dir)).channels)
  if (channel) run.seeds.set(channel.id, run.typed.get(channel.id) ?? '')
  forgetRing(PANEL)
  let placed = false
  try {
    // It takes the keyboard, so that its buttons are a Tab away. Where there is no room to dock it, it sits above
    // the prompt: ask for more than the third it gets unasked.
    placed = (await $.ui.open({ id: PANEL, title: 'Parley', closeOnEscape: true, focus: true, rows: 30 })).isPlaced
  } catch {}
  $.ui.invalidate('ui.render')
  followSoon($)
  $.clock.after(1, () => listMembers($))
  return placed
}

/**
 * The channel the panel shows. It changes only by the person’s choice, or once its file is gone, since what they type
 * next goes to it: one whose file cannot be read just now is still in the list, as it was last read.
 */
export function shownChannel(channels: ChannelFile[]): ChannelFile | undefined {
  const channel =
    channels.find(c => c.id === run.chat) ??
    channels.find(c => run.unread.get(c.id)) ??
    channels.find(c => run.live.has(c.id)) ??
    channels[0]
  run.chat = channel?.id ?? ''
  return channel
}

/**
 * Moves a channel file that stays unreadable out of the way, so that it stops holding up what names no channel. It is
 * renamed, not removed: it holds the token and the key.
 */
export async function setAside($: Api, id: string): Promise<string> {
  const path = channelPath(run.dir, id)
  const read = await readChannel($, run.dir, id)
  if (read === 'gone') return 'That file is no longer there.'
  if (read !== 'unreadable' && read.id) return 'That file can be read again: nothing was changed.'
  const kept = `${path}.damaged-${await $.clock.now()}`
  try {
    await $.fs.rename(path, kept)
  } catch {
    return `It could not be moved. Move or delete it by hand: ${path}`
  }
  run.lastRead.delete(path)
  run.badSince.delete(path)
  run.drafts = run.drafts.filter(d => d.ch !== id)
  await disconnect($, id, 'dropped')
  return `Set aside, and kept as ${kept}`
}

/** The box's key: a new number draws a new box, holding what `seeds` says. */
export const boxKey = (ch: string): string => `box:${run.box}:${ch}`

/**
 * The end of the chat, and from there on as it grows, until the person scrolls away. With `focus`, the keyboard goes
 * back to the box, where the panel has it.
 */
export async function follow($: Api, focus = false): Promise<void> {
  if (run.view !== 'chat') return
  // Each on its own: either can be refused, as for a panel not drawn yet, without the other.
  try {
    await $.ui.scroll({ in: PANEL, to: 'end' })
  } catch {}
  if (!focus) return
  ringMoved(PANEL, boxKey(run.chat))
  try {
    await $.ui.focus({ requestId: PANEL, key: boxKey(run.chat) })
  } catch {}
}

/** Once the drawing that is asked for is there. */
export function followSoon($: Api, focus = false): void {
  $.clock.after(1, () => follow($, focus))
}

export function showChat($: Api, ch = run.chat): void {
  run.view = 'chat'
  run.chat = ch
  run.confirm = ''
  run.seeds.set(ch, run.typed.get(ch) ?? '')
  $.ui.invalidate('ui.render')
  followSoon($, true)
}

export function showSettings($: Api): void {
  run.view = 'settings'
  run.confirm = ''
  $.ui.invalidate('ui.render')
  topSoon($)
}

function topSoon($: Api): void {
  $.clock.after(1, async () => {
    try {
      await $.ui.scroll({ in: PANEL, to: 'start' })
    } catch {}
  })
}

/** Puts a text back in the box it was typed in, and says why it did not go. */
function giveBack($: Api, ch: string, value: string, why: string, saidFor = ch): void {
  run.typed.set(ch, value)
  run.seeds.set(ch, value)
  run.box++
  run.said = why
  run.saidFor = saidFor
  $.ui.invalidate('ui.render')
  followSoon($, true)
}

/**
 * What the person typed in the box goes to the channel as theirs, at once: the reply check is for what Claude writes.
 * It is not a prompt to their Claude, and no command is read from it. Writing it shows the person is here.
 */
export async function say($: Api, ch: string, value: string): Promise<void> {
  // The box has emptied itself.
  run.typed.delete(ch)
  run.seeds.set(ch, '')
  const text = outgoingText(value)
  if (!text.trim()) return
  personIsHere($, 'Resumed: you wrote in the chat.')
  // Meant for the prompt, most likely. The space that sends it anyway is one nothing types by accident here.
  if (looksLikeCommand(value))
    return giveBack($, ch, value, 'Not sent: that looks like a command. Press Esc, then type it at the prompt. With a space first, it is sent.')
  if (holdsCode(value))
    return giveBack($, ch, value, `Not sent: that holds an invite code. ${CODE_WARNING} Give it to them privately.`)
  if (holdsCallLink(value))
    return giveBack($, ch, value, 'Not sent: that holds the link to a call, and it would reach everyone’s Claude. Members already see the call here.')
  const channel = await readChannel($, run.dir, ch)
  if (channel === 'unreadable' && (await isStuck($, channelPath(run.dir, ch))))
    return giveBack($, ch, value, 'Not sent: this channel’s file cannot be read. It is named in this panel.')
  if (channel === 'unreadable')
    return giveBack($, ch, value, 'Not sent: this channel’s file could not be read just now. Press Enter to try again.')
  if (channel === 'gone' || channel.gone) {
    // The panel moves on from a channel that is no more, so the notice names it and shows wherever that is.
    const name = run.lastRead.get(channelPath(run.dir, ch))?.name
    return giveBack($, ch, value, `Not sent${name ? ` to #${name}` : ''}: you are no longer in that channel.`, '')
  }
  if (text.length > MAX_TEXT)
    return giveBack($, ch, value, `Not sent: a message holds ${MAX_TEXT} characters and this has ${text.length}.`)
  run.said = ''
  // From a timer, so that the box is not held while the relay answers.
  $.clock.after(1, async () => {
    void follow($)
    await post($, channel, text, randomId(12), 'person')
  })
}

/** One that did not go, tried again under the same id: the relay keeps one of it, whichever try arrives. */
export async function sendAgain($: Api, ch: string, line: MessageLine): Promise<string> {
  const channel = await readJson<ChannelFile>($, channelPath(run.dir, ch))
  if (!channel || channel.gone || line.mark !== 'failed') return ''
  line.mark = 'sending'
  $.clock.after(1, () => post($, channel, line.text, line.id, 'person'))
  return ''
}

/** Whether the panel is up, as the engine has it: the person can close it without this plugin being asked. */
export async function panelIsUp($: Api): Promise<boolean> {
  return (await $.ui.panes()).some(pane => pane.id === PANEL && pane.isPlaced)
}

/** What closing the panel means, whoever closed it: what it asked and was not answered counts as no. */
export function panelClosed($: Api): void {
  run.confirm = ''
  forgetRing(PANEL)
  $.ui.invalidate('ui.render')
}

/** The strip's button: opens the panel, or closes the one that is up. */
export async function togglePanel($: Api): Promise<void> {
  if (await panelIsUp($)) {
    await $.ui.close({ id: PANEL })
    // A plugin's hooks are not run for its own call, so the one on `ui.close` does not hear this.
    panelClosed($)
  } else {
    run.confirm = ''
    await openPanel($)
  }
}

/** Asks the relay who is in each channel, for the panel. */
async function listMembers($: Api): Promise<void> {
  for (const channel of (await listChannels($, run.dir)).channels) {
    if (channel.gone || !isCurrent(channel)) continue
    const found = await members($, channel)
    if ('error' in found) continue
    const ids = found.list.map(m => m.id)
    run.listed.set(channel.id, ids)
    noteOnline($, channel.id, found.online)
    // For a channel received here this is also news of who came and went.
    await presence($, channel.id, ids)
    $.ui.invalidate('ui.render')
  }
}

/**
 * A button's action. A press comes from a surface the person is at; no mod API raises one. One soon after another is
 * not taken. Pause is, since stopping twice does no harm, unless the press before it was Resume, whose place it took.
 */
export async function pressed($: Api, act: () => Promise<string>, kind?: 'pause' | 'resume'): Promise<string | null> {
  const now = await $.clock.now()
  if (now - run.pressedAt < DOUBLE_PRESS_MS && (kind !== 'pause' || run.pressedKind === 'resume')) return null
  run.pressedAt = now
  run.pressedKind = kind
  run.saidFor = ''
  run.said = await act()
  showStatus($)
  return run.said
}

// ---- joining and making ----

async function openPane($: Api, asking: string): Promise<string> {
  const opened = await $.ui.open({ id: PANE, title: 'Parley', focus: true, closeOnEscape: true })
  if (!opened.isPlaced) return `The pane could not open (${opened.reason}). Widen the terminal and run the command again.`
  $.ui.invalidate('ui.render')
  return `${asking} into the Parley pane and press Enter. What you type there does not reach Claude. (Ctrl+X then Tab moves to the pane.)`
}

async function create($: Api, wanted: string, as: string): Promise<string> {
  const channel = channelName(wanted)
  if (!channel || !as.trim()) return 'Usage: /parley create <channel> <your-name>. A channel name is letters, digits, - and _.'
  if (!run.relay) return 'PARLEY_RELAY must be an https address (or http on this machine).'
  const me = personName(as)
  let createKey = ''
  try {
    createKey = (await $.fs.read(`${run.dir}/create-key`)).trim()
  } catch {}
  if (createKey) return createChannel($, channel, me, createKey)
  run.pane = { kind: 'create-key', channel, me }
  return openPane($, 'Paste the relay’s create key')
}

async function askCode($: Api, as: string): Promise<string> {
  if (!as.trim()) return 'Usage: /parley join <your-name>. You paste the invite code into the pane that opens.'
  run.pane = { kind: 'join', me: personName(as) }
  return openPane($, 'Paste your invite code')
}

export async function submitPane($: Api, value: string): Promise<void> {
  const asked = run.pane
  run.pane = null
  await $.ui.close({ id: PANE })
  if (!asked || !value.trim()) return
  const said =
    asked.kind === 'join'
      ? await join($, value, asked.me)
      : await createChannel($, asked.channel, asked.me, value.trim())
  // A row of the transcript draws no line break.
  for (const line of said.split('\n')) $.ui.log(line)
}

async function freeName($: Api, wanted: string): Promise<string> {
  const taken = new Set((await listChannels($, run.dir)).channels.map(c => c.name))
  let name = wanted
  for (let n = 2; taken.has(name); n++) name = `${wanted.slice(0, 29)}-${n}`
  return name
}

async function adopt($: Api, channel: ChannelFile): Promise<void> {
  run.leaving.delete(channel.id)
  await writeJson($, channelPath(run.dir, channel.id), channel)
  // A panel already up, also on Settings, shows the new channel’s chat. Only once its file is there: a panel drawn
  // before that finds no such channel, and would go back to another one’s chat and stay on it.
  run.chat = channel.id
  run.view = 'chat'
  await claimLease($, run.dir, channel.id, run.holder, true)
  await ensureTool($)
  // From a timer: this runs inside a command, where nothing may be handed to Claude.
  $.clock.after(1, () => tick($))
  followSoon($)
}

async function copy($: Api, text: string, surface?: RenderSurface): Promise<boolean> {
  try {
    return (await $.ui.copy({ text, surface })).isCopied
  } catch {
    return false
  }
}

async function createChannel($: Api, wanted: string, me: string, createKey: string): Promise<string> {
  const seed = newSeed()
  const key = await keyFrom(seed)
  const name = await freeName($, wanted)
  const card = seal(key, CARD_AAD, { name: me, channel: name })
  const reply = await api($, run.relay, 'POST', '/v1/channels', createKey, { v: 2, card })
  if (!reply.ok) {
    if (reply.error === 'bad_create_key') await remove($, `${run.dir}/create-key`)
    return `Not created: ${explain(reply.error)}.`
  }
  const { channelId, memberId, token, secret } = reply.data
  // These name files and go into requests, so nothing but what the real relay gives is taken.
  if (!isChannelId(channelId) || !isMemberId(memberId) || !isSecret(token)) return `Not created: ${NONSENSE}.`
  if (!isCodeSecret(secret)) return 'Not created: the relay runs an older Parley, which makes no invite codes. Update it.'
  await $.fs.write(`${run.dir}/create-key`, createKey)
  const code = encodeCode({ relay: run.relay, channelId, secret, seed })
  await adopt($, {
    v: 2,
    id: channelId,
    name,
    relay: run.relay,
    memberId,
    token,
    key,
    creator: true,
    folder: run.folder,
    me,
    names: { [memberId]: me },
    roster: [memberId],
    code,
    seed,
  })
  const copied = await copy($, code)
  // The code goes on the clipboard and into the panel, and nowhere else: Claude Code saves every row of the
  // transcript, and a command's answer, on disk.
  run.confirm = ''
  const placed = await openPanel($)
  const where = placed ? 'shown in the Parley panel' : 'in the chat that /parley opens'
  if (copied) return `Created #${name}. Its invite code is on your clipboard and ${where}.`
  if (placed) return `Created #${name}. Its invite code is ${where}. The clipboard did not take it.`
  return `Created #${name}. The clipboard did not take its invite code, and there is no room for the panel here: widen the window, then type /parley to see it.`
}

async function join($: Api, text: string, me: string): Promise<string> {
  if (isOldInvite(text)) return 'That invite is from an older Parley. Ask the creator to update and send you their code.'
  const code = decodeCode(text)
  if (!code) return 'That is not a Parley invite code. Nothing was joined.'
  const existing = (await listChannels($, run.dir)).channels.find(c => c.id === code.channelId)
  if (existing && !existing.gone && isCurrent(existing)) return `You are already in that channel: #${existing.name}.`
  const key = await keyFrom(code.seed)
  const card = seal(key, CARD_AAD, { name: me })
  const reply = await api($, code.relay, 'POST', `/v1/channels/${code.channelId}/join`, '', { secret: code.secret, card })
  if (!reply.ok) return `Not joined: ${explain(reply.error)}.`
  if (!isMemberId(reply.data.memberId) || !isSecret(reply.data.token)) return `Not joined: ${NONSENSE}.`
  if (existing) await forgetChannel($, run.dir, existing)
  const channel: ChannelFile = {
    v: 2,
    id: code.channelId,
    name: 'channel',
    relay: code.relay,
    memberId: reply.data.memberId,
    token: reply.data.token,
    key,
    creator: false,
    folder: run.folder,
    me,
    names: { [reply.data.memberId]: me },
  }
  const found = await members($, channel)
  channel.name = await freeName($, ('list' in found && found.named) || 'channel')
  if ('list' in found) {
    channel.names = Object.fromEntries(found.list.map(m => [m.id, m.id === channel.memberId ? me : m.name]))
    // Who is already here is not news.
    channel.roster = found.list.map(m => m.id)
  }
  await adopt($, channel)
  const others = 'list' in found ? found.list.filter(m => m.id !== channel.memberId).map(m => shownAs(channel, m.id)) : []
  const relay = code.relay === DEFAULT_RELAY ? '' : ` on the relay ${code.relay}`
  return [
    `Joined #${channel.name}${relay} as @${drawnName(me)}.${others.length ? ` In it: ${others.join(', ')}.` : ''}`,
    'People in it can now send requests straight to your Claude.',
  ].join('\n')
}

// ---- running a channel ----

/** The invite code as it can still be used: none where the one in the file has been replaced and not saved. */
export const codeOf = (channel: ChannelFile): string | undefined =>
  run.staleCode.has(channel.id) ? undefined : channel.code

export async function copyCode($: Api, channel: ChannelFile, surface?: RenderSurface): Promise<string> {
  const code = codeOf(channel)
  if (!code) return `This computer holds no code for #${channel.name}: press New code.`
  return (await copy($, code, surface))
    ? `${copiedSaid(channel.name)} ${CODE_WARNING}`
    : 'The clipboard did not take it: select the code in the panel.'
}

/**
 * Keeps the code with the secret the relay now asks for, after which the one in the file no longer works. Says whether
 * it was saved.
 */
async function keepCode($: Api, channel: ChannelFile, secret: unknown): Promise<{ code: string; saved: boolean } | null> {
  const code =
    isCodeSecret(secret) && channel.seed
      ? encodeCode({ relay: channel.relay, channelId: channel.id, secret, seed: channel.seed })
      : null
  const saved =
    !!code &&
    !!(await updateChannel($, run.dir, channel.id, c => {
      c.code = code
    }))
  if (saved) run.staleCode.delete(channel.id)
  else run.staleCode.add(channel.id)
  return code ? { code, saved } : null
}

export async function newCode($: Api, channel: ChannelFile, surface?: RenderSurface): Promise<string> {
  const reply = await api($, channel.relay, 'POST', `/v1/channels/${channel.id}/code`, channel.token)
  if (!reply.ok) return `No new code: ${explain(reply.error)}.`
  const kept = await keepCode($, channel, reply.data.secret)
  if (!kept) return `No new code: ${NONSENSE}. Try again.`
  const copied = await copy($, kept.code, surface)
  if (!kept.saved)
    return `The old code for #${channel.name} no longer works, and the new one could not be saved on this computer.${copied ? ' It is on your clipboard: keep it, or press New code again.' : ' Press New code to try again.'}`
  return `New code for #${channel.name}${copied ? ', on your clipboard' : ''}. The old one no longer works.`
}

export async function removeMember($: Api, channel: ChannelFile, member: string): Promise<string> {
  const who = shownAs(channel, member)
  const reply = await api($, channel.relay, 'DELETE', `/v1/channels/${channel.id}/members/${member}`, channel.token)
  if (!reply.ok) return `Not removed: ${explain(reply.error)}.`
  const kept = await keepCode($, channel, reply.data.secret)
  const dropped = dropMember($, channel.id, member, true) ? ' What they had waiting is dropped.' : ''
  const changed = kept?.saved
    ? 'The invite code changed with it.'
    : 'The invite code changed too, and could not be saved here: press New code to get one.'
  const said = `${who} is removed from #${channel.name}.${dropped} ${changed}`
  $.ui.log(said)
  return `${said} They still have the channel key: if they should not be able to read anything sent later, even from a copy, make a new channel.`
}

export async function leave($: Api, channel: ChannelFile): Promise<string> {
  run.confirm = ''
  if (!channel.gone) {
    const rest = channel.creator ? 'all' : `members/${channel.memberId}`
    run.leaving.add(channel.id)
    const reply = await api($, channel.relay, 'DELETE', `/v1/channels/${channel.id}/${rest}`, channel.token)
    if (!reply.ok && !isGone(reply.error)) {
      run.leaving.delete(channel.id)
      return `Still in #${channel.name}: ${explain(reply.error)}.`
    }
  }
  await disconnect($, channel.id)
  run.drafts = run.drafts.filter(d => d.ch !== channel.id)
  run.paused.delete(channel.id)
  run.unsaved.delete(channel.id)
  run.staleCode.delete(channel.id)
  forgetHistory(channel.id)
  showStatus($)
  await releaseLease($, run.dir, channel.id, run.holder)
  await forgetChannel($, run.dir, channel)
  return channel.creator && !channel.gone && isCurrent(channel)
    ? `#${channel.name} is closed.`
    : `You have left #${channel.name}.`
}

/** Moves a channel to this session. */
export async function use($: Api, channel: ChannelFile): Promise<string> {
  const moved = await updateChannel($, run.dir, channel.id, c => {
    c.folder = run.folder
  })
  if (!moved) return 'Not moved: its file could not be changed. Try again.'
  await claimLease($, run.dir, channel.id, run.holder, true)
  await ensureTool($)
  $.clock.after(1, () => tick($))
  return `This session receives #${channel.name} now.`
}

export async function toggleReplyCheck($: Api): Promise<string> {
  const on = !(await replyCheckOn($, run.dir))
  await setReplyCheck($, run.dir, on)
  if (on) return 'Reply check is on: what your Claude wants to send waits until you press Send.'
  const waiting = run.drafts.length ? ` ${run.drafts.length} already waiting still wait.` : ''
  return `Reply check is off: what your Claude sends through Parley leaves this computer at once.${waiting}`
}

// ---- what waits to be sent ----

/** Sends or declines what Claude wrote. */
export async function answer($: Api, verb: 'send' | 'cancel', n: number): Promise<string> {
  const item = run.drafts.find(d => d.n === n)
  if (!item) return 'Nothing is waiting to be sent.'
  // Off the list before anything is awaited: a second press finds nothing to send twice.
  run.drafts = run.drafts.filter(d => d !== item)
  showStatus($)
  // What is said of a reply for one channel does not show under another.
  run.saidFor = item.ch
  if (verb === 'cancel') {
    run.notes.push(
      `Parley: your user declined message ${item.n} to #${item.channel}. It was not sent. Do not send it again unless they ask.`,
    )
    return `Not sent: you declined the message to #${item.channel}.`
  }
  const inIt = async () => (await listChannels($, run.dir)).channels.find(c => c.id === item.ch && !c.gone)
  const channel = await inIt()
  if (!channel) {
    run.notes.push(`Parley: message ${item.n} to #${item.channel} was not sent: your user is no longer in that channel.`)
    return `Not sent: you are no longer in #${item.channel}.`
  }
  const outcome = await post($, channel, item.text, item.id, 'claude')
  if (outcome.sent) {
    run.notes.push(`Parley: your user approved message ${item.n} to #${item.channel}, and it has now been sent.`)
    return outcome.said
  }
  if (!(await inIt())) return outcome.said
  // Kept for another try, under the same message id: it waits in the chat as a draft, not as a message.
  unrecord(channel.id, item.id)
  run.drafts = [...run.drafts, item].sort((a, b) => a.n - b.n)
  showStatus($)
  return `${outcome.said} It is still waiting.`
}
