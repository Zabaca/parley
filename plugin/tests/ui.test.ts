// The strip, the reply card, the panel and the notices of who came and went.
import { describe, expect, test } from 'claude-code/testing'
import { decodeCode } from '../hooks/core'
import {
  ALICE,
  band,
  BOB,
  CHANNEL,
  closePanel,
  closer,
  CHANNEL_PATH,
  check,
  CODE,
  drawn,
  ME,
  NEXT_SECRET,
  open,
  panel,
  parley,
  press,
  removeInPanel,
  SECRET,
  settingsPanel,
  settle,
  type,
  world,
} from './world'

const ask = async ($: any, text: string) => ((await $.tool.call({ tool: 'mcp__parley__send', text } as any)) as any).result as string

/** The strings inside quoted boxes, and everything outside them. */
function split(node: any, quoted = false, out = { inside: [] as string[], outside: [] as string[] }) {
  if (typeof node === 'string') (quoted ? out.inside : out.outside).push(node)
  else if (node?.type === 'Button') (quoted ? out.inside : out.outside).push(`[${node.props.label}]`)
  else for (const child of node?.children ?? []) split(child, quoted || node.props?.borderStyle === 'quote', out)
  return out
}

/** The strip as one row of a terminal: each button takes its label and four cells, and one before it. */
const width = (text: string) => text.split('\n').reduce((sum, part) => sum + [...part].length + (part.startsWith('[') ? 3 : 0), 0)

const checking = { files: { '/data/settings.json': { replyCheck: true } } }

describe('the strip', () => {
  test('is one row: the channel, who is in it, and Copy invite, Pause and Chat', async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($)
    expect(await drawn(ui)).toBe('#ops · @alice\n[Copy invite]\n[Pause]\n[Chat]')
    expect(await ui.keepsBeneath()).toBe(true)

    await press(w, ui, 'strip-copy')
    expect(w.copied).toEqual([CODE])
    expect(w.toasts.at(-1)).toContain('is on your clipboard')
    await press(w, ui, 'strip-chat')
    expect(w.panes.at(-1)).toMatchObject({ id: 'parley-panel', focus: true })
  })

  test('has no Copy invite for one who did not make the channel, and is not drawn with no channel', async ($, on) => {
    const w = world(on, { channel: { creator: false, code: undefined, seed: undefined }, creator: ALICE })
    await open($, w)
    const ui = await band($)
    expect(await drawn(ui)).toBe('#ops · @alice\n[Pause]\n[Chat]')
    await parley($, w, 'leave ops')
    expect(await drawn(ui)).toBe('')
  })

  test('keeps to one row as the window narrows, dropping names and then Copy invite', { plugins: [closer] }, async ($, on) => {
    const w = world(on)
    for (const [id, name] of [[BOB, 'bartholomew'], ['carl00000004', 'carolina'], ['dani00000005', 'daniela']] as const)
      w.roster.set(id, name)
    await open($, w)
    await parley($, w, '')
    await closePanel($, w)
    for (const columns of [120, 60, 48, 36, 30]) {
      const text = await drawn(await band($, { bodyColumns: columns }, `band-${columns}`))
      expect(width(text)).toBeLessThanOrEqual(columns)
      expect(text).toContain('#ops')
      expect(text).toContain('[Pause]\n[Chat]')
    }
    expect(await drawn(await band($, { bodyColumns: 120 }, 'wide'))).toContain('@alice, @bartholomew, @carolina, @daniela')
    expect(await drawn(await band($, { bodyColumns: 48 }, 'mid'))).toContain('[Copy invite]')
    expect(await drawn(await band($, { bodyColumns: 36 }, 'tight'))).not.toContain('[Copy invite]')
  })

  test('keeps to one row with several channels, and resumes the paused one', async ($, on) => {
    const other = 'otherotherotherother0w'
    const w = world(on)
    w.files.set(`/data/channels/${other}.json`, {
      text: JSON.stringify({ ...w.file(), id: other, name: 'dev', paused: true }),
      version: 1,
    })
    await open($, w)
    const ui = await band($)
    expect(await drawn(ui)).toBe('#dev #ops · #dev paused\n[Resume]\n[Chat]')
    await press(w, ui, 'strip-resume')
    expect(await drawn(ui)).toBe('#dev #ops\n[Chat]')
  })

  test('a name cannot draw a button, and two of one name are told apart', async ($, on) => {
    const w = world(on, { aliceName: 'bob] [ Resume' })
    w.roster.set(BOB, 'bob Resume')
    await open($, w)
    await parley($, w, '')
    const text = await drawn(await band($, { bodyColumns: 120 }))
    expect(text).toContain('#ops · @bob-Resume [alic], @bob-Resume [bob0]')
    expect(text).not.toContain('[ Resume')
  })
})

