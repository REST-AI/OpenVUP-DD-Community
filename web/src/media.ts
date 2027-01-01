import { biliResume, biliWindow } from './bili-live.ts'
import { playbackTap } from './dvr-playback.ts'
import Hls, { ErrorDetails, ErrorTypes } from 'hls.js'
import { attachDesktopVideoSurface, type DesktopVideoSurface } from './desktop-video-surface.ts'
import type { PlaybackCounters, Transfer } from './quality-director.ts'
import type { Level, FragmentLoaderConstructor, FragmentLoaderContext, LoaderCallbacks, LoaderConfiguration } from 'hls.js'

export interface MediaLevel {
  index: number
  width: number
  height: number
  bitrate: number
}

export interface MediaSnapshot {
  state: 'loading' | 'playing' | 'buffering' | 'paused' | 'error'
  levels: MediaLevel[]
  activeLevel: number | null
  error?: string
  failure?: 'network' | 'media' | 'unsupported'
  native: boolean
  stalls?: number
}

const hlsTypes = ['application/vnd.apple.mpegurl', 'application/x-mpegURL']

function mediaLevels(levels: Level[]): MediaLevel[] {
  return levels.map(({ width, height, bitrate }, index) => ({ index, width, height, bitrate }))
}

export class RoomMedia {
  private readonly video: HTMLVideoElement
  private readonly onUpdate: (snapshot: MediaSnapshot) => void
  private readonly preferLiveEdge: boolean
  private tap?: ReturnType<typeof playbackTap>
  private hls: Hls | null = null
  private surface: DesktopVideoSurface | null = null
  private snapshot: MediaSnapshot = { state: 'loading', levels: [], activeLevel: null, native: false }
  private transfers: Transfer[] = []
  private pendingSwitch?: { index: number; since: number; release: () => void }
  private started = false
  private hasPlayed = false
  private wantsPlay = false
  private playAttempt = 0
  private disposed = false

  constructor(video: HTMLVideoElement, url: string, onUpdate: (snapshot: MediaSnapshot) => void, preferLiveEdge = false, biliRoom?: string) {
    this.video = video
    this.onUpdate = onUpdate
    this.preferLiveEdge = preferLiveEdge

    for (const [name, handler] of this.videoEvents) {
      video.addEventListener(name, handler)
    }

    if (Hls.isSupported()) {
      if (biliRoom) this.tap = playbackTap(biliRoom)
      this.attachHls(url)
    } else if (hlsTypes.some((mime) => Boolean(video.canPlayType(mime)))) {
      this.snapshot = { ...this.snapshot, native: true }
      video.src = url
    } else {
      this.snapshot = { ...this.snapshot, state: 'error', error: '当前浏览器无法播放 HLS。', failure: 'unsupported' }
    }

    if (this.snapshot.state !== 'error') {
      this.surface = attachDesktopVideoSurface(video)
    }

    const initial = this.snapshot
    queueMicrotask(() => {
      if (!this.disposed && this.snapshot === initial) this.onUpdate(initial)
    })
  }

  qualityCounters(): PlaybackCounters {
    const q = this.video.getVideoPlaybackQuality?.()
    return { width: this.video.videoWidth, height: this.video.videoHeight, frames: q?.totalVideoFrames ?? null, dropped: q?.droppedVideoFrames ?? null, stalls: this.snapshot.stalls ?? 0,
      playing: this.wantsPlay && this.hasPlayed && this.snapshot.state !== 'error' && this.snapshot.state !== 'paused',
      transfers: this.transfers.splice(0) }
  }

  setQuality(index: number, release?: () => void): void {
    const hls = this.hls
    if (!hls || this.snapshot.state === 'error' || !this.snapshot.levels.some((level) => level.index === index)) return

    if (!this.started) {
      this.started = true
      hls.startLevel = index
      hls.loadLevel = index
      const details = this.tap && hls.levels[index]?.details
      const live = details && biliWindow(details)
      if (live) {
        hls.config.backBufferLength = Math.max(hls.config.backBufferLength, live.history)
        // Do not jump into a chain of dependent frames before it is buffered.
        hls.config.liveSyncMode = 'buffered'
        if (this.preferLiveEdge && live.start !== undefined) {
          // Allow the initial GOP to reach the sync point without raising
          // the target latency or the steady-state live distance.
          hls.config.maxBufferLength = hls.config.maxMaxBufferLength = live.ahead
        }
      }
      hls.startLoad(live?.start)
      if (this.wantsPlay) void this.play()
    } else if (hls.manualLevel !== index) {
      // The queue limits new downloads. Keep playing existing buffers and
      // leave the displayed quality tied to LEVEL_SWITCHED.
      this.pendingSwitch = release ? { index, since: performance.now(), release } : undefined
      hls.loadLevel = index
    }
  }

