import { choose, openChoice } from './choice.ts'
import { expect, test, type Page } from '@playwright/test'

type MockAnchor = {
  id: string
  name: string
  title: string
  live: boolean | null
  popularity: number | null
}

type MockSendPlan =
  | { mode: 'ok'; messageId?: string; cooldownMs?: number }
  | { mode: 'fail'; code: string; error: string; retryAfterMs?: number; delivery?: 'unknown' }
  | { mode: 'reject'; error?: string }
  | { mode: 'deferred'; resolveWith: Record<string, unknown> }

type MockDesktopState = {
  phase: 'idle' | 'checking' | 'authorizing' | 'ready' | 'expired' | 'revoking' | 'error'
  authorized: boolean
  sendAuthorized?: boolean
  legacyReadOnlyHost?: boolean
  account: { uid: string; name: string } | null
  updatedAt: number | null
  followingsRevision?: number
  followingsUpdatedAt?: number | null
  followingsStatus?: 'loading' | 'ready' | 'permission' | 'signed-out' | 'error'
  enableRefreshIfStale?: boolean
  error: string | null
  purgePending: boolean
  anchors: MockAnchor[]
  emotesByRoom?: Record<string, unknown>
  danmakuTextLimitByRoom?: Record<string, unknown>
  playbackByRoom?: Record<string, { initial?: unknown; all?: unknown; mode?: 'ok' | 'null' | 'throw' | 'hang'; allMode?: 'hang' }>
  sendQueue?: MockSendPlan[]
}

async function mockBaseRoutes(page: Page) {
  await page.route('http://127.0.0.1:8765/**', route => route.abort())
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/setup', route => {
    if (route.request().method() === 'PUT') return route.fulfill({ status: 204, body: '' })
    return route.fulfill({ json: { mode: 'local' } })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/watch?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({
    json: { states: {} },
  }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({
    status: 404,
    json: { error: '' },
  }))
}

async function installSyntheticDesktopBridge(page: Page, initial: MockDesktopState) {
  await page.addInitScript((seed: MockDesktopState) => {
    const state = {
      phase: seed.phase,
      authorized: seed.authorized,
      sendAuthorized: seed.sendAuthorized ?? false,
      account: seed.account,
      updatedAt: seed.updatedAt,
      followingsRevision: seed.followingsRevision,
      followingsUpdatedAt: seed.followingsUpdatedAt,
      followingsStatus: seed.followingsStatus,
      error: seed.error,
      purgePending: seed.purgePending,
      anchors: seed.anchors ?? [],
      emotesByRoom: seed.emotesByRoom ?? {},
      danmakuTextLimitByRoom: seed.danmakuTextLimitByRoom ?? {},
      playbackByRoom: seed.playbackByRoom ?? {},
      sendQueue: [...(seed.sendQueue ?? [])] as MockSendPlan[],
      setSendAuthDeferred: false,
      setSendAuthError: null as string | null,
    }
    const calls = {
      status: 0,
      followings: 0,
      authorize: 0,
      refresh: 0,
      refreshIfStale: 0,
      forget: 0,
      setSendAuthorization: [] as boolean[],
      sendDanmaku: [] as Array<Record<string, unknown>>,
      extensionBridgePosts: [] as Array<Record<string, unknown>>,
      emotes: [] as string[],
      danmakuTextLimit: [] as string[],
      playback: [] as Array<{ roomId: string; allQualities: boolean }>,
    }
    const pendingPlaybackResolvers: Array<() => void> = []
    const pendingSendResolvers: Array<() => void> = []
    const pendingSetSendAuthResolvers: Array<() => void> = []

    window.addEventListener('message', event => {
      if (event.data?.channel === 'openvup-dd:danmaku') {
        calls.extensionBridgePosts.push(event.data)
      }
    })

    const control = {
      state,
      calls,
      setState(patch: Partial<MockDesktopState>) {
        Object.assign(state, patch)
      },
      enqueueSend(plan: MockSendPlan) {
        state.sendQueue.push(plan)
      },
      setSendAuthOptions(options: { deferred?: boolean; error?: string | null }) {
        if (options.deferred !== undefined) state.setSendAuthDeferred = options.deferred
        if (options.error !== undefined) state.setSendAuthError = options.error
      },
      releasePendingSend() {
        pendingSendResolvers.shift()?.()
      },
      releasePendingSetSendAuth() {
        pendingSetSendAuthResolvers.shift()?.()
      },
      releaseHangingPlayback() {
        while (pendingPlaybackResolvers.length) {
          pendingPlaybackResolvers.shift()?.()
        }
      },
    }

    const baseBridge = {
      async status() {
        calls.status += 1
        const base = {
          phase: state.phase,
          authorized: state.authorized,
          account: state.account ? { ...state.account } : null,
          updatedAt: state.updatedAt,
          ...(state.followingsRevision !== undefined ? { followingsRevision: state.followingsRevision } : {}),
          ...(state.followingsUpdatedAt !== undefined ? { followingsUpdatedAt: state.followingsUpdatedAt } : {}),
          ...(state.followingsStatus !== undefined ? { followingsStatus: state.followingsStatus } : {}),
          error: state.error,
          purgePending: state.purgePending,
        }
        return seed.legacyReadOnlyHost ? base : { ...base, sendAuthorized: state.sendAuthorized }
      },
      async followings() {
        calls.followings += 1
        const status = state.followingsStatus ?? (state.phase === 'ready'
          ? 'ready'
          : (state.phase === 'checking' || state.phase === 'authorizing')
            ? 'loading'
            : state.phase === 'expired'
              ? 'signed-out'
              : state.phase === 'error'
                ? 'error'
                : 'permission')
        const includeAnchors = status === 'ready'
          || (state.followingsRevision !== undefined && (status === 'loading' || status === 'error'))
        return {
          status,
          ...(state.followingsRevision !== undefined ? { revision: state.followingsRevision } : {}),
          ...(state.followingsRevision !== undefined ? { uid: state.account?.uid ?? null } : {}),
          anchors: includeAnchors ? state.anchors.map(anchor => ({ ...anchor })) : [],
        }
      },
      async authorize() {
        calls.authorize += 1
        if (state.purgePending || state.phase === 'revoking') return
        state.phase = 'authorizing'
        state.error = null
      },
      async refresh() {
        calls.refresh += 1
        if (state.purgePending || state.phase === 'revoking' || !state.authorized) return
        if (state.followingsRevision !== undefined && state.phase === 'ready') {
          state.followingsRevision += 1
          state.followingsStatus = 'loading'
          state.error = null
          return
        }
        state.phase = 'checking'
        state.error = null
      },
      ...(seed.enableRefreshIfStale
        ? {
            async refreshIfStale() {
              calls.refreshIfStale += 1
              if (state.phase !== 'ready' || state.purgePending) return
              if (state.followingsRevision !== undefined) {
                state.followingsRevision += 1
                state.followingsStatus = 'loading'
              }
            },
          }
        : {}),
      async forget() {
        calls.forget += 1
        state.phase = 'revoking'
        state.authorized = false
        state.sendAuthorized = false
        state.account = null
        state.anchors = []
        state.updatedAt = null
        state.error = null
        state.purgePending = true
      },
      async emotes(roomId: string) {
        calls.emotes.push(roomId)
        if (state.phase === 'expired') {
          return { ok: false, code: 'bili-signed-out', error: '请重新授权哔哩哔哩登录。' }
        }
        if (state.phase !== 'ready') {
          return { ok: false, code: 'permission', error: '请先授权 DD 读取直播间表情。' }
        }
        const entry = state.emotesByRoom[roomId]
        if (entry) return entry
        return { ok: false, code: 'unavailable', error: '直播间表情暂不可用。' }
      },
      ...(seed.danmakuTextLimitByRoom !== undefined
        ? {
            async danmakuTextLimit(roomId: string) {
              calls.danmakuTextLimit.push(roomId)
              if (state.phase === 'expired') {
                return { ok: false, code: 'bili-signed-out', error: '请重新授权哔哩哔哩登录。' }
              }
              if (state.phase !== 'ready' || !state.account) {
                return { ok: false, code: 'permission', error: '请先授权 DD 读取直播间字数上限。' }
              }
              const entry = state.danmakuTextLimitByRoom[roomId]
              if (entry) return entry
              return { ok: false, code: 'unavailable', error: '直播间字数上限暂不可用。' }
            },
          }
        : {}),
      async playback(roomId: string, allQualities: boolean) {
        calls.playback.push({ roomId, allQualities })
        if (state.phase !== 'ready') return null
        const entry = state.playbackByRoom[roomId]
        if (!entry || entry.mode === 'null') return null
        if (entry.mode === 'throw') {
          throw new Error('upstream failed https://secret-cdn.invalid/live.m3u8?sig=SHOULD_NEVER_LEAK')
        }
        if (entry.mode === 'hang') {
          await new Promise<void>(resolve => { pendingPlaybackResolvers.push(resolve) })
          return entry.initial ?? null
        }
        if (allQualities && entry.allMode === 'hang') await new Promise<void>(resolve => { pendingPlaybackResolvers.push(resolve) })
        return allQualities ? (entry.all ?? entry.initial ?? null) : (entry.initial ?? null)
      },
    }

    const bridge = Object.freeze(seed.legacyReadOnlyHost ? baseBridge : {
      ...baseBridge,
      async setSendAuthorization(enabled: boolean) {
        calls.setSendAuthorization.push(enabled)
        if (state.setSendAuthDeferred) {
          await new Promise<void>(resolve => { pendingSetSendAuthResolvers.push(resolve) })
        }
        if (state.setSendAuthError) {
          const message = state.setSendAuthError
          state.setSendAuthError = null
          throw new Error(message)
        }
        if (enabled && (state.phase !== 'ready' || !state.account)) {
          throw new Error('请先完成本机 B 站登录。')
        }
        state.sendAuthorized = enabled
      },
      async sendDanmaku(payload: Record<string, unknown>) {
        calls.sendDanmaku.push({ ...payload })
        const plan = state.sendQueue.shift()
        if (plan) {
          if (plan.mode === 'reject') {
            throw new Error(plan.error ?? 'IPC disconnected')
          }
          if (plan.mode === 'deferred') {
            await new Promise<void>(resolve => { pendingSendResolvers.push(resolve) })
            return plan.resolveWith
          }
          if (plan.mode === 'fail') {
            return {
              ok: false,
              code: plan.code,
              error: plan.error,
              ...(plan.retryAfterMs !== undefined ? { retryAfterMs: plan.retryAfterMs } : {}),
              ...(plan.delivery ? { delivery: plan.delivery } : {}),
            }
          }
          return {
            ok: true,
            ...(plan.messageId !== undefined ? { messageId: plan.messageId } : {}),
            ...(plan.cooldownMs !== undefined ? { cooldownMs: plan.cooldownMs } : {}),
          }
        }
        if (state.phase !== 'ready' || !state.account) {
          return { ok: false, code: 'bili-signed-out', error: '请在顶部工具栏登录或重新授权本机 B 站账号。' }
        }
        if (!state.sendAuthorized) {
          return { ok: false, code: 'permission', error: '请在本机 B 站账号菜单中开启弹幕发送授权。' }
        }
        return { ok: true, messageId: String(9000 + calls.sendDanmaku.length) }
      },
    })

    ;(window as unknown as { __ddDesktopMock?: typeof control }).__ddDesktopMock = control
    Object.defineProperty(window, 'openvupDDDesktopAccount', { value: bridge })
  }, initial)
}

