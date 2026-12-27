import { expect, test, type Page } from '@playwright/test'

const rooms = [
  { id: '24101', name: '星野澪', title: '歌回场', live: true },
  { id: '24103', name: '青禾', title: '杂谈场 A', live: true },
  { id: '24104', name: '青禾', title: '杂谈场 B', live: true },
]

async function openComposerWithRooms(page: Page, channels = rooms) {
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: channels } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))
  await page.goto('/?samples=3')
  const compact = (page.viewportSize()?.width ?? 1280) <= 960
  if (compact) await page.getByRole('navigation', { name: '快捷控制' }).getByRole('button', { name: '观看控制', exact: true }).click()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  if (compact) await page.getByRole('button', { name: '收起观看控制' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  return page.getByTestId('danmaku-composer')
}

test('T1 dual-island physical separation keeps emote/wheel inline with input and isolates commerce island', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  const bar = composer.locator('.composer-bar')
  const island = composer.getByTestId('commerce-island')
  await expect(bar).toBeVisible()
  await expect(island).toBeVisible()

  const barBox = await bar.boundingBox()
  const islandBox = await island.boundingBox()
  expect(barBox).not.toBeNull()
  expect(islandBox).not.toBeNull()
  // Physical air gap (~10px) separates danmaku bar from commerce micro-island
  expect(islandBox!.x - (barBox!.x + barBox!.width)).toBeGreaterThanOrEqual(6)

  // Emote and wheel buttons live inside the input wrap (adjacent to typing area) without overlapping counter
  const emoteBtn = bar.locator('.composer-input-wrap').getByRole('button', { name: '打开房间表情包' })
  const wheelBtn = bar.locator('.composer-input-wrap').getByRole('button', { name: '打开独轮车' })
  const counter = bar.locator('.composer-counter')
  await expect(emoteBtn).toBeVisible()
  await expect(wheelBtn).toBeVisible()
  const counterBox = await counter.boundingBox()
  const emoteBox = await emoteBtn.boundingBox()
  expect(counterBox).not.toBeNull()
  expect(emoteBox).not.toBeNull()
  expect(counterBox!.x + counterBox!.width).toBeLessThanOrEqual(emoteBox!.x + 1)

  // Opening gift dock keeps danmaku draft input editable in parallel
  await island.getByTestId('open-gift-dock').click()
  await expect(composer.getByTestId('gift-dock-popover')).toBeVisible()
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await input.fill('并行普通弹幕草稿')
  await expect(input).toHaveValue('并行普通弹幕草稿')

  // Escape closes commerce popover first without closing composer
  await composer.getByTestId('gift-dock-popover').press('Escape')
  await expect(composer.getByTestId('gift-dock-popover')).toBeHidden()
  await expect(composer).toBeVisible()
  await expect(input).toHaveValue('并行普通弹幕草稿')
})

