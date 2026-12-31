import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'
import type { DDEvent } from './dd-events.ts'
import type { Feed } from './live-feed-store.ts'
import { liveApi, type LiveRoom } from './live-danmaku.ts'
import { hostProfile, profileName, profileAvatar, type UidDetails, type UidProfile } from './uid-profile.ts'

type CheckStatus = 'loading' | 'empty' | 'unnamed' | 'failed' | 'limited' | 'ready'
type WatchProfile = { name?: string; avatar?: string; time: number }
export type UidBank = ReturnType<typeof useUidBank>

// Only the existing highlightUids preference is synced. Keep display hints on
// this device, scoped to the same identity as the event stream.
export function useUidBank(
  owner: Accessor<string | undefined>,
  uids: Accessor<readonly string[]>,
  lookup: (uid: string, signal: AbortSignal) => Promise<UidDetails>,
  rooms: Accessor<readonly LiveRoom[]>,
  followed?: Accessor<readonly LiveRoom[] | undefined>,
) {
  function hostsByUid(list: Iterable<LiveRoom>) {
    const hosts = new Map<string, UidProfile>()
    for (const room of list) {
      const host = hostProfile(room)
      if (host) hosts.set(host.uid, host)
    }
    return hosts
  }
  // Tag the raw wall on admission. Switching account or palette can happen
  // before the old wall is removed; neither should reassign its identities.
  const wall = createMemo(() => ({ identity: untrack(owner), hosts: hostsByUid(rooms()) }))
  const liveHosts = createMemo(() => wall().identity === owner() ? wall().hosts : undefined)
  // Followings are display hints only, never persisted or used to subscribe.
  const followedHosts = createMemo(() => hostsByUid(followed?.() ?? []))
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

  function readSaved(uid: string, raw: string | null): WatchProfile | undefined {
    if (!raw) return
    const row = JSON.parse(raw)
    // Legacy time-zero entries could be wall aliases and room-only avatars.
    // New entries record the matching UID; keep older verified activity.
    if (!Number.isFinite(row?.time) || (row.uid !== uid && (row.uid !== undefined || row.time <= 0))) return
    return { name: profileName(row.name), avatar: profileAvatar(row.avatar), time: row.time }
  }

  function remember(uid: string, sender: unknown, face: unknown, time: number) {
    if (!watching.has(uid) || !account || owner() !== account || !Number.isFinite(time)) return
    const before = people.get(uid)
    const older = before && before.time > time
    const name = (older && before.name) || profileName(sender) || before?.name
    const avatar = (older && before.avatar) || profileAvatar(face) || before?.avatar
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
      try { localStorage.setItem(key(uid), JSON.stringify({ uid, ...people.get(uid) })) } catch { /* Session-only hints. */ }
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
      const row = readSaved(uid, event.newValue)
      if (!row || row.time < (people.get(uid)?.time ?? 0)) return
      people.set(uid, row)
      setProfiles(new Map(people))
    } catch { /* Ignore invalid hints from other windows. */ }
  }
  window.addEventListener('storage', onStorage)
  onCleanup(() => {
    window.removeEventListener('storage', onStorage)
    for (const timer of timers.values()) window.clearTimeout(timer)
    for (const request of pending.values()) request.abort()
  })

  function rememberHosts(hosts?: ReadonlyMap<string, UidProfile>) {
    if (!hosts) return
    for (const { uid, name, avatar } of hosts.values()) remember(uid, name, avatar, 0)
  }

  createEffect(() => [owner(), membership()] as const, ([identity, list]) => {
    const switching = identity !== account
    if (switching) {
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
        const row = readSaved(uid, localStorage.getItem(key(uid)))
        if (row) people.set(uid, row)
      } catch { /* Discard invalid hints. */ }
    }
    if (next.size < watching.size || [...watching].some(uid => !next.has(uid))) {
      setChecks(prev => new Map([...prev].filter(([uid]) => next.has(uid))))
      setPublicChecks(prev => new Map([...prev].filter(([uid]) => next.has(uid))))
    }
    watching = next
    if (!switching) rememberHosts(liveHosts())
    // Starring someone after a message may identify them, but isn't a new hit.
    for (const m of latest?.messages ?? []) {
      if (m.senderUid) remember(m.senderUid, m.sender, m.avatar, m.occurredAt)
    }
    if (dirty.size) publish()
    else setProfiles(new Map(people))
  })

  // A watched host may briefly join and leave during the lookup cooldown.
  // Only admissions carry new profiles, never re-save the previous wall on a switch.
  createEffect(liveHosts, hosts => {
    rememberHosts(hosts)
    publish()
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

  function participant(uid: string, details?: UidDetails) {
    const fp = details?.footprint
    if (!fp || fp.uid !== uid) return
    const avatar = fp.recentEvents.find(e => e.senderUid === uid && !e.retracted && profileAvatar(e.senderAvatar))?.senderAvatar
    return { name: profileName(fp.names[0]), avatar: profileAvatar(avatar), time: fp.lastSeenAt }
  }

  function rememberDetails(uid: string, details: UidDetails) {
    const person = participant(uid, details)
    if (person) remember(uid, person.name, person.avatar, person.time)
    const host = details.profile
    if (host?.uid === uid) remember(uid, host.name, host.avatar, 0)
    publish()
  }

  function displayProfile(uid: string, details?: UidDetails) {
    const cached = profiles().get(uid)
    const verified = cached?.time ? cached : undefined
    const person = participant(uid, details)
    const host = details?.profile?.uid === uid ? details.profile : undefined
    const following = followedHosts().get(uid)
    const live = liveHosts()?.get(uid)
    return {
      name: verified?.name ?? person?.name ?? host?.name ?? following?.name ?? live?.name ?? cached?.name,
      avatar: verified?.avatar ?? person?.avatar ?? host?.avatar ?? following?.avatar ?? live?.avatar ?? cached?.avatar,
    }
  }

  async function identify(uid: string, signal: AbortSignal, force = false) {
    const identity = account
    if (!identity || owner() !== identity || signal.aborted || !watching.has(uid)) return
    if (!force && checkedAt.has(uid) && Date.now() - checkedAt.get(uid)! < 60_000) return
    const current = () => !signal.aborted && watching.has(uid) && owner() === identity && account === identity
    check(uid, 'loading')
    try {
      const details = await lookup(uid, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
      if (!current()) return
      checkedAt.set(uid, Date.now())
      rememberDetails(uid, details)
      check(uid, !details.footprint ? 'empty' : people.get(uid)?.name ? 'ready' : 'unnamed')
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
      const name = profileName(result.name)
      const avatar = profileAvatar(result.avatar)
      if (name || avatar) {
        remember(uid, name, avatar, Date.now())
        publish()
      }
      check(uid, name || avatar ? 'ready' : 'empty', true)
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

  return { owner, recent, observe, identify, hydrate, rememberDetails, displayProfile,
    checks, publicChecks, verifyPublicName }
}
