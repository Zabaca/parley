// The strip and the card above the prompt, and the cards in the transcript. A button's action runs only from a press. A name another
// person chose is letters, digits and a little punctuation (core.ts), so it cannot draw a button, and a text Claude
// wrote is drawn in a quoted box.
import type { CoreEngineInterface as Api, Elements, RenderElement, RenderSurface } from 'claude-code'
import { answer, codeOf, copyCode, panelIsUp, pressed, togglePanel } from './commands'
import { measure, wrapRows } from './core'
import { channelPath, isStuck, listChannels, readChannel, readJson, type ChannelFile } from './files'
import { isPaused, memberIds, pause, resume, showStatus, shownAs } from './live'
import { run, type Card, type Draft } from './state'

export type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'> & Partial<Pick<Elements['terminal'], 'Client'>>

type Member = { id: string; shown: string }

/** Who else is in a channel, as far as this session knows. */
export function others(channel: ChannelFile): Member[] {
  return memberIds(channel)
    .filter(id => id !== channel.memberId)
    .map(id => ({ id, shown: shownAs(channel, id) }))
}

export const button = (els: Els, key: string, text: string, onPress: (surface: RenderSurface) => Promise<unknown>): RenderElement =>
  els.Button({
    key,
    label: text,
    onPress: async press => {
      await onPress(press.surface)
    },
  })

export const row = (els: Els, children: RenderElement[]): RenderElement => els.Box({ flexDirection: 'row', gap: 1, children })

/** Runs a press on the channel as its file is now, not as it was when the button was drawn. */
export function withChannel(
  $: Api,
  id: string,
  act: (channel: ChannelFile) => Promise<string>,
  kind?: 'pause' | 'resume',
): Promise<string | null> {
  return pressed(
    $,
    async () => {
      const channel = await readChannel($, run.dir, id)
      if (channel === 'gone') return 'That channel is no longer here.'
      if (channel !== 'unreadable') return act(channel)
      const path = channelPath(run.dir, id)
      // Pause does not wait for the file: what was last read of it is enough to stop the channel here.
      const last = run.lastRead.get(path)
      if (kind === 'pause' && last) return act(last)
      return (await isStuck($, path))
        ? 'That channel’s file cannot be read. /parley names it, and can set it aside.'
        : 'That channel’s file could not be read just now. Try again.'
    },
    kind,
  )
}

/** The same from the strip, which has no line of its own to answer on. */
async function fromStrip(
  $: Api,
  id: string,
  act: (channel: ChannelFile) => Promise<string>,
  kind?: 'pause' | 'resume',
): Promise<void> {
  const said = await withChannel($, id, act, kind)
  if (said) $.ui.toast(`Parley: ${said}`)
}

// ---- the strip ----

type StripButton = { key: string; text: string; press: (surface: RenderSurface) => Promise<unknown>; spare?: boolean }

/** What a row takes: each button is drawn as `[ text ]` with a space before it. */
const taken = (buttons: StripButton[]): number => buttons.reduce((sum, b) => sum + measure(b.text) + 5, 0)

/**
 * The members there is room for, each whole, then how many more. Never cut inside one: a cut could take off the id
 * that says who it is.
 */
export function fitted(names: string[], room: number): string {
  for (let shown = names.length; shown > 0; shown--) {
    const rest = names.length - shown
    const text = names.slice(0, shown).join(', ') + (rest ? `, +${rest} more` : '')
    if (measure(text) <= room) return text
  }
  const count = names.length === 1 ? '1 other' : `${names.length} others`
  return measure(count) <= room ? count : ''
}

/** Text cut to the room there is. */
function cut(text: string, room: number): string {
  if (measure(text) <= room) return text
  let kept = ''
  for (const char of text) {
    if (measure(kept + char) > room - 1) break
    kept += char
  }
  return kept + '…'
}

/** The keys, said where they work: nothing else tells the person. */
const STRIP_KEYS = 'Tab moves · Enter presses · Esc returns.'

/**
 * One row for the channels this session receives: who is there, and the few things done often. While it has the
 * keyboard, a second row gives the keys.
 */
