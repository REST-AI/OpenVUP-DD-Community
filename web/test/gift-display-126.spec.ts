import { expect, test } from '@playwright/test'
import type { DDEvent } from '../src/dd-events.ts'
import { choose } from './choice.ts'

function packet(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const fixtureRooms = [
  { id: '9001', name: '主台主播', title: '晚间杂谈', live: true },
  { id: '9002', name: '副台主播', title: '歌回专场', live: true },
]

test('Issue #126: Scheme B frosted gift dock, >=¥100 default, mini-tile badge, hidden unread pill, studio combo folding, and event-machine free-gift filter', async ({ page }) => {
  const buildLiveGiftEvents = (now: number): DDEvent[] => [
    // Room 9001: Tier S flagship (>= ¥100 -> shown by default)
    {
      seq: 1, id: 'ev:1', roomId: '9001', roomSessionId: '9001:s1', occurredAt: now - 500,
      kind: 'gift', tier: 'S', amountRmb: 1245, isPaid: true,
      giftId: '30001', giftName: '小电视飞船', quantity: 1,
      text: '送出 小电视飞船 ×1', sender: '重磅老板', senderUid: '10001',
    },
    // Room 9001: 2x combo within 8s by same user totaling ¥10 (below ¥100 default, promoted under >= ¥10)
    {
      seq: 2, id: 'ev:2', roomId: '9001', roomSessionId: '9001:s1', occurredAt: now - 400,
      kind: 'gift', tier: 'B', amountRmb: 5, isPaid: true,
      giftId: '31001', giftName: '粉丝团灯牌', quantity: 50,
      text: '送出 粉丝团灯牌 ×50', sender: '连击观众', senderUid: '10002',
    },
    {
      seq: 3, id: 'ev:3', roomId: '9001', roomSessionId: '9001:s1', occurredAt: now - 200,
      kind: 'gift', tier: 'B', amountRmb: 5, isPaid: true,
      giftId: '31001', giftName: '粉丝团灯牌', quantity: 50,
      text: '送出 粉丝团灯牌 ×50', sender: '连击观众', senderUid: '10002',
    },
    // Room 9001: Free silver gift (always filtered under default & folded in Event Machine Gift tab)
    {
      seq: 4, id: 'ev:4', roomId: '9001', roomSessionId: '9001:s1', occurredAt: now - 150,
      kind: 'gift', tier: 'C', amountRmb: 0, isPaid: false,
      giftId: '30607', giftName: '小心心', quantity: 1,
      text: '送出 小心心 ×1', sender: '水友丙', senderUid: '10003',
    },
    // Room 9002: Tier A gift (>= ¥100 -> shows on non-focus mini tile)
    {
      seq: 5, id: 'ev:5', roomId: '9002', roomSessionId: '9002:s1', occurredAt: now - 100,
      kind: 'gift', tier: 'A', amountRmb: 233, isPaid: true,
      giftId: '32001', giftName: '璀璨钻石', quantity: 1,
      text: '送出 璀璨钻石 ×1', sender: '副台老板', senderUid: '10004',
    },
  ]

  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const now = Date.now()
    const feedSse = packet('room', { roomId: '9001', phase: 'joined' })
      + packet('room', { roomId: '9002', phase: 'joined' })
      + packet('danmaku-batch', [
        { id: 'dm-1', roomId: '9001', text: '纯净弹幕测试', sender: '观众甲', occurredAt: now - 300 },
      ])
    return route.fulfill({ contentType: 'text/event-stream', body: feedSse })
  })
  await page.route('**/api/dd/live/engine/stream?*', route => {
    const events = buildLiveGiftEvents(Date.now())
    const engineSse = packet('snapshot', {
      engineId: 'test-engine-126',
      latestSeq: 0,
      recentHighValue: [],
      recentByRoom: {},
      energy: {},
      markers: [],
      states: {
        '9001': { roomId: '9001', phase: 'joined' },
        '9002': { roomId: '9002', phase: 'joined' },
      },
    }) + packet('events', events)
    return route.fulfill({ contentType: 'text/event-stream', body: engineSse })
  })
  await page.route('**/api/dd/live/engine/search?*', route => {
    const events = buildLiveGiftEvents(Date.now())
    return route.fulfill({
      json: {
        items: events.slice().reverse(),
        totalMatched: events.length,
      },
    })
  })
  await page.route('**/api/dd/live/engine/room-stats?*', route => route.fulfill({
    json: {
      roomId: '9001', observedSinceAt: Date.now() - 60_000, title: '晚间杂谈', titleChangeCount: 0,
      totalEvents: 4, totalDanmaku: 1, activeSpeakers: 1, paidCount: 3, paidTotalRmb: 1255,
      scRmb: 0, scCount: 0, guardRmb: 0, guardCount: 0, giftRmb: 1255, giftCount: 3,
      topPaid: [], topChatters: [],
    },
  }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))

  // 1. Watchboard: Focus room 9001 -> Scheme B dock shows >= ¥100 (小电视飞船) and hides < ¥100 & free gifts
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()

  const tile1 = page.getByRole('article', { name: '主台主播', exact: true })
  const tile2 = page.getByRole('article', { name: '副台主播', exact: true })
  await expect(tile1).toBeVisible()
  await expect(tile2).toBeVisible()

  // Focus tile1 so tile1 is primary focus (Scheme B dock) and tile2 is non-focus mini tile (pulse badge)
  await tile1.getByRole('button', { name: '选择 主台主播' }).dblclick()

  const dock = tile1.getByTestId('live-gift-dock')
  await expect(dock).toBeVisible()
  await expect(dock.getByTestId('live-gift-card')).toHaveCount(1)
  await expect(dock).toContainText('小电视飞船')
  await expect(dock).not.toContainText('粉丝团灯牌')
  await expect(dock).not.toContainText('小心心')

  // Scrolling danmaku stays 100% pure (zero gift flights)
  await expect(tile1.locator('.danmaku-flight[data-kind="gift"]')).toHaveCount(0)

  // Non-focus mini tile 2 surfaces >= ¥100 Tier A gift badge
  const tile2Badge = tile2.getByTestId('room-pulse-badge')
  await expect(tile2Badge).toBeVisible()
  await expect(tile2Badge).toHaveAttribute('data-kind', 'gift')
  await expect(tile2Badge).toContainText('¥233')

  // Lower threshold to "常规 ≥¥10" -> 2×50 combo promotes to ×100 · ¥10 in place (max 2 slots on primary focus)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const giftThresholdField = page.getByRole('combobox', { name: '画面礼物显示门槛' })
  await choose(giftThresholdField, 'standard')
  await expect(dock.getByTestId('live-gift-card')).toHaveCount(2)
  const comboCard = dock.getByTestId('live-gift-card').filter({ hasText: '粉丝团灯牌' })
  await expect(comboCard.getByTestId('live-gift-qty')).toHaveText('×100')
  await expect(comboCard).toContainText('¥10')

  // Enter Studio on room 9001 -> verify 8s combo folding merges the 2 粉丝团灯牌 events into 1 row (×100)
  await tile1.getByTestId('tile-enter-studio-btn').click()
  const inspector = page.getByTestId('studio-inspector')
  await expect(inspector).toBeVisible()
  const foldedRow = inspector.getByTestId('studio-event-row').filter({ hasText: '粉丝团灯牌' })
  await expect(foldedRow).toHaveCount(1)
  await expect(foldedRow).toHaveAttribute('data-gift-combo', '2')
  await expect(foldedRow).toContainText('×100')
  await expect(foldedRow).not.toContainText('小心心')

  // Exit Studio & test Hide -> dock & mini badge disappear cleanly
  await page.keyboard.press('Escape')
  await expect(dock).toBeVisible()
  await choose(giftThresholdField, 'off')
  await expect(dock).toHaveCount(0)
  await expect(tile2Badge).toHaveCount(0)

  // 2. Event Machine: switching to 礼物 tab STILL respects "折叠免费小礼"
  await page.goto('/?view=danmaku&mode=events&rooms=9001,9002&follow=0')
  const machine = page.getByTestId('dd-event-machine')
  await expect(machine).toBeVisible()
  await machine.getByRole('tab', { name: '礼物', exact: true }).click()
  const timeline = machine.getByTestId('dd-machine-timeline')
  await expect(timeline).toContainText('小电视飞船')
  await expect(timeline).not.toContainText('小心心')
  // Unchecking 折叠免费小礼 reveals free 小心心
  await machine.getByRole('checkbox', { name: '折叠免费小礼' }).uncheck()
  await expect(timeline).toContainText('小心心')
})

