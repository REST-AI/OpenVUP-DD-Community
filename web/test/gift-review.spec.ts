import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import type { CommerceGiftItem } from '../src/commerce-types.ts'

const stored = (page: Page, key: string) => page.evaluate(k => sessionStorage.getItem(k), key)
const fire = (page: Page, key: string) => page.evaluate(name => window.dispatchEvent(new Event(name)), key)

async function openGifts(page: Page, variant: 'normal' | 'slow' | 'expires' | 'uncertain' = 'normal') {
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: { rooms: [{ id: '24101', name: '星野澪', title: '歌回', live: true }] },
  }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))
  await page.addInitScript(variant => {
    const waitFor = (name: string) => new Promise<void>(done => window.addEventListener(name, () => done(), { once: true }))
    let version = 0
    let removed = false
    let lastReqId = ''
    window.addEventListener('remove-batch', () => { removed = true })
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        const rev = ++version
        sessionStorage.setItem('catalog-version', String(rev))
        if (variant === 'slow') await waitFor('read')
        const items: CommerceGiftItem[] = Array.from({ length: 64 }, (_, i) => ({
          id: String(i), platformGiftId: String(i + 100), name: '花束' + i,
          category: 'catalog', categoryLabel: i === 2 ? '限定' : undefined,
          glyph: 'flower', unitPrice: i === 1 ? 1200 : 0.29, priceGold: i === 1 ? 120000 : 29, unitLabel: '电池',
          iconUrl: 'https://i0.hdslb.com/mock/' + i + '.png', cnyPerUnit: 0.1,
          maxQuantity: 8, quickQuantities: [1, 3, 5], quoteVersion: rev + '.' + i,
        }))
        if (!removed) items.push({
          id: 'bag:88', name: '灯牌', platformGiftId: '88', category: 'bag', glyph: 'box',
          bagBatchId: '88', bagStock: 5, bagScopeLabel: '本房可用', unitPrice: 0, unitLabel: '背包',
          bagExpiresAt: Date.now() + (variant === 'expires' ? 30_000 : 60_000),
          quickQuantities: [1, 3, 8], quoteVersion: rev + '.64',
        })
        return {
          mode: 'bridge', roomId, accountUid, anchorUid: '899', anchorName: '星野澪', canonicalRoomId: '1224101',
          balance: 5000 - rev, balanceUnit: '电池', balanceCnyRate: 0.1, items, fetchedAt: Date.now(),
        }
      },
      async reviewGift() {
        sessionStorage.setItem('review-called', 'yes')
        return null
      },
      async cancelGiftReview() {},
      async sendGift(req) {
        lastReqId = req.clientRequestId
        sessionStorage.setItem('sent', JSON.stringify(req))
        sessionStorage.setItem('sends', String(Number(sessionStorage.getItem('sends')) + 1))
        if (variant === 'uncertain') {
          return {
            ...req, orderId: 'G-TIMEOUT-1', roomName: '星野澪', canonicalRoomId: '1224101', anchorUid: '899',
            giftName: '花束0', platformGiftId: '100', category: 'catalog',
            actualCost: Number((req.expectedUnitPrice * req.quantity).toFixed(2)), unitLabel: '电池',
            isBag: false, status: 'uncertain', message: '超时未确认',
            officialCheckUrl: 'https://link.bilibili.com/p/center/index', updatedAt: Date.now(),
          }
        }
        return {
          ...req, orderId: 'G-7', roomName: '星野澪', canonicalRoomId: '1224101', anchorUid: '899',
          giftName: req.giftId === '1' ? '花束1' : '花束0',
          platformGiftId: String(Number(req.giftId) + 100), category: 'catalog',
          actualCost: Number((req.expectedUnitPrice * req.quantity).toFixed(2)), unitLabel: '电池',
          isBag: false, status: 'confirmed', message: '平台已受理赠送。', updatedAt: Date.now(),
        }
      },
      async queryGiftOrder(orderId, roomId, accountUid) {
        const sent = JSON.parse(sessionStorage.getItem('sent')!)
        return {
          ...sent, orderId, clientRequestId: lastReqId, roomId, accountUid,
          roomName: '星野澪', canonicalRoomId: '1224101', anchorUid: '899',
          giftName: '花束0', platformGiftId: '100', category: 'catalog',
          actualCost: Number((sent.expectedUnitPrice * sent.quantity).toFixed(2)), unitLabel: '电池',
          isBag: false, status: 'confirmed', message: '已确认', updatedAt: Date.now(),
        }
      },
    }
  }, variant)
  await page.goto('/?samples=1')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  await page.getByTestId('open-gift-dock').click()
  return page.getByTestId('gift-dock-popover')
}

