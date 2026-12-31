import { createServer, get } from 'node:http'
import { expect, test, type Page } from '@playwright/test'
import { deliverCommand } from '../server/bilibili.ts'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { DD_FOCUS_BUS_NAME } from '../src/dd-focus-bus.ts'

const a = { id: '9101', name: '北岸电台', ownerUid: '60101', title: '晚间读信', live: true }
const b = { id: '9102', name: '南岸电台', ownerUid: '60102', title: '午间读信', live: true }

function spotlight(page: Page) {
  const input = page.getByTestId('dd-spotlight-input')
  return {
    event: page.getByTestId('spotlight-item-event'),
    async open(query = 'SC') {
      await page.getByTestId('topbar-spotlight-btn').click()
      await input.fill(query)
    },
    async close() {
      await input.press('Escape')
      await expect(input).toBeHidden()
    },
  }
}

test('room history keeps a removed host on SC and UID rows and prefers a new wall alias on return', async ({ page, baseURL }) => {
  // Keep the actual channel, SSE, search and footprint paths. Only the upstream is synthetic.
  const lifetime = new AbortController()
  const sinks = new Map<string, Parameters<typeof deliverCommand>[2]>()
  const live = createLiveMiddleware((id, sink) => {
    sinks.set(id, sink)
    sink.state({ roomId: id, phase: 'joined' })
  }, {
    lifetime: lifetime.signal,
    requireLogin: false,
    readApi: async () => ({}),
    readChannel: async ({ id }) => ({
      ...[a, b].find(room => room.id === id)!,
      playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
    }),
  })
  const server = createServer((req, res) => live(req, res, () => {
    get(baseURL + req.url!, upstream => {
      res.writeHead(upstream.statusCode!, upstream.headers)
      upstream.pipe(res)
    }).on('error', () => res.writeHead(502).end())
  }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing local DD server')
    await page.addInitScript(ids => {
      localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: ids, autoJoinReviewed: true }))
    }, [a.id, b.id])
    const subscriptions: string[] = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname.endsWith('/engine/stream')) subscriptions.push(url.searchParams.get('rooms')!)
    })
    await page.goto('http://127.0.0.1:' + address.port)
    await expect(page.getByTestId('room')).toHaveCount(2)
    await expect.poll(() => sinks.get(a.id)?.wantsEvents?.()).toBe(true)
    await expect.poll(() => sinks.get(b.id)?.wantsEvents?.()).toBe(true)
    const now = Math.floor(Date.now() / 1000)
    deliverCommand({ cmd: 'SUPER_CHAT_MESSAGE', data: {
      id: 8801, uid: 30001, price: 30, message: '今晚读信', start_time: now, end_time: now + 60,
      user_info: { uname: '听众甲' },
    } }, a.id, sinks.get(a.id)!)

    const search = spotlight(page)
    deliverCommand({ cmd: 'DANMU_MSG', info: [[0, 1, 25, 16777215, Date.now()], '南岸也在听', [30001, '听众甲']] },
      b.id, sinks.get(b.id)!)
    await search.open()
    await expect(search.event).toContainText(a.name)
    await search.close()
    const tile = page.getByRole('article', { name: a.name, exact: true })
    await tile.hover()
    await tile.getByRole('button', { name: '移除 ' + a.name }).click()
    await expect(tile).toHaveCount(0)
    await expect.poll(() => subscriptions.at(-1)).toBe(b.id)

    await search.open('SC room:' + a.name)
    await expect(search.event).toContainText(a.name)
    await expect(search.event).toContainText('今晚读信')
    await search.event.getByRole('button', { name: 'UID 30001' }).click()
    const profile = page.getByTestId('uid-footprint-panel')
    const removed = profile.getByRole('button', { name: new RegExp(a.name) })
    await expect(removed).toBeVisible()
    await expect(removed).toBeDisabled()
    await expect(profile.getByRole('button', { name: new RegExp(b.name) })).toBeEnabled()
    await expect(profile.getByTestId('uid-events-list')).toContainText(a.name)
    await expect(profile.getByTestId('uid-events-list')).toContainText(b.name)
    await expect(profile.getByTestId('uid-events-list')).toContainText('今晚读信')
    expect(subscriptions.at(-1)).toBe(b.id)
    await page.getByRole('button', { name: '关闭 UID 轨迹画像' }).click()
    await page.getByTestId('topbar-studio-btn').click()

    await page.getByRole('button', { name: '添加直播源', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '添加直播源' })
    await dialog.getByLabel('名称').fill('我的电台')
    await dialog.getByLabel('直播源地址').fill(a.id)
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    await expect(page.getByTestId('room')).toHaveCount(2)
    await search.open()
    await expect(search.event).toContainText('我的电台')
    await expect(search.event).toContainText('今晚读信')
    expect(await page.pageErrors()).toEqual([])
  } finally {
    lifetime.abort()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

async function accountRoutes(page: Page) {
  let owner = 'alice'
  await page.route('**/api/dd/live/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/setup')) return route.fulfill({ json: {
      mode: 'account', user: { id: owner, name: owner }, setup: { rooms: [b.id], autoJoinReviewed: true },
    } })
    if (path.endsWith('/channels')) return route.fulfill({ json: { rooms: [b] } })
    if (/\/(feed|stream|entries|watch)$/.test(path)) {
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' })
    }
    return route.fulfill({ json: { avatars: {}, states: {}, items: [], totalMatched: 0, found: false } })
  })
  return async () => {
    owner = 'bob'
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  }
}

