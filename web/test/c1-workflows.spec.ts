import { choose, openChoice } from './choice.ts'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { incomingSetup, readSetup, saveSetup, SetupConflict } from '../server/dd-account.ts'
import { maxHighlightUids, parseSetup } from '../src/danmaku-setup.ts'

const rooms = Array.from({ length: 12 }, (_, i) => ({
  id: String(8101 + i), name: '测试直播间很长的中文主播名' + (i + 1), live: true, title: '歌回',
}))

async function openWall(page: Page, count = 3, ownerUid?: string) {
  const channels = rooms.slice(0, count).map((room, i) => i === 0 && ownerUid ? { ...room, ownerUid } : room)
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: channels } }))
  await page.route('**/api/dd/live/followings*', route => route.fulfill({ json: { anchors: [] } }))
  await page.route('**/api/dd/live/emotes*', route => route.fulfill({ json: { packs: [], maxLength: 20 } }))
  await page.route('**/api/dd/live/engine/room-stats*', route => route.fulfill({ status: 404 }))
  await page.route('**/api/dd/live/danmaku', route => route.abort())
  for (const path of ['feed', 'engine/stream']) {
    await page.route('**/api/dd/live/' + path + '?*', route => route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 60000\n\n',
    }))
  }
  await page.addInitScript(ids => {
    const key = 'openvup-dd:danmaku-setup'
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ rooms: ids, autoJoinReviewed: true }))
  }, channels.map(room => room.id))
  await page.goto('/')
  await expect(page.getByTestId('room')).toHaveCount(count)
}

async function expectClickable(item: Locator) {
  await expect(item).toBeVisible()
  await expect.poll(() => item.evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  })).toBe(true)
}

