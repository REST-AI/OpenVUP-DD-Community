import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import {
  buildCaptionStreamUrl,
  CaptionStreamClient,
  parseProviderCatalog,
  type AsrProviderCatalog,
  type CaptionEvent,
  type CaptionProtocolError,
  type CaptionStreamClientOptions,
  type CaptionStreamStatus,
  type WebSocketLike,
} from '../src/caption-client.ts'
import { CaptionManager, type CaptionMixerPort } from '../src/caption-manager.ts'
import type { CaptionAudioTap, CaptionAudioTapOptions } from '../src/caption-audio.ts'
import type { CaptionSceneTap, CaptionSceneTapOptions } from '../src/caption-audio-scene.ts'
import { Mixer, type CaptionSourceState } from '../src/mixer.ts'
import { computeCaptionRevision, splitGraphemes } from '../src/caption-revision.ts'
import { CaptionAudioSceneTracker } from '../src/caption-scene.ts'
import { CaptionSmartSelector, selectCaptionRooms } from '../src/caption-selection.ts'
import {
  cleanDisplayFillers,
  defaultCaptionSettings,
  loadCaptionSettings,
  parseCaptionSettings,
  saveCaptionSettings,
} from '../src/caption-settings.ts'
import {
  applyCaptionEvent,
  formatVisibleCaptions,
  pruneStaleCaptions,
} from '../src/caption-state.ts'
import { CaptionDelayQueue, computeProviderAudioLagMs } from '../src/caption-timing.ts'

type PostedWorkletFrame = {
  buffer: ArrayBuffer
  rms: number
  peak: number
  dropped: number
}

type WorkletInstance = {
  port: {
    onmessage: ((event: { data: unknown }) => void) | null
    postMessage: (data: unknown, transfer?: unknown[]) => void
    close: () => void
  }
  process: (inputs: Float32Array[][]) => boolean
}

type WorkletCtor = new (options?: { processorOptions?: { maxInFlight?: number } }) => WorkletInstance

function createWorkletHarness(inputSampleRate: number, maxInFlight = 4) {
  const source = readFileSync(new URL('../src/caption-audio.worklet.js', import.meta.url), 'utf8')
  const registered: WorkletCtor[] = []

  const posted: { data: PostedWorkletFrame; transfers: unknown[] }[] = []
  let portClosed = false

  class BaseAudioWorkletProcessor {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (data: PostedWorkletFrame, transfers: unknown[] = []) => {
        posted.push({ data, transfers })
      },
      close: () => {
        portClosed = true
      },
    }
  }

  vm.runInNewContext(source, {
    sampleRate: inputSampleRate,
    AudioWorkletProcessor: BaseAudioWorkletProcessor,
    registerProcessor: (name: string, ctor: WorkletCtor) => {
      assert.equal(name, 'dd-caption-pcm-tap')
      registered.push(ctor)
    },
    ArrayBuffer,
    DataView,
    Float32Array,
    Math,
  })

  const ProcessorCtor = registered[0]
  assert.ok(ProcessorCtor, 'expected worklet processor registration')
  const processor = new ProcessorCtor({ processorOptions: { maxInFlight } })
  return {
    processor,
    posted,
    isPortClosed: () => portClosed,
    ack: () => processor.port.onmessage?.({ data: 'ack' }),
    stop: () => processor.port.onmessage?.({ data: 'stop' }),
  }
}

function measurePcm(buffer: ArrayBuffer) {
  const view = new DataView(buffer)
  const samples = buffer.byteLength / 2
  let sumSq = 0
  let zeroCrossings = 0
  let prev = 0
  for (let i = 0; i < samples; i++) {
    const val = view.getInt16(i * 2, true) / 32768
    sumSq += val * val
    if (i > 0 && ((prev < 0 && val >= 0) || (prev >= 0 && val < 0))) zeroCrossings++
    prev = val
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples))
  const estimatedHz = (zeroCrossings / 2) * (16_000 / Math.max(1, samples))
  return { samples, rms, estimatedHz }
}

test('AudioWorklet downsamples 48 kHz and 44.1 kHz to exact 200 ms 16 kHz Int16LE transferable frames without drift', () => {
  for (const inputRate of [48_000, 44_100]) {
    const harness = createWorkletHarness(inputRate)
    const freq = 440
    const totalSamples = inputRate // 1.0 second => exactly 5 frames of 200 ms at 16 kHz
    const quantum = 128

    for (let offset = 0; offset < totalSamples; offset += quantum) {
      const len = Math.min(quantum, totalSamples - offset)
      const ch = new Float32Array(len)
      for (let i = 0; i < len; i++) {
        ch[i] = 0.5 * Math.sin((2 * Math.PI * freq * (offset + i)) / inputRate)
      }
      const keepAlive = harness.processor.process([[ch]])
      assert.equal(keepAlive, true)
      while (harness.posted.length > 0 && harness.posted.length <= 5) {
        harness.ack()
        break
      }
    }

    assert.equal(harness.posted.length, 5, `expected 5 exact 200 ms frames for ${inputRate} Hz`)
    for (const item of harness.posted) {
      assert.equal(item.data.buffer.byteLength, 6400)
      assert.equal(item.transfers.length, 1)
      assert.equal(item.transfers[0], item.data.buffer)
      assert.equal(item.data.dropped, 0)
    }
    const steady = measurePcm(harness.posted[2].data.buffer)
    assert.equal(steady.samples, 3200)
    assert.ok(steady.rms > 0.25, `expected nonzero RMS at ${inputRate} Hz, got ${steady.rms}`)
    assert.ok(Math.abs(steady.estimatedHz - freq) < 15, `expected ~440 Hz at ${inputRate} Hz, got ${steady.estimatedHz}`)
  }
})

test('AudioWorklet anti-aliasing filter attenuates >8 kHz tones, mixes stereo, enforces bounded queue, and stops cleanly', () => {
  // 1) Anti-aliasing check: 14 kHz tone at 48 kHz should be strongly attenuated before 16 kHz decimation.
  const aliasHarness = createWorkletHarness(48_000)
  for (let offset = 0; offset < 28_800; offset += 128) {
    const ch = new Float32Array(128)
    for (let i = 0; i < 128; i++) {
      ch[i] = 0.6 * Math.sin((2 * Math.PI * 14_000 * (offset + i)) / 48_000)
    }
    aliasHarness.processor.process([[ch]])
    aliasHarness.ack()
  }
  assert.ok(aliasHarness.posted.length >= 2)
  const aliased = measurePcm(aliasHarness.posted[1].data.buffer)
  assert.ok(aliased.rms < 0.04, `expected strong attenuation above Nyquist, got rms=${aliased.rms}`)

  // 2) Stereo downmix + bounded in-flight queue (no acks sent -> caps at maxInFlight=2 and reports dropped frames).
  const queueHarness = createWorkletHarness(48_000, 2)
  for (let offset = 0; offset < 48_000; offset += 128) {
    const left = new Float32Array(128)
    const right = new Float32Array(128)
    for (let i = 0; i < 128; i++) {
      // Right channel only — stereo downmix must preserve nonzero energy.
      right[i] = 0.5 * Math.sin((2 * Math.PI * 330 * (offset + i)) / 48_000)
    }
    queueHarness.processor.process([[left, right]])
  }
  assert.equal(queueHarness.posted.length, 2, 'bounded queue should emit at most maxInFlight=2 frames without acks')
  assert.ok(measurePcm(queueHarness.posted[0].data.buffer).rms > 0.1)

  // Acknowledge one slot and feed 200 ms more -> next frame reports the 3 previously dropped frames.
  queueHarness.ack()
  for (let offset = 0; offset < 9600; offset += 128) {
    const ch = new Float32Array(128).fill(0.2)
    queueHarness.processor.process([[ch]])
  }
  assert.equal(queueHarness.posted.length, 3)
  assert.equal(queueHarness.posted[2].data.dropped, 3)

  // 3) Deliberate stop closes port and terminates processor.
  queueHarness.stop()
  assert.equal(queueHarness.isPortClosed(), true)
  assert.equal(queueHarness.processor.process([[new Float32Array(128)]]), false)
})

