import { expect, test, type Locator, type Page } from '@playwright/test'

const long = '98765432101234567890'
const machine = '/?view=danmaku&mode=events&rooms=8101&follow=0'
const room = { id: '8101', name: '本地样本房', title: '虚构节目', live: true, ownerUid: '45678' }
const avatar = 'https://i0.hdslb.com/bfs/face/uid-sample.jpg'

async function expectAvatar(surface: Locator) {
  const image = surface.locator('img')
  await expect(image).toHaveAttribute('src', avatar)
  await expect(image).toBeVisible()
  await expect(image).toHaveJSProperty('naturalWidth', 24)
}

function record(uid: string, name: string, amount = 235) {
  return { found: true, footprint: {
    uid, names: [name], firstSeenAt: 100, lastSeenAt: 200, totalAmountRmb: amount,
    totalDanmakuCount: 1, rooms: [{
      roomId: room.id, firstSeenAt: 100, lastSeenAt: 200, danmakuCount: 1, paidAmountRmb: amount, entryCount: 0,
    }],
    recentEvents: [{ id: uid, roomId: room.id, kind: 'danmaku', seq: 1, tier: 'C',
      senderUid: uid, sender: name, text: name + '的旧发言', occurredAt: 200, amountRmb: 0, isPaid: false }],
  } }
}

async function fixtures(page: Page, uids: string[] = [], channels = [room]) {
  await page.addInitScript(({ ids, rooms }) => {
    const key = 'openvup-dd:danmaku-setup'
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({ highlightUids: ids, rooms, autoJoinReviewed: true }))
    }
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async (value: string) => { document.body.dataset.copied = value },
    })
  }, { ids: uids, rooms: channels.map(channel => channel.id) })
  await page.route(avatar, route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="12"/></svg>',
  }))
  await page.route('**/api/dd/live/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/setup')) return route.fulfill({ json: { mode: 'local' } })
    if (path.endsWith('/channels')) return route.fulfill({ json: { rooms: channels } })
    if (/\/(feed|stream|entries|watch)$/.test(path)) {
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' })
    }
    if (path.endsWith('/room-stats')) return route.fulfill({ status: 404 })
    return route.fulfill({ json: { avatars: {}, states: {}, items: [], totalMatched: 0, found: false } })
  })
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

test.afterEach(async ({ page }) => { expect(await page.pageErrors()).toEqual([]) })

test('a silent host can be identified after leaving the wall, before and after joining the watch list', async ({ page }) => {
  const host = { ...room, id: '8102', ownerUid: long, name: '墙上备注' }
  const profile = { uid: long, name: '离墙主播', avatar }
  await fixtures(page, [], [room, host])
  // Older builds saved wall aliases as time-zero host hints.
  const old = 'https://i0.hdslb.com/bfs/face/old.jpg'
  await page.route(old, route => route.fulfill({ status: 404 }))
  await page.addInitScript(({ uid, old }) => {
    localStorage.setItem('openvup-dd:uid-profile:local:' + uid, JSON.stringify({
      time: 0, name: '旧墙别名', avatar: old,
    }))
  }, { uid: long, old })
  const publicReads: string[] = []
  await page.route('**/engine/public-profile', route => {
    publicReads.push(route.request().postDataJSON().uid)
    return route.fulfill({ status: 503 })
  })
  // The same response for 5555 is a mismatched UID and must be rejected.
  await page.route('**/engine/uid/**', route => route.fulfill({ json: { found: false, profile } }))
  await page.goto('/')
  const tile = page.getByRole('article', { name: host.name, exact: true })
  await tile.hover()
  await tile.getByRole('button', { name: '移除 ' + host.name }).click()
  await expect(tile).toHaveCount(0)
  await expect(page.getByTestId('room')).toHaveCount(1)
  const input = page.getByTestId('dd-spotlight-input')
  const item = page.getByTestId('spotlight-item-uid')
  await page.getByTestId('topbar-spotlight-btn').click()
  await input.fill(long)
  await expect(item).toContainText(profile.name)
  await expect(item).toContainText('本次会话暂无轨迹')
  await expect(item).not.toContainText('已盯防')
  await expectAvatar(item)
  await input.fill('5555')
  await expect(item).toContainText('失败')
  await expect(item).not.toContainText(profile.name)
  await expect(item.locator('img')).toHaveCount(0)
  await input.press('Escape')

  await page.getByTestId('sidebar-tab-danmaku').click()
  const field = page.getByLabel('指定高亮 UID')
  await field.fill(long)
  await field.press('Enter')
  const row = page.getByRole('list', { name: '全局高亮名单' }).getByRole('listitem')
  await expect(row).toContainText(profile.name)
  await expectAvatar(row)
  await expect(row).not.toContainText(/刚刚发言|旧墙别名/)
  await expect(page.getByRole('status', { name: '进房提醒' }).filter({ hasText: profile.name })).toHaveCount(0)
  await page.getByTestId('topbar-spotlight-btn').click()
  await input.fill(long)
  await expect(item).toContainText('已盯防')
  await item.click()
  const panel = page.getByTestId('uid-footprint-panel')
  await expect(panel).toContainText(profile.name)
  await expect(panel).toContainText('本次会话暂无')
  await expectAvatar(panel)
  await expect(panel.getByTestId('uid-kpi-grid')).toHaveCount(0)
  await expect(panel.getByTestId('uid-events-list')).toHaveCount(0)
  expect(publicReads).toEqual([])
})

