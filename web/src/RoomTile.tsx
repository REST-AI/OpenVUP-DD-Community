import { HandoffButton } from './DanmakuHandoff.tsx'
import { createEffect, createMemo, createSignal, createUniqueId, Match, onSettled, Show, Switch, untrack } from 'solid-js'
import { AlertTriangle, AudioLines, Check, Loader2, Maximize, Minimize, Pause, Pin, Play, RadioTower, RotateCcw, Scissors, Volume2, VolumeX, WifiOff, X, Zap } from './icons.tsx'
import { RoomMedia, type MediaSnapshot } from './media.ts'
import { chooseLevel, fitPixels, type SwitchQueue, type ViewingDistance } from './quality.ts'
import type { Mixer } from './mixer.ts'
import { liveApi, playbackHost, type PlaybackRenewal, type BiliQuality, type LiveChannel } from './live-danmaku.ts'
import { BILIBILI_ORIGINAL_QN, hlsQualityOptions, sanitizeBiliQualityLabel, type OriginalStatus, type QualityDirector, type QualityOption } from './quality-director.ts'
import { PlaybackHealth } from './playback-health.ts'
import type { PlaybackRecovery } from './playback-recovery.ts'
import { causeLabel, classifyDropCause, type FrameAttribution } from './frame-diagnostics.ts'
import { shouldShowPaneDanmaku, type DanmakuPaneRole } from './danmaku-visibility.ts'
import { CaptionOverlay } from './CaptionOverlay.tsx'
import type { RoomCaptionSnapshot } from './caption-manager.ts'
import type { CaptionSettings } from './caption-settings.ts'
import type { DDEvent, DDRoomPulse } from './dd-events.ts'
import { RoomPulseBadge } from './RoomPulseBadge.tsx'

export type Room = {
  id: string
  name: string
  url?: string
  fixture?: boolean
  bili?: LiveChannel
  autoJoinOrder?: number
  restoringPlayback?: boolean
  playbackSession?: string
  publicPlayback?: Pick<LiveChannel, 'live' | 'playback' | 'currentQn' | 'qualityOptions' | 'hasQualityChoices'>
}
type Props = {
  room: Room
  audienceLabel?: string
  selected: boolean
  multiSelected: boolean
  draggable: boolean
  audible: boolean
  muted: boolean
  expanded: boolean
  focusActive?: boolean
  pinIndex?: number
  pinCount?: number
  diagnostics: boolean
  renderPerf?: { jankFrames: number; avgFrameMs: number }
  director: QualityDirector
  viewingDistance?: ViewingDistance
  mixer: Mixer
  queue: SwitchQueue
  recovery: PlaybackRecovery
  playbackSessionKey?: string
  discoverQualities?: (id: string, signal: AbortSignal) => Promise<BiliQuality[] | undefined>
  originalProbePending?: boolean
  refreshChannel: (id: string, signal: AbortSignal, renewal: PlaybackRenewal, stillNeeded: () => boolean) => Promise<string | undefined>
  danmakuRole?: DanmakuPaneRole
  onDanmakuTarget?: (roomId: string, element: HTMLDivElement | null) => void
  captionSnapshot?: RoomCaptionSnapshot
  captionSettings?: CaptionSettings
  captionProviderNativeFillers?: boolean
  onRetryCaption?: () => void
  onFocus: () => void
  onSelect: () => void
  onHover: (hovering: boolean) => void
  onZoom: () => void
  onTogglePin?: () => void
  onMute: () => void
  onRemove: () => void
  inStudio?: boolean
  pulse?: DDRoomPulse
  onInspectPulse?: (event: DDEvent) => void
  onDismissPulse?: () => void
  onEnterStudio?: () => void
  onBlindCapture?: () => void
}

const initial: MediaSnapshot = { state: 'loading', levels: [], activeLevel: null, native: false }
const labels = { loading: '连接中', buffering: '缓冲中', playing: '播放中', paused: '已暂停', error: '连接失败' }
const ROOM_INFO_DWELL_MS = 3000
const ROOM_INFO_HOVER_DWELL_MS = 1000
type RoomInfoFace = 'name' | 'title' | 'audience'

function shallowTupleEqual<T extends readonly unknown[]>(a: T, b: T): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

function presentedFrames(video: HTMLVideoElement) {
  const quality = video.getVideoPlaybackQuality?.()
  return quality && quality.totalVideoFrames - quality.droppedVideoFrames
}

