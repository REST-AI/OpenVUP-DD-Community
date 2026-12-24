import {
  FEEDBACK_PRODUCT,
  FEEDBACK_ENDPOINT,
  FEEDBACK_TITLE_MAX_LENGTH,
  FEEDBACK_MAX_BLOCKS,
  FEEDBACK_MAX_RUNS,
  FEEDBACK_MAX_CHARS,
  FEEDBACK_MAX_BYTES,
  FEEDBACK_TIMEOUT_MS,
  type FeedbackKind,
  type FeedbackRating,
  type FeedbackBlock,
  type FeedbackEnvironment,
  type FeedbackReportPayload,
  type FeedbackReceipt,
  type FeedbackPayloadValidationResult,
  type FeedbackSubmitResult,
  type NavigatorLike,
} from './feedback-model.ts'
import {
  validateFeedbackHref,
  detectDisallowedUrlOrDomain,
  normalizeFeedbackBlocks,
  measureFeedbackBlocks,
} from './feedback-content.ts'

declare const __DD_WEB_VERSION__: string | undefined

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const INVALID_TEXT_RE = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u
export const FEEDBACK_STATUS_URL = 'https://openvup.app/feedback/'

function createFeedbackRequestIdentity(): { id: string; secure: boolean } {
  const cryptoObj = globalThis.crypto
  try {
    const id = cryptoObj?.randomUUID?.().toLowerCase()
    if (id && isUuidV4(id)) return { id, secure: true }
  } catch {
    // Try the random-bytes API when randomUUID is restricted.
  }

  const bytes = new Uint8Array(16)
  let secure = false
  try {
    if (typeof cryptoObj?.getRandomValues === 'function') {
      cryptoObj.getRandomValues(bytes)
      secure = true
    }
  } catch {
    // Preserve legacy submission in restricted environments.
  }
  if (!secure) {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  return { id, secure }
}

export function createFeedbackRequestId(): string {
  return createFeedbackRequestIdentity().id
}

export function isUuidV4(value: string): boolean {
  return UUID_V4_RE.test(value)
}

export type RequestIdController = {
  current: () => string
  forSubmission: (payload: FeedbackReportPayload) => FeedbackReportPayload
  progressCodeFor: (requestId: string) => Promise<string | null>
  reset: () => string
}

export function createRequestIdController(
  generator?: () => string,
): RequestIdController {
  // Custom generators provide request IDs only. Their entropy is unknown.
  const generateIdentity = generator ? () => ({ id: generator(), secure: false }) : createFeedbackRequestIdentity
  let identity = generateIdentity()
  let lastContent: string | undefined
  return {
    current() {
      return identity.id
    },
    forSubmission(payload) {
      // Compare the normalized payload, not editor events. A lost response followed by
      // an edit and undo must still retrieve the first receipt.
      const content = JSON.stringify({ ...payload, requestId: undefined })
      if (lastContent !== undefined && lastContent !== content) identity = generateIdentity()
      lastContent = content
      return { ...payload, requestId: identity.id }
    },
    async progressCodeFor(requestId) {
      if (lastContent === undefined || !identity.secure || requestId !== identity.id) return null
      try {
        const subtle = globalThis.crypto?.subtle
        if (!subtle) return null
        const input = new TextEncoder().encode(`openvup.app/feedback/dd/v1/${requestId.toLowerCase()}`)
        const digest = await subtle.digest('SHA-256', input)
        const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
        return `DD-${hex}`
      } catch {
        return null
      }
    },
    reset() {
      identity = generateIdentity()
      lastContent = undefined
      return identity.id
    },
  }
}

function cleanCoarseField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64 || !/^[\p{L}\p{N}._+ /()-]+$/u.test(trimmed)
    || detectDisallowedUrlOrDomain(trimmed)) return undefined
  return trimmed
}

