import { randomUUID } from 'node:crypto'
import {
  classifyValueTier,
  type DDEnergyBucket,
  type DDEvent,
  type DDRoomStats,
  type DDTimelineMarker,
} from '../src/dd-events.ts'
import { emoteUrl, isGuardLevel, normalizeBiliUid, roomIdPattern, type LiveUpdate } from '../src/live-danmaku.ts'
import { maskedAuthor, readComment, readSuperChat } from './bilibili-events.ts'
import { hasUnsafeIntegerToken, parseBiliJson } from './bilibili-json.ts'
import { giftPayment, readGiftEvents, type GiftValuation } from './live-gifts.ts'
import { readRoomEntry } from './room-entry.ts'
import { MAX_ROOMS_RETAINED, roundRmb, createEventStats } from './dd-event-stats.ts'
import { EventRing, createEventQueries } from './dd-event-queries.ts'
import { createViewerSubscriptions, type UpstreamSuperChat } from './dd-viewer-subscriptions.ts'

export type { DDSearchOptions } from './dd-event-queries.ts'

const MAX_VALUE_LEDGER = 5000
const MAX_ROOM_BUFFER = 4000
const MAX_MARKERS = 1000
const MAX_WATCHED_UIDS = 2048
const MAX_TRANSACTION_IDS = 20_000
const GUARD_DEDUP_WINDOW_MS = 8000
const MAX_PENDING_GUARDS = 512

type EventDraft = Omit<DDEvent, 'seq' | 'id' | 'roomSessionId' | 'tier' | 'isPaid'> & { id?: string }

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function cleanString(value: unknown, limit = 240): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, limit) : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  if (typeof value === 'bigint') {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  return undefined
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'bigint') {
    const n = Number(value)
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  return undefined
}

function stripCopyWritingTags(text: string): string {
  return text.replace(/<%([^%]+)%>/g, '$1').trim()
}

function guardRoleName(level: number | undefined): string {
  if (level === 1) return '总督'
  if (level === 2) return '提督'
  return '舰长'
}

function giftText(name: string, quantity: number, box?: string) {
  return `送出 ${name} ×${quantity}${box ? `（来自${box}）` : ''}`
}

