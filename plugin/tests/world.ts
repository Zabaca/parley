// What stands in for Claude Code and the relay under `claude plugin test`: files in memory, a relay that keeps
// messages until they are acknowledged, and a record of what reached the screen and Claude.
import { mock } from 'claude-code/testing'
import { callAad, CARD_AAD, DEFAULT_RELAY, encodeCode, keyFrom, messageAad, newSeed, randomId, seal, toB64url, unseal } from '../hooks/core'
import { PANEL } from '../hooks/state'

/** A channel id as the relay makes them: 16 bytes, spelt the one way. */
export const CHANNEL = 'chanchanchanchanchan0w'
export const ME = 'meme00000001'
export const ALICE = 'alic00000002'
export const BOB = 'bob000000003'
export const KEY = randomId(32)
export const SEED = newSeed()
export const SECRET = 'first-secret-000'
export const NEXT_SECRET = 'second-secret-00'
export const CODE = encodeCode({ relay: DEFAULT_RELAY, channelId: CHANNEL, secret: SECRET, seed: SEED })
export const INTERRUPTED = 'the session was stopped and nobody has sent input since'
export const CHANNEL_PATH = `/data/channels/${CHANNEL}.json`
/** The room the relay gives a call made here. */
export const ROOM = 'roomroomroomroomroom0w'

type Message = { seq: number; id: string; from: string; at: number; body: string }
type Request = { method: string; path: string; token: string; body: any }

export type Options = {
  /** The helper starts and speaks; without it `bun` is missing. */
  bun?: boolean
  /** Things were said before the mod started, as when it is reloaded. */
  talked?: boolean
  /** A rule denies the model the send tool. */
  denied?: boolean
  /** No channel yet. */
  empty?: boolean
  /** Changes to the channel's file as it starts. */
  channel?: Record<string, unknown>
  files?: Record<string, unknown>
  /** What Claude Code answers each of the mod's prompts with, in order; then it takes them. */
  refuse?: string[]
  /** Answers a request in the relay's place; nothing means the usual answer. */
  answer?: (request: Request) => { status?: number; data: unknown } | undefined
  /** The name alice joined under. */
  aliceName?: string
  /** Who the relay says made the channel, and what they call it. */
  creator?: string
  channelName?: string
  /** Claude Code places no card: there is no conversation to put it in, or too many stand already. */
  noPlace?: boolean
  /** There is no room for a pane. */
  noPane?: boolean
  /** The clipboard takes nothing. */
  noClipboard?: boolean
  /** What the person types is dropped, as a hook of theirs can. */
  dropTyped?: boolean
  /** The first thing the person types waits for this. */
  typedGate?: Promise<void>
  /** The first look at the member list waits for this. */
  membersGate?: Promise<void>
  /** The first of the mod's prompts waits for this, and is refused with what it resolves to, if anything. */
  submitGate?: Promise<string | undefined>
  /** The computer the session runs on; macOS where nothing is said. */
  platform?: 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'
  hosted?: boolean
  remoteWorkspace?: boolean
  /** Environment variables beside `PARLEY_HOME`. */
  env?: Record<string, string>
  /** The program that opens a browser fails, or goes on running. */
  opener?: 'fails' | 'stays'
}