export function RoomTile(props: Props) {
  const [snapshot, setSnapshot] = createSignal<MediaSnapshot>(initial)
  const [size, setSize] = createSignal({ width: 0, height: 0, scale: 1, screenWidth: 0, screenHeight: 0 })
  const [targetLevel, setTargetLevel] = createSignal<number | null>(null)
  const [attempt, setAttempt] = createSignal(0)
  const [recovering, setRecovering] = createSignal(false)
  const [retryError, setRetryError] = createSignal('')
  const [frameDiag, setFrameDiag] = createSignal<FrameAttribution | null>(null)
  const [verified, setVerified] = createSignal<{ base?: string; options: BiliQuality[]; playbackSession?: string } | undefined>(undefined)
  const [discoveryState, setDiscoveryState] = createSignal<'idle' | 'pending' | 'done'>('idle')
  const [targetKey, setTargetKey] = createSignal<string | null>(props.director.target(props.room.id))
  const [directorMode, setDirectorMode] = createSignal(props.director.getSnapshot().mode)
  const [roomOriginalStatus, setRoomOriginalStatus] = createSignal<OriginalStatus>('not-applicable')
  const [audioBadgePhase, setAudioBadgePhase] = createSignal<'idle' | 'entering' | 'active' | 'leaving'>(
    untrack(() => (props.audible ? 'active' : 'idle')),
  )
  const [audioSounding, setAudioSounding] = createSignal(false)
  const titleDescId = createUniqueId()
  const audienceDescId = createUniqueId()
  const roomTitle = createMemo(() => props.room.bili?.title?.trim() || undefined)
  const formattedAudience = createMemo(() => props.audienceLabel ? `同接 ${props.audienceLabel}` : undefined)
  const hasTitle = createMemo(() => roomTitle() !== undefined)
  const hasAudience = createMemo(() => formattedAudience() !== undefined)
  const availableRoomInfo = createMemo<RoomInfoFace[]>(() => {
    const faces: RoomInfoFace[] = ['name']
    if (hasTitle()) faces.push('title')
    if (hasAudience()) faces.push('audience')
    return faces
  })
  const [roomInfoFace, setRoomInfoFace] = createSignal<RoomInfoFace>('name')
  const [hoveringRoomInfo, setHoveringRoomInfo] = createSignal(false)
  const visibleRoomInfo = createMemo(() =>
    availableRoomInfo().includes(roomInfoFace()) ? roomInfoFace() : 'name',
  )
  const roomInfoDescription = createMemo(() =>
    [hasTitle() ? titleDescId : '', hasAudience() ? audienceDescId : ''].filter(Boolean).join(' ') || undefined,
  )

  createEffect(
    () => [availableRoomInfo(), roomInfoFace(), hoveringRoomInfo()] as const,
    ([faces, current, hovering]) => {
      const index = faces.indexOf(current)
      if (index < 0) {
        setRoomInfoFace('name')
        return
      }
      if (faces.length < 2) return
      const timer = window.setTimeout(
        () => setRoomInfoFace(faces[(index + 1) % faces.length]),
        hovering ? ROOM_INFO_HOVER_DWELL_MS : ROOM_INFO_DWELL_MS,
      )
      return () => window.clearTimeout(timer)
    },
  )

  let prevAudible: boolean | undefined = untrack(() => props.audible)
  let snapshotCurrent: MediaSnapshot = initial
  let playIntent = true
  let refreshRequest: {
    controller: AbortController
    manual: boolean
    started: boolean
    stillNeeded: (tick?: number) => boolean
  } | null = null
  const health = new PlaybackHealth()
  const [recoveryHint, setRecoveryHint] = createSignal('')
  let stage: HTMLDivElement | undefined
  let video: HTMLVideoElement | undefined
  let session: RoomMedia | null = null
  let playingSource: string | undefined = undefined
  let requested: number | null = null
  let previousPreference: string | null = null
  let pending: { index: number; complete: () => void } | null = null

  const biliId = createMemo(() => props.room.bili?.id)
  const videoKey = createMemo(() => `${attempt()}:${props.room.url ?? ''}`)
  const variants = createMemo<BiliQuality[] | undefined>(() => {
    const current = verified()
    let raw: BiliQuality[] | undefined
    if (current && current.base === props.room.url) {
      raw = current.options
    } else if (props.room.bili?.qualityOptions?.length) {
      raw = props.room.bili.qualityOptions
    } else if (props.room.bili?.currentQn && props.room.url) {
      raw = [{
        qn: props.room.bili.currentQn,
        label: sanitizeBiliQualityLabel(props.room.bili.currentQn),
        url: props.room.url,
      }]
    }
    if (!raw?.length) return undefined
    return [...raw]
      .map(option => ({ ...option, label: sanitizeBiliQualityLabel(option.qn, option.label) }))
      .sort((a, b) => a.qn - b.qn)
  })
  const provider = createMemo(() => {
    const list = variants()
    return Boolean(list?.length && (list.length > 1 || snapshot().levels.length <= 1))
  })
  const desiredSource = createMemo(() => {
    if (!provider()) return undefined
    const key = targetKey()
    return variants()?.find(v => key === 'qn:' + v.qn)
  })
  const sourceUrl = createMemo(() => desiredSource()?.url ?? props.room.url)
  const sourceQn = createMemo(() => desiredSource()?.qn ?? props.room.bili?.currentQn)
  const preferLiveEdge = createMemo(() => Boolean(biliId() && sourceQn() === BILIBILI_ORIGINAL_QN))
  const actualQn = createMemo(() => snapshot().state !== 'error' && playingSource && playingSource === sourceUrl() ? sourceQn() : undefined)
  const options = createMemo<QualityOption[]>(() =>
    provider()
      ? (variants() ?? []).map((v, index) => ({
          index,
          key: 'qn:' + v.qn,
          qn: v.qn,
          label: v.label,
          width: 0,
          height: 0,
          bitrate: 0,
        }))
      : hlsQualityOptions(snapshot().levels),
  )

  const directorSubDeps = createMemo(
    () => [props.director, props.room.id] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(directorSubDeps, ([director, roomId]) => {
    const sync = () => {
      const snap = director.getSnapshot()
      setTargetKey(director.target(roomId))
      setDirectorMode(snap.mode)
      setRoomOriginalStatus(snap.rooms.find(r => r.id === roomId)?.originalStatus ?? 'not-applicable')
    }
    const unsubscribe = director.subscribe(sync)
    sync()
    return unsubscribe
  })

  createEffect(directorSubDeps, ([director, roomId]) => () => director.remove(roomId))

  const danmakuEligible = createMemo(() => {
    const role = props.danmakuRole
    if (!role || !biliId()) return false
    const currentSize = size()
    return shouldShowPaneDanmaku(currentSize.width, currentSize.height, role)
  })

  const danmakuTargetDeps = createMemo(
    () => [biliId(), props.onDanmakuTarget, danmakuEligible()] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(danmakuTargetDeps, ([id, onDanmakuTarget, eligible]) => {
    if (!id || !onDanmakuTarget || !stage) return
    if (!eligible) {
      onDanmakuTarget(id, null)
      return
    }
    onDanmakuTarget(id, stage)
    return () => onDanmakuTarget(id, null)
  })

  createEffect(
    () => props.playbackSessionKey ?? '',
    sessionKey => {
      setVerified(previous => previous?.playbackSession && previous.playbackSession !== sessionKey ? undefined : previous)
    },
  )

  const discoveryDeps = createMemo(
    () => [biliId(), props.director, props.room.id, props.room.url, props.room.bili?.currentQn, props.room.bili?.hasQualityChoices, props.playbackSessionKey ?? '', Boolean(props.originalProbePending), attempt()] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(discoveryDeps, ([id, director, roomId, roomUrl, currentQn, hasQualityChoices, activePlaybackSession, probePending]) => {
    // Check before attempting full scans, including the first render of a restored room.
    if (probePending) {
      setDiscoveryState('pending')
      return
    }
    if (!id || !roomUrl || (!hasQualityChoices && !activePlaybackSession)) {
      setDiscoveryState('done')
      return
    }
    setDiscoveryState('pending')
    const controller = new AbortController()
    const discoverAuthorized = untrack(() => props.discoverQualities)
    director.discovery.request(roomId, done => {
      const keepBase = (choices: BiliQuality[]) => {
        const byQn = new Map(choices.map(option => [option.qn, option]))
        // Keep a confirmed live URL for the already loaded tier, including a public original.
        if (currentQn) byQn.set(currentQn, {
          qn: currentQn, url: roomUrl, label: byQn.get(currentQn)?.label ?? sanitizeBiliQualityLabel(currentQn),
        })
        return [...byQn.values()]
      }
      const fetchPublic = async () => {
        if (!hasQualityChoices) return
        const query = new URLSearchParams({ rooms: id, quality: 'all' })
        return fetch(liveApi + 'channels?' + query, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]) })
          .then(async response => {
            if (!response.ok) return
            const { rooms }: { rooms: LiveChannel[] } = await response.json()
            const choices = rooms.find(channel => channel.id === id)?.qualityOptions
            if (choices?.length && !controller.signal.aborted) {
              const previous = untrack(verified)
              const carried = previous?.base === roomUrl ? previous : undefined
              const merged = new Map(choices.map(option => [option.qn, option]))
              // Authorized options already verified for this source win over public ones.
              for (const option of carried?.options ?? []) merged.set(option.qn, option)
              setVerified({
                base: roomUrl,
                ...(carried?.playbackSession ? { playbackSession: carried.playbackSession } : {}),
                options: keepBase([...merged.values()]),
              })
            }
          }).catch(() => {})
      }

      const useAuthorized = Boolean(discoverAuthorized && activePlaybackSession)
      const task = useAuthorized
        ? discoverAuthorized!(id, controller.signal)
            .then(choices => {
              if (controller.signal.aborted) return
              if (choices?.length && untrack(() => props.playbackSessionKey ?? '') === activePlaybackSession) {
                setVerified({
                  base: roomUrl,
                  playbackSession: activePlaybackSession,
                  options: keepBase(choices),
                })
                // Authorized lists may hide public tiers; still merge public discovery.
                return fetchPublic()
              }
              return fetchPublic()
            })
            .catch(() => (controller.signal.aborted ? undefined : fetchPublic()))
        : fetchPublic()

      void task.finally(() => {
        if (!controller.signal.aborted) setDiscoveryState('done')
        done()
      })
    })
    return () => {
      controller.abort()
      director.discovery.cancel(roomId)
    }
  })

  function finishRefresh() {
    if (refreshRequest?.started) health.attempted(Date.now(), refreshRequest.manual)
    refreshRequest = null
    setRecovering(false)
  }

  function cancelRefresh(recovery = props.recovery, roomId = props.room.id) {
    refreshRequest?.controller.abort()
    finishRefresh()
    recovery.requests.cancel(roomId)
  }

  function cancelAutomaticRefresh() {
    if (refreshRequest && !refreshRequest.manual) cancelRefresh()
    setRecoveryHint('')
    setRetryError('')
  }

  function retry(manual = false) {
    const currentBiliId = untrack(biliId)
    const roomId = untrack(() => props.room.id)
    const roomUrl = untrack(() => props.room.url)
    const currentUrl = untrack(sourceUrl)
    const qn = untrack(sourceQn)
    if (!currentBiliId) {
      if (manual) playIntent = true
      setAttempt(value => value + 1)
      return
    }
    if (refreshRequest) {
      // A queued automatic lookup hasn't shown a spinner yet. A user click
      // takes ownership of that slot instead of enqueueing another request.
      if (manual) {
        refreshRequest.manual = true
        setRecovering(true)
      }
      return
    }
    const controller = new AbortController()
    const request = { controller, manual, started: false, stillNeeded }
    // A frozen picture can recover without a waiting/playing event. Check
    // both clocks before spending a queue slot and before applying the URL.
    let stalled = !manual && video && snapshotCurrent.state === 'playing'
      ? { frames: presentedFrames(video), time: video.currentTime, at: Date.now() } : undefined
    function stillNeeded(tick?: number): boolean {
      if (request.manual) return true
      if (document.hidden || !navigator.onLine || !playIntent) return false
      if (!video || !stalled || snapshotCurrent.state !== 'playing' || video.paused || video.seeking) return true
      const current = { frames: presentedFrames(video), time: video.currentTime, at: tick ?? Date.now() }
      // A single stray frame or a trickle of media still warrants recovery.
      const progressing = current.frames !== undefined && stalled.frames !== undefined && current.frames - stalled.frames >= 2
        && current.time > stalled.time && (current.time - stalled.time) * 1000 >= (current.at - stalled.at) * .5
      // Advance on health ticks only. A slow lookup must not average recent
      // playback against the entire freeze, or reset the sample at each await.
      if (tick !== undefined) stalled = current
      return !progressing
    }
    refreshRequest = request
    if (manual) setRecovering(true)
    setRecoveryHint('')
    setRetryError('')
    props.recovery.requests.request(roomId, done => {
      if (controller.signal.aborted || !stillNeeded()) {
        if (request === refreshRequest) finishRefresh()
        done()
        return
      }
      request.started = true
      setRecovering(true)
      const avoidHost = playbackHost(currentUrl)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      void props.refreshChannel(currentBiliId, signal, { avoidHost, qn }, stillNeeded).then(url => {
        if (!signal.aborted && url && url === roomUrl) {
          setVerified(undefined)
          setAttempt(value => value + 1)
        }
      }).catch(() => {
        if (!controller.signal.aborted) setRetryError('暂时无法获取新的直播地址。')
      }).finally(() => {
        if (refreshRequest === request) finishRefresh()
        done()
      })
    })
  }

  const recoveryCleanupDeps = createMemo(
    () => [props.recovery, props.room.id, props.playbackSessionKey] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(recoveryCleanupDeps, ([recovery, roomId]) => () => cancelRefresh(recovery, roomId))

  onSettled(() => {
    const element = stage
    if (!element) return
    let resolution: MediaQueryList | undefined
    const update = () => {
      // The layout size remains stable while a swap or hover transform is animating.
      const width = element.clientWidth
      const height = element.clientHeight
      const scale = window.devicePixelRatio || 1
      const screenWidth = window.screen.width * scale
      const screenHeight = window.screen.height * scale
      setSize(previous => (previous.width === width && previous.height === height && previous.scale === scale
        && previous.screenWidth === screenWidth && previous.screenHeight === screenHeight)
        ? previous : { width, height, scale, screenWidth, screenHeight })
    }
    const onResolutionChange = () => {
      resolution?.removeEventListener('change', onResolutionChange)
      resolution = window.matchMedia('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)')
      resolution.addEventListener('change', onResolutionChange)
      update()
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    window.addEventListener('resize', update)
    onResolutionChange()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      resolution?.removeEventListener('change', onResolutionChange)
    }
  })

  const mixerDeps = createMemo(
    () => [attempt(), props.mixer, props.room.id, props.room.url] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(mixerDeps, ([_attempt, mixer, roomId, roomUrl]) => {
    const element = video
    if (!element || !roomUrl) return
    element.muted = true
    return mixer.register(roomId, element)
  })

  const mediaDeps = createMemo(
    () => [attempt(), props.director, props.queue, props.room.id, props.room.url, sourceUrl(), preferLiveEdge()] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(mediaDeps, ([_attempt, director, queue, roomId, _roomUrl, url, nearLiveEdge]) => {
    const element = video
    if (!element) return
    if (refreshRequest) cancelRefresh()
    requested = null
    setTargetLevel(null)
    setSnapshot(initial)
    snapshotCurrent = initial
    health.reset(Date.now())
    setRecoveryHint('')
    setRetryError('')
    director.resetSample(roomId)
    playingSource = undefined
    if (!url) return
    const player = new RoomMedia(element, url, next => {
      if (next.state === 'playing') {
        playingSource = url
        // A pending URL can arrive before the next one-second health check.
        // Ignore level/stats updates which merely retain the playing state.
        if (snapshotCurrent.state !== 'playing') cancelAutomaticRefresh()
      }
      // A pause or stall can still report the old level after a rapid reversal.
      const changedLevel = next.activeLevel !== snapshotCurrent.activeLevel
      const request = pending
      snapshotCurrent = next
      setSnapshot(next)
      if (request && (next.state === 'error' || (changedLevel && next.activeLevel === request.index))) {
        request.complete()
      }
    }, nearLiveEdge, biliId())
    session = player
    if (playIntent) void player.play()
    else player.pause()
    return () => {
      session = null
      pending?.complete()
      queue.cancel(roomId)
      player.dispose()
    }
  })

  const recoveryDeps = createMemo(
    () => [biliId(), props.recovery] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(recoveryDeps, ([id, recovery]) => {
    if (!id) return
    return recovery.register((now, waking) => {
      if (!playIntent || untrack(() => props.room.bili?.live === false)) return
      const player = session
      const element = video
      if (!player) {
        if (!refreshRequest && !untrack(() => props.room.url) && !health.remaining(now)
          && (waking || health.sample(now, { started: false, paused: false, time: 0, failed: false }) === 'refresh')) retry()
        return
      }
      if (!element || !player.wantsPlayback || snapshotCurrent.failure === 'unsupported') return
      if (waking) {
        health.reset(now)
        setRecoveryHint('')
        player.resumeLive()
        return
      }
      // A visible but unfocused WebView can stop presenting video while
      // audio keeps playing. Still check the media clock and real errors.
      const checkFrames = document.hasFocus() && untrack(() => props.selected || props.expanded)
      const action = health.sample(now, {
        time: element.currentTime,
        presented: checkFrames ? presentedFrames(element) : undefined,
        paused: element.paused,
        started: player.hasStartedPlayback,
        failed: snapshotCurrent.state === 'error',
      })
      if (action === 'healthy' || refreshRequest?.stillNeeded(now) === false) {
        cancelAutomaticRefresh()
      } else if (!refreshRequest) {
        if (action === 'resume') {
          setRecoveryHint('正在恢复播放')
          player.resumeLive(true)
        } else if (action === 'refresh') retry()
        else if (action === 'backoff') setRecoveryHint(`连接不稳定 · ${health.remaining(now)} 秒后重试`)
      }
    }, cancelAutomaticRefresh)
  })

  const directorUpdateDeps = createMemo(() => {
    const snap = snapshot()
    return [
      props.director,
      props.room.id,
      props.room.name,
      options(),
      sourceQn(),
      provider(),
      Boolean(biliId()),
      Boolean(biliId() && discoveryState() !== 'done'),
      sourceUrl(),
      snap.levels,
      snap.activeLevel,
      snap.state,
      snap.native,
      size(),
      props.viewingDistance?.diagonalInches,
      props.viewingDistance?.distanceCm,
      props.selected,
      props.expanded,
    ] as const
  }, { equals: shallowTupleEqual })
  createEffect(directorUpdateDeps, ([
    director, roomId, roomName, currentOptions, currentActualQn, isProvider, isBili, isDiscovering, currentSourceUrl,
    levels, activeLevel, state, native, currentSize, diagonalInches, distanceCm, selected, expanded,
  ]) => {
    const element = video
    const first = levels.find(level => level.width > 0 && level.height > 0)
    const aspect = element?.videoWidth && element.videoHeight ? element.videoWidth / element.videoHeight :
      first ? first.width / first.height : 16 / 9
    const viewingDistance = diagonalInches !== undefined && distanceCm !== undefined
      ? { diagonalInches, distanceCm, screenWidth: currentSize.screenWidth, screenHeight: currentSize.screenHeight }
      : undefined
    const demand = fitPixels(currentSize.width, currentSize.height, currentSize.scale, aspect, viewingDistance)
    const active = isProvider && currentActualQn && playingSource === currentSourceUrl && state !== 'error' ? 'qn:' + currentActualQn :
      currentOptions.find(o => !o.qn && o.index === activeLevel)?.key ?? null
    const observedLabel = playingSource === currentSourceUrl && element?.videoHeight ? element.videoHeight + 'p' : undefined
    director.update(roomId, {
      name: roomName,
      options: currentOptions,
      active,
      observedLabel,
      demand,
      priority: expanded ? 2 : selected ? 1 : 0,
      native: native && !isProvider,
      isBili,
      discovering: isDiscovering,
      sample: () => session?.qualityCounters(),
    })
  })

  const qualitySwitchDeps = createMemo(() => {
    const snap = snapshot()
    return [
      props.director,
      options(),
      provider(),
      targetKey(),
      props.queue,
      props.room.id,
      size(),
      snap.levels,
      snap.state,
    ] as const
  }, { equals: shallowTupleEqual })
  createEffect(qualitySwitchDeps, ([director, currentOptions, isProvider, currentTargetKey, queue, roomId, currentSize, levels, state]) => {
    if (currentSize.width === 0 || !levels.length || state === 'error') return
    const chosen = currentOptions.find(o => o.key === currentTargetKey)
    if (!chosen) return
    const target = isProvider ? chooseLevel(levels, currentSize, 'original') : chosen.index
    const roomSnap = director.getSnapshot().rooms.find(r => r.id === roomId)
    const immediate = previousPreference === null || director.getSnapshot().mode === 'original' ||
      Boolean(roomSnap?.preference || roomSnap?.acceptedReduction)
    previousPreference = currentTargetKey
    if (target === null) return
    if (target === requested) {
      queue.clearWaiting(roomId)
      return
    }

    const timer = window.setTimeout(() => queue.request(roomId, done => {
      const player = session
      if (!player || target === requested) return done()
      // Only stagger initial downloads. Two stalled first fragments must not
      // block the next room for a full quality switch. Releasing the slot
      // leaves the slow download running and does not trigger a retry.
      const initialLoad = requested === null
      requested = target
      setTargetLevel(target)
      const timeout = window.setTimeout(complete, initialLoad ? 1_500 : 8_000)
      function complete() {
        if (pending?.complete !== complete) return
        window.clearTimeout(timeout)
        pending = null
        done()
      }
      pending = { index: target, complete }
      player.setQuality(target, initialLoad ? undefined : complete)
    }), immediate || requested === null ? 0 : 350)
    return () => {
      window.clearTimeout(timer)
      queue.clearWaiting(roomId)
    }
  })

  const diagDeps = createMemo(
    () => [props.diagnostics, props.renderPerf?.avgFrameMs, props.renderPerf?.jankFrames] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(diagDeps, ([diagnostics, avgFrameMsProp, jankFramesProp]) => {
    if (!diagnostics) {
      setFrameDiag(null)
      return
    }
    const sample = () => {
      const q = video?.getVideoPlaybackQuality?.()
      const decodeDropped = q?.droppedVideoFrames ?? 0
      const decodeTotal = q?.totalVideoFrames ?? 0
      const networkStalls = snapshotCurrent.stalls ?? 0
      const renderJankFrames = jankFramesProp ?? 0
      const avgFrameMs = avgFrameMsProp ?? 16.6
      const primaryCause = classifyDropCause({ networkStalls, decodeDropped, decodeTotal, renderJankFrames, avgFrameMs })
      setFrameDiag({ networkStalls, decodeDropped, decodeTotal, renderJankFrames, avgFrameMs, primaryCause })
    }
    sample()
    const timer = window.setInterval(sample, 1000)
    return () => window.clearInterval(timer)
  })

  const level = createMemo(() => snapshot().levels.find(item => item.index === snapshot().activeLevel))
  const target = createMemo(() => snapshot().levels.find(item => item.index === targetLevel()))
  const shownHeight = createMemo(() => {
    const snap = snapshot()
    return level()?.height || (snap.state && video?.videoHeight) || 0
  })
  const quality = createMemo(() => shownHeight() ? shownHeight() + 'p' : snapshot().native ? '原生 HLS' : '—')
  const switching = createMemo(() => Boolean(target()?.height && targetLevel() !== snapshot().activeLevel))
  const playing = createMemo(() => snapshot().state === 'playing' || snapshot().state === 'buffering')

  createEffect(
    () => props.audible,
    audible => {
      if (prevAudible === audible) return
      prevAudible = audible
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (audible) {
        if (reducedMotion) {
          setAudioBadgePhase('active')
          return
        }
        setAudioBadgePhase('entering')
        const timer = window.setTimeout(() => setAudioBadgePhase('active'), 240)
        return () => window.clearTimeout(timer)
      }
      if (reducedMotion) {
        setAudioBadgePhase('idle')
        return
      }
      setAudioBadgePhase('leaving')
      const timer = window.setTimeout(() => setAudioBadgePhase('idle'), 200)
      return () => window.clearTimeout(timer)
    },
  )

  const soundPollDeps = createMemo(
    () => [props.audible, playing(), props.mixer, props.room.id] as const,
    { equals: shallowTupleEqual },
  )
  createEffect(soundPollDeps, ([isAudible, isPlaying, mixer, roomId]) => {
    if (!isAudible || !isPlaying) {
      setAudioSounding(false)
      return
    }
    const sample = () => {
      setAudioSounding(mixer.roomSoundActivity(roomId).active)
    }
    sample()
    const timer = window.setInterval(sample, 120)
    return () => window.clearInterval(timer)
  })

  function selectWithPointer(event: PointerEvent) {
    if (event.button !== 0 || (!event.ctrlKey && !event.metaKey)) return
    event.preventDefault()
    props.onSelect()
  }

  function focusOnClick(event: MouseEvent) {
    if (event.ctrlKey || event.metaKey) {
      if (event.detail === 0) props.onSelect()
    } else props.onFocus()
  }

  function focusFromTile(event: MouseEvent) {
    if (event.ctrlKey) event.preventDefault()
  }

  return (
    <article
      class={['tile', { 'tile-selected': props.selected, 'tile-multiselected': props.multiSelected }]}
      aria-label={props.room.name}
      data-testid="room"
      data-quality={quality()}
      data-quality-qn={actualQn()?.toString()}
      data-original-status={roomOriginalStatus() !== 'not-applicable' ? roomOriginalStatus() : undefined}
      data-state={snapshot().state}
      data-media-native={snapshot().native ? 'true' : undefined}
      data-selected={props.multiSelected ? 'true' : undefined}
      data-danmaku-eligible={props.danmakuRole ? (danmakuEligible() ? 'true' : 'false') : undefined}
      onPointerMove={event => { if (event.pointerType === 'mouse' && event.buttons === 0) props.onHover(true) }}
      onPointerLeave={() => props.onHover(false)}
    >
      <div class="tile-video" ref={el => { stage = el }}>
        <Show when={videoKey()} keyed>
          {_key => (
            <video
              ref={el => { video = el }}
              aria-label={props.room.name + '画面'}
              playsinline
              crossorigin="anonymous"
              loop={props.room.fixture}
            />
          )}
        </Show>
        <div
          class="video-target"
          aria-hidden="true"
          data-pane-handle={props.draggable ? 'video' : undefined}
          onClick={focusOnClick}
          onPointerDown={selectWithPointer}
          onDblClick={() => props.onZoom()}
          onContextMenu={focusFromTile}
        />
        <Show when={props.diagnostics || audioBadgePhase() !== 'idle'}>
          <div class="video-top" aria-hidden="true">
            <Show when={props.diagnostics}>
              <span class={'stream-state ' + snapshot().state}><i />{labels[snapshot().state]}</span>
            </Show>
            <Show when={props.diagnostics && (snapshot().state === 'playing' || snapshot().state === 'buffering') ? frameDiag() : null}>
              {diag => (
                <span class={'diag-metrics ' + diag().primaryCause}>
                  {causeLabel[diag().primaryCause]} · 解码掉帧 {diag().decodeDropped} · 阻塞 {diag().networkStalls}
                </span>
              )}
            </Show>
            <Show when={audioBadgePhase() !== 'idle'}>
              <span
                class={
                  'audio-indicator'
                  + (audioSounding() ? ' is-sounding' : '')
                  + (audioBadgePhase() === 'entering' ? ' is-entering' : audioBadgePhase() === 'leaving' ? ' is-leaving' : '')
                }
                data-testid="audio-indicator"
                data-badge-phase={audioBadgePhase()}
                data-sounding={audioSounding() ? 'true' : 'false'}
              >
                <AudioLines size={14} aria-hidden="true" />
              </span>
            </Show>
          </div>
        </Show>
        <Show when={!props.inStudio && props.onInspectPulse && props.onDismissPulse}>
          <RoomPulseBadge
            pulse={props.pulse}
            roomName={props.room.name}
            catalogLive={props.room.bili?.live === true}
            onInspect={ev => props.onInspectPulse?.(ev)}
            onDismiss={() => props.onDismissPulse?.()}
          />
        </Show>
        <Show when={recoveryHint() && snapshot().state !== 'error' && snapshot().state !== 'loading'}>
          <span class="tile-recovery-hint">{recoveryHint()}</span>
        </Show>
        <Show when={recovering() || snapshot().state === 'loading' || snapshot().state === 'error' || (!props.room.url && props.room.bili)}>
          <div class={[
            'video-feedback',
            {
              'is-error': snapshot().state === 'error',
              'is-retrying': snapshot().state !== 'error' && recovering(),
              'is-offline': snapshot().state !== 'error' && !recovering() && !props.room.url && props.room.bili?.live === false,
            },
          ]}>
            <Switch fallback={<RadioTower size={20} />}>
              <Match when={recovering() || (snapshot().state === 'loading' && props.room.url)}>
                <Loader2 class="feedback-spin" size={20} />
              </Match>
              <Match when={snapshot().state === 'error'}>
                <AlertTriangle size={20} />
              </Match>
              <Match when={!props.room.url && props.room.bili?.live === false}>
                <WifiOff size={20} />
              </Match>
            </Switch>
            <span>
              {recovering()
                ? '正在重新连接直播'
                : recoveryHint() || retryError() || (!props.room.url && props.room.bili
                  ? props.room.bili.live === false ? '未开播' : '暂不可用 · 暂无公开画面'
                  : snapshot().error ?? labels[snapshot().state])}
            </span>
            <Show when={!recovering() && (snapshot().state === 'error' || (props.room.bili && !props.room.url && props.room.bili.live !== false))}>
              <button class="quiet-button" onClick={() => retry(true)}>
                <RotateCcw size={13} />重试
              </button>
            </Show>
          </div>
        </Show>
        <Show when={props.captionSnapshot && props.captionSettings}>
          <CaptionOverlay
            roomName={props.room.name}
            snapshot={props.captionSnapshot}
            settings={props.captionSettings!}
            providerSupportsNativeFillers={Boolean(props.captionProviderNativeFillers)}
            onRetry={props.onRetryCaption}
          />
        </Show>
      </div>
      <div class="tile-toolbar">
        <button
          class="tile-title"
          data-pane-handle={props.draggable ? 'title' : undefined}
          onClick={focusOnClick}
          onPointerDown={selectWithPointer}
          onDblClick={() => props.onZoom()}
          onContextMenu={focusFromTile}
          aria-pressed={props.selected || props.multiSelected ? 'true' : 'false'}
          aria-label={'选择 ' + props.room.name}
          aria-describedby={roomInfoDescription()}
        >
          <Switch>
            <Match when={props.pinIndex !== undefined}>
              <span class="tile-pin-badge" aria-hidden="true">
                {props.pinCount && props.pinCount > 1 ? `主${props.pinIndex! + 1}` : '主'}
              </span>
            </Match>
            <Match when={props.multiSelected}>
              <Check size={13} aria-hidden="true" />
            </Match>
            <Match when={props.selected}>
              <i class="tile-focus-dot" aria-hidden="true" />
            </Match>
          </Switch>
          <span
            class="tile-title-swap"
            data-testid="tile-title-swap"
            data-showing={visibleRoomInfo()}
            onPointerEnter={event => { if (event.pointerType === 'mouse') setHoveringRoomInfo(true) }}
            onPointerLeave={() => setHoveringRoomInfo(false)}
            onPointerCancel={() => setHoveringRoomInfo(false)}
          >
            <span class="tile-name tile-title-face tile-title-face-name" aria-hidden="true">
              {props.room.name}
            </span>
            <Show when={roomTitle()}>
              {text => (
                <span id={titleDescId} class="tile-name tile-title-face tile-title-face-title" data-testid="tile-live-title">
                  {text()}
                </span>
              )}
            </Show>
            <Show when={formattedAudience()}>
              {text => (
                <span
                  id={audienceDescId}
                  class="tile-name tile-audience tile-title-face tile-title-face-audience"
                  data-testid="tile-audience"
                >
                  {text()}
                </span>
              )}
            </Show>
          </span>
          <Show when={props.diagnostics}>
            <span class="tile-quality">
              {quality()}
              {switching()
                ? ' → ' + target()!.height + 'p'
                : roomOriginalStatus() === 'fallback'
                  ? ' · 无原画'
                  : directorMode() === 'original' && target()?.height
                    ? ' · 原画优先'
                    : ''}
            </span>
          </Show>
        </button>
        <div class="tile-actions">
          <div class="tile-secondary-actions">
            <button
              class="icon-button tile-secondary-action"
              title={playing() ? '暂停' : '播放'}
              aria-label={(playing() ? '暂停 ' : '播放 ') + props.room.name}
              onClick={() => {
                const isPlaying = playing()
                if (isPlaying && refreshRequest) cancelRefresh()
                health.reset(Date.now())
                setRecoveryHint('')
                playIntent = !isPlaying
                if (isPlaying) session?.pause()
                else void session?.play()
              }}
            >
              <Show when={playing()} fallback={<Play size={15} />}>
                <Pause size={15} />
              </Show>
            </button>
            <button
              class={['icon-button tile-secondary-action', { 'is-audible': props.audible }]}
              title={props.muted ? '取消静音' : '静音'}
              aria-label={(props.muted ? '取消静音 ' : '静音 ') + props.room.name}
              onClick={() => props.onMute()}
            >
              <Show when={props.muted} fallback={<Volume2 size={15} />}>
                <VolumeX size={15} />
              </Show>
            </button>
            <Show when={biliId() && props.room.bili?.live !== false}>
              <button
                class="icon-button tile-secondary-action"
                title="刷新本房直播流"
                aria-label={'刷新直播流 ' + props.room.name}
                disabled={recovering()}
                onClick={() => retry(true)}
              >
                <RotateCcw size={14} class={recovering() ? 'feedback-spin' : undefined} />
              </button>
            </Show>
            <Show when={biliId()}>
              {roomId => <HandoffButton class="icon-button tile-secondary-action" roomId={roomId()} roomName={props.room.name} />}
            </Show>
            <Show when={!props.inStudio && props.onBlindCapture}>
              <button
                class="icon-button tile-secondary-action tile-capture-btn"
                title="标记最近 30 秒，无缓冲时仅记录时间（C）"
                aria-label={'盲抓快切 ' + props.room.name}
                data-testid="tile-blind-capture-btn"
                onClick={() => props.onBlindCapture?.()}
              >
                <Scissors size={14} />
              </button>
            </Show>
            <Show when={!props.inStudio && props.onEnterStudio}>
              <button
                class="icon-button tile-secondary-action studio-enter-btn"
                title="进入单房工坊与时间轴检视"
                aria-label={'工坊检视 ' + props.room.name}
                data-testid="tile-enter-studio-btn"
                onClick={() => props.onEnterStudio?.()}
              >
                <Zap size={14} />
              </button>
            </Show>
            <button
              class="icon-button tile-secondary-action remove-button"
              title="移除"
              aria-label={'移除 ' + props.room.name}
              onClick={() => props.onRemove()}
            >
              <X size={15} />
            </button>
          </div>
          <Switch
            fallback={
              <button
                class="icon-button tile-primary-action"
                title="放大为主焦点"
                aria-label={'放大 ' + props.room.name}
                onClick={() => props.onZoom()}
              >
                <Maximize size={15} />
              </button>
            }
          >
            <Match when={props.expanded}>
              <button
                class="icon-button tile-primary-action is-pinned-action"
                title={props.pinCount && props.pinCount > 1 ? '移出主焦点（保留其余焦点）' : '还原画面'}
                aria-label={'还原 ' + props.room.name}
                onClick={() => (props.pinCount && props.onTogglePin ? props.onTogglePin() : props.onZoom())}
              >
                <Minimize size={15} />
              </button>
            </Match>
            <Match when={props.focusActive && props.onTogglePin}>
              <button
                class="icon-button tile-primary-action pin-add-button"
                title="加入同屏主焦点"
                aria-label={'加入主焦点 ' + props.room.name}
                onClick={() => props.onTogglePin?.()}
              >
                <Pin size={14} />
              </button>
            </Match>
          </Switch>
        </div>
      </div>
    </article>
  )
}