export function createDDEventEngine() {
  let nextSeq = 0
  const roomOwners = new Map<string, string>()
  const knownWatchedUids = new Set<string>()
  const roomSessionCounters = new Map<string, number>()
  const roomWasOffline = new Set<string>()
  const roomBuffers = new Map<string, EventRing>()
  const eventsBySeq = new Map<number, DDEvent>()
  const scRevisions = new Map<string, number>()
  const superChatsById = new Map<string, DDEvent>()
  const guardOrderKeys = new Map<string, string>()
  const recentGuardToasts = new Map<string, { at: number; order?: string; paired?: boolean }>()
  const pendingGuards = new Map<string, { draft: EventDraft; masked: boolean; timer: ReturnType<typeof setTimeout>; at: number; order?: string }>()
  type GiftTransaction = { event: DDEvent; valuation: GiftValuation; giftId?: string; nameKey: string }
  const seenTransactions = new Map<string, true | GiftTransaction>()
  const giftOrdersByName = new Map<string, Set<GiftTransaction>>()
  const revisedGifts = new Map<number, DDEvent>()
  const valueLedger: DDEvent[] = []
  const markers: DDTimelineMarker[] = []

  const { subscribers, subscribeViewer, lastRoomState } = createViewerSubscriptions(
    ingestCommand, upsertSuperChat, addHighlightUids,
  )
  const {
    dropRoom, recordTotal, getRoomTotal, hasRoomStats, ensureRoomStats, getRoomStats, recordRoomStats,
    recordEnergy, getRoomEnergy, adjustGiftTotals, projectForViewer, reviseIdentity,
    recordUidFootprint, getUidFootprint, recentForUid,
  } = createEventStats(() => nextSeq, knownWatchedUids, (roomId, snapshot) => {
    for (const sub of subscribers) {
      if (sub.rooms.has(roomId)) sub.onEnergy(snapshot)
    }
  })
  const { search, getContextWindow } = createEventQueries({
    roomBuffers, eventsBySeq, valueLedger, recentForUid, projectForViewer,
  })

  function getRoomSessionId(roomId: string): string {
    let idx = roomSessionCounters.get(roomId)
    if (!idx) {
      idx = 1
      roomSessionCounters.set(roomId, idx)
    }
    return `${roomId}:s${idx}`
  }

  function repeatedTransaction(key: string): boolean {
    if (seenTransactions.has(key)) return true
    rememberTransaction(key, true)
    return false
  }

  function rememberTransaction(key: string, value: true | GiftTransaction) {
    seenTransactions.set(key, value)
    if (seenTransactions.size <= MAX_TRANSACTION_IDS) return
    const [oldKey, old] = seenTransactions.entries().next().value!
    seenTransactions.delete(oldKey)
    if (old !== true) {
      const names = giftOrdersByName.get(old.nameKey)!
      names.delete(old)
      if (!names.size) giftOrdersByName.delete(old.nameKey)
    }
  }

  function bumpRoomSession(roomId: string) {
    const next = (roomSessionCounters.get(roomId) ?? 1) + 1
    roomSessionCounters.set(roomId, next)
  }

  function ensureRoomBuffer(roomId: string): EventRing {
    const existing = roomBuffers.get(roomId)
    if (existing) {
      roomBuffers.delete(roomId)
      roomBuffers.set(roomId, existing)
      return existing
    }
    if (roomBuffers.size >= MAX_ROOMS_RETAINED) {
      const oldestRoom = roomBuffers.keys().next().value!
      const evicted = roomBuffers.get(oldestRoom)
      if (evicted) {
        for (const ev of evicted.valuesChronological()) {
          if (ev.tier === 'C') eventsBySeq.delete(ev.seq)
        }
      }
      roomBuffers.delete(oldestRoom)
      dropRoom(oldestRoom)
    }
    const ring = new EventRing(MAX_ROOM_BUFFER)
    roomBuffers.set(roomId, ring)
    return ring
  }

  function commitEvent(draft: EventDraft): DDEvent {
    const seq = ++nextSeq
    const isHost = Boolean(
      draft.senderUid && roomOwners.get(draft.roomId) && draft.senderUid === roomOwners.get(draft.roomId),
    )
    const isWatchedUid = Boolean(draft.senderUid && knownWatchedUids.has(draft.senderUid))
    const amountRmb = roundRmb(draft.amountRmb)
    const isPaid = amountRmb > 0
    const tier = classifyValueTier({
      amountRmb,
      kind: draft.kind,
      giftFaceValueRmb: draft.giftFaceValueRmb,
      isHost,
      isWatchedUid,
    })

    const event: DDEvent = {
      ...draft,
      seq,
      id: draft.id ?? `ev:${seq}`,
      roomSessionId: getRoomSessionId(draft.roomId),
      amountRmb,
      isPaid,
      tier,
      ...(isHost ? { isHost: true } : {}),
      ...(isWatchedUid ? { isWatchedUid: true } : {}),
    }

    const ring = ensureRoomBuffer(event.roomId)
    ring.push(event)
    recordTotal(event)
    eventsBySeq.set(event.seq, event)
    if (eventsBySeq.size > MAX_ROOMS_RETAINED * MAX_ROOM_BUFFER + MAX_VALUE_LEDGER) {
      const oldestSeq = eventsBySeq.keys().next().value
      if (oldestSeq !== undefined) eventsBySeq.delete(oldestSeq)
    }

    if (event.tier !== 'C') {
      valueLedger.unshift(event)
      if (valueLedger.length > MAX_VALUE_LEDGER) valueLedger.pop()
    }

    recordUidFootprint(event)
    recordEnergy(event)
    recordRoomStats(event)
    return event
  }

  function reviseGift(transaction: GiftTransaction, incoming: GiftValuation): DDEvent | undefined {
    const { event, valuation: old } = transaction
    if (old.currency && incoming.currency && old.currency !== incoming.currency) return
    const invalidTotal = old.reported === null || incoming.reported === null
    const value: GiftValuation = {
      currency: old.currency ?? incoming.currency,
      reported: old.reported ?? incoming.reported ?? (invalidTotal ? null : undefined),
      itemValue: incoming.fromBox && !old.fromBox ? incoming.itemValue ?? old.itemValue : old.itemValue ?? incoming.itemValue,
      boxCost: old.boxCost ?? incoming.boxCost,
      fromBox: old.fromBox ?? incoming.fromBox,
      boxName: old.boxName ?? incoming.boxName,
    }
    transaction.valuation = value
    const payment = giftPayment(value)
    const amount = payment.amountRmb ?? 0
    const unknown = payment.amountRmb === undefined
    if (amount === event.amountRmb && unknown === !!event.giftPaymentUnknown &&
        payment.giftFaceValueRmb === event.giftFaceValueRmb && payment.blindGiftName === event.blindBoxName) return

    const previous = { amountRmb: event.amountRmb, tier: event.tier, isPaid: event.isPaid }
    event.amountRmb = amount
    event.giftPaymentUnknown = unknown || undefined
    event.giftFaceValueRmb = payment.giftFaceValueRmb
    event.blindBoxName = payment.blindGiftName
    event.text = giftText(event.giftName!, event.quantity!, event.blindBoxName)
    event.isPaid = amount > 0
    event.tier = classifyValueTier(event)
    event.revision = ++nextSeq
    revisedGifts.delete(event.seq)
    revisedGifts.set(event.seq, event)
    if (revisedGifts.size > MAX_VALUE_LEDGER) revisedGifts.delete(revisedGifts.keys().next().value!)

    adjustGiftTotals(event, amount - previous.amountRmb, Number(event.isPaid) - Number(previous.isPaid))
    recordEnergy(event, previous)
    if ((previous.tier === 'C') !== (event.tier === 'C')) {
      if (event.tier === 'C') {
        const index = valueLedger.indexOf(event)
        if (index >= 0) valueLedger.splice(index, 1)
      } else {
        const index = valueLedger.findIndex(item => item.seq < event.seq)
        valueLedger.splice(index < 0 ? valueLedger.length : index, 0, event)
        if (valueLedger.length > MAX_VALUE_LEDGER) valueLedger.pop()
      }
    }
    for (const marker of markers) {
      if (marker.triggerEvent?.seq === event.seq) Object.assign(marker.triggerEvent, {
        tier: event.tier, amountRmb: amount, giftFaceValueRmb: event.giftFaceValueRmb,
        giftPaymentUnknown: event.giftPaymentUnknown, blindBoxName: event.blindBoxName, text: event.text,
      })
    }
    return event
  }

  function broadcastEvents(roomId: string, events: DDEvent[]) {
    if (!events.length) return
    for (const sub of subscribers) {
      if (!sub.rooms.has(roomId)) continue
      sub.onEvents(events.map(ev => projectForViewer(ev, sub.highlightUids)))
    }
  }

  function takePendingGuard(key: string) {
    const pending = pendingGuards.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingGuards.delete(key)
    return pending
  }

  function flushPendingGuard(key: string) {
    const pending = takePendingGuard(key)
    if (pending) broadcastEvents(pending.draft.roomId, [commitEvent(pending.draft)])
  }

  function upsertSuperChat(roomId: string, chat: UpstreamSuperChat, fallbackNow = Date.now()): DDEvent[] {
    const scId = `sc:${roomId}:${chat.upstreamId}`
    const existing = superChatsById.get(scId)
    if (existing) {
      const compatible = !existing.senderUid || !chat.senderUid || existing.senderUid === chat.senderUid
      const gainedUid = !existing.senderUid && compatible && chat.senderUid
      const newName = !existing.sender && compatible && chat.sender
      const newAvatar = !existing.senderAvatar && compatible && chat.avatar
      const newMedal = !existing.medal && compatible && chat.medal
      const end = !existing.scExpiresAt && chat.expiresAt
      const duration = !existing.scDurationSec && chat.durationSec
      const updatedText = compatible && chat.text && chat.text !== existing.text
      if (!(gainedUid || newName || newAvatar || newMedal || end || duration || updatedText)) return []
      if (updatedText) existing.text = chat.text
      if (end) existing.scExpiresAt = end
      if (duration) existing.scDurationSec = duration
      if (newName) existing.sender = newName
      if (newAvatar) existing.senderAvatar = existing.iconUrl = newAvatar
      if (newMedal) existing.medal = newMedal
      if (gainedUid) {
        existing.senderUid = gainedUid
        if (roomOwners.get(roomId) === gainedUid) existing.isHost = true
        if (knownWatchedUids.has(gainedUid)) existing.isWatchedUid = true
        existing.tier = classifyValueTier(existing)
      }
      reviseIdentity(existing, Boolean(gainedUid), newName || undefined, newAvatar || undefined)
      // Keep the event's seq stable for timeline anchors; advance the stream cursor for offline viewers.
      scRevisions.set(scId, ++nextSeq)
      broadcastEvents(roomId, [existing])
      return [existing]
    }
    const ev = commitEvent({
      id: scId,
      roomId,
      occurredAt: chat.occurredAt ?? fallbackNow,
      kind: 'superchat',
      amountRmb: chat.amount,
      text: chat.text,
      ...(chat.sender ? { sender: chat.sender } : {}),
      ...(chat.senderUid ? { senderUid: chat.senderUid } : {}),
      ...(chat.avatar ? { senderAvatar: chat.avatar, iconUrl: chat.avatar } : {}),
      ...(chat.medal ? { medal: chat.medal } : {}),
      ...(chat.expiresAt ? { scExpiresAt: chat.expiresAt } : {}),
      ...(chat.durationSec ? { scDurationSec: chat.durationSec } : {}),
      ...(chat.color ? { scColor: chat.color } : {}),
    })
    superChatsById.set(scId, ev)
    if (superChatsById.size > MAX_VALUE_LEDGER) {
      const oldest = superChatsById.keys().next().value!
      superChatsById.delete(oldest)
      scRevisions.delete(oldest)
    }
    broadcastEvents(roomId, [ev])
    return [ev]
  }

  function ingestCommand(roomId: string, rawPayload: unknown, now = Date.now(), wireJSON?: string): DDEvent[] {
    let sourcePayload: unknown = rawPayload
    if (typeof rawPayload === 'string') {
      try { sourcePayload = parseBiliJson(rawPayload) } catch { return [] }
    } else if (typeof wireJSON === 'string' && hasUnsafeIntegerToken(wireJSON)) {
      try { sourcePayload = parseBiliJson(wireJSON) } catch { /* Fall back to caller payload. */ }
    }
    const payload = asRecord(sourcePayload)
    const rawCmd = typeof payload.cmd === 'string' ? payload.cmd : ''
    if (!rawCmd) return []
    const cmd = rawCmd.split(':', 1)[0]
    const data = asRecord(payload.data)

    // Purge stale guard dedup entries opportunistically
    if (recentGuardToasts.size > 256) {
      for (const [key, item] of recentGuardToasts) {
        if (now - item.at > GUARD_DEDUP_WINDOW_MS) recentGuardToasts.delete(key)
      }
    }

    if (cmd === 'DANMU_MSG') {
      const comment = readComment(payload, roomId)
      if (!comment) return []
      const ev = commitEvent({
        roomId,
        occurredAt: now,
        kind: 'danmaku',
        amountRmb: 0,
        text: comment.text,
        ...(comment.sender ? { sender: comment.sender } : {}),
        ...(comment.senderUid ? { senderUid: comment.senderUid } : {}),
        ...(comment.avatar ? { senderAvatar: comment.avatar } : {}),
        ...(comment.medal ? { medal: comment.medal } : {}),
        ...(comment.emotes ? { emotes: comment.emotes } : {}),
        ...(comment.textColor !== undefined ? { textColor: comment.textColor } : {}),
        ...(comment.guardLevel ? { guardLevel: comment.guardLevel } : {}),
      })
      broadcastEvents(roomId, [ev])
      return [ev]
    }

    if (cmd === 'SUPER_CHAT_MESSAGE' || cmd === 'SUPER_CHAT_MESSAGE_JPN') {
      const sc = readSuperChat(payload)
      if (!sc) return []
      return upsertSuperChat(roomId, sc, now)
    }

    if (cmd === 'SUPER_CHAT_MESSAGE_DELETE') {
      const ids = Array.isArray(data.ids) ? data.ids : []
      const updated: DDEvent[] = []
      for (const rawId of ids) {
        const upstreamId = typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : cleanString(rawId, 32)
        if (!upstreamId) continue
        const target = superChatsById.get(`sc:${roomId}:${upstreamId}`)
        if (target && !target.retracted) {
          target.retracted = true
          scRevisions.set(target.id, ++nextSeq)
          updated.push(target)
        }
      }
      if (updated.length) broadcastEvents(roomId, updated)
      return updated
    }

    if (cmd === 'SEND_GIFT' || cmd === 'SEND_GIFT_V2') {
      const emitted: DDEvent[] = []
      for (const { gift: g, payment, valuation } of readGiftEvents(cmd, data)) {
        const tid = payment.transactionId
        const nameKey = tid && JSON.stringify(['gift-name', roomId, tid, g.giftName])
        const key = tid && g.giftId ? JSON.stringify(['gift-id', roomId, tid, g.giftId]) : nameKey
        if (key && nameKey) {
          let existing = seenTransactions.get(key)
          if (!existing) {
            const names = giftOrdersByName.get(nameKey)
            // A sparse projection can match by name only when the item is unambiguous.
            if (!g.giftId && names && names.size > 1) continue
            if (names?.size === 1) {
              const candidate = names.values().next().value!
              if (!candidate.giftId || !g.giftId) existing = candidate
            }
          }
          if (existing && existing !== true) {
            if (existing.event.quantity !== g.quantity) continue
            if (!existing.giftId && g.giftId) {
              seenTransactions.delete(nameKey)
              existing.giftId = g.giftId
              rememberTransaction(key, existing)
            }
            const revised = reviseGift(existing, valuation)
            if (revised) emitted.push(revised)
            continue
          }
        }
        const event = commitEvent({
          roomId,
          occurredAt: g.occurredAt ?? now,
          kind: 'gift',
          amountRmb: payment.amountRmb ?? 0,
          ...(payment.amountRmb === undefined ? { giftPaymentUnknown: true } : {}),
          ...(payment.giftFaceValueRmb !== undefined ? { giftFaceValueRmb: payment.giftFaceValueRmb } : {}),
          ...(payment.blindGiftName ? { blindBoxName: payment.blindGiftName } : {}),
          giftName: g.giftName,
          quantity: g.quantity,
          text: giftText(g.giftName, g.quantity, payment.blindGiftName),
          ...(g.sender ? { sender: g.sender } : {}),
          ...(g.senderUid ? { senderUid: g.senderUid } : {}),
          ...(g.avatar ? { senderAvatar:g.avatar } : {}),
          ...(g.medal ? { medal:g.medal } : {}),
          ...(g.guardLevel ? { guardLevel:g.guardLevel } : {}),
          ...(g.iconUrl ? { iconUrl: g.iconUrl } : {}),
        })
        emitted.push(event)
        if (key && nameKey) {
          const transaction = { event, valuation, giftId: g.giftId, nameKey }
          const names = giftOrdersByName.get(nameKey) ?? new Set<GiftTransaction>()
          names.add(transaction)
          giftOrdersByName.set(nameKey, names)
          rememberTransaction(key, transaction)
        }
      }
      broadcastEvents(roomId, emitted)
      return emitted
    }

    // COMBO_SEND is a cumulative snapshot of gifts already delivered as individual events.
    if (cmd === 'COMBO_SEND') return []

    if (cmd === 'GUARD_BUY' || cmd === 'USER_TOAST_MSG' || cmd === 'USER_TOAST_MSG_V2') {
      const senderInfo = asRecord(data.sender_uinfo)
      const uinfo = asRecord(data.uinfo)
      const userInfo = asRecord(data.user_info)
      const guardInfo = asRecord(data.guard_info)
      const payInfo = asRecord(data.pay_info)
      const guardLevel = asPositiveNumber(guardInfo.guard_level ?? data.guard_level)
      if (!isGuardLevel(guardLevel)) return []
      const numRaw = asPositiveNumber(payInfo.num ?? data.num)
      const quantity = numRaw && Number.isSafeInteger(numRaw) ? numRaw : 1
      const roleName = cleanString(guardInfo.role_name ?? data.role_name ?? data.gift_name, 32) ?? guardRoleName(guardLevel)
      const order = cleanString(payInfo.payflow_id ?? data.payflow_id, 128)
      const orderKey = order && JSON.stringify([roomId, 'order', order])
      const previousKey = orderKey && guardOrderKeys.get(orderKey)
      const masked = maskedAuthor(data, senderInfo, uinfo, userInfo)
        || Boolean(previousKey && pendingGuards.get(previousKey)?.masked)
      const sender = masked ? undefined : cleanString(asRecord(senderInfo.base).name, 64)
        ?? cleanString(asRecord(uinfo.base).name, 64)
        ?? cleanString(asRecord(userInfo.base).name, 64)
        ?? cleanString(data.username, 64)
        ?? cleanString(data.uname, 64)
        ?? cleanString(userInfo.uname, 64)
      const senderUid = masked ? undefined : normalizeBiliUid(senderInfo.uid)
        ?? normalizeBiliUid(uinfo.uid)
        ?? normalizeBiliUid(userInfo.uid)
        ?? normalizeBiliUid(data.uid)
      if (!masked && !senderUid && !sender) return []
      const toastMsg = masked ? undefined : cleanString(data.toast_msg, 240)
      // Pair an explicit order across differing public and masked projections.
      // Without an order, two masked purchases cannot safely be paired.
      const dedupKey = previousKey || (masked ? orderKey || randomUUID() : JSON.stringify([roomId, senderUid ?? sender, guardLevel, quantity]))
      // Some broadcasts omit the order on one half. Keep the public participant
      // key for those pairs and let an explicit order find it across masking.
      if (orderKey && !previousKey) {
        guardOrderKeys.set(orderKey, dedupKey)
        if (guardOrderKeys.size > MAX_TRANSACTION_IDS) guardOrderKeys.delete(guardOrderKeys.keys().next().value!)
      }
      const isBuy = cmd === 'GUARD_BUY'
      if (order && repeatedTransaction(JSON.stringify([isBuy ? 'guard-buy' : 'guard-toast', roomId, order]))) return []
      const priceSeeds = asPositiveNumber(payInfo.price ?? data.price) ?? 0
      const text = toastMsg ? stripCopyWritingTags(toastMsg) : `开通 ${roleName} ×${quantity}`
      const senderAvatar = masked ? undefined : emoteUrl(
        asRecord(senderInfo.base).face
        ?? asRecord(uinfo.base).face
        ?? userInfo.face
        ?? asRecord(userInfo.base).face
        ?? data.face,
      )
      const draft: EventDraft = {
        roomId,
        occurredAt: now,
        kind: 'guard',
        amountRmb: isBuy ? 0 : roundRmb(priceSeeds / 1000),
        guardLevel,
        giftName: roleName,
        quantity,
        text,
        ...(sender ? { sender } : {}),
        ...(senderUid ? { senderUid } : {}),
        ...(senderAvatar ? { senderAvatar } : {}),
      }
      if (isBuy) {
        const toast = recentGuardToasts.get(dedupKey)
        if (toast && !toast.paired && (!order || !toast.order || toast.order === order) && now - toast.at <= GUARD_DEDUP_WINDOW_MS) {
          toast.paired = true
          return []
        }
        // GUARD_BUY provides the list price. Wait for the matching toast's settled amount.
        flushPendingGuard(dedupKey)
        if (pendingGuards.size >= MAX_PENDING_GUARDS) flushPendingGuard(pendingGuards.keys().next().value!)
        const timer = setTimeout(() => flushPendingGuard(dedupKey), GUARD_DEDUP_WINDOW_MS)
        timer.unref()
        pendingGuards.set(dedupKey, { draft, masked, timer, at: now, order })
        return []
      }
      const pending = pendingGuards.get(dedupKey)
      const matchesBuy = Boolean(pending && (!order || !pending.order || order === pending.order) && now - pending.at <= GUARD_DEDUP_WINDOW_MS)
      if (matchesBuy) takePendingGuard(dedupKey)
      const ev = commitEvent(pending && matchesBuy ? { ...draft, occurredAt: pending.at } : draft)
      recentGuardToasts.set(dedupKey, { at: now, order, paired: matchesBuy })
      broadcastEvents(roomId, [ev])
      return [ev]
    }

    if (cmd === 'ENTRY_EFFECT' || cmd === 'INTERACT_WORD' || cmd === 'INTERACT_WORD_V2') {
      const parsedEntry = readRoomEntry(cmd, data)
      if (!parsedEntry && (cmd !== 'ENTRY_EFFECT' || maskedAuthor(data, data.uinfo))) return []
      const uinfo = asRecord(data.uinfo)
      const senderUid = parsedEntry?.uid ?? normalizeBiliUid(data.uid) ?? normalizeBiliUid(uinfo.uid)
      const sender = parsedEntry?.sender
        ?? cleanString(data.uname, 64)
        ?? cleanString(asRecord(uinfo.base).name, 64)
      const senderAvatar = parsedEntry?.avatar ?? emoteUrl(data.face ?? asRecord(uinfo.base).face)
      const copy = cmd === 'ENTRY_EFFECT'
        ? (cleanString(data.copy_writing, 240) ?? cleanString(data.copy_writing_v2, 240))
        : undefined
      const text = copy ? stripCopyWritingTags(copy) : '进入直播间'
      const ev = commitEvent({
        roomId,
        occurredAt: now,
        kind: 'entry',
        ...(parsedEntry?.medal ? { medal: parsedEntry.medal } : {}),
        ...(parsedEntry?.guardLevel ? { guardLevel: parsedEntry.guardLevel } : {}),
        amountRmb: 0,
        text,
        ...(sender ? { sender } : {}),
        ...(senderUid ? { senderUid } : {}),
        ...(senderAvatar ? { senderAvatar } : {}),
      })
      broadcastEvents(roomId, [ev])
      return [ev]
    }

    if (cmd === 'ONLINE_RANK_COUNT') {
      const count = asNonNegativeInt(data.count ?? data.online_count)
      if (count !== undefined) ensureRoomStats(roomId, now).onlineCount = count
      return []
    }

    if (cmd === 'WATCHED_CHANGE') {
      const stats = ensureRoomStats(roomId, now)
      const num = asNonNegativeInt(data.num)
      if (num !== undefined) stats.watchedCount = num
      const text = cleanString(data.text_small ?? data.text_large, 48)
      if (text) stats.watchedText = text
      return []
    }

    if (cmd === 'LIKE_INFO_V3_UPDATE') {
      const likes = asNonNegativeInt(data.click_count)
      if (likes !== undefined) ensureRoomStats(roomId, now).likeCount = likes
      return []
    }

    if (cmd === 'ROOM_REAL_TIME_MESSAGE_UPDATE') {
      const fans = asNonNegativeInt(data.fans)
      if (fans !== undefined) {
        const stats = ensureRoomStats(roomId, now)
        if (stats.initialFansCount === undefined) stats.initialFansCount = fans
        stats.fansCount = fans
      }
      return []
    }

    if (cmd === 'DM_INTERACTION') {
      let text = cleanString(data.msg, 200)
      if (!text && typeof data.data === 'string' && data.data.length <= 8192) {
        try {
          const parsed = asRecord(JSON.parse(data.data))
          const combo = Array.isArray(parsed.combo) ? asRecord(parsed.combo[0]) : undefined
          const content = cleanString(combo?.content, 120)
          const cnt = asPositiveNumber(combo?.cnt)
          if (content && cnt) text = `弹幕连击「${content}」×${cnt}`
        } catch { /* Optional interaction payload */ }
      }
      if (!text) return []
      const ev = commitEvent({
        roomId,
        occurredAt: now,
        kind: 'room',
        amountRmb: 0,
        text,
      })
      broadcastEvents(roomId, [ev])
      return [ev]
    }

    if (cmd === 'LIVE' || cmd === 'PREPARING' || cmd === 'ROOM_CHANGE' || cmd === 'NOTICE_MSG' || cmd === 'COMMON_NOTICE_DANMAKU') {
      if (cmd === 'PREPARING') {
        roomWasOffline.add(roomId)
      } else if (cmd === 'LIVE' && roomWasOffline.has(roomId)) {
        roomWasOffline.delete(roomId)
        bumpRoomSession(roomId)
      }
      let text = ''
      if (cmd === 'LIVE') text = '直播间已开始直播'
      else if (cmd === 'PREPARING') text = '直播间已下播或进入轮播'
      else if (cmd === 'ROOM_CHANGE') {
        const area = [cleanString(data.parent_area_name, 48), cleanString(data.area_name, 48)].filter(Boolean).join(' / ')
        return updateRoomTitle(roomId, data.title, 'push', now, area)
      } else {
        const segments = Array.isArray(data.content_segments)
          ? data.content_segments.map(seg => cleanString(asRecord(seg).text, 120) ?? '').join('').trim()
          : ''
        const notice = cleanString(payload.msg_common, 240)
          ?? cleanString(data.notice_msg, 240)
          ?? cleanString(data.content, 240)
          ?? segments
        if (!notice) return []
        text = stripCopyWritingTags(notice)
      }
      const ev = commitEvent({
        roomId,
        occurredAt: now,
        kind: 'room',
        amountRmb: 0,
        text,
      })
      broadcastEvents(roomId, [ev])
      return [ev]
    }

    return []
  }

  // Reading a channel establishes a baseline, not a change witnessed on air.
  function seedRoomTitle(roomId: string, value: unknown) {
    const title = cleanString(value, 120)
    if (title) ensureRoomStats(roomId).title = title
  }

  function roomTitle(roomId: string) {
    return hasRoomStats(roomId) ? ensureRoomStats(roomId).title : undefined
  }

  function updateRoomTitle(roomId: string, value: unknown, source: 'push' | 'poll', now = Date.now(), area = ''): DDEvent[] {
    const title = cleanString(value, 120)
    const stats = ensureRoomStats(roomId, now)
    const previous = stats.title
    const changed = title && title !== previous
    const areaChanged = area && area !== stats.areaName
    if (!changed && !areaChanged) return []
    if (areaChanged) stats.areaName = area
    if (changed) {
      stats.title = title
      stats.titleChangeCount++
    }
    const text = [
      changed ? '标题更新：' + (previous ? previous + ' → ' : '') + title : '',
      areaChanged ? '分区：' + area : '',
      source === 'poll' ? '定时核对发现' : '',
    ].filter(Boolean).join(' · ')
    const ev = commitEvent({
      roomId, occurredAt: now, kind: 'room', amountRmb: 0, text,
      ...(changed ? { titleChange: { previous, title, source } } : {}),
    })
    if (changed) {
      // Keep rare title changes searchable after a burst of chat fills the live list.
      stats.recentTitleChanges = [ev, ...(stats.recentTitleChanges ?? [])].slice(0, 20)
    }
    broadcastEvents(roomId, [ev])
    return [ev]
  }

  function addHighlightUids(uids: Iterable<string>) {
    for (const raw of uids) {
      const uid = normalizeBiliUid(raw)
      if (!uid) continue
      if (!knownWatchedUids.has(uid)) {
        if (knownWatchedUids.size >= MAX_WATCHED_UIDS) {
          knownWatchedUids.delete(knownWatchedUids.values().next().value!)
        }
        knownWatchedUids.add(uid)
      }
    }
  }

  function setRoomOwner(roomId: string, ownerUid?: string) {
    const normalized = normalizeBiliUid(ownerUid)
    if (roomIdPattern.test(roomId) && normalized) roomOwners.set(roomId, normalized)
  }

  function listMarkers(roomId?: string): DDTimelineMarker[] {
    return (roomId ? markers.filter(m => m.roomId === roomId) : markers).map(m => ({ ...m }))
  }

  function addMarker(input: {
    roomId: string
    occurredAt?: number
    label?: string
    triggerSeq?: number
  }): DDTimelineMarker | undefined {
    if (!roomIdPattern.test(input.roomId)) return undefined
    const trigger = input.triggerSeq !== undefined ? eventsBySeq.get(input.triggerSeq) : undefined
    if (trigger && trigger.roomId !== input.roomId) return undefined
    const now = Date.now()
    const occurredAt = trigger?.occurredAt
      ?? (typeof input.occurredAt === 'number' && Number.isFinite(input.occurredAt) && input.occurredAt > 0 ? input.occurredAt : now)
    const defaultLabel = trigger
      ? `${trigger.sender ? `${trigger.sender}：` : ''}${trigger.text}`.slice(0, 80)
      : `高光打点 · 房间 ${input.roomId}`
    const marker: DDTimelineMarker = {
      id: `mk:${randomUUID()}`,
      roomId: input.roomId,
      roomSessionId: trigger?.roomSessionId ?? getRoomSessionId(input.roomId),
      occurredAt,
      createdAt: now,
      label: cleanString(input.label, 100) ?? defaultLabel,
      ...(trigger ? {
        triggerEvent: {
          seq: trigger.seq,
          kind: trigger.kind,
          tier: trigger.tier,
          amountRmb: trigger.amountRmb,
          ...(trigger.giftFaceValueRmb !== undefined ? { giftFaceValueRmb: trigger.giftFaceValueRmb } : {}),
          ...(trigger.blindBoxName ? { blindBoxName: trigger.blindBoxName } : {}),
          ...(trigger.giftPaymentUnknown ? { giftPaymentUnknown: true } : {}),
          ...(trigger.sender ? { sender: trigger.sender } : {}),
          ...(trigger.senderUid ? { senderUid: trigger.senderUid } : {}),
          text: trigger.text,
        },
      } : {}),
    }
    markers.unshift(marker)
    if (markers.length > MAX_MARKERS) markers.pop()
    for (const sub of subscribers) if (sub.rooms.has(marker.roomId)) sub.onMarker('upsert', marker)
    return marker
  }

  function removeMarker(id: string): boolean {
    const idx = markers.findIndex(m => m.id === id)
    if (idx < 0) return false
    const [marker] = markers.splice(idx, 1)
    for (const sub of subscribers) if (sub.rooms.has(marker.roomId)) sub.onMarker('delete', { id })
    return true
  }

  function getRoomSnapshot(rooms: readonly string[]) {
    const energy: Record<string, DDEnergyBucket[]> = {}
    const states: Record<string, LiveUpdate> = {}
    const paidTotalsByRoom: Record<string, number> = {}
    const countsByRoom: Record<string, number> = {}
    const roomStats: Record<string, DDRoomStats> = {}
    for (const id of rooms) {
      const buckets = getRoomEnergy(id)
      if (buckets.length) energy[id] = buckets
      const lastState = lastRoomState(id)
      if (lastState) states[id] = lastState
      const total = getRoomTotal(id)
      paidTotalsByRoom[id] = total?.paidRmb ?? 0
      countsByRoom[id] = total?.count ?? 0
      if (hasRoomStats(id)) roomStats[id] = getRoomStats(id)
    }
    const roomSet = new Set(rooms)
    return { energy, states, paidTotalsByRoom, countsByRoom, roomStats, markers: listMarkers().filter(m => roomSet.has(m.roomId)) }
  }

  function getInitialSnapshot(rooms: readonly string[], highlightUids: ReadonlySet<string>) {
    const roomSet = new Set(rooms)
    const recentHighValue = valueLedger
      .filter(ev => roomSet.has(ev.roomId))
      .slice(0, 60)
      .map(ev => projectForViewer(ev, highlightUids))
    const recentByRoom: Record<string, DDEvent[]> = {}
    for (const id of rooms) {
      const ring = roomBuffers.get(id)
      if (ring) recentByRoom[id] = ring.valuesNewestFirst().slice(0, 120).map(ev => projectForViewer(ev, highlightUids))
    }
    return {
      latestSeq: nextSeq,
      recentHighValue,
      recentByRoom,
      ...getRoomSnapshot(rooms),
    }
  }

  function getReplaySince(afterSeq: number, rooms: readonly string[], highlightUids: ReadonlySet<string>) {
    const roomSet = new Set(rooms)
    const seen = new Set<number>()
    const collected: DDEvent[] = []
    for (const id of rooms) {
      const ring = roomBuffers.get(id)
      if (!ring) continue
      for (const ev of ring.valuesChronological()) {
        if ((ev.revision ?? ev.seq) > afterSeq && !seen.has(ev.seq)) {
          seen.add(ev.seq)
          collected.push(projectForViewer(ev, highlightUids))
        }
      }
    }
    for (const ev of valueLedger) {
      if (roomSet.has(ev.roomId) && (ev.revision ?? ev.seq) > afterSeq && !seen.has(ev.seq)) {
        seen.add(ev.seq)
        collected.push(projectForViewer(ev, highlightUids))
      }
    }
    for (const [id, revision] of scRevisions) {
      if (revision <= afterSeq) continue
      const ev = superChatsById.get(id)
      if (ev && roomSet.has(ev.roomId) && !seen.has(ev.seq)) collected.push(projectForViewer(ev, highlightUids))
    }
    for (const ev of revisedGifts.values()) {
      if (ev.revision! > afterSeq && roomSet.has(ev.roomId) && !seen.has(ev.seq)) collected.push(projectForViewer(ev, highlightUids))
    }
    collected.sort((a, b) => a.seq - b.seq)
    // Cap ordinary replay to newest 500 while preserving all S/A/B items
    const trimmed = collected.length <= 500
      ? collected
      : [
          ...collected.slice(0, collected.length - 500).filter(ev => ev.tier !== 'C' || (ev.revision ?? 0) > afterSeq),
          ...collected.slice(-500),
        ]
    // Retention follows the original events; alert delivery follows the stream cursor.
    if (trimmed.some(ev => ev.revision !== undefined)) {
      trimmed.sort((a, b) => (a.revision ?? a.seq) - (b.revision ?? b.seq))
    }
    return { latestSeq: nextSeq, events: trimmed, ...getRoomSnapshot(rooms) }
  }

  return {
    ingestCommand,
    upsertSuperChat,
    addHighlightUids,
    setRoomOwner, seedRoomTitle, roomTitle, updateRoomTitle,
    search,
    getContextWindow,
    getUidFootprint,
    getRoomEnergy,
    getRoomStats,
    listMarkers,
    addMarker,
    removeMarker,
    getRoomSnapshot,
    getInitialSnapshot,
    getReplaySince,
    subscribeViewer,
  }
}

export type DDEventEngine = ReturnType<typeof createDDEventEngine>