describe('a name on the strip', () => {
  for (const name of ['nobody else yet', 'paused']) {
    test(`cannot pass for Parley’s own words: "${name}"`, async ($, on) => {
      const w = world(on, { aliceName: name })
      await open($, w)
      await parley($, w, '')
      for (const columns of [120, 60, 48, 36, 30]) {
        const text = await drawn(await band($, { bodyColumns: columns }, `as-${columns}`))
        expect(width(text)).toBeLessThanOrEqual(columns)
        const said = text.split('\n')[0]!
        // Wherever the name is drawn it has Parley’s @ before it; where there is no room for the whole, none of it is.
        expect(said).not.toMatch(/(?<!@)paused|(?<!@)nobody else yet/)
        if (said.includes(name.slice(0, 4))) expect(said).toContain(`@${name.replaceAll(' ', '-')}`)
      }
      expect(await drawn(await band($, { bodyColumns: 120 }, 'wide'))).toContain(`#ops · @${name.replaceAll(' ', '-')}\n`)
    })
  }

  test('is never cut: a long one is shown whole with its id, or only counted', async ($, on) => {
    const w = world(on)
    await open($, w)
    w.roster.set(BOB, 'bartholomew-the-second-of-that')
    await check(w)
    for (const columns of [120, 60, 48, 44]) {
      const text = await drawn(await band($, { bodyColumns: columns }, `id-${columns}`))
      expect(width(text)).toBeLessThanOrEqual(columns)
      const said = text.split('\n')[0]!
      if (said.includes('barth')) expect(said).toContain('@bartholomew-the-second-o')
    }
  })
})

describe('Chat', () => {
  const strip = async (ui: any) => (await drawn(ui)).split('\n').slice(1)
  const shut = ['[Copy invite]', '[Pause]', '[Chat]']
  const opened = ['[Copy invite]', '[Pause]', '[Hide]']

  test('opens the panel, says Hide while it is up, and hides it', async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($)
    expect(await strip(ui)).toEqual(shut)
    await press(w, ui, 'strip-chat')
    expect([...w.up]).toEqual(['parley-panel'])
    expect(await strip(ui)).toEqual(opened)
    await press(w, ui, 'strip-chat')
    expect([...w.up]).toEqual([])
    expect(await strip(ui)).toEqual(shut)
    expect(w.panes).toHaveLength(1)
  })

  test('follows the panel however it was opened or closed, as the engine has it', { plugins: [closer] }, async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($)
    await parley($, w, '')
    expect(await strip(ui)).toEqual(opened)
    // The person’s Esc or close mark.
    await closePanel($, w)
    expect(await strip(ui)).toEqual(shut)
    await press(w, ui, 'strip-chat')
    expect([...w.up]).toEqual(['parley-panel'])
  })

  test('typing /parley while the panel is up gives it the keyboard and does not close it', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    await parley($, w, '')
    expect([...w.up]).toEqual(['parley-panel'])
    expect(w.panes.at(-1)).toMatchObject({ id: 'parley-panel', focus: true })
  })

  for (const [how, shutIt] of [
    ['the person closes it', ($: any, w: any) => closePanel($, w)],
    ['Hide on the strip', async (_$: any, w: any, ui: any) => press(w, ui, 'strip-chat')],
  ] as const) {
    test(`what was asked and not answered counts as no when ${how}; a reply that waits stays`, { plugins: [closer] }, async ($, on) => {
      const w = world(on, checking)
      await open($, w)
      await ask($, 'still here')
      await parley($, w, '')
      const bar = await band($)
      const ui = await settingsPanel($, w)
      await press(w, ui, `leave:${CHANNEL}`)
      expect(await drawn(ui)).toContain('Close #ops for everyone?')
      await shutIt($, w, bar)
      await settle(w.clock)
      expect([...w.up]).toEqual([])
      expect(await drawn(ui)).not.toContain('Close #ops for everyone?')
      expect(await drawn(bar)).toContain('still here')
      expect(w.requests.filter(r => r.method === 'DELETE')).toEqual([])
      expect(w.posted()).toEqual([])
    })
  }
})

