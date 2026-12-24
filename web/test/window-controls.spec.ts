import { expect, test, type Locator, type Page } from '@playwright/test'
import type { WindowAction } from '../src/native-titlebar.ts'

async function windowsHost(page: Page, fail?: WindowAction) {
  const actions: WindowAction[] = []
  let maximized = false
  await page.exposeFunction('openvupDDWindow', (action: WindowAction) => {
    actions.push(action)
    if (action === fail) throw new Error('The host rejected the window action')
    if (action === 'toggleMaximize') maximized = !maximized
    return maximized
  })
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  return actions
}

async function expectReachable(control: Locator) {
  await expect(control).toBeInViewport({ ratio: .98 })
  await expect.poll(() => control.evaluate(el => {
    const box = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
  })).toBe(true)
}

for (const path of ['/?samples=3', '/?view=danmaku&mode=events', '/?view=danmaku&mode=flow']) {
  test('Windows caption shows just the DD letters and controls only its own surface ' + path, async ({ page }) => {
    const actions = await windowsHost(page)
    await page.goto(path)
    const bar = page.getByRole('group', { name: '窗口控制' })
    const toggle = bar.getByRole('button', { name: '最大化' })
    const restore = bar.getByRole('button', { name: '向下还原' })
    await expect(bar).toBeVisible()
    const home = page.getByRole('link', { name: 'OpenVUP DD 首页' })
    await expect(home).toHaveAttribute('title', 'OpenVUP DD 首页')
    await expect(home).toHaveText('DD')
    await expect(home.locator('.product')).toBeVisible()
    await expect(home.locator('img, svg')).toHaveCount(0)
    await expect(page.locator('.topbar-left')).not.toContainText(/DD.*DD/)
    expect(await page.evaluate(() => 'openvupDDDesktopAccount' in window)).toBe(false)
    await toggle.click()
    await expect(restore).toBeVisible()
    await restore.press('Enter')
    await expect(toggle).toBeVisible()
    expect(actions.filter(action => action === 'toggleMaximize')).toHaveLength(2)
    expect(actions).not.toContain('drag')
    const gap = page.locator('.window-drag-space')
    await page.setViewportSize({ width: 2560, height: 1392 })
    await expectReachable(gap)
    await expect(gap).toHaveCSS('width', '80px')
    await gap.dblclick()
    await expect(restore).toBeVisible()
    expect(actions.filter(action => action === 'drag')).toHaveLength(1)
    await page.setViewportSize({ width: 800, height: 540 })
    await expectReachable(gap)
    await expectReachable(page.locator('.wordmark'))
    await expect(home.locator('.product')).toBeVisible()
    await expectReachable(page.locator('.top-actions').getByRole('button').last())
    await bar.getByRole('button', { name: '最小化' }).click()
    await bar.getByRole('button', { name: '关闭窗口' }).click()
    await expect.poll(() => actions.filter(a => a === 'minimize' || a === 'close')).toEqual(['minimize', 'close'])
  })
}

const widths = [1800, 1641, 1640, 1441, 1380, 1301, 1300, 1081, 1080, 961, 960, 891, 800]

async function desktopHost(page: Page) {
  const actions = await windowsHost(page)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'openvupDDDesktopAccount', { value: {
      status: async () => ({ phase: 'idle', authorized: false, followingsStatus: 'permission' }),
      followings: async () => ({ status: 'permission', anchors: [] }),
      authorize: async () => {}, refresh: async () => {}, forget: async () => {},
      emotes: async () => ({ ok: false, code: 'permission' }), playback: async () => null,
    } })
    Object.defineProperty(window, 'openvupDDClips', { value: async () => ({
      directory: 'Clips', defaultDirectory: 'Clips', history: [], hasLegacy: false,
    }) })
  })
  return actions
}

