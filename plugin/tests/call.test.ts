// Calls, as the plugin has them: the button, the sealed announcement, what opens the browser, and that neither the
// link nor anything of a call reaches Claude or the transcript.
import { describe, expect, test } from 'claude-code/testing'
import { callAad, callLink, randomId, seal, unseal } from '../hooks/core'
import { ALICE, band, BOB, CHANNEL, check, drawn, KEY, ME, open, panel, parley, press, removeInPanel, ROOM, settle, world } from './world'

type World = ReturnType<typeof world>

const RELAY = 'https://parley.zabaca.com'
const members = { channel: { roster: [ME, ALICE], names: { [ME]: 'me', [ALICE]: 'alice' } } }

const b64 = (text: string) => btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const sha256 = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), x =>
    x.toString(16).padStart(2, '0'),
  ).join('')

async function chat($: any, w: World) {
  await parley($, w, '')
  return panel($, true)
}

const made = (w: World) => w.requests.filter(r => r.method === 'POST' && r.path.endsWith('/calls'))
const button = async (ui: any, label: string) => (await ui.findAll({ type: 'Button' })).filter((b: any) => b.props.label === label)
const pressLabel = async (w: World, ui: any, label: string) => press(w, ui, (await button(ui, label))[0].key)

/** Everything Claude Code keeps or Claude reads, and what is written to disk. */
async function kept($: any, w: World, answers: string[] = []): Promise<string> {
  return [
    ...w.logs,
    ...w.toasts,
    ...w.statuses,
    ...w.prompts,
    ...w.contexts,
    ...w.notified.flatMap(n => [n.text, n.title]),
    ...(await w.cards($)),
    ...[...w.files.values()].map(f => f.text),
    ...answers,
  ].join('\n')
}

describe('the Call button', () => {
  test('makes a room, sends what opens it sealed for the members, and opens the browser on it', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const ui = await chat($, w)
    await press(w, ui, `call:${CHANNEL}`)

    expect(made(w).length).toBe(1)
    const { hash, body } = made(w)[0]!.body
    expect(Object.keys(made(w)[0]!.body).sort()).toEqual(['body', 'hash'])
    const { secret, key } = unseal(KEY, callAad(CHANNEL, ME), body) as { secret: string; key: string }
    expect(hash).toBe(await sha256(secret))
    const url = `${RELAY}/call#${ROOM}.${secret}.${key}.${b64('me')}.${b64('ops')}`
    expect(w.ran.map(r => r.argv)).toEqual([['open', url]])
    expect(await drawn(ui)).toContain('started a call')
    expect(await drawn(ui)).toContain('Opening the call in your browser.')
    expect((await button(ui, 'Join')).length).toBe(1)
  })

  test('joins the call that is open where there is one, and makes no second', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const ui = await chat($, w)
    await press(w, ui, `call:${CHANNEL}`)
    await check(w)
    expect((await button(ui, 'Join call')).length).toBe(1)
    await press(w, ui, `call:${CHANNEL}`)
    expect(made(w).length).toBe(1)
    expect(w.ran.length).toBe(2)
    // The relay's own word of it adds no second line.
    expect((await drawn(ui)).match(/started a call/g)!.length).toBe(1)
  })

  test('is not there where this session does not receive the channel', async ($, on) => {
    const w = world(on, {
      ...members,
      files: { [`/data/leases/${CHANNEL}.json`]: { by: 'another', at: 1e15 } },
    })
    await open($, w)
    const ui = await chat($, w)
    expect((await button(ui, 'Call')).length).toBe(0)
    expect((await button(ui, 'Settings')).length).toBe(1)
  })

  for (const [status, error] of [
    [403, 'not_creator'],
    [404, 'not_found'],
  ] as const)
    test(`against a relay from before calls (${error}), says it has none and opens nothing`, async ($, on) => {
      const w = world(on, {
        ...members,
        answer: r => (r.path.endsWith('/calls') ? { status, data: { error } } : undefined),
      })
      await open($, w)
      const ui = await chat($, w)
      await press(w, ui, `call:${CHANNEL}`)
      expect(await drawn(ui)).toContain('No call: this relay runs an older Parley, which has no calls.')
      expect(w.ran).toEqual([])
    })

  test('says when the channel has as many calls as it can', async ($, on) => {
    const w = world(on, {
      ...members,
      answer: r => (r.path.endsWith('/calls') ? { status: 409, data: { error: 'call_limit' } } : undefined),
    })
    await open($, w)
    const ui = await chat($, w)
    await press(w, ui, `call:${CHANNEL}`)
    expect(await drawn(ui)).toContain('as many calls open as it can')
    expect(w.ran).toEqual([])
  })
})