test('#111 skeleton, lazy shelf, dynamic 1->2 column expansion, sort/search and refresh preserve selection', async ({ page }, info) => {
  const dock = await openGifts(page, 'slow')
  const shelf = dock.locator('.gp-shelf')
  const scroll = dock.locator('.gp-scroll')

  // Initial load shows 12 skeleton cells + balance skeleton and stays single-column (no right stage)
  await expect(dock.locator('.gp-skel-card')).toHaveCount(12)
  await expect(dock.locator('.gp-skel-bal')).toBeVisible()
  await expect(dock.getByTestId('gift-stage')).toHaveCount(0)
  await expect(dock.locator('.gp-to-mark svg')).toBeVisible()
  const collapsedWidth = await dock.evaluate(el => (el as HTMLElement).offsetWidth)
  const shelfWidthBefore = await shelf.evaluate(el => (el as HTMLElement).offsetWidth)
  await dock.screenshot({ path: info.outputPath('loading.png') })

  await fire(page, 'read')
  const first = dock.getByTestId('gift-card-0')
  await expect(first).toBeVisible()
  // Lazy observer loads only visible + nearby icons, not all 64
  expect(await scroll.locator('img[src]').count()).toBeLessThan(20)

  // Real platform categoryLabel tab appears automatically
  await expect(dock.getByTestId('gift-tab-label-限定')).toBeVisible()

  // Selecting a card expands right showcase without changing left shelf width
  const last = dock.getByTestId('gift-card-63')
  await last.scrollIntoViewIfNeeded()
  await last.click()
  await expect(dock.getByTestId('gift-stage')).toBeVisible()
  await expect.poll(() => dock.evaluate(el => (el as HTMLElement).offsetWidth)).toBeGreaterThan(collapsedWidth + 180)
  expect(await shelf.evaluate(el => (el as HTMLElement).offsetWidth)).toBe(shelfWidthBefore)

  // Quantity & scroll position survive same-room refresh without flashing skeleton
  await dock.getByTestId('gift-qty-3').click()
  await expect(dock.getByTestId('gift-qty-input')).toHaveValue('3')
  const scrollTop = await scroll.evaluate(el => el.scrollTop)
  await dock.getByTestId('gift-refresh-btn').click()
  await expect(dock.locator('.gp-skel-card')).toHaveCount(0)
  await fire(page, 'read')
  await expect(last).toHaveAttribute('aria-selected', 'true')
  await expect(dock.getByTestId('gift-qty-input')).toHaveValue('3')
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(scrollTop)

  // 3-state price sort cycles rank -> asc -> desc -> rank
  const sort = dock.getByTestId('gift-price-sort')
  await expect(sort).toHaveAttribute('data-sort', 'rank')
  await sort.click()
  await expect(sort).toHaveAttribute('data-sort', 'asc')
  await sort.click()
  await expect(sort).toHaveAttribute('data-sort', 'desc')
  await expect(dock.locator('.gp-card').first()).toHaveAttribute('data-testid', 'gift-card-1')
  await sort.click()
  await expect(sort).toHaveAttribute('data-sort', 'rank')

  // Clicking the selected card again collapses the right showcase
  await last.click()
  await expect(dock.getByTestId('gift-stage')).toHaveCount(0)
})

test('#111 quantity changes update the payable amount before blur and invalid text cannot send', async ({ page }) => {
  const dock = await openGifts(page)
  await dock.getByTestId('gift-card-0').click()
  const qty = dock.getByTestId('gift-qty-input')
  const send = dock.getByTestId('gift-send-btn')
  await qty.fill('3')
  await expect(qty).toBeFocused()
  await expect(send).toContainText('¥0.087')
  for (const value of ['', '0', '-1', '1x', '1.5', '9', '9007199254740993']) {
    await qty.fill(value)
    await expect(send).toBeDisabled()
    await qty.blur()
    await expect(send).toBeDisabled()
  }
  expect(await stored(page, 'sends')).toBeNull()
  await qty.fill('2')
  await expect(send).toContainText('¥0.058')
  await send.click()
  await expect(dock.getByTestId('gift-sent-btn')).toBeVisible()
  expect(JSON.parse((await stored(page, 'sent'))!).quantity).toBe(2)
})

