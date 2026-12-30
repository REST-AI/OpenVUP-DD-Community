import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'
import type { DDEvent, DDUidFootprint } from './dd-events.ts'
import type { Feed } from './live-feed-store.ts'
import type { RoomLabel } from './danmaku-setup.ts'
import { emoteUrl, liveApi } from './live-danmaku.ts'

type CheckStatus = 'loading' | 'empty' | 'unnamed' | 'failed' | 'limited' | 'ready'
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
  const [published, setPublished] = createSignal<{ account?: string; people: Map<string, WatchProfile> }>()
  const profiles = createMemo(() => {
    const data = published()
    return data && data.account === owner() ? data.people : new Map<string, WatchProfile>()
  })
  const setProfiles = (people: Map<string, WatchProfile>) => setPublished({ account, people })
  const [checks, setChecks] = createSignal(new Map<string, CheckStatus>())
  const [publicChecks, setPublicChecks] = createSignal(new Map<string, CheckStatus>())
  const pending = new Map<string, AbortController>()
  function check(uid: string, status: CheckStatus, external = false) {
    const write = external ? setPublicChecks : setChecks
    write(prev => new Map(prev).set(uid, status))
  }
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
    if (!watching.has(uid) || !account || owner() !== account || !Number.isFinite(time)) return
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
  function onStorage(event: StorageEvent) {
    if (event.storageArea !== localStorage || !account || owner() !== account || !event.key?.startsWith(key('')) || !event.newValue) return
    const uid = event.key.slice(key('').length)
    if (!watching.has(uid)) return
    try {
      const row = JSON.parse(event.newValue)
      if (!Number.isFinite(row?.time) || row.time < (people.get(uid)?.time ?? 0)) return
      people.set(uid, { name: nameOf(row.name), avatar: emoteUrl(row.avatar), time: row.time })
      setProfiles(new Map(people))
    } catch { /* Ignore invalid hints from other windows. */ }
  }
  window.addEventListener('storage', onStorage)
  onCleanup(() => {
    window.removeEventListener('storage', onStorage)
    for (const timer of timers.values()) window.clearTimeout(timer)
    for (const request of pending.values()) request.abort()
  })

  createEffect(() => [owner(), membership()] as const, ([identity, list]) => {
    if (identity !== account) {
      for (const request of pending.values()) request.abort()
      pending.clear()
      dirty.clear()
      setChecks(new Map())
      setPublicChecks(new Map())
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
      pending.get(uid)?.abort()
      pending.delete(uid)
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
    if (next.size < watching.size || [...watching].some(uid => !next.has(uid))) {
      setChecks(prev => new Map([...prev].filter(([uid]) => next.has(uid))))
      setPublicChecks(prev => new Map([...prev].filter(([uid]) => next.has(uid))))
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
    if (feed === latest || owner() !== account) return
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

  function rememberFootprint(fp: DDUidFootprint) {
    const face = fp.recentEvents.find(e => e.senderUid === fp.uid && !e.retracted && e.senderAvatar)?.senderAvatar
    remember(fp.uid, fp.names[0], face, fp.lastSeenAt)
    publish()
  }

  function displayName(uid: string, rooms: ReadonlyMap<string, RoomLabel>, fp?: DDUidFootprint) {
    for (const room of rooms.values()) if (room.ownerUid === uid && room.name) return room.name
    return profiles().get(uid)?.name || (fp?.uid === uid ? nameOf(fp.names[0]) : undefined)
  }

  async function identify(uid: string, signal: AbortSignal, force = false) {
    const identity = account
    if (!identity || owner() !== identity || signal.aborted || !watching.has(uid)) return
    const profile = people.get(uid)
    if (!force && ((profile?.name && profile.avatar) || Date.now() - (checkedAt.get(uid) ?? 0) < 60_000)) return
    const current = () => !signal.aborted && watching.has(uid) && owner() === identity && account === identity
    check(uid, 'loading')
    try {
      const fp = await lookup(uid, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
      if (!current()) return
      if (fp && fp.uid !== uid) throw Error('UID 不匹配')
      checkedAt.set(uid, Date.now())
      if (fp) rememberFootprint(fp)
      check(uid, !fp ? 'empty' : people.get(uid)?.name ? 'ready' : 'unnamed')
    } catch {
      if (current()) check(uid, 'failed')
    }
  }

  async function verifyPublicName(uid: string, signal: AbortSignal) {
    const identity = account
    if (!identity || owner() !== identity || signal.aborted || !watching.has(uid) || pending.has(uid)) return
    if (pending.size >= 2) return check(uid, 'limited', true)
    const request = new AbortController()
    pending.set(uid, request)
    const current = () => pending.get(uid) === request && owner() === identity && !signal.aborted
    check(uid, 'loading', true)
    try {
      const response = await fetch(liveApi + 'engine/public-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json',
          ...(identity.startsWith('account:') ? { 'X-DD-Account': identity.slice(8) } : {}) },
        body: JSON.stringify({ uid }),
        signal: AbortSignal.any([request.signal, signal, AbortSignal.timeout(12_000)]),
      })
      if (!current()) return
      if (response.status === 429) return check(uid, 'limited', true)
      if (!response.ok) throw Error()
      const result = await response.json()
      if (!current()) return
      if (result?.uid !== uid) throw Error()
      const name = nameOf(result.name)
      if (name) {
        remember(uid, name, undefined, Date.now())
        publish()
      }
      check(uid, name ? 'ready' : 'empty', true)
    } catch {
      if (current()) check(uid, 'failed', true)
    } finally {
      if (pending.get(uid) === request) {
        pending.delete(uid)
        if (signal.aborted) setPublicChecks(prev => {
          const next = new Map(prev)
          next.delete(uid)
          return next
        })
      }
    }
  }

  return { owner, profiles, recent, observe, identify, hydrate, rememberHost, rememberFootprint,
    displayName, checks, publicChecks, verifyPublicName }
}
