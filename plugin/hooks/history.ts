// What the chat remembers: each channel's messages and events as this session saw them, in memory only. Nothing here
// is written to disk.
import { run, type Line, type MessageLine } from './state'

/** Lines kept for each channel. */
export const HISTORY_CAP = 200

function push(ch: string, line: Line): void {
  const lines = run.history.get(ch) ?? []
  lines.push(line)
  if (lines.length > HISTORY_CAP) {
    lines.splice(0, lines.length - HISTORY_CAP)
    run.trimmed.add(ch)
  }
  run.history.set(ch, lines)
}

/** A join, a leave or a pause. */
export function note(ch: string, at: number, text: string, who?: string): void {
  push(ch, { kind: 'event', n: run.nextLine++, at, who, text })
}

/** A call's line, once: false where it has one. */
export function noteCall(ch: string, at: number, from: string, room: string): boolean {
  const seen = run.seenCalls.get(ch) ?? new Set<string>()
  if (seen.has(room)) return false
  run.seenCalls.set(ch, seen.add(room))
  push(ch, { kind: 'call', n: run.nextLine++, at, from, room })
  return true
}

/** A message's line: the one it already has, where it was seen or tried before. */
export function record(ch: string, message: Omit<MessageLine, 'kind' | 'n'>): MessageLine {
  const same = run.history.get(ch)?.find(l => l.kind === 'message' && l.id === message.id && l.from === message.from)
  if (same) return same as MessageLine
  const line: MessageLine = { kind: 'message', n: run.nextLine++, ...message }
  push(ch, line)
  return line
}

export function unrecord(ch: string, id: string): void {
  run.history.set(
    ch,
    (run.history.get(ch) ?? []).filter(l => l.kind !== 'message' || l.id !== id),
  )
}

export function forgetHistory(ch: string): void {
  run.history.delete(ch)
  run.trimmed.delete(ch)
  run.unread.delete(ch)
  run.typed.delete(ch)
  run.seeds.delete(ch)
  run.seenCalls.delete(ch)
}

/** How much of what the person wrote goes to Claude with one message. */
const TOLD_LINES = 20
const TOLD_CHARS = 4000

/**
 * What the person wrote to the channel and Claude has not been shown: the latest of it, oldest first. What is too old
 * to go is settled here, so that it does not turn up later.
 */
export function untold(ch: string, me: string): MessageLine[] {
  const mine = (run.history.get(ch) ?? []).filter(
    (l): l is MessageLine => l.kind === 'message' && l.from === me && l.by === 'person' && !l.mark && !l.told,
  )
  const going: MessageLine[] = []
  let chars = 0
  for (const line of mine.reverse()) {
    chars += line.text.length
    if (going.length >= TOLD_LINES || (going.length && chars > TOLD_CHARS)) line.told = true
    else going.unshift(line)
  }
  return going
}
