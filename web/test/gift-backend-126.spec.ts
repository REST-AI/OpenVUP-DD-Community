import { createServer, get, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { expect, test as base, type Page } from '@playwright/test'
import { deliverCommand } from '../server/bilibili.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { createRoomSubscriptions } from '../server/room-subscriptions.ts'
import { choose } from './choice.ts'

const room = { id: '9101', name: '收礼主台', title: '礼物回放', live: true }
const other = { id: '9102', name: '收礼副台', title: '第二直播间', live: true }
const nineRooms = [room, other, ...Array.from({ length: 7 }, (_, index) => ({
  id: String(9103 + index), name: '回放房间' + (index + 3), title: '多路礼物回放', live: true,
}))]
type Sink = Parameters<typeof deliverCommand>[2]

// Only substitute the upstream connection and the room directory. The parser,
// transaction index, HTTP handlers, SSE, Store and browser all run normally.
const test = base.extend<{ replay: {
  open: (where: 'wall' | 'events' | 'main' | 'nine') => Promise<void>
  reconnectFeed: () => Promise<void>
  send: (cmd: unknown, id?: string) => void
  gift: (tid: string, extra?: Record<string, unknown>, id?: string) => void
  chat: (text: string) => void
  read: (path: string) => Promise<any>
} }>({
  replay: async ({ page, baseURL }, use) => {
    const sinks = new Map<string, Sink>()
    let rooms = [room, other]
    const readers = new Set<string>()
    const feedStreams = new Set<ServerResponse>()
    const lifetime = new AbortController()
    const subscribe = createRoomSubscriptions((id, sink) => {
      sinks.set(id, sink)
      sink.state({ roomId: id, phase: 'joined' })
    })
    const middleware = createLiveMiddleware(undefined, {
      requireLogin: false,
      readApi: async () => ({}),
      lifetime: lifetime.signal,
      subscribe(id, sink, signal) {
        subscribe(id, sink, signal)
        if (sink.gift) readers.add('feed-' + id)
        if (sink.event) readers.add('engine-' + id)
      },
    })
    const server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://127.0.0.1').pathname
      if (path === '/api/dd/live/feed') {
        feedStreams.add(res)
        res.once('close', () => feedStreams.delete(res))
      }
      if (path === '/api/dd/live/channels' || path === '/api/dd/live/directory') {
        const channels = rooms === nineRooms && path.endsWith('/channels')
          ? rooms.map((channel, i) => ({
              ...channel, playback: 'http://127.0.0.1:8765/' + ['studio', 'stage', 'arcade'][i % 3] + '/360p/index.m3u8',
            }))
          : rooms
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ rooms: channels }))
        return
      }
      middleware(req, res, () => {
        // On a release candidate run, serve the exact built bundle. During
        // normal spec development forward UI assets to the shared Vite server.
        if (process.env.DD_GIFT_TEST_DIST !== '1') {
          const upstream = get(baseURL + req.url!, response => {
            res.writeHead(response.statusCode!, response.headers)
            response.pipe(res)
          })
          upstream.on('error', () => res.writeHead(502).end())
          return
        }
        const file = path === '/' ? '/index.html' : path
        if (!/^\/(?:index\.html|assets\/[\w.-]+)$/.test(file)) {
          res.writeHead(404).end()
          return
        }
        const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css'
          : file.endsWith('.html') ? 'text/html' : 'application/octet-stream'
        void readFile(new URL('../dist' + file, import.meta.url)).then(
          data => res.writeHead(200, { 'Content-Type': type }).end(data),
          () => res.writeHead(404).end(),
        )
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback test server')
    const origin = 'http://127.0.0.1:' + address.port
    const send = (cmd: unknown, id = room.id) => {
      const sink = sinks.get(id)
      if (!sink) throw new Error('Room is not subscribed: ' + id)
      deliverCommand(cmd, id, sink)
    }
    await page.route('https://**/*', route => route.abort())
    try {
      await use({
        async open(where) {
          const main = where === 'main' || where === 'nine'
          if (where === 'nine') rooms = nineRooms
          const mode = where === 'events' ? 'events' : 'list'
          await page.goto(origin + (main ? '/' : '/?view=danmaku&mode=' + mode + '&rooms=9101,9102&follow=0'))
          if (main) await page.getByRole('button', { name: '接入 16 路直播' }).click()
          const stream = where === 'wall' ? 'feed' : 'engine'
          await expect.poll(() => rooms.every(r => readers.has(stream + '-' + r.id))).toBe(true)
        },
        async reconnectFeed() {
          expect(feedStreams.size).toBeGreaterThan(0)
          readers.clear()
          for (const stream of feedStreams) stream.end()
          // Exercise browser EventSource retry and a fresh server index.
          await expect.poll(() => readers.has('feed-9101'), { timeout: 12000 }).toBe(true)
        },
        send,
        gift(tid, extra, id) {
          send({ cmd: 'SEND_GIFT', data: {
            uid: 10001, uname: '回放听众', num: 1, giftId: 7101, giftName: '能量环', coin_type: 'gold',
            total_coin: 60000, batch_combo_id: 'combo', tid, ...extra,
          } }, id)
        },
        chat(text) {
          send({ cmd: 'DANMU_MSG', info: [[0, 1, 25, 16777215, Date.now()], text, [20001, '回放观众']] })
        },
        async read(path) {
          const response = await page.request.get(origin + '/api/dd/live/engine/' + path)
          expect(response.status()).toBe(200)
          return response.json()
        },
      })
    } finally {
      lifetime.abort()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  },
})

// A sanitized multi-item V2 packet. One corrupt sibling, a two-piece prize
// (¥25 transaction, ¥4466 face value), and a separate ¥15 flower.
const v2 = { cmd: 'SEND_GIFT_V2', data: {
  pb: 'ShcIBxD7+wEaDOW/g+WKqOebsuebkjCYdVIuCIT7ARIM5rWq5ryr5Z+O5aChGAIoqKWIATiowwFCBGdvbGRKBHR4LWFw/6ziBFIUEgbml6DmlYgYACioRkoFd3JvbmdSAYBSGAgHEgPoirEYASjQD0IEZ29sZEoEdHgtYg==',
} }
const lean = { cmd: 'SEND_GIFT', data: { giftName: '浪漫城堡', num: 2, coin_type: 'gold', total_coin: 25000, tid: 'tx-a' } }

test('Issue #126 backend | classic wall reconciles JSON and V2, exposes only facts, keeps one row and supports keyboard and copy', async ({ page, replay }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await replay.open('wall')
  const rows = page.getByTestId('danmaku-gift-row')
  const castle = rows.filter({ hasText: '浪漫城堡' })
  replay.send(lean)
  await expect(castle).toHaveAttribute('data-tier', 'B')
  const trigger = castle.locator('.danmaku-gift-row-trigger')
  await trigger.focus()
  await trigger.press('Enter')
  const detail = castle.getByTestId('danmaku-gift-detail')
  await expect(detail).toContainText('计入营收 ¥25')
  replay.send(v2)
  replay.send(v2)
  replay.send({ cmd: 'COMBO_SEND', data: { tid: 'tx-a', total_coin: 200000 } })
  await expect(rows).toHaveCount(2)
  await expect(castle).toHaveAttribute('data-tier', 'S')
  await expect(detail).toContainText('面值 ¥4,466')
  await expect(detail).toContainText('计入营收 ¥25')
  await expect(detail).toContainText('未命中货架目录')
  await expect(detail).toContainText('不代表消费支付回执')
  await expect(detail).toContainText('UID 未返回')
  await trigger.press('Space')
  await expect(detail).toHaveCount(0)
  replay.gift('a')
  replay.gift('a')
  replay.gift('b')
  replay.gift('a', {}, other.id)
  replay.gift('free', { giftName: '小心心', giftId: 7102, coin_type: 'silver' })
  replay.gift('unknown', { giftName: '待补金额', giftId: 7103, total_coin: 'bad' })
  const gift = rows.filter({ hasText: '能量环' }).filter({ hasText: '×2' })
  await expect(gift).toContainText('¥120')
  await expect(rows.filter({ hasText: '能量环' })).toHaveCount(2)
  await expect(page.getByTestId('danmaku-gifts-count')).toHaveText('7')
  await gift.hover()
  await gift.getByRole('button', { name: /复制礼物记录/ }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('回放听众 送出 能量环 ×2')
  const unknown = rows.filter({ hasText: '待补金额' })
  await unknown.locator('.danmaku-gift-row-trigger').press('Enter')
  await expect(unknown).toContainText('金额未知 · 未计入营收')
  await expect(unknown).not.toContainText('¥0')
  await expect(rows.filter({ hasText: '小心心' })).toHaveCount(0)
  await page.getByRole('button', { name: /展开降噪小礼/ }).click()
  await expect(rows.filter({ hasText: '小心心' })).toHaveCount(1)
})

test('Issue #126 backend | real SSE reconnect preserves explicit zero and prize value, LIVE starts a new combo', async ({ page, replay }) => {
  await replay.open('wall')
  const rows = page.getByTestId('danmaku-gift-row')
  const first = { giftName: '零元测试', giftId: 7103 }
  const prize = { giftName: '盲盒奖品', giftId: 7104 }
  replay.gift('zero', { ...first, coin_type: undefined, total_coin: 0 })
  replay.gift('prize', { ...prize, total_coin: 15000, price: 2233000 })
  await expect(rows.filter({ hasText: '零元测试' })).toHaveAttribute('data-tier', 'B')
  const box = rows.filter({ hasText: '盲盒奖品' })
  await expect(box).toHaveAttribute('data-tier', 'B')
  await replay.reconnectFeed()
  replay.gift('zero', { ...first, total_coin: undefined, price: 2233000 })
  replay.gift('prize', { ...prize, total_coin: undefined,
    blind_gift: { original_gift_name: '心动盲盒', original_gift_price: 15000 } })
  await expect(box).toHaveAttribute('data-tier', 'S')
  await box.locator('.danmaku-gift-row-trigger').press('Enter')
  await expect(box).toContainText('面值 ¥2,233')
  await expect(box).toContainText('计入营收 ¥15')
  await expect(page.getByTestId('danmaku-gifts-count')).toHaveText('2')
  await page.getByRole('button', { name: /展开降噪小礼/ }).click()
  await expect(rows.filter({ hasText: '零元测试' })).toHaveAttribute('data-tier', 'C')
  replay.gift('before')
  replay.send({ cmd: 'PREPARING', data: {} })
  replay.send({ cmd: 'LIVE', data: {} })
  replay.send({ cmd: 'LIVE', data: {} })
  replay.gift('after')
  const sessions = rows.filter({ hasText: '能量环' })
  await expect(sessions).toHaveCount(2)
  await expect(sessions.locator('.danmaku-gift-qty')).toHaveText(['×1', '×1'])
  await expect(page.getByTestId('danmaku-gifts-count')).toHaveText('4')
})

test('Issue #126 backend | remote gift search promotes live combos and retains individual payments in history, stats and UID', async ({ page, replay }) => {
  await replay.open('events')
  const timeline = page.getByTestId('dd-machine-timeline')
  const summary = page.getByTestId('dd-search-summary')
  replay.gift('a')
  replay.gift('a')
  replay.gift('free', { giftName: '小心心', giftId: 7102, coin_type: 'silver' })
  replay.chat('这条不属于礼物')
  replay.send({ cmd: 'USER_TOAST_MSG_V2', data: {
    sender_uinfo: { uid: 40001, base: { name: '舰长观众' } }, guard_info: { guard_level: 3 },
    pay_info: { num: 1, price: 98000 }, toast_msg: '<%舰长观众%> 开通了舰长',
  } })
  replay.send({ cmd: 'SUPER_CHAT_MESSAGE', data: {
    id: 80001, uid: 30001, price: 30, message: '独立醒目留言', start_time: Math.floor(Date.now() / 1000),
    time: 60, user_info: { uname: '留言观众' },
  } })
  await expect(timeline).toContainText('独立醒目留言')
  await expect(timeline).toContainText('这条不属于礼物')
  await expect(timeline).toContainText('舰长观众')
  const requested = page.waitForResponse(res => res.url().includes('/engine/search?') && res.url().includes('kinds=gift'))
  await page.getByRole('tab', { name: '礼物', exact: true }).click()
  const params = new URL((await requested).url()).searchParams
  expect(params.get('groupGifts')).toBe('1')
  expect(params.get('foldFreeGifts')).toBe('1')
  await expect(summary).toContainText('共命中 1 条')
  await expect(timeline).not.toContainText('小心心')
  await page.getByRole('checkbox', { name: '折叠免费小礼' }).uncheck()
  await expect(summary).toContainText('共命中 2 条')
  await expect(timeline).toContainText('小心心')
  await page.getByRole('button', { name: '≥¥100', exact: true }).click()
  await expect(summary).toContainText('共命中 0 条')
  await expect(page.getByTestId('dd-radar-chip').filter({ hasText: '能量环' })).toHaveCount(0)
  replay.gift('b')
  await expect(summary).toContainText('共命中 1 条')
  await expect(timeline).toContainText('×2')
  await expect(timeline).toContainText('¥120')
  await expect(timeline).not.toContainText('小心心')
  const radar = page.getByTestId('dd-radar-chip').filter({ hasText: '能量环' })
  await expect(radar).toHaveCount(1)
  await expect(radar).toContainText('¥120')
  expect(await replay.read('room-stats?roomId=9101')).toMatchObject({
    totalEvents: 6, totalDanmaku: 1, giftRmb: 120, paidTotalRmb: 248, giftCount: 2, guardCount: 1, scCount: 1,
  })
  const raw = await replay.read('search?rooms=9101&kinds=gift')
  expect(raw.totalMatched).toBe(3)
  expect((await replay.read('uid/10001')).footprint.totalAmountRmb).toBe(120)
  await radar.click()
  await expect(page.getByTestId('machine-context-banner')).toContainText('6 条完整互动')
  await expect(timeline.getByTestId('dd-event-row').filter({ hasText: '能量环' })).toHaveCount(2)
  await expect(timeline).toContainText('这条不属于礼物')
})

async function focusMain(page: Page) {
  const main = page.getByRole('article', { name: room.name, exact: true })
  await main.getByRole('button', { name: '选择 ' + room.name }).dblclick()
  return main
}

test('Issue #126 backend | two panes promote after aggregation, late replays stay quiet, opacity zero still counts after busy chat', async ({ page, replay }) => {
  await replay.open('main')
  const main = await focusMain(page)
  const tile = page.getByRole('article', { name: other.name, exact: true })
  const badge = tile.getByTestId('room-pulse-badge')
  const cards = main.getByTestId('live-gift-card')
  await page.getByTestId('topbar-danmaku-toggle-btn').click()
  await expect(page.getByTestId('video-danmaku-layer')).toHaveCount(0)
  replay.gift('late', { timestamp: Date.now() - 11000, total_coin: 700000, giftId: 7999, giftName: '迟到的旧礼' })
  replay.gift('a')
  replay.gift('a', {}, other.id)
  replay.gift('b')
  replay.gift('b', {}, other.id)
  await expect(badge).toContainText('¥120')
  await expect(tile.getByTestId('live-gift-dock')).toHaveCount(0)
  await expect(main.getByTestId('room-pulse-badge')).toHaveCount(0)
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText('¥120')
  await expect(cards.getByTestId('live-gift-qty')).toHaveText('×2')
  await expect(main.getByRole('region', { name: '滚动弹幕' })).toHaveCount(0)
  await expect(badge).toHaveCSS('height', '22px')
  // Measure the actual card against the reserved lower strip and central
  // focus area of this sample, not a screenshot or a synthetic bounding box.
  const geometry = await cards.evaluate(card => {
    const b = card.getBoundingClientRect()
    const pane = card.closest('.video-danmaku-layer')!.getBoundingClientRect()
    return {
      bottom: pane.bottom - b.bottom, left: b.left - pane.left, top: b.top - pane.top,
      intersectsCentre: b.right > pane.left + pane.width * 0.38 && b.top < pane.top + pane.height * 0.65,
    }
  })
  expect(geometry.bottom).toBeGreaterThanOrEqual(32)
  expect(geometry.top).toBeGreaterThanOrEqual(0)
  expect(geometry.left).toBeGreaterThanOrEqual(0)
  expect(geometry.intersectsCentre).toBe(false)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('slider', { name: '画面礼物不透明度' }).fill('0')
  await expect(cards).toHaveCount(0)
  await expect(badge).toHaveCount(0)
  const unread = page.getByTestId('topbar-hidden-gifts-btn')
  await expect(unread).toHaveCount(0)
  replay.gift('hidden', { uid: 10010, giftName: '隐藏态应援', giftId: 7250, total_coin: 120000 })
  replay.gift('hidden', { uid: 10010, giftName: '隐藏态应援', giftId: 7250, total_coin: 120000 })
  replay.gift('small', { uid: 10011, giftName: '免费', giftId: 7251, coin_type: 'silver' })
  replay.gift('old', { uid: 10012, timestamp: Date.now() - 12000, total_coin: 900000 })
  for (let i = 0; i < 420; i++) replay.chat('高密度样本 ' + i)
  replay.gift('hidden-2', { uid: 10010, giftName: '隐藏态应援', giftId: 7250, total_coin: 120000 })
  await expect(unread).toContainText('礼 · 1')
  await unread.click()
  await expect(page.getByTestId('topbar-hidden-gifts-popover')).toContainText('隐藏态应援 ×2')
  await page.getByTestId('topbar-restore-gifts-btn').click()
  await expect(unread).toHaveCount(0)
  await expect(cards.filter({ hasText: '隐藏态应援' })).toContainText('¥240')
  expect(await replay.read('room-stats?roomId=9101')).toMatchObject({ giftRmb: 1960, totalDanmaku: 420 })
})

test('Issue #126 backend | three focus panes share slots with guard notices and six mini tiles stay compact', async ({ page, replay }, info) => {
  await page.setViewportSize({ width: 1536, height: 864 })
  await replay.open('nine')
  const board = page.getByTestId('pane-board')
  const panel = page.getByTestId('sidebar-sources-section')
  for (const channel of nineRooms.slice(0, 3)) {
    await panel.getByRole('button', { name: '加入主焦点 ' + channel.name, exact: true }).click()
  }
  await expect(board.locator('[data-pinned="true"]')).toHaveCount(3)
  await expect.poll(() => board.locator('video').evaluateAll(videos =>
    videos.filter(v => v instanceof HTMLVideoElement && v.readyState >= 2 && v.videoWidth > 0 && v.currentTime > 0).length),
    { timeout: 25000 }).toBe(9)
  for (const { id } of nineRooms) {
    replay.gift('first', { total_coin: 175000 }, id)
    replay.gift('second', { uid: 10002, giftName: '烟花', giftId: 7102, total_coin: 600000 }, id)
  }
  const docks = board.getByTestId('live-gift-dock')
  const badges = board.locator('.room-pulse-badge[data-kind="gift"]')
  await expect(docks).toHaveCount(3)
  await expect(badges).toHaveCount(6)
  await expect(board.locator('.live-gift-dock.is-compact')).toHaveCount(2)
  await expect(board.getByTestId('live-gift-card')).toHaveCount(4)
  await board.evaluate(async element => {
    const animations = element.getAnimations({ subtree: true }).filter(animation =>
      (animation.effect as KeyframeEffect)?.target?.matches('.pane-motion, .live-gift-card')
        && animation.effect?.getTiming().iterations !== Infinity)
    await Promise.allSettled(animations.map(animation => animation.finished))
  })
  await board.screenshot({ path: info.outputPath('nine-panes.png') })
  const geometry = await board.locator('.video-danmaku-layer:has(.live-gift-dock)').evaluateAll(layers =>
    layers.map(layer => {
      const rect = layer.getBoundingClientRect()
      const cards = [...layer.querySelectorAll('.live-gift-card')].map(card => {
        const box = card.getBoundingClientRect()
        const amount = card.querySelector<HTMLElement>('.live-gift-amount')!
        return { height: box.height, top: box.top - rect.top, bottom: rect.bottom - box.bottom,
          amount: amount.textContent, amountClipped: amount.scrollWidth > amount.clientWidth,
          left: box.left - rect.left, right: rect.right - box.right, source: card.getAttribute('data-room') }
      })
      return { room: layer.getAttribute('data-focused-room'), width: rect.width, height: rect.height, cards }
    }))
  await info.attach('nine-pane-geometry', { body: JSON.stringify(geometry), contentType: 'application/json' })
  for (const pane of geometry) {
    const compact = pane.width < 520 || pane.height < 280
    expect(pane.cards).toHaveLength(compact ? 1 : 2)
    for (const card of pane.cards) {
      expect(card.source).toBe(pane.room)
      expect(card.amountClipped).toBe(false)
      if (compact) expect(card.amount).toBe('¥600')
      expect(Math.min(card.top, card.left, card.right)).toBeGreaterThanOrEqual(-1)
      expect(card.bottom).toBeGreaterThanOrEqual(32)
      expect(card.height).toBeCloseTo(compact ? 30 : 36, 1)
    }
  }
  expect(await badges.evaluateAll(items => items.every(item => item.clientHeight <= 22
    && !item.closest('article')?.querySelector('.live-gift-dock') && item.textContent?.includes('¥600')))).toBe(true)
  // A non-gift pulse consumes one of the available positions in each focus.
  for (const { id } of nineRooms.slice(0, 3)) {
    replay.send({ cmd: 'USER_TOAST_MSG_V2', data: {
      sender_uinfo: { uid: 40001, base: { name: '舰长观众' } }, guard_info: { guard_level: 2 },
      pay_info: { num: 1, price: 1998000 }, toast_msg: '<%舰长观众%> 开通了提督',
    } }, id)
  }
  await expect(board.locator('.room-pulse-badge[data-kind="guard"]')).toHaveCount(3)
  await expect(docks).toHaveCount(1)
  await expect(docks.getByTestId('live-gift-card')).toHaveCount(1)
  await expect(docks).toContainText('烟花')
  const dismiss = board.locator('.room-pulse-badge[data-kind="guard"] .room-pulse-dismiss')
  for (let i = 0; i < 3; i++) await dismiss.first().click()
  await expect(board.getByTestId('live-gift-card')).toHaveCount(4)
})

test('Issue #126 backend | slow pointer movement from the card to hide keeps the button reachable', async ({ page, replay }) => {
  await replay.open('main')
  const main = await focusMain(page)
  replay.gift('first', { total_coin: 600000 })
  const card = main.getByTestId('live-gift-card')
  await card.hover()
  const hide = main.getByTestId('live-gift-hide-btn')
  await expect(hide).toHaveCSS('pointer-events', 'auto')
  const b = (await hide.boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y - 2, { steps: 12 })
  await expect(hide).toHaveCSS('pointer-events', 'auto')
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 })
  await hide.click()
  await expect(card).toHaveCount(0)
  replay.gift('after-hide', { total_coin: 500000 })
  await expect(page.getByTestId('topbar-hidden-gifts-btn')).toContainText('礼 · 1')
})

