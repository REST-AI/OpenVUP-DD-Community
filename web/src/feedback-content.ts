import {
  ALLOWED_FEEDBACK_LINK_HOSTS,
  type FeedbackRun,
  type FeedbackBlock,
  type FeedbackBodyMetrics,
  type HrefValidationResult,
  FEEDBACK_LINK_POLICY_MESSAGE,
  FEEDBACK_MAX_LINK_LENGTH,
  FEEDBACK_PASTE_UNSAFE_SCHEME_MESSAGE,
} from './feedback-model.ts'

const CONTROL_OR_SPACE_OR_BACKSLASH_RE = /[\p{Cf}\p{Cc}\s\\]/u
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const HTTP_SCHEME_RE = /^https?:\/\//i

const localFilenames = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.(?:css|dmg|exe|jsx|log|mjs|ps1|rs|swift|tsx)$/iu;

export function validateFeedbackHref(raw: string): HrefValidationResult {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, reason: 'empty', message: '请输入链接地址。' }
  }
  if (trimmed.length > FEEDBACK_MAX_LINK_LENGTH) {
    return { ok: false, reason: 'invalid-url', message: `链接长度不能超过 ${FEEDBACK_MAX_LINK_LENGTH} 字符。` }
  }
  if (CONTROL_OR_SPACE_OR_BACKSLASH_RE.test(trimmed)) {
    return { ok: false, reason: 'invalid-url', message: FEEDBACK_LINK_POLICY_MESSAGE }
  }
  if (trimmed.startsWith('//')) {
    return { ok: false, reason: 'unsafe-scheme', message: FEEDBACK_LINK_POLICY_MESSAGE }
  }
  if (!HTTP_SCHEME_RE.test(trimmed)) {
    if (EXPLICIT_SCHEME_RE.test(trimmed)) {
      return { ok: false, reason: 'unsafe-scheme', message: FEEDBACK_PASTE_UNSAFE_SCHEME_MESSAGE }
    }
    return {
      ok: false,
      reason: 'bare-domain',
      message: '不支持裸域名，请填写以 https:// 或 http:// 开头的完整 B 站链接。',
    }
  }

  const afterScheme = trimmed.slice(trimmed.indexOf('://') + 3)
  const authorityEnd = afterScheme.search(/[/?#]/)
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd)
  if (!rawAuthority) {
    return { ok: false, reason: 'invalid-url', message: FEEDBACK_LINK_POLICY_MESSAGE }
  }
  if (rawAuthority.includes('@')) {
    return {
      ok: false,
      reason: 'credentials',
      message: '链接不能包含用户名或密码信息。',
    }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'invalid-url', message: FEEDBACK_LINK_POLICY_MESSAGE }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsafe-scheme', message: FEEDBACK_PASTE_UNSAFE_SCHEME_MESSAGE }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'credentials', message: '链接不能包含用户名或密码信息。' }
  }
  if (parsed.port !== '') {
    return { ok: false, reason: 'non-default-port', message: '链接不能包含非默认端口。' }
  }

  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_FEEDBACK_LINK_HOSTS.has(host)) {
    return { ok: false, reason: 'disallowed-host', message: FEEDBACK_LINK_POLICY_MESSAGE }
  }
  if (parsed.href.length > FEEDBACK_MAX_LINK_LENGTH) {
    return { ok: false, reason: 'invalid-url', message: `编码后的链接长度不能超过 ${FEEDBACK_MAX_LINK_LENGTH} 字符。` }
  }

  return { ok: true, href: parsed.href }
}

export function detectDisallowedUrlOrDomain(
  text: string,
): { kind: 'unsafe-scheme' | 'plain-url' | 'bare-domain'; match: string; message: string } | null {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  const links = /(?:\b[a-z][a-z0-9+.-]*:[/\\]{1,2}|\b(?:javascript|data|mailto|file|tel):|(?<!:)\/\/|\bwww\.)[^\s<>"'。，、；！？）】》]+|(?<![\p{L}\p{N}_.-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]+|[\p{Script=Han}]{2,})(?=[:/?#\s.,;!)\]}，。；！？）】》]|$)(?:[:/?#][^\s<>"'。，、；！？）】》]*)?/giu;
  const ipLink = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?=[:/?#])|\[[a-f0-9:]+:[a-f0-9:]*\](?=[:/?#])/i;
  const ip = ipLink.exec(normalized)
  if (ip) return { kind: 'plain-url', match: ip[0], message: FEEDBACK_LINK_POLICY_MESSAGE }
  for (const [link] of normalized.matchAll(links)) {
    const trimmed = link.replace(/[.,;!?)}\]]+$/u, '')
    if (!/^www\./i.test(trimmed) && localFilenames.test(trimmed)) continue
    const explicit = EXPLICIT_SCHEME_RE.test(trimmed)
    const url = trimmed.startsWith('//') ? 'https:' + trimmed : explicit ? trimmed : 'https://' + trimmed
    const checked = validateFeedbackHref(url)
    if (checked.ok) continue
    const kind = explicit && !HTTP_SCHEME_RE.test(trimmed)
      ? 'unsafe-scheme'
      : explicit || trimmed.startsWith('//') ? 'plain-url' : 'bare-domain'
    return { kind, match: link, message: FEEDBACK_LINK_POLICY_MESSAGE }
  }
  return null
}

export function normalizeRunText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\u200b/g, '')
}

function sameRunFormat(a: FeedbackRun, b: FeedbackRun): boolean {
  return Boolean(a.bold) === Boolean(b.bold)
    && Boolean(a.italic) === Boolean(b.italic)
    && (a.href ?? '') === (b.href ?? '')
}

export function normalizeFeedbackBlocks(blocks: readonly FeedbackBlock[]): FeedbackBlock[] {
  const result: FeedbackBlock[] = []
  for (const block of blocks) {
    const type = block.type === 'bullet' ? 'bullet' : 'paragraph'
    const mergedRuns: FeedbackRun[] = []
    for (const rawRun of block.runs) {
      const text = normalizeRunText(rawRun.text)
      if (!text) continue
      const next: FeedbackRun = { text }
      if (rawRun.bold) next.bold = true
      if (rawRun.italic) next.italic = true
      if (rawRun.href) next.href = rawRun.href
      const prev = mergedRuns[mergedRuns.length - 1]
      if (prev && sameRunFormat(prev, next)) {
        prev.text += next.text
      } else {
        mergedRuns.push(next)
      }
    }
    const hasVisibleText = mergedRuns.some(run => run.text.trim().length > 0)
    if (hasVisibleText) {
      result.push({ type, runs: mergedRuns })
    }
  }
  return result
}

export function measureFeedbackBlocks(blocks: readonly FeedbackBlock[]): FeedbackBodyMetrics {
  let runs = 0
  let chars = 0
  for (const block of blocks) {
    runs += block.runs.length
    for (const run of block.runs) {
      chars += run.text.length
    }
  }
  return { blocks: blocks.length, runs, chars }
}