  async play(): Promise<void> {
    if (this.disposed || this.snapshot.state === 'error') return
    this.wantsPlay = true
    if (this.hls && !this.started) return

    const attempt = ++this.playAttempt
    try {
      await this.video.play()
    } catch (error) {
      if (this.disposed || attempt !== this.playAttempt) return
      const name = error instanceof Error ? error.name : undefined
      if (name === 'NotAllowedError') {
        this.wantsPlay = false
        this.setState('paused')
      } else if (name !== 'AbortError') {
        this.fail('无法开始视频播放。')
      }
    }
  }

  pause(): void {
    this.wantsPlay = false
    this.playAttempt++
    this.video.pause()
    this.setState('paused')
  }

  get wantsPlayback(): boolean {
    return this.wantsPlay
  }

  get hasStartedPlayback(): boolean {
    return this.hasPlayed
  }

  resumeLive(stalled = false): void {
    if (!this.wantsPlay || this.disposed || this.snapshot.state === 'error') return
    // A finite playlist can also expose a sync position near its last
    // segment. Seeking there would turn a stall into end-of-playback.
    const details = this.hls?.latestLevelDetails
    let position = details?.live ? this.hls?.liveSyncPosition : null
    if (this.tap && details && typeof position === 'number') {
      position = biliResume(details, this.video.buffered, position)
    }
    if (this.snapshot.native && this.video.seekable?.length) {
      const range = this.video.seekable.length - 1
      position = Math.max(this.video.seekable.start(range), this.video.seekable.end(range) - 3)
    }
    const maxDrift = stalled ? 1 : this.preferLiveEdge ? 3 : 12
    // startLoad stops the current loader first. A seek outside the buffer
    // can also abandon the fragment that is about to unblock playback.
    const pending = this.hls?.inFlightFragments
    const buffering = this.video.readyState < 3 &&
      (pending?.main.state === 'FRAG_LOADING' || pending?.audio?.state === 'FRAG_LOADING')
    if (!buffering && typeof position === 'number' && this.video.readyState > 0 && position - this.video.currentTime > maxDrift) {
      try { this.video.currentTime = position } catch { /* The live range may have moved. */ }
    }
    if (stalled && this.hls && this.started && !this.hls.loadingEnabled && this.video.readyState < 3) {
      this.hls.startLoad(this.video.currentTime, true)
    }
    if (this.video.paused) void this.play()
    this.surface?.sync()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pendingSwitch = undefined
    this.surface?.dispose()
    this.surface = null
    for (const [name, handler] of this.videoEvents) {
      this.video.removeEventListener(name, handler)
    }
    this.video.pause()
    this.tap?.close()
    this.hls?.destroy()
    this.hls = null
    if (this.snapshot.native) {
      this.video.removeAttribute('src')
      this.video.load()
    }
  }

  private readonly videoEvents: ReadonlyArray<readonly [string, EventListener]> = [
    ['playing', () => {
      this.hasPlayed = true
      this.setState('playing')
    }],
    ['waiting', () => {
      if (!this.video.paused && this.snapshot.state !== 'error') {
        const nextState = this.hasPlayed ? 'buffering' : 'loading'
        this.update({ state: nextState, stalls: this.hasPlayed ? (this.snapshot.stalls ?? 0) + 1 : this.snapshot.stalls })
      }
    }],
    ['pause', () => this.setState('paused')],
    ['ended', () => this.setState('paused')],
    ['error', () => {
      if (this.video.error && this.video.error.code !== 1) {
        this.fail('浏览器无法继续播放这路视频。', this.video.error.code === 2 ? 'network' : 'media')
      }
    }],
  ]

