// One call's room: it lets up to four browsers find each other and hands their signalling across. Audio, video and the
// screen never come here. What they signal is sealed with a key the relay is not given, so it sees sizes and the
// random ids the browsers chose. A room is made by a channel (channel.ts) and ends when nobody has been on it for a
// few minutes, or at its age limit. Sockets hibernate, like a channel's.
import { DurableObject } from 'cloudflare:workers'
import type { Env } from './channel'
import { limits, type Limits } from './limits'
import { fail, isToken, sha256 } from './util'

/** Close codes the page reads. */
const CLOSE_PROTOCOL = 4000
const CLOSE_BAD_SECRET = 4003
const CLOSE_ENDED = 4004
const CLOSE_REPLACED = 4008
const CLOSE_FULL = 4009

/** How many sockets may be waiting to say the secret; the oldest goes when another comes. */
const MAX_WAITING = 8
const WAITING_MS = 30_000
/**
 * A socket not heard from for this long is dead. The page pings every 10 seconds; a browser slows the timers of a tab
 * in the background to as little as one a minute.
 */
const SILENT_MS = 150_000
/** How often a room with people on it looks for dead sockets. */
const SWEEP_MS = 60_000
/** How long until a channel that could not be told a call is over is told again. */
const RETRY_MS = 15_000
/** Page ids remembered, so that one who reconnects takes their own place and nobody else can. */
const MAX_KNOWN = 32

const OPEN = 1

type Room = {
  room: string
  /** Hash of the room secret. */
  hash: string
  /** The Durable Object id of the channel that made it, to be told when it ends. */
  channel: string
  createdAt: number
  /** Since when nobody has been on it. */
  emptySince: number | null
  /** Page id to the hash of what that page proves it is the same one with. */
  known: [peer: string, resume: string][]
}

type Attached = {
  at: number
  /** The page's id, once it has said the secret. */
  peer?: string
  /** It said it was leaving, or was put out: nothing more is told of it. */
  done?: boolean
  windowStart: number
  windowCount: number
}

