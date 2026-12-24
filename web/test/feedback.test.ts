import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  ALLOWED_FEEDBACK_LINK_HOSTS,
  createFeedbackRequestId,
  createRequestIdController,
  detectDisallowedUrlOrDomain,
  FEEDBACK_ENDPOINT,
  FEEDBACK_FALLBACK_URL,
  FEEDBACK_MAX_BLOCKS,
  FEEDBACK_MAX_CHARS,
  FEEDBACK_MAX_LINK_LENGTH,
  FEEDBACK_MAX_RUNS,
  FEEDBACK_TITLE_MAX_LENGTH,
  isUuidV4,
  measureFeedbackBlocks,
  normalizeFeedbackBlocks,
  readNativeFeedbackEnvironment,
  resolveFeedbackEnvironment,
  sanitizePastedHtmlDocument,
  sanitizePlainPastedText,
  submitFeedbackReport,
  validateAndBuildFeedbackPayload,
  validateFeedbackHref,
  type FeedbackBlock,
  type MinimalDomNode,
} from '../src/feedback.ts'

function textNode(text: string): MinimalDomNode {
  return { nodeType: 3, nodeName: '#text', textContent: text }
}

function elNode(
  tag: string,
  children: MinimalDomNode[] = [],
  attrs: Record<string, string> = {},
): MinimalDomNode {
  return {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    textContent: children.map(c => c.textContent ?? '').join(''),
    childNodes: children,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null
    },
  }
}

test('request IDs follow submitted content, including undo, environment opt-out and a new report', () => {
  const first = createFeedbackRequestId()
  const second = createFeedbackRequestId()
  assert.ok(isUuidV4(first))
  assert.ok(isUuidV4(second))
  assert.notEqual(first, second)

  const ctrl = createRequestIdController()
  const id1 = ctrl.current()
  assert.ok(isUuidV4(id1))

  const draft = {
    requestId: id1, product: 'DD' as const, kind: 'review' as const, title: '', rating: 5 as const, body: [],
  }
  assert.equal(ctrl.forSubmission(draft).requestId, id1)
  assert.deepEqual(ctrl.forSubmission({ ...draft, body: [] }), draft)
  const changed = { ...draft, environment: { client: 'web' as const, version: '0.1.0' } }
  const id2 = ctrl.forSubmission(changed).requestId
  assert.ok(isUuidV4(id2))
  assert.notEqual(id2, id1)
  assert.equal(ctrl.forSubmission({ ...changed, requestId: id2 }).requestId, id2)
  const optedOut = ctrl.forSubmission(draft)
  assert.notEqual(optedOut.requestId, id2)
  assert.equal(ctrl.current(), optedOut.requestId)

  const id3 = ctrl.reset()
  assert.ok(isUuidV4(id3))
  assert.notEqual(id3, optedOut.requestId)
  assert.equal(ctrl.forSubmission(draft).requestId, id3)
})

