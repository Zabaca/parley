// The call page in a real browser, with fake camera and microphone, against a local relay. Not part of `bun run test`:
// it needs Google Chrome. Run it with `bun run test:browser`; SHOTS=<folder> keeps screenshots.
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { call, CREATE_KEY, createChannel, path, startRelay, type Creator, type Relay } from '../relay-server'

const SHOTS = process.env.SHOTS
const LAPTOP = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844 }

const b64 = (text: string) => Buffer.from(text).toString('base64url')

let failures = 0
function check(what: string, ok: unknown): void {
  console.log(`${ok ? 'pass' : 'FAIL'}  ${what}`)
  if (!ok) failures++
}

async function eventually(what: string, read: () => Promise<unknown>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms
  let last: unknown
  for (;;) {
    last = await read().catch(error => String(error))
    if (last === true) return check(what, true)
    if (Date.now() > end) break
    await Bun.sleep(150)
  }
  check(`${what} (last: ${JSON.stringify(last)})`, false)
}

/** A room, as the plugin makes one, and the link to it. */
async function newCall(relay: Relay, creator: Creator, channel = 'ops') {
  const secret = randomBytes(12).toString('base64url')
  const key = randomBytes(32).toString('base64url')
  const made = await call(relay, 'POST', path(creator.channelId, 'calls'), creator.token, {
    hash: createHash('sha256').update(secret).digest('hex'),
    body: 'sealed-for-members',
  })
  if (made.status !== 200) throw new Error(`no room: ${made.status} ${JSON.stringify(made.data)}`)
  const room = made.data.room as string
  return { room, secret, key, link: (name: string) => `${relay.url}/call#${room}.${secret}.${key}.${b64(name)}.${b64(channel)}` }
}

/** What the test reaches into: every connection and socket the page makes. */
const WATCH = `
  window.__pcs = []
  window.__sockets = []
  window.__errors = []
  const Connection = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Connection {
    constructor(config) {
      super(window.__relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config)
      window.__pcs.push(this)
    }
  }
  const Socket = window.WebSocket
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args)
      window.__sockets.push(this)
    }
  }
  addEventListener('securitypolicyviolation', e => window.__errors.push('csp ' + e.violatedDirective + ' ' + e.blockedURI))
`

