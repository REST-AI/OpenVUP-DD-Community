export const MAX_SURFACE_EDGE = 1920
export const MAX_SURFACE_PIXELS = 1920 * 1080

export interface DesktopVideoSurfaceSize {
  width: number
  height: number
}

export interface DesktopVideoSurfaceEnv {
  window?: {
    top?: unknown
    location?: { search?: string }
    navigator?: {
      userAgent?: string
      platform?: string
      maxTouchPoints?: number
      userAgentData?: { platform?: string; mobile?: boolean }
    }
    __TAURI_INTERNALS__?: { invoke?: unknown }
    openvupDDDesktopAccount?: { status?: unknown; playback?: unknown }
  }
}

export interface DesktopVideoSurfaceOptions {
  env?: DesktopVideoSurfaceEnv
  maxEdge?: number
  maxPixels?: number
  vfcStallMs?: number
  now?: () => number
}

type VideoFrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: () => void) => number
  cancelVideoFrameCallback?: (handle: number) => void
}

type SurfaceNavigator = {
  userAgent?: string
  platform?: string
  maxTouchPoints?: number
  userAgentData?: { platform?: string; mobile?: boolean }
}

type SurfaceWindow = Window & {
  __TAURI_INTERNALS__?: { invoke?: unknown }
  openvupDDDesktopAccount?: { status?: unknown; playback?: unknown }
  ResizeObserver?: typeof ResizeObserver
  IntersectionObserver?: typeof IntersectionObserver
}

const activeSurfaces = new WeakMap<HTMLVideoElement, DesktopVideoSurface>()

function hasDesktopNativeBridge(win: NonNullable<DesktopVideoSurfaceEnv['window']>): boolean {
  if (win.top !== undefined && win.top !== win) return false
  const search = win.location?.search ?? (typeof location !== 'undefined' ? location.search : '')
  if (typeof search === 'string' && new URLSearchParams(search).get('view') === 'danmaku') {
    return false
  }
  if (typeof win.__TAURI_INTERNALS__?.invoke === 'function') return true
  const account = win.openvupDDDesktopAccount
  return Boolean(
    account
    && typeof account.status === 'function'
    && typeof account.playback === 'function',
  )
}

export function shouldUseMacDesktopVideoSurface(env?: DesktopVideoSurfaceEnv): boolean {
  const win = env && 'window' in env
    ? env.window
    : (typeof window !== 'undefined' ? (window as unknown as SurfaceWindow) : undefined)
  if (!win || !hasDesktopNativeBridge(win)) return false

  const nav = (win.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)) as SurfaceNavigator | undefined
  if (!nav) return false

  // iPadOS desktop-class Safari/WKWebView reports MacIntel + Macintosh UA but exposes multi-touch.
  if (typeof nav.maxTouchPoints === 'number' && nav.maxTouchPoints > 1) return false
  if (nav.userAgentData?.mobile === true) return false

  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : ''
  const platform = typeof nav.platform === 'string' ? nav.platform : ''
  const uadPlatform = typeof nav.userAgentData?.platform === 'string' ? nav.userAgentData.platform : ''

  if (uadPlatform && !/^mac/i.test(uadPlatform)) return false
  if (platform && !/^mac/i.test(platform)) return false
  if (/iPad|iPhone|iPod|Windows|Win32|Win64|Android|Linux|CrOS/i.test(ua)) return false

  const isMac = /^mac/i.test(platform) || /^mac/i.test(uadPlatform) || /Macintosh|Mac OS X/i.test(ua)
  if (!isMac) return false

  // macOS DD workbench runs inside WKWebView (AppleWebKit without Chromium/Gecko tokens).
  return /AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|FxiOS|Firefox|OPR|OPT/i.test(ua)
}

