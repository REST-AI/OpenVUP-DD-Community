import assert from 'node:assert/strict'
import test from 'node:test'
import Hls from 'hls.js'
import { RoomMedia } from '../src/media.ts'
import type { MediaSnapshot } from '../src/media.ts'

const source = 'https://example.test/live/master.m3u8'

class NativeVideo extends EventTarget {
  src = ''
  paused = true
  currentTime = 0
  readyState = 1
  seekable = { length: 0, start: () => 0, end: () => 0 }
  supported = true
  error: MediaError | null = null
  playAttempts = 0
  disallowFirstPlay = false
  loadCalls = 0

  canPlayType(mime: string) {
    return this.supported && mime === 'application/vnd.apple.mpegurl' ? 'maybe' : ''
  }

  async play() {
    this.playAttempts += 1
    if (this.disallowFirstPlay && this.playAttempts === 1) {
      throw new DOMException('Autoplay blocked', 'NotAllowedError')
    }
    this.paused = false
    this.dispatchEvent(new Event('playing'))
  }

  pause() {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }

  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }

  load() {
    this.loadCalls += 1
  }
}

function setup(video: NativeVideo) {
  const snapshots: MediaSnapshot[] = []
  const media = new RoomMedia(video as unknown as HTMLVideoElement, source, (snapshot) => snapshots.push(snapshot))
  return { media, snapshots }
}

test('native HLS reports no exact quality and autoplay can be retried', async () => {
  const video = new NativeVideo()
  video.disallowFirstPlay = true
  const { media, snapshots } = setup(video)
  await Promise.resolve()
  assert.equal(video.src, source)
  assert.deepEqual(snapshots.at(-1), { state: 'loading', levels: [], activeLevel: null, native: true })

  media.setQuality(2)
  await media.play()
  assert.equal(snapshots.at(-1)?.state, 'paused')
  assert.equal(snapshots.at(-1)?.error, undefined)
  await media.play()
  assert.equal(snapshots.at(-1)?.state, 'playing')
  assert.equal(snapshots.at(-1)?.activeLevel, null)

  video.dispatchEvent(new Event('waiting'))
  assert.equal(snapshots.at(-1)?.state, 'buffering')
  video.dispatchEvent(new Event('playing'))
  assert.equal(snapshots.at(-1)?.state, 'playing')
  media.dispose()
})

test('dispose detaches the source and ignores events and subsequent play requests', async () => {
  const video = new NativeVideo()
  const { media, snapshots } = setup(video)
  await media.play()
  const snapshotCount = snapshots.length
  media.dispose()
  media.dispose()
  video.dispatchEvent(new Event('error'))
  await media.play()
  assert.equal(video.src, '')
  assert.equal(video.loadCalls, 1)
  assert.equal(video.paused, true)
  assert.equal(video.playAttempts, 1)
  assert.equal(snapshots.length, snapshotCount)
})

test('a late play rejection from a disposed generation cannot overwrite the replacement snapshot', async () => {
  const snapshots: MediaSnapshot[] = []
  const publish = (next: MediaSnapshot) => snapshots.push(next)
  const oldVideo = new NativeVideo()
  let rejectOld!: (reason: Error) => void
  oldVideo.play = () => new Promise<void>((_resolve, reject) => { rejectOld = reject })
  const old = new RoomMedia(oldVideo as unknown as HTMLVideoElement, source, publish)
  const pending = old.play()
  old.dispose()

  const replacement = new RoomMedia(new NativeVideo() as unknown as HTMLVideoElement, source, publish)
  try {
    await replacement.play()
    assert.equal(snapshots.at(-1)?.state, 'playing')
    const count = snapshots.length
    rejectOld(new DOMException('Superseded play request', 'NotAllowedError'))
    await pending
    assert.equal(snapshots.length, count)
  } finally {
    replacement.dispose()
  }
})

test('foreground recovery resumes browser-paused media while preserving an explicit pause', async () => {
  const video = new NativeVideo()
  const { media } = setup(video)
  await media.play()
  video.pause()
  video.seekable = { length: 1, start: () => 100, end: () => 120 }
  media.resumeLive()
  assert.equal(video.paused, false)
  assert.equal(video.playAttempts, 2)
  assert.equal(video.currentTime, 117)
  media.pause()
  media.resumeLive()
  assert.equal(video.paused, true)
  assert.equal(video.playAttempts, 2)
  media.dispose()
})

test('an engine without HLS support reports an error without loading the source', async () => {
  const video = new NativeVideo()
  video.supported = false
  const { media, snapshots } = setup(video)
  await Promise.resolve()
  assert.equal(snapshots.at(-1)?.state, 'error')
  assert.equal(snapshots.at(-1)?.native, false)
  await media.play()
  assert.equal(video.src, '')
  assert.equal(video.playAttempts, 0)
  media.dispose()
})

