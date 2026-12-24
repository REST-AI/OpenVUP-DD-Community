import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {
  attachDesktopVideoSurface,
  computeSurfaceSize,
  MAX_SURFACE_EDGE,
  MAX_SURFACE_PIXELS,
  shouldUseMacDesktopVideoSurface,
  type DesktopVideoSurfaceEnv,
} from '../src/desktop-video-surface.ts'
import { RoomMedia } from '../src/media.ts'

const MAC_WKWEBVIEW_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'
const WINDOWS_WEBVIEW2_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0'
const MAC_SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15'
const MAC_CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

function makeEnv(overrides: Partial<NonNullable<DesktopVideoSurfaceEnv['window']>> = {}): DesktopVideoSurfaceEnv {
  const win: NonNullable<DesktopVideoSurfaceEnv['window']> = {
    location: { search: '' },
    navigator: {
      userAgent: MAC_WKWEBVIEW_UA,
      platform: 'MacIntel',
      maxTouchPoints: 0,
    },
    __TAURI_INTERNALS__: { invoke: () => Promise.resolve(null) },
    ...overrides,
  }
  if (!('top' in overrides)) win.top = win
  return { window: win }
}

class FakeNode extends EventTarget {
  parentNode: FakeContainer | null = null
  parentElement: FakeContainer | null = null
  ownerDocument: FakeDocument | null = null
  isConnected = true
  style: Record<string, string> = {}
  attributes = new Map<string, string>()

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const index = this.parentNode.children.indexOf(this)
    return index >= 0 ? (this.parentNode.children[index + 1] ?? null) : null
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const index = this.parentNode.children.indexOf(this)
    return index > 0 ? (this.parentNode.children[index - 1] ?? null) : null
  }

  remove() {
    if (!this.parentNode) return
    const index = this.parentNode.children.indexOf(this)
    if (index >= 0) this.parentNode.children.splice(index, 1)
    this.parentNode = null
    this.parentElement = null
    this.isConnected = false
  }
}

class FakeContainer extends FakeNode {
  children: FakeNode[] = []
  clientWidth = 640
  clientHeight = 360

  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode) node.remove()
    this.children.push(node)
    node.parentNode = this
    node.parentElement = this
    node.isConnected = this.isConnected
    return node
  }

  insertBefore<T extends FakeNode>(node: T, before: FakeNode | null): T {
    if (node.parentNode) node.remove()
    const index = before ? this.children.indexOf(before) : -1
    if (index >= 0) this.children.splice(index, 0, node)
    else this.children.push(node)
    node.parentNode = this
    node.parentElement = this
    node.isConnected = this.isConnected
    return node
  }
}

class FakeCanvas extends FakeNode {
  width = 300
  height = 150
  draws: Array<{ source: unknown; x: number; y: number; w: number; h: number }> = []
  ctx = {
    drawImage: (source: unknown, x: number, y: number, w: number, h: number) => {
      this.draws.push({ source, x, y, w, h })
    },
    getImageData: () => {
      throw new Error('Surface must never read back canvas pixels')
    },
  }

  getContext(type: string) {
    return type === '2d' ? this.ctx : null
  }
}

class FakeVideo extends FakeNode {
  src = ''
  paused = true
  ended = false
  currentTime = 0
  readyState = 0
  videoWidth = 0
  videoHeight = 0
  clientWidth = 640
  clientHeight = 360
  totalVideoFrames = 0
  seekable = { length: 0, start: () => 0, end: () => 0 }
  error: MediaError | null = null

  private nextVfcId = 1
  pendingVfc = new Map<number, () => void>()
  cancelledVfc: number[] = []
  enableVfc = true

  get requestVideoFrameCallback() {
    if (!this.enableVfc) return undefined
    return (cb: () => void) => {
      const id = this.nextVfcId++
      this.pendingVfc.set(id, cb)
      return id
    }
  }

