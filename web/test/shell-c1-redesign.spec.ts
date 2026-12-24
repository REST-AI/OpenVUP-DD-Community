import { expect, test, type Page } from '@playwright/test'

const room = (page: Page, name: string) => page.getByRole('article', { name, exact: true })

async function mockBasicLiveRoutes(page: Page) {
  await page.route('**/api/dd/live/setup', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          mode: 'local',
          setup: {
            overlay: true,
            source: 'header',
            size: 22,
            opacity: 88,
            speed: 100,
            area: 75,
            density: 'normal',
            font: 'room',
            bold: false,
            outline: 'shadow',
            scaleWithScreen: true,
            showSender: false,
            showMedal: false,
            superChatInline: true,
            guardColors: true,
            merge: true,
            skip: 8,
            rooms: [],
            styles: {},
            roomOverrides: {},
            watched: {},
            highlightUids: [],
            autoJoin: [],
            autoJoinReviewed: true,
            quickJoinFollowOnly: false,
            collaborationGroups: [],
            roomAudioContent: {},
          },
        }),
      })
      return
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })
  })
  await page.route('**/api/dd/live/followings', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ anchors: [] }),
  }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/engine/room-stats?*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ roomId: '9001', observedSec: 60, titleChanges: 0, onlineCount: 100, watchedCount: 200, likesCount: 50, followersDelta: 2, revenueRmb: 0, paidEvents: 0, danmakuPerMin: 1, uniqueSenders: 1, breakdown: { superchatRmb: 0, guardRmb: 0, giftRmb: 0 }, topSpenders: [], topChatters: [], hotWords: [] }),
  }))
}

test('Plan C1 quiet single topbar: 0px focus vertical push, inline Studio strip, aggregated menus, and spatial keymaps', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await mockBasicLiveRoutes(page)
  await page.goto('/?samples=3')
  await expect(room(page, '录音室')).toBeVisible({ timeout: 15_000 })

  // 1) Topbar stays single-row 44px without horizontal overflow, and +直播源 stays quiet-glass when rooms exist.
  const topbarMetrics = await page.evaluate(() => {
    const header = document.querySelector('header.topbar.is-c1') as HTMLElement | null
    const split = document.querySelector('.c1-split-ingest') as HTMLElement | null
    return {
      present: Boolean(header),
      height: header ? Math.round(header.getBoundingClientRect().height) : 0,
      overflowX: header ? header.scrollWidth > header.clientWidth + 1 : true,
      splitAccent: split?.classList.contains('is-accent') ?? true,
    }
  })
  expect(topbarMetrics.present).toBe(true)
  expect(topbarMetrics.height).toBeLessThanOrEqual(46)
  expect(topbarMetrics.overflowX).toBe(false)
  expect(topbarMetrics.splitAccent).toBe(false)

  // 2) Single-focus pin keeps 0px vertical push on video stage (inline pill in topbar, no multi-focus island).
  const stageBefore = await page.locator('.video-wall-stage').boundingBox()
  await room(page, '录音室').dblclick()
  await expect(page.getByTestId('topbar-single-focus-pill')).toContainText('录音室')
  await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)
  const stageSingleFocus = await page.locator('.video-wall-stage').boundingBox()
  expect(stageBefore).not.toBeNull()
  expect(stageSingleFocus).not.toBeNull()
  expect(Math.abs(stageSingleFocus!.y - stageBefore!.y)).toBeLessThanOrEqual(2)
  expect(Math.abs(stageSingleFocus!.height - stageBefore!.height)).toBeLessThanOrEqual(2)

  // 3) A second pin replaces the layout picker without adding an overlay or moving the stage.
  await room(page, '舞台现场').getByRole('button', { name: /加入主焦点/ }).click()
  await expect(page.getByTestId('topbar-single-focus-pill')).toHaveCount(0)
  const pair = page.getByTestId('topbar-dual-focus')
  await expect(pair).toBeVisible()
  await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)
  await expect(page.locator('.topbar .layout-picker')).toHaveCount(0)
  await pair.getByRole('button', { name: '切换到 录音室 声音焦点' }).click()
  await expect(pair.getByRole('button', { name: '切换到 录音室 声音焦点' })).toHaveAttribute('aria-pressed', 'true')
  const more = pair.getByRole('button', { name: '双焦点更多操作' })
  await more.press('ArrowDown')
  await expect(pair.getByRole('menuitem', { name: '左右并排' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  await expect(pair.getByRole('menu')).toHaveCount(0)
  const stageMultiFocus = await page.locator('.video-wall-stage').boundingBox()
  expect(Math.abs(stageMultiFocus!.y - stageBefore!.y)).toBeLessThanOrEqual(2)

  expect(Math.abs(stageMultiFocus!.height - stageBefore!.height)).toBeLessThanOrEqual(2)

  // Esc exits multi-focus cleanly.
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)

  await expect(pair).toHaveCount(0)
  await expect(page.locator('.topbar .layout-picker')).toBeVisible()

  // 4) Studio Mode morphs inline into the single topbar (zero second stacked StudioTopBar).
  await page.getByTestId('topbar-studio-btn').click()
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(page.locator('header.topbar .studio-inline-strip[data-testid="studio-topbar"]')).toBeVisible()
  await expect(page.locator('section.wall > .studio-topbar')).toHaveCount(0)
  const activeId = await page.getByTestId('pane-board').getAttribute('data-studio-slot')
  await page.getByTestId('topbar-more-btn').click()
  await expect(page.getByTestId('topbar-more-menu')).toBeVisible()
  await page.keyboard.press(']')
  await expect(page.getByTestId('pane-board')).toHaveAttribute('data-studio-slot', activeId!)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('topbar-more-menu')).toHaveCount(0)
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await page.keyboard.press('Escape')
  await expect(page.locator('section.wall')).toHaveAttribute('data-workspace-mode', 'wall')

  // 5) Aggregated popovers (+ 直播源 ▾ & ⋯ 更多) open and close cleanly.
  await page.getByTestId('topbar-ingest-menu-btn').click()
  await expect(page.getByTestId('topbar-ingest-menu')).toBeVisible()
  await expect(page.getByTestId('topbar-ingest-menu')).toContainText('一键接入 16 路直播')
  await page.keyboard.press('1')
  await expect(page.getByTestId('pane-board')).toHaveAttribute('data-layout', 'auto')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('topbar-ingest-menu')).toHaveCount(0)

  await page.getByTestId('topbar-more-btn').click()
  await expect(page.getByTestId('topbar-more-menu')).toBeVisible()
  await expect(page.getByTestId('topbar-more-menu')).toContainText('副屏三栏弹幕事件机')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('topbar-more-menu')).toHaveCount(0)

  // 6) Spatial keymaps: digit 2 -> 4-grid, 0 -> auto, D -> danmaku toggle, L -> Sources dialog, ? -> Tutorial, Ctrl+\ -> sidebar toggle.
  await page.keyboard.press('2')
  await expect(page.getByRole('radiogroup', { name: '画面布局' }).getByRole('radio', { name: '4 格布局' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('0')
  await expect(page.getByRole('radiogroup', { name: '画面布局' }).getByRole('radio', { name: '自动布局' })).toHaveAttribute('aria-checked', 'true')

  const dmBtn = page.getByTestId('topbar-danmaku-toggle-btn')
  await expect(dmBtn).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('d')
  await expect(dmBtn).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('d')
  await expect(dmBtn).toHaveAttribute('aria-pressed', 'true')

  await page.keyboard.press('l')
  await expect(page.getByRole('dialog', { name: '直播来源' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: '直播来源' })).toHaveCount(0)

  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: '操作教程' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: '操作教程' })).toHaveCount(0)

  // Toggle sidebar via Control+\ (non-Apple Linux/Win) or Meta+\ (macOS)
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press(`${modifier}+\\`)
  await expect(page.locator('.controls')).toHaveAttribute('aria-hidden', 'true')
  await page.keyboard.press(`${modifier}+\\`)
  await expect(page.locator('.controls')).not.toHaveAttribute('aria-hidden', 'true')
})

