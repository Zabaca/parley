// A call's room on the relay: who may make one, who gets in, what is handed across, and when it ends. The call page
// itself is run in a browser by test/browser/call.ts.
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import './cloudflare-stub'
import { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { addPerson, call, CREATE_KEY, createChannel, path, socket, startRelay, until, type Person, type Relay } from './relay-server'

const { default: worker } = await import('../relay/index')
const { newChannelId, newRoomId } = await import('../relay/util')
const { Call } = await import('../relay/call')
const { Channel } = await import('../relay/channel')

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const word = (bytes: number) => randomBytes(bytes).toString('base64url')

type Room = { room: string; secret: string }

async function start(relay: Relay, who: Person, body = 'sealed-for-members'): Promise<Room> {
  const secret = word(12)
  const made = await call(relay, 'POST', path(who.channelId, 'calls'), who.token, { hash: hash(secret), body })
  if (made.status !== 200) throw new Error(`no room: ${made.status} ${JSON.stringify(made.data)}`)
  return { room: made.data.room, secret }
}

const offered = async (relay: Relay, who: Person): Promise<any[] | undefined> =>
  (await call(relay, 'GET', path(who.channelId, 'messages?after=0'), who.token)).data.calls

/** A browser's end of a room. */
function knock(relay: Relay, room: string) {
  const frames: any[] = []
  let code: number | null = null
  const ws = new WebSocket(`${relay.url.replace('http', 'ws')}/v1/calls/${room}/socket`)
  ws.onmessage = event => {
    const data = String(event.data)
    frames.push(data === 'pong' ? { type: 'pong' } : JSON.parse(data))
  }
  ws.onclose = event => {
    code = event.code
  }
  const opened = new Promise<void>(resolve => {
    ws.onopen = () => resolve()
  })
  return {
    ws,
    frames,
    opened,
    send: (frame: unknown) => ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
    next: (match: (frame: any) => boolean) => until(() => frames.find(match)),
    closed: (ms?: number) => until(() => code, ms),
    code: () => code,
  }
}

type Tab = ReturnType<typeof knock> & { peer: string; resume: string }

/** Joins a room as a page does, and waits for the relay's answer: seated, or closed with a code. */
async function sit(relay: Relay, room: Room, as: { peer?: string; resume?: string; secret?: string } = {}): Promise<Tab> {
  const peer = as.peer ?? word(9)
  const resume = as.resume ?? word(16)
  const tab = knock(relay, room.room)
  await tab.opened
  tab.send({ type: 'join', secret: as.secret ?? room.secret, peer, resume })
  await until(() => tab.frames.some(f => f.type === 'joined') || tab.code())
  return Object.assign(tab, { peer, resume })
}

describe('a call’s room', () => {
  let relay: Relay
  beforeAll(async () => {
    relay = await startRelay({ PARLEY_CREATE_KEY: CREATE_KEY, LIMIT_PER_MINUTE: '100', LIMIT_SIGNALS_PER_MINUTE: '8' })
  }, 30_000)
  afterAll(() => relay.stop())

  test('only a member of the channel can make one', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const other = await createChannel(relay)
    const ask = (token?: string) =>
      call(relay, 'POST', path(creator.channelId, 'calls'), token, { hash: hash('x'), body: 'sealed' })
    expect((await ask()).status).toBe(401)
    expect((await ask('made-up-token')).data).toEqual({ error: 'not_a_member' })
    expect((await ask(other.token)).data).toEqual({ error: 'not_a_member' })
    expect((await call(relay, 'POST', '/v1/channels', CREATE_KEY, { v: 2, card: 'c' })).status).toBe(200)
    expect((await ask(CREATE_KEY)).status).toBe(401)
    expect((await ask(bob.token)).data.room).toMatch(/^[A-Za-z0-9_-]{22}$/)
    await call(relay, 'DELETE', path(creator.channelId, `members/${bob.memberId}`), creator.token)
    expect((await ask(bob.token)).data).toEqual({ error: 'not_a_member' })
  })

  test('takes a hash and something sealed, and nothing else', async () => {
    const creator = await createChannel(relay)
    for (const body of [
      {},
      { hash: 'a-secret-as-it-is', body: 'sealed' },
      { hash: hash('x') },
      { hash: hash('x'), body: 'has a space' },
      { hash: hash('x'), body: 'a'.repeat(1025) },
    ])
      expect((await call(relay, 'POST', path(creator.channelId, 'calls'), creator.token, body)).status).toBe(400)
    expect(await offered(relay, creator)).toBeUndefined()
  })

  test('is offered to members, connected or checking, beside their messages and never as one', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const watching = socket(relay, bob)
    await watching.opened
    // A channel that never had a call says nothing of calls.
    expect(await offered(relay, bob)).toBeUndefined()
    expect(watching.frames.filter(f => f.type === 'calls')).toEqual([])

    const room = await start(relay, creator, 'sealed-for-bob')
    const told = await watching.next(f => f.type === 'calls')
    const one = { room: room.room, from: creator.memberId, at: expect.any(Number), body: 'sealed-for-bob' }
    expect(told.calls).toEqual([one])
    expect(await offered(relay, bob)).toEqual([one])
    // No message, which an older plugin would try to open: nothing waits, and nothing is to be acknowledged.
    expect((await call(relay, 'GET', path(bob.channelId, 'messages?after=0'), bob.token)).data.messages).toEqual([])
    expect(watching.frames.filter(f => f.type === 'message')).toEqual([])

    // One who connects later is told too.
    const late = socket(relay, creator)
    expect((await late.next(f => f.type === 'calls')).calls).toEqual([one])
    watching.ws.close()
    late.ws.close()
  })

  test('lets in who has the secret, and no one else', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const wrong = await sit(relay, room, { secret: word(12) })
    expect(await wrong.closed()).toBe(4003)
    const unsaid = knock(relay, room.room)
    await unsaid.opened
    unsaid.send({ type: 'signal', to: 'whoever00000', data: 'sealed' })
    expect(await unsaid.closed()).toBe(4000)

    const a = await sit(relay, room)
    expect(a.frames[0]).toEqual({ type: 'joined', peers: [], endsAt: expect.any(Number) })
    const b = await sit(relay, room)
    expect(b.frames[0].peers).toEqual([a.peer])
    await a.next(f => f.type === 'peer' && f.peer === b.peer)
    a.ws.close()
    b.ws.close()
  })

  test('holds four: the fifth is told it is full, until one leaves', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const four: Tab[] = []
    for (let i = 0; i < 4; i++) four.push(await sit(relay, room))
    const fifth = await sit(relay, room)
    expect(await fifth.closed()).toBe(4009)
    expect(four.every(t => t.code() === null)).toBe(true)

    four[0]!.send({ type: 'leave' })
    await four[1]!.next(f => f.type === 'left' && f.peer === four[0]!.peer && f.gone === true)
    const after = await sit(relay, room)
    expect(after.frames[0].peers.sort()).toEqual(four.slice(1).map(t => t.peer).sort())
    for (const tab of [...four, after]) tab.ws.close()
  })

  test('a page that reconnects takes its own place, also in a full room, and no other can', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const four: Tab[] = []
    for (let i = 0; i < 4; i++) four.push(await sit(relay, room))
    const first = four[0]!

    const impostor = await sit(relay, room, { peer: first.peer })
    expect(await impostor.closed()).toBe(4003)
    expect(first.code()).toBeNull()

    const again = await sit(relay, room, { peer: first.peer, resume: first.resume })
    expect(again.frames[0].peers).toHaveLength(3)
    expect(await first.closed()).toBe(4008)
    // The others are told that they are here, not that they went.
    await four[1]!.next(f => f.type === 'peer' && f.peer === first.peer)
    await Bun.sleep(300)
    expect(four[1]!.frames.filter(f => f.type === 'left')).toEqual([])
    for (const tab of [...four, again]) tab.ws.close()
  })

  test('however many have come and gone, the place of one who is on the call stays theirs', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const stays = await sit(relay, room)
    for (let i = 0; i < 40; i++) {
      const passer = await sit(relay, room)
      passer.send({ type: 'leave' })
      await passer.closed()
    }
    expect(await (await sit(relay, room, { peer: stays.peer })).closed()).toBe(4003)
    expect(stays.code()).toBeNull()
    stays.ws.close()
  }, 30_000)

  test('a socket that goes without a word is told as lost, not as left', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const a = await sit(relay, room)
    const b = await sit(relay, room)
    b.ws.close()
    expect(await a.next(f => f.type === 'left')).toEqual({ type: 'left', peer: b.peer, gone: false })
    a.ws.close()
  })

  test('hands a sealed signal to the one it is for, with the relay’s word for who sent it', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const a = await sit(relay, room)
    const b = await sit(relay, room)
    const c = await sit(relay, room)
    a.send({ type: 'signal', to: b.peer, from: c.peer, data: 'c2VhbGVk' })
    expect(await b.next(f => f.type === 'signal')).toEqual({ type: 'signal', from: a.peer, data: 'c2VhbGVk' })
    a.send({ type: 'signal', to: b.peer, data: 'not sealed' })
    a.send({ type: 'signal', to: b.peer, data: 'a'.repeat(32_001) })
    a.send('ping')
    await a.next(f => f.type === 'pong')
    await Bun.sleep(300)
    expect(b.frames.filter(f => f.type === 'signal')).toHaveLength(1)
    expect(c.frames.filter(f => f.type === 'signal')).toEqual([])
    for (const tab of [a, b, c]) tab.ws.close()
  })

  test('drops what one person signals beyond the limit for a minute', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const a = await sit(relay, room)
    const b = await sit(relay, room)
    for (let i = 0; i < 20; i++) a.send({ type: 'signal', to: b.peer, data: `signal${i}` })
    await a.next(f => f.type === 'error' && f.error === 'rate_limited')
    await Bun.sleep(300)
    expect(b.frames.filter(f => f.type === 'signal')).toHaveLength(8)
    expect(a.frames.filter(f => f.type === 'error')).toHaveLength(1)
    a.ws.close()
    b.ws.close()
  })

  test('a channel has only so many open at once', async () => {
    const creator = await createChannel(relay)
    for (let i = 0; i < 3; i++) await start(relay, creator)
    const fourth = await call(relay, 'POST', path(creator.channelId, 'calls'), creator.token, { hash: hash('x'), body: 's' })
    expect([fourth.status, fourth.data]).toEqual([409, { error: 'call_limit' }])
    expect(await offered(relay, creator)).toHaveLength(3)
  })

  test('removing a member ends every call, since they may hold the way in; one who leaves ends none', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const carol = await addPerson(relay, creator)
    const room = await start(relay, creator)
    const tab = await sit(relay, room)

    await call(relay, 'DELETE', path(creator.channelId, `members/${carol.memberId}`), carol.token)
    expect(await offered(relay, bob)).toHaveLength(1)
    expect(tab.code()).toBeNull()

    await call(relay, 'DELETE', path(creator.channelId, `members/${bob.memberId}`), creator.token)
    expect(await tab.closed()).toBe(4004)
    expect(await offered(relay, creator)).toEqual([])
    expect(await (await sit(relay, room)).closed()).toBe(4004)
  })

  test('closing the channel ends its calls', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const tab = await sit(relay, room)
    await call(relay, 'DELETE', path(creator.channelId, 'all'), creator.token)
    expect(await tab.closed()).toBe(4004)
    expect(await (await sit(relay, room)).closed()).toBe(4004)
  })

  test('keeps the secret as a hash only', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const tab = await sit(relay, room)
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap(name => {
        const file = join(dir, name)
        return statSync(file).isDirectory() ? files(file) : [file]
      })
    const stored = files(relay.storage)
      .map(file => readFileSync(file, 'latin1'))
      .join('')
    expect(stored).toContain(hash(room.secret))
    expect(stored).not.toContain(room.secret)
    expect(stored).not.toContain(tab.resume)
    tab.ws.close()
  })
})