test('validateFeedbackHref allows exact Bilibili hosts over http(s) and rejects unsafe or disallowed URLs', () => {
  const expectedHosts = [
    'bilibili.com',
    'www.bilibili.com',
    'm.bilibili.com',
    'space.bilibili.com',
    'live.bilibili.com',
    't.bilibili.com',
    'b23.tv',
  ]
  assert.deepEqual([...ALLOWED_FEEDBACK_LINK_HOSTS].sort(), [...expectedHosts].sort())

  for (const host of expectedHosts) {
    const httpsRes = validateFeedbackHref(`https://${host}/video/BV1xx?p=1#top`)
    assert.equal(httpsRes.ok, true, `expected https://${host} to be allowed`)
    const httpRes = validateFeedbackHref(`http://${host}/12345`)
    assert.equal(httpRes.ok, true, `expected http://${host} to be allowed`)
  }

  // Case-insensitive host normalization.
  const upperRes = validateFeedbackHref('HTTPS://LIVE.BILIBILI.COM/123')
  assert.equal(upperRes.ok, true)
  if (upperRes.ok) assert.equal(upperRes.href, 'https://live.bilibili.com/123')

  // Disallowed hosts, subdomains, suffix tricks, external domains.
  for (const badHost of [
    'https://api.bilibili.com/x',
    'https://evil.bilibili.com/x',
    'https://sub.b23.tv/abc',
    'https://bilibili.com.evil.com/x',
    'https://bilibili.com./x',
    'https://example.com/x',
    'https://vr287.com/openvup-app/DD/feedback',
    'http://127.0.0.1/x',
  ]) {
    const res = validateFeedbackHref(badHost)
    assert.equal(res.ok, false, `expected ${badHost} to be rejected`)
  }

  // Unsafe schemes & protocol-relative URLs.
  for (const badScheme of [
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:user@bilibili.com',
    'ftp://bilibili.com/file',
    '//live.bilibili.com/123',
  ]) {
    const res = validateFeedbackHref(badScheme)
    assert.equal(res.ok, false, `expected ${badScheme} to be rejected`)
    if (!res.ok) assert.equal(res.reason, 'unsafe-scheme')
  }

  // Bare link domains.
  for (const bare of ['bilibili.com', 'www.bilibili.com/video/BV1', 'b23.tv/abc', 'example.com/a']) {
    const res = validateFeedbackHref(bare)
    assert.equal(res.ok, false, `expected bare domain ${bare} to be rejected`)
    if (!res.ok) assert.equal(res.reason, 'bare-domain')
  }

  // Credentials in authority.
  for (const cred of [
    'https://user:pass@live.bilibili.com/123',
    'https://user@www.bilibili.com/123',
    'https://@bilibili.com/123',
  ]) {
    const res = validateFeedbackHref(cred)
    assert.equal(res.ok, false, `expected credential URL ${cred} to be rejected`)
    if (!res.ok) assert.equal(res.reason, 'credentials')
  }

  // Non-default ports.
  for (const portUrl of [
    'https://live.bilibili.com:8443/123',
    'http://live.bilibili.com:8080/123',
    'https://www.bilibili.com:80/123',
    'http://www.bilibili.com:443/123',
  ]) {
    const res = validateFeedbackHref(portUrl)
    assert.equal(res.ok, false, `expected non-default port ${portUrl} to be rejected`)
    if (!res.ok) assert.equal(res.reason, 'non-default-port')
  }
})

test('detectDisallowedUrlOrDomain rejects plain URLs, unsafe schemes and bare domains without false positives', () => {
  assert.equal(detectDisallowedUrlOrDomain('请看 https://evil.example/path')?.kind, 'plain-url')
  assert.equal(detectDisallowedUrlOrDomain('请看https://live.bilibili.com/123'), null)
  assert.equal(detectDisallowedUrlOrDomain('协议 //evil.example/a')?.kind, 'plain-url')
  assert.equal(detectDisallowedUrlOrDomain('点击javascript:alert(1)')?.kind, 'unsafe-scheme')
  assert.equal(detectDisallowedUrlOrDomain('打开 data:text/html,hi')?.kind, 'unsafe-scheme')
  assert.equal(detectDisallowedUrlOrDomain('访问 evil.com/phish')?.kind, 'bare-domain')
  assert.equal(detectDisallowedUrlOrDomain('查看 bilibili.com/video/BV1'), null)
  assert.equal(detectDisallowedUrlOrDomain('打开 b23.tv/abc 看看'), null)
  assert.equal(detectDisallowedUrlOrDomain('www.google.com')?.kind, 'bare-domain')

  // Safe technical text should NOT trigger false positives.
  assert.equal(detectDisallowedUrlOrDomain('版本 0.1.0 在 16 路画质下偶尔卡顿，平均耗时 1.5 秒。'), null)
  assert.equal(detectDisallowedUrlOrDomain('检查 App.tsx 和 master.m3u8 没有异常'), null)
})

