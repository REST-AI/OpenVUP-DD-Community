import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createRoot } from 'solid-js'
import {
  desktopAccountPickerStorageKey,
  desktopFollowingsKey,
  desktopSessionKey,
  getDesktopAccountBridge,
  hasDesktopAccountPickerSeen,
  markDesktopAccountPickerSeen,
  mergeDesktopPlayback,
  onDesktopStatusCheckRequest,
  parseDesktopAccountList,
  parseDesktopAccountStatus,
  parseDesktopFollowings,
  parseDesktopPlayback,
  readDesktopPlayback,
  sanitizeDesktopAvatarUrl,
  supportsDesktopAccountPicker,
  supportsDesktopDanmakuSend,
  type DesktopAccountBridge,
  type DesktopAccountIdentity,
  type DesktopAccountStatus,
  type DesktopFollowingsResult,
} from '../src/desktop-account.ts'
import { useDesktopAccount } from '../src/use-desktop-account.ts'
import {
  clearEmoteCache,
  danmakuBridgeChannel,
  desktopReadOnlySendError,
  fetchDesktopDanmakuTextLimit,
  fetchRoomEmotes,
  sendDanmaku,
} from '../src/danmaku-send.ts'
import type { LiveChannel, SendDanmakuPayload } from '../src/live-danmaku.ts'

function installMockDesktopWindow(
  t: TestContext,
  bridge: Partial<DesktopAccountBridge> | undefined,
  options: { search?: string; isIframe?: boolean; onPostMessage?: (data: unknown) => void } = {},
) {
  const origin = 'http://127.0.0.1:5341'
  const fullBridge: DesktopAccountBridge | undefined = bridge ? {
    status: bridge.status ?? (async () => ({
      phase: 'idle',
      authorized: false,
      sendAuthorized: false,
      account: null,
      updatedAt: null,
      error: null,
      purgePending: false,
    })),
    followings: bridge.followings ?? (async () => ({ status: 'permission', anchors: [] })),
    authorize: bridge.authorize ?? (async () => {}),
    refresh: bridge.refresh ?? (async () => {}),
    ...(bridge.refreshIfStale ? { refreshIfStale: bridge.refreshIfStale } : {}),
    forget: bridge.forget ?? (async () => {}),
    ...(bridge.setSendAuthorization ? { setSendAuthorization: bridge.setSendAuthorization } : {}),
    ...(bridge.sendDanmaku ? { sendDanmaku: bridge.sendDanmaku } : {}),
    danmakuTextLimit: bridge.danmakuTextLimit,
    emotes: bridge.emotes ?? (async () => ({ ok: false, code: 'permission', error: '请先授权 DD 读取直播间表情。' })),
    playback: bridge.playback ?? (async () => null),
    ...(bridge.listAccounts ? { listAccounts: bridge.listAccounts } : {}),
    ...(bridge.selectAccount ? { selectAccount: bridge.selectAccount } : {}),
    ...(bridge.addAccount ? { addAccount: bridge.addAccount } : {}),
  } : undefined

  const mockWindow: Record<string, unknown> = {
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    postMessage(data: unknown) {
      options.onPostMessage?.(data)
    },
  }
  mockWindow.top = options.isIframe ? {} : mockWindow
  if (fullBridge !== undefined) {
    mockWindow.openvupDDDesktopAccount = fullBridge
  }

  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: mockWindow })
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin, search: options.search ?? '' },
  })
  t.after(() => {
    clearEmoteCache()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation)
    else Reflect.deleteProperty(globalThis, 'location')
  })
  return fullBridge
}

test('getDesktopAccountBridge only activates in desktop main window and never fabricates native in Web', t => {
  installMockDesktopWindow(t, undefined)
  assert.equal(getDesktopAccountBridge(), null)

  installMockDesktopWindow(t, {}, { search: '?view=danmaku' })
  assert.equal(getDesktopAccountBridge(), null)

  installMockDesktopWindow(t, {}, { isIframe: true })
  assert.equal(getDesktopAccountBridge(), null)

  const bridge = installMockDesktopWindow(t, {})
  assert.equal(getDesktopAccountBridge(), bridge)
})