async function tab(browser: Browser, url: string, viewport = LAPTOP, before = ''): Promise<Page & { errors: string[] }> {
  const context: BrowserContext = await browser.newContext({ viewport, permissions: ['camera', 'microphone'] })
  await context.addInitScript(WATCH + before)
  const page = (await context.newPage()) as Page & { errors: string[] }
  page.errors = []
  page.on('pageerror', error => page.errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') page.errors.push(message.text())
  })
  await page.goto(url)
  return page
}

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` })
}

/** For each live connection: its state, and the bytes of audio and video that have come in. */
const inbound = (page: Page) =>
  page.evaluate(async () => {
    const out: { state: string; audio: number; video: number[] }[] = []
    for (const pc of (window as any).__pcs as RTCPeerConnection[]) {
      if (pc.signalingState === 'closed') continue
      let audio = 0
      const video: number[] = []
      for (const transceiver of pc.getTransceivers()) {
        let bytes = 0
        ;(await transceiver.receiver.getStats()).forEach((s: any) => {
          if (s.type === 'inbound-rtp') bytes += s.bytesReceived
        })
        if (transceiver.receiver.track.kind === 'audio') audio += bytes
        else video.push(bytes)
      }
      out.push({ state: pc.connectionState, audio, video })
    }
    return out
  })

/** Every connection is up, and what was asked for is arriving on each, more of it each time it is looked at. */
async function arriving(page: Page, others: number, what: 'audio' | 'camera' | 'screen'): Promise<boolean> {
  const read = (all: Awaited<ReturnType<typeof inbound>>) =>
    all.map(c => (what === 'audio' ? c.audio : c.video[what === 'camera' ? 0 : 1]!))
  const first = await inbound(page)
  if (first.length !== others || first.some(c => c.state !== 'connected')) return false
  await page.waitForTimeout(700)
  const later = await inbound(page)
  return read(later).every((bytes, i) => bytes > read(first)[i]!)
}

/** The video elements that show a picture that moves. */
const playing = (page: Page, selector: string) =>
  page.evaluate(async selector => {
    const videos = [...document.querySelectorAll<HTMLVideoElement>(selector)].filter(v => !v.hidden)
    const at = videos.map(v => v.currentTime)
    await new Promise(resolve => setTimeout(resolve, 600))
    return videos.filter((v, i) => v.videoWidth > 0 && v.currentTime > at[i]!).length
  }, selector)

const text = (page: Page, selector: string) => page.locator(selector).innerText()

const join = async (page: Page) => {
  await page.click('#join')
  await page.waitForSelector('#room:not([hidden])')
}

async function main() {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true })
  const relay = await startRelay({ PARLEY_CREATE_KEY: CREATE_KEY, LIMIT_PER_MINUTE: '100', LIMIT_CALLS: '20' })
  const browser = await chromium.launch({
    channel: 'chrome',
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Entire screen',
      // Two tabs on one computer: their own addresses, not the .local names Chrome hides them behind.
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  })
  try {
    const creator = await createChannel(relay)
    await two(browser, relay, creator)
    await four(browser, relay, creator)
    await late(browser, relay, creator)
    await losses(browser, relay, creator)
  } finally {
    await browser.close()
    await relay.stop()
  }
  console.log(failures ? `${failures} failed` : 'all passed')
  process.exit(failures ? 1 : 0)
}

async function two(browser: Browser, relay: Relay, creator: Creator) {
  const room = await newCall(relay, creator)
  const a = await tab(browser, room.link('alice'))
  await eventually('lobby: the fragment leaves the address bar', async () => a.url() === `${relay.url}/call`)
  await eventually('lobby: the microphone level moves', () =>
    a.evaluate(() => parseFloat(document.getElementById('level')!.style.width) > 0),
  )
  check('lobby: the name is filled in from the link', (await a.inputValue('#name')) === 'alice')
  check('lobby: says what a direct call shows', (await text(a, '#lobby')).includes("see each other's internet address"))
  check('lobby: names the channel', (await text(a, '#lobby-title')).includes('#ops'))
  check('lobby: the camera is off', (await a.locator('#preview').isHidden()) && (await text(a, '#lobby-cam')) === 'Turn camera on')
  check('lobby: nothing is connected before Join', await a.evaluate(() => (window as any).__sockets.length === 0))
  await shot(a, 'lobby-laptop')
  await a.click('#lobby-cam')
  await eventually('lobby: the camera can be turned on first', async () => (await playing(a, '#preview')) === 1)
  await shot(a, 'lobby-laptop-camera')
  await a.click('#lobby-cam')

  const b = await tab(browser, room.link('bob'), PHONE)
  await eventually('lobby: phone width', async () => (await b.locator('#join').isVisible()) === true)
  await eventually('lobby: the microphones are listed', () => b.locator('#mic-pick').isVisible())
  await shot(b, 'lobby-phone')
  check('lobby: phone does not scroll sideways', await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  await join(a)
  await join(b)
  await eventually('two: a hears b', () => arriving(a, 1, 'audio'))
  await eventually('two: b hears a', () => arriving(b, 1, 'audio'))
  await eventually('two: audio is playing in both', async () => {
    for (const page of [a, b])
      if (!(await page.evaluate(() => [...document.querySelectorAll('audio')].every(x => !x.paused) && document.querySelectorAll('audio').length === 1)))
        return false
    return true
  })
  await eventually('two: a shows bob by name', async () => (await text(a, '.tile.other figcaption')) === 'bob')
  await eventually('two: b shows alice by name', async () => (await text(b, '.tile.other figcaption')) === 'alice')
  check('two: no picture while cameras are off', (await playing(a, '.tile video')) === 0)

  await a.click('#cam')
  await eventually('two: b sees a’s camera', async () => (await playing(b, '.tile.other video')) === 1)
  await b.click('#cam')
  await eventually('two: a sees b’s camera', async () => (await playing(a, '.tile.other video')) === 1)
  await eventually('two: video arrives at both', async () => (await arriving(a, 1, 'camera')) && (await arriving(b, 1, 'camera')))

  await a.click('#mute')
  await eventually('two: mute shows to the other', async () => (await text(b, '.tile.other figcaption')) === 'alice · muted')
  await a.click('#mute')
  await eventually('two: unmute too', async () => (await text(b, '.tile.other figcaption')) === 'alice')

  await a.click('#share')
  await eventually('two: b sees a’s screen', async () => (await playing(b, '.tile.screen video')) === 1)
  await eventually('two: the screen arrives', () => arriving(b, 1, 'screen'))
  check('two: the screen tile says whose', (await text(b, '.tile.screen figcaption')) === 'alice’s screen')
  check('two: the sharer is told so', (await text(a, '#banners')).includes('You are sharing your screen'))
  await shot(a, 'call-laptop-sharing-own')
  await shot(b, 'call-phone-screen-share')
  await a.click('#share')
  await eventually('two: stopping the share takes it away', async () => (await b.locator('.tile.screen').count()) === 0)
  await shot(a, 'call-laptop-two')
  await shot(b, 'call-phone-two')

  // The socket to the relay drops: the call goes on, and the page takes its place again.
  const before = await a.evaluate(() => (window as any).__pcs.length)
  await a.evaluate(() => (window as any).__sockets.at(-1).close())
  await eventually('lost socket: says so', async () => (await text(a, '#banners')).includes('lost'))
  await eventually('lost socket: reconnects and the banner goes', async () => (await text(a, '#banners')) === '')
  check('lost socket: the same connection is kept', (await a.evaluate(() => (window as any).__pcs.length)) === before)
  await eventually('lost socket: media goes on', () => arriving(a, 1, 'audio'))
  check('lost socket: b still has one person', (await b.locator('.tile.other').count()) === 1)

  await b.click('#leave')
  await eventually('leave: b is told it left', async () => (await text(b, '#stop-title')) === 'You left the call')
  await eventually('leave: a sees b gone', async () => (await a.locator('.tile.other').count()) === 0, 5000)
  check('leave: b’s microphone and camera are let go', await b.evaluate(() => (window as any).__pcs.every((pc: any) => pc.signalingState === 'closed')))
  await b.click('#stop-again')
  await b.waitForSelector('#lobby:not([hidden])')
  await join(b)
  await eventually('leave: and can come back', async () => (await arriving(a, 1, 'audio')) && (await arriving(b, 1, 'audio')))

  // Closing the tab is leaving.
  await b.close({ runBeforeUnload: true })
  await eventually('closed tab: a sees b gone', async () => (await a.locator('.tile.other').count()) === 0, 40_000)

  for (const page of [a, b]) {
    check(`two: no error in the page${page.errors.length ? `: ${page.errors.join(' | ')}` : ''}`, !page.errors.length)
    if (!page.isClosed()) check('two: nothing blocked by the policy', await page.evaluate(() => (window as any).__errors.length === 0))
    await page.context().close()
  }
}

async function four(browser: Browser, relay: Relay, creator: Creator) {
  const room = await newCall(relay, creator)
  const names = ['ana', 'ben', 'cy', 'dee']
  const pages: Page[] = []
  for (const [i, name] of names.entries()) pages.push(await tab(browser, room.link(name), i === 3 ? PHONE : LAPTOP))
  for (const page of pages) await join(page)
  for (const [i, page] of pages.entries()) await eventually(`four: ${names[i]} hears the other three`, () => arriving(page, 3, 'audio'), 40_000)
  for (const page of pages) await page.click('#cam')
  for (const [i, page] of pages.entries()) {
    await eventually(`four: ${names[i]} sees four pictures`, async () => (await playing(page, '.tile:not(.screen) video')) === 4, 40_000)
    await eventually(`four: video arrives at ${names[i]}`, () => arriving(page, 3, 'camera'))
  }
  await shot(pages[0]!, 'call-laptop-four')
  await shot(pages[3]!, 'call-phone-four')

  const fifth = await tab(browser, room.link('eve'))
  await fifth.click('#join')
  await eventually('a fifth is told it is full', async () => (await text(fifth, '#stop-title')) === 'This call is full')
  await shot(fifth, 'full-laptop')
  check('a fifth: the four go on', await arriving(pages[0]!, 3, 'audio'))
  check('a fifth: and none of them saw it', (await pages[0]!.locator('.tile.other').count()) === 3)

  await pages[1]!.click('#share')
  await eventually('four: a shared screen reaches the other three', async () => {
    for (const i of [0, 2, 3]) if ((await playing(pages[i]!, '.tile.screen video')) !== 1) return false
    return true
  })
  await shot(pages[0]!, 'call-laptop-four-sharing')
  await shot(pages[3]!, 'call-phone-four-sharing')

  await pages[3]!.click('#leave')
  await eventually('four: one leaving leaves three', async () => (await pages[0]!.locator('.tile.other').count()) === 2, 5000)
  await fifth.click('#stop-again')
  await fifth.waitForSelector('#lobby:not([hidden])')
  await join(fifth)
  await eventually('four: and then there is room', () => arriving(fifth, 3, 'audio'), 40_000)
  for (const page of [...pages, fifth]) await page.context().close()
}

/**
 * A permission the person answers late: the browser is asked at once, and the page hears of it only when told to.
 * `__given` holds every track the browser handed out, so that one left running is seen.
 */
const LATE = `
  window.__given = []
  const waiting = []
  window.__allow = () => waiting.splice(0).forEach(go => go())
  for (const name of ['getUserMedia', 'getDisplayMedia']) {
    const real = navigator.mediaDevices[name].bind(navigator.mediaDevices)
    navigator.mediaDevices[name] = async constraints => {
      const stream = await real(constraints)
      window.__given.push(...stream.getTracks())
      if (window.__hold) await new Promise(go => waiting.push(go))
      return stream
    }
  }