test('paste sanitization blocks disallowed HTML hrefs and plain URLs while preserving rich styles and allowed links', () => {
  // Valid rich HTML with bold, italic, bullet, allowed link, and stripped script/img.
  const safeBody = elNode('body', [
    elNode('script', [textNode('window.evil = 1')]),
    elNode('p', [
      elNode('strong', [textNode('加粗')]),
      textNode(' 与 '),
      elNode('em', [textNode('斜体')]),
      textNode(' '),
      elNode('a', [textNode('B站直播間')], { href: 'https://live.bilibili.com/21452505' }),
    ]),
    elNode('ul', [
      elNode('li', [elNode('span', [textNode('第一条')], { style: 'font-weight: 700; font-style: italic' })]),
      elNode('li', [textNode('第二条')]),
    ]),
    elNode('img', [], { src: 'https://evil.example/pixel.png' }),
  ])

  const okResult = sanitizePastedHtmlDocument(safeBody)
  assert.equal(okResult.ok, true)
  if (okResult.ok) {
    assert.deepEqual(okResult.blocks, [
      {
        type: 'paragraph',
        runs: [
          { text: '加粗', bold: true },
          { text: ' 与 ' },
          { text: '斜体', italic: true },
          { text: ' ' },
          { text: 'B站直播間', href: 'https://live.bilibili.com/21452505' },
        ],
      },
      {
        type: 'bullet',
        runs: [{ text: '第一条', bold: true, italic: true }],
      },
      {
        type: 'bullet',
        runs: [{ text: '第二条' }],
      },
    ])
  }

  // Disallowed external HTML href must be rejected completely.
  const evilHrefBody = elNode('body', [
    elNode('p', [
      elNode('strong', [textNode('保留')]),
      elNode('a', [textNode('外链')], { href: 'https://evil.example/phish' }),
    ]),
  ])
  const blockedHref = sanitizePastedHtmlDocument(evilHrefBody)
  assert.equal(blockedHref.ok, false)

  // Disallowed javascript: href must be rejected.
  const xssHrefBody = elNode('body', [
    elNode('a', [textNode('点我')], { href: 'javascript:alert(1)' }),
  ])
  const blockedXss = sanitizePastedHtmlDocument(xssHrefBody)
  assert.equal(blockedXss.ok, false)

  // Plain pasted URL must be rejected.
  const blockedPlain = sanitizePlainPastedText('请访问 https://evil.example/a')
  assert.equal(blockedPlain.ok, false)

  // Bare Bilibili links are allowed; full-width outside links are rejected.
  assert.equal(sanitizePlainPastedText('请打开 b23.tv/xyz').ok, true)
  assert.equal(sanitizePlainPastedText('ｈｔｔｐｓ：／／other.test/a').ok, false)
  assert.equal(sanitizePlainPastedText('https://www.bilibili.com/video/BV1').ok, true)
  assert.equal(sanitizePlainPastedText('打开 example.com/path').ok, false)

  // Plain clean multi-line text succeeds as paragraphs.
  const cleanPlain = sanitizePlainPastedText('第一段描述\r\n第二段描述')
  assert.equal(cleanPlain.ok, true)
  if (cleanPlain.ok) {
    assert.deepEqual(cleanPlain.blocks, [
      { type: 'paragraph', runs: [{ text: '第一段描述' }] },
      { type: 'paragraph', runs: [{ text: '第二段描述' }] },
    ])
  }
})

test('resolveFeedbackEnvironment supports native desktop metadata and coarse web metadata without raw UA', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

  // Native desktop environment overrides web and strips unexpected extra keys.
  const nativeWin = {
    openvupDDFeedbackEnvironment: {
      client: 'desktop',
      version: '0.4.2',
      os: 'macos',
      arch: 'aarch64',
      cookie: 'secret',
      rawUA: 'Mozilla/5.0',
    },
  }
  assert.deepEqual(readNativeFeedbackEnvironment(nativeWin), {
    client: 'desktop',
    version: '0.4.2',
    os: 'macos',
    arch: 'aarch64',
  })
  assert.deepEqual(resolveFeedbackEnvironment({ win: nativeWin, webVersion: pkg.version }), {
    client: 'desktop',
    version: '0.4.2',
    os: 'macos',
    arch: 'aarch64',
  })

  // Web environment uses web/package.json version and coarse OS/browser only.
  const rawUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.85 Safari/537.36'
  const webEnv = resolveFeedbackEnvironment({
    win: {},
    nav: { userAgent: rawUa, platform: 'MacIntel' },
    webVersion: pkg.version,
  })
  assert.deepEqual(webEnv, {
    client: 'web',
    version: pkg.version,
    os: 'macOS',
    browser: 'Chrome',
  })
  assert.ok(!JSON.stringify(webEnv).includes('131.0.6778.85'))
  assert.ok(!JSON.stringify(webEnv).includes('Mozilla/5.0'))

  // Edge detection does not get misclassified as Chrome.
  const edgeEnv = resolveFeedbackEnvironment({
    win: {},
    nav: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      platform: 'Win32',
    },
    webVersion: pkg.version,
  })
  assert.deepEqual(edgeEnv, {
    client: 'web',
    version: pkg.version,
    os: 'Windows',
    browser: 'Edge',
  })
})

