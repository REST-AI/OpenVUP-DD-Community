import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'

// In SC the room number now has its own line. Use a name wider than that
// entire line so both the wide picker and its shorter trigger exercise ellipsis.
const host = '青禾的周末音乐会和朋友们一起弹琴唱歌直到天亮今晚再一起唱两首安可曲'
const rooms = [
  { id: '24101', name: '星野澪', title: '歌回', live: true },
  { id: '999999999991', name: host, title: '合唱 A', live: true },
  { id: '999999999992', name: host, title: '合唱 B', live: true },
  ...['南风', '海盐', '喵喵', '小柚', '阿晴'].map((name, i) => ({
    id: String(24110 + i), name, title: '合唱接力', live: true,
  })),
]
const recipient = rooms[2]

// CSS viewport equivalents only. Browser zoom and OS display scaling are not changed.
const scenes = [
  { label: 'desktop', width: 1440, height: 1000, theme: 'dark', frame: 'bright' },
  { label: 'narrow', width: 480, height: 880, theme: 'light', frame: 'dim' },
  { label: '1280x1600 at 200% equivalent', width: 640, height: 800, theme: 'light', frame: 'bright' },
  { label: '1280x1024 at 200% equivalent', width: 640, height: 512, theme: 'dark', frame: 'dim' },
] as const