  cancelVideoFrameCallback(id: number) {
    this.cancelledVfc.push(id)
    this.pendingVfc.delete(id)
  }

  flushVfc() {
    const entries = [...this.pendingVfc.entries()]
    this.pendingVfc.clear()
    for (const [, cb] of entries) cb()
  }

  getVideoPlaybackQuality() {
    return { totalVideoFrames: this.totalVideoFrames, droppedVideoFrames: 0 }
  }

  canPlayType(mime: string) {
    return mime === 'application/vnd.apple.mpegurl' ? 'maybe' : ''
  }

  async play() {
    this.paused = false
    this.dispatchEvent(new Event('play'))
    this.dispatchEvent(new Event('playing'))
  }

  pause() {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }

  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }

  load() {}
}

class FakeDocument extends EventTarget {
  hidden = false
  defaultView: FakeWindow
  createdCanvases: FakeCanvas[] = []

  constructor(view: FakeWindow) {
    super()
    this.defaultView = view
  }

  createElement(tag: string) {
    assert.equal(tag, 'canvas')
    const canvas = new FakeCanvas()
    canvas.ownerDocument = this
    this.createdCanvases.push(canvas)
    return canvas
  }
}

class FakeWindow extends EventTarget {
  top: unknown = this
  location = { search: '' }
  navigator: NonNullable<DesktopVideoSurfaceEnv['window']>['navigator'] = {
    userAgent: MAC_WKWEBVIEW_UA,
    platform: 'MacIntel',
    maxTouchPoints: 0,
  }
  __TAURI_INTERNALS__?: { invoke?: unknown } = { invoke: () => Promise.resolve(null) }
  openvupDDDesktopAccount?: { status?: unknown; playback?: unknown }
  devicePixelRatio = 1

  private nextRafId = 1
  pendingRaf = new Map<number, () => void>()
  resizeCallbacks: Array<(entries: Array<{ contentRect: { width: number; height: number } }>) => void> = []
  resizeDisconnected = 0
  intersectionCallbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = []
  intersectionDisconnected = 0
  dprListeners = new Set<() => void>()

  ResizeObserver = class {
    private readonly cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void
    private readonly owner: FakeWindow
    constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
      this.cb = cb
      this.owner = FakeWindow.current!
      this.owner.resizeCallbacks.push(cb)
    }
    observe() {}
    disconnect() {
      this.owner.resizeDisconnected++
      const idx = this.owner.resizeCallbacks.indexOf(this.cb)
      if (idx >= 0) this.owner.resizeCallbacks.splice(idx, 1)
    }
  }

  IntersectionObserver = class {
    private readonly cb: (entries: Array<{ isIntersecting: boolean }>) => void
    private readonly owner: FakeWindow
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      this.cb = cb
      this.owner = FakeWindow.current!
      this.owner.intersectionCallbacks.push(cb)
    }
    observe() {}
    disconnect() {
      this.owner.intersectionDisconnected++
      const idx = this.owner.intersectionCallbacks.indexOf(this.cb)
      if (idx >= 0) this.owner.intersectionCallbacks.splice(idx, 1)
    }
  }

  static current: FakeWindow | null = null

  requestAnimationFrame = (cb: () => void) => {
    const id = this.nextRafId++
    this.pendingRaf.set(id, cb)
    return id
  }

  cancelAnimationFrame = (id: number) => {
    this.pendingRaf.delete(id)
  }

  flushRaf() {
    const entries = [...this.pendingRaf.entries()]
    this.pendingRaf.clear()
    for (const [, cb] of entries) cb()
  }

  matchMedia = () => ({
    addEventListener: (_type: string, fn: () => void) => this.dprListeners.add(fn),
    removeEventListener: (_type: string, fn: () => void) => this.dprListeners.delete(fn),
  })

  emitResize(width: number, height: number) {
    for (const cb of [...this.resizeCallbacks]) {
      cb([{ contentRect: { width, height } }])
    }
  }

  emitIntersection(isIntersecting: boolean) {
    for (const cb of [...this.intersectionCallbacks]) {
      cb([{ isIntersecting }])
    }
  }

  emitDpr(nextDpr: number) {
    this.devicePixelRatio = nextDpr
    for (const fn of [...this.dprListeners]) fn()
  }
}

