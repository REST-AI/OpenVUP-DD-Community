import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'
import type { DDEnergyBucket, DDEvent, DDTimelineMarker } from './dd-events.ts'
import type { Room } from './RoomTile.tsx'
import {
  cancelOrDeleteClipJob,
  DEFAULT_DVR_CAPABILITIES,
  fetchClipJobs,
  fetchDvrPreview,
  fetchDvrSources,
  submitClipExport,
  subscribeClipJobStream,
} from './clipper-client.ts'
import {
  mergeClipJob,
  alignRangeToSource,
  buildRangePreset,
  clampClipRange,
  defaultClipTitle,
  resolveExportSources,
  sanitizeClipFilename,
  upsertFocusCue,
  type ClipContainer,
  type ClipExportJob,
  type ClipExportMode,
  type ClipExportRequest,
  type ClipRangePreset,
  type DvrCapabilities,
  type DvrPreviewData,
  type DvrSourceSession,
  type DvrSourceType,
  type FocusCue,
  type QuickClipSelection,
  type StudioSubMode,
} from './studio-clipper-model.ts'

import { admitPlayback, readDvrSettings, saveDvrSettings, syncDvr, type DvrSettings, type DvrAdmission } from './dvr-playback.ts'

const CUES_STORAGE_KEY = 'openvup-dd:clipper-cues:v1'

function loadPersistedCues(): FocusCue[] {
  try {
    const raw = sessionStorage.getItem(CUES_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as FocusCue[]) : []
  } catch {
    return []
  }
}

function savePersistedCues(cues: readonly FocusCue[]) {
  try {
    sessionStorage.setItem(CUES_STORAGE_KEY, JSON.stringify(cues))
  } catch {
    // Ignore quota or storage restriction errors
  }
}

function inferSourceType(room: Room): DvrSourceType {
  if (room.bili) return 'bilibili'
  const url = (room.url ?? '').toLowerCase()
  if (url.startsWith('http://') || url.startsWith('https://') || url.includes('.m3u8')) return 'hls'
  return 'local'
}

export type CaptureToastState = {
  markerOnly?: boolean
  message: string
  sourceId: string
  cueId: string
}

export type UseStudioClipperDeps = {
  rooms: Accessor<Room[]>
  studioRoom: Accessor<Room | undefined>
  focused: Accessor<Room | undefined>
  pinned: Accessor<readonly string[]>
  collaborationGroups: Accessor<string[][]>
  engineMarkers: Accessor<readonly DDTimelineMarker[]>
  localMarkers: Accessor<readonly DDTimelineMarker[]>
  recentHighValue: Accessor<readonly DDEvent[]>
  energyByRoom: Accessor<Readonly<Record<string, readonly DDEnergyBucket[]>>>
}