test('#110/#111 gift dock locks commerce target independently from watch focus, handles bag stock, blindbox & confirm', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await expect(dock).toBeVisible()
  await expect(dock.getByTestId('commerce-demo-badge')).toBeVisible()

  // Pick duplicate-name target room 青禾 24104 explicitly; Escape closes target menu before popover
  await dock.getByTestId('commerce-target-trigger').click()
  await expect(dock.getByTestId('commerce-target-menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dock.getByTestId('commerce-target-menu')).toBeHidden()
  await expect(dock).toBeVisible()
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('commerce-target-option-24104').click()
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('青禾')
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('24104')

  // Switch watch focus to room 24101 by clicking its tile; commerce target must stay locked to 24104 without duplicated ID
  await page.locator('.tile').first().click()
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('青禾')
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('24104')
  await expect(dock.getByTestId('commerce-target-trigger')).not.toContainText('2410424104')
  await expect(dock.getByTestId('commerce-lock-note')).toContainText('切焦不改投')

  // Bag tab shows expiry & enforces stock cap without auto-purchase
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag-glowstick').click()
  await expect(dock).toContainText('今日 23:59 到期')
  await dock.getByTestId('gift-qty-3').click()
  await expect(dock.getByTestId('gift-qty-value')).toHaveText('3')
  await expect(dock.getByRole('button', { name: '增加数量' })).toBeDisabled()

  // Blindbox discloses actual cost vs prize face value and completes inline two-step confirm
  await dock.getByTestId('gift-tab-blindbox').click()
  await dock.getByTestId('gift-card-blindbox-star').click()
  await expect(dock).toContainText('奖品面值以平台结果为准')
  await dock.getByTestId('gift-arm-btn').click()
  const confirmBar = dock.getByTestId('gift-confirm-bar')
  await expect(confirmBar).toBeVisible()
  await expect(confirmBar).toContainText('本地模拟，不会真实发送或扣费')
  await expect(confirmBar).toContainText('青禾 24104')
  await expect(confirmBar).toContainText('150 电池')
  await confirmBar.getByTestId('gift-commit-btn').click()

  const receipt = dock.getByTestId('gift-receipt-bar')
  await expect(receipt).toBeVisible()
  await expect(receipt).toContainText('未真实发送或扣费')
  await expect(receipt).not.toContainText('平台回执成功')
  await expect(receipt).toHaveAttribute('data-receipt-status', 'confirmed')
  await expect(dock.getByTestId('commerce-balance')).toContainText('2650')
})

test('#111 bridge stub verifies quote drift invalidation and uncertain order query without allowing duplicate send', async ({ page }) => {
  await page.addInitScript(() => {
    let calls = 0
    let requestId = ''
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        calls += 1
        return {
          mode: 'bridge',
          roomId,
          accountUid,
          balance: 500,
          balanceUnit: '电池',
          balanceCnyRate: 0.1,
          fetchedAt: Date.now(),
          items: [
            {
              id: 'storm',
              name: '节奏风暴',
              category: 'catalog',
              unitPrice: calls === 1 ? 50 : 80,
              unitLabel: '电池',
              cnyPerUnit: 0.1,
              glyph: 'mic',
              quickQuantities: [1, 5],
              maxQuantity: 10,
              quoteVersion: calls === 1 ? 'q1' : 'q2',
            },
          ],
        }
      },
      async sendGift(req) {
        requestId = req.clientRequestId
        return {
          orderId: 'ORD-UNCERTAIN-1',
          clientRequestId: req.clientRequestId,
          roomId: req.roomId,
          roomName: '星野澪',
          accountUid: req.accountUid,
          giftId: req.giftId,
          giftName: '节奏风暴',
          quantity: req.quantity,
          actualCost: req.expectedUnitPrice * req.quantity,
          unitLabel: '电池',
          isBag: false,
          status: 'uncertain',
          message: '弱网超时，结果待核对，已禁止重复赠送。',
          officialCheckUrl: 'https://link.bilibili.com/p/center/index',
          updatedAt: Date.now(),
        }
      },
      async queryGiftOrder(orderId, roomId, accountUid) {
        return {
          orderId,
          clientRequestId: requestId,
          roomId,
          roomName: '星野澪',
          accountUid,
          giftId: 'storm',
          giftName: '节奏风暴',
          quantity: 1,
          actualCost: 80,
          unitLabel: '电池',
          isBag: false,
          status: 'confirmed',
          message: '原单核验成功，已扣费。',
          remainingBalance: 420,
          updatedAt: Date.now(),
        }
      },
      async getSuperChatConfig(roomId, accountUid) {
        return { mode: 'bridge', roomId, accountUid, enabled: true, balanceCny: 50, tiers: [], fetchedAt: Date.now() }
      },
      async sendSuperChat() { throw new Error('unused') },
      async querySuperChatOrder() { throw new Error('unused') },
    }
  })

  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await dock.getByTestId('gift-arm-btn').click()
  await expect(dock.getByTestId('gift-confirm-bar')).toBeVisible()

  // Refreshing catalog returns updated quote (50 -> 80); old confirmation must turn stale and disable commit
  await dock.getByRole('button', { name: '刷新礼物与背包' }).click()
  await expect(dock.getByTestId('gift-confirm-stale')).toContainText('报价已更新')
  await expect(dock.getByTestId('gift-commit-btn')).toBeDisabled()

  // Cancel, re-arm with new quote, submit -> uncertain state forbids resend and offers query order
  await dock.getByRole('button', { name: '取消' }).click()
  await dock.getByTestId('gift-arm-btn').click()
  await dock.getByTestId('gift-commit-btn').click()
  const receipt = dock.getByTestId('gift-receipt-bar')
  await expect(receipt).toHaveAttribute('data-receipt-status', 'uncertain')
  await expect(dock.getByTestId('gift-arm-btn')).toHaveCount(0)
  await receipt.getByTestId('gift-query-order-btn').click()
  await expect(receipt).toHaveAttribute('data-receipt-status', 'confirmed')
})

