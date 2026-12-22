// What Parley keeps on this machine, under the plugin's own data folder. `$.fs.write` makes files and folders that
// only their owner can read. Message text is never written here: the relay keeps a message until it is handled.
import type { CoreEngineInterface as Api } from 'claude-code'
import { LEASE_STALE_MS, REPLY_CHECK_DEFAULT } from './core'
import { run } from './state'

export type ChannelFile = {
  /**
   * 2 for a channel made or joined when joining is the consent to its members' messages. One without it is from
   * before that, and is not received.
   */
  v?: 2
  id: string
  /** This person's name for the channel. */
  name: string
  relay: string
  memberId: string
  token: string
  key: string
  creator: boolean
  /** The project folder whose sessions receive it. */
  folder: string
  /** This person's name in the channel. */
  me: string
  /** Member id to the name first seen for it: a member cannot rename themselves into someone else later. */
  names: Record<string, string>
  /** The person paused it: nothing from it reaches Claude until they resume it. */
  paused?: boolean
  /** The creator's: the invite code as it stands, and the seed the next one carries. */
  code?: string
  seed?: string
  /** Set when the relay no longer knows this member. */
  gone?: boolean
  /** Member ids when the relay last listed them: joining and leaving are told by how it changes. */
  roster?: string[]
}

export const isCurrent = (channel: ChannelFile): boolean => channel.v === 2

export async function dataDir($: Api): Promise<string> {
  const chosen = await $.env.get('PARLEY_HOME')
  if (chosen) return chosen
  const env = await $.process.hookEnv()
  return env.CLAUDE_PLUGIN_DATA!
}

export async function readJson<T>($: Api, path: string): Promise<T | null> {
  try {
    return JSON.parse(await $.fs.read(path)) as T
  } catch {
    return null
  }
}

export function writeJson($: Api, path: string, value: unknown): Promise<void> {
  return $.fs.write(path, JSON.stringify(value, null, 1))
}

export async function remove($: Api, path: string): Promise<void> {
  try {
    await $.fs.remove(path)
  } catch {}
}

export const channelPath = (dir: string, id: string): string => `${dir}/channels/${id}.json`

export type Channels = {
  /** By name. One whose file cannot be read just now is here as it was last read. */
  channels: ChannelFile[]
  /** The ids of channels whose file is there and could not be read: it is being written, or is damaged. */
  unreadable: string[]
  /** Those of them that have stayed so: damaged, not being written. */
  stuck: string[]
}

/** A file unreadable for this long is not one that is being written. */
const STUCK_MS = 10_000

export async function isStuck($: Api, path: string): Promise<boolean> {
  const since = run.badSince.get(path)
  return since !== undefined && (await $.clock.now()) - since >= STUCK_MS
}

/** A channel is gone only when its file is: a write is not one step, so a file read during one holds part of it. */
export async function listChannels($: Api, dir: string): Promise<Channels> {
  const channels: ChannelFile[] = []
  const unreadable: string[] = []
  const stuck: string[] = []
  let entries: { name: string }[]
  try {
    entries = await $.fs.list(`${dir}/channels`)
  } catch {
    return { channels, unreadable, stuck }
  }
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue
    const path = `${dir}/channels/${entry.name}`
    let channel = await readJson<ChannelFile>($, path)
    if (channel?.id) {
      run.lastRead.set(path, channel)
      run.badSince.delete(path)
    } else {
      // Removed since it was listed.
      if (!(await $.fs.exists(path))) continue
      const id = entry.name.slice(0, -'.json'.length)
      unreadable.push(id)
      if (!run.badSince.has(path)) run.badSince.set(path, await $.clock.now())
      if (await isStuck($, path)) stuck.push(id)
      channel = run.lastRead.get(path) ?? null
    }
    if (channel) channels.push(channel)
  }
  return { channels: channels.sort((a, b) => a.name.localeCompare(b.name)), unreadable, stuck }
}

/** A channel's file as it is now, or why there is none to act on. */
export async function readChannel($: Api, dir: string, id: string): Promise<ChannelFile | 'gone' | 'unreadable'> {
  const path = channelPath(dir, id)
  const channel = await readJson<ChannelFile>($, path)
  if (channel) return channel
  return (await $.fs.exists(path)) ? 'unreadable' : 'gone'
}

/**
 * Whether Claude's messages wait for the person before they are sent. A setting that is there and cannot be read
 * means they wait: the person may have asked for that.
 */
export async function replyCheckOn($: Api, dir: string): Promise<boolean> {
  const path = `${dir}/settings.json`
  if (!(await $.fs.exists(path))) return REPLY_CHECK_DEFAULT
  const chosen = (await readJson<{ replyCheck?: unknown }>($, path))?.replyCheck
  return typeof chosen === 'boolean' ? chosen : true
}

export function setReplyCheck($: Api, dir: string, replyCheck: boolean): Promise<void> {
  return writeJson($, `${dir}/settings.json`, { replyCheck })
}

/**
 * Changes a channel's file without losing a change another session makes at the same moment. Null where it was not
 * changed.
 */
export async function updateChannel(
  $: Api,
  dir: string,
  id: string,
  change: (channel: ChannelFile) => void,
): Promise<ChannelFile | null> {
  const path = channelPath(dir, id)
  for (let attempt = 0; attempt < 5; attempt++) {
    let version: number
    let channel: ChannelFile
    try {
      version = (await $.fs.stat(path)).version!
      channel = JSON.parse(await $.fs.read(path)) as ChannelFile
    } catch {
      return null
    }
    change(channel)
    try {
      const written = await $.fs.write(path, JSON.stringify(channel, null, 1), { ifVersion: version })
      if (written.isSet) return channel
    } catch {
      return null
    }
  }
  return null
}

/** The ids of messages already submitted, newest last: what a redelivery is recognised by. */
export async function readSeen($: Api, dir: string, id: string): Promise<string[]> {
  return (await readJson<string[]>($, `${dir}/seen/${id}.json`)) ?? []
}

export async function addSeen($: Api, dir: string, id: string, key: string): Promise<void> {
  const seen = await readSeen($, dir, id)
  await writeJson($, `${dir}/seen/${id}.json`, [...seen.filter(k => k !== key), key].slice(-1000))
}

/**
 * One session at a time receives a channel, or two Claudes would answer the same message. The holder renews every
 * few seconds; another takes over when the renewals stop.
 */
export async function claimLease($: Api, dir: string, id: string, holder: string, take = false): Promise<boolean> {
  const path = `${dir}/leases/${id}.json`
  const now = await $.clock.now()
  let version = 0
  try {
    version = (await $.fs.stat(path)).version!
  } catch {}
  const current = version ? await readJson<{ by: string; at: number }>($, path) : null
  // One that cannot be read is being written by its holder.
  if (!take && version && !current) return false
  if (!take && current && current.by !== holder && now - current.at < LEASE_STALE_MS) return false
  const written = await $.fs.write(path, JSON.stringify({ by: holder, at: now }), { ifVersion: version })
  return written.isSet
}

export async function releaseLease($: Api, dir: string, id: string, holder: string): Promise<void> {
  const path = `${dir}/leases/${id}.json`
  const current = await readJson<{ by: string }>($, path)
  if (current?.by === holder) await writeJson($, path, { by: holder, at: 0 })
}

export async function forgetChannel($: Api, dir: string, channel: ChannelFile): Promise<void> {
  await remove($, channelPath(dir, channel.id))
  await remove($, `${dir}/seen/${channel.id}.json`)
  await remove($, `${dir}/leases/${channel.id}.json`)
}