describe('another’s call', () => {
  test('is said on a card and in the chat, with Join, which opens it for this person', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const call = w.call()
    w.setCalls([call])
    await check(w)
    expect((await w.cards($)).join('\n')).toContain('@alice started a call on #ops')
    const ui = await chat($, w)
    expect(await drawn(ui)).toContain('@alice started a call')
    await pressLabel(w, ui, 'Join')
    expect(w.ran.map(r => r.argv)).toEqual([
      ['open', `${RELAY}/call#${call.room}.${call.secret}.${call.key}.${b64('me')}.${b64('ops')}`],
    ])
    // Once: a list that says it again announces nothing.
    await check(w)
    await check(w)
    expect((await w.cards($)).length).toBe(1)
  })

  test('arrives from the helper as well', async ($, on) => {
    const w = world(on, { ...members, bun: true })
    await open($, w)
    await w.helper({ ev: 'ready' })
    await w.helper({ ev: 'calls', ch: CHANNEL, calls: [w.call()] })
    expect(await drawn(await chat($, w))).toContain('@alice started a call')
  })

  test('is never a prompt, is no part of one, and counts nothing towards the runaway guard', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    // More calls than the guard allows messages.
    for (let i = 0; i < 12; i++) {
      w.setCalls([w.call()])
      await check(w)
    }
    expect(w.prompts).toEqual([])
    w.deliver(w.sealed('still here'))
    await check(w)
    expect(w.prompts.length).toBe(1)
    expect(w.prompts[0]).toContain('still here')
    expect(w.prompts[0]).not.toContain('call')
    expect(w.contexts).toEqual([])
    expect(w.acked.length).toBe(1)
  })

  test('is said on a paused channel too, and Claude still gets nothing', async ($, on) => {
    const w = world(on, { channel: { ...members.channel, paused: true } })
    await open($, w)
    w.setCalls([w.call()])
    await check(w)
    expect(await drawn(await chat($, w))).toContain('@alice started a call')
    expect(w.prompts).toEqual([])
  })

  test('is said to one who is away, without the way in', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const ui = await band($)
    await ui.setWindowFocused(false)
    await settle(w.clock)
    w.setCalls([w.call()])
    await check(w)
    expect(w.notified).toEqual([{ text: '@alice started a call on #ops', title: 'Parley' }])
  })

  test('that is over says so and has no Join', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    w.setCalls([w.call()])
    await check(w)
    const ui = await chat($, w)
    w.setCalls([])
    await check(w)
    expect(await drawn(ui)).toContain('started a call · ended')
    expect((await button(ui, 'Join')).length).toBe(0)
    expect((await button(ui, 'Call')).length).toBe(1)
  })
})