export function computeSurfaceSize(
  videoWidth: number,
  videoHeight: number,
  boxWidth: number,
  boxHeight: number,
  devicePixelRatio = 1,
  maxEdge = MAX_SURFACE_EDGE,
  maxPixels = MAX_SURFACE_PIXELS,
): DesktopVideoSurfaceSize | null {
  if (
    !Number.isFinite(videoWidth) || !Number.isFinite(videoHeight)
    || !Number.isFinite(boxWidth) || !Number.isFinite(boxHeight)
    || videoWidth <= 0 || videoHeight <= 0 || boxWidth <= 0 || boxHeight <= 0
  ) {
    return null
  }

  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const availW = boxWidth * dpr
  const availH = boxHeight * dpr

  const fitScale = Math.min(availW / videoWidth, availH / videoHeight, 1)
  const edgeScale = Math.min(maxEdge / videoWidth, maxEdge / videoHeight)
  const pixelScale = Math.sqrt(maxPixels / (videoWidth * videoHeight))
  const scale = Math.min(fitScale, edgeScale, pixelScale)
  if (!(scale > 0)) return null

  let width = Math.max(1, Math.min(maxEdge, Math.round(videoWidth * scale)))
  let height = Math.max(1, Math.min(maxEdge, Math.round(videoHeight * scale)))
  if (width * height > maxPixels) {
    width = Math.max(1, Math.min(maxEdge, Math.floor(videoWidth * scale)))
    height = Math.max(1, Math.min(maxEdge, Math.floor(videoHeight * scale)))
  }

  return { width, height }
}

export class DesktopVideoSurface {
  readonly canvas: HTMLCanvasElement
  private readonly video: VideoFrameCallbackVideo
  private readonly ctx: CanvasRenderingContext2D
  private readonly maxEdge: number
  private readonly maxPixels: number
  private readonly vfcStallMs: number
  private readonly now: () => number
  private readonly win: SurfaceWindow | null
  private readonly doc: Document | null

  private disposed = false
  private hasFrame = false
  private needsRedraw = true
  private vfcId: number | null = null
  private rafId: number | null = null
  private redrawRafId: number | null = null
  private vfcArmedAt = 0
  private lastVfcAt = 0
  private vfcFallback = false
  private lastDrawnTime = Number.NaN
  private lastDrawnFrames: number | null = null
  private boxWidth = 0
  private boxHeight = 0
  private collapsed = false
  private inViewport = true
  private resizeObserver: ResizeObserver | null = null
  private intersectionObserver: IntersectionObserver | null = null
  private dprQuery: MediaQueryList | null = null

  constructor(
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    ctx: CanvasRenderingContext2D,
    options: DesktopVideoSurfaceOptions = {},
  ) {
    this.video = video as VideoFrameCallbackVideo
    this.canvas = canvas
    this.ctx = ctx
    this.maxEdge = options.maxEdge ?? MAX_SURFACE_EDGE
    this.maxPixels = options.maxPixels ?? MAX_SURFACE_PIXELS
    this.vfcStallMs = options.vfcStallMs ?? 500
    this.now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
    this.doc = video.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    this.win = (this.doc?.defaultView ?? (typeof window !== 'undefined' ? window : null)) as SurfaceWindow | null

    this.configureCanvas()
    this.mountCanvas()
    const initialBox = this.readBoxFromDom()
    this.boxWidth = initialBox.width
    this.boxHeight = initialBox.height
    this.bindObservers()
    this.bindEvents()

    if (this.video.readyState >= 2 && this.video.videoWidth > 0 && this.video.videoHeight > 0) {
      this.drawFrame()
    }
    this.ensureLoop()
  }

  sync(): void {
    if (this.disposed) return
    this.mountCanvas()
    this.updateBoxFromDom()
    this.needsRedraw = true
    this.scheduleSingleDraw()
    this.ensureLoop()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    this.stopLoop()
    this.cancelSingleDraw()

    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    this.intersectionObserver?.disconnect()
    this.intersectionObserver = null
    this.dprQuery?.removeEventListener?.('change', this.onDprChange)
    this.dprQuery = null

    for (const [name, handler] of this.videoEvents) {
      this.video.removeEventListener(name, handler)
    }
    this.doc?.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.win?.removeEventListener('resize', this.onWindowResize)

    if (activeSurfaces.get(this.video) === this) {
      activeSurfaces.delete(this.video)
    }

    this.canvas.width = 0
    this.canvas.height = 0
    this.canvas.remove()
  }