export function useStudioClipper(deps: UseStudioClipperDeps) {
  const [available, setAvailable] = createSignal(false)
  const [capabilities, setCapabilities] = createSignal<DvrCapabilities>(DEFAULT_DVR_CAPABILITIES)
  const [sources, setSources] = createSignal<DvrSourceSession[]>([])
  const [subMode, setSubMode] = createSignal<StudioSubMode>('watch')
  const [selection, setSelection] = createSignal<QuickClipSelection | undefined>(undefined)
  const [isPlaying, setIsPlaying] = createSignal(true)
  const [previewData, setPreviewData] = createSignal<DvrPreviewData | undefined>(undefined)
  const [previewLoading, setPreviewLoading] = createSignal(false)
  const [cues, setCues] = createSignal<FocusCue[]>(loadPersistedCues())
  const [jobs, setJobs] = createSignal<ClipExportJob[]>([])
  const [submitting, setSubmitting] = createSignal(false)
  const [syncNotice, setSyncNotice] = createSignal('')
  const [exportError, setExportError] = createSignal('')
  const [jobError, setJobError] = createSignal('')
  const [captureToast, setCaptureToast] = createSignal<CaptureToastState | undefined>(undefined)

  let syncNoticeTimer: number | undefined
  let captureToastTimer: number | undefined
  let previewDelayTimer: number | undefined
  const seenIngestIds = new Set<string>(cues().map(c => c.id))
  const seenPeakKeys = new Set<string>()

  function showSyncNotice(msg: string) {
    window.clearTimeout(syncNoticeTimer)
    setSyncNotice(msg)
    syncNoticeTimer = window.setTimeout(() => setSyncNotice(''), 3400)
  }

  function showCaptureToast(state: CaptureToastState) {
    window.clearTimeout(captureToastTimer)
    setCaptureToast(state)
    captureToastTimer = window.setTimeout(() => setCaptureToast(undefined), 2800)
  }

  function persistCues(updater: (prev: FocusCue[]) => FocusCue[]) {
    setCues(prev => {
      const next = updater(prev)
      savePersistedCues(next)
      return next
    })
  }

  const sourcesById = createMemo(() => {
    const map = new Map<string, DvrSourceSession>()
    for (const s of sources()) {
      map.set(s.sourceId, s)
      if (s.roomId) map.set(`bili:${s.roomId}`, s)
      if (s.name) map.set(`name:${s.name}`, s)
    }
    return map
  })

  function resolveSessionForRoom(room?: Room): DvrSourceSession | undefined {
    if (!room) return undefined
    const map = sourcesById()
    return map.get(room.id)
      ?? (room.bili ? map.get(`bili:${room.bili.id}`) : map.get(`name:${room.name}`))
  }

  function resolveRoomForSession(session?: DvrSourceSession): Room | undefined {
    if (!session) return undefined
    const rooms = deps.rooms()
    return rooms.find(r => r.id === session.sourceId)
      ?? (session.roomId ? rooms.find(r => r.bili?.id === session.roomId) : rooms.find(r => r.name === session.name))
  }

  function resolveSessionById(sourceId?: string): DvrSourceSession | undefined {
    if (!sourceId) return undefined
    const direct = sourcesById().get(sourceId)
    if (direct) return direct
    const room = deps.rooms().find(r => r.id === sourceId || r.bili?.id === sourceId || r.name === sourceId)
    return resolveSessionForRoom(room)
  }

  function findCollabGroupForRoom(room?: Room): { groupId: string; memberRoomIds: string[] } | undefined {
    const biliId = room?.bili?.id
    if (!biliId) return undefined
    const groups = deps.collaborationGroups()
    const idx = groups.findIndex(g => g.includes(biliId))
    if (idx < 0) return undefined
    const memberSet = new Set(groups[idx])
    const memberRoomIds = deps.rooms()
      .filter(r => r.bili && memberSet.has(r.bili.id))
      .map(r => r.id)
    return { groupId: `collab:${idx}`, memberRoomIds }
  }

  /** Ordered sources for the active Studio room: active room first, collab peers second, other buffered sources after. */
  const orderedSources = createMemo(() => {
    const all = sources()
    if (!all.length) return []
    const activeRoom = deps.studioRoom()
    const activeSession = resolveSessionForRoom(activeRoom)
    const collab = findCollabGroupForRoom(activeRoom)
    const collabSet = new Set(collab?.memberRoomIds ?? [])
    return [...all].sort((a, b) => {
      const aAct = activeSession && a.sourceId === activeSession.sourceId ? 0 : 1
      const bAct = activeSession && b.sourceId === activeSession.sourceId ? 0 : 1
      if (aAct !== bAct) return aAct - bAct
      const aCol = collabSet.has(resolveRoomForSession(a)?.id ?? a.sourceId) ? 0 : 1
      const bCol = collabSet.has(resolveRoomForSession(b)?.id ?? b.sourceId) ? 0 : 1
      if (aCol !== bCol) return aCol - bCol
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  })

  const activeSource = createMemo(() => {
    const sel = selection()
    if (sel && subMode() === 'clip') return resolveSessionById(sel.primarySourceId)
    return resolveSessionForRoom(deps.studioRoom())
  })

  const compareSource = createMemo(() => {
    const sel = selection()
    if (!sel?.compareSourceId) return undefined
    return resolveSessionById(sel.compareSourceId)
  })

  const pendingCueCount = createMemo(() => cues().filter(c => c.status === 'pending').length)

  const pendingCountBySource = createMemo(() => {
    const counts: Record<string, number> = {}
    for (const c of cues()) {
      if (c.status !== 'pending') continue
      counts[c.sourceId] = (counts[c.sourceId] ?? 0) + 1
      if (c.roomId) counts[`bili:${c.roomId}`] = (counts[`bili:${c.roomId}`] ?? 0) + 1
    }
    return counts
  })

  const [settings, setSettings] = createSignal(readDvrSettings())
  const [admission, setAdmission] = createSignal<DvrAdmission | undefined>(undefined)
  const [requested, setRequested] = createSignal<string | undefined>(undefined)
  let releaseRequest: number | undefined
  function configure(value: DvrSettings) {
    saveDvrSettings(value)
    setSettings(value)
  }
  const policyKey = createMemo(() => {
    const rooms = deps.rooms()
    if (!rooms.length) return ''
    const ids = [deps.studioRoom()?.id, deps.focused()?.id, ...deps.pinned(), requested()]
    const priority = ids.flatMap(id => rooms.find(r => r.id === id)?.bili?.id ?? [])
    return JSON.stringify({ ...settings(), priority: [...new Set(priority)].slice(0, 32) })
  })
  createEffect(policyKey, key => {
    if (!key) {
      setAdmission(undefined)
      admitPlayback([])
      setSources([])
      return
    }
    const { priority, ...prefs } = JSON.parse(key)
    const ctrl = new AbortController()
    let busy = false
    async function update() {
      if (busy) return
      busy = true
      try {
        const data = await syncDvr(prefs, priority, ctrl.signal)
        if (ctrl.signal.aborted) return
        setAdmission(data)
        admitPlayback(data?.selected ?? [])
      } finally { busy = false }
    }
    void update()
    const interval = window.setInterval(update, 4000)
    return () => {
      ctrl.abort()
      clearInterval(interval)
    }
  })
  onCleanup(() => { admitPlayback([]); clearTimeout(releaseRequest) })

  // Poll DVR sources when rooms exist or Studio is active
  async function refreshSources(signal?: AbortSignal) {
    const res = await fetchDvrSources(signal)
    if (signal?.aborted) return
    setAvailable(res.available)
    setCapabilities(res.capabilities)
    const ready = res.sources.filter(s => s.liveEdgeMs - s.bufferStartMs >= 3_000)
    const current = activeSource()
    if (subMode() === 'clip' && current && !ready.some(s => s.sourceId === current.sourceId && s.sessionId === current.sessionId)) {
      exitClipMode()
      setSelection(undefined)
    }
    setSources(ready)
  }

  createEffect(
    () => [deps.rooms().length > 0, Boolean(deps.studioRoom())] as const,
    ([hasRooms, inStudio]) => {
      if (!hasRooms && !inStudio) return
      const ctrl = new AbortController()
      void refreshSources(ctrl.signal)
      const interval = window.setInterval(() => {
        if (!document.hidden) void refreshSources(ctrl.signal)
      }, 4000)
      return () => {
        ctrl.abort()
        window.clearInterval(interval)
      }
    },
  )

  const [libraryOpen, setLibraryOpen] = createSignal(false)
  function openLibraryFrom(button: HTMLButtonElement) {
    // WebKit does not focus clicked buttons. Let the dialog capture its
    // actual trigger for the entrance and keyboard return.
    button.focus({ preventScroll: true })
    setLibraryOpen(true)
  }
  const [jobNotice, setJobNotice] = createSignal('')
  let jobTimer: number | undefined
  onCleanup(() => window.clearTimeout(jobTimer))
  const terminal = new Set<string>()
  createEffect(jobs, list => {
    const ids = new Set(list.map(j => j.jobId))
    for (const id of terminal) if (!ids.has(id)) terminal.delete(id)
    for (const job of list) {
      if (!job.requestSnapshot || terminal.has(job.jobId)) continue
      const done = job.status === 'completed' && job.outputs.length > 0
      if (!done && job.status !== 'failed' && job.status !== 'cancelled') continue
      terminal.add(job.jobId)
      if (done && job.cueId) {
        persistCues(prev => prev.map(c => c.id === job.cueId ? { ...c, status: 'exported' } : c))
      }
      setJobNotice(done ? '已导出 ' + job.title : job.status === 'failed' ? '导出失败 · ' + job.title : '已取消 · ' + job.title)
      window.clearTimeout(jobTimer)
      jobTimer = window.setTimeout(() => setJobNotice(''), 5500)
    }
  })

  function receiveJob(job: ClipExportJob) {
    setJobs(prev => {
      const idx = prev.findIndex(j => j.jobId === job.jobId)
      if (idx < 0) return [job, ...prev].slice(0, 50)
      const next = [...prev]
      next[idx] = mergeClipJob(prev[idx], job)
      return next
    })
  }

  // Connect job SSE stream when DVR API is available
  createEffect(
    () => available(),
    isAvail => {
      if (!isAvail) return
      const ctrl = new AbortController()
      let sequence = 0
      async function refreshJobs() {
        const ticket = ++sequence
        const before = jobs()
        const fresh = await fetchClipJobs(ctrl.signal)
        if (!fresh || ctrl.signal.aborted || ticket !== sequence) return
        setJobs(current => {
          const merged = fresh.flatMap(job => {
            const local = current.find(j => j.jobId === job.jobId)
            if (!local && before.some(j => j.jobId === job.jobId)) return [] // Removed during fetch.
            return [mergeClipJob(local, job)]
          })
          const concurrent = current.filter(job => !fresh.some(j => j.jobId === job.jobId)
            && !before.includes(job))
          return [...concurrent, ...merged].slice(0, 50)
        })
      }
      void refreshJobs()
      const unsub = subscribeClipJobStream({
        onJobUpdate: receiveJob,
        onReconnect: refreshJobs,
      })
      return () => {
        ctrl.abort()
        unsub()
      }
    },
  )

  // Lazy-fetch waveform/sprite preview for active source when in Clip mode
  createEffect(
    () => {
      if (subMode() !== 'clip') return undefined
      const src = activeSource()
      if (!src) return undefined
      return {
        sourceId: src.sourceId,
        sessionId: src.sessionId,
        startMs: src.bufferStartMs,
        endMs: src.liveEdgeMs,
      }
    },
    req => {
      window.clearTimeout(previewDelayTimer)
      setPreviewData(undefined)
      if (!req) {
        setPreviewLoading(false)
        return
      }
      const ctrl = new AbortController()
      // 120ms silent loading threshold
      previewDelayTimer = window.setTimeout(() => setPreviewLoading(true), 120)
      void fetchDvrPreview(req, ctrl.signal).then(data => {
        if (ctrl.signal.aborted) return
        window.clearTimeout(previewDelayTimer)
        setPreviewLoading(false)
        if (data?.sourceId === req.sourceId) setPreviewData(data)
      })
      return () => {
        window.clearTimeout(previewDelayTimer)
        ctrl.abort()
      }
    },
  )

  // Auto-ingest manual markers (M) into Focus Inbox
  createEffect(
    () => [...deps.engineMarkers(), ...deps.localMarkers()],
    allMarkers => {
      const rooms = deps.rooms()
      for (const mk of allMarkers) {
        const cueId = `mk:${mk.id}`
        if (seenIngestIds.has(cueId)) continue
        seenIngestIds.add(cueId)
        const room = rooms.find(r => r.bili?.id === mk.roomId || r.id === mk.roomId)
        if (!room) continue
        const collab = findCollabGroupForRoom(room)
        const cue: FocusCue = {
          id: cueId,
          sourceId: room.id,
          roomId: room.bili?.id,
          sourceName: room.name,
          sourceType: inferSourceType(room),
          collabGroupId: collab?.groupId,
          origin: 'marker',
          anchorMs: mk.occurredAt,
          defaultInMs: mk.occurredAt - 15_000,
          defaultOutMs: mk.occurredAt + 15_000,
          title: mk.label || defaultClipTitle(room.name, mk.occurredAt),
          tier: mk.triggerEvent?.tier === 'S' || mk.triggerEvent?.tier === 'A' || mk.triggerEvent?.tier === 'B'
            ? mk.triggerEvent.tier
            : undefined,
          amountRmb: mk.triggerEvent?.amountRmb,
          status: 'pending',
          createdAt: mk.createdAt || mk.occurredAt,
        }
        persistCues(prev => upsertFocusCue(prev, cue))
      }
    },
  )

  // Auto-ingest Tier S / A SC & Guard events into Focus Inbox
  createEffect(
    () => deps.recentHighValue(),
    events => {
      const rooms = deps.rooms()
      for (const ev of events) {
        if (ev.tier !== 'S' && ev.tier !== 'A') continue
        if (ev.kind !== 'superchat' && ev.kind !== 'guard') continue
        const cueId = `ev:${ev.id}`
        if (seenIngestIds.has(cueId)) continue
        seenIngestIds.add(cueId)
        const room = rooms.find(r => r.bili?.id === ev.roomId)
        if (!room) continue
        const collab = findCollabGroupForRoom(room)
        const summary = ev.sender ? `${ev.sender}_${ev.text.slice(0, 14)}` : ev.text.slice(0, 18)
        const cue: FocusCue = {
          id: cueId,
          sourceId: room.id,
          roomId: ev.roomId,
          sourceName: room.name,
          sourceType: 'bilibili',
          collabGroupId: collab?.groupId,
          origin: ev.kind === 'guard' ? 'guard' : 'superchat',
          anchorMs: ev.occurredAt,
          defaultInMs: ev.occurredAt - 15_000,
          defaultOutMs: ev.occurredAt + 15_000,
          title: defaultClipTitle(room.name, ev.occurredAt, summary),
          tier: ev.tier,
          amountRmb: ev.amountRmb,
          status: 'pending',
          createdAt: ev.occurredAt,
        }
        persistCues(prev => upsertFocusCue(prev, cue))
      }
    },
  )

  // Auto-ingest danmaku energy spikes (>=60/min and >=3x recent room mean)
  createEffect(
    () => deps.energyByRoom(),
    energyMap => {
      const rooms = deps.rooms()
      for (const [biliId, buckets] of Object.entries(energyMap)) {
        if (!buckets || buckets.length < 4) continue
        const latest = buckets[buckets.length - 1]!
        const ratePerMin = latest.danmakuCount * 6
        if (ratePerMin < 60) continue
        const recentWindow = buckets.slice(-90, -1)
        const avgPerMin = recentWindow.length
          ? (recentWindow.reduce((sum, b) => sum + b.danmakuCount, 0) / recentWindow.length) * 6
          : 0
        if (avgPerMin > 0 && ratePerMin < avgPerMin * 3) continue
        const key = `${biliId}:${latest.bucketStartAt}`
        if (seenPeakKeys.has(key)) continue
        seenPeakKeys.add(key)
        const room = rooms.find(r => r.bili?.id === biliId)
        if (!room) continue
        const collab = findCollabGroupForRoom(room)
        const anchorMs = latest.bucketStartAt + 5_000
        const cue: FocusCue = {
          id: `peak:${key}`,
          sourceId: room.id,
          roomId: biliId,
          sourceName: room.name,
          sourceType: 'bilibili',
          collabGroupId: collab?.groupId,
          origin: 'peak',
          anchorMs,
          defaultInMs: anchorMs - 15_000,
          defaultOutMs: anchorMs + 15_000,
          title: `热力波峰 ${ratePerMin}/分`,
          status: 'pending',
          createdAt: anchorMs,
        }
        persistCues(prev => upsertFocusCue(prev, cue))
      }
    },
  )

  // Exit clip mode automatically if Studio itself closes
  createEffect(
    () => deps.studioRoom(),
    room => {
      if (!room && subMode() === 'clip') {
        setSubMode('watch')
        setIsPlaying(false)
      }
    },
  )

  onCleanup(() => {
    window.clearTimeout(syncNoticeTimer)
    window.clearTimeout(captureToastTimer)
    window.clearTimeout(previewDelayTimer)
  })

  function captureBlindCue(room: Room, notify = true): FocusCue {
    const current = resolveSessionForRoom(room)
    const session = current && !current.interrupted && (current.sourceType !== 'bilibili'
      || Date.now() - current.liveEdgeMs <= 15_000) ? current : undefined
    if (!session) {
      setRequested(room.id)
      clearTimeout(releaseRequest)
      releaseRequest = window.setTimeout(() => setRequested(undefined), 60_000)
    }
    const now = session?.liveEdgeMs ?? Date.now()
    const collab = findCollabGroupForRoom(room)
    const cue: FocusCue = {
      id: `cap:${crypto.randomUUID()}`,
      sourceId: room.id,
      roomId: room.bili?.id,
      sourceName: room.name,
      sourceType: session?.sourceType ?? inferSourceType(room),
      collabGroupId: collab?.groupId,
      origin: session ? 'capture' : 'marker',
      markerOnly: !session,
      captureSession: session?.sessionId,
      anchorMs: now,
      defaultInMs: Math.max(session?.bufferStartMs ?? (now - 30_000), now - 30_000),
      defaultOutMs: now,
      title: defaultClipTitle(room.name, now, session ? '抓拍' : '仅时间标记'),
      status: 'pending',
      createdAt: Date.now(),
    }
    seenIngestIds.add(cue.id)
    persistCues(prev => upsertFocusCue(prev, cue))
    if (notify) {
      showCaptureToast({
        markerOnly: !session,
        message: session
          ? `「${room.name}」已标记最近 ${Math.min(30, Math.floor((now - session.bufferStartMs) / 1000))} 秒，尚未导出`
          : `「${room.name}」暂无可用缓冲，仅保存时间标记`,
        sourceId: room.id,
        cueId: cue.id,
      })
    }
    return cue
  }

  function enterClipMode(options?: {
    sourceId?: string
    anchorMs?: number
    inMs?: number
    outMs?: number
    title?: string
    cueId?: string
  }): boolean {
    const targetSession = options?.sourceId
      ? resolveSessionById(options.sourceId)
      : resolveSessionForRoom(deps.studioRoom())

    if (!targetSession) {
      showSyncNotice('当前来源尚未建立可用 DVR 缓冲，请稍候或检查后端服务')
      return false
    }

    const prev = selection()
    let range: { inMs: number; outMs: number; playheadMs: number }
    if (options?.inMs !== undefined && options?.outMs !== undefined) {
      const clamped = clampClipRange(options.inMs, options.outMs, targetSession.bufferStartMs, targetSession.liveEdgeMs)
      range = { ...clamped, playheadMs: clamped.inMs }
    } else if (options?.anchorMs !== undefined) {
      range = buildRangePreset('around15', options.anchorMs, targetSession.bufferStartMs, targetSession.liveEdgeMs)
    } else if (prev && prev.primarySourceId === targetSession.sourceId) {
      const clamped = clampClipRange(prev.inMs, prev.outMs, targetSession.bufferStartMs, targetSession.liveEdgeMs)
      range = { ...clamped, playheadMs: Math.max(clamped.inMs, Math.min(clamped.outMs, prev.playheadMs)) }
    } else {
      range = buildRangePreset('last30', targetSession.liveEdgeMs, targetSession.bufferStartMs, targetSession.liveEdgeMs)
    }

    const resume = prev?.primarySourceId === targetSession.sourceId && options?.anchorMs === undefined
      && options?.inMs === undefined && options?.outMs === undefined
    const formats = capabilities().containers
    const container = prev && formats.includes(prev.container) ? prev.container : formats[0]
    const collab = findCollabGroupForRoom(resolveRoomForSession(targetSession))
    const defaultSelectedIds = collab
      ? collab.memberRoomIds.flatMap(id => resolveSessionById(id)?.sourceId ?? [])
      : [targetSession.sourceId]

    setSelection({
      primarySourceId: targetSession.sourceId,
      compareSourceId: resume ? prev.compareSourceId : undefined,
      selectedSourceIds: resume ? prev.selectedSourceIds : defaultSelectedIds.length ? defaultSelectedIds : [targetSession.sourceId],
      inMs: range.inMs,
      outMs: range.outMs,
      playheadMs: range.playheadMs,
      syncClockLocked: prev?.syncClockLocked ?? true,
      loopSelection: prev?.loopSelection ?? false,
      showLivePip: prev?.showLivePip ?? true,
      title: options?.title ?? (resume ? prev.title : defaultClipTitle(targetSession.name, range.playheadMs)),
      container,
      remuxOnly: container === 'mp4' && targetSession.canRemux && capabilities().supportsRemux,
      exportMode: resume ? prev.exportMode : 'single',
      sidecarAss: prev?.sidecarAss ?? (targetSession.sourceType === 'bilibili' && capabilities().supportsSidecarAss),
      activeCueId: options?.cueId ?? (resume ? prev.activeCueId : undefined),
    })
    setExportError('')
    setSubMode('clip')
    setIsPlaying(true)
    return true
  }

  function exitClipMode() {
    setSubMode('watch')
    setIsPlaying(false)
    setExportError('')
  }

  function updateSelection(updater: (prev: QuickClipSelection) => QuickClipSelection) {
    setSelection(prev => {
      if (!prev) return prev
      const next = updater(prev)
      const src = resolveSessionById(next.primarySourceId)
      if (!src) return next
      const clamped = clampClipRange(next.inMs, next.outMs, src.bufferStartMs, src.liveEdgeMs)
      return {
        ...next,
        inMs: clamped.inMs,
        outMs: clamped.outMs,
        playheadMs: Math.max(src.bufferStartMs, Math.min(src.liveEdgeMs, next.playheadMs)),
      }
    })
  }

  function applyPreset(preset: ClipRangePreset) {
    const src = activeSource()
    const sel = selection()
    if (!src || !sel) return
    const next = buildRangePreset(preset, sel.playheadMs, src.bufferStartMs, src.liveEdgeMs)
    setSelection(prev => prev ? { ...prev, inMs: next.inMs, outMs: next.outMs, playheadMs: next.playheadMs } : prev)
  }

  function markInAtPlayhead(explicitAtMs?: number) {
    const src = activeSource()
    if (!src) return
    if (subMode() !== 'clip') {
      const anchor = explicitAtMs ?? src.liveEdgeMs - 15_000
      enterClipMode({ sourceId: src.sourceId, inMs: anchor, outMs: Math.min(src.liveEdgeMs, anchor + 30_000) })
      return
    }
    updateSelection(prev => {
      const targetIn = explicitAtMs ?? prev.playheadMs
      const nextOut = targetIn >= prev.outMs - 1_000 ? Math.min(src.liveEdgeMs, targetIn + 15_000) : prev.outMs
      return { ...prev, inMs: targetIn, outMs: nextOut }
    })
  }

  function markOutAtPlayhead(explicitAtMs?: number) {
    const src = activeSource()
    if (!src) return
    if (subMode() !== 'clip') {
      const anchor = explicitAtMs ?? src.liveEdgeMs
      enterClipMode({ sourceId: src.sourceId, inMs: Math.max(src.bufferStartMs, anchor - 30_000), outMs: anchor })
      return
    }
    updateSelection(prev => {
      const targetOut = explicitAtMs ?? prev.playheadMs
      const nextIn = targetOut <= prev.inMs + 1_000 ? Math.max(src.bufferStartMs, targetOut - 15_000) : prev.inMs
      return { ...prev, inMs: nextIn, outMs: targetOut }
    })
  }

  function stepPlayhead(deltaMs: number) {
    const src = activeSource()
    if (!src) return
    setSelection(prev => {
      if (!prev) return prev
      const next = Math.max(src.bufferStartMs, Math.min(src.liveEdgeMs, prev.playheadMs + deltaMs))
      return { ...prev, playheadMs: next }
    })
  }

  function switchClipSource(targetSourceId: string, onRoomSwitch?: (roomId: string) => void) {
    const target = resolveSessionById(targetSourceId)
    const prev = selection()
    if (!target) {
      showSyncNotice('目标来源尚未建立 DVR 缓冲')
      return
    }
    if (onRoomSwitch) {
      const matchedRoom = resolveRoomForSession(target)
      if (matchedRoom) onRoomSwitch(matchedRoom.id)
    }
    if (!prev || subMode() !== 'clip') return

    const aligned = prev.syncClockLocked
      ? alignRangeToSource(prev, target)
      : {
          coverage: 'full' as const,
          ...buildRangePreset('last30', target.liveEdgeMs, target.bufferStartMs, target.liveEdgeMs),
        }

    if (aligned.notice) showSyncNotice(aligned.notice)
    setSelection({
      ...prev,
      primarySourceId: target.sourceId,
      compareSourceId: prev.compareSourceId === target.sourceId ? prev.primarySourceId : prev.compareSourceId,
      selectedSourceIds: prev.selectedSourceIds.includes(target.sourceId)
        ? prev.selectedSourceIds
        : [target.sourceId, ...prev.selectedSourceIds],
      inMs: aligned.inMs,
      outMs: aligned.outMs,
      playheadMs: aligned.playheadMs,
      remuxOnly: prev.container === 'mp4' && target.canRemux && capabilities().supportsRemux,
    })
  }

  function toggleCompareDual() {
    const sel = selection()
    if (!sel) return
    if (sel.compareSourceId) {
      setSelection({ ...sel, compareSourceId: undefined, exportMode: sel.exportMode === 'side-by-side' ? 'single' : sel.exportMode })
      return
    }
    const candidate = orderedSources().find(s => s.sourceId !== sel.primarySourceId)
    if (!candidate) {
      showSyncNotice('至少需要 2 路已缓冲来源才能开启双源并排对照')
      return
    }
    setSelection({ ...sel, compareSourceId: candidate.sourceId })
  }

  function setContainer(container: ClipContainer) {
    const src = activeSource()
    setSelection(prev => prev ? {
      ...prev,
      container,
      remuxOnly: container === 'mp4' && Boolean(src?.canRemux) && capabilities().supportsRemux,
    } : prev)
  }

  function setExportMode(mode: ClipExportMode) {
    const sel = selection()
    if (!sel) return
    if (mode === 'side-by-side' && !sel.compareSourceId) {
      const candidate = orderedSources().find(s => s.sourceId !== sel.primarySourceId)
      setSelection({
        ...sel,
        exportMode: mode,
        compareSourceId: candidate?.sourceId,
      })
      return
    }
    setSelection({ ...sel, exportMode: mode })
  }

  function toggleSelectedSource(sourceId: string) {
    setSelection(prev => {
      if (!prev || prev.primarySourceId === sourceId) return prev
      const exists = prev.selectedSourceIds.includes(sourceId)
      const next = exists
        ? prev.selectedSourceIds.filter(id => id !== sourceId)
        : [...prev.selectedSourceIds, sourceId]
      return { ...prev, selectedSourceIds: next }
    })
  }

  function selectFocusCue(cue: FocusCue, onRoomSwitch?: (roomId: string) => void): boolean {
    if (onRoomSwitch && deps.rooms().some(r => r.id === cue.sourceId)) {
      onRoomSwitch(cue.sourceId)
    }
    const session = resolveSessionById(cue.sourceId)
    if (cue.markerOnly || (cue.captureSession && (session?.sessionId !== cue.captureSession
      || cue.defaultOutMs <= session.bufferStartMs))) {
      showSyncNotice('此标记没有可用的历史视频')
      return false
    }
    return enterClipMode({
      sourceId: cue.sourceId,
      inMs: cue.defaultInMs,
      outMs: cue.defaultOutMs,
      title: cue.title,
      cueId: cue.id,
    })
  }

  function dismissCue(cueId: string) {
    persistCues(prev => prev.map(c => (c.id === cueId ? { ...c, status: 'dismissed' } : c)))
  }

  async function submitExport(): Promise<boolean> {
    const sel = selection()
    const primary = activeSource()
    if (!sel || !primary || submitting()) return false

    const sourceRefs = resolveExportSources(sel, sources())
    if (!sourceRefs) {
      setExportError('请选择至少两路仍在缓冲的来源')
      return false
    }

    const request: ClipExportRequest = {
      clientRequestId: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: sanitizeClipFilename(sel.title, defaultClipTitle(primary.name, sel.inMs)),
      sources: sourceRefs,
      inMs: Math.round(sel.inMs),
      outMs: Math.round(sel.outMs),
      container: sel.container,
      remuxOnly: sel.exportMode !== 'side-by-side' && sel.remuxOnly
        && sourceRefs.every(ref => resolveSessionById(ref.sourceId)?.canRemux),
      mode: sel.exportMode,
      sidecarAss: sel.sidecarAss && capabilities().supportsSidecarAss && primary.sourceType === 'bilibili',
    }

    setSubmitting(true)
    setExportError('')
    const res = await submitClipExport(request)
    setSubmitting(false)

    if (!res.ok) {
      setExportError(res.message)
      return false
    }

    receiveJob({ ...res.job, sourceCount: sourceRefs.length, requestSnapshot: request, cueId: sel.activeCueId })
    return true
  }

  async function retryJob(job: ClipExportJob) {
    if (!job.requestSnapshot) return
    setExportError('')
    const retryReq: ClipExportRequest = {
      ...job.requestSnapshot,
      clientRequestId: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    }
    const res = await submitClipExport(retryReq)
    if (!res.ok) {
      setExportError(res.message)
      return
    }
    receiveJob({ ...res.job, sourceCount: retryReq.sources.length, requestSnapshot: retryReq, cueId: job.cueId })
  }

  async function deleteJob(jobId: string) {
    setJobError('')
    if (!await cancelOrDeleteClipJob(jobId)) {
      setJobError('移除任务失败，请稍后重试')
      return
    }
    setJobs(prev => prev.filter(j => j.jobId !== jobId))
  }

  return {
    libraryOpen, setLibraryOpen, openLibraryFrom, jobNotice, setJobNotice,
    settings, configure, admission,
    available,
    capabilities,
    sources,
    sourcesById,
    orderedSources,
    activeSource,
    compareSource,
    resolveSessionForRoom,
    resolveRoomForSession,
    resolveSessionById,
    subMode,
    selection,
    isPlaying,
    setIsPlaying,
    previewData,
    previewLoading,
    cues,
    pendingCueCount,
    pendingCountBySource,
    jobs,
    submitting,
    syncNotice,
    exportError,
    jobError,
    captureToast,
    dismissCaptureToast: () => setCaptureToast(undefined),
    refreshSources,
    captureBlindCue,
    enterClipMode,
    exitClipMode,
    updateSelection,
    applyPreset,
    markInAtPlayhead,
    markOutAtPlayhead,
    stepPlayhead,
    togglePlay: () => setIsPlaying(v => !v),
    toggleLoop: () => setSelection(prev => prev ? { ...prev, loopSelection: !prev.loopSelection } : prev),
    toggleLivePip: () => setSelection(prev => prev ? { ...prev, showLivePip: !prev.showLivePip } : prev),
    toggleSyncLock: () => setSelection(prev => prev ? { ...prev, syncClockLocked: !prev.syncClockLocked } : prev),
    toggleSidecarAss: () => setSelection(prev => prev ? { ...prev, sidecarAss: !prev.sidecarAss } : prev),
    setTitle: (title: string) => setSelection(prev => prev ? { ...prev, title } : prev),
    setContainer,
    setExportMode,
    toggleSelectedSource,
    switchClipSource,
    toggleCompareDual,
    selectFocusCue,
    dismissCue,
    submitExport,
    retryJob,
    deleteJob,
  }
}

export type StudioClipper = ReturnType<typeof useStudioClipper>
