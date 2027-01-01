import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { Plugin } from 'vite'
import { clipPath, createClipper, type Clipper } from './clipper.ts'
import { anchorActivity, UpstreamError, openRooms, renewPlayback, readChannel, roomAvatar, roomStatus, type RoomApiRead } from './bilibili.ts'
import type { ArchiveMode } from './room-frame-reader.ts'
import type { subscribeRoom as connectRoom, RoomEvent } from './bilibili.ts'
import { createGiftTransactions } from './gift-transactions.ts'
import type { GiftEvent } from './live-gifts.ts'
import { readRoomEntry } from './room-entry.ts'
import { createRoomSubscriptions } from './room-subscriptions.ts'
import { createRoomTitleMonitor } from './room-title-monitor.ts'
import { createRoomStatusMonitor } from './room-status-monitor.ts'
import { incomingJson, incomingSetup, loginUrl, readSetup, saveSetup, session, SetupConflict } from './dd-account.ts'
import { maxHighlightUids } from '../src/danmaku-setup.ts'
import { createFollowedAccounts, FollowingError } from './followed-accounts.ts'
import { createAnchorSearch, SearchBusy } from './anchor-search.ts'
import { createHandoff } from './dd-handoff.ts'
import { profileAvatar, profileName } from '../src/uid-profile.ts'
import { createRoomSources } from './dd-room-sources.ts'
import { createDDEventEngine } from './dd-event-engine.ts'
import { classifyValueTier, type DDEvent, type DDEventKind, type DDValueTier } from '../src/dd-events.ts'
import type { LiveGift } from '../src/live-danmaku.ts'
import { anchorQuery, maxAnchorPage, maxSearchLength, rankAnchors } from '../src/anchor-search.ts'
import { isPlaybackHost, liveApi, maxLiveRooms, normalizeBiliUid, roomIdPattern, type LiveRoom, type PlaybackRenewal, type LiveMessage } from '../src/live-danmaku.ts'

const maxRequestedRooms = 32
const maxWatchedRooms = 256
// Each of the ten pilot workbenches can open a separate danmaku window.
const maxViewerStreams = 20