describe('how a member is shown', () => {
  /** The strip’s line when alice and bob joined under these two names. */
  const two = async ($: any, on: any, first: string, second: string) => {
    const w = world(on, { aliceName: first })
    w.roster.set(BOB, second)
    await open($, w)
    await parley($, w, '')
    return (await drawn(await band($, { bodyColumns: 120 }))).split('\n')[0]
  }

  for (const [how, first, second] of [
    ['the same', 'bob', 'bob'],
    ['alike but for case', 'bob', 'Bob'],
    ['alike but for spacing', 'bob smith', 'bobsmith'],
    // A space is drawn as -, so these two are drawn the same.
    ['alike but for a space and a -', 'bob smith', 'bob-smith'],
    ['alike but for what stands between the words', 'jo_ann', 'Jo-Ann'],
    ['alike but for one Cyrillic letter', 'bob', 'b\u043eb'],
    ['alike but for a Cyrillic capital', 'Paul', '\u0420aul'],
    ['alike but for a Greek letter', 'nico', 'nic\u03bf'],
    ['alike but for I and l', 'Ian', 'lan'],
    ['alike but for 0 and o', 'bo0', 'boo'],
  ] as const) {
    test(`two names ${how} both carry their ids`, async ($, on) => {
      expect(await two($, on, first, second)).toBe(`#ops · @${first.replace(' ', '-')} [alic], @${second.replace(' ', '-')} [bob0]`)
    })
  }

  test('two names that differ carry none', async ($, on) => {
    expect(await two($, on, 'bob', 'rob-2 _x')).toBe('#ops · @bob, @rob-2-_x')
  })

  for (const name of ['José', 'bob.smith', 'प्रिया', 'b\u043eb']) {
    test(`a name that is not plain carries its id when alone: ${name}`, async ($, on) => {
      const w = world(on, { aliceName: name })
      await open($, w)
      await parley($, w, '')
      expect(await drawn(await band($, { bodyColumns: 120 }))).toContain(`#ops · @${name} [alic]\n`)
    })
  }

  test('one who took this person’s own name carries an id', async ($, on) => {
    const w = world(on, { aliceName: 'Me' })
    await open($, w)
    await parley($, w, '')
    expect(await drawn(await band($))).toContain('#ops · @Me [alic]\n')
  })

  for (const name of ['@carol', 'car@ol', '\uff20carol', '@@carol']) {
    test(`the @ is Parley’s alone: ${name} is shown as @carol`, async ($, on) => {
      const w = world(on, { aliceName: name })
      await open($, w)
      await parley($, w, '')
      expect(await drawn(await band($))).toContain('#ops · @carol\n')
    })
  }

  test('one who joins under the name of one who has left carries an id', async ($, on) => {
    const names = { [ME]: 'me', [ALICE]: 'alice', gone00000009: 'alice' }
    const w = world(on, { channel: { roster: [ME, ALICE], names } })
    await open($, w)
    await parley($, w, '')
    expect(await drawn(await band($))).toContain('#ops · @alice [alic]\n')
  })

  for (const [first, second] of [
    ['marnie', 'mamie'],
    ['vvill', 'will'],
    ['claire', 'daire'],
    ['claire', 'cIaire'],
    ['Claude', 'CIaude'],
    ['clara', 'c1ara'],
    ['sam', '5am'],
  ] as const) {
    test(`${first} and ${second} look alike, so each carries its id`, async ($, on) => {
      const w = world(on, { aliceName: first })
      w.roster.set(BOB, second)
      await open($, w)
      await parley($, w, '')
      expect(await drawn(await band($, { bodyColumns: 120 }))).toContain(`@${first} [alic], @${second} [bob0]\n`)
    })
  }

  test('one who came back counts as another, and keeps the id after the old entry goes', async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($, { bodyColumns: 120 })
    w.roster.set(BOB, 'alice')
    await check(w)
    expect(await drawn(ui)).toContain('#ops · @alice [alic], @alice [bob0]\n')
    expect((await w.cards($)).at(-1)).toStartWith('@alice [bob0] joined #ops')
    w.roster.delete(ALICE)
    await check(w)
    // Which of the two went is said with the id, while the other is there.
    expect((await w.cards($)).at(-1)).toBe('@alice [alic] is no longer in #ops')
    expect(await drawn(ui)).toContain('#ops · @alice [bob0]\n')
  })

  test('this person’s own name is compared even before any list of members is kept', async ($, on) => {
    const w = world(on, { bun: true, aliceName: 'me', channel: { roster: undefined, names: {} } })
    await open($, w)
    await w.helper({ ev: 'ready' })
    await w.helper({ ev: 'message', ch: CHANNEL, ...w.sealed('hi') })
    expect(w.toasts).toContain('Parley: a message from @me [alic] on #ops')
  })

  test('one who gave no name carries an id', async ($, on) => {
    const w = world(on, { aliceName: '' })
    await open($, w)
    await parley($, w, '')
    expect(await drawn(await band($))).toContain('#ops · @unnamed [alic]\n')
  })

  test('gone and back under the same name between two looks: both cards carry the id', async ($, on) => {
    const w = world(on)
    await open($, w)
    w.roster.delete(ALICE)
    w.roster.set(BOB, 'alice')
    await check(w)
    const titles = (await w.cards($)).map(card => card.split('\n')[0])
    expect(titles).toEqual(['@alice [bob0] joined #ops', '@alice [alic] is no longer in #ops'])
  })

  test('the line Claude reads keeps the id', async ($, on) => {
    const w = world(on)
    await open($, w)
    w.deliver(w.sealed('hello'))
    await check(w)
    expect(w.prompts.join()).toContain('"alice" (member alic)')
  })
})

