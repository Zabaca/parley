// The panel: the channel's chat, with a box to write in it, and behind a button its settings. Another person's text is
// drawn only inside a column set in from the left, so none of it can pass for a sender's line, a join or a button.
import type { CoreEngineInterface as Api, Elements, RenderElement } from 'claude-code'
import {
  boxKey,
  CODE_WARNING,
  codeOf,
  copyCode,
  leave,
  newCode,
  pressed,
  removeMember,
  say,
  sendAgain,
  setAside,
  showChat,
  shownChannel,
  showSettings,
  toggleReplyCheck,
  use,
  where,
} from './commands'
import { copyCallLink, joinCall, linkOf, startCall } from './calls'
import { copiedSaid, drawnName, measure, wrapRows } from './core'
import { channelPath, isCurrent, listChannels, replyCheckOn, type ChannelFile } from './files'
import { isPaused, pause, resume, shownAs } from './live'
import { run, type CallLine, type Line, type MessageLine } from './state'
import { button, draftItem, fitted, others, row, withChannel, type Els } from './ui'

type PanelEls = Els & Pick<Elements['terminal'], 'Input'>

/** What the panel is told about its seat. */
export type Seat = {
  columns: number
  /** Rows the panel may take. */
  rows: number
  /** It has the keyboard. */
  focused: boolean
  /** It sits above the prompt, where it has a dozen rows or so, not beside the transcript. */
  above: boolean
}

const MARKS: Record<NonNullable<MessageLine['mark']>, string> = {
  sending: 'sending',
  failed: 'not sent',
  waiting: 'not given to Claude yet',
  moved: 'not given to Claude here: another session has it now',
  dropped: 'dropped: Claude did not get it',
  refused: 'Claude Code did not take it',
}

const two = (n: number): string => String(n).padStart(2, '0')
export const timeOf = (at: number): string => `${two(new Date(at).getHours())}:${two(new Date(at).getMinutes())}`

export async function panel($: Api, els: PanelEls, seat: Seat): Promise<RenderElement> {
  const { Box, Text } = els
  const found = await listChannels($, run.dir)
  const { channels } = found
  const channel = shownChannel(channels)
  const stuck = found.stuck.map(id => stuckFile($, els, id))
  if (!channel) {
    const none = !found.unreadable.length
      ? 'You are in no channel. /parley help says how to join one.'
      : stuck.length
        ? ''
        : 'A channel’s file could not be read just now.'
    const said = [run.said, none].filter(Boolean).map(line => Text({ children: [line] }))
    return Box({ flexDirection: 'column', children: [...said, ...stuck] })
  }
  return run.view === 'settings' ? settings($, els, channel, seat, stuck) : chat($, els, channel, channels, seat, stuck)
}

