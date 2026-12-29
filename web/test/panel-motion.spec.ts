import { expect, test, type Locator, type Page } from '@playwright/test'

async function openWorkspace(page: Page, reducedMotion: 'reduce' | 'no-preference' = 'no-preference', autoJoinReviewed = true) {
  await page.emulateMedia({ reducedMotion })
  await page.addInitScript(() => {
    const anchors = [
      { id: '9001', name: '测试甲', title: '歌回', live: true, popularity: 20 },
      { id: '9002', name: '测试乙', title: '杂谈', live: false, popularity: null },
    ]
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({ ...request, type: 'ready' }, location.origin)
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
    // Sample CSS lifecycle events in the renderer, independent of driver latency.
    document.addEventListener('transitionrun', event => {
      const el = event.target
      if (!(el instanceof HTMLElement) || event.pseudoElement || event.propertyName !== 'translate') return
      if (el.getAttribute('role') !== 'dialog' && !el.hasAttribute('data-dd-panel')) return
      const entry = {
        label: el.querySelector('h2')?.textContent ?? el.getAttribute('aria-label'),
        closing: el.inert,
        height: el.offsetHeight,
      }
      const log = JSON.parse(sessionStorage.getItem('motion') ?? '[]')
      sessionStorage.setItem('motion', JSON.stringify([...log, entry]))
    })
  })
  await page.route('**/api/dd/live/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/setup')) return route.fulfill({
      json: { mode: 'account', user: { id: 'test', name: '面板测试' }, setup: { autoJoinReviewed } },
    })
    if (path.endsWith('/engine/search')) return route.fulfill({ json: { items: [], totalMatched: 0 } })
    if (path.includes('/engine/uid/')) return route.fulfill({ json: { found: false } })
    if (path.endsWith('/statuses')) return route.fulfill({ json: { states: { '9001': true, '9002': false } } })
    if (path.endsWith('/watch') || path.endsWith('/feed') || path.endsWith('/stream')) {
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' })
    }
    return route.fulfill({ json: { avatars: {}, rooms: [], anchors: [] } })
  })
  await page.goto('/?samples=3')
  const auto = page.getByRole('button', { name: '配置开播自动加入' })
  if (autoJoinReviewed) await expect(auto).toBeEnabled()
  return { auto, add: page.getByRole('button', { name: '添加直播源', exact: true }) }
}

async function ready(dialog: Locator) {
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveCSS('opacity', '1')
  return dialog.evaluate(el => ({
    x: parseFloat(getComputedStyle(el).getPropertyValue('--dd-from-x')),
    y: parseFloat(getComputedStyle(el).getPropertyValue('--dd-from-y')),
    height: (el as HTMLElement).offsetHeight,
  }))
}

const events = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('motion') ?? '[]'))

test('live source and auto-join open from different controls and retain the full body while returning', async ({ page }) => {
  const { add, auto } = await openWorkspace(page)
  await add.click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  const configure = dialog.getByRole('button', { name: /开播自动加入/ })
  await expect(configure).toBeVisible()
  const fromHeader = await ready(dialog)
  expect(fromHeader.y).toBeLessThan(0)
  const expected = await configure.evaluate(button => {
    const rect = button.getBoundingClientRect()
    return Math.round(Math.max(-24, Math.min(24, (rect.left + rect.width / 2 - innerWidth / 2) * .06)))
  })
  await configure.click()
  const picker = page.getByRole('dialog', { name: '开播自动加入' })
  expect((await ready(picker)).x).toEqual(expected)
  await expect(dialog).toHaveCount(0)
  await expect(picker.getByTestId('autojoin-item')).toHaveCount(2)
  await picker.getByRole('tab', { name: /直播中/ }).click()
  await expect(picker.getByTestId('autojoin-item')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(add).toBeFocused()
  await auto.click()
  const fromSide = await ready(picker)
  expect(fromSide.x).toBeGreaterThan(0)
  expect(fromSide.y).not.toEqual(fromHeader.y)
  await expect(picker.getByTestId('autojoin-item')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(auto).toBeFocused()
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0)
  expect(await events(page)).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: '添加直播源', closing: false }),
    expect.objectContaining({ label: '添加直播源', closing: true, height: fromHeader.height }),
    expect.objectContaining({ label: '开播自动加入', closing: true, height: fromSide.height }),
  ]))
})