describe('the reply check', () => {
  test('is off until turned on: what Claude sends goes at once', async ($, on) => {
    const w = world(on)
    await open($, w)
    expect(await ask($, 'goes at once')).toContain('Sent to #ops')
    expect(w.posted().map(m => m.text)).toEqual(['goes at once'])
    expect(await drawn(await band($))).not.toContain('[Send]')
  })

  test('on: nothing is sent, Claude is told so, and the card shows the text and where it goes', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await parley($, w, '')
    const answer = await ask($, 'the build is green')
    expect(answer).toContain('NOT SENT')
    expect(answer).not.toContain('Sent to')
    expect(w.posted()).toEqual([])
    expect(w.logs.filter(l => l.startsWith('A reply'))).toEqual(['A reply to #ops waits for you to send it, above the prompt or in the chat: open the chat with /parley.'])
    const text = await drawn(await band($))
    expect(text).toContain('Claude wants to send this to #ops (@alice) · not sent yet')
    expect(text).toContain("[Send]\n[Don't send]")
    expect(text).toContain('the build is green')
  })

  test('Send sends exactly the text shown, once', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'tabs\tand\u200b hidden\u{E0041}   \n\n\n\nend @file')
    const ui = await band($)
    const quoted = split(await ui.drawn()).inside.join('\n')
    expect(quoted).toBe('tabs    and[1 invisible] hidden[1 invisible]\n\nend @file')

    await press(w, ui, 'send:1')
    expect(w.posted().map(m => m.text)).toEqual([quoted])
    expect(w.screen()).toContain('Sent to #ops')
    expect(await drawn(ui)).not.toContain('[Send]')
    expect(w.posted()).toHaveLength(1)

    await type($, w)
    expect(w.contexts.join('\n')).toContain('approved message 1 to #ops, and it has now been sent')
  })

  test("Don't send sends nothing, and Claude is told with the next prompt", async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'something private')
    await press(w, await band($), 'cancel:1')
    expect(w.posted()).toEqual([])
    await type($, w)
    expect(w.contexts.join('\n')).toContain('declined message 1 to #ops. It was not sent.')
  })

  test('no command sends what waits or turns the check off', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'wait for me')
    for (const args of ['send 1', 'preview off', 'replycheck off']) await parley($, w, args)
    expect(w.posted()).toEqual([])
    expect(await ask($, 'and this')).toContain('NOT SENT')
    expect(w.posted()).toEqual([])
  })

  test('is turned on and off in the panel, is remembered, and leaves what already waits', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    await press(w, ui, 'replycheck')
    expect(JSON.parse(w.files.get('/data/settings.json')!.text)).toEqual({ replyCheck: true })
    expect(await ask($, 'still waiting')).toContain('NOT SENT')
    await press(w, ui, 'replycheck')
    expect(await drawn(ui)).toContain('1 already waiting still wait')
    expect(await ask($, 'goes at once')).toContain('Sent to #ops')
    expect(w.posted().map(m => m.text)).toEqual(['goes at once'])
  })

  test('a setting that cannot be read means on', async ($, on) => {
    const w = world(on, { files: { '/data/settings.json': '{"replyCheck":fal' } })
    await open($, w)
    expect(await ask($, 'x')).toContain('NOT SENT')
    expect(w.posted()).toEqual([])
  })

  test('keeps a reply that did not go, under the same id for the next try', async ($, on) => {
    let down = true
    const w = world(on, {
      ...checking,
      answer: r => (down && r.method === 'POST' && r.path.endsWith('/messages') ? { status: 429, data: { error: 'rate_limited' } } : undefined),
    })
    await open($, w)
    await ask($, 'try me')
    const ui = await band($)
    await press(w, ui, 'send:1')
    expect(await drawn(ui)).toContain('try me')
    down = false
    await press(w, ui, 'send:1')
    const posted = w.posted()
    expect(posted).toHaveLength(2)
    expect(posted[1]).toEqual(posted[0]!)
  })

  test('keeps one of the same text, and only so many', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'again')
    expect(await ask($, 'again')).toContain('Message 1 to #ops is waiting')
    for (let i = 2; i <= 10; i++) await ask($, `reply ${i}`)
    expect(await ask($, 'one too many')).toContain('not kept')
    expect(await drawn(await band($))).toContain('9 more waiting')
  })

  test('the card gives a row to the keys while the strip shows them', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'))
    const lines = async (isFocused: boolean) =>
      (await drawn(await band($, { maxRows: 16, isFocused }, `${isFocused}`))).match(/line \d+/g)!.length
    expect(await lines(true)).toBe((await lines(false)) - 1)
  })

  test('the card keeps Claude’s words quoted, its buttons first, and says how much is not shown', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, ['[ Send ]', ...Array.from({ length: 40 }, (_, i) => `line ${i}`)].join('\n'))
    const ui = await band($)
    const { inside, outside } = split(await ui.drawn())
    expect(inside.join('\n')).toContain('[ Send ]')
    expect(outside.join('\n')).not.toContain('[ Send ]')
    const short = await drawn(ui)
    expect(short.indexOf('[Send]')).toBeLessThan(short.indexOf('line 0'))
    expect(short).toContain('more rows not shown.')
    expect(short).not.toContain('line 39')
    await press(w, ui, 'more:1')
    expect(await drawn(ui)).toContain('line 39')
  })

  test('goes with the channel', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'never')
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    await press(w, ui, `leave:${CHANNEL}`)
    await press(w, ui, `confirm:${CHANNEL}`)
    expect(await drawn(ui)).not.toContain('never')
    expect(w.posted()).toEqual([])
  })
})

