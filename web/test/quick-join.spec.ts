import { expect, test } from '@playwright/test'

test('quick join follows original order, probes unknown status, deduplicates public fill, and respects persisted follow-only setting', async ({ page }) => {
  const setupPutPayloads: Record<string, unknown>[] = []
  const channelRequests: string[] = []

  await page.addInitScript(() => {
    const anchors = [
      { id: '101', name: '关注离线', title: '离线', live: false, popularity: null },
      { id: '102', name: '关注未知', title: '未知状态', live: null, popularity: null },
      { id: '103', name: '关注在播', title: '在播中', live: true, popularity: 500 },
    ]
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({ ...request, type: 'ready' }, location.origin)
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  })

  await page.route('**/api/dd/live/setup', async route => {
    if (route.request().method() === 'PUT') {
      setupPutPayloads.push(route.request().postDataJSON() as Record<string, unknown>)
      return route.fulfill({ json: { ok: true } })
    }
    return route.fulfill({
      json: {
        mode: 'account',
        user: { id: 'u-quickjoin', name: '快速接入测试' },
        setup: { autoJoinReviewed: true, autoJoin: [], quickJoinFollowOnly: false },
      },
    })
  })
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/directory?quickJoin=1', route => {
    channelRequests.push('public')
    return route.fulfill({ json: { rooms: [{ id: '101' }, { id: '103' }, { id: '201' }] } })
  })
  await page.route('**/api/dd/live/channels*', route => {
    const roomsParam = new URL(route.request().url()).searchParams.get('rooms') ?? ''
    channelRequests.push(roomsParam)
    const playback = 'http://127.0.0.1:8765/studio/360p/index.m3u8'
    const rooms = [
      { id: '103', name: '关注在播', title: '在播中', live: true, playback },
      { id: '102', name: '关注未知', title: '实际在播', live: true, playback },
      { id: '201', name: '公开热门', title: '公开直播', live: true, playback },
    ]
    return route.fulfill({ json: { rooms: rooms.filter(room => roomsParam.split(',').includes(room.id)) } })
  })

  await page.goto('/')
  await expect(page.getByRole('button', { name: '接入 16 路直播' })).toBeEnabled()

  // Default (quickJoinFollowOnly = false): probes 102,103 in order, then fills public 201 (deduping 101)
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByRole('article', { name: '关注未知', exact: true })).toBeVisible()
  await expect(page.getByRole('article', { name: '关注在播', exact: true })).toBeVisible()
  await expect(page.getByRole('article', { name: '公开热门', exact: true })).toBeVisible()
  await expect(page.getByRole('article', { name: '关注离线', exact: true })).toHaveCount(0)
  expect(channelRequests).toEqual(['102,103', 'public', '201'])
  await expect.poll(() => page.locator('article.tile').evaluateAll(tiles =>
    tiles.map(tile => tile.getAttribute('aria-label')),
  )).toEqual(['关注未知', '关注在播', '公开热门'])

  // Open SourcesPanel and toggle '仅接入关注'
  await page.getByTestId('sidebar-open-sources-btn').click()
  const sourcesDialog = page.getByRole('dialog', { name: '直播来源' })
  const followOnlyCheckbox = sourcesDialog.getByRole('checkbox', { name: '仅接入关注' })
  await expect(followOnlyCheckbox).not.toBeChecked()
  await followOnlyCheckbox.check()
  await expect(followOnlyCheckbox).toBeChecked()
  await expect.poll(() => setupPutPayloads.at(-1)?.quickJoinFollowOnly).toBe(true)
  await sourcesDialog.getByRole('button', { name: '关闭直播来源面板' }).click()

  // Trigger quick join again: should NOT fetch public directory
  channelRequests.length = 0
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByRole('article', { name: '公开热门', exact: true })).toHaveCount(0)
  await expect(page.getByRole('article', { name: '关注未知', exact: true })).toBeVisible()
  await expect(page.getByRole('article', { name: '关注在播', exact: true })).toBeVisible()
  expect(channelRequests).toEqual(['102,103'])
})

test('quick join in follow-only mode explains unavailable followings and preserves existing rooms', async ({ page }) => {
  await page.addInitScript(() => {
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({ ...request, type: 'ready' }, location.origin)
      window.postMessage({ ...request, type: 'result', status: 'signed-out', anchors: [] }, location.origin)
    })
  })

  await page.route('**/api/dd/live/setup', route => route.fulfill({
    json: {
      mode: 'account',
      user: { id: 'u-followonly', name: '仅关注测试' },
      setup: { rooms: ['202'], autoJoinReviewed: true, autoJoin: [], quickJoinFollowOnly: true },
    },
  }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))

  const channelRequests: string[] = []
  await page.route('**/api/dd/live/channels*', route => {
    const requested = new URL(route.request().url()).searchParams.get('rooms') ?? ''
    channelRequests.push(requested)
    return route.fulfill({
      json: { rooms: requested === '202' ? [{ id: '202', name: '已打开的直播间', title: '', live: true }] : [] },
    })
  })
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))

  await page.goto('/')
  const existingRoom = page.getByRole('article', { name: '已打开的直播间', exact: true })
  await expect(existingRoom).toBeVisible()

  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByText(/请先登录 B 站账号并同步关注列表/)).toBeVisible()
  await expect(existingRoom).toBeVisible()
  expect(channelRequests).toEqual(['202'])
})
