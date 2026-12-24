import bundle from '../node_modules/@mediapipe/tasks-audio/audio_bundle.mjs?url&no-inline'
import loader from '../node_modules/@mediapipe/tasks-audio/wasm/audio_wasm_internal.js?url&no-inline'
import wasm from '../node_modules/@mediapipe/tasks-audio/wasm/audio_wasm_internal.wasm?url'
import model from './models/yamnet.tflite?url'
import workletUrl from './song-audio.worklet.js?url&no-inline'
import { SongSceneWindow, maxSongSampleGapMs, type AudioScores } from './song-scene.ts'

const worklets = new WeakMap<BaseAudioContext, Promise<void>>()

export function ensureSongAudioWorklet(context: BaseAudioContext): Promise<void> {
  let loaded = worklets.get(context)
  if (!loaded) {
    if (!context.audioWorklet) {
      return Promise.reject(new Error('AudioWorklet is unavailable'))
    }
    loaded = context.audioWorklet.addModule(workletUrl)
    worklets.set(context, loaded)
    loaded.catch(() => {
      if (worklets.get(context) === loaded) worklets.delete(context)
    })
  }
  return loaded
}

export function getSongAudioWorkerAssets() {
  const url = (path: string) => new URL(path, document.baseURI).href
  return {
    workerUrl: new URL(import.meta.env.BASE_URL + 'audio/song-audio.worker.js', document.baseURI),
    assets: { bundle: url(bundle), loader: url(loader), wasm: url(wasm), model: url(model) },
  }
}

type AudioScene = 'song' | 'quiet' | 'unavailable'
export function listenForSong(source: MediaElementAudioSourceNode, signal: AbortSignal, update: (value: AudioScene) => void) {
  if (signal.aborted) return
  const context = source.context
  let worker: Worker | undefined
  let tap: AudioWorkletNode | undefined
  let closed = false
  let busy = false
  let lastFrameAt = 0
  let evidence = new SongSceneWindow()
  let watchdog: ReturnType<typeof setInterval> | undefined

  function close() {
    closed = true
    if (tap) {
      try { source.disconnect(tap) } catch { /* The mixer may have already disconnected the media source. */ }
      tap.port.postMessage('stop')
      tap.port.close()
      tap.disconnect()
    }
    worker?.terminate()
    clearInterval(watchdog)
    signal.removeEventListener('abort', close)
  }
  function fail() {
    if (closed) return
    close()
    update('unavailable')
  }
  async function start() {
    await ensureSongAudioWorklet(context)
    if (closed) return
    // The WASM loader calls importScripts, so this bootstrap must stay a classic script in dev and dist.
    const { workerUrl, assets } = getSongAudioWorkerAssets()
    const classifier = new Worker(workerUrl)
    worker = classifier
    classifier.onerror = fail
    classifier.onmessageerror = fail
    classifier.onmessage = ({ data }: MessageEvent<{ ready?: boolean; unavailable?: boolean; scores?: AudioScores }>) => {
      if (closed) return
      if (data.unavailable) { fail(); return }
      if (data.ready) {
        try {
          const node = new AudioWorkletNode(context, 'dd-song-audio-window', {
            numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
          })
          node.port.onmessage = ({ data: samples }: MessageEvent<Float32Array<ArrayBuffer>>) => {
            if (closed) return
            node.port.postMessage('received')
            if (busy) return
            busy = true
            classifier.postMessage({ samples, rate: context.sampleRate }, [samples.buffer])
          }
          node.onprocessorerror = fail
          source.connect(node)
          tap = node
        } catch { fail() }
      } else if (data.scores) {
        busy = false
        const now = performance.now()
        if (now - lastFrameAt > maxSongSampleGapMs) evidence = new SongSceneWindow()
        lastFrameAt = now
        update(evidence.observe(data.scores) ? 'song' : 'quiet')
      }
    }
    classifier.postMessage({ assets })
    watchdog = setInterval(() => {
      if (lastFrameAt && performance.now() - lastFrameAt > maxSongSampleGapMs) {
        lastFrameAt = 0
        evidence = new SongSceneWindow()
        update('quiet')
      }
    }, 1000)
  }
  signal.addEventListener('abort', close, { once: true })
  void start().catch(fail)
}