test('caption settings enforce sensible defaults, clamping, persistence roundtrip, and conservative filler fallback', () => {
  assert.deepEqual(defaultCaptionSettings, {
    selectionMode: 'focus',
    providerId: '',
    fillers: 'clean',
    maxLines: 2,
    fontSize: 16,
    fontFamily: 'sans',
    wrapMode: 'balanced',
    speechBandFilter: false,
    backgroundOpacity: 82,
    showMusicLayer: true,
    displayOffsetMs: 0,
  })

  const parsed = parseCaptionSettings({
    selectionMode: 'smart',
    providerId: 'qwen-asr',
    fillers: 'keep',
    maxLines: 99,
    fontSize: 100,
    fontFamily: 'mono',
    wrapMode: 'compact',
    speechBandFilter: true,
    backgroundOpacity: 150,
    showMusicLayer: false,
    suppressMusicOnly: true,
    displayOffsetMs: 5000,
  })
  assert.equal(parsed.selectionMode, 'smart')
  assert.equal(parsed.providerId, 'qwen-asr')
  assert.equal(parsed.fillers, 'keep')
  assert.equal(parsed.maxLines, 2)
  assert.equal(parsed.fontSize, 28)
  assert.equal(parsed.fontFamily, 'mono')
  assert.equal(parsed.wrapMode, 'compact')
  assert.equal(parsed.speechBandFilter, true)
  assert.equal(parsed.backgroundOpacity, 100)
  assert.equal(parsed.showMusicLayer, false)
  assert.equal(parsed.displayOffsetMs, 3000)
  assert.equal('suppressMusicOnly' in parsed, false)

  const clampedNegative = parseCaptionSettings({
    backgroundOpacity: -25,
    displayOffsetMs: -400,
  })
  assert.equal(clampedNegative.backgroundOpacity, 0)
  assert.equal(clampedNegative.displayOffsetMs, 0)

  const mem = new Map<string, string>()
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v) },
  }
  assert.equal(saveCaptionSettings(parsed, storage), true)
  assert.deepEqual(loadCaptionSettings(storage), parsed)

  assert.equal(cleanDisplayFillers('嗯，那个，我们现在开始吧'), '我们现在开始吧')
  assert.equal(cleanDisplayFillers('呃…就是说，今天唱一首歌'), '今天唱一首歌')
  assert.equal(cleanDisplayFillers('uh, um, hello everyone'), 'hello everyone')
  // Never blanks a standalone acknowledgment.
  assert.equal(cleanDisplayFillers('嗯'), '嗯')
})

test('room selection enforces focus/all/smart modes, maxStreams limits, and smart speaker hysteresis under mute', () => {
  const allCapped = selectCaptionRooms({
    mode: 'all',
    visibleRoomIds: ['r1', 'r2', 'r3', 'r4'],
    focusedRoomId: 'r3',
    pinnedRoomIds: ['r2'],
    maxStreams: 2,
  })
  assert.deepEqual(allCapped, { activeIds: ['r3', 'r2'], limitedCount: 2 })

  const focusPick = selectCaptionRooms({
    mode: 'focus',
    visibleRoomIds: ['r1', 'r2'],
    focusedRoomId: 'r2',
    maxStreams: 3,
  })
  assert.deepEqual(focusPick, { activeIds: ['r2'], limitedCount: 0 })

  const selector = new CaptionSmartSelector({ confirmMs: 500, minHoldMs: 2000 })

  // Initial pick chooses the speaking room (pre-gain signal works under mute).
  const d0 = selector.evaluate([
    { roomId: 'r1', playing: true, voiceActive: true, audioLevel: 0.5, captionActive: false, isFocused: true },
    { roomId: 'r2', playing: true, voiceActive: false, audioLevel: 0.01, captionActive: false, isFocused: false },
  ], 'r1', 1000)
  assert.equal(d0.activeId, 'r1')

  // Brief spike on r2 during minHold should NOT flicker away from r1.
  const d1 = selector.evaluate([
    { roomId: 'r1', playing: true, voiceActive: true, audioLevel: 0.4, captionActive: true, isFocused: true },
    { roomId: 'r2', playing: true, voiceActive: true, audioLevel: 0.8, captionActive: false, isFocused: false },
  ], 'r1', 1800)
  assert.equal(d1.activeId, 'r1')
  assert.equal(d1.switched, false)

  // r1 goes silent and r2 speaks: first tick starts onset confirmation, does not switch prematurely.
  const d2 = selector.evaluate([
    { roomId: 'r1', playing: true, voiceActive: false, audioLevel: 0.0, captionActive: false, isFocused: true },
    { roomId: 'r2', playing: true, voiceActive: true, audioLevel: 0.6, captionActive: false, isFocused: false },
  ], 'r1', 3500)
  assert.equal(d2.activeId, 'r1')

  // After confirmMs (500 ms) of sustained speech on r2, switches cleanly to r2.
  const d3 = selector.evaluate([
    { roomId: 'r1', playing: true, voiceActive: false, audioLevel: 0.0, captionActive: false, isFocused: true },
    { roomId: 'r2', playing: true, voiceActive: true, audioLevel: 0.6, captionActive: false, isFocused: false },
  ], 'r1', 4100)
  assert.equal(d3.activeId, 'r2')
  assert.equal(d3.switched, true)

  // Pausing r2 bypasses minHold and moves to r1 after confirmMs.
  selector.evaluate([
    { roomId: 'r1', playing: true, voiceActive: false, audioLevel: 0.45, captionActive: false, isFocused: true },
    { roomId: 'r2', playing: false, voiceActive: false, audioLevel: 0, captionActive: false, isFocused: false },
  ], 'r1', 4300)
  const d4 = selector.evaluate([
    { roomId: 'r1', playing: true, voiceActive: false, audioLevel: 0.45, captionActive: false, isFocused: true },
    { roomId: 'r2', playing: false, voiceActive: false, audioLevel: 0, captionActive: false, isFocused: false },
  ], 'r1', 4900)
  assert.equal(d4.activeId, 'r1')
  assert.equal(d4.switched, true)
})

