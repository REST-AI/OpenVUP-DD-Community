import type { CaptionAudioTap, CaptionAudioTapOptions } from './caption-audio.ts'
import type { CaptionSceneTap, CaptionSceneTapOptions } from './caption-audio-scene.ts'
import {
  buildCaptionStreamUrl,
  CaptionStreamClient,
  fetchCaptionProviders,
  type AsrProvider,
  type AsrProviderCatalog,
  type CaptionEvent,
  type CaptionStreamClientOptions,
  type CaptionStreamStatus,
} from './caption-client.ts'
import {
  CaptionAudioSceneTracker,
  EMPTY_AUDIO_SCENE,
  type RoomAudioSceneState,
} from './caption-scene.ts'
import { CaptionSmartSelector, selectCaptionRooms } from './caption-selection.ts'
import {
  defaultCaptionSettings,
  type CaptionFillersMode,
  type CaptionSettings,
} from './caption-settings.ts'
import { applyCaptionEvent, pruneStaleCaptions, type CaptionSegment } from './caption-state.ts'
import {
  CaptionDelayQueue,
  computeProviderAudioLagMs,
  type RoomCaptionDiagnostics,
} from './caption-timing.ts'
import type { Mixer } from './mixer.ts'

export type CatalogStatus = 'idle' | 'loading' | 'ready' | 'unavailable'

export type RoomCaptionPhase =
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'paused'
  | 'locked'
  | 'fallback'
  | 'error'

export type RoomCaptionSnapshot = {
  roomId: string
  phase: RoomCaptionPhase
  segments: readonly CaptionSegment[]
  scene: RoomAudioSceneState
  diagnostics: RoomCaptionDiagnostics
  backpressure: boolean
  corsSuspected: boolean
  error?: string
  retryable?: boolean
}

export type CaptionManagerSnapshot = {
  enabled: boolean
  audioUnlockError: boolean
  catalogStatus: CatalogStatus
  catalogError: string
  catalog: AsrProviderCatalog | null
  selectedProvider: AsrProvider | null
  missingProviderId: string
  activeRoomIds: readonly string[]
  limitedCount: number
  smartRoomId?: string
  rooms: ReadonlyMap<string, RoomCaptionSnapshot>
}

export type CaptionSyncContext = {
  visibleRoomIds: readonly string[]
  focusedRoomId?: string
  pinnedRoomIds: readonly string[]
  settings: CaptionSettings
}

export type CaptionMixerPort = Pick<
  Mixer,
  'unlock' | 'setCaptureRooms' | 'captionSource' | 'getPreGainSpeechActivity'
>

export type CaptionStreamHandle = Pick<CaptionStreamClient, 'sendPcm' | 'retry' | 'close'>

export type CaptionManagerDeps = {
  fetchProviders?: (signal?: AbortSignal) => Promise<AsrProviderCatalog>
  attachTap?: (source: MediaElementAudioSourceNode, options: CaptionAudioTapOptions) => CaptionAudioTap
  attachSceneTap?: (source: MediaElementAudioSourceNode, options: CaptionSceneTapOptions) => CaptionSceneTap
  buildStreamUrl?: (providerId: string, fillers: CaptionFillersMode) => string
  createStreamClient?: (options: CaptionStreamClientOptions) => CaptionStreamHandle
  now?: () => number
  tickIntervalMs?: number
  maxSceneRooms?: number
}

type InternalRoomSession = {
  roomId: string
  providerId: string
  fillers: CaptionSettings['fillers']
  phase: RoomCaptionPhase
  segments: CaptionSegment[]
  sceneTracker: CaptionAudioSceneTracker
  scene: RoomAudioSceneState
  sceneSourceNode: MediaElementAudioSourceNode | null
  sceneTap: CaptionSceneTap | null
  sceneUnavailable: boolean
  delayQueue: CaptionDelayQueue
  delayTimer: ReturnType<typeof setTimeout> | null
  sentAudioMs: number
  lastArrivalToDisplayMs?: number
  lastProviderAudioLagMs?: number
  backpressure: boolean
  corsSuspected: boolean
  error?: string
  retryable?: boolean
  lastCaptionAt: number
  sourceNode: MediaElementAudioSourceNode | null
  tap: CaptionAudioTap | null
  client: CaptionStreamHandle | null
}