test('room history fills missing source metadata only from the current account followings', async ({ page }) => {
  const switchAccount = await accountRoutes(page)
  await page.addInitScript(anchor => {
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      const anchors = document.body?.dataset.switched ? [] : [anchor]
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  }, { ...a, live: false })
  await page.route('**/engine/search?*', route => {
    const user = route.request().headers()['x-dd-account']
    return route.fulfill({ json: { totalMatched: 1, hasMore: false, items: [{
      roomId: a.id, roomSessionId: a.id + ':s1', kind: 'superchat', id: 'sc:1', seq: 1,
      text: '留言-' + user, tier: 'B', amountRmb: 30, isPaid: true, occurredAt: Date.now(),
    }] } })
  })
  await page.goto('/')
  await expect(page.getByTestId('room')).toHaveCount(1)
  const search = spotlight(page)
  await search.open()
  await expect(search.event).toContainText('留言-alice')
  await expect(search.event).toContainText(a.name)
  await page.evaluate(() => { document.body.dataset.switched = '1' })
  await switchAccount()
  await expect(search.event).toContainText('留言-bob')
  await expect(search.event).toContainText('房 ' + a.id)
  await expect(search.event).not.toContainText(a.name)
  expect(await page.pageErrors()).toEqual([])
})

test('room history clears the independent event machine context and room label on account switch', async ({ page }) => {
  const switchAccount = await accountRoutes(page)
  const now = Date.now()
  const source = { roomId: a.id, roomSource: { name: a.name, ownerUid: a.ownerUid } }
  const sc = {
    ...source, roomSessionId: a.id + ':s1', kind: 'superchat', id: 'sc:1', seq: 1, occurredAt: now,
    senderUid: '30001', sender: '听众甲', text: '旧账号的留言', tier: 'B', amountRmb: 30, isPaid: true,
  }
  await page.route('**/engine/uid/30001*', route => route.fulfill({
    json: route.request().headers()['x-dd-account'] === 'alice' ? { found: true, footprint: {
      uid: sc.senderUid, names: [sc.sender], firstSeenAt: now, lastSeenAt: now, totalAmountRmb: 30,
      totalDanmakuCount: 0, recentEvents: [sc], rooms: [{
        ...source, firstSeenAt: now, lastSeenAt: now, danmakuCount: 0, paidAmountRmb: 30, entryCount: 0,
      }],
    } } : { found: false },
  }))
  await page.route('**/engine/context?*', route => route.fulfill({ json: {
    roomId: a.id, anchorAt: now, anchorSeq: sc.seq, windowStartAt: now - 30_000, windowEndAt: now + 30_000,
    items: [sc],
  } }))
  await page.goto('/?view=danmaku&mode=events&rooms=' + b.id + '&follow=0')
  const machine = page.getByTestId('dd-event-machine')
  await expect(machine.getByTestId('dd-matrix-room')).toContainText(b.name)
  const input = machine.getByTestId('uid-lookup-input')
  await input.fill(sc.senderUid)
  await input.press('Enter')
  await machine.getByRole('button', { name: '±30s 上下文' }).click()
  const banner = machine.getByTestId('machine-context-banner')
  await expect(banner).toContainText(a.name)
  await expect(machine.getByTestId('dd-event-row')).toContainText(sc.text)

  // An independent screen cannot know which rooms the main screen has open.
  await page.evaluate(channel => {
    const bus = new BroadcastChannel(channel)
    bus.onmessage = ({ data }) => {
      if (data.type !== 'studio-request') return
      document.body.dataset.requestedRoom = data.biliRoomId
      bus.close()
    }
  }, DD_FOCUS_BUS_NAME + ':account:alice')
  await banner.getByRole('button', { name: '主屏工坊同步打开' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-requested-room', a.id)
  const nextStream = page.waitForRequest('**/engine/stream?*account=bob*')
  await switchAccount()
  await nextStream
  await expect(machine.getByTestId('dd-matrix-room')).toContainText(b.name)
  await expect(banner).toHaveCount(0)
  await expect(machine).not.toContainText(a.name)
  await expect(machine).not.toContainText(sc.text)
  expect(await page.pageErrors()).toEqual([])
})