test('a watched UID keeps the real host name and avatar after an aliased room is added and removed', async ({ page }) => {
  const host = { ...room, id: '8102', ownerUid: long, name: '后来加入的主播', avatar }
  const alias = '自定义房间备注'
  await fixtures(page, [host.ownerUid])
  await page.route('**/live/channels?rooms=' + host.id, route => route.fulfill({ json: { rooms: [host] } }))
  // The initial empty lookup is still on cooldown when this channel arrives.
  await page.route('**/engine/uid/' + host.ownerUid + '*', route => route.fulfill({ json: { found: false } }))
  await page.goto('/')
  await expect(page.getByTestId('room')).toHaveCount(1)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const row = page.getByRole('list', { name: '全局高亮名单' }).getByRole('listitem')
  await expect(row).toContainText('本次会话暂无轨迹')
  await expect(row).toContainText('暂无昵称')

  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  await dialog.getByLabel('名称').fill(alias)
  await dialog.getByLabel('直播源地址').fill(host.id)
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  const tile = page.getByRole('article', { name: alias, exact: true })
  await expect(tile).toBeVisible()
  const expectHost = async () => {
    await expect(row).toContainText(host.name)
    await expect(row).not.toContainText(alias)
    await expectAvatar(row)
  }
  await expectHost()
  await tile.hover()
  await tile.getByRole('button', { name: '移除 ' + alias }).click()
  await expect(tile).toHaveCount(0)
  await expect(page.getByTestId('room')).toHaveCount(1)
  await expectHost()
})

