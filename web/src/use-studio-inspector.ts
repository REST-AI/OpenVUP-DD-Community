import type { LiveUpdate } from './live-danmaku.ts'
import type { LoadUidDetails } from './uid-profile.ts'
import type { FollowedRooms } from './history-room.ts'
import type { UidBank } from './use-uid-bank.ts'
import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { copyText } from './clipboard.ts'
import type { DanmakuIdentitySettings, DanmakuSetup, RoomLabel } from './danmaku-setup.ts'
import {
  eventValueRmb,
  type DDEnergyBucket,
  type DDEvent,
  type DDRoomStats,
  type DDTimelineMarker,
} from './dd-events.ts'
import { displayEvent, foldEventsWithGiftCombos, projectGiftRows, withGiftRows, type FoldedListItem } from './gift-display.ts'
import type { Room } from './RoomTile.tsx'
import {
  buildStudioRoomStatsView,
  clampAmbientRgb,
  countFocusCategories,
  formatObservedDuration,
  isFreeGift,
  matchesFocusCategory,
  matchesStudioSearch,
  STUDIO_AMOUNT_THRESHOLDS,
  type StudioAmountThreshold,
  type StudioFocusCategory,
  type StudioInspectorTab,
} from './studio-inspector-model.ts'
import type { DDContextResponse } from './use-dd-event-engine.ts'
import type { StudioContextAnchor } from './studio-shared.ts'
import type { StudioClipper } from './use-studio-clipper.ts'

export const TAB_ORDER: readonly { id: StudioInspectorTab; label: string }[] = [
  { id: 'all', label: '全部事件' },
  { id: 'focus', label: '重点筛选' },
  { id: 'stats', label: '房间统计' },
  { id: 'clip', label: '快切' },
]

export type StudioInspectorProps = {
  connection?: LiveUpdate
  apple?: boolean
  room: Room
  roomMap: ReadonlyMap<string, RoomLabel>
  followedRooms?: FollowedRooms
  setup: DanmakuSetup
  accountUid?: string
  onIdentityChange: (patch: Partial<DanmakuIdentitySettings>) => void
  liveEvents: readonly DDEvent[]
  giftEvents?: readonly DDEvent[]
  buckets?: readonly DDEnergyBucket[]
  roomStats?: DDRoomStats
  markers: readonly DDTimelineMarker[]
  contextAnchor?: StudioContextAnchor
  inspectedUid?: string
  clipper?: StudioClipper
  loadContextWindow: (params: { roomId: string; at?: number; seq?: number; windowMs?: number; signal?: AbortSignal }) => Promise<DDContextResponse>
  loadRoomStats?: (roomId: string, signal?: AbortSignal) => Promise<DDRoomStats | undefined>
  uidBank: UidBank
  loadUidFootprint: LoadUidDetails
  onAnchorChange: (anchor: StudioContextAnchor | undefined) => void
  onInspectUidChange: (uid: string | undefined) => void
  onToggleHighlightUid: (uid: string) => void
  onCreateMarker: (trigger?: DDEvent) => void
  onDeleteMarker: (id: string) => void
  onFocusBiliRoom: (biliRoomId: string) => void
  onSelectRoom?: (roomId: string) => void
}