test('parseDesktopAccountStatus and parseDesktopFollowings sanitize payloads and redact URLs in errors', () => {
  const status = parseDesktopAccountStatus({
    phase: 'ready',
    authorized: true,
    account: { uid: '123456', name: ' 测试用户 ' },
    updatedAt: 1700000123456,
    error: '异常 https://secret.cdn.example/live/stream.m3u8?token=abc 请重试',
    purgePending: false,
  })
  assert.ok(status)
  assert.equal(status.phase, 'ready')
  assert.equal(status.sendAuthorized, false)
  assert.deepEqual(status.account, { uid: '123456', name: '测试用户' })
  assert.equal(status.error, '异常  请重试')
  assert.equal(desktopSessionKey(status), '123456:1700000123456')

  const sendEnabledStatus = parseDesktopAccountStatus({
    phase: 'ready',
    authorized: true,
    sendAuthorized: true,
    account: { uid: '123456', name: '测试用户' },
    updatedAt: 1700000123456,
    error: null,
    purgePending: false,
  })
  assert.ok(sendEnabledStatus)
  assert.equal(sendEnabledStatus.sendAuthorized, true)

  const badSendFlagStatus = parseDesktopAccountStatus({
    phase: 'ready',
    authorized: true,
    sendAuthorized: 'true',
    account: { uid: '123456', name: '测试用户' },
    updatedAt: null,
    error: null,
    purgePending: false,
  })
  assert.ok(badSendFlagStatus)
  assert.equal(badSendFlagStatus.sendAuthorized, false)

  assert.equal(parseDesktopAccountStatus({ phase: 'bogus' }), null)
  assert.equal(desktopSessionKey({ ...status, phase: 'expired' }), '')

  const followings = parseDesktopFollowings({
    status: 'ready',
    anchors: [
      { id: '1001', name: '主播甲', title: '杂谈', live: true, popularity: 520 },
      { id: 'not-a-room', name: '非法', title: '', live: true, popularity: 10 },
      { id: '1002', name: '主播乙', title: '', live: false, popularity: 999 },
    ],
  })
  assert.equal(followings.status, 'ready')
  assert.deepEqual(followings.anchors, [
    { id: '1001', name: '主播甲', title: '杂谈', live: true, popularity: 520 },
    { id: '1002', name: '主播乙', title: '', live: false, popularity: null },
  ])

  const signedOut = parseDesktopFollowings({
    status: 'signed-out',
    anchors: [{ id: '1001', name: '旧数据', title: '', live: true, popularity: 1 }],
  })
  assert.deepEqual(signedOut, { status: 'signed-out', anchors: [] })
})

test('desktop text limits belong to the requested room and active account', async t => {
  const limit = { roomId: '1001', uid: '9001', maxLength: 40 }
  installMockDesktopWindow(t, {
    danmakuTextLimit: async () => ({ ok: true, ...limit }),
  })
  assert.deepEqual(await fetchDesktopDanmakuTextLimit('1001', '9001'), limit)
  assert.equal(await fetchDesktopDanmakuTextLimit('1002', '9001'), null)
  assert.equal(await fetchDesktopDanmakuTextLimit('1001', '9002'), null)
  assert.equal(await fetchDesktopDanmakuTextLimit('1001', '9001', AbortSignal.abort()), null)
})

test('fetchRoomEmotes uses desktop bridge with catalog validation, cache invalidation, and no extension prompt', async t => {
  let statusCheckHints = 0
  const unsubscribe = onDesktopStatusCheckRequest(() => { statusCheckHints += 1 })
  t.after(unsubscribe)

  let mode: 'ready' | 'expired' = 'ready'
  let resolveSlow: ((value: unknown) => void) | null = null
  installMockDesktopWindow(t, {
    emotes: async roomId => {
      if (roomId === '2002') {
        return new Promise(resolve => { resolveSlow = resolve as (value: unknown) => void }) as ReturnType<DesktopAccountBridge['emotes']>
      }
      if (mode === 'expired') {
        return { ok: false, code: 'bili-signed-out', error: '请重新授权哔哩哔哩登录。' }
      }
      return {
        ok: true,
        catalog: {
          roomId,
          maxLength: 30,
          source: 'desktop',
          packs: [
            {
              id: 'room-1001',
              name: '房间专属',
              scope: 'room',
              emotes: [
                { token: '[应援]', unique: 'room_1001_support', url: 'https://i0.hdslb.com/bfs/emote/support.png', dmType: 1, unlocked: true },
                { token: '[恶意图]', unique: 'room_1001_bad', url: 'https://evil.example/a.png', dmType: 1, unlocked: true },
              ],
            },
          ],
        },
      }
    },
  })
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 404 }))

  const catalog = await fetchRoomEmotes('1001')
  assert.equal(catalog.source, 'desktop')
  assert.equal(catalog.maxLength, 30)
  const roomPack = catalog.packs.find(pack => pack.scope === 'room')
  assert.ok(roomPack)
  assert.equal(roomPack.emotes[0].url, 'https://i0.hdslb.com/bfs/emote/support.png')
  // Untrusted emote domain is stripped by existing catalog sanitization.
  assert.equal(roomPack.emotes[1].url, '')
  assert.equal(fetchMock.mock.callCount(), 0)

  // Clear cache while an in-flight desktop emote request is pending: stale result must not repopulate cache.
  const pendingSlow = fetchRoomEmotes('2002')
  clearEmoteCache()
  resolveSlow!({
    ok: true,
    catalog: {
      roomId: '2002',
      maxLength: 20,
      source: 'desktop',
      packs: [{ id: 'stale', name: '旧账号', scope: 'room', emotes: [{ token: '[旧]', unique: 'old', url: '', dmType: 1, unlocked: true }] }],
    },
  })
  await pendingSlow
  mode = 'expired'
  clearEmoteCache()
  const expired = await fetchRoomEmotes('1001')
  assert.equal(expired.source, 'fallback')
  assert.equal(statusCheckHints, 1)
  assert.ok(expired.notice && !expired.notice.includes('扩展'))
})

