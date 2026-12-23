// Holds the WebSocket to the relay for one Claude Code session, because a mod cannot open one itself. It runs
// under Bun, has no dependencies, keeps nothing on disk, prints no token and reads no message text (the mod does
// the encryption). One JSON object per line:
//
//   in   {op:'connect', ch, url, token}   {op:'disconnect', ch}
//        {op:'send', ch, id, body}        {op:'ack', ch, seqs}
//   out  {ev:'ready'}                     {ev:'state', ch, up}            {ev:'gone', ch, reason}
//        {ev:'message', ch, seq, id, from, at, body}                      {ev:'sent', id, recipients? , error?}
//        {ev:'members', ch, members, online?, change?, member?}          {ev:'calls', ch, calls}
//
// It ends when its input closes, which is when the session or the mod goes away.

type Channel = {
  url: string
  token: string
  ws: WebSocket | null
  /** Milliseconds before the next attempt; doubles up to half a minute. */
  wait: number
  retry: ReturnType<typeof setTimeout> | null
  ping: ReturnType<typeof setInterval> | null
  heard: number
}

const PING_MS = 20_000
const SILENCE_MS = 30_000
const channels = new Map<string, Channel>()

const out = (event: object) => process.stdout.write(JSON.stringify(event) + '\n')

function open(ch: string, channel: Channel): void {
  channel.retry = null
  const ws = new WebSocket(channel.url, {
    headers: { authorization: `Bearer ${channel.token}` },
  } as unknown as string[])
  channel.ws = ws
  channel.heard = Date.now()
  // A connection that never opens is abandoned like a silent one.
  channel.ping = setInterval(() => {
    if (Date.now() - channel.heard > SILENCE_MS) return drop(ch, channel)
    if (ws.readyState === WebSocket.OPEN) ws.send('ping')
  }, PING_MS)

  ws.onopen = () => {
    channel.heard = Date.now()
    out({ ev: 'state', ch, up: true })
  }
  ws.onmessage = event => {
    if (channel.ws !== ws) return
    channel.heard = Date.now()
    // A connection that carries something is good again.
    channel.wait = 1000
    if (event.data === 'pong') return
    let frame: any
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    // Field by field: the relay must not be able to say which event this is, or which channel it is about.
    const { seq, id, from, at, body, recipients, error, members, online, change, member, calls } = frame ?? {}
    if (frame?.type === 'message') out({ ev: 'message', ch, seq, id, from, at, body })
    if (frame?.type === 'calls') out({ ev: 'calls', ch, calls })
    if (frame?.type === 'sent') out({ ev: 'sent', id, recipients, error })
    if (frame?.type === 'members') out({ ev: 'members', ch, members, online, change, member })
  }
  ws.onclose = event => {
    if (channel.ws !== ws) return
    // The relay's two final words: this member is out, or the channel is closed.
    if (event.code === 4001 || event.code === 4003) {
      forget(ch)
      out({ ev: 'gone', ch, reason: event.code === 4001 ? 'not_a_member' : 'no_channel' })
      return
    }
    drop(ch, channel)
  }
  ws.onerror = () => {}
}

/** Lets go of the current socket and tries again later. */
function drop(ch: string, channel: Channel, wait = channel.wait): void {
  quiet(channel)
  out({ ev: 'state', ch, up: false })
  channel.wait = Math.min(channel.wait * 2, 30_000)
  channel.retry = setTimeout(() => open(ch, channel), wait + Math.random() * 500)
}

function quiet(channel: Channel): void {
  const ws = channel.ws
  channel.ws = null
  if (channel.ping) clearInterval(channel.ping)
  if (channel.retry) clearTimeout(channel.retry)
  channel.ping = channel.retry = null
  // terminate, not close: a half-open connection never answers a close.
  if (ws) (ws as WebSocket & { terminate?: () => void }).terminate?.()
}

function forget(ch: string): void {
  const channel = channels.get(ch)
  if (!channel) return
  quiet(channel)
  channels.delete(ch)
}

function command(line: string): void {
  let message: any
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const { op, ch } = message
  if (op === 'connect') {
    forget(ch)
    const channel: Channel = { url: message.url, token: message.token, ws: null, wait: 1000, retry: null, ping: null, heard: 0 }
    channels.set(ch, channel)
    open(ch, channel)
    return
  }
  if (op === 'disconnect') return forget(ch)
  const ws = channels.get(ch)?.ws
  const up = ws?.readyState === WebSocket.OPEN
  if (op === 'send') {
    if (up) ws!.send(JSON.stringify({ type: 'send', id: message.id, body: message.body }))
    else out({ ev: 'sent', id: message.id, error: 'offline' })
  }
  // An ack that is lost only means the message arrives again, and the mod knows it has had it.
  if (op === 'ack' && up) ws!.send(JSON.stringify({ type: 'ack', seqs: message.seqs }))
}

// After the computer sleeps the sockets look open and are dead: a clock that jumped says so at once.
let tick = Date.now()
setInterval(() => {
  const now = Date.now()
  if (now - tick > 15_000) for (const [ch, channel] of channels) drop(ch, channel, 0)
  tick = now
}, 5000)

out({ ev: 'ready' })

let buffer = ''
const decoder = new TextDecoder()
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  let at: number
  while ((at = buffer.indexOf('\n')) >= 0) {
    command(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
  }
}
process.exit(0)
