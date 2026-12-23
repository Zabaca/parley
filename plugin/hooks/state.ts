// What one loaded copy of the mod holds in memory. A reload starts it empty, and the relay sends again whatever was
// not acknowledged.
import type { ChannelFile } from './files'

export type Incoming = {
  /** Channel id. */
  ch: string
  channel: string
  /** The relay's number for it, which is what an acknowledgement names. */
  seq: number
  /** `<sender>:<message id>`, the same on every redelivery. */
  key: string
  from: string
  name: string
  /** The sender as the person is shown them; what Claude reads takes `name`. */
  shown: string
  text: string
  /** Who the sender's session says wrote it: their claim, not proof. */
  by?: Author
  /** Its line in the chat. */
  line?: MessageLine
  /** What the person wrote to the channel that goes to Claude with it. */
  telling?: MessageLine[]
}

export type Author = 'person' | 'claude'

/** One message as the chat shows it. */
export type MessageLine = {
  kind: 'message'
  n: number
  at: number
  /** The sender's member id, this member's own for what left from here. */
  from: string
  by?: Author
  text: string
  /** The message id: a second try of one that went out is the same line. */
  id: string
  /** Nothing for one that went, or that Claude was given. */
  mark?: 'sending' | 'failed' | 'waiting' | 'moved' | 'dropped' | 'refused'
  why?: string
  /** One the person wrote, which Claude has since been shown. */
  told?: boolean
}

/** A join, a leave or a pause, as the chat shows it; `who` is a member id, named when drawn. */
export type EventLine = { kind: 'event'; n: number; at: number; who?: string; text: string }

/** Somebody started a call. The line holds no way in: that is in `run.calls`, while the call is open. */
export type CallLine = { kind: 'call'; n: number; at: number; from: string; room: string }

export type Line = MessageLine | EventLine | CallLine

/** A call that is open, with what lets one into it. In memory only, and drawn only when the person has no browser. */
export type OpenCall = { room: string; from: string; at: number; secret: string; key: string }

/** The panel's id. */
export const PANEL = 'parley-panel'

/** A message of this person's Claude that waits to be sent. In memory only: one that is lost was not sent. */
export type Draft = {
  n: number
  ch: string
  channel: string
  /** Exactly what is shown, and what is sent. */
  text: string
  /** The message id it goes under, the same for a second try, so that the relay stores it once. */
  id: string
}

export type SendAnswer = { recipients?: number; error?: string }

/** A card placed in the transcript. */
export type Card = { title: string; lines: string[] }

