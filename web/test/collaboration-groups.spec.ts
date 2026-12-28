import { choose } from './choice.ts'
import { expect, test, type Locator, type Page } from '@playwright/test'

const id = (n: number) => String(100000000000 + n)
const trio = [id(1), id(2), id(3)]

class GroupsPanel {
  readonly page: Page
  readonly panel: Locator

  constructor(page: Page) {
    this.page = page
    this.panel = page.getByTestId('sidebar-sources-section')
  }

  button(name: string | RegExp) {
    return this.panel.getByRole('button', { name, exact: typeof name === 'string' })
  }

  get create() { return this.button('新建联动') }
  get submit() { return this.button(/^创建联动/) }
  get save() { return this.button('保存修改') }
  get group() { return this.button(/^编辑 \d+ 人联动/) }
  get pool() { return this.panel.getByRole('group', { name: '可加入的主播' }) }
  get tray() { return this.panel.getByRole('group', { name: '联动成员', exact: true }) }
  get picker() { return this.panel.getByRole('group', { name: '选择联动成员' }) }
  pick(n: number) { return this.picker.getByRole('checkbox', { name: new RegExp('#' + id(n)) }) }
  add(n: number) { return this.button(new RegExp('^加入 .*#' + id(n))) }
  remove(n: number) { return this.button(new RegExp('^移出 .*#' + id(n))) }

  saved() {
    return this.page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!).collaborationGroups)
  }

  async drag(from: Locator, to: Locator) {
    await from.hover()
    const box = await to.boundingBox()
    if (!box) throw new Error('Drop target is not visible')
    await this.page.mouse.down()
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 })
  }
}

async function openGroups(page: Page, count: number, groups: string[][] = [], ended?: string) {
  const rooms = Array.from({ length: count }, (_, i) => ({
    id: id(i + 1), name: i < 2 ? '青禾' : i === 2 ? '小柚' : i === 3 ? '凛月' : '海盐的周末音乐直播间与朋友们一起唱歌 ' + i,
    live: true, title: '',
  }))
  // Startup only restores rooms that are live. Include a former room when
  // testing that the saved selection is pruned before the picker opens.
  if (ended) rooms.push({ id: ended, name: '已下播', live: false, title: '' })
  await page.addInitScript(setup => {
    const key = 'openvup-dd:danmaku-setup'
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(setup))
  }, { rooms: rooms.map(room => room.id), collaborationGroups: groups, autoJoinReviewed: true })
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({
    json: { avatars: Object.fromEntries(rooms.map(room => [room.id, `https://i0.hdslb.com/bfs/face/${room.id}.png`])) },
  }))
  await page.route('https://i0.hdslb.com/bfs/face/*.png', route => route.request().url().includes(id(2))
    ? route.abort()
    : route.fulfill({
      contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQmcAAAAASUVORK5CYII=', 'base64'),
    }))
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  for (const path of ['feed', 'engine/stream']) {
    await page.route('**/api/dd/live/' + path + '?*', route => route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 60000\n\n',
    }))
  }
  await page.goto('/')
  if (count) await expect(page.getByTestId('room')).toHaveCount(count)
  if (page.viewportSize()!.width <= 960) await page.getByRole('navigation', { name: '快捷控制' }).getByRole('button', { name: '观看控制', exact: true }).click()
  await page.getByTestId('sidebar-tab-sources').click()
  return new GroupsPanel(page)
}