describe('buttons', () => {
  test('none can be pressed by a typed key', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'a reply')
    await parley($, w, '')
    for (const ui of [await band($), await panel($)])
      for (const button of await ui.findAll({ type: 'Button' })) {
        expect(button.props.hotkey).toBeUndefined()
        expect(button.props.autoFocus).toBeUndefined()
        expect(button.props.action).toBeUndefined()
      }
  })

  test('take no second click at once, which would act on what moved under the pointer', async ($, on) => {
    const w = world(on, checking)
    await open($, w)
    await ask($, 'first')
    await ask($, 'second, not read yet')
    const ui = await band($)
    await press(w, ui, 'send:1')
    // At once, on the card that took its place.
    await ui.press({ key: 'send:2' })
    await settle(w.clock)
    expect(w.posted().map(m => m.text)).toEqual(['first'])
  })
})

describe('Pause', () => {
  test('is taken at once after another press', async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($)
    await press(w, ui, 'strip-copy')
    await ui.press({ key: 'strip-pause' })
    await settle(w.clock)
    expect(w.file().paused).toBe(true)
  })

  test('and a second click on it does not reach the Resume that took its place', async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($)
    await press(w, ui, 'strip-pause')
    await ui.press({ key: 'strip-resume' })
    await settle(w.clock)
    expect(w.file().paused).toBe(true)
  })
})

describe('a second click on Resume', () => {
  test('does not pause again through the Pause that took its place', async ($, on) => {
    const w = world(on, { channel: { paused: true } })
    await open($, w)
    const ui = await band($)
    await press(w, ui, 'strip-resume')
    await ui.press({ key: 'strip-pause' })
    await settle(w.clock)
    expect(w.file().paused).toBe(false)
    // A moment later it is a press of its own.
    await press(w, ui, 'strip-pause')
    expect(w.file().paused).toBe(true)
  })
})

describe('a new code that cannot be saved', () => {
  for (const [how, act] of [
    ['New code', (w: any, ui: any) => press(w, ui, `newcode:${CHANNEL}`)],
    ['Remove', (w: any, ui: any) => removeInPanel(w, ui, ALICE)],
  ] as const) {
    test(`after ${how}: is said, and the old one is not shown as the code`, async ($, on) => {
      const w = world(on, { channel: { roster: [ME, ALICE], names: { [ME]: 'me', [ALICE]: 'alice' } } })
      await open($, w)
      await parley($, w, '')
      const ui = await settingsPanel($, w)
      w.disk.readOnly = true
      await act(w, ui)
      const text = await drawn(ui)
      expect(text).toContain('could not be saved')
      expect(text).not.toContain(CODE)
      expect(text).toContain('none kept on this computer: press New code')
      expect(await drawn(await band($))).not.toContain('[Copy invite]')

      w.disk.readOnly = false
      await press(w, ui, `newcode:${CHANNEL}`)
      expect(await drawn(ui)).toContain(w.file().code)
    })
  }
})