export function useStudioInspector(props: StudioInspectorProps) {
  const [tab, setTab] = createSignal<StudioInspectorTab>('all')
  const [filterText, setFilterText] = createSignal('')
  const [foldFreeGifts, setFoldFreeGifts] = createSignal(true)
  const [focusCategory, setFocusCategory] = createSignal<StudioFocusCategory>('all')
  const [focusMinAmount, setFocusMinAmount] = createSignal<StudioAmountThreshold>(0)
  const [rankMode, setRankMode] = createSignal<'paid' | 'chat'>('paid')
  const [contextData, setContextData] = createSignal<DDContextResponse | undefined>(undefined)
  const [contextLoading, setContextLoading] = createSignal(false)
  const [statsLoading, setStatsLoading] = createSignal(false)
  const [copiedKey, setCopiedKey] = createSignal('')
  const [toastMsg, setToastMsg] = createSignal('')
  const [ambientRgb, setAmbientRgb] = createSignal('186, 192, 206')
  const [nowTick, setNowTick] = createSignal(Date.now())

  let toastTimer: number | undefined
  let copyTimer: number | undefined
  let prevNonClipTab: StudioInspectorTab = 'all'

  // Auto-switch right inspector to 'clip' on entering Clip sub-mode and restore previous tab on returning LIVE
  createEffect(
    () => props.clipper?.subMode(),
    (mode, prev) => {
      if (mode === 'clip' && prev !== 'clip') {
        const cur = tab()
        if (cur !== 'clip') prevNonClipTab = cur
        setTab('clip')
      } else if (mode === 'watch' && prev === 'clip') {
        if (tab() === 'clip') setTab(prevNonClipTab)
      }
    },
  )

  const biliId = createMemo(() => props.room.bili?.id)
  const tabIndex = createMemo(() => Math.max(0, TAB_ORDER.findIndex(item => item.id === tab())))
  const amountIndex = createMemo(() => Math.max(0, STUDIO_AMOUNT_THRESHOLDS.findIndex(item => item.min === focusMinAmount())))
  const isAsyncLoading = createMemo(() => contextLoading() || statsLoading())

  // Keep observed duration clock gently ticking only while Room Stats tab is visible
  createEffect(
    () => tab(),
    currentTab => {
      if (currentTab !== 'stats') return
      setNowTick(Date.now())
      const timer = window.setInterval(() => setNowTick(Date.now()), 5000)
      return () => window.clearInterval(timer)
    },
  )

  // Strategy A: Lightweight throttled ambient color sampler from the rightmost 20% strip of the left active <video>
  createEffect(
    () => props.room.id,
    () => {
      setAmbientRgb('186, 192, 206')
      let canvas: HTMLCanvasElement | null = null
      let ctx: CanvasRenderingContext2D | null = null
      let tainted = false

      const sample = () => {
        // A cold compositor can still be rasterizing after the initial 350 ms.
        // Let the next sampling tick pick up the tint without a GPU readback.
        if (document.hidden || tainted || document.querySelector('.wall[data-studio-motion]')) return
        const video = document.querySelector('.pane-slot[data-studio-active="true"] video') as HTMLVideoElement | null
        if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return
        try {
          if (!canvas) {
            canvas = document.createElement('canvas')
            canvas.width = 8
            canvas.height = 4
            ctx = canvas.getContext('2d', { willReadFrequently: true })
          }
          if (!ctx) return
          const sx = Math.floor(video.videoWidth * 0.8)
          const sw = Math.max(1, video.videoWidth - sx)
          ctx.drawImage(video, sx, 0, sw, video.videoHeight, 0, 0, 8, 4)
          const data = ctx.getImageData(0, 0, 8, 4).data
          let r = 0
          let g = 0
          let b = 0
          const pixels = data.length / 4
          for (let i = 0; i < data.length; i += 4) {
            r += data[i]!
            g += data[i + 1]!
            b += data[i + 2]!
          }
          if (pixels > 0) {
            setAmbientRgb(clampAmbientRgb(r / pixels, g / pixels, b / pixels))
          }
        } catch (err) {
          // Cross-origin / DRM video frames silently keep the neutral silver-slate optical fallback.
          if (err instanceof DOMException && err.name === 'SecurityError') {
            tainted = true
          }
        }
      }

      const initial = window.setTimeout(sample, 350)
      const timer = window.setInterval(sample, 850)
      return () => {
        window.clearTimeout(initial)
        window.clearInterval(timer)
      }
    },
  )

  // Load ±30s context window with 120ms anti-flicker loading threshold
  createEffect(
    () => [biliId(), props.contextAnchor] as const,
    ([roomId, anchor]) => {
      if (!roomId || !anchor) {
        setContextData(undefined)
        setContextLoading(false)
        return
      }
      const controller = new AbortController()
      const delayTimer = window.setTimeout(() => {
        if (!controller.signal.aborted) setContextLoading(true)
      }, 120)

      void props.loadContextWindow({
        roomId,
        at: anchor.at,
        seq: anchor.seq,
        windowMs: 30_000,
        signal: controller.signal,
      }).then(
        res => {
          window.clearTimeout(delayTimer)
          if (!controller.signal.aborted) {
            setContextData(res)
            setContextLoading(false)
          }
        },
        () => {
          window.clearTimeout(delayTimer)
          if (!controller.signal.aborted) setContextLoading(false)
        },
      )
      return () => {
        window.clearTimeout(delayTimer)
        controller.abort()
      }
    },
  )

  // Refresh Room Stats on-demand when switching to 'stats' tab, using 120ms anti-flicker threshold + gentle 20s refresh
  createEffect(
    () => [tab(), biliId()] as const,
    ([currentTab, roomId]) => {
      if (currentTab !== 'stats' || !roomId || !props.loadRoomStats) {
        setStatsLoading(false)
        return
      }
      let controller = new AbortController()
      const hasCached = Boolean(props.roomStats || props.liveEvents.length)
      const delayTimer = window.setTimeout(() => {
        if (!controller.signal.aborted && !hasCached) setStatsLoading(true)
      }, 120)

      const fetchStats = (isInitial: boolean) => {
        if (!isInitial && document.hidden) return
        if (!isInitial) {
          controller.abort()
          controller = new AbortController()
        }
        const sig = controller.signal
        void props.loadRoomStats!(roomId, sig).then(
          () => {
            if (isInitial) window.clearTimeout(delayTimer)
            if (!sig.aborted) setStatsLoading(false)
          },
          () => {
            if (isInitial) window.clearTimeout(delayTimer)
            if (!sig.aborted) setStatsLoading(false)
          },
        )
      }

      fetchStats(true)
      const refreshTimer = window.setInterval(() => fetchStats(false), 20_000)
      return () => {
        window.clearTimeout(delayTimer)
        window.clearInterval(refreshTimer)
        controller.abort()
      }
    },
  )

  onCleanup(() => {
    window.clearTimeout(toastTimer)
    window.clearTimeout(copyTimer)
  })

  const giftRows = createMemo(() => projectGiftRows(props.giftEvents ?? [], props.accountUid))
  const baseEvents = createMemo<readonly DDEvent[]>(() => {
    if (props.contextAnchor && contextData()) {
      return contextData()!.items
    }
    const changes = props.roomStats?.recentTitleChanges
    const events = withGiftRows(props.liveEvents, giftRows())
    if (!changes?.length) return events
    const ids = new Set(events.map(event => event.id))
    const retained = changes.filter(event => !ids.has(event.id))
    return retained.length ? [...events, ...retained].sort((a, b) => b.seq - a.seq) : events
  })

  const rows = createMemo<FoldedListItem[]>(() => props.contextAnchor
    ? baseEvents().map(event => ({ kind: 'event', key: event.id, event }))
    : foldEventsWithGiftCombos(baseEvents(), { currentAccountUid: props.accountUid }))
  const focusCounts = createMemo(() => countFocusCategories(rows().map(displayEvent), focusMinAmount()))

  const foldedItems = createMemo(() => {
    const currentTab = tab()
    if (currentTab === 'stats') return []
    const needle = filterText()
    const hideFree = foldFreeGifts() && currentTab === 'all' && !props.contextAnchor
    const cat = focusCategory()
    const minAmt = focusMinAmount()
    return rows().filter(item => {
      const ev = displayEvent(item)
      if (hideFree && isFreeGift(ev)) return false
      if (currentTab === 'focus') {
        if (!matchesFocusCategory(ev, cat)) return false
        if (minAmt > 0 && eventValueRmb(ev) < minAmt) return false
      }
      return matchesStudioSearch(ev, needle)
    })
  })
  const visibleEvents = createMemo(() => foldedItems().map(displayEvent))

  const statsView = createMemo(() => {
    const roomId = biliId() ?? props.room.id
    return buildStudioRoomStatsView({
      roomId,
      roomTitle: props.room.bili?.title,
      liveEvents: props.liveEvents,
      buckets: props.buckets ?? [],
      serverStats: props.roomStats,
      now: nowTick(),
    })
  })

  const statsSparkSlots = createMemo(() => {
    const buckets = props.buckets ?? []
    const now = nowTick()
    const slotMs = 30_000 // 30 bars = 15 minutes
    const totalSlots = 30
    const latestSlot = Math.floor(now / slotMs) * slotMs
    const firstSlot = latestSlot - (totalSlots - 1) * slotMs
    const acc = Array.from({ length: totalSlots }, (_, idx) => ({
      startAt: firstSlot + idx * slotMs,
      danmaku: 0,
      paid: 0,
      peakTier: undefined as 'S' | 'A' | 'B' | undefined,
    }))
    for (const b of buckets) {
      const idx = Math.floor((b.bucketStartAt - firstSlot) / slotMs)
      if (idx < 0 || idx >= totalSlots) continue
      const slot = acc[idx]!
      slot.danmaku += b.danmakuCount
      slot.paid += b.paidAmountRmb
      if (b.peakTier === 'S' || (b.peakTier === 'A' && slot.peakTier !== 'S') || (b.peakTier === 'B' && !slot.peakTier)) {
        slot.peakTier = b.peakTier
      }
    }
    let maxScore = 4
    const scored = acc.map(slot => {
      const score = slot.danmaku + (slot.paid > 0 ? Math.log10(slot.paid + 1) * 14 : 0)
      if (score > maxScore) maxScore = score
      return { ...slot, score }
    })
    return scored.map(slot => ({
      ...slot,
      heightPct: slot.score > 0 ? Math.max(16, Math.min(100, Math.round((slot.score / maxScore) * 100))) : 10,
    }))
  })

  const headerStatusText = createMemo(() => {
    if (isAsyncLoading()) return '载入中…'
    const current = tab()
    if (current === 'stats') {
      return `已观测 ${formatObservedDuration(statsView().observedSinceAt, nowTick())}`
    }
    if (current === 'focus') {
      return `匹配 ${visibleEvents().length} 条`
    }
    return `${visibleEvents().length.toLocaleString('zh-CN')} 条`
  })

  function showToast(message: string) {
    setToastMsg(message)
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => setToastMsg(''), 1600)
  }

  async function handleCopy(key: string, value: string, label: string, event?: MouseEvent) {
    event?.stopPropagation()
    if (await copyText(value)) {
      setCopiedKey(key)
      showToast(label)
      window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => setCopiedKey(prev => (prev === key ? '' : prev)), 1250)
    }
  }

  return {
    tab, setTab, filterText, setFilterText, foldFreeGifts, setFoldFreeGifts, focusCategory,
    setFocusCategory, focusMinAmount, setFocusMinAmount, rankMode, setRankMode, contextData,
    contextLoading, statsLoading, copiedKey, toastMsg, ambientRgb, nowTick, biliId, tabIndex,
    amountIndex, isAsyncLoading, focusCounts, visibleEvents, foldedItems, statsView, statsSparkSlots,
    headerStatusText, handleCopy,
  }
}