test('gives setup guidance without rooms and preserves disconnected groups by room number', async ({ page }) => {
  const view = await openGroups(page, 0, [['7171', '7272']])
  await expect(view.group).toHaveAccessibleName(/未接入 #7171.*未接入 #7272/)
  await view.group.press('Enter')
  await expect(view.button('移出 未接入 #7171')).toBeVisible()
  await view.button('解散联动').press('Enter')
  await expect(view.button('取消解散')).toBeFocused()
  await view.button('确认解散').press('Enter')
  await expect(view.group).toHaveCount(0)
  await expect(view.create).toBeDisabled()
  await expect(view.create).toHaveAttribute('title', /请先接入至少两个/)
  await expect(view.button('来源面板')).toBeFocused()
  expect(await view.saved()).toEqual([])
})

test('identifies same-name rooms, loads portraits with a fallback and creates a group from the keyboard', async ({ page }) => {
  const view = await openGroups(page, 3, [], id(4))
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!).rooms)).toEqual(trio)
  await view.create.press('Enter')
  await expect(view.pick(1)).toBeFocused()
  await expect(view.pick(4)).toHaveCount(0)
  await expect(view.pick(1).locator('img')).toHaveAttribute('src', /100000000001.png/)
  await expect(view.pick(2).getByText('青', { exact: true })).toBeVisible()
  await view.picker.getByText('#' + id(1)).click()
  await expect(view.pick(1)).toBeChecked()
  await expect(view.submit).toBeDisabled()
  await view.pick(2).press('Space')
  await expect(view.pick(2)).toBeChecked()
  await expect(view.panel.getByText('已选 2 人')).toBeVisible()
  await view.button('清空').click()
  await expect(view.pick(2)).not.toBeChecked()
  await view.pick(2).press('Space')
  await view.pick(1).press('Space')
  await view.submit.press('Enter')
  await expect(view.group).toBeFocused()
  await expect(view.group).toContainText('焦点 · 青禾')
  await expect(view.create).toHaveCount(0)
  await expect(view.group.locator('[data-face]').first()).toHaveAttribute('data-face', id(1))
  expect(await view.saved()).toEqual([[id(2), id(1)]])
  await view.group.press('Enter')
  await view.remove(2).press('Space')
  await expect(view.save).toBeDisabled()
  await view.add(3).press('Space')
  await view.save.press('Enter')
  expect(await view.saved()).toEqual([[id(1), id(3)]])
})

test('clears a pending selection when the other room leaves the wall', async ({ page }) => {
  const view = await openGroups(page, 2)
  await view.create.click()
  await view.pick(1).check()
  await page.getByRole('button', { name: '移除 青禾', exact: true }).last().click()
  await expect(view.pick(1)).toBeDisabled()
  await expect(view.pick(1)).not.toBeChecked()
  await expect(view.panel.getByText('已选 0 人')).toBeVisible()
  await expect(view.submit).toBeDisabled()
})

test('keeps the whole three-room group visible when moving an open panel to a short drawer', async ({ page }) => {
  const view = await openGroups(page, 3)
  await view.create.click()
  await page.setViewportSize({ width: 800, height: 540 })
  await page.getByRole('navigation', { name: '快捷控制' }).getByRole('button', { name: '观看控制', exact: true }).click()
  await view.pick(1).press('Space')
  await view.pick(2).press('Space')
  await expect(view.submit).toBeEnabled()
  await expect(view.submit).toBeInViewport({ ratio: .99 })
  await expect(view.button('清空')).toBeInViewport({ ratio: .99 })
  await expect(view.pick(2)).toBeFocused()
})

test('keeps the whole three-room group visible when editing and saving in a short drawer', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 540 })
  const view = await openGroups(page, 5)
  await view.create.click()
  await expect(view.pick(5)).toBeInViewport({ ratio: .99 })
  await view.pick(1).check()
  await view.pick(2).check()
  await expect(view.submit).toBeInViewport({ ratio: .99 })
  await view.submit.click()
  await expect(view.group).toBeInViewport({ ratio: .99 })
  await view.group.click()
  for (const target of [view.remove(1), view.button('添加成员'), view.add(3), view.save]) {
    await expect(target).toBeInViewport({ ratio: .99 })
  }
  await view.drag(view.add(3), view.button('添加成员'))
  await page.mouse.up()
  await expect(view.remove(3)).toBeInViewport({ ratio: .99 })
  await view.save.click()
  await expect(view.group).toContainText('3 人联动')
  await view.group.click()
  await expect(view.add(4)).toBeInViewport({ ratio: .99 })
  await expect(view.add(5)).toBeInViewport({ ratio: .99 })
  await view.drag(view.add(4), view.button('添加成员'))
  await page.mouse.up()
  for (const target of [view.remove(4), view.button('添加成员'), view.add(5), view.save]) {
    await expect(target).toBeInViewport({ ratio: .99 })
  }
  expect(await view.panel.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  await view.save.click()
  await expect(view.group).toContainText('4 人联动')
})