test('narrow landscape and portrait menus can open sources and help then return focus', async ({ page }) => {
  await openWall(page)
  for (const [width, height] of [[884, 690], [1024, 1280], [600, 860], [390, 844]]) {
    await page.setViewportSize({ width, height })
    const search = page.getByTestId('topbar-spotlight-btn')
    await expectClickable(search)
    await search.click()
    await expect(page.getByTestId('dd-spotlight-input')).toBeVisible()
    await page.keyboard.press('Escape')
    const ingest = page.getByTestId('topbar-ingest-menu-btn')
    await ingest.click()
    const sources = page.getByTestId('topbar-sources-btn')
    await expectClickable(sources)
    await sources.click()
    await expect(page.getByRole('dialog', { name: '直播来源' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(ingest).toBeFocused()
    const more = page.getByTestId('topbar-more-btn')
    await more.click()
    const help = page.getByRole('menuitem', { name: /操作教程/ })
    await expectClickable(help)
    await help.click()
    await expect(page.getByRole('dialog', { name: '操作教程' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(more).toBeFocused()
  }
})

test('inline danmaku controls retain field styles, room overrides and UID drafts between tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await openWall(page)
  const tab = page.getByTestId('sidebar-tab-danmaku')
  await tab.click()
  const panel = page.getByTestId('sidebar-events-section')
  const fields = panel.locator('.danmaku-option-fields.is-core')
  const scope = panel.getByRole('combobox', { name: '弹幕设置范围' })
  const size = panel.getByRole('slider', { name: '弹幕字号' })
  await expect(fields.locator('label').first()).toHaveCSS('display', 'flex')
  await expect(fields.locator('output').first()).toHaveCSS('font-variant-numeric', 'tabular-nums')
  await expect(size).toHaveCSS('appearance', 'none')
  await expect(scope).not.toHaveCSS('border-radius', '0px')
  await expect.poll(() => fields.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await choose(scope, rooms[1].id)
  await size.fill('26')
  const uid = panel.getByRole('textbox', { name: '指定高亮 UID' })
  await uid.fill('123456 789012')
  await page.getByTestId('sidebar-tab-audio').click()
  await tab.click()
  await expect(uid).toHaveValue('123456 789012')
  await panel.getByRole('button', { name: '添加高亮 UID' }).click()
  await expect(uid).toHaveValue('')
  const bank = panel.getByRole('list', { name: '全局高亮名单' })
  await expect(bank.getByRole('listitem')).toHaveCount(2)
  await panel.getByRole('button', { name: /字体 · 描边/ }).click()
  await choose(panel.getByRole('combobox', { name: '弹幕字体', exact: true }), 'mono')
  await page.reload()
  await choose(scope, rooms[1].id)
  await expect(size).toHaveValue('26')
  await expect(bank).toContainText('UID 123456')
  await expect(bank).toContainText('UID 789012')
  await choose(scope, '')
  await expect(size).toHaveValue('18')
})

test('settings inherit individual global parameters and distinguish editing a room from resetting its overrides', async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 540 })
  await openWall(page, 5)
  const panel = page.getByTestId('sidebar-events-section')
  await page.getByTestId('sidebar-tab-danmaku').click()
  const scope = panel.getByRole('combobox', { name: '弹幕设置范围' })
  const fontSize = panel.getByRole('slider', { name: '弹幕字号' })
  const speed = panel.getByRole('slider', { name: '弹幕速度' })
  const reset = panel.getByRole('button', { name: '恢复跟随全局' })
  await expect(panel.locator('select')).toHaveCount(0)
  await scope.click()
  await page.keyboard.press('End')
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await page.keyboard.press('Enter')
  await expect(scope).toHaveAttribute('data-value', rooms[4].id)
  await choose(scope, rooms[1].id)
  await expect(reset).toHaveCount(0)
  await fontSize.fill('26')
  await expect(scope).toContainText('已单设')
  await expect(scope).toContainText(rooms[1].id)
  await expect(reset).toBeInViewport()
  const menu = await openChoice(scope)
  await expect(menu.getByRole('option', { selected: true })).toHaveAccessibleName(/8102 已单设/)
  await expect(menu.getByRole('option', { name: /8103/ })).not.toContainText('已单设')
  await menu.getByRole('option', { name: /全局 未单设/ }).click()
  await expect(menu).toBeHidden()
  await expect(fontSize).toHaveValue('18')
  await speed.fill('130')
  await choose(scope, rooms[2].id)
  await fontSize.fill('30')
  await choose(scope, rooms[1].id)
  await expect(speed).toHaveValue('130')
  await expect(fontSize).toHaveValue('26')
  await reset.click()
  await expect(scope).toContainText(rooms[1].id)
  await expect(scope).not.toContainText('已单设')
  await expect(fontSize).toHaveValue('18')
  await choose(scope, rooms[2].id)
  await expect(fontSize).toHaveValue('30')
  await expect(speed).toHaveValue('130')
})

test('room color edits preview locally, cancel safely and commit only the chosen room', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await openWall(page)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const panel = page.getByTestId('sidebar-events-section')
  await panel.getByRole('button', { name: /字体 · 描边/ }).click()
  const room = panel.getByRole('combobox', { name: '设置弹幕颜色的主播' })
  const trigger = panel.getByRole('button', { name: '主播颜色', exact: true })
  const palette = page.locator('.dd-palette')
  const hex = palette.getByRole('textbox', { name: '主播颜色 HEX' })
  const apply = palette.getByRole('button', { name: '应用', exact: true })
  const firstColor = await trigger.innerText()
  await choose(room, rooms[1].id)
  const original = await trigger.innerText()
  await trigger.click()
  await expect(palette).toContainText(rooms[1].id)
  await expect(hex).toHaveValue(original)
  await expect(palette.locator('.dd-palette-presets button')).toHaveCount(16)
  await palette.locator('.dd-palette-presets button').last().click()
  await expect(hex).toHaveValue('#FFCBA6')
  await palette.getByRole('button', { name: '取消' }).click()
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveText(original)
  await trigger.click()
  await hex.fill('#020')
  await expect(apply).toBeDisabled()
  await expect(hex).toHaveAttribute('aria-invalid', 'true')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveText(original)
  await trigger.click()
  await hex.fill('#3478ae')
  await apply.click()
  await expect(trigger).toHaveText('#3478AE')
  await choose(room, rooms[0].id)
  await expect(trigger).toHaveText(firstColor)
  await page.reload()
  await panel.getByRole('button', { name: /字体 · 描边/ }).click()
  await choose(room, rooms[1].id)
  await expect(trigger).toHaveText('#3478AE')
})

test('short windows keep composer tools reachable and Escape dismisses just the active picker', async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 540 })
  await page.addInitScript(() => localStorage.setItem('openvup-dd:wheel-rooms', JSON.stringify({ '8101': { jitter: 5 } })))
  await openWall(page, 5)
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  const close = wheel.getByRole('button', { name: '关闭独轮车面板' })
  await expectClickable(close)
  const mode = wheel.getByRole('combobox', { name: '独轮车顺序模式' })
  await expect(wheel.getByRole('combobox', { name: '独轮车随机抖动' })).toContainText('±5 秒')
  const choices = await openChoice(mode)
  await page.keyboard.press('End')
  await page.keyboard.press('Escape')
  await expect(choices).toBeHidden()
  await expect(mode).toBeFocused()
  await expect(mode).toHaveAttribute('data-value', 'sequential')
  await choose(mode, 'random')
  const limit = wheel.getByRole('spinbutton', { name: '独轮车发送上限' })
  await limit.fill('0')
  await expect(wheel.getByRole('button', { name: '减少上限' })).toBeDisabled()
  await wheel.getByRole('button', { name: '增加上限' }).press('Space')
  await expect(limit).toHaveValue('1')
  await expect(wheel.getByRole('checkbox', { name: '防重复微调' })).toBeVisible()
  await wheel.getByTestId('wheel-subtab-bank').click()
  await wheel.getByTestId('open-wordbank-config-btn').click()
  const closeLibrary = composer.getByRole('button', { name: '关闭弹幕词库' })
  await expectClickable(closeLibrary)
  await choose(composer.getByRole('combobox', { name: '词库来源' }), 'chat')
  await expect(composer.getByLabel('本房关键词')).not.toHaveCSS('border-radius', '0px')
  await closeLibrary.click()
  await expect(composer).toBeVisible()
})

