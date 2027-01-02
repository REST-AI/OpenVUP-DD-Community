import { expect, test, type Locator, type Page } from '@playwright/test'
import { choose } from './choice.ts'

async function expectReachable(button: Locator) {
  await expect(button).toBeInViewport({ ratio: 1 })
  await expect.poll(() => button.evaluate(el => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
  })).toBe(true)
}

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

test('#110 closing releases the recipient while direct Gift / SC switches keep the current lock', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  const bar = composer.getByRole('combobox', { name: '目标直播间' })
  const gift = composer.getByTestId('open-gift-dock')
  const sc = composer.getByTestId('open-sc-composer')
  const recipient = composer.getByTestId('commerce-target-trigger')
  await choose(bar, '24103')
  await gift.click()
  await expect(recipient).toContainText('24103')
  // Manually lock 24103 in gift panel so composer focus change won't retarget it
  await recipient.click()
  await composer.getByTestId('gift-room-option-24103').click()
  await composer.getByTestId('gift-card-blindbox-star').click()
  await composer.getByTestId('gift-qty-10').click()
  await composer.getByTestId('gift-send-btn').click()
  await expect(composer.getByTestId('gift-confirm-armed-btn')).toBeVisible()

  // The composer can change without retargeting a manually locked gift recipient.
  await choose(bar, '24104')
  await expect(recipient).toContainText('24103')
  await expect(recipient).toHaveClass(/is-locked/)
  await sc.click()
  await expect(recipient).toContainText('#24103')
  await composer.getByTestId('sc-textarea').fill('只给三号房')
  await composer.getByTestId('sc-arm-btn').click()
  await expect(composer.getByTestId('sc-confirm-bar')).toBeVisible()
  await expect(recipient).toHaveClass(/is-arming/)
  await page.keyboard.press('Escape')
  await expect(composer.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await sc.click()
  await expect(recipient).toContainText('#24104')
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('')
  await expect(composer.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await recipient.click()
  await composer.getByTestId('commerce-target-option-24103').click()
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('只给三号房')
  await expect(bar).toHaveAttribute('data-value', '24104')

  await composer.getByRole('button', { name: '关闭醒目留言面板' }).click()
  await gift.click()
  await expect(recipient).toContainText('24104')
  await expect(composer.getByTestId('gift-stage')).toHaveCount(0)
  await recipient.click()
  await composer.getByTestId('gift-room-option-24101').click()
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  await expect(recipient).toHaveCount(0)
  await gift.click()
  await expect(recipient).toContainText('24104')
})

test('#110 gift target follows watch focus by default and stays locked after explicit room pick', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  const gift = composer.getByTestId('open-gift-dock')
  const recipient = composer.getByTestId('commerce-target-trigger')
  await gift.click()
  await expect(recipient).toContainText('星野澪')

  // Follow-focus is ON by default: clicking tile 青禾 24104 retargets gift panel
  await page.getByRole('article', { name: '青禾', exact: true }).last().getByRole('button', { name: '选择 青禾' }).click()
  await expect(composer.getByRole('combobox', { name: '目标直播间' })).toHaveAttribute('data-value', '24104')
  await expect(recipient).toContainText('24104')

  // Explicitly picking 24103 locks recipient and turns follow-focus OFF; armed state clears on switch
  await composer.getByTestId('gift-card-blindbox-star').click()
  await composer.getByTestId('gift-qty-10').click()
  await composer.getByTestId('gift-send-btn').click()
  await expect(composer.getByTestId('gift-confirm-armed-btn')).toBeVisible()
  await recipient.click()
  await expect(composer.getByTestId('gift-follow-focus-switch')).toHaveAttribute('aria-checked', 'true')
  await composer.getByTestId('gift-room-option-24103').click()
  await expect(recipient).toContainText('24103')
  await expect(recipient).toHaveClass(/is-locked/)
  await expect(composer.getByTestId('gift-confirm-armed-btn')).toHaveCount(0)

  // Clicking tile 星野澪 24101 does NOT override manual lock
  await page.getByRole('article', { name: '星野澪', exact: true }).getByRole('button', { name: '选择 星野澪' }).click()
  await expect(recipient).toContainText('24103')

  // Closing and reopening restores follow-focus to current focus (24101)
  await gift.click()
  await gift.click()
  await expect(recipient).toContainText('星野澪')
})

