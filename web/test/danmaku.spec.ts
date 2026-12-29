import { choose } from './choice.ts'
import { expect, test, type Locator, type Page } from '@playwright/test'

test('combines 16 feeds and filters rooms with the same visible name by their ID', async ({ page }) => {
  const rooms = Array.from({ length: 16 }, (_, index) => ({
    id: String(1001 + index), name: index < 2 ? '同名主播' : `主播 ${index + 1}`, title: '',
  }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    expect(new URL(route.request().url()).searchParams.get('rooms')).toBe(rooms.map(room => room.id).join(','))
    const packet = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    const status = rooms.map(room => packet('room', { roomId: room.id, phase: 'joined' })).join('')
    const messages = rooms.map(room => packet('danmaku', { roomId: room.id, id: room.id, text: `房间 ${room.id} 的弹幕`, sender: '观众甲', occurredAt: 1760000000000 })).join('')
    // Hold the connection state long enough for the browser to exercise batching and filtering.
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + status + messages })
  })
  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('radio', { name: '列表', exact: true }).click()
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  const timeline = page.getByRole('list', { name: '实时弹幕' })
  await expect(timeline.getByRole('listitem')).toHaveCount(16)
  await expect(page.getByText('16 路收到弹幕 · 16 条', { exact: false })).toBeVisible()
  await expect(timeline.locator('.danmaku-origin').first()).not.toContainText('#')
  await timeline.getByRole('listitem').filter({ hasText: '房间 1001 的弹幕' }).getByRole('button', { name: '同名主播' }).click()
  await expect(timeline.getByRole('listitem')).toHaveCount(1)
  await expect(timeline.getByText('房间 1001 的弹幕')).toBeVisible()
  await expect(timeline).not.toContainText('观众甲')
  await expect(timeline.getByRole('button', { name: '同名主播' })).toHaveCount(0)
  await page.getByText('弹幕设置', { exact: true }).click()
  await page.getByRole('checkbox', { name: '显示发送者昵称' }).check()
  await expect(timeline).toContainText('观众甲')
  await page.getByRole('button', { name: '全部房间' }).click()
  await expect(timeline.getByRole('listitem')).toHaveCount(16)
})

test('uses the same first-message merge window in scrolling and list modes', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = [
    { id: '1001', name: '测试房间甲', title: '' },
    { id: '1002', name: '测试房间乙', title: '' },
  ]
  const baseTime = 1760000000000
  const repeated = '测试重复弹幕'
  const messages = [
    { offset: 0, roomId: '1001', text: repeated, sender: '测试观众甲' },
    { offset: 100, roomId: '1001', text: '测试间隔弹幕', sender: '测试观众乙' },
    { offset: 1000, roomId: '1001', text: repeated, sender: '测试观众甲' },
    { offset: 1200, roomId: '1002', text: repeated, sender: '测试观众甲' },
    { offset: 2499, roomId: '1001', text: repeated, sender: '测试观众乙' },
    { offset: 2500, roomId: '1001', text: repeated, sender: '测试观众丙' },
  ]
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const events = messages.map(({ offset, ...message }, id) =>
      `event: danmaku\ndata: ${JSON.stringify({ ...message, id: String(id), occurredAt: baseTime + offset })}\n\n`).join('')
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + events })
  })
  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  await expect(page.getByText('2 路收到弹幕 · 6 条', { exact: false })).toBeVisible()

  const flow = page.getByRole('region', { name: '滚动弹幕' })
  const flowingRepeats = flow.getByText(repeated, { exact: true }).locator('..')
  const firstRoomFlights = flowingRepeats.filter({ hasText: '测试房间甲' })
  const secondRoomFlights = flowingRepeats.filter({ hasText: '测试房间乙' })
  await expect(firstRoomFlights).toHaveCount(2)
  await expect(firstRoomFlights.filter({ hasText: '×3' })).toHaveCount(1)
  await expect(secondRoomFlights).toHaveCount(1)
  await expect(secondRoomFlights).not.toContainText('×')

  await page.getByRole('radio', { name: '列表', exact: true }).click()
  await page.getByText('弹幕设置', { exact: true }).click()
  await page.getByRole('checkbox', { name: '显示发送者昵称' }).check()
  const timeline = page.getByRole('list', { name: '实时弹幕' })
  const rows = timeline.getByRole('listitem').filter({ hasText: repeated })
  const firstRoomRows = rows.filter({ has: page.getByRole('button', { name: '测试房间甲' }) })
  const secondRoomRows = rows.filter({ has: page.getByRole('button', { name: '测试房间乙' }) })
  await expect(firstRoomRows).toHaveCount(2)
  const earlier = firstRoomRows.filter({ hasText: '测试观众乙、测试观众甲' })
  await expect(earlier).toContainText('×3')
  await expect(earlier.locator('time')).toHaveAttribute('datetime', new Date(baseTime + 2499).toISOString())
  await expect(firstRoomRows.filter({ hasText: '测试观众丙' })).not.toContainText('×')
  await expect(secondRoomRows).toHaveCount(1)
  await expect(secondRoomRows).not.toContainText('×')

  await page.getByRole('checkbox', { name: '合并同房间重复弹幕' }).uncheck()
  await expect(firstRoomRows).toHaveCount(4)
  await expect(timeline).not.toContainText('×')
})

test('rolls readable messages from right to left and keeps space between messages in the same track', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = Array.from({ length: 16 }, (_, index) => ({ id: String(1001 + index), name: `主播 ${index + 1}`, title: '' }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const messages = Array.from({ length: 64 }, (_, index) => `event: danmaku\ndata: ${JSON.stringify({
      id: String(index), roomId: rooms[index % rooms.length].id, text: `第 ${index + 1} 条弹幕`, occurredAt: 1760000000000 + index,
    })}\n\n`).join('')
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + messages })
  })
  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  const flow = page.getByRole('region', { name: '滚动弹幕' })
  const first = flow.getByText('第 1 条弹幕', { exact: true })
  await expect(first).toHaveCSS('font-size', '18px')
  await expect(first.locator('..')).toContainText('主播 1')
  await expect(first.locator('..')).not.toContainText('#1001')
  const start = (await first.boundingBox())!.x
  await expect.poll(async () => (await first.boundingBox())!.x).toBeLessThan(start - 40)

  const lane = flow.locator('.danmaku-flight[data-lane="0"]')
  await expect.poll(() => lane.count()).toBeGreaterThan(1)
  const separation = await lane.evaluateAll(nodes => {
    const boxes = nodes.map(node => node.getBoundingClientRect()).sort((a, b) => a.left - b.left)
    return Math.min(...boxes.slice(1).map((box, index) => box.left - boxes[index].right))
  })
  expect(separation).toBeGreaterThan(12)

  await page.getByRole('button', { name: '暂停滚动' }).click()
  await expect.poll(() => flow.evaluate(node => {
    const animations = node.getAnimations({ subtree: true })
    return animations.length > 0 && animations.every(animation => animation.playState === 'paused' && !animation.pending)
  })).toBe(true)
  const stopped = (await first.boundingBox())!.x
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect((await first.boundingBox())!.x).toBeCloseTo(stopped, 0)
  await page.getByRole('button', { name: '继续滚动' }).click()
  await expect.poll(async () => (await first.boundingBox())!.x).toBeLessThan(stopped - 25)
  await page.getByText('弹幕设置', { exact: true }).click()
  await choose(page.getByRole('combobox', { name: '弹幕密度' }), 'overlap')
  await expect.poll(() => lane.evaluateAll(nodes => {
    const boxes = nodes.map(node => node.getBoundingClientRect()).sort((a, b) => a.left - b.left)
    return boxes.some((box, index) => index > 0 && box.left < boxes[index - 1].right)
  })).toBe(true)
})

