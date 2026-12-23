import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { limits } from '../relay/limits'
import { addPerson, call, CREATE_KEY, createChannel, joinWith, path, socket, startRelay, until, type Person, type Relay } from './relay-server'

const message = (n: number | string) => ({ id: `message-${n}-.`.replace('.', '0000'), body: `ciphertext${n}` })

const post = (relay: Relay, from: Person, body: unknown) => call(relay, 'POST', path(from.channelId, 'messages'), from.token, body)

const inbox = async (relay: Relay, who: Person, after = 0) =>
  (await call(relay, 'GET', path(who.channelId, `messages?after=${after}`), who.token)).data.messages as any[]

describe('the relay', () => {
  let relay: Relay
  beforeAll(async () => {
    relay = await startRelay({
      PARLEY_CREATE_KEY: CREATE_KEY,
      LIMIT_MEMBERS: '3',
      LIMIT_PER_MINUTE: '6',
      LIMIT_STORED: '8',
    })
  }, 30_000)
  afterAll(() => relay.stop())

  test('the production limits are the ones documented', () => {
    expect(limits({})).toEqual({
      body: 48_000,
      card: 512,
      perMinute: 20,
      members: 20,
      stored: 500,
      sockets: 3,
      ttlMs: 7 * 86_400_000,
      calls: 3,
      callBody: 1024,
      people: 4,
      callIdleMs: 5 * 60_000,
      callMaxMs: 12 * 3_600_000,
      signalsPerMinute: 600,
      signal: 32_000,
    })
  })

  test('only the create key makes a channel, and it comes with a code', async () => {
    expect((await call(relay, 'POST', '/v1/channels', undefined, { v: 2, card: 'c' })).status).toBe(403)
    expect((await call(relay, 'POST', '/v1/channels', 'wrong-key', { v: 2, card: 'c' })).data).toEqual({ error: 'bad_create_key' })
    const made = await call(relay, 'POST', '/v1/channels', CREATE_KEY, { v: 2, card: 'c' })
    expect(made.status).toBe(200)
    expect(made.data.secret).toMatch(/^[A-Za-z0-9_-]{16}$/)
  })

  test('a plugin from before codes makes nothing, and is told only the status', async () => {
    const made = await call(relay, 'POST', '/v1/channels', CREATE_KEY, { card: 'c' })
    expect([made.status, made.data]).toEqual([426, null])
  })

  test('the code joins any number of people, each with a token of their own', async () => {
    const creator = await createChannel(relay)
    expect((await joinWith(relay, creator.channelId, 'not-the-secret!!')).status).toBe(400)
    expect((await joinWith(relay, creator.channelId, 'A'.repeat(16))).data).toEqual({ error: 'bad_code' })
    const bob = await addPerson(relay, creator)
    const carol = await addPerson(relay, creator)
    expect(new Set([creator.token, bob.token, carol.token]).size).toBe(3)
    expect((await joinWith(relay, creator.channelId, creator.secret)).data).toEqual({ error: 'channel_full' })
  })

  test('a new code, which only the creator can make, ends the old one', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    expect((await call(relay, 'POST', path(creator.channelId, 'code'), bob.token)).data).toEqual({ error: 'not_creator' })

    const made = await call(relay, 'POST', path(creator.channelId, 'code'), creator.token)
    expect(made.data.secret).not.toBe(creator.secret)
    expect((await joinWith(relay, creator.channelId, creator.secret)).data).toEqual({ error: 'bad_code' })
    expect((await joinWith(relay, creator.channelId, made.data.secret)).status).toBe(200)
  })

  test('removing a member ends the code in the same step, so they cannot walk back in', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const removed = await call(relay, 'DELETE', path(creator.channelId, `members/${bob.memberId}`), creator.token)
    expect(removed.data.secret).toMatch(/^[A-Za-z0-9_-]{16}$/)
    expect((await joinWith(relay, creator.channelId, creator.secret)).data).toEqual({ error: 'bad_code' })
    const carol = await joinWith(relay, creator.channelId, removed.data.secret)
    expect(carol.status).toBe(200)

    // One who leaves of their own accord was not put out: the code stands.
    await call(relay, 'DELETE', path(creator.channelId, `members/${carol.data.memberId}`), carol.data.token)
    expect((await joinWith(relay, creator.channelId, removed.data.secret)).status).toBe(200)
  })

  test('the sender is whoever the token says, whatever the message claims', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    await post(relay, bob, { ...message(1), from: creator.memberId })
    const [got] = await inbox(relay, creator)
    expect(got.from).toBe(bob.memberId)

    const elsewhere = await createChannel(relay)
    expect((await post(relay, { ...elsewhere, channelId: creator.channelId }, message(2))).status).toBe(401)
    expect((await post(relay, { ...bob, token: 'made-up-token' }, message(3))).data).toEqual({ error: 'not_a_member' })
    expect((await call(relay, 'GET', path(creator.channelId, 'messages'))).status).toBe(401)
  })

  test('a message is kept for each member until that member acknowledges it', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const carol = await addPerson(relay, creator)
    expect((await post(relay, creator, message(1))).data.recipients).toBe(2)
    // Sent again with the same id, as after a lost answer: still one message.
    await post(relay, creator, message(1))

    expect(await inbox(relay, bob)).toHaveLength(1)
    expect(await inbox(relay, bob)).toHaveLength(1)
    expect(await inbox(relay, creator)).toHaveLength(0)
    const [got] = await inbox(relay, bob)
    await call(relay, 'POST', path(bob.channelId, 'acks'), bob.token, { seqs: [got.seq] })
    expect(await inbox(relay, bob)).toHaveLength(0)
    expect(await inbox(relay, carol)).toHaveLength(1)
  })

  test('a socket receives what waited and what arrives, sends, and acknowledges', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    await post(relay, creator, message('waiting'))

    const bobSocket = socket(relay, bob)
    await bobSocket.next(f => f.body === 'ciphertextwaiting')
    const live = socket(relay, creator)
    await live.opened
    bobSocket.send({ type: 'send', ...message('live'), from: 'someone-else' })
    expect((await bobSocket.next(f => f.type === 'sent')).recipients).toBe(1)
    const got = await live.next(f => f.type === 'message')
    expect(got.from).toBe(bob.memberId)

    live.send({ type: 'ack', seqs: [got.seq] })
    live.send('ping')
    await live.next(f => f.type === 'pong')
    expect(await inbox(relay, creator)).toHaveLength(0)
    bobSocket.ws.close()
    live.ws.close()
  })

  test('a removed member is cut off, refused, and nothing they sent is delivered', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const carol = await addPerson(relay, creator)
    await post(relay, bob, message('from-bob'))
    const bobSocket = socket(relay, bob)
    await bobSocket.opened

    expect((await call(relay, 'DELETE', path(creator.channelId, `members/${bob.memberId}`), carol.token)).status).toBe(403)
    expect((await call(relay, 'DELETE', path(creator.channelId, `members/${bob.memberId}`), creator.token)).status).toBe(200)

    expect(await bobSocket.closed()).toBe(4001)
    expect((await post(relay, bob, message(2))).data).toEqual({ error: 'not_a_member' })
    expect(await socket(relay, bob).closed()).toBe(4001)
    expect(await inbox(relay, carol)).toHaveLength(0)
    expect(await inbox(relay, creator)).toHaveLength(0)
  })

  test('a member may leave, the creator closes instead, and a closed channel is gone', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const carol = await addPerson(relay, creator)
    expect((await call(relay, 'DELETE', path(creator.channelId, `members/${creator.memberId}`), creator.token)).data).toEqual({
      error: 'creator_closes',
    })
    expect((await call(relay, 'DELETE', path(bob.channelId, `members/${bob.memberId}`), bob.token)).status).toBe(200)
    expect((await call(relay, 'DELETE', path(creator.channelId, 'all'), carol.token)).status).toBe(403)

    const carolSocket = socket(relay, carol)
    await carolSocket.opened
    expect((await call(relay, 'DELETE', path(creator.channelId, 'all'), creator.token)).status).toBe(200)
    expect(await carolSocket.closed()).toBe(4003)
    expect((await call(relay, 'GET', path(carol.channelId, 'messages'), carol.token)).data).toEqual({ error: 'no_channel' })
    expect(await socket(relay, carol).closed()).toBe(4003)
  })

  test('connected members are told who joins, leaves and is removed, by id and nothing else', async () => {
    const creator = await createChannel(relay, 'sealed-card-of-creator')
    const watching = socket(relay, creator)
    // The list comes on connecting, so that one who was away is up to date.
    expect(await watching.next(f => f.type === 'members')).toEqual({ type: 'members', members: [creator.memberId], online: [creator.memberId] })

    const bob = await addPerson(relay, creator, 'sealed-card-of-bob')
    const joined = await watching.next(f => f.change === 'joined')
    expect(joined).toEqual({ type: 'members', members: expect.any(Array), online: [creator.memberId], change: 'joined', member: bob.memberId })
    expect([...joined.members].sort()).toEqual([creator.memberId, bob.memberId].sort())

    const bobSocket = socket(relay, bob)
    await bobSocket.opened
    const carol = await addPerson(relay, creator)
    await bobSocket.next(f => f.change === 'joined' && f.member === carol.memberId)

    await call(relay, 'DELETE', path(carol.channelId, `members/${carol.memberId}`), carol.token)
    await watching.next(f => f.change === 'left' && f.member === carol.memberId)
    await call(relay, 'DELETE', path(creator.channelId, `members/${bob.memberId}`), creator.token)
    const removed = await watching.next(f => f.change === 'removed')
    expect(removed).toEqual({ type: 'members', members: [creator.memberId], online: [creator.memberId], change: 'removed', member: bob.memberId })
    // The one removed is cut off, not told.
    expect(await bobSocket.closed()).toBe(4001)
    expect(bobSocket.frames.filter(f => f.change === 'removed')).toEqual([])
    expect(JSON.stringify(watching.frames)).not.toContain('sealed-card')
    watching.ws.close()
  })

  test('says who is connected, from open sockets and recent checks, and tells the connected when that changes', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const carol = await addPerson(relay, creator)
    const watching = socket(relay, creator)
    const online = (f: any, ids: string[]) => f.type === 'members' && [...f.online].sort().join() === [...ids].sort().join()
    await watching.next(f => online(f, [creator.memberId]))

    const bobSocket = socket(relay, bob)
    await watching.next(f => online(f, [creator.memberId, bob.memberId]))
    const checked = await call(relay, 'GET', path(carol.channelId, 'messages?after=0'), carol.token)
    expect(checked.data.online.sort()).toEqual([creator.memberId, bob.memberId, carol.memberId].sort())

    const before = watching.frames.length
    bobSocket.ws.close()
    const left = await until(() => watching.frames.slice(before).find(f => f.type === 'members'))
    expect(online(left, [creator.memberId, carol.memberId])).toBe(true)
    const listed = await call(relay, 'GET', path(creator.channelId, 'members'), creator.token)
    expect(listed.data.online).not.toContain(bob.memberId)
    watching.ws.close()
  })

  test('the 5-second check says who is in the channel too', async () => {
    const creator = await createChannel(relay)
    const members = async () => (await call(relay, 'GET', path(creator.channelId, 'messages?after=0'), creator.token)).data.members
    expect(await members()).toEqual([creator.memberId])
    const bob = await addPerson(relay, creator)
    expect((await members()).sort()).toEqual([creator.memberId, bob.memberId].sort())
    await call(relay, 'DELETE', path(bob.channelId, `members/${bob.memberId}`), bob.token)
    expect(await members()).toEqual([creator.memberId])
  })

  test('a member who is over the rate is refused', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    for (let i = 0; i < 6; i++) expect((await post(relay, bob, message(i))).status).toBe(200)
    expect((await post(relay, bob, message(7))).data).toEqual({ error: 'rate_limited' })
    // Another member has their own minute.
    expect((await post(relay, creator, message(8))).status).toBe(200)
  })

  test('starting a call counts as a message of the one who starts it', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    const start = () =>
      call(relay, 'POST', path(creator.channelId, 'calls'), bob.token, { hash: 'a'.repeat(64), body: 'sealed' })
    for (let i = 0; i < 5; i++) expect((await post(relay, bob, message(i))).status).toBe(200)
    expect((await start()).status).toBe(200)
    expect((await post(relay, bob, message(6))).data).toEqual({ error: 'rate_limited' })
    expect((await start()).data).toEqual({ error: 'rate_limited' })
  })

  test('an oversized message is refused', async () => {
    const creator = await createChannel(relay)
    await addPerson(relay, creator)
    expect((await post(relay, creator, { id: 'message-big0', body: 'a'.repeat(48_001) })).status).toBe(413)
    expect((await post(relay, creator, { id: 'message-huge', body: 'a'.repeat(200_000) })).status).toBe(413)
    expect((await post(relay, creator, { id: 'message-fits', body: 'a'.repeat(48_000) })).status).toBe(200)
  })

  test('a channel holds only so many unread messages', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    await addPerson(relay, creator)
    for (let i = 0; i < 6; i++) await post(relay, creator, message(`a${i}`))
    for (let i = 0; i < 2; i++) await post(relay, bob, message(`b${i}`))
    expect((await post(relay, bob, message('b9'))).data).toEqual({ error: 'channel_backlog_full' })
  })

  test('tokens and a code’s secret are stored as hashes only', async () => {
    const creator = await createChannel(relay)
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap(name => {
        const file = join(dir, name)
        return statSync(file).isDirectory() ? files(file) : [file]
      })
    const stored = files(relay.storage)
      .map(file => readFileSync(file, 'latin1'))
      .join('')
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    // The hashes being findable is what shows that the search looks in the right place.
    expect(stored).toContain(hash(creator.token))
    expect(stored).toContain(hash(creator.secret))
    expect(stored).not.toContain(creator.token)
    expect(stored).not.toContain(creator.secret)
  })
})

