// One channel. Members hold their own tokens, the relay stamps each message with the sender's member id, and a
// message is deleted once every recipient has acknowledged it (or after the time limit). Whoever holds the channel's
// invite code may join, until the creator's computer is given a new one; only the hash of its secret is kept. Sockets
// hibernate: the object sleeps while they stay connected, and pings are answered without waking it. The channel also
// keeps which of its calls are open (call.ts), apart from its messages: an older plugin, which knows nothing of
// calls, reads past them.
import { DurableObject } from 'cloudflare:workers'
import type { Call } from './call'
import { limits, type LimitVars, type Limits } from './limits'
import { bearer, fail, isToken, json, newRoomId, randomId, readJson, sha256 } from './util'

export type Env = LimitVars & {
  CHANNEL: DurableObjectNamespace<Channel>
  CALL: DurableObjectNamespace<Call>
  REQUEST_LIMIT: RateLimit
  PARLEY_CREATE_KEY?: string
  /** Marks the channel ids this relay made (util.ts). */
  PARLEY_ID_KEY?: string
}

/** Close codes the helper reads: stop, do not reconnect. */
const CLOSE_NOT_A_MEMBER = 4001
const CLOSE_CHANNEL_CLOSED = 4003

/** The tag of a refused socket; member ids are twelve characters. */
const REFUSED = 'refused'

/** How many messages one poll returns; the caller pages with `after`. Twenty full messages stay under 1 MB. */
const PAGE = 20

/** A socket counts as connected while its pings are recent: the helper sends one every 20 seconds. */
const SOCKET_HEARD_MS = 60_000
/** A member without a socket counts as connected while its 5-second checks are recent. */
const POLL_HEARD_MS = 15_000
/** `readyState` of a socket that is neither going nor gone. */
const OPEN = 1
/** How long until a call's room that could not be reached is asked again to end. */
const RETRY_MS = 5_000

type Attached = { member: string; at?: number }
type Member = { id: string; creator: boolean }
type Change = 'joined' | 'left' | 'removed'
type Stored = { seq: number; msg_id: string; sender: string; at: number; body: string }
/** One open call: its room, who started it and when, and what they sealed for the other members. */
type OpenCall = { room: string; from: string; at: number; body: string }

/** A call's room to be ended, and when to stop asking it. */
type Ending = { room: string; until: number }

type NewMember = { memberId: string; token: string; hash: string }

/** The relay keeps only the token's hash. */
async function newMember(): Promise<NewMember> {
  const token = randomId(32)
  return { memberId: randomId(9), token, hash: await sha256(token) }
}

/** The part of an invite code the relay checks: 96 random bits, of which it keeps the hash. */
async function newSecret(): Promise<{ secret: string; hash: string }> {
  const secret = randomId(12)
  return { secret, hash: await sha256(secret) }
}

const wire = (row: Stored) => ({ seq: row.seq, id: row.msg_id, from: row.sender, at: row.at, body: row.body })

