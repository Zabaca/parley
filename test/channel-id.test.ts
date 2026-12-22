// A channel id carries a mark only the relay can make, so that a made-up id is turned away by the Worker and never
// wakes a Durable Object.
import { describe, expect, test } from 'bun:test'
import './cloudflare-stub'

const { default: worker } = await import('../relay/index')

/** The Worker, recording which Durable Objects were reached. */
function relay(vars: Record<string, string> = { PARLEY_CREATE_KEY: 'create-key', PARLEY_ID_KEY: 'id-key' }) {
  const reached: string[] = []
  const env = {
    ...vars,
    REQUEST_LIMIT: { limit: async () => ({ success: true }) },
    CHANNEL: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        reached.push(id)
        return { create: async () => ({ memberId: 'm', token: 't' }), fetch: async () => new Response('{}') }
      },
    },
  }
  const ask = async (method: string, path: string, body?: string) => {
    const response = await worker.fetch(
      new Request('https://relay.example' + path, { method, body, headers: { authorization: 'Bearer create-key' } }),
      env as never,
    )
    return { status: response.status, data: (await response.json()) as any }
  }
  return {
    reached,
    ask,
    create: () => ask('POST', '/v1/channels', JSON.stringify({ v: 2, card: 'card' })),
    messages: (id: string) => ask('GET', `/v1/channels/${id}/messages`),
  }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

describe('channel ids', () => {
  test('one the relay made reaches its channel', async () => {
    const r = relay()
    const { data } = await r.create()
    expect(data.channelId).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect((await r.messages(data.channelId)).status).toBe(200)
    expect(r.reached).toEqual([data.channelId, data.channelId])
  })

  test('a made-up one, or one changed anywhere, reaches no Durable Object', async () => {
    const r = relay()
    const { data } = await r.create()
    const good: string = data.channelId
    r.reached.length = 0
    const changed = (at: number, by: number) =>
      good.slice(0, at) + ALPHABET[(ALPHABET.indexOf(good[at]!) + by) % 64] + good.slice(at + 1)
    // The last character has four bits to spare: other spellings of the same bytes are other names, and refused too.
    for (const id of ['A'.repeat(22), changed(0, 1), changed(9, 1), changed(14, 1), changed(21, 16), changed(21, 1)]) {
      const answer = await r.messages(id)
      expect([id, answer.status, answer.data.error]).toEqual([id, 404, 'no_channel'])
    }
    expect((await r.ask('GET', `/v1/channels/${'A'.repeat(22)}/socket`)).status).toBe(404)
    expect((await r.ask('POST', `/v1/channels/${'A'.repeat(22)}/join`, '{}')).status).toBe(404)
    expect(r.reached).toEqual([])
  })

  test('an id made under one secret is nothing under another', async () => {
    const { data } = await relay().create()
    const other = relay({ PARLEY_CREATE_KEY: 'create-key', PARLEY_ID_KEY: 'another' })
    expect((await other.messages(data.channelId)).status).toBe(404)
    expect(other.reached).toEqual([])
  })

  test('with no secret set the relay refuses everything, without calling a channel closed', async () => {
    const { data } = await relay().create()
    const unset = relay({ PARLEY_CREATE_KEY: 'create-key' })
    for (const answer of [await unset.create(), await unset.messages(data.channelId), await unset.messages('A'.repeat(22))])
      expect([answer.status, answer.data.error]).toEqual([503, 'relay_not_ready'])
    expect(unset.reached).toEqual([])
  })
})
