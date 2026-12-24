import type { CaptionFillersMode } from './caption-settings.ts'

export const asrApiBase = '/api/dd/asr/'
export const MAX_WS_BUFFERED_BYTES = 6400 * 6 // ~1.2 s of 16 kHz Int16 mono PCM

export type AsrProvider = {
  id: string
  label: string
  streaming: boolean
  fillers: boolean
}

export type AsrProviderCatalog = {
  providers: AsrProvider[]
  defaultProvider: string
  maxStreams: number
}

export type CaptionEvent = {
  id: string
  text: string
  final: boolean
  startMs: number
  endMs: number
}

export type CaptionProtocolError = {
  code: string
  message: string
  retryable: boolean
}

export type CaptionStreamStatus =
  | 'connecting'
  | 'ready'
  | 'reconnecting'
  | 'error'
  | 'closed'

export type WebSocketLike = {
  readonly readyState: number
  readonly bufferedAmount: number
  binaryType: BinaryType
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  send: (data: string | ArrayBuffer) => void
  close: (code?: number, reason?: string) => void
}

export type WebSocketFactory = (url: string) => WebSocketLike

const WS_OPEN = 1

export function parseProviderCatalog(raw: unknown): AsrProviderCatalog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('识别服务列表格式无效。')
  }
  const record = raw as Record<string, unknown>
  const list = Array.isArray(record.providers) ? record.providers : []
  const providers: AsrProvider[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id
    providers.push({
      id,
      label,
      streaming: entry.streaming === true,
      fillers: entry.fillers === true,
    })
  }
  const rawDefault = typeof record.defaultProvider === 'string' ? record.defaultProvider.trim() : ''
  const defaultProvider = providers.some(p => p.id === rawDefault)
    ? rawDefault
    : (providers[0]?.id ?? '')
  const rawMax = typeof record.maxStreams === 'number' && Number.isFinite(record.maxStreams)
    ? Math.floor(record.maxStreams)
    : 1
  const maxStreams = Math.max(1, Math.min(32, rawMax))
  return { providers, defaultProvider, maxStreams }
}