test('desktop main window handles explicit login, cancel, no duplicate open, single followings read per updatedAt, refresh, and revoke', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.route('**/api/dd/live/search?*', route => route.fulfill({
    json: {
      hasMore: false,
      anchors: [
        { id: '8888', name: '星光公开主播', title: '公开直播', live: true, popularity: 99999 },
      ],
    },
  }))
  await installSyntheticDesktopBridge(page, {
    phase: 'idle',
    authorized: false,
    account: null,
    updatedAt: null,
    error: null,
    purgePending: false,
    anchors: [],
  })

  await page.goto('/?samples=3')
  // Bilibili desktop state never turns OpenVUP local mode into an OpenVUP cloud account.
  await expect(page.locator('.app')).toHaveAttribute('data-agent-session-mode', 'local')

  const trigger = page.getByTestId('desktop-bili-trigger')
  await expect(trigger).toBeVisible()
  await expect(trigger).toHaveText('B站登录')
  // Startup must never open login window automatically.
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { authorize: number } } }).__ddDesktopMock.calls.authorize)).toBe(0)

  // Explicit click starts authorize -> authorizing; clicking status button does not call authorize again.
  await trigger.click()
  await expect(trigger).toContainText('B站登录中')
  await trigger.click()
  await expect(page.getByTestId('desktop-bili-panel')).toContainText('请在弹出的哔哩哔哩登录窗口完成登录')
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { authorize: number } } }).__ddDesktopMock.calls.authorize)).toBe(1)

  // User cancels login window -> returns to idle with cancellation notice.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({ phase: 'idle', error: '已取消哔哩哔哩登录。' })
  })
  await expect(page.getByTestId('desktop-bili-notice')).toContainText('已取消哔哩哔哩登录')
  await expect(trigger).toHaveText('B站登录')

  // Re-click to log in -> ready with 2 followed anchors.
  await trigger.click()
  await expect(trigger).toContainText('B站登录中')
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'ready',
      authorized: true,
      account: { uid: '9001', name: '测试DD甲' },
      updatedAt: 1000,
      error: null,
      anchors: [
        { id: '1727076670', name: '星光关注主播', title: '歌回', live: true, popularity: 1200 },
        { id: '2002', name: '第二关注主播', title: '', live: false, popularity: null },
      ],
    })
  })
  await expect(trigger).toContainText('B站 · 测试DD甲')
  await expect(page.locator('.app')).toHaveAttribute('data-agent-session-mode', 'local')

  // Auto-join modal opens automatically with synced followed anchors (no browser extension required).
  const autoJoinDialog = page.getByRole('dialog', { name: '开播自动加入' })
  await expect(autoJoinDialog).toBeVisible()
  await expect(autoJoinDialog).toContainText('星光关注主播')
  await autoJoinDialog.getByRole('button', { name: '确认自动加入名单' }).click()
  await expect(autoJoinDialog).toHaveCount(0)

  // Repeated focus / status polls with unchanged updatedAt must NOT re-fetch full followings.
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForTimeout(150)
  await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
  await page.waitForTimeout(150)
  const countsAfterReady = await page.evaluate(() => ({
    status: (window as unknown as { __ddDesktopMock: { calls: { status: number } } }).__ddDesktopMock.calls.status,
    followings: (window as unknown as { __ddDesktopMock: { calls: { followings: number } } }).__ddDesktopMock.calls.followings,
  }))
  expect(countsAfterReady.status).toBeGreaterThanOrEqual(4)
  expect(countsAfterReady.followings).toBe(1)

  // AddRoomModal shows desktop followings status (no extension prompt) and ranks followed anchor before public result.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(addDialog).toContainText('已同步 2 位关注主播')
  await expect(addDialog).not.toContainText('桥接扩展')
  const search = addDialog.getByRole('combobox', { name: '直播源地址' })
  await search.fill('星光')
  await expect(addDialog.getByRole('option').first()).toContainText('星光关注主播')
  await expect(addDialog.getByRole('option').first()).toContainText('已关注')
  await expect(addDialog.getByRole('option').nth(1)).toContainText('星光公开主播')
  await addDialog.getByRole('button', { name: '取消' }).click()
  await expect(addDialog).toHaveCount(0)

  // Refresh via toolbar panel updates followings once when updatedAt advances.
  await trigger.click()
  const panel = page.getByTestId('desktop-bili-panel')
  await expect(panel).toContainText('本机 B 站账号')
  await expect(panel).toContainText('UID 9001')
  await panel.getByRole('button', { name: '刷新' }).click()
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'ready',
      authorized: true,
      account: { uid: '9001', name: '测试DD甲' },
      updatedAt: 2000,
      anchors: [
        { id: '1727076670', name: '星光关注主播', title: '歌回', live: true, popularity: 1200 },
        { id: '2002', name: '第二关注主播', title: '', live: false, popularity: null },
        { id: '3003', name: '新增关注主播', title: '', live: true, popularity: 500 },
      ],
    })
  })
  await expect(panel).toContainText('已同步 3 位关注主播')
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { followings: number } } }).__ddDesktopMock.calls.followings)).toBe(2)

  // Revoke clears old followings immediately and transitions revoking -> idle.
  await panel.getByRole('button', { name: '撤销授权' }).click()
  await expect(trigger).toContainText('正在撤销')
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({ phase: 'idle', purgePending: false, authorized: false, account: null, anchors: [], updatedAt: null })
  })
  await expect(trigger).toHaveText('B站登录')

  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await expect(addDialog).toContainText('未登录本机 B 站账号')
  await expect(addDialog).not.toContainText('星光关注主播')
  await expect(addDialog).not.toContainText('桥接扩展')
})

test('keeps the signed-in desktop viewing controls in the viewport without document overflow', async ({ page }) => {
  await mockBaseRoutes(page)
  const accountName = '直播观看测试长名称账号'
  const rooms = [{
    id: '9002', name: '测试主播', title: '测试房间', live: true,
    playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
  }]
  await page.route('**/api/dd/live/directory*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await installSyntheticDesktopBridge(page, {
    phase: 'ready', authorized: true, account: { uid: '9001', name: accountName },
    updatedAt: 1000, error: null, purgePending: false, anchors: [],
  })

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByRole('article', { name: '测试主播', exact: true })).toBeVisible()
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText(accountName)

  const controls = page.getByRole('button', { name: /^(显示|隐藏)观看控制$/ })
  const expectToolbarFits = async () => {
    for (const width of [2560, 2400, 1537, 1441, 1281, 1280, 1181, 1120, 1061, 1024, 961]) {
      await page.setViewportSize({ width, height: 800 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `document width at ${width}px`).toBeLessThanOrEqual(width)
      await expect(controls, `viewing controls at ${width}px`).toBeInViewport({ ratio: 1 })
    }
  }

  await expect(controls).toHaveAttribute('aria-pressed', 'true')
  await expectToolbarFits()
  await page.setViewportSize({ width: 884, height: 690 })
  const account = page.getByTestId('desktop-bili-trigger')
  await expect(account.locator('svg')).toBeVisible()
  await account.click()
  const menu = page.getByTestId('desktop-bili-panel')
  await expect(menu).toBeInViewport({ ratio: 1 })
  await menu.getByRole('button').first().click({ trial: true })
  await page.keyboard.press('1')
  await expect(page.getByTestId('pane-board')).toHaveAttribute('data-layout', 'auto')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(account).toBeFocused()
  await page.setViewportSize({ width: 961, height: 800 })
  // Entering the narrow drawer layout automatically collapsed the inspector.
  await expect(controls).toHaveAttribute('aria-pressed', 'false')
  await controls.click()
  await expect(controls).toHaveAttribute('aria-pressed', 'true')
  await page.getByTestId('topbar-studio-btn').click()
  await expect(page.getByTestId('studio-topbar')).toBeVisible()
  await controls.click()
  await expect(controls).toHaveAttribute('aria-pressed', 'false')
  await expectToolbarFits()
  await controls.click()
  await expect(controls).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(961)
})

test('desktop auto-restore reuses session without calling authorize, handles account switch, expiry, and purge retry', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'checking',
    authorized: true,
    account: null,
    updatedAt: null,
    error: null,
    purgePending: false,
    anchors: [],
  })

  await page.goto('/?samples=3')
  const trigger = page.getByTestId('desktop-bili-trigger')
  await expect(trigger).toContainText('B站同步中')

  // Rust auto-restore finishes without frontend calling authorize().
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'ready',
      authorized: true,
      account: { uid: '9001', name: '复用账号' },
      updatedAt: 1000,
      anchors: [{ id: '1001', name: '旧账号主播', title: '', live: true, popularity: 100 }],
    })
  })
  await expect(trigger).toContainText('B站 · 复用账号')
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { authorize: number } } }).__ddDesktopMock.calls.authorize)).toBe(0)

  // Account switch immediately replaces old followings with new account's followings.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'ready',
      authorized: true,
      account: { uid: '9002', name: '新账号乙' },
      updatedAt: 2000,
      anchors: [{ id: '2002', name: '新账号主播', title: '', live: true, popularity: 200 }],
    })
    window.dispatchEvent(new Event('focus'))
  })
  await expect(trigger).toContainText('B站 · 新账号乙')
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(addDialog).toContainText('新账号主播')
  await expect(addDialog).not.toContainText('旧账号主播')
  await addDialog.getByRole('button', { name: '取消' }).click()

  // Session expiration clears old followings and surfaces expired state.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'expired',
      authorized: true,
      account: null,
      updatedAt: null,
      error: '哔哩哔哩登录已过期，或尚未完成。请重新授权。',
      anchors: [],
    })
    window.dispatchEvent(new Event('focus'))
  })
  await expect(trigger).toContainText('B站已过期')
  await expect(page.getByTestId('desktop-bili-notice')).toContainText('哔哩哔哩登录已过期')

  // Pending purge error exposes retry-revoke action calling forget().
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'error',
      authorized: false,
      account: null,
      updatedAt: null,
      error: '尚未完成清除哔哩哔哩登录数据，请重试撤销授权。',
      purgePending: true,
      anchors: [],
    })
    window.dispatchEvent(new Event('focus'))
  })
  await expect(trigger).toContainText('待撤销 B站')
  await page.getByTestId('desktop-bili-notice').getByRole('button', { name: '重试撤销' }).click()
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { forget: number } } }).__ddDesktopMock.calls.forget)).toBe(1)
})