test('#112 SC-A Direct-In-Card supports room-isolated drafts, tier switching, inline confirm & 4-stage lifecycle', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await expect(sc).toBeVisible()

  // Write multiline draft in room 24101
  const ta = sc.getByTestId('sc-textarea')
  await ta.fill('第一行留言\n第二行安可！')
  await sc.getByTestId('sc-tier-100').click()
  await expect(sc.getByTestId('sc-preview-amount')).toHaveText('¥100')
  await expect(sc.getByTestId('sc-duration-hint')).toContainText('5m')
  await expect(sc.getByTestId('sc-direct-card')).toHaveClass(/is-sc-mid/)

  // Switch commerce target room to 24104 -> draft must be isolated (empty)
  await sc.getByTestId('commerce-target-trigger').click()
  await sc.getByTestId('commerce-target-option-24104').click()
  await expect(ta).toHaveValue('')
  await ta.fill('青禾晚上好')

  // Switch back to 24101 -> original draft and tier restored intact
  await sc.getByTestId('commerce-target-trigger').click()
  await sc.getByTestId('commerce-target-option-24101').click()
  await expect(ta).toHaveValue('第一行留言\n第二行安可！')
  await expect(sc.getByTestId('sc-preview-amount')).toHaveText('¥100')

  // Arm confirmation, commit -> 4-stage split lifecycle starts at auditing, query upgrades to displaying
  await sc.getByTestId('sc-arm-btn').click()
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('¥100')
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('本地模拟，不会真实发送或扣费')
  await sc.getByTestId('sc-commit-btn').click()

  const life = sc.getByTestId('sc-lifecycle-box')
  await expect(life).toHaveAttribute('data-sc-status', 'auditing')
  await expect(life).toContainText('未真实发送或扣费')
  await expect(life).not.toContainText('已扣')
  await expect(sc.getByTestId('sc-stage-submit')).toContainText('模拟受理')
  await expect(sc.getByTestId('sc-stage-charge')).toContainText('模拟 ¥100')
  await expect(sc.getByTestId('sc-stage-audit')).toContainText('模拟审核中')
  await expect(sc.getByTestId('sc-stage-display')).toContainText('待预览')

  await life.getByTestId('sc-query-order-btn').click()
  await expect(life).toHaveAttribute('data-sc-status', 'displaying')
  await expect(sc.getByTestId('sc-stage-display')).toContainText('本地预览')
})