test('validateAndBuildFeedbackPayload enforces issue/suggestion/review rules, limits, and environment opt-out', () => {
  const requestId = createFeedbackRequestId()
  const env = { client: 'web' as const, version: '0.1.0', os: 'macOS', browser: 'Chrome' }

  // Issue requires title and body; omits rating.
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'issue',
      title: '   ',
      rating: 5,
      blocks: [{ type: 'paragraph', runs: [{ text: '有内容' }] }],
      includeEnvironment: true,
      environment: env,
    }).ok,
    false,
  )
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'issue',
      title: '黑屏问题',
      rating: 5,
      blocks: [],
      includeEnvironment: true,
      environment: env,
    }).ok,
    false,
  )

  const issueRes = validateAndBuildFeedbackPayload({
    requestId,
    kind: 'issue',
    title: ' 播放黑屏 ',
    rating: 4,
    blocks: [{ type: 'paragraph', runs: [{ text: '步骤一', bold: true }] }],
    includeEnvironment: true,
    environment: env,
  })
  assert.equal(issueRes.ok, true)
  if (issueRes.ok) {
    assert.deepEqual(issueRes.payload, {
      requestId,
      product: 'DD',
      kind: 'issue',
      title: '播放黑屏',
      body: [{ type: 'paragraph', runs: [{ text: '步骤一', bold: true }] }],
      environment: env,
    })
    assert.equal('rating' in issueRes.payload, false)
  }

  // Review requires integer rating 1..5, allows empty title and rating-only empty body, and supports environment opt-out.
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'review',
      title: '',
      rating: null,
      blocks: [],
      includeEnvironment: false,
      environment: env,
    }).ok,
    false,
  )
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'review',
      title: '',
      rating: 3.5,
      blocks: [],
      includeEnvironment: false,
      environment: env,
    }).ok,
    false,
  )

  const reviewRes = validateAndBuildFeedbackPayload({
    requestId,
    kind: 'review',
    title: '   ',
    rating: 5,
    blocks: [],
    includeEnvironment: false,
    environment: env,
  })
  assert.equal(reviewRes.ok, true)
  if (reviewRes.ok) {
    assert.deepEqual(reviewRes.payload, {
      requestId,
      product: 'DD',
      kind: 'review',
      title: '',
      rating: 5,
      body: [],
    })
    assert.equal('environment' in reviewRes.payload, false)
  }

  // Title > 120 chars rejected.
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'suggestion',
      title: 'a'.repeat(FEEDBACK_TITLE_MAX_LENGTH + 1),
      rating: null,
      blocks: [{ type: 'paragraph', runs: [{ text: 'x' }] }],
      includeEnvironment: false,
      environment: env,
    }).ok,
    false,
  )

  // Max 40 blocks, 200 runs, 5000 chars enforced.
  const tooManyBlocks: FeedbackBlock[] = Array.from({ length: FEEDBACK_MAX_BLOCKS + 1 }, (_, i) => ({
    type: 'paragraph',
    runs: [{ text: `段 ${i}` }],
  }))
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'issue',
      title: '段落超限',
      rating: null,
      blocks: tooManyBlocks,
      includeEnvironment: false,
      environment: env,
    }).ok,
    false,
  )

  const tooManyRuns: FeedbackBlock[] = [{
    type: 'paragraph',
    runs: Array.from({ length: FEEDBACK_MAX_RUNS + 1 }, (_, i) => ({
      text: 'x',
      ...(i % 2 === 0 ? { bold: true as const } : { italic: true as const }),
    })),
  }]
  assert.equal(measureFeedbackBlocks(normalizeFeedbackBlocks(tooManyRuns)).runs, FEEDBACK_MAX_RUNS + 1)
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'issue',
      title: '片段超限',
      rating: null,
      blocks: tooManyRuns,
      includeEnvironment: false,
      environment: env,
    }).ok,
    false,
  )

  const tooManyChars: FeedbackBlock[] = [{
    type: 'paragraph',
    runs: [{ text: 'a'.repeat(FEEDBACK_MAX_CHARS + 1) }],
  }]
  assert.equal(
    validateAndBuildFeedbackPayload({
      requestId,
      kind: 'issue',
      title: '字数超限',
      rating: null,
      blocks: tooManyChars,
      includeEnvironment: false,
      environment: env,
    }).ok,
    false,
  )
})