describe('the relay over time', () => {
  let relay: Relay
  beforeAll(async () => {
    relay = await startRelay({ PARLEY_CREATE_KEY: CREATE_KEY, LIMIT_TTL_MS: '2500', LIMIT_PER_MINUTE: '100' })
  }, 30_000)
  afterAll(() => relay.stop())

  test('a poll returns a page at a time, after the last one seen', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    for (let i = 0; i < 23; i++) await post(relay, creator, message(i))
    const first = await call(relay, 'GET', path(bob.channelId, 'messages?after=0'), bob.token)
    expect(first.data.messages).toHaveLength(20)
    expect(first.data.more).toBe(true)
    expect(await inbox(relay, bob, first.data.messages.at(-1).seq)).toHaveLength(3)
  })

  test('an unread message is dropped when its time is up', async () => {
    const creator = await createChannel(relay)
    const bob = await addPerson(relay, creator)
    await post(relay, creator, message('old'))
    expect(await inbox(relay, bob)).toHaveLength(1)
    await Bun.sleep(2800)
    expect(await inbox(relay, bob)).toHaveLength(0)
  }, 15_000)
})

describe('a relay with no create key', () => {
  let relay: Relay
  beforeAll(async () => {
    relay = await startRelay({})
  }, 30_000)
  afterAll(() => relay.stop())

  test('lets nobody create, not even with an empty key', async () => {
    expect((await call(relay, 'POST', '/v1/channels', '', { v: 2, card: 'c' })).status).toBe(403)
    expect((await call(relay, 'POST', '/v1/channels', 'anything', { v: 2, card: 'c' })).status).toBe(403)
  })
})