export const run = {
  dir: '',
  folder: '',
  relay: '',
  /** Tells this Claude Code process apart from others holding the same channel. */
  holder: '',
  booted: false,
  ticking: false,
  /** The session is ending: the timer must not take back what was just let go. */
  ended: false,
  /** Channels this session receives, with the last message number the relay has handed it. */
  live: new Map<string, { name: string; relay: string; token: string; cursor: number; down: boolean }>(),
  helper: {
    token: null as unknown,
    /** `off` until a channel needs it; `poll` when it cannot be had. */
    mode: 'off' as 'off' | 'starting' | 'socket' | 'poll',
    since: 0,
    restarts: 0,
    told: false,
  },
  /** Channels this person is leaving: the relay shutting their own socket is not news. */
  leaving: new Set<string>(),
  /** Messages of paused channels: shown, and not given to Claude. */
  held: [] as Incoming[],
  /** Channels paused here whose file does not say so: it is being written, or could not be. */
  paused: new Set<string>(),
  /** Of those, the ones it could not be written for. */
  unsaved: new Set<string>(),
  /** Channels last seen paused, so that a Resume pressed in another session is noticed. */
  seenPaused: new Set<string>(),
  /** Times Pause was pressed for each channel: a Resume pressed before the latest does nothing. */
  pauses: new Map<string, number>(),
  /** Members (`<channel>:<member>`) who left or were removed: nothing of theirs goes to Claude. */
  removed: new Set<string>(),
  /** Of those, the ones removed: their calls are not offered either, while one who left by choice can be joined. */
  putOut: new Set<string>(),
  /** Channels whose invite code was replaced and could not be saved: the file holds one that no longer works. */
  staleCode: new Set<string>(),
  pumping: false,
  /** Channels the runaway guard has paused. */
  guarded: new Set<string>(),
  queue: [] as Incoming[],
  /** The queued message being submitted, which can no longer be taken back. */
  inFlight: null as Incoming | null,
  /** The person stopped a turn: nothing can be submitted until their next input. */
  interrupted: false,
  /** Messages queued for Claude since the person last typed or pressed Resume. */
  delivered: 0,
  acks: new Map<string, Set<number>>(),
  /** Sends waiting for the helper to report the relay's answer, by message id. */
  sending: new Map<string, (answer: SendAnswer) => void>(),
  toolName: null as string | null,
  /**
   * The model is known to have the send tool's description, and the rules in it. A tool registered once the session is
   * talking reaches it only with the person's next prompt, not with a plugin's.
   */
  described: false,
  /** Keeps messages in the order they came while each one is read. */
  inbox: Promise.resolve() as Promise<unknown>,
  /** What the open pane is asking for. */
  pane: null as null | { kind: 'join'; me: string } | { kind: 'create-key'; channel: string; me: string },
  /** Each channel's file as last read, by path: what stands for it while it cannot be. */
  lastRead: new Map<string, ChannelFile>(),
  /** When each channel file that cannot be read was first found so, by path. */
  badSince: new Map<string, number>(),
  /** Replies that wait to be sent. */
  drafts: [] as Draft[],
  nextN: 1,
  /** Replies the person asked to see in full. */
  expanded: new Set<number>(),
  /** When a button was last acted on: a second click must not reach what moved under the pointer. */
  pressedAt: -Infinity,
  /** Which of the two brakes that was, if either. */
  pressedKind: undefined as 'pause' | 'resume' | undefined,
  /** What the last button did, shown in the panel. */
  said: '',
  /** The one channel it is about, under which alone it shows; empty for any. */
  saidFor: '',
  /** The channel the person is being asked whether to leave. */
  confirm: '',
  /** What Claude is told with the next prompt: what became of the replies it was told were not sent. */
  notes: [] as string[],
  /** Member ids last listed by the relay for a channel, when asked for the panel. */
  listed: new Map<string, string[]>(),
  /** Who the relay last said is connected to a channel. */
  online: new Map<string, Set<string>>(),
  /** Cards placed in the transcript, by their row's id. */
  cards: new Map<string, Card>(),
  /** The terminal says its window is not the one in use. */
  away: false,
  /** When the last notification was raised. */
  notifiedAt: -Infinity,
  /** What this session has seen of each channel. In memory only: message text is not written to disk. */
  history: new Map<string, Line[]>(),
  /** Channels whose oldest lines have been let go. */
  trimmed: new Set<string>(),
  nextLine: 1,
  /** Messages of others that arrived since the person last looked at the channel's chat. */
  unread: new Map<string, number>(),
  /** The channel the panel shows. */
  chat: '',
  view: 'chat' as 'chat' | 'settings',
  /** What the person has typed in each channel's box and not sent. */
  typed: new Map<string, string>(),
  /**
   * What each box was last drawn holding. It changes only when a box is drawn anew: redrawn on every key, a box would
   * take back what was typed while the drawing was made.
   */
  seeds: new Map<string, string>(),
  /** Counts boxes: a new number draws a new one. */
  box: 0,
  /** Long messages the person asked to see in full, by line. */
  unfolded: new Set<number>(),
  /** The key each site's focus ring is on, as the person left it; null on one of the engine's own stops. */
  ring: new Map<string, string | null>(),
  /** What each site's ring stopped on when it was last drawn. */
  drawn: new Map<string, string>(),
  /** The calls open on each channel this session receives, as the relay last listed them. */
  calls: new Map<string, OpenCall[]>(),
  /** The calls of each channel that already have their line in the chat. */
  seenCalls: new Map<string, Set<string>>(),
  /** Channels whose call is being made: a second press must not make a second. */
  calling: new Set<string>(),
  /** The call whose link is drawn under it, where no browser could be opened or the clipboard took nothing. */
  linkShown: '',
}
