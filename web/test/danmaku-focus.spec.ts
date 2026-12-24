import { expect, test, type Page } from '@playwright/test'

test('shares one subscription, preserves the first flight and isolates both focused rooms during a burst', async ({ page }) => {
  const rooms = ['安静直播', '热闹直播', '第三直播'].map((name, i) => ({ id: String(7101 + i), name, title: '', live: true }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  let subscriptions = 0
  await page.route('**/api/dd/live/feed?*', route => {
    subscriptions++
    const now = Date.now()
    const packet = (event: string, data: unknown) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
    const messages = Array.from({length:600}, (_, i) => ({
      id: String(i), text: '房内弹幕' + i, roomId: i === 0 ? '7101' : i === 1 ? '7103' : '7102', occurredAt: now,
    }))
    let payload = 'retry: 60000\n\n'
    for (let i = 0; i < messages.length; i += 96) payload += packet('danmaku-batch', messages.slice(i, i + 96))
    return route.fulfill({ contentType: 'text/event-stream', body: payload })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const [quiet, busy] = rooms.map(room => page.getByRole('article', { name: room.name, exact: true }))
  await expect(page.locator('.danmaku-flight')).not.toHaveCount(0)
  await quiet.getByRole('button', {name:'选择 安静直播'}).dblclick()
  const first = quiet.locator('.danmaku-flight').first()
  await expect(first).toContainText('房内弹幕0')
  const saved = await first.elementHandle()
  await busy.getByRole('button', {name:'加入主焦点 热闹直播'}).click()
  await expect(page.getByTestId('video-danmaku-layer')).toHaveCount(2)
  await expect(busy.locator('.danmaku-flight').first()).toBeAttached()
  expect(await saved!.evaluate(el => el.isConnected && el.closest('[data-focused-room]')?.getAttribute('data-focused-room'))).toBe('7101')
  for (const [tile, id] of [[quiet, '7101'], [busy, '7102']] as const) {
    await expect(tile.locator('.danmaku-flight:not([data-room="' + id + '"])')).toHaveCount(0)
    await expect(tile.getByRole('region', { name:'滚动弹幕' })).toHaveAttribute('data-admission-engine','wasm')
  }
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('video-danmaku-layer')).toHaveCount(1)
  expect(subscriptions).toBe(1)
})

async function mockRoomFeed(page: Page, rooms: { id: string; name: string; title: string; live: boolean }[]) {
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  let subscriptions = 0
  await page.route('**/api/dd/live/feed?*', route => {
    subscriptions++
    const messages = rooms.map(({ id }) => ({ id, roomId: id, text: '本房' + id, occurredAt: Date.now() }))
    return route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 60000\n\nevent: danmaku-batch\ndata: ' + JSON.stringify(messages) + '\n\n',
    })
  })
  return () => subscriptions
}

test('switching off cross-pane danmaku keeps all 16 small rooms isolated on one feed', async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 720 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = Array.from({ length: 16 }, (_, i) => ({ id: String(8101 + i), name: '直播间' + i, title: '', live: true }))
  const subscriptions = await mockRoomFeed(page, rooms)
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByTestId('sidebar-tab-danmaku').click()
  const layers = page.getByTestId('video-danmaku-layer')
  const crossPane = page.getByRole('switch', { name: '显示跨画面弹幕' })
  const master = page.getByTestId('topbar-danmaku-toggle-btn')
  await expect(layers.locator('.danmaku-flight').first()).toBeVisible()
  await crossPane.click()
  await expect(crossPane).not.toBeChecked()
  await expect(layers).toHaveCount(16)
  await expect(master).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '暂停滚动' })).toBeEnabled()
  await expect.poll(() => layers.evaluateAll(nodes => nodes.map(node => {
    const flight = node.querySelector('.danmaku-flight')
    const rect = node.getBoundingClientRect()
    const message = flight?.getBoundingClientRect()
    return [
      node.closest('article')?.getAttribute('aria-label'), node.getAttribute('data-focused-room'),
      flight?.getAttribute('data-room'), node.querySelectorAll('.danmaku-flight').length,
      !!message && message.left < rect.right && message.right > rect.left,
    ]
  }))).toEqual(rooms.map(room => [room.name, room.id, room.id, 1, true]))

  await master.click()
  await expect(layers).toHaveCount(0)
  await page.keyboard.press('d')
  await expect(layers).toHaveCount(16)
  await expect(crossPane).not.toBeChecked()
  expect(subscriptions()).toBe(1)
  const firstRoom = page.getByRole('article', { name: '直播间0', exact: true })
  const title = firstRoom.getByRole('button', { name: '选择 直播间0', exact: true })
  const beforeHover = await title.boundingBox()
  await title.hover()
  await expect(firstRoom.getByTestId('tile-blind-capture-btn')).toBeVisible()
  await expect(firstRoom.getByTestId('tile-title-swap')).toBeVisible()
  expect(await title.boundingBox()).toEqual(beforeHover)
  await title.dblclick()
  await expect(page.getByRole('switch', { name: '显示当前直播间弹幕' })).toBeChecked()
  await expect(layers).toHaveCount(1)
  await expect(layers).toHaveAttribute('data-focused-room', rooms[0].id)
  await page.keyboard.press('Escape')
  await expect(layers).toHaveCount(16)
  await expect(crossPane).not.toBeChecked()
  await page.reload()
  await expect(layers).toHaveCount(16)
  await expect(crossPane).not.toBeChecked()
  await crossPane.click()
  await expect(layers).toHaveCount(1)
  await expect(layers).not.toHaveAttribute('data-focused-room', /.+/)
  await expect(layers.locator('.danmaku-flight').first()).toBeVisible()
  expect(subscriptions()).toBe(2) // One per page load, including the explicit reload.
})

