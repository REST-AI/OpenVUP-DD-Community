import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
})

test('separates live sources from events and provides a large-grid Sources panel with auto-join and source provenance', async ({ page }) => {
  await page.addInitScript(() => {
    const anchors = [
      { id: '9001', name: '源头主播甲', title: '深夜歌回', live: true, popularity: 1200 },
      { id: '9002', name: '源头主播乙', title: '杂谈回', live: false, popularity: null },
      { id: '9003', name: '源头主播丙', title: '游戏联机', live: true, popularity: 800 },
    ]
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({ ...request, type: 'ready' }, location.origin)
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  })

  await page.route('**/api/dd/live/setup', route => route.fulfill({
    json: { mode: 'account', user: { id: 'u-sources', name: '来源测试' }, setup: { autoJoinReviewed: true, autoJoin: ['9001'] } },
  }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({
    json: { states: { '9001': true, '9002': false, '9003': true } },
  }))
  await page.route('**/api/dd/live/watch?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'event: snapshot\ndata: {"states":{"9001":true}}\n\n',
  }))
  await page.route('**/api/dd/live/channels*', route => {
    const ids = (new URL(route.request().url()).searchParams.get('rooms') ?? '9001,9003').split(',')
    return route.fulfill({
      json: {
        rooms: ids.map(id => ({
          id,
          name: id === '9001' ? '源头主播甲' : id === '9003' ? '源头主播丙' : '源头主播乙',
          title: id === '9001' ? '深夜歌回' : '游戏联机',
          live: true,
          playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
        })),
      },
    })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))

  await page.goto('/?samples=3')

  // Sidebar clearly separates 直播来源 and 事件与弹幕 across dedicated tabs.
  const sourcesSection = page.getByTestId('sidebar-sources-section')
  const eventsSection = page.getByTestId('sidebar-events-section')
  await expect(sourcesSection).toBeVisible()
  await expect(eventsSection).toBeHidden()
  await expect(sourcesSection.getByRole('button', { name: '配置开播自动加入' })).toBeVisible()

  // Auto-join room 9001 joins automatically; verify provenance and events workbench link carries room IDs.
  await expect(page.getByRole('article', { name: '源头主播甲', exact: true })).toBeVisible()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(eventsSection).toBeVisible()
  await expect(eventsSection.getByRole('button', { name: '配置开播自动加入' })).toHaveCount(0)
  await expect(eventsSection.getByTestId('open-events-workbench')).toHaveAttribute('href', /\?view=danmaku&mode=events&rooms=9001/)

  // Switch back to Sources tab and open independent large-grid Sources panel.
  await page.getByTestId('sidebar-tab-sources').click()
  await page.getByTestId('sidebar-open-sources-btn').click()
  const sourcesDialog = page.getByRole('dialog', { name: '直播来源' })
  await expect(sourcesDialog).toBeVisible()
  const activeGrid = sourcesDialog.getByTestId('sources-active-grid')
  await expect(activeGrid.getByTestId('source-card')).toHaveCount(4) // 3 fixtures + 1 auto-joined Bilibili room
  await expect(activeGrid.locator('[data-origin-kind="autojoin"]')).toContainText('源头主播甲')
  await expect(activeGrid.locator('[data-origin-kind="autojoin"]')).toContainText('开播自动加入')
  await expect(activeGrid.locator('[data-origin-kind="autojoin"]')).toContainText('房号 9001')

  // Switch to auto-join tab inside Sources panel and verify large-grid auto-join items.
  await sourcesDialog.getByRole('tab', { name: /开播自动加入/ }).click()
  await expect(sourcesDialog.getByTestId('autojoin-item')).toHaveCount(3)
  await sourcesDialog.getByRole('checkbox', { name: '源头主播丙' }).check()
  await sourcesDialog.getByRole('button', { name: '确认自动加入名单' }).click()
  await expect(sourcesDialog.getByText('已保存')).toBeVisible()

  // Switch to specified channels & watch tab.
  await sourcesDialog.getByRole('tab', { name: /指定频道与提醒/ }).click()
  await expect(sourcesDialog.getByRole('textbox', { name: '指定频道房号或分享链接' })).toBeVisible()
})