test('bounds long names and keeps the last of 16 rooms reachable on a narrow light surface', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('openvup-dd:theme', 'light'))
  await page.setViewportSize({ width: 800, height: 540 })
  const view = await openGroups(page, 16)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await view.create.click()
  await expect(view.picker.getByRole('checkbox')).toHaveCount(16)
  await expect.poll(() => view.picker.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true)
  await view.pick(16).press('Space')
  await expect(view.pick(16)).toBeChecked()
  await expect(view.pick(16)).toBeInViewport()
  await page.getByTestId('sidebar-tab-audio').click()
  await page.getByTestId('sidebar-tab-sources').click()
  await expect(view.pick(16)).toBeChecked()
  await view.pick(1).check()
  await view.pick(2).check()
  await expect(view.submit).toBeInViewport({ ratio: .99 })
  await expect(page.getByRole('heading', { name: '观看控制' })).toBeInViewport({ ratio: .98 })
  await expect.poll(() => view.panel.evaluate(el => el.scrollTop)).toBe(0)
  await view.submit.click()
  await expect(view.group).toHaveAccessibleName(/#100000000016/)
  expect(await view.panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await view.group.click()
  await view.button('解散联动').click()
  await expect(view.button('确认解散')).toBeInViewport({ ratio: 1 })
  await view.button('确认解散').click()
  await view.create.click()
  await expect(view.pick(16)).not.toBeChecked()
})

test('drags a portrait in and out, commits the draft on save and keeps the second group intact on reload', async ({ page }) => {
  const groups = [trio, [id(5), id(6)]]
  const view = await openGroups(page, 6, groups)
  const first = view.button(/^编辑 3 人联动/)
  await expect(view.group).toHaveCount(2)
  await expect(view.button('聚焦来源 小柚')).toHaveCount(0)
  await first.click()
  await expect(view.pool.getByRole('button')).toHaveCount(1)
  await view.drag(view.add(4), view.button('添加成员'))
  await expect(view.panel.getByText('松开，将凛月加入联动')).toBeVisible()
  await expect(view.tray).toHaveAttribute('data-target')
  await expect(view.tray).toHaveCSS('outline-style', 'solid')
  await page.mouse.up()
  await expect(view.remove(4)).toBeVisible()
  await expect(view.tray.getByRole('button')).toHaveCount(4)
  await view.drag(view.remove(3), view.panel.getByText('拖到这里移出联动'))
  await expect(view.panel.getByText('松开，将小柚移出联动')).toBeVisible()
  await page.mouse.up()
  await expect(view.add(3)).toBeVisible()
  expect(await view.saved()).toEqual(groups)
  await view.save.click()
  const changed = [[id(1), id(2), id(4)], groups[1]]
  expect(await view.saved()).toEqual(changed)
  await page.reload()
  await expect(first).toContainText('青禾、青禾、凛月')
  await expect(view.button('聚焦来源 小柚')).toBeVisible()
  await first.click()
  await view.button('解散联动').click()
  await view.button('取消解散').click()
  await expect(view.remove(4)).toBeVisible()
  await view.button('解散联动').click()
  await view.button('确认解散').click()
  expect(await view.saved()).toEqual([groups[1]])
  await expect(page.getByTestId('room')).toHaveCount(6)
})