function createStageFixture() {
  const win = new FakeWindow()
  FakeWindow.current = win
  const doc = new FakeDocument(win)
  const stage = new FakeContainer()
  stage.ownerDocument = doc
  const video = new FakeVideo()
  video.ownerDocument = doc
  const target = new FakeNode()
  target.ownerDocument = doc
  stage.appendChild(video)
  stage.appendChild(target)
  return { win, doc, stage, video, target }
}

function installGlobalWindow(t: TestContext, win: FakeWindow, doc: FakeDocument) {
  const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator })
  Object.defineProperty(globalThis, 'location', { configurable: true, value: win.location })
  t.after(() => {
    FakeWindow.current = null
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
    restore('window', origWin)
    restore('document', origDoc)
    restore('navigator', origNav)
    restore('location', origLoc)
  })
}

test('shouldUseMacDesktopVideoSurface enables only on macOS DD native main workbench', () => {
  assert.equal(shouldUseMacDesktopVideoSurface(makeEnv()), true)
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      __TAURI_INTERNALS__: undefined,
      openvupDDDesktopAccount: { status: () => {}, playback: () => {} },
    })),
    true,
  )

  // Windows DD desktop (WebView2) stays video-only.
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      navigator: { userAgent: WINDOWS_WEBVIEW2_UA, platform: 'Win32', maxTouchPoints: 0 },
    })),
    false,
  )

  // Normal macOS Safari and Chrome (no native bridge) stay video-only.
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      __TAURI_INTERNALS__: undefined,
      openvupDDDesktopAccount: undefined,
      navigator: { userAgent: MAC_SAFARI_UA, platform: 'MacIntel', maxTouchPoints: 0 },
    })),
    false,
  )
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      __TAURI_INTERNALS__: undefined,
      openvupDDDesktopAccount: undefined,
      navigator: { userAgent: MAC_CHROME_UA, platform: 'MacIntel', maxTouchPoints: 0 },
    })),
    false,
  )
  // Chromium on macOS even with synthetic bridge stays video-only.
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      navigator: { userAgent: MAC_CHROME_UA, platform: 'MacIntel', maxTouchPoints: 0 },
    })),
    false,
  )

  // iPadOS (both desktop-class MacIntel UA with touch points and explicit iPad UA) and iPhone stay video-only.
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      navigator: { userAgent: MAC_WKWEBVIEW_UA, platform: 'MacIntel', maxTouchPoints: 5 },
    })),
    false,
  )
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15', platform: 'iPad', maxTouchPoints: 5 },
    })),
    false,
  )
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15', platform: 'iPhone', maxTouchPoints: 5 },
    })),
    false,
  )

  // Linux, iframe, danmaku popout, and Node SSR stay video-only.
  assert.equal(
    shouldUseMacDesktopVideoSurface(makeEnv({
      navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15', platform: 'Linux x86_64', maxTouchPoints: 0 },
    })),
    false,
  )
  assert.equal(shouldUseMacDesktopVideoSurface(makeEnv({ top: {} })), false)
  assert.equal(shouldUseMacDesktopVideoSurface(makeEnv({ location: { search: '?view=danmaku' } })), false)
  assert.equal(shouldUseMacDesktopVideoSurface({ window: undefined }), false)
})