test('sendDanmaku rejects cleanly on legacy desktop hosts lacking sendDanmaku without posting to server', async t => {
  const posted: unknown[] = []
  const legacyBridge = installMockDesktopWindow(t, {}, { onPostMessage: data => posted.push(data) })
  assert.equal(supportsDesktopDanmakuSend(legacyBridge ?? null), false)
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const result = await sendDanmaku({ roomId: '1001', text: '测试弹幕' })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.code, 'permission')
    assert.equal(result.error, desktopReadOnlySendError)
    assert.ok(!result.error.includes('安装扩展'))
  }
  assert.equal(fetchMock.mock.callCount(), 0)
  assert.deepEqual(posted, [])
})

test('sendDanmaku treats a contradictory desktop receipt as unconfirmed', async t => {
  installMockDesktopWindow(t, {
    sendDanmaku: async () => ({ ok: true as const, delivery: 'unknown' as const }),
  })
  const result = await sendDanmaku({ roomId: '1001', text: '等待核对' })
  assert.ok(!result.ok && result.delivery === 'unknown')
})

test('sendDanmaku uses desktop native transport, handles receipts/errors/unknown delivery, and never retries across transports', async t => {
  let statusCheckHints = 0
  const unsubscribe = onDesktopStatusCheckRequest(() => { statusCheckHints += 1 })
  t.after(unsubscribe)

  const posted: unknown[] = []
  const submitted: SendDanmakuPayload[] = []
  type Mode =
    | 'ok-text'
    | 'ok-emote'
    | 'rate-limited'
    | 'muted'
    | 'signed-out'
    | 'permission'
    | 'definite-unavailable'
    | 'unknown-reply'
    | 'reject'
    | 'malformed'
    | 'hang'
  let mode: Mode = 'ok-text'

  const bridge = installMockDesktopWindow(t, {
    setSendAuthorization: async () => {},
    sendDanmaku: async payload => {
      submitted.push(payload)
      if (mode === 'ok-text') {
        return { ok: true, messageId: '9007199254740996', cooldownMs: 1500 }
      }
      if (mode === 'ok-emote') {
        return { ok: true, messageId: '42001' }
      }
      if (mode === 'rate-limited') {
        return { ok: false, code: 'rate-limited', error: '发送过快，请稍候。', retryAfterMs: 3000 }
      }
      if (mode === 'muted') {
        return { ok: false, code: 'muted', error: '禁言中 https://secret.example/x' }
      }
      if (mode === 'signed-out') {
        return { ok: false, code: 'bili-signed-out', error: '请重新授权本机 B 站账号。' }
      }
      if (mode === 'permission') {
        return { ok: false, code: 'permission', error: '请开启弹幕发送授权。' }
      }
      if (mode === 'definite-unavailable') {
        return { ok: false, code: 'unavailable', error: 'B 站拒绝了发送请求（-352）。' }
      }
      if (mode === 'unknown-reply') {
        return { ok: false, code: 'unavailable', delivery: 'unknown', error: 'B 站未确认发送结果，请到直播间核对。' }
      }
      if (mode === 'reject') {
        throw new Error('IPC channel closed')
      }
      if (mode === 'malformed') {
        return { queued: true } as unknown as Awaited<ReturnType<NonNullable<DesktopAccountBridge['sendDanmaku']>>>
      }
      return new Promise(() => {})
    },
  }, { onPostMessage: data => posted.push(data) })

  assert.equal(supportsDesktopDanmakuSend(bridge ?? null), true)
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))

  // 1. Plain text success returns transport: 'desktop' and trims text without undefined emoticonUnique.
  const textOk = await sendDanmaku({ roomId: '1001', text: '  你好世界  ', dmType: 0, emoticonUnique: undefined })
  assert.deepEqual(textOk, { ok: true, messageId: '9007199254740996', cooldownMs: 1500, transport: 'desktop' })
  assert.deepEqual(submitted[0], { roomId: '1001', text: '你好世界', dmType: 0 })
  assert.equal('emoticonUnique' in submitted[0], false)

  // 2. Room emote success preserves dmType: 1 and emoticonUnique.
  mode = 'ok-emote'
  const emoteOk = await sendDanmaku({ roomId: '1001', text: '[打call]', dmType: 1, emoticonUnique: 'room_1001_call' })
  assert.deepEqual(emoteOk, { ok: true, messageId: '42001', cooldownMs: undefined, transport: 'desktop' })
  assert.deepEqual(submitted[1], { roomId: '1001', text: '[打call]', dmType: 1, emoticonUnique: 'room_1001_call' })

  // 3. Definite failure codes preserve retryAfterMs, sanitize URLs, and do not mark unknown delivery.
  mode = 'rate-limited'
  const limited = await sendDanmaku({ roomId: '1001', text: '快了' })
  assert.deepEqual(limited, { ok: false, code: 'rate-limited', error: '发送过快，请稍候。', retryAfterMs: 3000 })

  mode = 'muted'
  const muted = await sendDanmaku({ roomId: '1001', text: '被禁言' })
  assert.deepEqual(muted, { ok: false, code: 'muted', error: '禁言中' })

  mode = 'definite-unavailable'
  const rejected = await sendDanmaku({ roomId: '1001', text: '被拒' })
  assert.deepEqual(rejected, { ok: false, code: 'unavailable', error: 'B 站拒绝了发送请求（-352）。' })

  // 4. Signed-out & permission prompt status re-check.
  mode = 'signed-out'
  const signedOut = await sendDanmaku({ roomId: '1001', text: '过期' })
  assert.equal(signedOut.ok, false)
  if (!signedOut.ok) {
    assert.equal(signedOut.code, 'bili-signed-out')
    assert.equal(signedOut.delivery, undefined)
  }

  mode = 'permission'
  const perm = await sendDanmaku({ roomId: '1001', text: '无授权' })
  assert.equal(perm.ok, false)
  if (!perm.ok) {
    assert.equal(perm.code, 'permission')
    assert.equal(perm.delivery, undefined)
  }
  assert.equal(statusCheckHints, 2)

  // 5. Explicit unknown reply, IPC rejection, malformed reply, timeout, and abort-after-submit all return delivery: 'unknown'.
  mode = 'unknown-reply'
  const unknownReply = await sendDanmaku({ roomId: '1001', text: '未知1' })
  assert.ok(!unknownReply.ok && unknownReply.delivery === 'unknown')

  mode = 'reject'
  const ipcLost = await sendDanmaku({ roomId: '1001', text: '未知2' })
  assert.ok(!ipcLost.ok && ipcLost.delivery === 'unknown')

  mode = 'malformed'
  const malformed = await sendDanmaku({ roomId: '1001', text: '未知3' })
  assert.ok(!malformed.ok && malformed.delivery === 'unknown')

  mode = 'hang'
  const timedOut = await sendDanmaku({ roomId: '1001', text: '超时' }, { timeoutMs: 20 })
  assert.ok(!timedOut.ok && timedOut.delivery === 'unknown')

  const controller = new AbortController()
  const abortedAfterSubmit = sendDanmaku({ roomId: '1001', text: '提交后中断' }, { signal: controller.signal, timeoutMs: 5000 })
  controller.abort()
  const abortRes = await abortedAfterSubmit
  assert.ok(!abortRes.ok && abortRes.delivery === 'unknown')

  // 6. Pre-aborted signal never submits to native IPC.
  const submittedBefore = submitted.length
  const preAborted = await sendDanmaku({ roomId: '1001', text: '未提交' }, { signal: AbortSignal.abort() })
  assert.ok(!preAborted.ok && preAborted.delivery === undefined)
  assert.equal(submitted.length, submittedBefore)

  // 7. No cross-transport retry to extension bridge or HTTP fetch ever happened.
  assert.equal(fetchMock.mock.callCount(), 0)
  assert.equal(posted.filter(item => (item as { channel?: string })?.channel === danmakuBridgeChannel).length, 0)
})