test('a soft recovery catches a stalled native player up without changing its source or overriding pause', async () => {
  const video = new NativeVideo()
  const { media } = setup(video)
  await media.play()
  video.seekable = { length: 1, start: () => 0, end: () => 12 }
  video.currentTime = 5
  video.dispatchEvent(new Event('waiting'))
  media.resumeLive(true)
  assert.equal(video.currentTime, 9)
  assert.equal(video.src, source)
  assert.equal(video.loadCalls, 0)
  media.pause()
  video.currentTime = 3
  media.resumeLive(true)
  assert.equal(video.currentTime, 3)
  assert.ok(video.paused)
  media.dispose()
})

test('late waiting and playing events cannot clear a fatal network error', async () => {
  const video = new NativeVideo()
  const { media, snapshots } = setup(video)
  await media.play()
  video.error = { code: 2 } as MediaError
  video.dispatchEvent(new Event('error'))
  video.dispatchEvent(new Event('waiting'))
  video.dispatchEvent(new Event('playing'))
  assert.equal(snapshots.at(-1)?.state, 'error')
  assert.equal(snapshots.at(-1)?.failure, 'network')
  media.dispose()
})

test('only new buffered video releases a quality slot and only playback updates the active label', t => {
  // Use the real Hls event registry, without its network or MSE controllers.
  // RoomMedia adds its listeners after the controllers are constructed.
  let engine!: Hls
  t.mock.method(Hls, 'isSupported', () => true)
  t.mock.method(Hls.prototype, 'attachMedia', function (this: Hls) { engine = this })
  t.mock.method(Hls.prototype, 'loadSource', () => {})
  t.mock.method(Hls.prototype, 'startLoad', () => {})
  const video = new NativeVideo()
  const { media, snapshots } = setup(video)
  try {
    Object.defineProperties(engine, {
      startLevel: { writable: true, value: -1 },
      loadLevel: { writable: true, value: -1 },
      manualLevel: { get: () => engine.loadLevel },
    })
    const parsed = engine.listeners(Hls.Events.MANIFEST_PARSED).at(-1)!
    const switched = engine.listeners(Hls.Events.LEVEL_SWITCHED).at(-1)!
    const buffered = engine.listeners(Hls.Events.FRAG_BUFFERED).at(-1)!
    const send = (level: number, patch = {}, start = performance.now(), aborted = false, part: object | null = null) => {
      const frag = { type: 'main', level, sn: 4, elementaryStreams: { video: {} }, ...patch }
      Reflect.apply(buffered, engine, [Hls.Events.FRAG_BUFFERED, { frag, part, stats: { aborted, loading: { start } } }])
    }
    Reflect.apply(parsed, engine, [Hls.Events.MANIFEST_PARSED, { levels: [360, 720, 1080].map(height => ({ height })) }])
    let now = 100
    t.mock.method(performance, 'now', () => now)
    const freed: number[] = []
    media.setQuality(2, () => freed.push(2))
    send(2)
    Reflect.apply(switched, engine, [Hls.Events.LEVEL_SWITCHED, { level: 2 }])
    assert.equal(snapshots.at(-1)?.activeLevel, 2)
    media.setQuality(0, () => freed.push(0))
    send(0, { type: 'audio' })
    send(0, { type: 'subtitle' })
    send(0, { sn: 'initSegment' })
    send(0, { gap: true })
    send(0, { elementaryStreams: { audio: {} } })
    send(0, {}, 0)
    send(0, {}, performance.now(), true)
    send(1)
    assert.equal(freed.length, 0)
    send(0)
    send(0)
    assert.deepEqual(freed, [0])
    assert.equal(snapshots.at(-1)?.activeLevel, 2)
    Reflect.apply(switched, engine, [Hls.Events.LEVEL_SWITCHED, { level: 0 }])
    assert.equal(snapshots.at(-1)?.activeLevel, 0)
    media.setQuality(1, () => freed.push(1))
    media.setQuality(2, () => freed.push(2))
    send(1)
    send(2, {}, performance.now(), false, { gap: true })
    assert.deepEqual(freed, [0])
    send(2, {}, performance.now(), false, { elementaryStreams: { audiovideo: {} } })
    assert.deepEqual(freed, [0, 2])
    // An older A packet must not finish the second A in an A → B → A switch.
    media.setQuality(0, () => freed.push(0))
    const firstA = ++now
    media.setQuality(1, () => freed.push(1))
    now++
    media.setQuality(0, () => freed.push(0))
    send(0, {}, firstA)
    assert.deepEqual(freed, [0, 2])
    send(0)
    assert.deepEqual(freed, [0, 2, 0])
    media.setQuality(1, () => freed.push(1))
    video.error = { code: 2 } as MediaError
    video.dispatchEvent(new Event('error'))
    send(1)
    assert.equal(snapshots.at(-1)?.state, 'error')
    assert.deepEqual(freed, [0, 2, 0])
    media.dispose()
    send(1)
    assert.deepEqual(freed, [0, 2, 0])
  } finally {
    media.dispose()
  }
})