test('restores legacy master-off accounts and keeps per-room mode across collaboration and studio', async ({ page }) => {
  const rooms = ['单独', '联动甲', '联动乙'].map((name, i) => ({ id: String(9101 + i), name, title: '', live: true }))
  let saved = { overlay: false, rooms: rooms.map(room => room.id), collaborationGroups: [['9102', '9103']] }
  await page.route('**/api/dd/live/setup', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON()
    return route.fulfill({ json: { mode: 'account', user: { id: 'alice', name: 'Alice' }, setup: saved } })
  })
  const subscriptions = await mockRoomFeed(page, rooms)
  await page.goto('/')
  await expect(page.getByText(/同组只听一路.*滚动弹幕已关闭/)).toBeVisible()
  await page.getByTestId('sidebar-tab-danmaku').click()
  const layers = page.getByTestId('video-danmaku-layer')
  const crossPane = page.getByRole('switch', { name: '显示跨画面弹幕' })
  await expect(page.getByTestId('room')).toHaveCount(3)
  await expect(page.getByText(/滚动弹幕已隐藏/)).toBeVisible()
  await expect(layers).toHaveCount(0)
  await expect(crossPane).toBeChecked()
  await crossPane.click()
  await expect(layers).toHaveCount(0)
  await page.getByTestId('topbar-danmaku-toggle-btn').click()
  await expect(layers).toHaveCount(3)
  await expect.poll(() => saved).toMatchObject({ overlay: true, crossPane: false })

  await page.getByRole('button', { name: '选择 联动甲', exact: true }).click()
  await expect(layers).toHaveCount(1)
  await expect(layers).toHaveAttribute('data-collaboration-rooms', '9102,9103')
  await expect(layers.locator('.danmaku-flight[data-room="9102"]')).toHaveCount(1)
  await expect(layers.locator('.danmaku-flight[data-room="9103"]')).toHaveCount(1)
  await expect(layers.locator('.danmaku-flight[data-room="9101"]')).toHaveCount(0)
  await page.getByRole('button', { name: '选择 单独', exact: true }).click()
  await expect(layers).toHaveCount(3)
  await page.getByTestId('topbar-studio-btn').click()
  await expect(layers).toHaveCount(1)
  await expect(layers).toHaveAttribute('data-focused-room', '9101')
  await page.keyboard.press('Escape')
  await expect(layers).toHaveCount(3)
  await expect(crossPane).not.toBeChecked()
  expect(subscriptions()).toBe(1)
})

test('dual focus isolates a linked second room even after audio switches and swaps', async ({ page }) => {
  await page.setViewportSize({ width: 1580, height: 920 })
  const rooms = ['独立甲', '联动乙', '联动丙'].map((name, i) => ({ id: String(9201 + i), name, title: '', live: true }))
  const setup = { rooms: rooms.map(room => room.id), source: 'header', crossPane: true, collaborationGroups: [['9202', '9203']] }
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'account', user: { id: 'test', name: '预览' }, setup } }))
  await page.route('**/api/dd/live/followings*', route => route.fulfill({ json: { anchors: [] } }))
  const subscriptions = await mockRoomFeed(page, rooms)
  await page.goto('/')
  const layers = page.getByTestId('video-danmaku-layer')
  const panel = page.getByTestId('sidebar-sources-section')
  const pin = (index: number) => panel.getByRole('button', { name: '加入主焦点 ' + rooms[index].name, exact: true }).click()
  const assertPair = async (a: number, b: number) => {
    await expect(layers).toHaveCount(2)
    for (const i of [a, b]) {
      const { name, id } = rooms[i]
      const layer = page.getByRole('article', { name, exact: true }).getByTestId('video-danmaku-layer')
      await expect(layer).toHaveAttribute('data-focused-room', id)
      await expect(layer.locator('.danmaku-flight[data-room="' + id + '"]').first()).toBeAttached()
      await expect(layer.locator('.danmaku-flight:not([data-room="' + id + '"])')).toHaveCount(0)
      await expect(layer.locator('[data-source-style], .danmaku-flight-origin')).toHaveCount(0)
      await expect(layer).not.toHaveAttribute('data-collaboration-rooms', /.+/)
    }
  }

  await expect(layers.locator('.danmaku-flight-origin').first()).toBeAttached()
  await panel.getByRole('button', { name: /^成员操作 .*联动乙/ }).click()
  await pin(0)
  await pin(1)
  await assertPair(0, 1)
  await expect(panel.getByText(/双焦点下各房弹幕分开显示/)).toBeVisible()
  const bar = page.getByTestId('topbar-dual-focus')
  await bar.getByRole('button', { name: '切换到 独立甲 声音焦点' }).click()
  await bar.getByRole('button', { name: '切换到 联动乙 声音焦点' }).click()
  await bar.getByRole('button', { name: '互换' }).click()
  await assertPair(1, 0)
  await bar.getByRole('button', { name: '双焦点更多操作' }).click()
  await bar.getByRole('menuitem', { name: '移出主焦点 独立甲' }).click()
  const group = page.locator('[data-collaboration-rooms="9202,9203"]')
  await expect(group.locator('.danmaku-flight[data-room="9203"]')).toHaveCount(1)
  await pin(2)
  await assertPair(1, 2)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(page.getByRole('switch', { name: '各主画面显示本房间弹幕' })).toBeChecked()
  expect(subscriptions()).toBe(1)
})