test('#110 removing an unrelated composer pin leaves the in-progress SC with its original recipient', async ({ page }) => {
  // Keep the top-left tile's toolbar above the expanded SC confirmation.
  await page.setViewportSize({ width: 1440, height: 1250 })
  const composer = await openComposerWithRooms(page)
  const bar = composer.getByRole('combobox', { name: '目标直播间' })
  await choose(bar, '24101')
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill('留给一号房')
  await composer.getByTestId('open-sc-composer').click()
  const recipient = composer.getByTestId('commerce-target-trigger')
  await recipient.click()
  await composer.getByTestId('commerce-target-option-24104').click()
  await composer.getByTestId('sc-textarea').fill('四号房留言')
  await composer.getByTestId('sc-arm-btn').click()
  const original = page.getByRole('article', { name: '星野澪', exact: true })
  await original.hover()
  await original.getByRole('button', { name: '移除 星野澪', exact: true }).click()
  await expect(bar).toContainText('重新选房')
  await expect(recipient).toContainText('青禾')
  await expect(recipient).toContainText('#24104')
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('四号房留言')
  await expect(composer.getByTestId('sc-confirm-bar')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(composer.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await composer.getByTestId('open-sc-composer').click()
  await expect(recipient).toContainText('重新选房')
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('')
  await expect(composer.getByTestId('sc-arm-btn')).toBeDisabled()
})

test('#110 the sources panel can remove a recipient even when SC overlays its tile toolbar', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  await composer.getByTestId('sc-textarea').fill('留给星野澪')
  await composer.getByTestId('sc-arm-btn').click()
  await expect(composer.getByTestId('commerce-target-trigger')).toContainText('星野澪')
  await expect(composer.getByTestId('sc-confirm-bar')).toBeVisible()
  await page.getByTestId('sidebar-open-sources-btn').click()
  await page.getByRole('button', { name: '移除来源 星野澪', exact: true }).click()
  await page.getByRole('button', { name: '关闭直播来源面板' }).click()
  await expect(composer.getByTestId('commerce-target-trigger')).toContainText('重新选房')
  await expect(composer.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await expect(composer.getByTestId('sc-arm-btn')).toBeDisabled()
  await composer.getByTestId('commerce-target-trigger').click()
  await composer.getByTestId('commerce-target-option-24104').click()
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('')
})

test('#110 a room disappearing by keyboard closes the picker and returns Escape to the gift panel', async ({ page }) => {
  const composer = await openComposerWithRooms(page, rooms.slice(0, 2))
  await composer.getByTestId('open-gift-dock').click()
  const trigger = composer.getByTestId('commerce-target-trigger')
  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const second = page.getByRole('article', { name: '青禾', exact: true })
  await second.hover()
  await second.getByRole('button', { name: '移除 青禾', exact: true }).press('Enter')
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toContainText('星野澪')
  // Focus was on the removed tile. Escape within the panel dismisses only that panel.
  await composer.getByTestId('gift-close-btn').press('Escape')
  await expect(composer.getByTestId('gift-dock-popover')).toBeHidden()
  await expect(composer).toBeVisible()
})

test('#110 losing a pinned room blocks the recipient, including after the same room rejoins', async ({ page }) => {
  const composer = await openComposerWithRooms(page, rooms.slice(0, 1))
  const bar = composer.getByRole('combobox', { name: '目标直播间' })
  await choose(bar, '24101')
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill('保留原弹幕')
  const gift = composer.getByTestId('open-gift-dock')
  const recipient = composer.getByTestId('commerce-target-trigger')
  await gift.click()
  await composer.getByTestId('gift-card-flower').click()
  await expect(composer.getByTestId('gift-send-btn')).toBeEnabled()
  await page.getByRole('article', { name: '星野澪', exact: true }).hover({ position: { x: 24, y: 24 } })
  await page.getByRole('button', { name: '移除 星野澪', exact: true }).click()
  await expect(composer).toBeHidden()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(bar).toContainText('重新选房')
  await expect(recipient).toContainText('选择直播间')
  await expect(composer.getByTestId('gift-stage')).toHaveCount(0)
  await gift.click()
  await gift.click()
  await expect(recipient).toContainText('选择直播间')
  await recipient.click()
  await composer.getByTestId('gift-room-option-24101').click()
  await composer.getByTestId('gift-card-flower').click()
  await expect(composer.getByTestId('gift-send-btn')).toBeEnabled()
  await expect(bar).toContainText('重新选房')
})

test('#110/#111 gift dock locks commerce target independently from watch focus, handles bag stock, blindbox & tiered send', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await expect(dock).toBeVisible()

  // Pick duplicate-name target room 青禾 24104 explicitly; Escape closes target menu before popover
  await dock.getByTestId('commerce-target-trigger').click()
  await expect(dock.getByTestId('gift-room-menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dock.getByTestId('gift-room-menu')).toBeHidden()
  await expect(dock).toBeVisible()
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('gift-room-option-24104').click()
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('青禾')
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('#24104')

  // Switch watch focus to room 24101 by clicking its tile; manually picked commerce target must stay locked to 24104
  await page.locator('.tile').first().click()
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('青禾')
  await expect(dock.getByTestId('commerce-target-trigger')).toContainText('#24104')
  await expect(dock.getByTestId('commerce-target-trigger')).toHaveClass(/is-locked/)

  // Bag tab shows expiry & enforces stock cap without auto-purchase
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag-glowstick').click()
  await expect(dock.getByTestId('gift-stage')).toContainText('今日 23:59 到期')
  await dock.getByTestId('gift-qty-3').click()
  await expect(dock.getByTestId('gift-qty-input')).toHaveValue('3')
  await expect(dock.getByTestId('gift-qty-plus')).toBeDisabled()

  // Unavailable card shows disabled CTA
  await dock.getByTestId('gift-tab-all').click()
  const unavailable = dock.getByTestId('gift-card-fan-badge-gift')
  await expect(unavailable).toHaveAttribute('aria-disabled', 'true')
  await unavailable.focus()
  await unavailable.press('Enter')
  await expect(dock.getByTestId('gift-send-btn')).toBeDisabled()

  // Blindbox x1 (150 batteries < 1000) sends directly & deducts demo balance (2800 -> 2650)
  await dock.getByTestId('gift-tab-blindbox').click()
  await dock.getByTestId('gift-card-blindbox-star').click()
  await expect(dock.getByTestId('gift-stage')).toContainText('150电 · 随机开出')
  await expect(dock.getByTestId('gift-send-btn')).toHaveText('赠送 · ¥15')
  await dock.getByTestId('gift-send-btn').click()
  await expect(dock.getByTestId('gift-sent-btn')).toContainText('已送出')
  await expect(dock.getByTestId('gift-balance')).toContainText('2,650')
})

test('#111 bridge stub verifies uncertain order query without allowing duplicate send', async ({ page }) => {
  await page.addInitScript(() => {
    let requestId = ''
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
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
              unitPrice: 80,
              unitLabel: '电池',
              cnyPerUnit: 0.1,
              glyph: 'mic',
              quickQuantities: [1, 5],
              maxQuantity: 10,
              quoteVersion: 'q1',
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
          giftName: '节奏风暴', category: 'catalog',
          quantity: req.quantity,
          actualCost: req.expectedUnitPrice * req.quantity,
          unitLabel: '电池',
          isBag: false,
          status: 'uncertain',
          message: '超时未确认',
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
          giftName: '节奏风暴', category: 'catalog',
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
  await dock.getByTestId('gift-card-storm').click()
  await dock.getByTestId('gift-send-btn').click()
  const strip = dock.getByTestId('gift-timeout-strip')
  await expect(strip).toHaveAttribute('data-receipt-status', 'uncertain')
  await expect(dock.getByTestId('gift-send-btn')).toHaveCount(0)
  await page.setViewportSize({ width: 640, height: 512 })
  await expect(dock.locator('.gp-stage-sub')).toContainText('×1 · 80电池')
  await expectReachable(strip.getByTestId('gift-check-status'))
  await expectReachable(strip.getByTestId('gift-official-link'))
  await strip.getByTestId('gift-check-status').click()
  await expect(strip).toHaveCount(0)
  await expect(dock.getByTestId('gift-sent-btn')).toContainText('已送出')
})

test('#112 SC v2 supports room-isolated drafts, dynamic two-column confirm & Apple Pay ring feedback', async ({ page }) => {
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

  // Switch commerce target room to 24104 -> draft must be isolated (empty) & 24101 shows 草稿 badge
  await sc.getByTestId('commerce-target-trigger').click()
  await expect(sc.getByTestId('commerce-target-option-24101')).toContainText('草稿')
  await sc.getByTestId('commerce-target-option-24104').click()
  await expect(ta).toHaveValue('')
  await ta.fill('青禾晚上好')

  // Switch back to 24101 -> original draft and tier restored intact
  await sc.getByTestId('commerce-target-trigger').click()
  await sc.getByTestId('commerce-target-option-24101').click()
  await expect(ta).toHaveValue('第一行留言\n第二行安可！')
  await expect(sc.getByTestId('sc-preview-amount')).toHaveText('¥100')

  // Arm dynamic right-hand confirmation, commit -> auditing shows on-demand controls, query upgrades to displaying -> auto-whisper
  await sc.getByTestId('sc-arm-btn').click()
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('¥100')
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('模拟 · 不扣费')
  await sc.getByTestId('sc-commit-btn').click()

  const life = sc.getByTestId('sc-lifecycle-box')
  await expect(life).toHaveAttribute('data-sc-status', 'auditing')
  await expect(life).toContainText('未真实发送或扣费')
  await expect(life).not.toContainText('已扣')

  await life.getByTestId('sc-query-order-btn').click()
  await expect(sc.getByTestId('sc-sent-whisper')).toContainText('¥100 已通过并公开上屏', { timeout: 3000 })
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
  await sc.getByTestId('sc-receipt-dismiss').click()
  await expect(ta).toHaveValue('待审核的留言草稿')

  await ta.fill('修改后的留言正文')
  await sc.getByTestId('sc-arm-btn').click()
  await sc.getByTestId('sc-commit-btn').click()
  const rejected = sc.getByTestId('sc-lifecycle-box')
  await expect(rejected).toHaveAttribute('data-sc-status', 'rejected')
  await expect(rejected.getByTestId('sc-official-link')).toBeVisible()
  await expect(rejected).not.toContainText('已退款')
})

test('demo SC survives reopening the panel but page restart clears the simulation lock and preserves the draft', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await sc.getByTestId('sc-textarea').fill('重载保留这份草稿')
  await sc.getByTestId('sc-arm-btn').click()
  await expect(sc.getByTestId('commerce-preview-note')).toContainText('模拟 · 不扣费')
  await sc.getByTestId('sc-commit-btn').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'auditing')
  await sc.getByRole('button', { name: '关闭醒目留言面板' }).click()
  await composer.getByTestId('open-sc-composer').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'auditing')
  await expect(sc.getByTestId('sc-arm-btn')).toBeDisabled()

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
          accountUid: req.accountUid, giftId: req.giftId, giftName: '花', category: 'catalog', quantity: req.quantity, actualCost: 50,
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
  await dock.getByTestId('gift-card-flower').click()
  await dock.getByTestId('gift-send-btn').click()
  await expect(dock.getByTestId('gift-check-status')).toBeDisabled()
  await dock.getByTestId('gift-close-btn').click()
  await composer.getByTestId('open-gift-dock').click()
  await expect(dock.getByTestId('gift-check-status')).toBeDisabled()
  await expect(dock.getByTestId('gift-send-btn')).toHaveCount(0)
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('gift-room-option-24104').click()
  await dock.getByTestId('gift-card-flower').click()
  await expect(dock.getByTestId('gift-send-btn')).toBeEnabled()
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('gift-room-option-24101').click()
  await expect(dock.getByTestId('gift-send-btn')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('test-resolve-gift')))
  await expect(dock.getByTestId('gift-sent-btn')).toContainText('已送出')
  await dock.getByTestId('gift-sent-btn').click()
  await page.evaluate(() => window.dispatchEvent(new Event('test-low-balance')))
  await dock.getByTestId('gift-refresh-btn').click()
  await expect(dock.getByTestId('gift-send-btn')).toBeDisabled()
  await expect(dock.getByTestId('gift-send-btn')).toHaveText('余额不足')
  expect(await page.evaluate(() => sessionStorage.getItem('test-gift-count'))).toBe('1')
})

test('a bridge appearing after a demo quote cannot receive the pending confirmation', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag-glowstick').click()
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
  await dock.getByTestId('gift-send-btn').click()
  await expect(dock.getByRole('alert')).toContainText('连接已变化')
  expect(await page.evaluate(() => sessionStorage.getItem('unexpected-bridge-call'))).toBeNull()
})