test('caption transcript state replaces partials by ID, prunes stale entries, and keeps newest lines within maxLines', () => {
  let segs = applyCaptionEvent([], { id: 'u1', text: '嗯，第一句部分', final: false, startMs: 0, endMs: 200 }, 1000)
  segs = applyCaptionEvent(segs, { id: 'u1', text: '嗯，第一句完整', final: true, startMs: 0, endMs: 500 }, 1500)
  assert.equal(segs.length, 1)
  assert.equal(segs[0].text, '嗯，第一句完整')
  assert.equal(segs[0].final, true)

  segs = applyCaptionEvent(segs, { id: 'u2', text: '第二句内容', final: true, startMs: 600, endMs: 1200 }, 2000)
  segs = applyCaptionEvent(segs, { id: 'u3', text: '第三句最新内容', final: false, startMs: 1300, endMs: 1800 }, 2500)

  const visibleTwo = formatVisibleCaptions(segs, {
    maxLines: 2,
    wrapMode: 'balanced',
    applyFallbackFillerClean: true,
  })
  assert.deepEqual(visibleTwo.map(item => item.id), ['u2', 'u3'])

  const visibleThreeCleaned = formatVisibleCaptions(segs, {
    maxLines: 3,
    wrapMode: 'standard',
    applyFallbackFillerClean: true,
  })
  assert.equal(visibleThreeCleaned[0].text, '第一句完整')

  // Prune stale finalized captions past TTL while keeping fresh ones.
  const pruned = pruneStaleCaptions(segs, 10_200, { finalTtlMs: 8000, partialTtlMs: 10_000 })
  assert.deepEqual(pruned.map(item => item.id), ['u3'])
})

test('CaptionStreamClient waits strictly for ready, enforces backpressure, handles non-retryable errors without switching provider, and cleans up on close', () => {
  const catalog = parseProviderCatalog({
    providers: [
      { id: 'dashscope', label: '阿里云实时', streaming: true, fillers: true },
      { id: 'deepseek', label: 'DeepSeek', streaming: false, fillers: false },
    ],
    defaultProvider: 'dashscope',
    maxStreams: 2,
  })
  assert.equal(catalog.defaultProvider, 'dashscope')
  assert.equal(catalog.maxStreams, 2)
  assert.equal(
    buildCaptionStreamUrl('dashscope', 'clean', { protocol: 'http:', host: '127.0.0.1:4173' }),
    'ws://127.0.0.1:4173/api/dd/asr/stream?provider=dashscope&fillers=clean',
  )

  const sockets: (WebSocketLike & {
    url: string
    sent: ArrayBuffer[]
    closed: boolean
    setBuffered: (bytes: number) => void
    emitMessage: (payload: unknown) => void
    emitClose: () => void
  })[] = []

  const factory = (url: string) => {
    let buffered = 0
    const sock = {
      url,
      readyState: 1,
      get bufferedAmount() { return buffered },
      setBuffered(bytes: number) { buffered = bytes },
      binaryType: 'arraybuffer' as BinaryType,
      onopen: null as ((event: Event) => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onclose: null as ((event: CloseEvent) => void) | null,
      sent: [] as ArrayBuffer[],
      closed: false,
      send(data: string | ArrayBuffer) {
        if (data instanceof ArrayBuffer) sock.sent.push(data)
      },
      close() {
        sock.closed = true
        sock.readyState = 3
      },
      emitMessage(payload: unknown) {
        sock.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent)
      },
      emitClose() {
        sock.readyState = 3
        sock.onclose?.({} as CloseEvent)
      },
    }
    sockets.push(sock)
    return sock
  }

  const statuses: CaptionStreamStatus[] = []
  const captions: CaptionEvent[] = []
  const errors: CaptionProtocolError[] = []
  const backpressures: boolean[] = []

  const client = new CaptionStreamClient({
    url: 'ws://127.0.0.1:4173/api/dd/asr/stream?provider=dashscope&fillers=clean',
    webSocketFactory: factory,
    maxBufferedBytes: 12_800,
    maxReconnectAttempts: 1,
    baseReconnectMs: 50,
    onStatus: status => statuses.push(status),
    onCaption: cap => captions.push(cap),
    onError: err => errors.push(err),
    onBackpressure: active => backpressures.push(active),
  })

  // Must NOT send binary PCM before {type:'ready'}.
  assert.equal(client.sendPcm(new ArrayBuffer(6400)), false)
  assert.equal(sockets[0].sent.length, 0)

  // Ready enables PCM sending.
  sockets[0].emitMessage({ type: 'ready' })
  assert.equal(client.isReady, true)
  assert.equal(client.sendPcm(new ArrayBuffer(6400)), true)
  assert.equal(sockets[0].sent.length, 1)

  // Backpressure drops frames and surfaces status, then recovers when drained.
  sockets[0].setBuffered(20_000)
  assert.equal(client.sendPcm(new ArrayBuffer(6400)), false)
  assert.deepEqual(backpressures, [true])
  sockets[0].setBuffered(0)
  assert.equal(client.sendPcm(new ArrayBuffer(6400)), true)
  assert.deepEqual(backpressures, [true, false])

  // Caption parsing.
  sockets[0].emitMessage({ type: 'caption', id: 'c1', text: '测试字幕', final: true, startMs: 100, endMs: 500 })
  assert.equal(captions.length, 1)
  assert.equal(captions[0].text, '测试字幕')

  // Non-retryable error stops immediately on same provider; manual retry reconnects to same URL.
  sockets[0].emitMessage({ type: 'error', code: 'auth_failed', message: '凭据无效', retryable: false })
  assert.equal(sockets[0].closed, true)
  assert.equal(statuses[statuses.length - 1], 'error')
  assert.equal(errors[errors.length - 1].retryable, false)
  assert.equal(sockets.length, 1)

  client.retry()
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].url, sockets[0].url)

  // Deliberate close cleans up without reconnecting.
  client.close()
  assert.equal(sockets[1].closed, true)
  assert.equal(statuses[statuses.length - 1], 'closed')
})