describe('a link a member chose', () => {
  const EVIL = 'https://evil.example/x'

  for (const [what, hostile] of [
    ['a secret that is an address', (w: World) => w.call(ALICE, {}, { secret: EVIL })],
    ['a key that carries more', (w: World) => w.call(ALICE, {}, { key: `${randomId(32)}@evil.example` })],
    ['a room that is an address', (w: World) => w.call(ALICE, { room: EVIL })],
    ['a body sealed for another sender', (w: World) => ({ ...w.call(ALICE), from: BOB })],
    ['a body under another key', (w: World) => ({ ...w.call(), body: seal(randomId(32), callAad(CHANNEL, ALICE), {}) })],
    ['an address as its body', (w: World) => w.call(ALICE, { body: EVIL })],
    ['a sender that is no member id', (w: World) => w.call(ALICE, { from: EVIL })],
  ] as const)
    test(`is not offered: ${what}`, async ($, on) => {
      const w = world(on, members)
      await open($, w)
      w.setCalls([hostile(w)])
      await check(w)
      const ui = await chat($, w)
      expect((await button(ui, 'Join')).length).toBe(0)
      expect(await drawn(ui)).not.toContain('started a call')
      expect(w.ran).toEqual([])
    })

  test('is not read from what is sealed: only the channel’s own relay is opened', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const call = w.call(ALICE, { url: EVIL }, { url: EVIL, relay: EVIL })
    w.setCalls([call])
    await check(w)
    const ui = await chat($, w)
    await pressLabel(w, ui, 'Join')
    expect(w.ran.length).toBe(1)
    expect(w.ran[0]!.argv[1]!.startsWith(`${RELAY}/call#${call.room}.`)).toBe(true)
    expect(w.ran[0]!.argv[1]).not.toContain('evil')
  })

  test('is built for no relay but an https one, or this computer’s', () => {
    const way = { room: ROOM, secret: randomId(12), key: randomId(32), name: 'me', channel: 'ops' }
    for (const relay of ['http://relay.example', 'https://relay.example/path', 'file:///etc/passwd', 'https://a b', ''])
      expect(callLink(relay, way)).toBe(null)
    expect(callLink(RELAY, way)).not.toBe(null)
    expect(callLink('http://127.0.0.1:8787', way)).not.toBe(null)
    expect(callLink(RELAY, { ...way, room: '../..' })).toBe(null)
    expect(callLink(RELAY, { ...way, name: '#.@ /', channel: '?&' })!.split('#').length).toBe(2)
  })

  for (const [change, what, joins] of [
    ['removed', 'who was removed is not offered', 0],
    // The relay keeps the call of one who left of their own accord, and it can still be joined.
    ['left', 'who left by their own choice is still offered', 1],
  ] as const)
    test(`of a member ${what}`, async ($, on) => {
      const w = world(on, { ...members, bun: true })
      await open($, w)
      await w.helper({ ev: 'ready' })
      w.roster.set(BOB, 'bob')
      await w.helper({ ev: 'members', ch: CHANNEL, members: [ME, ALICE, BOB], change: 'joined', member: BOB })
      const call = w.call(BOB)
      await w.helper({ ev: 'calls', ch: CHANNEL, calls: [call] })
      const ui = await chat($, w)
      expect((await button(ui, 'Join')).length).toBe(1)
      w.roster.delete(BOB)
      await w.helper({ ev: 'members', ch: CHANNEL, members: [ME, ALICE], change, member: BOB })
      // A list that still has it, as one sent before the removal ended it would.
      await w.helper({ ev: 'calls', ch: CHANNEL, calls: [call] })
      expect((await button(ui, 'Join')).length).toBe(joins)
    })

  test('of a member this person removes is not offered', async ($, on) => {
    const w = world(on, members)
    w.roster.set(BOB, 'bob')
    await open($, w)
    w.setCalls([w.call(BOB)])
    await check(w)
    const ui = await chat($, w)
    expect((await button(ui, 'Join')).length).toBe(1)
    await pressLabel(w, ui, 'Settings')
    await removeInPanel(w, ui, BOB)
    await pressLabel(w, ui, 'Back')
    expect((await button(ui, 'Join')).length).toBe(0)
  })
})

describe('the link', () => {
  for (const noPlace of [false, true])
    test(`is in no row, toast, status, notification, answer, prompt or file${noPlace ? ', where no card is placed' : ''}`, async ($, on) => {
      const w = world(on, { ...members, noPlace })
      await open($, w)
      const theirs = w.call()
      w.setCalls([theirs])
      await check(w)
      const ui = await chat($, w)
      await press(w, ui, `call:${CHANNEL}`)
      await pressLabel(w, ui, 'Copy link')
      w.deliver(w.sealed('hello'))
      await check(w)
      const answers = [await parley($, w, ''), await parley($, w, 'help')]
      const all = await kept($, w, answers)
      for (const secret of [theirs.secret, theirs.key]) expect(all).not.toContain(secret)
      expect(all).not.toContain('/call#')
      // The link was in play: it went to the browser and to the clipboard.
      expect(w.ran[0]!.argv[1]).toContain(theirs.secret)
      expect(w.copied[0]).toContain('/call#')
    })

  test('this person makes is as closely kept', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const ui = await chat($, w)
    await press(w, ui, `call:${CHANNEL}`)
    await pressLabel(w, ui, 'Copy link')
    const { secret, key } = unseal(KEY, callAad(CHANNEL, ME), made(w)[0]!.body.body) as { secret: string; key: string }
    const all = await kept($, w, [await parley($, w, '')])
    expect(all).not.toContain(secret)
    expect(all).not.toContain(key)
    expect(await drawn(ui)).not.toContain(secret)
  })

  test('copied, has no name in it, and says what it lets anyone do', async ($, on) => {
    const w = world(on, members)
    await open($, w)
    const call = w.call()
    w.setCalls([call])
    await check(w)
    const ui = await chat($, w)
    await pressLabel(w, ui, 'Copy link')
    expect(w.copied).toEqual([`${RELAY}/call#${call.room}.${call.secret}.${call.key}..${b64('ops')}`])
    expect(await drawn(ui)).toContain('Anyone who has it can join the call.')
    expect(await drawn(ui)).not.toContain(call.secret)
  })

  test('is drawn in the panel where the clipboard takes nothing', async ($, on) => {
    const w = world(on, { ...members, noClipboard: true })
    await open($, w)
    const call = w.call()
    w.setCalls([call])
    await check(w)
    const ui = await chat($, w)
    await pressLabel(w, ui, 'Copy link')
    expect(await drawn(ui)).toContain(`${RELAY}/call#${call.room}.${call.secret}`)
  })

  const whole = `${RELAY}/call#${ROOM}.${randomId(12)}.${randomId(32)}..`
  const cut = whole.indexOf(ROOM) + 9
  for (const [how, link] of [
    ['', whole],
    [', nor a copy of it from wrapped rows', `${whole.slice(0, cut)}\n  │ ${whole.slice(cut)}`],
  ] as const)
    test(`typed into the box or written by Claude is not sent${how}`, async ($, on) => {
      const w = world(on, members)
      await open($, w)
      const ui = await chat($, w)
      const box = (await ui.findAll({ type: 'Input' }))[0].props
      await ui.input({ key: box.key, text: `join us ${link}`, kind: 'submit' })
      await settle(w.clock)
      const said = ((await $.tool.call({ tool: 'mcp__parley__send', text: link } as any)) as any).result
      expect(said).toContain('Nothing was sent')
      expect(w.posted()).toEqual([])
      expect(await drawn(ui)).toContain('Not sent: that holds the link to a call')
    })
})

