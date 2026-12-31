import { expect, test, type Page } from '@playwright/test'
import { choose } from './choice.ts'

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
  await composer.getByTestId('gift-card-flower').click()
  await composer.getByTestId('gift-qty-10').click()
  await composer.getByTestId('gift-arm-btn').click()

  // The composer can change without retargeting a confirmation that is already visible.
  await choose(bar, '24104')
  await expect(composer.getByTestId('gift-confirm-bar')).toContainText('青禾 24103')
  await expect(composer.getByTestId('commerce-lock-note')).toBeVisible()
  await sc.click()
  await expect(recipient).toHaveAttribute('title', /24103/)
  await composer.getByTestId('sc-textarea').fill('只给三号房')
  await composer.getByTestId('sc-arm-btn').click()
  await expect(composer.getByTestId('sc-confirm-bar')).toContainText('24103')
  await composer.getByTestId('sc-confirm-bar').press('Escape')
  await sc.click()
  await expect(recipient).toHaveAttribute('title', /24104/)
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('')
  await expect(composer.getByTestId('sc-confirm-bar')).toHaveCount(0)
  await recipient.click()
  await composer.getByTestId('commerce-target-option-24103').click()
  await expect(composer.getByTestId('sc-textarea')).toHaveValue('只给三号房')
  await expect(bar).toHaveAttribute('data-value', '24104')

  await composer.getByRole('button', { name: '关闭醒目留言面板' }).click()
  await gift.click()
  await expect(recipient).toContainText('24104')
  await expect(composer.getByTestId('gift-confirm-bar')).toHaveCount(0)
  await expect(composer.getByTestId('gift-qty-value')).toHaveText('1')
  await recipient.click()
  await composer.getByTestId('commerce-target-option-24101').click()
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  await expect(recipient).toHaveCount(0)
  await gift.click()
  await expect(recipient).toContainText('24104')
})