test('slash focuses the composer from the sidebar and studio and Escape unwinds without losing the draft', async ({ page }) => {
  await openWall(page)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const input = page.getByRole('textbox', { name: '发送弹幕内容' })
  await page.keyboard.press('/')
  await expect(input).toBeFocused()
  await page.keyboard.type('d1ak/')
  await expect(input).toHaveValue('d1ak/')
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
  await expect(page.getByTestId('sidebar-tab-danmaku')).toBeFocused()
  await page.getByTestId('topbar-studio-btn').click()
  await page.keyboard.press('/')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('d1ak/')
  await page.getByRole('button', { name: '打开独轮车' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('wheel-panel')).toHaveCount(0)
  await expect(input).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
  await expect(page.getByTestId('studio-topbar')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('studio-topbar')).toHaveCount(0)
})

test('multi-focus swap remains reachable while composing', async ({ page }) => {
  await openWall(page)
  const panel = page.getByTestId('sidebar-sources-section')
  for (const room of rooms.slice(0, 2)) await panel.getByRole('button', { name: '加入主焦点 ' + room.name, exact: true }).click()
  const bar = page.getByTestId('topbar-dual-focus')
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  await expect(page.getByTestId('danmaku-composer')).toBeVisible()
  await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)
  const draft = page.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('保留草稿')
  await expect.poll(() => bar.evaluate(el => {
    const composer = document.querySelector('.danmaku-composer')!
    return composer.getBoundingClientRect().top - el.getBoundingClientRect().bottom
  })).toBeGreaterThanOrEqual(0)
  const swap = bar.getByRole('button', { name: '互换' })
  for (const name of ['打开房间表情包', '打开独轮车']) {
    const trigger = page.getByRole('button', { name })
    await trigger.click()
    const tools = page.locator('.composer-popover')
    await expect(tools).toBeVisible()
    await trigger.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
    await expect(tools).toBeVisible()
    await expectClickable(swap)
    await page.keyboard.press('Escape')
    await expect(tools).toHaveCount(0)
    await expect(trigger).toBeFocused()
  }
  await swap.click()
  await expect(bar.getByRole('listitem').first()).toContainText(rooms[1].name)
  await expect(draft).toHaveValue('保留草稿')
  for (const width of [1440, 1280, 1181, 1080, 1024, 961]) {
    await page.setViewportSize({ width, height: 740 })
    await expectClickable(swap)
    await expectClickable(bar.getByRole('button', { name: '恢复等大' }))
    await expectClickable(page.getByTestId('topbar-spotlight-btn'))
    await expect.poll(() => page.locator('header.topbar').evaluate(el =>
      el.scrollWidth <= el.clientWidth + 1 && el.clientHeight <= 46,
    )).toBe(true)
  }
  await bar.getByRole('button', { name: '双焦点更多操作' }).click()
  await bar.getByRole('menuitem', { name: '重置比例' }).click()
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: '双焦点更多操作' }).click()
  await bar.getByRole('menuitem', { name: '4 格布局' }).click()
  await expect(bar).toHaveCount(0)
  await expect(page.getByRole('radio', { name: '4 格布局' })).toHaveAttribute('aria-checked', 'true')
})

test('studio keeps selected room visible when switching with brackets and the source list', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 760 })
  await openWall(page, 12)
  await page.getByTestId('topbar-studio-btn').click()
  const current = page.getByTestId('studio-topbar').getByRole('tab', { selected: true })
  await page.keyboard.press('[')
  await expect(current).toContainText(rooms[11].name)
  await expectClickable(current)
  await page.getByRole('button', { name: '聚焦来源 ' + rooms[1].name, exact: true }).click()
  await expect(current).toContainText(rooms[1].name)
  await expectClickable(current)
  await expect(page.getByTestId('pane-board')).toHaveAttribute('data-studio-slot', 'bili-' + rooms[1].id)
})

test('keyboard moves within tabs and menus without triggering wall shortcuts', async ({ page }) => {
  await openWall(page)
  await page.getByTestId('sidebar-tab-sources').focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByTestId('sidebar-tab-danmaku')).toBeFocused()
  await page.keyboard.press('End')
  await expect(page.getByTestId('sidebar-quality-section')).toBeVisible()
  const more = page.getByTestId('topbar-more-btn')
  await more.focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByTestId('studio-open-subscreen-link')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: /操作教程/ })).toBeFocused()
  await page.keyboard.press('1')
  await expect(page.getByTestId('pane-board')).toHaveAttribute('data-layout', 'auto')
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
})