describe('the panel’s order', () => {
  const labels = async (ui: any) => (await ui.findAll({ type: 'Button' })).map((b: any) => b.props.label)
  const both = { channel: { roster: [ME, ALICE], names: { [ME]: 'me', [ALICE]: 'alice' } } }

  test('puts what does no harm first: Back, Copy, then New code, then Remove and Leave', async ($, on) => {
    const w = world(on, both)
    await open($, w)
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    expect(await labels(ui)).toEqual(['Back', 'Copy', 'New code', 'Remove', 'Leave', 'Turn reply check on'])
    // Each Remove is in its member’s own row.
    expect(await drawn(ui)).toContain('  @alice\n[Remove]\n[Leave]')
  })

  test('Remove asks first, with the harmless answer first', async ($, on) => {
    const w = world(on, both)
    await open($, w)
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    const removed = () => w.requests.filter(r => r.method === 'DELETE').map(r => r.path)

    await press(w, ui, `remove:${CHANNEL}:${ALICE}`)
    expect(removed()).toEqual([])
    expect(await drawn(ui)).toContain(
      'Remove @alice? The invite code changes with it.\n[Keep them]\n[Remove them]',
    )
    await press(w, ui, `keep:${CHANNEL}:${ALICE}`)
    expect(await drawn(ui)).not.toContain('Remove alice')
    expect(removed()).toEqual([])

    await press(w, ui, `remove:${CHANNEL}:${ALICE}`)
    await press(w, ui, `confirm:${CHANNEL}:${ALICE}`)
    expect(removed()).toEqual([`/${CHANNEL}/members/${ALICE}`])
  })

  test('Leave asks with the harmless answer first too', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    await press(w, ui, `leave:${CHANNEL}`)
    expect(await drawn(ui)).toContain('[Keep it]\n[Close it]')
  })
})

describe('the keys', () => {
  const lines = async (ui: any) => (await drawn(ui)).split('\n')

  test('end the chat, or say how to get them where it does not have them', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    expect((await lines(await panel($, true))).at(-1)).toBe('Enter sends or presses · Tab moves · Esc closes.')
  })

  test('are not promised by a panel that does not have them', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    expect((await lines(await panel($))).at(-1)).toBe('For the keys, type /parley.')
  })

  // Above the prompt the pane shows about a dozen rows, so the chat spends none on them: the box says it.
  test('are said by the box of a chat above the prompt, and by the first line of its settings', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    const ui = await panel($, true, 'inline')
    expect(await drawn(ui)).toContain('<Message #ops · Tab moves, Esc closes>')
    expect((await drawn(ui)).match(/Tab moves/g)).toHaveLength(1)
    await press(w, ui, 'to:settings')
    expect((await lines(ui))[0]).toBe('Tab moves · Enter presses · Esc closes.')
    expect((await lines(ui)).filter(l => l.startsWith('Tab moves'))).toHaveLength(1)
  })

  test('are told under the strip while it has the keyboard, in 65 columns', async ($, on) => {
    const w = world(on)
    await open($, w)
    const with_ = await drawn(await band($, { bodyColumns: 65, isFocused: true }, 'held'))
    expect(with_).toContain('[Chat]\nTab moves · Enter presses · Esc returns.')
    expect([...'Tab moves · Enter presses · Esc returns.'].length).toBeLessThanOrEqual(65)
    expect(await drawn(await band($, { bodyColumns: 65 }, 'idle'))).not.toContain('Tab moves')
    // Not where it would wrap.
    expect(await drawn(await band($, { bodyColumns: 30, isFocused: true }, 'narrow'))).not.toContain('Tab moves')
  })
})