export async function strip($: Api, els: Els, columns: number, focused: boolean): Promise<RenderElement | null> {
  const channels = (await listChannels($, run.dir)).channels.filter(c => run.live.has(c.id))
  const [first] = channels
  if (!first) return null
  const paused = channels.filter(isPaused)
  const waiting = run.held.length
  const unsaved = paused.some(c => run.unsaved.has(c.id)) ? ', not saved' : ''
  const state = paused.length
    ? `${channels.length > 1 ? `${paused.map(c => `#${c.name}`).join(', ')} ` : ''}paused${unsaved}${waiting ? `, ${waiting} waiting` : ''}`
    : ''
  const buttons: StripButton[] = []
  if (channels.length === 1 && first.creator && codeOf(first))
    buttons.push({
      key: 'strip-copy',
      text: 'Copy invite',
      spare: true,
      press: surface => fromStrip($, first.id, channel => copyCode($, channel, surface)),
    })
  const target = paused[0] ?? (channels.length === 1 ? first : undefined)
  if (target)
    buttons.push(
      paused.length
        ? { key: 'strip-resume', text: 'Resume', press: () => fromStrip($, target.id, c => resume($, c), 'resume') }
        : { key: 'strip-pause', text: 'Pause', press: () => fromStrip($, target.id, c => pause($, c), 'pause') },
    )
  buttons.push({
    key: 'strip-chat',
    text: (await panelIsUp($)) ? 'Hide' : 'Chat',
    press: () =>
      pressed($, async () => {
        await togglePanel($)
        return ''
      }),
  })

  let head = channels.map(c => `#${c.name}`).join(' ')
  const tail = state ? ` · ${state}` : ''
  const needed = () => measure(head) + measure(tail)
  let shown = buttons
  if (needed() + taken(shown) > columns) shown = shown.filter(b => !b.spare)
  if (channels.length > 1 && needed() + taken(shown) > columns) head = `${channels.length} channels`
  const room = columns - measure(head) - measure(tail) - taken(shown) - 3
  let middle = ''
  if (channels.length === 1) {
    const all = others(first)
    // A name always has Parley's @ before it, so none can pass for the words Parley says here.
    middle = all.length ? fitted(all.map(m => m.shown), room) : cut('nobody else yet', Math.max(3, room))
  }
  const { Box, Text, Client } = els
  const bar = row(els, [
    Text({ dimColor: true, children: [`${[head, middle].filter(Boolean).join(' · ')}${tail}`] }),
    ...shown.map(b => button(els, b.key, b.text, b.press)),
    ...(Client ? [Client({ key: 'window', module: './focus.ts' })] : []),
  ])
  if (!focused || measure(STRIP_KEYS) > columns) return bar
  return Box({ flexDirection: 'column', children: [bar, Text({ dimColor: true, children: [STRIP_KEYS] })] })
}

/** A card placed in the transcript: what happened, in words. */
export function placedCard(els: Els, card: Card): RenderElement {
  const { Box, Text } = els
  return Box({
    flexDirection: 'column',
    borderStyle: 'round',
    paddingX: 1,
    children: [Text({ bold: true, children: [card.title] }), ...card.lines.map(line => Text({ children: [line] }))],
  })
}

// ---- what waits to be sent ----

async function sending($: Api, verb: 'send' | 'cancel', n: number): Promise<void> {
  await pressed($, async () => {
    const said = await answer($, verb, n)
    $.ui.log(said)
    if (verb === 'send') $.ui.toast(`Parley: ${said}`)
    return said
  })
}

/**
 * The buttons come before the text: a long text must not put them out of reach. `fit` says how many rows of the text
 * to draw, given the rows the title takes.
 */
export async function draftItem(
  $: Api,
  els: Els,
  draft: Draft,
  width: number,
  fit: (titleRows: number) => number,
): Promise<RenderElement[]> {
  const { Box, Text } = els
  const { n } = draft
  const channel = await readJson<ChannelFile>($, channelPath(run.dir, draft.ch))
  const names = channel ? others(channel).map(m => m.shown) : []
  const to = names.length ? ` (${names.join(', ')})` : ''
  const title = `Claude wants to send this to #${draft.channel}${to} · not sent yet`
  const all = wrapRows(draft.text, width)
  const rows = fit(wrapRows(title, width + 2).length)
  const open = run.expanded.has(n)
  // One row over is drawn: saying it is not shown would take the same room.
  const cut = !open && all.length > rows + 1
  const toggle = () => {
    if (open) run.expanded.delete(n)
    else run.expanded.add(n)
    showStatus($)
    return Promise.resolve()
  }
  return [
    Text({ weight: 'bold', children: [title] }),
    row(els, [
      button(els, `send:${n}`, 'Send', () => sending($, 'send', n)),
      button(els, `cancel:${n}`, "Don't send", () => sending($, 'cancel', n)),
    ]),
    Box({ borderStyle: 'quote', children: [Text({ children: [(cut ? all.slice(0, rows) : all).join('\n')] })] }),
    ...(cut
      ? [
          row(els, [
            Text({ dimColor: true, children: [`${all.length - rows} more rows not shown.`] }),
            button(els, `more:${n}`, 'Show all', toggle),
          ]),
        ]
      : open
        ? [button(els, `more:${n}`, 'Show less', toggle)]
        : []),
  ]
}

/** The oldest reply that waits to be sent, or nothing. `maxRows` is what the card may take. */
export async function card($: Api, els: Els, columns: number, maxRows: number): Promise<RenderElement | null> {
  const [first] = run.drafts
  if (!first) return null
  const { Box, Text } = els
  const rest = run.drafts.length - 1
  const footer = rest ? `${rest} more waiting in /parley.` : ''
  // The border, the padding and the quote's bar take six cells.
  const width = Math.max(20, columns - 6)
  // What is left for the text, after the border, the buttons, the blank rows of the quote, the line that says more is
  // not shown, the title and the footer.
  const fit = (titleRows: number) => Math.max(3, Math.min(10, maxRows - 6 - titleRows - (footer ? 1 : 0)))
  return Box({
    flexDirection: 'column',
    borderStyle: 'round',
    paddingX: 1,
    children: [
      ...(await draftItem($, els, first, width, fit)),
      ...(footer ? [Text({ dimColor: true, children: [footer] })] : []),
    ],
  })
}