const TICK_INTERVAL_MS = 250
const CAPTION_ACTIVE_WINDOW_MS = 2500
const DEFAULT_MAX_SCENE_ROOMS = 3
const PCM_BYTES_PER_MS = 32 // 16 kHz * 2 bytes/sample / 1000 ms

function attachDefaultCaptionTap(
  source: MediaElementAudioSourceNode,
  options: CaptionAudioTapOptions,
): CaptionAudioTap {
  let disposed = false
  let speechBandFilter = options.speechBandFilter
  let inner: CaptionAudioTap | null = null
  void import('./caption-audio.ts').then(({ attachCaptionAudioTap }) => {
    if (disposed) return
    inner = attachCaptionAudioTap(source, { ...options, speechBandFilter })
  }).catch(() => {
    if (!disposed) options.onError('无法加载字幕音频采集模块。')
  })
  return {
    setSpeechBandFilter(enabled: boolean) {
      speechBandFilter = enabled
      inner?.setSpeechBandFilter(enabled)
    },
    dispose() {
      disposed = true
      inner?.dispose()
      inner = null
    },
  }
}

function attachDefaultSceneTap(
  source: MediaElementAudioSourceNode,
  options: CaptionSceneTapOptions,
): CaptionSceneTap {
  let disposed = false
  let inner: CaptionSceneTap | null = null
  void import('./caption-audio-scene.ts').then(({ attachCaptionSceneTap }) => {
    if (disposed) return
    inner = attachCaptionSceneTap(source, options)
  }).catch(() => {
    if (!disposed) options.onUnavailable?.()
  })
  return {
    dispose() {
      disposed = true
      inner?.dispose()
      inner = null
    },
  }
}

export class CaptionManager {
  private readonly mixer: CaptionMixerPort
  private readonly fetchProviders: (signal?: AbortSignal) => Promise<AsrProviderCatalog>
  private readonly attachTap: (source: MediaElementAudioSourceNode, options: CaptionAudioTapOptions) => CaptionAudioTap
  private readonly attachSceneTap: (source: MediaElementAudioSourceNode, options: CaptionSceneTapOptions) => CaptionSceneTap
  private readonly buildStreamUrl: (providerId: string, fillers: CaptionFillersMode) => string
  private readonly createStreamClient: (options: CaptionStreamClientOptions) => CaptionStreamHandle
  private readonly now: () => number
  private readonly tickIntervalMs: number
  private readonly maxSceneRooms: number
  private readonly listeners = new Set<(snapshot: CaptionManagerSnapshot) => void>()
  private readonly sessions = new Map<string, InternalRoomSession>()
  private readonly smartSelector = new CaptionSmartSelector()

  private enabled = false
  private generation = 0
  private audioUnlockError = false
  private catalogStatus: CatalogStatus = 'idle'
  private catalogError = ''
  private catalog: AsrProviderCatalog | null = null
  private catalogAbort: AbortController | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  private context: CaptionSyncContext = {
    visibleRoomIds: [],
    focusedRoomId: undefined,
    pinnedRoomIds: [],
    settings: { ...defaultCaptionSettings },
  }

  private lastActiveIds: string[] = []
  private lastLimitedCount = 0
  private lastSmartRoomId?: string
  private snapshot: CaptionManagerSnapshot