  private attachHls(url: string): void {
    const tap = this.tap
    // HLS may transfer payload ownership to a worker before FRAG_LOADED.
    // Observe the loader response synchronously without changing its callbacks.
    const BaseLoader = Hls.DefaultConfig.loader as FragmentLoaderConstructor
    class PlaybackLoader extends BaseLoader {
      override load(context: FragmentLoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<FragmentLoaderContext>) {
        super.load(context, config, {
          ...callbacks,
          onSuccess(response, stats, ctx, details) {
            try {
              if (!hls.audioTracks.some(track => track.url) && response.data instanceof ArrayBuffer) {
                tap?.push({ part: ctx.part, frag: ctx.frag, payload: response.data, networkDetails: details })
              }
            } catch { /* The player always receives the original response. */ }
            callbacks.onSuccess(response, stats, ctx, details)
          },
        })
      }
    }
    const hls = new Hls({
      // For queued Bili live starts the interstitial controller can reattach
      // the primary timeline after the first keyframe. This restarts the
      // transmuxer and inserts a second init before dependent video frames.
      ...(tap ? { fLoader: PlaybackLoader, interstitialsController: undefined } : {}),
      autoStartLoad: false,
      testBandwidth: false,
      maxBufferLength: 4,
      maxMaxBufferLength: 4,
      backBufferLength: 6,
      preserveManualLevelOnError: true,
      ...(this.preferLiveEdge ? {
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 5,
      } : {}),
    })
    this.hls = hls

    if (tap) hls.on(Hls.Events.LEVEL_LOADED, (_event, { details }) => {
      const live = biliWindow(details)
      if (live) hls.config.backBufferLength = Math.max(hls.config.backBufferLength, live.history)
    })
    hls.on(Hls.Events.FRAG_LOADED, (_event, { part, frag, payload }) => {
      const stats = (part ?? frag).stats
      if (!stats.aborted && stats.loading.end > stats.loading.start && payload.byteLength) {
        this.transfers.push({ start: stats.loading.start, end: stats.loading.end, bytes: payload.byteLength })
        if (this.transfers.length > 64) this.transfers.shift()
      }
    })
    hls.on(Hls.Events.FRAG_BUFFERED, (_event, { frag, part, stats }) => {
      const request = this.pendingSwitch
      if (!request || frag.type !== 'main' || frag.level !== request.index || frag.sn === 'initSegment'
        || frag.gap || part?.gap || stats.aborted || !(stats.loading.start >= request.since)) return
      const streams = (part ?? frag).elementaryStreams
      if (!streams.video && !streams.audiovideo) return
      this.pendingSwitch = undefined
      request.release()
    })
    hls.on(Hls.Events.MANIFEST_PARSED, (_event, { levels }) => {
      this.update({ levels: mediaLevels(levels) })
    })
    hls.on(Hls.Events.LEVELS_UPDATED, (_event, { levels }) => {
      const active = hls.currentLevel
      this.update({ levels: mediaLevels(levels), activeLevel: levels[active] ? active : null })
    })
    hls.on(Hls.Events.LEVEL_SWITCHED, (_event, { level }) => {
      this.update({ activeLevel: this.snapshot.levels[level] ? level : null })
    })
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) {
        if (data.details === ErrorDetails.BUFFER_STALLED_ERROR || data.type === ErrorTypes.NETWORK_ERROR) {
          this.update({ stalls: (this.snapshot.stalls ?? 0) + 1 })
        }
        return
      }
      if (data.details === ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
        this.fail('当前设备无法解码这路视频。', 'unsupported')
      } else if (data.type === ErrorTypes.NETWORK_ERROR) {
        this.fail('无法加载 HLS 清单或分片。请检查网络、系统代理和直播源的跨域设置。', 'network')
      } else {
        this.fail('浏览器无法继续播放这路视频。')
      }
    })

    hls.attachMedia(this.video)
    hls.loadSource(url)
  }

  private setState(state: MediaSnapshot['state']): void {
    if (this.snapshot.state !== 'error') this.update({ state })
  }

  private fail(error: string, failure: MediaSnapshot['failure'] = 'media'): void {
    if (this.disposed || this.snapshot.state === 'error') return
    this.pendingSwitch = undefined
    this.hls?.stopLoad()
    this.update({ state: 'error', error, failure })
  }

  private update(patch: Partial<MediaSnapshot>): void {
    if (this.disposed) return
    const next = { ...this.snapshot, ...patch }
    if (next.state === this.snapshot.state && next.levels === this.snapshot.levels &&
        next.activeLevel === this.snapshot.activeLevel && next.error === this.snapshot.error &&
        next.native === this.snapshot.native && next.stalls === this.snapshot.stalls) return
    this.snapshot = next
    this.onUpdate(next)
  }
}
