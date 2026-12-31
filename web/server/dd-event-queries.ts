import { displayEvent, foldEventsWithGiftCombos } from '../src/gift-display.ts'
import {
  eventValueRmb,
  isFreeGift,
  parseSpotlightQuery,
  type DDEvent,
  type DDEventKind,
  type DDValueTier,
} from '../src/dd-events.ts'
import { normalizeBiliUid } from '../src/live-danmaku.ts'

export class EventRing {
  private readonly capacity: number
  private readonly buf: (DDEvent | undefined)[]
  private writeIndex = 0
  private count = 0

  constructor(capacity: number) {
    this.capacity = capacity
    this.buf = new Array<DDEvent | undefined>(capacity)
  }

  push(item: DDEvent) {
    this.buf[this.writeIndex] = item
    this.writeIndex = (this.writeIndex + 1) % this.capacity
    if (this.count < this.capacity) this.count += 1
  }

  /** Newest first */
  valuesNewestFirst(): DDEvent[] {
    const out = new Array<DDEvent>(this.count)
    for (let i = 0; i < this.count; i++) {
      const idx = (this.writeIndex - 1 - i + this.capacity) % this.capacity
      out[i] = this.buf[idx]!
    }
    return out
  }

  /** Chronological (oldest first) */
  valuesChronological(): DDEvent[] {
    const out = new Array<DDEvent>(this.count)
    const start = (this.writeIndex - this.count + this.capacity) % this.capacity
    for (let i = 0; i < this.count; i++) {
      out[i] = this.buf[(start + i) % this.capacity]!
    }
    return out
  }
}

export type DDSearchOptions = {
  q?: string
  rooms?: readonly string[]
  tiers?: readonly DDValueTier[]
  kinds?: readonly DDEventKind[]
  minAmount?: number
  uid?: string
  /** Display-only search. Raw ledger, context, and UID exports stay per transaction. */
  groupGifts?: boolean
  foldFreeGifts?: boolean
  beforeSeq?: number
  limit?: number
  highlightUids?: ReadonlySet<string>
}