export function world(on: any, options: Options = {}) {
  const files = new Map<string, { text: string; version: number }>()
  const put = (path: string, value: unknown) =>
    files.set(path, {
      text: typeof value === 'string' ? value : JSON.stringify(value),
      version: (files.get(path)?.version ?? 0) + 1,
    })
  if (!options.empty)
    put(CHANNEL_PATH, {
      v: 2,
      id: CHANNEL,
      name: 'ops',
      relay: DEFAULT_RELAY,
      memberId: ME,
      token: 'my-member-token',
      key: KEY,
      creator: true,
      folder: '/work',
      me: 'me',
      names: { [ME]: 'me' },
      code: CODE,
      seed: SEED,
      ...options.channel,
    })
  for (const [path, value] of Object.entries(options.files ?? {})) put(path, value)

  /** Who the relay lists in the channel, with the name each joined under. */
  const roster = new Map([
    [ME, 'me'],
    [ALICE, options.aliceName ?? 'alice'],
  ])
  const creator = options.creator ?? ME
  /** What Claude was given beside each thing the person typed. */
  const contexts: string[] = []

  const clock = mock.clock(on)
  const logs: string[] = []
  const toasts: string[] = []
  const prompts: string[] = []
  const requests: Request[] = []
  const toHelper: any[] = []
  const fromHelper: string[] = []
  let helperWaiting: ((line: string) => void) | null = null
  const waiting: Message[] = []
  const acked: number[] = []
  const copied: string[] = []
  const panes: any[] = []
  let seq = 0
  const refusals = [...(options.refuse ?? [])]
  let cardKey = KEY

  on('env.get', (_$: any, e: any) => ({ value: e.name === 'PARLEY_HOME' ? '/data' : options.env?.[e.name] }))
  on('session.info', () => ({
    value: { platform: options.platform ?? 'macos', isHosted: !!options.hosted, isWorkspaceRemote: !!options.remoteWorkspace },
  }))
  /** The programs run: nothing but the one that opens a browser. */
  const ran: { argv: string[]; cwd?: string }[] = []
  on('process.run', (_$: any, e: any) => {
    ran.push({ argv: [...e.argv], cwd: e.cwd })
    if (options.opener === 'stays') return new Promise(() => {})
    const exitCode = options.opener === 'fails' ? 1 : 0
    return { value: { exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  /** The calls the relay lists; nothing until one is made, as for a channel that never had one. */
  let calls: unknown[] | undefined
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data', CLAUDE_PID: '4242' } }))
  on('session.root', () => ({ value: '/work' }))
  on('session.messages', () => ({ value: options.talked ? [{ role: 'user', text: 'earlier', toolUses: [] }] : [] }))
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.complete', () => ({ text: '' }))
  on('session.end', (_$: any, e: any) => ({ sessionId: e.sessionId }))
  on('command.register', () => ({ value: undefined }))
  /** The tools the mod registered, as the model is offered them; `denied` takes them out, as a deny rule does. */
  const tools: { name: string; description: string; mcp: boolean }[] = []
  on('tool.register', (_$: any, e: any) => {
    tools.push({ name: `mcp__parley__${e.name}`, description: e.description, mcp: false })
    return { value: { tool: `mcp__parley__${e.name}` } }
  })
  // As the engine lists them: a long description is cut short.
  on('tool.list', () => ({ value: options.denied ? [] : tools.map(t => ({ ...t, description: t.description.slice(0, 300) })) }))
  on('ui.log', (_$: any, e: any) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_$: any, e: any) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  const statuses: (string | undefined)[] = []
  on('ui.status', (_$: any, e: any) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  /** The panes that are up, as `$.ui.panes()` lists them. */
  const up = new Set<string>()
  on('ui.open', (_$: any, e: any) => {
    if (options.noPane) return { value: { isPlaced: false, reason: 'the window is too narrow' } }
    panes.push(e)
    up.add(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_$: any, e: any) => {
    up.delete(e.id)
    return { value: undefined }
  })
  /** The elements the plugin gave the keyboard to. */
  const focused: string[] = []
  on('ui.focus', { plugin: '*' }, (_$: any, e: any) => {
    focused.push(e.key ?? e.element)
    return { value: {} }
  })
  on('ui.panes', () => ({
    value: [...up].map(id => ({ id, title: 'Parley', isShown: true, isFocused: false, isPlaced: true })),
  }))
  const placed: { id: string; requestId: string }[] = []
  on('ui.place', (_$: any, e: any) => {
    if (options.noPlace) return { value: { isPlaced: false, reason: 'no conversation' } }
    const row = { id: e.id as string, requestId: `row-${placed.length}` }
    placed.push(row)
    return { value: { isPlaced: true, requestId: row.requestId } }
  })
  const notified: { text: string; title?: string }[] = []
  on('ui.notify', (_$: any, e: any) => {
    notified.push({ text: e.text, title: e.title })
    return { value: { isSent: true, channel: 'kitty' } }
  })
  const cardsDrawn = new Map<string, any>()
  on('ui.copy', (_$: any, e: any) => {
    if (options.noClipboard) return { value: { isCopied: false } }
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  let submitGate = options.submitGate
  let typedGate = options.typedGate
  on('prompt.submit', async (_$: any, e: any) => {
    contexts.push(...(e.context ?? []))
    if (e.origin?.kind !== 'plugin') {
      if (typedGate) {
        const wait = typedGate
        typedGate = undefined
        await wait
      }
      return options.dropTyped ? { drop: 'a hook of yours said no' } : { text: e.text }
    }
    let refusal = refusals.shift()
    if (submitGate) {
      const wait = submitGate
      submitGate = undefined
      refusal = await wait
    }
    if (refusal) return { drop: refusal }
    prompts.push(e.text)
    return { text: e.text }
  })

  /** Holds the next look at the channel's file, which then reads it as it was when asked. */
  let stall: Promise<void> | undefined
  /** The channel's file cannot be written; or what happens while it is, before it can be read. */
  const disk: { readOnly: boolean; meanwhile?: () => Promise<unknown> } = { readOnly: false }
  on('fs.read', async (_$: any, e: any) => {
    const file = files.get(e.path)
    if (stall && e.path === CHANNEL_PATH) {
      const wait = stall
      stall = undefined
      await wait
    }
    return file ? { value: file.text } : { deny: 'ENOENT' }
  })
  on('fs.write', async (_$: any, e: any) => {
    if (disk.readOnly && e.path === CHANNEL_PATH) return { deny: 'EROFS' }
    if (disk.meanwhile && e.path === CHANNEL_PATH) {
      const { meanwhile } = disk
      disk.meanwhile = undefined
      await meanwhile()
    }
    const version = files.get(e.path)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    put(e.path, e.text)
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version + 1 } }
  })
  on('fs.stat', (_$: any, e: any) => {
    const file = files.get(e.path)
    return file ? { value: { version: file.version, isFile: true, isDirectory: false, size: file.text.length } } : { deny: 'ENOENT' }
  })
  on('fs.exists', (_$: any, e: any) => ({ value: files.has(e.path) }))
  on('fs.list', (_$: any, e: any) => ({
    value: [...files.keys()]
      .filter(path => path.startsWith(e.path + '/') && !path.slice(e.path.length + 1).includes('/'))
      .map(path => ({ name: path.slice(e.path.length + 1), isFile: true, isDirectory: false })),
  }))
  on('fs.rename', (_$: any, e: any) => {
    const file = files.get(e.from)
    if (!file) return { deny: 'ENOENT' }
    files.delete(e.from)
    files.set(e.to, file)
    return { value: undefined }
  })
  on('fs.remove', (_$: any, e: any) => {
    files.delete(e.path)
    return { value: undefined }
  })

  const opened: { argv: string[]; cwd?: string }[] = []
  let closed = 0
  on('process.open', (_$: any, e: any) => {
    opened.push({ argv: [...e.argv], cwd: e.cwd })
    return options.bun ? { value: { pid: 1 } } : { deny: 'spawn bun ENOENT' }
  })
  on('process.close', () => {
    closed++
    return { value: undefined }
  })
  on('process.send', (_$: any, e: any) => {
    toHelper.push(JSON.parse(e.text))
    return { value: undefined }
  })
  on('process.read', async () => {
    const line = fromHelper.shift() ?? (await new Promise<string>(resolve => (helperWaiting = resolve)))
    return { value: { stream: 'stdout', text: line } }
  })

  let gated = options.membersGate
  on('http.fetch', async (_$: any, e: any) => {
    const url = new URL(e.url)
    const request: Request = {
      method: e.init?.method ?? 'GET',
      path: url.pathname.replace('/v1/channels', ''),
      token: String(e.init?.headers?.authorization ?? '').replace('Bearer ', ''),
      body: e.init?.body ? JSON.parse(e.init.body) : undefined,
    }
    requests.push(request)
    const [, , rest = '', which] = request.path.split('/')
    if (rest === 'members' && gated) {
      const wait = gated
      gated = undefined
      await wait
    }
    const instead = options.answer?.(request)
    if (instead) {
      const status = instead.status ?? 200
      return { value: { status, ok: status < 300, headers: {}, text: JSON.stringify(instead.data) } }
    }
    let data: unknown = { ok: true }
    if (rest === 'messages' && request.method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      data = { messages: waiting.filter(m => m.seq > after), more: false, members: [...roster.keys()], calls }
    } else if (rest === 'calls') {
      calls = [...(calls ?? []), { room: ROOM, from: ME, at: 0, body: request.body.body }]
      data = { room: ROOM }
    } else if (rest === 'messages') data = { id: request.body.id, recipients: 1 }
    else if (rest === 'acks') {
      acked.push(...request.body.seqs)
      for (const seq of request.body.seqs) {
        const at = waiting.findIndex(m => m.seq === seq)
        if (at >= 0) waiting.splice(at, 1)
      }
    } else if (rest === 'members' && request.method === 'DELETE') {
      roster.delete(which!)
      data = which === ME ? { ok: true } : { ok: true, secret: NEXT_SECRET }
    } else if (rest === 'members')
      data = {
        me: ME,
        members: [...roster].map(([id, name]) => ({
          id,
          card: seal(cardKey, CARD_AAD, id === creator ? { name, channel: options.channelName ?? 'ops' } : { name }),
          creator: id === creator,
        })),
      }
    else if (rest === 'code') data = { secret: NEXT_SECRET }
    else if (rest === 'join') data = { memberId: ME, token: 'joined-token' }
    else if (request.path === '') data = { channelId: CHANNEL, memberId: ME, token: 'created-token', secret: SECRET }
    const text = JSON.stringify(data)
    return { value: { status: 200, ok: true, headers: {}, text } }
  })

  /** A message from alice as the relay would hand it over. */
  const sealed = (
    text: string,
    id = toB64url(crypto.getRandomValues(new Uint8Array(12))),
    extra: Record<string, unknown> = {},
  ): Message => ({
    seq: ++seq,
    id,
    from: ALICE,
    at: 0,
    body: seal(KEY, messageAad(CHANNEL, ALICE, id), { text, ...extra }),
  })

  return {
    clock,
    files,
    ran,
    /** A call as another member's session announces it; the secret and key are what a link to it holds. */
    call(from = ALICE, over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) {
      const secret = randomId(12)
      const key = randomId(32)
      const room = randomId(16)
      const body = seal(KEY, callAad(CHANNEL, from), { secret, key, ...payload })
      return { room, from, at: 0, body, secret, key, ...over }
    },
    /** What the relay lists from now on. */
    setCalls(list: unknown[]) {
      calls = list
    },
    logs,
    statuses,
    toasts,
    tools,
    prompts,
    requests,
    toHelper,
    acked,
    sealed,
    opened,
    roster,
    contexts,
    copied,
    panes,
    up,
    focused,
    placed,
    notified,
    disk,
    /** Holds the next look at the member list until the function this returns is called. */
    gateMembers() {
      let go = () => {}
      gated = new Promise<void>(resolve => (go = resolve))
      return go
    },
    /** Holds the next look at the channel's file until the function this returns is called. */
    stallRead() {
      let go = () => {}
      stall = new Promise<void>(resolve => (go = resolve))
      return go
    },
    /** What another session does to the channel's file, or a file that cannot be read when `text` is given. */
    elsewhere(change: Record<string, unknown> | string) {
      const file = files.get(CHANNEL_PATH)!
      const text = typeof change === 'string' ? change : JSON.stringify({ ...JSON.parse(file.text), ...change })
      files.set(CHANNEL_PATH, { text, version: file.version + 1 })
    },
    /** What the cards in the transcript read, oldest first. */
    async cards($: any): Promise<string[]> {
      const out: string[] = []
      for (const row of placed) {
        let ui = cardsDrawn.get(row.requestId)
        if (!ui) {
          ui = await $.ui.mount({
            plugin: 'parley',
            surface: 'terminal',
            component: 'Placed',
            requestId: row.requestId,
            props: { id: row.id, plugin: 'parley', onScreen: null },
          })
          cardsDrawn.set(row.requestId, ui)
        }
        out.push(await drawn(ui))
      }
      return out
    },
    /** Members' cards are sealed under this channel key from now on. */
    async useSeed(seed: string) {
      cardKey = await keyFrom(seed)
    },
    file: () => JSON.parse(files.get(CHANNEL_PATH)!.text),
    /** The messages this session handed the relay, opened. */
    posted: () =>
      requests
        .filter(r => r.method === 'POST' && r.path.endsWith('/messages'))
        .map(r => ({ id: r.body.id as string, text: (unseal(KEY, messageAad(CHANNEL, ME, r.body.id), r.body.body) as any).text as string })),
    /** The same, as their bodies were sealed. */
    bodies: () =>
      requests
        .filter(r => r.method === 'POST' && r.path.endsWith('/messages'))
        .map(r => unseal(KEY, messageAad(CHANNEL, ME, r.body.id), r.body.body)),
    closed: () => closed,
    /** Puts a message in the relay, for the next check. */
    deliver(message: Message) {
      waiting.push(message)
      return message
    },
    /** A line from the helper. */
    async helper(event: object) {
      const line = JSON.stringify(event) + '\n'
      if (helperWaiting) {
        const resolve = helperWaiting
        helperWaiting = null
        resolve(line)
      } else fromHelper.push(line)
      await settle(clock)
    },
    /** Every message the mod handed to the screen, joined. */
    screen: () => logs.join('\n'),
  }
}

/** Lets timers that are due, and what they start, finish. */
export async function settle(clock: { settle: () => Promise<void>; advance: (ms: number) => Promise<void> }) {
  for (let i = 0; i < 5; i++) await clock.advance(1)
}

export async function open($: any, w: { clock: any }) {
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  await settle(w.clock)
}

/** The person types a command. */
export async function parley($: any, w: { clock: any }, args: string): Promise<string> {
  const answer = await $.command.run({ command: 'parley', args, origin: { kind: 'composer' } })
  await settle(w.clock)
  return answer.text
}

/** The person types a prompt. */
export async function type($: any, w: { clock: any }, text = 'carry on') {
  await $.prompt.submit({ text, origin: { kind: 'composer' } })
  await settle(w.clock)
}

/** The next check of the relay. */
export async function check(w: { clock: any }) {
  await w.clock.advance(5000)
  await settle(w.clock)
}

export const BAND = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 24,
  bodyColumns: 60,
  scroll: { offset: 0, bodyRows: 23 },
  view: {},
  isFocused: false,
}

export const band = ($: any, props: Partial<typeof BAND> = {}, requestId = 'band') =>
  $.ui.mount({
    plugin: 'parley',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId,
    props: { ...BAND, ...props },
  })

/**
 * The kit has no way to raise a person's close. This plugin, loaded beside the one under test, closes the panel when a
 * turn ends under its id, so the close reaches the hooks as any caller's that is not the plugin's own.
 */
export const closer = {
  name: 'closer',
  register: (on: any) => {
    on('turn.complete', async ($: any, e: any, next: any) => {
      if (e.turnId === 'close-the-panel') await $.ui.close({ id: 'parley-panel' })
      return next(e)
    })
  },
}

/** The panel closed by something other than this plugin, as the person's Esc closes it. Needs `closer` loaded. */
export async function closePanel($: any, w: { clock: any }) {
  await $.turn.complete({ turnId: 'close-the-panel', reason: 'answer', answer: '', durationMs: 0, isAborted: false })
  await settle(w.clock)
}

export const panel = ($: any, isFocused = false, placement = 'dock') =>
  $.ui.mount({
    plugin: 'parley',
    surface: 'terminal',
    component: 'Pane',
    requestId: PANEL,
    props: { title: 'Parley', isFocused, bodyColumns: 60, placement, scroll: { offset: 0, bodyRows: 40 }, view: {} },
  })

/** The panel, turned to its settings. */
export async function settingsPanel($: any, w: { clock: any }, isFocused = false, placement = 'dock') {
  const ui = await panel($, isFocused, placement)
  if ((await ui.findAll({ type: 'Button' })).some((b: any) => b.props.label === 'Settings')) await press(w, ui, 'to:settings')
  return ui
}

/** Every string drawn, top to bottom, with a button as `[label]` and a box as `<what it holds>`. */
export function shown(node: any): string {
  if (typeof node === 'string') return node
  if (!node) return ''
  if (node.type === 'Button') return `[${node.props.label}]`
  if (node.type === 'Input') return `<${node.props.value || node.props.placeholder}>`
  const parts = (node.children ?? []).map(shown).filter(Boolean)
  if (node.props?.flexDirection === 'column-reverse') parts.reverse()
  return parts.join('\n')
}
export const drawn = async (ui: any) => shown(await ui.drawn())

/** Remove, and the confirmation it asks for. */
export async function removeInPanel(w: { clock: any }, ui: any, member: string) {
  await press(w, ui, `remove:${CHANNEL}:${member}`)
  await press(w, ui, `confirm:${CHANNEL}:${member}`)
}

export async function press(w: { clock: any }, ui: any, key: string) {
  // A second click right after another is not taken.
  await w.clock.advance(1000)
  await ui.press({ key })
  await settle(w.clock)
}
