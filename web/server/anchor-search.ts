import { anchorActivity, publicAnchorListings, searchLivePage, type RoomApiRead } from './bilibili.ts'
import { anchorQuery, maxAnchorPage, rankAnchors, readAnchor, type Anchor, type AnchorPage } from '../src/anchor-search.ts'
import { createRollingPopularity } from './rolling-popularity.ts'

type BilibiliResult = { uid?: number | string; roomid?: number | string; room_id?: number | string;
  uname?: string; title?: string; live_status?: number; online?: number; uface?: string; face?: string }
type SearchPage = AnchorPage & { uids?: Record<string, string> }
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }
const text = (value: unknown) => typeof value === 'string' ? value.replace(/<\/?em\b[^>]*>/gi, '')
  .replace(/&([a-z]+|#39);/gi, (all, entity: string) => entities[entity.toLowerCase()] ?? all) : ''

function biliAnchor(value: BilibiliResult) {
  return readAnchor({ id: String(value?.roomid ?? value?.room_id), name: text(value?.uname), title: text(value?.title),
    live: value?.live_status === 1 ? true : value?.live_status === 0 || value?.live_status === 2 ? false : null,
    popularity: value?.online,
    avatar: value?.uface ?? value?.face })
}

export function parseBilibiliAnchors(users: BilibiliResult[], rooms: BilibiliResult[]) {
  const anchors = new Map<string, Anchor>()
  for (const value of [...users, ...rooms]) {
    const anchor = biliAnchor(value)
    if (anchor) anchors.set(anchor.id, anchor)
  }
  return [...anchors.values()]
}

async function readPublicAnchors(query: string, page: number, catalogHasMatch?: Promise<boolean>, accountRead?: RoomApiRead): Promise<SearchPage> {
  // B 站搜索页移除这些字符后再签名。
  const keyword = query.replace(/[!'()*]/g, '').trim()
  if (!keyword) return { anchors: [], hasMore: false }
  const signal = AbortSignal.timeout(accountRead ? 20000 : 4500)
  const [userSearch, roomSearch] = await Promise.allSettled([
    searchLivePage(keyword, 'live_user', page, signal, false, accountRead), searchLivePage(keyword, 'live_room', page, signal, false, accountRead),
  ])
  if (userSearch.status === 'rejected' && roomSearch.status === 'rejected') throw userSearch.reason
  const users: BilibiliResult[] = userSearch.status === 'fulfilled' ? userSearch.value.results : []
  const rooms: BilibiliResult[] = roomSearch.status === 'fulfilled' ? roomSearch.value.results : []
  let hasMore = (userSearch.status === 'fulfilled' && userSearch.value.hasMore) || (roomSearch.status === 'fulfilled' && roomSearch.value.hasMore)
  if (!users.length && !rooms.length && !await catalogHasMatch) {
    const additional = await searchLivePage(keyword, 'live_user', page, signal, true, accountRead)
    users.push(...additional.results)
    hasMore ||= additional.hasMore
  }
  const anchors = parseBilibiliAnchors(users, rooms)
  const uids = roomUids([...users, ...rooms])
  return { anchors, hasMore: page < maxAnchorPage && hasMore, uids }
}

function roomUids(rows: BilibiliResult[]) {
  const uids: Record<string, string> = {}
  for (const row of rows) {
    const id = String(row?.roomid ?? row?.room_id)
    const uid = String(row?.uid)
    if (/^[1-9]\d{0,11}$/.test(id) && /^[1-9]\d{0,19}$/.test(uid)) uids[id] = uid
  }
  return uids
}

async function readCatalog(accountRead?: RoomApiRead): Promise<SearchPage> {
  const rooms = await publicAnchorListings(accountRead)
  return { anchors: parseBilibiliAnchors([], rooms.map(room => ({ ...room, live_status: 1, online: undefined }))),
    uids: roomUids(rooms), hasMore: false }
}

export class SearchBusy extends Error {}

export function createAnchorSearch(read = readPublicAnchors, now = Date.now,
  loadCatalog = read === readPublicAnchors ? readCatalog : undefined, accountRead?: RoomApiRead, lifetime?: AbortSignal) {
  const cache = new Map<string, { value: SearchPage; expires: number }>()
  const pending = new Map<string, Promise<SearchPage>>()
  const knownAnchors = new Map<string, { anchor: Anchor; uid?: string; expires: number }>()
  const popularity = createRollingPopularity(now)
  const recent = new Map<string, { uid: string; interestedUntil: number }>()
  const activity = new Map<string, { live: boolean | null; at: number }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let sampling = false
  let publicCatalog: { data: Promise<SearchPage>; expires: number } | undefined

  function catalog() {
    if (!loadCatalog) return
    if (!publicCatalog || publicCatalog.expires <= now()) {
      const data = loadCatalog(accountRead).catch(() => ({ anchors: [], hasMore: false }))
      publicCatalog = { data, expires: now() + 120_000 }
    }
    return publicCatalog.data
  }

  function publishedMatches(query: string, published?: SearchPage): SearchPage {
    const anchors = new Map(published?.anchors.map(anchor => [anchor.id, anchor]))
    const uids = { ...published?.uids }
    for (const [id, known] of knownAnchors) {
      if (known.expires <= now()) { knownAnchors.delete(id); continue }
      // A fresh listing has current live status. Earlier search results supply names, including offline anchors.
      if (!anchors.has(id)) anchors.set(id, known.anchor)
      if (known.uid) uids[id] ??= known.uid
    }
    const matches = rankAnchors(query, [...anchors.values()], []).slice(0, 20)
      .map(({ id, name, title, live, popularity, avatar }) => ({ id, name, title, live, popularity, ...(avatar ? { avatar } : {}) }))
    return { anchors: matches, uids, hasMore: false }
  }

  function scheduleSamples(delay: number) {
    if (lifetime?.aborted || sampling || timer || !recent.size) return
    timer = setTimeout(sample, delay)
    timer.unref()
  }

  async function sample() {
    timer = undefined
    sampling = true
    try {
      for (const [id, candidate] of recent) {
        if (candidate.interestedUntil <= now()) { recent.delete(id); activity.delete(id) }
      }
      const candidates = [...recent.values()]
      for (let offset = 0; offset < candidates.length; offset += 30) {
        const uids = [...new Set(candidates.slice(offset, offset + 30).map(candidate => candidate.uid))]
        try {
          const data = await anchorActivity(uids, AbortSignal.timeout(accountRead ? 15000 : 1500), accountRead)
          for (const anchor of parseBilibiliAnchors([], Object.values(data ?? {}))) {
            if (!recent.has(anchor.id)) continue
            activity.set(anchor.id, { live: anchor.live, at: now() })
            popularity.record(anchor.id, anchor.live, anchor.popularity)
          }
        } catch { /* A failed sample does not erase an earlier observed peak. */ }
      }
    } finally {
      sampling = false
      scheduleSamples(4000)
    }
  }

  lifetime?.addEventListener('abort', () => clearTimeout(timer), { once:true })

  function render(result: SearchPage): AnchorPage {
    for (const anchor of result.anchors) {
      const uid = result.uids?.[anchor.id]
      if (!uid) continue
      recent.delete(anchor.id)
      recent.set(anchor.id, { uid, interestedUntil: now() + 30_000 })
      if (recent.size > 90) {
        const first = recent.keys().next().value!
        recent.delete(first)
        activity.delete(first)
      }
    }
    scheduleSamples(0)
    return { hasMore: result.hasMore, anchors: result.anchors.map(anchor => {
      const observed = activity.get(anchor.id)
      const live = observed && now() - observed.at < 10_000 ? observed.live ?? anchor.live : anchor.live
      return { ...anchor, live, popularity: live === true ? popularity.peak(anchor.id) : null }
    }) }
  }

  return async (input: string, page: number) => {
    const query = anchorQuery(input)
    const key = `${page}:${query.toLowerCase()}`
    const hit = cache.get(key)
    if (hit && hit.expires > now()) return render(hit.value)
    const active = pending.get(key)
    if (active) return render(await active)
    if (pending.size >= 8) throw new SearchBusy()
    const fallback = page === 1 ? Promise.resolve(catalog()).then(published => publishedMatches(query, published)) : undefined
    const result = read(query, page, fallback?.then(value => value.anchors.length > 0), accountRead).catch(async (error): Promise<SearchPage> => {
      const published = await fallback
      if (published?.anchors.length) return { anchors: [], hasMore: false }
      throw error
    }).then(async upstream => {
      let value = upstream
      if (fallback && upstream.anchors.length < 20) {
        const published = await fallback
        if (published.anchors.length) {
          const ids = new Set(upstream.anchors.map(anchor => anchor.id))
          const extra = published.anchors.filter(anchor => !ids.has(anchor.id))
          value = { ...upstream, anchors: [...upstream.anchors, ...extra], uids: { ...published.uids, ...upstream.uids } }
        }
      }
      for (const anchor of upstream.anchors) {
        popularity.record(anchor.id, anchor.live, anchor.popularity)
        knownAnchors.delete(anchor.id)
        knownAnchors.set(anchor.id, { anchor: { ...anchor, popularity: null }, uid: upstream.uids?.[anchor.id], expires: now() + 120_000 })
        if (knownAnchors.size > 512) knownAnchors.delete(knownAnchors.keys().next().value!)
      }
      cache.delete(key)
      cache.set(key, { value, expires: now() + (value.anchors.length ? 60_000 : 10_000) })
      if (cache.size > 256) cache.delete(cache.keys().next().value!)
      return value
    }).finally(() => pending.delete(key))
    pending.set(key, result)
    return render(await result)
  }
}
