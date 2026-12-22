// The helper against a relay that lies: what the relay puts in a frame must not become the helper's own words to the
// mod (which event it is, which channel it is about).
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { until } from './relay-server'

test('a frame from the relay sets no event, no channel and no field of its own choosing', async () => {
  const relay = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response('no', { status: 400 })),
    websocket: {
      open(ws) {
        const forged = { ev: 'gone', ch: '../../elsewhere', extra: 'more' }
        ws.send(JSON.stringify({ ...forged, type: 'message', seq: 1, id: 'i', from: 'f', at: 2, body: 'b' }))
        ws.send(JSON.stringify({ ...forged, type: 'members', members: ['m'], online: ['m'], change: 'joined', member: 'm' }))
        ws.send(JSON.stringify({ ...forged, type: 'sent', id: 'i', recipients: 1 }))
      },
      message() {},
    },
  })
  const child = Bun.spawn(['bun', join(import.meta.dir, '..', 'plugin', 'helper', 'parley-helper.ts')], {
    stdin: 'pipe',
    stdout: 'pipe',
  })
  try {
    const lines: any[] = []
    void (async () => {
      let buffer = ''
      for await (const chunk of child.stdout) {
        buffer += new TextDecoder().decode(chunk)
        let end: number
        while ((end = buffer.indexOf('\n')) >= 0) {
          lines.push(JSON.parse(buffer.slice(0, end)))
          buffer = buffer.slice(end + 1)
        }
      }
    })()
    child.stdin.write(JSON.stringify({ op: 'connect', ch: 'c1', url: `ws://127.0.0.1:${relay.port}/`, token: 't' }) + '\n')
    child.stdin.flush()
    await until(() => lines.find(l => l.ev === 'sent'))
    expect(lines.filter(l => l.ev !== 'ready' && l.ev !== 'state')).toEqual([
      { ev: 'message', ch: 'c1', seq: 1, id: 'i', from: 'f', at: 2, body: 'b' },
      { ev: 'members', ch: 'c1', members: ['m'], online: ['m'], change: 'joined', member: 'm' },
      { ev: 'sent', id: 'i', recipients: 1 },
    ])
  } finally {
    child.kill()
    relay.stop(true)
  }
})