export function readNativeFeedbackEnvironment(win?: unknown): FeedbackEnvironment | null {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined)
  if (!target || typeof target !== 'object') return null
  const raw = (target as { openvupDDFeedbackEnvironment?: unknown }).openvupDDFeedbackEnvironment
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.client !== 'desktop') return null
  const version = cleanCoarseField(obj.version)
  if (!version) return null
  const os = cleanCoarseField(obj.os)
  const arch = cleanCoarseField(obj.arch)
  return {
    client: 'desktop',
    version,
    ...(os ? { os } : {}),
    ...(arch ? { arch } : {}),
  }
}

export function detectWebCoarseEnvironment(nav?: NavigatorLike): { os?: string; browser?: string } {
  const source = nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorLike) : undefined)
  if (!source) return {}

  const uaDataPlatform = typeof source.userAgentData?.platform === 'string'
    ? source.userAgentData.platform
    : ''
  const platform = typeof source.platform === 'string' ? source.platform : ''
  const ua = typeof source.userAgent === 'string' ? source.userAgent : ''
  const osSource = `${uaDataPlatform} ${platform} ${ua}`

  let os: string | undefined
  if (/\b(?:iPhone|iPad|iPod|iOS)\b/i.test(osSource)) os = 'iOS'
  else if (/\bAndroid\b/i.test(osSource)) os = 'Android'
  else if (/\b(?:CrOS|Chrome OS|ChromeOS)\b/i.test(osSource)) os = 'ChromeOS'
  else if (/\b(?:macOS|Mac OS X|Macintosh|MacIntel|MacPPC|Mac68K|Darwin)\b/i.test(osSource)) os = 'macOS'
  else if (/\b(?:Windows|Win32|Win64|WOW64)\b/i.test(osSource)) os = 'Windows'
  else if (/\b(?:Linux|X11)\b/i.test(osSource)) os = 'Linux'

  const brands = Array.isArray(source.userAgentData?.brands)
    ? source.userAgentData.brands.map(entry => String(entry?.brand ?? ''))
    : []

  let browser: string | undefined
  if (brands.some(b => /Microsoft Edge/i.test(b)) || /\bEdg(?:A|iOS)?\//i.test(ua)) {
    browser = 'Edge'
  } else if (brands.some(b => /Opera/i.test(b)) || /\b(?:OPR|Opera)\//i.test(ua)) {
    browser = 'Opera'
  } else if (/\b(?:Firefox|FxiOS)\//i.test(ua)) {
    browser = 'Firefox'
  } else if (brands.some(b => /Google Chrome/i.test(b)) || /\b(?:Chrome|CriOS)\//i.test(ua)) {
    browser = 'Chrome'
  } else if (brands.some(b => /Chromium/i.test(b)) || /\bChromium\//i.test(ua)) {
    browser = 'Chromium'
  } else if (/\bSafari\//i.test(ua) && !/\b(?:Chrome|CriOS|Chromium|Edg|OPR|Firefox|FxiOS)\//i.test(ua)) {
    browser = 'Safari'
  }

  return {
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
  }
}

export function getWebAppVersion(): string {
  return typeof __DD_WEB_VERSION__ === 'string' && __DD_WEB_VERSION__.trim()
    ? __DD_WEB_VERSION__.trim()
    : '0.1.0'
}

export function resolveFeedbackEnvironment(options?: {
  win?: unknown
  nav?: NavigatorLike
  webVersion?: string
}): FeedbackEnvironment {
  const nativeEnv = readNativeFeedbackEnvironment(options?.win)
  if (nativeEnv) return nativeEnv

  const version = cleanCoarseField(options?.webVersion) ?? getWebAppVersion()
  const coarse = detectWebCoarseEnvironment(options?.nav)
  return {
    client: 'web',
    version,
    ...(coarse.os ? { os: coarse.os } : {}),
    ...(coarse.browser ? { browser: coarse.browser } : {}),
  }
}

function sanitizeEnvironmentForPayload(env: FeedbackEnvironment): FeedbackEnvironment {
  const version = cleanCoarseField(env.version) ?? getWebAppVersion()
  const os = cleanCoarseField(env.os)
  if (env.client === 'desktop') {
    const arch = cleanCoarseField(env.arch)
    return {
      client: 'desktop',
      version,
      ...(os ? { os } : {}),
      ...(arch ? { arch } : {}),
    }
  }
  const browser = cleanCoarseField(env.browser)
  return {
    client: 'web',
    version,
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
  }
}