test('an off-wall following identifies a silent UID only for the signed-in account', async ({ page }) => {
  await fixtures(page)
  const anchor = { id: '8103', ownerUid: '7722', name: '关注中的主播', live: false, avatar }
  let owner = 'alice'
  await page.route('**/live/setup', route => route.fulfill({ json: {
    mode: 'account', user: { id: owner, name: owner },
    setup: { rooms: [room.id], highlightUids: [anchor.ownerUid], autoJoinReviewed: true },
  } }))
  await page.addInitScript(anchor => {
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      const anchors = document.body?.dataset.switched ? [] : [anchor]
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  }, anchor)
  const subscriptions: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.endsWith('/engine/stream')) subscriptions.push(url.searchParams.get('rooms')!)
  })
  await page.goto('/')
  await page.getByTestId('sidebar-tab-danmaku').click()
  const row = page.getByRole('list', { name: '全局高亮名单' }).getByRole('listitem')
  await expect(row).toContainText(anchor.name)
  await expectAvatar(row)
  await page.getByTestId('topbar-spotlight-btn').click()
  await page.getByTestId('dd-spotlight-input').fill(anchor.ownerUid)
  const item = page.getByTestId('spotlight-item-uid')
  await expect(item).toContainText(anchor.name)
  await expect(item).toContainText('本次会话暂无轨迹')
  await expectAvatar(item)

  owner = 'bob'
  const switched = page.waitForRequest(req => req.url().includes('/engine/uid/' + anchor.ownerUid)
    && req.headers()['x-dd-account'] === owner)
  await page.evaluate(() => {
    document.body.dataset.switched = '1'
    window.dispatchEvent(new Event('focus'))
  })
  await switched
  await expect(item).toContainText('暂无昵称')
  await expect(item).toContainText('本次会话暂无轨迹')
  await expect(item.locator('img')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(row).toContainText('暂无昵称')
  await expect(row.locator('img')).toHaveCount(0)
  expect(await page.evaluate(uid => localStorage.getItem('openvup-dd:uid-profile:account:bob:' + uid),
    anchor.ownerUid)).toBeNull()
  expect([...new Set(subscriptions)]).toEqual([room.id])
})

test('a direct account switch cannot save the previous wall host under the same watched UID', async ({ page }) => {
  await fixtures(page)
  const host = { ...room, id: '8102', ownerUid: long, name: '仅旧账号看过的主播', avatar }
  let owner = 'alice'
  await page.route('**/live/setup', route => route.fulfill({ json: {
    mode: 'account', user: { id: owner, name: owner },
    setup: {
      rooms: [owner === 'alice' ? host.id : room.id], highlightUids: [long], autoJoinReviewed: true,
      styles: owner === 'alice'
        ? { [host.id]: { color: '#1166aa', font: 'sans' } }
        : { [room.id]: { color: '#aa4411', font: 'serif' } },
    },
  } }))
  await page.route('**/live/channels?rooms=' + host.id, route => route.fulfill({ json: { rooms: [host] } }))
  const saved = (account: string) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'),
    'openvup-dd:uid-profile:account:' + account + ':' + long)
  await page.goto('/')
  const oldTile = page.getByRole('article', { name: host.name, exact: true })
  await expect(oldTile).toBeVisible()
  await page.getByTestId('sidebar-tab-danmaku').click()
  const row = page.getByRole('list', { name: '全局高亮名单' }).getByRole('listitem')
  await expect(row).toContainText(host.name)
  await expectAvatar(row)
  await expect.poll(() => saved('alice')).toMatchObject({ uid: long, name: host.name, avatar })

  // Do not insert a signed-out state between the two account setups.
  owner = 'bob'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByRole('article', { name: room.name, exact: true })).toBeVisible()
  await expect(oldTile).toHaveCount(0)
  await expect(row).toContainText('UID ' + long)
  await expect(row).toContainText('暂无昵称')
  await expect(row).not.toContainText(host.name)
  await expect(row.locator('img')).toHaveCount(0)
  expect(await saved('bob')).toBeNull()
})