test('#111 refreshing a high-value selection revokes its confirmation until the fresh quote is checked', async ({ page }) => {
  const dock = await openGifts(page, 'slow')
  await expect(dock.locator('.gp-skel-card')).toHaveCount(12)
  await fire(page, 'read')
  await dock.getByTestId('gift-card-1').click()
  const button = dock.getByTestId('gift-send-btn')
  await button.click()
  await expect(dock.getByTestId('gift-confirm-armed-btn')).toBeVisible()
  await dock.getByTestId('gift-refresh-btn').click()
  await expect(button).toBeDisabled()
  await fire(page, 'read')
  await expect(button).toBeEnabled()
  await button.click()
  await expect(dock.getByTestId('gift-confirm-armed-btn')).toBeVisible()
  expect(await stored(page, 'sends')).toBeNull()
})

test('#111 tiered in-place slip-guard: direct send below ¥100 and 2-step armed send at/above ¥100', async ({ page }, info) => {
  await page.clock.install()
  const dock = await openGifts(page)

  // Tier 1 (< 1000 batteries): direct send without blocking modal, pulses green ✓ 已送出
  await dock.getByTestId('gift-card-0').click()
  await dock.getByTestId('gift-qty-3').click()
  await dock.getByTestId('gift-send-btn').evaluate(el => (el as HTMLButtonElement).click())
  expect(await stored(page, 'sends')).toBeNull()
  await dock.getByTestId('gift-send-btn').click()
  await expect(dock.getByTestId('gift-sent-btn')).toContainText('已送出')
  expect(await stored(page, 'review-called')).toBeNull()
  expect(JSON.parse((await stored(page, 'sent'))!)).toMatchObject({ giftId: '0', quantity: 3 })
  expect(await stored(page, 'sends')).toBe('1')
  await page.clock.fastForward(1300)
  await expect(dock.getByTestId('gift-send-btn')).toBeVisible()

  // Tier 2 (>= 1000 batteries): first click arms in-place with 260ms lock and 3s expiry
  await dock.getByTestId('gift-card-1').click()
  await dock.getByTestId('gift-send-btn').click()
  const armed = dock.getByTestId('gift-confirm-armed-btn')
  await expect(armed).toContainText('再点确认 · ¥120')
  await expect(dock.getByTestId('commerce-target-trigger')).toHaveClass(/is-arming/)
  // Immediate click within 260ms debounce lock must not submit
  await armed.click()
  expect(await stored(page, 'sends')).toBe('1')
  // Escape disarms without closing stage
  await page.keyboard.press('Escape')
  await expect(dock.getByTestId('gift-send-btn')).toBeVisible()
  await expect(dock.getByTestId('gift-stage')).toBeVisible()
  // Re-arm and let 3s timer auto-disarm
  await dock.getByTestId('gift-send-btn').click()
  await expect(armed).toBeVisible()
  await page.clock.fastForward(3100)
  await expect(dock.getByTestId('gift-send-btn')).toBeVisible()
  expect(await stored(page, 'sends')).toBe('1')
  // Re-arm, wait past 260ms lock, confirm second click -> sends once
  await dock.getByTestId('gift-send-btn').click()
  await expect(armed).toBeVisible()
  await dock.screenshot({ path: info.outputPath('armed-high-value.png') })
  await page.clock.fastForward(300)
  await armed.click()
  await expect(dock.getByTestId('gift-sent-btn')).toContainText('已送出')
  expect(await stored(page, 'sends')).toBe('2')
  expect(JSON.parse((await stored(page, 'sent'))!)).toMatchObject({ giftId: '1', quantity: 1 })
})

test('#111 timeout uncertain order locks room and supports query/bill recovery without duplicate send', async ({ page }) => {
  const dock = await openGifts(page, 'uncertain')
  await dock.getByTestId('gift-card-0').click()
  await dock.getByTestId('gift-send-btn').click()
  const strip = dock.getByTestId('gift-timeout-strip')
  await expect(strip).toBeVisible()
  await expect(strip).toContainText('超时未确认')
  await expect(dock.getByTestId('gift-send-btn')).toHaveCount(0)
  await expect(strip.getByTestId('gift-official-link')).toBeVisible()
  const another = dock.getByTestId('gift-card-1')
  await expect(another).toHaveAttribute('aria-disabled', 'true')
  await another.press('Enter')
  await expect(dock.locator('.gp-stage-name')).toHaveText('花束0')
  await strip.getByTestId('gift-check-status').click()
  await expect(dock.locator('.gp-stage-name')).toHaveText('花束0')
  await expect(strip).toHaveCount(0)
  await expect(dock.getByTestId('gift-sent-btn')).toContainText('已送出')
  expect(await stored(page, 'sends')).toBe('1')
})