test('single-pane studio switches rooms by key and source without expanding the wall', async ({ page }) => {
  await openWall(page)
  await page.keyboard.press('1')
  const board = page.getByTestId('pane-board')
  await expect(board).toHaveAttribute('data-layout', '1')
  await page.getByTestId('topbar-studio-btn').click()
  await expect(board).toHaveAttribute('data-studio-slot', 'bili-' + rooms[0].id)
  await page.keyboard.press(']')
  await expect(board).toHaveAttribute('data-studio-slot', 'bili-' + rooms[1].id)
  await page.getByRole('button', { name: '聚焦来源 ' + rooms[2].name, exact: true }).click()
  await expect(board).toHaveAttribute('data-studio-slot', 'bili-' + rooms[2].id)
  await page.setViewportSize({ width: 390, height: 844 })
  const current = page.getByTestId('studio-topbar').getByRole('tab', { selected: true })
  await expectClickable(current)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('studio-topbar')).toHaveCount(0)
  await expect(board).toHaveAttribute('data-layout', '1')
  await expect(board.getByTestId('room')).toHaveCount(1)
  await expect(board.getByRole('article', { name: rooms[2].name, exact: true })).toBeVisible()
})

test('sending from the portrait drawer opens a reachable input above the dock on a long wall', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 860 })
  await openWall(page, 12)
  const dock = page.getByRole('navigation', { name: '快捷控制' })
  const control = dock.getByRole('button', { name: '观看控制' })
  await control.click()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('button', { name: /发弹幕 .* 表情 .* 独轮车/ }).click()
  const input = page.getByRole('textbox', { name: '发送弹幕内容' })
  await expect(input).toBeFocused()
  await expect(control).toBeVisible()
  await expectClickable(input)
  await page.keyboard.press('Escape')
  await expect(control).toBeFocused()
})

test('portrait focus controls stay in the sticky header after scrolling with tools open', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 860 })
  await openWall(page, 12)
  const dock = page.getByRole('navigation', { name: '快捷控制' })
  await dock.getByRole('button', { name: '观看控制' }).click()
  const panel = page.getByTestId('sidebar-sources-section')
  for (const room of rooms.slice(0, 2)) await panel.getByRole('button', { name: '加入主焦点 ' + room.name, exact: true }).click()
  await dock.getByRole('button', { name: '收起控制' }).click()
  await page.keyboard.press('/')
  await page.getByRole('button', { name: '打开独轮车' }).click()
  await page.getByTestId('wheel-subtab-bank').click()
  await page.getByTestId('open-wordbank-config-btn').click()
  await expect(page.locator('.composer-popover')).toBeVisible()
  await page.mouse.move(32, 320)
  await page.mouse.wheel(0, 620)
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(100)
  const bar = page.getByTestId('topbar-dual-focus')
  await expectClickable(bar.getByRole('button', { name: /声音焦点/ }).first())
  await expectClickable(bar.getByRole('button', { name: /声音焦点/ }).last())
  await expect.poll(() => bar.evaluate(el =>
    el.getBoundingClientRect().bottom <= document.querySelector('.topbar')!.getBoundingClientRect().bottom,
  )).toBe(true)
  await bar.getByRole('button', { name: '双焦点更多操作' }).click()
  await expectClickable(bar.getByRole('menuitem', { name: '重置比例' }))
})

test('watch faders step through small sizes on the live layer and keep volume scales distinct', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await openWall(page, 2)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const slider = (name: string) => page.getByRole('slider', { name, exact: true })
  const size = slider('弹幕字号')
  const flow = page.getByRole('region', { name: '滚动弹幕' })
  const minus = page.getByRole('button', { name: '减小弹幕字号' })
  const plus = page.getByRole('button', { name: '增大弹幕字号' })
  await expect(size).toHaveValue('18')
  await expect(size).toHaveCSS('border-radius', '8px')
  expect(await size.evaluate(e => e.clientWidth)).toBeGreaterThan(230)
  await expect(size).toHaveCSS('height', '24px')
  await expect(size).toHaveCSS('--rail-height', '12px')
  const rail = (await size.boundingBox())!
  await size.click({ position: { x: 5 + (rail.width - 10) * 3 / 33, y: 2 } })
  await expect(size).toHaveValue('4')
  await size.press('Home')
  await expect(minus).toBeDisabled()
  await expect(flow).toHaveCSS('font-size', '1px')
  await size.fill('4')
  for (let n = 4; n <= 24; n++) {
    if (n > 4) await size.press('ArrowRight')
    await expect(size).toHaveValue(String(n))
    await expect(flow).toHaveCSS('font-size', n + 'px')
  }
  await minus.click()
  await expect(size).toHaveValue('23')
  await plus.click()
  await expect(size).toHaveValue('24')
  await size.press('End')
  await expect(plus).toBeDisabled()
  await expect(flow).toHaveCSS('font-size', '34px')
  await size.fill('4')
  await slider('弹幕速度').fill('110')
  await slider('弹幕不透明度').fill('85')
  await expect(slider('弹幕速度')).toHaveCSS('border-radius', '8px')
  await expect(slider('弹幕不透明度')).toHaveCSS('border-radius', '8px')
  await page.reload()
  await expect(size).toHaveValue('4')
  await expect(flow).toHaveCSS('font-size', '4px')
  await expect(slider('弹幕速度')).toHaveValue('110')
  await expect(slider('弹幕不透明度')).toHaveValue('85')
  await page.getByTestId('sidebar-tab-audio').click()
  const master = slider('主音量')
  const ambient = slider('背景人声音量')
  await expect(master).toHaveCSS('height', '24px')
  await expect(master).toHaveCSS('--rail-height', '12px')
  await master.fill('70')
  await ambient.press('End')
  await expect(ambient).toHaveValue('35')
  await expect(page.getByRole('combobox', { name: rooms[0].name + ' 内容类型' })).toBeInViewport({ ratio: 1 })
  await expect(page.getByText('上限 35%')).toBeVisible()
  await page.getByRole('radio', { name: '多路混音' }).click()
  const track = page.getByRole('group', { name: '混音来源' }).getByRole('slider')
  await expect(track).toHaveCSS('border-radius', '8px')
  await track.fill('45')
  await expect(track).toHaveValue('45')
  await expect(master).toHaveValue('70')
})