test('manual public checks complete a missing name or avatar without dropping the other field', async ({ page }) => {
  await fixtures(page, ['6611', '6622', '6633'])
  await page.route('**/engine/uid/6611*', route => route.fulfill({ json: {
    found: false, profile: { uid: '6611', name: '已知昵称' },
  } }))
  await page.route('**/engine/uid/6622*', route => route.fulfill({ json: {
    found: false, profile: { uid: '6622', avatar },
  } }))
  const missing = 'https://i0.hdslb.com/bfs/face/uid-missing.jpg'
  await page.route(missing, route => route.fulfill({ status: 404 }))
  await page.route('**/engine/uid/6633*', route => route.fulfill({ json: {
    found: false, profile: { uid: '6633', name: '缺图样本', avatar: missing },
  } }))
  const reads: string[] = []
  await page.route('**/engine/public-profile', route => {
    const { uid } = route.request().postDataJSON()
    reads.push(uid)
    return route.fulfill({ json: uid === '6611' ? { uid, avatar } : { uid, name: '补全昵称' } })
  })
  const attempted = page.waitForResponse(missing)
  await page.goto('/')
  await page.getByTestId('sidebar-tab-danmaku').click()
  const rows = page.getByRole('list', { name: '全局高亮名单' }).getByRole('listitem')
  const named = rows.filter({ hasText: 'UID 6611' })
  const pictured = rows.filter({ hasText: 'UID 6622' })
  await expect(named).toContainText('已知昵称')
  await expectAvatar(pictured)
  await attempted
  const broken = rows.filter({ hasText: 'UID 6633' })
  await expect(broken).toContainText('缺图样本')
  await expect(broken.locator('img')).toHaveCount(0)
  expect(reads).toEqual([])
  await named.getByRole('button', { name: /向 B 站核对/ }).click()
  await expectAvatar(named)
  await expect(named).toContainText('已知昵称')
  await pictured.getByRole('button', { name: /向 B 站核对/ }).click()
  await expect(pictured).toContainText('补全昵称')
  await expectAvatar(pictured)
  expect(reads).toEqual(['6611', '6622'])
})

test('watch list separates identity from activity, performs only manual public reads and shares exact names', async ({ page, context }) => {
  await fixtures(page)
  const other = await context.newPage()
  await fixtures(other)
  const reads: string[] = []
  let localFailures = 0
  await page.route('**/engine/uid/4444*', route => ++localFailures === 1
    ? route.fulfill({ status: 503 }) : route.fulfill({ json: { found: false } }))
  await page.route('**/engine/public-profile', route => {
    const body = route.request().postDataJSON()
    expect(Object.keys(body)).toEqual(['uid'])
    reads.push(body.uid)
    if (reads.length === 1) return route.fulfill({ status: 429 })
    if (reads.length === 2) return route.fulfill({ json: { uid: '1111', name: '错配用户', avatar } })
    return route.fulfill({ json: body.uid === long ? { uid: long, name: '离线样本' } : { uid: body.uid } })
  })
  await page.goto('/')
  await page.getByTestId('sidebar-tab-danmaku').click()
  const field = page.getByLabel('指定高亮 UID')
  await field.fill([long, '3333', '4444'].join(','))
  await field.press('Enter')
  const list = page.getByRole('list', { name: '全局高亮名单' })
  const row = (uid: string) => list.getByRole('listitem').filter({ hasText: 'UID ' + uid })
  const verify = (uid: string) => row(uid).getByRole('button', { name: /向 B 站核对/ })
  await expect(page.getByText(/已加入盯防 3 人/)).toBeVisible()
  await expect(row('4444')).toContainText('会话查询失败')
  await row('4444').getByRole('button', { name: '重查会话' }).click()
  await expect(row('4444')).toContainText('本次会话暂无轨迹')
  await expect(row(long)).toContainText('本次会话暂无轨迹')
  expect(reads).toEqual([])
  await other.goto(machine)
  const input = other.getByTestId('uid-lookup-input')
  await input.fill(long)
  await input.press('Enter')
  const panel = other.getByTestId('uid-footprint-panel')
  await expect(panel).toContainText('已盯防高亮')
  await expect(panel).toContainText('本次会话暂无')
  await verify(long).click()
  await expect(row(long)).toContainText('查询频繁')
  await verify(long).click()
  await expect(row(long)).toContainText('公开资料查询失败')
  await expect(list).not.toContainText('错配用户')
  await expect(row(long).locator('img')).toHaveCount(0)
  await verify(long).click()
  await expect(row(long)).toContainText('离线样本')
  await expect(panel).toContainText('离线样本')
  await expect(panel.getByTestId('uid-kpi-grid')).toHaveCount(0)
  await verify('3333').click()
  await expect(row('3333')).toContainText('暂无公开主播资料')
  await expect(row('3333')).not.toContainText('离线样本')
  await page.reload()
  await page.getByTestId('topbar-spotlight-btn').click()
  await page.getByTestId('dd-spotlight-input').fill(long)
  const item = page.getByTestId('spotlight-item-uid')
  await expect(item).toContainText('离线样本')
  await expect(item).toContainText('已盯防')
  await expect(item).toContainText('本次会话暂无轨迹')
  expect(reads).toEqual([long, long, long, '3333'])
  await other.close()
})