test('Issue #126 backend | Studio preserves combo and scroll positions, promotes aggregated gifts, and still opens raw context', async ({ page, replay }) => {
  await replay.open('main')
  const main = await focusMain(page)
  await main.getByTestId('tile-enter-studio-btn').click()
  const list = page.getByTestId('studio-events-list')
  const rows = list.getByTestId('studio-event-row')
  replay.gift('first')
  replay.chat('礼物之间的弹幕')
  await expect(rows).toHaveCount(2)
  const row = rows.filter({ hasText: '能量环' })
  await expect(row).toContainText('×1')
  const y = await row.evaluate(el => el.getBoundingClientRect().top)
  replay.gift('second')
  await expect(row).toHaveAttribute('data-gift-combo', '2')
  await expect(row).toContainText('×2')
  await expect(row).toContainText('¥120')
  await expect(rows.first()).toContainText('礼物之间的弹幕')
  expect(await row.evaluate(el => el.getBoundingClientRect().top)).toBe(y)
  await page.getByTestId('studio-tab-focus').click()
  await page.getByTestId('studio-focus-min-100').click()
  await expect(row).toContainText('×2')
  await page.getByTestId('studio-tab-all').click()
  for (let i = 1; i <= 42; i++) replay.chat('回看样本-' + i)
  await expect(rows).toHaveCount(44)
  await list.evaluate(el => {
    el.scrollTop = 230
    el.dispatchEvent(new Event('scroll'))
  })
  const before = await list.evaluate(el => el.scrollTop)
  expect(before).toBeGreaterThan(48)
  const reading = rows.filter({ hasText: '回看样本-40' })
  const position = await reading.evaluate(el => el.getBoundingClientRect().top)
  replay.chat('新到达的消息')
  const notice = page.getByTestId('studio-scroll-freeze-pill')
  await expect(notice).toBeInViewport()
  await expect(notice).toContainText('1 条新事件')
  await expect(rows).toHaveCount(44)
  expect(await list.evaluate(el => el.scrollTop)).toBe(before)
  expect(await reading.evaluate(el => el.getBoundingClientRect().top)).toBe(position)
  await notice.click()
  await expect(rows.first()).toContainText('新到达的消息')
  await expect(notice).toHaveCount(0)
  replay.gift('new', { giftId: 7834, giftName: '工坊测试', total_coin: 355000 })
  const inspect = page.getByRole('button', { name: '回溯 工坊测试 前后 30 秒' })
  await main.getByTestId('live-gift-card').filter({ hasText: '工坊测试' }).hover()
  await inspect.click()
  await expect(page.getByTestId('studio-context-banner')).toContainText('±30s')
  await expect(page.getByTestId('live-gift-dock')).toHaveCount(0)
  await expect(row).toHaveCount(2)
})