test('desktop playback overlay preserves public metadata, validates URLs, supports cancellation, and falls back silently', async t => {
  const publicChannel: LiveChannel = {
    id: '1727076670',
    name: '公开主播名',
    title: '公开直播标题',
    live: true,
    playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
    currentQn: 150,
    qualityOptions: [{ qn: 150, label: '高清', url: 'http://127.0.0.1:8765/studio/360p/index.m3u8' }],
    hasQualityChoices: false,
  }

  // Valid overlay merges playback/qualities while keeping public name and title.
  const validOverlay = parseDesktopPlayback('1727076670', {
    id: '1727076670',
    live: true,
    playback: 'https://live-cdn.example/live/1080p.m3u8?sig=secret',
    currentQn: 10000,
    qualityOptions: [
      { qn: 150, label: '高清', url: 'https://live-cdn.example/live/360p.m3u8?sig=secret' },
      { qn: 10000, label: '原画', url: 'https://live-cdn.example/live/1080p.m3u8?sig=secret' },
      { qn: 250, label: '非法协议', url: 'javascript:alert(1)' },
    ],
    hasQualityChoices: true,
  })
  assert.ok(validOverlay)
  assert.equal(validOverlay.qualityOptions?.length, 2)

  const merged = mergeDesktopPlayback(publicChannel, validOverlay)
  assert.equal(merged.name, '公开主播名')
  assert.equal(merged.title, '公开直播标题')
  assert.equal(merged.playback, 'https://live-cdn.example/live/1080p.m3u8?sig=secret')
  assert.equal(merged.currentQn, 10000)
  assert.equal(merged.hasQualityChoices, true)

  // Mismatched room ID or missing playback keeps public channel intact.
  assert.equal(parseDesktopPlayback('1727076670', { id: '9999', live: true, playback: 'https://a.example/x.m3u8' }), null)
  assert.equal(mergeDesktopPlayback(publicChannel, { id: '1727076670', live: true }), publicChannel)

  // Guest / non-ready never invokes bridge.playback.
  let calls = 0
  let expiredHints = 0
  let releaseHang = () => {}
  installMockDesktopWindow(t, {
    playback: async (roomId, allQualities) => {
      calls += 1
      if (roomId === '111') throw new Error('failed https://secret-cdn.example/token=leak')
      if (roomId === '222') return new Promise(resolve => { releaseHang = () => resolve(null) })
      if (roomId === '333') return null
      return {
        id: roomId,
        live: true,
        playback: allQualities
          ? 'https://auth.example/1080.m3u8'
          : 'https://auth.example/720.m3u8',
        currentQn: allQualities ? 10000 : 250,
      }
    },
  })

  assert.equal(await readDesktopPlayback('444', false, { ready: false }), null)
  assert.equal(calls, 0)

  // Error never leaks CDN URL and resolves to null.
  assert.equal(await readDesktopPlayback('111', false, { ready: true }), null)

  // Abort cancels immediately without waiting for hanging promise.
  const controller = new AbortController()
  const cancelledPromise = readDesktopPlayback('222', false, { ready: true, signal: controller.signal, timeoutMs: 5000 })
  controller.abort()
  assert.equal(await cancelledPromise, null)

  // Timeout resolves cleanly to null.
  // The first hanging call still holds the fast slot, so this one times out only after it starts: release first.
  releaseHang()
  assert.equal(await readDesktopPlayback('222', false, { ready: true, timeoutMs: 25 }), null)
  releaseHang()

  // Null triggers expired-hint check.
  assert.equal(await readDesktopPlayback('333', false, { ready: true, onExpiredHint: () => { expiredHints += 1 } }), null)
  assert.equal(expiredHints, 1)
})