for (const surface of ['machine', 'studio', 'spotlight']) {
  test(`${surface} isolates delayed, mismatched and failed UID replies and supports retries`, async ({ page }) => {
    await fixtures(page)
    // Simulate an adapter which cannot cancel an already issued read.
    await page.addInitScript(() => {
      const read = window.fetch
      window.fetch = (url, init) => String(url).includes('/engine/uid/')
        ? read(url, { ...init, signal: undefined }) : read(url, init)
    })
    const waiting = gate()
    const late = gate()
    const started = gate()
    const finished = gate()
    let retries = 0
    await page.route('**/engine/uid/**', async route => {
      const uid = new URL(route.request().url()).pathname.split('/').at(-1)!
      if (uid === '2222') {
        if (++retries === 1) {
          await waiting.promise
          return route.fulfill({ status: 503 })
        }
        return route.fulfill({ json: {
          ...record(uid, '第二位', 42), profile: { uid: '1111', name: '错配用户', avatar },
        } })
      }
      if (uid === '3333') {
        started.release()
        await late.promise
        await route.fulfill({ json: record(uid, '迟到昵称') })
        finished.release()
        return
      }
      if (uid === '4444') return route.fulfill({ json: { found: false } })
      if (uid === '5555') return route.fulfill({ json: record('1111', '不属于此人') })
      return route.fulfill({ json: record(uid, '第一位') })
    })
    await page.goto(surface === 'machine' ? machine : '/')
    if (surface !== 'machine') {
      await expect(page.getByTestId('room')).toHaveCount(1)
      await page.getByTestId('topbar-spotlight-btn').click()
      if (surface === 'studio') {
        await page.getByTestId('dd-spotlight-input').fill('1111')
        await expect(page.getByTestId('spotlight-item-uid')).toContainText('¥235')
        await page.getByTestId('spotlight-item-uid').click()
      }
    }
    const quick = surface === 'spotlight'
    const panel = page.getByTestId(quick ? 'spotlight-item-uid' : 'uid-footprint-panel')
    const input = page.getByTestId(quick ? 'dd-spotlight-input' : 'uid-lookup-input')
    const lookup = async (uid: string) => {
      await input.fill(uid)
      if (!quick) await input.press('Enter')
      await expect(panel).toContainText('UID ' + uid)
    }
    if (surface !== 'studio') await lookup('1111')
    await expect(panel).toContainText('第一位')
    await expect(panel).toContainText('¥235')
    await lookup('2222')
    await expect(panel).not.toContainText(/第一位|¥235/)
    if (!quick) await expect(panel.getByRole('link', { name: '主页' })).toHaveAttribute('href', 'https://space.bilibili.com/2222')
    await panel.getByRole('button', { name: /复制 UID/ }).click()
    await expect(page.locator('body')).toHaveAttribute('data-copied', '2222')
    waiting.release()
    await expect(panel).toContainText('失败')
    await expect(panel).not.toContainText(/第一位|¥235/)
    await panel.getByRole('button', { name: quick ? /查询失败，重试/ : '刷新该 UID 最新轨迹' }).click()
    await expect(panel).toContainText('第二位')
    await expect(panel).toContainText('¥42')
    await expect(panel).not.toContainText('错配用户')
    await expect(panel.locator('img')).toHaveCount(0)
    if (!quick) {
      await lookup('2222')
      await expect.poll(() => retries).toBe(3)
    }
    await lookup('3333')
    await started.promise
    await lookup('4444')
    await expect(panel).toContainText('本次会话暂无')
    late.release()
    await finished.promise
    await lookup('5555')
    await expect(panel).toContainText('失败')
    await expect(panel).not.toContainText(/第一位|第二位|迟到昵称|不属于此人|本次会话暂无/)
    await panel.getByRole('button', { name: quick ? '盯防' : '设为盯防', exact: true }).click()
    await expect(panel).toContainText('已盯防')
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!).highlightUids)).toEqual(['5555'])
  })
}