describe('a call’s room over time', () => {
  let relay: Relay
  beforeAll(async () => {
    relay = await startRelay({
      PARLEY_CREATE_KEY: CREATE_KEY,
      LIMIT_PER_MINUTE: '100',
      LIMIT_CALL_IDLE_MS: '1500',
      LIMIT_CALL_MAX_MS: '6000',
    })
  }, 30_000)
  afterAll(() => relay.stop())

  test('ends when nobody has been on it for a while, and is offered no more', async () => {
    const creator = await createChannel(relay)
    const watching = socket(relay, creator)
    await watching.opened
    const unused = await start(relay, creator)
    await watching.next(f => f.type === 'calls' && f.calls.length === 1)
    await watching.next(f => f.type === 'calls' && f.calls.length === 0)
    expect(await (await sit(relay, unused)).closed()).toBe(4004)

    // One that was used: its time starts when the last one leaves, and someone coming back starts it over.
    const room = await start(relay, creator)
    const a = await sit(relay, room)
    await Bun.sleep(2000)
    expect(a.code()).toBeNull()
    a.send({ type: 'leave' })
    await Bun.sleep(700)
    const b = await sit(relay, room)
    await Bun.sleep(1200)
    expect(b.code()).toBeNull()
    b.ws.close()
    await until(() => watching.frames.filter(f => f.type === 'calls').at(-1)?.calls.length === 0 || null, 5000)
    expect(await (await sit(relay, room)).closed()).toBe(4004)
    watching.ws.close()
  }, 30_000)

  test('ends at its age limit, whoever is on it', async () => {
    const creator = await createChannel(relay)
    const room = await start(relay, creator)
    const a = await sit(relay, room)
    expect(a.code()).toBeNull()
    expect(await a.closed(10_000)).toBe(4004)
    expect(await offered(relay, creator)).toEqual([])
  }, 30_000)
})