export class Channel extends DurableObject<Env> {
  private limits: Limits
  /** When each member last checked. In memory only: members who check every few seconds keep the object awake. */
  private checked = new Map<string, number>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.limits = limits(env)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]): T[] {
    return this.ctx.storage.sql.exec<T>(query, ...values).toArray()
  }

  /**
   * A request for a channel that was never created writes nothing, so it costs no storage. One made before channels
   * had a code has no `code` table and counts as closed.
   */
  private exists(): boolean {
    return this.rows(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('members', 'code')`).length === 2
  }

  /** The channel and its first code are made together, so there is never a channel without one. */
  async create(card: string): Promise<{ memberId: string; token: string; secret: string }> {
    const member = await newMember()
    const code = await newSecret()
    this.ctx.storage.sql.exec(`
      CREATE TABLE members (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, card TEXT NOT NULL,
        creator INTEGER NOT NULL, joined_at INTEGER NOT NULL, window_start INTEGER NOT NULL DEFAULT 0,
        window_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE code (hash TEXT NOT NULL);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, msg_id TEXT NOT NULL,
        at INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE (sender, msg_id));
      CREATE TABLE pending (member TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (member, seq));
    `)
    this.rows('INSERT INTO code (hash) VALUES (?)', code.hash)
    this.addMember(member, card, true)
    return { memberId: member.memberId, token: member.token, secret: code.secret }
  }

  private addMember(member: NewMember, card: string, creator: boolean): void {
    this.rows(
      'INSERT INTO members (id, token_hash, card, creator, joined_at) VALUES (?, ?, ?, ?, ?)',
      member.memberId,
      member.hash,
      card,
      creator ? 1 : 0,
      Date.now(),
    )
  }

  private async memberFor(token: string): Promise<Member | null> {
    if (!token) return null
    const [row] = this.rows<{ id: string; creator: number }>(
      'SELECT id, creator FROM members WHERE token_hash = ?',
      await sha256(token),
    )
    return row ? { id: row.id, creator: row.creator === 1 } : null
  }

  private isMember(id: string): boolean {
    return this.rows('SELECT 1 FROM members WHERE id = ?', id).length > 0
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const [, , , , what, which] = url.pathname.split('/')
    const method = request.method
    if (what === 'socket') return this.socket(request)
    if (!this.exists()) return fail(404, 'no_channel')

    if (what === 'join' && method === 'POST') return this.join(request)

    const me = await this.memberFor(bearer(request))
    if (!me) return fail(401, 'not_a_member')

    if (what === 'messages' && method === 'POST') {
      const body = await readJson(request, this.limits.body + 1024)
      if (!body) return fail(413, 'too_large')
      const sent = await this.send(me.id, body.id, body.body)
      return 'error' in sent ? fail(sent.status, sent.error) : json(sent)
    }
    if (what === 'messages' && method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const messages = this.pendingFor(me.id, Number.isFinite(after) ? after : 0, PAGE)
      this.checked.set(me.id, Date.now())
      // Calls go with the answer only where one was ever made, so that a channel without stays as it was.
      const calls = this.hasCalls() ? { calls: this.calls() } : {}
      return json({ messages, more: messages.length === PAGE, members: this.memberIds(), online: this.online(), ...calls })
    }
    if (what === 'calls' && method === 'POST') {
      const body = await readJson(request, 4096)
      if (!body) return fail(400, 'bad_request')
      const started = await this.startCall(me.id, body.hash, body.body)
      return 'error' in started ? fail(started.status, started.error) : json(started)
    }
    if (what === 'acks' && method === 'POST') {
      const body = await readJson(request, 16_384)
      if (!body || !Array.isArray(body.seqs)) return fail(400, 'bad_request')
      this.ack(me.id, body.seqs)
      return json({ ok: true })
    }
    if (what === 'members' && method === 'GET') {
      const members = this.rows<{ id: string; card: string; creator: number }>(
        'SELECT id, card, creator FROM members ORDER BY joined_at, id',
      )
      return json({
        me: me.id,
        members: members.map(m => ({ id: m.id, card: m.card, creator: m.creator === 1 })),
        online: this.online(),
      })
    }
    if (what === 'members' && method === 'DELETE' && which) {
      if (which !== me.id && !me.creator) return fail(403, 'not_creator')
      // The creator leaving would leave nobody able to invite or remove: closing the channel is the way out.
      if (which === me.id && me.creator) return fail(400, 'creator_closes')
      // One put out must not walk back in: the code is replaced in the same step, with nothing awaited between.
      const code = which === me.id ? null : await newSecret()
      if (!this.isMember(which)) return fail(404, 'no_member')
      this.remove(which)
      if (code) this.rows('UPDATE code SET hash = ?', code.hash)
      this.tell(code ? 'removed' : 'left', which)
      // One put out may hold the way into a call that is on: every call ends, and a new one is started without them.
      if (code) await this.endCalls()
      return json(code ? { ok: true, secret: code.secret } : { ok: true })
    }

    // Everything below changes who may be in the channel.
    if (!me.creator) return fail(403, 'not_creator')
    if (what === 'code' && method === 'POST') {
      const code = await newSecret()
      this.rows('UPDATE code SET hash = ?', code.hash)
      return json({ secret: code.secret })
    }
    if (what === 'all' && method === 'DELETE') {
      await this.close()
      return json({ ok: true })
    }
    return fail(404, 'not_found')
  }

  /** The code's secret is traded for a member's own token, for as long as the code stands. */
  private async join(request: Request): Promise<Response> {
    const body = await readJson(request, 4096)
    if (!body || !isToken(body.secret, 16, 16) || !isToken(body.card, 1, this.limits.card)) return fail(400, 'bad_request')
    const hash = await sha256(body.secret)
    // Everything awaited is done first: from the lookup to the insert nothing else runs, so joins cannot pass the
    // member limit together, or get in on a code that has just been replaced.
    const member = await newMember()
    if (!this.rows('SELECT 1 FROM code WHERE hash = ?', hash).length) return fail(403, 'bad_code')
    if (this.rows('SELECT 1 FROM members').length >= this.limits.members) return fail(409, 'channel_full')
    this.addMember(member, body.card, false)
    this.tell('joined', member.memberId)
    return json({ memberId: member.memberId, token: member.token })
  }

  private async send(
    sender: string,
    id: unknown,
    body: unknown,
  ): Promise<{ id: string; recipients: number } | { error: string; status: number }> {
    if (!isToken(id, 8, 64)) return { status: 400, error: 'bad_request' }
    if (typeof body !== 'string' || body.length > this.limits.body) return { status: 413, error: 'too_large' }
    if (!isToken(body, 1, this.limits.body)) return { status: 400, error: 'bad_request' }

    // The same id again is the same message sent again: accepted, not stored twice, not counted.
    const [known] = this.rows<{ seq: number }>('SELECT seq FROM messages WHERE sender = ? AND msg_id = ?', sender, id)
    if (known) return { id, recipients: this.rows('SELECT 1 FROM pending WHERE seq = ?', known.seq).length }

    const now = Date.now()
    const count = this.minute(sender, now)
    if ('error' in count) return count

    const recipients = this.rows<{ id: string }>('SELECT id FROM members WHERE id != ?', sender)
    if (recipients.length === 0) return { id, recipients: 0 }
    this.expire(now)
    if (this.rows('SELECT 1 FROM messages').length >= this.limits.stored) return { status: 409, error: 'channel_backlog_full' }

    count.spend()
    const [row] = this.rows<{ seq: number }>(
      'INSERT INTO messages (sender, msg_id, at, body) VALUES (?, ?, ?, ?) RETURNING seq',
      sender,
      id,
      now,
      body,
    )
    for (const member of recipients) this.rows('INSERT INTO pending (member, seq) VALUES (?, ?)', member.id, row.seq)

    const push = JSON.stringify({ type: 'message', ...wire({ seq: row.seq, msg_id: id, sender, at: now, body }) })
    for (const member of recipients) for (const ws of this.ctx.getWebSockets(member.id)) deliver(ws, push)

    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + this.limits.ttlMs)
    return { id, recipients: recipients.length }
  }

  /** Whether a member may send one more this minute, and what counts it. */
  private minute(sender: string, now: number): { spend: () => void } | { error: string; status: number } {
    const [rate] = this.rows<{ window_start: number; window_count: number }>(
      'SELECT window_start, window_count FROM members WHERE id = ?',
      sender,
    )
    // Removed while the request was still arriving.
    if (!rate) return { status: 401, error: 'not_a_member' }
    const fresh = now - rate.window_start >= 60_000
    if (!fresh && rate.window_count >= this.limits.perMinute) return { status: 429, error: 'rate_limited' }
    return {
      spend: () => {
        this.rows(
          'UPDATE members SET window_start = ?, window_count = ? WHERE id = ?',
          fresh ? now : rate.window_start,
          fresh ? 1 : rate.window_count + 1,
          sender,
        )
      },
    }
  }

  private hasTable(name: string): boolean {
    return this.rows(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, name).length > 0
  }

  private hasCalls(): boolean {
    return this.hasTable('calls')
  }

  private calls(): OpenCall[] {
    if (!this.hasCalls()) return []
    // The age limit again here, for a room that could not say it had ended.
    return this.rows<OpenCall>(
      'SELECT room, sender AS "from", at, body FROM calls WHERE at > ? ORDER BY at, room',
      Date.now() - this.limits.callMaxMs,
    )
  }

  /** The whole list, so that one frame is enough to say which calls are on and which are over. */
  private tellCalls(): void {
    // The channel may have been closed while a room was being asked for something.
    if (this.exists()) this.broadcast(JSON.stringify({ type: 'calls', calls: this.calls() }))
  }

  /**
   * Makes a room for a member. The caller keeps the room's secret, of which the relay is given the hash, and seals it,
   * with a key the relay never gets, for the other members.
   */
  private async startCall(
    sender: string,
    hash: unknown,
    body: unknown,
  ): Promise<{ room: string } | { error: string; status: number }> {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || !isToken(body, 1, this.limits.callBody))
      return { status: 400, error: 'bad_request' }
    const room = await newRoomId(this.env.PARLEY_ID_KEY!)
    // From the count to the insert nothing is awaited, so that no two starts pass the limit together.
    const now = Date.now()
    const count = this.minute(sender, now)
    if ('error' in count) return count
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS calls (room TEXT PRIMARY KEY, sender TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)')
    this.rows('DELETE FROM calls WHERE at <= ?', now - this.limits.callMaxMs)
    if (this.rows('SELECT 1 FROM calls').length >= this.limits.calls) return { status: 409, error: 'call_limit' }
    count.spend()
    this.rows('INSERT INTO calls (room, sender, at, body) VALUES (?, ?, ?, ?)', room, sender, now, body)
    try {
      await this.env.CALL.get(this.env.CALL.idFromName(room)).open(room, this.ctx.id.toString(), hash)
    } catch (error) {
      this.rows('DELETE FROM calls WHERE room = ?', room)
      throw error
    }
    this.tellCalls()
    return { room }
  }

  /** A room's own word that it has ended. */
  async callEnded(room: string): Promise<void> {
    if (!this.exists() || !this.hasCalls()) return
    this.rows('DELETE FROM calls WHERE room = ?', room)
    this.tellCalls()
  }

  private openRooms(): string[] {
    return this.hasCalls() ? this.rows<{ room: string }>('SELECT room FROM calls').map(row => row.room) : []
  }

  /** Rooms taken off the list that have not yet said they ended. */
  private endingRooms(): Ending[] {
    if (!this.hasTable('ending')) return []
    this.timeEnding()
    return this.rows<Ending>('SELECT room, until FROM ending')
  }

  /** A table made before rooms were given up on has no time on its rows: they get theirs from now. */
  private timeEnding(): void {
    if (!this.rows(`SELECT name FROM sqlite_master WHERE name = 'ending' AND sql LIKE '%until%'`).length)
      this.ctx.storage.sql.exec('ALTER TABLE ending ADD COLUMN until INTEGER')
    this.rows('UPDATE ending SET until = ? WHERE until IS NULL', Date.now() + this.limits.callMaxMs)
  }

  /** A room to be ended from now on. It is asked for as long as a call may last, by when it lets nobody in. */
  private toAsk(room: string): Ending {
    return { room, until: Date.now() + this.limits.callMaxMs }
  }

  /** Writes rooms down as ones to end. Nothing is awaited, so it is one step with what takes them off the list. */
  private toEnd(rooms: Ending[]): void {
    if (!rooms.length) return
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS ending (room TEXT PRIMARY KEY, until INTEGER)')
    this.timeEnding()
    for (const { room, until } of rooms) this.rows('INSERT OR IGNORE INTO ending (room, until) VALUES (?, ?)', room, until)
  }

  /**
   * Asks each room that is to end. One that cannot be reached stays written down and the alarm asks it again, since
   * whoever was put out may hold the way into it, until its time is past.
   */
  private async endWritten(): Promise<void> {
    if (!this.hasTable('ending')) return
    this.timeEnding()
    this.rows('DELETE FROM ending WHERE until <= ?', Date.now())
    const ended = await Promise.all(
      this.endingRooms().map(async ({ room }) => {
        // Caught here also where it cannot even be asked, as with no binding: the alarm has other work after this.
        try {
          await this.env.CALL.get(this.env.CALL.idFromName(room)).end()
          return room
        } catch {
          return null
        }
      }),
    )
    // The channel may have been closed while a room was being asked.
    if (!this.hasTable('ending')) return
    for (const room of ended) if (room) this.rows('DELETE FROM ending WHERE room = ?', room)
    if (this.endingRooms().length) return this.wakeBy(Date.now() + RETRY_MS)
    // A closed channel keeps nothing.
    if (!this.exists()) await this.ctx.storage.deleteAll()
  }

  /** The alarm at this time, or left where it is set for sooner. */
  private async wakeBy(at: number): Promise<void> {
    const set = await this.ctx.storage.getAlarm()
    if (set === null || at < set) await this.ctx.storage.setAlarm(at)
  }

  private async endCalls(): Promise<void> {
    const rooms = this.openRooms()
    if (rooms.length) {
      this.toEnd(rooms.map(room => this.toAsk(room)))
      this.rows('DELETE FROM calls')
      this.tellCalls()
    }
    await this.endWritten()
  }

  private memberIds(): string[] {
    return this.rows<{ id: string }>('SELECT id FROM members ORDER BY joined_at, id').map(row => row.id)
  }

  /** Who is connected now, worked out when asked: nothing runs to keep it. `gone` is a socket on its way out. */
  private online(gone?: WebSocket): string[] {
    const now = Date.now()
    const here = new Set<string>()
    for (const ws of this.ctx.getWebSockets()) {
      const attached = ws.deserializeAttachment() as Attached | null
      if (!attached || ws === gone || ws.readyState !== OPEN) continue
      const heard = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? attached.at ?? 0
      if (now - heard < SOCKET_HEARD_MS) here.add(attached.member)
    }
    for (const [member, at] of this.checked) if (now - at < POLL_HEARD_MS) here.add(member)
    return this.memberIds().filter(id => here.has(id))
  }

  /** Who is in the channel and who is connected, by id alone: names stay in the sealed cards. */
  private membersFrame(change?: { change: Change; member: string }, gone?: WebSocket): string {
    return JSON.stringify({ type: 'members', members: this.memberIds(), online: this.online(gone), ...change })
  }

  private broadcast(frame: string, except?: WebSocket): void {
    const members = new Set(this.memberIds())
    for (const ws of this.ctx.getWebSockets()) {
      const attached = ws.deserializeAttachment() as Attached | null
      // A refused socket has no attachment, and one just removed is no longer listed.
      if (ws !== except && attached && members.has(attached.member)) deliver(ws, frame)
    }
  }

  /** Told to members who are connected. The others get the list when they next connect or check. */
  private tell(change: Change, member: string): void {
    this.broadcast(this.membersFrame({ change, member }))
  }

  /** A member's socket went: the object is awake for its going, and says who is left. */
  private went(ws: WebSocket): void {
    const attached = ws.deserializeAttachment() as Attached | null
    if (attached && this.exists() && this.isMember(attached.member)) this.broadcast(this.membersFrame(undefined, ws), ws)
  }

  private pendingFor(member: string, after: number, limit: number) {
    return this.rows<Stored>(
      `SELECT m.seq, m.msg_id, m.sender, m.at, m.body FROM pending p JOIN messages m ON m.seq = p.seq
       WHERE p.member = ? AND m.seq > ? AND m.at > ? ORDER BY m.seq LIMIT ?`,
      member,
      after,
      Date.now() - this.limits.ttlMs,
      limit,
    ).map(wire)
  }

  private ack(member: string, seqs: unknown[]): void {
    for (const seq of seqs.slice(0, this.limits.stored)) {
      if (typeof seq !== 'number' || !Number.isInteger(seq)) continue
      this.rows('DELETE FROM pending WHERE member = ? AND seq = ?', member, seq)
      this.rows('DELETE FROM messages WHERE seq = ? AND NOT EXISTS (SELECT 1 FROM pending WHERE seq = ?)', seq, seq)
    }
  }

  /** A removed member's token stops working, their sockets close, and nothing they sent is delivered afterwards. */
  private remove(member: string): void {
    this.rows('DELETE FROM members WHERE id = ?', member)
    this.rows('DELETE FROM pending WHERE member = ? OR seq IN (SELECT seq FROM messages WHERE sender = ?)', member, member)
    this.rows('DELETE FROM messages WHERE sender = ? OR NOT EXISTS (SELECT 1 FROM pending WHERE pending.seq = messages.seq)', member)
    for (const ws of this.ctx.getWebSockets(member)) shut(ws, CLOSE_NOT_A_MEMBER, 'not a member')
  }

  private async close(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) shut(ws, CLOSE_CHANNEL_CLOSED, 'channel closed')
    // Those already being asked keep the time they had.
    const rooms = [...this.endingRooms(), ...this.openRooms().map(room => this.toAsk(room))]
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    // After the channel is gone, so that nothing gets in while its calls are being ended.
    this.toEnd(rooms)
    await this.endWritten()
  }

  private expire(now: number): void {
    const before = now - this.limits.ttlMs
    this.rows('DELETE FROM pending WHERE seq IN (SELECT seq FROM messages WHERE at <= ?)', before)
    this.rows('DELETE FROM messages WHERE at <= ?', before)
  }

  override async alarm(): Promise<void> {
    await this.endWritten()
    // Also for a channel from before codes: what it still holds expires like any other.
    if (!this.hasTable('messages')) return
    this.expire(Date.now())
    const [oldest] = this.rows<{ at: number | null }>('SELECT MIN(at) AS at FROM messages')
    // Not past the next time a room is to be asked.
    if (oldest?.at != null) await this.wakeBy(oldest.at + this.limits.ttlMs)
  }

  /** A refusal is told over an opened socket, because a client cannot read the status of a refused upgrade. */
  private async socket(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return fail(426, 'upgrade_required')
    const { 0: client, 1: server } = new WebSocketPair()
    const me = this.exists() ? await this.memberFor(bearer(request)) : null
    if (!me) {
      // Accepted like a member's, never with server.accept(): a stranger need not answer the close, and an accepted
      // socket of that kind would keep this object in memory, billed, for as long as they held on. It gets no member
      // attachment, and a tag no member id can be.
      this.ctx.acceptWebSocket(server, [REFUSED])
      if (this.exists()) shut(server, CLOSE_NOT_A_MEMBER, 'not a member')
      else shut(server, CLOSE_CHANNEL_CLOSED, 'channel closed')
      return new Response(null, { status: 101, webSocket: client })
    }
    const open = this.ctx.getWebSockets(me.id)
    for (const old of open.slice(0, Math.max(0, open.length - this.limits.sockets + 1))) shut(old, 1000, 'replaced')
    this.ctx.acceptWebSocket(server, [me.id])
    server.serializeAttachment({ member: me.id, at: Date.now() } satisfies Attached)
    // Before the messages, so that a new member is known by the time their first one is read.
    deliver(server, this.membersFrame())
    this.broadcast(this.membersFrame(), server)
    // After the members, by whose names a call is announced. An older helper passes over a frame it does not know.
    if (this.hasCalls()) deliver(server, JSON.stringify({ type: 'calls', calls: this.calls() }))
    for (const message of this.pendingFor(me.id, 0, this.limits.stored)) {
      deliver(server, JSON.stringify({ type: 'message', ...message }))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const attached = ws.deserializeAttachment() as { member: string } | null
    // A refused socket that goes on talking.
    if (!attached) return shut(ws, CLOSE_NOT_A_MEMBER, 'not a member')
    if (typeof data !== 'string' || data.length > this.limits.body + 1024) return
    const { member } = attached
    if (!this.exists() || !this.isMember(member)) return shut(ws, CLOSE_NOT_A_MEMBER, 'not a member')
    let frame: { type?: unknown; id?: unknown; body?: unknown; seqs?: unknown }
    try {
      frame = JSON.parse(data)
    } catch {
      return
    }
    if (frame.type === 'ack' && Array.isArray(frame.seqs)) this.ack(member, frame.seqs)
    if (frame.type === 'send') {
      const sent = await this.send(member, frame.id, frame.body)
      deliver(
        ws,
        JSON.stringify(
          'error' in sent ? { type: 'sent', id: frame.id, error: sent.error } : { type: 'sent', ...sent },
        ),
      )
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    shut(ws, 1000, 'closed')
    this.went(ws)
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    shut(ws, 1011, 'failed')
    this.went(ws)
  }
}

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