export function createLiveMiddleware(connect?: typeof connectRoom, services: {
  clipper?: Clipper
  readApi?: RoomApiRead; lifetime?: AbortSignal
  subscribe?: ReturnType<typeof createRoomSubscriptions>;
  verifySession?: typeof session; setupDirectory?: string; requireLogin?: boolean
  readChannel?: typeof readChannel; roomStatus?: typeof roomStatus; roomAvatar?: (id: string) => Promise<string | null>; watchIntervalMs?: number; titleIntervalMs?: number
} = {}) {
  services.clipper?.onRenew((id, avoid) => renewPlayback(id, avoid, services.readApi))
  const searchAnchors = createAnchorSearch(undefined, undefined, undefined, services.readApi, services.lifetime)
  const read = services.readChannel ?? readChannel
  const channel = (room: LiveRoom, qualities = false, renewal?: PlaybackRenewal) =>
    read(room, qualities, services.readApi, renewal)
  let profileReads = 0
  let profileRetryAt = 0
  const qualityReads = new Map<string, { until: number; result: ReturnType<typeof readChannel> }>()
  const avatarCache = new Map<string, { pending: ReturnType<typeof roomAvatar>; expires: number }>()
  async function queryAvatar(id: string) {
    if (!services.roomAvatar) return roomAvatar(id, services.readApi)
    const avatar = await services.roomAvatar(id)
    return avatar ? { avatar, uid: undefined } : null
  }
  function readAvatar(id: string) {
    const previous = avatarCache.get(id)
    if (previous && previous.expires > Date.now()) return previous.pending
    const value = {
      pending: queryAvatar(id).then(face => {
        value.expires = Date.now() + (face ? 15 * 60_000 : 60_000)
        return face
      }, () => {
        if (avatarCache.get(id) === value) avatarCache.delete(id)
        return null
      }),
      expires: Infinity,
    }
    avatarCache.delete(id)
    avatarCache.set(id, value)
    if (avatarCache.size > 1024) avatarCache.delete(avatarCache.keys().next().value!)
    return value.pending
  }
  function readQualityRoom(room: LiveRoom) {
    const existing = qualityReads.get(room.id)
    if (existing && existing.until > Date.now()) return existing.result
    if (qualityReads.size >= 64) qualityReads.delete(qualityReads.keys().next().value!)
    const result = channel(room, true)
    qualityReads.set(room.id, { until: Date.now() + 30_000, result })
    return result
  }

  const subscribeRoom = services.subscribe ?? createRoomSubscriptions(connect)
  const roomOwners = new Map<string, string>()
  const channelTitles = new Map<string, string>()
  const createEngineScope = (sources = createRoomSources()) => {
    const engine = createDDEventEngine(sources, services.lifetime)
    const titles = createRoomTitleMonitor(engine, roomOwners, services.readApi, services.titleIntervalMs)
    return { id: randomUUID(), engine, sources, titles, streams: 0 }
  }
  type EngineScope = ReturnType<typeof createEngineScope>
  const localEngine = createEngineScope()
  const handoff = createHandoff(localEngine.engine, services.lifetime)
  const accountEngines = new Map<string, EngineScope>()

  // /channels can finish before an account opens its first event stream.
  // A directory lookup alone must not allocate an engine or evict other viewers' history.
  const pendingSources = new Map<string, ReturnType<typeof createRoomSources>>()
  function sourcesFor(accountId: string | undefined) {
    if (accountId === undefined) return localEngine.sources
    const sources = accountEngines.get(accountId)?.sources ?? pendingSources.get(accountId)
    if (sources) return sources
    const pending = createRoomSources()
    pendingSources.set(accountId, pending)
    if (pendingSources.size > maxViewerStreams) pendingSources.delete(pendingSources.keys().next().value!)
    return pending
  }

  function engineFor(accountId: string | undefined): EngineScope | undefined {
    if (accountId === undefined) return localEngine
    const current = accountEngines.get(accountId)
    if (current) {
      accountEngines.delete(accountId)
      accountEngines.set(accountId, current)
      return current
    }
    if (accountEngines.size >= maxViewerStreams) {
      const idle = [...accountEngines].find(([, scope]) => scope.streams === 0)
      if (!idle) return undefined
      accountEngines.delete(idle[0])
    }
    const scope = createEngineScope(pendingSources.get(accountId))
    pendingSources.delete(accountId)
    accountEngines.set(accountId, scope)
    return scope
  }
  const roomStates = new Map<string, { pending: Promise<boolean | null>; expires: number }>()
  const queryStatus = services.roomStatus ?? ((id: string) => roomStatus(id, services.readApi))
  const watchRooms = createRoomStatusMonitor(services.readApi ? readStatus : queryStatus, services.watchIntervalMs)
  const directories = new Map<boolean, { result: Promise<LiveRoom[]>; expiresAt: number }>()
  let connections = 0
  let engineConnections = 0
  let monitors = 0
  let entryStreams = 0
  const forceLogin = services.requireLogin ?? process.env.DD_REQUIRE_LOGIN === '1'
  const setupDirectory = services.setupDirectory ?? process.env.DD_SETUP_DIR
  const verifySession = services.verifySession ?? session
  const followings = setupDirectory ? createFollowedAccounts(setupDirectory) : undefined

  async function inBatches<T, R>(input: T[], read: (entry: T) => Promise<R>, width = 5) {
    const out: R[] = []
    for (let offset = 0; offset < input.length; offset += width) out.push(...await Promise.all(input.slice(offset, offset + width).map(read)))
    return out
  }

  function getDirectory(expanded = false) {
    const cached = directories.get(expanded)
    if (cached && cached.expiresAt >= Date.now()) return cached.result
    const result = openRooms(expanded ? maxLiveRooms * 4 : maxLiveRooms, expanded, services.readApi)
      .catch(error => { directories.delete(expanded); throw error })
    directories.set(expanded, { result, expiresAt: Date.now() + 60_000 })
    return result
  }

  function readStatus(id: string) {
    const previous = roomStates.get(id)
    if (previous && previous.expires > Date.now()) return previous.pending
    const value = { pending: queryStatus(id), expires: Infinity }
    roomStates.delete(id)
    roomStates.set(id, value)
    if (roomStates.size > 512) roomStates.delete(roomStates.keys().next().value!)
    void value.pending.then(
      live => { value.expires = Date.now() + (live === null ? 1000 : 5000) },
      () => { if (roomStates.get(id) === value) roomStates.delete(id) },
    )
    return value.pending
  }

  function json(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify(body))
  }

  function eventStream(response: ServerResponse) {
    const controller = new AbortController()
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    response.write('retry: 4000\n\n')
    // A complete compressed WS frame can produce thousands of SSE records in one
    // JS turn. Give healthy sockets a drain turn before applying the slow-reader cap.
    let queue: string[] = [], next = 0, bytes = 0, blocked = false
    const limit = 8 * 1024 * 1024
    function drain() {
      blocked = false
      while (next < queue.length && !blocked && !response.destroyed) {
        const chunk = queue[next]
        queue[next++] = ''
        bytes -= Buffer.byteLength(chunk)
        blocked = !response.write(chunk)
      }
      if (next === queue.length) { queue = []; next = 0 }
      else if (next >= 512 && next * 2 >= queue.length) { queue = queue.slice(next); next = 0 }
    }
    response.on('drain', drain)
    const send = (event: string, body: unknown, wirePayload?: string) => {
      if (controller.signal.aborted || response.destroyed) return
      // Keep the upstream JSON spelling of IDs beyond JavaScript's safe integer range.
      // Each physical line needs an SSE data prefix, including pretty-printed upstream JSON.
      const json = wirePayload === undefined ? JSON.stringify(body)
        : JSON.stringify(body).slice(0, -1) + ',"payload":' + wirePayload.replace(/\r\n|\r|\n/g, '\ndata: ') + '}'
      const chunk = `event: ${event}\ndata: ${json}\n\n`
      if (!blocked) { blocked = !response.write(chunk); return }
      bytes += Buffer.byteLength(chunk)
      if (bytes > limit) { response.destroy(); return }
      queue.push(chunk)
    }
    const pulses = setInterval(() => send('pulse', {}), 15_000)
    response.once('close', () => {
      controller.abort(); clearInterval(pulses)
      response.off('drain', drain)
      queue = []
    })
    return { signal: controller.signal, send }
  }

  function stream(response: ServerResponse, rooms: string[], batched: boolean, archive: ArchiveMode) {
    const { signal, send } = eventStream(response)
    const session = randomUUID()
    const receiveGift = createGiftTransactions<LiveGift>(2048, { rooms: rooms.length, perRoom: 200, includeValuation: true })
    let messages = 0
    let pending: LiveMessage[] = []
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let immediate: ReturnType<typeof setImmediate> | undefined
    let lastFlush = -Infinity
    function flush() {
      clearTimeout(flushTimer)
      flushTimer = undefined
      clearImmediate(immediate)
      immediate = undefined
      if (!pending.length) return
      lastFlush = performance.now()
      send('danmaku-batch', pending)
      pending = []
    }
    connections++
    const starts = rooms.map((roomId, index) => setTimeout(() => subscribeRoom(roomId, {
      deliveryGroup: signal,
      ...(archive ? {
        includeUnknown: archive === 'all',
        event: ({ cmd, kind, payload, wireJSON }: RoomEvent) => send('room-event', {
          id: `${session}:${++messages}`, roomId, occurredAt: Date.now(), cmd, kind,
          ...(wireJSON === undefined ? { payload } : {}),
        }, wireJSON),
      } : {
        audience: (count, cappedDisplay) => send('audience', { roomId, count, cappedDisplay }),
        gift: (item: GiftEvent, roomSessionId) => {
          const gift = receiveGift(roomId, item, (fields, giftValuation) => ({
            ...item.gift, ...fields, roomSessionId, tid: item.payment.transactionId,
            giftValuation: item.payment.transactionId ? giftValuation : undefined,
            id: `${session}:${++messages}`, roomId, occurredAt: item.gift.occurredAt ?? Date.now(),
          }), (current, fields, giftValuation) => Object.assign(current, fields, { revision: ++messages, giftValuation }))
          if (!gift) return
          flush()
          const amountRmb = gift.amountRmb ?? 0
          const isHost = gift.senderUid && roomOwners.get(roomId) === gift.senderUid ? true : undefined
          send('gift', { ...gift, isHost, isPaid: amountRmb > 0,
            tier: classifyValueTier({ ...gift, kind: 'gift', amountRmb, isHost }) })
        },
      }),
      state: update => send('room', update),
      message: comment => {
        if (archive) return
        const message: LiveMessage = { ...comment, id: `${session}:${++messages}`, roomId, occurredAt: Date.now() }
        if (!batched) return send('danmaku', message)
        pending.push(message)
        if (pending.length >= 96) flush()
        else if (!flushTimer && !immediate) {
          const delay = 12 - (performance.now() - lastFlush)
          if (delay > 0) flushTimer = setTimeout(flush, delay)
          else immediate = setImmediate(flush)
        }
      },
      superChat: ({ upstreamId, ...chat }) => {
        if (archive) return
        flush()
        send('superchat', {
          ...chat, id: `sc:${roomId}:${upstreamId}`, roomId, occurredAt: chat.occurredAt ?? Date.now(),
        })
      },
    }, signal), 180 * index))
    response.once('close', () => {
      connections--
      clearImmediate(immediate)
      clearTimeout(flushTimer)
      pending = []
      starts.forEach(timer => clearTimeout(timer))
    })
  }

  function streamEntries(response: ServerResponse, roomId: string, uids: ReadonlySet<string>) {
    const { signal, send } = eventStream(response)
    const lastByUid = new Map<string, number>()
    entryStreams++
    response.once('close', () => { entryStreams-- })
    subscribeRoom(roomId, {
      event: ({ cmd, payload }) => {
        const entry = readRoomEntry(cmd, payload.data)
        if (!entry || !uids.has(entry.uid)) return
        const now = Date.now()
        if (now - (lastByUid.get(entry.uid) ?? -Infinity) < 5000) return
        lastByUid.set(entry.uid, now)
        send('room-entry', { roomId, ...entry })
      },
      state() {},
      message() {},
      superChat() {},
    }, signal)
  }

  function streamEngine(response: ServerResponse, scope: EngineScope, rooms: string[], afterSeq: number,
    engineId: string | null, highlightUids: ReadonlySet<string>) {
    const { engine } = scope
    const { signal, send } = eventStream(response)
    services.clipper?.watch(rooms, signal)
    engineConnections++
    scope.streams++
    let pending: DDEvent[] = []
    let flushTimer: ReturnType<typeof setTimeout> | undefined

    const flush = () => {
      clearTimeout(flushTimer)
      flushTimer = undefined
      if (!pending.length) return
      const batch = pending
      pending = []
      // A second gift message can correct an already counted transaction. Replay carries
      // the authoritative totals even when the first card has left the viewer's buffer.
      if (batch.some(event => event.revision !== undefined)) {
        // A correction can arrive before the first projection has flushed.
        // Send one final version for the original sequence, in cursor order.
        const events = [...new Map(batch.map(event => [event.seq, event])).values()]
          .sort((a, b) => (a.revision ?? a.seq) - (b.revision ?? b.seq))
        const last = events[events.length - 1]!
        const changed = new Set(events.map(event => event.roomId))
        send('replay', { engineId: scope.id, events, latestSeq: last.revision ?? last.seq,
          ...engine.getRevisionSnapshot(rooms, changed) })
      } else if (batch.some(event => event.titleChange)) {
        // Send the changed rooms' statistics with the event, even if the
        // inspector's statistics tab has never been opened.
        const ids = new Set(batch.filter(event => event.titleChange).map(event => event.roomId))
        const roomStats = Object.fromEntries([...ids].map(id => [id, engine.getRoomStats(id)]))
        send('replay', { engineId: scope.id, events: batch, latestSeq: batch[batch.length - 1].seq, roomStats })
      } else {
        send('events', batch)
      }
    }

    for (const id of rooms) {
      if (!engine.roomTitle(id)) engine.seedRoomTitle(id, channelTitles.get(id))
    }
    if (afterSeq > 0 && (!engineId || engineId === scope.id)) {
      send('replay', { engineId: scope.id, ...engine.getReplaySince(afterSeq, rooms, highlightUids) })
    } else {
      send('snapshot', { engineId: scope.id, ...engine.getInitialSnapshot(rooms, highlightUids) })
    }

    scope.titles.watch(rooms, signal, id => {
      send('replay', { engineId: scope.id, events: [], latestSeq: 0, roomStats: { [id]: engine.getRoomStats(id) } })
    })
    engine.subscribeViewer(rooms, highlightUids, subscribeRoom, {
      onEvents(events) {
        services.clipper?.comments(events)
        pending.push(...events)
        const hasUrgent = events.some(ev => ev.revision === undefined && (ev.tier === 'S' || ev.tier === 'A' || ev.isWatchedUid))
        if (hasUrgent || pending.length >= 64) {
          flush()
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, 24)
        }
      },
      onEnergy(bucket) {
        send('energy', bucket)
      },
      onMarker(action, marker) {
        send('marker', { action, marker })
      },
      onRoomState(update) {
        send('room', update)
      },
    }, signal)

    response.once('close', () => {
      engineConnections--
      scope.streams--
      clearTimeout(flushTimer)
      pending = []
    })
  }

  function watch(response: ServerResponse, ids: string[]) {
    const { signal, send } = eventStream(response)
    monitors++
    const states = watchRooms(ids, change => send('status', change), signal)
    send('snapshot', { states })
    response.once('close', () => { monitors-- })
  }

  function middleware(request: IncomingMessage, response: ServerResponse, next: () => void) {
    const url = new URL(request.url || '/', 'http://localhost')
    if (!url.pathname.startsWith(liveApi)) return next()
    const origin = request.headers.origin
    const fetchSite = request.headers['sec-fetch-site']
    if ((origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`)
      || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) return json(response, 403, { error: '仅支持同源访问' })
    void route(request, response, url).catch(() => {
      if (!response.headersSent) json(response, 502, { error: '读取直播服务失败' })
      else response.end()
    })
  }

  async function followingRoute(request: IncomingMessage, response: ServerResponse, path: string) {
    const identity = await verifySession(request.headers.cookie)
    if (identity.status !== 200) return json(response, identity.status, { mode: 'account', loginUrl })
    if (!followings) return json(response, 503, { error: '关注同步服务暂不可用' })
    const owner = identity.user.id
    const suffix = path.slice(`${liveApi}followings`.length)
    if (request.method === 'GET' && !suffix) return json(response, 200, await followings.get(owner))
    if (!['POST', 'PUT', 'DELETE'].includes(request.method ?? '')) return json(response, 405, { error: '请求方法不受支持' })
    if (request.headers['x-dd-account'] !== owner) return json(response, 409, { error: '当前账号已切换' })
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
      return json(response, 415, { error: '请求必须使用 JSON' })
    }
    let body
    try { body = await incomingJson(request, 4 * 1024 * 1024) }
    catch { return json(response, 400, { error: '请求内容无效' }) }
    try {
      if (request.method === 'POST' && !suffix) return json(response, 201, await followings.bind(owner, body))
      if (request.method === 'PUT' && suffix === '/active') return json(response, 200, await followings.select(owner, body))
      const target = suffix.match(/^\/([1-9]\d{0,19})(?:\/(snapshot|auto-join))?$/)
      if (target) {
        const [, uid, action] = target
        if (request.method === 'PUT' && action === 'snapshot') return json(response, 200, await followings.refresh(owner, uid, body))
        if (request.method === 'PUT' && action === 'auto-join') return json(response, 200, await followings.configureAutoJoin(owner, uid, body))
        if (request.method === 'DELETE' && !action) return json(response, 200, await followings.unlink(owner, uid, body))
      }
      return json(response, 404, { error: '接口不存在' })
    } catch (error) {
      if (error instanceof FollowingError) return json(response, error.status, { error: error.message })
      throw error
    }
  }

  async function route(request: IncomingMessage, response: ServerResponse, url: URL) {
    if (url.pathname === `${liveApi}followings` || url.pathname.startsWith(`${liveApi}followings/`)) {
      return followingRoute(request, response, url.pathname)
    }
    if (request.method === 'POST' && url.pathname === `${liveApi}danmaku`) {
      return json(response, 501, { ok: false, code: 'unavailable', error: 'DD 发送弹幕尚未启用独立写入授权' })
    }
    if (request.method === 'GET' && url.pathname === `${liveApi}emotes`) {
      if (!roomIdPattern.test(url.searchParams.get('room') ?? '')) {
        return json(response, 400, { ok: false, code: 'invalid', error: '请输入有效的房间号' })
      }
      return json(response, 401, { ok: false, code: 'bili-signed-out', error: '请通过已授权的直播桥接读取房间表情包' })
    }
    const handoffPrefix = `${liveApi}handoff/`
    if (url.pathname.startsWith(handoffPrefix)) {
      if (forceLogin) return json(response, 403, { error: '仅支持本机工作台' })
      return handoff(request, response, url.pathname.slice(handoffPrefix.length))
    }
    const setupRoute = url.pathname === `${liveApi}setup`
    const entriesRoute = url.pathname === `${liveApi}entries`
    const enginePath = url.pathname.startsWith(liveApi + 'engine/') ? url.pathname.slice((liveApi + 'engine/').length) : ''
    const uidPost = request.method === 'POST' && (entriesRoute || /^(?:stream|search|context|uid\/[1-9]\d{0,19})$/.test(enginePath))
    const profilePost = request.method === 'POST' && enginePath === 'public-profile'
    const engineMarkersRoute = url.pathname === `${liveApi}engine/markers`
    if (
      request.method !== 'GET'
      && !uidPost && !profilePost
      && !(setupRoute && request.method === 'PUT')
      && !(engineMarkersRoute && (request.method === 'POST' || request.method === 'DELETE'))
    ) {
      return json(response, 405, { error: '请求方法不受支持' })
    }
    if (url.pathname === `${liveApi}search`) {
      const query = anchorQuery(url.searchParams.get('q') ?? '')
      const pageParam = url.searchParams.get('page') ?? '1'
      const page = Number(pageParam)
      if (!query || query.length > maxSearchLength || !/^\d{1,2}$/.test(pageParam) || page < 1 || page > maxAnchorPage) {
        return json(response, 400, { error: '请输入有效的搜索词和页码' })
      }
      if (url.searchParams.get('scope') === 'following') {
        const identity = await verifySession(request.headers.cookie)
        if (identity.status !== 200) return json(response, identity.status, { mode: 'account', loginUrl })
        if (!followings) return json(response, 503, { error: '关注同步服务暂不可用' })
        const { active } = await followings.get(identity.user.id)
        const anchors = active?.anchors ?? []
        const current = active && Date.now() - active.syncedAt < 10_000 ? anchors
          : anchors.map(anchor => ({ ...anchor, popularity: null }))
        const matches = rankAnchors(query, current, [])
        const end = page * 20
        return json(response, 200, {
          anchors: matches.slice(end - 20, end).map(({ followed: _followed, score: _score, ...anchor }) => anchor),
          hasMore: page < maxAnchorPage && matches.length > end,
        })
      }
      try {
        const result = await searchAnchors(query, page)
        const anchors = rankAnchors(query, [], result.anchors).map(({ followed: _followed, score: _score, ...anchor }) => anchor)
        return json(response, 200, { ...result, anchors })
      }
      catch (error) {
        if (error instanceof SearchBusy) return json(response, 429, { error: '搜索请求较多，请稍后重试' })
        throw error
      }
    }
    const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(request.headers.host ?? '')
    const localAddress = ['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
    const requireLogin = forceLogin || !localHost || !localAddress
    if (setupRoute && !requireLogin) return json(response, 200, { mode: 'local' })
    const identity = requireLogin ? await verifySession(request.headers.cookie) : undefined
    if (identity && identity.status !== 200) return json(response, identity.status, { mode: 'account', loginUrl })
    if (setupRoute && identity?.status === 200) {
      if (!setupDirectory) return json(response, 503, { mode: 'account', loginUrl })
      if (request.method === 'PUT') {
        if (request.headers['x-dd-account'] !== identity.user.id) return json(response, 409, { error: '当前账号已切换' })
        if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) return json(response, 415, { error: '配置必须使用 JSON' })
        let setup
        try { setup = await incomingSetup(request) } catch { return json(response, 400, { error: '配置格式无效' }) }
        try {
          const saved = await saveSetup(setupDirectory, identity.user.id, setup)
          return json(response, 200, { mode: 'account', user: identity.user, setup: saved })
        } catch (error) {
          if (!(error instanceof SetupConflict)) throw error
          return json(response, 409, { error: error.message, user: identity.user,
            setup: await readSetup(setupDirectory, identity.user.id) })
        }
      }
      return json(response, 200, { mode: 'account', user: identity.user, setup: await readSetup(setupDirectory, identity.user.id) })
    }
    if (entriesRoute || url.pathname.startsWith(`${liveApi}engine/`)) {
      const expectedAccount = request.headers['x-dd-account'] ?? url.searchParams.get('account')
      if ((expectedAccount !== null && (identity?.status !== 200 || expectedAccount !== identity.user.id))
        || ((uidPost || profilePost) && identity && request.headers['x-dd-account'] !== identity.user.id)) {
        return json(response, 409, { error: '当前账号已切换' })
      }
    }
    if (uidPost || profilePost) {
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
        return json(response, 415, { error: '请求必须使用 JSON' })
      }
    }
    if (profilePost) {
      // Only an explicit single-UID action may call the public upstream.
      let uid: string | undefined
      try {
        const body = await incomingJson(request, 256)
        if (Object.keys(body).length === 1 && typeof body.uid === 'string') uid = normalizeBiliUid(body.uid)
      } catch { /* Reject malformed input before contacting the upstream. */ }
      if (!uid) return json(response, 400, { error: '请提供单个有效 UID' })
      if (response.destroyed) return
      if (profileReads >= 2 || Date.now() < profileRetryAt) return json(response, 429, { error: '查询频繁，请稍后再试' })
      const controller = new AbortController()
      const abort = () => controller.abort()
      response.once('close', abort)
      const signals = [controller.signal, AbortSignal.timeout(10_000)]
      if (services.lifetime) signals.push(services.lifetime)
      profileReads++
      try {
        const rows = await anchorActivity([uid], AbortSignal.any(signals), services.readApi)
        const row = rows?.[uid]
        if (row && normalizeBiliUid(row.uid) !== uid) return json(response, 502, { error: '公开资料与 UID 不符' })
        const name = profileName(row?.uname)
        const avatar = profileAvatar(row?.face) ?? profileAvatar(row?.uface)
        return json(response, 200, { uid, name, avatar })
      } catch (error) {
        if (response.destroyed) return
        if (error instanceof UpstreamError && error.limited) {
          profileRetryAt = Date.now() + 30_000
          return json(response, 429, { error: '查询频繁，请稍后再试' })
        }
        return json(response, 502, { error: '暂时无法读取公开资料' })
      } finally {
        profileReads--
        response.off('close', abort)
      }
    }
    let postedUids: Set<string> | undefined
    if (uidPost) {
      try {
        const { uids } = await incomingJson(request, 24 * 1024)
        if (typeof uids !== 'string' || url.searchParams.has('highlightUids') || url.searchParams.has('uids')) throw Error()
        const list = uids ? uids.split(',') : []
        // The host also receives an entry notice and may be outside the watch list.
        if (list.length > maxHighlightUids + Number(entriesRoute) || list.some(uid => normalizeBiliUid(uid) !== uid)) throw Error()
        postedUids = new Set(list)
      } catch { return json(response, 400, { error: 'UID 名单无效或过长' }) }
      if (response.destroyed) return
    }
    if (url.pathname.startsWith(`${liveApi}engine/`)) {
      const scope = engineFor(identity?.status === 200 ? identity.user.id : undefined)
      if (!scope) return json(response, 429, { error: '事件引擎会话数已满' })
      const ddEngine = scope.engine
      const parseHighlightParam = () => postedUids ?? new Set(
        (url.searchParams.get('highlightUids') ?? '').split(',', maxHighlightUids).flatMap(raw => {
          const uid = normalizeBiliUid(raw)
          return uid ? [uid] : []
        }),
      )
      const suffix = enginePath
      if (suffix === 'markers') {
        if (request.method !== 'GET' && identity?.status === 200 && request.headers['x-dd-account'] !== identity.user.id) {
          return json(response, 409, { error: '当前账号已切换' })
        }
        if (request.method === 'GET') {
          const roomFilter = url.searchParams.get('roomId') ?? undefined
          if (roomFilter && !roomIdPattern.test(roomFilter)) return json(response, 400, { error: '房间号无效' })
          return json(response, 200, { markers: ddEngine.listMarkers(roomFilter) })
        }
        if (request.method === 'POST') {
          if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
            return json(response, 415, { error: '请求必须使用 JSON' })
          }
          let body: Record<string, unknown>
          try {
            const parsed = await incomingJson(request, 16 * 1024)
            body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
          } catch {
            return json(response, 400, { error: '请求内容无效' })
          }
          const roomId = typeof body.roomId === 'string' ? body.roomId.trim() : ''
          if (!roomIdPattern.test(roomId)) return json(response, 400, { error: '请输入有效的房间号' })
          const triggerSeq = typeof body.triggerSeq === 'number' && Number.isSafeInteger(body.triggerSeq) && body.triggerSeq > 0
            ? body.triggerSeq
            : undefined
          const occurredAt = typeof body.occurredAt === 'number' && Number.isFinite(body.occurredAt)
            ? body.occurredAt
            : undefined
          const label = typeof body.label === 'string' ? body.label : undefined
          const marker = ddEngine.addMarker({ roomId, occurredAt, label, triggerSeq })
          if (!marker) return json(response, 400, { error: '无法创建打点' })
          return json(response, 201, { marker })
        }
        if (request.method === 'DELETE') {
          const id = (url.searchParams.get('id') ?? '').trim()
          if (!id) return json(response, 400, { error: '缺少打点 ID' })
          return json(response, 200, { ok: ddEngine.removeMarker(id) })
        }
      }

      if (suffix.startsWith('uid/')) {
        const uid = normalizeBiliUid(decodeURIComponent(suffix.slice(4)))
        if (!uid) return json(response, 400, { error: '请输入有效的 B 站 UID' })
        const footprint = ddEngine.getUidFootprint(uid, parseHighlightParam())
        const profile = scope.sources.profile(uid)
        return json(response, 200, { found: Boolean(footprint), footprint, profile })
      }

      if (suffix === 'room-stats') {
        const roomId = (url.searchParams.get('roomId') ?? '').trim()
        if (!roomIdPattern.test(roomId)) return json(response, 400, { error: '请输入有效的房间号' })
        return json(response, 200, ddEngine.getRoomStats(roomId))
      }

      if (suffix === 'context') {
        const roomId = (url.searchParams.get('roomId') ?? '').trim()
        const seqParam = url.searchParams.get('seq')
        const atParam = url.searchParams.get('at')
        const windowParam = url.searchParams.get('windowMs')
        const seq = seqParam && /^\d+$/.test(seqParam) ? Number(seqParam) : undefined
        const at = atParam && /^\d+$/.test(atParam) ? Number(atParam) : undefined
        const windowMs = windowParam && /^\d+$/.test(windowParam) ? Number(windowParam) : undefined
        if (!roomIdPattern.test(roomId) && seq === undefined) {
          return json(response, 400, { error: '需要有效的房间号或事件序号' })
        }
        return json(response, 200, ddEngine.getContextWindow({
          roomId,
          seq,
          at,
          windowMs,
          highlightUids: parseHighlightParam(),
        }))
      }

      if (suffix === 'search') {
        const roomsRaw = url.searchParams.get('rooms')
        const roomFilter = roomsRaw ? [...new Set(roomsRaw.split(',').filter(Boolean))] : undefined
        if (roomFilter && (roomFilter.length > maxRequestedRooms || !roomFilter.every(id => roomIdPattern.test(id)))) {
          return json(response, 400, { error: '房间筛选参数无效' })
        }
        const tiersRaw = url.searchParams.get('tiers')
        const tiers = tiersRaw
          ? tiersRaw.split(',').filter((t): t is DDValueTier => t === 'S' || t === 'A' || t === 'B' || t === 'C')
          : undefined
        const kindsRaw = url.searchParams.get('kinds')
        const validKinds = new Set<DDEventKind>(['danmaku', 'superchat', 'gift', 'guard', 'entry', 'room'])
        const kinds = kindsRaw
          ? kindsRaw.split(',').filter((k): k is DDEventKind => validKinds.has(k as DDEventKind))
          : undefined
        const minAmountRaw = url.searchParams.get('minAmount')
        const minAmount = minAmountRaw !== null && /^\d+(?:\.\d{1,2})?$/.test(minAmountRaw) ? Number(minAmountRaw) : undefined
        const beforeSeqRaw = url.searchParams.get('beforeSeq')
        const beforeSeq = beforeSeqRaw && /^\d+$/.test(beforeSeqRaw) ? Number(beforeSeqRaw) : undefined
        const limitRaw = url.searchParams.get('limit')
        const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined
        const uid = normalizeBiliUid(url.searchParams.get('uid') ?? undefined)
        return json(response, 200, ddEngine.search({
          q: url.searchParams.get('q') ?? '',
          rooms: roomFilter,
          tiers,
          kinds,
          minAmount,
          uid,
          beforeSeq,
          groupGifts: url.searchParams.get('groupGifts') === '1',
          foldFreeGifts: url.searchParams.get('foldFreeGifts') === '1',
          limit,
          highlightUids: parseHighlightParam(),
        }))
      }

      if (suffix === 'stream') {
        const streamRoomsRaw = url.searchParams.get('rooms')
        const streamRooms = streamRoomsRaw ? [...new Set(streamRoomsRaw.split(',').filter(Boolean))] : []
        if (!streamRooms.length || streamRooms.length > maxRequestedRooms || !streamRooms.every(id => roomIdPattern.test(id))) {
          return json(response, 400, { error: `请输入 1 到 ${maxRequestedRooms} 个有效房间号` })
        }
        if (engineConnections >= maxViewerStreams) return json(response, 429, { error: '事件引擎连接数已满' })
        const afterSeqRaw = url.searchParams.get('afterSeq')
        const afterSeq = afterSeqRaw && /^\d+$/.test(afterSeqRaw) ? Number(afterSeqRaw) : 0
        streamEngine(response, scope, streamRooms, afterSeq, url.searchParams.get('engineId'), parseHighlightParam())
        return
      }

      return json(response, 404, { error: '接口不存在' })
    }
    if (url.pathname === `${liveApi}directory`) {
      const rooms = await getDirectory(url.searchParams.get('quickJoin') === '1')
      const sources = sourcesFor(identity?.user.id)
      for (const room of rooms) sources.remember(room)
      return json(response, 200, { rooms })
    }
    const selection = url.searchParams.get('rooms')
    const ids = selection ? [...new Set(selection.split(','))] : []
    if (url.pathname === `${liveApi}watch`) {
      if (!ids.length || ids.length > maxWatchedRooms || !ids.every(id => roomIdPattern.test(id))) {
        return json(response, 400, { error: `请输入 1 到 ${maxWatchedRooms} 个有效房间号` })
      }
      if (monitors >= maxViewerStreams) return json(response, 429, { error: '开播监测窗口连接数已满' })
      watch(response, ids)
      return
    }
    if (ids.length > maxRequestedRooms || !ids.every(id => roomIdPattern.test(id))) {
      return json(response, 400, { error: `请输入 1 到 ${maxRequestedRooms} 个有效房间号` })
    }
    if (entriesRoute) {
      const uids = postedUids ?? new Set((url.searchParams.get('uids') ?? '').split(',').flatMap(value => {
        const uid = normalizeBiliUid(value)
        return uid ? [uid] : []
      }))
      if (ids.length !== 1 || !uids.size) return json(response, 400, { error: '需要一个直播间和至少一个有效 UID' })
      if (entryStreams >= maxViewerStreams) return json(response, 429, { error: '进房提醒连接数已满' })
      streamEntries(response, ids[0], uids)
      return
    }
    if (url.pathname === `${liveApi}channels`) {
      const verifyQualities = url.searchParams.get('quality') === 'all'
      if (verifyQualities && ids.length !== 1) return json(response, 400, { error: '请一次检查一个直播间的画质' })
      const input = ids.length ? ids.map(id => ({ id, name: '', title: '' })) : await getDirectory()
      const avoid = url.searchParams.get('avoidHost')
      const avoidHost = ids.length === 1 && avoid && isPlaybackHost(avoid) ? avoid : undefined
      const tier = Number(url.searchParams.get('renewQn'))
      const qn = ids.length === 1 && Number.isInteger(tier) && tier > 0 && tier <= 100000 ? tier : undefined
      const renewal = !verifyQualities && (avoidHost || qn) ? { avoidHost, qn } : undefined
      if (renewal) qualityReads.delete(ids[0])
      const rooms = await inBatches(input, verifyQualities ? readQualityRoom : room => channel(room, false, renewal))
      const scope = identity?.status === 200 ? accountEngines.get(identity.user.id) : localEngine
      const sources = sourcesFor(identity?.user.id)
      for (const room of rooms) {
        // readChannel resolves short input IDs. Only index the canonical result.
        sources.remember(room)
        if (!verifyQualities && room.live && room.title) {
          // A fresh admission supersedes a prior visit's baseline. Do not
          // allocate statistics for candidates that never enter the wall.
          if (scope && !scope.titles.watching(room.id) && scope.engine.roomTitle(room.id)) {
            scope.engine.seedRoomTitle(room.id, room.title)
          }
          channelTitles.delete(room.id)
          channelTitles.set(room.id, room.title)
          if (channelTitles.size > 512) channelTitles.delete(channelTitles.keys().next().value!)
        }
        if (!room.ownerUid) continue
        roomOwners.delete(room.id)
        roomOwners.set(room.id, room.ownerUid)
        if (roomOwners.size > 512) roomOwners.delete(roomOwners.keys().next().value!)
      }
      const unique = new Map(rooms.filter(room => room.name || room.live !== null).map(room =>
        [room.id, { ...room, name: room.name || '关注的主播' }]))
      services.clipper?.channels([...unique.values()])
      const aliases = Object.fromEntries(rooms.flatMap((room, i) =>
        input[i]?.id && input[i].id !== room.id && unique.has(room.id) ? [[input[i].id, room.id]] : []))
      return json(response, 200, { rooms: [...unique.values()], ...(Object.keys(aliases).length ? { aliases } : {}) })
    }
    if (url.pathname === `${liveApi}statuses`) {
      // One identity check pair for a desktop watch list. Native I/O is still limited to five.
      const states = await inBatches(ids, async id => [id, await readStatus(id)] as const, services.readApi ? 16 : 5)
      return json(response, 200, { states: Object.fromEntries(states) })
    }
    if (url.pathname === `${liveApi}avatars`) {
      if (!ids.length) return json(response, 200, { avatars: {} })
      const sources = sourcesFor(identity?.user.id)
      const entries = await inBatches(ids, async id => {
        const face = await readAvatar(id)
        if (face?.uid) sources.rememberAvatar(id, face.uid, face.avatar)
        return [id, face?.avatar] as const
      })
      const avatars = Object.fromEntries(entries.filter((entry): entry is [string, string] => Boolean(entry[1])))
      return json(response, 200, { avatars })
    }
    if (url.pathname === `${liveApi}feed` || url.pathname === `${liveApi}events`) {
      if (!ids.length) return json(response, 400, { error: '请输入一个有效房间号' })
      if (connections >= maxViewerStreams) return json(response, 429, { error: '弹幕窗口连接数已满' })
      const archive = url.pathname === `${liveApi}events`
      const includeUnknown = archive && url.searchParams.get('includeUnknown') === '1'
      stream(response, ids, url.searchParams.get('batch') === '1', includeUnknown ? 'all' : archive)
      return
    }
    json(response, 404, { error: '接口不存在' })
  }

  return middleware
}

export function danmakuFeed(...options: Parameters<typeof createLiveMiddleware>): Plugin {
  const install = (server: import('vite').ViteDevServer | import('vite').PreviewServer) => {
    const clipper = createClipper()
    const middleware = createLiveMiddleware(options[0], { ...options[1], clipper })
    if (clipper) {
      server.httpServer?.once('close', clipper.close)
      server.middlewares.use((req, res, next) => {
        if (!clipPath((req.url || '').split('?')[0])) return next()
        void clipper.proxy(req, res).catch(next)
      })
    }
    server.middlewares.use(middleware)
  }
  return {
    name: 'openvup-dd-danmaku-feed',
    configureServer: install,
    configurePreviewServer: install,
  }
}