test('an account switch invalidates in-flight public checks and a same-UID preview', async ({ page }) => {
  await fixtures(page)
  let owner = 'alice'
  const started = gate(), late = gate()
  await page.route('**/live/setup', route => !owner
    ? route.fulfill({ status: 401, json: { mode: 'account' } })
    : route.fulfill({ json: {
      mode: 'account', user: { id: owner, name: owner },
      setup: { rooms: [room.id], highlightUids: [long, '7788'], autoJoinReviewed: true },
    } }))
  await page.route('**/engine/public-profile', async route => {
    expect(route.request().headers()['x-dd-account']).toBe('alice')
    started.release()
    await late.promise
    await route.fulfill({ json: { uid: long, name: '旧账号资料', avatar } })
  })
  await page.route('**/engine/uid/7788*', route => route.fulfill({ json: route.request().headers()['x-dd-account'] === 'alice'
    ? { ...record('7788', '旧账号观众'), profile: { uid: '7788', name: '旧账号观众', avatar } } : { found: false } }))
  await page.goto('/')
  await page.getByTestId('sidebar-tab-danmaku').click()
  const list = page.getByRole('list', { name: '全局高亮名单' })
  await expect(list).toContainText('旧账号观众')
  await list.getByRole('button', { name: '向 B 站核对 UID ' + long + ' 的公开昵称' }).click()
  await started.promise
  await page.getByTestId('topbar-spotlight-btn').click()
  await page.getByTestId('dd-spotlight-input').fill('7788')
  const item = page.getByTestId('spotlight-item-uid')
  await expect(item).toContainText('旧账号观众')
  await expect(item).toContainText('¥235')
  await expectAvatar(item)
  owner = ''
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const results = page.getByTestId('dd-spotlight-results')
  await expect(results).toContainText('会话暂不可用')
  await expect(results).not.toContainText(/旧账号|¥235|正在检索/)
  await expect(item).toHaveCount(0)
  const input = page.getByTestId('dd-spotlight-input')
  await input.fill('没有匹配房间的关键词')
  await expect(results).toContainText('会话暂不可用')
  await expect(page.locator('.dd-spotlight-footer')).not.toContainText('检索中')
  await input.fill('7788')
  await expect(results).toContainText('会话暂不可用')
  owner = 'bob'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(item).toContainText('本次会话暂无轨迹')
  await expect(item).not.toContainText(/旧账号|¥235/)
  await expect(item.locator('img')).toHaveCount(0)
  late.release()
  await page.keyboard.press('Escape')
  await expect(list).toContainText('暂无昵称')
  await expect(list).not.toContainText('旧账号')
  await expect(list.locator('img')).toHaveCount(0)
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key =>
    key.startsWith('openvup-dd:uid-profile:account:bob:')))).toEqual([])
})