test('sends a readable, non-blocking overlay across a 16-channel watchboard and saves appearance', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = Array.from({ length: 16 }, (_, index) => ({ id: String(1001 + index), name: `直播主播 ${index + 1}`, title: '', live: true }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    expect(new URL(route.request().url()).searchParams.get('rooms')?.split(',')).toHaveLength(16)
    const messages = Array.from({ length: 70 }, (_, index) => `event: danmaku\ndata: ${JSON.stringify({
      id: String(index), roomId: rooms[index < 3 ? Number(index === 2) : index % rooms.length].id,
      text: index < 3 ? '同一条弹幕' : `第 ${index + 1} 条独立消息`, sender: `观众 ${index + 1}`, occurredAt: 1760000000000 + index,
    })}\n\n`).join('')
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + messages })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByTestId('room')).toHaveCount(16)
  const layer = page.getByTestId('video-danmaku-layer')
  await expect(layer).toHaveCSS('pointer-events', 'none')
  const stage = (await layer.boundingBox())!
  const tile = (await page.getByTestId('room').first().boundingBox())!
  expect(stage.width).toBeGreaterThan(tile.width * 3)
  const combined = layer.locator('.danmaku-flight[data-room="1001"]').filter({ hasText: '同一条弹幕' })
  await expect(combined).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(combined.getByText('同一条弹幕', { exact: true })).toHaveCSS('-webkit-text-stroke-width', '1.5px')
  await expect(combined).toContainText('直播主播 1')
  await expect(combined).not.toContainText('观众 1')
  await expect(combined).toContainText('×2')
  const otherRoom = layer.locator('.danmaku-flight[data-room="1002"]').filter({ hasText: '同一条弹幕' })
  await expect(otherRoom).toHaveCount(1)
  await expect(otherRoom).not.toContainText('×2')
  await expect(combined).not.toContainText('1001')
  await expect.poll(async () => (await combined.boundingBox())?.x ?? stage.x + stage.width).toBeLessThan(stage.x + stage.width - tile.width)

  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByText('字体 · 描边 · 区域与过滤', { exact: true }).click()
  const showSender = page.getByRole('checkbox', { name: '显示发送者昵称' })
  await expect(showSender).not.toBeChecked()
  await showSender.check()
  await expect(combined).toContainText('观众 1')
  await page.getByRole('button', { name: '暂停滚动' }).click()
  await page.getByRole('spinbutton', { name: '跳过条数' }).fill('3')
  await page.getByRole('button', { name: '跳过 3 条待播' }).click()
  await expect(layer.getByText('已跳过 3 条待播弹幕')).toBeVisible()
  await page.getByRole('slider', { name: '弹幕字号' }).fill('24')
  await page.getByRole('slider', { name: '弹幕速度' }).fill('141')
  await choose(page.getByRole('combobox', { name: '弹幕来源样式' }), 'color')
  await choose(page.getByRole('combobox', { name: '弹幕字体', exact: true }), 'mono')

  await page.reload()
  await expect(layer).toBeVisible()
  await expect(layer.getByRole('region', { name: '滚动弹幕' })).toHaveCSS('font-size', '24px')
  await expect(combined).toHaveAttribute('data-source-style', 'color')
  await expect(combined).toHaveCSS('font-family', 'ui-monospace, monospace')
  await expect(combined).toContainText('观众 1')
  await expect(combined.locator('.danmaku-flight-origin')).toHaveCount(0)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByText('字体 · 描边 · 区域与过滤', { exact: true }).click()
  await expect(showSender).toBeChecked()
  await showSender.uncheck()
  await expect(combined).not.toContainText('观众 1')
  await expect(page.getByRole('slider', { name: '弹幕速度' })).toHaveValue('141')
  await page.getByRole('switch', { name: '显示跨画面弹幕' }).click()
  await expect(page.locator('.video-wall-stage > .video-danmaku-layer')).toHaveCount(0)
  await expect(layer).toHaveCount(16)
  const firstRoom = page.getByRole('article', { name: rooms[0].name, exact: true })
  await expect(firstRoom.getByTestId('video-danmaku-layer')).toHaveAttribute('data-focused-room', rooms[0].id)
  await expect(firstRoom.locator('.danmaku-flight').first()).toHaveCSS('font-family', 'ui-monospace, monospace')
})

test('keeps the focused room danmaku inside its picture and resumes the shared wall feed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = [
    { id: '1001', name: '安静主播', title: '', live: true },
    { id: '1002', name: '热闹主播', title: '', live: true },
    { id: '1003', name: '第三位主播', title: '', live: true },
  ]
  let subscriptions = 0
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    subscriptions++
    expect(new URL(route.request().url()).searchParams.get('rooms')).toBe('1001,1002,1003')
    const messages = [
      { roomId: '1001', text: '安静房间的早先弹幕', sender: '观众甲' },
      ...Array.from({ length: 28 }, (_, index) => ({ roomId: '1002', text: `热闹房间的弹幕 ${index + 1}` })),
    ].map((message, index) => `event: danmaku\ndata: ${JSON.stringify({
      ...message, id: String(index), occurredAt: 1760000000000 + index,
    })}\n\n`).join('')
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + messages })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const quiet = page.getByRole('article', { name: '安静主播', exact: true })
  const busy = page.getByRole('article', { name: '热闹主播', exact: true })
  const layer = page.getByTestId('video-danmaku-layer')
  await expect(layer.getByText('热闹房间的弹幕 1', { exact: true })).toBeAttached()
  await expect(quiet.getByTestId('video-danmaku-layer')).toHaveCount(0)
  await quiet.getByRole('button', { name: '选择 安静主播' }).dblclick()
  const quietLayer = quiet.getByTestId('video-danmaku-layer')
  const focusedMessage = quietLayer.getByText('安静房间的早先弹幕').locator('..')
  await expect(focusedMessage).toContainText('安静房间的早先弹幕')
  await expect(focusedMessage).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(focusedMessage).not.toContainText(/安静主播|1001|观众甲/)
  await expect(focusedMessage).not.toHaveAttribute('data-source-style', /./)
  await expect(layer.getByText('热闹房间的弹幕', { exact: false })).toHaveCount(0)
  await expect(busy.getByTestId('video-danmaku-layer')).toHaveCount(0)

  await page.getByRole('radio', { name: '1 格布局' }).click()
  await expect(quiet.getByTestId('video-danmaku-layer').getByText('安静房间的早先弹幕')).toBeAttached()
  await page.getByRole('button', { name: '聚焦来源 热闹主播' }).click()
  await expect(busy.getByTestId('video-danmaku-layer').getByText('热闹房间的弹幕 5', { exact: true })).toBeAttached()
  await expect(layer.getByText('安静房间的早先弹幕')).toHaveCount(0)

  await page.getByRole('radio', { name: '自动布局' }).click()
  const sharedMessage = layer.getByText('热闹房间的弹幕 5', { exact: true }).locator('..')
  await expect(sharedMessage).toContainText('热闹主播')
  await expect(sharedMessage).not.toContainText('1002')
  await expect(busy.getByTestId('video-danmaku-layer')).toHaveCount(0)
  expect(subscriptions).toBe(1)
})

