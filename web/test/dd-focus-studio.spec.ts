import { expect, test } from '@playwright/test'

test('Studio finds a blind-box gift by face value and counts only its paid amount', async ({ page }) => {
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
  await page.getByRole('button', { name: '工坊检视 盲盒测试台' }).click()
  await page.getByTestId('studio-tab-focus').click()
  await page.getByTestId('studio-focus-min-500').click()
  const row = page.getByTestId('studio-event-row').filter({ hasText: '送出 浪漫城堡 ×1' })
  await expect(row).toBeVisible()
  await expect(row.getByText('礼物 面值 ¥2,233 · 计入 ¥15', { exact: true })).toBeVisible()

  await page.getByTestId('studio-tab-stats').click()
  const stats = page.getByTestId('studio-stats-panel')
  const revenue = stats.getByText('本场估算营收', { exact: true }).locator('..')
  await expect(revenue.getByText('¥15', { exact: true })).toBeVisible()
  await expect(stats.getByText('礼物 ¥15', { exact: true })).toBeVisible()
  await expect(stats).not.toContainText(/2,?233/)
})

test('morphs Wall Mode into Studio Mode via RoomPulseBadge without remounting <video>, supports [ ] switching, M markers, and Spotlight search', async ({ page }) => {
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
  const now = Date.now()
  const bigScEvent = {
    seq: 110,
    id: 'sc:9002:8801',
    roomId: '9002',
    roomSessionId: '9002:s1',
    occurredAt: now - 2000,
    kind: 'superchat',
    tier: 'S',
    amountRmb: 500,
    isPaid: true,
    sender: '舞台DD大佬',
    senderUid: '3829104',
    text: '五百元高能醒目留言测试',
  }
  const beforeChat = {
    seq: 109,
    id: 'ev:109',
    roomId: '9002',
    roomSessionId: '9002:s1',
    occurredAt: now - 8000,
    kind: 'danmaku',
    tier: 'C',
    amountRmb: 0,
    isPaid: false,
    sender: '前排听众',
    senderUid: '10099',
    text: '前排高潮铺垫弹幕',
  }
  const backlog = Array.from({ length: 108 }, (_, index) => ({
    ...beforeChat,
    seq: 108 - index,
    id: `ev:${108 - index}`,
    occurredAt: now - (index + 60) * 1000,
    text: `历史弹幕 ${index + 1}` + (index % 3 === 0 ? '这条弹幕需要换行，工坊仍应完整显示正文。'.repeat(4) : ''),
  }))

  let createdMarkers: unknown[] = []

  await page.route('**/api/dd/live/directory*', route => route.fulfill({
    json: {
      rooms: [
        { id: '9001', name: '录音室主播', title: '歌回现场', live: true },
        { id: '9002', name: '舞台主播', title: '高能舞台', live: true },
      ],
    },
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: {
      rooms: [
        {
          id: '9001',
          name: '录音室主播',
          title: '歌回现场',
          live: true,
          playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
        },
        {
          id: '9002',
          name: '舞台主播',
          title: '高能舞台',
          live: true,
          playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8',
        },
      ],
    },
  }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\nevent: room\ndata: {"roomId":"9001","phase":"joined"}\n\nevent: room\ndata: {"roomId":"9002","phase":"joined"}\n\n'
      + 'event: superchat\ndata: ' + JSON.stringify({
        ...bigScEvent, amount: bigScEvent.amountRmb, durationSec: 300, expiresAt: now + 298_000,
      }) + '\n\n',
  }))

  await page.route('**/api/dd/live/engine/stream?*', route => {
    const snapshot = {
      latestSeq: beforeChat.seq,
      recentHighValue: [],
      recentByRoom: { '9002': [beforeChat, ...backlog] },
      energy: {
        '9002': [{
          roomId: '9002',
          bucketStartAt: Math.floor(now / 10000) * 10000,
          danmakuCount: 22,
          paidAmountRmb: 500,
          paidCount: 1,
          peakTier: 'S',
        }],
      },
      markers: createdMarkers,
      states: {
        '9001': { roomId: '9001', phase: 'joined' },
        '9002': { roomId: '9002', phase: 'joined' },
      },
    }
    const body = [
      'retry: 60000\n\n',
      `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
      `event: events\ndata: ${JSON.stringify([bigScEvent])}\n\n`,
    ].join('')
    return route.fulfill({ contentType: 'text/event-stream', body })
  })

  await page.route('**/api/dd/live/engine/room-stats?*', route => route.fulfill({
    json: {
      roomId: '9002',
      observedSinceAt: now - 3600_000,
      title: '高能舞台歌回',
      areaName: '虚拟主播 / 唱歌',
      titleChangeCount: 1,
      onlineCount: 4812,
      watchedCount: 124500,
      watchedText: '12.4万看过',
      likeCount: 186000,
      fansCount: 942128,
      fansDelta: 128,
      totalEvents: 2,
      totalDanmaku: 1,
      activeSpeakers: 1,
      paidCount: 1,
      paidTotalRmb: 500,
      scRmb: 500,
      scCount: 1,
      guardRmb: 0,
      guardCount: 0,
      giftRmb: 0,
      giftCount: 0,
      topPaid: [{ uid: '3829104', name: '舞台DD大佬', value: 500 }],
      topChatters: [{ uid: '10099', name: '前排听众', value: 1 }],
    },
  }))

  await page.route('**/api/dd/live/engine/context?*', route => route.fulfill({
    json: {
      roomId: '9002',
      anchorAt: bigScEvent.occurredAt,
      anchorSeq: bigScEvent.seq,
      windowStartAt: bigScEvent.occurredAt - 30000,
      windowEndAt: bigScEvent.occurredAt + 30000,
      items: [beforeChat, bigScEvent],
    },
  }))

  await page.route('**/api/dd/live/engine/search?*', route => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? ''
    const matched = q.includes('100') || q.includes('3829104') || q.includes('五百元')
      ? [bigScEvent]
      : [bigScEvent, beforeChat]
    return route.fulfill({
      json: { items: matched, totalMatched: matched.length, hasMore: false },
    })
  })

  await page.route('**/api/dd/live/engine/uid/3829104*', route => route.fulfill({
    json: {
      found: true,
      footprint: {
        uid: '3829104',
        names: ['舞台DD大佬'],
        firstSeenAt: now - 10000,
        lastSeenAt: now - 2000,
        totalAmountRmb: 500,
        totalDanmakuCount: 3,
        rooms: [{
          roomId: '9002',
          firstSeenAt: now - 10000,
          lastSeenAt: now - 2000,
          danmakuCount: 3,
          paidAmountRmb: 500,
          entryCount: 1,
        }],
        recentEvents: [bigScEvent],
      },
    },
  }))

  await page.route('**/api/dd/live/engine/markers*', async route => {
    if (route.request().method() === 'POST') {
      const marker = {
        id: 'mk:test-1',
        roomId: '9002',
        roomSessionId: '9002:s1',
        occurredAt: now,
        createdAt: now,
        label: '高光打点 · 舞台主播',
      }
      createdMarkers = [marker]
      return route.fulfill({ status: 201, json: { marker } })
    }
    return route.fulfill({ json: { markers: createdMarkers } })
  })

  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const stageTile = page.getByRole('article', { name: '舞台主播', exact: true })
  await expect(stageTile).toBeVisible()

  // Tag the underlying <video> DOM element in Wall Mode before entering Studio Mode.
  const taggedOk = await page.evaluate(() => {
    const slot = document.querySelector('.pane-slot[data-slot-id="bili-9002"] video')
    if (!slot) return false
    ;(window as unknown as { __stageVideoNode?: Element }).__stageVideoNode = slot
    return true
  })
  expect(taggedOk).toBe(true)

  // SC pulses are opt-in. Hiding the badge must not acknowledge the event.
  const pulseBadge = stageTile.getByTestId('room-pulse-badge')
  const stack = page.getByTestId('superchat-stack')
  await expect(page.getByTestId('spotlight-unread-badge')).toHaveText('1')
  await expect(pulseBadge).toHaveCount(0)
  await expect(stack).toHaveCount(0)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('switch', { name: '显示醒目留言卡片和回溯条' }).click()
  await expect(pulseBadge).toBeVisible()
  await expect(pulseBadge).toContainText('¥500 SC')
  const opacity = page.getByRole('slider', { name: '醒目留言不透明度' })
  await opacity.fill('32')
  await expect(pulseBadge).toHaveCSS('opacity', '0.32')
  await expect(stack).toHaveCSS('opacity', '0.32')
  await opacity.fill('0')
  await expect(pulseBadge).toHaveCount(0)
  await expect(stack).toHaveCount(0)
  await opacity.fill('75')
  await expect(pulseBadge).toHaveCSS('opacity', '0.75')
  await expect(stack).toHaveCSS('opacity', '0.75')
  await expect(page.getByTestId('spotlight-unread-badge')).toHaveText('1')

  // Click the pulse badge -> morphs into Studio Mode anchored to ±30s context WITHOUT remounting <video>!
  await pulseBadge.getByRole('button', { name: /高能提醒/ }).click()
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(page.getByTestId('studio-topbar')).toBeVisible()
  await page.getByTestId('topbar-more-btn').click()
  await expect(page.getByTestId('studio-open-subscreen-link')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('studio-timeline-bar')).toBeVisible()
  await expect(page.locator('[data-slot="dvr-clip-controls"]')).toBeVisible()
  await expect(page.getByTestId('studio-context-banner')).toContainText('±30s')
  await expect(page.getByTestId('studio-event-row')).toHaveCount(2)

  // Click sender name/ID -> copies UID directly; click copy button -> copies event content.
  const scRow = page.getByTestId('studio-event-row').filter({ hasText: '五百元高能醒目留言测试' })
  await expect(scRow).toHaveAttribute('data-card-model', 'L')
  await expect(scRow).not.toHaveCSS('background-image', /radial-gradient/)
  await scRow.getByTestId('studio-copy-uid-btn').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toContain('3829104')
  await scRow.getByTestId('studio-copy-text-btn').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts)).toContain('五百元高能醒目留言测试')

  // Switch to Focus Filter tab (3x2 machined detent rail + 4-step amount rail)
  await page.getByTestId('studio-tab-focus').click()
  await expect(page.getByTestId('studio-focus-tray')).toBeVisible()
  await page.getByTestId('studio-focus-cat-sc').click()
  await page.getByTestId('studio-focus-min-500').click()
  await expect(page.getByTestId('studio-event-row')).toHaveCount(1)
  await page.getByTestId('studio-focus-copy-list').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.some(t => t.includes('SC ¥500')))).toBe(true)

  // Switch to Room Stats tab and verify live KPIs from DD SDK metrics
  await page.getByTestId('studio-tab-stats').click()
  const statsPanel = page.getByTestId('studio-stats-panel')
  await expect(statsPanel).toBeVisible()
  await expect(statsPanel).toContainText('4,812')
  await expect(statsPanel).toContainText('¥500')
  await expect(statsPanel).toContainText('粉丝 +128')

  // Switch back to All Events and verify clicking circular avatar opens UID Footprint drawer
  await page.getByTestId('studio-tab-all').click()
  await scRow.getByTestId('studio-avatar-btn').click()
  await expect(page.getByTestId('studio-uid-drawer')).toContainText('UID 3829104')
  await page.getByTestId('studio-uid-drawer').getByRole('button', { name: '关闭 UID 轨迹画像' }).click()

  const sameInStudio = await page.evaluate(() => {
    const current = document.querySelector('.pane-slot[data-studio-active="true"] video')
    return current === (window as unknown as { __stageVideoNode?: Element }).__stageVideoNode
  })
  expect(sameInStudio).toBe(true)

  // Press 'M' to record a quick timeline marker while in Studio Mode.
  await page.keyboard.press('m')
  await expect(page.getByTestId('dd-marker-toast')).toContainText('已记录高光打点')

  // Verify Heatmap Anchor Bar: 15m/30m/60m span switch, hover preview card, ±30s anchor window, marker popover & copy, and Option 3 ghost LIVE toggle.
  await expect(page.getByTestId('studio-timeline-anchor-window')).toBeVisible()
  await page.getByTestId('studio-timeline-span-30').click()
  await expect(page.getByTestId('studio-timeline-span-30')).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('studio-timeline-span-15').click()

  const trackBox = await page.getByTestId('studio-heatmap-track').boundingBox()
  expect(trackBox).not.toBeNull()
  await page.mouse.move(trackBox!.x + trackBox!.width * 0.92, trackBox!.y + trackBox!.height * 0.5)
  await expect(page.getByTestId('studio-timeline-hover-card')).toBeVisible()
  await expect(page.getByTestId('studio-timeline-hover-card')).toContainText('条/分')

  // Open floating marker popover from Option 3 minimal count button, export markers, and verify Escape closes ONLY the popover (stays in Studio Mode!)
  await expect(page.getByTestId('studio-timeline-marker-count')).toHaveText('1')
  await page.getByTestId('studio-timeline-marker-count').click()
  await expect(page.getByTestId('studio-marker-popover')).toBeVisible()
  await page.getByTestId('studio-marker-copy-all').click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.some(t => t.includes('高光打点')))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('studio-marker-popover')).toHaveCount(0)
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')

  // Click Option 3 inverted '回 LIVE' button to release ±30s anchor back to LIVE
  await expect(page.getByTestId('studio-timeline-live-btn')).toContainText('回 LIVE')
  await page.getByTestId('studio-timeline-live-btn').click()
  await expect(page.getByTestId('studio-timeline-live-btn')).toContainText('LIVE')
  await expect(page.getByTestId('studio-context-banner')).toHaveCount(0)

  const liveCards = page.getByTestId('studio-events-list').getByTestId('studio-event-row')
  await expect(liveCards).toHaveCount(110)
  const clippedCards = await liveCards.evaluateAll(cards =>
    cards.filter(card => card.scrollHeight > card.clientHeight + 1).length,
  )
  expect(clippedCards, 'Studio event cards with clipped content').toBe(0)
  const oldestCard = liveCards.getByText(backlog.at(-1)!.text, { exact: true })
  await oldestCard.evaluate(card => card.scrollIntoView({ block: 'end' }))
  await expect(oldestCard).toBeInViewport({ ratio: 0.95 })

  // Bracket '[' switches Studio Mode to the sibling room (录音室主播), ']' switches back.
  await page.keyboard.press('[')
  await expect(page.getByTestId('studio-topbar').getByRole('tab', { selected: true })).toContainText('录音室主播')
  await page.keyboard.press(']')
  await expect(page.getByTestId('studio-topbar').getByRole('tab', { selected: true })).toContainText('舞台主播')

  // Press Escape -> exits back to Wall Mode while preserving the exact same <video> DOM node!
  await page.keyboard.press('Escape')
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  const sameAfterExit = await page.evaluate(() => {
    const current = document.querySelector('.pane-slot[data-slot-id="bili-9002"] video')
    return current === (window as unknown as { __stageVideoNode?: Element }).__stageVideoNode
  })
  expect(sameAfterExit).toBe(true)

  // Topbar '单房工坊' button toggles Wall Mode ⇄ Studio Mode directly without remounting <video>.
  const topbarStudioBtn = page.getByTestId('topbar-studio-btn')
  await expect(topbarStudioBtn).toHaveAttribute('aria-pressed', 'false')
  await topbarStudioBtn.click()
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(topbarStudioBtn).toHaveAttribute('aria-pressed', 'true')
  await topbarStudioBtn.click()
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'wall')

  // Open Global Spotlight via platform shortcut (Control+k on Linux/Win or single-key 'k' anywhere outside inputs).
  await page.keyboard.press('k')
  const spotlight = page.getByTestId('dd-spotlight-body')
  await expect(spotlight).toBeVisible()
  await spotlight.getByTestId('dd-spotlight-input').fill('3829104')
  await expect(spotlight.getByTestId('spotlight-item-uid')).toContainText('舞台DD大佬')
  await expect(spotlight.getByTestId('spotlight-item-uid')).toContainText('¥500')

  // Activate UID result -> opens Studio Mode with UID Footprint drawer expanded!
  await spotlight.getByTestId('spotlight-item-uid').click()
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(page.getByTestId('studio-uid-drawer')).toContainText('UID 3829104')

  // Narrow / portrait viewport (<960px) preserves non-collapsed Studio video stage height and exact <video> node.
  await page.setViewportSize({ width: 820, height: 1080 })
  const portraitVideoBox = await page.locator('.pane-slot[data-studio-active="true"] .tile-video').boundingBox()
  expect(portraitVideoBox).not.toBeNull()
  expect(portraitVideoBox!.height).toBeGreaterThan(150)
})

test('synchronizes active rooms, focus, and Studio Mode bi-directionally between Main Workbench and Secondary Event Machine via BroadcastChannel', async ({ context }) => {
  const mainPage = await context.newPage()
  const subPage = await context.newPage()

  const mockRoutes = async (target: typeof mainPage) => {
    await target.route('**/api/dd/live/directory*', route => route.fulfill({
      json: {
        rooms: [
          { id: '9001', name: '联动一号房', title: '主视角', live: true },
          { id: '9002', name: '联动二号房', title: '副视角', live: true },
        ],
      },
    }))
    await target.route('**/api/dd/live/channels*', route => route.fulfill({
      json: {
        rooms: [
          { id: '9001', name: '联动一号房', title: '主视角', live: true, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' },
          { id: '9002', name: '联动二号房', title: '副视角', live: true, playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8' },
        ],
      },
    }))
    await target.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
    await target.route('**/api/dd/live/feed?*', route => route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 60000\n\n',
    }))
    await target.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
      contentType: 'text/event-stream',
      body: 'retry: 60000\n\nevent: snapshot\ndata: {"latestSeq":0,"recentHighValue":[],"recentByRoom":{},"energy":{},"markers":[],"states":{}}\n\n',
    }))
  }

  await mockRoutes(mainPage)
  await mockRoutes(subPage)

  await mainPage.goto('/?samples=3')
  await mainPage.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(mainPage.getByRole('article', { name: '联动二号房', exact: true })).toBeVisible()

  // Open Secondary Event Machine via bare ?view=danmaku (no &mode=events, no ?rooms=) -> lands in 3-column machine & auto-syncs rooms from mainPage!
  await subPage.goto('/?view=danmaku')
  await expect(subPage.getByRole('radiogroup', { name: '弹幕显示方式' })).toHaveCount(0)
  await expect(subPage.getByTestId('dd-matrix-room')).toHaveCount(2)
  await expect(subPage.getByTestId('dd-matrix-room').filter({ hasText: '联动二号房' })).toBeVisible()

  // Click '工坊' on 联动二号房 in Secondary Screen -> drives Main Workbench into Studio Mode on 联动二号房!
  await subPage.getByRole('button', { name: '主屏工坊打开 联动二号房' }).click()
  await expect(mainPage.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(mainPage.getByTestId('studio-topbar').getByRole('tab', { selected: true })).toContainText('联动二号房')
  await expect(subPage.getByTestId('dd-matrix-room').filter({ hasText: '联动二号房' })).toContainText('主工坊')
  await expect(subPage.getByTestId('dd-main-studio-strip')).toContainText('联动二号房')

  // Click '回巡航墙' from Secondary Screen -> drives Main Workbench back to Wall Mode!
  await subPage.getByTestId('dd-exit-main-studio-btn').click()
  await expect(mainPage.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  await expect(subPage.getByTestId('dd-main-studio-strip')).toHaveCount(0)

  // Scoped secondary screen (?rooms=9002&follow=0, e.g. collaboration group link) stays scoped and is NOT overwritten by mainPage rooms-sync!
  const scopedPage = await context.newPage()
  await mockRoutes(scopedPage)
  await scopedPage.goto('/?view=danmaku&rooms=9002&follow=0')
  await expect(scopedPage.getByTestId('dd-matrix-room')).toHaveCount(1)
  await expect(scopedPage.getByTestId('dd-matrix-room')).toContainText('联动二号房')
  await scopedPage.close()
})

test('title synchronization updates an open Studio and the footer without replacing the live player', async ({ page }) => {
  const room = { id: '1741667419', name: '十六萤Izayoi', title: '16家今天中午的饭', live: true }
  const title = '1616我们喜浣你'
  let reads = 0
  await page.route('**/api/dd/live/channels*', route => {
    reads++
    return route.fulfill({ json: { rooms: [{ ...room, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' }] } })
  })
  await page.route('**/api/dd/live/directory*', route => route.fulfill({ json: { rooms: [room] } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/{feed,entries}?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/engine/room-stats?*', route => route.fulfill({ status: 503, json: {} }))
  // Hold the stream until Studio is already open. Both the event and the
  // room stats must arrive through the existing connection.
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  const now = Date.now()
  const change = {
    id: 'ev:1', seq: 1, kind: 'room', tier: 'C', roomId: room.id, roomSessionId: room.id + ':s1',
    occurredAt: now, text: '标题更新：' + room.title + ' → ' + title, amountRmb: 0, isPaid: false,
    titleChange: { previous: room.title, title, source: 'push' },
  }
  const stats = {
    roomId: room.id, observedSinceAt: now, title, titleChangeCount: 1, recentTitleChanges: [change],
    totalEvents: 1, totalDanmaku: 0, activeSpeakers: 0, paidCount: 0, paidTotalRmb: 0,
    scRmb: 0, scCount: 0, guardRmb: 0, guardCount: 0, giftRmb: 0, giftCount: 0, topPaid: [], topChatters: [],
  }
  const chat = Array.from({ length: 270 }, (_, i) => ({
    id: 'ev:' + (i + 2), seq: i + 2, kind: 'danmaku', tier: 'C', roomId: room.id,
    roomSessionId: room.id + ':s1', occurredAt: now + i + 1, text: '路过' + i, amountRmb: 0, isPaid: false,
  }))
  await page.route('**/api/dd/live/engine/stream?*', async route => {
    await ready
    const replay = { latestSeq: 1, events: [change], roomStats: { [room.id]: stats } }
    await route.fulfill({ contentType: 'text/event-stream', body:
      'retry: 60000\n\nevent: replay\ndata: ' + JSON.stringify(replay) + '\n\nevent: events\ndata: ' + JSON.stringify(chat) + '\n\n' })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const tile = page.getByRole('article', { name: room.name, exact: true })
  const footer = tile.getByTestId('tile-live-title')
  await expect(footer).toHaveText(room.title)
  await tile.getByRole('button', { name: '工坊检视 ' + room.name }).click()
  await expect(page.getByTestId('studio-events-list')).toBeVisible()
  const video = tile.locator('video')
  await expect.poll(() => video.evaluate(v => (v as HTMLVideoElement).currentTime)).toBeGreaterThan(.1)
  const node = await video.elementHandle()
  const src = await video.evaluate(v => (v as HTMLVideoElement).currentSrc)
  const initialReads = reads
  release()
  await expect(footer).toHaveText(title)
  await expect(page.getByTestId('studio-events-list')).toContainText('路过269')
  const search = page.getByLabel('过滤工坊房间事件')
  await search.fill('改标题')
  const row = page.getByTestId('studio-event-row')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(change.text)
  await expect(row.getByText('改标题', { exact: true })).toBeVisible()
  await search.fill('1616')
  await expect(row).toHaveCount(1)
  await page.getByTestId('studio-tab-focus').click()
  await page.getByTestId('studio-focus-cat-retracted').click()
  await expect(row).toContainText(change.text)
  await page.getByTestId('studio-tab-stats').click()
  await expect(page.getByTestId('studio-stats-panel')).toContainText(title)
  await expect(page.getByTestId('studio-stats-panel')).toContainText('改标题 1 次')
  expect(await video.evaluate((v, old) => v === old, node)).toBe(true)
  expect(await video.evaluate(v => (v as HTMLVideoElement).currentSrc)).toBe(src)
  expect(reads).toBe(initialReads)
})