/** One object's storage and surroundings, as far as a channel and a room use them, to run one against a fake other. */
function alone() {
  const db = new Database(':memory:')
  const values = new Map<string, unknown>()
  let alarm: number | null = null
  const tables = () => db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()
  const storage = {
    sql: {
      exec(query: string, ...args: any[]) {
        const rows = !args.length && query.includes(';') ? (db.run(query), []) : db.query(query).all(...args)
        return { toArray: () => rows }
      },
    },
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => void values.set(key, value),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => void (alarm = at),
    deleteAlarm: async () => void (alarm = null),
    deleteAll: async () => {
      values.clear()
      for (const { name } of tables()) db.run(`DROP TABLE ${name}`)
    },
  }
  Object.assign(globalThis, { WebSocketRequestResponsePair: class {} })
  return {
    ctx: { storage, id: { toString: () => 'channel-1' }, getWebSockets: () => [], setWebSocketAutoResponse() {} } as never,
    db,
    values,
    tables,
    alarmAt: () => alarm,
    /** The alarm goes off: as on Cloudflare, it reads as unset while its handler runs. */
    async ring(object: { alarm(): Promise<void> }) {
      alarm = null
      await object.alarm()
    },
  }
}

/** A channel whose calls' rooms can be made unreachable. */
async function cutOff(vars: Record<string, string> = {}) {
  const own = alone()
  const rooms = { down: false, ended: [] as string[] }
  const env = {
    ...vars,
    PARLEY_ID_KEY: 'id-key',
    CALL: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        open: async () => {},
        end: async () => {
          if (rooms.down) throw new Error('unreachable')
          rooms.ended.push(id)
        },
      }),
    },
  }
  const channel = new Channel(own.ctx, env as never)
  const creator = await channel.create('card')
  const ask = async (method: string, rest: string, token: string, body?: unknown) => {
    const response = await channel.fetch(
      new Request(`https://relay.example/v1/channels/x/${rest}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    return (await response.json()) as any
  }
  const join = () => ask('POST', 'join', '', { secret: creator.secret, card: 'card' })
  const call = async () => (await ask('POST', 'calls', creator.token, { hash: hash('x'), body: 'sealed' })).room as string
  /** The rooms still written down as ones to end. */
  const written = () => own.db.query<{ room: string }, []>('SELECT room FROM ending').all().map(row => row.room).sort()
  return { ...own, env, rooms, channel, creator, ask, join, call, written }
}

const HALF_DAY = 12 * 60 * 60 * 1000
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms))

describe('when a room or its channel cannot be reached', () => {
  afterEach(() => void setSystemTime())

  test('a room that cannot tell its channel it is over stays, and tells it later', async () => {
    const own = alone()
    const channel = { down: true, told: [] as string[] }
    const env = {
      LIMIT_CALL_IDLE_MS: '0',
      CHANNEL: {
        idFromString: (id: string) => id,
        get: () => ({
          callEnded: async (room: string) => {
            if (channel.down) throw new Error('unreachable')
            channel.told.push(room)
          },
        }),
      },
    }
    const room = new Call(own.ctx, env as never)
    await room.open('a-room', 'channel-1', hash('x'))
    await own.ring(room)
    expect([own.values.has('room'), own.alarmAt()! > Date.now()]).toEqual([true, true])
    channel.down = false
    await own.ring(room)
    expect(channel.told).toEqual(['a-room'])
    expect([own.values.size, own.alarmAt()]).toEqual([0, null])
  })

  test('a call to be ended because a member was removed is asked again until it has', async () => {
    const it = await cutOff()
    const bob = await it.join()
    const carol = await it.join()
    const room = await it.call()
    // A message still waiting for someone, with its own, far later, time on the alarm.
    await it.ask('POST', 'messages', it.creator.token, { id: 'message-1', body: 'sealed' })
    const later = it.alarmAt()!

    it.rooms.down = true
    expect((await it.ask('DELETE', `members/${bob.memberId}`, it.creator.token)).ok).toBe(true)
    expect((await it.ask('GET', 'messages?after=0', carol.token)).calls).toEqual([])
    expect(it.alarmAt()! - Date.now()).toBeLessThan(60_000)
    await it.ring(it.channel)
    expect([it.rooms.ended, it.alarmAt()! - Date.now() < 60_000]).toEqual([[], true])

    it.rooms.down = false
    await it.ring(it.channel)
    expect(it.rooms.ended).toEqual([room])
    // And then the alarm is the messages' again.
    expect(it.alarmAt()!).toBeGreaterThanOrEqual(later)
    await it.ring(it.channel)
    expect(it.rooms.ended).toEqual([room])
  })

  test('a closed channel goes on asking, and keeps nothing once its calls have ended', async () => {
    const it = await cutOff()
    const room = await it.call()
    it.rooms.down = true
    await it.ask('DELETE', 'all', it.creator.token)
    expect((await it.ask('GET', 'messages?after=0', it.creator.token)).error).toBe('no_channel')
    it.rooms.down = false
    await it.ring(it.channel)
    expect(it.rooms.ended).toEqual([room])
    expect(it.tables()).toEqual([])
  })

  test('a room that can never be reached is given up on once no call could be that old', async () => {
    const it = await cutOff()
    const bob = await it.join()
    const room = await it.call()
    it.rooms.down = true
    await it.ask('DELETE', `members/${bob.memberId}`, it.creator.token)
    later(HALF_DAY - 60_000)
    await it.ring(it.channel)
    expect([it.written(), it.alarmAt() === null]).toEqual([[room], false])
    later(120_000)
    await it.ring(it.channel)
    expect([it.written(), it.alarmAt()]).toEqual([[], null])
  })

  test('a closed channel gives up in the same time, and then keeps nothing', async () => {
    const it = await cutOff()
    await it.call()
    it.rooms.down = true
    await it.ask('DELETE', 'all', it.creator.token)
    later(HALF_DAY + 60_000)
    await it.ring(it.channel)
    expect([it.tables(), it.alarmAt()]).toEqual([[], null])
  })

  // The table as it was first deployed, with no time on its rows.
  const asFirstMade = (it: Awaited<ReturnType<typeof cutOff>>) => {
    it.db.run('CREATE TABLE ending (room TEXT PRIMARY KEY)')
    it.db.run(`INSERT INTO ending (room) VALUES ('an-old-room')`)
  }

  test('a room written down before rooms had a time is asked like any other', async () => {
    const it = await cutOff()
    asFirstMade(it)
    await it.ring(it.channel)
    expect([it.rooms.ended, it.written()]).toEqual([['an-old-room'], []])
  })

  test('one that cannot be reached is given its time from then, beside the newer ones', async () => {
    const it = await cutOff()
    const bob = await it.join()
    const room = await it.call()
    asFirstMade(it)
    it.rooms.down = true
    expect((await it.ask('DELETE', `members/${bob.memberId}`, it.creator.token)).ok).toBe(true)
    await it.ring(it.channel)
    expect(it.written()).toEqual(['an-old-room', room].sort())
    later(HALF_DAY + 60_000)
    await it.ring(it.channel)
    expect(it.written()).toEqual([])
  })

  test('with no way to reach a room at all, messages still expire', async () => {
    const it = await cutOff({ LIMIT_TTL_MS: '1000' })
    const bob = await it.join()
    await it.join()
    await it.call()
    await it.ask('POST', 'messages', it.creator.token, { id: 'message-1', body: 'sealed' })
    it.rooms.down = true
    await it.ask('DELETE', `members/${bob.memberId}`, it.creator.token)
    // As a deployment that lost the rooms' binding would be.
    delete (it.env as { CALL?: unknown }).CALL
    later(2000)
    await it.ring(it.channel)
    expect(it.db.query('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 })
    expect([it.written().length, it.alarmAt() === null]).toEqual([1, false])
  })
})

/** The Worker, recording which rooms were reached. */
function reach(method: string, url: string) {
  const reached: string[] = []
  const rooms = {
    idFromName: (name: string) => name,
    get: (id: string) => {
      reached.push(id)
      return { fetch: async () => new Response('{}') }
    },
  }
  const env = { PARLEY_ID_KEY: 'id-key', REQUEST_LIMIT: { limit: async () => ({ success: true }) }, CALL: rooms, CHANNEL: rooms }
  return worker
    .fetch(new Request('https://relay.example' + url, { method }), env as never)
    .then(async response => ({ status: response.status, headers: response.headers, text: await response.text(), reached }))
}

describe('the Worker', () => {
  test('a made-up room id, or a channel’s, wakes no room', async () => {
    const room = await newRoomId('id-key')
    expect((await reach('GET', `/v1/calls/${room}/socket`)).reached).toEqual([room])
    for (const id of ['A'.repeat(22), await newChannelId('id-key'), await newRoomId('another-key')]) {
      const answer = await reach('GET', `/v1/calls/${id}/socket`)
      expect([answer.status, answer.reached]).toEqual([404, []])
    }
    // And a room's id names no channel.
    expect((await reach('GET', `/v1/channels/${room}/messages`)).reached).toEqual([])
  })

  test('serves the call page with a policy that lets only its own script and style run', async () => {
    const page = await reach('GET', '/call')
    expect(page.status).toBe(200)
    const policy = page.headers.get('content-security-policy')!
    const nonce = policy.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)![1]!
    expect(policy).toContain("default-src 'none'")
    expect(policy).toContain(`style-src 'nonce-${nonce}'`)
    expect(policy).toContain("connect-src 'self' wss://relay.example")
    expect(policy).not.toContain('unsafe')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(page.headers.get('cache-control')).toBe('no-store, no-transform')
    expect(page.text).toContain(`<script nonce="${nonce}">`)
    expect(page.text).toContain(`<style nonce="${nonce}">`)
    expect(page.text).not.toContain('__NONCE__')
    expect((await reach('GET', '/call')).headers.get('content-security-policy')).not.toBe(policy)
    expect((await reach('POST', '/call')).status).toBe(404)
  })

  test('the page takes nothing from anywhere else, and draws no name as markup', async () => {
    const { text } = await reach('GET', '/call')
    expect(text).not.toMatch(/https?:\/\//)
    expect(text).not.toMatch(/\s(src|srcset)=|<link[^>]+href=(?!"data:)|@import|url\(/)
    expect(text).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/)
    expect(text.match(/stun:[a-z.]+:\d+/g)).toEqual(['stun:stun.cloudflare.com:3478'])
    expect(text).not.toContain('turn:')
  })
})