test('Issue #126: hidden gift overlay records unread gifts in topbar pill with peek popover and one-click restore', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ highlightUids: ['88888', '77777'] }))
    const win = window as Window & { pushHiddenGift?: (ev: unknown) => void }
    class MockSource extends EventTarget {
      onopen?: (event: Event) => void
      close() {}
      constructor(url: string) {
        super()
        const emit = (type: string, body: unknown) => {
          this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(body) }))
        }
        if (String(url).includes('/engine/stream')) {
          win.pushHiddenGift = ev => emit('events', [ev])
          queueMicrotask(() => {
            this.onopen?.(new Event('open'))
            emit('snapshot', {
              engineId: 'hidden-pill-engine',
              latestSeq: 1,
              recentHighValue: [],
              recentByRoom: {},
              energy: {},
              markers: [],
              states: { '9001': { roomId: '9001', phase: 'joined' } },
            })
          })
        } else {
          queueMicrotask(() => {
            this.onopen?.(new Event('open'))
            emit('room', { roomId: '9001', phase: 'joined' })
          })
        }
      }
    }
    Object.defineProperty(window, 'EventSource', { value: MockSource })
  })

  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: [fixtureRooms[0]] } }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms: [fixtureRooms[0]] } }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await choose(page.getByRole('combobox', { name: '画面礼物显示门槛' }), 'off')

  // Push a high-value gift while overlay is hidden
  const now = Date.now()
  await page.evaluate(ts => {
    const win = window as Window & { pushHiddenGift?: (ev: unknown) => void }
    win.pushHiddenGift?.({
      seq: 2,
      id: 'ev:hidden-ship',
      roomId: '9001',
      roomSessionId: '9001:s1',
      occurredAt: ts,
      kind: 'gift',
      tier: 'S',
      amountRmb: 1245,
      isPaid: true,
      giftId: '30001',
      giftName: '小电视飞船',
      quantity: 1,
      text: '送出 小电视飞船 ×1',
      tid: 'hidden-order',
      sender: '匿名',
    })
  }, now)

  // Video has zero gift cards; topbar surfaces unread pill
  await expect(page.getByTestId('live-gift-dock')).toHaveCount(0)
  const pill = page.getByTestId('topbar-hidden-gifts-btn')
  await expect(pill).toBeVisible()
  await expect(pill).toContainText('礼 · 1')

  // Open peek popover and click restore
  await pill.click()
  const popover = page.getByTestId('topbar-hidden-gifts-popover')
  await expect(popover).toBeVisible()
  await expect(popover).toContainText('小电视飞船 ×1')
  await expect(popover).toContainText('匿名')

  // A later projection adds prize information but must not reveal the sender,
  // even if its upstream timestamp is earlier than the anonymous broadcast.
  await page.evaluate(ts => {
    const win = window as Window & { pushHiddenGift?: (ev: DDEvent) => void }
    win.pushHiddenGift?.({
      seq: 2, revision: 3, id: 'ev:hidden-ship', tid: 'hidden-order', roomId: '9001', roomSessionId: '9001:s1',
      occurredAt: ts - 1000, kind: 'gift', tier: 'S', amountRmb: 1245, isPaid: true,
      fromBox: true, giftFaceValueRmb: 2233, giftId: '30001', giftName: '小电视飞船', quantity: 1,
      text: '送出 小电视飞船 ×1', sender: '修订中的昵称', senderUid: '88888', isHost: true, isWatchedUid: true,
    })
    win.pushHiddenGift?.({
      seq: 4, id: 'ev:public-message', roomId: '9001', roomSessionId: '9001:s1', occurredAt: ts,
      kind: 'danmaku', tier: 'C', amountRmb: 0, isPaid: false, text: '正常弹幕', sender: '公开用户', senderUid: '77777',
    })
  }, now)
  await expect(popover).toContainText('面值 ¥2,233')
  await expect(popover).toContainText('匿名')
  await expect(popover).not.toContainText('修订中的昵称')
  await expect(pill).toContainText('礼 · 1')
  const cachedNames = await page.evaluate(() => Object.keys(localStorage)
    .filter(key => key.startsWith('openvup-dd:uid-profile:'))
    .map(key => JSON.parse(localStorage.getItem(key)!).name))
  expect(cachedNames).toContain('公开用户')
  expect(cachedNames).not.toContain('修订中的昵称')
  await popover.getByTestId('topbar-restore-gifts-btn').click()

  // Pill clears and Scheme B dock immediately restores with the live gift
  await expect(pill).toHaveCount(0)
  await expect(page.getByTestId('live-gift-dock')).toContainText('小电视飞船')
  await expect(page.getByTestId('live-gift-card')).toHaveCount(1)
  await expect(page.getByTestId('live-gift-card').locator('.live-gift-sender')).toHaveText('匿名')
  await expect(page.getByTestId('live-gift-card')).toContainText('面值 ¥2,233')
  await expect(page.getByTestId('live-gift-card').locator('.live-gift-star')).toHaveCount(0)
})
