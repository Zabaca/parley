// Parley: Claude Code sessions of different people talk over a shared channel. This file only says which events the
// mod listens to; live.ts is the running session and commands.ts is `/parley`.
import type { CoreEngineInterface as Api, On, PromptOrigin } from 'claude-code'
import { channelName, showsEnd } from './core'
import { command, followSoon, PANE, panelClosed, submitPane } from './commands'
import { isCurrent, listChannels, releaseLease } from './files'
import { boot, outgoing, pumpSoon, showStatus, userActivity } from './live'
import { panel } from './panel'
import { holdRing, ringMoved } from './ring'
import { PANEL, run } from './state'
import { card, placedCard, strip } from './ui'

/** Something a person did, not another plugin or Claude. */
const byPerson = (origin: PromptOrigin): boolean => ['composer', 'bridge', 'sdk'].includes(origin.kind)

async function start($: Api): Promise<void> {
  if (run.booted) return
  await $.command.register({
    name: 'parley',
    description: 'Channels with other people’s Claude Code sessions',
    argumentHint: '[create|join|leave|help]',
  })
  await boot($)
}

async function toolSend($: Api, asked: unknown, text: unknown): Promise<string> {
  const { channels, unreadable } = await listChannels($, run.dir)
  // One that cannot be read may be the one meant, so none is guessed.
  if (!asked && unreadable.length)
    return 'Nothing was sent: a channel’s file could not be read just now. Name the channel you mean, or try again.'
  const mine = channels.filter(c => c.folder === run.folder && isCurrent(c) && !c.gone)
  if (!mine.length) return 'Nothing was sent: this folder is in no Parley channel.'
  const channel = typeof asked === 'string' && asked ? mine.find(c => c.name === channelName(asked)) : mine[0]
  if (!channel || (!asked && mine.length > 1))
    return `Nothing was sent: name one of these channels: ${mine.map(c => c.name).join(', ')}.`
  return outgoing($, channel, typeof text === 'string' ? text : '')
}

async function shutdown($: Api): Promise<void> {
  run.ended = true
  for (const id of run.live.keys()) await releaseLease($, run.dir, id, run.holder)
}

export function register(on: On) {
  // A `claude -p` run has nobody watching what arrives and ends when its work does, so it takes no part.
  on('session.start', async ($, e, next) => {
    if (e.isInteractive || e.surface !== null) await start($)
    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    await start($)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    // The process goes on after /clear and /resume, and so does its hold on the channels. The conversation that
    // follows has yet to be given the tool.
    if (e.reason !== 'clear' && e.reason !== 'resume') await shutdown($)
    else run.described = false
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // What became of a message Claude was told was not sent goes with the next prompt. Not with a slash command,
    // which Claude does not read.
    const notes = e.command ? [] : run.notes.splice(0)
    // A prompt brings the model the tools registered by the time it was submitted, and none where it is dropped.
    const registered = !!run.toolName
    const result = await next(notes.length ? { ...e, context: [...(e.context ?? []), notes.join('\n')] } : e)
    if (result.drop !== undefined) run.notes.unshift(...notes)
    if (byPerson(e.origin) && !e.command && registered && result.drop === undefined) run.described = true
    // /parley is about the channel, not a message to Claude: it ends no guard pause, or the panel it opens could
    // not be used to keep one.
    if (run.booted && byPerson(e.origin) && e.command?.name !== 'parley') await userActivity($)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (run.interrupted) {
      run.interrupted = false
      showStatus($)
      pumpSoon($)
    }
    return next(e)
  })

  on('tool.call', { tool: 'mcp__parley__send' }, async ($, e) => {
    const input = e as unknown as { channel?: unknown; text?: unknown }
    return { result: await toolSend($, input.channel, input.text) }
  }).catch(async () => ({ deny: 'Parley could not tell whether the message was sent. Ask your user before sending it again.' }))

  on('command.run', { command: 'parley' }, async ($, e) => {
    // Joining a channel, or leaving one, is the person's alone to do.
    if (!byPerson(e.origin)) return { text: 'Only you can run /parley, by typing it.', isTextDisplayOnly: true }
    return { text: await command($, e.args), isTextDisplayOnly: true }
  })

  // The person back at the end of the chat is following it again, which the engine does not take up by itself.
  on('ui.scroll', async ($, e, next) => {
    const result = await next(e)
    if (e.requestId === PANEL && e.origin.kind === 'person' && showsEnd(e)) followSoon($)
    return result
  })

  // Where the person leaves a ring, by Tab, the arrows or a click.
  on('ui.focus', async (_$, e, next) => {
    const result = await next(e)
    if (!result.deny && (e.requestId === PANEL || e.component === 'AbovePrompt')) ringMoved(e.requestId, e.element)
    return result
  })

  // The person's Esc or close mark on the panel.
  on('ui.close', async ($, e, next) => {
    const result = await next(e)
    if (e.id === PANEL) panelClosed($)
    return result
  })

  // The strip, and over it the card for a reply that waits: shown without the person asking, at any width. The band
  // is shared, so what other plugins draw there stays under them.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (!run.booted || e.props.hasSurvey) return below
    const els = $.ui.resolve(e)
    const held = !!e.props.isFocused
    const bar = await strip($, els, e.props.bodyColumns, held)
    // The strip is one row, and a second with the keys while it has them.
    const waiting = await card($, els, e.props.bodyColumns, e.props.maxRows - (bar ? (held ? 2 : 1) : 0))
    if (!bar && !waiting) return below
    // Drawn from the bottom up, so that the strip's stops come before the card's: the ring starts on a button that
    // sends nothing.
    const drawing = els.Box({ flexDirection: 'column-reverse', children: [below, ...(bar ? [bar] : []), ...(waiting ? [waiting] : [])] })
    holdRing($, e.requestId, drawing, false)
    return drawing
  })

  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    const note = e.props.plugin === 'parley' ? run.cards.get(e.props.id) : undefined
    return note ? placedCard($.ui.resolve(e), note) : next(e)
  })

  // focus.ts, on the strip, says when the person is at another window.
  on('ui.message', async (_$, e, next) => {
    const said = e.data as { focused?: unknown } | null
    if (typeof said?.focused === 'boolean') run.away = !said.focused
    return next(e)
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId === PANEL && run.booted) {
      const drawing = await panel($, $.ui.resolve(e), {
        columns: e.props.bodyColumns,
        rows: e.props.scroll.bodyRows,
        focused: e.props.isFocused,
        above: e.props.placement === 'inline',
      })
      holdRing($, e.requestId, drawing, true)
      return drawing
    }
    if (e.requestId !== PANE || !run.pane) return next(e)
    const { Box, Text, Input } = $.ui.resolve(e)
    const join = run.pane.kind === 'join'
    return Box({
      flexDirection: 'column',
      children: [
        // Before anything is submitted: joining is the consent.
        ...(join
          ? [
              Text({
                weight: 'bold',
                children: [
                  'Joining lets the people in this channel send requests straight to your Claude, with this session’s permissions.',
                ],
              }),
            ]
          : []),
        Text({
          children: [
            join
              ? 'Paste the invite code you were sent, then press Enter to join. Esc closes.'
              : 'Paste the create key of the relay, then press Enter. It is kept on this computer. Esc closes.',
          ],
        }),
        Input({
          key: 'parley-value',
          label: join ? 'Invite code' : 'Create key',
          value: '',
          autoFocus: true,
          onSubmit: async (value: string) => {
            await submitPane($, value)
          },
        }),
      ],
    })
  })
}
