import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'
import type { DDEvent, DDUidFootprint } from './dd-events.ts'
import type { Feed } from './live-feed-store.ts'
import { emoteUrl } from './live-danmaku.ts'

type WatchProfile = { name?: string; avatar?: string; time: number }
export type UidBank = ReturnType<typeof useUidBank>

function nameOf(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 64) || undefined : undefined
}

// Only the existing highlightUids preference is synced. Keep display hints on
// this device, scoped to the same identity as the event stream.
export function useUidBank(
  owner: Accessor<string | undefined>,
  uids: Accessor<readonly string[]>,
  lookup: (uid: string, signal: AbortSignal) => Promise<DDUidFootprint | undefined>,
) {
  const [profiles, setProfiles] = createSignal(new Map<string, WatchProfile>())
  const [recent, setRecent] = createSignal(new Set<string>())
  const timers = new Map<string, number>()
  const membership = createMemo(() => uids().join(','))
  let account: string | undefined
  let watching = new Set<string>()
  let people = new Map<string, WatchProfile>()
  let latest: Feed | undefined
  let lastRemoved: { uid: string; person: WatchProfile } | undefined
  const seen = new Set<string>()
  const checkedAt = new Map<string, number>()
  const dirty = new Set<string>()

  function key(uid: string) {
    return `openvup-dd:uid-profile:${account}:${uid}`
  }

  function remember(uid: string, sender: unknown, face: unknown, time: number) {
    if (!watching.has(uid) || !account || !Number.isFinite(time)) return
    const before = people.get(uid)
    const older = before && before.time >= time
    const name = (older && before.name) || nameOf(sender) || before?.name
    const avatar = (older && before.avatar) || emoteUrl(face) || before?.avatar
    if (!name && !avatar) return
    if (before && before.name === name && before.avatar === avatar) {
      before.time = Math.max(time, before.time)
      return
    }
    const person = { name, avatar, time: Math.max(before?.time ?? 0, time) }
    people.set(uid, person)
    dirty.add(uid)
  }

  function publish() {
    if (!dirty.size) return
    setProfiles(new Map(people))
    for (const uid of dirty) {
      try { localStorage.setItem(key(uid), JSON.stringify(people.get(uid))) } catch { /* Session-only hints. */ }
    }
    dirty.clear()
  }

  function forgetHit(uid: string) {
    window.clearTimeout(timers.get(uid))
    timers.delete(uid)
    setRecent(new Set(timers.keys()))
  }

  function hit(uid: string) {
    window.clearTimeout(timers.get(uid))
    timers.set(uid, window.setTimeout(() => forgetHit(uid), 1800))
    setRecent(new Set(timers.keys()))
  }
  onCleanup(() => { for (const timer of timers.values()) window.clearTimeout(timer) })

  createEffect(() => [owner(), membership()] as const, ([identity, list]) => {
    if (identity !== account) {
      people = new Map()
      watching.clear()
      latest = undefined
      lastRemoved = undefined
      seen.clear()
      checkedAt.clear()
      account = identity
      for (const uid of timers.keys()) forgetHit(uid)
    }
    const next = new Set(identity && list ? list.split(',') : [])
    for (const uid of watching) {
      if (next.has(uid)) continue
      const person = people.get(uid)
      if (person && watching.size === next.size + 1) lastRemoved = { uid, person }
      people.delete(uid)
      checkedAt.delete(uid)
      forgetHit(uid)
      try { localStorage.removeItem(key(uid)) } catch { /* No storage. */ }
    }
    for (const uid of next) {
      if (watching.has(uid)) continue
      if (lastRemoved?.uid === uid) {
        people.set(uid, lastRemoved.person)
        dirty.add(uid)
        lastRemoved = undefined
        continue
      }
      try {
        const row = JSON.parse(localStorage.getItem(key(uid)) ?? 'null')
        if (row && Number.isFinite(row.time)) people.set(uid, {
          name: nameOf(row.name), avatar: emoteUrl(row.avatar), time: row.time,
        })
      } catch { /* Discard invalid hints. */ }
    }
    watching = next
    // Starring someone after a message may identify them, but isn't a new hit.
    for (const m of latest?.messages ?? []) {
      if (m.senderUid) remember(m.senderUid, m.sender, m.avatar, m.occurredAt)
    }
    if (dirty.size) publish()
    else setProfiles(new Map(people))
  })

  // Ingest only event batches, never poll the merged history on energy ticks.
  // Events can backfill identities but only the comment feed flashes a row.
  function hydrate(items: readonly DDEvent[]) {
    if (!watching.size) return
    for (const item of items) {
      if (item?.senderUid && !item.retracted) remember(item.senderUid, item.sender, item.senderAvatar, item.occurredAt)
    }
    publish()
  }

  function observe(feed: Feed) {
    if (feed === latest) return
    const delta = feed.total - (latest?.total ?? 0)
    latest = feed
    if (!watching.size || delta <= 0) return
    for (const msg of feed.messages.slice(0, delta)) {
      const uid = msg.senderUid
      if (!uid || !watching.has(uid)) continue
      remember(uid, msg.sender, msg.avatar, msg.occurredAt)
      const id = msg.roomId + ':' + msg.id
      if (msg.amount !== undefined || seen.has(id) || Date.now() - msg.occurredAt > 30_000) continue
      seen.add(id)
      if (seen.size > 300) seen.delete(seen.values().next().value!)
      hit(uid)
    }
    publish()
  }

  function rememberHost(uid: string, name: string, avatar?: string) {
    remember(uid, name, avatar, 0)
    publish()
  }

  async function identify(uid: string, signal: AbortSignal) {
    const person = people.get(uid)
    if (person?.name && person.avatar) return
    if (Date.now() - (checkedAt.get(uid) ?? 0) < 60_000) return
    const fp = await lookup(uid, AbortSignal.any([signal, AbortSignal.timeout(12_000)])).catch(() => undefined)
    if (signal.aborted || !watching.has(uid)) return
    checkedAt.set(uid, Date.now())
    if (fp?.uid !== uid || !Array.isArray(fp.names) || !Array.isArray(fp.recentEvents)) return
    const face = fp.recentEvents.find(e => e.senderUid === uid && !e.retracted && e.senderAvatar)?.senderAvatar
    remember(uid, fp.names[0], face, fp.lastSeenAt)
    publish()
  }

  return { owner, profiles, recent, observe, identify, hydrate, rememberHost }
}