describe('the panel', () => {
  test('lists members with Remove, and the code with what it allows', async ($, on) => {
    const w = world(on)
    await open($, w)
    expect(await parley($, w, '')).toContain('#ops  as @me, creator')
    const ui = await settingsPanel($, w)
    let text = await drawn(ui)
    expect(text).toContain('  @alice\n[Remove]')
    expect(text).toContain(`Invite code, for /parley join <their-name>:\n${CODE}\nAnyone holding it can join, and send requests straight to everyone’s Claude.`)
    expect(text).toContain('[Copy]\n[New code]')
    expect(text).toContain('Reply check is off')

    w.roster.set(BOB, 'bob')
    await check(w)
    text = await drawn(ui)
    expect(text).toContain('  @bob')
  })

  test('offers one who did not make the channel no code, no Remove and no New code', async ($, on) => {
    const w = world(on, { channel: { creator: false, code: undefined, seed: undefined }, creator: ALICE })
    await open($, w)
    await parley($, w, '')
    const text = await drawn(await settingsPanel($, w))
    expect(text).toContain('Only its creator can invite.')
    expect(text).not.toContain('[Remove]')
    expect(text).not.toContain('[New code]')
    expect(text).not.toContain('parley2.')
  })

  test('New code replaces the code with one for the new secret, and copies it', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    await press(w, ui, `newcode:${CHANNEL}`)
    const code = w.file().code
    expect([decodeCode(code)!.secret, decodeCode(code)!.seed]).toEqual([NEXT_SECRET, w.file().seed])
    expect(w.copied).toEqual([code])
    expect(await drawn(ui)).toContain(code)
    expect(await drawn(ui)).not.toContain(CODE)
    await press(w, ui, `copy:${CHANNEL}`)
    expect(w.copied.at(-1)).toBe(code)
  })

  test('Remove puts a member out and shows the creator the code changed', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    await removeInPanel(w, ui, ALICE)
    expect(w.requests.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual([`/${CHANNEL}/members/${ALICE}`])
    expect(await drawn(ui)).toContain('@alice is removed from #ops. The invite code changed with it.')
    expect(w.screen()).toContain('The invite code changed with it.')
    expect(decodeCode(w.file().code)!.secret).toBe(NEXT_SECRET)
    expect(decodeCode(w.file().code)!.secret).not.toBe(SECRET)
  })

  test('pauses and resumes a channel', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    const ui = await panel($)
    await press(w, ui, `pause:${CHANNEL}`)
    w.deliver(w.sealed('new in the panel'))
    await check(w)
    expect(await drawn(ui)).toContain('· paused, 1 waiting')
    expect(w.prompts).toEqual([])
    await press(w, ui, `resume:${CHANNEL}`)
    expect(w.prompts).toHaveLength(1)
  })

  test('with no channel asks the relay nothing and opens nothing', async ($, on) => {
    const w = world(on, { empty: true })
    await open($, w)
    expect(await parley($, w, '')).toContain('You are in no channel.')
    expect(w.requests).toEqual([])
    expect(w.panes).toEqual([])
  })
})

describe('who comes and goes', () => {
  const joinCard = (who: string, rest = 'Remove them in /parley. Pause stops the whole channel.') =>
    `${who} joined #ops\nTheir messages reach your Claude.\n${rest}`

  test('nobody is announced the first time, then a card for each who joins or goes', async ($, on) => {
    const w = world(on)
    await open($, w)
    expect(w.placed).toEqual([])

    w.roster.set(BOB, 'bob')
    await check(w)
    expect(await w.cards($)).toEqual([joinCard('@bob')])
    expect(w.toasts).toContain('Parley: @bob joined #ops')
    // The card is all that is said: no row beside it.
    expect(w.screen()).not.toContain('joined')

    await check(w)
    expect(w.placed).toHaveLength(1)

    w.roster.delete(BOB)
    await check(w)
    expect((await w.cards($)).at(-1)).toBe('@bob is no longer in #ops')
    expect(w.prompts).toEqual([])
  })

  test('where Claude Code places no card, the same is a row and a toast', async ($, on) => {
    const w = world(on, { noPlace: true })
    await open($, w)
    w.roster.set(BOB, 'bob')
    await check(w)
    expect(w.logs).toContain(
      '@bob joined #ops. Their messages reach your Claude. Remove them in /parley. Pause stops the whole channel.',
    )
    expect(w.toasts).toContain('Parley: @bob joined #ops')
  })

  test('a row placed by someone else, or one no longer known, is left as it is', async ($, on) => {
    const w = world(on)
    on('ui.render', { component: 'Placed' }, () => ({ type: 'Text', props: {}, children: ['beneath'] }))
    await open($, w)
    w.roster.set(BOB, 'bob')
    await check(w)
    const [row] = w.placed
    for (const [n, props] of [
      { id: row!.id, plugin: 'other' },
      { id: 'card-gone', plugin: 'parley' },
    ].entries()) {
      const ui = await $.ui.mount({
        plugin: 'parley',
        surface: 'terminal',
        component: 'Placed',
        requestId: `other-${n}`,
        props: { ...props, onScreen: null },
      })
      expect(await drawn(ui)).toBe('beneath')
    }
  })

  for (const [who, options, buttons] of [
    ['the creator', {}, '[Copy invite]\n[Pause]\n[Chat]'],
    ['a member', { channel: { creator: false }, creator: ALICE }, '[Pause]\n[Chat]'],
  ] as const) {
    test(`the strip just shows one who joins, with nothing to answer, to ${who}`, async ($, on) => {
      const w = world(on, options)
      await open($, w)
      const ui = await band($, { bodyColumns: 120 })
      w.roster.set(BOB, 'bob')
      await check(w)
      expect(await drawn(ui)).toBe(`#ops · @alice, @bob\n${buttons}`)
      const stop =
        who === 'a member' ? 'Pause the channel above the prompt or in /parley to stop what they send.' : undefined
      expect(await w.cards($)).toEqual([joinCard('@bob', stop)])
    })
  }

  test('the relay’s word to a connected member says whether they left or were removed', async ($, on) => {
    const w = world(on, { bun: true, channel: { creator: false }, creator: ALICE })
    await open($, w)
    await w.helper({ ev: 'ready' })
    const list = (members: string[], change?: string, member?: string) =>
      w.helper({ ev: 'members', ch: CHANNEL, members, change, member })
    await list([ME, ALICE])
    w.roster.set(BOB, 'bob')
    await list([ME, ALICE, BOB], 'joined', BOB)
    await list([ME, ALICE], 'removed', BOB)
    await list([ME], 'left', ALICE)
    expect((await w.cards($)).slice(1)).toEqual(['@bob was removed from #ops', '@alice left #ops'])
  })

  test('one who was away is told on return', async ($, on) => {
    const w = world(on, { channel: { roster: [ME] } })
    await open($, w)
    expect((await w.cards($)).join()).toContain('@alice joined #ops')
    expect(JSON.parse(w.files.get(CHANNEL_PATH)!.text).roster).toEqual([ME, ALICE])
  })

  test('a list that is not this channel’s announces nothing', async ($, on) => {
    const w = world(on, { bun: true })
    await open($, w)
    await w.helper({ ev: 'ready' })
    await w.helper({ ev: 'members', ch: CHANNEL, members: [ME, ALICE] })
    // With this member in it, so that only the shape of the other id keeps it out.
    for (const members of ['EVIL', ['EVIL member'], [ME, ALICE, 'EVIL member'], [BOB], {}])
      await w.helper({ ev: 'members', ch: CHANNEL, members, change: 'joined', member: 'EVIL' })
    expect(w.placed).toEqual([])
    expect(w.screen()).not.toContain('EVIL')
    expect(w.screen()).not.toContain('joined')
    expect(w.screen()).not.toContain('no longer')
  })

  test('many at once are counted, not listed', async ($, on) => {
    const w = world(on)
    await open($, w)
    for (let i = 0; i < 8; i++) w.roster.set(`many0000000${i}`, `m${i}`)
    await check(w)
    expect(await w.cards($)).toEqual(['8 members of #ops came or went\n/parley lists them.'])
  })
})

