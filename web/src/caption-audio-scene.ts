import { ensureSongAudioWorklet, getSongAudioWorkerAssets } from './song-audio.ts'
import { maxSongSampleGapMs, type AudioScores } from './song-scene.ts'

export type CaptionSceneTapOptions = {
  onScores: (scores: AudioScores) => void
  onStale: () => void
  onUnavailable?: () => void
}

export type CaptionSceneTap = {
  dispose: () => void
}

type Subscriber = {
  id: number
  onScores: (scores: AudioScores) => void
  onReady: () => void
  onUnavailable: () => void
  pending: { samples: Float32Array<ArrayBuffer>; rate: number } | null
}

type WorkerResponse = {
  id?: number
  ready?: boolean
  unavailable?: boolean
  scores?: AudioScores
}

/**
 * Shared single-worker YAMNet host for caption audio scene classification.
 * - Multiplexes up to MAX_SCENE_ROOMS rooms onto one local YAMNet WASM worker.
 * - Keeps at most 1 queued window per room (latest overwrites stale pending).
 * - Dispatches round-robin so no room starves another.
 * - Terminates the worker cleanly as soon as the last subscriber disposes.
 */
class SharedYamnetHost {
  private worker: Worker | null = null
  private state: 'idle' | 'loading' | 'ready' | 'unavailable' = 'idle'
  private subscribers = new Map<number, Subscriber>()
  private nextId = 1
  private inFlightId: number | null = null
  private rrCursor = 0

  subscribe(callbacks: {
    onScores: (scores: AudioScores) => void
    onReady: () => void
    onUnavailable: () => void
  }) {
    const id = this.nextId++
    const sub: Subscriber = {
      id,
      onScores: callbacks.onScores,
      onReady: callbacks.onReady,
      onUnavailable: callbacks.onUnavailable,
      pending: null,
    }
    this.subscribers.set(id, sub)

    if (this.state === 'idle') {
      this.startWorker()
    } else if (this.state === 'ready') {
      queueMicrotask(() => {
        if (this.subscribers.has(id) && this.state === 'ready') sub.onReady()
      })
    } else if (this.state === 'unavailable') {
      queueMicrotask(() => {
        if (this.subscribers.has(id)) sub.onUnavailable()
      })
    }

    return {
      submit: (samples: Float32Array<ArrayBuffer>, rate: number) => {
        const entry = this.subscribers.get(id)
        if (!entry || this.state !== 'ready') return
        entry.pending = { samples, rate }
        this.pump()
      },
      dispose: () => {
        this.subscribers.delete(id)
        if (this.subscribers.size === 0) {
          this.teardownWorker()
        } else if (this.inFlightId === null) {
          this.pump()
        }
      },
    }
  }

  private startWorker() {
    this.state = 'loading'
    try {
      const { workerUrl, assets } = getSongAudioWorkerAssets()
      const worker = new Worker(workerUrl)
      this.worker = worker

      const failAll = () => {
        if (this.worker !== worker) return
        this.teardownWorker('unavailable')
        this.notifyUnavailable()
      }

      worker.onerror = failAll
      worker.onmessageerror = failAll
      worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
        if (this.worker !== worker) return
        if (data?.unavailable) {
          failAll()
          return
        }
        if (data?.ready) {
          this.state = 'ready'
          for (const sub of [...this.subscribers.values()]) {
            sub.onReady()
          }
          this.pump()
          return
        }
        if (data?.scores) {
          const responseId = typeof data.id === 'number' ? data.id : this.inFlightId
          if (responseId === null || responseId !== this.inFlightId) {
            return
          }
          this.inFlightId = null
          const sub = this.subscribers.get(responseId)
          sub?.onScores(data.scores)
          this.pump()
        }
      }

      worker.postMessage({ assets })
    } catch {
      this.teardownWorker('unavailable')
      this.notifyUnavailable()
    }
  }

  private notifyUnavailable() {
    const snapshot = [...this.subscribers.values()]
    queueMicrotask(() => {
      for (const sub of snapshot) {
        if (this.subscribers.has(sub.id)) {
          sub.onUnavailable()
        }
      }
    })
  }

  private pump() {
    if (this.state !== 'ready' || !this.worker || this.inFlightId !== null) return
    const list = [...this.subscribers.values()]
    if (list.length === 0) return
    const count = list.length
    for (let i = 0; i < count; i++) {
      const idx = (this.rrCursor + i) % count
      const sub = list[idx]
      if (sub.pending) {
        const job = sub.pending
        sub.pending = null
        this.rrCursor = (idx + 1) % count
        this.inFlightId = sub.id
        try {
          this.worker.postMessage(
            { id: sub.id, samples: job.samples, rate: job.rate },
            [job.samples.buffer],
          )
          return
        } catch {
          this.inFlightId = null
          continue
        }
      }
    }
  }

  private teardownWorker(nextState: 'idle' | 'unavailable' = 'idle') {
    if (this.worker) {
      this.worker.onmessage = null
      this.worker.onerror = null
      this.worker.onmessageerror = null
      this.worker.terminate()
      this.worker = null
    }
    this.inFlightId = null
    this.rrCursor = 0
    this.state = nextState
  }
}

