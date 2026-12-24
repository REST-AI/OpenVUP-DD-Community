import { createEffect, createMemo, createSignal } from 'solid-js'
import { shortcutLabels, type DDEvent, type DDEventKind } from '../dd-events.ts'
import { isFocusGift, isFreeGift } from '../studio-inspector-model.ts'
import type { DDContextResponse } from '../use-dd-event-engine.ts'
import type { DDEventMachineProps } from './event-machine-types.ts'

export function useEventStream(props: DDEventMachineProps) {
  const [query, setQuery] = createSignal('')
  const [minAmount, setMinAmount] = createSignal<number | undefined>(undefined)
  const [category, setCategory] = createSignal<'all' | DDEventKind>('all')
  const [foldFreeGifts, setFoldFreeGifts] = createSignal(true)
  const [rightTab, setRightTab] = createSignal<'uid' | 'markers'>('uid')
  const [inspectedUid, setInspectedUid] = createSignal<string | undefined>(undefined)
  const [contextAnchor, setContextAnchor] = createSignal<{ roomId: string; at: number; seq?: number } | undefined>(undefined)
  const [contextData, setContextData] = createSignal<DDContextResponse | undefined>(undefined)
  const [contextLoading, setContextLoading] = createSignal(false)
  const [remoteResults, setRemoteResults] = createSignal<DDEvent[] | undefined>(undefined)
  const [remoteTotal, setRemoteTotal] = createSignal<number>(0)
  const [searching, setSearching] = createSignal(false)
  const [copiedKey, setCopiedKey] = createSignal('')
  const [frozenEvents, setFrozenEvents] = createSignal<DDEvent[] | undefined>(undefined)

  const keys = createMemo(() => shortcutLabels(props.apple))

  const liveBaseStream = createMemo<readonly DDEvent[]>(() => {
    const targetRoom = props.filter
    return targetRoom
      ? (props.engineSnapshot.eventsByRoom[targetRoom] ?? [])
      : props.engineSnapshot.mergedEvents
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
      roomFilter: props.filter,
    }),
    ({ active, hasQuery, q, min, cat, roomFilter }) => {
      if (!active || !hasQuery) {
        setRemoteResults(undefined)
        setRemoteTotal(0)
        setSearching(false)
        return
      }
      const controller = new AbortController()
      setSearching(true)
      const timer = window.setTimeout(() => {
        void props.searchEngine({
          q,
          rooms: roomFilter ? [roomFilter] : props.rooms.map(r => r.id),
          kinds: cat === 'all' ? undefined : [cat],
          minAmount: min,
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
        )
      }, 80)

      return () => {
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

  const visibleEvents = createMemo<readonly DDEvent[]>(() => {
    const anchor = contextAnchor()
    if (anchor) {
      const data = contextData()
      return data?.roomId === anchor.roomId ? data.items : []
    }
    if (hasRemoteQuery() && remoteResults() !== undefined) {
      return remoteResults()!
    }
    const source = frozenEvents() ?? liveBaseStream()
    const hideFree = foldFreeGifts()
    return hideFree ? source.filter(ev => !isFreeGift(ev)) : source
  })

  const highValueSwimlane = createMemo(() => {
    const targetRoom = props.filter
    return props.engineSnapshot.recentHighValue
      .filter(ev => (!targetRoom || ev.roomId === targetRoom) && (ev.tier === 'S' || ev.tier === 'A' || ev.isWatchedUid || ev.isPaid || isFocusGift(ev)))
      .slice(0, 10)
  })

  return {
    query, setQuery, minAmount, setMinAmount, category, setCategory, foldFreeGifts,
    setFoldFreeGifts, rightTab, setRightTab, inspectedUid, setInspectedUid, contextAnchor,
    setContextAnchor, contextData, contextLoading, remoteTotal, searching, copiedKey, setCopiedKey,
    keys, pausedNewCount, hasRemoteQuery, visibleEvents, highValueSwimlane,
  }
}