test('feedback rejects oversized encoded links, control characters and payloads before delivery', () => {
  const base = 'https://live.bilibili.com/'
  const longest = base + 'a'.repeat(FEEDBACK_MAX_LINK_LENGTH - base.length)
  assert.equal(validateFeedbackHref(longest).ok, true)
  for (const href of [longest + 'b', base + '界'.repeat(180), base + '\u202e123']) {
    assert.equal(validateFeedbackHref(href).ok, false)
  }
  const input = {
    requestId: createFeedbackRequestId().toUpperCase(),
    kind: 'issue' as const, title: '反馈', rating: null, includeEnvironment: true,
    environment: { client: 'desktop' as const, version: '0.3.3', os: 'windows', arch: 'x86_64' },
    blocks: [{ type: 'paragraph' as const, runs: [{ text: 'Cafe\u0301' }] }],
  }
  const valid = validateAndBuildFeedbackPayload(input)
  assert.ok(valid.ok)
  assert.equal(valid.payload.requestId, input.requestId.toLowerCase())
  assert.equal(valid.payload.body[0].runs[0].text, 'Café')
  assert.deepEqual(valid.payload.environment, input.environment)
  for (const title of ['a\tb', 'test\u0001x', 'a\u202eb']) {
    assert.equal(validateAndBuildFeedbackPayload({ ...input, title }).ok, false)
  }
  const invalidText = validateAndBuildFeedbackPayload({
    ...input, blocks: [{ type: 'paragraph', runs: [{ text: 'a\u2067b' }] }],
  })
  assert.equal(invalidText.ok, false)
  const tooLarge = validateAndBuildFeedbackPayload({
    ...input,
    blocks: [{ type: 'paragraph', runs: Array.from({ length: 45 }, (_, i) => ({
      text: '链接', href: longest.slice(0, -2) + i,
    })) }],
  })
  assert.ok(!tooLarge.ok)
  assert.match(tooLarge.message, /64 KiB/)
})

test('submitFeedbackReport sends private JSON POST, handles 201/200 receipts, 409, 429, and timeout', async () => {
  assert.equal(FEEDBACK_ENDPOINT, 'https://vr287.com/api/openvup-feedback/v1/reports')
  assert.equal(FEEDBACK_FALLBACK_URL, 'https://vr287.com/openvup-app/DD/feedback')

  const payload = {
    requestId: createFeedbackRequestId(),
    product: 'DD' as const,
    kind: 'review' as const,
    title: '',
    rating: 5 as const,
    body: [],
  }

  let capturedUrl = ''
  let capturedInit: RequestInit | undefined
  const receipt = { id: createFeedbackRequestId(), receivedAt: '2026-12-05T10:00:00.000Z' }
  const res201 = await submitFeedbackReport(payload, {
    fetchImpl: async (input, init) => {
      capturedUrl = String(input)
      capturedInit = init
      return new Response(JSON.stringify(receipt), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  assert.equal(capturedUrl, FEEDBACK_ENDPOINT)
  assert.equal(capturedInit?.method, 'POST')
  assert.equal(capturedInit?.credentials, 'omit')
  assert.equal(capturedInit?.redirect, 'error')
  assert.equal(capturedInit?.referrerPolicy, 'no-referrer')
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), payload)
  assert.equal(res201.ok, true)
  if (res201.ok) {
    assert.equal(res201.status, 201)
    assert.deepEqual(res201.receipt, receipt)
  }

  // 200 receipt also accepted.
  const res200 = await submitFeedbackReport(payload, {
    fetchImpl: async () => new Response(JSON.stringify(receipt), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  })
  assert.equal(res200.ok, true)
  if (res200.ok) assert.deepEqual(res200.receipt, receipt)

  for (const invalid of [{ ...receipt, id: 'not-an-id' }, { ...receipt, receivedAt: '2026-22-10' }]) {
    const result = await submitFeedbackReport(payload, {
      fetchImpl: async () => new Response(JSON.stringify(invalid), { status: 200 }),
    })
    assert.ok(!result.ok)
    assert.match(result.message, /格式异常/)
  }
  const conflict = await submitFeedbackReport(payload, {
    fetchImpl: async () => new Response(null, { status: 409 }),
  })
  assert.ok(!conflict.ok)
  assert.equal(conflict.status, 409)
  assert.match(conflict.message, /编号已用于其他反馈/)

  // 429 rate-limited response with Retry-After header.
  const res429 = await submitFeedbackReport(payload, {
    fetchImpl: async () => new Response(JSON.stringify({ error: 'rate_limited' }), {
      status: 429,
      headers: { 'Retry-After': '45' },
    }),
  })
  assert.equal(res429.ok, false)
  if (!res429.ok) {
    assert.equal(res429.status, 429)
    assert.equal(res429.retryAfterSeconds, 45)
    assert.match(res429.message, /429/)
    assert.match(res429.message, /45/)
  }

  // Timeout aborts in-flight fetch.
  const resTimeout = await submitFeedbackReport(payload, {
    timeoutMs: 25,
    fetchImpl: (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'))
      })
    }),
  })
  assert.equal(resTimeout.ok, false)
  if (!resTimeout.ok) {
    assert.equal(resTimeout.timedOut, true)
  }
  const stalledReceipt = await submitFeedbackReport(payload, {
    timeoutMs: 25,
    fetchImpl: async (_input, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')))
      },
    }), { status: 201 }),
  })
  assert.ok(!stalledReceipt.ok)
  assert.equal(stalledReceipt.timedOut, true)
})