  private configureCanvas(): void {
    this.canvas.setAttribute('aria-hidden', 'true')
    this.canvas.setAttribute('data-desktop-video-surface', 'macos')
    const { style } = this.canvas
    style.display = 'block'
    style.position = 'absolute'
    style.inset = '0'
    style.width = '100%'
    style.height = '100%'
    style.objectFit = 'contain'
    style.pointerEvents = 'none'
    style.visibility = 'hidden'
  }

  private mountCanvas(): void {
    const parent = this.video.parentNode
    if (!parent) return
    if (this.canvas.parentNode !== parent || this.canvas.previousSibling !== this.video) {
      parent.insertBefore(this.canvas, this.video.nextSibling)
    }
  }

  private bindObservers(): void {
    const ResizeObs = this.win?.ResizeObserver ?? (typeof ResizeObserver !== 'undefined' ? ResizeObserver : undefined)
    if (typeof ResizeObs === 'function') {
      try {
        const observer = new ResizeObs((entries: ResizeObserverEntry[]) => {
          if (this.disposed) return
          const entry = entries[entries.length - 1]
          const rect = entry?.contentRect
          if (rect && rect.width >= 0 && rect.height >= 0) {
            this.applyBoxSize(rect.width, rect.height)
          } else {
            this.updateBoxFromDom()
          }
        })
        this.resizeObserver = observer
        observer.observe(this.video)
      } catch {
        this.resizeObserver = null
      }
    }

    const IntersectionObs = this.win?.IntersectionObserver
      ?? (typeof IntersectionObserver !== 'undefined' ? IntersectionObserver : undefined)
    if (typeof IntersectionObs === 'function') {
      try {
        const observer = new IntersectionObs((entries: IntersectionObserverEntry[]) => {
          if (this.disposed) return
          const entry = entries[entries.length - 1]
          if (!entry) return
          const visible = entry.isIntersecting
          if (visible === this.inViewport) return
          this.inViewport = visible
          if (!visible) {
            this.stopLoop()
            this.cancelSingleDraw()
          } else {
            this.needsRedraw = true
            this.scheduleSingleDraw()
            this.ensureLoop()
          }
        }, { rootMargin: '64px' })
        this.intersectionObserver = observer
        observer.observe(this.video)
      } catch {
        this.intersectionObserver = null
      }
    }

    this.bindDprListener()
  }

  private bindDprListener(): void {
    if (!this.win || typeof this.win.matchMedia !== 'function') return
    this.dprQuery?.removeEventListener?.('change', this.onDprChange)
    try {
      const dpr = this.win.devicePixelRatio || 1
      this.dprQuery = this.win.matchMedia(`(resolution: ${dpr}dppx)`)
      this.dprQuery?.addEventListener?.('change', this.onDprChange)
    } catch {
      this.dprQuery = null
    }
  }

  private bindEvents(): void {
    for (const [name, handler] of this.videoEvents) {
      this.video.addEventListener(name, handler)
    }
    this.doc?.addEventListener('visibilitychange', this.onVisibilityChange)
    this.win?.addEventListener('resize', this.onWindowResize)
  }

  private readonly videoEvents: ReadonlyArray<readonly [string, EventListener]> = [
    ['loadeddata', () => {
      if (this.disposed) return
      this.needsRedraw = true
      this.drawFrame()
      this.ensureLoop()
    }],
    ['canplay', () => {
      if (this.disposed) return
      if (!this.hasFrame) this.drawFrame()
      this.ensureLoop()
    }],
    ['play', () => {
      if (this.disposed) return
      this.mountCanvas()
      this.ensureLoop()
    }],
    ['playing', () => {
      if (this.disposed) return
      this.mountCanvas()
      this.drawFrame()
      this.ensureLoop()
    }],
    ['seeked', () => {
      if (this.disposed) return
      this.needsRedraw = true
      this.drawFrame()
      this.ensureLoop()
    }],
    ['resize', () => {
      if (this.disposed) return
      this.needsRedraw = true
      this.scheduleSingleDraw()
    }],
    ['timeupdate', () => {
      this.onTimeUpdate()
    }],
    ['pause', () => {
      if (this.disposed) return
      this.stopLoop()
      this.needsRedraw = true
      this.drawFrame()
    }],
    ['ended', () => {
      if (this.disposed) return
      this.stopLoop()
      this.needsRedraw = true
      this.drawFrame()
    }],
    ['emptied', () => {
      if (this.disposed) return
      this.stopLoop()
      this.cancelSingleDraw()
      this.vfcFallback = false
      this.lastDrawnTime = Number.NaN
      this.lastDrawnFrames = null
      this.clearSurface()
    }],
  ]

