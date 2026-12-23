// The Parley relay: one Durable Object per channel, and one per call that is on. It sees member ids, sizes and
// times; message text and names arrive already encrypted with a key it is never given. It serves the call page.
import { Call } from './call'
import { Channel, type Env } from './channel'
import { limits } from './limits'
import { callPage } from './page'
import { bearer, fail, isChannelId, isRoomId, isToken, json, newChannelId, readJson, sha256 } from './util'

export { Call, Channel }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname === '/health') return new Response('ok')

    // Before anything that reaches a Durable Object, so that strangers' requests do not wake one. Cloudflare sets the
    // address header itself. The limit and what it is sized for are in wrangler.jsonc.
    const address = request.headers.get('cf-connecting-ip') ?? 'unknown'
    if (!(await env.REQUEST_LIMIT.limit({ key: address })).success) return fail(429, 'too_many_requests')

    if (pathname === '/v1/channels') {
      if (request.method !== 'POST') return fail(404, 'not_found')
      // No create key set means nobody creates: the Worker is served before its secret is pushed.
      if (!env.PARLEY_CREATE_KEY) return fail(403, 'bad_create_key')
      // Compared as digests so that the time taken says nothing about the key.
      if ((await sha256(bearer(request))) !== (await sha256(env.PARLEY_CREATE_KEY))) return fail(403, 'bad_create_key')
      // Likewise without the secret that marks ids. Not "no_channel": a client takes that as its channel being gone.
      if (!env.PARLEY_ID_KEY) return fail(503, 'relay_not_ready')
      const body = await readJson(request, 4096)
      // A plugin from before invite codes is told the status and nothing else, which it can repeat to its person.
      if (body && body.v !== 2) return new Response(null, { status: 426 })
      if (!body || !isToken(body.card, 1, limits(env).card)) return fail(400, 'bad_request')
      const channelId = await newChannelId(env.PARLEY_ID_KEY)
      const member = await env.CHANNEL.get(env.CHANNEL.idFromName(channelId)).create(body.card)
      return json({ channelId, ...member })
    }

    if (pathname === '/call')
      return request.method === 'GET' || request.method === 'HEAD' ? callPage(request) : fail(404, 'not_found')

    // The page's way to its room. It has no token: what lets it in is the room's secret, said over the socket, so that
    // it is in no address.
    const call = pathname.match(/^\/v1\/calls\/([A-Za-z0-9_-]{22})\/socket$/)
    if (call) {
      if (!env.PARLEY_ID_KEY) return fail(503, 'relay_not_ready')
      if (!(await isRoomId(env.PARLEY_ID_KEY, call[1]!))) return fail(404, 'no_call')
      return env.CALL.get(env.CALL.idFromName(call[1]!)).fetch(request)
    }

    const match = pathname.match(/^\/v1\/channels\/([A-Za-z0-9_-]{22})\/[a-z]+(\/[A-Za-z0-9_-]+)?$/)
    if (!match) return fail(404, 'not_found')
    if (!env.PARLEY_ID_KEY) return fail(503, 'relay_not_ready')
    // A made-up id is turned away here, before it can wake a Durable Object.
    if (!(await isChannelId(env.PARLEY_ID_KEY, match[1]!))) return fail(404, 'no_channel')
    return env.CHANNEL.get(env.CHANNEL.idFromName(match[1]!)).fetch(request)
  },
} satisfies ExportedHandler<Env>
