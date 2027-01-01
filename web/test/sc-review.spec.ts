import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

// Exercise the exact bundled document with a local, non-paying IPC stand-in.
// Tauri label, origin, quote binding and replay checks live in the Rust tests.
for (const theme of ['dark', 'light', 'black']) {
  test(`#167 bundled SC review · ${theme} · keyboard, explicit click and multiline text`, async ({ page }, info) => {
    const compact = theme === 'light'
    await page.setViewportSize(compact ? { width: 360, height: 390 } : { width: 556, height: 306 })
    for (const ext of ['html', 'css', 'js']) {
      const body = readFileSync(new URL('../../desktop/src-tauri/fallback/sc-review.' + ext, import.meta.url))
      await page.route('**/sc-review.' + ext, route => route.fulfill({
        body, contentType: ext === 'js' ? 'text/javascript' : 'text/' + ext,
      }))
    }
    await page.addInitScript(({ theme, compact }) => {
      const detail = {
        remainingMs: theme === 'black' ? 2200 : 179000,
        theme, account: '小林', uid: '123456789', anchor: compact ? '星野澪'.repeat(8) : '星野澪', anchorUid: '3411239',
        room: '123', canonicalRoom: '24101', duration: '5m', amount: 100, batteries: 1000, balance: 1860,
        text: compact ? '<b>今晚的歌很好听</b>\n' + '安可！\n'.repeat(15) : '今晚的歌很好听，\n明天见！',
      }
      Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
        async invoke(name: string, { action }: { action: string }) {
          if (name !== 'dd_sc_review') throw Error('Unexpected IPC')
          sessionStorage.setItem('steps', (sessionStorage.getItem('steps') ?? '') + '/' + action)
          if (action === 'read') return detail
        },
      } })
    }, { theme, compact })
    await page.goto('/sc-review.html')
    const approve = page.locator('#approve')
    const steps = () => page.evaluate(() => sessionStorage.getItem('steps'))
    await expect(page.locator('#cancel')).toBeFocused()
    await expect(approve).toBeEnabled()
    await expect(approve).toHaveText('确认支付')
    await expect(page.locator('#payment')).toHaveText('1,000')
    await expect(page.locator('#balance')).toHaveText('1,860 → 860')
    await expect(page.locator('#price')).toHaveText('¥100')
    await expect(page.locator('#duration')).toHaveText('5 分钟')
    await expect(page.locator('#share')).toHaveJSProperty('max', 1860)
    await expect(page.locator('#share')).toHaveJSProperty('value', 1000)
    await expect(page.locator('#room')).toHaveText('123')
    await expect(page.locator('#canonical')).toHaveText('→ 24101')
    await expect(page.locator('#uid')).toHaveText('123456789')
    await expect(page.locator('#anchorUid')).toHaveText('3411239')
    if (!compact) {
      await expect(page.locator('#canonical')).toBeInViewport({ ratio: 1 })
      await expect(page.locator('#text')).toBeInViewport({ ratio: 1 })
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    for (const selector of ['#payment', '#balance', '#approve', '#cancel']) {
      await expect(page.locator(selector)).toBeInViewport({ ratio: 1 })
    }
    await page.screenshot({ path: info.outputPath('sc-review-' + theme + '.png') })
    await approve.press('Enter')
    await approve.evaluate(button => (button as HTMLButtonElement).click())
    expect(await steps()).toBe('/read/ready')
    if (theme === 'black') {
      await expect(page.locator('#expiry')).toHaveClass(/urgent/)
      await expect(approve).toBeDisabled()
      await expect(page.locator('#notice')).toContainText('报价已过期')
      await page.locator('#cancel').click()
      expect(await steps()).toBe('/read/ready/cancel')
    } else if (compact) {
      await expect(page.locator('#count')).toContainText('可滚动')
      await expect(page.locator('#account')).toBeInViewport()
      await page.locator('#canonical').scrollIntoViewIfNeeded()
      await expect(page.locator('#canonical')).toBeInViewport({ ratio: 1 })
      await expect(page.locator('#text b')).toHaveCount(0)
      await expect(page.locator('#text')).toContainText('<b>今晚的歌很好听</b>')
      await page.keyboard.press('Escape')
      expect(await steps()).toBe('/read/ready/cancel')
    } else {
      await approve.click()
      await expect(approve).toBeDisabled()
      await page.keyboard.press('Escape')
      expect(await steps()).toBe('/read/ready/approve')
    }
  })
}

test('the desktop bridge consumes a trusted inline activation once and blocks script clicks', async ({ page }) => {
  const source = readFileSync(new URL('../../desktop/src-tauri/src/desktop-api.js', import.meta.url), 'utf8')
  const controls = { 'gift-send-btn': 'low', 'gift-confirm-armed-btn': 'high', 'sc-commit-btn': 'sc' }
  await page.route('http://127.0.0.1:5341/', route => route.fulfill({
    contentType: 'text/html',
    body: '<button data-testid="gift-send-btn">送</button><button data-testid="gift-confirm-armed-btn">确认赠送</button><button data-testid="sc-commit-btn"><span>确认支付</span></button>',
  }))
  await page.goto('http://127.0.0.1:5341/')
  await page.addScriptTag({ content: source.replace('/*DD_CONTROLS*/{}', JSON.stringify(controls)) })
  await page.evaluate(() => {
    const fixture = window as unknown as {
      __TAURI_INTERNALS__: { invoke: (op: string, args: { control: string }) => Promise<void> }
      openvupDDDesktopAccount: { commerce: Record<string, (payload: unknown) => Promise<unknown>> }
    }
    fixture.__TAURI_INTERNALS__ = {
      async invoke(_, args) { sessionStorage.setItem('actions', (sessionStorage.getItem('actions') || '') + args.control) },
    }
    document.addEventListener('click', event => {
      const button = (event.target as Element).closest('button')!
      const send = fixture.openvupDDDesktopAccount.commerce[button.dataset.testid === 'sc-commit-btn' ? 'sendSuperChat' : 'sendGift']
      void send({})
      void send({})
    })
    document.querySelector('button')!.click()
  })
  expect(await page.evaluate(() => sessionStorage.getItem('actions'))).toBeNull()
  await page.getByTestId('gift-send-btn').click()
  await page.getByTestId('gift-confirm-armed-btn').click()
  await page.locator('button span').click()
  expect(await page.evaluate(() => sessionStorage.getItem('actions'))).toBe('lowhighsc')
})