test('4-Tab Control Cabin follows workflow order, gives hero zones dominant default height, and persists active tab', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await mockBasicLiveRoutes(page)
  await page.goto('/?samples=3')
  await expect(room(page, '录音室')).toBeVisible({ timeout: 15_000 })

  // Tab 1 (来源) is default; active rooms hero zone takes dominant share of panel height.
  const sourcesPanel = page.getByTestId('sidebar-sources-section')
  await expect(sourcesPanel).toBeVisible()
  const sourcesHeroRatio = await sourcesPanel.evaluate(el => {
    const hero = el.querySelector('.sidebar-zone.is-hero-zone') as HTMLElement | null
    return hero ? hero.getBoundingClientRect().height / el.getBoundingClientRect().height : 0
  })
  expect(sourcesHeroRatio).toBeGreaterThan(0.45)

  // Tab 2 (弹幕): core readability sliders & UID highlight are directly visible in hero zone.
  await page.getByTestId('sidebar-tab-danmaku').click()
  const danmakuPanel = page.getByTestId('sidebar-events-section')
  await expect(danmakuPanel).toBeVisible()
  await expect(danmakuPanel.getByRole('slider', { name: '弹幕字号' })).toBeVisible()
  await expect(danmakuPanel.getByRole('textbox', { name: '指定高亮 UID' })).toBeVisible()

  // Tab 3 (声音): audio mode & volume faders visible.
  await page.getByTestId('sidebar-tab-audio').click()
  const audioPanel = page.getByTestId('sidebar-audio-section')
  await expect(audioPanel).toBeVisible()
  await expect(audioPanel.getByRole('radiogroup', { name: '声音模式' })).toBeVisible()

  // Tab 4 (画质): per-room stream quality monitor is expanded by default as hero zone!
  await page.getByTestId('sidebar-tab-quality').click()
  const qualityPanel = page.getByTestId('sidebar-quality-section')
  await expect(qualityPanel).toBeVisible()
  await expect(qualityPanel.getByTestId('quality-rooms-hero')).toBeVisible()
  await expect(qualityPanel.getByRole('list', { name: '逐房间画质列表' })).toBeVisible()

  // Sticky footer always exposes 操作教程 and 反馈 across tabs.
  await expect(page.locator('.controls-footer').getByRole('button', { name: '操作教程' })).toBeVisible()
  await expect(page.locator('.controls-footer').getByRole('button', { name: '反馈' })).toBeVisible()

  // Active tab persists across reload.
  await page.reload()
  await expect(page.getByTestId('sidebar-quality-section')).toBeVisible()
  await expect(page.getByTestId('sidebar-tab-quality')).toHaveAttribute('aria-selected', 'true')
})