test('cancels a drag with Escape or an invalid drop, allows a targeted swap and discards unsaved changes', async ({ page }) => {
  const view = await openGroups(page, 4, [trio])
  await view.group.click()
  await view.remove(1).hover()
  await page.mouse.down()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(view.remove(1)).toBeVisible()
  await view.drag(view.add(4), view.button('添加成员'))
  await expect(view.panel.getByText('松开，将凛月加入联动')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(view.add(4)).toBeVisible()
  await expect(view.tray).not.toHaveAttribute('data-target')
  await view.drag(view.remove(3), page.getByTestId('sidebar-tab-audio'))
  await page.mouse.up()
  await expect(view.remove(3)).toBeVisible()
  await view.drag(view.add(4), view.remove(3))
  await expect(view.panel.getByText('松开，用凛月替换小柚')).toBeVisible()
  await page.mouse.up()
  await expect(view.remove(4)).toBeVisible()
  await expect(view.add(3)).toBeVisible()
  await view.button('取消').click()
  await expect(view.group).toContainText('青禾、青禾、小柚')
  expect(await view.saved()).toEqual([trio])
  await view.group.click()
  await view.remove(1).click()
  await view.remove(2).click()
  await expect(view.save).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(view.group).toBeFocused()
  expect(await view.saved()).toEqual([trio])
})

test('cleans up an interrupted drag when the candidate leaves and supports a new drag immediately', async ({ page }) => {
  const view = await openGroups(page, 5, [trio])
  await view.group.click()
  await view.drag(view.add(4), view.button('添加成员'))
  await expect(view.panel.getByText('松开，将凛月加入联动')).toBeVisible()
  await page.getByRole('button', { name: '移除 凛月', exact: true }).press('Enter')
  await expect(view.add(4)).toHaveCount(0)
  await expect(view.tray).not.toHaveAttribute('data-target')
  await expect(page.locator('.collab-ghost')).toHaveCount(0)
  await page.mouse.up()
  await view.drag(view.add(5), view.button('添加成员'))
  await page.mouse.up()
  await expect(view.remove(5)).toBeVisible()
  await view.save.click()
  expect(await view.saved()).toEqual([[...trio, id(5)]])
})

test('reports local save errors in the source panel without stopping any room', async ({ page }) => {
  const view = await openGroups(page, 3, [trio])
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'openvup-dd:danmaku-setup') throw new DOMException('Quota reached', 'QuotaExceededError')
      setItem.call(this, key, value)
    }
  })
  await view.group.click()
  await view.remove(3).click()
  await view.save.click()
  await expect(view.panel.getByRole('alert')).toContainText('设置未能保存')
  await expect(page.getByTestId('room')).toHaveCount(3)
  expect(await view.saved()).toEqual([trio])
})

test('limits large avatar stacks and makes all sixteen members reachable for editing', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 540 })
  const all = Array.from({ length: 16 }, (_, i) => id(i + 1))
  const view = await openGroups(page, 16, [all])
  await expect(view.group.locator('[data-face]')).toHaveCount(3)
  await expect(view.group.getByText('+13')).toBeVisible()
  await view.group.click()
  await expect(view.tray.getByRole('button')).toHaveCount(16)
  await view.remove(16).press('Space')
  await expect(view.add(16)).toBeInViewport({ ratio: .99 })
  await expect(view.save).toBeInViewport({ ratio: .99 })
  await view.save.click()
  expect(await view.saved()).toEqual([all.slice(0, 15)])
})

test('keeps shortcuts for grouped rooms and moves the focus portrait without rewriting the saved order', async ({ page }) => {
  const view = await openGroups(page, 3, [trio])
  const shortcut = view.button(/^成员操作/)
  await shortcut.click()
  await view.button('聚焦来源 小柚').click()
  await expect(view.group).toContainText('焦点 · 小柚')
  await expect(view.group.locator('[data-face]').first()).toHaveAttribute('data-face', id(3))
  await expect(view.button('进入工坊 小柚')).toBeVisible()
  await expect(view.button('加入主焦点 小柚')).toBeVisible()
  await shortcut.click()
  await expect(view.button('聚焦来源 小柚')).toHaveCount(0)
  expect(await view.saved()).toEqual([trio])
})

