import { expect, test, type Locator, type Page } from '@playwright/test'

async function openComposer(page: Page) {
  const rooms = ['小林', '青禾'].map((name, i) => ({
    id: String(24101 + i), name, title: '本地样本', live: true,
  }))
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))
  await page.goto('/?samples=2')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const bar = page.getByRole('region', { name: '发送弹幕面板', exact: true })
  await settle(bar)
  return {
    bar,
    room: bar.getByRole('combobox', { name: '目标直播间' }),
    menu: bar.getByTestId('composer-room-popover'),
    draft: bar.getByRole('textbox', { name: '发送弹幕内容' }),
    gift: bar.getByTestId('open-gift-dock'),
    sc: bar.getByTestId('open-sc-composer'),
  }
}

async function settle(node: Locator) {
  await expect(node).toBeVisible()
  await node.evaluate(el => Promise.allSettled(el.getAnimations().map(a => a.finished)).then(() => undefined))
}

// Collect browser events, including transitions shorter than a polling interval.
function recordMotion(page: Page) {
  return page.evaluateHandle(() => {
    const events: string[] = []
    document.addEventListener('transitionrun', event => {
      const el = event.target
      if (!(el instanceof HTMLElement) || !el.dataset.testid) return
      events.push([el.dataset.testid, el.dataset.ddPanel ?? 'step', event.propertyName, el.inert].join(':'))
    })
    document.addEventListener('animationstart', event => {
      const el = event.target
      if (!(el instanceof HTMLElement) || event.animationName !== 'composer-surface-away') return
      events.push([el.dataset.tool ?? 'bar', 'exit', el.childElementCount, el.inert, getComputedStyle(el).pointerEvents].join(':'))
    })
    return events
  })
}

test('target menus reverse toward the trigger and release focus immediately', async ({ page }) => {
  const ui = await openComposer(page)
  const log = await recordMotion(page)
  await ui.room.click()
  await settle(ui.menu)
  await expect.poll(() => log.jsonValue()).toContain('composer-room-popover:open:translate:false')
  await page.keyboard.press('Escape')
  await expect(ui.room).toBeFocused()
  await expect.poll(() => log.jsonValue()).toContain('composer-room-popover:closing:translate:true')
  await ui.room.click()
  await expect(ui.menu).toHaveAttribute('data-dd-panel', 'open')
  await expect(ui.menu.getByRole('listbox')).toBeFocused()
  await page.keyboard.press('Escape')
  await ui.gift.click()
  const target = ui.bar.getByTestId('commerce-target-trigger')
  await target.click()
  await expect(ui.bar.getByTestId('gift-room-menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(target).toBeFocused()
  await expect(ui.bar.getByTestId('gift-room-menu')).toHaveCount(0)
  await expect(ui.bar.getByTestId('gift-dock-popover')).toBeVisible()
})

test('wheel, gift and SC transitions preserve the dock and never retain a confirmation', async ({ page }) => {
  const ui = await openComposer(page)
  const log = await recordMotion(page)
  await ui.draft.fill('草稿保留')
  const dock = await ui.bar.boundingBox()
  await ui.bar.getByRole('button', { name: '打开独轮车' }).click()
  await ui.bar.getByTestId('wheel-subtab-bank').click()
  await expect.poll(() => log.jsonValue()).toContain('wheel-bank-pane:step:translate:false')
  await ui.gift.click()
  await ui.bar.getByTestId('gift-card-blindbox-star').click()
  await ui.bar.getByTestId('gift-qty-10').click()
  await ui.bar.getByTestId('gift-send-btn').click()
  await expect(ui.bar.getByTestId('gift-confirm-armed-btn')).toBeVisible()
  await ui.sc.click()
  await expect(ui.bar.getByTestId('gift-confirm-armed-btn')).toHaveCount(0)
  await ui.bar.getByTestId('sc-textarea').fill('本地预览')
  await settle(ui.bar)
  expect(await ui.bar.evaluate(el => el.getAnimations().some(animation =>
    animation instanceof CSSAnimation && animation.animationName === 'composer-float-in'
    && animation.playState === 'finished'
  ))).toBe(false)
  await ui.bar.getByTestId('sc-arm-btn').click()
  await expect(ui.bar.getByTestId('sc-confirm-bar')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(ui.bar.getByTestId('sc-confirm-bar')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(ui.bar.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await expect(ui.bar.getByTestId('sc-textarea')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(ui.sc).toBeFocused()
  await expect(ui.bar.getByTestId('sc-composer-popover')).toHaveCount(0)
  await expect.poll(() => log.jsonValue()).toContain('superchat:exit:0:true:none')
  await expect(ui.draft).toHaveValue('草稿保留')
  expect(await ui.bar.boundingBox()).toEqual(dock)
  await ui.bar.getByRole('button', { name: '收起发送弹幕面板' }).click()
  await expect.poll(() => log.jsonValue()).toContain('bar:exit:0:true:none')
})

test('#136 cancelling a review or choosing a recipient keeps Escape inside the active tool', async ({ page }) => {
  const ui = await openComposer(page)
  await ui.gift.click()
  await ui.bar.getByTestId('gift-card-blindbox-star').click()
  await ui.bar.getByTestId('gift-qty-10').click()
  await ui.bar.getByTestId('gift-send-btn').click()
  await expect(ui.bar.getByTestId('gift-confirm-armed-btn')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(ui.bar.getByTestId('gift-confirm-armed-btn')).toHaveCount(0)
  await expect(ui.bar.getByTestId('gift-stage')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(ui.bar.getByTestId('gift-stage')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(ui.gift).toBeFocused()

  await ui.gift.click()
  const recipient = ui.bar.getByTestId('commerce-target-trigger')
  await recipient.click()
  const other = ui.bar.getByTestId('gift-room-option-24102')
  await other.click()
  await expect(recipient).toContainText('青禾')
  await expect(recipient).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(ui.gift).toBeFocused()

  await ui.sc.click()
  const text = ui.bar.getByTestId('sc-textarea')
  await text.fill('修改前的草稿')
  await ui.bar.getByTestId('sc-arm-btn').click()
  await expect(ui.bar.getByTestId('sc-confirm-bar')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(ui.bar.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await expect(text).toBeFocused()
  await expect(text).toHaveValue('修改前的草稿')
  await page.keyboard.press('Escape')
  await expect(ui.sc).toBeFocused()
})

test('reduced motion skips menu transitions and the inert exit surface', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const ui = await openComposer(page)
  const log = await recordMotion(page)
  await ui.room.click()
  await settle(ui.menu)
  await page.keyboard.press('Escape')
  await expect(ui.menu).toHaveCount(0)
  await ui.gift.click()
  const panel = ui.bar.getByTestId('gift-dock-popover')
  await settle(panel)
  await panel.getByTestId('gift-card-blindbox-star').click()
  await panel.getByTestId('gift-qty-10').click()
  await panel.getByTestId('gift-send-btn').click()
  await expect(panel.getByTestId('gift-confirm-armed-btn')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel.getByTestId('gift-confirm-armed-btn')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(panel.getByTestId('gift-stage')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(ui.gift).toBeFocused()
  expect(await log.jsonValue()).toEqual([])
})