test('#124 a read-only bridge renders platform metadata, drops old room data and distinguishes empty / denied / offline', async ({ page }) => {
  await page.addInitScript(() => {
    let reads = 0
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        if (roomId === '24101') {
          await new Promise<void>(resolve => window.addEventListener('old-catalog', () => resolve(), { once: true }))
        } else {
          reads++
          if (reads === 3) throw new Error('当前账号没有读取权限。')
        }
        return {
          mode: 'bridge', accountUid, roomId, balance: null, balanceUnit: '电池', fetchedAt: Date.now(),
          items: reads === 2 ? [] : [{
            id: roomId, platformGiftId: '10023', name: '窗边铃兰', category: 'catalog', categoryLabel: '节日',
            unitPrice: 2.5, priceGold: 250, unitLabel: '电池', glyph: 'box', quoteVersion: 'flower:q1',
            iconUrl: 'https://i0.hdslb.com/mock/gift.png', maxQuantity: 5, cnyPerUnit: 0.1,
          }],
        }
      },
    }
  })
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await expect(dock.locator('.gp-skel-card')).toHaveCount(12)
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('gift-room-option-24104').click()
  const card = dock.getByTestId('gift-card-24104')
  await expect(card).toContainText('窗边铃兰')
  await expect(card).toContainText('2.5电')
  await expect(dock.getByTestId('gift-tab-label-节日')).toBeVisible()
  await card.click()
  await expect(dock.getByTestId('gift-send-btn')).toBeDisabled()
  await page.evaluate(() => window.dispatchEvent(new Event('old-catalog')))
  await dock.getByTestId('gift-search-open').click()
  await dock.getByTestId('gift-search-input').fill('无此礼物')
  await expect(dock.locator('.gp-empty')).toContainText('没有找到礼物')
  await dock.getByTestId('gift-search-input').fill('节日')
  await expect(card).toBeVisible()
  await dock.getByTestId('gift-search-input').fill('10023')
  await expect(card).toBeVisible()
  await expect(dock.getByTestId('gift-card-24101')).toHaveCount(0)
  await dock.getByTestId('gift-search-close').click()
  const refresh = dock.getByTestId('gift-refresh-btn')
  await refresh.click()
  await expect(dock.locator('.gp-empty')).toContainText('没有找到礼物')
  await refresh.click()
  await expect(dock.locator('.gp-empty')).toContainText('没有读取权限')
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(dock.locator('.gp-empty')).toContainText('网络已断开')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(card).toBeVisible()
  await composer.getByTestId('open-sc-composer').click()
  await expect(composer.getByTestId('sc-arm-btn')).toBeDisabled()
  await expect(composer.getByTestId('commerce-preview-note')).toHaveCount(0)
  await expect(composer.getByTestId('sc-tier-30')).toHaveCount(0)
})