test('reopens a stale foreground feed and skips old scrolling backlog while keeping super chat history', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = [{ id: '1001', name: '直播主播', title: '' }]
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms } }))
  let feeds = 0
  await page.route('**/api/dd/live/feed?*', route => {
    const first = ++feeds === 1
    const occurredAt = Date.now() + (first ? 0 : 60_000)
    const packet = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    const message = { id: 'dm-' + feeds, roomId: '1001', text: first ? '后台之前的弹幕' : '回来之后的弹幕', occurredAt }
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n'
      + packet('danmaku', message)
      + (first ? packet('superchat', { ...message, id: 'sc-first', text: '之前收到的醒目留言', amount: 30 }) : '') })
  })
  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  const flow = page.getByRole('region', { name: '滚动弹幕' })
  await expect(flow.getByText('后台之前的弹幕')).toBeAttached()
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.evaluate(() => {
    const now = Date.now
    Date.now = () => now() + 60_000
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(flow.getByText('回来之后的弹幕')).toBeAttached()
  await expect(flow.getByText('后台之前的弹幕')).toHaveCount(0)
  expect(feeds).toBe(2)
  await page.getByRole('button', { name: '醒目留言', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '醒目留言' }).getByText('之前收到的醒目留言')).toBeVisible()
})

test('persists room appearance and routes medals, emotes and super chats to the selected views', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = [
    { id: '1001', name: '枝堇', title: '', live: true },
    { id: '1002', name: '风行云', title: '', live: true },
  ]
  const emote = { token: '[枝叶]', url: 'https://i0.hdslb.com/bfs/live/dd-test-leaf.png' }
  await page.route(emote.url, route => route.fulfill({ contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQmcAAAAASUVORK5CYII=', 'base64') }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const packet = (event: string, body: unknown) => `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`
    const occurredAt = 1760000000000
    const firstChat = { roomId: '1001', id: 'sc-1', text: '本房间的付费留言', amount: 30, occurredAt }
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n'
      + packet('danmaku', { roomId: '1001', id: '1', text: '喜欢[枝叶]', medal: { name: '枝叶团', level: 26 }, emotes: [emote], occurredAt })
      + packet('superchat', firstChat) + packet('superchat', firstChat)
      + packet('superchat', { roomId: '1002', id: 'sc-2', text: '另一房间的付费留言', amount: 50, occurredAt }) })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const overlay = page.getByTestId('video-danmaku-layer')
  const flow = overlay.getByRole('region', { name: '滚动弹幕' })
  await expect(flow.getByText('喜欢[枝叶]', { exact: true })).toBeAttached()
  await expect(flow.getByRole('img', { name: '[枝叶]' })).toHaveCount(0)
  await expect(flow.getByText('本房间的付费留言')).toHaveCount(0)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('button', { name: '醒目留言', exact: true }).click()
  const panel = page.getByRole('dialog', { name: '醒目留言' })
  await expect(panel.getByText('本房间的付费留言')).toHaveCount(1)
  await expect(panel.getByText('另一房间的付费留言')).toBeVisible()
  await panel.getByRole('button', { name: '关闭醒目留言' }).click()

  await page.getByRole('button', { name: /字体 · 描边/ }).click()
  const area = page.getByRole('combobox', { name: '弹幕显示区域' })
  const scope = page.getByRole('combobox', { name: '弹幕设置范围' })
  await choose(area, '75')
  await expect(flow).toHaveCSS('clip-path', /25%/)
  const regularLanes = +(await flow.getAttribute('data-tracks') ?? 0)
  await choose(page.getByRole('combobox', { name: '弹幕密度' }), 'more')
  await expect.poll(async () => +(await flow.getAttribute('data-tracks') ?? 0)).toBeGreaterThan(regularLanes)
  await page.getByRole('slider', { name: '弹幕不透明度' }).fill('65')
  await expect(flow).toHaveCSS('opacity', '0.65')

  const room = page.getByRole('article', { name: '枝堇', exact: true })
  await room.getByRole('button', { name: '选择 枝堇' }).dblclick()
  await expect(scope).toHaveAttribute('data-value', '1001')
  const single = room.getByRole('region', { name: '滚动弹幕' })
  await expect(single.getByRole('img', { name: '[枝叶]' })).toBeAttached()
  await choose(area, '25')
  await expect(single).toHaveCSS('clip-path', /75%/)
  await page.getByRole('checkbox', { name: '显示粉丝牌' }).check()
  await expect(single.getByText('枝叶团 26')).toBeAttached()
  await page.getByRole('checkbox', { name: '单房间滚动醒目留言' }).check()
  await expect(single.getByText('本房间的付费留言')).toHaveCount(1)
  await expect(single.getByText('另一房间的付费留言')).toHaveCount(0)
  await choose(page.getByRole('combobox', { name: '描边类型' }), 'ink')
  await expect(single.getByText('本房间的付费留言')).toHaveCSS('-webkit-text-stroke-width', '2.8px')
  await choose(page.getByRole('combobox', { name: '描边类型' }), 'shadow')
  await expect(single.getByText('本房间的付费留言')).toHaveCSS('-webkit-text-stroke-width', '0px')
  await choose(page.getByRole('combobox', { name: '弹幕字体', exact: true }), 'notoLight')
  await expect(single.getByText('本房间的付费留言')).toHaveCSS('font-family', /Noto Sans SC/)
  await expect(single.getByText('本房间的付费留言')).toHaveCSS('font-weight', '350')
  await page.getByRole('checkbox', { name: '粗体' }).check()
  await expect(single.getByText('本房间的付费留言')).toHaveCSS('font-weight', '700')
  await page.getByRole('checkbox', { name: '弹幕随屏幕缩放' }).check()
  const largeFont = await single.evaluate(node => parseFloat(getComputedStyle(node).fontSize))
  await page.setViewportSize({ width: 1000, height: 760 })
  await expect.poll(() => single.evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeLessThan(largeFont)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByRole('button', { name: '醒目留言', exact: true }).click()
  const chatScope = panel.getByRole('combobox', { name: '醒目留言范围' })
  await expect(chatScope).toHaveAttribute('data-value', '1001')
  await expect(panel.getByText('另一房间的付费留言')).toHaveCount(0)
  await chatScope.click()
  await page.keyboard.press('End')
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await page.keyboard.press('Enter')
  await expect(chatScope).toHaveAttribute('data-value', '1002')
  await expect(panel.getByText('另一房间的付费留言')).toHaveCount(1)
  await expect(panel.getByText('本房间的付费留言')).toHaveCount(0)
  await choose(chatScope, '')
  await expect(panel.getByText('本房间的付费留言')).toHaveCount(1)
  await expect(panel.getByText('另一房间的付费留言')).toHaveCount(1)
  await panel.getByRole('button', { name: '关闭醒目留言' }).click()

  await page.reload()
  await expect(flow).toHaveCSS('clip-path', /25%/)
  await room.getByRole('button', { name: '选择 枝堇' }).dblclick()
  await expect(single).toHaveCSS('clip-path', /75%/)
  await expect(single.getByText('本房间的付费留言')).toBeAttached()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('button', { name: '恢复跟随全局' }).click()
  await expect(single).toHaveCSS('clip-path', /25%/)
  await expect(single.getByText('本房间的付费留言')).toHaveCount(0)
})

test('shows a non-blocking first-run guide and keeps the tutorial available after dismissal', async ({ page }) => {
  await page.goto('/?samples=3')
  const trigger = page.getByRole('button', { name: '操作教程', exact: true })
  const dismiss = page.getByRole('button', { name: '关闭首次使用引导' })
  await expect(dismiss).toBeVisible()
  await trigger.click({ trial: true })
  await dismiss.click()
  await page.reload()
  await expect(dismiss).toHaveCount(0)
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '操作教程' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('navigation', { name: '教程分类目录' })).toBeVisible()
  await expect(dialog.getByRole('heading', { name: '接入直播与添加源' })).toBeVisible()
  await dialog.getByRole('button', { name: '拖拽换位与多焦点排布' }).click()
  await expect(dialog.getByRole('heading', { name: '拖拽换位与多焦点排布' })).toBeVisible()
  await dialog.getByRole('button', { name: '弹幕、醒目留言与词库' }).click()
  await expect(dialog.getByRole('heading', { name: '弹幕、醒目留言与词库' })).toBeVisible()
  await expect(dialog.getByText('完整文档：docs/danmaku-library-guide.md')).toBeVisible()
  await dialog.getByRole('button', { name: '我知道了' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await trigger.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('alerts only on known transitions for an offline room added to the watchlist', async ({ page }) => {
  await page.clock.install()
  const room = { id: '1001', name: '安静的主播', title: '', live: false }
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({ json: { rooms: [room] } }))
  const outcomes = [false, null, true, false]
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: { '1001': outcomes.shift() } } }))
  const awaitedStatus = () => page.waitForResponse(response => response.url().includes('/statuses?'))
  await page.goto('/')
  await page.getByText('指定频道与开播提醒').click()
  await page.getByRole('textbox', { name: '直播间房号或链接' }).fill('https://live.bilibili.com/1001')
  await Promise.all([awaitedStatus(), page.getByRole('button', { name: '关注开播和下播' }).click()])
  await expect(page.getByRole('button', { name: '取消关注 安静的主播' })).toBeVisible()
  await expect(page.locator('.live-alerts')).toBeEmpty()
  await Promise.all([awaitedStatus(), page.clock.fastForward(31_000)])
  await expect(page.locator('.live-alerts')).toBeEmpty()
  await Promise.all([awaitedStatus(), page.clock.fastForward(31_000)])
  await expect(page.getByText('安静的主播 已开播')).toBeVisible()
  await Promise.all([awaitedStatus(), page.clock.fastForward(31_000)])
  await expect(page.getByText('安静的主播 已下播')).toBeVisible()
  await expect(page.getByText('安静的主播 已开播')).toHaveCount(0)
  await page.clock.fastForward(8_100)
  await expect(page.locator('.live-alerts')).toBeEmpty()
})