test('signed-in desktop distinguishes an empty room emote pack from missing login and preserves notices', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.route('https://**/*', route => route.abort())
  const rooms = ['24101', '24103'].map(id => ({ id, name: '模拟台' + id, title: '样本', live: true }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await installSyntheticDesktopBridge(page, {
    phase: 'ready', authorized: true, sendAuthorized: false, account: { uid: '9001', name: '表情测试号' },
    updatedAt: 1000, error: null, purgePending: false, anchors: [],
    emotesByRoom: {
      '24101': { ok: true, catalog: { roomId: '24101', packs: [] } },
      '24103': { ok: true, catalog: { roomId: '24103', packs: [], notice: '本场表情暂不可用' } },
    },
  })
  await page.goto('/?samples=3')
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('表情测试号')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  const hint = composer.getByTestId('emote-picker').locator('.composer-popover-hint')
  await expect(hint).toHaveText('当前直播间暂无可用的专属表情。')
  await choose(composer.getByRole('combobox', { name: '目标直播间' }), '24103')
  await expect(hint).toHaveText('本场表情暂不可用')
})

test('desktop text limit stays separate from the emote catalog and clears on revoke', async ({ page }) => {
  await mockBaseRoutes(page)
  const danmakuPostRequests: string[] = []
  await page.route('**/api/dd/live/danmaku', route => {
    danmakuPostRequests.push(route.request().url())
    return route.fulfill({ status: 501, json: { ok: false } })
  })
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({
    json: {
      rooms: [{
        id: '1727076670',
        name: '枝堇Sumire',
        title: '杂谈',
        live: true,
        playback: 'http://127.0.0.1:4173/__mock_hls__/public.m3u8',
      }],
    },
  }))
  await page.route('**/__mock_hls__/**', route => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n',
  }))
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    account: { uid: '9001', name: '表情测试号' },
    updatedAt: 1000,
    error: null,
    purgePending: false,
    anchors: [],
    danmakuTextLimitByRoom: {
      '1727076670': {
        ok: true,
        roomId: '1727076670',
        uid: '9001',
        maxLength: 40,
      },
    },
    emotesByRoom: {
      '1727076670': {
        ok: true,
        catalog: {
          roomId: '1727076670',
          maxLength: 20,
          source: 'desktop',
          packs: [
            {
              id: 'room-1727076670',
              name: '枝堇专属',
              scope: 'room',
              emotes: [
                {
                  token: '[枝堇打call]',
                  unique: 'room_1727076670_call',
                  url: 'https://i0.hdslb.com/bfs/emote/call.png',
                  dmType: 1,
                  unlocked: true,
                },
              ],
            },
          ],
        },
      },
    },
  })

  await page.goto('/?samples=3')
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('B站 · 表情测试号')

  // Add the room through normal AddRoomModal.
  await page.locator('[data-agent-capability="add-source.dialog"]').click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('1727076670')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)

  // Open composer and inspect desktop emotes + input validation + ungranted send guard.
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await expect(composer).toBeVisible()
  await expect(composer.getByTestId('composer-readonly-note')).toContainText('尚未开启弹幕发送授权')
  await expect(composer.getByRole('button', { name: '发送', exact: true })).toBeDisabled()

  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  const picker = page.getByTestId('emote-picker')
  await expect(picker).toContainText('枝堇专属')
  const roomEmoteBtn = picker.getByRole('button', { name: '查看房间表情 [枝堇打call]' })
  await expect(roomEmoteBtn).toBeVisible()
  // Clicking room emote before enabling send grant previews without sending danmaku.
  await roomEmoteBtn.click()
  await expect(composer.getByTestId('composer-status')).toContainText('尚未开启弹幕发送授权')
  expect(danmakuPostRequests).toEqual([])
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { sendDanmaku: unknown[] } } }).__ddDesktopMock.calls.sendDanmaku)).toEqual([])

  // The emote catalog stays at 20 while the text configuration allows 40.
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await input.fill('一二三四五六七八九十一二三四五六七八九十一')
  await expect(composer.locator('.composer-counter')).not.toHaveClass(/is-over/)
  await expect(composer.locator('.composer-counter')).toHaveText('21/40')
  await input.fill('弹'.repeat(41))
  await expect(composer.locator('.composer-counter')).toHaveClass(/is-over/)
  await expect(composer.locator('.composer-counter')).toHaveText('41/40')

  // Wheel is blocked in desktop mode until send authorization is enabled.
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await expect(page.getByTestId('wheel-panel').getByRole('button', { name: '启动独轮车' })).toBeDisabled()
  await expect(page.getByTestId('wheel-desktop-blocked-note')).toContainText('尚未开启弹幕发送授权')

  // Revoke clears emote cache and updates emote picker without prompting to install a browser extension.
  await page.getByTestId('desktop-bili-trigger').click()
  await page.getByTestId('desktop-bili-panel').getByRole('button', { name: '撤销授权' }).click()
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({ phase: 'idle', purgePending: false, authorized: false, sendAuthorized: false, account: null, anchors: [], updatedAt: null })
  })
  await expect(page.getByTestId('desktop-bili-trigger')).toHaveText('B站登录')
  await expect(composer.locator('.composer-counter')).not.toHaveClass(/is-over/)
  await expect(composer.locator('.composer-counter')).toHaveText('41')
  await expect(input).toHaveValue('弹'.repeat(41))
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  await expect(page.getByTestId('emote-picker')).not.toContainText('枝堇专属')
  await expect(page.getByTestId('emote-picker')).not.toContainText('桥接扩展')
})

test('desktop danmaku send: authorization toggle, plain text & room emote sends, failure/unknown draft retention, duplicate guard, local rehearsal, and wheel dispatch', async ({ page }) => {
  await mockBaseRoutes(page)
  const danmakuPostRequests: string[] = []
  await page.route('**/api/dd/live/danmaku', route => {
    danmakuPostRequests.push(route.request().url())
    return route.fulfill({ status: 501, json: { ok: false } })
  })
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({
    json: {
      rooms: [{
        id: '1727076670',
        name: '枝堇Sumire',
        title: '杂谈',
        live: true,
        playback: 'http://127.0.0.1:4173/__mock_hls__/public.m3u8',
      }],
    },
  }))
  await page.route('**/__mock_hls__/**', route => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n',
  }))
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'idle',
    authorized: false,
    sendAuthorized: false,
    account: null,
    updatedAt: null,
    error: null,
    purgePending: false,
    anchors: [],
    danmakuTextLimitByRoom: {
      '1727076670': {
        ok: true,
        roomId: '1727076670',
        uid: '9001',
        maxLength: 40,
      },
    },
    emotesByRoom: {
      '1727076670': {
        ok: true,
        catalog: {
          roomId: '1727076670',
          maxLength: 20,
          source: 'desktop',
          packs: [
            {
              id: 'room-1727076670',
              name: '枝堇专属',
              scope: 'room',
              emotes: [
                {
                  token: '[枝堇打call]',
                  unique: 'room_1727076670_call',
                  url: 'https://i0.hdslb.com/bfs/emote/call.png',
                  dmType: 1,
                  unlocked: true,
                },
                {
                  token: '[未解锁表情]',
                  unique: 'room_1727076670_locked',
                  url: 'https://i0.hdslb.com/bfs/emote/locked.png',
                  dmType: 1,
                  unlocked: false,
                },
              ],
            },
          ],
        },
      },
    },
  })

  await page.goto('/?samples=3')
  await page.locator('[data-agent-capability="add-source.dialog"]').click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('1727076670')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)

  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const sendBtn = composer.getByRole('button', { name: '发送', exact: true })

  // 1. Signed-out state surfaces login requirement and blocks sending even when Enter is pressed.
  await expect(composer.getByTestId('composer-readonly-note')).toContainText('本机 B 站登录')
  await input.fill('未登录草稿')
  await expect(sendBtn).toBeDisabled()
  await input.press('Enter')
  await expect(input).toHaveValue('未登录草稿')
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { sendDanmaku: unknown[] } } }).__ddDesktopMock.calls.sendDanmaku)).toEqual([])

  // 2. Account becomes ready without send grant: account menu shows 仅只读 and lets user enable grant.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'ready',
      authorized: true,
      sendAuthorized: false,
      account: { uid: '9001', name: '发弹幕测试号' },
      updatedAt: 1000,
      anchors: [{ id: '1727076670', name: '枝堇Sumire', title: '杂谈', live: true, popularity: 500 }],
    })
    window.dispatchEvent(new Event('focus'))
  })
  const trigger = page.getByTestId('desktop-bili-trigger')
  await expect(trigger).toContainText('B站 · 发弹幕测试号')
  await expect(composer.getByTestId('composer-readonly-note')).toContainText('尚未开启弹幕发送授权')
  await expect(sendBtn).toBeDisabled()
  await expect(input).toBeEmpty() // Drafts never cross a desktop identity change.

  // Wait for initial followings sync to settle, then verify toggling send authorization uses pending state without re-fetching followings.
  await trigger.click()
  const panel = page.getByTestId('desktop-bili-panel')
  await expect(panel).toContainText('已同步 1 位关注主播')
  await expect(panel.getByTestId('desktop-account-badge')).toHaveText('仅只读')
  const followingsBeforeToggle = await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { followings: number } } }).__ddDesktopMock.calls.followings)

  await page.evaluate(() => {
    ;(window as unknown as { __ddDesktopMock: { setSendAuthOptions: (o: Record<string, unknown>) => void } })
      .__ddDesktopMock.setSendAuthOptions({ deferred: true })
  })
  const authToggle = panel.getByTestId('desktop-send-auth-toggle')
  await expect(authToggle).toHaveText('开启发弹幕授权')
  await authToggle.click()
  await expect(authToggle).toBeDisabled()
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setSendAuthOptions: (o: Record<string, unknown>) => void; releasePendingSetSendAuth: () => void } }).__ddDesktopMock
    mock.setSendAuthOptions({ deferred: false })
    mock.releasePendingSetSendAuth()
  })
  await expect(panel.getByTestId('desktop-account-badge')).toHaveText('可发弹幕')
  await expect(authToggle).toHaveText('关闭发弹幕授权')
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { followings: number } } }).__ddDesktopMock.calls.followings)).toBe(followingsBeforeToggle)
  await trigger.click()

  // 3. An overlong draft is blocked, then a 21-character draft sends through IPC.
  await expect(composer.getByTestId('composer-readonly-note')).toHaveCount(0)
  await input.fill('弹'.repeat(41))
  await expect(composer.locator('.composer-counter')).toHaveText('41/40')
  await expect(sendBtn).toBeDisabled()
  const longText = '桌面手动发一条超过二十字的普通弹幕测试文本'
  await input.fill(longText)
  await expect(composer.locator('.composer-counter')).toHaveText('21/40')
  await expect(sendBtn).toBeEnabled()
  await sendBtn.click()
  await expect(composer.getByTestId('composer-status')).toContainText('已发往「枝堇Sumire」')
  await expect(input).toHaveValue('')
  await expect(composer.getByTestId('composer-status')).toHaveAttribute('data-result', 'sent')

  // 4. Duplicate click prevention while an IPC send is in-flight.
  await page.evaluate(() => {
    ;(window as unknown as { __ddDesktopMock: { enqueueSend: (p: Record<string, unknown>) => void } })
      .__ddDesktopMock.enqueueSend({ mode: 'deferred', resolveWith: { ok: true, messageId: '9101' } })
  })
  await input.fill('防连点测试')
  await sendBtn.click()
  const sendingBtn = composer.getByRole('button', { name: '发送中' })
  await expect(sendingBtn).toBeDisabled()
  await input.press('Enter').catch(() => {})
  expect(await page.evaluate(() => (window as unknown as { __ddDesktopMock: { calls: { sendDanmaku: unknown[] } } }).__ddDesktopMock.calls.sendDanmaku.length)).toBe(2)
  await page.evaluate(() => {
    ;(window as unknown as { __ddDesktopMock: { releasePendingSend: () => void } }).__ddDesktopMock.releasePendingSend()
  })
  await expect(composer.getByTestId('composer-status')).toContainText('已发往「枝堇Sumire」')
  await expect(input).toHaveValue('')

  // 5. Unlocked room emote sends directly with dmType: 1 and emoticonUnique; locked emote stays disabled.
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  const picker = page.getByTestId('emote-picker')
  const unlockedEmote = picker.getByRole('button', { name: '发送房间表情 [枝堇打call]' })
  const lockedEmote = picker.getByRole('button', { name: '发送房间表情 [未解锁表情]' })
  await expect(lockedEmote).toBeDisabled()
  await unlockedEmote.click()
  await expect(composer.getByTestId('composer-status')).toContainText('已发往「枝堇Sumire」')
  await composer.getByRole('button', { name: '关闭表情包' }).click()

  // 6. Failure (muted) keeps draft intact.
  await page.evaluate(() => {
    ;(window as unknown as { __ddDesktopMock: { enqueueSend: (p: Record<string, unknown>) => void } })
      .__ddDesktopMock.enqueueSend({ mode: 'fail', code: 'muted', error: '当前账号在该直播间受到禁言限制。' })
  })
  await input.fill('失败后保留草稿')
  await sendBtn.click()
  await expect(composer.getByTestId('composer-status')).toContainText('禁言')
  await expect(input).toHaveValue('失败后保留草稿')
  await expect(composer.getByTestId('composer-status')).toHaveAttribute('data-result', 'rejected')

  // 7. Unknown delivery reply and lost IPC response both keep draft intact and warn to verify in room.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { enqueueSend: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.enqueueSend({ mode: 'fail', code: 'unavailable', delivery: 'unknown', error: 'B 站未确认发送结果，请到直播间核对。' })
    mock.enqueueSend({ mode: 'reject', error: 'native IPC lost' })
  })
  await sendBtn.click()
  await expect(composer.getByTestId('composer-status')).toContainText('直播间核对')
  await expect(input).toHaveValue('失败后保留草稿')

  await sendBtn.click()
  await expect(composer.getByTestId('composer-status')).toContainText('直播间核对')
  await expect(input).toHaveValue('失败后保留草稿')
  await expect(composer.getByTestId('composer-status')).toHaveAttribute('data-result', 'unknown')

  // 8. Wheel is enabled in desktop mode once sendAuthorized is true, dispatches through desktop bridge, and local rehearsal still works.
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheelPanel = page.getByTestId('wheel-panel')
  const startWheelBtn = wheelPanel.getByRole('button', { name: '启动独轮车' })
  await expect(startWheelBtn).toBeEnabled()
  await wheelPanel.getByTestId('wheel-subtab-bank').click()
  await wheelPanel.getByRole('textbox', { name: '独轮车弹幕词库' }).fill('桌面独轮车第一句')
  await wheelPanel.getByTestId('wheel-subtab-run').click()
  await wheelPanel.getByRole('spinbutton', { name: '独轮车发送上限' }).fill('1')
  const beforeWheelCalls = await page.evaluate(() =>
    (window as unknown as { __ddDesktopMock: { calls: { sendDanmaku: unknown[] } } }).__ddDesktopMock.calls.sendDanmaku.length,
  )
  await startWheelBtn.click()
  await expect.poll(async () => page.evaluate(() =>
    (window as unknown as { __ddDesktopMock: { calls: { sendDanmaku: unknown[] } } }).__ddDesktopMock.calls.sendDanmaku.length,
  )).toBe(beforeWheelCalls + 1)
  await expect(wheelPanel.getByRole('button', { name: '启动独轮车' })).toBeVisible()
  await wheelPanel.getByTestId('wheel-subtab-bank').click()
  await wheelPanel.getByTestId('open-wordbank-config-btn').click()
  const rehearseBtn = composer.getByRole('button', { name: '本地排练' })
  await expect(rehearseBtn).toBeEnabled()
  await rehearseBtn.click()
  const stopRehearseBtn = composer.getByRole('button', { name: '停止排练' })
  await expect(stopRehearseBtn).toBeVisible()
  await stopRehearseBtn.click()
  await composer.getByRole('button', { name: '关闭弹幕词库' }).click()

  // 9. Disable send authorization in account menu -> returns to read-only and blocks sending again.
  await trigger.click()
  await panel.getByTestId('desktop-send-auth-toggle').click()
  await expect(panel.getByTestId('desktop-account-badge')).toHaveText('仅只读')
  await expect(panel.getByTestId('desktop-send-auth-toggle')).toHaveText('开启发弹幕授权')
  await expect(sendBtn).toBeDisabled()

  // 10. Non-ready (expired) account disables enabling send grant.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      phase: 'expired',
      authorized: true,
      sendAuthorized: false,
      account: null,
      updatedAt: null,
      error: '哔哩哔哩登录已过期，或尚未完成。请重新授权。',
    })
    window.dispatchEvent(new Event('focus'))
  })
  await expect(trigger).toContainText('B站已过期')
  await expect(panel.getByTestId('desktop-send-auth-toggle')).toBeDisabled()

  // Verify exact submitted native payloads and zero HTTP/extension fallback calls.
  const audit = await page.evaluate(() => {
    const mock = (window as unknown as {
      __ddDesktopMock: {
        calls: {
          setSendAuthorization: boolean[]
          sendDanmaku: Array<Record<string, unknown>>
          extensionBridgePosts: unknown[]
        }
      }
    }).__ddDesktopMock
    return mock.calls
  })
  expect(audit.setSendAuthorization).toEqual([true, false])
  expect(audit.sendDanmaku).toEqual([
    { roomId: '1727076670', text: longText, dmType: 0 },
    { roomId: '1727076670', text: '防连点测试', dmType: 0 },
    { roomId: '1727076670', text: '[枝堇打call]', dmType: 1, emoticonUnique: 'room_1727076670_call' },
    { roomId: '1727076670', text: '失败后保留草稿', dmType: 0 },
    { roomId: '1727076670', text: '失败后保留草稿', dmType: 0 },
    { roomId: '1727076670', text: '失败后保留草稿', dmType: 0 },
    { roomId: '1727076670', text: '桌面独轮车第一句', dmType: 0 },
  ])
  expect(audit.extensionBridgePosts).toEqual([])
  expect(danmakuPostRequests).toEqual([])
})