export class Call extends DurableObject<Env> {
  private limits: Limits

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.limits = limits(env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  /** One copy, which all who touch the room change: two read at once would each save over the other. */
  private held?: Promise<Room | undefined>

  private read(): Promise<Room | undefined> {
    return (this.held ??= this.ctx.storage.get<Room>('room'))
  }

  private save(room: Room): Promise<void> {
    this.held = Promise.resolve(room)
    return this.ctx.storage.put('room', room)
  }

  /** Called by the channel that starts the call. */
  async open(room: string, channel: string, hash: string): Promise<void> {
    const now = Date.now()
    await this.save({ room, hash, channel, createdAt: now, emptySince: now, known: [] })
    await this.ctx.storage.setAlarm(now + Math.min(this.limits.callIdleMs, this.limits.callMaxMs))
  }

  /** Ends the call: everyone on it is told, and nothing is kept. The channel calls this, and does not need telling. */
  async end(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      this.finish(ws)
      shut(ws, CLOSE_ENDED, 'call ended')
    }
    this.held = Promise.resolve(undefined)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  /**
   * The room's own end, by idleness or age: the channel is told first, so that nobody is offered it any more, and only
   * then is the room forgotten. One that cannot be told is told again, until the age past which it offers nothing.
   */
  private async expire(room: Room): Promise<void> {
    try {
      await this.env.CHANNEL.get(this.env.CHANNEL.idFromString(room.channel)).callEnded(room.room)
    } catch {
      const now = Date.now()
      if (now < room.createdAt + this.limits.callMaxMs) return this.ctx.storage.setAlarm(now + RETRY_MS)
    }
    await this.end()
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return fail(426, 'upgrade_required')
    const { 0: client, 1: server } = new WebSocketPair()
    const room = await this.read()
    const waiting = this.waiting()
    for (const old of waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING + 1))) shut(old, CLOSE_PROTOCOL, 'too many')
    // Accepted to be hibernated, never with server.accept(), which would hold the object in memory for a stranger.
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ at: Date.now(), windowStart: 0, windowCount: 0 } satisfies Attached)
    // A refusal is told over an opened socket, because a browser cannot read the status of a refused upgrade.
    if (!room || Date.now() - room.createdAt >= this.limits.callMaxMs) shut(server, CLOSE_ENDED, 'call ended')
    return new Response(null, { status: 101, webSocket: client })
  }

  /** The sockets of those on the call now. */
  private seated(except?: WebSocket): { ws: WebSocket; peer: string }[] {
    const out: { ws: WebSocket; peer: string }[] = []
    for (const ws of this.ctx.getWebSockets()) {
      const who = attached(ws)
      if (ws !== except && ws.readyState === OPEN && who?.peer && !who.done) out.push({ ws, peer: who.peer })
    }
    return out
  }

  /** Those that have not said the secret. */
  private waiting(): WebSocket[] {
    return this.ctx.getWebSockets().filter(ws => ws.readyState === OPEN && !attached(ws)?.peer && !attached(ws)?.done)
  }

  private heard(ws: WebSocket): number {
    return this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? attached(ws)?.at ?? 0
  }

  private tell(frame: object, except?: WebSocket): void {
    const text = JSON.stringify(frame)
    for (const { ws } of this.seated(except)) deliver(ws, text)
  }

  private finish(ws: WebSocket): void {
    const who = attached(ws)
    if (who) ws.serializeAttachment({ ...who, done: true } satisfies Attached)
  }

  private async join(ws: WebSocket, frame: { secret?: unknown; peer?: unknown; resume?: unknown }): Promise<void> {
    const { secret, peer, resume } = frame
    if (!isToken(secret, 16, 64) || !isToken(peer, 12, 12) || !isToken(resume, 16, 64))
      return shut(ws, CLOSE_PROTOCOL, 'bad request')
    // Everything awaited is done first: from the count to the seat nothing else runs, so no two joins pass the limit.
    const [hash, proof] = await Promise.all([sha256(secret), sha256(resume)])
    const room = await this.read()
    const now = Date.now()
    if (!room || now - room.createdAt >= this.limits.callMaxMs) return shut(ws, CLOSE_ENDED, 'call ended')
    if (hash !== room.hash) return shut(ws, CLOSE_BAD_SECRET, 'wrong secret')
    const known = room.known.find(k => k[0] === peer)
    if (known && known[1] !== proof) return shut(ws, CLOSE_BAD_SECRET, 'not yours')

    let others = this.seated(ws)
    // The same page again takes its own place: the socket it had is dead, or about to be.
    for (const old of others.filter(o => o.peer === peer)) {
      this.finish(old.ws)
      shut(old.ws, CLOSE_REPLACED, 'replaced')
    }
    others = others.filter(o => o.peer !== peer)
    if (others.length >= this.limits.people) {
      // A dead socket holds no place against one who is here.
      for (const dead of others.filter(o => now - this.heard(o.ws) >= SILENT_MS)) this.drop(dead.ws, dead.peer)
      others = others.filter(o => now - this.heard(o.ws) < SILENT_MS)
      if (others.length >= this.limits.people) return shut(ws, CLOSE_FULL, 'full')
    }

    ws.serializeAttachment({ at: now, peer, windowStart: 0, windowCount: 0 } satisfies Attached)
    if (!known) {
      // The oldest are forgotten first, never one who is on the call: a forgotten one's place anyone could take.
      const here = new Set([peer, ...others.map(o => o.peer)])
      const all: Room['known'] = [...room.known, [peer, proof]]
      let spare = all.length - MAX_KNOWN
      room.known = all.filter(([id]) => here.has(id) || spare-- <= 0)
    }
    room.emptySince = null
    deliver(ws, JSON.stringify({ type: 'joined', peers: others.map(o => o.peer), endsAt: room.createdAt + this.limits.callMaxMs }))
    this.tell({ type: 'peer', peer }, ws)
    await this.save(room)
    await this.ctx.storage.setAlarm(Math.min(now + SWEEP_MS, room.createdAt + this.limits.callMaxMs))
  }

  /** A socket is put out for silence. */
  private drop(ws: WebSocket, peer: string): void {
    this.finish(ws)
    shut(ws, 1001, 'silent')
    this.tell({ type: 'left', peer, gone: false }, ws)
  }

  /** Nobody may be left: the room's few minutes start. */
  private async emptied(except?: WebSocket): Promise<void> {
    if (this.seated(except).length) return
    const room = await this.read()
    if (!room || this.seated(except).length) return
    const now = Date.now()
    room.emptySince = now
    await this.save(room)
    await this.ctx.storage.setAlarm(Math.min(now + this.limits.callIdleMs, room.createdAt + this.limits.callMaxMs))
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const who = attached(ws)
    if (!who || who.done) return
    if (typeof data !== 'string' || data.length > this.limits.signal + 256) return
    const now = Date.now()
    const fresh = now - who.windowStart >= 60_000
    const count = fresh ? 1 : who.windowCount + 1
    ws.serializeAttachment({ ...who, at: now, windowStart: fresh ? now : who.windowStart, windowCount: count } satisfies Attached)
    if (count > this.limits.signalsPerMinute) {
      // Said once a minute, and the rest dropped.
      if (count === this.limits.signalsPerMinute + 1) deliver(ws, JSON.stringify({ type: 'error', error: 'rate_limited' }))
      return
    }
    let frame: { type?: unknown; secret?: unknown; peer?: unknown; resume?: unknown; to?: unknown; data?: unknown }
    try {
      frame = JSON.parse(data)
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    if (!who.peer) return frame.type === 'join' ? this.join(ws, frame) : shut(ws, CLOSE_PROTOCOL, 'join first')
    if (frame.type === 'signal' && isToken(frame.data, 1, this.limits.signal)) {
      const to = this.seated(ws).find(o => o.peer === frame.to)
      // Who sent it is the relay's word, not the sender's.
      if (to) deliver(to.ws, JSON.stringify({ type: 'signal', from: who.peer, data: frame.data }))
    }
    if (frame.type === 'leave') {
      this.finish(ws)
      this.tell({ type: 'left', peer: who.peer, gone: true }, ws)
      shut(ws, 1000, 'left')
      await this.emptied(ws)
    }
  }

  /** A socket that went without a word: the others are told, and keep their connection to it while it works. */
  private async went(ws: WebSocket): Promise<void> {
    const who = attached(ws)
    if (!who?.peer || who.done) return
    this.finish(ws)
    if (!this.seated(ws).some(o => o.peer === who.peer)) this.tell({ type: 'left', peer: who.peer, gone: false }, ws)
    await this.emptied(ws)
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    shut(ws, 1000, 'closed')
    await this.went(ws)
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    shut(ws, 1011, 'failed')
    await this.went(ws)
  }

  override async alarm(): Promise<void> {
    const room = await this.read()
    if (!room) return
    const now = Date.now()
    const ends = room.createdAt + this.limits.callMaxMs
    if (now >= ends) return this.expire(room)
    for (const { ws, peer } of this.seated()) if (now - this.heard(ws) >= SILENT_MS) this.drop(ws, peer)
    for (const ws of this.waiting())
      if (now - this.heard(ws) >= WAITING_MS) shut(ws, CLOSE_PROTOCOL, 'join first')
    const occupied = this.seated().length > 0
    if (!occupied) {
      room.emptySince ??= now
      if (now - room.emptySince >= this.limits.callIdleMs) return this.expire(room)
    } else room.emptySince = null
    await this.save(room)
    const next = occupied ? now + SWEEP_MS : room.emptySince! + this.limits.callIdleMs
    await this.ctx.storage.setAlarm(Math.min(next, ends))
  }
}

const attached = (ws: WebSocket): Attached | null => ws.deserializeAttachment() as Attached | null

// A socket that is already going away takes neither a frame nor a second close.
function deliver(ws: WebSocket, frame: string): void {
  try {
    ws.send(frame)
  } catch {}
}

function shut(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason)
  } catch {}
}