test('watch list resolves exact UIDs, flashes only a new watched sender and supports remove, undo and batch edits', async ({ page }) => {
  const long = '90071992547409931234'
  const face = 'https://i0.hdslb.com/bfs/face/fixture.png'
  await page.route(face, route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="12" fill="navy"/></svg>',
  }))
  await page.route('**/api/dd/live/engine/uid/**', route => route.fulfill({ json: { found: false } }))
  await page.addInitScript(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        if (this.url.includes('/live/feed?')) {
          window.addEventListener('fixture-comment', e => {
            this.dispatchEvent(new MessageEvent('danmaku', { data: JSON.stringify((e as CustomEvent).detail) }))
          })
        }
      }
    }
  })
  const say = (id: string, senderUid: string, avatar?: string) => page.evaluate(msg => {
    window.dispatchEvent(new CustomEvent('fixture-comment', { detail: {
      ...msg, roomId: '8101', sender: '同名观众', text: '你好', occurredAt: Date.now(),
    } }))
  }, { id, senderUid, avatar })
  await openWall(page, 2)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const field = page.getByRole('textbox', { name: '指定高亮 UID' })
  const list = page.getByRole('list', { name: '全局高亮名单' })
  const row = (uid: string) => list.getByRole('listitem').filter({ hasText: 'UID ' + uid })
  await field.fill('1234')
  await field.press('Enter')
  await field.fill(`${long},${long} 2345`)
  await field.press('Enter')
  await expect(list.getByRole('listitem')).toHaveCount(3)
  await expect(row(long)).toContainText('暂无昵称')
  await say('1', '1234', 'https://invalid.example/face.jpg')
  await say('2', long, face)
  await expect(row(long)).toContainText('刚刚发言')
  await expect(row(long)).toContainText('同名观众')
  await expect(row(long).locator('img')).toHaveAttribute('src', face)
  await expect(row('1234').locator('img')).toHaveCount(0)
  await expect(row('2345')).not.toContainText('刚刚发言')
  // No selection styling, even during the arrival cue.
  await expect(row(long)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(row(long)).toHaveCSS('box-shadow', 'none')
  const cue = row(long).getByText('刚刚发言')
  await expect(cue).toHaveCSS('animation-name', 'uid-arrival')
  await expect(row(long)).not.toContainText('刚刚发言')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await say('3', long)
  await expect(row(long)).toContainText('刚刚发言')
  await expect(cue).toHaveCSS('animation-name', 'none')
  await page.reload()
  await expect(row(long)).toContainText('同名观众')
  await expect(row(long)).not.toContainText('刚刚发言')
  await expect(row(long).locator('img')).toHaveAttribute('src', face)
  await row(long).getByRole('button', { name: /移除/ }).click()
  await expect(row(long)).toHaveCount(0)
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await expect(row(long)).toContainText('同名观众')
  await expect(row(long).locator('img')).toHaveAttribute('src', face)
  await page.getByRole('button', { name: '批量编辑' }).click()
  await field.fill('0000')
  await page.getByRole('button', { name: '应用 UID 高亮' }).click()
  await expect(page.getByText(/无效 UID/)).toBeVisible()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(list.getByRole('listitem')).toHaveCount(3)
})

