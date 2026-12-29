import { expect, test, type Locator, type Page } from '@playwright/test'

async function openLocalWall(page: Page) {
  const rooms = ['小林', '青禾', '秋景', '夏至'].map((name, i) => ({
    id: String(24101 + i), name, live: true, title: '',
  }))
  await page.addInitScript(ids => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({
      rooms: ids, collaborationGroups: [ids.slice(0, 2)], autoJoinReviewed: true,
    }))
  }, rooms.map(room => room.id))
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/channels')) return route.fulfill({ json: { rooms } })
    if (path.endsWith('/setup')) return route.fulfill({ json: { mode: 'local' } })
    if (path.endsWith('/feed') || path.endsWith('/stream')) {
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' })
    }
    return route.fulfill({ json: { avatars: {}, anchors: [], items: [] } })
  })
  await page.goto('/')
  await expect(page.getByTestId('room')).toHaveCount(rooms.length)
  return page.evaluateHandle(() => {
    const events: string[] = []
    document.addEventListener('transitionrun', event => {
      const el = event.target
      if (event.propertyName !== 'translate' || !(el instanceof HTMLElement) || !el.dataset.ddPanel) return
      events.push([el.className, el.dataset.ddPanel, el.inert].join(':'))
    })
    return events
  })
}

// A reversal on the first frame may still be at opacity zero, so WebKit
// correctly cancels the entrance without starting a second transition.
async function settle(panel: Locator) {
  await panel.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)).then(() => undefined))
}

// Inspect the animation before the browser can complete a short transition.
async function move(button: Locator, panel: string) {
  return button.evaluate(async (element, selector) => {
    ;(element as HTMLElement).click()
    await new Promise(requestAnimationFrame)
    const animation = element.ownerDocument.querySelector(selector)?.getAnimations().find(a => a.id === 'dd-view')
    return (animation?.effect as KeyframeEffect | undefined)?.getKeyframes()[0].transform
  }, panel)
}

test('room list, group editor and dissolve confirmation follow the navigation direction', async ({ page }) => {
  const log = await openLocalWall(page)
  await page.getByTestId('sidebar-tab-sources').click()
  const button = (name: string | RegExp) => page.getByTestId('sidebar-sources-section').getByRole('button', { name })
  const members = button(/^成员操作/)
  await members.click()
  await expect.poll(() => log.jsonValue()).toContain('collab-members:open:false')
  await settle(page.locator('.collab-members'))
  await members.click()
  await expect.poll(() => log.jsonValue()).toContain('collab-members:closing:true')
  await expect(page.locator('.collab-members')).toHaveCount(0)
  const step = (name: string | RegExp) => move(button(name), '.collaboration')
  expect(await step('新建联动')).toBe('translateX(8px)')
  expect(await step('取消')).toBe('translateX(-8px)')
  expect(await step(/^编辑 2 人联动/)).toBe('translateX(8px)')
  expect(await step('解散联动')).toBe('translateX(8px)')
  await expect(button('取消解散')).toBeFocused()
  expect(await step('取消解散')).toBe('translateX(-8px)')
  await expect(button('解散联动')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(button(/^编辑 2 人联动/)).toBeFocused()
})

test('layout count and feedback link fields leave inert and release keyboard focus', async ({ page }) => {
  const log = await openLocalWall(page)
  const layout = page.getByRole('radio', { name: '自动布局' })
  await layout.hover()
  await expect.poll(() => log.jsonValue()).toContain('layout-count-tooltip:open:false')
  await settle(page.locator('.layout-count-tooltip'))
  await page.keyboard.press('Escape')
  await expect(layout).not.toHaveAttribute('aria-describedby', /.+/)
  await expect.poll(() => log.jsonValue()).toContain('layout-count-tooltip:closing:true')
  await page.getByRole('button', { name: '更多功能与帮助' }).click()
  await page.getByRole('menuitem', { name: '提交问题反馈' }).click()
  const link = page.getByRole('button', { name: '插入链接' })
  await link.click()
  await expect(page.getByRole('textbox', { name: '链接地址' })).toBeFocused()
  await expect.poll(() => log.jsonValue()).toContain('feedback-link-bar:open:false')
  await settle(page.locator('.feedback-link-bar'))
  await page.keyboard.press('Escape')
  await expect(link).toBeFocused()
  await expect.poll(() => log.jsonValue()).toContain('feedback-link-bar:closing:true')
  await expect(page.locator('.feedback-link-bar')).toHaveCount(0)
})

test('batch UID editing reverses in place and reduced motion skips both kinds of transition', async ({ page }) => {
  const log = await openLocalWall(page)
  await page.getByTestId('sidebar-tab-danmaku').click()
  const panel = page.getByTestId('sidebar-events-section')
  const step = (name: string) => move(panel.getByRole('button', { name, exact: true }), '#sidebar-panel-danmaku .danmaku-uid-editor')
  expect(await step('批量编辑')).toBe('translateY(8px)')
  await expect(panel.getByRole('textbox', { name: '指定高亮 UID' })).toBeFocused()
  expect(await step('取消')).toBe('translateY(-8px)')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(await step('批量编辑')).toBeUndefined()
  await page.getByTestId('sidebar-tab-sources').click()
  const members = page.getByRole('button', { name: /^成员操作/ })
  await members.click()
  await expect(page.locator('.collab-members')).toBeVisible()
  await members.click()
  await expect(page.locator('.collab-members')).toHaveCount(0)
  expect(await log.jsonValue()).not.toContain('collab-members:open:false')
})

test('timeline and gift details release actions immediately and can reverse before removal', async ({ page }) => {
  const now = Date.now()
  const room = { id: '9001', name: '甲', live: true, title: '本地样本' }
  const base = { roomId: room.id, sender: '听众', occurredAt: now }
  const packet = (name: string, data: unknown) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: [room] } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n'
      + packet('room', { roomId: room.id, phase: 'joined' })
      + packet('danmaku-batch', [{ ...base, id: 'd1', text: '查看详情' }])
      + packet('gift', { ...base, id: 'g1', giftId: '7000', giftName: '花', quantity: 2 }),
  }))
  await page.goto('/?view=danmaku&rooms=9001&mode=list')
  for (const [button, id] of [
    [page.getByTestId('danmaku-timeline-row').locator('button[aria-expanded]'), 'danmaku-row-detail'],
    [page.locator('.danmaku-gift-row-trigger'), 'danmaku-gift-detail'],
  ] as const) {
    await button.press('Enter')
    const detail = page.getByTestId(id)
    await expect(detail).toHaveAttribute('data-dd-panel', 'open')
    await expect(detail).toHaveCSS('opacity', '1')
    const retired = await button.evaluate(async (el, name) => {
      const trigger = el as HTMLButtonElement
      trigger.click()
      await new Promise(requestAnimationFrame)
      const outgoing = document.querySelector<HTMLElement>('[data-testid="' + name + '"]')
      const state = [outgoing?.inert, outgoing?.dataset.ddPanel, trigger.getAttribute('aria-expanded')]
      trigger.click()
      return state
    }, id)
    expect(retired).toEqual([true, 'closing', 'false'])
    await expect(detail).toHaveAttribute('data-dd-panel', 'open')
    await expect(detail).not.toHaveAttribute('inert', '')
    await button.press('Space')
    await expect(detail).toHaveCount(0)
    await expect(button).toBeFocused()
  }
  expect(await move(page.getByRole('button', { name: '紧凑', exact: true }), '.danmaku-gifts-list')).toBe('translateX(8px)')
})