test('Windows caption preserves layout, clips, marking and modal actions at the minimum window size', async ({ page }) => {
  const actions = await desktopHost(page)
  await page.goto('/?samples=3')
  const header = page.getByRole('banner')
  const bar = page.getByRole('group', { name: '窗口控制' })
  await expect(bar).toBeVisible()
  for (const width of widths) {
    await page.setViewportSize({ width, height: 540 })
    await expectReachable(header.locator('.window-drag-space'))
    await expectReachable(header.locator('.layout-picker > svg'))
    const auto = header.getByRole('radio', { name: '自动布局' })
    await expectReachable(auto)
    expect(await auto.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true)
    await expectReachable(header.getByRole('radio', { name: '32 格布局' }))
    await expectReachable(header.getByRole('button', { name: '恢复等大' }))
    await expectReachable(header.getByTestId('topbar-spotlight-btn'))
    await expectReachable(header.getByTestId('clip-library-open'))
    await expectReachable(header.getByTestId('topbar-marker-btn'))
    await expect(header.getByTestId('topbar-marker-btn')).toContainText('打点')
    await expectReachable(header.getByTestId('topbar-more-btn'))
    await expectReachable(header.getByTestId('desktop-bili-trigger'))
    await expect(header.getByTestId('desktop-bili-trigger').locator('svg')).toBeVisible()
    await expectReachable(bar.getByRole('button', { name: '最小化' }))
  }
  await header.getByTestId('clip-library-open').click()
  const dialog = page.getByRole('dialog', { name: '导出任务' })
  await expect(dialog).toBeVisible()
  await expect(page.locator('#root')).toHaveAttribute('inert', '')
  await bar.getByRole('button', { name: '最小化' }).click()
  await expect.poll(() => actions.includes('minimize')).toBe(true)
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await header.getByTestId('topbar-studio-btn').click()
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expectReachable(bar.getByRole('button', { name: '关闭窗口' }))
  await page.keyboard.press('Escape')
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  expect(actions).not.toContain('drag')
})

test('Windows caption keeps long single and dual focus controls outside the drag area', async ({ page }) => {
  const actions = await desktopHost(page)
  const rooms = ['录音室的周末特别音乐直播', '舞台现场与朋友们一起唱歌'].map((name, i) => ({
    id: String(7101 + i), name, title: '', live: true,
    playback: 'http://127.0.0.1:8765/' + (i ? 'stage' : 'studio') + '/360p/index.m3u8',
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/directory?*', route => route.fulfill({ json: { rooms } }))
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const header = page.getByRole('banner')
  const sources = page.getByTestId('sidebar-sources-section')
  const pin = (name: string) => sources.getByRole('button', { name: '加入主焦点 ' + name, exact: true })
  await page.getByTestId('sidebar-tab-sources').click()
  await pin(rooms[0].name).click()
  for (const width of [1081, 1080, 961, 891, 800]) {
    await page.setViewportSize({ width, height: 540 })
    await expectReachable(header.getByRole('button', { name: '退出聚焦', exact: true }))
    await expectReachable(header.locator('.window-drag-space'))
  }
  await page.setViewportSize({ width: 1380, height: 860 })
  if (!await sources.isVisible()) {
    await header.getByRole('button', { name: '显示观看控制', exact: true }).click()
    await page.getByTestId('sidebar-tab-sources').click()
  }
  await pin(rooms[1].name).click()
  const pair = page.getByTestId('topbar-dual-focus')
  for (const width of widths) {
    await page.setViewportSize({ width, height: 540 })
    await expectReachable(header.locator('.wordmark'))
    await expectReachable(header.getByTestId('topbar-studio-btn'))
    await expectReachable(header.locator('.window-drag-space'))
    await expectReachable(header.getByTestId('topbar-spotlight-btn'))
    for (const name of [...rooms.map(room => '切换到 ' + room.name + ' 声音焦点'), '互换', '恢复等大']) {
      await expectReachable(pair.getByRole('button', { name, exact: true }))
    }
    const nameWidths = await pair.locator('.dual-name').evaluateAll(els =>
      els.map(el => el.getBoundingClientRect().width / parseFloat(getComputedStyle(el).fontSize)),
    )
    expect(nameWidths).toHaveLength(2)
    expect(Math.min(...nameWidths), `room names at ${width}px`).toBeGreaterThanOrEqual(3)
  }
  await pair.getByRole('button', { name: '双焦点更多操作' }).click()
  await expectReachable(pair.getByRole('menuitem', { name: '上下叠放' }))
  expect(actions).not.toContain('drag')
})

test('Windows caption keeps the system frame if attachment fails', async ({ page }) => {
  const actions = await windowsHost(page, 'attach')
  await page.goto('/')
  await expect.poll(() => actions).toContain('attach')
  await expect(page.getByRole('group', { name: '窗口控制' })).toBeHidden()
  await expect(page.locator('.window-drag-space')).toBeHidden()
})

test('Windows caption returns control to the system after a failed native command', async ({ page }) => {
  const actions = await windowsHost(page, 'minimize')
  await page.goto('/')
  const bar = page.getByRole('group', { name: '窗口控制' })
  await bar.getByRole('button', { name: '最小化' }).click()
  await expect.poll(() => actions).toContain('systemFrame')
  await expect(bar).toBeHidden()
})