test('#111 #124 bag batches obey allowed counts and account expiry replaces private stock with the public catalog', async ({ page }) => {
  await page.addInitScript(() => {
    let expired = false
    window.addEventListener('expire-account', () => { expired = true })
    window.openvupDDDesktopAccount = {
      async status() {
        return {
          phase: expired ? 'expired' : 'ready', authorized: !expired, sendAuthorized: false,
          account: expired ? null : { uid: '9001', name: '测试买家' },
          updatedAt: 1000, error: null, purgePending: false,
        }
      },
      async authorize() {}, async forget() {}, async refresh() {},
      async playback() { return null },
      async followings() { return { status: 'ready', anchors: [] } },
      async emotes() { return { ok: false, code: 'permission', error: '不可用' } },
    }
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        return {
          mode: 'bridge', accountUid, roomId, canonicalRoomId: '1224101', anchorUid: '8008', anchorName: '收件主播',
          balance: accountUid ? 997 : null, balanceUnit: '电池', fetchedAt: Date.now(),
          items: accountUid ? ['61', '88'].map(batch => ({
            id: 'bag:' + batch, platformGiftId: '100', name: '灯牌', category: 'bag' as const, categoryLabel: '背包',
            unitPrice: 0, unitLabel: '背包', glyph: 'box' as const, quoteVersion: 'bag:q' + batch, bagBatchId: batch,
            bagStock: 8, bagExpiresAt: Date.now() + 3600000, maxQuantity: 4, allowCustomQuantity: false, quickQuantities: [1, 4, 8],
          })) : [{
            id: 'public', name: '公开礼物', category: 'catalog', glyph: 'box', unitPrice: 20, unitLabel: '电池', quoteVersion: 'public:q',
          }],
        }
      },
      async sendGift() { throw new Error('must not dispatch') },
    }
  })
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  await expect(dock.getByTestId('gift-balance')).toContainText('997')
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag:88').click()
  await expect(dock.getByTestId('gift-stage')).toContainText('余 8')
  await expect(dock.getByTestId('gift-qty-8')).toHaveCount(0)
  await dock.getByTestId('gift-qty-plus').click()
  await expect(dock.getByTestId('gift-qty-input')).toHaveValue('4')
  await expect(dock.getByTestId('gift-qty-plus')).toBeDisabled()
  await page.evaluate(() => {
    window.dispatchEvent(new Event('expire-account'))
    window.dispatchEvent(new Event('focus'))
  })
  await expect(dock.getByTestId('gift-balance')).toContainText('未登录')
  await expect(dock.getByTestId('gift-card-bag:88')).toHaveCount(0)
  await dock.getByTestId('gift-tab-all').click()
  await dock.getByTestId('gift-card-public').click()
  await expect(dock.getByTestId('gift-send-btn')).toBeDisabled()
})

