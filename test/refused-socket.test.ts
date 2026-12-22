// A socket the relay refuses belongs to a stranger, who may never answer the close. It must be one the Durable
// Object can sleep through (`ctx.acceptWebSocket`), since `server.accept()` keeps the object in memory, billed, for
// as long as the stranger likes. And it must never pass for a member's.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import './cloudflare-stub'

const { Channel } = await import('../relay/channel')

class FakeSocket {
  /** `server.accept()`: what keeps a Durable Object awake. */
  heldAwake = false
  tags: string[] | null = null
  readyState = 1
  closedWith: number | null = null
  sent: string[] = []
  private attachment: unknown = null
  accept() {
    this.heldAwake = true
  }
  close(code: number) {
    this.closedWith ??= code
  }
  send(frame: string) {
    this.sent.push(frame)
  }
  serializeAttachment(value: unknown) {
    this.attachment = value
  }
  deserializeAttachment() {
    return this.attachment
  }
}

let made: FakeSocket[] = []
Object.assign(globalThis, {
  WebSocketRequestResponsePair: class {},
  WebSocketPair: class {
    0 = new FakeSocket()
    1 = new FakeSocket()
    constructor() {
      made.push(this[1])
    }
  },
})

function fakeContext() {
  const db = new Database(':memory:')
  const accepted: FakeSocket[] = []
  return {
    db,
    accepted,
    setWebSocketAutoResponse() {},
    getWebSocketAutoResponseTimestamp: () => null,
    acceptWebSocket(socket: FakeSocket, tags: string[] = []) {
      socket.tags = tags
      accepted.push(socket)
    },
    getWebSockets: (tag?: string) => accepted.filter(s => tag === undefined || s.tags!.includes(tag)),
    storage: {
      sql: {
        exec(query: string, ...values: (string | number)[]) {
          if (!values.length && query.includes(';')) {
            db.exec(query)
            return { toArray: () => [] }
          }
          const rows = db.query(query).all(...values)
          return { toArray: () => rows }
        },
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      deleteAll: async () => {},
    },
  }
}

let ctx: ReturnType<typeof fakeContext>
let channel: InstanceType<typeof Channel>

beforeEach(() => {
  made = []
  ctx = fakeContext()
  channel = new Channel(ctx as never, {} as never)
})

const at = (rest: string, token: string, init: RequestInit = {}) =>
  new Request(`https://relay.example/v1/channels/${'A'.repeat(22)}/${rest}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, upgrade: 'websocket' },
  })

/** Opens a socket and gives back the relay's end of it. */
async function knock(token: string): Promise<FakeSocket> {
  const response = await channel.fetch(at('socket', token))
  expect(response.status).toBe(101)
  return made.at(-1)!
}

const stored = () => (ctx.db.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n

const join = async (secret: string) =>
  (await (await channel.fetch(at('join', '', { method: 'POST', body: JSON.stringify({ secret, card: 'card' }) }))).json()) as {
    memberId: string
    token: string
  }

describe('a channel made before codes', () => {
  test('counts as closed: nobody joins it, and a member of it is told so', async () => {
    ctx.db.exec('CREATE TABLE members (id TEXT, token_hash TEXT); CREATE TABLE messages (seq INTEGER, at INTEGER)')
    const joined = await channel.fetch(at('join', '', { method: 'POST', body: '{}' }))
    expect(await joined.json()).toEqual({ error: 'no_channel' })
    expect((await knock('its-old-token')).closedWith).toBe(4003)
  })
})

describe('a refused socket', () => {
  for (const [name, set, code] of [
    ['a bad token', true, 4001],
    ['a channel that does not exist', false, 4003],
  ] as const) {
    test(`${name}: accepted so the object can sleep, then closed`, async () => {
      if (set) await channel.create('card')
      const socket = await knock('nobody')
      expect(socket.heldAwake).toBe(false)
      expect(ctx.accepted).toContain(socket)
      expect(socket.closedWith).toBe(code)
    })
  }

  test('that goes on talking, closing or failing changes nothing', async () => {
    await channel.create('card')
    const socket = await knock('nobody')
    await channel.webSocketMessage(socket as never, JSON.stringify({ type: 'send', id: 'message-01', body: 'body' }))
    await channel.webSocketMessage(socket as never, JSON.stringify({ type: 'ack', seqs: [1] }))
    await channel.webSocketClose(socket as never)
    await channel.webSocketError(socket as never)
    expect(stored()).toBe(0)
    expect(socket.sent).toEqual([])
  })

  test('of a member just removed is not told who is left', async () => {
    const creator = await channel.create('card')
    const bob = await join(creator.secret)
    const socket = await knock(bob.token)
    const before = socket.sent.length
    // This fake still takes a frame after `close`, as a socket on its way out may.
    await channel.fetch(at(`members/${bob.memberId}`, creator.token, { method: 'DELETE' }))
    expect(socket.closedWith).toBe(4001)
    expect(socket.sent).toHaveLength(before)
  })

  test('is never sent to, or counted, as a member', async () => {
    const creator = await channel.create('card')
    const bob = await join(creator.secret)
    const strangers = [await knock('nobody'), await knock(''), await knock('wrong')]
    const live = await knock(bob.token)

    const sent = await channel.fetch(at('messages', creator.token, { method: 'POST', body: JSON.stringify({ id: 'message-01', body: 'body' }) }))
    expect(await sent.json()).toEqual({ id: 'message-01', recipients: 1 })
    expect(live.sent.filter(frame => JSON.parse(frame).type === 'message')).toHaveLength(1)
    // Someone else joining is told to members, and to nobody who was refused.
    await join(creator.secret)
    expect(live.sent.filter(frame => JSON.parse(frame).change === 'joined')).toHaveLength(1)
    for (const stranger of strangers) expect(stranger.sent).toEqual([])
    const listed = (await (await channel.fetch(at('members', creator.token))).json()) as { members: unknown[] }
    expect(listed.members).toHaveLength(3)
  })
})