test('legacy desktop host lacking send methods stays read-only without showing send toggle', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({
    json: {
      rooms: [{
        id: '1727076670',
        name: '旧宿主主播',
        title: '',
        live: true,
        playback: 'http://127.0.0.1:4173/__mock_hls__/public.m3u8',
      }],
    },
  }))
  await page.route('**/__mock_hls__/**', route => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n',
  }))
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    legacyReadOnlyHost: true,
    account: { uid: '9001', name: '旧宿主账号' },
    updatedAt: 1000,
    error: null,
    purgePending: false,
    anchors: [],
  })

  await page.goto('/?samples=3')
  const trigger = page.getByTestId('desktop-bili-trigger')
  await expect(trigger).toContainText('B站 · 旧宿主账号')
  await trigger.click()
  const panel = page.getByTestId('desktop-bili-panel')
  await expect(panel.getByTestId('desktop-account-badge')).toHaveText('仅只读')
  await expect(panel.getByTestId('desktop-send-auth-section')).toHaveCount(0)

  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('1727076670')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)

  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await expect(composer.getByTestId('composer-readonly-note')).toContainText('只读权限')
  await expect(composer.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
})

test('desktop room selection overlays authorized playback and qualities, preserves public metadata, handles fallback/cancel without leaking CDN URLs', async ({ page }) => {
  await mockBaseRoutes(page)
  const requestedUrls: string[] = []
  const renewedTiers: string[] = []
  const secretToken = 'SECRET_CDN_SIG_987654'
  const secretErrorToken = 'SHOULD_NEVER_LEAK'

  await page.route('**/__mock_hls__/**', route => {
    requestedUrls.push(route.request().url())
    return route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n',
    })
  })

  await page.route('**/api/dd/live/channels*', route => {
    const url = new URL(route.request().url())
    const roomsParam = url.searchParams.get('rooms')
    if (!roomsParam) {
      // Public metadata can load before the bounded native quality discovery.
      return route.fulfill({
        json: {
          rooms: [
            {
              id: '5001',
              name: '多路主播A',
              title: '公开多路',
              live: true,
              playback: 'http://127.0.0.1:4173/__mock_hls__/public-bulk-5001.m3u8',
            },
          ],
        },
      })
    }
    if (roomsParam === '1727076670') {
      const tier = url.searchParams.get('renewQn')
      if (tier) renewedTiers.push(tier)
      const playback = tier
        ? 'http://127.0.0.1:4173/__mock_hls__/renewed-150.m3u8'
        : 'http://127.0.0.1:4173/__mock_hls__/public-1727076670.m3u8'
      return route.fulfill({
        json: {
          rooms: [{
            id: '1727076670',
            name: '公开主播名',
            title: '公开房间标题',
            live: true,
            playback,
            currentQn: 150,
            qualityOptions: [{ qn: 150, label: '高清', url: playback }],
            hasQualityChoices: false,
          }],
        },
      })
    }
    if (roomsParam === '223344') {
      return route.fulfill({
        json: {
          rooms: [{
            id: '223344',
            name: '回退公开主播',
            title: '回退标题',
            live: true,
            playback: 'http://127.0.0.1:4173/__mock_hls__/public-223344.m3u8',
            currentQn: 150,
            qualityOptions: [{ qn: 150, label: '高清', url: 'http://127.0.0.1:4173/__mock_hls__/public-223344.m3u8' }],
            hasQualityChoices: false,
          }],
        },
      })
    }
    return route.fulfill({
      json: {
        rooms: [{
          id: roomsParam,
          name: '取消测试主播',
          title: '',
          live: true,
          playback: `http://127.0.0.1:4173/__mock_hls__/public-${roomsParam}.m3u8`,
        }],
      },
    })
  })

  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    account: { uid: '9001', name: '画质测试号' },
    updatedAt: 1000,
    error: null,
    purgePending: false,
    anchors: [],
    playbackByRoom: {
      '1727076670': {
        mode: 'ok',
        initial: {
          id: '1727076670',
          live: true,
          playback: `http://127.0.0.1:4173/__mock_hls__/auth-150.m3u8?sig=${secretToken}`,
          currentQn: 150,
          qualityOptions: [
            { qn: 150, label: '高清', url: `http://127.0.0.1:4173/__mock_hls__/auth-150.m3u8?sig=${secretToken}` },
          ],
          hasQualityChoices: true,
        },
        all: {
          id: '1727076670',
          live: true,
          playback: `http://127.0.0.1:4173/__mock_hls__/auth-150.m3u8?sig=${secretToken}`,
          currentQn: 150,
          qualityOptions: [
            { qn: 150, label: '高清', url: `http://127.0.0.1:4173/__mock_hls__/auth-150.m3u8?sig=${secretToken}` },
            { qn: 10000, label: '原画', url: `http://127.0.0.1:4173/__mock_hls__/auth-10000.m3u8?sig=${secretToken}` },
          ],
          hasQualityChoices: false,
        },
      },
      '223344': {
        mode: 'throw',
      },
      '334455': {
        mode: 'hang',
        initial: {
          id: '334455',
          live: true,
          playback: 'http://127.0.0.1:4173/__mock_hls__/auth-334455.m3u8',
        },
      },
    },
  })

  await page.goto('/?samples=3')
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('B站 · 画质测试号')

  // 1. Add room 1727076670 -> overlays authorized HLS & discovers 原画 tier while keeping public metadata.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('1727076670')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)

  await expect(page.getByRole('article', { name: '公开主播名', exact: true })).toBeVisible()
  await expect.poll(() => requestedUrls.some(url => url.includes('/__mock_hls__/auth-150.m3u8'))).toBe(true)
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __ddDesktopMock: { calls: { playback: Array<{ roomId: string; allQualities: boolean }> } } })
      .__ddDesktopMock.calls.playback,
  )).toEqual([
    { roomId: '1727076670', allQualities: false },
    { roomId: '1727076670', allQualities: true },
  ])

  // Switch to the Quality tab in the 4-tab sidebar (per-room quality is expanded in the hero zone) and verify discovered authenticated 原画 tier appears and switches playback.
  await page.getByTestId('sidebar-tab-quality').click()
  const roomQualitySelect = page.getByRole('combobox', { name: '画质 公开主播名' })
  async function expectOriginalTier() {
    const menu = await openChoice(roomQualitySelect)
    await expect(menu.locator('[data-value="qn:10000"]')).toContainText('原画')
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
  }
  await expectOriginalTier()
  await choose(roomQualitySelect, 'qn:10000')
  await expect.poll(() => requestedUrls.some(url => url.includes('/__mock_hls__/auth-10000.m3u8'))).toBe(true)

  // A fresh URL for the chosen lower tier survives authenticated discovery.
  const beforeSwitch = requestedUrls.length
  await choose(roomQualitySelect, 'qn:150')
  await expect.poll(() => requestedUrls.slice(beforeSwitch).some(url => url.includes('/auth-150.m3u8'))).toBe(true)
  await page.getByRole('button', { name: '刷新直播流 公开主播名', exact: true }).click()
  await expect.poll(() => renewedTiers).toContain('150')
  await expect.poll(() => requestedUrls.some(url => url.includes('/renewed-150.m3u8'))).toBe(true)
  await expect.poll(async () => (await mockCalls(page)).filter(call => call.roomId === '1727076670' && call.allQualities).length).toBeGreaterThan(1)
  await expectOriginalTier()
  await expect(roomQualitySelect).toHaveAttribute('data-value', 'qn:150')
  expect((await mockCalls(page)).filter(call => call.roomId === '1727076670' && !call.allQualities)).toHaveLength(1)

  // 2. Fallback when desktop playback errors/overloads: keeps public playback and never leaks secret URL.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('223344')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)
  await expect(page.getByRole('article', { name: '回退公开主播', exact: true })).toBeVisible()
  await expect.poll(() => requestedUrls.some(url => url.includes('/__mock_hls__/public-223344.m3u8'))).toBe(true)

  // Verify no short-lived CDN URL tokens ever leaked into the DOM or visible text.
  const bodyHtml = await page.locator('body').innerHTML()
  expect(bodyHtml).not.toContain(secretToken)
  expect(bodyHtml).not.toContain(secretErrorToken)

  // 3. Request cancellation: closing AddRoomModal while playback is hanging cancels adding cleanly.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('334455')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __ddDesktopMock: { calls: { playback: Array<{ roomId: string }> } } })
      .__ddDesktopMock.calls.playback.some(call => call.roomId === '334455'),
  )).toBe(true)
  await addDialog.getByRole('button', { name: '取消' }).click()
  await expect(addDialog).toHaveCount(0)
  await page.evaluate(() => {
    (window as unknown as { __ddDesktopMock: { releaseHangingPlayback: () => void } }).__ddDesktopMock.releaseHangingPlayback()
  })
  await page.waitForTimeout(100)
  await expect(page.getByRole('article', { name: '取消测试主播', exact: true })).toHaveCount(0)

  // 4. Bulk rooms use the same bounded local-session discovery without blocking the public load.
  const playbackCountBeforeBulk = await page.evaluate(() =>
    (window as unknown as { __ddDesktopMock: { calls: { playback: unknown[] } } }).__ddDesktopMock.calls.playback.length,
  )
  await page.getByTestId('topbar-ingest-menu-btn').click()
  await page.getByRole('menuitem', { name: /一键接入 16 路直播/ }).click()
  await expect(page.getByRole('article', { name: '多路主播A', exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(before => {
    const { playback } = (window as unknown as { __ddDesktopMock: {
      calls: { playback: Array<{ roomId: string; allQualities: boolean }> }
    } }).__ddDesktopMock.calls
    // Mock streams in the previous grid may still have an in-flight recovery read.
    return playback.slice(before).filter(call => call.roomId === '5001')
      .sort((a, b) => Number(a.allQualities) - Number(b.allQualities))
  }, playbackCountBeforeBulk)).toEqual([{ roomId: '5001', allQualities: false }, { roomId: '5001', allQualities: true }])

  // 5. Re-add room 1727076670 and verify revoking desktop account clears cached authenticated quality tiers and reverts to public playback.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('1727076670')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)
  await expectOriginalTier()
  await page.getByTestId('desktop-bili-trigger').click()
  await page.getByTestId('desktop-bili-panel').getByRole('button', { name: '撤销授权' }).click()
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({ phase: 'idle', purgePending: false, authorized: false, account: null, anchors: [], updatedAt: null })
  })
  await expect(page.getByTestId('desktop-bili-trigger')).toHaveText('B站登录')
  await expect(roomQualitySelect).toBeDisabled()
  await expect(roomQualitySelect).not.toContainText('原画')
  await expect.poll(() => requestedUrls.some(url => url.includes('/__mock_hls__/public-1727076670.m3u8'))).toBe(true)
})