test('CaptionStreamClient explicitly closes open sockets on retryable errors, bounds rapid ready/error loops, and resets budget only after sustained operation', async () => {
  type FakeSocket = Omit<WebSocketLike, 'readyState'> & {
    readyState: number
    closeCalls: number
    closeReasons: string[]
    closed: boolean
    emitMessage: (payload: unknown) => void
  }
  const createSocketPool = () => {
    const sockets: FakeSocket[] = []
    const factory = (_url: string): WebSocketLike => {
      const sock: FakeSocket = {
        readyState: 1,
        bufferedAmount: 0,
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        closeCalls: 0,
        closeReasons: [],
        closed: false,
        send() {},
        close(_code?: number, reason?: string) {
          sock.closeCalls++
          if (reason) sock.closeReasons.push(reason)
          sock.closed = true
          sock.readyState = 3
        },
        emitMessage(payload: unknown) {
          sock.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent)
        },
      }
      sockets.push(sock)
      return sock
    }
    return { sockets, factory }
  }

  // 1) Rapid ready -> retryable error loop explicitly closes every open socket and stops at maxReconnectAttempts.
  let now = 10_000
  const pool1 = createSocketPool()
  const statuses1: CaptionStreamStatus[] = []
  const errors1: CaptionProtocolError[] = []
  const client1 = new CaptionStreamClient({
    url: 'ws://127.0.0.1:4173/api/dd/asr/stream?provider=dashscope&fillers=clean',
    webSocketFactory: pool1.factory,
    maxReconnectAttempts: 2,
    baseReconnectMs: 10,
    stableResetMs: 20_000,
    transcriptResetDwellMs: 5_000,
    now: () => now,
    onStatus: s => statuses1.push(s),
    onCaption: () => {},
    onError: e => errors1.push(e),
    onBackpressure: () => {},
  })

  // Attempt 0 (initial): ready then rapid retryable error (100 ms later) -> old socket closed, schedules reconnect #1.
  pool1.sockets[0].emitMessage({ type: 'ready' })
  now += 100
  pool1.sockets[0].emitMessage({ type: 'error', code: 'busy', message: '上游繁忙', retryable: true })
  assert.equal(pool1.sockets[0].closeCalls, 1)
  assert.equal(pool1.sockets[0].closed, true)
  assert.equal(statuses1[statuses1.length - 1], 'reconnecting')

  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pool1.sockets.length, 2)

  // Attempt 1: ready + rapid caption + error at 200 ms (< dwell) -> budget NOT reset, old socket closed, schedules reconnect #2.
  pool1.sockets[1].emitMessage({ type: 'ready' })
  now += 200
  pool1.sockets[1].emitMessage({ type: 'caption', id: 's1', text: '短暂', final: false, startMs: 0, endMs: 100 })
  pool1.sockets[1].emitMessage({ type: 'error', code: 'busy', message: '上游繁忙', retryable: true })
  assert.equal(pool1.sockets[1].closeCalls, 1)
  assert.equal(pool1.sockets[1].closed, true)

  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(pool1.sockets.length, 3)

  // Attempt 2: ready then rapid retryable error -> budget exhausted, closes old socket and stops in terminal error!
  pool1.sockets[2].emitMessage({ type: 'ready' })
  now += 100
  pool1.sockets[2].emitMessage({ type: 'error', code: 'busy', message: '上游繁忙', retryable: true })
  assert.equal(pool1.sockets[2].closeCalls, 1)
  assert.equal(pool1.sockets[2].closed, true)
  assert.equal(statuses1[statuses1.length - 1], 'error')

  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(pool1.sockets.length, 3, 'rapid ready/error loop must not exceed 1 + maxReconnectAttempts sockets')
  assert.ok(pool1.sockets.every(s => s.closed), 'every previous socket must be closed')
  client1.close()

  // 2) Deliberate close during backoff stops immediately with zero untracked sockets.
  const pool2 = createSocketPool()
  const client2 = new CaptionStreamClient({
    url: 'ws://127.0.0.1:4173/api/dd/asr/stream?provider=dashscope&fillers=clean',
    webSocketFactory: pool2.factory,
    maxReconnectAttempts: 2,
    baseReconnectMs: 25,
    onStatus: () => {},
    onCaption: () => {},
    onError: () => {},
    onBackpressure: () => {},
  })
  pool2.sockets[0].emitMessage({ type: 'error', code: 'busy', message: '临时中断', retryable: true })
  assert.equal(pool2.sockets[0].closed, true)
  client2.close()
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(pool2.sockets.length, 1, 'stopping during backoff must cancel scheduled reconnect')

  // 3) Sustained healthy operation (dwell >= transcriptResetDwellMs with valid transcript) resets retry budget.
  now = 50_000
  const pool3 = createSocketPool()
  const statuses3: CaptionStreamStatus[] = []
  const client3 = new CaptionStreamClient({
    url: 'ws://127.0.0.1:4173/api/dd/asr/stream?provider=dashscope&fillers=clean',
    webSocketFactory: pool3.factory,
    maxReconnectAttempts: 1,
    baseReconnectMs: 10,
    stableResetMs: 20_000,
    transcriptResetDwellMs: 5_000,
    now: () => now,
    onStatus: s => statuses3.push(s),
    onCaption: () => {},
    onError: () => {},
    onBackpressure: () => {},
  })
  pool3.sockets[0].emitMessage({ type: 'ready' })
  pool3.sockets[0].emitMessage({ type: 'error', code: 'blip', message: '抖动', retryable: true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pool3.sockets.length, 2)

  // Socket 1 runs healthy for 6 s and emits a valid transcript -> budget resets!
  pool3.sockets[1].emitMessage({ type: 'ready' })
  now += 6_000
  pool3.sockets[1].emitMessage({ type: 'caption', id: 's1', text: '稳定识别文本', final: true, startMs: 0, endMs: 500 })
  pool3.sockets[1].emitMessage({ type: 'error', code: 'blip2', message: '再次抖动', retryable: true })
  assert.equal(statuses3[statuses3.length - 1], 'reconnecting', 'sustained healthy operation should restore retry budget')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pool3.sockets.length, 3)
  client3.close()
})