test('#110 watch focus changes only affect the next visit, explicit retargeting discards the quote', async ({ page }) => {
  const composer = await openComposerWithRooms(page)
  const gift = composer.getByTestId('open-gift-dock')
  const recipient = composer.getByTestId('commerce-target-trigger')
  await gift.click()
  await composer.getByTestId('gift-arm-btn').click()
  await page.getByRole('article', { name: '青禾', exact: true }).last().getByRole('button', { name: '选择 青禾' }).click()
  await expect(composer.getByRole('combobox', { name: '目标直播间' })).toHaveAttribute('data-value', '24104')
  await expect(recipient).toContainText('24101')
  await expect(composer.getByTestId('gift-confirm-bar')).toContainText('星野澪')
  await recipient.click()
  await composer.getByTestId('commerce-target-option-24103').click()
  await expect(recipient).toContainText('24103')
  await expect(composer.getByTestId('gift-confirm-bar')).toHaveCount(0)
  await gift.click()
  await gift.click()
  await expect(recipient).toContainText('24104')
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
  await expect(composer.getByTestId('sc-confirm-bar')).toContainText('青禾')
  await expect(composer.getByTestId('sc-confirm-bar')).toContainText('24104')
  await expect(composer.getByTestId('sc-confirm-bar')).toContainText('四号房留言')
  await composer.getByTestId('sc-confirm-bar').press('Escape')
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
  await expect(composer.getByTestId('sc-confirm-bar')).toContainText('星野澪')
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
  await expect(trigger).toBeDisabled()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toContainText('24101')
  // Focus was on the removed tile. Escape within the panel dismisses only that panel.
  await composer.getByRole('button', { name: '关闭礼物托盘' }).press('Escape')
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
  await expect(recipient).toBeDisabled()
  await composer.getByTestId('gift-arm-btn').click()
  await page.getByRole('article', { name: '星野澪', exact: true }).hover()
  await page.getByRole('button', { name: '移除 星野澪', exact: true }).click()
  await expect(composer).toBeHidden()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(bar).toContainText('重新选房')
  await expect(recipient).toContainText('重新选房')
  await expect(composer.getByTestId('gift-confirm-bar')).toHaveCount(0)
  await expect(composer.getByTestId('gift-arm-btn')).toBeDisabled()
  await gift.click()
  await gift.click()
  await expect(recipient).toContainText('重新选房')
  await recipient.click()
  await composer.getByTestId('commerce-target-option-24101').click()
  await expect(composer.getByTestId('gift-arm-btn')).toBeEnabled()
  await expect(bar).toContainText('重新选房')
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
  await expect(dock.getByTestId('commerce-lock-note')).toContainText('本次锁定')

  // Bag tab shows expiry & enforces stock cap without auto-purchase
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag-glowstick').click()
  await expect(dock.getByTestId('gift-card-bag-glowstick')).toContainText('今日 23:59 到期')
  await expect(dock.getByTestId('gift-details')).toContainText('全站直播间可用 · 不自动补买')
  await dock.getByTestId('gift-qty-3').click()
  await expect(dock.getByTestId('gift-qty-value')).toHaveText('3')
  await expect(dock.getByRole('button', { name: '增加数量' })).toBeDisabled()

  // The compact card keeps its price and exposes the full restriction on selection.
  await dock.getByTestId('gift-tab-all').click()
  const unavailable = dock.getByTestId('gift-card-fan-badge-gift')
  await expect(unavailable).toContainText('不可用')
  await unavailable.focus()
  await unavailable.press('Enter')
  await expect(dock.getByTestId('gift-block-reason')).toContainText('未点亮')
  await expect(dock.getByTestId('gift-arm-btn')).toBeDisabled()

  // Blindbox discloses actual cost vs prize face value and completes inline two-step confirm
  await dock.getByTestId('gift-tab-blindbox').click()
  await dock.getByTestId('gift-card-blindbox-star').click()
  await expect(dock.getByTestId('gift-details')).toContainText('奖品面值以平台结果为准')
  await expect(dock.getByTestId('gift-arm-btn')).toContainText('150 电池（¥15）')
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
  await expect(sc.getByTestId('sc-confirm-bar')).toContainText('模拟 · 不扣费')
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
  const shelf = dock.getByTestId('gift-shelf')
  await expect(shelf).toContainText('正在读取')
  await dock.getByTestId('commerce-target-trigger').click()
  await dock.getByTestId('commerce-target-option-24104').click()
  const card = shelf.getByTestId('gift-card-24104')
  await expect(card).toContainText('窗边铃兰')
  await expect(card).toContainText('2.5 电池')
  await expect(card).not.toContainText(/10023|节日|¥|常规道具/)
  await expect(card).toHaveAttribute('title', '窗边铃兰 · #10023 · 节日 · ¥0.25/个 · 单次最多 5 个')
  await expect(card).toHaveAccessibleDescription('#10023 · 节日 · ¥0.25/个 · 单次最多 5 个')
  await expect(card.locator('img')).toHaveAttribute('src', 'https://i0.hdslb.com/mock/gift.png')
  await expect(dock.getByTestId('gift-details')).toHaveText('窗边铃兰 · 单次最多 5 个')
  await expect(dock.getByTestId('gift-arm-btn')).toHaveText('核对赠送 · 2.5 电池（¥0.25）')
  await expect(dock.getByTestId('gift-arm-btn')).toBeDisabled()
  await expect(dock.getByTestId('gift-block-reason')).toContainText('仅支持浏览')
  await expect(dock.getByTestId('commerce-demo-badge')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('old-catalog')))
  await dock.getByTestId('gift-search-toggle').click()
  await dock.getByRole('searchbox').fill('无此礼物')
  await expect(shelf).toContainText('没有匹配的礼物')
  await expect(dock.getByTestId('gift-block-reason')).toHaveCount(0)
  await dock.getByRole('searchbox').fill('节日')
  await expect(card).toBeVisible()
  await dock.getByRole('searchbox').fill('10023')
  await expect(card).toBeVisible()
  await expect(shelf.getByTestId('gift-card-24101')).toHaveCount(0)
  const refresh = dock.getByRole('button', { name: '刷新礼物与背包' })
  await refresh.click()
  await expect(shelf).toContainText('当前房间暂无礼物')
  await refresh.click()
  await expect(dock.getByRole('alert')).toContainText('没有读取权限')
  await expect(dock.getByTestId('gift-block-reason')).toHaveCount(0)
  await expect(dock).not.toContainText('礼物目录不可用')
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(dock.getByRole('alert')).toContainText('网络已断开')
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
  await dock.getByTestId('gift-tab-bag').click()
  await dock.getByTestId('gift-card-bag:88').click()
  await expect(dock.getByTestId('gift-details')).toContainText('批次 88')
  await expect(dock.getByTestId('gift-details')).toContainText('到期')
  await expect(dock.getByTestId('gift-qty-8')).toHaveCount(0)
  await dock.getByRole('button', { name: '增加数量' }).click()
  await expect(dock.getByTestId('gift-qty-value')).toHaveText('4')
  await expect(dock.getByRole('button', { name: '增加数量' })).toBeDisabled()
  await dock.getByTestId('gift-arm-btn').click()
  const confirm = dock.getByTestId('gift-confirm-bar')
  for (const detail of ['测试买家', '9001', '收件主播', '8008', '1224101', '余额 997 电池', '背包批次 88', '背包 ×4']) {
    await expect(confirm).toContainText(detail)
  }
  await page.evaluate(() => {
    window.dispatchEvent(new Event('expire-account'))
    window.dispatchEvent(new Event('focus'))
  })
  await expect(confirm).toHaveCount(0)
  await expect(dock.getByTestId('commerce-account-name')).toContainText('过期')
  await expect(dock.getByTestId('gift-card-bag:88')).toHaveCount(0)
  await expect(dock.getByTestId('commerce-balance')).not.toContainText('997')
  await dock.getByTestId('gift-tab-all').click()
  await expect(dock.getByTestId('gift-card-public')).toBeVisible()
  await expect(dock.getByTestId('gift-arm-btn')).toBeDisabled()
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
  await sc.getByRole('button', { name: '返回重核' }).click()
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
  await expect(dock.getByTestId('gift-receipt-bar')).toContainText('本机请求号 gift-old-request')
  await expect(dock.getByTestId('gift-arm-btn')).toHaveCount(0)
  await expect(dock.getByTestId('gift-query-order-btn')).toBeDisabled()
  const official = dock.getByRole('button', { name: '官方核对入口' })
  await expect(official).toHaveAttribute('title', /同一账号.*我的直播.*消费记录/)
  await official.click()
  expect(await page.evaluate(() => sessionStorage.getItem('official'))).toBe('yes')
})