test('ordinary web and secondary danmaku window preserve existing web/extension behavior unchanged', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({
    json: {
      rooms: [{
        id: '1727076670',
        name: '网页测试主播',
        title: '',
        live: true,
        playback: 'http://127.0.0.1:4173/__mock_hls__/web-public.m3u8',
      }],
    },
  }))
  await page.route('**/__mock_hls__/**', route => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n',
  }))
  // Install existing Web extension bridge ONLY (no window.openvupDDDesktopAccount).
  await page.addInitScript(() => {
    const sent: Array<Record<string, unknown>> = []
    ;(window as unknown as { __webSent?: typeof sent }).__webSent = sent
    window.addEventListener('message', event => {
      const data = event.data
      if (data?.channel === 'openvup-dd:danmaku' && data.type === 'send') {
        sent.push(data.payload)
        window.postMessage({ channel: data.channel, requestId: data.requestId, type: 'ready' }, location.origin)
        window.postMessage({ channel: data.channel, requestId: data.requestId, type: 'result', ok: true, messageId: '9988' }, location.origin)
      }
    })
  })

  await page.goto('/?samples=3', { waitUntil: 'domcontentloaded' })
  const addSource = page.getByRole('button', { name: '添加直播源', exact: true })
  await expect(addSource).toBeVisible()
  // No desktop toolbar entry in ordinary Web.
  await expect(page.getByTestId('desktop-bili-trigger')).toHaveCount(0)

  // AddRoomModal keeps original web extension status copy.
  await addSource.click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(addDialog).toContainText('未检测到 OpenVUP 直播桥接扩展')
  await addDialog.getByRole('combobox', { name: '直播源地址' }).fill('1727076670')
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)

  // Ordinary Web still sends danmaku through the extension bridge.
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await expect(composer.getByTestId('composer-readonly-note')).toHaveCount(0)
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill('网页正常发弹幕')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('已发往「网页测试主播」')
  expect(await page.evaluate(() => (window as unknown as { __webSent: Array<{ text: string }> }).__webSent)).toEqual([
    { roomId: '1727076670', text: '网页正常发弹幕', dmType: 0 },
  ])

  // Secondary ?view=danmaku window never renders desktop main-window account UI even if bridge were present.
  await installSyntheticDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    account: { uid: '9001', name: '不应显示' },
    updatedAt: 1000,
    error: null,
    purgePending: false,
    anchors: [],
  })
  await page.goto('/?view=danmaku', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('dd-event-machine')).toBeVisible()
  await expect(page.getByTestId('desktop-bili-trigger')).toHaveCount(0)
  await page.getByRole('button', { name: '经典弹幕墙' }).click()
  await expect(page.getByRole('heading', { name: '合并弹幕' })).toBeVisible()
  await expect(page.getByTestId('desktop-bili-trigger')).toHaveCount(0)
})

test('slow desktop followings refresh (>2.5s) keeps cached anchors usable, updates without 15s stall, and local add skips full refresh', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ autoJoinReviewed: true }))
  })
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/channels?*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')!.split(',')
    return route.fulfill({
      json: {
        rooms: ids.map(id => ({
          id,
          name: id === '6103' ? '慢刷新新增主播' : id === '6102' ? '缓存主播乙' : '缓存主播甲',
          title: '桌面关注测试',
          live: true,
          playback: 'http://127.0.0.1:4173/__mock_hls__/slow-follow.m3u8',
        })),
      },
    })
  })
  await page.route('**/__mock_hls__/**', route => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n',
  }))

  await installSyntheticDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    sendAuthorized: false,
    account: { uid: '91001', name: '慢刷新测试号' },
    updatedAt: 1000,
    followingsRevision: 1,
    followingsUpdatedAt: 1000,
    followingsStatus: 'ready',
    enableRefreshIfStale: true,
    error: null,
    purgePending: false,
    anchors: [
      { id: '6101', name: '缓存主播甲', title: '歌回', live: true, popularity: 520 },
      { id: '6102', name: '缓存主播乙', title: '杂谈', live: false, popularity: null },
    ],
  })

  await page.goto('/?samples=3')
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('B站 · 慢刷新测试号')

  // Opening AddRoomModal triggers stale background refresh while keeping cached anchors usable.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(addDialog).toContainText('正在刷新本机 B 站关注…（已缓存 2 位）')
  await expect(addDialog.getByRole('option', { name: /缓存主播甲/ })).toBeVisible()
  await expect(addDialog.getByRole('option', { name: /缓存主播乙/ })).toBeVisible()

  // Simulate slow followings completion > 2.5s (past postActionFastWindowMs).
  await page.waitForTimeout(3000)
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddDesktopMock: { setState: (p: Record<string, unknown>) => void } }).__ddDesktopMock
    mock.setState({
      followingsRevision: 3,
      followingsUpdatedAt: Date.now(),
      followingsStatus: 'ready',
      anchors: [
        { id: '6101', name: '缓存主播甲', title: '歌回', live: true, popularity: 520 },
        { id: '6102', name: '缓存主播乙', title: '杂谈', live: false, popularity: null },
        { id: '6103', name: '慢刷新新增主播', title: '突击开播', live: true, popularity: 999 },
      ],
    })
  })

  // Must update promptly via continuous fast-poll (well below 15s readyPollMs).
  await expect(addDialog).toContainText('已同步 3 位关注主播', { timeout: 2500 })
  await expect(addDialog.getByRole('option', { name: /慢刷新新增主播/ })).toBeVisible()

  // Adding a local anchor must NOT trigger full followings refresh and must update SourcesPanel immediately.
  const callsBeforeAdd = await page.evaluate(() => {
    const calls = (window as unknown as { __ddDesktopMock: { calls: { refresh: number; refreshIfStale: number; authorize: number } } }).__ddDesktopMock.calls
    return { ...calls }
  })
  await addDialog.getByRole('option', { name: /慢刷新新增主播/ }).click()
  await addDialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)
  await expect(page.getByRole('article', { name: '慢刷新新增主播', exact: true })).toBeVisible()

  const callsAfterAdd = await page.evaluate(() => {
    const calls = (window as unknown as { __ddDesktopMock: { calls: { refresh: number; refreshIfStale: number; authorize: number } } }).__ddDesktopMock.calls
    return { ...calls }
  })
  expect(callsAfterAdd.refresh).toBe(callsBeforeAdd.refresh)
  expect(callsAfterAdd.refreshIfStale).toBe(callsBeforeAdd.refreshIfStale)
  expect(callsAfterAdd.authorize).toBe(0)

  await page.getByTestId('sidebar-open-sources-btn').click()
  const sourcesDialog = page.getByRole('dialog', { name: '直播来源' })
  await expect(sourcesDialog.getByTestId('sources-active-grid')).toContainText('慢刷新新增主播')
})