test('#112 #124 SC reads room rules, rejects stale confirmations and never sends via IME or a closed room', async ({ page }) => {
  await page.addInitScript(() => {
    let reads = 0
    window.openvupDDDesktopCommerce = {
      async getSuperChatConfig(roomId, accountUid) {
        const enabled = roomId === '24101'
        const changed = ++reads === 2
        return {
          mode: 'bridge', roomId, accountUid, enabled, disabledReason: enabled ? undefined : '本房已关闭醒目留言。',
          balanceCny: 500, fetchedAt: Date.now(),
          tiers: enabled ? [{
            id: 'custom', amount: 65, currencySymbol: '¥', unitLabel: '元', durationSec: 77, durationLabel: '77秒',
            maxLength: changed ? 4 : 3, visualTier: 'base', quoteVersion: changed ? 'tier:2' : 'tier:1',
          }] : [],
        }
      },
      async sendSuperChat() {
        sessionStorage.setItem('unexpectedSC', '1')
        throw new Error('must not dispatch')
      },
    }
  })
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await expect(sc.getByTestId('sc-tier-65')).toContainText('77秒')
  const input = sc.getByTestId('sc-textarea')
  await input.fill('谢谢🎤')
  await expect(sc.getByTestId('sc-char-count')).toHaveText('4/3')
  await expect(sc.getByTestId('sc-arm-btn')).toBeDisabled()
  await input.fill('谢谢')
  await input.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true })
  await expect(sc.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await input.press('Control+Enter')
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('¥65')
  const refresh = sc.getByRole('button', { name: '刷新醒目留言档位' })
  await refresh.click()
  await expect(sc.getByTestId('sc-confirm-stale')).toContainText('报价或限制已更新')
  await refresh.click()
  await expect(sc.getByTestId('sc-commit-btn')).toBeDisabled()
  await sc.getByTestId('sc-arm-btn').click()
  await expect(sc.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await expect(sc.getByTestId('sc-char-count')).toHaveText('2/3')
  await sc.getByTestId('commerce-target-trigger').click()
  await sc.getByTestId('commerce-target-option-24104').click()
  await expect(sc.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await expect(sc.getByTestId('sc-block-reason')).toContainText('本房已关闭醒目留言')
  await expect(sc.getByTestId('sc-tier-65')).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('unexpectedSC'))).toBeNull()
})

test('#124 a desktop pending order restores the lock without browser storage and supports the official route without query capability', async ({ page }) => {
  await page.addInitScript(() => {
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        return {
          mode: 'bridge', accountUid, roomId, balance: null, balanceUnit: '电池', items: [], fetchedAt: Date.now(),
          pendingOrder: {
            orderId: 'gift-old-request', clientRequestId: 'gift-old-request', roomId, accountUid, roomName: '星野澪',
            giftId: '1', giftName: '鲜花', quantity: 1, actualCost: 10, unitLabel: '电池', isBag: false,
            status: 'uncertain', message: '请核验原订单。', updatedAt: Date.now(),
          },
        }
      },
      async openOfficialOrders() { sessionStorage.setItem('official', 'yes') },
    }
  })
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-gift-dock').click()
  const dock = composer.getByTestId('gift-dock-popover')
  const strip = dock.getByTestId('gift-timeout-strip')
  await expect(strip).toContainText('超时未确认')
  await expect(strip).toContainText('鲜花 ×1 · 10电池')
  await expect(dock.getByTestId('gift-send-btn')).toHaveCount(0)
  await expect(dock.getByTestId('gift-check-status')).toHaveCount(0)
  const official = dock.getByTestId('gift-official-link')
  await official.click()
  expect(await page.evaluate(() => sessionStorage.getItem('official'))).toBe('yes')
})