test('computeSurfaceSize caps to visible retina pixels, native resolution, and upper bounds while preserving aspect ratio', () => {
  assert.deepEqual(computeSurfaceSize(1280, 720, 480, 270, 1), { width: 480, height: 270 })
  assert.deepEqual(computeSurfaceSize(1280, 720, 480, 270, 2), { width: 960, height: 540 })
  // Never upscales past intrinsic video size even on large Retina tiles.
  assert.deepEqual(computeSurfaceSize(1280, 720, 1600, 900, 2), { width: 1280, height: 720 })
  // Caps 4K video to MAX_SURFACE_EDGE / MAX_SURFACE_PIXELS.
  const capped4k = computeSurfaceSize(3840, 2160, 1800, 1000, 2)
  assert.deepEqual(capped4k, { width: 1920, height: 1080 })
  assert.ok(capped4k!.width <= MAX_SURFACE_EDGE && capped4k!.width * capped4k!.height <= MAX_SURFACE_PIXELS)
  // Portrait stream in landscape tile keeps exact 9:16 aspect ratio.
  assert.deepEqual(computeSurfaceSize(720, 1280, 640, 360, 2), { width: 405, height: 720 })
  // Collapsed/empty inputs return null.
  assert.equal(computeSurfaceSize(0, 720, 640, 360, 2), null)
  assert.equal(computeSurfaceSize(1280, 720, 0, 360, 2), null)
})

test('desktop surface mounts after video before controls, uses rVFC, preserves paused last frame, handles resize/DPR/hidden/dispose', () => {
  const { win, doc, stage, video, target } = createStageFixture()
  win.devicePixelRatio = 2
  video.clientWidth = 480
  video.clientHeight = 270

  const surface = attachDesktopVideoSurface(video as unknown as HTMLVideoElement, { env: { window: win } })
  assert.ok(surface)
  const canvas = doc.createdCanvases[0]
  assert.ok(canvas)

  // Placed directly after <video> and before .video-target overlay.
  assert.deepEqual(stage.children, [video, canvas, target])
  assert.equal(canvas.getAttribute('aria-hidden'), 'true')
  assert.equal(canvas.style.position, 'absolute')
  assert.equal(canvas.style.inset, '0')
  assert.equal(canvas.style.objectFit, 'contain')
  assert.equal(canvas.style.pointerEvents, 'none')
  assert.equal(canvas.style.visibility, 'hidden')

  // First decoded frame makes canvas visible at Retina visible pixels (960x540).
  video.readyState = 4
  video.videoWidth = 1280
  video.videoHeight = 720
  video.paused = false
  video.currentTime = 1.0
  video.totalVideoFrames = 1
  video.dispatchEvent(new Event('playing'))

  assert.equal(canvas.style.visibility, 'visible')
  assert.equal(canvas.width, 960)
  assert.equal(canvas.height, 540)
  assert.equal(canvas.draws.length, 1)
  assert.equal(video.pendingVfc.size, 1)
  assert.equal(win.pendingRaf.size, 0)

  // Next video frame arrives via rVFC without reallocating canvas.
  video.currentTime = 1.033
  video.totalVideoFrames = 2
  video.flushVfc()
  assert.equal(canvas.draws.length, 2)
  assert.equal(video.pendingVfc.size, 1)

  // Pausing stops rVFC loop and draws the last frame while staying visible.
  video.paused = true
  video.dispatchEvent(new Event('pause'))
  assert.equal(video.pendingVfc.size, 0)
  assert.equal(canvas.style.visibility, 'visible')
  assert.equal(canvas.draws.length, 3)

  // Resizing while paused redraws the paused last frame at the new size (capped to 1280x720).
  win.emitResize(900, 506)
  win.flushRaf()
  assert.equal(canvas.width, 1280)
  assert.equal(canvas.height, 720)
  assert.equal(canvas.draws.length, 4)

  // Switching to 1x monitor updates canvas resolution on paused frame too.
  win.emitResize(480, 270)
  win.flushRaf()
  assert.equal(canvas.width, 960)
  win.emitDpr(1)
  win.flushRaf()
  assert.equal(canvas.width, 480)
  assert.equal(canvas.height, 270)

  // Resume playback, then hide document and verify loop stops and recovers on foreground.
  video.paused = false
  video.dispatchEvent(new Event('playing'))
  assert.equal(video.pendingVfc.size, 1)

  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(video.pendingVfc.size, 0)

  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(video.pendingVfc.size, 1)
  win.flushRaf()

  // Offscreen intersection and 0x0 collapse pause painting and recover when visible again.
  win.emitIntersection(false)
  assert.equal(video.pendingVfc.size, 0)
  win.emitIntersection(true)
  assert.equal(video.pendingVfc.size, 1)

  win.emitResize(0, 0)
  assert.equal(video.pendingVfc.size, 0)
  win.emitResize(480, 270)
  assert.equal(video.pendingVfc.size, 1)

  // Emptied hides canvas and releases backing store.
  video.dispatchEvent(new Event('emptied'))
  assert.equal(canvas.style.visibility, 'hidden')
  assert.equal(canvas.width, 0)
  assert.equal(canvas.height, 0)

  // Dispose removes canvas, disconnects observers, and is idempotent.
  surface.dispose()
  surface.dispose()
  assert.deepEqual(stage.children, [video, target])
  assert.equal(win.resizeDisconnected, 1)
  assert.equal(win.intersectionDisconnected, 1)
  assert.equal(win.dprListeners.size, 0)
})