for (const mode of ['account', 'local'] as const) {
  test(`watch list in two ${mode} windows keeps room settings and blocks overflow on undo, import and both stars`, async ({ context, page }) => {
    const folder = await mkdtemp(join(tmpdir(), 'dd-watch-list-'))
    const key = 'openvup-dd:danmaku-setup'
    const user = { id: 'fixture-A', name: '本地测试账号' }
    const initial = parseSetup({ rooms: ['8101'], autoJoinReviewed: true, highlightUids: ['10000'] })
    const stored = () => mode === 'account' ? readSetup(folder, user.id) :
      page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key)
    try {
      if (mode === 'account') await saveSetup(folder, user.id, initial)
      else await context.addInitScript(({ key, initial }) => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(initial))
      }, { key, initial })
      await context.route('**/api/dd/live/**', async route => {
        const request = route.request()
        const path = new URL(request.url()).pathname
        if (path.endsWith('/setup')) {
          if (mode === 'local') return route.fulfill({ json: { mode } })
          if (request.method() === 'PUT') {
            expect(request.headers()['x-dd-account']).toBe(user.id)
            const body = Readable.from([request.postDataBuffer()!]) as IncomingMessage
            try { await saveSetup(folder, user.id, await incomingSetup(body)) }
            catch (error) {
              if (!(error instanceof SetupConflict)) throw error
              return route.fulfill({ status: 409, json: { user, setup: await stored() } })
            }
          }
          return route.fulfill({ json: { mode, user, setup: await stored() } })
        }
        if (path.endsWith('/channels')) return route.fulfill({ json: { rooms: rooms.slice(0, 1) } })
        if (path.endsWith('/feed') || path.endsWith('/stream')) {
          return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' })
        }
        return route.fulfill({ json: { found: false, avatars: {}, anchors: [], items: [], packs: [] } })
      })

      const other = await context.newPage()
      const count = (p: Page) => p.locator('.danmaku-uid-count').first()
      const field = (p: Page) => p.getByRole('textbox', { name: '指定高亮 UID' })
      const size = page.getByRole('slider', { name: '弹幕字号', exact: true })
      for (const p of [page, other]) {
        await p.goto('/')
        await p.getByTestId('room').first().waitFor()
        await p.getByTestId('sidebar-tab-danmaku').click()
        await expect(count(p)).toContainText('1 人')
      }
      await size.fill('26')
      await expect.poll(async () => (await stored()).roomOverrides['8101']?.size).toBe(26)
      // The other window did not load the first window's per-room changes.
      await other.getByRole('slider', { name: '弹幕不透明度' }).fill('85')
      await expect.poll(async () => (await stored()).roomOverrides['8101']?.opacity).toBe(85)
      expect((await stored()).roomOverrides['8101'].size).toBe(26)
      await field(other).fill('99998')
      await field(other).press('Enter')
      await expect(count(page)).toContainText('2 人')
      expect((await stored()).roomOverrides['8101'].size).toBe(26)
      await page.reload()
      await page.getByTestId('room').first().waitFor()
      await page.getByTestId('sidebar-tab-danmaku').click()
      await expect(size).toHaveValue('26')

      const full = Array.from({ length: maxHighlightUids }, (_, i) => String(10000 + i))
      await page.getByRole('button', { name: '批量编辑', exact: true }).click()
      await field(page).fill(full.join('\n'))
      await page.getByRole('button', { name: '应用 UID 高亮' }).click()
      await expect(count(other)).toContainText('1024 人')
      await page.locator('.uid-watch-list [data-uid="10000"]').getByRole('button', { name: /移除/ }).click()
      await expect(count(other)).toContainText('1023 人')
      await field(other).fill('99998')
      await field(other).press('Enter')
      await expect(count(page)).toContainText('1024 人')
      await page.getByRole('button', { name: '撤销', exact: true }).click()
      await expect(page.locator('.danmaku-uid-notice')).toContainText('1024')
      await field(other).fill('99999 99997')
      await field(other).press('Enter')
      await expect(other.locator('.danmaku-uid-notice')).toContainText('1024')
      await other.getByTestId('topbar-spotlight-btn').click()
      await other.getByTestId('dd-spotlight-input').fill('uid:99999')
      await expect(other.getByTestId('spotlight-item-uid').getByRole('button', { name: '名单已满' })).toBeDisabled()
      await other.keyboard.press('Escape')
      await other.goto('/?view=danmaku&mode=events&rooms=8101&follow=0')
      await other.getByTestId('uid-lookup-input').fill('99999')
      await other.getByTestId('uid-lookup-input').press('Enter')
      await expect(other.getByTestId('uid-toggle-watch-btn')).toBeDisabled()
      await size.fill('25')
      await expect.poll(async () => (await stored()).roomOverrides['8101'].size).toBe(25)
      expect((await stored()).highlightUids).toEqual([...full.slice(1), '99998'])
      expect((await stored()).roomOverrides['8101'].opacity).toBe(85)
      if (mode === 'account') {
        // An unseen UID change conflicts with a removal in this same save window.
        const latest = (await stored())
        await saveSetup(folder, user.id, { ...latest, highlightUids: ['70000'] })
        await page.locator('.uid-watch-list [data-uid="10001"]').getByRole('button', { name: /移除/ }).click()
        await size.fill('23')
        await expect(count(page)).toContainText('1 人')
        await expect.poll(async () => (await stored()).roomOverrides['8101'].size).toBe(23)
        expect((await stored()).highlightUids).toEqual(['70000'])
        await expect(page.getByText('未能保存弹幕设置。')).toBeVisible()
      }
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
}