test('#112 SC with a lost response stays locked, then follows only the original receipt through display and recall', async ({ page }) => {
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
          status: recalled ? 'recalled' : 'displaying', message: recalled ? '已撤回' : '展示中',
          stages: {
            submit: { state: 'done', label: '已受理' }, charge: { state: 'done', label: '已支付' },
            audit: { state: 'done', label: '已审核' },
            display: { state: recalled ? 'warn' : 'active', label: recalled ? '已撤回' : '展示中' },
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
  await expect(life).toContainText('本机请求号')
  await expect(sc.getByTestId('sc-arm-btn')).toHaveCount(0)
  const check = life.getByRole('button', { name: '查询原单' })
  await check.click()
  await expect(life).toHaveAttribute('data-sc-status', 'displaying')
  await expect(life).toContainText('平台单号 SC-8550')
  await check.click()
  await expect(life).toHaveAttribute('data-sc-status', 'recalled')
  await expect(life).not.toContainText('已退款')
  expect(await page.evaluate(() => sessionStorage.getItem('sc-posts'))).toBe('1')
})

async function installScReviewBridge(page: Page) {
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
          tiers: [30, 50, 100].map((amount, i) => ({
            id: String(amount), amount, currencySymbol: '¥', unitLabel: '元',
            durationSec: 60, durationLabel: '1m', maxLength: 30, visualTier: i === 2 ? 'mid' : 'base',
            unavailableReason: i === 1 ? '暂不可用' : undefined, quoteVersion: version + '.' + i,
          })),
        }
      },
      reviewSuperChat(req) {
        sessionStorage.setItem('review', JSON.stringify(req))
        return new Promise(resolve => window.addEventListener('answer', event => {
          resolve((event as CustomEvent<boolean>).detail ? 'approved.2' : null)
        }, { once: true }))
      },
      async cancelSuperChatReview(id) { sessionStorage.setItem('cancelled', id) },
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

