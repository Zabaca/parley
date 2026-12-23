// A real relay on this machine (`wrangler dev`: the same Worker and Durable Object code Cloudflare runs), with
// its storage in a throwaway folder, and a small client for it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')

export type Relay = { url: string; storage: string; stop: () => Promise<void> }

export async function startRelay(vars: Record<string, string>): Promise<Relay> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port
  probe.stop(true)
  const storage = mkdtempSync(join(tmpdir(), 'parley-relay-'))
  const args = ['dev', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', storage, '--inspector-port', '0']
  for (const [name, value] of Object.entries({ PARLEY_ID_KEY: 'test-id-key', ...vars })) args.push('--var', `${name}:${value}`)
  const child = Bun.spawn([join(root, 'node_modules/.bin/wrangler'), ...args], {
    cwd: root,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 200; i++) {
    try {
      // What it says, and not the status alone: whatever else holds the port may answer 200 to anything.
      const health = await fetch(url + '/health')
      if (health.ok && (await health.text()) === 'ok') {
        return {
          url,
          storage,
          stop: async () => {
            child.kill()
            await child.exited
            rmSync(storage, { recursive: true, force: true })
          },
        }
      }
    } catch {}
    await Bun.sleep(100)
  }
  child.kill()
  throw new Error('the local relay did not start')
}

export async function call(relay: Relay, method: string, path: string, token?: string, body?: unknown) {
  const response = await fetch(relay.url + path, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data: any = null
  try {
    data = JSON.parse(text)
  } catch {}
  return { status: response.status, data }
}

export const CREATE_KEY = 'test-create-key'

export type Person = { channelId: string; memberId: string; token: string }
/** The creator also holds the secret of the channel's code, as it stands. */
export type Creator = Person & { secret: string }

export async function createChannel(relay: Relay, card = 'creatorcard'): Promise<Creator> {
  const made = await call(relay, 'POST', '/v1/channels', CREATE_KEY, { v: 2, card })
  if (made.status !== 200) throw new Error(`create failed: ${made.status}`)
  return made.data
}

export const path = (channelId: string, rest: string) => `/v1/channels/${channelId}/${rest}`

export const joinWith = (relay: Relay, channelId: string, secret: string, card = 'card') =>
  call(relay, 'POST', path(channelId, 'join'), undefined, { secret, card })

export async function addPerson(relay: Relay, creator: Creator, card = 'card'): Promise<Person> {
  const joined = await joinWith(relay, creator.channelId, creator.secret, card)
  if (joined.status !== 200) throw new Error(`join failed: ${joined.status}`)
  return { channelId: creator.channelId, ...joined.data }
}

export function socket(relay: Relay, person: { channelId: string; token: string }) {
  const frames: any[] = []
  let code: number | null = null
  const ws = new WebSocket(relay.url.replace('http', 'ws') + path(person.channelId, 'socket'), {
    headers: { authorization: `Bearer ${person.token}` },
  } as unknown as string[])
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
    closed: () => until(() => code),
  }
}

export async function until<T>(read: () => T | null | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = read()
    if (value) return value
    await Bun.sleep(20)
  }
  throw new Error('timed out')
}