test('falls back to rAF if requestVideoFrameCallback stalls while video clock advances', () => {
  const { win, doc, video } = createStageFixture()
  let clock = 1000
  const surface = attachDesktopVideoSurface(video as unknown as HTMLVideoElement, {
    env: { window: win },
    vfcStallMs: 500,
    now: () => clock,
  })
  assert.ok(surface)
  const canvas = doc.createdCanvases[0]

  video.readyState = 4
  video.videoWidth = 1280
  video.videoHeight = 720
  video.paused = false
  video.currentTime = 1.0
  video.dispatchEvent(new Event('playing'))
  assert.equal(video.pendingVfc.size, 1)
  assert.equal(canvas.draws.length, 1)

  // Video advances for 600ms without rVFC firing -> timeupdate switches to rAF fallback.
  clock += 600
  video.currentTime = 1.6
  video.dispatchEvent(new Event('timeupdate'))
  assert.equal(video.pendingVfc.size, 0)
  assert.equal(canvas.draws.length, 2)
  assert.equal(win.pendingRaf.size, 1)

  // rAF skips redundant draws when frame has not changed, and draws when currentTime advances.
  win.flushRaf()
  assert.equal(canvas.draws.length, 2)
  video.currentTime = 1.633
  win.flushRaf()
  assert.equal(canvas.draws.length, 3)

  surface.dispose()
})

test('RoomMedia attaches surface on macOS native workbench and leaves non-macOS video-only', async (t) => {
  const { win, doc, stage, video, target } = createStageFixture()
  installGlobalWindow(t, win, doc)

  const media = new RoomMedia(video as unknown as HTMLVideoElement, 'https://example.test/live/master.m3u8', () => {})
  assert.equal(doc.createdCanvases.length, 1)
  assert.equal(stage.children.length, 3)
  assert.equal(stage.children[1], doc.createdCanvases[0])
  assert.equal(stage.children[2], target)

  media.dispose()
  assert.deepEqual(stage.children, [video, target])

  // Switch to Windows WebView2 -> RoomMedia must remain strictly video-only.
  win.navigator = { userAgent: WINDOWS_WEBVIEW2_UA, platform: 'Win32', maxTouchPoints: 0 }
  const winMedia = new RoomMedia(video as unknown as HTMLVideoElement, 'https://example.test/live/master.m3u8', () => {})
  assert.equal(doc.createdCanvases.length, 1)
  assert.deepEqual(stage.children, [video, target])
  winMedia.dispose()
})