test('CaptionManager guards async enable against disable/dispose, stops failing AudioWorklet without 250ms recreate loop, clears stale IDs on reconnect, and preserves pause/resume/fallback', async () => {
  const catalog: AsrProviderCatalog = {
    providers: [{ id: 'dashscope', label: '阿里云实时', streaming: true, fillers: true }],
    defaultProvider: 'dashscope',
    maxStreams: 2,
  }
  const fakeSource = {} as MediaElementAudioSourceNode
  const fakeContext = {} as AudioContext

  // 1) Async enable() completing after disable() or dispose() must not turn captions on.
  for (const action of ['disable', 'dispose'] as const) {
    let resolveUnlock!: () => void
    let fetchCount = 0
    const capturedHistory: Set<string>[] = []
    const mixer: CaptionMixerPort = {
      unlock: () => new Promise<void>(resolve => { resolveUnlock = resolve }),
      setCaptureRooms: rooms => { capturedHistory.push(new Set(rooms)) },
      captionSource: () => ({ status: 'ready', source: fakeSource, context: fakeContext, heardSignal: true, corsSuspected: false }),
      getPreGainSpeechActivity: () => new Map(),
    }
    const manager = new CaptionManager(mixer, {
      fetchProviders: async () => { fetchCount++; return catalog },
      buildStreamUrl: (p, f) => `ws://local/api/dd/asr/stream?provider=${p}&fillers=${f}`,
      tickIntervalMs: 20,
    })
    manager.sync({
      visibleRoomIds: ['r1'],
      focusedRoomId: 'r1',
      pinnedRoomIds: [],
      settings: defaultCaptionSettings,
    })
    const pendingEnable = manager.enable()
    if (action === 'disable') manager.disable()
    else manager.dispose()
    resolveUnlock()
    await pendingEnable
    assert.equal(manager.getSnapshot().enabled, false)
    assert.equal(fetchCount, 0)
    assert.equal(manager.getSnapshot().rooms.size, 0)
    assert.equal(capturedHistory[capturedHistory.length - 1]?.size ?? 0, 0)
    manager.dispose()
  }

  // 2) Tap onError stops upload, keeps error visible without recreating tap on ticks, clears stale captions on reconnect, and handles pause/resume/fallback.
  let sourceMode: 'ready' | 'paused' | 'fallback' = 'ready'
  let tapCreates = 0
  let tapDisposes = 0
  let lastTapOptions: CaptionAudioTapOptions | null = null
  const clients: {
    options: CaptionStreamClientOptions
    closed: boolean
    retries: number
    sent: number
  }[] = []

  const mixer: CaptionMixerPort = {
    unlock: async () => {},
    setCaptureRooms: () => {},
    captionSource: (): CaptionSourceState => {
      if (sourceMode === 'paused') return { status: 'paused' }
      if (sourceMode === 'fallback') return { status: 'fallback' }
      return { status: 'ready', source: fakeSource, context: fakeContext, heardSignal: true, corsSuspected: false }
    },
    getPreGainSpeechActivity: () => new Map(),
  }

  const manager = new CaptionManager(mixer, {
    fetchProviders: async () => catalog,
    buildStreamUrl: (p, f) => `ws://local/api/dd/asr/stream?provider=${p}&fillers=${f}`,
    tickIntervalMs: 20,
    attachTap: (_source, options): CaptionAudioTap => {
      tapCreates++
      lastTapOptions = options
      return {
        setSpeechBandFilter: () => {},
        dispose: () => { tapDisposes++ },
      }
    },
    createStreamClient: options => {
      const rec = { options, closed: false, retries: 0, sent: 0 }
      clients.push(rec)
      options.onStatus('connecting')
      return {
        sendPcm: () => { rec.sent++; return true },
        retry: () => { rec.retries++; options.onStatus('connecting') },
        close: () => { rec.closed = true; options.onStatus('closed') },
      }
    },
  })

  manager.sync({
    visibleRoomIds: ['r1'],
    focusedRoomId: 'r1',
    pinnedRoomIds: [],
    settings: defaultCaptionSettings,
  })
  await manager.enable()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(tapCreates, 1)
  assert.equal(clients.length, 1)

  // Emit caption `s1`, then trigger reconnecting -> stale `s1` must be cleared immediately.
  clients[0].options.onStatus('ready')
  clients[0].options.onCaption({ id: 's1', text: '断线前旧字幕', final: true, startMs: 0, endMs: 500 })
  assert.equal(manager.getSnapshot().rooms.get('r1')?.segments.length, 1)

  clients[0].options.onStatus('reconnecting')
  assert.deepEqual(manager.getSnapshot().rooms.get('r1')?.segments, [])

  clients[0].options.onStatus('ready')
  clients[0].options.onCaption({ id: 's1', text: '重连后新字幕', final: false, startMs: 0, endMs: 300 })
  assert.equal(manager.getSnapshot().rooms.get('r1')?.segments[0]?.text, '重连后新字幕')

  // Trigger tap.onError -> must close WS (stop upload), clear stale segments, and NOT recreate tap across reconcile ticks.
  lastTapOptions!.onError('音频采集处理器异常中断。')
  assert.equal(clients[0].closed, true)
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'error')
  assert.equal(manager.getSnapshot().rooms.get('r1')?.error, '音频采集处理器异常中断。')
  assert.deepEqual(manager.getSnapshot().rooms.get('r1')?.segments, [])

  await new Promise(resolve => setTimeout(resolve, 75))
  assert.equal(tapCreates, 1, 'failing AudioWorklet must not be recreated every reconcile tick')
  assert.equal(clients.length, 1)
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'error')

  // Deliberate operator retry recreates tap and opens a fresh stream.
  await manager.retryRoom('r1')
  assert.equal(tapCreates, 2)
  assert.equal(clients.length, 2)
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'connecting')

  // Pause -> resume works without gaps.
  sourceMode = 'paused'
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'paused')
  assert.equal(clients[1].closed, true)

  sourceMode = 'ready'
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(tapCreates, 3)
  assert.equal(clients.length, 3)
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'connecting')

  // Fallback keeps explicit non-retryable fallback state and stops tap/client.
  sourceMode = 'fallback'
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'fallback')
  assert.equal(manager.getSnapshot().rooms.get('r1')?.retryable, false)
  assert.equal(clients[2].closed, true)
  assert.ok(tapDisposes >= 3)

  manager.dispose()
})

test('CaptionAudioSceneTracker separates BGM from singing with hysteresis and never suppresses ambiguous speech', () => {
  const tracker = new CaptionAudioSceneTracker()
  const quiet = { music: 0.02, singing: 0.0, speech: 0.01 }
  const pureMusic = { music: 0.88, singing: 0.01, speech: 0.02 }
  const speechOverMusic = { music: 0.72, singing: 0.02, speech: 0.34 }
  const ambiguousSpeechOverMusic = { music: 0.82, singing: 0.01, speech: 0.11 }
  const singing = { music: 0.65, singing: 0.08, speech: 0.02 }

  // Single-frame music spike must NOT flicker ON.
  assert.equal(tracker.observe(pureMusic, 1000).kind, 'none')
  assert.equal(tracker.observe(quiet, 2000).kind, 'none')
  assert.equal(tracker.observe(quiet, 3000).kind, 'none')

  // Two music frames enter 'music' cleanly, NOT 'singing', and musicOnlyConfirmed requires 3 consecutive frames.
  assert.equal(tracker.observe(pureMusic, 4000).kind, 'none')
  const entered = tracker.observe(pureMusic, 5000)
  assert.equal(entered.kind, 'music')
  assert.equal(entered.musicOnlyConfirmed, false)

  // Third consecutive strictly pure-music frame confirms instrumental music-only.
  const confirmed = tracker.observe(pureMusic, 6000)
  assert.equal(confirmed.kind, 'music')
  assert.equal(confirmed.musicOnlyConfirmed, true)

  // Ambiguous speech immediately drops musicOnlyConfirmed in 0 frames while keeping BGM lane active.
  const ambiguous = tracker.observe(ambiguousSpeechOverMusic, 7000)
  assert.equal(ambiguous.kind, 'music')
  assert.equal(ambiguous.musicOnlyConfirmed, false)

  // Clear speech over music keeps BGM active with speechCoPresent=true and musicOnlyConfirmed=false.
  const coPresent = tracker.observe(speechOverMusic, 8000)
  assert.equal(coPresent.kind, 'music')
  assert.equal(coPresent.speechCoPresent, true)
  assert.equal(coPresent.musicOnlyConfirmed, false)

  // Brief dip (1–2 quiet frames) does not flicker BGM OFF; 3 quiet frames clears cleanly.
  assert.equal(tracker.observe(quiet, 9000).kind, 'music')
  assert.equal(tracker.observe(quiet, 10000).kind, 'music')
  assert.equal(tracker.observe(quiet, 11000).kind, 'none')

  // Repeated vocal evidence enters 'singing' (never marked musicOnlyConfirmed).
  tracker.observe(singing, 12000)
  tracker.observe(singing, 13000)
  const singingState = tracker.observe(singing, 14000)
  assert.equal(singingState.kind, 'singing')
  assert.equal(singingState.musicOnlyConfirmed, false)

  // Reset clears scene immediately.
  const cleared = tracker.reset()
  assert.equal(cleared.kind, 'none')
  assert.equal(cleared.musicOnlyConfirmed, false)
})