test('#167 SC desktop approval is a separate step, keeps the draft on cancel, and sends only the approved quote', async ({ page }, info) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await installScReviewBridge(page)
  const composer = await openComposerWithRooms(page)
  const sc = composer.getByTestId('sc-composer-popover')
  const draft = sc.getByTestId('sc-textarea')
  const arm = sc.getByTestId('sc-arm-btn')
  const answer = (ok: boolean) => page.evaluate(detail => window.dispatchEvent(new CustomEvent('answer', { detail })), ok)
  const stored = (key: string) => page.evaluate(name => sessionStorage.getItem(name), key)
  await composer.getByTestId('open-sc-composer').click()
  await draft.fill('歌'.repeat(26))
  await expect(sc.getByTestId('sc-char-count')).toHaveClass(/is-near/)
  await draft.dispatchEvent('compositionstart')
  await expect(arm).toBeDisabled()
  await draft.press('Control+Enter')
  expect(await stored('review')).toBeNull()
  await draft.dispatchEvent('compositionend')
  await draft.fill('晚安\n明天见')
  const lever = sc.getByRole('slider')
  await lever.fill('1')
  await expect(lever).toHaveValue('0')
  await expect(sc.getByTestId('sc-preview-amount')).toHaveText('¥30')
  await lever.press('ArrowRight')
  await expect(lever).toHaveValue('2')
  await expect(lever).toHaveAttribute('aria-valuetext', '¥100')
  await lever.fill('1')
  await expect(lever).toHaveValue('2')
  await lever.fill('0')
  await sc.getByTestId('sc-tier-30').press('ArrowRight')
  await expect(sc.getByTestId('sc-tier-100')).toBeFocused()
  await expect(sc.getByTestId('sc-tier-100')).toHaveAttribute('aria-checked', 'true')
  await expect.poll(() => sc.evaluate(el => {
    const center = (selector: string) => {
      const rect = el.querySelector(selector)!.getBoundingClientRect()
      return rect.left + rect.width / 2
    }
    return Math.abs(center('.sc-lever-handle') - center('[role=radio][aria-checked=true]'))
  })).toBeLessThan(1)
  await arm.click()
  await expect(sc).toHaveAttribute('data-step', 'review')
  await expect(sc.getByTestId('sc-commit-btn')).toHaveCount(0)
  await expect(draft).not.toBeEditable()
  await expect(sc.getByTestId('sc-tier-rail')).toHaveCount(0)
  await expect.poll(() => stored('review')).toBeTruthy()
  await answer(false)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('晚安\n明天见')
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveCount(0)
  expect(await stored('sent')).toBeNull()
  await arm.click()
  await expect.poll(() => stored('review')).toContain('2.2')
  const review = JSON.parse((await stored('review'))!)
  await page.locator('.sc-review-backdrop').click({ position: { x: 24, y: 24 } })
  await expect.poll(() => stored('cancelled')).toBe(review.clientRequestId)
  await answer(true)
  await expect(arm).toBeEnabled()
  expect(await stored('sent')).toBeNull()
  await expect(draft).toHaveValue('晚安\n明天见')
  await arm.click()
  await expect.poll(() => stored('review')).toContain('3.2')
  await sc.getByTestId('sc-confirm-bar').press('Escape')
  await expect(draft).toBeFocused()
  await answer(true)
  expect(await stored('sent')).toBeNull()
  await arm.click()
  await expect.poll(() => stored('review')).toContain('4.2')
  await answer(true)
  const receipt = sc.getByTestId('sc-lifecycle-box')
  await expect(receipt).toHaveAttribute('data-sc-status', 'submitting')
  await expect(receipt.getByTestId('sc-stage-charge')).toContainText('等待回执')
  await expect(receipt.locator('.is-error')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
  await expect(receipt).toHaveAttribute('data-sc-status', 'displaying')
  expect(JSON.parse((await stored('sent'))!)).toEqual({ ...JSON.parse((await stored('review'))!), quoteVersion: 'approved.2' })
  expect(await stored('count')).toBe('1')
  await expect(draft).toHaveCount(0)
  await expect(sc.getByTestId('sc-direct-card')).toHaveCount(0)
  await expect(sc.getByTestId('sc-preview-amount')).toHaveText('¥100')
  await expect(sc.getByTestId('sc-tier-rail')).toHaveCount(0)
  await expect(receipt.locator('.sc-stage-track')).toHaveCount(4)
  expect((await sc.boundingBox())!.height).toBeLessThan(145)
  await receipt.getByRole('button', { name: '平台单号 SC-TEST' }).click()
  await expect(receipt).toContainText('留言已展示。')
  await expect(receipt.locator('blockquote')).toHaveText('晚安\n明天见')
  await receipt.getByRole('button', { name: '平台单号 SC-TEST' }).click()
  await expect(receipt.locator('p')).toHaveCount(0)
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
  // Closed-loop auto-return: after flight + verification beat, receipt automatically closes back to fresh compose panel
  await expect(sc.getByTestId('sc-lifecycle-box')).toHaveCount(0, { timeout: 3500 })
  await expect(mark).toHaveCount(0)
  await expect(page.locator('.sc-flight-card')).toHaveCount(0)
  await expect(page.locator('[data-sc-id="sc:24101:921"]')).toBeVisible()
  await expect(sc.getByTestId('sc-sent-whisper')).toContainText('¥100 已通过并公开上屏')
  await expect(draft).toBeEditable()
  await expect(draft).toHaveValue('')
  await sc.getByTestId('sc-sent-whisper').click()
  await expect(receipt.locator('blockquote')).toHaveText('晚安\n明天见')
  await expect(receipt).toContainText('平台单号 SC-TEST')
  await expect(mark).toHaveCount(0)
  await expect(page.locator('.sc-flight-card')).toHaveCount(0)
  expect(await stored('count')).toBe('1')
  expect(errors).toEqual([])
})