test('gates the live controls on sign-in and saves preferences to the current account', async ({ page }) => {
  let account: { id: string; name: string } | undefined
  const saved = new Map<string, { size: number }>([['alice', { size: 22 }], ['bob', { size: 27 }]])
  await page.route('**/api/dd/live/setup', async route => {
    if (!account) return route.fulfill({ status: 401, json: { loginUrl: 'https://openvup.app/login/' } })
    if (route.request().method() === 'PUT') {
      expect(route.request().headers()['x-dd-account']).toBe(account.id)
      saved.set(account.id, route.request().postDataJSON())
    }
    return route.fulfill({ json: { mode: 'account', user: account, setup: saved.get(account.id) } })
  })
  await page.goto('/')
  await expect(page.getByRole('link', { name: '登录 OpenVUP' })).toBeVisible()
  await expect(page.getByRole('button', { name: '接入 16 路直播' })).toBeDisabled()
  account = { id: 'alice', name: 'Alice' }
  await page.reload()
  await page.getByTestId('sidebar-tab-danmaku').click()
  const size = page.getByRole('slider', { name: '弹幕字号' })
  await expect(size).toHaveValue('22')
  await size.fill('29')
  await expect.poll(() => saved.get('alice')?.size).toBe(29)
  account = { id: 'bob', name: 'Bob' }
  await page.reload()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(size).toHaveValue('27')
})

