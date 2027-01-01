import { classifyValueTier, isBlindGift } from './dd-events.ts'
import { mergeValuation, projectGiftAmounts } from './gift-valuation.ts'
import { createGiftIndex } from './gift-identity.ts'
import { mergeSuperChatTiming, normalizeSuperChatTiming } from './superchat-stack.ts'
import { liveApi, parseLiveGift, sanitizeBodyColorFields, type LiveGift, type LiveMessage, type LiveUpdate, type SuperChat } from './live-danmaku.ts'

export const phaseLabel = { connecting: '连接中', joined: '已连接', retrying: '重连中', unavailable: '不可用' }

export function roomLabel(state?: LiveUpdate) {
  return state?.limited ? '受限' : phaseLabel[state?.phase ?? 'connecting']
}

export function connectionSummary(ids: Iterable<string>, states: Record<string, LiveUpdate>) {
  const selected = new Set(ids)
  const counts = new Map<string, number>()
  for (const id of selected) {
    const label = roomLabel(states[id])
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const summary = [`${counts.get('已连接') ?? 0} / ${selected.size} 路已连接`]
  for (const label of ['连接中', '重连中', '受限', '不可用']) {
    if (counts.has(label)) summary.push(`${counts.get(label)} 路${label}`)
  }
  return summary.join(' · ')
}

export type History = { messages: LiveMessage[]; total: number }
export type Feed = History & { counts: Record<string, number>; byRoom: Record<string, History> }
export const emptyFeed: Feed = { messages: [], counts: {}, total: 0, byRoom: {} }

export type GiftHistory = { items: LiveGift[]; total: number }
export type GiftFeed = GiftHistory & { counts: Record<string, number>; byRoom: Record<string, GiftHistory> }
export const emptyGiftFeed: GiftFeed = { items: [], counts: {}, total: 0, byRoom: {} }

export type AudienceByRoom = Readonly<Partial<Record<string, string>>>

export type LiveFeedSnapshot = {
  feed: Feed
  gifts: GiftFeed
  states: Record<string, LiveUpdate>
  audience: AudienceByRoom
  reconnecting: boolean
  superChats: SuperChat[]
}

const emptyAudience: AudienceByRoom = {}
const formatAudienceCount = new Intl.NumberFormat('zh-CN')

const coalesceMs = 16
const maxFeedHistory = 300
const maxGiftHistory = 200
const maxSeenSuperChats = 200
const maxSeenGifts = 500

const arrivalOrder = new WeakMap<LiveMessage | LiveGift, number>()

export function mergeRoomHistories<T extends LiveMessage | LiveGift>(
  histories: readonly { items: readonly T[]; total: number }[],
  limit: number,
) {
  const total = histories.reduce((sum, history) => sum + history.total, 0)
  const items = histories.flatMap(history => history.items)
  // DanmakuFlow advances by received count, so keep arrival order even for late upstream events.
  items.sort((a, b) => (arrivalOrder.get(b) ?? 0) - (arrivalOrder.get(a) ?? 0))
  return { items: items.slice(0, limit), total }
}

// One fixed-size history for the wall and another for each subscribed room.
// A busy room cannot evict all of a quiet room's comments or gifts before it gets focus.
class Ring<T> {
  private readonly capacity: number
  private items: T[] = []
  total = 0
  constructor(capacity: number) { this.capacity = capacity }
  push(item: T) { this.items[this.total++ % this.capacity] = item }
  /** Replaces the newest entry matching `match` in place (keeps its history position). */
  replace(match: (item: T) => boolean, value: T) {
    for (let i = 0; i < this.items.length; i++) {
      const index = (this.total - 1 - i) % this.capacity
      if (match(this.items[index])) { this.items[index] = value; return }
    }
  }
  snapshot(): { items: T[]; total: number } {
    const items = new Array<T>(this.items.length)
    for (let i = 0; i < items.length; i++) items[i] = this.items[(this.total - 1 - i) % this.capacity]
    return { items, total: this.total }
  }
}

// SSE reconnects restart the upstream index. Combine the two public
// projections without ever using a prize price as the cost of its box.
function reconcilePayment(previous: LiveGift, incoming: LiveGift, next: LiveGift) {
  if (previous.giftValuation && incoming.giftValuation) {
    const giftValuation = mergeValuation(previous.giftValuation, incoming.giftValuation)
    const fields = projectGiftAmounts(giftValuation)
    Object.assign(next, fields, { giftValuation })
    if (fields.giftPaymentUnknown) next.amountRmb = undefined
    next.isPaid = fields.amountRmb > 0
    next.tier = classifyValueTier({ ...next, kind: 'gift', amountRmb: fields.amountRmb })
    return
  }
  // Older feeds did not include the separate valuation inputs. Prefer
  // explicit amounts and fail closed for ambiguous blind-box estimates.
  const blind = isBlindGift(next)
  const priority = (g: LiveGift) => {
    if (g.giftAmountSource === 'invalid') return 3
    if (g.giftPaymentUnknown || g.amountRmb === undefined) return 0
    if (g.giftAmountSource === 'item') return blind ? 0 : 1
    if (g.giftAmountSource === 'box') return 2
    // A legacy envelope cannot identify whether a direct amount is an
    // estimate. Once a box is known, trust only the box's own disclosure.
    if (blind && !isBlindGift(g) && !g.giftAmountSource) return 0
    return 4
  }
  if (blind && next.giftFaceValueRmb === undefined) {
    const item = [previous, incoming].find(g => g.giftAmountSource === 'item')
    if (item) next.giftFaceValueRmb = item.amountRmb
  }
  const preferPrevious = priority(previous) > priority(incoming)
    || (priority(previous) === priority(incoming) && Boolean(previous.giftAmountSource))
  const best = preferPrevious ? previous : incoming
  const amount = priority(best) ? best.amountRmb : undefined
  next.amountRmb = amount
  next.giftAmountSource = priority(best) ? best.giftAmountSource : undefined
  next.isPaid = amount !== undefined && amount > 0
  next.giftPaymentUnknown = amount === undefined ? true : undefined
  next.tier = classifyValueTier({ ...next, kind: 'gift', amountRmb: amount ?? 0 })
}

export class LiveFeedStore {
  private snapshot: LiveFeedSnapshot = {
    feed: emptyFeed,
    gifts: emptyGiftFeed,
    states: {},
    audience: emptyAudience,
    reconnecting: false,
    superChats: [],
  }
  private readonly listeners = new Set<() => void>()
  private readonly superChatListeners = new Set<() => void>()
  private currentKey = ''
  private currentIdentity: string | undefined
  private hasParams = false
  private cleanupConnection: (() => void) | undefined

  getSnapshot = (): LiveFeedSnapshot => this.snapshot

  getSuperChats = (): SuperChat[] => this.snapshot.superChats

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  subscribeSuperChats = (listener: () => void): (() => void) => {
    this.superChatListeners.add(listener)
    return () => { this.superChatListeners.delete(listener) }
  }

  private emit(patch: Partial<LiveFeedSnapshot>) {
    const prevSuperChats = this.snapshot.superChats
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
    if (patch.superChats !== undefined && patch.superChats !== prevSuperChats) {
      for (const listener of this.superChatListeners) listener()
    }
  }

  setParams(key: string, identity?: string) {
    if (this.hasParams && this.currentKey === key && this.currentIdentity === identity) return
    const identityChanged = this.hasParams && this.currentIdentity !== identity
    this.hasParams = true
    this.currentKey = key
    this.currentIdentity = identity

    this.cleanupConnection?.()
    this.cleanupConnection = undefined

    let nextSuperChats = identityChanged ? [] : this.snapshot.superChats
    if (!key) {
      this.emit({
        feed: emptyFeed,
        gifts: emptyGiftFeed,
        states: {},
        audience: emptyAudience,
        reconnecting: false,
        ...(identityChanged ? { superChats: nextSuperChats } : {}),
      })
      return
    }

    const ids = new Set(key.split(',').filter(Boolean))
    // First-seen Super Chat per id with its merged timing; presence means it is in this connection's history.
    const seenSuperChats = new Map<string, SuperChat>()
    type GiftReceipt = { gift: LiveGift; sourceId: string }
    const giftIndexes = new Map([...ids].map(id => [id, {
      seen: new Map<string, GiftReceipt>(),
      reconcile: createGiftIndex<GiftReceipt>(maxSeenGifts),
    }]))
    // Keep the retained array (and its reference) when every card still belongs to a subscribed room.
    if (nextSuperChats.some(message => !ids.has(message.roomId))) {
      nextSuperChats = nextSuperChats.filter(message => ids.has(message.roomId))
    }
    this.emit({
      feed: emptyFeed,
      gifts: emptyGiftFeed,
      states: {},
      audience: emptyAudience,
      reconnecting: false,
      ...(nextSuperChats !== this.snapshot.superChats ? { superChats: nextSuperChats } : {}),
    })

    const url = `${liveApi}feed?rooms=${encodeURIComponent(key)}&batch=1`
    let active = true
    let source: EventSource
    let lastActivity = Date.now()
    const wall = new Ring<LiveMessage>(maxFeedHistory)
    const rooms = new Map([...ids].map(id => [id, new Ring<LiveMessage>(maxFeedHistory)]))
    const dirtyRooms = new Set<string>()
    const counts: Record<string, number> = {}
    let roomSnapshots: Record<string, History> = {}
    let dirtyFeed = false

    const giftWall = new Ring<LiveGift>(maxGiftHistory)
    const giftRooms = new Map([...ids].map(id => [id, new Ring<LiveGift>(maxGiftHistory)]))
    const dirtyGiftRooms = new Set<string>()
    const giftCounts: Record<string, number> = {}
    let giftRoomSnapshots: Record<string, GiftHistory> = {}
    let dirtyGifts = false

    let pendingSuperChats: SuperChat[] | undefined
    let cooldownTimer: number | undefined

    const onCooldownEnd = () => {
      cooldownTimer = undefined
      if (!active) return
      if (dirtyFeed || dirtyGifts || pendingSuperChats !== undefined) flush()
    }

    const flush = () => {
      if (!active) return
      if (!dirtyFeed && !dirtyGifts && pendingSuperChats === undefined) return
      const patch: Partial<LiveFeedSnapshot> = {}
      if (dirtyFeed) {
        dirtyFeed = false
        if (dirtyRooms.size) {
          roomSnapshots = { ...roomSnapshots }
          for (const id of dirtyRooms) {
            const snap = rooms.get(id)!.snapshot()
            roomSnapshots[id] = { messages: snap.items, total: snap.total }
          }
          dirtyRooms.clear()
        }
        const wallSnap = wall.snapshot()
        patch.feed = { messages: wallSnap.items, total: wallSnap.total, counts: { ...counts }, byRoom: roomSnapshots }
      }
      if (dirtyGifts) {
        dirtyGifts = false
        if (dirtyGiftRooms.size) {
          giftRoomSnapshots = { ...giftRoomSnapshots }
          for (const id of dirtyGiftRooms) giftRoomSnapshots[id] = giftRooms.get(id)!.snapshot()
          dirtyGiftRooms.clear()
        }
        const giftWallSnap = giftWall.snapshot()
        patch.gifts = { items: giftWallSnap.items, total: giftWallSnap.total, counts: { ...giftCounts }, byRoom: giftRoomSnapshots }
      }
      if (pendingSuperChats !== undefined) {
        patch.superChats = pendingSuperChats
        pendingSuperChats = undefined
      }
      cooldownTimer ??= window.setTimeout(onCooldownEnd, coalesceMs)
      this.emit(patch)
    }

    const commitOrSchedule = () => {
      if (!active) return
      if (cooldownTimer === undefined) {
        flush()
      } else if (pendingSuperChats !== undefined) {
        const superChats = pendingSuperChats
        pendingSuperChats = undefined
        this.emit({ superChats })
      }
    }

    const receive = (item: LiveMessage, isSuperChat: boolean) => {
      if (!item || typeof item !== 'object') return
      if (!ids.has(item.roomId) || typeof item.id !== 'string' || typeof item.text !== 'string' || !Number.isFinite(item.occurredAt)) return
      item = sanitizeBodyColorFields(item)
      if (isSuperChat) {
        if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount <= 0) return
        lastActivity = Date.now()
        const incoming = normalizeSuperChatTiming({ ...item, amount: item.amount })
        const previous = pendingSuperChats ?? this.snapshot.superChats
        const inHistory = seenSuperChats.has(incoming.id)
        // A card retained across setParams has no history entry on this connection yet.
        const known = seenSuperChats.get(incoming.id) ?? previous.find(message => message.id === incoming.id)
        const chat = known ? mergeSuperChatTiming(known, incoming) : incoming
        if (known && inHistory && chat === known) return
        if (!known) {
          pendingSuperChats = [chat, ...previous].slice(0, 100)
        } else if (chat !== known) {
          pendingSuperChats = previous.map(message => message.id === chat.id ? chat : message)
        }
        if (inHistory) {
          const isChat = (message: LiveMessage) => message.id === chat.id
          const order = known && arrivalOrder.get(known)
          if (order !== undefined) arrivalOrder.set(chat, order)
          wall.replace(isChat, chat)
          rooms.get(chat.roomId)!.replace(isChat, chat)
          seenSuperChats.set(chat.id, chat)
          dirtyRooms.add(chat.roomId)
          dirtyFeed = true
          return
        }
        seenSuperChats.set(chat.id, chat)
        if (seenSuperChats.size > maxSeenSuperChats) seenSuperChats.delete(seenSuperChats.keys().next().value!)
        item = chat
      } else {
        if (item.amount !== undefined) return
        lastActivity = Date.now()
        counts[item.roomId] = (counts[item.roomId] ?? 0) + 1
      }
      arrivalOrder.set(item, wall.total)
      wall.push(item)
      rooms.get(item.roomId)!.push(item)
      dirtyRooms.add(item.roomId)
      dirtyFeed = true
    }

    const receiveGift = (raw: unknown) => {
      const gift = parseLiveGift(raw, ids)
      if (!gift) return
      lastActivity = Date.now()
      const { seen: seenGifts, reconcile: reconcileGift } = giftIndexes.get(gift.roomId)!
      const known = seenGifts.get(gift.id)
      if (known && (known.gift.roomId !== gift.roomId || (gift.revision ?? 0) <= (known.gift.revision ?? 0))) return

      const revise = (receipt: GiftReceipt) => {
        const previous = receipt.gift
        if (gift.id === receipt.sourceId && (gift.revision ?? 0) <= (previous.revision ?? 0)) return false
        // A new SSE connection starts a new ID/cursor space. Keep the first
        // row and don't lose richer facts when an older projection replays.
        if (previous.giftValuation?.currency && gift.giftValuation?.currency
          && previous.giftValuation.currency !== gift.giftValuation.currency) return false
        if ((gift.giftAmountSource === 'silver' && previous.giftAmountSource && previous.giftAmountSource !== 'silver')
          || (previous.giftAmountSource === 'silver' && gift.giftAmountSource && gift.giftAmountSource !== 'silver')) return false
        const next: LiveGift = {
          ...previous, ...gift, id: previous.id, occurredAt: previous.occurredAt,
          roomSessionId: previous.roomSessionId ?? gift.roomSessionId,
          revision: gift.revision, sender: previous.sender, senderUid: previous.senderUid,
          isHost: previous.isHost ?? (previous.senderUid && previous.senderUid === gift.senderUid ? gift.isHost : undefined),
        }
        reconcilePayment(previous, gift, next)
        const order = arrivalOrder.get(previous)
        if (order !== undefined) arrivalOrder.set(next, order)
        const matches = (value: LiveGift) => value.id === previous.id
        giftWall.replace(matches, next)
        giftRooms.get(gift.roomId)!.replace(matches, next)
        receipt.gift = next
        receipt.sourceId = gift.id
        return true
      }
      const current = reconcileGift(gift, () => {
        if (known) {
          revise(known)
          return known
        }
        giftCounts[gift.roomId] = (giftCounts[gift.roomId] ?? 0) + 1
        arrivalOrder.set(gift, giftWall.total)
        giftWall.push(gift)
        giftRooms.get(gift.roomId)!.push(gift)
        return { gift, sourceId: gift.id }
      }, revise)
      if (!current) return
      seenGifts.set(gift.id, current)
      if (seenGifts.size > maxSeenGifts) seenGifts.delete(seenGifts.keys().next().value!)
      dirtyGiftRooms.add(gift.roomId)
      dirtyGifts = true
    }

    const packet = (event: MessageEvent, kind: 'danmaku' | 'danmaku-batch' | 'superchat' | 'gift') => {
      if (!active) return
      let body
      try { body = JSON.parse(event.data) } catch { return }
      if (kind === 'danmaku-batch') {
        if (Array.isArray(body)) for (const item of body) receive(item, false)
      } else if (kind === 'gift') {
        receiveGift(body)
      } else {
        receive(body, kind === 'superchat')
      }
      commitOrSchedule()
    }

    const connect = () => {
      const current = new EventSource(url)
      source = current
      lastActivity = Date.now()
      current.onopen = () => {
        if (!active || source !== current) return
        lastActivity = Date.now()
        this.emit({ reconnecting: false })
      }
      current.onerror = () => {
        if (!active || source !== current) return
        const patch: Partial<LiveFeedSnapshot> = { reconnecting: true, states: {} }
        if (this.snapshot.audience !== emptyAudience) patch.audience = emptyAudience
        this.emit(patch)
      }
      current.addEventListener('pulse', () => { if (active && source === current) lastActivity = Date.now() })
      current.addEventListener('room', event => {
        if (!active || source !== current) return
        try {
          const update: LiveUpdate = JSON.parse((event as MessageEvent).data)
          if (ids.has(update.roomId) && Object.hasOwn(phaseLabel, update.phase)) {
            lastActivity = Date.now()
            const nextStates = { ...this.snapshot.states, [update.roomId]: update }
            if (update.phase !== 'joined' && Object.hasOwn(this.snapshot.audience, update.roomId)) {
              const nextAudience = { ...this.snapshot.audience }
              delete nextAudience[update.roomId]
              this.emit({
                states: nextStates,
                audience: Object.keys(nextAudience).length ? nextAudience : emptyAudience,
              })
            } else {
              this.emit({ states: nextStates })
            }
          }
        } catch { /* Ignore malformed envelopes. */ }
      })
      current.addEventListener('audience', event => {
        if (!active || source !== current) return
        try {
          const payload = JSON.parse((event as MessageEvent).data)
          if (!payload || typeof payload !== 'object') return
          const { roomId, count, cappedDisplay } = payload as { roomId?: unknown; count?: unknown; cappedDisplay?: unknown }
          if (typeof roomId !== 'string' || !ids.has(roomId)) return
          if (count === null) {
            lastActivity = Date.now()
            if (Object.hasOwn(this.snapshot.audience, roomId)) {
              const nextAudience = { ...this.snapshot.audience }
              delete nextAudience[roomId]
              this.emit({
                audience: Object.keys(nextAudience).length ? nextAudience : emptyAudience,
              })
            }
            return
          }
          if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return
          lastActivity = Date.now()
          const label = typeof cappedDisplay === 'string' && cappedDisplay.length <= 24
            && /^\d+(?:\.\d+)?(?:万|亿)?\+$/.test(cappedDisplay)
            ? cappedDisplay
            : formatAudienceCount.format(count)
          if (this.snapshot.audience[roomId] === label) return
          this.emit({ audience: { ...this.snapshot.audience, [roomId]: label } })
        } catch { /* Ignore malformed envelopes. */ }
      })
      for (const kind of ['danmaku', 'danmaku-batch', 'superchat', 'gift'] as const) {
        current.addEventListener(kind, event => { if (active && source === current) packet(event as MessageEvent, kind) })
      }
    }

    const checkConnection = () => {
      if (!active || document.hidden || !navigator.onLine) return
      if (source.readyState !== EventSource.CLOSED && Date.now() - lastActivity < 45_000) return
      source.close()
      this.emit({ reconnecting: true, states: {}, audience: emptyAudience })
      connect()
    }

    connect()
    document.addEventListener('visibilitychange', checkConnection)
    window.addEventListener('online', checkConnection)
    window.addEventListener('pageshow', checkConnection)
    const heartbeatCheck = window.setInterval(checkConnection, 15_000)
    this.cleanupConnection = () => {
      active = false
      source.close()
      window.clearTimeout(cooldownTimer)
      cooldownTimer = undefined
      dirtyFeed = false
      dirtyGifts = false
      dirtyRooms.clear()
      dirtyGiftRooms.clear()
      pendingSuperChats = undefined
      window.clearInterval(heartbeatCheck)
      document.removeEventListener('visibilitychange', checkConnection)
      window.removeEventListener('online', checkConnection)
      window.removeEventListener('pageshow', checkConnection)
    }
  }

  dispose() {
    this.cleanupConnection?.()
    this.cleanupConnection = undefined
    this.hasParams = false
    this.currentKey = ''
    this.currentIdentity = undefined
  }
}