for (const query of [false, true]) {
  test(`#167 reduced motion and a remounted public card ${query ? 'preserve a pending query' : 'complete once'}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await installScReviewBridge(page)
    const composer = await openComposerWithRooms(page)
    await composer.getByTestId('open-sc-composer').click()
    const sc = composer.getByTestId('sc-composer-popover')
    const receipt = sc.getByTestId('sc-lifecycle-box')
    await sc.getByTestId('sc-textarea').fill('只发一次')
    await sc.getByTestId('sc-arm-btn').click()
    await expect(sc.getByTestId('sc-confirm-bar')).toBeVisible()
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('answer', { detail: true })))
    await expect(receipt).toHaveAttribute('data-sc-status', 'submitting')
    await page.evaluate(() => window.dispatchEvent(new Event('receipt')))
    await expect(receipt).toHaveAttribute('data-sc-status', 'displaying')
    await publicSc(page, '921')
    const mark = page.locator('.sc-public-mark')
    await expect(mark).toBeVisible()
    await publicSc(page, '922')
    await expect(mark).toHaveCount(0)
    if (query) {
      await sc.getByTestId('sc-query-order-btn').click()
      await expect(receipt).toContainText('正在查询原单')
    }
    await page.getByTestId('superchat-stack').getByRole('button', { name: '展开 2' }).click()
    await expect(mark).toBeVisible()
    await expect(page.locator('.sc-flight-card')).toHaveCount(0)
    if (query) {
      // Outlast the reduced-motion notice while the original query is held open.
      await page.waitForTimeout(850)
      await expect(receipt).toContainText('正在查询原单')
      await page.evaluate(() => window.dispatchEvent(new Event('query-result')))
      await expect(receipt).toHaveAttribute('data-sc-status', 'recalled')
      await expect(sc.getByTestId('sc-sent-whisper')).toHaveCount(0)
    } else {
      await expect(sc.getByTestId('sc-sent-whisper')).toBeVisible()
      await expect(sc.getByTestId('sc-textarea')).toHaveValue('')
    }
    await expect(mark).toHaveCount(0)
    expect(await page.evaluate(() => sessionStorage.getItem('count'))).toBe('1')
  })
}