export function createEventQueries(index: {
  roomBuffers: ReadonlyMap<string, EventRing>
  eventsBySeq: ReadonlyMap<number, DDEvent>
  valueLedger: readonly DDEvent[]
  recentForUid: (uid: string) => readonly DDEvent[] | undefined
  projectForViewer: (event: DDEvent, watched?: ReadonlySet<string>) => DDEvent
}) {
  const { roomBuffers, eventsBySeq, valueLedger, recentForUid, projectForViewer } = index

  function search(options: DDSearchOptions = {}): {
    items: DDEvent[]
    totalMatched: number
    hasMore: boolean
    nextBeforeSeq?: number
  } {
    const parsed = parseSpotlightQuery(options.q ?? '')
    const targetUid = normalizeBiliUid(options.uid) ?? parsed.uid
    const minAmount = options.minAmount !== undefined
      ? (parsed.minAmount !== undefined ? Math.max(options.minAmount, parsed.minAmount) : options.minAmount)
      : parsed.minAmount
    const roomSet = options.rooms?.length ? new Set(options.rooms) : undefined
    // A keyword can narrow an active category, never broaden the Gift tab
    // to unrelated messages. Keep the legacy ungrouped API's union semantics.
    const kinds = options.groupGifts && options.kinds?.length && parsed.kinds?.length
      ? options.kinds.filter(kind => parsed.kinds!.includes(kind))
      : [...(options.kinds ?? []), ...(parsed.kinds ?? [])]
    if (!kinds.length && options.kinds?.length) return { items: [], totalMatched: 0, hasMore: false }
    const kindSet = kinds.length ? new Set<DDEventKind>(kinds) : undefined
    const tierSet = (options.tiers?.length || parsed.tiers?.length)
      ? new Set<DDValueTier>([...(options.tiers ?? []), ...(parsed.tiers ?? [])])
      : undefined
    const beforeSeq = options.beforeSeq && Number.isFinite(options.beforeSeq) ? options.beforeSeq : Infinity
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 80)))
    const needles = parsed.keywords.map(k => k.toLowerCase())
    const roomQueryNeedle = parsed.roomQuery?.toLowerCase()
    // Numeric room filters keep their ID semantics, even for names containing digits.
    // One room can have several historical names. Reuse the comparison only
    // within this search, so a later admission can still fill missing names.
    const hostMatches = roomQueryNeedle && !/^\d+$/.test(roomQueryNeedle) ? new Map<string, boolean>() : undefined

    const groupGifts = options.groupGifts && (!kindSet || kindSet.has('gift'))
    // A combo may exceed a threshold which none of its individual payments met.
    // Gather the full retained room history before paging grouped rows.
    let candidates: readonly DDEvent[]
    if (targetUid && !groupGifts) {
      candidates = recentForUid(targetUid) ?? []
    } else if (!groupGifts && (
      (minAmount !== undefined && minAmount > 0)
      || (tierSet && !tierSet.has('C'))
      || (kindSet?.size === 1 && kindSet.has('superchat'))
    )) {
      candidates = valueLedger
    } else {
      // Merge per-room buffers + valueLedger deduplicated by seq, ordered newest-first
      const seenSeq = new Set<number>()
      const merged: DDEvent[] = []
      for (const [roomId, ring] of roomBuffers) {
        if (roomSet && !roomSet.has(roomId)) continue
        for (const ev of ring.valuesNewestFirst()) {
          if (!seenSeq.has(ev.seq)) {
            seenSeq.add(ev.seq)
            merged.push(ev)
          }
        }
      }
      for (const ev of valueLedger) {
        if (roomSet && !roomSet.has(ev.roomId)) continue
        if (!seenSeq.has(ev.seq)) {
          seenSeq.add(ev.seq)
          merged.push(ev)
        }
      }
      merged.sort((a, b) => b.seq - a.seq)
      candidates = merged
    }

    if (groupGifts) {
      const scoped = candidates.filter(ev => (!targetUid || ev.senderUid === targetUid)
        && (!kindSet || kindSet.has(ev.kind)))
      candidates = foldEventsWithGiftCombos(scoped, { reconciled: true }).map(displayEvent)
    }
    const matched: DDEvent[] = []
    let totalMatched = 0
    for (const rawEv of candidates) {
      if (rawEv.seq >= beforeSeq) continue
      if (roomSet && !roomSet.has(rawEv.roomId)) continue
      if (roomQueryNeedle && !rawEv.roomId.includes(roomQueryNeedle)) {
        const name = rawEv.roomSource?.name
        if (!hostMatches || !name) continue
        let matches = hostMatches.get(name)
        if (matches === undefined) {
          matches = name.toLowerCase().includes(roomQueryNeedle)
          hostMatches.set(name, matches)
        }
        if (!matches) continue
      }
      const ev = projectForViewer(rawEv, options.highlightUids)
      if (targetUid && ev.senderUid !== targetUid) continue
      if (minAmount !== undefined && eventValueRmb(ev) < minAmount) continue
      if (kindSet && !kindSet.has(ev.kind)) continue
      if (options.foldFreeGifts && isFreeGift(ev)) continue
      if (tierSet && !tierSet.has(ev.tier)) continue
      if (needles.length) {
        const hay = `${ev.titleChange ? '改标题 更新标题 标题变更 ' : ''}${ev.text}\n${ev.sender ?? ''}\n${ev.senderUid ?? ''}\n${ev.giftName ?? ''}\n${ev.blindBoxName ?? ''}\n${ev.roomId}`.toLowerCase()
        if (!needles.every(n => hay.includes(n))) continue
      }
      totalMatched += 1
      if (matched.length < limit) matched.push(ev)
    }

    const hasMore = totalMatched > matched.length
    return {
      items: matched,
      totalMatched,
      hasMore,
      ...(hasMore && matched.length ? { nextBeforeSeq: matched[matched.length - 1].seq } : {}),
    }
  }

  function getContextWindow(params: {
    roomId: string
    at?: number
    seq?: number
    windowMs?: number
    highlightUids?: ReadonlySet<string>
  }) {
    const windowMs = Math.max(5000, Math.min(300_000, Math.trunc(params.windowMs ?? 30_000)))
    const anchorEvent = params.seq !== undefined ? eventsBySeq.get(params.seq) : undefined
    const roomId = anchorEvent?.roomId ?? params.roomId
    const anchorAt = anchorEvent?.occurredAt ?? (params.at && Number.isFinite(params.at) ? params.at : Date.now())
    const windowStartAt = anchorAt - windowMs
    const windowEndAt = anchorAt + windowMs

    const seenSeq = new Set<number>()
    const items: DDEvent[] = []
    const ring = roomBuffers.get(roomId)
    if (ring) {
      for (const ev of ring.valuesChronological()) {
        if (ev.occurredAt >= windowStartAt && ev.occurredAt <= windowEndAt) {
          seenSeq.add(ev.seq)
          items.push(projectForViewer(ev, params.highlightUids))
        }
      }
    }
    for (const ev of valueLedger) {
      if (ev.roomId === roomId && !seenSeq.has(ev.seq) && ev.occurredAt >= windowStartAt && ev.occurredAt <= windowEndAt) {
        seenSeq.add(ev.seq)
        items.push(projectForViewer(ev, params.highlightUids))
      }
    }
    items.sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq)
    return {
      roomId,
      anchorAt,
      ...(anchorEvent ? { anchorSeq: anchorEvent.seq } : {}),
      windowStartAt,
      windowEndAt,
      items,
    }
  }

  return { search, getContextWindow }
}