test('computeCaptionRevision diffs only changed grapheme ranges from interim to final and leaves plain/unchanged finals untouched', () => {
  // Plain new final (no prior interim) -> no effect.
  assert.deepEqual(computeCaptionRevision(undefined, '全新终稿字幕'), {
    runs: [{ text: '全新终稿字幕', revised: false }],
    hasRevision: false,
  })

  // Unchanged final -> no effect.
  assert.deepEqual(computeCaptionRevision('完全一致的字幕', '完全一致的字幕'), {
    runs: [{ text: '完全一致的字幕', revised: false }],
    hasRevision: false,
  })

  // Pure deletion -> unchanged surviving glyphs get no effect.
  assert.deepEqual(computeCaptionRevision('今天去公园玩一下', '今天去公园玩'), {
    runs: [{ text: '今天去公园玩', revised: false }],
    hasRevision: false,
  })

  // Common prefix/suffix + middle replacement: only changed glyphs are revised.
  assert.deepEqual(computeCaptionRevision('今天去公园玩', '今天去海边玩'), {
    runs: [
      { text: '今天去', revised: false },
      { text: '海边', revised: true },
      { text: '玩', revised: false },
    ],
    hasRevision: true,
  })

  // Non-contiguous LCS edits preserve unchanged inner glyphs.
  const lcsDiff = computeCaptionRevision('我觉的这个很不错啊', '我觉得这个真不错呀')
  assert.equal(lcsDiff.hasRevision, true)
  assert.deepEqual(
    lcsDiff.runs.filter(r => r.revised).map(r => r.text),
    ['得', '真', '呀'],
  )
  assert.deepEqual(
    lcsDiff.runs.filter(r => !r.revised).map(r => r.text),
    ['我觉', '这个', '不错'],
  )

  // Multi-codepoint grapheme cluster stays intact (not split mid-codepoint).
  const emojiDiff = computeCaptionRevision('你好👩‍👩‍👧‍👦世界', '你好👍🏽世界')
  assert.equal(emojiDiff.hasRevision, true)
  assert.deepEqual(splitGraphemes('👍🏽'), ['👍🏽'])
  assert.deepEqual(emojiDiff.runs, [
    { text: '你好', revised: false },
    { text: '👍🏽', revised: true },
    { text: '世界', revised: false },
  ])

  // State integration: plain new final vs interim->final revision + filler fallback alignment.
  let segs = applyCaptionEvent([], { id: 'plain', text: '直接终稿', final: true, startMs: 0, endMs: 200 }, 1000)
  segs = applyCaptionEvent(segs, { id: 'rev', text: '嗯，欢迎来到直波间', final: false, startMs: 300, endMs: 500 }, 1200)
  segs = applyCaptionEvent(segs, { id: 'rev', text: '嗯，欢迎来到直播间！', final: true, startMs: 300, endMs: 900 }, 1500)
  const visible = formatVisibleCaptions(segs, {
    maxLines: 3,
    wrapMode: 'balanced',
    applyFallbackFillerClean: true,
  })
  assert.equal(visible[0].id, 'plain')
  assert.equal(visible[0].hasRevision, false)
  assert.equal(visible[1].id, 'rev')
  assert.equal(visible[1].text, '欢迎来到直播间！')
  assert.equal(visible[1].hasRevision, true)
  assert.deepEqual(
    visible[1].revisionRuns.filter(r => r.revised).map(r => r.text),
    ['播', '！'],
  )
})

test('CaptionDelayQueue bounds memory, preserves partial/final FIFO order across live offset changes, and computes honest audio-clock lag', () => {
  const queue = new CaptionDelayQueue(3)
  queue.enqueue({
    event: { id: 'u1', text: '部分1', final: false, startMs: 0, endMs: 200 },
    arrivedAt: 1000,
    offsetMs: 500,
  })
  queue.enqueue({
    event: { id: 'u1', text: '终稿1', final: true, startMs: 0, endMs: 400 },
    arrivedAt: 1100,
    offsetMs: 500,
  })
  assert.equal(queue.size, 2)
  assert.deepEqual(queue.drainReady(1499), [])

  // Lowering offset mid-stream preserves strict FIFO order and releases due items immediately.
  const flushedOnLower = queue.updateOffset(200, 1250)
  assert.deepEqual(flushedOnLower.map(i => i.event.text), ['部分1'])
  assert.equal(queue.size, 1)
  assert.deepEqual(queue.drainReady(1300).map(i => i.event.text), ['终稿1'])

  // Bounded capacity drops oldest while preserving FIFO order.
  for (let i = 1; i <= 5; i++) {
    queue.enqueue({
      event: { id: `b${i}`, text: `句子${i}`, final: true, startMs: i * 100, endMs: i * 100 + 50 },
      arrivedAt: 2000 + i * 10,
      offsetMs: 400,
    })
  }
  assert.equal(queue.size, 3)
  const flushedAll = queue.updateOffset(0, 2100)
  assert.deepEqual(flushedAll.map(i => i.event.id), ['b3', 'b4', 'b5'])
  assert.equal(queue.size, 0)

  // Honest audio-timeline lag helper never fabricates invalid or negative numbers.
  assert.equal(computeProviderAudioLagMs(2000, 1450), 550)
  assert.equal(computeProviderAudioLagMs(0, 500), undefined)
  assert.equal(computeProviderAudioLagMs(1000, 0), undefined)
  assert.equal(computeProviderAudioLagMs(1000, 1200), undefined)
})