type PickerMockAccount = {
  uid: string
  name: string
  avatar?: string
}

type PickerMockSeed = {
  phase: 'idle' | 'ready'
  authorized: boolean
  account: { uid: string; name: string } | null
  accounts: PickerMockAccount[]
  failSelectUid?: string
  failSelectError?: string
  addBehavior?: 'ok' | 'cancel'
  addResultAccount?: { uid: string; name: string }
}

const tinyAvatarPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
)

async function installPickerDesktopBridge(page: Page, seed: PickerMockSeed) {
  await page.addInitScript((init: PickerMockSeed) => {
    const state = {
      phase: init.phase,
      authorized: init.authorized,
      account: init.account,
      accounts: [...init.accounts],
      failSelectUid: init.failSelectUid ?? null,
      failSelectError: init.failSelectError ?? '账号已过期',
      addBehavior: init.addBehavior ?? 'ok',
      addResultAccount: init.addResultAccount ?? { uid: '9001', name: '新扫码账号' },
      selectDeferred: false,
      revision: 1,
    }
    const pendingSelectResolvers: Array<() => void> = []
    const calls = {
      listAccounts: 0,
      selectAccount: [] as string[],
      addAccount: 0,
      status: 0,
    }

    ;(window as unknown as Record<string, unknown>).__ddPickerMock = {
      state,
      calls,
      setAddBehavior(behavior: 'ok' | 'cancel') {
        state.addBehavior = behavior
      },
      setAccounts(next: PickerMockAccount[]) {
        state.accounts = [...next]
      },
      setSelectDeferred(deferred: boolean) {
        state.selectDeferred = deferred
      },
      releasePendingSelect() {
        pendingSelectResolvers.shift()?.()
      },
    }

    ;(window as unknown as Record<string, unknown>).openvupDDDesktopAccount = {
      async status() {
        calls.status += 1
        return {
          phase: state.phase,
          authorized: state.authorized,
          sendAuthorized: false,
          account: state.account,
          updatedAt: 1000 + state.revision,
          followingsRevision: state.revision,
          followingsStatus: state.phase === 'ready' ? 'ready' : 'permission',
          error: null,
          purgePending: false,
        }
      },
      async followings() {
        if (state.phase !== 'ready' || !state.account) {
          return { status: 'permission', anchors: [] }
        }
        return { status: 'ready', uid: state.account.uid, revision: state.revision, anchors: [] }
      },
      async authorize() {},
      async refresh() {},
      async forget() {
        state.phase = 'idle'
        state.authorized = false
        state.account = null
      },
      async emotes() {
        return { ok: false, code: 'permission', error: '请先授权。' }
      },
      async playback() {
        return null
      },
      async listAccounts() {
        calls.listAccounts += 1
        return state.accounts.map(a => ({ ...a }))
      },
      async selectAccount(uid: string) {
        calls.selectAccount.push(uid)
        if (state.selectDeferred) {
          await new Promise<void>(resolve => { pendingSelectResolvers.push(resolve) })
        }
        if (state.failSelectUid === uid) {
          state.accounts = state.accounts.filter(a => a.uid !== uid)
          throw new Error(state.failSelectError)
        }
        const found = state.accounts.find(a => a.uid === uid)
        if (!found) throw new Error('账号已过期')
        state.phase = 'ready'
        state.authorized = true
        state.account = { uid: found.uid, name: found.name }
        state.revision += 1
      },
      async addAccount() {
        calls.addAccount += 1
        if (state.addBehavior === 'cancel') {
          throw new Error('扫码取消')
        }
        state.phase = 'ready'
        state.authorized = true
        state.account = { ...state.addResultAccount }
        state.accounts = [{ ...state.addResultAccount }, ...state.accounts]
        state.revision += 1
      },
    }
  }, seed)
}

test('desktop account picker: first-launch onboarding, minimal row content, selection and persistence across reload', async ({ page }) => {
  await mockBaseRoutes(page)
  await page.route('https://i0.hdslb.com/bfs/face/**', route => route.fulfill({
    status: 200,
    contentType: 'image/png',
    body: tinyAvatarPng,
  }))
  await installPickerDesktopBridge(page, {
    phase: 'idle',
    authorized: false,
    account: null,
    accounts: [
      { uid: '10001', name: '本机主号', avatar: 'https://i0.hdslb.com/bfs/face/main.jpg' },
      { uid: '20002', name: '备用小号' },
    ],
  })

  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '选择账号' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveCSS('backdrop-filter', /blur\(28px\)/)

  const row1 = dialog.getByRole('button', { name: '本机主号' })
  const row2 = dialog.getByRole('button', { name: '备用小号' })
  await expect(row1).toBeVisible()
  await expect(row2).toBeVisible()

  // Row displays ONLY name/avatar (no uid, no platform badge, no descriptions).
  await expect(row1).toHaveText('本机主号')
  await expect(row1).not.toContainText('10001')
  await expect(row1.locator('img')).toBeVisible()
  await expect(dialog.getByTestId('account-picker-dismiss')).toHaveText('跳过')

  // Clicking the avatar selects the account, dismisses immediately, and persists first-run acknowledgement.
  await row1.locator('.account-picker-avatar').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('本机主号')
  const seen = await page.evaluate(() => localStorage.getItem('openvup-dd:desktop-account-picker:v1'))
  expect(seen).toBe('1')

  // Subsequent reload does not auto-prompt (persisted naturally without test-only seeding).
  await page.reload()
  await expect(page.getByRole('dialog', { name: '选择账号' })).toHaveCount(0)
})

test('desktop account picker: skip preserves active account, settings exposes 切换账号 in signed-in and guest states, Escape restores focus', async ({ page }) => {
  await mockBaseRoutes(page)
  await installPickerDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    account: { uid: '10001', name: '原活跃账号' },
    accounts: [
      { uid: '10001', name: '原活跃账号' },
      { uid: '20002', name: '切换目标号' },
    ],
  })

  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: '选择账号' })
  await expect(dialog).toBeVisible()

  // Skipping keeps the existing authorized active account.
  await dialog.getByTestId('account-picker-dismiss').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('原活跃账号')

  // Signed-in state exposes 切换账号 inside DesktopAccountMenu and opens chooser with 取消.
  const trigger = page.getByTestId('desktop-bili-trigger')
  await trigger.click()
  await page.getByTestId('desktop-switch-account-btn').click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('account-picker-dismiss')).toHaveText('取消')

  // Escape dismisses chooser and restores focus to opener.
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()

  // Pending selection cannot be dismissed via Escape; releasing it completes switch.
  await trigger.click()
  await page.getByTestId('desktop-switch-account-btn').click()
  await expect(dialog).toBeVisible()
  await page.evaluate(() => {
    ;(window as unknown as { __ddPickerMock: { setSelectDeferred: (d: boolean) => void } })
      .__ddPickerMock.setSelectDeferred(true)
  })
  await dialog.getByRole('button', { name: '切换目标号' }).locator('.account-picker-name').click()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddPickerMock: { setSelectDeferred: (d: boolean) => void; releasePendingSelect: () => void } }).__ddPickerMock
    mock.setSelectDeferred(false)
    mock.releasePendingSelect()
  })
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toContainText('切换目标号')
})

test('desktop account picker: guest state exposes 切换账号, failed selection reloads list, QR cancel stays open and QR success dismisses', async ({ page }) => {
  await mockBaseRoutes(page)
  await installPickerDesktopBridge(page, {
    phase: 'idle',
    authorized: false,
    account: null,
    accounts: [
      { uid: '10001', name: '已过期账号' },
      { uid: '20002', name: '可用账号' },
    ],
    failSelectUid: '10001',
    failSelectError: '账号已过期',
    addBehavior: 'cancel',
    addResultAccount: { uid: '30003', name: '扫码新号' },
  })
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:desktop-account-picker:v1', '1')
  })

  await page.goto('/')
  await expect(page.getByRole('dialog', { name: '选择账号' })).toHaveCount(0)

  // Guest state uses the single toolbar account button and exposes 切换账号 inside DesktopAccountMenu.
  const trigger = page.getByTestId('desktop-bili-trigger')
  await expect(trigger).toContainText('未登录')
  await trigger.click()
  const panel = page.getByTestId('desktop-bili-panel')
  await expect(panel).toBeVisible()
  await panel.getByTestId('desktop-switch-account-btn').click()

  const dialog = page.getByRole('dialog', { name: '选择账号' })
  await expect(dialog).toBeVisible()

  // Failed selection (clicking account name) shows error and reloads list without dismissing.
  await dialog.getByRole('button', { name: '已过期账号' }).locator('.account-picker-name').click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('account-picker-error')).toContainText('账号已过期')
  await expect(dialog.getByTestId('account-picker-row-10001')).toHaveCount(0)
  await expect(dialog.getByTestId('account-picker-row-20002')).toBeVisible()

  // QR cancel stays in the picker with sanitized Chinese error.
  await dialog.getByTestId('account-picker-add').click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId('account-picker-error')).toContainText('扫码取消')

  // QR success immediately dismisses and updates active account.
  await page.evaluate(() => {
    const mock = (window as unknown as { __ddPickerMock: { setAddBehavior: (b: 'ok' | 'cancel') => void } }).__ddPickerMock
    mock.setAddBehavior('ok')
  })
  await dialog.getByTestId('account-picker-add').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('扫码新号')
})

test('desktop account picker: legacy bridge without picker methods retains old behavior', async ({ page }) => {
  await mockBaseRoutes(page)
  await installSyntheticDesktopBridge(page, {
    phase: 'idle',
    authorized: false,
    account: null,
    updatedAt: null,
    error: null,
    purgePending: false,
    anchors: [],
  })

  await page.goto('/')
  await expect(page.getByRole('dialog', { name: '选择账号' })).toHaveCount(0)
  await expect(page.getByTestId('desktop-bili-trigger')).toBeVisible()
  await expect(page.getByTestId('desktop-switch-account-btn')).toHaveCount(0)
})

const hlsOrigin = 'http://127.0.0.1:8765/'
type OriginalFixture = { id: string; name: string; sample: string; publicLive: boolean | null }
const originalFixtures: OriginalFixture[] = [
  { id: '990101', name: '恢复公开低画质', sample: 'studio', publicLive: true },
  { id: '990102', name: '恢复无公开画面', sample: 'stage', publicLive: null },
  { id: '990103', name: '自动加入低画质', sample: 'arcade', publicLive: true },
]
const lowUrl = (fixture: OriginalFixture) => `${hlsOrigin}${fixture.sample}/360p/index.m3u8`
const originalUrl = (fixture: OriginalFixture) => `${hlsOrigin}${fixture.sample}/1080p/index.m3u8`
const nativeOriginal = (fixture: OriginalFixture) => ({
  id: fixture.id,
  live: true,
  playback: originalUrl(fixture),
  currentQn: 10000,
  qualityOptions: [{ qn: 10000, label: '原画', url: originalUrl(fixture) }],
  hasQualityChoices: true,
})

// Only the direct renditions under test need the real sample server. Leave
// the 16 development tiles' master playlists blocked by mockBaseRoutes so
// they cannot queue restored rooms behind unrelated connections.
const startupRenditions = `${hlsOrigin}*/{360p,1080p}/**`