test('watch bank separates room IDs from hosts and pages through local records without re-saving a synced list', async ({ page }) => {
  const queries: string[] = []
  const missingFace = 'https://i0.hdslb.com/bfs/face/missing.png'
  await page.route(missingFace, route => route.abort())
  await page.route('**/api/dd/live/engine/uid/**', route => {
    const url = new URL(route.request().url())
    const uid = url.pathname.split('/').at(-1)!
    queries.push(uid + url.search)
    return route.fulfill({ json: uid !== '202' ? { found: false } : {
      found: true, footprint: {
        uid, names: ['晚安观众'], lastSeenAt: Date.now() - 5000,
        recentEvents: [{ senderUid: uid, senderAvatar: missingFace }],
      },
    } })
  })
  await page.setViewportSize({ width: 1100, height: 640 })
  await openWall(page, 2, '101')
  await page.getByTestId('sidebar-tab-danmaku').click()
  const uids = ['101', '8101', '202', '303', '404', '505', '606', '707', '808']
  await page.evaluate(highlightUids => {
    const other = new BroadcastChannel('openvup-dd:focus-bus:local')
    other.postMessage({ type: 'uid-watch-sync', senderId: 'wall', highlightUids })
    other.close()
  }, uids)
  const list = page.getByRole('list', { name: '全局高亮名单' })
  const row = (uid: string) => list.locator('[data-uid="' + uid + '"]')
  await expect(list.getByRole('listitem')).toHaveCount(8)
  await expect(row('101')).toContainText(rooms[0].name)
  await expect(row('101').getByText('主播', { exact: true })).toBeVisible()
  await expect(row('8101')).toContainText('暂无昵称')
  await expect(row('202')).toContainText('晚安观众')
  await expect(row('202').locator('.uid-watch-avatar')).toHaveText('晚')
  await expect(list).not.toContainText('刚刚发言')
  await expect.poll(() => queries.length).toBe(8)
  await page.getByRole('button', { name: /显示更多（剩余 1 人）/ }).click()
  await expect(row('808')).toBeVisible()
  await expect.poll(() => queries.slice().sort()).toEqual([...uids].sort())
  expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!))
  expect(stored.highlightUids ?? []).toEqual([])
})

// On a high-DPI wall Chromium can report correct rectangles while the
// compositor drops entire tiles. Sample the mock video fill away from labels.
async function checkPaintedRooms(page: Page, board: Locator, path?: string) {
  const png = await page.screenshot({ path, animations: 'disabled' })
  const samples = await board.evaluate(async (wall, data) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
    return Array.from(wall.querySelectorAll('.tile-video'), video => {
      const box = video.getBoundingClientRect()
      return [.2, .8].map(fraction => {
        const x = Math.floor((box.x + box.width * fraction) * image.naturalWidth / innerWidth)
        const y = Math.floor((box.y + box.height * fraction) * image.naturalHeight / innerHeight)
        ctx.drawImage(image, x, y, 1, 1, 0, 0, 1, 1)
        return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)]
      })
    })
  }, png.toString('base64'))
  expect(samples).toHaveLength(9)
  for (const [index, points] of samples.entries()) {
    for (const rgb of points) {
      expect(rgb.every((value, i) => Math.abs(value - [6, 7, 9][i]) <= 4),
        'Room ' + (index + 1) + ' expected #060709 video fill, got ' + rgb).toBe(true)
    }
  }
}