test('#111 bag expiry blocks send and a removed batch never falls through to a paid item', async ({ page }) => {
  await page.clock.install()
  const dock = await openGifts(page, 'expires')
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag:88').click()
  await dock.getByTestId('gift-qty-3').click()
  await expect(dock.getByTestId('gift-send-btn')).toBeEnabled()

  // Expiry disables send immediately
  await page.clock.fastForward(31_000)
  await expect(dock.getByTestId('gift-send-btn')).toBeDisabled()
  await expect(dock.getByTestId('gift-send-btn')).toContainText('已过期')

  // Removed bag batch on refresh collapses stage and never falls through to paid item
  await fire(page, 'remove-batch')
  await dock.getByTestId('gift-refresh-btn').click()
  await expect(dock.getByTestId('gift-card-bag:88')).toHaveCount(0)
  await expect(dock.getByTestId('gift-stage')).toHaveCount(0)
  await expect(dock.locator('.gp-card[aria-selected="true"]')).toHaveCount(0)
  await dock.getByTestId('gift-tab-all').click()
  await dock.getByTestId('gift-card-0').click()
  await expect(dock.getByTestId('gift-send-btn')).toBeEnabled()
})

for (const category of ['catalog', 'blindbox', 'bag']) {
  test(`#111 packaged gift review for ${category} shows only trusted fields and requires a click`, async ({ page }, info) => {
    const bag = category === 'bag'
    const blind = category === 'blindbox'
    await page.setViewportSize(bag ? { width: 320, height: 340 }
      : blind ? { width: 360, height: 426 } : { width: 556, height: 306 })
    for (const ext of ['html', 'css', 'js']) {
      const body = readFileSync(new URL('../../desktop/src-tauri/fallback/sc-review.' + ext, import.meta.url))
      await page.route('**/sc-review.' + ext, route => route.fulfill({
        body, contentType: ext === 'js' ? 'text/javascript' : 'text/' + ext,
      }))
    }
    await page.addInitScript(data => {
      Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {
        async invoke(name: string, { action }: { action: string }) {
          if (name !== 'dd_sc_review') throw Error('Unexpected IPC')
          sessionStorage.setItem('steps', (sessionStorage.getItem('steps') ?? '') + '/' + action)
          if (action === 'read') return data
        },
      } })
    }, {
      kind: 'gift', category, remainingMs: 135000, theme: bag ? 'black' : blind ? 'light' : 'dark',
      uid: '9001', account: '小林', anchor: '星野澪', anchorUid: '899', room: '123', canonicalRoom: '24101',
      gift: bag ? '灯牌' : blind ? '星光盲盒' : '一朵小花 <b>', giftId: '101', quantity: blind || bag ? 3 : 1,
      ...bag ? { stock: 7, batch: '8808', scope: '本房可用', expiryLabel: '今日 23:59 到期' }
        : blind ? { amount: 45, unit: 150, batteries: 450, balance: 1860 }
          : { amount: 0.001, unit: 0.01, batteries: 0.01, balance: 0.02 },
    })
    await page.goto('/sc-review.html')
    const sheet = page.getByRole('dialog', { name: '核对赠送' })
    const approve = page.locator('#approve')
    await expect(page.locator('#cancel')).toBeFocused()
    await expect(approve).toBeEnabled()
    await expect(sheet.locator('.art-to svg')).toBeVisible()
    await expect(sheet.locator('#balance')).toHaveText(bag ? '库存 7 → 4' : blind ? '1,860 → 1,410' : '0.02 → 0.01')
    await expect(sheet.locator('#price')).toHaveText(bag ? '背包 ×3' : blind ? '¥45' : '¥0.001')
    await expect(sheet.locator('#text')).toContainText(bag ? '批次 8808' : blind ? '奖品面值以开箱结果为准' : '一朵小花 <b>')
    if (bag) {
      await expect(sheet).toContainText('仅扣库存，不自动补买')
      await expect(sheet).toContainText('今日 23:59 到期 · 本房可用')
      await expect(page.locator('.bat-cost')).toBeHidden()
      expect(await page.locator('#text').evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(58)
    } else await expect(page.locator('#payment')).toHaveText(blind ? '450' : '0.01')
    await expect(approve).toBeInViewport({ ratio: 1 })
    await expect(page.locator('#cancel')).toBeInViewport({ ratio: 1 })
    expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('review-' + category + '.png') })
    await approve.press('Enter')
    await approve.evaluate(button => (button as HTMLButtonElement).click())
    expect(await stored(page, 'steps')).toBe('/read/ready')
    await approve.click()
    expect(await stored(page, 'steps')).toBe('/read/ready/approve')
  })
}
