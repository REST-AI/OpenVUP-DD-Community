import { choose } from './choice.ts'
import { expect, test, type Locator } from '@playwright/test'

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQmcAAAAASUVORK5CYII=',
  'base64',
)

test('16-room live load prioritizes live followed anchors before topping up with public rooms', async ({ page }) => {
  const followed = [
    { id: '9001', name: '关注离线', title: '', live: false, popularity: null },
    { id: '9002', name: '关注在播甲', title: '歌回', live: true, popularity: 500 },
    { id: '9003', name: '关注在播乙', title: '杂谈', live: true, popularity: 300 },
  ]
  const publicRooms = [
    { id: '9002', name: '关注在播甲', title: '歌回', live: true, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' },
    { id: '9101', name: '公开补齐甲', title: '游戏', live: true, playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8' },
    { id: '9102', name: '公开补齐乙', title: '绘画', live: true, playback: 'http://127.0.0.1:8765/arcade/360p/index.m3u8' },
  ]
  await page.addInitScript(anchors => {
    window.addEventListener('message', event => {
      const request = event.data
      if (request?.channel === 'openvup-dd:followings' && request.type === 'read') {
        window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
      }
    })
  }, followed)

  const channelCalls: string[] = []
  await page.route('**/api/dd/live/setup', route => route.fulfill({
    json: { mode: 'account', user: { id: 'u1', name: '测试用户' }, setup: { autoJoinReviewed: true } },
  }))
  await page.route('**/api/dd/live/directory?quickJoin=1', route =>
    route.fulfill({ json: { rooms: publicRooms } }),
  )
  await page.route('**/api/dd/live/channels*', route => {
    const roomsParam = new URL(route.request().url()).searchParams.get('rooms') ?? ''
    channelCalls.push(roomsParam)
    if (roomsParam) {
      const ids = roomsParam.split(',')
      return route.fulfill({
        json: {
          rooms: [
            ...followed.map(anchor => ({ ...anchor, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' })),
            ...publicRooms.filter(room => !followed.some(anchor => anchor.id === room.id)),
          ].filter(room => ids.includes(room.id)),
        },
      })
    }
    return route.fulfill({ json: { rooms: publicRooms } })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))

  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()

  const tiles = page.getByTestId('room')
  await expect(tiles).toHaveCount(4)
  await expect(tiles.nth(0)).toHaveAttribute('aria-label', '关注在播甲')
  await expect(tiles.nth(1)).toHaveAttribute('aria-label', '关注在播乙')
  await expect(tiles.nth(2)).toHaveAttribute('aria-label', '公开补齐甲')
  await expect(tiles.nth(3)).toHaveAttribute('aria-label', '公开补齐乙')
  expect(channelCalls).toEqual(['9002,9003', '9101,9102'])
})

test('support library exposes format guide, downloadable templates, and validates TXT/JSON imports', async ({ page }) => {
  const rooms = [
    { id: '1001', name: '示例一台', title: '歌回', live: true, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' },
  ]
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByRole('region', { name: '发送弹幕' })
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await composer.getByTestId('wheel-subtab-bank').click()
  await composer.getByTestId('open-wordbank-config-btn').click()
  const panel = composer.getByRole('region', { name: '弹幕词库' })

  await panel.getByRole('button', { name: '格式与模板' }).click()
  const guide = panel.getByTestId('library-format-guide')
  await expect(guide).toBeVisible()

  const [txtDownload] = await Promise.all([
    page.waitForEvent('download'),
    guide.getByRole('button', { name: '下载应援 TXT 模板' }).click(),
  ])
  expect(txtDownload.suggestedFilename()).toBe('openvup-dd-song-template.txt')

  const [jsonDownload] = await Promise.all([
    page.waitForEvent('download'),
    guide.getByRole('button', { name: '下载本房 JSON 示例' }).click(),
  ])
  expect(jsonDownload.suggestedFilename()).toBe('openvup-dd-archive-1001.json')

  const fileInput = panel.getByLabel('词库文件')
  await choose(panel.getByLabel('词库来源'), 'song')
  await fileInput.setInputFiles({
    name: 'invalid.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('a,b'),
  })
  await expect(panel.getByRole('status')).toContainText('仅支持 .txt 模板文件或 .json 弹幕存档文件')

  // UTF-16LE with BOM TXT import
  const utf16Content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{主播}唱《{歌名}》{关键词}\r\n好听', 'utf16le')])
  await fileInput.setInputFiles({
    name: 'cheer-utf16.txt',
    mimeType: 'text/plain',
    buffer: utf16Content,
  })
  await expect(panel.getByRole('status')).toContainText('已导入 2 条应援模板')
  await expect(panel.getByRole('button', { name: '带入发送框' })).toBeDisabled()
  await panel.getByLabel('本房歌名').fill('夜航星')
  await panel.getByLabel('本房关键词').fill('好耶')
  await expect(panel.getByTestId('library-line')).toHaveText('示例一台唱《夜航星》好耶')
  await expect(panel.getByRole('button', { name: '带入发送框' })).toBeEnabled()

  // UTF-8 with BOM JSON archive import
  const bomJson = Buffer.from('\uFEFF' + JSON.stringify({
    session: { roomId: '1001' },
    events: [{ type: 'message', text: '带BOM存档弹幕' }],
  }))
  await fileInput.setInputFiles({
    name: 'review-bom.json',
    mimeType: 'application/json',
    buffer: bomJson,
  })
  await expect(panel.getByRole('status')).toContainText('已导入 1 条历史弹幕')
  await expect(panel.getByTestId('library-line')).toHaveText('带BOM存档弹幕')
})

test('5-room single focus stacks 4 secondary panes full-height and gates danmaku by absolute pixel size', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const rooms = Array.from({ length: 5 }, (_, i) => ({
    id: String(7201 + i),
    name: `五房测试${i + 1}`,
    title: '',
    live: true,
    playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const now = Date.now()
    const items = rooms.map((r, idx) => ({ id: `m${idx}`, roomId: r.id, text: `房间弹幕${idx + 1}`, occurredAt: now }))
    return route.fulfill({
      contentType: 'text/event-stream',
      body: `retry: 60000\nevent: danmaku-batch\ndata: ${JSON.stringify(items)}\n\n`,
    })
  })

  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByTestId('room')).toHaveCount(5)

  const primaryRoom = page.getByRole('article', { name: '五房测试1', exact: true })
  await primaryRoom.getByRole('button', { name: '放大 五房测试1' }).click()

  const board = page.getByTestId('pane-board')
  await expect(board).toHaveAttribute('data-focus-mode', 'rail')
  await expect(board).toHaveAttribute('data-rail-fit', 'true')

  const railSlots = board.locator('.pane-slot[data-rail="true"]')
  await expect(railSlots).toHaveCount(4)

  const geometry = await page.evaluate(() => {
    const grid = document.querySelector<HTMLElement>('[data-testid="pane-board"]')!
    const gridBox = grid.getBoundingClientRect()
    const rails = Array.from(grid.querySelectorAll<HTMLElement>('.pane-slot[data-rail="true"]'))
      .map(el => el.getBoundingClientRect())
    return { gridBox, rails }
  })

  // All 4 secondary panes stack vertically in 1 column and fill the full right-hand height.
  for (let i = 1; i < geometry.rails.length; i++) {
    expect(Math.abs(geometry.rails[i].left - geometry.rails[0].left)).toBeLessThan(3)
    expect(geometry.rails[i].top).toBeGreaterThan(geometry.rails[i - 1].top)
  }
  const bottomGap = Math.abs(geometry.gridBox.bottom - geometry.rails[3].bottom)
  expect(bottomGap).toBeLessThan(8)

  // Primary pane is large enough for danmaku; compact 4 right-side panes stay below absolute pixel threshold.
  await expect(primaryRoom).toHaveAttribute('data-danmaku-eligible', 'true')
  await expect(primaryRoom.getByTestId('video-danmaku-layer')).toHaveCount(1)
  for (let i = 2; i <= 5; i++) {
    const secondary = page.getByRole('article', { name: `五房测试${i}`, exact: true })
    await expect(secondary).toHaveAttribute('data-danmaku-eligible', 'false')
    await expect(secondary.getByTestId('video-danmaku-layer')).toHaveCount(0)
  }
})

async function batchAdd(dialog: Locator, first: RegExp, second: RegExp, roomIds: [string, string]) {
  // macOS turns Control-click into a context menu. Use the platform's primary modifier.
  const tray = dialog.getByTestId('batch-selection-tray')
  await dialog.getByRole('option', { name: first }).click({ modifiers: ['ControlOrMeta'] })
  await expect(tray).toContainText('已多选 1 个直播间')
  await dialog.getByRole('option', { name: second }).click({ modifiers: ['ControlOrMeta'] })
  await expect(tray).toContainText('已多选 2 个直播间')
  await expect(tray.getByRole('listitem')).toHaveText([first, second])
  const [request] = await Promise.all([
    dialog.page().waitForRequest('**/api/dd/live/channels?*'),
    dialog.getByRole('button', { name: '批量添加 (2)' }).click(),
  ])
  expect(new URL(request.url()).searchParams.get('rooms')?.split(',')).toEqual(roomIds)
  await expect(dialog).toHaveCount(0)
}

test('add-source supports manual follow refresh, Ctrl/⌘ multi-select batch add, and prominent auto-join UI with avatars', async ({ page }) => {
  const avatarA = 'https://i0.hdslb.com/bfs/face/avatar-a.png'
  const avatarB = 'https://i0.hdslb.com/bfs/face/avatar-b.png'
  await page.route('https://i0.hdslb.com/bfs/face/*.png', route => route.fulfill({
    contentType: 'image/png',
    body: tinyPng,
  }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({
    json: { avatars: { '8002': avatarB } },
  }))
  await page.addInitScript(({ faceA }) => {
    let reads = 0
    window.addEventListener('message', event => {
      const request = event.data
      if (request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      reads++
      const base = [
        { id: '8001', name: '头像主播甲', title: '晚间歌回', live: true, popularity: 12345, avatar: faceA },
        { id: '8002', name: '头像主播乙', title: '游戏杂谈', live: false, popularity: null },
      ]
      const anchors = reads > 1
        ? [...base, { id: '8003', name: '刷新新增主播丙', title: '突击开播', live: true, popularity: 888, avatar: faceA }]
        : base
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  }, { faceA: avatarA })

  await page.route('**/api/dd/live/setup', route => route.fulfill({
    json: { mode: 'account', user: { id: 'u2', name: '测试用户' }, setup: { autoJoinReviewed: true } },
  }))
  await page.route('**/api/dd/live/channels?*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')!.split(',')
    return route.fulfill({
      json: {
        rooms: ids.map(id => ({
          id,
          name: id === '8001' ? '头像主播甲' : id === '8003' ? '刷新新增主播丙' : '头像主播乙',
          title: '',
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

  // Prominent auto-join entry button is immediately visible in sidebar without expanding any collapsible!
  const sidebarAutoJoinBtn = page.getByRole('button', { name: '配置开播自动加入' })
  await expect(sidebarAutoJoinBtn).toBeVisible()
  await sidebarAutoJoinBtn.click()

  const autoJoinDialog = page.getByRole('dialog', { name: '开播自动加入' })
  await expect(autoJoinDialog).toBeVisible()
  await expect(autoJoinDialog).not.toContainText('人气')
  await expect(autoJoinDialog.getByText('直播中').first()).toBeVisible()
  await expect(autoJoinDialog.getByText('未开播').first()).toBeVisible()

  // Verify avatars loaded (both direct avatar and lazy /api/dd/live/avatars lookup)
  await expect(autoJoinDialog.locator(`img[src="${avatarA}"]`)).toBeVisible()
  await expect(autoJoinDialog.locator(`img[src="${avatarB}"]`)).toBeVisible()

  // Verify the toggle switch is a compact pill (NOT stretched to 100% width by .anchor-results button!)
  const switchBox = await autoJoinDialog.getByRole('checkbox', { name: '头像主播甲' }).boundingBox()
  expect(switchBox).not.toBeNull()
  expect(switchBox!.width).toBeGreaterThanOrEqual(38)
  expect(switchBox!.width).toBeLessThanOrEqual(56)
  expect(switchBox!.height).toBeGreaterThanOrEqual(20)
  expect(switchBox!.height).toBeLessThanOrEqual(32)

  // Verify filter tabs
  await autoJoinDialog.getByRole('tab', { name: /直播中/ }).click()
  await expect(autoJoinDialog.getByTestId('autojoin-item')).toHaveCount(1)
  await autoJoinDialog.getByRole('tab', { name: /全部/ }).click()
  await expect(autoJoinDialog.getByTestId('autojoin-item')).toHaveCount(2)
  await autoJoinDialog.getByRole('button', { name: '取消' }).click()
  await expect(autoJoinDialog).toHaveCount(0)

  // Open Add Room modal: manual refresh + multi-select batch add
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(addDialog.getByText('已同步 2 位关注主播')).toBeVisible()
  await expect(addDialog.getByRole('button', { name: /开播自动加入/ })).toBeVisible()

  // Manual sync refresh updates the list immediately
  await addDialog.getByRole('button', { name: '手动刷新关注列表' }).click()
  await expect(addDialog.getByText('已同步 3 位关注主播')).toBeVisible()
  await expect(addDialog.getByRole('option', { name: /刷新新增主播丙/ })).toBeVisible()

  await batchAdd(addDialog, /头像主播甲/, /刷新新增主播丙/, ['8001', '8003'])

  await expect(page.getByRole('article', { name: '头像主播甲', exact: true })).toBeVisible()
  await expect(page.getByRole('article', { name: '刷新新增主播丙', exact: true })).toBeVisible()
})

test('audio indicator blinks on live sound and animates enter/leave when focus transitions between rooms', async ({ page }) => {
  await page.goto('/?samples=3')
  const studio = page.getByRole('article', { name: '录音室', exact: true })
  const stage = page.getByRole('article', { name: '舞台现场', exact: true })
  await expect(studio).toHaveAttribute('data-state', 'playing', { timeout: 20_000 })
  await expect(stage).toHaveAttribute('data-state', 'playing', { timeout: 20_000 })

  await page.getByRole('button', { name: '开启声音' }).click()

  // Initial audible focus room shows audio indicator and blinks when receiving audio.
  const studioBadge = studio.getByTestId('audio-indicator')
  await expect(studioBadge).toBeVisible()
  await expect(studioBadge).toHaveAttribute('data-sounding', 'true', { timeout: 8000 })

  // Observe focus enter/leave phases via MutationObserver while moving hover focus to another room.
  await page.evaluate(() => {
    const log: Array<{ room: string; phase: string | null }> = []
    ;(window as Window & { __badgePhases?: typeof log }).__badgePhases = log
    const observer = new MutationObserver(() => {
      for (const el of document.querySelectorAll<HTMLElement>('[data-testid="audio-indicator"]')) {
        const room = el.closest('article')?.getAttribute('aria-label') ?? ''
        const phase = el.getAttribute('data-badge-phase')
        if (!log.length || log[log.length - 1].room !== room || log[log.length - 1].phase !== phase) {
          log.push({ room, phase })
        }
      }
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-badge-phase'] })
  })

  await stage.hover()
  const stageBadge = stage.getByTestId('audio-indicator')
  await expect(stageBadge).toBeVisible({ timeout: 5000 })
  await expect(stageBadge).toHaveAttribute('data-sounding', 'true', { timeout: 8000 })
  await expect(studioBadge).toHaveCount(0, { timeout: 3000 })

  const observed = await page.evaluate(() => (window as Window & { __badgePhases?: Array<{ room: string; phase: string | null }> }).__badgePhases ?? [])
  expect(observed.some(entry => entry.room === '录音室' && entry.phase === 'leaving')).toBe(true)
  expect(observed.some(entry => entry.room === '舞台现场' && entry.phase === 'entering')).toBe(true)

  // Pausing the audible room stops the sound blink immediately.
  await stage.getByRole('button', { name: '暂停 舞台现场' }).click()
  await expect(stageBadge).toHaveAttribute('data-sounding', 'false')
})

test('brand DD icons, favicon.ico, SVG icon and web manifest are wired and reachable', async ({ page, request }) => {
  await page.goto('/?samples=3')
  const wordmark = page.locator('.wordmark')
  await expect(wordmark).toBeVisible()
  await expect(wordmark).toHaveAttribute('href', './')
  await expect(wordmark).toHaveAttribute('aria-label', 'OpenVUP DD 首页')
  await expect(wordmark).toHaveText('DD')
  await expect(page.locator('.wordmark .dd-app-mark')).toHaveCount(0)

  const links = await page.evaluate(() => ({
    svgIcon: document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href'),
    icoIcon: document.querySelector<HTMLLinkElement>('link[rel="shortcut icon"]')?.getAttribute('href'),
    manifest: document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.getAttribute('href'),
  }))
  expect(links.svgIcon).toContain('dd-logo.svg')
  expect(links.icoIcon).toContain('favicon.ico')
  expect(links.manifest).toContain('manifest.webmanifest')

  const manifest = await (await request.get('/manifest.webmanifest')).json()
  expect(manifest.icons.map((icon: { src: string }) => icon.src)).toEqual([
    './icons/dd-48.png', './icons/dd-192.png', './icons/dd-512.png', './dd-logo.svg',
  ])
  // The development server can also answer a missing asset with index.html.
  const ico = await (await request.get('/favicon.ico')).body()
  expect([...ico.subarray(0, 4)]).toEqual([0, 0, 1, 0])
  for (const size of [16, 32, 48, 180, 192, 512]) {
    const png = await (await request.get(`/icons/dd-${size}.png`)).body()
    expect(png.toString('ascii', 1, 4)).toBe('PNG')
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size])
  }

  await page.goto('/?view=danmaku')
  const icon = page.locator('.wordmark img')
  await expect(icon).toHaveAttribute('src', './dd-logo.svg')
  await expect.poll(() => icon.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByRole('group', { name: '窗口控制' })).toHaveCount(0)
})

test('auto layout radio shows reactive room count tooltip on hover/focus and dismisses on leave/Escape while DD link stays plain', async ({ page }) => {
  await page.goto('/?samples=3')
  const brand = page.getByRole('link', { name: 'OpenVUP DD 首页' })
  const tooltip = page.getByRole('tooltip')
  const autoBtn = page.getByRole('radio', { name: '自动布局' })
  const singleBtn = page.getByRole('radio', { name: '1 格布局' })
  const fourBtn = page.getByRole('radio', { name: '4 格布局' })

  await expect(brand).toBeVisible()
  await expect(brand).toHaveText('DD')
  await expect(page.getByRole('heading', { name: '观看台' })).toBeAttached()
  await expect(tooltip).toHaveCount(0)

  await brand.hover()
  await expect(tooltip).toHaveCount(0)
  await expect(brand).not.toHaveAttribute('aria-describedby', /.+/)

  await autoBtn.hover()
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText('3 路')
  const tooltipId = await tooltip.getAttribute('id')
  expect(tooltipId).toBeTruthy()
  await expect(autoBtn).toHaveAttribute('aria-describedby', tooltipId!)
  await tooltip.hover()
  await expect(tooltip).toHaveText('3 路')

  await brand.hover()
  await expect(tooltip).toHaveCount(0)

  await singleBtn.click()
  await expect(singleBtn).toHaveAttribute('aria-checked', 'true')
  await autoBtn.hover()
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText('1 路')
  await expect(singleBtn).toHaveAttribute('aria-checked', 'true')

  await autoBtn.click()
  await expect(autoBtn).toHaveAttribute('aria-checked', 'true')
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText('3 路')

  await brand.hover()
  await expect(tooltip).toHaveCount(0)

  await brand.focus()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('group', { name: '工作模式切换' }).getByRole('button', { name: '观看墙' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('topbar-studio-btn')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(autoBtn).toBeFocused()
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText('3 路')

  await page.keyboard.press('Escape')
  await expect(tooltip).toHaveCount(0)

  await fourBtn.click()
  await expect(fourBtn).toHaveAttribute('aria-checked', 'true')
  await autoBtn.click()
  await expect(autoBtn).toHaveAttribute('aria-checked', 'true')
})

test('avatar recovers after initial 500 failure or modal-close abort and sources panel updates immediately after adding anchor', async ({ page }) => {
  const avatarAbort = 'https://i0.hdslb.com/bfs/face/recover-abort.png'
  const avatarRetry = 'https://i0.hdslb.com/bfs/face/recover-500.png'
  let avatarAttempt = 0
  const pendingAbort: Array<() => void> = []

  await page.route('https://i0.hdslb.com/bfs/face/*.png', route => route.fulfill({
    contentType: 'image/png',
    body: tinyPng,
  }))
  await page.route('**/api/dd/live/avatars?*', async route => {
    avatarAttempt += 1
    if (avatarAttempt === 1) {
      // First open: return 500 to verify non-200 never creates permanent negative cache.
      await route.fulfill({ status: 500, json: { error: 'temporary upstream failure' } })
      return
    }
    if (avatarAttempt === 2) {
      // Second open: hold request so closing the modal aborts it before completion.
      await new Promise<void>(resolve => { pendingAbort.push(resolve) })
      await route.fulfill({ json: { avatars: {} } }).catch(() => {})
      return
    }
    await route.fulfill({
      json: {
        avatars: {
          '8101': avatarAbort,
          '8102': avatarRetry,
        },
      },
    })
  })
  await page.addInitScript(() => {
    window.addEventListener('message', event => {
      const request = event.data
      if (request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({
        ...request,
        type: 'result',
        status: 'ready',
        anchors: [
          { id: '8101', name: '恢复头像甲', title: '晚间测试', live: true, popularity: 300 },
          { id: '8102', name: '恢复头像乙', title: '午间测试', live: true, popularity: 200 },
        ],
      }, location.origin)
    })
  })
  await page.route('**/api/dd/live/setup', route => {
    if (route.request().method() === 'PUT') return route.fulfill({ status: 204, body: '' })
    return route.fulfill({
      json: { mode: 'account', user: { id: 'u-avatar', name: '头像恢复测试' }, setup: { autoJoinReviewed: true } },
    })
  })
  await page.route('**/api/dd/live/channels?*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')!.split(',')
    return route.fulfill({
      json: {
        rooms: ids.map(id => ({
          id,
          name: id === '8101' ? '恢复头像甲' : '恢复头像乙',
          title: '实时更新测试',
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

  // 1. Open AddRoomModal -> first avatar lookup returns 500; close modal.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(addDialog.getByRole('option', { name: /恢复头像甲/ })).toBeVisible()
  await expect.poll(() => avatarAttempt).toBeGreaterThanOrEqual(1)
  await addDialog.getByRole('button', { name: '取消' }).click()
  await expect(addDialog).toHaveCount(0)

  // 2. Reopen AddRoomModal -> second avatar lookup hangs, then close modal to trigger abort cleanup.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await expect(addDialog.getByRole('option', { name: /恢复头像甲/ })).toBeVisible()
  await expect.poll(() => avatarAttempt).toBeGreaterThanOrEqual(2)
  await addDialog.getByRole('button', { name: '取消' }).click()
  await expect(addDialog).toHaveCount(0)
  pendingAbort.shift()?.()

  // 3. Reopen AddRoomModal -> third avatar lookup succeeds and both avatars render; batch-add both anchors.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await expect(addDialog.locator(`img[src="${avatarAbort}"]`)).toBeVisible()
  await expect(addDialog.locator(`img[src="${avatarRetry}"]`)).toBeVisible()
  await batchAdd(addDialog, /恢复头像甲/, /恢复头像乙/, ['8101', '8102'])

  // 4. SourcesPanel immediately reflects both newly added anchors and their recovered avatars.
  await page.getByTestId('sidebar-open-sources-btn').click()
  const sourcesDialog = page.getByRole('dialog', { name: '直播来源' })
  const activeGrid = sourcesDialog.getByTestId('sources-active-grid')
  await expect(activeGrid).toContainText('恢复头像甲')
  await expect(activeGrid).toContainText('恢复头像乙')
  await expect(activeGrid.locator(`img[src="${avatarAbort}"]`)).toBeVisible()
  await expect(activeGrid.locator(`img[src="${avatarRetry}"]`)).toBeVisible()
})
