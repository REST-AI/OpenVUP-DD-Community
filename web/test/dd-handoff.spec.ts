import { expect, test, type Page } from '@playwright/test'

// Fictional Bilibili provider. Native launch and peer receipts are simulated separately.
async function enter(page: Page) {
  const room = { id: '9002', name: '盲盒测试台', title: '礼物现场', live: true }
  const gift = {
    seq: 1, id: 'gift:blind-box', roomId: room.id, roomSessionId: '9002:s1', occurredAt: Date.now(),
    kind: 'gift', tier: 'S', isPaid: true, giftName: '浪漫城堡', quantity: 1, text: '送出 浪漫城堡 ×1（来自心动盲盒）',
    sender: '测试观众', senderUid: '31001', blindBoxName: '心动盲盒', giftFaceValueRmb: 2233, amountRmb: 15,
  }
  await page.route('**/api/dd/live/directory*', route => route.fulfill({ json: { rooms: [room] } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: { rooms: [{ ...room, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' }] },
  }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/{feed,entries}?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/engine/stream?*', route => {
    const snapshot = {
      latestSeq: gift.seq, recentByRoom: { [room.id]: [gift] }, recentHighValue: [gift],
      energy: {}, markers: [], states: { [room.id]: { roomId: room.id, phase: 'joined' } },
    }
    return route.fulfill({ contentType: 'text/event-stream', body: `retry: 60000\n\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n` })
  })
  // Use the same observed event to calculate the studio totals when server statistics are unavailable.
  await page.route('**/api/dd/live/engine/room-stats?*', route => route.fulfill({ status: 503, json: {} }))

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  return { room, gift }
}

test('DD hands off a room and a Studio event with no body, identity or playback navigation', async ({ page }) => {
  const { room, gift } = await enter(page)
  const starts: object[] = []
  const ticket = 'a'.repeat(32)
  let receipt = 'nearby'
  let invalid = true
  await page.route('**/api/dd/live/handoff/create', route => {
    expect(route.request().method()).toBe('POST')
    starts.push(route.request().postDataJSON())
    return route.fulfill({ json: { ticket: invalid ? ticket + '#extra' : ticket } })
  })
  await page.route('**/api/dd/live/handoff/status', route => {
    expect(route.request().postDataJSON()).toEqual({ ticket })
    return route.fulfill({ json: { status: receipt } })
  })
  const launch: string[] = []
  await page.exposeFunction('testOpenDanmaku', (value: string) => launch.push(value))
  await page.evaluate(() => {
    Object.defineProperty(window, 'openvupDDDesktopAccount', {
      value: { openDanmaku: Reflect.get(window, 'testOpenDanmaku') },
    })
  })
  const open = page.getByRole('button', { name: '在弹幕机查看 ' + room.name })
  const notice = page.getByTestId('dd-handoff-notice')
  await page.getByRole('button', { name: '工坊检视 ' + room.name }).hover()
  await open.click()
  await expect(notice).toContainText('无法创建定位')
  expect(launch).toEqual([])
  invalid = false
  await open.click()
  await expect(notice).toContainText('附近记录')
  expect(starts[1]).toEqual({ roomId: room.id, at: expect.any(Number) })
  expect(launch).toEqual([ticket])
  await page.getByRole('button', { name: '工坊检视 ' + room.name }).click()
  await page.getByTestId('studio-tab-focus').click()
  const row = page.getByTestId('studio-event-row').filter({ hasText: gift.text.slice(0, 7) })
  await row.hover()
  receipt = 'claimed'
  await row.getByTestId('dd-handoff').click()
  await expect(notice).toContainText('正在查找')
  expect(starts[2]).toEqual({ roomId: room.id, at: gift.occurredAt, seq: gift.seq, roomSessionId: gift.roomSessionId })
  receipt = 'exact'
  await expect(notice).toContainText('已定位到原事件')
  expect(launch).toEqual([ticket, ticket])
  await expect(row).toBeVisible()
  receipt = 'empty'
  await row.getByTestId('dd-handoff').click()
  await expect(notice).toContainText('没有找到')
})

test('DD refuses an unsupported web port instead of launching the wrong local receiver', async ({ page }) => {
  const { room } = await enter(page)
  await page.getByRole('button', { name: '工坊检视 ' + room.name }).hover()
  await page.getByRole('button', { name: '在弹幕机查看 ' + room.name }).click()
  await expect(page.getByTestId('dd-handoff-notice')).toContainText('127.0.0.1:5341')
})