for (const scale of [1, 1.5]) {
  test.describe(`watch stage at ${scale * 100}%`, () => {
    test.use({ deviceScaleFactor: scale, hasTouch: true, viewport: { width: 2560, height: 1439 } })

    test('three pinned rooms keep the shelf covered and controls in the header', async ({ page }, info) => {
      await openWall(page, 9)
      const board = page.getByTestId('pane-board')
      const sources = page.getByTestId('sidebar-sources-section')
      const pinned = board.locator('[data-pinned="true"]')
      for (const [index, room] of rooms.slice(0, 3).entries()) {
        await sources.getByRole('button', { name: '加入主焦点 ' + room.name, exact: true }).click()
        await expect(pinned).toHaveCount(index + 1)
        await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)
      }
      const header = page.getByRole('banner')
      const bar = header.getByTestId('topbar-multi-focus')
      const menu = bar.getByRole('button', { name: '多焦点更多操作' })
      const split = board.getByRole('separator', { name: '主焦点区域宽度比例' })
      const shelf = board.getByRole('separator', { name: '主画面高度' })
      const backdrop = board.locator('.focus-stage-backdrop')
      const handleOpacity = () => split.evaluate(el => getComputedStyle(el, '::before').opacity)
      await expect(board).toHaveAttribute('data-focus-mode', 'shelf')
      await expect(board.locator('[data-rail="true"]')).toHaveCount(6)
      await expect.poll(handleOpacity).toBe('0')
      await expect(backdrop).toHaveCSS('border-radius', '17px')
      await expect(backdrop).toHaveCSS('background-image', 'none')
      await expect(board).toHaveCSS('border-radius', '0px')
      await expect(board).toHaveCSS('mask-image', /radial-gradient/)
      await expect(board).toHaveCSS('mask-composite', /exclude/)
      await expect.poll(() => pinned.evaluateAll(items => items.every(slot => {
        const tile = slot.querySelector('article')!
        const style = getComputedStyle(tile)
        const toolbar = getComputedStyle(tile.querySelector('.tile-toolbar')!)
        return style.borderRadius === '12px' && style.borderWidth === '1px'
          && toolbar.borderBottomLeftRadius === '11px' && toolbar.borderBottomRightRadius === '11px'
          && getComputedStyle(slot).padding === '5px'
      }))).toBe(true)

      await header.getByRole('button', { name: '打开发送弹幕面板' }).click()
      await expect(page.getByTestId('danmaku-composer')).toBeVisible()
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
        await expectClickable(menu)
        await expect(backdrop).toHaveCSS('background-color', theme === 'dark' ? 'rgb(15, 16, 20)' : 'rgb(242, 242, 246)')
        await checkPaintedRooms(page, board, process.env.DD_WATCH_EVIDENCE ? info.outputPath(theme + '.png') : undefined)
      }
      await split.hover()
      await expect.poll(handleOpacity).toBe('1')
      const box = (await split.boundingBox())!
      await page.mouse.down()
      await page.mouse.move(box.x - 100, box.y + box.height / 2, { steps: 5 })
      await page.mouse.up()
      await expect.poll(async () => Number(await split.getAttribute('aria-valuenow'))).toBeLessThan(50)
      await split.press('Home')
      await expect(split).toHaveAttribute('aria-valuenow', '50')
      await split.press('ArrowRight')
      await expect(split).toHaveAttribute('aria-valuenow', '53')
      await menu.click()
      await bar.getByRole('menuitem', { name: '重置比例' }).click()
      await expect(split).toHaveAttribute('aria-valuenow', '50')
      await bar.getByRole('radio', { name: '上下叠放' }).click()
      await expect(board).toHaveAttribute('data-focus-mode', 'rail')
      await expect(backdrop).toHaveCount(0)
      await bar.getByRole('radio', { name: '左右并排' }).click()
      await page.getByRole('button', { name: '收起发送弹幕面板' }).click()
      await header.getByRole('button', { name: '隐藏观看控制' }).click()
      await expect(sources).toBeHidden()
      await page.setViewportSize({ width: 1550, height: 650 })
      await expect.poll(() => board.evaluate(el => el.clientWidth)).toBeGreaterThan(1450)

      // Drive the real touch pointer capture path, including release outside the original strip.
      const cdp = await page.context().newCDPSession(page)
      await shelf.hover({ trial: true, position: { x: 100, y: 7 } })
      const stage = (await board.boundingBox())!
      const edge = (await shelf.boundingBox())!
      const x = edge.x + 100
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: edge.y + edge.height / 2 }] })
      await expect(shelf).toHaveAttribute('data-resizing')
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: stage.y + stage.height * .8 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: stage.y + stage.height * .9 }] })
      await expect(shelf).toHaveAttribute('aria-valuenow', '82')
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await cdp.detach()
      await expect(shelf).not.toHaveAttribute('data-resizing')
      await board.evaluate(el => { el.scrollTop = el.scrollHeight })
      await expect.poll(() => board.evaluate(el => el.scrollTop)).toBeGreaterThan(20)
      await expect.poll(() => backdrop.evaluate(el => {
        const b = el.getBoundingClientRect()
        const wall = el.parentElement!.getBoundingClientRect()
        return Math.abs(wall.top - b.top) < 1 && [2, b.width / 2, b.width - 2].every(dx =>
          !document.elementFromPoint(b.x + dx, b.bottom - 10)?.closest('[data-rail="true"]'))
      })).toBe(true)
      if (process.env.DD_WATCH_EVIDENCE) await page.screenshot({ path: info.outputPath('scrolled.png') })
      const title = board.locator('[data-rail="true"] [data-pane-handle="title"]').last()
      await title.hover()
      const band = (await backdrop.boundingBox())!
      await page.mouse.down()
      await page.mouse.move(band.x + 2, band.y + band.height - 10, { steps: 6 })
      await expect(board).toHaveAttribute('data-drag-active', 'true')
      await expect(board.locator('[data-rail="true"][data-drop-target="true"]')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await page.mouse.up()
      await expect(pinned).toHaveCount(3)

      await page.setViewportSize({ width: 390, height: 844 })
      await menu.click()
      await expectClickable(bar.getByRole('menuitem', { name: '重置比例' }))
      await page.keyboard.press('Escape')
      await expect(menu).toBeFocused()
      await bar.getByRole('button', { name: '恢复等大' }).click()
      await expect(pinned).toHaveCount(0)
    })
  })
}