  private readonly onDprChange = (): void => {
    if (this.disposed) return
    this.bindDprListener()
    this.needsRedraw = true
    this.scheduleSingleDraw()
  }

  private readonly onWindowResize = (): void => {
    if (this.disposed) return
    this.updateBoxFromDom()
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed) return
    if (this.isDocumentHidden()) {
      this.stopLoop()
      this.cancelSingleDraw()
    } else {
      this.needsRedraw = true
      this.scheduleSingleDraw()
      this.ensureLoop()
    }
  }

  private isDocumentHidden(): boolean {
    return Boolean(this.doc?.hidden)
  }

  private isVideoConnected(): boolean {
    if (typeof this.video.isConnected === 'boolean') return this.video.isConnected
    return Boolean(this.video.parentNode)
  }

  private canPaint(): boolean {
    return !this.disposed && !this.isDocumentHidden() && this.inViewport && !this.collapsed && this.isVideoConnected()
  }

  private shouldRunLoop(): boolean {
    return this.canPaint() && !this.video.paused && !this.video.ended
  }

  private readBoxFromDom(): DesktopVideoSurfaceSize {
    const parent = this.video.parentElement
    let width = this.video.clientWidth || parent?.clientWidth || 0
    let height = this.video.clientHeight || parent?.clientHeight || 0
    if (!(width > 0 && height > 0)) {
      const rect = this.video.getBoundingClientRect?.()
      if (rect && rect.width > 0 && rect.height > 0) {
        width = rect.width
        height = rect.height
      }
    }
    return { width, height }
  }

  private updateBoxFromDom(): void {
    const { width, height } = this.readBoxFromDom()
    this.applyBoxSize(width, height, false)
  }

  private applyBoxSize(width: number, height: number, fromObserver = true): void {
    const empty = !(width > 0 && height > 0)
    const wasCollapsed = this.collapsed
    if (fromObserver) this.collapsed = empty
    else if (!empty) this.collapsed = false

    if (empty) {
      this.boxWidth = 0
      this.boxHeight = 0
      if (this.collapsed) {
        this.stopLoop()
        this.cancelSingleDraw()
      }
      return
    }

    const sizeChanged = this.boxWidth !== width || this.boxHeight !== height
    this.boxWidth = width
    this.boxHeight = height
    if (!sizeChanged && !wasCollapsed) return
    this.needsRedraw = true
    this.scheduleSingleDraw()
    if (wasCollapsed) this.ensureLoop()
  }

  private ensureLoop(): void {
    if (!this.shouldRunLoop()) return
    if (!this.vfcFallback && typeof this.video.requestVideoFrameCallback === 'function') {
      if (this.vfcId === null) {
        this.vfcArmedAt = this.now()
        this.vfcId = this.video.requestVideoFrameCallback(this.onVideoFrame)
      }
      return
    }
    if (this.rafId === null) {
      const raf = this.win?.requestAnimationFrame ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
      if (raf) {
        this.rafId = raf(this.onAnimationFrame)
      }
    }
  }

  private stopLoop(): void {
    if (this.vfcId !== null) {
      const id = this.vfcId
      this.vfcId = null
      try {
        this.video.cancelVideoFrameCallback?.(id)
      } catch {
        /* Ignore cancellation failures on detached/disposed media elements. */
      }
    }
    if (this.rafId !== null) {
      const id = this.rafId
      this.rafId = null
      const caf = this.win?.cancelAnimationFrame ?? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
      caf?.(id)
    }
  }

  private scheduleSingleDraw(): void {
    if (!this.canPaint() || this.redrawRafId !== null) return
    const raf = this.win?.requestAnimationFrame ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
    if (!raf) {
      this.drawFrame()
      return
    }
    this.redrawRafId = raf(() => {
      this.redrawRafId = null
      if (!this.canPaint()) return
      this.drawFrame()
    })
  }

  private cancelSingleDraw(): void {
    if (this.redrawRafId === null) return
    const id = this.redrawRafId
    this.redrawRafId = null
    const caf = this.win?.cancelAnimationFrame ?? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
    caf?.(id)
  }

  private readonly onVideoFrame = (): void => {
    this.vfcId = null
    if (this.disposed) return
    this.lastVfcAt = this.now()
    this.vfcFallback = false
    if (this.rafId !== null) {
      const id = this.rafId
      this.rafId = null
      const caf = this.win?.cancelAnimationFrame ?? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)
      caf?.(id)
    }
    if (!this.canPaint()) return
    this.drawFrame()
    this.ensureLoop()
  }

  private readonly onAnimationFrame = (): void => {
    this.rafId = null
    if (!this.shouldRunLoop()) return
    const frames = this.readTotalVideoFrames()
    const timeChanged = this.video.currentTime !== this.lastDrawnTime
    const framesChanged = frames !== null && frames !== this.lastDrawnFrames
    if (this.needsRedraw || !this.hasFrame || timeChanged || framesChanged) {
      this.drawFrame()
    }
    this.ensureLoop()
  }

  private onTimeUpdate(): void {
    if (!this.shouldRunLoop() || this.video.readyState < 2 || this.video.videoWidth <= 0) return
    if (this.vfcFallback) {
      this.ensureLoop()
      return
    }
    if (typeof this.video.requestVideoFrameCallback !== 'function') {
      this.ensureLoop()
      return
    }
    const elapsed = this.now() - Math.max(this.lastVfcAt, this.vfcArmedAt)
    const frames = this.readTotalVideoFrames()
    const progressed = this.video.currentTime !== this.lastDrawnTime
      || (frames !== null && frames !== this.lastDrawnFrames)
    if (this.vfcId !== null && progressed && elapsed >= this.vfcStallMs) {
      this.stopLoop()
      this.vfcFallback = true
      this.drawFrame()
      this.ensureLoop()
    }
  }

  private readTotalVideoFrames(): number | null {
    const q = this.video.getVideoPlaybackQuality?.()
    return typeof q?.totalVideoFrames === 'number' ? q.totalVideoFrames : null
  }

  private drawFrame(): boolean {
    if (!this.canPaint()) return false
    if (this.video.readyState < 2 || this.video.videoWidth <= 0 || this.video.videoHeight <= 0) {
      return false
    }

    this.mountCanvas()
    if (!(this.boxWidth > 0 && this.boxHeight > 0)) {
      const measured = this.readBoxFromDom()
      this.boxWidth = measured.width
      this.boxHeight = measured.height
    }
    const dpr = this.win?.devicePixelRatio || 1
    const size = computeSurfaceSize(
      this.video.videoWidth,
      this.video.videoHeight,
      this.boxWidth,
      this.boxHeight,
      dpr,
      this.maxEdge,
      this.maxPixels,
    )
    if (!size) return false

    if (this.canvas.width !== size.width || this.canvas.height !== size.height) {
      this.canvas.width = size.width
      this.canvas.height = size.height
    }

    try {
      this.ctx.drawImage(this.video, 0, 0, size.width, size.height)
    } catch {
      return false
    }

    this.lastDrawnTime = this.video.currentTime
    this.lastDrawnFrames = this.readTotalVideoFrames()
    this.needsRedraw = false
    if (!this.hasFrame) {
      this.hasFrame = true
      this.canvas.style.visibility = 'visible'
    }
    return true
  }

  private clearSurface(): void {
    this.hasFrame = false
    this.canvas.style.visibility = 'hidden'
    if (this.canvas.width !== 0 || this.canvas.height !== 0) {
      this.canvas.width = 0
      this.canvas.height = 0
    }
  }
}

export function attachDesktopVideoSurface(
  video: HTMLVideoElement,
  options?: DesktopVideoSurfaceOptions,
): DesktopVideoSurface | null {
  if (!shouldUseMacDesktopVideoSurface(options?.env)) return null
  if (!video.parentNode) return null

  const doc = video.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.createElement !== 'function') return null

  activeSurfaces.get(video)?.dispose()

  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const surface = new DesktopVideoSurface(video, canvas, ctx, options)
  activeSurfaces.set(video, surface)
  return surface
}