test('CaptionManager supports generic qwen-asr provider, zero-queue default path, bounded delay clearing, and BGM scene suppression/restore/cleanup', async () => {
  let now = 10_000
  const catalog: AsrProviderCatalog = {
    providers: [
      { id: 'dashscope', label: '百炼 Fun-ASR', streaming: true, fillers: true },
      { id: 'qwen-asr', label: 'Qwen3-ASR 实时', streaming: true, fillers: false },
    ],
    defaultProvider: 'dashscope',
    maxStreams: 4,
  }
  const sources = new Map<string, MediaElementAudioSourceNode>([
    ['r1', {} as MediaElementAudioSourceNode],
    ['r2', {} as MediaElementAudioSourceNode],
    ['r3', {} as MediaElementAudioSourceNode],
  ])
  const fakeContext = {} as AudioContext
  const pausedRooms = new Set<string>()

  const mixer: CaptionMixerPort = {
    unlock: async () => {},
    setCaptureRooms: () => {},
    captionSource: (roomId): CaptionSourceState => {
      if (pausedRooms.has(roomId)) return { status: 'paused' }
      const source = sources.get(roomId)
      if (!source) return { status: 'inactive' }
      return { status: 'ready', source, context: fakeContext, heardSignal: true, corsSuspected: false }
    },
    getPreGainSpeechActivity: () => new Map(),
  }

  const tapCallbacks = new Map<MediaElementAudioSourceNode, CaptionAudioTapOptions>()
  const sceneCallbacks = new Map<MediaElementAudioSourceNode, { options: CaptionSceneTapOptions; disposed: boolean }>()
  const clients: { url: string; options: CaptionStreamClientOptions; closed: boolean }[] = []

  const manager = new CaptionManager(mixer, {
    fetchProviders: async () => catalog,
    buildStreamUrl: (p, f) => `ws://local/api/dd/asr/stream?provider=${p}&fillers=${f}`,
    now: () => now,
    tickIntervalMs: 1000,
    maxSceneRooms: 2,
    attachTap: (source, options): CaptionAudioTap => {
      tapCallbacks.set(source, options)
      return { setSpeechBandFilter: () => {}, dispose: () => { tapCallbacks.delete(source) } }
    },
    attachSceneTap: (source, options): CaptionSceneTap => {
      const rec = { options, disposed: false }
      sceneCallbacks.set(source, rec)
      return {
        dispose: () => {
          rec.disposed = true
          if (sceneCallbacks.get(source) === rec) sceneCallbacks.delete(source)
        },
      }
    },
    createStreamClient: options => {
      const rec = { url: options.url, options, closed: false }
      clients.push(rec)
      options.onStatus('ready')
      return {
        sendPcm: () => true,
        retry: () => { options.onStatus('ready') },
        close: () => { rec.closed = true; options.onStatus('closed') },
      }
    },
  })

  // 1) Generic qwen-asr provider works without hardcoding + default offset=0 has zero delay queue.
  manager.sync({
    visibleRoomIds: ['r1', 'r2', 'r3'],
    focusedRoomId: 'r1',
    pinnedRoomIds: [],
    settings: { ...defaultCaptionSettings, providerId: 'qwen-asr' },
  })
  await manager.enable()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(clients[0].url, 'ws://local/api/dd/asr/stream?provider=qwen-asr&fillers=clean')

  // Upload 5 frames (1000 ms PCM), emit caption ending at 600 ms -> providerAudioLagMs=400, arrivalToDisplayMs=0.
  const r1Tap = tapCallbacks.get(sources.get('r1')!)!
  for (let i = 0; i < 5; i++) {
    r1Tap.onFrame({ buffer: new ArrayBuffer(6400), rms: 0.2, peak: 0.4, dropped: 0 })
  }
  clients[0].options.onCaption({ id: 'c1', text: '即时字幕', final: true, startMs: 200, endMs: 600 })
  const r1Snap = manager.getSnapshot().rooms.get('r1')!
  assert.equal(r1Snap.segments[0].text, '即时字幕')
  assert.equal(r1Snap.diagnostics.queuedCount, 0)
  assert.equal(r1Snap.diagnostics.arrivalToDisplayMs, 0)
  assert.equal(r1Snap.diagnostics.providerAudioLagMs, 400)

  // 2) BGM scene updates independently on the secondary lane without dropping raw captions.
  const r1Scene = sceneCallbacks.get(sources.get('r1')!)!
  r1Scene.options.onScores({ music: 0.9, singing: 0.01, speech: 0.01 })
  r1Scene.options.onScores({ music: 0.9, singing: 0.01, speech: 0.01 })
  r1Scene.options.onScores({ music: 0.9, singing: 0.01, speech: 0.01 })
  assert.equal(manager.getSnapshot().rooms.get('r1')?.scene.kind, 'music')
  assert.equal(manager.getSnapshot().rooms.get('r1')?.scene.musicOnlyConfirmed, true)

  clients[0].options.onCaption({ id: 'bgm-speech', text: '伴奏中的原话', final: true, startMs: 700, endMs: 900 })
  const segsWithBgm = manager.getSnapshot().rooms.get('r1')!.segments
  assert.deepEqual(
    formatVisibleCaptions(segsWithBgm, { maxLines: 2, wrapMode: 'balanced', applyFallbackFillerClean: false }).map(i => i.id),
    ['c1', 'bgm-speech'],
  )

  // 3) Manual displayOffsetMs delays captions in order and clears cleanly on pause/provider switch/reconnect.
  manager.sync({
    visibleRoomIds: ['r1', 'r2', 'r3'],
    focusedRoomId: 'r1',
    pinnedRoomIds: [],
    settings: { ...defaultCaptionSettings, providerId: 'qwen-asr', displayOffsetMs: 40 },
  })
  clients[0].options.onCaption({ id: 'd1', text: '延迟部分', final: false, startMs: 900, endMs: 950 })
  clients[0].options.onCaption({ id: 'd1', text: '延迟终稿', final: true, startMs: 900, endMs: 1000 })
  assert.equal(manager.getSnapshot().rooms.get('r1')?.diagnostics.queuedCount, 2)
  assert.equal(manager.getSnapshot().rooms.get('r1')?.segments.some(s => s.id === 'd1'), false)

  now += 50
  await new Promise(resolve => setTimeout(resolve, 60))
  const delayedSnap = manager.getSnapshot().rooms.get('r1')!
  assert.equal(delayedSnap.diagnostics.queuedCount, 0)
  assert.equal(delayedSnap.segments.find(s => s.id === 'd1')?.text, '延迟终稿')
  assert.equal(delayedSnap.segments.find(s => s.id === 'd1')?.lastInterimText, '延迟部分')
  assert.ok((delayedSnap.diagnostics.arrivalToDisplayMs ?? 0) >= 40)

  // Enqueue another delayed caption, then pause room -> must clear delay queue & room-local scene cleanly.
  clients[0].options.onCaption({ id: 'd2', text: '暂停后不应出现', final: true, startMs: 1000, endMs: 1000 })
  assert.equal(manager.getSnapshot().rooms.get('r1')?.diagnostics.queuedCount, 1)
  pausedRooms.add('r1')
  manager.sync({
    visibleRoomIds: ['r1', 'r2', 'r3'],
    focusedRoomId: 'r1',
    pinnedRoomIds: [],
    settings: { ...defaultCaptionSettings, providerId: 'qwen-asr', displayOffsetMs: 40 },
  })
  assert.equal(manager.getSnapshot().rooms.get('r1')?.phase, 'paused')
  assert.equal(manager.getSnapshot().rooms.get('r1')?.scene.kind, 'none')
  assert.equal(manager.getSnapshot().rooms.get('r1')?.diagnostics.queuedCount, 0)
  assert.equal(r1Scene.disposed, true)
  now += 100
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(manager.getSnapshot().rooms.get('r1')?.segments, [])

  // 4) maxSceneRooms cap in 'all' mode + detaching all scene taps when both music settings are off.
  pausedRooms.clear()
  manager.sync({
    visibleRoomIds: ['r1', 'r2', 'r3'],
    focusedRoomId: 'r1',
    pinnedRoomIds: [],
    settings: { ...defaultCaptionSettings, selectionMode: 'all', providerId: 'qwen-asr', showMusicLayer: true },
  })
  assert.equal(sceneCallbacks.size, 2, 'scene taps should be capped by maxSceneRooms=2')

  manager.sync({
    visibleRoomIds: ['r1', 'r2', 'r3'],
    focusedRoomId: 'r1',
    pinnedRoomIds: [],
    settings: { ...defaultCaptionSettings, selectionMode: 'all', providerId: 'qwen-asr', showMusicLayer: false },
  })
  assert.equal(sceneCallbacks.size, 0, 'scene taps should detach completely when music layer is off')

  manager.dispose()
})