/** A channel file that stays unreadable, by name, with the way past it. */
function stuckFile($: Api, els: PanelEls, id: string): RenderElement {
  const { Box, Text } = els
  const path = channelPath(run.dir, id)
  const name = run.lastRead.get(path)?.name
  return Box({
    flexDirection: 'column',
    children: [
      Text({ bold: true, children: [`${name ? `#${name}: its` : 'A channel'} file cannot be read:`] }),
      Text({ children: [path] }),
      Text({
        dimColor: true,
        children: [
          'Set aside, it is kept under another name, and this computer is out of the channel until you join again. If you made the channel, only this file can invite to it or close it.',
        ],
      }),
      row(els, [button(els, `aside:${id}`, 'Set it aside', () => pressed($, () => setAside($, id)))]),
    ],
  })
}

// ---- the chat ----

/** One row: the channel, the others this session knows, who is in it, Call and Settings. */
function header($: Api, els: PanelEls, channel: ChannelFile, channels: ChannelFile[], columns: number): RenderElement {
  const { Text } = els
  const id = channel.id
  const usable = !channel.gone && isCurrent(channel)
  const switches = channels
    .filter(c => c.id !== id)
    .map(c => {
      const unread = run.unread.get(c.id)
      return { id: c.id, text: `#${c.name}${unread ? ` (${unread})` : ''}` }
    })
  const waiting = run.held.filter(m => m.ch === id).length
  const state =
    usable && isPaused(channel)
      ? ` · paused${run.unsaved.has(id) ? ', not saved' : ''}${waiting ? `, ${waiting} waiting` : ''}`
      : ''
  const name = `#${channel.name}`
  // A call is heard of, and so offered, only where the channel is received.
  const call = usable && run.live.has(id) ? (run.calls.get(id)?.length ? 'Join call' : 'Call') : ''
  // Each button is drawn as `[ text ]`, with a space before it.
  const taken = [...switches.map(s => s.text), ...(call ? [call] : []), 'Settings'].reduce((sum, text) => sum + measure(text) + 5, 0)
  const room = columns - measure(name) - measure(state) - taken - 3
  // Said by a relay that knows, and only while this session hears it.
  const here = run.live.get(id)?.down ? undefined : run.online.get(id)
  const members = others(channel).map(m => (here && !here.has(m.id) ? `${m.shown} away` : m.shown))
  const who = !usable ? '' : members.length ? fitted(members, room) : room >= 15 ? 'nobody else yet' : ''
  return row(els, [
    Text({ bold: true, children: [name] }),
    ...(who || state ? [Text({ dimColor: true, children: [`${who ? `· ${who}` : ''}${state}`.trim()] })] : []),
    ...switches.map(s =>
      button(els, `chat:${s.id}`, s.text, () =>
        pressed($, async () => {
          showChat($, s.id)
          return ''
        }),
      ),
    ),
    ...(call ? [button(els, `call:${id}`, call, () => withChannel($, id, c => startCall($, c)))] : []),
    button(els, 'to:settings', 'Settings', () =>
      pressed($, async () => {
        showSettings($)
        return ''
      }),
    ),
  ])
}

function entry(
  $: Api,
  els: PanelEls,
  channel: ChannelFile,
  named: (member: string) => string,
  line: Line,
  width: number,
  fold: number,
): RenderElement {
  const { Box, Text } = els
  // A line that starts with a time is Parley's; one that starts with @ is a message's title. No name holds either.
  if (line.kind === 'event')
    return Text({
      dimColor: true,
      children: [`${timeOf(line.at)}  ${line.who ? `${named(line.who)} ` : ''}${line.text}`],
    })
  if (line.kind === 'call') return callEntry($, els, channel, named, line)
  const who = `${named(line.from)}${line.by === 'claude' ? '’s Claude' : ''}`
  const title = `${who}  ${timeOf(line.at)}${line.mark ? ` · ${MARKS[line.mark]}` : ''}`
  // The mark Parley puts after a @ keeps it from reading as a file mention where Claude reads it. Drawn here it
  // would only show as a mark in the middle of the word.
  const all = wrapRows(line.text.replaceAll('@\u200b', '@'), width)
  const open = run.unfolded.has(line.n)
  // One row over is drawn: saying it is not shown would take the same room.
  const folded = !open && all.length > fold + 1
  const toggle = () => {
    if (open) run.unfolded.delete(line.n)
    else run.unfolded.add(line.n)
    $.ui.invalidate('ui.render')
    return Promise.resolve()
  }
  return Box({
    flexDirection: 'column',
    children: [
      Text({ bold: true, children: [title] }),
      // Their words have a column of their own, two cells in: nothing in them can start a line where Parley's start,
      // however the terminal wraps them. A quoted border would say the same and cost a blank row above and below.
      row(els, [
        Text({ dimColor: true, children: [all.slice(0, folded ? fold : all.length).map(() => '▎').join('\n')] }),
        Box({ key: `said:${line.n}`, width, children: [Text({ children: [(folded ? all.slice(0, fold) : all).join('\n')] })] }),
      ]),
      ...(folded ? [button(els, `open:${line.n}`, `Show all (${all.length - fold} more rows)`, toggle)] : []),
      ...(open && all.length > fold + 1 ? [button(els, `open:${line.n}`, 'Show less', toggle)] : []),
      ...(line.mark === 'failed' && line.why ? [Text({ dimColor: true, children: [line.why] })] : []),
      // Claude's own that did not go is Claude's to try again: it was told.
      ...(line.mark === 'failed' && line.by === 'person'
        ? [button(els, `again:${line.n}`, 'Send again', () => pressed($, () => sendAgain($, channel.id, line)))]
        : []),
    ],
  })
}

/** A call somebody started: while it is open, the way into it. */
function callEntry(
  $: Api,
  els: PanelEls,
  channel: ChannelFile,
  named: (member: string) => string,
  line: CallLine,
): RenderElement {
  const { Box, Text } = els
  const id = channel.id
  const open = run.calls.get(id)?.find(c => c.room === line.room)
  // Only a session that receives the channel hears that a call is over.
  const over = !open && run.live.has(id) ? ' · ended' : ''
  const link = open && run.linkShown === line.room ? linkOf(channel, open, '') : null
  return Box({
    flexDirection: 'column',
    children: [
      Text({ children: [`${timeOf(line.at)}  ${named(line.from)} started a call${over}`] }),
      ...(open
        ? [
            row(els, [
              button(els, `join:${line.n}`, 'Join', () => withChannel($, id, c => joinCall($, c, line.room))),
              button(els, `link:${line.n}`, 'Copy link', surface =>
                withChannel($, id, c => copyCallLink($, c, line.room, surface)),
              ),
            ]),
          ]
        : []),
      ...(link ? [Text({ children: [link] })] : []),
    ],
  })
}

/** A brake that did only what was asked: the chat has a line for that, and saying it twice would cost a row. */
const unsaid = (said: string): string =>
  / is (paused: nothing from it reaches Claude until you resume it|resumed)\.$/.test(said) ? '' : said

/** The keys, said where they work: nothing else tells the person. */
const keys = (els: PanelEls, focused: boolean, does: string): RenderElement =>
  els.Text({ dimColor: true, children: [focused ? does : 'For the keys, type /parley.'] })

/**
 * What the last button did, under the channel it is about. `warned`: the view already says what the invite code
 * allows, so what a button said does not say it again.
 */
const saidUnder = (id: string, warned: boolean): string => {
  const said = !run.saidFor || run.saidFor === id ? run.said : ''
  return warned ? said.replace(` ${CODE_WARNING}`, '') : said
}

const CODE_FOR = 'Invite code, for /parley join <their-name>:'

function copyButton($: Api, els: PanelEls, id: string): RenderElement {
  return button(els, `copy:${id}`, 'Copy', surface => withChannel($, id, c => copyCode($, c, surface)))
}

/**
 * The head of the chat for its creator while nobody else is in the channel: the code to give out. Four rows in 80
 * columns, which is what a panel above the prompt has for the chat in 24 lines: following the newest would take a
 * taller one's code out of sight. For the same reason Copy's answer goes beside its button.
 */
function invite($: Api, els: PanelEls, channel: ChannelFile, copied: boolean): RenderElement | null {
  const code = codeOf(channel)
  if (!channel.creator || channel.gone || !isCurrent(channel) || !code || others(channel).length) return null
  const { Box, Text } = els
  return Box({
    flexDirection: 'column',
    children: [
      row(els, [
        Text({ children: [CODE_FOR] }),
        copyButton($, els, channel.id),
        ...(copied ? [Text({ children: ['Copied.'] })] : []),
      ]),
      Text({ children: [code] }),
      Text({ dimColor: true, children: [CODE_WARNING] }),
    ],
  })
}

/** The box, with the brake beside it: they stay put under the chat. */
function foot($: Api, els: PanelEls, channel: ChannelFile, seat: Seat, said: string): RenderElement[] {
  const { Box, Text, Input } = els
  const id = channel.id
  const usable = !channel.gone && isCurrent(channel)
  const out: RenderElement[] = []
  if (said) out.push(Text({ children: [said] }))
  if (!usable) out.push(Text({ children: [`#${channel.name}: ${where(channel)}. Leave is in Settings.`] }))
  else {
    if (!run.live.has(id))
      out.push(
        Text({ dimColor: true, children: [`Not received here: ${where(channel)}. Replies show there.`] }),
        button(els, `use:${id}`, 'Receive it here', () => withChannel($, id, c => use($, c))),
      )
    const paused = isPaused(channel)
    // A pause the file does not hold (the guard's, which typing ends, or one that could not be saved) can be made to.
    const unkept = paused && !channel.paused
    const brakes: RenderElement[] = []
    let taken = 0
    if (paused) {
      brakes.push(button(els, `resume:${id}`, 'Resume', () => withChannel($, id, async c => unsaid(await resume($, c)), 'resume')))
      taken += measure('Resume') + 5
    }
    if (!paused || unkept) {
      const text = unkept ? 'Keep paused' : 'Pause'
      brakes.push(button(els, `pause:${id}`, text, () => withChannel($, id, async c => unsaid(await pause($, c)), 'pause')))
      taken += measure(text) + 5
    }
    const hint = !seat.above
      ? `Message #${channel.name}`
      : seat.focused
        ? `Message #${channel.name} · Tab moves, Esc closes`
        : 'To write here, type /parley'
    out.push(
      row(els, [
        Box({
          width: Math.max(12, seat.columns - taken),
          children: [
            Input({
              key: boxKey(id),
              value: run.seeds.get(id) ?? '',
              placeholder: hint,
              submitLabel: 'send',
              autoFocus: true,
              onInput: (value: string) => {
                run.typed.set(id, value)
              },
              onSubmit: async (value: string) => {
                await say($, id, value)
              },
            }),
          ],
        }),
        ...brakes,
      ]),
    )
  }
  if (!seat.above) out.push(keys(els, seat.focused, 'Enter sends or presses · Tab moves · Esc closes.'))
  return out
}

async function chat(
  $: Api,
  els: PanelEls,
  channel: ChannelFile,
  channels: ChannelFile[],
  seat: Seat,
  stuck: RenderElement[],
): Promise<RenderElement> {
  const { Box, Text } = els
  const id = channel.id
  run.unread.delete(id)
  // The bar, the space after it and what the surface keeps at the right take these.
  const width = Math.max(20, seat.columns - 5)
  const fold = Math.max(3, Math.min(12, seat.rows - 6))
  // Each member is named once a drawing, not once a line: a name is compared with every name kept.
  const names = new Map<string, string>()
  const named = (member: string): string => {
    const known = names.get(member) ?? shownAs(channel, member)
    names.set(member, known)
    return known
  }
  const copied = run.said.startsWith(copiedSaid(channel.name))
  const head = invite($, els, channel, copied)
  const said = head && copied ? '' : saidUnder(id, !!head)
  const history = run.history.get(id) ?? []
  const kept = Text({
    dimColor: true,
    children: [run.trimmed.has(id) ? 'Older messages are not kept.' : 'Messages from before this session are not kept.'],
  })
  const lines: RenderElement[] = [
    ...(head ? [head] : []),
    // Under the code, an empty chat has no row to spare for what is not in it.
    ...(head && !history.length ? [] : [kept]),
    ...history.map(line => entry($, els, channel, named, line, width, fold)),
  ]
  for (const draft of run.drafts.filter(d => d.ch === id))
    lines.push(Box({ flexDirection: 'column', children: await draftItem($, els, draft, width, () => fold) }))
  // Drawn from the bottom up: the ring stops in the order things are given here, and the box must be its first stop,
  // where nothing that arrives moves the ring off it.
  return Box({
    flexDirection: 'column-reverse',
    children: [
      Box({ flexDirection: 'column', children: foot($, els, channel, seat, said) }),
      Box({ flexDirection: 'column', overflowY: 'scroll', children: lines }),
      header($, els, channel, channels, seat.columns),
      // Drawn at the top, and last in the ring's order: its coming and going moves the ring off nothing else.
      ...stuck,
    ],
  })
}

// ---- settings ----

function settingsOf($: Api, els: PanelEls, channel: ChannelFile): RenderElement[] {
  const { Text } = els
  const id = channel.id
  const usable = !channel.gone && isCurrent(channel)
  const paused = usable && isPaused(channel)
  const line = (text: string, dim = false) => Text({ dimColor: dim, children: [text] })
  const inIt: RenderElement[] = [line(where(channel), true)]
  /** Sets what the panel is asking about; nothing for no question. */
  const ask = (about: string) => () =>
    pressed($, async () => {
      run.confirm = about
      return ''
    })
  // Wherever something is asked, the answer that changes nothing comes first, where the keyboard lands first.
  if (run.confirm === id) {
    inIt.push(
      line(
        channel.creator
          ? `Close #${channel.name} for everyone? Every member is put out and nothing waiting is kept.`
          : `Leave #${channel.name}? You will need the code to come back.`,
      ),
      row(els, [
        button(els, `keep:${id}`, channel.creator ? 'Keep it' : 'Stay', ask('')),
        button(els, `confirm:${id}`, channel.creator ? 'Close it' : 'Leave it', () => withChannel($, id, c => leave($, c))),
      ]),
    )
    return inIt
  }
  const askLeave = button(els, `leave:${id}`, 'Leave', () =>
    // Nothing to confirm where there is nothing left to lose.
    usable ? ask(id)() : pressed($, () => leave($, channel)),
  )
  if (!usable) return [...inIt, askLeave]

  if (!run.live.has(id)) inIt.push(button(els, `use:${id}`, 'Receive it here', () => withChannel($, id, c => use($, c))))
  if (channel.creator)
    inIt.push(
      line(CODE_FOR),
      line(codeOf(channel) ?? 'none kept on this computer: press New code'),
      line(CODE_WARNING, true),
      // What does no harm comes first; New code, which ends the old one, after it.
      row(els, [
        copyButton($, els, id),
        button(els, `newcode:${id}`, 'New code', surface => withChannel($, id, c => newCode($, c, surface))),
      ]),
    )
  else inIt.push(line('Only its creator can invite.', true))
  if (paused)
    inIt.push(line(run.unsaved.has(id) ? 'Paused in this session only: it could not be saved.' : 'Paused: nothing from it reaches Claude.'))

  inIt.push(line('In it:'))
  const members = others(channel)
  if (!members.length) inIt.push(line('  nobody else yet', true))
  const here = run.live.get(id)?.down ? undefined : run.online.get(id)
  for (const member of members) {
    const about = `${id}:${member.id}`
    const who = line(`  ${member.shown}${here ? (here.has(member.id) ? ' · connected' : ' · away') : ''}`)
    if (!channel.creator) inIt.push(who)
    else if (run.confirm !== about) inIt.push(row(els, [who, button(els, `remove:${about}`, 'Remove', ask(about))]))
    else
      inIt.push(
        who,
        line(`Remove ${member.shown}? The invite code changes with it.`),
        row(els, [
          button(els, `keep:${about}`, 'Keep them', ask('')),
          button(els, `confirm:${about}`, 'Remove them', () =>
            withChannel($, id, c => {
              run.confirm = ''
              return removeMember($, c, member.id)
            }),
          ),
        ]),
      )
  }
  inIt.push(askLeave)
  return inIt
}

async function settings(
  $: Api,
  els: PanelEls,
  channel: ChannelFile,
  seat: Seat,
  stuck: RenderElement[],
): Promise<RenderElement> {
  const { Box, Text } = els
  const check = await replyCheckOn($, run.dir)
  const said = saidUnder(channel.id, channel.creator && !channel.gone && isCurrent(channel))
  // Above the prompt a last line would be below what a dozen rows show.
  const hint = keys(els, seat.focused, 'Tab moves · Enter presses · Esc closes.')
  return Box({
    flexDirection: 'column',
    children: [
      ...(seat.above ? [hint] : []),
      row(els, [
        Text({ bold: true, children: [`#${channel.name}  as @${drawnName(channel.me)}${channel.creator ? ', creator' : ''}`] }),
        button(els, 'to:chat', 'Back', () =>
          pressed($, async () => {
            showChat($)
            return ''
          }),
        ),
      ]),
      Box({
        flexDirection: 'column',
        overflowY: 'scroll',
        children: [
          ...(said ? [Text({ children: [said] })] : []),
          ...settingsOf($, els, channel),
          Box({
            flexDirection: 'column',
            marginTop: 1,
            children: [
              Text({
                children: [
                  check ? 'Reply check is on: you send what Claude writes.' : 'Reply check is off: what Claude writes is sent at once.',
                ],
              }),
              button(els, 'replycheck', check ? 'Turn reply check off' : 'Turn reply check on', () =>
                pressed($, () => toggleReplyCheck($)),
              ),
            ],
          }),
          ...stuck,
        ],
      }),
      ...(seat.above ? [] : [hint]),
    ],
  })
}