test('full account list reconnects with its cursor and includes the host without losing the last UID', async ({ page }) => {
  const ids = Array.from({ length: 1024 }, (_, i) => String(10n ** 19n + BigInt(i)))
  await fixtures(page)
  const paths: string[] = []
  const engine: string[] = []
  const arrivals: string[] = []
  await page.route('**/live/setup', route => route.fulfill({ json: {
    mode: 'account', user: { id: 'full-sample', name: '满表测试' },
    setup: { rooms: [room.id], autoJoinReviewed: true, highlightUids: ids },
  } }))
  await page.route(/\/live\/(entries|engine\/(stream|search|uid\/\d+))(\?|$)/, route => {
    const request = route.request()
    const url = new URL(request.url())
    expect(url.href.length).toBeLessThan(512)
    expect(request.headers()['x-dd-account']).toBe('full-sample')
    expect(request.method()).toBe('POST')
    const list = request.postDataJSON().uids.split(',')
    const isEntry = url.pathname.endsWith('/entries')
    expect(list).toEqual(isEntry ? [...ids, room.ownerUid].sort() : ids)
    paths.push(url.pathname)
    if (isEntry) {
      arrivals.push(url.href)
      const data = { roomId: room.id, uid: ids.at(-1), sender: '末位样本' }
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: room-entry\ndata: ' + JSON.stringify(data) + '\n\n' })
    }
    if (url.pathname.endsWith('/stream')) {
      engine.push(url.href)
      const snapshot = { engineId: 'abc', latestSeq: 456, recentHighValue: [], recentByRoom: {}, energy: {}, markers: [], states: {} }
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n' })
    }
    return route.fulfill({ json: { items: [], totalMatched: 0, found: false } })
  })
  await page.goto('/')
  await expect(page.getByRole('status', { name: '进房提醒' })).toContainText('末位样本')
  await page.getByTestId('topbar-spotlight-btn').click()
  await page.getByTestId('dd-spotlight-input').fill(ids[0])
  const item = page.getByTestId('spotlight-item-uid')
  await expect(item).toContainText('本次会话暂无轨迹')
  await expect(item).toContainText('暂无昵称')
  await expect(item.locator('code')).toHaveText('UID ' + ids[0])
  for (const width of [1440, 640]) {
    await page.setViewportSize({ width, height: 720 })
    for (const row of [item, item.locator('.spotlight-uid-stats')]) {
      await expect.poll(() => row.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
    }
  }
  await expect.poll(() => paths.some(path => path.endsWith('/search'))).toBe(true)
  await expect.poll(() => engine.length, { timeout: 12_000 }).toBeGreaterThan(1)
  await expect.poll(() => arrivals.length, { timeout: 12_000 }).toBeGreaterThan(1)
  expect(new URL(engine[1]).searchParams.get('afterSeq')).toBe('456')
  expect(new URL(engine[1]).searchParams.get('engineId')).toBe('abc')
})

test('a half-open large entry subscription is replaced after missed pulses', async ({ page }) => {
  const ids = Array.from({ length: 1024 }, (_, i) => String(10n ** 19n + BigInt(i)))
  await fixtures(page, ids)
  await page.clock.install()
  await page.addInitScript(({ last, roomId }) => {
    const original = window.fetch
    let count = 0
    window.fetch = async (input, init) => {
      if (!String(input).includes('/live/entries?') || init?.method !== 'POST') return original(input, init)
      const uids = JSON.parse(String(init.body)).uids.split(',')
      if (!uids.includes(last)) throw Error('Lost UID')
      const attempt = ++count
      const body = new ReadableStream({
        start(controller) {
          const entry = { roomId, uid: last, sender: '进房样本' + attempt }
          const event = new TextEncoder().encode('event: room-entry\ndata: ' + JSON.stringify(entry) + '\n\n')
          controller.enqueue(event.slice(0, -7))
          controller.enqueue(event.slice(-7))
          init.signal?.addEventListener('abort', () => {
            document.body.dataset.closed = String(attempt)
            controller.close()
          })
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }
  }, { last: ids.at(-1)!, roomId: room.id })
  await page.goto('/')
  const notice = page.getByRole('status', { name: '进房提醒' })
  await expect(notice).toContainText('进房样本1')
  await page.clock.fastForward(46_000)
  await expect(page.locator('body')).toHaveAttribute('data-closed', '1')
  await page.clock.fastForward(4100)
  await expect(notice).toContainText('进房样本2')
})