describe('the browser', () => {
  for (const [platform, env, argv] of [
    ['macos', {}, ['open']],
    ['windows', {}, ['rundll32.exe', 'url.dll,FileProtocolHandler']],
    ['wsl', {}, ['rundll32.exe', 'url.dll,FileProtocolHandler']],
    ['linux', { DISPLAY: ':0' }, ['xdg-open']],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0' }, ['xdg-open']],
  ] as const)
    test(`is opened on ${platform} ${Object.keys(env).join('')} with the link as one argument`, async ($, on) => {
      const w = world(on, { ...members, platform, env })
      await open($, w)
      const ui = await chat($, w)
      await press(w, ui, `call:${CHANNEL}`)
      expect(w.ran.length).toBe(1)
      expect(w.ran[0]!.argv.slice(0, -1)).toEqual([...argv])
      expect(w.ran[0]!.argv.at(-1)!.startsWith(`${RELAY}/call#${ROOM}.`)).toBe(true)
    })

  for (const [what, options] of [
    ['over ssh', { env: { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' } }],
    ['with an ssh terminal', { env: { SSH_TTY: '/dev/pts/0' } }],
    ['in a hosted session', { hosted: true }],
    ['with the workspace elsewhere', { remoteWorkspace: true }],
    ['on linux with no display', { platform: 'linux' }],
    ['on a system it does not know', { platform: 'unknown' }],
  ] as const)
    test(`is not tried ${what}: the link is shown to copy`, async ($, on) => {
      const w = world(on, { ...members, ...options })
      await open($, w)
      const ui = await chat($, w)
      await press(w, ui, `call:${CHANNEL}`)
      expect(w.ran).toEqual([])
      expect(await drawn(ui)).toContain('No browser can be opened here.')
      expect(await drawn(ui)).toContain(`${RELAY}/call#${ROOM}.`)
      expect(await kept($, w)).not.toContain('/call#')
    })

  test('that the opener could not open: the link is shown to copy', async ($, on) => {
    const w = world(on, { ...members, opener: 'fails' })
    await open($, w)
    const ui = await chat($, w)
    await press(w, ui, `call:${CHANNEL}`)
    expect(await drawn(ui)).toContain('No browser can be opened here.')
    expect(await drawn(ui)).toContain(`${RELAY}/call#${ROOM}.`)
  })

  test('whose opener goes on running is taken to have opened', async ($, on) => {
    const w = world(on, { ...members, opener: 'stays' })
    await open($, w)
    const ui = await chat($, w)
    await w.clock.advance(1000)
    // The press is answered only once the opener has had its first moments.
    const pressing = ui.press({ key: `call:${CHANNEL}` })
    await settle(w.clock)
    await w.clock.advance(3000)
    await pressing
    await settle(w.clock)
    expect(w.ran.length).toBe(1)
    expect(await drawn(ui)).toContain('Opening the call in your browser.')
    expect(await drawn(ui)).not.toContain('/call#')
  })
})