test('Issue #126 backend | optional desktop public shelf cannot submit orders, leak identity or retry broken icons in a loop', async ({ page, replay }) => {
  const requests: string[] = []
  await page.route('https://i0.hdslb.com/bfs/live/**', route => {
    requests.push(route.request().url())
    return route.abort()
  })
  await page.addInitScript(() => {
    const calls: string[][] = []
    Object.defineProperty(window, 'catalogCalls', { value: calls })
    Object.defineProperty(window, 'openvupDDDesktopAccount', { value: {
      commerce: {
        async getGiftContext(id: string, uid: string) {
          calls.push([id, uid])
          return { roomId: id, accountUid: uid, mode: 'bridge', items: [{
            category: 'catalog', platformGiftId: '7101', name: '能量环', iconUrl: 'https://i0.hdslb.com/bfs/live/shelf.png',
          }] }
        },
        sendGift() { calls.push(['unexpected payment']) },
      },
    } })
  })
  const calls = () => page.evaluate(() => (window as Window & { catalogCalls?: string[][] }).catalogCalls)
  await replay.open('main')
  const main = await focusMain(page)
  replay.send(lean)
  replay.send(v2)
  const castle = main.getByTestId('live-gift-card').filter({ hasText: '浪漫城堡' })
  await expect(castle).toContainText('面值 ¥4,466')
  await expect(castle.locator('.dd-gift-icon-frame.is-fallback')).toBeVisible()
  expect(await calls()).toEqual([])
  replay.gift('icon', { total_coin: 140000, gift_info: { webp: 'https://i0.hdslb.com/bfs/live/direct.png' } })
  const card = main.getByTestId('live-gift-card').filter({ hasText: '能量环' })
  await expect.poll(() => requests.length).toBe(2)
  await expect(card.locator('.dd-gift-icon-frame.is-fallback svg')).toBeVisible()
  expect(await calls()).toEqual([[room.id, '']])
  expect(requests.map(url => new URL(url).pathname)).toEqual(['/bfs/live/direct.png', '/bfs/live/shelf.png'])
  expect(await replay.read('room-stats?roomId=9101')).toMatchObject({ giftRmb: 180, giftCount: 3 })
  await page.getByTestId('sidebar-tab-danmaku').click()
  await choose(page.getByRole('combobox', { name: '画面礼物显示门槛' }), 'all')
  expect(await calls()).toEqual([[room.id, '']])
})
