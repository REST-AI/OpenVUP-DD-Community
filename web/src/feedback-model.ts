export const FEEDBACK_PRODUCT = 'DD' as const
export const FEEDBACK_ENDPOINT = 'https://vr287.com/api/openvup-feedback/v1/reports'
export const FEEDBACK_FALLBACK_URL = 'https://vr287.com/openvup-app/DD/feedback'

export const FEEDBACK_TITLE_MAX_LENGTH = 120
export const FEEDBACK_MAX_BLOCKS = 40
export const FEEDBACK_MAX_RUNS = 200
export const FEEDBACK_MAX_CHARS = 5000
export const FEEDBACK_MAX_LINK_LENGTH = 1500
export const FEEDBACK_MAX_BYTES = 64 * 1024
export const FEEDBACK_TIMEOUT_MS = 15_000

export const ALLOWED_FEEDBACK_LINK_HOSTS: ReadonlySet<string> = new Set([
  'bilibili.com',
  'www.bilibili.com',
  'm.bilibili.com',
  'space.bilibili.com',
  'live.bilibili.com',
  't.bilibili.com',
  'b23.tv',
])

export type FeedbackKind = 'issue' | 'suggestion' | 'review'
export type FeedbackRating = 1 | 2 | 3 | 4 | 5

export type FeedbackRun = {
  text: string
  bold?: true
  italic?: true
  href?: string
}

export type FeedbackBlock = {
  type: 'paragraph' | 'bullet'
  runs: FeedbackRun[]
}

export type FeedbackEnvironment = {
  client: 'desktop' | 'web'
  version: string
  os?: string
  arch?: string
  browser?: string
}

export type FeedbackReportPayload = {
  requestId: string
  product: typeof FEEDBACK_PRODUCT
  kind: FeedbackKind
  title: string
  rating?: FeedbackRating
  body: FeedbackBlock[]
  environment?: FeedbackEnvironment
}

export type FeedbackReceipt = {
  id: string
  receivedAt: string
}

export type FeedbackBodyMetrics = {
  blocks: number
  runs: number
  chars: number
}

export type HrefValidationResult =
  | { ok: true; href: string }
  | {
    ok: false
    reason:
      | 'empty'
      | 'bare-domain'
      | 'unsafe-scheme'
      | 'credentials'
      | 'non-default-port'
      | 'disallowed-host'
      | 'invalid-url'
    message: string
  }

export type PasteSanitizeResult =
  | { ok: true; blocks: FeedbackBlock[] }
  | {
    ok: false
    reason: 'disallowed-href' | 'plain-url' | 'unsafe-scheme' | 'bare-domain'
    message: string
  }

export type FeedbackPayloadValidationResult =
  | { ok: true; payload: FeedbackReportPayload }
  | { ok: false; field: 'requestId' | 'title' | 'rating' | 'body'; message: string }

export type FeedbackSubmitResult =
  | { ok: true; status: 200 | 201; receipt: FeedbackReceipt }
  | {
    ok: false
    status?: number
    retryAfterSeconds?: number
    timedOut?: boolean
    networkError?: boolean
    message: string
  }

export type NavigatorLike = {
  userAgent?: string
  platform?: string
  userAgentData?: {
    platform?: string
    brands?: ReadonlyArray<{ brand?: string }>
  }
}

export type MinimalStyleLike = {
  fontWeight?: string
  fontStyle?: string
}

export type MinimalDomNode = {
  nodeType: number
  nodeName: string
  textContent: string | null
  childNodes?: ArrayLike<MinimalDomNode>
  getAttribute?: (name: string) => string | null
  style?: MinimalStyleLike
}

export const FEEDBACK_LINK_POLICY_MESSAGE =
  '仅支持 http(s) 的 B 站官方域名链接（bilibili.com、www/m/space/live/t.bilibili.com、b23.tv），且不能包含账号信息或非默认端口。'

export const FEEDBACK_PASTE_PLAIN_URL_MESSAGE =
  '仅支持哔哩哔哩链接。'

export const FEEDBACK_PASTE_BARE_DOMAIN_MESSAGE =
  '仅支持哔哩哔哩链接。'

export const FEEDBACK_PASTE_UNSAFE_SCHEME_MESSAGE =
  '已拦截不安全的协议链接，仅允许插入安全的 http(s) B 站链接。'

export const FEEDBACK_DRAG_DROP_MESSAGE =
  '不支持拖放内容，请直接输入或使用工具栏插入允许的 B 站链接。'