test('caption CSS preserves 82% default opacity variable, low-bg legibility, and prefers-reduced-motion override for revisions', () => {
  const entry = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.match(entry, /@import ['"]\.\/styles\/captions\.css['"]/)
  const css = readFileSync(new URL('../src/styles/captions.css', import.meta.url), 'utf8')
  assert.match(css, /var\(--caption-bg-alpha,\s*0\.82\)/)
  assert.match(css, /\[data-caption-low-bg="true"\]\s+\.caption-box/)
  assert.match(css, /@keyframes\s+caption-revision-settle/)
  assert.match(css, /\.caption-revised-glyph\s*\{[\s\S]*animation:\s*caption-revision-settle/)
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.caption-revised-glyph\s*\{[\s\S]*animation:\s*none/)
})

function createMockAudioEnv() {
  const contexts: (AudioContextOptions | undefined)[] = []
  let state: AudioContextState = 'suspended'
  let suspendCalls = 0
  let nextIntervalId = 1
  const activeIntervals = new Set<number>()

  const fakeNode = () => ({
    fftSize: 0,
    smoothingTimeConstant: 0,
    gain: { value: 0, setTargetAtTime() {} },
    pan: { value: 0, setTargetAtTime() {} },
    connect<T>(dest: T) { return dest },
    disconnect() {},
    getFloatTimeDomainData() {},
    getFloatFrequencyData() {},
    getByteTimeDomainData() {},
  })

  class MockAudioContext {
    constructor(options?: AudioContextOptions) { contexts.push(options) }
    sampleRate = 48000
    currentTime = 1
    destination = fakeNode()
    get state() { return state }
    createDynamicsCompressor() { return fakeNode() }
    createAnalyser() { return fakeNode() }
    createGain() { return fakeNode() }
    createStereoPanner() { return fakeNode() }
    createMediaElementSource() { return fakeNode() }
    suspend() {
      suspendCalls++
      state = 'suspended'
      return Promise.resolve()
    }
    resume() {
      state = 'running'
      return Promise.resolve()
    }
  }

  const prevWindow = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = {
    AudioContext: MockAudioContext,
    setInterval: () => {
      const id = nextIntervalId++
      activeIntervals.add(id)
      return id
    },
    clearInterval: (id: number) => {
      activeIntervals.delete(id)
    },
  }

  const createVideo = () => ({
    paused: false,
    ended: false,
    readyState: 4,
    volume: 1,
    muted: true,
    dataset: {} as Record<string, string>,
  }) as unknown as HTMLVideoElement

  return {
    createVideo,
    contexts,
    get state() { return state },
    get suspendCalls() { return suspendCalls },
    get activeIntervalCount() { return activeIntervals.size },
    restore() {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
    },
  }
}

test('only Windows desktop requests playback buffering and unlock reuses the context', async () => {
  for (const [ua, desktop, expected] of [
    ['Windows NT 10.0', true, { latencyHint: 'playback' }],
    ['Windows NT 10.0', false, undefined],
    ['Macintosh', true, undefined],
  ] as const) {
    const env = createMockAudioEnv()
    try {
      Object.assign(window, { navigator: { userAgent: ua }, openvupDDDesktopAccount: desktop ? {} : undefined })
      const mixer = new Mixer()
      await mixer.unlock()
      await mixer.unlock()
      assert.deepEqual(env.contexts, [expected])
    } finally { env.restore() }
  }
})

test('Mixer and CaptionManager keep AudioContext unlocked when clearing rooms under mute, stop capture analysis, recover on re-add, and suspend on explicit disable', async () => {
  const env = createMockAudioEnv()
  let manager: CaptionManager | undefined
  try {
    const catalog: AsrProviderCatalog = {
      defaultProvider: 'qwen-asr',
      maxStreams: 2,
      providers: [{ id: 'qwen-asr', label: 'Qwen ASR', streaming: true, fillers: false }],
    }
    const mixer = new Mixer()
    const video1 = env.createVideo()
    const unregister1 = mixer.register('r1', video1)
    mixer.mix({ focus: 'r1', background: 0 }, 1, new Set(), false)

    let tapCreates = 0
    let tapDisposes = 0
    let clientCloses = 0
    manager = new CaptionManager(mixer, {
      fetchProviders: async () => catalog,
      buildStreamUrl: (p, f) => `ws://local/api/dd/asr/stream?provider=${p}&fillers=${f}`,
      tickIntervalMs: 5000,
      attachTap: () => {
        tapCreates++
        return {
          setSpeechBandFilter() {},
          dispose() { tapDisposes++ },
        }
      },
      attachSceneTap: () => ({ dispose() {} }),
      createStreamClient: () => ({
        sendPcm() { return true },
        retry() {},
        close() { clientCloses++ },
      }),
    })

    manager.sync({
      visibleRoomIds: ['r1'],
      focusedRoomId: 'r1',
      pinnedRoomIds: [],
      settings: { ...defaultCaptionSettings, providerId: 'qwen-asr' },
    })
    await manager.enable()
    await new Promise(resolve => setTimeout(resolve, 10))

    assert.equal(env.state, 'running')
    assert.equal(mixer.captionSource('r1').status, 'ready')
    assert.equal(video1.muted, false)
    assert.equal(tapCreates, 1)
    assert.equal(env.activeIntervalCount, 1)

    // Clear the last room while global audio is muted and captions remain enabled:
    // meter/ASR/tap stop via empty room set, but AudioContext stays unlocked.
    unregister1()
    manager.sync({
      visibleRoomIds: [],
      focusedRoomId: undefined,
      pinnedRoomIds: [],
      settings: { ...defaultCaptionSettings, providerId: 'qwen-asr' },
    })
    assert.equal(env.suspendCalls, 0)
    assert.equal(env.state, 'running')
    assert.equal(env.activeIntervalCount, 0)
    assert.equal(tapDisposes, 1)
    assert.equal(clientCloses, 1)

    // Re-add a room: captionSource is immediately ready (never stuck locked).
    const video2 = env.createVideo()
    const unregister2 = mixer.register('r2', video2)
    manager.sync({
      visibleRoomIds: ['r2'],
      focusedRoomId: 'r2',
      pinnedRoomIds: [],
      settings: { ...defaultCaptionSettings, providerId: 'qwen-asr' },
    })
    assert.equal(mixer.captionSource('r2').status, 'ready')
    assert.equal(video2.muted, false)
    assert.notEqual(manager.getSnapshot().rooms.get('r2')?.phase, 'locked')
    assert.equal(tapCreates, 2)
    assert.equal(env.activeIntervalCount, 1)

    // Explicit disable under global mute suspends AudioContext and re-mutes video.
    manager.disable()
    await Promise.resolve()
    assert.equal(env.suspendCalls, 1)
    assert.equal(env.state, 'suspended')
    assert.equal(env.activeIntervalCount, 0)
    assert.equal(video2.muted, true)

    // Re-enable with zero rooms, then explicit disable: still suspends cleanly.
    unregister2()
    manager.sync({
      visibleRoomIds: [],
      focusedRoomId: undefined,
      pinnedRoomIds: [],
      settings: { ...defaultCaptionSettings, providerId: 'qwen-asr' },
    })
    await manager.enable()
    assert.equal(env.state, 'running')
    manager.disable()
    await Promise.resolve()
    assert.equal(env.suspendCalls, 2)
    assert.equal(env.state, 'suspended')
  } finally {
    manager?.dispose()
    env.restore()
  }
})