export function validateAndBuildFeedbackPayload(input: {
  requestId: string
  kind: FeedbackKind
  title: string
  rating: number | null
  blocks: readonly FeedbackBlock[]
  includeEnvironment: boolean
  environment: FeedbackEnvironment
}): FeedbackPayloadValidationResult {
  if (!isUuidV4(input.requestId)) {
    return { ok: false, field: 'requestId', message: '请求标识无效，请重试。' }
  }

  const trimmedTitle = input.title.trim().normalize('NFC')
  if (INVALID_TEXT_RE.test(trimmedTitle) || /[\n\t]/.test(trimmedTitle)) {
    return { ok: false, field: 'title', message: '标题包含换行、制表符或不可用的控制字符，请删除后重试。' }
  }
  if (input.kind !== 'review' && trimmedTitle.length === 0) {
    return { ok: false, field: 'title', message: '请填写标题（1–120 字）。' }
  }
  if (trimmedTitle.length > FEEDBACK_TITLE_MAX_LENGTH) {
    return { ok: false, field: 'title', message: `标题不能超过 ${FEEDBACK_TITLE_MAX_LENGTH} 字。` }
  }

  const titleLink = detectDisallowedUrlOrDomain(trimmedTitle)
  if (titleLink) return { ok: false, field: 'title', message: titleLink.message }

  let validatedRating: FeedbackRating | undefined
  if (input.kind === 'review') {
    if (
      typeof input.rating !== 'number'
      || !Number.isInteger(input.rating)
      || input.rating < 1
      || input.rating > 5
    ) {
      return { ok: false, field: 'rating', message: '请选择 1–5 星整数评分。' }
    }
    validatedRating = input.rating as FeedbackRating
  }

  const normalizedBlocks = normalizeFeedbackBlocks(input.blocks)
  if (input.kind !== 'review' && normalizedBlocks.length === 0) {
    return { ok: false, field: 'body', message: '请填写反馈正文内容。' }
  }

  for (const block of normalizedBlocks) {
    for (const run of block.runs) {
      run.text = run.text.normalize('NFC')
      if (INVALID_TEXT_RE.test(run.text)) {
        return { ok: false, field: 'body', message: '正文包含不可用的控制字符，请删除后重试。' }
      }
      if (run.href !== undefined) {
        const hrefCheck = validateFeedbackHref(run.href)
        if (!hrefCheck.ok) {
          return { ok: false, field: 'body', message: hrefCheck.message }
        }
        run.href = hrefCheck.href
      }
    }
    const link = detectDisallowedUrlOrDomain(block.runs.map(run => run.text).join(''))
    if (link) return { ok: false, field: 'body', message: link.message }
  }

  const metrics = measureFeedbackBlocks(normalizedBlocks)
  if (metrics.blocks > FEEDBACK_MAX_BLOCKS) {
    return {
      ok: false,
      field: 'body',
      message: `正文段落不能超过 ${FEEDBACK_MAX_BLOCKS} 段（当前 ${metrics.blocks} 段）。`,
    }
  }
  if (metrics.runs > FEEDBACK_MAX_RUNS) {
    return {
      ok: false,
      field: 'body',
      message: `正文样式片段不能超过 ${FEEDBACK_MAX_RUNS} 个（当前 ${metrics.runs} 个）。`,
    }
  }
  if (metrics.chars > FEEDBACK_MAX_CHARS) {
    return {
      ok: false,
      field: 'body',
      message: `正文总字数不能超过 ${FEEDBACK_MAX_CHARS} 字（当前 ${metrics.chars} 字）。`,
    }
  }

  const payload: FeedbackReportPayload = {
    requestId: input.requestId.toLowerCase(),
    product: FEEDBACK_PRODUCT,
    kind: input.kind,
    title: trimmedTitle,
    ...(validatedRating !== undefined ? { rating: validatedRating } : {}),
    body: normalizedBlocks,
    ...(input.includeEnvironment
      ? { environment: sanitizeEnvironmentForPayload(input.environment) }
      : {}),
  }

  // Rich text can exceed the proxy's 64 KiB limit even with very little visible text.
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > FEEDBACK_MAX_BYTES) {
    return { ok: false, field: 'body', message: '反馈内容超过 64 KiB，请减少链接或精简正文后重试。' }
  }
  return { ok: true, payload }
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
  }
  const timestamp = Date.parse(trimmed)
  if (Number.isFinite(timestamp)) {
    const diff = Math.ceil((timestamp - Date.now()) / 1000)
    return diff > 0 ? diff : undefined
  }
  return undefined
}