test('#112 bridge stub handles revise_required (preserves draft) and rejected (official check link, no false refund claim)', async ({ page }) => {
  await page.addInitScript(() => {
    let attempt = 0
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        return { mode: 'bridge', roomId, accountUid, balance: 1000, balanceUnit: '电池', items: [], fetchedAt: Date.now() }
      },
      async sendGift() { throw new Error('unused') },
      async queryGiftOrder() { throw new Error('unused') },
      async getSuperChatConfig(roomId, accountUid) {
        return {
          mode: 'bridge',
          roomId,
          accountUid,
          enabled: true,
          balanceCny: 200,
          fetchedAt: Date.now(),
          tiers: [
            { id: 't50', amount: 50, currencySymbol: '¥', unitLabel: '元', durationSec: 120, durationLabel: '2m', maxLength: 50, visualTier: 'base', quoteVersion: 'v1' },
          ],
        }
      },
      async sendSuperChat(req) {
        attempt += 1
        if (attempt === 1) {
          return {
            orderId: 'SC-REVISE-1',
            clientRequestId: req.clientRequestId,
            roomId: req.roomId,
            roomName: '星野澪',
            accountUid: req.accountUid,
            amount: req.amount,
            currencySymbol: '¥',
            durationLabel: '2m',
            text: req.text,
            status: 'revise_required',
            message: '正文含敏感词，请修改草稿后重新核对提交。',
            stages: {
              submit: { state: 'done', label: '已受理' },
              charge: { state: 'active', label: '待平台结算' },
              audit: { state: 'warn', label: '需改稿' },
              display: { state: 'pending', label: '未展示' },
            },
            updatedAt: Date.now(),
          }
        }
        return {
          orderId: 'SC-REJECT-2',
          clientRequestId: req.clientRequestId,
          roomId: req.roomId,
          roomName: '星野澪',
          accountUid: req.accountUid,
          amount: req.amount,
          currencySymbol: '¥',
          durationLabel: '2m',
          text: req.text,
          status: 'rejected',
          message: '平台审核未通过，请通过官方账单核对结算状态。',
          stages: {
            submit: { state: 'done', label: '已受理' },
            charge: { state: 'warn', label: '以官方账单为准' },
            audit: { state: 'error', label: '已拒绝' },
            display: { state: 'error', label: '未展示' },
          },
          officialCheckUrl: 'https://link.bilibili.com/p/center/index',
          updatedAt: Date.now(),
        }
      },
      async querySuperChatOrder() { throw new Error('unused') },
    }
  })

  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  const ta = sc.getByTestId('sc-textarea')
  await ta.fill('待审核的留言草稿')

  await sc.getByTestId('sc-arm-btn').click()
  await sc.getByTestId('sc-commit-btn').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'revise_required')
  await sc.getByTestId('sc-revise-btn').click()
  await expect(ta).toHaveValue('待审核的留言草稿')

  await ta.fill('修改后的留言正文')
  await sc.getByTestId('sc-arm-btn').click()
  await sc.getByTestId('sc-commit-btn').click()
  const rejected = sc.getByTestId('sc-lifecycle-box')
  await expect(rejected).toHaveAttribute('data-sc-status', 'rejected')
  await expect(rejected).toContainText('官方核对入口')
  await expect(rejected).not.toContainText('已退款')
})

test('demo SC survives reopening the panel but page restart clears the simulation lock and preserves the draft', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await expect(sc.getByTestId('commerce-preview-note')).toContainText('不会真实发送或扣费')
  await sc.getByTestId('sc-textarea').fill('重载保留这份草稿')
  await sc.getByTestId('sc-arm-btn').click()
  await sc.getByTestId('sc-commit-btn').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'auditing')
  await sc.getByRole('button', { name: '关闭醒目留言面板' }).click()
  await composer.getByTestId('open-sc-composer').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'auditing')
  await expect(sc.getByTestId('sc-arm-btn')).toHaveCount(0)

  // A fresh JS module graph, same origin and localStorage.
  const reopened = await openComposerWithRooms(page)
  await reopened.getByTestId('open-sc-composer').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveCount(0)
  await expect(sc.getByTestId('sc-textarea')).toHaveValue('重载保留这份草稿')
  await expect(sc.getByTestId('sc-textarea')).toBeEditable()
  await expect(sc.getByTestId('sc-arm-btn')).toBeEnabled()
})

