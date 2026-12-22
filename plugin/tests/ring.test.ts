// The focus ring: Claude Code does not always keep it on its element, so what arrives or goes must not leave it on
// another button.
import { describe, expect, test } from 'claude-code/testing'
import { forgetRing, holdRing, ringMoved, stops } from '../hooks/ring'
import { ALICE, band, CHANNEL, check, drawn, ME, open, panel, parley, settle, world } from './world'

type World = ReturnType<typeof world>

const members = { channel: { roster: [ME, ALICE], names: { [ME]: 'me', [ALICE]: 'alice' } } }
const checked = { ...members, files: { '/data/settings.json': { replyCheck: true } } }
/** Long enough to be folded, which draws a button. */
const LONG = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')

async function chat($: any, w: World) {
  await parley($, w, '')
  return panel($, true)
}

const stopsOf = async (ui: any) => stops(await ui.drawn())

/** Draws what changed, and lets what the drawing asked for happen: the elements given the ring since. */
async function moves(w: World, ui: any, what: () => Promise<unknown>): Promise<string[]> {
  await drawn(ui)
  await settle(w.clock)
  const before = w.focused.length
  await what()
  await drawn(ui)
  await settle(w.clock)
  return w.focused.slice(before)
}

async function arrive(w: World, text: string) {
  w.deliver(w.sealed(text))
  await check(w)
}

const sendTool = async ($: any, text: string) => $.tool.call({ tool: 'mcp__parley__send', text } as any)

describe('the ring of the chat', () => {
  test('stops on the box before anything that can arrive', async ($, on) => {
    const w = world(on, checked)
    await open($, w)
    const ui = await chat($, w)
    await arrive(w, LONG)
    await sendTool($, 'check me first')
    await settle(w.clock)
    const keys = await stopsOf(ui)
    expect(keys[0]).toMatch(/^box:/)
    expect(keys.indexOf(`pause:${CHANNEL}`)).toBe(1)
    expect(keys.filter(k => k.startsWith('send:'))).toHaveLength(1)
  })

  test('is put back on the box where a button turns up, and left alone where none does', async ($, on) => {
    const w = world(on, checked)
    await open($, w)
    const ui = await chat($, w)
    const [box] = await stopsOf(ui)
    expect(await moves(w, ui, () => arrive(w, 'short'))).toEqual([])
    expect(await moves(w, ui, () => arrive(w, LONG))).toEqual([box])
    expect(await moves(w, ui, () => sendTool($, 'check me first'))).toEqual([box])
  })

  // Where the person had left it is forgotten: the panel gives a box it has just opened the ring.
  test('starts over at the box when the panel is opened again', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const ui = await chat($, w)
    const [box] = await stopsOf(ui)
    expect(await moves(w, ui, () => parley($, w, ''))).toEqual([box])
  })
})

describe('the ring above the prompt', () => {
  test('stops on the strip’s buttons before a card’s', async ($, on) => {
    const w = world(on, checked)
    await open($, w)
    const bar = await band($)
    await sendTool($, 'check me first')
    await settle(w.clock)
    const keys = await stopsOf(bar)
    expect(keys.slice(0, 3)).toEqual(['strip-copy', 'strip-pause', 'strip-chat'])
    expect(keys.slice(3)).toEqual(['send:1', 'cancel:1'])
  })

  test('is left alone where the person never moved it', async ($, on) => {
    const w = world(on, checked)
    await open($, w)
    const bar = await band($)
    expect(await moves(w, bar, () => sendTool($, 'check me first'))).toEqual([])
  })
})

// The kit raises no move of a person’s, so what follows one is tried on the module itself. That a move is heard, and
// that the ring above the prompt is held after it, are tried in a session.
describe('the ring, by key', () => {
  const button = (key: string) => ({ type: 'Button', props: { key } }) as any
  const drawing = (...keys: string[]) => ({ type: 'Box', children: keys.map(button) }) as any

  /** The elements given the ring while `what` runs. */
  function held(site: string, what: (engine: any) => void): string[] {
    forgetRing(site)
    const moved: string[] = []
    what({
      clock: { after: (_ms: number, then: () => void) => then() },
      ui: { focus: async (to: { key: string }) => void moved.push(to.key) },
    })
    return moved
  }

  test('stays on the element the person left it on, wherever that now is', () => {
    const moved = held('a', $ => {
      ringMoved('a', 'cancel:1')
      holdRing($, 'a', drawing('box:1', 'send:1', 'cancel:1'), true)
      holdRing($, 'a', drawing('box:1', 'open:4', 'send:1', 'cancel:1'), true)
    })
    expect(moved).toEqual(['cancel:1', 'cancel:1'])
  })

  test('is not moved where what it stops on is as it was', () => {
    const moved = held('a', $ => {
      holdRing($, 'a', drawing('box:1'), true)
      holdRing($, 'a', drawing('box:1'), true)
    })
    expect(moved).toEqual(['box:1'])
  })

  for (const [gone, keys, goes] of [
    ['a question’s Leave', ['to:chat', 'keep:c', 'confirm:c'], 'keep:c'],
    ['a Send again', ['box:1', 'send:1', 'to:settings'], 'box:1'],
    ['a card’s button', ['strip-pause', 'strip-chat', 'send:2'], 'strip-chat'],
  ] as const) {
    test(`goes to what does no harm where ${gone} is gone`, () => {
      const moved = held('a', $ => {
        ringMoved('a', 'gone')
        holdRing($, 'a', drawing(...keys), false)
      })
      expect(moved).toEqual([goes])
    })
  }

  test('is left alone on one of the engine’s own stops, and where nothing was ever chosen', () => {
    const moved = held('a', $ => {
      holdRing($, 'a', drawing('strip-chat', 'send:1'), false)
      ringMoved('a', undefined)
      holdRing($, 'a', drawing('strip-chat'), false)
    })
    expect(moved).toEqual([])
  })
})