test('#112 SC with a lost response stays locked, then follows only the original receipt through display and recall', async ({ page }, info) => {
  await page.addInitScript(() => {
    let original = ''
    window.openvupDDDesktopCommerce = {
      async getSuperChatConfig(roomId, accountUid) {
        return {
          mode: 'bridge', roomId, accountUid, enabled: true, balanceCny: 160, fetchedAt: Date.now(),
          tiers: [{ id: 'tier', amount: 30, currencySymbol: '¥', unitLabel: '元', durationSec: 60,
            durationLabel: '60s', maxLength: 40, visualTier: 'base', quoteVersion: 'tier:v1' }],
        }
      },
      async sendSuperChat(req) {
        original = req.clientRequestId
        sessionStorage.setItem('sc-posts', String(Number(sessionStorage.getItem('sc-posts')) + 1))
        throw new Error('response lost')
      },
      async querySuperChatOrder(orderId, roomId, accountUid) {
        if (orderId !== original && orderId !== 'SC-8550') throw new Error('wrong order')
        const recalled = orderId === 'SC-8550'
        return {
          orderId: 'SC-8550', clientRequestId: original, roomId, roomName: '星野澪', accountUid,
          amount: 30, currencySymbol: '¥', durationLabel: '60s', text: '晚安',
          status: recalled ? 'recalled' : 'auditing', message: recalled ? '已撤回' : '平台审核中',
          stages: {
            submit: { state: 'done', label: '已受理' }, charge: { state: 'done', label: '已支付' },
            audit: { state: recalled ? 'done' : 'active', label: recalled ? '已审核' : '审核中' },
            display: { state: recalled ? 'warn' : 'pending', label: recalled ? '已撤回' : '待展示' },
          },
          updatedAt: Date.now(),
        }
      },
    }
  })
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await sc.getByTestId('sc-textarea').fill('晚安')
  await sc.getByTestId('sc-arm-btn').click()
  await sc.getByTestId('sc-commit-btn').click()
  const life = sc.getByTestId('sc-lifecycle-box')
  await expect(life).toHaveAttribute('data-sc-status', 'uncertain')
  await expect(life.locator('.sc-pay-extra-title')).toBeVisible()
  await expect.poll(() => life.evaluate(box => {
    const rect = (selector: string) => box.querySelector(selector)!.getBoundingClientRect()
    const track = rect('.sc-ar-track')
    const arc = rect('.sc-ar-arc')
    const glyph = rect('.sc-ar-warn')
    const text = rect('.sc-pay-extra-title')
    return [track, glyph].every(r =>
      Math.abs((r.left + r.right - arc.left - arc.right) / 2) < 1 &&
      Math.abs((r.top + r.bottom - arc.top - arc.bottom) / 2) < 1
    ) && arc.bottom + 2 < text.top
  })).toBe(true)
  await sc.screenshot({ path: info.outputPath('sc-uncertain.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 480, height: 880 })
  await expectReachable(life.getByTestId('sc-query-order-btn'))
  await expectReachable(life.locator('.sc-pay-order-pill'))
  await life.locator('.sc-pay-order-pill').click()
  await expect(life).toContainText('本机请求号')
  await expect(sc.getByTestId('sc-arm-btn')).toBeDisabled()
  const check = life.getByTestId('sc-query-order-btn')
  await check.click()
  await expect(life).toHaveAttribute('data-sc-status', 'auditing')
  await expect(life).toContainText('平台单号 SC-8550')
  await check.click()
  await expect(life).toHaveAttribute('data-sc-status', 'recalled')
  await expect(life).not.toContainText('已退款')
  expect(await page.evaluate(() => sessionStorage.getItem('sc-posts'))).toBe('1')
})

async function installScDirectBridge(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:superchat-overlay', JSON.stringify({ visible: true, opacity: 100 }))
    window.EventSource = class extends window.EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        if (this.url.includes('/api/dd/live/feed?')) Object.assign(window, { scFeed: this })
      }
    }
    let reads = 0
    window.openvupDDDesktopCommerce = {
      async getSuperChatConfig(roomId, accountUid) {
        const version = ++reads
        return {
          mode: 'bridge', roomId, accountUid, anchorName: '星野澪', anchorUid: '899',
          enabled: true, balanceCny: 260, fetchedAt: Date.now(),
          tiers: [2, 30, 50, 100].map((amount, i) => ({
            id: String(amount), amount, currencySymbol: '¥', unitLabel: '元',
            durationSec: amount === 2 ? 30 : 60, durationLabel: amount === 2 ? '30s' : '1m', maxLength: 30,
            visualTier: amount >= 100 ? 'mid' : 'base',
            unavailableReason: amount === 50 ? '暂不可用' : undefined, quoteVersion: version + '.' + i,
          })),
        }
      },
      async sendSuperChat(req) {
        sessionStorage.setItem('sent', JSON.stringify(req))
        await new Promise(resolve => window.addEventListener('receipt', resolve, { once: true }))
        sessionStorage.setItem('count', String(Number(sessionStorage.getItem('count')) + 1))
        return {
          ...req, orderId: 'SC-TEST', messageId: '921', roomName: '星野澪', currencySymbol: '¥', durationLabel: '1m',
          status: 'displaying', updatedAt: Date.now(), message: '留言已展示。',
          stages: {
            submit: { state: 'done', label: '已受理' }, charge: { state: 'done', label: '已支付' },
            audit: { state: 'done', label: '审核通过' }, display: { state: 'active', label: '展示中' },
          },
        }
      },
      async querySuperChatOrder(orderId, roomId, accountUid) {
        const sent = JSON.parse(sessionStorage.getItem('sent')!)
        if (orderId !== 'SC-TEST' || roomId !== sent.roomId || accountUid !== sent.accountUid) throw Error('wrong order')
        await new Promise(resolve => window.addEventListener('query-result', resolve, { once: true }))
        return {
          ...sent, orderId, messageId: '921', roomName: '星野澪', currencySymbol: '¥', durationLabel: '1m',
          status: 'recalled', updatedAt: Date.now(), message: '留言已撤回。',
          stages: {
            submit: { state: 'done', label: '已受理' }, charge: { state: 'done', label: '已支付' },
            audit: { state: 'done', label: '审核通过' }, display: { state: 'warn', label: '已撤回' },
          },
        }
      },
    }
  })
}

async function publicSc(page: Page, messageId: string) {
  await page.evaluate(id => {
    const { accountUid, text, roomId, amount } = JSON.parse(sessionStorage.getItem('sent')!)
    const { scFeed } = window as unknown as { scFeed: EventSource }
    scFeed.dispatchEvent(new MessageEvent('superchat', { data: JSON.stringify({
      id: `sc:${roomId}:${id}`, roomId, senderUid: accountUid, sender: '小林', amount, text,
      occurredAt: Date.now(), durationSec: 60,
    }) }))
  }, messageId)
}

