// The per-address limit: what it stops must never reach a Durable Object, which is what a request is billed for.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import './cloudflare-stub'
import { startRelay, type Relay } from './relay-server'

const { default: worker } = await import('../relay/index')
const { newChannelId, newRoomId } = await import('../relay/util')

// An id this relay made: one it did not is turned away for that alone.
const channel = await newChannelId('id-key')
const room = await newRoomId('id-key')

/** The Worker with a limit that answers `allow`, recording who was counted and which Durable Objects were reached. */
function run(allow: boolean, method: string, path: string, address = '203.0.113.7') {
  const counted: string[] = []
  const reached: string[] = []
  const env = {
    PARLEY_CREATE_KEY: 'create-key',
    PARLEY_ID_KEY: 'id-key',
    REQUEST_LIMIT: {
      limit: async ({ key }: { key: string }) => {
        counted.push(key)
        return { success: allow }
      },
    },
    CHANNEL: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        reached.push(id)
        return { create: async () => ({ memberId: 'm', token: 't' }), fetch: async () => new Response('{}') }
      },
    },
    get CALL() {
      return this.CHANNEL
    },
  }
  const request = new Request('https://relay.example' + path, {
    method,
    headers: { 'cf-connecting-ip': address, authorization: 'Bearer create-key' },
    body: method === 'POST' ? JSON.stringify({ v: 2, card: 'card' }) : undefined,
  })
  return worker
    .fetch(request, env as never)
    .then(async response => ({ status: response.status, body: await response.text(), counted, reached }))
}

const routes: [string, string][] = [
  ['POST', '/v1/channels'],
  ['POST', `/v1/channels/${channel}/join`],
  ['GET', `/v1/channels/${channel}/messages`],
  ['POST', `/v1/channels/${channel}/messages`],
  ['GET', `/v1/channels/${channel}/socket`],
  ['DELETE', `/v1/channels/${channel}/members/abc`],
  ['POST', `/v1/channels/${channel}/calls`],
  ['GET', `/v1/calls/${room}/socket`],
]

describe('the per-address limit', () => {
  for (const [method, path] of routes) {
    test(`${method} ${path.replace(channel, ':id').replace(room, ':room')}: over the limit reaches no Durable Object, under it does`, async () => {
      const over = await run(false, method, path)
      expect(over.status).toBe(429)
      expect(JSON.parse(over.body)).toEqual({ error: 'too_many_requests' })
      expect(over.reached).toEqual([])
      expect((await run(true, method, path)).reached).toHaveLength(1)
    })
  }

  test('is counted by the address Cloudflare saw', async () => {
    expect((await run(true, 'GET', `/v1/channels/${channel}/messages`, '198.51.100.4')).counted).toEqual(['198.51.100.4'])
  })
})

// The real binding, as `wrangler dev` runs it, with the number in wrangler.jsonc.
describe('on a running relay', () => {
  let relay: Relay

  beforeAll(async () => {
    relay = await startRelay({ PARLEY_CREATE_KEY: 'create-key' })
  }, 30_000)
  afterAll(() => relay.stop())

  test('one address gets 600 requests a minute, and another is not slowed by it', async () => {
    const ask = async (address: string) =>
      (await fetch(`${relay.url}/v1/channels/${channel}/messages`, { headers: { 'cf-connecting-ip': address } })).status
    const statuses: number[] = []
    for (let i = 0; i < 700; i++) statuses.push(await ask('203.0.113.9'))
    const refused = statuses.filter(status => status === 429).length
    // The window can turn over while this runs, so the count is bounded and not exact.
    expect(statuses.slice(0, 100)).not.toContain(429)
    expect(refused).toBeGreaterThan(0)
    expect(refused).toBeLessThanOrEqual(100)
    expect(await ask('198.51.100.4')).not.toBe(429)
  }, 60_000)
})