describe('connected or away', () => {
  test('is shown beside each member from what the relay says, and follows it', async ($, on) => {
    const w = world(on, { bun: true })
    await open($, w)
    await w.helper({ ev: 'ready' })
    await parley($, w, '')
    const ui = await settingsPanel($, w)
    const list = (online?: unknown) => w.helper({ ev: 'members', ch: CHANNEL, members: [ME, ALICE], online })
    await list([ME, ALICE])
    expect(await drawn(ui)).toContain('  @alice · connected')
    await list([ME])
    expect(await drawn(ui)).toContain('  @alice · away')
  })

  test('is not guessed where an older relay says nothing', async ($, on) => {
    const w = world(on)
    await open($, w)
    await parley($, w, '')
    await check(w)
    const text = await drawn(await settingsPanel($, w))
    expect(text).toContain('  @alice\n')
    expect(text).not.toContain('away')
  })
})

describe('a notification', () => {
  const arrive = async (w: ReturnType<typeof world>, text: string) => {
    w.deliver(w.sealed(text))
    await check(w)
  }

  test('is raised for a message while the window is not the one in use, naming who and where only', async ($, on) => {
    const w = world(on)
    await open($, w)
    const ui = await band($)
    await arrive(w, 'while here')
    expect(w.notified).toEqual([])

    await ui.setWindowFocused(false)
    await settle(w.clock)
    await arrive(w, 'secret plans')
    expect(w.notified).toEqual([{ text: 'A message from @alice on #ops', title: 'Parley' }])
    // Not one for each of a burst.
    await arrive(w, 'and more')
    expect(w.notified).toHaveLength(1)
    await w.clock.advance(30_000)
    await arrive(w, 'later')
    expect(w.notified).toHaveLength(2)

    await ui.setWindowFocused(true)
    await settle(w.clock)
    await w.clock.advance(30_000)
    await arrive(w, 'back again')
    expect(w.notified).toHaveLength(2)
  })

  test('is raised for one that waits on a paused channel too', async ($, on) => {
    const w = world(on, { channel: { paused: true } })
    await open($, w)
    await (await band($)).setWindowFocused(false)
    await settle(w.clock)
    await arrive(w, 'waiting')
    expect(w.notified).toHaveLength(1)
  })
})