async function mockOriginalStartupRoutes(page: Page, fixtures: OriginalFixture[]) {
  await page.route(startupRenditions, route => route.continue())
  await page.route('**/api/dd/live/channels?*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')?.split(',') ?? []
    return route.fulfill({
      json: {
        rooms: fixtures.filter(fixture => ids.includes(fixture.id)).map(fixture => ({
          id: fixture.id,
          name: fixture.name,
          title: '',
          live: fixture.publicLive,
          ...(fixture.publicLive ? {
            playback: lowUrl(fixture),
            currentQn: 250,
            qualityOptions: [{ qn: 250, label: '超清', url: lowUrl(fixture) }],
            hasQualityChoices: true,
          } : {}),
        })),
      },
    })
  })
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: { '990103': true } } }))
}

type MockHandle = {
  setState: (patch: Record<string, unknown>) => void
  releaseHangingPlayback: () => void
  calls: { playback: Array<{ roomId: string; allQualities: boolean }> }
}
const mockCalls = (page: Page) => page.evaluate(() => (window as unknown as { __ddDesktopMock: MockHandle }).__ddDesktopMock.calls.playback)
const mockSet = (page: Page, patch: Record<string, unknown>) => page.evaluate(
  value => (window as unknown as { __ddDesktopMock: MockHandle }).__ddDesktopMock.setState(value), patch)

test('desktop original startup: restored and auto-joined rooms upgrade via fast probe once native is ready, while full scans hang', async ({ page }) => {
  await mockBaseRoutes(page)
  await mockOriginalStartupRoutes(page, originalFixtures)
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({
      rooms: ['990101', '990102'], autoJoin: ['990103'], autoJoinReviewed: true,
    }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'checking',
    authorized: true,
    account: null,
    updatedAt: null,
    error: null,
    purgePending: false,
    followingsStatus: 'ready',
    anchors: [{ id: '990103', name: '自动加入低画质', title: '', live: true, popularity: 1 }],
    playbackByRoom: Object.fromEntries(originalFixtures.map(fixture => [
      fixture.id, { mode: 'ok', allMode: 'hang', initial: nativeOriginal(fixture) },
    ])),
  })
  await page.goto('/')

  const tile = (fixture: OriginalFixture) => page.getByRole('article', { name: fixture.name, exact: true })
  // Before native is ready: public lower stream plays, the no-URL room waits, nothing probed.
  await expect(tile(originalFixtures[0])).toBeVisible()
  await expect(tile(originalFixtures[0])).toHaveAttribute('data-quality-qn', '250', { timeout: 20_000 })
  await expect(tile(originalFixtures[1])).toBeVisible()
  expect((await mockCalls(page)).length).toBe(0)

  // Native becomes ready later: every room is upgraded by the quick probe even though allQualities replies never arrive.
  await mockSet(page, { phase: 'ready', account: { uid: '9001', name: '原画测试号' }, updatedAt: 1000 })
  for (const fixture of originalFixtures) {
    await expect(tile(fixture)).toHaveAttribute('data-quality-qn', '10000', { timeout: 20_000 })
    await expect.poll(() => tile(fixture).locator('video').evaluate(el => (el as HTMLVideoElement).videoHeight), { timeout: 20_000 }).toBe(1080)
  }
  const calls = await mockCalls(page)
  for (const fixture of originalFixtures) {
    const own = calls.filter(call => call.roomId === fixture.id)
    expect(own.length).toBeGreaterThan(0)
    expect(own[0].allQualities).toBe(false)
  }
})

test('desktop original startup: stale probe after account switch is discarded and does not overwrite the public stream', async ({ page }) => {
  const fixture = originalFixtures[0]
  await mockBaseRoutes(page)
  await mockOriginalStartupRoutes(page, [fixture])
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: ['990101'], autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'ready',
    authorized: true,
    account: { uid: '9001', name: '账号甲' },
    updatedAt: 1000,
    error: null,
    purgePending: false,
    anchors: [],
    playbackByRoom: { [fixture.id]: { mode: 'hang', initial: nativeOriginal(fixture) } },
  })
  await page.goto('/')
  const tile = page.getByRole('article', { name: fixture.name, exact: true })
  await expect(tile).toHaveAttribute('data-quality-qn', '250', { timeout: 20_000 })
  await expect.poll(async () => (await mockCalls(page)).length).toBeGreaterThan(0)

  // Switch to account B whose native playback is unavailable, then release account A's in-flight reply.
  await mockSet(page, {
    account: { uid: '9002', name: '账号乙' },
    updatedAt: 2000,
    playbackByRoom: { [fixture.id]: { mode: 'null' } },
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('账号乙')
  await page.evaluate(() => (window as unknown as { __ddDesktopMock: MockHandle }).__ddDesktopMock.releaseHangingPlayback())
  await page.waitForTimeout(500)
  await expect(tile).toHaveAttribute('data-quality-qn', '250')
})

const startupAnchor = { id: '990103', name: '本场已开播', title: '', live: true, popularity: 1 }
const startupStream = { ...startupAnchor, playback: lowUrl(originalFixtures[2]) }
const startupSetup = (page: Page) => page.evaluate(() =>
  JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!))

async function mockStartup(page: Page, saved: string[], checking = false) {
  await mockBaseRoutes(page)
  await page.addInitScript(({ rooms, id }) => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({
      rooms, autoJoin: [id], autoJoinReviewed: true, watched: { '990100': '旧房提醒' },
    }))
  }, { rooms: saved, id: startupAnchor.id })
  await installSyntheticDesktopBridge(page, {
    phase: checking ? 'checking' : 'ready', authorized: true,
    account: checking ? null : { uid: '9001', name: '自动加入测试号' },
    updatedAt: checking ? null : 1000, error: null, purgePending: false, anchors: [startupAnchor],
  })
  await page.route('**/api/dd/live/statuses?*', route =>
    route.fulfill({ json: { states: { [startupAnchor.id]: true } } }))
  await page.route('**/api/dd/live/channels?rooms=990103', route =>
    route.fulfill({ json: { rooms: [startupStream] } }))
}

test('startup reconciliation frees all 16 ended slots before admitting a checked live follow', async ({ page }) => {
  const saved = Array.from({ length: 16 }, (_, i) => String(991000 + i))
  await mockStartup(page, saved)
  await page.route('**/api/dd/live/channels?rooms=991000*', route => route.fulfill({
    json: { rooms: saved.map(id => ({ id, name: '已下播' + id, title: '', live: false })) },
  }))
  await page.goto('/')
  await expect(page.getByRole('article', { name: startupAnchor.name })).toHaveClass(/tile-selected/)
  await expect(page.getByTestId('room')).toHaveCount(1)
  expect(await startupSetup(page)).toMatchObject({
    rooms: [], autoJoin: [startupAnchor.id], autoJoinReviewed: true, watched: { '990100': '旧房提醒' },
  })
  expect((await mockCalls(page)).some(call => saved.includes(call.roomId))).toBe(false)
})

test('startup reconciliation rechecks the former focus after verification and keeps missing IDs on disk', async ({ page }) => {
  const saved = ['990100', '990101', '990102', '990104']
  await mockStartup(page, saved, true)
  let reads = 0
  await page.route('**/api/dd/live/channels?rooms=990100*', route => {
    if (++reads === 1) return route.fulfill({ status: 503, json: { authMode: 'verifying' } })
    return route.fulfill({ json: { rooms: [
      { id: '990100', name: '上次的焦点', title: '', live: false },
      { ...startupStream, id: '990101', name: '仍在播' },
      { id: '990104', name: '其余旧房', title: '', live: false },
    ] } })
  })
  await page.goto('/')
  await expect(page.getByText('正在核对 B 站账号，稍后自动恢复直播间。')).toBeVisible()
  await mockSet(page, { phase: 'ready', account: { uid: '9001', name: '自动加入测试号' }, updatedAt: 1000 })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('article', { name: '仍在播' })).toHaveClass(/tile-selected/)
  await expect(page.getByRole('article', { name: startupAnchor.name })).toBeVisible()
  await expect(page.getByTestId('room')).toHaveCount(2)
  expect((await startupSetup(page)).rooms).toEqual(['990101', '990102'])
  expect(reads).toBe(2)
})

test('startup reconciliation retries a checked room whose saved lookup had no playable stream', async ({ page }) => {
  await mockStartup(page, [startupAnchor.id])
  await page.route('**/api/dd/live/channels?rooms=990103', route =>
    route.fulfill({ json: { rooms: [{ ...startupAnchor, name: '上次无画面', live: null }] } }), { times: 1 })
  await page.goto('/')
  await expect(page.getByRole('article', { name: startupAnchor.name })).toBeVisible()
  await expect(page.getByTestId('room')).toHaveCount(1)
  expect((await startupSetup(page)).autoJoin).toEqual([startupAnchor.id])
})

test('startup reconciliation releases a saved room when a delayed native probe confirms it is offline', async ({ page }) => {
  await mockStartup(page, ['990100'], true)
  await page.route('**/api/dd/live/channels?rooms=990100', route => route.fulfill({
    json: { rooms: [{ id: '990100', name: '等待授权查流', title: '', live: null }] },
  }))
  await page.goto('/')
  const old = page.getByRole('article', { name: '等待授权查流' })
  await expect(old).toBeVisible()
  await mockSet(page, {
    phase: 'ready', account: { uid: '9001', name: '自动加入测试号' }, updatedAt: 1000,
    playbackByRoom: { '990100': { mode: 'ok', initial: { id: '990100', live: false } } },
  })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('article', { name: startupAnchor.name })).toBeVisible()
  await expect(old).toHaveCount(0)
  expect((await startupSetup(page)).rooms).toEqual([])
})

test('startup reconciliation uses a live follow hint only to probe an unknown status', async ({ page }) => {
  await mockStartup(page, ['990100'])
  await page.route('**/api/dd/live/channels?rooms=990100', route => route.fulfill({
    json: { rooms: [{ id: '990100', name: '旧房', title: '', live: false }] },
  }))
  await page.route('**/api/dd/live/statuses?*', route =>
    route.fulfill({ json: { states: { [startupAnchor.id]: null } } }))
  await page.goto('/')
  await expect(page.getByRole('article', { name: startupAnchor.name })).toBeVisible()
  await expect(page.getByTestId('room')).toHaveCount(1)
})

test('startup reconciliation releases a waiting slot when the channel ends after a positive status', async ({ page }) => {
  await mockStartup(page, [startupAnchor.id])
  let reads = 0
  await page.route('**/api/dd/live/channels?rooms=990103', route => route.fulfill({
    json: { rooms: [{ ...startupAnchor, live: ++reads === 1 }] },
  }))
  await page.goto('/')
  await expect.poll(async () => (await startupSetup(page)).rooms).toEqual([])
  await expect(page.getByTestId('room')).toHaveCount(0)
  expect(reads).toBe(2)
  expect((await startupSetup(page)).autoJoin).toEqual([startupAnchor.id])
})

test('startup reconciliation focuses a playable follow when all saved streams are waiting', async ({ page }) => {
  await mockStartup(page, ['990100'])
  await page.route('**/api/dd/live/channels?rooms=990100', route => route.fulfill({
    json: { rooms: [{ id: '990100', name: '暂无画面', title: '', live: true }] },
  }))
  await page.goto('/')
  await expect(page.getByRole('article', { name: startupAnchor.name })).toHaveClass(/tile-selected/)
  await expect(page.getByRole('article', { name: '暂无画面' })).toBeVisible()
  expect((await startupSetup(page)).rooms).toEqual(['990100'])
})