test('#112 SC v2 dynamic ¥2 tier, Apple Fluid lever skip & snap, right-column confirm, pure Apple Pay ring & public landing loop', async ({ page }, info) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await installScDirectBridge(page)
  const composer = await openComposerWithRooms(page)
  const sc = composer.getByTestId('sc-composer-popover')
  const draft = sc.getByTestId('sc-textarea')
  const arm = sc.getByTestId('sc-arm-btn')
  const stored = (key: string) => page.evaluate(name => sessionStorage.getItem(name), key)

  await composer.getByTestId('open-sc-composer').click()
  // Dynamic ¥2 tier appears when room provides it
  await expect(sc.getByTestId('sc-tier-2')).toBeVisible()
  await draft.fill('歌'.repeat(26))
  await expect(sc.getByTestId('sc-char-count')).toHaveClass(/is-near/)
  await draft.dispatchEvent('compositionstart')
  await expect(arm).toBeDisabled()
  await draft.press('Control+Enter')
  await expect(sc.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await draft.dispatchEvent('compositionend')
  await draft.fill('晚安\n明天见')

  // Keyboard navigation skips disabled ¥50 tier and snaps thumb cleanly onto exact stop center
  const lever = sc.getByRole('slider')
  await sc.getByTestId('sc-tier-30').click()
  await expect(sc.getByTestId('sc-preview-amount')).toHaveText('¥30')
  await sc.getByTestId('sc-tier-30').press('ArrowRight')
  await expect(sc.getByTestId('sc-tier-100')).toBeFocused()
  await expect(sc.getByTestId('sc-tier-100')).toHaveAttribute('aria-checked', 'true')
  await expect(lever).toHaveAttribute('aria-valuetext', '¥100')
  await expect.poll(() => sc.evaluate(el => {
    const center = (selector: string) => {
      const rect = el.querySelector(selector)!.getBoundingClientRect()
      return rect.left + rect.width / 2
    }
    return Math.abs(center('.sc-lever-thumb') - center('[role=radio][aria-checked=true]'))
  })).toBeLessThan(1.5)

  // Dynamic right-hand confirm expands cleanly, Escape collapses back keeping draft without sending
  await arm.click()
  await expect(sc).toHaveAttribute('data-step', 'review')
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('¥100')
  await page.keyboard.press('Escape')
  await expect(sc.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('晚安\n明天见')
  expect(await stored('sent')).toBeNull()

  // Commit directly from right-hand confirm stage -> pure Apple Pay spinning ring -> emerald checkmark ring
  await arm.click()
  const commit = sc.getByTestId('sc-commit-btn')
  await expect(commit).toBeEnabled()
  await commit.click()
  const receipt = sc.getByTestId('sc-lifecycle-box')
  await expect(receipt).toHaveAttribute('data-sc-status', 'submitting')
  await expect(receipt.locator('.sc-pay-extra')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  await expect(receipt).toHaveAttribute('data-sc-status', 'displaying')
  await expect(receipt.locator('.sc-pay-extra')).toHaveCount(0)
  expect(await stored('count')).toBe('1')
  await sc.screenshot({ path: info.outputPath('sc-receipt.png') })

  // Never synthesize a public card from a payment response, or match on text alone.
  const mark = page.getByText('已公开上屏', { exact: true })
  await expect(page.getByTestId('superchat-stack')).toHaveCount(0)
  await publicSc(page, '920')
  await expect(page.locator('[data-sc-id="sc:24101:920"]')).toBeVisible()
  await expect(mark).toHaveCount(0)
  await publicSc(page, '921')
  await expect(page.locator('[data-sc-id="sc:24101:921"]')).toContainText('已公开上屏')
  await expect(mark).toBeVisible()

  // Closed-loop auto-return: after flight + verification beat, receipt collapses to fresh 416px compose with clickable whisper
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveCount(0, { timeout: 3500 })
  await expect(mark).toHaveCount(0)
  await expect(page.locator('.sc-flight-card')).toHaveCount(0)
  await expect(page.locator('[data-sc-id="sc:24101:921"]')).toBeVisible()
  await expect(sc.getByTestId('sc-sent-whisper')).toContainText('¥100 已通过并公开上屏')
  await expect(draft).toBeEditable()
  await expect(draft).toHaveValue('')

  // Clicking whisper revisits receipt with expanded details (order reference + draft text)
  await sc.getByTestId('sc-sent-whisper').click()
  await expect(receipt.locator('blockquote')).toHaveText('晚安\n明天见')
  await expect(receipt).toContainText('平台单号 SC-TEST')
  await expect(mark).toHaveCount(0)
  await expect(page.locator('.sc-flight-card')).toHaveCount(0)
  expect(await stored('count')).toBe('1')
  expect(errors).toEqual([])
})

test('#112 slow drag and quick tap update the open review without submitting', async ({ page }) => {
  await installScDirectBridge(page)
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  const track = sc.getByRole('slider')
  await sc.getByTestId('sc-textarea').fill('晚安')
  await sc.getByTestId('sc-tier-30').click()
  await sc.getByTestId('sc-arm-btn').click()
  const commit = sc.getByTestId('sc-commit-btn')
  await expect(commit).toBeEnabled()
  await track.hover()
  const rect = (await track.boundingBox())!
  const y = rect.y + rect.height / 2
  await page.mouse.move(rect.x + rect.width * 0.375, y)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.875, y, { steps: 12 })
  await expect(track).toHaveAttribute('aria-valuetext', '¥100')
  await expect(commit).toBeDisabled()
  await page.mouse.up()
  await expect(commit).toContainText('¥100')
  await expect(commit).toBeEnabled()
  await page.mouse.click(rect.x + rect.width * 0.125, y)
  await expect(track).toHaveAttribute('aria-valuetext', '¥2')
  await expect(commit).toContainText('¥2')
  await expect(commit).toBeEnabled()
  expect(await page.evaluate(() => sessionStorage.getItem('sent'))).toBeNull()
})

test('#112 a successful receipt remains usable without public events and never invents a public match', async ({ page }) => {
  await installScDirectBridge(page)
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await sc.getByTestId('sc-textarea').fill('晚安')
  await sc.getByTestId('sc-arm-btn').click()
  const commit = sc.getByTestId('sc-commit-btn')
  await expect(commit).toBeEnabled()
  await commit.evaluate(el => (el as HTMLButtonElement).click())
  expect(await page.evaluate(() => sessionStorage.getItem('sent'))).toBeNull()
  await commit.click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'submitting')
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  const done = sc.getByTestId('sc-receipt-dismiss')
  await expect(done).toBeVisible({ timeout: 6000 })
  await expect(sc.getByTestId('sc-query-order-btn')).toBeEnabled()
  await expect(sc.getByTestId('sc-sent-whisper')).toHaveCount(0)
  await expect(page.locator('.sc-public-mark')).toHaveCount(0)
  await sc.locator('.sc-pay-order-pill').click()
  await expect(sc).toContainText('平台单号 SC-TEST')
  await sc.locator('.sc-pay-order-pill').click()
  await done.click()
  await expect(sc.getByTestId('sc-textarea')).toBeEditable()
  expect(await page.evaluate(() => sessionStorage.getItem('count'))).toBe('1')
})

test('#112 reduced motion and a remounted public card complete once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await installScDirectBridge(page)
  const composer = await openComposerWithRooms(page)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  const receipt = sc.getByTestId('sc-lifecycle-box')
  await sc.getByTestId('sc-textarea').fill('只发一次')
  await sc.getByTestId('sc-arm-btn').click()
  const commit = sc.getByTestId('sc-commit-btn')
  await expect(commit).toBeEnabled()
  await commit.click()
  await expect(receipt).toHaveAttribute('data-sc-status', 'submitting')
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  await expect(receipt).toHaveAttribute('data-sc-status', 'displaying')
  await publicSc(page, '921')
  const mark = page.locator('.sc-public-mark')
  await expect(mark).toBeVisible()
  await publicSc(page, '922')
  await expect(mark).toHaveCount(0)
  await page.getByTestId('superchat-stack').getByRole('button', { name: '展开 2' }).click()
  await expect(mark).toBeVisible()
  await expect(page.locator('.sc-flight-card')).toHaveCount(0)
  await expect(sc.getByTestId('sc-sent-whisper')).toBeVisible()
  await expect(sc.getByTestId('sc-textarea')).toHaveValue('')
  await expect(mark).toHaveCount(0)
  expect(await page.evaluate(() => sessionStorage.getItem('count'))).toBe('1')
})