function parseReceiptBody(data: unknown): FeedbackReceipt | null {
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  const receivedAt = typeof obj.receivedAt === 'string' ? obj.receivedAt.trim() : ''
  if (!isUuidV4(id) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(receivedAt)
    || !Number.isFinite(Date.parse(receivedAt))) return null
  return { id, receivedAt }
}

export async function submitFeedbackReport(
  payload: FeedbackReportPayload,
  options?: {
    fetchImpl?: typeof fetch
    endpoint?: string
    timeoutMs?: number
    signal?: AbortSignal
  },
): Promise<FeedbackSubmitResult> {
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  const endpoint = options?.endpoint ?? FEEDBACK_ENDPOINT
  const timeoutMs = options?.timeoutMs ?? FEEDBACK_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false

  const onExternalAbort = () => controller.abort()
  if (options?.signal) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })

    if (response.status === 200 || response.status === 201) {
      const json: unknown = await response.json().catch(error => {
        if (controller.signal.aborted) throw error
        return null
      })
      const receipt = parseReceiptBody(json)
      if (!receipt) {
        return {
          ok: false,
          status: response.status,
          message: '反馈服务返回格式异常，草稿已保留，请稍后重试或前往网页反馈页提交。',
        }
      }
      return { ok: true, status: response.status, receipt }
    }

    if (response.status === 409) {
      return {
        ok: false,
        status: 409,
        message: '提交编号已用于其他反馈，草稿已保留。请确认内容后重试。',
      }
    }

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'))
      return {
        ok: false,
        status: 429,
        retryAfterSeconds,
        message: retryAfterSeconds
          ? `提交过于频繁（429），请在 ${retryAfterSeconds} 秒后重试，或前往网页反馈页提交。`
          : '提交过于频繁（429），请稍后再试，或前往网页反馈页提交。',
      }
    }

    if (response.status === 413) {
      return {
        ok: false,
        status: 413,
        message: '反馈内容超出大小限制，请精简后重试。',
      }
    }

    if (response.status === 400 || response.status === 422) {
      return {
        ok: false,
        status: response.status,
        message: '反馈内容未通过校验，请检查标题、正文长度与链接后重试。',
      }
    }

    if (response.status >= 500) {
      return {
        ok: false,
        status: response.status,
        message: `反馈服务暂时不可用（${response.status}），草稿已保留，请稍后重试或前往网页反馈页提交。`,
      }
    }

    return {
      ok: false,
      status: response.status,
      message: `提交失败（HTTP ${response.status}），草稿已保留，请稍后重试或前往网页反馈页提交。`,
    }
  } catch {
    if (timedOut) {
      return {
        ok: false,
        timedOut: true,
        message: '提交超时，草稿已保留，请检查网络后重试或前往网页反馈页提交。',
      }
    }
    return {
      ok: false,
      networkError: true,
      message: '网络连接失败，草稿已保留，请稍后重试或前往网页反馈页提交。',
    }
  } finally {
    clearTimeout(timer)
    if (options?.signal) {
      options.signal.removeEventListener('abort', onExternalAbort)
    }
  }
}

export function formatFeedbackReceiptTime(receivedAt: string): string {
  const parsed = Date.parse(receivedAt)
  if (!Number.isFinite(parsed)) return receivedAt
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(parsed))
  } catch {
    return receivedAt
  }
}