async function openWall(page: Page, scene: typeof scenes[number]) {
  const { width, height, theme, frame } = scene
  await page.setViewportSize({ width, height })
  await page.addInitScript(({ theme, rooms }) => {
    localStorage.setItem('openvup-dd:theme', theme)
    window.openvupDDDesktopAccount = {
      async status() {
        return {
          phase: 'ready', authorized: true, sendAuthorized: false, account: { uid: '9001', name: '小林' },
          // updatedAt is part of the login session identity and must stay stable across polls.
          updatedAt: 1000, error: null, purgePending: false,
        }
      },
      async authorize() {}, async forget() {}, async refresh() {}, async playback() { return null },
      async followings() { return { status: 'ready', anchors: [] } },
      async emotes() { return { ok: false, code: 'permission', error: '不可用' } },
    }
    function quote(roomId: string, accountUid: string) {
      const index = rooms.findIndex(room => room.id === roomId)
      return {
        mode: 'bridge' as const, roomId, accountUid, anchorUid: String(8000 + index),
        anchorName: rooms[index].name, canonicalRoomId: roomId, fetchedAt: Date.now(),
      }
    }
    window.openvupDDDesktopCommerce = {
      async getGiftContext(roomId, accountUid) {
        return {
          ...quote(roomId, accountUid), balance: 1860, balanceUnit: '电池', balanceCnyRate: 0.1,
          items: [{
            id: '33988', platformGiftId: '33988', name: '人气票', category: 'catalog', glyph: 'spark',
            unitPrice: 1, unitLabel: '电池', cnyPerUnit: 0.1, priceGold: 100, quoteVersion: 'ticket',
            quickQuantities: [1, 10, 100, 520], maxQuantity: 5000,
          }],
        }
      },
      async getSuperChatConfig(roomId, accountUid) {
        return {
          ...quote(roomId, accountUid), enabled: true, balanceCny: 186,
          tiers: [30, 50, 100, 500, 1000, 2000].map((amount, i) => ({
            id: String(amount), amount, currencySymbol: '¥', unitLabel: '元',
            durationSec: [60, 120, 300, 1800, 3600, 7200][i],
            durationLabel: ['60s', '2m', '5m', '30m', '1h', '2h'][i], maxLength: 40,
            visualTier: i < 2 ? 'base' as const : i < 4 ? 'mid' as const : 'high' as const,
            quoteVersion: String(amount),
          })),
        }
      },
      async sendGift() { throw new Error('Display fixture cannot send gifts') },
      async sendSuperChat() { throw new Error('Display fixture cannot send Super Chats') },
    }
  }, { theme, rooms })

  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/**', route => route.abort())
  await page.route('**/api/dd/live/setup', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 204, body: '' })
    : route.fulfill({ json: { mode: 'local' } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: {
    rooms: rooms.map(room => ({ ...room, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' })),
  } }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))
  await page.route('**/api/dd/live/feed?*', route => {
    const now = Date.now()
    const batch = Array.from({ length: 42 }, (_, i) => ({
      id: 'chorus-' + i, roomId: rooms[i % rooms.length].id, occurredAt: now - 42 + i,
      sender: '观众' + i, text: ['一起唱副歌！', '大家晚上好', '好听，安可！'][i % 3] + ' ' + (i + 1),
    }))
    return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\nevent: danmaku-batch\ndata: ' + JSON.stringify(batch) + '\n\n' })
  })
  await page.goto('/?samples=3')
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
  const compact = width <= 960
  if (compact) await page.getByRole('navigation', { name: '快捷控制' }).getByRole('button', { name: '观看控制', exact: true }).click()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  if (compact) await page.getByRole('button', { name: '收起观看控制' }).click()

  // A synthetic frame with burned-in subtitles, independent of HLS and speech recognition.
  // Only the tile picture is simulated. The app draws its own danmaku and composer.
  const background = frame === 'bright' ? '#fff, #dbeafe' : '#182036, #020309'
  await page.addStyleTag({ content: `
    .tile-video::after {
      content: "今晚一起唱到天亮\\A 下一首歌送给大家"; white-space: pre-line;
      position: absolute; inset: 0; z-index: 1; pointer-events: none;
      display: grid; align-items: end; text-align: center; padding-bottom: 8%;
      background: linear-gradient(135deg, ${background}); color: white;
      font: 600 16px/1.4 sans-serif; text-shadow: 0 1px 3px black, 1px 0 3px black;
    }
  ` })
  await expect(page.locator('.tile-video')).toHaveCount(rooms.length)
  await expect(page.locator('.tile-video').first()).toBeInViewport()
  expect(await page.locator('.tile-video').first().evaluate(el => getComputedStyle(el, '::after').content)).toContain('一起唱到天亮')
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  return page.getByTestId('danmaku-composer')
}

async function capture(page: Page, info: TestInfo, label: string) {
  // Freeze several real flights mid-lane, avoiding screenshots taken before they enter.
  const flights = page.getByTestId('video-danmaku-layer').locator('.danmaku-flight[data-message-id^="chorus-"]')
  await expect.poll(() => flights.evaluateAll(nodes => {
    for (const [i, node] of nodes.entries()) {
      for (const animation of node.getAnimations()) {
        animation.pause()
        animation.currentTime = Number(animation.effect!.getTiming().duration) * (0.3 + i % 5 * 0.1)
      }
    }
    return nodes.filter(node => {
      const rect = node.getBoundingClientRect()
      return rect.right > 0 && rect.left < innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
    }).length
  })).toBeGreaterThanOrEqual(3)
  const path = info.outputPath(label + '.png')
  await page.screenshot({ path })
  await info.attach(label, { path, contentType: 'image/png' })
}

async function fits(element: Locator) {
  // Playwright visibility alone also accepts clipped descendants of overflow containers.
  await expect(element).toBeVisible()
  await expect(element).toBeInViewport({ ratio: 1 })
  expect(await element.evaluate(el => ({
    horizontal: Math.max(0, el.scrollWidth - el.clientWidth),
    vertical: Math.max(0, el.scrollHeight - el.clientHeight),
  })), element.toString()).toEqual({ horizontal: 0, vertical: 0 })
}

async function checkName(name: Locator) {
  await expect(name).toHaveText(host)
  await expect(name).toBeInViewport({ ratio: 1 })
  await expect(name).toHaveCSS('text-overflow', 'ellipsis')
  expect(await name.evaluate(node => node.clientWidth >= 24 && node.scrollWidth > node.clientWidth)).toBe(true)
  expect(await name.evaluate(node => node.closest('[title]')?.getAttribute('title'))).toContain(host)
}

async function checkWidth(panel: Locator) {
  await expect(panel).toBeInViewport({ ratio: 1 })
  expect(await panel.evaluate(node => {
    const composer = node.closest('.danmaku-composer')!
    return [document.documentElement, composer, node].map(el => Math.max(0, el.scrollWidth - el.clientWidth))
  }), 'document, composer and panel horizontal overflow').toEqual([0, 0, 0])
}

for (const scene of scenes) {
  for (const kind of ['gift', 'sc'] as const) {
    const { label, width, height, theme, frame } = scene
    test(`#110 ${kind} namesakes, ${label}, ${width}x${height} CSS, ${theme} on ${frame} video`, async ({ page }, info) => {
      const composer = await openWall(page, scene)
      const gift = kind === 'gift'
      const short = height === 512
      await composer.getByTestId(gift ? 'open-gift-dock' : 'open-sc-composer').click()
      const panel = composer.getByTestId(gift ? 'gift-dock-popover' : 'sc-composer-popover')
      const trigger = panel.getByTestId('commerce-target-trigger')
      await trigger.click()
      const menu = panel.getByTestId('commerce-target-menu')
      await expect(menu).toBeVisible()
      await capture(page, info, 'namesake-picker')
      await checkWidth(panel)
      // The complete list can scroll vertically. Both namesakes must fit without scrolling sideways.
      expect(await menu.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
      for (const room of rooms.slice(1, 3)) {
        const option = menu.getByTestId('commerce-target-option-' + room.id)
        await checkName(option.locator('.commerce-target-opt-name'))
        const id = option.locator('.commerce-target-opt-id')
        await expect(id).toHaveText(room.id)
        await fits(id)
      }
      await menu.getByTestId('commerce-target-option-' + recipient.id).click()
      await expect(menu).toBeHidden()
      const balance = panel.getByTestId('commerce-balance')
      if (gift) {
        const account = panel.getByTestId('commerce-account-name')
        const id = trigger.locator('.commerce-target-id')
        await expect(account).toHaveText('小林')
        await expect(balance).toContainText('1860 电池')
        await expect(id).toHaveText(recipient.id)
        await checkName(trigger.locator('.commerce-target-name'))
        for (const detail of [account, account.locator('span'), trigger, id, balance]) await fits(detail)
      } else {
        // SC editorial header displays calligraphic "to" + liver avatar & name only (no room ID clutter)
        await expect(trigger).not.toContainText(recipient.id)
        await expect(trigger).toHaveAttribute('title', new RegExp(recipient.id))
        await expect(balance).toContainText('1,860')
        await checkName(trigger.locator('.commerce-target-name'))
        for (const detail of [trigger, balance]) await fits(detail)
      }

      if (gift) {
        await panel.getByTestId('gift-qty-520').click()
        await expect(panel.getByTestId('gift-qty-value')).toHaveText('520')
        await fits(panel.getByTestId('gift-qty-value'))
      } else {
        await panel.getByTestId('sc-tier-100').click()
        const draft = panel.getByTestId('sc-textarea')
        await draft.fill('今天的歌好听！\n安可！')
        await fits(draft)
        const preview = panel.getByTestId('sc-preview-amount')
        await expect(preview).toHaveText('¥100')
        await fits(preview)
      }
      const price = gift ? '520 电池（¥52）' : '¥100'
      const arm = panel.getByTestId(kind + '-arm-btn')
      if (gift) await expect(arm).toContainText(price)
      else await expect(arm).toContainText('发送')
      await expect(arm).toBeEnabled()
      if (short) await arm.scrollIntoViewIfNeeded()
      await capture(page, info, 'price-and-action')
      await checkWidth(panel)
      if (!short) {
        await fits(panel)
        if (gift) {
          const account = panel.getByTestId('commerce-account-name')
          const id = trigger.locator('.commerce-target-id')
          for (const detail of [account, account.locator('span'), trigger, id, balance]) await fits(detail)
        } else {
          for (const detail of [trigger, balance]) await fits(detail)
        }
      }
      await fits(arm)
      await arm.click()

      const confirm = panel.getByTestId(kind + '-confirm-bar')
      const commit = panel.getByTestId(kind + '-commit-btn')
      const cancel = confirm.getByRole('button', { name: gift ? '取消' : '返回' })
      for (const text of ['小林', '9001', host, recipient.id, '8002', price]) await expect(confirm).toContainText(text)
      if (short) {
        const scrolls = await panel.evaluate(el => el.scrollHeight > el.clientHeight)
        if (scrolls) await expect(panel).toHaveCSS('overflow-y', /auto|scroll/)
        await confirm.scrollIntoViewIfNeeded()
      }
      await capture(page, info, 'review-before-submit')
      await checkWidth(panel)
      if (!short) await fits(panel)
      for (const detail of (gift ? [confirm, confirm.locator('.commerce-confirm-summary'), cancel, commit] : [confirm, cancel, commit])) {
        await fits(detail)
      }
      await expect(commit).toBeEnabled()
      await commit.click({ trial: true })
      await cancel.click()
      await expect(confirm).toBeHidden()
    })
  }
}