test('counts Super Chats while hidden, supports expand/dismiss/focus and preserves history', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:theme', 'light')
    window.EventSource = class extends window.EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        if (this.url.includes('/api/dd/live/feed?')) Object.assign(window, { testFeed: this })
      }
    }
  })
  const now = Date.now()
  const rooms = [
    { id: '1001', name: '米听', title: '深夜歌回', live: true },
    { id: '1002', name: '枝堇', title: '杂谈', live: true },
  ]
  const packet = (event: string, body: unknown) => `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n'
      + packet('superchat', {
        id: 'sc:1001:1', roomId: '1001', text: '米听今天唱得太好听了！', amount: 100,
        sender: '歌回听众', occurredAt: now - 4000, durationSec: 300, expiresAt: now + 296_000, color: '#FFD60A',
      })
      + packet('superchat', {
        id: 'sc:1002:2', roomId: '1002', text: '晚安问候SC', amount: 30,
        sender: '路过观众', occurredAt: now - 1000, durationSec: 60, expiresAt: now + 59_000,
      }),
  }))

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()

  await page.getByTestId('sidebar-tab-danmaku').click()
  const toggle = page.getByRole('switch', { name: '显示醒目留言卡片和回溯条' })
  const stack = page.getByTestId('superchat-stack')
  const history = page.getByRole('button', { name: '醒目留言', exact: true })
  await expect(history).toContainText('2')
  await expect(toggle).not.toBeChecked()
  await expect(stack).toHaveCount(0)
  await toggle.click()
  await expect(stack).toHaveCSS('opacity', '0.65')
  const opacity = page.getByRole('slider', { name: '醒目留言不透明度' })
  await opacity.fill('25')
  await expect(stack).toHaveCSS('opacity', '0.25')
  if (process.env.DD_WATCH_EVIDENCE) await page.screenshot({ path: testInfo.outputPath('sc-25.png') })
  const bounds = (await stack.boundingBox())!
  await opacity.fill('0')
  await expect(stack).toHaveCount(0)
  await expect(history).toContainText('2')
  expect(await page.evaluate(({ x, y }) =>
    Boolean(document.elementFromPoint(x + 40, y + 30)?.closest('[data-testid="room"]')), bounds)).toBe(true)
  await opacity.fill('80')
  await expect(stack).toHaveCSS('opacity', '0.8')
  await expect(stack).toContainText('醒目留言 · 2')
  // Stacked by default -> shows newest top card first
  await expect(stack.getByTestId('superchat-card')).toHaveCount(1)
  await expect(stack).toContainText('晚安问候SC')

  // Expand stack to see all active SCs
  await stack.getByRole('button', { name: /展开 2/ }).click()
  await expect(stack.getByTestId('superchat-card')).toHaveCount(2)
  await expect(stack).toContainText('米听今天唱得太好听了！')
  await expect(stack).toContainText('¥100')

  // Dismiss top SC from stack -> removed from live stack, preserved in history drawer
  await stack.locator('[data-sc-id="sc:1002:2"]').getByRole('button', { name: '收起此条醒目留言' }).click()
  await expect(stack.getByTestId('superchat-card')).toHaveCount(1)
  await expect(stack).toContainText('米听今天唱得太好听了！')

  // Clicking room name in SC focuses that room
  await stack.getByRole('button', { name: '米听' }).click()
  await expect(page.getByRole('article', { name: '米听', exact: true })).toHaveClass(/tile-selected/)

  await stack.getByRole('button', { name: '隐藏醒目留言卡片和回溯条' }).click()
  await expect(stack).toHaveCount(0)
  await expect(toggle).not.toBeChecked()
  await page.evaluate(() => {
    const data = JSON.stringify({
      id: 'sc:1001:3', roomId: '1001', sender: '新听众', text: '收起后又一条', amount: 50,
      occurredAt: Date.now(), durationSec: 60, expiresAt: Date.now() + 60_000,
    })
    const { testFeed } = window as unknown as { testFeed: EventSource }
    testFeed.dispatchEvent(new MessageEvent('superchat', { data }))
  })
  await expect(history).toContainText('2')
  await expect(stack).toHaveCount(0)
  if (process.env.DD_WATCH_EVIDENCE) await page.screenshot({ path: testInfo.outputPath('sc-hidden.png') })
  await history.click()
  const dialog = page.getByRole('dialog', { name: '醒目留言' })
  await expect(dialog.getByText('收起后又一条')).toBeVisible()
  await expect(dialog.getByText('米听今天唱得太好听了！')).toBeVisible()
  await expect(dialog.getByText('晚安问候SC')).toBeVisible()
  await expect(dialog.locator('.superchat-meta .dd-room-label')).toHaveCount(3)
  await expect(dialog.getByRole('button', { name: /^复制 UID/ })).toHaveCount(0)
  await testInfo.attach('sc-history-light', { body: await dialog.screenshot(), contentType: 'image/png' })
  await page.keyboard.press('Escape')
  await page.reload()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(history).toContainText('2')
  await expect(stack).toHaveCount(0)
  await toggle.click()
  await expect(opacity).toHaveValue('80')
  await expect(stack).toHaveCSS('opacity', '0.8')
})

test('SC history keeps sender, room, amount and both copy actions usable in a narrow light window', async ({ page, browserName }) => {
  const uid = '90071992547409931234'
  const sender = '今天也在认真听歌的路人甲乙丙丁'
  const room = '夏天也在努力唱歌的周末电台'
  const text = '祝直播顺利，也谢谢今天的精彩演出！期待下次能再听到这首歌。'
  const writes: string[] = []
  await page.exposeFunction('recordCopy', (value: string) => { writes.push(value) })
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:theme', 'light')
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: Reflect.get(window, 'recordCopy') } })
  })
  const now = Date.now()
  const rooms = [{ id: '1001', name: room, title: '', live: true }, { id: '1002', name: '星野凛', title: '', live: true }]
  const messages = [500, 100, 30].map((amount, i) => ({
    id: 'sc-compact-' + i, amount, sender: [sender, '芥末饭团', undefined][i], senderUid: i === 1 ? '10928374651' : uid, roomId: '1001',
    occurredAt: now - i * 1000, durationSec: 300, expiresAt: now + 200000,
    avatar: 'https://i0.hdslb.com/bfs/face/missing.png', color: '#ffff00', text: i ? '晚安' : text,
  }))
  await page.route(messages[0].avatar, route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n' + messages.map(m => 'event: superchat\ndata: ' + JSON.stringify(m) + '\n\n').join(''),
  }))
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('switch', { name: '显示醒目留言卡片和回溯条' }).click()
  const stack = page.getByTestId('superchat-stack')
  await stack.getByRole('button', { name: /展开 3/ }).click()
  await expect(stack.getByText('¥500', { exact: true })).toHaveCSS('color', 'rgb(147, 32, 42)')
  await expect(stack.getByText('¥100', { exact: true })).toHaveCSS('color', 'rgb(112, 59, 0)')
  await expect(stack.getByText('¥30', { exact: true })).toHaveCSS('color', 'rgb(16, 69, 133)')
  // Different tiers share the same reading surface and timer even with saturated upstream colours.
  const cards = stack.getByTestId('superchat-card')
  const surfaces = await cards.evaluateAll(nodes => nodes.map(node => ({
    background: getComputedStyle(node).backgroundImage,
    shadow: getComputedStyle(node).boxShadow,
    progress: getComputedStyle(node.querySelector('.sc-card-progress > span')!).backgroundColor,
  })))
  expect(surfaces).toEqual([surfaces[0], surfaces[0], surfaces[0]])
  expect(surfaces[0].background).not.toContain('radial-gradient')
  // Only reading surfaces keep their frosted backing.
  const expectFrost = async (layer: Locator) => {
    await expect(layer).toHaveCSS('backdrop-filter', /blur\([1-9]/)
    await expect(layer).toHaveCSS('background-image', /rgba\([^)]*, 0\./)
    await expect(layer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  }
  for (const layer of [stack, cards.first()]) {
    await expect(layer).toHaveCSS('backdrop-filter', 'none')
    await expect(layer).toHaveCSS('box-shadow', 'none')
  }
  await expect(cards.first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(cards.first().locator('.studio-prism-glint')).toHaveCSS('height', '1px')
  await expect(cards.first().locator('.sc-card-price')).toHaveCSS('border-radius', '6px')
  await expect(cards.first().locator('.sc-card-avatar')).toHaveCSS('width', '24px')
  await stack.getByRole('button', { name: '查看全部醒目留言历史' }).click()
  await page.setViewportSize({ width: 390, height: 740 })
  const dialog = page.getByRole('dialog', { name: '醒目留言' })
  const list = dialog.getByRole('list', { name: '已收到的醒目留言' })
  const row = list.getByRole('listitem').filter({ hasText: text })
  await expectFrost(dialog)
  await expectFrost(row)
  await expect(row).not.toHaveCSS('background-image', surfaces[0].background)
  await expect(row.getByText(sender, { exact: true })).toHaveAttribute('title', sender)
  await expect(row.getByText('今', { exact: true })).toBeVisible()
  await expect(row.getByText(room, { exact: true })).toBeVisible()
  const copyUid = row.getByRole('button', { name: '复制 UID ' + uid })
  const copyText = row.getByRole('button', { name: '复制醒目留言：' + text })
  const tag = copyUid.locator('.sc-uid')
  const icon = copyText.locator('.sc-text-icon')
  const status = dialog.getByRole('status')
  const geometry = () => row.evaluate(el => [el, ...el.querySelectorAll('time, .sc-card-price, .superchat-text')].map(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return [x, y, width, height]
  }))
  // The viewport changed during the entrance. Measure the resting layout
  // so this comparison isolates any displacement caused by the copy actions.
  await expect(dialog).toHaveCSS('translate', 'none')
  await expect(dialog).toHaveCSS('scale', 'none')
  const idle = await geometry()
  await expect(list.getByText('未提供昵称')).toBeVisible()
  await expect(list).not.toContainText('UID ' + uid, { useInnerText: true })
  await row.locator('time').hover()
  await expect(tag).toBeHidden()
  await expect(icon).toBeHidden()
  // Moving diagonally from a short name to its longer UID must keep it open.
  const shortName = list.getByRole('button', { name: /复制 UID 10928374651/ })
  await shortName.hover()
  const copyMark = shortName.locator('.sc-uid svg')
  await expect(copyMark).toBeVisible()
  const mark = (await copyMark.boundingBox())!
  await page.mouse.move(mark.x + mark.width / 2, mark.y + mark.height / 2, { steps: 16 })
  await expect(copyMark).toBeVisible()
  await copyUid.hover()
  await expect(tag).toHaveText('UID ' + uid)
  await expect(tag).toBeVisible()
  await expect(list.locator('.sc-uid:visible')).toHaveCount(1)
  await expect(icon).toBeHidden()
  expect(await geometry()).toEqual(idle)
  const tagBox = (await tag.boundingBox())!
  expect(tagBox.x + tagBox.width).toBeLessThan((await row.locator('time').boundingBox())!.x)
  await tag.locator('svg').click()
  await expect(status).toHaveText('已复制 UID')
  await expect(tag).toBeVisible()
  expect(await tag.boundingBox()).toEqual(tagBox)
  await copyText.hover()
  await expect(tag).toBeHidden()
  await expect(row.getByText(room, { exact: true })).toBeVisible()
  await expect(icon).toBeVisible()
  expect(await geometry()).toEqual(idle)
  await icon.click()
  await expect(status).toHaveText('已复制留言')
  expect(writes).toEqual([uid, text])
  await row.locator('time').hover()
  await expect(icon).toBeHidden()
  // On macOS WebKit a mouse click leaves focus on the dialog. Option+Tab
  // traverses buttons even when ordinary Tab is limited to text fields.
  const macWebKit = browserName === 'webkit' && process.platform === 'darwin'
  if (macWebKit) await copyText.focus()
  await page.keyboard.press(macWebKit ? 'Alt+Shift+Tab' : 'Shift+Tab')
  await expect(copyUid).toBeFocused()
  await expect(tag).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(status).toHaveText('已复制 UID')
  await page.keyboard.press(macWebKit ? 'Alt+Tab' : 'Tab')
  await expect(copyText).toBeFocused()
  await expect(tag).toBeHidden()
  await expect(icon).toBeVisible()
  await page.keyboard.press('Space')
  await expect(status).toHaveText('已复制留言')
  expect(writes).toEqual([uid, text, uid, text])
  await page.setViewportSize({ width: 360, height: 740 })
  await copyUid.hover()
  const compactTag = (await tag.boundingBox())!
  expect(compactTag.x + compactTag.width).toBeLessThan((await row.locator('time').boundingBox())!.x)
  await row.locator('time').hover()
  for (const item of [dialog, list, row]) {
    expect(await item.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
  }
  await choose(dialog.getByRole('combobox', { name: '醒目留言范围' }), '1002')
  await expect(dialog.getByText('暂未收到醒目留言')).toBeVisible()
  await expect(list.getByRole('listitem')).toHaveCount(0)
})

test('keeps a crowded Super Chat Stack readable and scrolls to the oldest card in the lobby', async ({ page }, info) => {
  await page.setViewportSize({ width: 1100, height: 720 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const rooms = [
    { id: '1001', name: '测试歌回', title: '', live: true },
    { id: '1002', name: '测试杂谈', title: '', live: true },
  ]
  const now = Date.now()
  const messages = Array.from({ length: 18 }, (_, index) => ({
    id: `sc:overflow:${index}`, roomId: rooms[index % rooms.length].id,
    text: `第 ${index + 1} 条醒目留言。` + '祝直播顺利，也谢谢今天的精彩演出！'.repeat(4),
    amount: 100, sender: `观众 ${index + 1}`, occurredAt: now - (index + 1) * 1000,
    expiresAt: now + 180_000,
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n' + messages.map(message => `event: superchat\ndata: ${JSON.stringify(message)}\n\n`).join(''),
  }))

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('switch', { name: '显示醒目留言卡片和回溯条' }).click()
  const stack = page.getByTestId('superchat-stack')
  await stack.getByRole('button', { name: '展开 18' }).click()
  const cards = stack.getByTestId('superchat-card')
  await expect(cards).toHaveCount(18)
  if (process.env.DD_SC_OVERFLOW_SCREENSHOTS) await stack.screenshot({ path: info.outputPath('sc-expanded.png') })
  const clippedCards = await cards.evaluateAll(elements =>
    elements.filter(card => card.scrollHeight > card.clientHeight + 1).length,
  )
  expect(clippedCards, 'expanded cards with clipped content').toBe(0)

  const list = stack.getByRole('region', { name: '当前展示的醒目留言' })
  await list.press('End')
  await expect(stack.getByText(messages.at(-1)!.text, { exact: true })).toBeInViewport({ ratio: 0.95 })
  await expect(stack.getByRole('button', { name: '收起', exact: true })).toBeInViewport({ ratio: 1 })
  if (process.env.DD_SC_OVERFLOW_SCREENSHOTS) await stack.screenshot({ path: info.outputPath('sc-scrolled.png') })
})

async function installMockDanmakuBridge(
  page: Page,
  handler: (payload: { roomId: string; text: string; dmType?: number; emoticonUnique?: string }) =>
    | { ok: true; messageId?: string; cooldownMs?: number }
    | { ok: false; code?: string; error?: string; retryAfterMs?: number },
) {
  await page.exposeFunction('__mockDanmakuBridgeSend', handler)
  await page.addInitScript(() => {
    window.addEventListener('message', event => {
      const data = event.data
      if (event.source !== window || event.origin !== location.origin || data?.channel !== 'openvup-dd:danmaku' || data.type !== 'send') return
      window.postMessage({ channel: data.channel, requestId: data.requestId, type: 'ready' }, location.origin)
      const dispatch = (window as unknown as {
        __mockDanmakuBridgeSend: (payload: unknown) => Promise<Record<string, unknown> | null>
      }).__mockDanmakuBridgeSend
      void dispatch(data.payload).then(reply => {
        if (!reply) return
        window.postMessage({ channel: data.channel, requestId: data.requestId, type: 'result', ...reply }, location.origin)
      })
    })
  })
}

test('opens the danmaku composer and automatically switches room-exclusive emote packs when changing rooms', async ({ page }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQmcAAAAASUVORK5CYII=', 'base64')
  const rooms = [
    { id: '1001', name: '米听', title: '歌回', live: true },
    { id: '1002', name: '枝堇', title: '杂谈', live: true },
  ]
  const sent: Array<{ roomId: string; text: string; dmType?: number; emoticonUnique?: string }> = []
  let serverPosts = 0
  await page.route('https://i0.hdslb.com/bfs/live/*', route => route.fulfill({ contentType: 'image/png', body: png }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/emotes?*', route => {
    const roomId = new URL(route.request().url()).searchParams.get('room')
    if (roomId === '1001') {
      return route.fulfill({
        json: {
          roomId: '1001',
          maxLength: 20,
          packs: [{
            id: 'room-1001',
            name: '米听专属',
            scope: 'room',
            emotes: [
              { token: '[打call]', unique: 'room_1001_call', url: 'https://i0.hdslb.com/bfs/live/1001-call.png', dmType: 1, unlocked: true },
              { token: '[米听贴贴]', unique: 'room_1001_tietie', url: 'https://i0.hdslb.com/bfs/live/1001-tietie.png', dmType: 1, unlocked: true },
            ],
          }],
        },
      })
    }
    return route.fulfill({
      json: {
        roomId: '1002',
        maxLength: 20,
        packs: [{
          id: 'room-1002',
          name: '枝堇专属',
          scope: 'room',
          emotes: [
            { token: '[打call]', unique: 'room_1002_call', url: 'https://i0.hdslb.com/bfs/live/1002-call.png', dmType: 1, unlocked: true },
            { token: '[枝叶挥手]', unique: 'room_1002_wave', url: 'https://i0.hdslb.com/bfs/live/1002-wave.png', dmType: 1, unlocked: true },
          ],
        }],
      },
    })
  })
  await page.route('**/api/dd/live/danmaku', route => {
    serverPosts++
    return route.fulfill({ status: 501, json: { ok: false, code: 'unavailable' } })
  })
  await installMockDanmakuBridge(page, payload => {
    sent.push(payload)
    if (payload.text === '触发限流') {
      return { ok: false, code: 'rate-limited', error: '发送太快了，请稍后再试' }
    }
    return { ok: true, messageId: `m-${sent.length}` }
  })

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const boardBefore = await page.getByTestId('pane-board').boundingBox()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await expect(composer).toBeVisible()
  const boardAfter = await page.getByTestId('pane-board').boundingBox()
  expect(Math.abs((boardAfter?.height ?? 0) - (boardBefore?.height ?? 0))).toBeLessThan(1)

  // Open emote picker for room 1001 (default focused room)
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  const picker = page.getByTestId('emote-picker')
  await expect(picker).toContainText('米听专属')
  await picker.getByRole('button', { name: '发送房间表情 [打call]' }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ roomId: '1001', text: '[打call]', dmType: 1, emoticonUnique: 'room_1001_call' })

  // Switch active wall focus to room 1002 -> composer & emote picker auto-switch to 1002!
  await page.getByRole('article', { name: '枝堇', exact: true }).getByRole('button', { name: '选择 枝堇' }).click()
  await expect(composer.getByRole('combobox', { name: '目标直播间' })).toHaveAttribute('data-value', '1002')
  await expect(picker).toContainText('枝堇专属')
  await expect(picker).not.toContainText('米听专属')

  // Clicking [打call] now sends room 1002's exclusive emoticonUnique
  await picker.getByRole('button', { name: '发送房间表情 [打call]' }).click()
  await expect.poll(() => sent.length).toBe(2)
  expect(sent[1]).toMatchObject({ roomId: '1002', text: '[打call]', dmType: 1, emoticonUnique: 'room_1002_call' })

  // Normal text send + error status rendering
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill('好听8888')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => sent.length).toBe(3)
  expect(sent[2]).toMatchObject({ roomId: '1002', text: '好听8888', dmType: 0 })

  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill('触发限流')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('发送太快了')
  expect(serverPosts).toBe(0)
})

test('runs the 独轮车 timed danmaku carousel with live stop pill and limit auto-stop', async ({ page }) => {
  const rooms = [{ id: '1001', name: '米听', title: '歌回', live: true }]
  const sent: Array<{ roomId: string; text: string }> = []
  let serverPosts = 0
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ status: 404, json: { error: 'not implemented' } }))
  await page.route('**/api/dd/live/danmaku', route => {
    serverPosts++
    return route.fulfill({ status: 501, json: { ok: false, code: 'unavailable' } })
  })
  await installMockDanmakuBridge(page, payload => {
    sent.push(payload)
    return { ok: true, messageId: `w-${sent.length}` }
  })

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()

  const composer = page.getByTestId('danmaku-composer')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = page.getByTestId('wheel-panel')
  await expect(wheel).toBeVisible()

  await wheel.getByTestId('wheel-subtab-bank').click()
  await wheel.getByRole('textbox', { name: '独轮车弹幕词库' }).fill('第一句打call\n第二句打call')
  await wheel.getByTestId('wheel-subtab-run').click()
  await wheel.getByRole('spinbutton', { name: '独轮车基础间隔' }).fill('3')
  await choose(wheel.getByRole('combobox', { name: '独轮车随机抖动' }), '0')
  await wheel.getByRole('spinbutton', { name: '独轮车发送上限' }).fill('2')
  await wheel.getByRole('checkbox', { name: '防重复微调' }).uncheck()

  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ roomId: '1001', text: '第一句打call' })

  // Collapse composer while wheel is running -> live emergency-stop pill stays visible
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  const pill = page.getByTestId('wheel-running-pill')
  await expect(pill).toBeVisible()
  await expect(pill).toContainText('独轮车')

  // After ~3s, 2nd message fires and wheel auto-stops at maxCount=2
  await expect.poll(() => sent.length, { timeout: 6000 }).toBe(2)
  expect(sent[1]).toMatchObject({ roomId: '1001', text: '第二句打call' })
  await expect(pill).toHaveCount(0)
  expect(serverPosts).toBe(0)
})

test('rotates room name, title and audience faster while hovering the room footer', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.clock.install()
  await page.addInitScript(() => {
    const instances: Array<{
      url: string
      readyState: number
      onopen: ((e: Event) => void) | null
      onerror: ((e: Event) => void) | null
      listeners: Map<string, Set<(e: Event) => void>>
      emit: (type: string, data?: unknown) => void
      close: () => void
    }> = []
    class MockEventSource {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 2
      url: string
      readyState = 1
      onopen: ((e: Event) => void) | null = null
      onerror: ((e: Event) => void) | null = null
      listeners = new Map<string, Set<(e: Event) => void>>()
      constructor(url: string) {
        this.url = url
        instances.push(this)
        queueMicrotask(() => {
          if (this.readyState === 1) this.onopen?.(new Event('open'))
        })
      }
      addEventListener(type: string, fn: (e: Event) => void) {
        let set = this.listeners.get(type)
        if (!set) { set = new Set(); this.listeners.set(type, set) }
        set.add(fn)
      }
      removeEventListener(type: string, fn: (e: Event) => void) {
        this.listeners.get(type)?.delete(fn)
      }
      emit(type: string, data?: unknown) {
        const event = new MessageEvent(type, { data: typeof data === 'string' ? data : JSON.stringify(data) })
        for (const fn of this.listeners.get(type) ?? []) fn(event)
      }
      close() {
        this.readyState = 2
      }
    }
    ;(window as unknown as Record<string, unknown>).__mockEventSources = instances
    ;(window as unknown as Record<string, unknown>).EventSource = MockEventSource
  })

  const rooms = [
    { id: '1001', name: '米听', title: '歌回', live: true },
    { id: '1002', name: '枝堇', title: '', live: true },
    { id: '1003', name: '休播主播', title: '休息中', live: false },
  ]
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await page.goto('/')
  // Explicit manual selection still supports offline rooms, unlike startup restore.
  await page.getByText('指定频道与开播提醒', { exact: true }).click()
  await page.getByRole('textbox', { name: '直播间房号或链接' }).fill(rooms.map(room => room.id).join(','))
  await page.getByRole('button', { name: '接入指定频道', exact: true }).click()

  const tile1 = page.getByRole('article', { name: '米听', exact: true })
  const tile2 = page.getByRole('article', { name: '枝堇', exact: true })
  const tile3 = page.getByRole('article', { name: '休播主播', exact: true })
  await expect(tile1).toBeVisible()
  await expect(tile2).toBeVisible()
  await expect(tile3).toBeVisible()

  // Audience faces stay absent until Bilibili supplies counts.
  await expect(tile1.getByTestId('tile-title-swap')).toHaveAttribute('data-showing', 'name')
  await expect(tile1.getByTestId('tile-audience')).toHaveCount(0)
  await expect(tile2.getByTestId('tile-audience')).toHaveCount(0)
  await expect(tile3.getByTestId('tile-audience')).toHaveCount(0)

  await expect.poll(() => page.evaluate(() => {
    const sources = (window as unknown as { __mockEventSources: Array<{ url: string; readyState: number }> }).__mockEventSources
    return sources.some(source => source.readyState === 1 && source.url.includes('/live/feed?'))
  })).toBe(true)

  const emitSse = (type: string, data: unknown) => page.evaluate(([eventType, payload]) => {
    const sources = (window as unknown as {
      __mockEventSources: Array<{ url: string; readyState: number; emit: (event: string, data: unknown) => void }>
    }).__mockEventSources
    const active = [...sources].reverse().find(source => source.readyState === 1 && source.url.includes('/live/feed?'))
    if (!active) throw new Error('Expected an active viewer feed')
    active.emit(eventType, payload)
  }, [type, data] as const)

  await emitSse('room', { roomId: '1001', phase: 'joined' })
  await emitSse('room', { roomId: '1002', phase: 'joined' })
  await emitSse('audience', { roomId: '1001', count: 1234 })
  await emitSse('audience', { roomId: '1002', count: 0 })
  await emitSse('audience', { roomId: '1003', count: 88 })
  await emitSse('audience', { roomId: '9999', count: 555 })
  await emitSse('audience', { roomId: '1001', count: -5 })

  // Counts are room scoped, retain zero, and exclude offline rooms.
  await expect(tile1.getByTestId('tile-title-swap')).toHaveAttribute('data-showing', 'name')
  await expect(tile1.getByTestId('tile-audience')).toHaveText('同接 1,234')
  await expect(tile2.getByTestId('tile-title-swap')).toHaveAttribute('data-showing', 'name')
  await expect(tile2.getByTestId('tile-audience')).toHaveText('同接 0')
  await expect(tile3.getByTestId('tile-audience')).toHaveCount(0)

  const titleBtn1 = tile1.getByRole('button', { name: '选择 米听', exact: true })
  const swap1 = tile1.getByTestId('tile-title-swap')
  await expect(tile1.getByTestId('tile-live-title')).toHaveText('歌回')
  await expect(tile2.getByTestId('tile-live-title')).toHaveCount(0)
  await expect(titleBtn1).toHaveAccessibleDescription('歌回 同接 1,234')

  // Verify DD ~180ms composited CSS transition
  const motionStyle = await tile1.getByTestId('tile-audience').evaluate(el => {
    const s = getComputedStyle(el)
    return { duration: s.transitionDuration, property: s.transitionProperty }
  })
  expect(motionStyle.duration).toContain('0.18s')
  expect(motionStyle.property).toContain('opacity')
  expect(motionStyle.property).toContain('transform')

  const footer = tile1.locator('.tile-toolbar')
  const attachFooter = async (name: string) => testInfo.attach(name, {
    body: await footer.screenshot({ animations: 'disabled' }), contentType: 'image/png',
  })
  const box = await swap1.boundingBox()
  if (!box) throw new Error('Rotating room info region missing pointer target')
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500))
  const hoverFooter = () => page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const leaveFooter = () => page.mouse.move(1, 1)
  await hoverFooter()
  await leaveFooter()

  await expect(swap1).toHaveAttribute('data-showing', 'name')
  await attachFooter('room-title-name')
  await page.clock.runFor(2999)
  await expect(swap1).toHaveAttribute('data-showing', 'name')
  await page.clock.runFor(1)
  await expect(swap1).toHaveAttribute('data-showing', 'title')
  await attachFooter('room-title-live')

  await page.clock.runFor(2999)
  await expect(swap1).toHaveAttribute('data-showing', 'title')
  await page.clock.runFor(1)
  await expect(swap1).toHaveAttribute('data-showing', 'audience')
  await attachFooter('room-title-audience')

  await hoverFooter()
  await page.clock.runFor(999)
  await expect(swap1).toHaveAttribute('data-showing', 'audience')
  await page.clock.runFor(1)
  await expect(swap1).toHaveAttribute('data-showing', 'name')
  await page.clock.runFor(1000)
  await expect(swap1).toHaveAttribute('data-showing', 'title')

  await leaveFooter()
  await page.clock.runFor(1500)
  await emitSse('audience', { roomId: '1001', count: 10000, cappedDisplay: '1万+' })
  await expect(tile1.getByTestId('tile-audience')).toHaveText('同接 1万+')
  await page.clock.runFor(1499)
  await expect(swap1).toHaveAttribute('data-showing', 'title')
  await page.clock.runFor(1)
  await expect(swap1).toHaveAttribute('data-showing', 'audience')

  // Null clears room 1001; non-joined room phase clears room 1002
  await emitSse('audience', { roomId: '1001', count: null })
  await emitSse('room', { roomId: '1002', phase: 'retrying' })
  await expect(tile1.getByTestId('tile-audience')).toHaveCount(0)
  await expect(tile2.getByTestId('tile-audience')).toHaveCount(0)

  // Reduced motion disables animation while still switching
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await emitSse('audience', { roomId: '1001', count: 42 })
  await expect(tile1.getByTestId('tile-audience')).toHaveText('同接 42')
  const reducedStyle = await tile1.getByTestId('tile-audience').evaluate(el => {
    const s = getComputedStyle(el)
    return { duration: s.transitionDuration, transform: s.transform }
  })
  expect(reducedStyle.duration).toBe('0s')
  expect(reducedStyle.transform).toBe('none')
  await page.clock.runFor(6000)
  await expect(swap1).toHaveAttribute('data-showing', 'audience')
})

test('highlights specified Bili UIDs across scroll and list without merging across senders or altering body color', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const longUid = '90071992547409931234'
  const rooms = [{ id: '1001', name: '测试房间甲', title: '' }]
  const baseTime = 1760000000000
  const messages = [
    { id: '1', roomId: '1001', text: '同文弹幕', sender: '观众甲', senderUid: '101', guardLevel: 1, textColor: 0xff6600, occurredAt: baseTime },
    { id: '2', roomId: '1001', text: '同文弹幕', sender: '串门主播', senderUid: longUid, guardLevel: 1, textColor: 0xff6600, occurredAt: baseTime + 200 },
    { id: '3', roomId: '1001', text: '同文弹幕', sender: '观众乙', senderUid: '102', guardLevel: 1, textColor: 0xff6600, occurredAt: baseTime + 400 },
  ]
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const events = messages.map(message => `event: danmaku\ndata: ${JSON.stringify(message)}\n\n`).join('')
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + events })
  })

  await page.goto('/?view=danmaku&mode=flow')
  await page.getByText('弹幕设置', { exact: true }).click()
  await page.getByRole('checkbox', { name: '弹幕字体颜色' }).check()
  const uidInput = page.getByRole('textbox', { name: '指定高亮 UID' })
  await uidInput.fill(` ${longUid}, ${longUid}\nbad `)
  await page.getByRole('button', { name: '添加高亮 UID' }).click()
  await expect(uidInput).toHaveValue('')
  const bank = page.getByRole('list', { name: '全局高亮名单' })
  await expect(bank.getByRole('listitem')).toHaveCount(1)
  await expect(bank).toContainText(longUid)
  await expect(page.getByText('已忽略无效 UID：bad')).toBeVisible()

  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  const flow = page.getByRole('region', { name: '滚动弹幕' })
  const highlightedFlight = flow.locator(`.danmaku-flight[data-sender-uid="${longUid}"]`)
  await expect(highlightedFlight).toHaveAttribute('data-uid-highlight', 'true')
  await expect(highlightedFlight.locator('.danmaku-flight-text')).toHaveAttribute('data-body-color', 'true')
  await expect(flow.locator('.danmaku-flight:not([data-uid-highlight="true"])')).toHaveCount(1)

  await page.getByRole('radio', { name: '列表', exact: true }).click()
  const timeline = page.getByRole('list', { name: '实时弹幕' })
  const rows = timeline.getByRole('listitem')
  await expect(rows).toHaveCount(2)
  const highlightedRow = rows.filter({ has: page.locator('.danmaku-uid-cue') })
  await expect(highlightedRow).toHaveCount(1)
  await expect(highlightedRow).toHaveAttribute('data-uid-highlight', 'true')
  await expect(highlightedRow.locator('[data-body-color="true"]')).toHaveCount(1)
  const unmarkedRow = rows.filter({ hasNot: page.locator('.danmaku-uid-cue') })
  await expect(unmarkedRow).toContainText('×2')

  await page.getByRole('button', { name: '弹幕设置', exact: true }).click()
  await expect(bank).toContainText('串门主播')
  await page.getByRole('button', { name: '批量编辑' }).click()
  await expect(uidInput).toHaveValue(longUid)
  await page.getByRole('button', { name: '清空' }).click()
  await expect(uidInput).toHaveValue('')
  await page.getByRole('button', { name: '应用 UID 高亮' }).click()
  await expect(timeline.locator('[data-uid-highlight="true"]')).toHaveCount(0)
})