test('startup reconciliation respects removal during auto-join until the next broadcast', async ({ page }) => {
  await mockStartup(page, [startupAnchor.id])
  let live = true, polls = 0, reads = 0
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/dd/live/statuses?*', route => {
    polls++
    return route.fulfill({ json: { states: { [startupAnchor.id]: live } } })
  })
  await page.route('**/api/dd/live/channels?rooms=990103', async route => {
    if (++reads === 1) return route.fulfill({ json: { rooms: [startupAnchor] } })
    await pending
    return route.fulfill({ json: { rooms: [startupStream] } })
  })
  await page.goto('/')
  await expect.poll(() => reads).toBe(2)
  const tile = page.getByRole('article', { name: startupAnchor.name })
  await tile.hover()
  await tile.getByRole('button', { name: '移除 ' + startupAnchor.name }).click()
  await expect(tile).toHaveCount(0)
  const reply = page.waitForResponse(response => response.url().endsWith('channels?rooms=990103'))
  release()
  await (await reply).finished()
  async function poll(next: boolean) {
    live = next
    const before = polls
    await expect.poll(async () => {
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      return polls
    }).toBeGreaterThan(before)
  }
  await poll(true)
  await expect(tile).toHaveCount(0)
  expect(reads).toBe(2)
  expect(await startupSetup(page)).toMatchObject({ rooms: [], autoJoin: [startupAnchor.id] })
  await poll(false)
  await poll(true)
  await expect(tile).toBeVisible()
  expect(reads).toBe(3)
})

for (const source of ['tile refresh', 'authorized probe']) {
  test(`startup reconciliation discards a late auto-join after ${source} confirms offline`, async ({ page }) => {
    const native = source === 'authorized probe'
    await mockStartup(page, [startupAnchor.id], native)
    let polls = 0, reads = 0
    let release!: () => void, nextPoll!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const next = new Promise<void>(resolve => { nextPoll = resolve })
    await page.route('**/api/dd/live/statuses?rooms=990103', async route => {
      polls++
      if (reads >= 2) await next
      return route.fulfill({ json: { states: { [startupAnchor.id]: true } } })
    })
    await page.route('**/api/dd/live/channels?rooms=990103', async route => {
      const read = ++reads
      if (read === 1) return route.fulfill({ json: { rooms: [startupAnchor] } })
      if (read === 2) await pending
      if (!native && read === 3) return route.fulfill({ json: { rooms: [{ ...startupAnchor, live: false }] } })
      return route.fulfill({ json: { rooms: [startupStream] } })
    })
    await page.goto('/')
    const tile = page.getByRole('article', { name: startupAnchor.name })
    await expect(tile).toBeVisible()
    if (native) {
      await mockSet(page, {
        phase: 'ready', account: { uid: '9001', name: '自动加入测试号' }, updatedAt: 1000,
        playbackByRoom: { [startupAnchor.id]: { mode: 'hang', initial: { id: startupAnchor.id, live: false } } },
      })
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect.poll(async () => (await mockCalls(page)).length).toBeGreaterThan(0)
    }
    await expect.poll(() => reads).toBe(2)
    if (native) {
      await page.evaluate(() => (window as unknown as { __ddDesktopMock: MockHandle }).__ddDesktopMock.releaseHangingPlayback())
    } else {
      await tile.hover()
      await tile.getByRole('button', { name: '刷新直播流 ' + startupAnchor.name }).click()
    }
    await expect(tile).toHaveCount(0)
    const reply = page.waitForResponse(response => response.url().endsWith('channels?rooms=990103'))
    const before = polls
    release()
    await (await reply).finished()
    // The next poll can start only when the late reply has been processed.
    // Hold its response so a genuine new broadcast cannot mask a stale add.
    await expect.poll(async () => {
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      return polls
    }).toBeGreaterThan(before)
    await expect(tile).toHaveCount(0)
    expect(await startupSetup(page)).toMatchObject({ rooms: [], autoJoin: [startupAnchor.id] })
    const previousReads = reads
    nextPoll()
    await expect(tile).toBeVisible()
    expect(reads).toBeGreaterThan(previousReads)
  })
}

for (const retry of ['manual', 'automatic']) {
  test(`startup reconciliation releases an offline waiting slot on ${retry} tile retry`, async ({ page }) => {
    await mockStartup(page, ['990100'])
    await page.route('**/api/dd/live/statuses?*', route =>
      route.fulfill({ json: { states: { [startupAnchor.id]: false } } }))
    let reads = 0
    await page.route('**/api/dd/live/channels?rooms=990100', route => route.fulfill({
      json: { rooms: [{ id: '990100', name: '等待播放地址', title: '', live: ++reads === 1 }] },
    }))
    if (retry === 'automatic') await page.clock.install()
    await page.goto('/')
    const tile = page.getByRole('article', { name: '等待播放地址' })
    await expect(tile).toBeVisible()
    expect(reads).toBe(1)
    if (retry === 'automatic') await page.clock.runFor(17_000)
    else {
      await tile.hover()
      await tile.getByRole('button', { name: '刷新直播流 等待播放地址' }).click()
    }
    await expect(tile).toHaveCount(0)
    expect(reads).toBe(2)
    expect(await startupSetup(page)).toMatchObject({
      rooms: [], autoJoin: [startupAnchor.id], watched: { '990100': '旧房提醒' },
    })
  })
}

for (const manual of [false, true]) {
  test(`startup reconciliation ${manual ? 'preserves manual focus' : 'focuses the first playable room'} after an authorized probe`, async ({ page }) => {
    const fixture = originalFixtures[1]
    await mockStartup(page, ['990100', fixture.id], true)
    await page.route(startupRenditions, route => route.continue())
    await page.route('**/api/dd/live/channels?rooms=990100*', route => route.fulfill({ json: { rooms: [
      { id: '990100', name: '等待第一路', title: '', live: true },
      { id: fixture.id, name: fixture.name, title: '', live: true },
    ] } }))
    await page.goto('/')
    const first = page.getByRole('article', { name: '等待第一路' })
    const second = page.getByRole('article', { name: fixture.name })
    await expect(first).toHaveClass(/tile-selected/)
    if (manual) await first.getByRole('button', { name: '选择 等待第一路' }).click()
    await mockSet(page, {
      phase: 'ready', account: { uid: '9001', name: '恢复测试号' }, updatedAt: 1000, anchors: [],
      playbackByRoom: { '990100': { mode: 'null' }, [fixture.id]: { mode: 'ok', initial: nativeOriginal(fixture) } },
    })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(second).toHaveAttribute('data-state', 'playing', { timeout: 20_000 })
    await expect.poll(() => second.locator('video').evaluate(el => (el as HTMLVideoElement).videoHeight)).toBe(1080)
    await expect(manual ? first : second).toHaveClass(/tile-selected/)
    await expect(manual ? second : first).not.toHaveClass(/tile-selected/)
  })
}

async function savedRoomStartup(page: Page) {
  await mockBaseRoutes(page)
  await mockOriginalStartupRoutes(page, originalFixtures)
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: ['990101'], autoJoinReviewed: true }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'checking', authorized: true, account: null, updatedAt: null, error: null, purgePending: false, anchors: [],
  })
}

test('saved room restore waits for verification after a desktop 503 and resumes once', async ({ page }) => {
  await savedRoomStartup(page)
  let reads = 0
  let verified = false
  await page.route('**/api/dd/live/channels?rooms=990101', route => {
    reads++
    return verified ? route.fallback() : route.fulfill({ status: 503, json: { authMode: 'verifying', error: '正在核对 B 站账号' } })
  })
  const first = page.waitForResponse(response => response.url().endsWith('channels?rooms=990101') && response.status() === 503)
  await page.goto('/')
  await first
  await expect(page.getByText('正在核对 B 站账号，稍后自动恢复直播间。')).toBeVisible()
  await expect(page.getByText('无法读取 B 站直播间，请稍后再试。')).toHaveCount(0)
  verified = true
  await mockSet(page, { phase: 'ready', account: { uid: '9001', name: '恢复测试号' }, updatedAt: 1000 })
  const restored = page.getByRole('article', { name: originalFixtures[0].name, exact: true })
  await expect(restored).toHaveAttribute('data-state', 'playing')
  await expect.poll(() => restored.locator('video').evaluate(el => (el as HTMLVideoElement).videoHeight)).toBe(360)
  await expect(page.getByText('正在核对 B 站账号，稍后自动恢复直播间。')).toHaveCount(0)
  expect(reads).toBe(2)
})

test('saved room restore keeps a real outage visible until a successful manual add', async ({ page }) => {
  await savedRoomStartup(page)
  await page.route('**/api/dd/live/channels?rooms=990101', route =>
    route.fulfill({ status: 503, json: { error: '服务暂不可用' } }), { times: 1 })
  await page.goto('/')
  const error = page.getByText('无法读取 B 站直播间，请稍后再试。')
  await expect(error).toBeVisible()
  await mockSet(page, { phase: 'ready', account: { uid: '9001', name: '恢复测试号' }, updatedAt: 1000 })
  await expect(page.getByTestId('desktop-bili-trigger')).toContainText('恢复测试号')
  await expect(error).toBeVisible()
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  await dialog.getByRole('combobox', { name: '直播源地址' }).fill('https://live.bilibili.com/990101')
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(page.getByRole('article', { name: originalFixtures[0].name, exact: true })).toBeVisible()
  await expect(error).toHaveCount(0)
})

test('saved room restore preserves the expired warning and recovers after reauthorization', async ({ page }) => {
  await savedRoomStartup(page)
  await page.route('**/api/dd/live/channels?rooms=990101', route =>
    route.fulfill({ status: 401, json: { authMode: 'expired' } }), { times: 1 })
  const blocked = page.waitForResponse(response => response.status() === 401 && response.url().endsWith('channels?rooms=990101'))
  await page.goto('/')
  await blocked
  await mockSet(page, { phase: 'expired', error: '哔哩哔哩登录已过期，请重新授权。' })
  await expect(page.getByTestId('desktop-bili-notice')).toContainText('登录已过期')
  await expect(page.getByText('无法读取 B 站直播间，请稍后再试。')).toHaveCount(0)
  await mockSet(page, { phase: 'ready', account: { uid: '9001', name: '恢复测试号' }, updatedAt: 2000, error: null })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('article', { name: originalFixtures[0].name, exact: true })).toBeVisible()
  await expect(page.getByTestId('desktop-bili-notice')).toHaveCount(0)
  await expect(page.getByText('B 站登录已失效，请重新登录。')).toHaveCount(0)
})

test('saved room restore clears a failed lookup when auto-join admits a playing room', async ({ page }) => {
  await mockBaseRoutes(page)
  await mockOriginalStartupRoutes(page, originalFixtures)
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({
      rooms: ['990101'], autoJoin: ['990103'], autoJoinReviewed: true,
    }))
  })
  await installSyntheticDesktopBridge(page, {
    phase: 'checking', authorized: true, account: null, updatedAt: null, error: null, purgePending: false,
    anchors: [{ id: '990103', name: originalFixtures[2].name, title: '', live: true, popularity: 1 }],
  })
  await page.route('**/api/dd/live/channels?rooms=990101', route => route.fulfill({ json: { rooms: [] } }))
  await page.goto('/')
  const error = page.getByText('没有查到可接入的直播间。')
  await expect(error).toBeVisible()
  await mockSet(page, { phase: 'ready', account: { uid: '9001', name: '恢复测试号' }, updatedAt: 1000 })
  const admitted = page.getByRole('article', { name: originalFixtures[2].name, exact: true })
  await expect(admitted).toHaveAttribute('data-state', 'playing')
  await expect.poll(() => admitted.locator('video').evaluate(el => (el as HTMLVideoElement).videoHeight)).toBe(360)
  await expect(error).toHaveCount(0)
})