async function sendPostReviewSc(page: Page, mode: 'ended' | 'pending' | 'active') {
  await installScDirectBridge(page)
  const composer = await openComposerWithRooms(page)
  await page.evaluate(mode => {
    const bridge = window.openvupDDDesktopCommerce!
    const send = bridge.sendSuperChat!
    bridge.sendSuperChat = async req => {
      const r = await send(req)
      if ('notSubmitted' in r) throw Error('missing receipt')
      r.status = 'auditing'
      r.durationLabel = '5s'
      r.stages.audit = { state: 'warn', label: '先展示后审核' }
      r.stages.display.state = mode === 'ended' ? 'done' : mode
      sessionStorage.setItem('saved-sc', JSON.stringify(r))
      return r
    }
    bridge.querySuperChatOrder = async (id, room, uid) => {
      const order = JSON.parse(sessionStorage.getItem('saved-sc')!)
      if (order.orderId !== id || order.roomId !== room || order.accountUid !== uid) throw Error('wrong order')
      sessionStorage.setItem('queries', String(Number(sessionStorage.getItem('queries')) + 1))
      order.stages.display.state = 'done'
      return order
    }
  }, mode)
  await composer.getByTestId('open-sc-composer').click()
  const sc = composer.getByTestId('sc-composer-popover')
  await sc.getByTestId('sc-textarea').fill('短时留言')
  await sc.getByTestId('sc-tier-2').click()
  await sc.getByTestId('sc-arm-btn').click()
  await sc.getByTestId('sc-commit-btn').click()
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveAttribute('data-sc-status', 'submitting')
  return sc
}

test('#183 expired five-second broadcast before receipt still lands, without claiming approval or creating a card', async ({ page }) => {
  const sc = await sendPostReviewSc(page, 'ended')
  await page.evaluate(() => {
    const { accountUid, text, roomId, amount } = JSON.parse(sessionStorage.getItem('sent')!)
    const { scFeed } = window as unknown as { scFeed: EventSource }
    scFeed.dispatchEvent(new MessageEvent('superchat', { data: JSON.stringify({
      id: `sc:${roomId}:921`, roomId, senderUid: accountUid, sender: '小林', amount, text,
      occurredAt: Date.now() - 6000, durationSec: 5,
    }) }))
    window.dispatchEvent(new Event('receipt'))
  })
  await expect(sc.getByTestId('sc-sent-whisper')).toContainText('¥2 已公开上屏，审核待定')
  await expect(page.locator('.sc-public-mark')).toHaveCount(0)
  await sc.getByTestId('sc-sent-whisper').click()
  await expect(sc.locator('blockquote')).toHaveText('短时留言')
  await sc.getByTestId('sc-receipt-dismiss').click()
  await expect(sc.getByTestId('sc-textarea')).toHaveValue('')
  await sc.getByTestId('sc-textarea').fill('第二条')
  await sc.getByTestId('sc-arm-btn').click()
  await expect(sc.getByTestId('sc-commit-btn')).toBeEnabled()
  expect(await page.evaluate(() => sessionStorage.getItem('count'))).toBe('1')
})

test('#183 active post-review receives a public badge and returns to editing, only the original order is read', async ({ page }) => {
  const sc = await sendPostReviewSc(page, 'active')
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  await expect(sc.getByTestId('sc-receipt-dismiss')).toBeEnabled()
  await publicSc(page, '921')
  await expect(page.locator('.sc-public-mark')).toBeVisible()
  await expect(sc.getByTestId('sc-sent-whisper')).toContainText('已公开上屏，审核待定')
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('queries'))).toBe('1')
  await expect(sc.getByTestId('sc-textarea')).toBeEditable()
  expect(await page.evaluate(() => sessionStorage.getItem('count'))).toBe('1')
})

test('#183 paid pending order is checked automatically, wrong message cannot assert public delivery', async ({ page }) => {
  const sc = await sendPostReviewSc(page, 'pending')
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  await expect(sc.getByTestId('sc-textarea')).not.toBeEditable()
  await publicSc(page, '920')
  await expect(sc.getByTestId('sc-receipt-dismiss')).toBeEnabled()
  await sc.locator('.sc-pay-order-pill').click()
  await expect(sc.getByTestId('sc-sent-whisper')).toHaveCount(0)
  await expect(page.locator('.sc-public-mark')).toHaveCount(0)
  await expect(sc.locator('blockquote')).toHaveText('短时留言')
  await sc.getByTestId('sc-receipt-dismiss').click()
  await expect(sc.getByTestId('sc-textarea')).toHaveValue('')
  expect(await page.evaluate(() => [sessionStorage.getItem('queries'), sessionStorage.getItem('count')])).toEqual(['1', '1'])
})

test('#183 checking the displayed order cannot clear an identical new draft', async ({ page }) => {
  const sc = await sendPostReviewSc(page, 'ended')
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  await expect(sc.getByTestId('sc-receipt-dismiss')).toBeEnabled()
  await expect(sc.getByTestId('sc-textarea')).toHaveValue('')
  await sc.getByTestId('sc-textarea').fill('短时留言')
  await sc.getByTestId('sc-query-order-btn').click()
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('queries'))).toBe('1')
  await sc.getByTestId('sc-receipt-dismiss').click()
  await expect(sc.getByTestId('sc-textarea')).toHaveValue('短时留言')
})