test('binds live rooms, plays the focused feed, and scopes interactions to the group', async ({ page }) => {
  const rooms = [
    { id: '7101', name: '联动甲', fixture: 'studio' },
    { id: '7102', name: '联动乙', fixture: 'stage' },
    { id: '7103', name: '独立丙', fixture: 'arcade' },
  ].map(room => ({ ...room, title: room.id === '7103' ? '独立歌回' : '', live: true, playback: `http://127.0.0.1:8765/${room.fixture}/master.m3u8` }))
  const packet = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await page.route('**/api/dd/live/channels*', route => {
    const wanted = new URL(route.request().url()).searchParams.get('rooms')?.split(',')
    return route.fulfill({ json: { rooms: wanted ? rooms.filter(room => wanted.includes(room.id)) : rooms } })
  })
  await page.route('**/api/dd/live/directory?*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  let subscriptions = 0
  await page.route('**/api/dd/live/feed?*', route => {
    subscriptions++
    const now = Date.now()
    const body = rooms.map(({ id, name }) =>
      packet('room', { roomId: id, phase: 'joined' })
      + packet('danmaku', { id: `dm-${id}`, roomId: id, text: `${name}弹幕`, occurredAt: now })
      + packet('gift', { id: `gift-${id}`, roomId: id, giftName: `${name}礼物`, quantity: 1, occurredAt: now })
      + packet('superchat', {
        id: `sc:${id}:1`, roomId: id, text: `${name}SC`, amount: 50,
        occurredAt: now, durationSec: 120, expiresAt: now + 120_000,
      }),
    ).join('')
    return route.fulfill({ contentType: 'text/event-stream', body: `retry: 60000\n\n${body}` })
  })

  let sendGifts!: () => void
  const trigger = new Promise<void>(resolve => { sendGifts = resolve })
  await page.route('**/api/dd/live/engine/stream?*', async route => {
    await trigger
    const events = rooms.map(({ id, name }, index) => ({
      id: 'gift:' + id, seq: index + 1, roomId: id, roomSessionId: id + ':s1',
      kind: 'gift', giftName: name + '礼物', quantity: 1, occurredAt: Date.now(),
      tier: 'S', amountRmb: 500, isPaid: true, text: '送出 ' + name + '礼物 ×1',
    }))
    await route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' + packet('events', events) })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const tile = (name: string) => page.getByRole('article', { name, exact: true })
  const video = (name: string) => tile(name).locator('video')
  for (const { name } of rooms) {
    await expect(tile(name)).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
    await expect.poll(() => video(name).evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(.15)
  }

  await page.getByTestId('topbar-audio-btn').click()
  await page.getByTestId('sidebar-tab-audio').click()
  await page.getByRole('radio', { name: '多路混音' }).click()
  const tracks = page.getByRole('group', { name: '混音来源' })
  for (const { name } of rooms) {
    await tracks.getByRole('checkbox', { name: `混入 ${name}`, exact: true }).setChecked(true)
    await expect.poll(async () => +(await video(name).getAttribute('data-gain') ?? 0)).toBeGreaterThan(0)
  }
  await expect.poll(async () => +(await page.getByTestId('audio-meter').getAttribute('data-level') ?? 0)).toBeGreaterThan(.01)

  await page.getByTestId('sidebar-tab-sources').click()
  const view = new GroupsPanel(page)
  await view.create.click()
  const picker = view.picker
  await picker.getByRole('checkbox', { name: '联动甲' }).check()
  await picker.getByRole('checkbox', { name: '联动乙' }).check()
  await view.submit.click()
  await page.getByTestId('sidebar-tab-audio').click()
  await expect.poll(async () => +(await video('联动甲').getAttribute('data-gain') ?? 0)).toBeGreaterThan(0)
  await expect(video('联动乙')).toHaveAttribute('data-gain', '0.000')
  await expect.poll(async () => +(await video('独立丙').getAttribute('data-gain') ?? 0)).toBeGreaterThan(0)
  const mixFocus = tracks.getByRole('checkbox', { name: '混入 联动甲', exact: true })
  await mixFocus.setChecked(false)
  await tile('联动乙').getByRole('button', { name: '静音 联动乙' }).click()
  await expect(video('联动甲')).toHaveAttribute('data-gain', '0.000')
  await tile('联动乙').getByRole('button', { name: '取消静音 联动乙' }).click()
  await mixFocus.setChecked(true)

  const grouped = tile('联动甲').locator('[data-collaboration-rooms="7101,7102"]')
  await expect(grouped).toBeAttached()
  sendGifts()
  const dock = grouped.getByTestId('live-gift-dock')
  await expect(dock).toBeVisible()
  for (const { id, name } of rooms.slice(0, 2)) {
    await expect(grouped.locator('.danmaku-flight[data-room="' + id + '"]').filter({ hasText: name + '弹幕' })).toBeAttached()
    await expect(grouped.locator('.danmaku-flight').filter({ hasText: name + '礼物' })).toHaveCount(0)
  }
  // Both members route to the same dock. On a narrow focus only one card
  // fits; dismiss its newest card to reveal the earlier member.
  const second = dock.getByTestId('live-gift-card').filter({ hasText: '联动乙礼物' })
  await expect(second).toHaveAttribute('data-room', '7102')
  if (await dock.getAttribute('data-compact') === 'true') {
    await expect(dock.getByTestId('live-gift-card')).toHaveCount(1)
    await second.hover()
    await second.getByRole('button', { name: '收起 联动乙礼物 提示' }).click()
  }
  await expect(dock.getByTestId('live-gift-card').filter({ hasText: '联动甲礼物' })).toHaveAttribute('data-room', '7101')
  await expect(grouped.locator('[data-room="7103"]')).toHaveCount(0)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(page.getByRole('link', { name: '查看联动组互动' })).toHaveAttribute('href', '?view=danmaku&mode=events&rooms=7101%2C7102&follow=0')
  await page.getByRole('switch', { name: '显示醒目留言卡片和回溯条' }).click()
  const stack = page.getByTestId('superchat-stack')
  await stack.getByRole('button', { name: '展开 2' }).click()
  await expect(stack.getByText('联动甲SC')).toBeVisible()
  await expect(stack.getByText('联动乙SC')).toBeVisible()
  await expect(stack.getByText('独立丙SC')).toHaveCount(0)
  await page.getByRole('button', { name: '醒目留言', exact: true }).click()
  const history = page.getByRole('dialog', { name: '醒目留言' })
  await expect(history.getByRole('combobox', { name: '醒目留言范围' })).toHaveAttribute('data-value', 'collaboration-group')
  await expect(history.getByText('联动甲SC')).toBeVisible()
  await expect(history.getByText('联动乙SC')).toBeVisible()
  await expect(history.getByText('独立丙SC')).toHaveCount(0)
  await history.getByRole('button', { name: '关闭醒目留言' }).click()

  await tile('联动乙').getByRole('button', { name: '选择 联动乙' }).click()
  await expect(video('联动甲')).toHaveAttribute('data-gain', '0.000')
  await expect.poll(async () => +(await video('联动乙').getAttribute('data-gain') ?? 0)).toBeGreaterThan(0)
  await expect(tile('联动乙').locator('[data-collaboration-rooms="7101,7102"]')).toBeAttached()
  await page.getByTestId('sidebar-tab-audio').click()
  await page.getByRole('radio', { name: '跟随焦点', exact: true }).click()
  await expect(video('联动甲')).toHaveAttribute('data-gain', '0.000')
  await expect.poll(async () => +(await video('联动乙').getAttribute('data-gain') ?? 0)).toBeGreaterThan(0)
  await expect(video('独立丙')).toHaveAttribute('data-gain', '0.000')
  // The decoder pressure prompt can appear over the bottom-left tile during playback.
  await tile('独立丙').hover({ position: { x: 80, y: 70 } })
  await expect(video('独立丙')).not.toHaveAttribute('data-gain', '0.000')
  await expect(video('联动乙')).toHaveAttribute('data-gain', '0.000')
  await page.getByRole('radio', { name: '自动布局' }).hover()
  await expect(video('联动乙')).not.toHaveAttribute('data-gain', '0.000')
  await tile('联动乙').getByRole('button', { name: '放大 联动乙' }).click()
  await tile('独立丙').getByRole('button', { name: '加入主焦点 独立丙' }).click()
  await tile('联动乙').getByRole('button', { name: '选择 联动乙' }).click()
  await page.getByTestId('topbar-dual-focus').hover()
  for (const name of ['联动乙', '独立丙']) {
    await expect(video(name)).toHaveAttribute('data-pan', '0')
    await expect.poll(async () => +(await video(name).getAttribute('data-gain') ?? 0)).toBeGreaterThan(0)
  }
  await expect(video('联动甲')).toHaveAttribute('data-gain', '0.000')
  const contentType = page.getByRole('combobox', { name: '独立丙 内容类型' })
  await choose(contentType, 'singing')
  expect(subscriptions).toBe(1)

  await page.reload()
  await page.getByTestId('sidebar-tab-audio').click()
  await expect(contentType).toHaveAttribute('data-value', 'singing')
  await page.getByTestId('sidebar-tab-sources').click()
  await expect(view.group).toContainText('联动甲、联动乙')
  await view.group.click()
  await view.button('解散联动').click()
  await view.button('确认解散').click()
  await expect(view.button('聚焦来源 联动乙')).toBeEnabled()
  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(page.getByRole('link', { name: '查看联动组互动' })).toHaveCount(0)
})