export async function fetchCaptionProviders(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<AsrProviderCatalog> {
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetchImpl(`${asrApiBase}providers`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    throw new Error(`字幕服务暂不可用（HTTP ${response.status}）。`)
  }
  const data = await response.json()
  return parseProviderCatalog(data)
}

export function buildCaptionStreamUrl(
  providerId: string,
  fillers: CaptionFillersMode,
  locationLike: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const protocol = locationLike.protocol === 'https:' ? 'wss:' : 'ws:'
  const params = new URLSearchParams({
    provider: providerId,
    fillers,
  })
  return `${protocol}//${locationLike.host}${asrApiBase}stream?${params.toString()}`
}

export type CaptionStreamClientOptions = {
  url: string
  webSocketFactory?: WebSocketFactory
  maxBufferedBytes?: number
  maxReconnectAttempts?: number
  baseReconnectMs?: number
  stableResetMs?: number
  transcriptResetDwellMs?: number
  now?: () => number
  onStatus: (status: CaptionStreamStatus) => void
  onCaption: (caption: CaptionEvent) => void
  onError: (error: CaptionProtocolError) => void
  onBackpressure: (active: boolean) => void
}

const DEFAULT_STABLE_RESET_MS = 20_000
const DEFAULT_TRANSCRIPT_RESET_DWELL_MS = 5_000

/**
 * Thin WebSocket client for `/api/dd/asr/stream`.
 * - Strictly waits for `{type:'ready'}` before sending binary PCM frames.
 * - Drops incoming PCM frames cleanly under upload backpressure and reports it.
 * - Reconnects with bounded backoff only for retryable transient failures and
 *   explicitly closes the previous socket before scheduling a reconnect.
 * - Resets retry budget only after sustained healthy operation (no extra ticker).
 * - Never switches providers automatically; deliberate close cancels all timers.
 */
export class CaptionStreamClient {
  private readonly url: string
  private readonly createSocket: WebSocketFactory
  private readonly maxBufferedBytes: number
  private readonly maxReconnectAttempts: number
  private readonly baseReconnectMs: number
  private readonly stableResetMs: number
  private readonly transcriptResetDwellMs: number
  private readonly now: () => number
  private readonly callbacks: Pick<CaptionStreamClientOptions, 'onStatus' | 'onCaption' | 'onError' | 'onBackpressure'>

  private socket: WebSocketLike | null = null
  private ready = false
  private readySince = 0
  private receivedValidCaption = false
  private closed = false
  private nonRetryableError = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private backpressureActive = false
  private framesSent = 0
  private framesDropped = 0

  constructor(options: CaptionStreamClientOptions) {
    this.url = options.url
    this.createSocket = options.webSocketFactory ?? (url => new WebSocket(url))
    this.maxBufferedBytes = options.maxBufferedBytes ?? MAX_WS_BUFFERED_BYTES
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 2
    this.baseReconnectMs = options.baseReconnectMs ?? 1200
    this.stableResetMs = options.stableResetMs ?? DEFAULT_STABLE_RESET_MS
    this.transcriptResetDwellMs = options.transcriptResetDwellMs ?? DEFAULT_TRANSCRIPT_RESET_DWELL_MS
    this.now = options.now ?? (() => Date.now())
    this.callbacks = {
      onStatus: options.onStatus,
      onCaption: options.onCaption,
      onError: options.onError,
      onBackpressure: options.onBackpressure,
    }
    this.connect(false)
  }

  get isReady(): boolean {
    return this.ready && !this.closed && this.socket?.readyState === WS_OPEN
  }

  get stats() {
    return { framesSent: this.framesSent, framesDropped: this.framesDropped }
  }

  sendPcm(frame: ArrayBuffer): boolean {
    if (this.closed || !this.ready || !this.socket || this.socket.readyState !== WS_OPEN) {
      return false
    }
    const buffered = this.socket.bufferedAmount
    if (buffered > this.maxBufferedBytes) {
      this.framesDropped++
      this.setBackpressure(true)
      return false
    }
    if (this.backpressureActive && buffered <= this.maxBufferedBytes / 2) {
      this.setBackpressure(false)
    }
    try {
      this.socket.send(frame)
      this.framesSent++
      return true
    } catch {
      this.framesDropped++
      return false
    }
  }

  retry(): void {
    if (this.closed) return
    this.clearReconnectTimer()
    this.nonRetryableError = false
    this.reconnectAttempts = 0
    this.readySince = 0
    this.receivedValidCaption = false
    this.teardownSocket(true)
    this.connect(false)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.ready = false
    this.readySince = 0
    this.receivedValidCaption = false
    this.clearReconnectTimer()
    this.setBackpressure(false)
    this.teardownSocket(true)
    this.callbacks.onStatus('closed')
  }

  private connect(isReconnect: boolean): void {
    if (this.closed) return
    this.ready = false
    this.readySince = 0
    this.receivedValidCaption = false
    this.setBackpressure(false)
    this.callbacks.onStatus(isReconnect ? 'reconnecting' : 'connecting')

    let ws: WebSocketLike
    try {
      ws = this.createSocket(this.url)
    } catch {
      this.handleTerminalError({
        code: 'connect_failed',
        message: '无法建立字幕连接。',
        retryable: true,
      })
      return
    }

    ws.binaryType = 'arraybuffer'
    this.socket = ws

    ws.onmessage = event => {
      if (this.closed || this.socket !== ws) return
      if (typeof event.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const msg = parsed as Record<string, unknown>

      if (msg.type === 'ready') {
        this.ready = true
        this.readySince = this.now()
        this.callbacks.onStatus('ready')
        return
      }

      if (msg.type === 'caption') {
        const id = typeof msg.id === 'string' && msg.id ? msg.id : ''
        const text = typeof msg.text === 'string' ? msg.text : ''
        if (!id) return
        const final = msg.final === true
        const startMs = typeof msg.startMs === 'number' && Number.isFinite(msg.startMs) ? msg.startMs : 0
        const endMs = typeof msg.endMs === 'number' && Number.isFinite(msg.endMs) ? msg.endMs : startMs
        if (text.trim()) {
          this.receivedValidCaption = true
          if (this.reconnectAttempts > 0 && this.readySince > 0 && this.now() - this.readySince >= this.transcriptResetDwellMs) {
            this.reconnectAttempts = 0
          }
        }
        this.callbacks.onCaption({ id, text, final, startMs, endMs })
        return
      }

      if (msg.type === 'error') {
        const code = typeof msg.code === 'string' && msg.code ? msg.code : 'asr_error'
        const message = typeof msg.message === 'string' && msg.message.trim()
          ? msg.message.trim()
          : '字幕识别发生错误。'
        const retryable = msg.retryable === true
        if (!retryable) {
          this.nonRetryableError = true
          this.ready = false
          this.readySince = 0
          this.receivedValidCaption = false
          this.setBackpressure(false)
          this.callbacks.onError({ code, message, retryable: false })
          this.callbacks.onStatus('error')
          this.teardownSocket(true)
        } else {
          this.callbacks.onError({ code, message, retryable: true })
          this.scheduleReconnect({ code, message, retryable: true })
        }
      }
    }

    ws.onerror = () => {
      // Wait for onclose to coordinate reconnect or terminal error cleanly.
    }

    ws.onclose = () => {
      if (this.closed || this.socket !== ws) return
      this.socket = null
      this.ready = false
      this.setBackpressure(false)
      if (this.nonRetryableError) return
      this.scheduleReconnect({
        code: 'connection_closed',
        message: '字幕连接已断开。',
        retryable: true,
      })
    }
  }

  private scheduleReconnect(error: CaptionProtocolError): void {
    if (this.closed || this.nonRetryableError) return
    // Always close an open socket (e.g. after a retryable server error) so no untracked socket remains.
    this.teardownSocket(true, 'client_reconnect')
    this.ready = false
    this.setBackpressure(false)

    if (this.readySince > 0) {
      const dwell = this.now() - this.readySince
      if (dwell >= this.stableResetMs || (this.receivedValidCaption && dwell >= this.transcriptResetDwellMs)) {
        this.reconnectAttempts = 0
      }
    }
    this.readySince = 0
    this.receivedValidCaption = false

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.handleTerminalError(error)
      return
    }
    this.reconnectAttempts++
    const delayMs = this.baseReconnectMs * this.reconnectAttempts
    this.callbacks.onStatus('reconnecting')
    this.clearReconnectTimer()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.closed) this.connect(true)
    }, delayMs)
  }

  private handleTerminalError(error: CaptionProtocolError): void {
    this.ready = false
    this.readySince = 0
    this.receivedValidCaption = false
    this.setBackpressure(false)
    this.callbacks.onError(error)
    this.callbacks.onStatus('error')
  }

  private teardownSocket(sendClose: boolean, reason = 'client_stop'): void {
    const ws = this.socket
    if (!ws) return
    this.socket = null
    ws.onopen = null
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
    if (sendClose) {
      try { ws.close(1000, reason) } catch { /* ignore */ }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private setBackpressure(active: boolean): void {
    if (this.backpressureActive === active) return
    this.backpressureActive = active
    this.callbacks.onBackpressure(active)
  }
}