`

/** Of the tracks handed out, those of one kind that still run. */
const running = (page: Page, kind: 'audio' | 'video') =>
  page.evaluate(kind => (window as any).__given.filter((t: any) => t.kind === kind && t.readyState === 'live').length, kind)

async function late(browser: Browser, relay: Relay, creator: Creator) {
  for (const [what, button] of [['camera', '#cam'], ['screen', '#share']] as const) {
    const room = await newCall(relay, creator)
    const page = await tab(browser, room.link('ana'), LAPTOP, LATE)
    await eventually(`late ${what}: the lobby is ready`, async () => (await running(page, 'audio')) === 1)
    await join(page)
    await page.evaluate(() => ((window as any).__hold = true))
    await page.click(button)
    await eventually(`late ${what}: asked for, not yet given`, async () => (await running(page, 'video')) === 1)
    await page.click('#leave')
    await page.evaluate(() => (window as any).__allow())
    await eventually(`late ${what}: allowed after leaving, it is switched off`, async () => (await running(page, 'video')) === 0, 3000)
    await page.context().close()
  }
  const room = await newCall(relay, creator)
  const page = await tab(browser, room.link('ana'), LAPTOP, `${LATE}; window.__hold = true`)
  await eventually('late microphone: asked for, not yet given', async () => (await running(page, 'audio')) === 1)
  await join(page)
  await page.click('#leave')
  await page.evaluate(() => (window as any).__allow())
  await eventually('late microphone: allowed after leaving, it is switched off', async () => (await running(page, 'audio')) === 0, 3000)
  await page.context().close()
}

async function losses(browser: Browser, relay: Relay, creator: Creator) {
  // No direct way between two: forced by letting one use only a relay server, of which there is none.
  const blocked = await newCall(relay, creator)
  const a = await tab(browser, blocked.link('ana'))
  const b = await tab(browser, blocked.link('bob'), PHONE, 'window.__relayOnly = true')
  await join(a)
  await join(b)
  await eventually('no direct path: a is told who', async () => (await text(a, '#banners')).includes('Could not reach bob directly'), 45_000)
  await eventually('no direct path: b is told who', async () => (await text(b, '#banners')).includes('Could not reach ana directly'), 45_000)
  await eventually('no direct path: the tile says so', async () => (await text(a, '.tile.other .status')) === 'Not connected')
  await shot(a, 'unreachable-laptop')
  await shot(b, 'unreachable-phone')
  await a.context().close()
  await b.context().close()

  // Two who were connected and no longer are, as when a laptop sleeps: their networks are not to blame. The browser's
  // verdict is put in by hand, as it takes half a minute and a machine asleep to get it for real.
  const slept = await newCall(relay, creator)
  const stays = await tab(browser, slept.link('ana'))
  const sleeps = await tab(browser, slept.link('bob'), PHONE)
  await join(stays)
  await join(sleeps)
  await eventually('dropped: the two were connected', () => arriving(stays, 1, 'audio'))
  await stays.evaluate(() => {
    const pc = (window as any).__pcs.at(-1)
    Object.defineProperty(pc, 'connectionState', { get: () => 'failed' })
    pc.onconnectionstatechange()
  })
  await eventually('dropped: says the connection was lost', async () => (await text(stays, '#banners')).includes('The connection to bob was lost'))
  check('dropped: does not blame the networks', !(await text(stays, '#banners')).includes('do not allow'))
  await shot(stays, 'dropped-laptop')
  await stays.setViewportSize(PHONE)
  await shot(stays, 'dropped-phone')
  await stays.context().close()
  await sleeps.context().close()

  // A browser that refuses the microphone, and one with none.
  for (const [name, error, says] of [
    ['denied', 'NotAllowedError', 'was not allowed to use your microphone'],
    ['none', 'NotFoundError', 'No microphone was found'],
  ] as const) {
    const room = await newCall(relay, creator)
    const page = await tab(
      browser,
      room.link(name),
      PHONE,
      `navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', '${error}') }`,
    )
    await eventually(`microphone ${name}: the lobby says so`, async () => (await text(page, '#media-problem')).includes(says))
    await shot(page, `microphone-${name}-phone`)
    const other = await tab(browser, room.link('other'))
    await join(page)
    await join(other)
    await eventually(`microphone ${name}: still joins and hears`, () => arriving(page, 1, 'audio'))
    await eventually(`microphone ${name}: shows as muted`, async () => (await text(other, '.tile.other figcaption')) === `${name} · muted`)
    check(`microphone ${name}: the button says mic off`, (await text(page, '#mute')) === 'Mic off')
    await page.context().close()
    await other.context().close()
  }

  // A link that is not one, and one with the wrong secret.
  const none = await tab(browser, `${relay.url}/call`)
  await eventually('no link: says how to get one', async () => (await text(none, '#stop-title')) === 'This page opens from a call link')
  const room = await newCall(relay, creator)
  const wrong = await tab(browser, room.link('x').replace(room.secret, 'A'.repeat(16)))
  await wrong.click('#join')
  await eventually('wrong secret: refused', async () => (await text(wrong, '#stop-title')) === 'This link does not work')
  const markup = await tab(browser, room.link('<img src=x>'))
  await join(markup)
  const viewer = await tab(browser, room.link('viewer'))
  await join(viewer)
  await eventually('a name is text, never markup', async () => (await text(viewer, '.tile.other figcaption')) === '<img src=x>')
  check('a name adds no element', (await viewer.locator('#tiles img').count()) === 0)

  // The channel closes: every call of it ends.
  await call(relay, 'DELETE', path(creator.channelId, 'all'), creator.token)
  await eventually('closed channel: the call ends for those on it', async () => (await text(viewer, '#stop-title')) === 'This call has ended')
  await shot(viewer, 'ended-laptop')
  for (const page of [none, wrong, markup, viewer]) await page.context().close()
}

await main()