test('supports hovering a danmaku to copy text quickly and clicking to reveal and copy sender UID in timeline and flow views', async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('openvup-dd:theme', 'light'))
  await page.addInitScript(() => {
    const copied: string[] = []
    ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text)
        },
      },
    })
  })

  await page.route('**/api/dd/live/channels?*', route => route.fulfill({
    json: {
      rooms: [
        { id: '9001', name: '测试主播甲', title: '歌回', live: true },
        { id: '9002', name: '测试主播乙', title: '杂谈', live: true },
      ],
    },
  }))
  await page.route('**/api/dd/live/feed?*', route => {
    const now = Date.now()
    const payload = [
      'retry: 60000\n\n',
      'event: room\ndata: {"roomId":"9001","phase":"joined"}\n\n',
      'event: danmaku-batch\ndata: ' + JSON.stringify([
        { id: 'm-uid', roomId: '9001', text: '这首歌太好听啦', sender: '歌回听众', senderUid: '543210', occurredAt: now },
        { id: 'm-guest', roomId: '9001', text: '游客弹幕内容', sender: '匿***', occurredAt: now - 1000 },
      ]) + '\n\n',
    ].join('')
    return route.fulfill({ contentType: 'text/event-stream', body: payload })
  })

  // Auto-connects via ?view=danmaku&rooms=9001,9002&mode=list.
  await page.goto('/?view=danmaku&rooms=9001,9002&mode=list')

  const rowWithUid = page.getByTestId('danmaku-timeline-row').filter({ hasText: '这首歌太好听啦' })
  await expect(rowWithUid).toBeVisible()

  const timelineInk = await rowWithUid.locator('.danmaku-origin').evaluate(el => getComputedStyle(el).color)
  // Hover row and copy danmaku text directly.
  await rowWithUid.hover()
  await rowWithUid.getByRole('button', { name: '复制弹幕：这首歌太好听啦' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toContain('这首歌太好听啦')

  // Click row/UID button to show sender UID and copy UID.
  await rowWithUid.getByRole('button', { name: /查看发送者 UID 543210/ }).click()
  const detail = rowWithUid.getByTestId('danmaku-row-detail')
  await expect(detail.getByTestId('danmaku-detail-uid')).toHaveText('UID 543210')
  await detail.getByRole('button', { name: '复制发送者 UID 543210' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toContain('543210')

  // Row without UID reports clearly that Bilibili guest mode did not return UID.
  const guestRow = page.getByTestId('danmaku-timeline-row').filter({ hasText: '游客弹幕内容' })
  await guestRow.locator('.danmaku-row-main').click()
  await expect(guestRow.getByTestId('danmaku-row-detail')).toContainText('UID 未返回')

  // Switch to flow mode: hovering pauses in place, leaving flight/hover bar/inspect card resumes from the same position, and global pause composes cleanly.
  await page.getByRole('radio', { name: '滚动' }).click()
  const flowRegion = page.getByRole('region', { name: '滚动弹幕' })
  const flight = page.locator('.danmaku-flight').filter({ hasText: '这首歌太好听啦' }).first()
  await expect(flight).toBeVisible()
  await expect.poll(async () => {
    const flowBox = await flowRegion.boundingBox()
    const box = await flight.boundingBox()
    if (!flowBox || !box) return false
    return box.x < flowBox.x + flowBox.width - 80 && box.x > flowBox.x + 120
  }).toBe(true)

  const moveOntoFlight = async () => {
    const flowBox = (await flowRegion.boundingBox())!
    const box = (await flight.boundingBox())!
    const visibleLeft = Math.max(flowBox.x + 8, box.x + 8)
    const visibleRight = Math.min(flowBox.x + flowBox.width - 8, box.x + box.width - 8)
    await page.mouse.move((visibleLeft + visibleRight) / 2, box.y + box.height / 2)
  }

  await moveOntoFlight()
  await expect(flight).toHaveAttribute('data-held', 'true')
  const hoverBar = page.getByTestId('danmaku-hover-bar')
  await expect(hoverBar).toBeVisible()
  const heldBox = (await flight.boundingBox())!

  // Move pointer onto hover bar: flight stays held in place.
  const barBox = (await hoverBar.boundingBox())!
  await page.mouse.move(barBox.x + barBox.width / 2, barBox.y + barBox.height / 2)
  await expect(flight).toHaveAttribute('data-held', 'true')

  // Leave hover bar into empty flow canvas and keep moving pointer: timer must not reset forever, and flight resumes leftward from its held position (not restarted on the right).
  const flowBox = (await flowRegion.boundingBox())!
  const blankY = flowBox.y + flowBox.height - 20
  for (let step = 0; step < 6; step++) {
    await page.mouse.move(flowBox.x + 24 + step * 12, blankY)
    await page.waitForTimeout(45)
  }
  await expect(flight).not.toHaveAttribute('data-held', 'true')
  await expect(hoverBar).toHaveCount(0)
  await expect.poll(async () => (await flight.boundingBox())?.x ?? Infinity).toBeLessThan(heldBox.x - 10)
  const resumedBox = (await flight.boundingBox())!
  expect(resumedBox.x).toBeLessThan(heldBox.x)

  // Re-hover and open inspect card via hover bar, verify UID + copy, then close inspect card and verify in-place resume.
  await moveOntoFlight()
  await expect(flight).toHaveAttribute('data-held', 'true')
  await expect(hoverBar).toBeVisible()
  await hoverBar.getByRole('button', { name: /查看发送者 UID 543210/ }).click()
  const inspectCard = page.getByTestId('danmaku-inspect-card')
  await expect(inspectCard).toBeVisible()
  await expect(inspectCard.getByTestId('danmaku-inspect-uid')).toHaveText('UID 543210')
  const sourceInk = await inspectCard.locator('.danmaku-inspect-room').evaluate(el => getComputedStyle(el).color)
  expect(sourceInk).toBe(timelineInk)
  await testInfo.attach('inspect-light', { body: await inspectCard.screenshot(), contentType: 'image/png' })
  await inspectCard.getByRole('button', { name: '复制弹幕' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.filter(t => t === '这首歌太好听啦').length)).toBeGreaterThanOrEqual(2)
  const inspectedBox = (await flight.boundingBox())!

  // Compose with global pause: global pause -> global resume while inspect card is open keeps the inspected flight held.
  await page.getByRole('button', { name: '暂停滚动' }).press('Space')
  await expect(inspectCard).toBeVisible()
  await expect(flight).toHaveAttribute('data-held', 'true')
  await page.getByRole('button', { name: '继续滚动' }).press('Space')
  await expect(inspectCard).toBeVisible()
  await expect(flight).toHaveAttribute('data-held', 'true')
  await page.waitForTimeout(160)
  expect(Math.abs(((await flight.boundingBox())!.x) - inspectedBox.x)).toBeLessThan(2)

  // Closing inspect card resumes from the exact held position.
  await inspectCard.getByRole('button', { name: '关闭弹幕详情' }).click()
  await expect(inspectCard).toHaveCount(0)
  await expect(flight).not.toHaveAttribute('data-held', 'true')
  await expect.poll(async () => (await flight.boundingBox())?.x ?? Infinity).toBeLessThan(inspectedBox.x - 10)

  // Leaving a hovered flight while global pause is active must keep it paused until global resume.
  await moveOntoFlight()
  await expect(flight).toHaveAttribute('data-held', 'true')
  await page.getByRole('button', { name: '暂停滚动' }).click()
  const globalPausedBox = (await flight.boundingBox())!
  await page.mouse.move(flowBox.x + 24, blankY)
  await expect(flight).not.toHaveAttribute('data-held', 'true')
  await page.waitForTimeout(220)
  expect(Math.abs(((await flight.boundingBox())!.x) - globalPausedBox.x)).toBeLessThan(2)
  await page.getByRole('button', { name: '继续滚动' }).click()
  await expect.poll(async () => (await flight.boundingBox())?.x ?? Infinity).toBeLessThan(globalPausedBox.x - 10)
})

test('renders the 3-column DD Event Machine with high-value swimlane, compound search, ±30s context, and UID cross-room footprint', async ({ page }) => {
  await page.addInitScript(() => {
    const copied: string[] = []
    ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text)
        },
      },
    })
  })

  // Keep all four events and the marker in one complete 10s interval,
  // including when the test starts just after a real clock boundary.
  const bucketStartAt = Math.floor(Date.now() / 10_000) * 10_000 - 10_000
  const now = bucketStartAt + 5000
  const sampleEvents = [
    {
      seq: 4,
      id: 'sc:9001:501',
      roomId: '9001',
      roomSessionId: '9001:s1',
      occurredAt: now - 1000,
      kind: 'superchat',
      tier: 'S',
      amountRmb: 500,
      isPaid: true,
      sender: '跨房金主',
      senderUid: '40086',
      text: '五百元醒目留言高能',
    },
    {
      seq: 3,
      id: 'ev:3',
      roomId: '9002',
      roomSessionId: '9002:s1',
      occurredAt: now - 2000,
      kind: 'guard',
      tier: 'A',
      amountRmb: 198,
      isPaid: true,
      guardLevel: 3,
      giftName: '舰长',
      quantity: 1,
      sender: '跨房金主',
      senderUid: '40086',
      text: '开通 舰长 ×1',
    },
    {
      seq: 2,
      id: 'ev:2',
      roomId: '9001',
      roomSessionId: '9001:s1',
      occurredAt: now - 3000,
      kind: 'danmaku',
      tier: 'C',
      amountRmb: 0,
      isPaid: false,
      sender: '普通观众A',
      senderUid: '9007199254740993',
      text: '这首安可曲绝了',
      guardLevel: 3,
      medal: { name: '安可', level: 22 },
    },
    {
      seq: 1,
      id: 'ev:1',
      roomId: '9001',
      roomSessionId: '9001:s1',
      occurredAt: now - 4000,
      kind: 'gift',
      tier: 'C',
      amountRmb: 0,
      isPaid: false,
      giftName: '辣条',
      quantity: 2,
      sender: '路人B',
      senderUid: '20086',
      text: '送出 辣条 ×2',
    },
  ]

  await page.route('**/api/dd/live/channels?*', route => route.fulfill({
    json: {
      rooms: [
        { id: '9001', name: '歌回主播甲', title: '深夜歌回', live: true },
        { id: '9002', name: '杂谈主播乙', title: '联动杂谈', live: true },
      ],
    },
  }))

  await page.route('**/api/dd/live/engine/stream?*', route => {
    const snapshot = {
      latestSeq: 4,
      recentHighValue: sampleEvents.slice(0, 2),
      recentByRoom: {
        '9001': [sampleEvents[0], sampleEvents[2], sampleEvents[3]],
        '9002': [sampleEvents[1]],
      },
      energy: {
        '9001': [{ roomId: '9001', bucketStartAt, danmakuCount: 15, paidAmountRmb: 500, paidCount: 1, peakTier: 'S' }],
        '9002': [{ roomId: '9002', bucketStartAt, danmakuCount: 8, paidAmountRmb: 198, paidCount: 1, peakTier: 'A' }],
      },
      markers: [
        {
          id: 'mk:sample-1',
          roomId: '9001',
          roomSessionId: '9001:s1',
          occurredAt: now - 1000,
          createdAt: now - 1000,
          label: '五百元高能醒目留言',
          triggerEvent: {
            seq: 4,
            kind: 'superchat',
            tier: 'S',
            amountRmb: 500,
            sender: '跨房金主',
            senderUid: '40086',
            text: '五百元醒目留言高能',
          },
        },
      ],
      states: {
        '9001': { roomId: '9001', phase: 'joined' },
        '9002': { roomId: '9002', phase: 'joined' },
      },
    }
    return route.fulfill({
      contentType: 'text/event-stream',
      body: `retry: 60000\n\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
    })
  })

  await page.route('**/api/dd/live/engine/search?*', route => {
    const params = new URL(route.request().url()).searchParams
    const q = (params.get('q') ?? '').toLowerCase()
    const kinds = params.get('kinds')?.split(',') ?? []
    const min = params.get('minAmount') ? Number(params.get('minAmount')) : 0
    const filtered = sampleEvents.filter(ev => {
      if (kinds.length && !kinds.includes(ev.kind)) return false
      if (min > 0 && ev.amountRmb < min) return false
      if (q && !`${ev.text} ${ev.sender} ${ev.senderUid}`.toLowerCase().includes(q)) return false
      return true
    })
    return route.fulfill({
      json: { items: filtered, totalMatched: filtered.length, hasMore: false },
    })
  })

  await page.route('**/api/dd/live/engine/uid/40086*', route => route.fulfill({
    json: {
      found: true,
      footprint: {
        uid: '40086',
        names: ['跨房金主'],
        firstSeenAt: now - 2000,
        lastSeenAt: now - 1000,
        totalAmountRmb: 698,
        totalDanmakuCount: 0,
        guardLevel: 3,
        rooms: [
          { roomId: '9001', firstSeenAt: now - 1000, lastSeenAt: now - 1000, danmakuCount: 0, paidAmountRmb: 500, entryCount: 1 },
          { roomId: '9002', firstSeenAt: now - 2000, lastSeenAt: now - 2000, danmakuCount: 0, paidAmountRmb: 198, entryCount: 1 },
        ],
        recentEvents: sampleEvents.slice(0, 2),
      },
    },
  }))

  await page.route('**/api/dd/live/engine/context?*', route => route.fulfill({
    json: {
      roomId: '9001',
      anchorAt: now - 1000,
      anchorSeq: 4,
      windowStartAt: now - 31000,
      windowEndAt: now + 29000,
      items: [sampleEvents[2], sampleEvents[0]],
    },
  }))

  // Opening ?view=danmaku WITHOUT &mode=events lands directly in the 3-column DD Event Machine (no legacy 3-tab switcher).
  await page.goto('/?view=danmaku&rooms=9001,9002')

  const machine = page.getByTestId('dd-event-machine')
  await expect(machine).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: '弹幕显示方式' })).toHaveCount(0)
  await expect(machine.getByTestId('dd-matrix-room')).toHaveCount(2)
  await expect(machine.getByTestId('dd-matrix-mini-heatmap')).toHaveCount(2)
  await expect(machine.getByTestId('dd-radar-chip')).toHaveCount(2)

  // Center 10s heatmap strip renders active spikes and clicks straight into ±30s context.
  const centerHeatmap = machine.getByTestId('dd-machine-heatmap')
  await expect(centerHeatmap).toBeVisible()
  const activeSlot = centerHeatmap.getByTestId('dd-machine-heat-active-slot')
  await expect(activeSlot).toHaveCount(1)
  await expect(activeSlot).toHaveAttribute('title', /弹幕 23 条.*付费 ¥698.*五百元高能醒目留言/)

  // Free gifts are folded by default for better DD readability (3 visible instead of 4).
  await expect(machine.getByTestId('dd-event-row')).toHaveCount(3)

  // Copy UID directly from an event row (including >2^53 UID) WITHOUT opening the right-side UID footprint panel first.
  const longUidRow = machine.getByTestId('dd-event-row').filter({ hasText: '这首安可曲绝了' })
  // A secondary window only gets the narrow opener, without the desktop account bridge.
  await page.evaluate(() => { window.openvupDDOpenDanmaku = async () => {} })
  await page.route('**/api/dd/live/handoff/create', route => {
    expect(route.request().postDataJSON()).toEqual({ roomId: '9001', at: now - 3000, seq: 2, roomSessionId: '9001:s1' })
    return route.fulfill({ json: { ticket: 'b'.repeat(32) } })
  })
  await page.route('**/api/dd/live/handoff/status', route => route.fulfill({ json: { status: 'exact' } }))
  await longUidRow.hover()
  await longUidRow.getByTestId('dd-handoff').click()
  await expect(page.getByTestId('dd-handoff-notice')).toContainText('已定位到原事件')
  await page.getByRole('button', { name: '关闭弹幕机定位提示' }).click()
  await longUidRow.getByTestId('dd-copy-uid-btn').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toContain('9007199254740993')

  // Clicking the center 10s heatmap spike opens ±30s context window, and LIVE returns to the live stream.
  const markerRequest = page.waitForRequest('**/api/dd/live/engine/context?*')
  await activeSlot.click()
  expect(Object.fromEntries(new URL((await markerRequest).url()).searchParams)).toMatchObject({
    roomId: '9001', at: String(now - 1000), seq: '4', windowMs: '30000',
  })
  await expect(machine.getByTestId('machine-context-banner')).toContainText('±30 秒')
  await centerHeatmap.getByRole('button', { name: '回 LIVE' }).click()
  await expect(machine.getByTestId('machine-context-banner')).toHaveCount(0)

  // Filter by 大航海 category -> hits backend search and shows 开通 舰长 ×1.
  await machine.getByRole('tab', { name: '大航海' }).click()
  await expect(machine.getByTestId('dd-event-row')).toHaveCount(1)
  await expect(machine.getByTestId('dd-event-row')).toContainText('开通 舰长 ×1')

  // Inspect UID 40086 cross-room footprint and copy UID.
  await machine.getByTestId('dd-event-row').getByRole('button', { name: '查看 UID 40086' }).click()
  const uidPanel = machine.getByTestId('uid-footprint-panel')
  await expect(uidPanel.getByTestId('uid-profile-uid')).toHaveText('UID 40086')
  await expect(uidPanel.getByTestId('uid-kpi-grid')).toContainText('¥698')
  await uidPanel.getByRole('button', { name: '复制 UID 40086' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toContain('40086')

  // A UID jump into room 9001 must not read or change the active live filter's 9002 settings.
  const secondRoom = machine.locator('[data-room-id="9002"] .dd-matrix-room-main')
  await secondRoom.click()
  const colors = machine.getByRole('checkbox', { name: '弹幕字体颜色' })
  const medals = machine.getByRole('checkbox', { name: '显示粉丝牌' })
  await medals.check()
  await uidPanel.getByRole('button', { name: '±30s 上下文' }).first().click()
  await expect(machine.getByTestId('machine-context-banner')).toContainText('歌回主播甲')
  await expect(medals).not.toBeChecked()
  await colors.check()
  await expect(longUidRow.getByText('这首安可曲绝了')).toHaveCSS('color', 'rgb(105, 173, 255)')
  await machine.getByRole('button', { name: '返回实时检索流' }).click()
  await expect(medals).toBeChecked()
  await expect(colors).not.toBeChecked()
  const overrides = await page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!).roomOverrides)
  expect(overrides['9001']).toEqual({ guardColors: true })
  expect(overrides['9002']).toEqual({ showMedal: true })
  await secondRoom.click()

  // Right-column Markers tab supports copying a structured timestamped marker list.
  await machine.getByRole('tab', { name: /打点箱/ }).click()
  await machine.getByTestId('dd-copy-markers-btn').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.some(t => t.includes('歌回主播甲') && t.includes('五百元高能醒目留言')))).toBe(true)

  // Reset category to 全部, search keyword 安可曲, and jump to ±30s context.
  await machine.getByRole('tab', { name: '全部' }).click()
  await machine.getByTestId('dd-machine-search-input').fill('安可曲')
  await expect(machine.getByTestId('dd-event-row')).toHaveCount(1)
  await expect(machine.getByTestId('dd-event-row')).toContainText('这首安可曲绝了')

  await machine.getByTestId('dd-event-row').getByRole('button', { name: '±30s' }).click()
  await expect(machine.getByTestId('machine-context-banner')).toContainText('±30 秒')
  await expect(machine.getByTestId('dd-event-row')).toHaveCount(2)
})

test('resumes hovered watch-desk overlay danmaku in place after pointer leaves to top bar', async ({ page }) => {
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: {
      rooms: [{
        id: '9001',
        name: '观看台主播甲',
        title: '深夜歌回',
        live: true,
        playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
      }],
    },
  }))
  await page.route('**/api/dd/live/feed?*', route => {
    const now = Date.now()
    const payload = [
      'retry: 60000\n\n',
      'event: room\ndata: {"roomId":"9001","phase":"joined"}\n\n',
      'event: danmaku-batch\ndata: ' + JSON.stringify([
        { id: 'm-overlay', roomId: '9001', text: '观看台悬浮恢复测试', sender: '观看台观众', senderUid: '112233', occurredAt: now },
      ]) + '\n\n',
    ].join('')
    return route.fulfill({ contentType: 'text/event-stream', body: payload })
  })

  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByRole('article', { name: '观看台主播甲', exact: true })).toBeVisible()

  const overlay = page.locator('.danmaku-flow-overlay').first()
  const flight = overlay.locator('.danmaku-flight').filter({ hasText: '观看台悬浮恢复测试' }).first()
  await expect(flight).toBeVisible()
  await expect.poll(async () => {
    const overlayBox = await overlay.boundingBox()
    const box = await flight.boundingBox()
    if (!overlayBox || !box) return false
    return box.x < overlayBox.x + overlayBox.width - 80 && box.x > overlayBox.x + 80
  }).toBe(true)

  const overlayBox = (await overlay.boundingBox())!
  const beforeHoverBox = (await flight.boundingBox())!
  const visibleLeft = Math.max(overlayBox.x + 8, beforeHoverBox.x + 8)
  const visibleRight = Math.min(overlayBox.x + overlayBox.width - 8, beforeHoverBox.x + beforeHoverBox.width - 8)
  await page.mouse.move((visibleLeft + visibleRight) / 2, beforeHoverBox.y + beforeHoverBox.height / 2)

  await expect(flight).toHaveAttribute('data-held', 'true')
  const hoverBar = overlay.getByTestId('danmaku-hover-bar')
  await expect(hoverBar).toBeVisible()
  const heldBox = (await flight.boundingBox())!

  await page.mouse.move(24, 24)
  await expect(flight).not.toHaveAttribute('data-held', 'true')
  await expect(hoverBar).toHaveCount(0)
  await expect.poll(async () => (await flight.boundingBox())?.x ?? Infinity).toBeLessThan(heldBox.x - 10)
})

test('the secondary window switches between events and classic live feeds with the same rooms and last reading mode', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const rooms = ['9001', '9002'].map(id => ({ id, name: '测试主播' + id, title: '杂谈', live: true }))
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({ json: { rooms } }))
  const feeds: string[] = []
  await page.route('**/api/dd/live/feed?*', route => {
    feeds.push(new URL(route.request().url()).searchParams.get('rooms') ?? '')
    const item = { id: 'dm-' + feeds.length, roomId: '9001', text: '回到经典墙', occurredAt: Date.now() }
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\nevent: danmaku\ndata: ' + JSON.stringify(item) + '\n\n' })
  })
  await page.goto('/?view=danmaku&rooms=9001,9002&follow=0')
  const matrix = page.getByTestId('dd-matrix-room')
  await expect(matrix).toHaveCount(2)
  expect(feeds).toHaveLength(0)
  const classic = page.getByRole('button', { name: '经典弹幕墙' })
  await classic.click()
  await expect(page.getByRole('radio', { name: '列表', exact: true })).toBeChecked()
  await expect(page.getByTestId('danmaku-timeline-row').filter({ hasText: '回到经典墙' })).toBeVisible()
  const flow = page.getByRole('radio', { name: '滚动', exact: true })
  await flow.click()
  await page.getByRole('button', { name: '三栏事件机' }).click()
  await expect(matrix).toHaveCount(2)
  await classic.click()
  await expect(flow).toBeChecked()
  await expect.poll(() => feeds).toEqual(['9001,9002', '9001,9002'])
})