test('readDesktopPlayback keeps native concurrency at 2 (one fast lane, one full lane) until raw IPC settles', async t => {
  let active = 0
  let peak = 0
  const releases: Array<() => void> = []
  const started: string[] = []
  installMockDesktopWindow(t, {
    playback: (roomId, allQualities) => {
      active += 1
      peak = Math.max(peak, active)
      started.push(`${allQualities ? 'full' : 'fast'}:${roomId}`)
      return new Promise(resolve => releases.push(() => { active -= 1; resolve({ id: roomId, live: true }) }))
    },
  })
  const full = readDesktopPlayback('501', true, { ready: true, timeoutMs: 10 })
  const fast = ['601', '602', '603', '604'].map(id => readDesktopPlayback(id, false, { ready: true, timeoutMs: 10 }))
  const secondFull = new AbortController()
  const skipped = readDesktopPlayback('502', true, { ready: true, signal: secondFull.signal })
  secondFull.abort()
  assert.equal(await skipped, null)
  assert.equal(await full, null) // caller timeout returns early, but the slot is still held
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(started, ['full:501', 'fast:601'])
  assert.equal(peak, 2)
  while (started.length < 5 || releases.length) {
    releases.shift()?.()
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  await Promise.all(fast)
  assert.equal(peak, 2)
  assert.ok(!started.includes('full:502'))
})

test('parseDesktopAccountStatus, desktopFollowingsKey, and parseDesktopFollowings support revision metadata and legacy compatibility', () => {
  const withRevision = parseDesktopAccountStatus({
    phase: 'ready',
    authorized: true,
    sendAuthorized: false,
    account: { uid: '42001', name: '新版账号' },
    updatedAt: 1000,
    followingsRevision: 7,
    followingsUpdatedAt: 2500,
    followingsStatus: 'loading',
    error: null,
    purgePending: false,
  })
  assert.ok(withRevision)
  assert.equal(withRevision.followingsRevision, 7)
  assert.equal(withRevision.followingsUpdatedAt, 2500)
  assert.equal(withRevision.followingsStatus, 'loading')
  assert.equal(desktopSessionKey(withRevision), '42001:1000')
  assert.equal(desktopFollowingsKey(withRevision), '42001:rev:7')

  const legacy = parseDesktopAccountStatus({
    phase: 'ready',
    authorized: true,
    sendAuthorized: false,
    account: { uid: '42001', name: '旧版账号' },
    updatedAt: 1000,
    error: null,
    purgePending: false,
  })
  assert.ok(legacy)
  assert.equal('followingsRevision' in legacy, false)
  assert.equal('followingsUpdatedAt' in legacy, false)
  assert.equal('followingsStatus' in legacy, false)
  assert.equal(desktopFollowingsKey(legacy), '42001:1000')

  const loadingWithCache = parseDesktopFollowings({
    status: 'loading',
    revision: 7,
    uid: '42001',
    anchors: [{ id: '1001', name: '缓存主播', title: '歌回', live: true, popularity: 320 }],
  })
  assert.deepEqual(loadingWithCache, {
    status: 'loading',
    revision: 7,
    uid: '42001',
    anchors: [{ id: '1001', name: '缓存主播', title: '歌回', live: true, popularity: 320 }],
  })

  const errorWithCache = parseDesktopFollowings({
    status: 'error',
    revision: 8,
    uid: '42001',
    anchors: [{ id: '1001', name: '缓存主播', title: '歌回', live: true, popularity: 320 }],
  })
  assert.equal(errorWithCache.status, 'error')
  assert.equal(errorWithCache.anchors.length, 1)

  const permission = parseDesktopFollowings({
    status: 'permission',
    revision: 9,
    uid: null,
    anchors: [{ id: '1001', name: '不可泄露', title: '', live: true, popularity: 10 }],
  })
  assert.deepEqual(permission, { status: 'permission', revision: 9, uid: null, anchors: [] })
})

test('useDesktopAccount fast-polls slow followings past 2.5s window, keeps cached anchors, and drops stale IPC races', async t => {
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const anchorA = { id: '1001', name: '主播甲', title: '歌回', live: true, popularity: 500 }
  const anchorB = { id: '1002', name: '主播乙', title: '杂谈', live: true, popularity: 800 }
  const anchorOther = { id: '2001', name: '切号主播', title: '', live: false, popularity: null }

  let nowMs = 100_000
  let currentStatus: DesktopAccountStatus = {
    phase: 'ready',
    authorized: true,
    sendAuthorized: false,
    account: { uid: '9001', name: '测试号A' },
    updatedAt: 1000,
    followingsRevision: 1,
    followingsUpdatedAt: 1000,
    followingsStatus: 'ready',
    error: null,
    purgePending: false,
  }
  let currentFollowings: DesktopFollowingsResult = {
    status: 'ready',
    revision: 1,
    uid: '9001',
    anchors: [anchorA],
  }
  let refreshIfStaleCalls = 0
  let authorizeCalls = 0
  const deferredFollowings: Array<(value: DesktopFollowingsResult) => void> = []
  let deferNextFollowings = false

  installMockDesktopWindow(t, {
    status: async () => ({ ...currentStatus }),
    followings: async () => {
      if (deferNextFollowings) {
        deferNextFollowings = false
        return new Promise<DesktopFollowingsResult>(resolve => {
          deferredFollowings.push(resolve)
        })
      }
      return { ...currentFollowings, anchors: [...currentFollowings.anchors] }
    },
    authorize: async () => { authorizeCalls += 1 },
    refresh: async () => {
      currentStatus = {
        ...currentStatus,
        followingsRevision: (currentStatus.followingsRevision ?? 0) + 1,
        followingsStatus: 'loading',
      }
      currentFollowings = {
        status: 'loading',
        revision: currentStatus.followingsRevision,
        uid: currentStatus.account?.uid ?? null,
        anchors: [anchorA],
      }
    },
    refreshIfStale: async () => {
      refreshIfStaleCalls += 1
      currentStatus = {
        ...currentStatus,
        followingsRevision: (currentStatus.followingsRevision ?? 0) + 1,
        followingsStatus: 'loading',
      }
      currentFollowings = {
        status: 'loading',
        revision: currentStatus.followingsRevision,
        uid: currentStatus.account?.uid ?? null,
        anchors: [anchorA],
      }
    },
  })

  let dispose!: () => void
  const ctrl = createRoot(d => {
    dispose = d
    return useDesktopAccount({
      fastPollMs: 15,
      readyPollMs: 10_000,
      postActionFastWindowMs: 35,
      staleRefreshCooldownMs: 60_000,
      now: () => nowMs,
    })
  })
  t.after(() => dispose())
  ctrl.checkStatus()

  await wait(30)
  assert.equal(ctrl.followings()?.status, 'ready')
  assert.deepEqual(ctrl.followings()?.anchors, [anchorA])
  const sessionBefore = ctrl.sessionRevision()

  // 1. Trigger refreshIfStale when stale: keeps cached anchorA while loading, keeps fast-polling past postActionFastWindowMs (35ms).
  await ctrl.refreshIfStale()
  assert.equal(refreshIfStaleCalls, 1)
  await wait(20)
  assert.equal(ctrl.followings()?.status, 'loading')
  assert.deepEqual(ctrl.followings()?.anchors, [anchorA])
  assert.equal(ctrl.sessionRevision(), sessionBefore)

  // Within cooldown, repeated refreshIfStale does NOT call native again.
  await ctrl.refreshIfStale()
  assert.equal(refreshIfStaleCalls, 1)

  // Wait longer than postActionFastWindowMs (35ms), simulating slow >2.5s refresh.
  await wait(70)
  currentStatus = {
    ...currentStatus,
    followingsRevision: 3,
    followingsUpdatedAt: nowMs,
    followingsStatus: 'ready',
  }
  currentFollowings = {
    status: 'ready',
    revision: 3,
    uid: '9001',
    anchors: [anchorA, anchorB],
  }
  // Because fast-polling continued while followingsStatus === 'loading', revision 3 is picked up within ~50ms (not 10s!).
  await wait(50)
  assert.equal(ctrl.followings()?.status, 'ready')
  assert.deepEqual(ctrl.followings()?.anchors, [anchorA, anchorB])
  assert.equal(ctrl.sessionRevision(), sessionBefore)

  // 2. IPC race: slow rev 4 followings() resolves AFTER rev 5 already applied -> stale rev 4 is discarded.
  deferNextFollowings = true
  currentStatus = { ...currentStatus, followingsRevision: 4, followingsStatus: 'loading' }
  ctrl.checkStatus()
  await wait(20)
  assert.equal(deferredFollowings.length, 1)

  currentStatus = { ...currentStatus, followingsRevision: 5, followingsStatus: 'ready' }
  currentFollowings = { status: 'ready', revision: 5, uid: '9001', anchors: [anchorB] }
  ctrl.checkStatus()
  await wait(30)
  assert.deepEqual(ctrl.followings()?.anchors, [anchorB])

  // Now resolve the stale rev 4 response late.
  deferredFollowings.shift()!({ status: 'ready', revision: 4, uid: '9001', anchors: [anchorA] })
  await wait(20)
  assert.deepEqual(ctrl.followings()?.anchors, [anchorB])

  // 3. Account switch discards late in-flight followings from previous account.
  deferNextFollowings = true
  currentStatus = { ...currentStatus, followingsRevision: 6, followingsStatus: 'loading' }
  ctrl.checkStatus()
  await wait(20)
  assert.equal(deferredFollowings.length, 1)

  currentStatus = {
    ...currentStatus,
    account: { uid: '9002', name: '测试号B' },
    updatedAt: 2000,
    followingsRevision: 1,
    followingsUpdatedAt: 2000,
    followingsStatus: 'ready',
  }
  currentFollowings = { status: 'ready', revision: 1, uid: '9002', anchors: [anchorOther] }
  ctrl.checkStatus()
  await wait(30)
  assert.deepEqual(ctrl.followings()?.anchors, [anchorOther])

  // Late response from old uid 9001 must be ignored.
  deferredFollowings.shift()!({ status: 'ready', revision: 6, uid: '9001', anchors: [anchorA, anchorB] })
  await wait(20)
  assert.deepEqual(ctrl.followings()?.anchors, [anchorOther])

  // 4. Expired status clears anchors and refreshIfStale never triggers re-auth.
  currentStatus = {
    ...currentStatus,
    phase: 'expired',
    authorized: false,
    account: null,
    updatedAt: null,
    followingsRevision: 2,
    followingsUpdatedAt: null,
    followingsStatus: 'signed-out',
  }
  ctrl.checkStatus()
  await wait(30)
  assert.deepEqual(ctrl.followings(), { status: 'signed-out', anchors: [] })
  nowMs += 120_000
  await ctrl.refreshIfStale()
  assert.equal(authorizeCalls, 0)
})

test('useDesktopAccount remains compatible with legacy bridge lacking followingsRevision and refreshIfStale', async t => {
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const anchorA = { id: '3001', name: '旧桥接主播', title: '', live: true, popularity: 100 }
  let followCalls = 0
  let refreshCalls = 0

  installMockDesktopWindow(t, {
    status: async () => ({
      phase: 'ready',
      authorized: true,
      sendAuthorized: false,
      account: { uid: '7777', name: '旧桥接账号' },
      updatedAt: 5000,
      error: null,
      purgePending: false,
    }),
    followings: async () => {
      followCalls += 1
      if (followCalls < 3) return { status: 'loading', anchors: [] }
      return { status: 'ready', anchors: [anchorA] }
    },
    refresh: async () => { refreshCalls += 1 },
  })

  let dispose!: () => void
  const ctrl = createRoot(d => {
    dispose = d
    return useDesktopAccount({
      fastPollMs: 15,
      readyPollMs: 10_000,
      postActionFastWindowMs: 20,
    })
  })
  t.after(() => dispose())
  ctrl.checkStatus()

  await wait(90)
  assert.equal(ctrl.followings()?.status, 'ready')
  assert.deepEqual(ctrl.followings()?.anchors, [anchorA])

  // refreshIfStale on legacy bridge only checks status and never triggers destructive refresh().
  await ctrl.refreshIfStale()
  assert.equal(refreshCalls, 0)
})

test('supportsDesktopAccountPicker, avatar sanitization, and account list parsing', t => {
  const legacyBridge = installMockDesktopWindow(t, {})
  assert.equal(supportsDesktopAccountPicker(legacyBridge ?? null), false)
  assert.equal(supportsDesktopAccountPicker(null), false)

  const pickerBridge = installMockDesktopWindow(t, {
    listAccounts: async () => [],
    selectAccount: async () => {},
    addAccount: async () => {},
  })
  assert.equal(supportsDesktopAccountPicker(pickerBridge ?? null), true)

  assert.equal(
    sanitizeDesktopAvatarUrl('http://i0.hdslb.com/bfs/face/abc123.jpg'),
    'https://i0.hdslb.com/bfs/face/abc123.jpg',
  )
  assert.equal(sanitizeDesktopAvatarUrl('https://evil.example.com/bfs/face/abc.jpg'), undefined)
  assert.equal(sanitizeDesktopAvatarUrl('https://i0.hdslb.com/other/abc.jpg'), undefined)
  assert.equal(sanitizeDesktopAvatarUrl('https://user:pass@i0.hdslb.com/bfs/face/abc.jpg'), undefined)

  const parsed = parseDesktopAccountList([
    { uid: '1001', name: ' 主号 ', avatar: 'https://i1.hdslb.com/bfs/face/main.jpg' },
    { uid: '1001', name: '重复主号' },
    { uid: 'bad-uid', name: '无效' },
    { uid: '2002', name: '小号', avatar: 'https://evil.example/bfs/face/x.jpg' },
  ])
  assert.deepEqual(parsed, [
    { uid: '1001', name: '主号', avatar: 'https://i1.hdslb.com/bfs/face/main.jpg' },
    { uid: '2002', name: '小号' },
  ])
})

test('desktop account picker first-run acknowledgement persists with versioned key', () => {
  const store = new Map<string, string>()
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
  }
  assert.equal(hasDesktopAccountPickerSeen(storage), false)
  markDesktopAccountPickerSeen(storage)
  assert.equal(store.get(desktopAccountPickerStorageKey), '1')
  assert.equal(hasDesktopAccountPickerSeen(storage), true)
})