test('delayed bridge response stays locked across popovers, ignores another room and updates the reopened panel', async ({ page }) => {
  await page.addInitScript(() => {
    let balance = 100
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        return { mode: 'bridge', roomId, accountUid, balance, balanceUnit: '电池', fetchedAt: Date.now(),
          items: [{ id: 'flower', name: '花', category: 'catalog', unitPrice: 50, unitLabel: '电池', glyph: 'flower', quoteVersion: 'v1' }] }
      },
      async sendGift(req) {
        sessionStorage.setItem('test-gift-count', String(Number(sessionStorage.getItem('test-gift-count')) + 1))
        await new Promise<void>(resolve => window.addEventListener('test-resolve-gift', () => resolve(), { once: true }))
        balance -= 50
        return {
          orderId: 'G1', clientRequestId: req.clientRequestId, roomId: req.roomId, roomName: '星野澪',
          accountUid: req.accountUid, giftId: req.giftId, giftName: '花', quantity: req.quantity, actualCost: 50,
          unitLabel: '电池', isBag: false, status: 'confirmed', message: '原请求确认', updatedAt: Date.now(),
        }
      },
      async queryGiftOrder() { throw new Error('unused') },
      async getSuperChatConfig(roomId, accountUid) {
        return { mode: 'bridge', roomId, accountUid, enabled: true, balanceCny: 50, tiers: [], fetchedAt: Date.now() }
      },
      async sendSuperChat() { throw new Error('unused') },
      async querySuperChatOrder() { throw new Error('unused') },
    }
    window.addEventListener('test-low-balance', () => { balance = 10 })
  })
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await dock.getByTestId('gift-arm-btn').click()
  await dock.getByTestId('gift-commit-btn').click()
  await expect(dock.getByTestId('gift-query-order-btn')).toBeDisabled()
  await dock.getByRole('button', { name: '关闭礼物托盘' }).click()
  await composer.getByTestId('open-gift-dock').click()
  await expect(dock.getByTestId('gift-query-order-btn')).toBeDisabled()
  await expect(dock.getByTestId('gift-arm-btn')).toHaveCount(0)
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('commerce-target-option-24104').click()
  await expect(dock.getByTestId('gift-arm-btn')).toBeEnabled()
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('commerce-target-option-24101').click()
  await expect(dock.getByTestId('gift-arm-btn')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('test-resolve-gift')))
  await expect(dock.getByTestId('gift-receipt-bar')).toHaveAttribute('data-receipt-status', 'confirmed')
  await dock.getByTestId('gift-receipt-dismiss').click()
  await dock.getByTestId('gift-arm-btn').click()
  await page.evaluate(() => window.dispatchEvent(new Event('test-low-balance')))
  await dock.getByRole('button', { name: '刷新礼物与背包' }).click()
  await expect(dock.getByTestId('gift-confirm-stale')).toContainText('余额不足')
  await expect(dock.getByTestId('gift-commit-btn')).toBeDisabled()
  expect(await page.evaluate(() => sessionStorage.getItem('test-gift-count'))).toBe('1')
})

test('a bridge appearing after a demo quote cannot receive the pending confirmation', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await dock.getByTestId('gift-card-flower').click()
  await dock.getByTestId('gift-tab-bag').click()
  await expect(dock.getByTestId('gift-arm-btn')).toBeDisabled()
  await dock.getByTestId('gift-card-bag-glowstick').click()
  await dock.getByTestId('gift-arm-btn').click()
  await page.evaluate(() => {
    async function unexpectedCall(): Promise<never> {
      sessionStorage.setItem('unexpected-bridge-call', 'yes')
      throw new Error('unexpected bridge call')
    }
    window.openvupDDDesktopCommerce = {
      getGiftContext: unexpectedCall, sendGift: unexpectedCall, queryGiftOrder: unexpectedCall,
      getSuperChatConfig: unexpectedCall, sendSuperChat: unexpectedCall, querySuperChatOrder: unexpectedCall,
    }
  })
  await dock.getByTestId('gift-commit-btn').click()
  await expect(dock.getByRole('alert')).toContainText('消费预览连接已变化')
  await expect(dock.getByTestId('gift-receipt-bar')).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('unexpected-bridge-call'))).toBeNull()
})