const sharedYamnetHost = new SharedYamnetHost()

/**
 * Attaches a pre-gain, unfiltered YAMNet scene tap to an existing Mixer
 * MediaElementAudioSourceNode, sharing both the dd-song-audio-window AudioWorklet
 * registration and the single local YAMNet worker across rooms.
 */
export function attachCaptionSceneTap(
  source: MediaElementAudioSourceNode,
  options: CaptionSceneTapOptions,
): CaptionSceneTap {
  const context = source.context
  let disposed = false
  let tap: AudioWorkletNode | null = null
  let workletReady = false
  let workerReady = false
  let lastScoreAt = 0
  let watchdog: ReturnType<typeof setInterval> | null = null

  const subscription = sharedYamnetHost.subscribe({
    onReady: () => {
      if (disposed) return
      workerReady = true
      maybeConnectWorklet()
    },
    onScores: scores => {
      if (disposed) return
      const now = performance.now()
      if (lastScoreAt && now - lastScoreAt > maxSongSampleGapMs) {
        options.onStale()
      }
      lastScoreAt = now
      options.onScores(scores)
    },
    onUnavailable: () => {
      if (disposed) return
      dispose()
      options.onUnavailable?.()
    },
  })

  function maybeConnectWorklet() {
    if (disposed || !workletReady || !workerReady || tap) return
    try {
      const node = new AudioWorkletNode(context, 'dd-song-audio-window', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: 'explicit',
      })
      node.port.onmessage = ({ data: samples }: MessageEvent<Float32Array<ArrayBuffer>>) => {
        if (disposed) return
        node.port.postMessage('received')
        if (samples instanceof Float32Array && samples.length > 0) {
          subscription.submit(samples, context.sampleRate)
        }
      }
      node.onprocessorerror = () => {
        if (disposed) return
        dispose()
        options.onUnavailable?.()
      }
      source.connect(node)
      tap = node
      watchdog = setInterval(() => {
        if (!disposed && lastScoreAt && performance.now() - lastScoreAt > maxSongSampleGapMs) {
          lastScoreAt = 0
          options.onStale()
        }
      }, 1000)
    } catch {
      dispose()
      options.onUnavailable?.()
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (watchdog !== null) {
      clearInterval(watchdog)
      watchdog = null
    }
    if (tap) {
      try { source.disconnect(tap) } catch { /* Mixer may have disconnected source already. */ }
      tap.port.onmessage = null
      try { tap.port.postMessage('stop') } catch { /* ignore */ }
      try { tap.port.close() } catch { /* ignore */ }
      try { tap.disconnect() } catch { /* ignore */ }
      tap = null
    }
    subscription.dispose()
  }

  void ensureSongAudioWorklet(context).then(() => {
    if (disposed) return
    workletReady = true
    maybeConnectWorklet()
  }).catch(() => {
    if (disposed) return
    dispose()
    options.onUnavailable?.()
  })

  return { dispose }
}