test('useDesktopAccount selectAccount and addAccount trigger status poll and isolate followings across identities', async t => {
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  let activeAccount: DesktopAccountIdentity = { uid: '1001', name: '主号' }
  const anchorA = { id: '4001', name: '主号关注主播', title: '', live: true, popularity: 100 }
  const anchorB = { id: '4002', name: '小号关注主播', title: '', live: true, popularity: 200 }
  let statusCalls = 0
  let revision = 1

  installMockDesktopWindow(t, {
    status: async () => {
      statusCalls += 1
      return {
        phase: 'ready',
        authorized: true,
        sendAuthorized: false,
        account: activeAccount,
        updatedAt: 1000 + revision,
        followingsRevision: revision,
        followingsStatus: 'ready',
        error: null,
        purgePending: false,
      }
    },
    followings: async () => ({
      status: 'ready',
      uid: activeAccount.uid,
      revision,
      anchors: activeAccount.uid === '1001' ? [anchorA] : [anchorB],
    }),
    listAccounts: async () => [
      { uid: '1001', name: '主号', avatar: 'https://i0.hdslb.com/bfs/face/a.jpg' },
      { uid: '2002', name: '小号', avatar: 'https://i0.hdslb.com/bfs/face/b.jpg' },
    ],
    selectAccount: async (uid: string) => {
      if (uid === '9999') throw new Error('账号已过期')
      activeAccount = { uid, name: uid === '2002' ? '小号' : '主号' }
      revision += 1
    },
    addAccount: async () => {
      activeAccount = { uid: '3003', name: '新扫码账号' }
      revision += 1
    },
  })

  let dispose!: () => void
  const ctrl = createRoot(d => {
    dispose = d
    return useDesktopAccount({
      fastPollMs: 15,
      readyPollMs: 10_000,
      postActionFastWindowMs: 30,
    })
  })
  t.after(() => dispose())
  assert.equal(ctrl.pickerSupported, true)

  ctrl.checkStatus()
  await wait(50)
  assert.equal(ctrl.status()?.account?.uid, '1001')
  assert.deepEqual(ctrl.followings()?.anchors, [anchorA])

  // Failed selectAccount rejects with native Chinese error and does not mutate active account.
  await assert.rejects(() => ctrl.selectAccount('9999'), /账号已过期/)
  assert.equal(ctrl.status()?.account?.uid, '1001')

  // Successful selectAccount polls status and replaces followings with the new identity's anchors.
  const callsBeforeSelect = statusCalls
  await ctrl.selectAccount('2002')
  await wait(50)
  assert.ok(statusCalls > callsBeforeSelect)
  assert.equal(ctrl.status()?.account?.uid, '2002')
  assert.deepEqual(ctrl.followings()?.anchors, [anchorB])

  // Successful addAccount polls status and switches to the newly authorized identity.
  await ctrl.addAccount()
  await wait(50)
  assert.equal(ctrl.status()?.account?.uid, '3003')
})

test('useDesktopAccount listAccounts shares one in-flight Promise across concurrent calls', async t => {
  let listCalls = 0
  let releaseList: (() => void) | null = null

  installMockDesktopWindow(t, {
    listAccounts: async () => {
      listCalls += 1
      await new Promise<void>(resolve => { releaseList = resolve })
      return [{ uid: '1001', name: '主号' }]
    },
    selectAccount: async () => {},
    addAccount: async () => {},
  })

  let dispose!: () => void
  const ctrl = createRoot(d => {
    dispose = d
    return useDesktopAccount({ fastPollMs: 50, readyPollMs: 10_000 })
  })
  t.after(() => dispose())

  const p1 = ctrl.listAccounts()
  const p2 = ctrl.listAccounts()
  assert.equal(listCalls, 1)
  releaseList!()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.deepEqual(r1, [{ uid: '1001', name: '主号' }])
  assert.deepEqual(r2, [{ uid: '1001', name: '主号' }])

  // After settling, a subsequent call starts a fresh read.
  const p3 = ctrl.listAccounts()
  assert.equal(listCalls, 2)
  releaseList!()
  assert.deepEqual(await p3, [{ uid: '1001', name: '主号' }])
})