  constructor(mixer: CaptionMixerPort, deps: CaptionManagerDeps = {}) {
    this.mixer = mixer
    this.fetchProviders = deps.fetchProviders ?? (signal => fetchCaptionProviders(signal))
    this.attachTap = deps.attachTap ?? attachDefaultCaptionTap
    this.attachSceneTap = deps.attachSceneTap ?? attachDefaultSceneTap
    this.buildStreamUrl = deps.buildStreamUrl ?? ((providerId, fillers) => buildCaptionStreamUrl(providerId, fillers))
    this.createStreamClient = deps.createStreamClient ?? (options => new CaptionStreamClient(options))
    this.now = deps.now ?? (() => Date.now())
    this.tickIntervalMs = deps.tickIntervalMs ?? TICK_INTERVAL_MS
    this.maxSceneRooms = Math.max(1, deps.maxSceneRooms ?? DEFAULT_MAX_SCENE_ROOMS)
    this.snapshot = this.buildSnapshot()
  }

  getSnapshot(): CaptionManagerSnapshot {
    return this.snapshot
  }

  subscribe(listener: (snapshot: CaptionManagerSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async enable(): Promise<void> {
    if (this.disposed) return
    const token = ++this.generation
    this.audioUnlockError = false
    try {
      await this.mixer.unlock()
    } catch {
      if (this.disposed || this.generation !== token) return
      this.audioUnlockError = true
      this.publish()
      return
    }
    if (this.disposed || this.generation !== token) return
    this.enabled = true
    this.ensureTickTimer()
    if (this.catalogStatus === 'idle' || this.catalogStatus === 'unavailable') {
      void this.loadCatalog()
    }
    this.reconcile(this.now())
  }

  disable(): void {
    // Always invalidate any in-flight async enable()/retryRoom() unlock first.
    this.generation++
    if (this.catalogAbort) {
      this.catalogAbort.abort()
      this.catalogAbort = null
      if (this.catalogStatus === 'loading') {
        this.catalogStatus = 'idle'
      }
    }
    const hadState = this.enabled || this.sessions.size > 0 || this.audioUnlockError || this.lastActiveIds.length > 0
    this.enabled = false
    this.audioUnlockError = false
    this.stopTickTimer()
    this.smartSelector.reset()
    this.lastSmartRoomId = undefined
    this.lastActiveIds = []
    this.lastLimitedCount = 0
    for (const session of this.sessions.values()) {
      this.disposeSessionResources(session)
    }
    this.sessions.clear()
    this.mixer.setCaptureRooms(new Set(), { suspend: true })
    if (hadState) this.publish()
  }

  async reloadCatalog(): Promise<void> {
    if (this.disposed) return
    await this.loadCatalog()
  }

  sync(next: CaptionSyncContext): void {
    if (this.disposed) return
    const prevFilter = this.context.settings.speechBandFilter
    const prevOffset = this.context.settings.displayOffsetMs
    this.context = next
    const now = this.now()
    if (this.enabled && prevFilter !== next.settings.speechBandFilter) {
      for (const session of this.sessions.values()) {
        session.tap?.setSpeechBandFilter(next.settings.speechBandFilter)
      }
    }
    if (this.enabled && prevOffset !== next.settings.displayOffsetMs) {
      for (const session of this.sessions.values()) {
        this.applyOffsetUpdate(session, next.settings.displayOffsetMs, now)
      }
    }
    if (this.enabled) {
      this.reconcile(now)
    } else {
      this.publish()
    }
  }

  async retryRoom(roomId: string): Promise<void> {
    if (this.disposed || !this.enabled) return
    const token = this.generation
    if (this.catalogStatus === 'unavailable' || this.catalogStatus === 'idle') {
      await this.loadCatalog()
      return
    }
    const source = this.mixer.captionSource(roomId)
    if (source.status === 'locked') {
      try {
        await this.mixer.unlock()
        if (this.disposed || !this.enabled || this.generation !== token) return
        this.audioUnlockError = false
      } catch {
        if (this.disposed || !this.enabled || this.generation !== token) return
        this.audioUnlockError = true
        this.publish()
        return
      }
    }
    const session = this.sessions.get(roomId)
    if (!session) {
      this.reconcile(this.now())
      return
    }
    session.error = undefined
    session.retryable = undefined
    session.backpressure = false
    session.sceneUnavailable = false
    this.resetTranscriptAndTiming(session)
    this.resetRoomScene(session)
    session.phase = 'connecting'
    if (session.client) {
      session.client.retry()
    }
    this.reconcile(this.now())
    this.publish()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disable()
    this.listeners.clear()
  }

  private async loadCatalog(): Promise<void> {
    this.catalogAbort?.abort()
    const controller = new AbortController()
    this.catalogAbort = controller
    this.catalogStatus = 'loading'
    this.catalogError = ''
    this.publish()
    try {
      const catalog = await this.fetchProviders(controller.signal)
      if (controller.signal.aborted || this.disposed) return
      this.catalog = catalog
      if (catalog.providers.length === 0) {
        this.catalogStatus = 'unavailable'
        this.catalogError = '当前未配置可用的字幕识别服务。'
      } else {
        this.catalogStatus = 'ready'
        this.catalogError = ''
      }
    } catch (error) {
      if (controller.signal.aborted || this.disposed) return
      this.catalogStatus = 'unavailable'
      this.catalogError = error instanceof Error ? error.message : '无法获取字幕识别服务列表。'
    } finally {
      if (this.catalogAbort === controller) this.catalogAbort = null
      if (!this.disposed) {
        if (this.enabled) this.reconcile(this.now())
        else this.publish()
      }
    }
  }

  private resolveProvider(): { provider: AsrProvider | null; missingProviderId: string } {
    const catalog = this.catalog
    if (!catalog || catalog.providers.length === 0) {
      return { provider: null, missingProviderId: '' }
    }
    const requested = this.context.settings.providerId.trim()
    if (!requested) {
      const fallback = catalog.providers.find(p => p.id === catalog.defaultProvider) ?? catalog.providers[0] ?? null
      return { provider: fallback, missingProviderId: '' }
    }
    const found = catalog.providers.find(p => p.id === requested)
    if (found) {
      return { provider: found, missingProviderId: '' }
    }
    // Never silently switch to a different external provider when the user's chosen provider is missing.
    return { provider: null, missingProviderId: requested }
  }

  private ensureTickTimer(): void {
    if (this.tickTimer !== null) return
    this.tickTimer = setInterval(() => {
      if (!this.enabled || this.disposed) return
      this.reconcile(this.now())
    }, this.tickIntervalMs)
  }

  private stopTickTimer(): void {
    if (this.tickTimer === null) return
    clearInterval(this.tickTimer)
    this.tickTimer = null
  }

  private pickSceneEligibleRooms(activeIds: readonly string[], focusedRoomId?: string): Set<string> {
    if (!this.context.settings.showMusicLayer) return new Set()
    const eligible = new Set<string>()
    if (focusedRoomId && activeIds.includes(focusedRoomId)) {
      eligible.add(focusedRoomId)
    }
    for (const id of activeIds) {
      if (eligible.size >= this.maxSceneRooms) break
      eligible.add(id)
    }
    return eligible
  }

  private reconcile(now: number): void {
    if (!this.enabled || this.disposed) return

    const { visibleRoomIds, focusedRoomId, pinnedRoomIds, settings } = this.context
    const { provider } = this.resolveProvider()

    // In smart mode, monitor all visible rooms pre-gain so we detect speaking even under mute.
    if (settings.selectionMode === 'smart') {
      this.mixer.setCaptureRooms(new Set(visibleRoomIds))
      const activity = this.mixer.getPreGainSpeechActivity()
      const signals = visibleRoomIds.map(roomId => {
        const sig = activity.get(roomId)
        const session = this.sessions.get(roomId)
        const captionActive = Boolean(session && now - session.lastCaptionAt < CAPTION_ACTIVE_WINDOW_MS)
        return {
          roomId,
          playing: sig?.playing ?? false,
          voiceActive: sig?.voiceActive ?? false,
          audioLevel: sig?.audioLevel ?? 0,
          captionActive,
          isFocused: roomId === focusedRoomId,
        }
      })
      const decision = this.smartSelector.evaluate(signals, focusedRoomId, now)
      this.lastSmartRoomId = decision.activeId
    } else {
      this.smartSelector.reset()
      this.lastSmartRoomId = undefined
    }

    const maxStreams = this.catalog?.maxStreams ?? 1
    const selection = selectCaptionRooms({
      mode: settings.selectionMode,
      visibleRoomIds,
      focusedRoomId,
      pinnedRoomIds,
      smartRoomId: this.lastSmartRoomId,
      maxStreams,
    })

    this.lastActiveIds = selection.activeIds
    this.lastLimitedCount = selection.limitedCount

    if (settings.selectionMode !== 'smart') {
      this.mixer.setCaptureRooms(new Set(selection.activeIds))
    }

    const activeSet = new Set(selection.activeIds)
    const sceneEligible = this.pickSceneEligibleRooms(selection.activeIds, focusedRoomId)

    // Remove and cleanly stop any room no longer active (prevents stale cross-room captions/scene).
    for (const [roomId, session] of this.sessions) {
      if (!activeSet.has(roomId) || !provider) {
        this.disposeSessionResources(session)
        this.sessions.delete(roomId)
      }
    }

    if (!provider || this.catalogStatus !== 'ready') {
      this.publish()
      return
    }

    for (const roomId of selection.activeIds) {
      let session = this.sessions.get(roomId)
      if (!session) {
        session = {
          roomId,
          providerId: provider.id,
          fillers: settings.fillers,
          phase: 'connecting',
          segments: [],
          sceneTracker: new CaptionAudioSceneTracker(),
          scene: EMPTY_AUDIO_SCENE,
          sceneSourceNode: null,
          sceneTap: null,
          sceneUnavailable: false,
          delayQueue: new CaptionDelayQueue(),
          delayTimer: null,
          sentAudioMs: 0,
          backpressure: false,
          corsSuspected: false,
          lastCaptionAt: 0,
          sourceNode: null,
          tap: null,
          client: null,
        }
        this.sessions.set(roomId, session)
      }

      // Drain any overdue delayed captions before pruning.
      if (session.delayQueue.size > 0) {
        this.flushDueDelayedCaptions(session, now)
      }

      // Prune stale captions during silence.
      const pruned = pruneStaleCaptions(session.segments, now)
      if (pruned !== session.segments) {
        session.segments = pruned
      }

      // If provider or filler mode changed, restart only the WS session cleanly.
      if (session.providerId !== provider.id || session.fillers !== settings.fillers) {
        session.providerId = provider.id
        session.fillers = settings.fillers
        session.client?.close()
        session.client = null
        session.phase = 'connecting'
        session.error = undefined
        session.retryable = undefined
        session.backpressure = false
        this.resetTranscriptAndTiming(session)
      }

      const sourceState = this.mixer.captionSource(roomId)
      if (sourceState.status !== 'ready') {
        this.detachAudioAndClient(session)
        this.detachSceneTap(session)
        this.resetRoomScene(session)
        this.clearDelayQueue(session)
        session.corsSuspected = false
        session.backpressure = false
        session.sentAudioMs = 0
        session.lastArrivalToDisplayMs = undefined
        session.lastProviderAudioLagMs = undefined
        if (sourceState.status === 'paused' || sourceState.status === 'inactive') {
          session.phase = 'paused'
          session.error = undefined
          session.segments = []
          session.lastCaptionAt = 0
        } else if (sourceState.status === 'locked') {
          session.phase = 'locked'
          session.error = '浏览器音频采集未解锁，请点击重试。'
          session.retryable = true
        } else if (sourceState.status === 'fallback') {
          session.phase = 'fallback'
          session.error = '当前播放回退模式无法采集音轨。'
          session.retryable = false
        }
        continue
      }

      session.corsSuspected = sourceState.corsSuspected

      // Keep terminal/tap errors visible without recreating a failing AudioWorklet or socket every tick.
      if (session.phase === 'error') {
        this.detachSceneTap(session)
        this.resetRoomScene(session)
        continue
      }

      // Attach or detach pre-gain YAMNet audio scene tap according to settings and room cap.
      if (!sceneEligible.has(roomId)) {
        this.detachSceneTap(session)
        this.resetRoomScene(session)
      } else if (!session.sceneUnavailable && (session.sceneSourceNode !== sourceState.source || !session.sceneTap)) {
        this.detachSceneTap(session)
        session.sceneSourceNode = sourceState.source
        const targetSession = session
        const sceneTap = this.attachSceneTap(sourceState.source, {
          onScores: scores => {
            if (this.sessions.get(roomId) !== targetSession) return
            const prev = targetSession.scene
            const nextScene = targetSession.sceneTracker.observe(scores, this.now())
            targetSession.scene = nextScene
            if (
              prev.kind !== nextScene.kind
              || prev.musicOnlyConfirmed !== nextScene.musicOnlyConfirmed
              || prev.speechCoPresent !== nextScene.speechCoPresent
            ) {
              this.publish()
            }
          },
          onStale: () => {
            if (this.sessions.get(roomId) !== targetSession) return
            if (targetSession.scene.kind !== 'none' || targetSession.scene.musicOnlyConfirmed) {
              this.resetRoomScene(targetSession)
              this.publish()
            }
          },
          onUnavailable: () => {
            if (this.sessions.get(roomId) !== targetSession) return
            targetSession.sceneUnavailable = true
            this.detachSceneTap(targetSession)
            this.resetRoomScene(targetSession)
            this.publish()
          },
        })
        if (this.sessions.get(roomId) === targetSession && !targetSession.sceneUnavailable) {
          targetSession.sceneTap = sceneTap
        } else {
          sceneTap.dispose()
        }
      }

      // Attach or re-attach audio tap if the MediaElementAudioSourceNode changed.
      let tapFailed = false
      if (session.sourceNode !== sourceState.source || !session.tap) {
        session.tap?.dispose()
        session.tap = null
        session.sourceNode = sourceState.source
        const targetSession = session
        const tap = this.attachTap(sourceState.source, {
          speechBandFilter: settings.speechBandFilter,
          onFrame: frame => {
            if (this.sessions.get(roomId) !== targetSession) return
            if (targetSession.client?.sendPcm(frame.buffer)) {
              targetSession.sentAudioMs += Math.round(frame.buffer.byteLength / PCM_BYTES_PER_MS)
            }
          },
          onError: message => {
            tapFailed = true
            if (this.sessions.get(roomId) !== targetSession) return
            targetSession.tap?.dispose()
            targetSession.tap = null
            targetSession.client?.close()
            targetSession.client = null
            this.detachSceneTap(targetSession)
            this.resetRoomScene(targetSession)
            this.resetTranscriptAndTiming(targetSession)
            targetSession.backpressure = false
            targetSession.phase = 'error'
            targetSession.error = message
            targetSession.retryable = true
            this.publish()
          },
        })
        if (!tapFailed && this.sessions.get(roomId) === targetSession) {
          targetSession.tap = tap
        } else {
          tap.dispose()
        }
      }

      if (tapFailed) continue

      // Start WebSocket client if not already running.
      if (!session.client) {
        const targetSession = session
        const url = this.buildStreamUrl(provider.id, settings.fillers)
        session.client = this.createStreamClient({
          url,
          onStatus: (status: CaptionStreamStatus) => {
            if (this.sessions.get(roomId) !== targetSession) return
            if (status === 'connecting') {
              targetSession.phase = 'connecting'
              this.resetTranscriptAndTiming(targetSession)
            } else if (status === 'ready') {
              targetSession.phase = 'ready'
              targetSession.sentAudioMs = 0
              targetSession.error = undefined
              targetSession.retryable = undefined
            } else if (status === 'reconnecting') {
              targetSession.phase = 'reconnecting'
              this.resetTranscriptAndTiming(targetSession)
            } else if (status === 'error') {
              targetSession.tap?.dispose()
              targetSession.tap = null
              this.detachSceneTap(targetSession)
              this.resetRoomScene(targetSession)
              this.clearDelayQueue(targetSession)
              targetSession.backpressure = false
              targetSession.phase = 'error'
            }
            this.publish()
          },
          onCaption: event => {
            if (this.sessions.get(roomId) !== targetSession) return
            this.handleIncomingCaption(targetSession, event)
          },
          onError: error => {
            if (this.sessions.get(roomId) !== targetSession) return
            targetSession.error = error.message
            targetSession.retryable = error.retryable
            this.publish()
          },
          onBackpressure: active => {
            if (this.sessions.get(roomId) !== targetSession) return
            targetSession.backpressure = active
            this.publish()
          },
        })
      }
    }

    this.publish()
  }

  private handleIncomingCaption(session: InternalRoomSession, event: CaptionEvent): void {
    const arrivedAt = this.now()
    const providerAudioLagMs = computeProviderAudioLagMs(session.sentAudioMs, event.endMs)
    const offsetMs = this.context.settings.displayOffsetMs

    // Default path (offsetMs === 0 and empty queue): zero delay buffer, zero timers.
    if (offsetMs <= 0 && session.delayQueue.size === 0) {
      this.commitCaptionEvent(session, event, arrivedAt, arrivedAt, providerAudioLagMs)
      this.publish()
      return
    }

    session.delayQueue.enqueue({
      event,
      arrivedAt,
      offsetMs,
      providerAudioLagMs,
    })
    this.scheduleDelayTimer(session, arrivedAt)
    this.publish()
  }

  private commitCaptionEvent(
    session: InternalRoomSession,
    event: CaptionEvent,
    arrivedAt: number,
    displayAt: number,
    providerAudioLagMs?: number,
  ): void {
    session.segments = applyCaptionEvent(session.segments, event, displayAt)
    session.lastCaptionAt = displayAt
    session.lastArrivalToDisplayMs = Math.max(0, Math.round(displayAt - arrivedAt))
    if (providerAudioLagMs !== undefined) {
      session.lastProviderAudioLagMs = providerAudioLagMs
    }
  }

  private flushDueDelayedCaptions(session: InternalRoomSession, now: number): boolean {
    const ready = session.delayQueue.drainReady(now)
    if (ready.length === 0) {
      this.scheduleDelayTimer(session, now)
      return false
    }
    for (const item of ready) {
      this.commitCaptionEvent(
        session,
        item.event,
        item.arrivedAt,
        now,
        item.providerAudioLagMs,
      )
    }
    this.scheduleDelayTimer(session, now)
    return true
  }

  private applyOffsetUpdate(session: InternalRoomSession, nextOffsetMs: number, now: number): void {
    if (session.delayQueue.size === 0) return
    const released = session.delayQueue.updateOffset(nextOffsetMs, now)
    for (const item of released) {
      this.commitCaptionEvent(
        session,
        item.event,
        item.arrivedAt,
        now,
        item.providerAudioLagMs,
      )
    }
    this.scheduleDelayTimer(session, now)
  }

  private scheduleDelayTimer(session: InternalRoomSession, now: number): void {
    if (session.delayTimer !== null) {
      clearTimeout(session.delayTimer)
      session.delayTimer = null
    }
    const nextRelease = session.delayQueue.nextReleaseAt()
    if (nextRelease === null) return
    const waitMs = Math.max(0, nextRelease - now)
    const roomId = session.roomId
    session.delayTimer = setTimeout(() => {
      session.delayTimer = null
      if (this.disposed || !this.enabled || this.sessions.get(roomId) !== session) return
      if (this.flushDueDelayedCaptions(session, this.now())) {
        this.publish()
      }
    }, waitMs)
  }

  private clearDelayQueue(session: InternalRoomSession): void {
    if (session.delayTimer !== null) {
      clearTimeout(session.delayTimer)
      session.delayTimer = null
    }
    session.delayQueue.clear()
  }

  private resetTranscriptAndTiming(session: InternalRoomSession): void {
    this.clearDelayQueue(session)
    session.segments = []
    session.lastCaptionAt = 0
    session.sentAudioMs = 0
    session.lastArrivalToDisplayMs = undefined
    session.lastProviderAudioLagMs = undefined
  }

  private resetRoomScene(session: InternalRoomSession): void {
    session.scene = session.sceneTracker.reset()
  }

  private detachSceneTap(session: InternalRoomSession): void {
    session.sceneTap?.dispose()
    session.sceneTap = null
    session.sceneSourceNode = null
  }

  private detachAudioAndClient(session: InternalRoomSession): void {
    session.tap?.dispose()
    session.tap = null
    session.sourceNode = null
    session.client?.close()
    session.client = null
  }

  private disposeSessionResources(session: InternalRoomSession): void {
    this.detachAudioAndClient(session)
    this.detachSceneTap(session)
    this.resetRoomScene(session)
    this.resetTranscriptAndTiming(session)
  }

  private buildSnapshot(): CaptionManagerSnapshot {
    const { provider, missingProviderId } = this.resolveProvider()
    const rooms = new Map<string, RoomCaptionSnapshot>()
    const displayOffsetMs = this.context.settings.displayOffsetMs
    for (const [roomId, session] of this.sessions) {
      const prev = this.snapshot?.rooms.get(roomId)
      const queuedCount = session.delayQueue.size
      const sameDiag =
        prev
        && prev.diagnostics.providerId === session.providerId
        && prev.diagnostics.arrivalToDisplayMs === session.lastArrivalToDisplayMs
        && prev.diagnostics.providerAudioLagMs === session.lastProviderAudioLagMs
        && prev.diagnostics.queuedCount === queuedCount
        && prev.diagnostics.displayOffsetMs === displayOffsetMs
      if (
        prev
        && prev.phase === session.phase
        && prev.segments === session.segments
        && prev.scene === session.scene
        && sameDiag
        && prev.backpressure === session.backpressure
        && prev.corsSuspected === session.corsSuspected
        && prev.error === session.error
        && prev.retryable === session.retryable
      ) {
        rooms.set(roomId, prev)
      } else {
        rooms.set(roomId, {
          roomId,
          phase: session.phase,
          segments: session.segments,
          scene: session.scene,
          diagnostics: {
            providerId: session.providerId,
            sentAudioMs: session.sentAudioMs,
            arrivalToDisplayMs: session.lastArrivalToDisplayMs,
            providerAudioLagMs: session.lastProviderAudioLagMs,
            queuedCount,
            displayOffsetMs,
          },
          backpressure: session.backpressure,
          corsSuspected: session.corsSuspected,
          error: session.error,
          retryable: session.retryable,
        })
      }
    }
    return {
      enabled: this.enabled,
      audioUnlockError: this.audioUnlockError,
      catalogStatus: this.catalogStatus,
      catalogError: this.catalogError,
      catalog: this.catalog,
      selectedProvider: provider,
      missingProviderId,
      activeRoomIds: [...this.lastActiveIds],
      limitedCount: this.lastLimitedCount,
      smartRoomId: this.lastSmartRoomId,
      rooms,
    }
  }

  private publish(): void {
    const next = this.buildSnapshot()
    const prev = this.snapshot
    if (
      prev
      && prev.enabled === next.enabled
      && prev.audioUnlockError === next.audioUnlockError
      && prev.catalogStatus === next.catalogStatus
      && prev.catalogError === next.catalogError
      && prev.catalog === next.catalog
      && prev.selectedProvider === next.selectedProvider
      && prev.missingProviderId === next.missingProviderId
      && prev.limitedCount === next.limitedCount
      && prev.smartRoomId === next.smartRoomId
      && prev.activeRoomIds.length === next.activeRoomIds.length
      && prev.activeRoomIds.every((id, index) => id === next.activeRoomIds[index])
      && prev.rooms.size === next.rooms.size
      && [...next.rooms.entries()].every(([id, snap]) => prev.rooms.get(id) === snap)
    ) {
      return
    }
    this.snapshot = next
    for (const listener of this.listeners) {
      listener(this.snapshot)
    }
  }
}
