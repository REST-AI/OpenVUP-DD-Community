import { createEffect, createMemo, createSignal } from 'solid-js'
import { shortcutLabels, type DDEvent, type DDEventKind } from '../dd-events.ts'
import { displayEvent, foldEventsWithGiftCombos, projectGiftRows, withGiftRows, type FoldedListItem } from '../gift-display.ts'
import { isFreeGift } from '../studio-inspector-model.ts'
import type { HistoryRoom } from '../history-room.ts'
import type { DDContextResponse } from '../use-dd-event-engine.ts'
import type { DDEventMachineProps } from './event-machine-types.ts'

export function useEventStream(props: DDEventMachineProps) {
  const [query, setQuery] = createSignal('')
  const [minAmount, setMinAmount] = createSignal<number | undefined>(undefined)
  const [category, setCategory] = createSignal<'all' | DDEventKind>('all')
  const [foldFreeGifts, setFoldFreeGifts] = createSignal(true)
  const [rightTab, setRightTab] = createSignal<'uid' | 'markers'>('uid')
  const [inspectedUid, setInspectedUid] = createSignal<string | undefined>(undefined)
  const [contextAnchor, setContextAnchor] = createSignal<HistoryRoom & { at: number; seq?: number } | undefined>(undefined)
  const [contextData, setContextData] = createSignal<DDContextResponse | undefined>(undefined)
  const [contextLoading, setContextLoading] = createSignal(false)
  const [remoteResults, setRemoteResults] = createSignal<DDEvent[] | undefined>(undefined)
  const [remoteTotal, setRemoteTotal] = createSignal<number>(0)
  const [searching, setSearching] = createSignal(false)
  const [copiedKey, setCopiedKey] = createSignal('')
  const [frozenEvents, setFrozenEvents] = createSignal<DDEvent[] | undefined>(undefined)

  const keys = createMemo(() => shortcutLabels(props.apple))

  const giftsByRoom = createMemo(() => props.engineSnapshot.giftEventsByRoom)
  const giftRows = createMemo(() => projectGiftRows(props.filter
    ? giftsByRoom()[props.filter] ?? []
    : Object.values(giftsByRoom()).flat()))
  const liveBaseStream = createMemo<readonly DDEvent[]>(() => {
    const targetRoom = props.filter
    const events = targetRoom
      ? (props.engineSnapshot.eventsByRoom[targetRoom] ?? [])
      : props.engineSnapshot.mergedEvents
    return withGiftRows(events, giftRows())
  })

  createEffect(
    () => [props.paused, props.filter] as const,
    ([isPaused]) => {
      if (isPaused) {
        setFrozenEvents(liveBaseStream().slice())
      } else {
        setFrozenEvents(undefined)
      }
    },
  )

  const pausedNewCount = createMemo(() => {
    if (!props.paused) return 0
    const frozen = frozenEvents()
    const live = liveBaseStream()
    if (!frozen || !live.length) return 0
    const highestFrozenSeq = frozen[0]?.seq ?? 0
    let count = 0
    for (const ev of live) {
      if (ev.seq > highestFrozenSeq) count += 1
      else break
    }
    return count
  })

  const hasRemoteQuery = createMemo(() =>
    Boolean(query().trim() || minAmount() !== undefined || category() !== 'all'),
  )

  createEffect(
    () => ({
      active: props.active,
      hasQuery: hasRemoteQuery(),
      q: query().trim(),
      min: minAmount(),
      cat: category(),
      fold: foldFreeGifts(),
      roomFilter: props.filter,
      paused: props.paused,
      rooms: props.rooms.map(r => r.id).join(','),
      watched: props.setup.highlightUids.join(','),
    }),
    ({ active, hasQuery, q, min, cat, fold, roomFilter, paused, rooms }) => {
      if (!active || !hasQuery) {
        setRemoteResults(undefined)
        setRemoteTotal(0)
        setSearching(false)
        return
      }
      const controller = new AbortController()
      setRemoteResults(undefined)
      setRemoteTotal(0)
      setSearching(true)
      let previous = giftsByRoom()
      let busy = false
      const search = () => {
        busy = true
        previous = giftsByRoom()
        void props.searchEngine({
          q,
          rooms: roomFilter ? [roomFilter] : rooms.split(',').filter(Boolean),
          kinds: cat === 'all' ? undefined : [cat],
          minAmount: min,
          foldFreeGifts: fold,
          limit: 120,
          signal: controller.signal,
        }).then(
          res => {
            if (!controller.signal.aborted) {
              setRemoteResults(res.items)
              setRemoteTotal(res.totalMatched)
              setSearching(false)
            }
          },
          () => {
            if (!controller.signal.aborted) {
              setRemoteResults([])
              setRemoteTotal(0)
              setSearching(false)
            }
          },
        ).finally(() => { busy = false })
      }
      const timer = window.setTimeout(search, 80)
      // Refresh a gift-dependent search only on changed receipts. Avoid
      // cancelling a pending search or issuing one request per chat message.
      const refresh = !paused && (cat === 'gift' || cat === 'all')
        ? window.setInterval(() => {
            if (!busy && previous !== giftsByRoom()) search()
          }, 750)
        : undefined

      return () => {
        window.clearInterval(refresh)
        window.clearTimeout(timer)
        controller.abort()
      }
    },
  )

  createEffect(
    () => contextAnchor(),
    anchor => {
      if (!anchor) {
        setContextData(undefined)
        setContextLoading(false)
        return
      }
      const controller = new AbortController()
      setContextData(undefined)
      setContextLoading(true)
      void props.loadContextWindow({
        roomId: anchor.roomId,
        at: anchor.at,
        seq: anchor.seq,
        windowMs: 30_000,
        signal: controller.signal,
      }).then(
        res => {
          if (!controller.signal.aborted) {
            setContextData(res)
            setContextLoading(false)
          }
        },
        () => {
          if (!controller.signal.aborted) setContextLoading(false)
        },
      )
      return () => controller.abort()
    },
  )

  const foldedEvents = createMemo<FoldedListItem[]>(() => {
    const anchor = contextAnchor()
    if (anchor) {
      const data = contextData()
      const items = data?.roomId === anchor.roomId ? data.items : []
      return items.map(event => ({ kind: 'event', key: event.id, event }))
    }
    const source = hasRemoteQuery() ? remoteResults() ?? [] : frozenEvents() ?? liveBaseStream()
    const rows = foldEventsWithGiftCombos(source)
    return foldFreeGifts() ? rows.filter(row => !isFreeGift(displayEvent(row))) : rows
  })
  const highValueSwimlane = createMemo(() => {
    const targetRoom = props.filter
    return withGiftRows(props.engineSnapshot.recentHighValue, giftRows())
      .filter(ev => (!targetRoom || ev.roomId === targetRoom)
        && (ev.tier === 'S' || ev.tier === 'A' || ev.isWatchedUid || (ev.kind === 'gift' ? ev.isHost : ev.isPaid)))
      .slice(0, 10)
  })

  return {
    query, setQuery, minAmount, setMinAmount, category, setCategory, foldFreeGifts,
    setFoldFreeGifts, rightTab, setRightTab, inspectedUid, setInspectedUid, contextAnchor,
    setContextAnchor, contextData, contextLoading, remoteTotal, searching, copiedKey, setCopiedKey,
    keys, pausedNewCount, hasRemoteQuery, foldedEvents, highValueSwimlane,
  }
}