test('menu can reverse on the keyboard and does not keep a hidden focus target', async ({ page }) => {
  await openWorkspace(page)
  const trigger = page.getByTestId('topbar-ingest-menu-btn')
  const menu = page.getByTestId('topbar-ingest-menu')
  await trigger.click()
  await expect(menu).toHaveCSS('opacity', '1')
  await page.keyboard.press('Escape')
  await trigger.press('ArrowDown')
  await expect(menu).toHaveAttribute('data-dd-panel', 'open')
  await expect(menu.locator('[role="menuitem"]:focus')).toHaveCount(1)
  await page.getByTestId('topbar-sources-btn').click()
  await ready(page.getByRole('dialog', { name: '直播来源' }))
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(menu).toHaveCount(0)
  await expect(page.locator('#root')).not.toHaveAttribute('inert', '')
})

test('reduced motion leaves no transitions or stale form state after reopening', async ({ page }) => {
  const { add } = await openWorkspace(page, 'reduce')
  const input = page.getByRole('combobox', { name: '直播源地址' })
  await add.click()
  await input.fill('123')
  await page.keyboard.press('Escape')
  await expect(add).toBeFocused()
  await add.press('Enter')
  await expect(input).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0)
  expect(await events(page)).toEqual([])
})

test('first auto-join prompt does not borrow the focus fallback as a trigger', async ({ page }) => {
  await openWorkspace(page, 'no-preference', false)
  const picker = page.getByRole('dialog', { name: '开播自动加入' })
  await ready(picker)
  expect(await picker.evaluate(el => [
    el.style.getPropertyValue('--dd-from-x'), el.style.getPropertyValue('--dd-from-y'),
  ])).toEqual(['', ''])
  await page.keyboard.press('Escape')
  await expect(page.locator('#root')).not.toHaveAttribute('inert', '')
})

test('closing a source or Spotlight cancels pending searches before the exit ends', async ({ page }) => {
  const { add } = await openWorkspace(page)
  const requests: string[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (/\/(search|uid\/\d+)$/.test(url.pathname)) requests.push(url.searchParams.get('q') ?? url.pathname)
  })
  for (const [opener, field, first, last] of [
    [add, page.getByRole('combobox', { name: '直播源地址' }), '初次搜索', '退出搜索'],
    [page.getByTestId('topbar-spotlight-btn'), page.getByTestId('dd-spotlight-input'), 'uid:88888', 'uid:99999'],
  ] as const) {
    await opener.click()
    await field.fill(first)
    await expect.poll(() => requests).toContain(first)
    // Start the new debounce and dismiss in the renderer, without a driver round trip.
    await field.evaluate(async (el, q) => {
      const input = el as HTMLInputElement
      input.value = q
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
      const close = input.closest('[role="dialog"]')?.querySelector<HTMLButtonElement>('.dialog-head button')
      if (!close) throw new Error('Missing dialog close button')
      close.click()
    }, last)
    await expect(page.locator('#root')).not.toHaveAttribute('inert', '')
    await expect(field).toHaveCount(0)
    await expect(opener).toBeFocused()
    await expect(page.locator('[data-slot="dialog-content"]')).toHaveCount(0)
  }
  expect(requests).toEqual(expect.arrayContaining(['初次搜索', 'uid:88888', expect.stringMatching(/uid\/88888$/)]))
  expect(requests.filter(entry => entry.includes('99999') || entry === '退出搜索')).toEqual([])
})
