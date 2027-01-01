import { choose, openChoice } from './choice.ts'
import type { SendDanmakuErrorCode } from '../src/live-danmaku.ts'
import { expect, test, type Locator, type Page } from '@playwright/test'

const rooms = [
  { id: '1001', name: '测试一台', title: '一号台', live: true },
  { id: '1002', name: '测试二台', title: '二号台', live: true },
]

type BridgeSendPayload = {
  roomId: string
  text: string
  dmType?: 0 | 1
  emoticonUnique?: string
}

type BridgeSendReply =
  | { ok: true; messageId?: string; cooldownMs?: number }
  | { ok: false; code?: SendDanmakuErrorCode | 'new-code'; delivery?: 'unknown'; error?: string; retryAfterMs?: number }
  | { queued: true }
  | null

async function installMockBridge(
  page: Page,
  handler: (payload: BridgeSendPayload) => BridgeSendReply | Promise<BridgeSendReply>,
) {
  await page.exposeFunction('__mockDanmakuBridgeSend', handler)
  await page.addInitScript(() => {
    window.addEventListener('message', event => {
      const data = event.data
      if (event.source !== window || event.origin !== location.origin || data?.channel !== 'openvup-dd:danmaku' || data.type !== 'send') return
      window.postMessage({ channel: data.channel, requestId: data.requestId, type: 'ready' }, location.origin)
      const dispatch = (window as unknown as {
        __mockDanmakuBridgeSend: (payload: unknown) => Promise<Record<string, unknown> | null>
      }).__mockDanmakuBridgeSend
      void dispatch(data.payload).then(reply => {
        if (!reply) return
        window.postMessage({ channel: data.channel, requestId: data.requestId, type: 'result', ...reply }, location.origin)
      })
    })
  })
}

async function trackServerDanmakuPosts(page: Page) {
  const posts: string[] = []
  await page.route('**/api/dd/live/danmaku', route => {
    posts.push(route.request().postData() ?? '')
    return route.fulfill({ status: 501, json: { ok: false, code: 'unavailable', error: 'DD 发送弹幕尚未启用独立写入授权' } })
  })
  return posts
}

async function openComposer(
  page: Page,
  feedBody = 'retry: 60000\n\n',
  channels: (typeof rooms[number] & { playback?: string })[] = rooms,
  packs: unknown[] = [],
) {
  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: channels } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: feedBody }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs } }))
  await page.goto('/?samples=3')
  const compact = (page.viewportSize()?.width ?? 1280) <= 960
  if (compact) await page.getByRole('navigation', { name: '快捷控制' }).getByRole('button', { name: '观看控制', exact: true }).click()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  if (compact) await page.getByRole('button', { name: '收起观看控制' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  return page.getByTestId('danmaku-composer')
}

async function restoreFollow(composer: Locator, target: Locator) {
  const menu = await openChoice(target)
  const sw = composer.getByTestId('composer-follow-switch')
  await expect(sw).toHaveAttribute('aria-checked', 'false')
  await sw.click()
  await expect(sw).toHaveAttribute('aria-checked', 'true')
  await target.click()
  await expect(menu).toBeHidden()
  await expect(target).toHaveAttribute('data-choice', 'follow')
}

async function fillWheelLines(wheel: Locator, lines: string, returnToRun = true) {
  await wheel.getByTestId('wheel-subtab-bank').click()
  await wheel.getByRole('textbox', { name: '独轮车弹幕词库' }).fill(lines)
  if (returnToRun) await wheel.getByTestId('wheel-subtab-run').click()
}

async function openWordbank(composer: Locator) {
  const wheel = composer.getByTestId('wheel-panel')
  if (!(await wheel.isVisible())) {
    await composer.getByRole('button', { name: '打开独轮车' }).click()
  }
  await wheel.getByTestId('wheel-subtab-bank').click()
  await wheel.getByTestId('open-wordbank-config-btn').click()
  return composer.getByTestId('wordbank-config-panel')
}

const pickerRooms = Array.from({ length: 16 }, (_, index) => ({
  id: index === 15 ? '999999999996' : String(24101 + index),
  name: index === 15 ? '海盐的周末音乐直播间与朋友一起弹琴合唱' : ['星野澪', '小柚', '青禾', '青禾'][index] ?? `主播${index}`,
  title: '测试', live: true,
}))

test('room picker distinguishes namesakes, stays pinned as focus catches up, supports rolling ID copy and restores follow without sending', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  const posts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: true, messageId: '9192' }
  })
  await page.addInitScript(() => {
    let copied = ''
    Object.defineProperty(window, '__copiedRoomId', { get: () => copied })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text } },
    })
  })
  const composer = await openComposer(page, undefined, pickerRooms.slice(0, 5))
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('晚上好')
  await expect(composer.locator('select')).toHaveCount(0)
  // Micro bar: only 2 pure icon triggers (emotes + wheel), no top-level library button, no roomId on unique trigger name.
  await expect(composer.getByRole('button', { name: '打开弹幕词库' })).toHaveCount(0)
  await expect(target).toHaveAttribute('data-follow', 'true')
  await expect(target).not.toContainText('24101')
  const menu = await openChoice(target)
  await expect(composer.getByTestId('composer-follow-switch')).toHaveAttribute('aria-checked', 'true')
  await expect(menu.locator('.floating-pill-thumb')).toBeVisible()
  await expect(menu.getByRole('option', { selected: true })).toHaveAttribute('data-value', '24101')
  await expect(menu.getByRole('option', { name: /青禾 24103/ })).toBeVisible()
  // Rolling ID hover & click copies ID without switching rooms or closing the menu.
  const copyBtn = menu.getByTestId('rolling-room-id-24102')
  await menu.getByRole('option', { name: /小柚 24102/ }).hover()
  await copyBtn.click()
  await expect(copyBtn).toHaveClass(/is-copied/)
  await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedRoomId: string }).__copiedRoomId)).toBe('24102')
  await expect(menu).toBeVisible()
  await expect(target).toHaveAttribute('data-value', '24101')

  await menu.getByRole('option', { name: /青禾 24104/ }).click()
  await expect(menu).toBeHidden()
  await expect(target).toHaveAttribute('data-value', '24104')
  await expect(target).toHaveAttribute('data-follow', 'false')
  // Duplicate room name disambiguates with room ID in trigger.
  await expect(target).toContainText('24104')
  await page.getByRole('article', { name: '青禾', exact: true }).last().getByRole('button', { name: '选择 青禾' }).click()
  const same = await openChoice(target)
  await expect(composer.getByTestId('composer-follow-switch')).toHaveAttribute('aria-checked', 'false')
  await expect(same.getByRole('option', { selected: true })).toHaveAttribute('data-value', '24104')
  await page.keyboard.press('Escape')
  await expect(target).toBeFocused()
  await page.getByRole('article', { name: '小柚', exact: true }).getByRole('button', { name: '选择 小柚' }).click()
  await expect(target).toHaveAttribute('data-value', '24104')
  await expect(draft).toHaveValue('晚上好')
  expect(sent).toHaveLength(0)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('青禾 24104')
  expect(sent.map(({ roomId, text }) => [roomId, text])).toEqual([['24104', '晚上好']])
  await restoreFollow(composer, target)
  await expect(target).toHaveAttribute('data-value', '24102')
  await expect(target).toHaveAttribute('data-follow', 'true')
  await page.getByRole('article', { name: '星野澪', exact: true }).getByRole('button', { name: '选择 星野澪' }).click()
  await expect(target).toHaveAttribute('data-value', '24101')
  expect(posts).toHaveLength(0)
})

test('a removed pin cannot redirect a pending draft until the viewer reselects a room', async ({ page }) => {
  const posts = await trackServerDanmakuPosts(page)
  const sent: BridgeSendPayload[] = []
  await installMockBridge(page, payload => { sent.push(payload); return { ok: true } })
  const composer = await openComposer(page, undefined, pickerRooms.slice(0, 3))
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await expect(target).toHaveAttribute('data-value', '24101')
  await choose(target, '24101')
  await expect(target).toHaveAttribute('data-follow', 'false')
  await page.getByRole('button', { name: '选择 小柚', exact: true }).click()
  await expect(target).toHaveAttribute('data-value', '24101')
  await draft.fill('留给原房间')
  const first = page.getByRole('article', { name: '星野澪', exact: true })
  await first.hover()
  await first.getByRole('button', { name: '移除 星野澪', exact: true }).click()
  await expect(target).toContainText('重新选房')
  await expect(composer.getByRole('status')).toContainText('草稿已保留')
  await expect(composer.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
  await draft.press('Enter')
  await expect(draft).toHaveValue('留给原房间')
  await restoreFollow(composer, target)
  await expect(target).toHaveAttribute('data-value', '24102')
  await expect(draft).toHaveValue('留给原房间')
  expect(sent).toHaveLength(0)
  await draft.press('Enter')
  await expect.poll(() => sent.map(({ roomId, text }) => [roomId, text])).toEqual([['24102', '留给原房间']])
  expect(posts).toHaveLength(0)
})

test('rejoining the only pinned room keeps the draft and still requires confirmation', async ({ page }) => {
  const posts = await trackServerDanmakuPosts(page)
  const sent: BridgeSendPayload[] = []
  await installMockBridge(page, payload => { sent.push(payload); return { ok: true } })
  const composer = await openComposer(page, undefined, rooms.slice(0, 1))
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await choose(target, '1001')
  await draft.fill('先确认一下')
  await page.getByRole('article', { name: '测试一台', exact: true }).hover()
  await page.getByRole('button', { name: '移除 测试一台', exact: true }).click()
  await expect(page.getByTestId('room')).toHaveCount(0)
  await expect(composer).toBeHidden()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(draft).toHaveValue('先确认一下')
  await expect(target).toContainText('重新选房')
  await draft.press('Enter')
  await expect(composer.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
  await choose(target, '1001')
  await expect(composer.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
  // The section was re-mounted while open. Its wrapped height must still reserve scroll space.
  await page.setViewportSize({ width: 390, height: 420 })
  await expect.poll(() => composer.evaluate(el =>
    el instanceof HTMLElement && el.offsetHeight === parseFloat(getComputedStyle(el).getPropertyValue('--composer-height')))).toBe(true)
  await page.mouse.move(30, 150)
  await page.mouse.wheel(0, 600)
  const remove = page.getByRole('button', { name: '移除 测试一台', exact: true })
  await remove.click()
  await expect(page.getByTestId('room')).toHaveCount(0)
  expect(sent).toEqual([])
  expect(posts).toEqual([])
})

for (const outcome of ['confirmed', 'unconfirmed'] as const) {
  test(`a late ${outcome} receipt remains visible after removing the pinned destination`, async ({ page }) => {
    const sent: BridgeSendPayload[] = []
    const posts = await trackServerDanmakuPosts(page)
    let finish!: () => void
    await page.clock.install()
    const receipt = new Promise<void>(resolve => { finish = resolve })
    await installMockBridge(page, async payload => {
      sent.push(payload)
      await receipt
      return outcome === 'confirmed'
        ? { ok: true, messageId: '903' }
        : { ok: false, code: 'unavailable', error: '发送结果未知' }
    })
    const composer = await openComposer(page)
    const target = composer.getByRole('combobox', { name: '目标直播间' })
    const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
    const status = composer.getByTestId('composer-status')
    await choose(target, '1002')
    await draft.fill('晚些回复')
    await draft.press('Enter')
    await expect.poll(() => sent.length).toBe(1)
    await page.getByRole('article', { name: '测试二台', exact: true }).hover()
    await page.getByRole('button', { name: '移除 测试二台', exact: true }).click()
    await expect(status).toContainText('等待回执')
    await expect(page.getByTestId('composer-flight')).toHaveCount(0)
    finish()
    if (outcome === 'confirmed') {
      await expect(status).toContainText('已发往「测试二台」')
      await expect(draft).toBeEmpty()
      await expect(target).toHaveAttribute('data-choice', 'follow')
    } else {
      await expect(status).toContainText('测试二台')
      await expect(status).toContainText('直播间核对')
      await expect(draft).toHaveValue('晚些回复')
      await expect(target).toContainText('重新选房')
      await restoreFollow(composer, target)
      await page.clock.fastForward(3_100)
      await expect(status).toContainText('直播间核对')
      await draft.fill('新草稿')
      await expect(status).toHaveCount(0)
    }
    expect(sent.map(item => [item.roomId, item.text])).toEqual([['1002', '晚些回复']])
    expect(posts).toEqual([])
  })
}

test('room picker keeps the pinned action and full room ID within a short viewport, Enter confirms and Escape cancels', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 540 })
  await page.addInitScript(() => localStorage.setItem('openvup-dd:theme', 'light'))
  const posts = await trackServerDanmakuPosts(page)
  const sent: BridgeSendPayload[] = []
  await installMockBridge(page, payload => { sent.push(payload); return { ok: true } })
  const composer = await openComposer(page, undefined, pickerRooms)
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('不应发送')
  await target.press('Enter')
  const menu = page.getByRole('listbox', { name: '目标直播间' })
  await expect(menu.getByRole('option')).toHaveCount(16) // full room list; follow switch lives independently above
  await expect(composer.getByTestId('composer-follow-switch')).toBeInViewport()
  await expect(menu).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('End')
  const last = menu.getByRole('option').last()
  await expect(last).toHaveAttribute('data-highlighted', '')
  await expect(last).toHaveAttribute('aria-selected', 'false')
  await expect(target).toHaveAttribute('data-value', '24101')
  await expect(composer.getByTestId('composer-follow-switch')).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(target).toBeFocused()
  await expect(target).toHaveAttribute('data-value', '24101')
  // Navigate before the first paint. Deferred opening must not reset the highlight.
  await target.click()
  await page.keyboard.press('End')
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await expect(last).toHaveAttribute('data-highlighted', '')
  await page.keyboard.press('Enter')
  await expect(menu).toBeHidden()
  await expect(target).toHaveAttribute('data-value', '999999999996')
  await expect(target).toHaveAttribute('data-follow', 'false')
  await target.click()
  const send = composer.getByRole('button', { name: '发送', exact: true })
  const box = await send.boundingBox()
  await page.mouse.click(box!.x + 5, box!.y + 5)
  await expect(menu).toBeHidden()
  await expect(target).toHaveAttribute('data-value', '999999999996')
  await expect(draft).toHaveValue('不应发送')
  expect(sent).toHaveLength(0)
  expect(posts).toHaveLength(0)
})

// Release real-time events only after the test has observed the bridge receipt.
// The local event ID deliberately differs from the platform's messageId.
async function controlCommentFeed(page: Page, crossPane: boolean) {
  await page.addInitScript(shared => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ crossPane: shared }))
    class Feed extends EventTarget {
      onopen?: (event: Event) => void
      constructor(url: string) {
        super()
        if (url.includes('/live/feed')) {
          const stream = window as Window & { comments?: EventTarget }
          stream.comments = this
        }
        queueMicrotask(() => this.onopen?.(new Event('open')))
      }
      close() {}
    }
    Object.defineProperty(window, 'EventSource', { value: Feed })
  }, crossPane)
  return (messages: { roomId: string; messageId: string; text: string }[]) => page.evaluate(batch => {
    const feed = (window as Window & { comments?: EventTarget }).comments
    if (!feed) throw new Error('Missing comment feed')
    const data = batch.map(m => ({ ...m, id: 'local-' + m.roomId + '-' + m.messageId, occurredAt: Date.now() }))
    feed.dispatchEvent(new MessageEvent('danmaku-batch', { data: JSON.stringify(data) }))
  }, messages)
}

for (const mode of ['pair', 'shared', 'grid'] as const) {
  test(`send flight meets the live lane once in a ${mode} layout`, async ({ page }) => {
    const channels = mode === 'grid' ? pickerRooms : rooms
    const emit = await controlCommentFeed(page, mode !== 'grid')
    const sent: BridgeSendPayload[] = []
    const posts = await trackServerDanmakuPosts(page)
    await installMockBridge(page, payload => {
      sent.push(payload)
      return { ok: true, messageId: String(8000 + sent.length) }
    })
    const composer = await openComposer(page, undefined, channels)
    const layers = page.getByTestId('video-danmaku-layer')
    if (mode === 'pair') {
      for (const room of rooms) {
        await page.getByTestId('sidebar-sources-section').getByRole('button', { name: '加入主焦点 ' + room.name, exact: true }).click()
      }
    }
    await expect(layers).toHaveCount(mode === 'shared' ? 1 : channels.length)
    const target = composer.getByRole('combobox', { name: '目标直播间' })
    const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
    const send = composer.getByRole('button', { name: '发送', exact: true })
    const paths = await page.evaluateHandle(() => {
      const samples: { room: string; start: number[]; end: number[] }[] = []
      document.addEventListener('animationstart', event => {
        if (event.animationName !== 'composer-fly') return
        const plane = event.target as SVGElement
        const motion = plane.getAnimations()[0]
        const time = motion.currentTime
        const [start, end] = [0, 200].map(ms => {
          motion.currentTime = ms
          const r = plane.getBoundingClientRect()
          return [r.left + r.width / 2, r.top + r.height / 2]
        })
        motion.currentTime = time
        samples.push({ room: plane.dataset.roomId!, start, end })
      })
      return samples
    })
    const selected = mode === 'grid' ? [channels[10]] : mode === 'pair' ? rooms : [rooms[0]]
    for (const room of selected) {
      await choose(target, room.id)
      await draft.fill(room.title)
      if (sent.length) await draft.press('Enter')
      else await send.click()
      await expect(composer.getByTestId('composer-status')).toHaveAttribute('data-result', 'sent')
      await expect(draft).toBeEmpty()
      const icon = (await send.locator('svg').boundingBox())!
      expect(await paths.evaluate(list => list.length)).toBe(sent.length - 1)
      const messageId = String(8000 + sent.length)
      const echo = { roomId: room.id, messageId, text: room.title }
      const others = mode === 'grid'
        ? channels.filter(r => r !== room).map(r => ({ ...echo, roomId: r.id }))
        : [{ ...echo, messageId: '7' + messageId, text: '本房先到' }]
      if (mode === 'shared') {
        others.push({ ...echo, roomId: rooms[1].id }, { ...echo, messageId: '9' + messageId, text: '另一条' })
      }
      await emit([...others, echo])
      const own = layers.locator('[data-entry="manual"][data-room="' + room.id + '"]')
      await expect(own).toHaveCount(1)
      await expect.poll(() => paths.evaluate(list => list.length)).toBe(sent.length)
      const sample = (await paths.evaluate(list => list.at(-1)))!
      expect(sample.room).toBe(room.id)
      expect(Math.abs(sample.start[0] - icon.x - icon.width / 2)).toBeLessThan(2)
      expect(Math.abs(sample.start[1] - icon.y - icon.height / 2)).toBeLessThan(2)
      const entry = await own.evaluate(node => {
        const bounds = node.parentElement!.getBoundingClientRect()
        const row = node.getBoundingClientRect()
        return {
          x: bounds.right, y: row.top + row.height / 2, lane: Number(node.getAttribute('data-lane')),
          delay: node.getAnimations()[0].effect!.getTiming().delay,
          layer: node.closest('[data-focused-room]')?.getAttribute('data-focused-room'),
        }
      })
      expect(entry.layer).toBe(mode === 'shared' ? undefined : room.id)
      if (mode !== 'grid') expect(entry.lane).toBeGreaterThan(0)
      expect(entry.delay).toBe(200)
      expect(Math.abs(sample.end[0] - entry.x)).toBeLessThan(2)
      expect(Math.abs(sample.end[1] - entry.y)).toBeLessThan(2)
      await expect(page.getByTestId('composer-flight')).toHaveCount(0)
    }
    await expect(layers.locator('[data-own="true"]')).toHaveCount(selected.length)
    expect(sent.map(item => [item.roomId, item.text])).toEqual(selected.map(room => [room.id, room.title]))
    expect(posts).toEqual([])
  })
}

test('send flight respects the mirrored primary surface and does not borrow it for a small rail', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:theme', 'light')
    localStorage.setItem('openvup-dd:mirror-layout', '1')
  })
  const emit = await controlCommentFeed(page, true)
  const sent: string[] = []
  await installMockBridge(page, payload => {
    sent.push(payload.roomId)
    return { ok: true, messageId: String(420 + sent.length) }
  })
  const composer = await openComposer(page, undefined, pickerRooms.slice(0, 4))
  const [main, side] = pickerRooms
  await page.getByTestId('sidebar-sources-section').getByRole('button', { name: '加入主焦点 ' + main.name, exact: true }).click()
  const layer = page.getByTestId('video-danmaku-layer')
  await expect(layer).toHaveCount(1)
  await expect(layer).toHaveAttribute('data-focused-room', main.id)
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  for (const room of [side, main]) {
    await choose(target, room.id)
    await input.fill(room.name)
    await input.press('Enter')
    await expect(input).toBeEmpty()
    await expect(composer.getByTestId('composer-status')).toContainText(room.name)
    await emit([{ roomId: room.id, text: room.name, messageId: String(420 + sent.length) }])
  }
  const own = layer.locator('[data-own="true"]')
  await expect(own).toHaveCount(1)
  await expect(own).toHaveAttribute('data-room', main.id)
  await expect(own).toHaveAttribute('data-entry', 'manual')
  const left = (await page.getByRole('article', { name: side.name, exact: true }).boundingBox())!
  const right = (await layer.boundingBox())!
  expect(right.x).toBeGreaterThan(left.x)
  expect(sent).toEqual([side.id, main.id])
})

test('send flight keeps a collapsed wheel local to its own echo and preserves a stopped warning', async ({ page }) => {
  const emit = await controlCommentFeed(page, false)
  const sent: BridgeSendPayload[] = []
  const posts = await trackServerDanmakuPosts(page)
  let finish!: () => void
  await installMockBridge(page, async payload => {
    sent.push(payload)
    await new Promise<void>(resolve => { finish = resolve })
    return sent.length === 1 ? { ok: true, messageId: '3008' } : { ok: false, delivery: 'unknown', code: 'unavailable' }
  })
  const composer = await openComposer(page, undefined, rooms.slice(0, 1))
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  await fillWheelLines(wheel, '再来一首')
  const run = async (n: number) => {
    await wheel.getByRole('button', { name: '启动独轮车' }).click()
    await expect.poll(() => sent.length).toBe(n)
    await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
    await expect(page.getByTestId('wheel-running-pill')).toBeVisible()
    finish()
  }
  await run(1)
  await expect(page.getByTestId('wheel-running-pill')).toContainText('已发 1 条')
  await emit([{ roomId: '1001', messageId: '3008', text: '再来一首' }])
  const line = page.getByTestId('video-danmaku-layer').locator('[data-own="true"]')
  await expect(line).toHaveAttribute('data-entry', 'wheel')
  await expect(line).toHaveCSS('animation-name', 'wheel-entry')
  await expect(page.getByTestId('composer-flight')).toHaveCount(0)
  await page.getByRole('button', { name: '停止独轮车', exact: true }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await run(2)
  const alert = page.getByTestId('wheel-alert')
  await expect(alert).toContainText('测试一台 1001')
  await expect(alert).toContainText('直播间核对')
  await alert.getByRole('button', { name: '关闭独轮车提示' }).click()
  await expect(alert).toHaveCount(0)
  expect(sent.map(payload => payload.roomId)).toEqual(['1001', '1001'])
  expect(posts).toEqual([])
})

test('send flight animates each bridge result without losing rejected drafts or retrying', async ({ page }) => {
  const posts = await trackServerDanmakuPosts(page)
  const sent: BridgeSendPayload[] = []
  const cases = [
    ['unauthorized', 'rejected'], ['bili-signed-out', 'rejected'], ['permission', 'rejected'],
    ['muted', 'rejected'], ['too-long', 'rejected'], ['invalid', 'rejected'],
    ['rate-limited', 'limited'], ['unavailable', 'unknown'], ['new-code', 'unknown'],
    ['queued', 'unknown'], ['conflict', 'unknown'], ['ok', 'sent'],
  ] as const
  await installMockBridge(page, payload => {
    sent.push(payload)
    const code = cases[sent.length - 1][0]
    if (code === 'ok') return { ok: true }
    if (code === 'queued') return { queued: true }
    if (code === 'conflict') return { ok: false, code: 'rate-limited', delivery: 'unknown' }
    return { ok: false, code }
  })
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const status = composer.getByTestId('composer-status')
  await choose(composer.getByRole('combobox', { name: '目标直播间' }), '1002')
  for (const [code, kind] of cases) {
    await draft.fill(code)
    await draft.press('Enter')
    await expect(status).toHaveAttribute('data-result', kind)
    await expect(status).toContainText('测试二台')
    if (kind === 'unknown') await expect(status).toContainText('直播间核对')
    await expect(status.locator('svg')).toBeVisible()
    await expect(status.locator('span')).toHaveCSS('animation-name', 'composer-stamp')
    await expect(page.getByTestId('composer-flight')).toHaveCount(0)
    await expect(draft).toHaveValue(kind === 'sent' ? '' : code)
  }
  await expect(page.getByTestId('composer-flight')).toHaveCount(0)
  expect(sent.map(item => [item.roomId, item.text])).toEqual(cases.map(([code]) => ['1002', code]))
  expect(posts).toEqual([])
})

for (const width of [390, 1440]) {
  test(`send flight keeps the direct sticker and its receipt visible with the picker open at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
    await page.addInitScript(() => {
      localStorage.setItem('openvup-dd:theme', 'light')
      localStorage.setItem('openvup-dd:mirror-layout', '1')
    })
    const sent: BridgeSendPayload[] = []
    const posts = await trackServerDanmakuPosts(page)
    await installMockBridge(page, payload => {
      sent.push(payload)
      return { ok: false, code: 'rate-limited' }
    })
    const composer = await openComposer(page, undefined, rooms, [{
      scope: 'room', emotes: [{ token: '[鼓掌]', unique: 'room_1001_clap', dmType: 1, unlocked: true }],
    }])
    await composer.getByRole('button', { name: '打开房间表情包' }).click()
    const picker = composer.getByTestId('emote-picker')
    await picker.getByRole('button', { name: '发送房间表情 [鼓掌]' }).click()
    const status = composer.getByTestId('composer-status')
    await expect(status).toHaveAttribute('data-result', 'limited')
    await expect(picker).toBeVisible()
    expect(await status.evaluate(el => {
      const r = el.getBoundingClientRect()
      return [.1, .5, .9].every(t => el.contains(document.elementFromPoint(r.left + r.width * t, r.top + r.height / 2)))
    })).toBe(true)
    expect(sent).toEqual([{ roomId: '1001', text: '[鼓掌]', dmType: 1, emoticonUnique: 'room_1001_clap' }])
    expect(posts).toEqual([])
  })
}

test('send flight uses the composer receipt when the selected room is hidden in Studio', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  const posts = await trackServerDanmakuPosts(page)
  await page.addInitScript(() => localStorage.setItem('openvup-dd:theme', 'light'))
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: false, code: 'rate-limited', retryAfterMs: 3000 }
  })
  const composer = await openComposer(page)
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  await choose(target, '1001')
  await page.getByRole('button', { name: '工坊检视 测试二台' }).click()
  await expect(page.getByTestId('studio-topbar')).toBeVisible()
  await expect(target).toHaveAttribute('data-value', '1001')
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('只给一台')
  await draft.press('Enter')
  const status = composer.getByTestId('composer-status')
  await expect(status).toHaveAttribute('data-result', 'limited')
  await expect(status).toContainText('测试一台')
  await expect(status).toHaveCSS('color', 'rgb(140, 74, 7)')
  await expect(status.locator('svg')).toBeVisible()
  await expect(page.getByTestId('composer-flight')).toHaveCount(0)
  await expect(draft).toHaveValue('只给一台')
  expect(sent.map(item => item.roomId)).toEqual(['1001'])
  expect(posts).toEqual([])
})

test('send flight skips movement under reduced motion and never retries a timed-out manual request', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.clock.install()
  const sent: BridgeSendPayload[] = []
  const posts = await trackServerDanmakuPosts(page)
  let finish!: () => void
  const delayed = new Promise<void>(resolve => { finish = resolve })
  await installMockBridge(page, async payload => {
    sent.push(payload)
    await delayed
    return { ok: true }
  })
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const status = composer.getByTestId('composer-status')
  // A duplicate handshake cannot extend the deadline or resurrect a late result.
  const replies = await page.evaluateHandle(() => {
    const received: string[] = []
    let id: string
    window.addEventListener('message', event => {
      const data = event.data
      if (data?.channel !== 'openvup-dd:danmaku') return
      if (data.type === 'send') {
        id = data.requestId
        setTimeout(() => window.postMessage({ channel: data.channel, requestId: id, type: 'ready' }, location.origin), 6000)
      } else if (data.requestId === id) received.push(data.type)
    })
    return received
  })
  await draft.fill('慢回执')
  await draft.press('Enter')
  await expect(composer.getByRole('button', { name: '发送中' })).toBeDisabled()
  await expect(page.getByTestId('composer-flight')).toHaveCount(0)
  await expect.poll(() => sent.length).toBe(1)
  await expect.poll(() => replies.jsonValue()).toEqual(['ready'])
  await page.clock.fastForward(6_100)
  await expect.poll(() => replies.jsonValue()).toEqual(['ready', 'ready'])
  await page.clock.fastForward(6_000)
  await expect(status).toHaveAttribute('data-result', 'unknown')
  await expect(status.locator('span')).toHaveCSS('animation-name', 'none')
  finish()
  await expect.poll(() => replies.jsonValue()).toEqual(['ready', 'ready', 'result'])
  await page.clock.fastForward(4_000)
  await expect(draft).toHaveValue('慢回执')
  await expect(composer.getByTestId('composer-status')).toContainText('直播间核对')
  expect(sent).toHaveLength(1)
  expect(posts).toEqual([])
})

test('without the extension, a manual draft stays in DD and no server POST is made', async ({ page }) => {
  const serverPosts = await trackServerDanmakuPosts(page)
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('留在本页的弹幕')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('浏览器扩展')
  await expect(composer.getByTestId('composer-status')).toHaveAttribute('data-result', 'rejected')
  await expect(draft).toHaveValue('留在本页的弹幕')
  expect(serverPosts).toHaveLength(0)
})

test('own danmaku uses the medal and role from its room echo even if the send receipt arrives later', async ({ page }) => {
  const posts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, () => ({ ok: true, messageId: '1730' }))
  await page.addInitScript(() => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ guardColors: true, showMedal: true }))
  })
  const echo = {
    roomId: '1001', id: 'echo-1', messageId: '1730', text: '一起听歌', sender: '我',
    medal: { name: '听众', level: 26 }, guardLevel: 2, occurredAt: Date.now(),
  }
  const composer = await openComposer(page, `retry: 60000\n\nevent: danmaku\ndata: ${JSON.stringify(echo)}\n\n`)
  const flight = page.getByTestId('video-danmaku-layer').locator('.danmaku-flight').filter({ hasText: echo.text })
  await expect(flight).toBeAttached()
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill(echo.text)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(flight).toHaveAttribute('data-own', 'true')
  await expect(flight).not.toHaveAttribute('data-entry', /.+/)
  await expect(page.getByTestId('composer-flight')).toHaveCount(0)
  await expect(flight.locator('.danmaku-flight-medal')).toHaveText('听众 26')
  await expect(flight.locator('.danmaku-flight-text')).toHaveCSS('color', 'rgb(232, 146, 255)')
  expect(posts).toHaveLength(0)
})

test('own danmaku split from a merged row leaves the other medal and color intact', async ({ page }) => {
  await installMockBridge(page, () => ({ ok: true, messageId: '1730' }))
  const base = { roomId: '1001', text: '安可', occurredAt: Date.now() }
  const echoes = [
    { ...base, id: 'a', messageId: '1730', senderUid: '101', medal: { name: '甲团', level: 2 }, guardLevel: 2 },
    { ...base, id: 'b', messageId: '1731', senderUid: '102', medal: { name: '乙团', level: 3 }, guardLevel: 3 },
  ]
  const composer = await openComposer(page, `retry: 60000\n\nevent: danmaku-batch\ndata: ${JSON.stringify(echoes)}\n\n`)
  const layer = page.getByTestId('video-danmaku-layer')
  await expect(layer.locator('.danmaku-flight-count')).toHaveText('×2')
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill(base.text)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(layer.locator('.danmaku-flight')).toHaveCount(2)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('checkbox', { name: '显示粉丝牌' }).check()
  await page.getByRole('checkbox', { name: '弹幕字体颜色' }).check()
  const mine = layer.locator('.danmaku-flight[data-own="true"]')
  const other = layer.locator('.danmaku-flight:not([data-own="true"])')
  await expect(mine.locator('.danmaku-flight-medal')).toHaveText('甲团 2')
  await expect(other.locator('.danmaku-flight-medal')).toHaveText('乙团 3')
  await expect(other.locator('.danmaku-flight-text')).toHaveCSS('color', 'rgb(105, 173, 255)')
})

test('a slow manual receipt names the original room and a rejected draft remains editable in the new room', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  let finishFirst!: () => void
  const first = new Promise<void>(resolve => { finishFirst = resolve })
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, async payload => {
    sent.push(payload)
    if (sent.length === 1) {
      await first
      return { ok: true, messageId: '1730' }
    }
    return { ok: false, code: 'permission', error: '发送授权已关闭' }
  })
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('第一条')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => sent.length).toBe(1)
  await expect(composer.getByRole('button', { name: '发送中' })).toBeDisabled()
  await choose(composer.getByRole('combobox', { name: '目标直播间' }), '1002')
  finishFirst()
  await expect(composer.getByTestId('composer-status')).toContainText('已发往「测试一台」')
  await draft.fill('保留这条')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('发送授权已关闭')
  await expect(draft).toHaveValue('保留这条')
  expect(sent.map(({ roomId, text }) => [roomId, text])).toEqual([['1001', '第一条'], ['1002', '保留这条']])
  expect(serverPosts).toHaveLength(0)
})

test('a removed room cancels a queued draft before another room releases the send queue', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  const posts = await trackServerDanmakuPosts(page)
  let release!: () => void
  const wheelReceipt = new Promise<void>(resolve => { release = resolve })
  await installMockBridge(page, async payload => {
    sent.push(payload)
    if (sent.length === 1) await wheelReceipt
    return { ok: true, messageId: String(9200 + sent.length) }
  })
  const composer = await openComposer(page)
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  await fillWheelLines(wheel, '占用队列')
  await wheel.getByRole('spinbutton', { name: '独轮车发送上限' }).fill('1')
  await wheel.getByRole('checkbox', { name: '防重复微调' }).uncheck()
  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect.poll(() => sent.length).toBe(1)
  await wheel.getByRole('button', { name: '关闭独轮车面板' }).click()
  await choose(target, '1002')
  await input.fill('移除后取消')
  await input.press('Enter')
  await expect(composer.getByRole('button', { name: '发送中' })).toBeDisabled()
  await page.getByRole('article', { name: '测试二台', exact: true }).hover()
  await page.getByRole('button', { name: '移除 测试二台', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('发送已取消')
  await expect(page.getByTestId('composer-flight')).toHaveCount(0)
  await expect(input).toBeEnabled()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(page.getByTestId('room')).toHaveCount(2)
  release()
  await expect(input).toHaveValue('移除后取消')
  await expect(target).toContainText('重新选房')
  await choose(target, '1001')
  await input.fill('重新发送')
  await input.press('Enter')
  await expect(input).toBeEmpty()
  expect(sent.map(item => [item.roomId, item.text])).toEqual([['1001', '占用队列'], ['1001', '重新发送']])
  expect(posts).toEqual([])
})

const longWheelRooms = [
  { ...rooms[0], id: '999999999991', name: '海盐的周末音乐直播间和小伙伴们一起弹琴合唱听风看海的音乐剧场特别联动频道' },
  { ...rooms[1], id: '999999999992', name: '远山与星空超长中文昵称的第二间弹幕实验放映厅特别联动频道' },
]

// Locator.click() can scroll a clipped button into view and hide the bug.
async function expectWheelAction(button: Locator) {
  await expect(button).toBeEnabled()
  await expect.poll(() => button.evaluate(el => {
    const { left, right, top, height } = el.getBoundingClientRect()
    return [left + 6, (left + right) / 2, right - 6].every(x =>
      el.contains(document.elementFromPoint(x, top + height / 2)),
    )
  })).toBe(true)
}

// Sample through the pending and receipt frames. Ignore only a tool's own
// entrance animation, never the dock, focus controls or page scroll.
async function watchComposer(page: Page) {
  await expect(page.locator('.wall[data-controls-animating="true"]')).toHaveCount(0)
  await expect(page.locator('.danmaku-composer:not(.composer-surface-exit)')).toBeVisible()
  const monitor = await page.evaluateHandle(async () => {
    const dock = document.querySelector('.danmaku-composer:not(.composer-surface-exit)')!
    const island = document.querySelector('.focus-stage-bar, .dual-focus')
    await Promise.all([dock, island].flatMap(el => el?.getAnimations().map(a => a.finished) ?? []))
    const input = dock.querySelector('.composer-input-wrap')!
    const send = dock.querySelector('.composer-send-btn') as HTMLElement
    const buttonLeft = send.offsetLeft
    const initial = new Map<Element, number[]>()
    const failures = new Set<string>()
    const scroll = window.scrollY
    let frame = 0
    function sample() {
      if (window.scrollY !== scroll) failures.add('page scrolled')
      const tool = dock.querySelector('.composer-popover')
      const receipt = dock.querySelector('.composer-status')
      for (const el of [dock, input, island, tool]) {
        if (!el || (el === tool && el.getAnimations().some(a => a.playState === 'running'))) continue
        const { left, top, width, height } = el.getBoundingClientRect()
        // Switching wheel subtabs intentionally changes the content height.
        const box = el.matches('.wheel-popover') ? [left, top + height, width] : [left, top, width, height]
        const start = initial.get(el)
        if (!start) initial.set(el, box)
        else if (box.some((v, i) => Math.abs(v - start[i]) > 0.5)) {
          failures.add(el.className + ': ' + start + ' -> ' + box)
        }
      }
      if (receipt) {
        const r = receipt.getBoundingClientRect()
        if (r.top < 0 || !receipt.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) {
          failures.add('receipt obscured')
        }
        if (tool && r.bottom > tool.getBoundingClientRect().top) failures.add('receipt overlaps tool')
      }
      if (island) {
        const bar = island.getBoundingClientRect()
        const lower = dock.getBoundingClientRect()
        if (bar.bottom > lower.top) failures.add('island overlaps dock')
        const overlay = tool ?? receipt
        if (island.matches('.focus-stage-bar') && getComputedStyle(island).position !== 'sticky') {
          if (Math.abs(lower.top - bar.bottom - 8) > 0.5) failures.add('unexpected gap below island')
          if (overlay && overlay.getBoundingClientRect().bottom > bar.top) failures.add('island covered')
          if (tool && !tool.getAnimations().some(a => a.playState === 'running')
            && Math.abs(bar.top - tool.getBoundingClientRect().bottom - 8) > 0.5) failures.add('unexpected gap above island')
        } else if (overlay && overlay.getBoundingClientRect().top < bar.bottom) {
          failures.add('header controls covered')
        }
      }
      if (send.offsetLeft !== buttonLeft) failures.add('send moved')
    }
    function tick() {
      sample()
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => {
      cancelAnimationFrame(frame)
      sample()
      return [...failures]
    }
  })
  return async () => {
    expect(await monitor.evaluate(stop => stop())).toEqual([])
    await monitor.dispose()
  }
}

const teaPack = { scope: 'general', emotes: [{ token: '[喝茶]', unique: 'tea', dmType: 0 }] }

for (const keepOpen of [false, true]) {
  test.describe(keepOpen ? 'open picker' : 'closed picker', () => {
    test.use({ deviceScaleFactor: keepOpen ? 1 : 1.5 })
    test('stable composer with three pins, a text emote and consecutive mouse sends', async ({ page }) => {
      await page.setViewportSize(keepOpen ? { width: 1536, height: 864 } : { width: 2560, height: 1439 })
      const channels = [...rooms, ...pickerRooms.slice(0, 7)]
      const sent: BridgeSendPayload[] = []
      let reply!: (result: BridgeSendReply) => void
      await installMockBridge(page, payload => {
        sent.push(payload)
        return new Promise(resolve => { reply = resolve })
      })
      const composer = await openComposer(page, undefined, channels, [teaPack])
      for (const room of channels.slice(0, 3)) {
        await page.getByTestId('sidebar-sources-section').getByRole('button', { name: '加入主焦点 ' + room.name, exact: true }).click()
      }
      if (!keepOpen) await page.getByRole('button', { name: '隐藏观看控制' }).click()
      const bar = page.getByTestId('topbar-multi-focus')
      const more = bar.getByRole('button', { name: '多焦点更多操作' })
      await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)
      await expect(page.getByTestId('pane-board').locator('[data-pinned="true"]')).toHaveCount(3)
      await expectWheelAction(more)
      const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
      const status = composer.getByTestId('composer-status')
      const check = await watchComposer(page)
      await composer.getByRole('button', { name: '打开房间表情包' }).click()
      const picker = composer.getByTestId('emote-picker')
      await picker.getByRole('button', { name: '插入表情 [喝茶]' }).click()
      await expect(input).toHaveValue('[喝茶]')
      expect(sent).toHaveLength(0)
      const close = picker.getByRole('button', { name: '关闭表情包' })
      if (!keepOpen) await close.click()
      for (const n of [1, 2]) {
        if (n === 2) {
          await input.fill('第二条')
          await expect(status).toBeVisible()
        }
        await composer.getByRole('button', { name: '发送', exact: true }).click()
        await expect.poll(() => sent.length).toBe(n)
        await expect(status).toHaveCount(0)
        await expect(input).toBeFocused()
        await expectWheelAction(more)
        reply({ ok: true })
        await expect(status).toContainText('已发往「测试一台」')
        await expect(input).toBeEmpty()
        await expectWheelAction(more)
        if (n === 1 && keepOpen) await close.click()
      }
      await expect(status).toHaveCount(0)
      await check()
      await more.click()
      await bar.getByRole('menuitem', { name: '重置比例' }).click()
      await expect(more).toBeFocused()
      expect(sent.map(p => [p.text, p.dmType ?? 0])).toEqual([['[喝茶]', 0], ['第二条', 0]])
    })
  })
}

for (const count of [1, 2]) {
  test(`stable composer on Enter with a rejected draft and ${count} room(s)`, async ({ page }) => {
    await installMockBridge(page, () => ({ ok: false, code: 'muted', error: '本房间已禁言。'.repeat(16) }))
    const channels = rooms.slice(0, count)
    const composer = await openComposer(page, undefined, channels, [teaPack])
    if (count === 2) {
      for (const room of channels) {
        await page.getByTestId('sidebar-sources-section').getByRole('button', { name: '加入主焦点 ' + room.name, exact: true }).click()
      }
      await expect(page.getByTestId('topbar-dual-focus')).toBeVisible()
    }
    const check = await watchComposer(page)
    await composer.getByRole('button', { name: '打开房间表情包' }).click()
    await composer.getByRole('button', { name: '插入表情 [喝茶]' }).click()
    const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
    await input.press('Enter')
    const status = composer.getByTestId('composer-status')
    await expect(status).toHaveAttribute('data-result', 'rejected')
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('[喝茶]')
    await expect(status).toHaveCount(0)
    await check()
  })
}

test('stable composer on Enter across narrow wrapping thresholds and a scrolled wall', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const pending: ((result: BridgeSendReply) => void)[] = []
  await installMockBridge(page, () => new Promise(resolve => { pending.push(resolve) }))
  const composer = await openComposer(page, undefined, pickerRooms)
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const status = composer.getByTestId('composer-status')
  await page.evaluate(() => window.scrollTo(0, 260))
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0)
  for (const width of [390, 380, 381, 560, 561, 640, 641]) {
    await page.setViewportSize({ width, height: 844 })
    await input.fill('测试' + width)
    const check = await watchComposer(page)
    await input.press('Enter')
    await expect.poll(() => pending.length).toBe(1)
    await expect(input).toBeFocused()
    await expect(input).not.toBeEditable()
    pending.shift()!({ ok: false, delivery: 'unknown', error: '等待服务回应超时'.repeat(20) })
    await expect(status).toContainText('直播间核对')
    await expect(input).toHaveValue('测试' + width)
    await expect(input).toBeFocused()
    await check()
  }
})

test('stable composer keeps batch actions usable through direct sticker, wheel and library feedback', async ({ page }) => {
  const channels = [...longWheelRooms, pickerRooms[0]]
  const sent: BridgeSendPayload[] = []
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: false, code: 'rate-limited' }
  })
  const composer = await openComposer(page, undefined, channels, [{
    scope: 'room', emotes: [{ token: '[鼓掌]', unique: 'clap', dmType: 1, unlocked: true }],
  }])
  for (const room of channels) {
    await page.getByTestId('pane-board').getByRole('button', { name: '选择 ' + room.name, exact: true }).click({ modifiers: ['Control'] })
  }
  const action = page.getByTestId('multi-focus-island').getByRole('button', { name: '同屏聚焦 (3)' })
  await expectWheelAction(action)
  const check = await watchComposer(page)
  const status = composer.getByTestId('composer-status')
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  await composer.getByRole('button', { name: '发送房间表情 [鼓掌]' }).click()
  await expect(status).toHaveAttribute('data-result', 'limited')
  await expectWheelAction(action)
  await expect(status).toHaveCount(0)
  await expect(composer.getByRole('textbox', { name: '发送弹幕内容' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(composer.getByTestId('emote-picker')).toHaveCount(0)
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await expectWheelAction(action)
  await openWordbank(composer)
  await expectWheelAction(composer.getByRole('button', { name: '关闭弹幕词库' }))
  await expectWheelAction(action)
  await check()
  expect(sent.map(p => p.dmType)).toEqual([1])
})

for (const [width, height] of [[390, 420], [1440, 900]]) {
  test(`a following wheel with its settings room gone keeps stop in view at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    const [first, second] = longWheelRooms
    const sent: BridgeSendPayload[] = []
    const posts = await trackServerDanmakuPosts(page)
    await installMockBridge(page, payload => {
      sent.push(payload)
      return { ok: true, messageId: '1812', cooldownMs: 60000 }
    })
    const composer = await openComposer(page, undefined, longWheelRooms)
    const target = composer.getByRole('combobox', { name: '目标直播间' })
    const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
    const toggle = composer.getByRole('button', { name: '打开独轮车' })
    await choose(target, second.id)
    await toggle.click()
    const wheel = composer.getByTestId('wheel-panel')
    await fillWheelLines(wheel, '跟随一台')
    await wheel.getByRole('checkbox', { name: '跟随当前焦点房间' }).check()
    await wheel.getByRole('button', { name: '启动独轮车' }).click()
    const row = wheel.getByTestId('wheel-job-' + second.id)
    const owner = row.getByRole('button', { name: /已发/ })
    await expect(owner).toContainText(second.name + ' · 跟随 ' + first.name)
    await expect(owner).toBeEnabled()
    await expect.poll(() => sent.map(item => item.roomId)).toEqual([first.id])
    await wheel.getByRole('button', { name: '关闭独轮车面板' }).click()
    await choose(target, first.id)
    await input.fill('一台的草稿')
    const settingsRoom = page.getByRole('article', { name: second.name, exact: true })
    // Compact tiles expose secondary actions on their toolbar, not the video.
    await settingsRoom.getByRole('button', { name: '选择 ' + second.name, exact: true }).hover()
    const remove = settingsRoom.getByRole('button', { name: '移除 ' + second.name, exact: true })
    await expectWheelAction(remove)
    await remove.click()
    await expect(settingsRoom).toHaveCount(0)
    await toggle.click()
    await expect(owner).toBeVisible()
    await expect(owner).toBeDisabled()
    await expect(owner).toContainText(second.id + '（已移除） · 跟随 ' + first.name)
    const stop = row.getByRole('button', { name: '停止 ' + second.id + '（已移除） · 跟随 ' + first.name + ' 独轮车' })
    await expectWheelAction(stop)
    expect(await wheel.evaluate(el => el.scrollLeft === 0 && el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
    const pill = page.getByTestId('wheel-running-pill')
    const expand = pill.getByRole('button', { name: '展开面板' })
    const quickStop = pill.getByRole('button', { name: '停止独轮车' })
    await expectWheelAction(expand)
    await expectWheelAction(quickStop)
    if (width === 390) {
      await quickStop.click()
      await expect(pill).toHaveCount(0)
      await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
    } else {
      await expand.click()
      await expectWheelAction(stop)
      await stop.click()
      await expect(row).toHaveCount(0)
    }
    await expect(target).toHaveAttribute('data-choice', first.id)
    await expect(input).toHaveValue('一台的草稿')
    expect(sent).toHaveLength(1)
    expect(posts).toHaveLength(0)
  })
}

async function startWheelPair(page: Page, channels: typeof rooms, followFirst = false) {
  const posts = await trackServerDanmakuPosts(page)
  const sent: string[] = []
  await installMockBridge(page, payload => {
    sent.push(payload.roomId)
    return { ok: true, messageId: String(sent.length) }
  })
  const composer = await openComposer(page, undefined, channels)
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const wheel = composer.getByTestId('wheel-panel')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  for (const room of channels.slice(0, 2)) {
    await choose(target, room.id)
    await fillWheelLines(wheel, room.id)
    await wheel.getByRole('spinbutton', { name: '独轮车基础间隔' }).fill('60')
    if (followFirst && room === channels[0]) await wheel.getByRole('checkbox', { name: '跟随当前焦点房间' }).check()
    await wheel.getByRole('button', { name: '启动独轮车' }).click()
    await expect.poll(() => sent).toContain(room.id)
  }
  return { composer, wheel, pill: page.getByTestId('wheel-running-pill'), sent, posts }
}

async function expectWheelRoomId(button: Locator, roomId: string) {
  const id = button.getByText(roomId, { exact: true })
  await expect(id).toBeInViewport({ ratio: 1 })
  expect(await id.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
}

test('a narrow wheel distinguishes namesakes in both views and keeps all-stop reachable by keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 420 })
  const channels = longWheelRooms.map(room => ({ ...room, name: longWheelRooms[0].name }))
  const { composer, wheel, pill, posts } = await startWheelPair(page, channels)
  // Start is at the bottom of the form. Return to the job list without scrolling sideways.
  await wheel.hover({ position: { x: 8, y: 30 } })
  await page.mouse.wheel(0, -1600)
  await expect.poll(() => wheel.evaluate(el => el.scrollTop)).toBe(0)
  expect(await wheel.evaluate(el => el.scrollLeft === 0 && el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  for (const room of channels) {
    const row = wheel.getByTestId('wheel-job-' + room.id)
    await expectWheelRoomId(row.getByRole('button', { name: /已发/ }), room.id)
    await expectWheelAction(row.getByRole('button', { name: '停止 ' + room.name + ' ' + room.id + ' 独轮车', exact: true }))
  }
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  for (const room of channels) {
    const stop = pill.getByRole('button', { name: '停止 ' + room.name + ' ' + room.id + ' 独轮车', exact: true })
    await expectWheelAction(stop)
    await expectWheelRoomId(stop, room.id)
  }
  const stopAll = pill.getByRole('button', { name: '停止全部独轮车' })
  await expectWheelAction(stopAll)
  await pill.getByRole('button', { name: '展开面板' }).focus()
  await page.keyboard.press('Tab')
  await expect(stopAll).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(pill).toHaveCount(0)
  expect(posts).toHaveLength(0)
})

test('a collapsed wheel leaves multi-focus controls clickable and stops only the chosen job', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const channels = [...longWheelRooms, pickerRooms[2]]
  const [first, second] = channels
  const { composer, wheel, pill, sent, posts } = await startWheelPair(page, channels, true)
  const board = page.getByTestId('pane-board')
  const select = (room: typeof first) => board.getByRole('article', { name: room.name, exact: true })
    .getByRole('button', { name: '选择 ' + room.name, exact: true })
  // The following job and the fixed job now share a target, but still have different owners.
  await select(second).click()
  const following = '停止 ' + first.name + ' · 跟随 ' + second.name + ' 独轮车'
  const fixed = '停止 ' + second.name + ' 独轮车'
  for (const name of [following, fixed]) await expectWheelAction(wheel.getByRole('button', { name, exact: true }))
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  for (const name of [following, fixed]) await expectWheelAction(pill.getByRole('button', { name, exact: true }))

  const bar = page.getByTestId('multi-focus-island')
  const expectGap = async () => {
    await expect.poll(async () => {
      const [upper, lower] = await Promise.all([bar.boundingBox(), pill.boundingBox()])
      return upper && lower ? Math.round(lower.y - upper.y - upper.height) : null
    }).toBe(8)
  }
  for (const room of channels) await select(room).click({ modifiers: ['Control'] })
  await expectGap()
  const focus = bar.getByRole('button', { name: '同屏聚焦 (3)' })
  await expectWheelAction(focus)
  await focus.click()
  await expect(board.locator('[data-pinned="true"]')).toHaveCount(3)
  await expect(bar).toHaveCount(0)
  const menu = page.getByTestId('topbar-multi-focus').getByRole('button', { name: '多焦点更多操作' })
  await expectWheelAction(menu)
  await menu.click()
  const sound = page.getByRole('menuitem', { name: '切换到 ' + second.name + ' 声音焦点' })
  await expectWheelAction(sound)
  await sound.click()
  await expect(board.getByRole('article', { name: second.name, exact: true })).toHaveClass(/tile-selected/)
  const stopFirst = pill.getByRole('button', { name: new RegExp('^停止 ' + first.name) })
  await expectWheelAction(stopFirst)
  await stopFirst.click()
  await expect(pill.getByRole('button', { name: '停止独轮车', exact: true })).toBeVisible()
  await expectWheelAction(menu)
  await pill.getByRole('button', { name: '展开面板' }).click()
  await expect(wheel.getByTestId('wheel-job-' + first.id)).toHaveCount(0)
  const remaining = wheel.getByRole('button', { name: fixed, exact: true })
  await expectWheelAction(remaining)
  await remaining.click()
  await expect(wheel.getByTestId('wheel-running-jobs')).toHaveCount(0)
  expect(sent).toEqual([first.id, second.id])
  expect(posts).toHaveLength(0)
})

test('a collapsed wheel keeps stop and multi-focus reachable as failed receipts stack and clear', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const channels = [pickerRooms[0], ...longWheelRooms]
  const [live, first, second] = channels
  const sent: string[] = []
  const posts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, ({ roomId }) => {
    sent.push(roomId)
    return roomId === live.id ? { ok: true, messageId: '811' } : { ok: false, delivery: 'unknown', code: 'unavailable' }
  })
  const composer = await openComposer(page, undefined, channels)
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  for (const room of channels) {
    await choose(target, room.id)
    await fillWheelLines(wheel, room.id)
    await wheel.getByRole('spinbutton', { name: '独轮车基础间隔' }).fill('60')
    await wheel.getByRole('button', { name: '启动独轮车' }).click()
    await expect.poll(() => sent).toContain(room.id)
  }
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  const strip = page.getByTestId('danmaku-composer-collapsed')
  const alerts = strip.getByTestId('wheel-alert')
  await expect(alerts).toHaveCount(2)
  for (const room of [first, second]) await expect(alerts.filter({ hasText: room.id })).toContainText('直播间核对')
  for (const room of channels) {
    await page.getByTestId('pane-board').getByRole('button', { name: '选择 ' + room.name, exact: true })
      .click({ modifiers: ['Control'] })
  }
  const bar = page.getByTestId('multi-focus-island')
  const expectClear = async () => {
    await expect.poll(async () => {
      const [above, below] = await Promise.all([bar.boundingBox(), strip.boundingBox()])
      return above && below ? Math.round(below.y - above.y - above.height) : null
    }).toBe(8)
    await expectWheelAction(bar.getByRole('button', { name: '同屏聚焦 (3)' }))
  }
  await expectClear()
  const stop = strip.getByRole('button', { name: '停止独轮车', exact: true })
  await expectWheelAction(stop)
  await stop.click()
  await expect(strip.getByTestId('wheel-running-pill')).toHaveCount(0)
  await expectClear()
  await alerts.filter({ hasText: first.id }).getByRole('button', { name: '关闭独轮车提示' }).click()
  await expect(alerts).toHaveCount(1)
  await expect(alerts).toContainText(second.id)
  await expectClear()
  await alerts.getByRole('button', { name: '关闭独轮车提示' }).click()
  await expect(strip).toHaveCount(0)
  await expect.poll(() => bar.evaluate(el => el.parentElement?.style.getPropertyValue('--composer-height'))).toBe('')
  expect(sent).toEqual(channels.map(room => room.id))
  expect(posts).toEqual([])
})

test('the wheel retries the rate-limited line after retryAfterMs, follows focus and stops during a slow receipt', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, async payload => {
    sent.push(payload)
    if (sent.length === 1) return { ok: false, code: 'rate-limited', retryAfterMs: 15_000, error: '请稍候' }
    if (sent.length === 3) await slow
    return { ok: true, messageId: String(1800 + sent.length) }
  })
  const composer = await openComposer(page)
  const manualTarget = composer.getByRole('combobox', { name: '目标直播间' })
  await choose(manualTarget, '1002')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  await fillWheelLines(wheel, '第一句\n第二句')
  await wheel.getByRole('spinbutton', { name: '独轮车基础间隔' }).fill('3')
  await choose(wheel.getByRole('combobox', { name: '独轮车随机抖动' }), '0')
  await wheel.getByRole('checkbox', { name: '防重复微调' }).uncheck()
  await wheel.getByRole('checkbox', { name: '跟随当前焦点房间' }).check()
  await page.clock.install()
  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect(wheel.getByRole('status')).toContainText('退避重试')
  expect(sent[0]).toMatchObject({ roomId: '1001', text: '第一句' })
  const job = wheel.getByTestId('wheel-job-1002').getByRole('button', { name: /已发/ })
  await expect(job).toContainText('测试二台 · 跟随 测试一台')
  await job.click()
  await expect(manualTarget).toHaveAttribute('data-choice', '1002')
  await page.clock.fastForward(8000)
  await expect(wheel.getByRole('status')).toContainText('退避重试')
  expect(sent).toHaveLength(1)
  await page.getByRole('article', { name: '测试二台', exact: true }).getByRole('button', { name: '选择 测试二台' }).click()
  await page.clock.fastForward(7500)
  await expect(wheel.getByRole('status')).toContainText('已发 1 条')
  expect(sent[1]).toMatchObject({ roomId: '1002', text: '第一句' })
  await page.clock.fastForward(3500)
  await expect.poll(() => sent.length).toBe(3)
  expect(sent[2]).toMatchObject({ roomId: '1002', text: '第二句' })
  await expect(wheel).toContainText('发送中')
  await page.getByRole('article', { name: '测试一台', exact: true }).getByRole('button', { name: '选择 测试一台' }).click()
  await expect(job).toContainText('跟随 测试二台 1002')
  await wheel.getByRole('button', { name: '停止独轮车' }).click()
  await choose(manualTarget, '1001')
  await composer.getByRole('textbox', { name: '发送弹幕内容' }).fill('另一房间手发')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByRole('button', { name: '发送中' })).toBeDisabled()
  expect(sent).toHaveLength(3)
  release()
  await expect.poll(() => sent.length).toBe(4)
  expect(sent[3]).toMatchObject({ roomId: '1001', text: '另一房间手发' })
  await page.clock.fastForward(60_000)
  await expect(wheel.getByRole('button', { name: '启动独轮车' })).toBeVisible()
  expect(sent).toHaveLength(4)
  expect(serverPosts).toHaveLength(0)
})

test('the wheel stops after an unknown or missing bridge receipt and never repeats the line', async ({ page }) => {
  const writes: string[] = []
  let dropResult = false
  let accepted = 0
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    if (dropResult) {
      accepted++
      return null
    }
    writes.push(payload.text)
    return { ok: false, code: 'unavailable', error: '扩展转发中断' }
  })
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('手动留稿')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('直播间核对')
  await expect(draft).toHaveValue('手动留稿')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  const start = wheel.getByRole('button', { name: '启动独轮车' })
  await fillWheelLines(wheel, '检查回执')
  await start.click()
  await expect(wheel.getByRole('status')).toContainText('直播间核对')
  await expect(start).toBeVisible()
  await page.clock.install()
  await page.clock.fastForward(60_000)
  expect(writes).toEqual(['手动留稿', '检查回执'])

  dropResult = true
  await start.click()
  await expect.poll(() => accepted).toBe(1)
  await page.clock.fastForward(12_500)
  await expect(wheel.getByRole('status')).toContainText('直播间核对')
  await expect(start).toBeVisible()
  await page.clock.fastForward(60_000)
  expect(accepted).toBe(1)
  expect(writes).toHaveLength(2)
  expect(serverPosts).toHaveLength(0)
})

test('a long upstream cooldown stops the wheel without an early retry', async ({ page }) => {
  let count = 0
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, () => {
    count++
    return { ok: false, code: 'rate-limited', retryAfterMs: 3_000_000_000 }
  })
  const composer = await openComposer(page)
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  await fillWheelLines(wheel, '等上游冷却')
  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect(wheel.getByRole('status')).toContainText('等待超过 24 小时')
  await expect(wheel.getByRole('button', { name: '启动独轮车' })).toBeVisible()
  await page.clock.install()
  await page.clock.fastForward(86_400_000)
  expect(count).toBe(1)
  expect(serverPosts).toHaveLength(0)
})

test('wheel shortcuts stay bound to the source room after edits, collapse, focus changes and manual retargeting', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  const posts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: true }
  })
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const panel = await openWordbank(composer)
  const phrase = '测试一台，晚上好'
  await panel.getByLabel('词库文件').setInputFiles({
    name: 'chat.txt', mimeType: 'text/plain', buffer: Buffer.from('{主播}，晚上好'),
  })
  await expect(panel.getByRole('status')).toContainText('已导入 1 条日常模板')
  await expect(panel.getByTestId('library-line')).toHaveText(phrase)
  await panel.getByRole('button', { name: '同步到独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  const insert = async () => {
    await wheel.getByTestId('wheel-subtab-bank').click()
    await wheel.getByRole('button', { name: phrase, exact: true }).click()
    await expect(draft).toHaveValue(phrase)
    await expect(draft).toBeFocused()
  }
  await insert()
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  await page.getByTestId('pane-board').getByRole('button', { name: '选择 测试二台', exact: true }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  await expect(target).toHaveAttribute('data-value', '1002')
  await expect(draft).toBeEmpty()
  await draft.press('Enter')

  await choose(target, '1001')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await insert()
  await draft.press('End')
  await draft.pressSequentially('!')
  await choose(target, '1002')
  await expect(draft).toBeEmpty()
  await draft.press('Enter')
  await choose(target, '1001')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await insert()
  expect(sent).toEqual([])
  await draft.press('Enter')
  await expect(draft).toBeEmpty()
  expect(sent.map(p => [p.roomId, p.text])).toEqual([['1001', phrase]])

  // Removing the pinned source must never redirect an inserted phrase to the remaining room.
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  await insert()
  const source = page.getByRole('article', { name: '测试一台', exact: true })
  await source.getByRole('button', { name: '选择 测试一台', exact: true }).hover()
  await source.getByRole('button', { name: '移除 测试一台', exact: true }).click()
  await expect(source).toHaveCount(0)
  await expect(draft).toBeEmpty()
  await expect(target).toHaveAttribute('data-value', '1002')
  await expect(composer).not.toContainText('草稿已保留')
  await draft.press('Enter')
  expect(sent).toHaveLength(1)
  expect(posts).toEqual([])
})

test('a pending send protects the draft from shortcuts and text emotes without stealing focus on success', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  await installMockBridge(page, async payload => {
    sent.push(payload)
    await pending
    return { ok: true }
  })
  const composer = await openComposer(page, undefined, rooms, [teaPack])
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('只发一次')
  await draft.press('Enter')
  await expect.poll(() => sent.length).toBe(1)
  await draft.press('Enter')
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  await expect(composer.getByRole('button', { name: '插入表情 [喝茶]' })).toBeDisabled()
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  await fillWheelLines(wheel, '下一条', false)
  const shortcut = wheel.getByRole('button', { name: '下一条', exact: true })
  await expect(shortcut).toBeDisabled()
  await expect(draft).toHaveValue('只发一次')
  const editor = wheel.getByRole('textbox', { name: '独轮车弹幕词库' })
  await editor.focus()
  finish()
  await expect(draft).toBeEmpty()
  await expect(editor).toBeFocused()
  await expect(shortcut).toBeEnabled()
  await shortcut.click()
  await expect(draft).toHaveValue('下一条')
  await expect(draft).toBeFocused()
  expect(sent.map(p => p.text)).toEqual(['只发一次'])
})

test('copying a room ID or syncing the library cannot dismiss an unconfirmed receipt when collapsed', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } })
  })
  await installMockBridge(page, () => ({ ok: false, code: 'unavailable', delivery: 'unknown' }))
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const status = composer.getByTestId('composer-status')
  await draft.fill('先核对')
  await draft.press('Enter')
  await expect(status).toContainText('直播间核对')
  const target = composer.getByRole('combobox', { name: '目标直播间' })
  const menu = await openChoice(target)
  const copy = menu.getByTestId('rolling-room-id-1002')
  await copy.click()
  await expect(copy).toHaveClass(/is-copied/)
  await target.click()
  await expect(status).toContainText('直播间核对')
  const panel = await openWordbank(composer)
  await panel.getByRole('button', { name: '同步到独轮车' }).click()
  await expect(composer.getByTestId('wheel-panel')).toBeVisible()
  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  const collapsed = page.getByTestId('danmaku-composer-collapsed')
  await expect(collapsed).toContainText('直播间核对')
  await collapsed.getByRole('button', { name: '查看草稿' }).click()
  await expect(status).toContainText('直播间核对')
  await expect(draft).toHaveValue('先核对')
  await expect(draft).toBeFocused()
})

test('library import is room-scoped and rehearsal advances without sending', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: true, messageId: '1988' }
  })
  const composer = await openComposer(page)
  const panel = await openWordbank(composer)
  const importButton = panel.getByRole('button', { name: '导入文件' })
  await expect(importButton).toBeInViewport()
  await importButton.click({ trial: true })
  const file = panel.getByLabel('词库文件')
  const position = panel.getByTestId('library-position')
  const line = panel.getByTestId('library-line')
  const room = composer.getByRole('combobox', { name: '目标直播间' })
  await file.setInputFiles({ name: 'archive.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
    rooms, events: [{ roomId: '1001', text: '一台原文' }, { roomId: '1002', text: '二台原文' }, { roomId: '1001', text: '一台第二条' }],
  })) })
  await expect(position).toHaveText('第 1 / 2 条')
  await expect(line).toHaveText('一台原文')
  await choose(panel.getByLabel('本地排练间隔'), '1')
  await panel.getByRole('button', { name: '本地排练' }).click()
  await expect(line).toHaveText('一台第二条')
  await panel.getByRole('button', { name: '停止排练' }).click()
  await choose(room, '1002')
  await expect(position).toHaveText('第 1 / 1 条')
  await expect(line).toHaveText('二台原文')
  await file.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('bad') })
  await expect(panel.getByRole('status')).toContainText('JSON 格式有误')
  await expect(line).toHaveText('二台原文')
  await file.setInputFiles({ name: 'support.txt', mimeType: 'text/plain', buffer: Buffer.from('\uFEFF{主播}，{关键词}\r\n下一条') })
  await expect(panel.getByRole('status')).toContainText('已导入 2 条日常模板')
  await expect(panel.getByRole('button', { name: '带入发送框' })).toBeDisabled()
  await panel.getByLabel('本房关键词').fill('来了')
  await expect(line).toHaveText('测试二台，来了')
  await choose(room, '1001')
  await expect(panel.getByLabel('本房关键词')).toHaveValue('')
  await choose(room, '1002')
  await expect(line).toHaveText('测试二台，来了')
  expect(sent).toHaveLength(0)
  await panel.getByRole('button', { name: '带入发送框' }).click()
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await expect(draft).toHaveValue('测试二台，来了')
  await choose(room, '1001')
  await expect(draft).toHaveValue('')
  await choose(room, '1002')
  await openWordbank(composer)
  await choose(panel.getByLabel('词库来源'), 'archive')
  await expect(line).toHaveText('二台原文')
  await panel.getByRole('button', { name: '带入发送框' }).click()
  expect(sent).toHaveLength(0)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => sent.map(({ roomId, text }) => [roomId, text])).toEqual([['1002', '二台原文']])
  expect(serverPosts).toHaveLength(0)
})

test('an active local rehearsal follows room cues without losing its playback interval', async ({ page }) => {
  const now = Date.now()
  await page.clock.install({ time: new Date(now) })
  const items = ['开唱了', '好听'].map((text, i) => ({ id: String(i), text, roomId: '1001', occurredAt: now }))
  const composer = await openComposer(page, 'retry: 60000\nevent: danmaku-batch\ndata: ' + JSON.stringify(items) + '\n\n')
  const panel = await openWordbank(composer)
  await expect(panel.getByTestId('library-line')).toHaveText('测试一台唱得真好听')
  await choose(panel.getByLabel('本地排练间隔'), '10')
  await panel.getByRole('button', { name: '本地排练' }).click()
  await page.clock.fastForward(31_000)
  await expect(panel.getByTestId('library-line')).toHaveText('测试一台，晚上好')
  await expect(panel.getByRole('button', { name: '停止排练' })).toBeVisible()
  await expect(panel.getByLabel('本地排练间隔')).toHaveAttribute('data-value', '10')
  await page.clock.fastForward(10_000)
  await expect(panel.getByTestId('library-line')).toHaveText('今天也辛苦啦')
})

test('audio scene analysis is loaded on demand and releases the room worker on close', async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      readonly isDetector: boolean
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.isDetector = String(url).includes('song-audio.worker')
        if (this.isDetector) this.addEventListener('message', e => {
          if (e.data?.scores) document.documentElement.dataset.songFrame = 'received'
        })
      }
      terminate() {
        if (this.isDetector) document.documentElement.dataset.songClosed = 'yes'
        super.terminate()
      }
    }
  })
  const models: string[] = []
  page.on('request', r => {
    const url = new URL(r.url())
    if (url.pathname.endsWith('.tflite') && !url.searchParams.has('url') && !url.searchParams.has('import')) models.push(r.url())
  })
  const composer = await openComposer(page, 'retry: 60000\n\n', rooms.map(room => ({
    ...room, playback: 'http://127.0.0.1:8765/studio/master.m3u8',
  })))
  await openWordbank(composer)
  await expect(composer.getByRole('button', { name: '本地排练' })).toBeVisible()
  expect(models).toHaveLength(0)
  await page.getByRole('button', { name: '开启声音' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-song-frame', 'received', { timeout: 20_000 })
  expect(models).toHaveLength(1)
  await composer.getByRole('button', { name: '关闭弹幕词库' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-song-closed', 'yes')
})

test('the cheer template previews an unlocked room sticker and submits its unique only on manual send', async ({ page }) => {
  const token = '[' + '应援'.repeat(12) + ']'
  const url = 'https://i0.hdslb.com/bfs/live/cheer.png'
  const sent: BridgeSendPayload[] = []
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: true, messageId: '120' }
  })
  const composer = await openComposer(page)
  await page.route(url, route => route.fulfill({ contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQmcAAAAASUVORK5CYII=', 'base64') }))
  await page.route('**/api/dd/live/emotes?*', route => {
    const room = new URL(route.request().url()).searchParams.get('room')
    return route.fulfill({ json: room === '1002' ? {
      maxLength: 20, packs: [{ scope: 'room', emotes: [
        { token: '[鼓掌]', unique: 'locked', unlocked: false, dmType: 1, url },
        { token, unique: 'second-room-call', unlocked: true, dmType: 1, url },
      ] }],
    } : { maxLength: 20, packs: [] } })
  })
  const panel = await openWordbank(composer)
  await choose(panel.getByLabel('词库来源'), 'song')
  await panel.getByLabel('词库文件').setInputFiles({ name: 'song.txt', mimeType: 'text/plain', buffer: Buffer.from('{应援表情}') })
  await expect(panel.getByTestId('library-line')).toHaveText('[打call]')
  await choose(composer.getByLabel('目标直播间', { exact: true }), '1002')
  await expect(panel.getByLabel('本房应援表情')).toHaveAttribute('data-value', 'second-room-call')
  const available = await openChoice(panel.getByLabel('本房应援表情'))
  await expect(available.getByRole('option', { selected: true })).toHaveAttribute('data-value', 'second-room-call')
  await expect(available.locator('[data-value="locked"]')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(available).toBeHidden()
  await expect.poll(() => panel.getByRole('img', { name: token }).evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1)
  await panel.getByRole('button', { name: '带入发送框' }).click()
  await expect(composer.getByRole('textbox', { name: '发送弹幕内容' })).toHaveValue(token)
  expect(sent).toHaveLength(0)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => sent.map(x => [x.roomId, x.text, x.dmType, x.emoticonUnique])).toEqual([['1002', token, 1, 'second-room-call']])
  expect(serverPosts).toHaveLength(0)
})

test('a muted room keeps the manual draft intact and stops the wheel immediately without retrying', async ({ page }) => {
  const sent: string[] = []
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload.text)
    return { ok: false, code: 'muted', error: '当前账号在该直播间处于禁言状态。' }
  })
  const composer = await openComposer(page)
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  await draft.fill('禁言留稿')
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect(composer.getByTestId('composer-status')).toContainText('禁言')
  await expect(draft).toHaveValue('禁言留稿')
  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  await fillWheelLines(wheel, '禁言停车')
  await page.clock.install()
  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect(wheel.getByRole('status')).toContainText('已停止')
  await expect(wheel.getByRole('status')).toContainText('禁言')
  await expect(wheel.getByRole('button', { name: '启动独轮车' })).toBeVisible()
  await page.clock.fastForward(60_000)
  expect(sent).toEqual(['禁言留稿', '禁言停车'])
  expect(serverPosts).toHaveLength(0)
})

test('local replay emotes render on the initial wall, stay distinct from unlocked room packs, and preview through draft and echo', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR4nGN85BL5nwEPYMInOXwUAACU5QKONlxK9gAAAABJRU5ErkJggg==', 'base64')
  const assetUrl = '/api/dd/live/emote-assets/c6f3177115ef915da729d1b25708b696.png'
  const sent: BridgeSendPayload[] = []
  const now = Date.now()
  const packet = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

  await page.route('https://**/*', route => route.abort())
  await page.route('**' + assetUrl, route => route.fulfill({ contentType: 'image/png', body: png }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n'
      + packet('room', { roomId: '1001', phase: 'joined' })
      + packet('room', { roomId: '1002', phase: 'joined' })
      + packet('danmaku', { id: 'hist-1', roomId: '1001', text: '[表情01]', emotes: [{ token: '[表情01]', url: assetUrl }], occurredAt: now }),
  }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({
    json: {
      roomId: new URL(route.request().url()).searchParams.get('room'),
      maxLength: 20,
      notice: '仅展示本地缓存历史图，未读取真实本房已解锁表情包。',
      packs: [{
        id: 'replay-pack',
        name: '本地历史回放表情',
        scope: 'replay',
        emotes: [{ token: '[表情01]', unique: 'replay_01', url: assetUrl, dmType: 0, unlocked: true }],
      }],
    },
  }))
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: true, messageId: `echo-${sent.length}` }
  })

  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()

  // Standalone emote renders as a real image directly on the unpinned multi-room landing wall
  const landingEmote = page.getByTestId('video-danmaku-layer').locator('img.danmaku-emote[alt="[表情01]"]').first()
  await expect(landingEmote).toBeAttached()
  await landingEmote.evaluate(el => (el as HTMLImageElement).decode())
  await expect.poll(() => landingEmote.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)

  // Overlay hover uses the flight bounds, including the top edge of a tall emote.
  const layer = page.getByTestId('video-danmaku-layer')
  await expect.poll(async () => {
    const bounds = (await layer.boundingBox())!
    return (await landingEmote.boundingBox())!.x < bounds.x + bounds.width - 60
  }).toBe(true)
  const image = (await landingEmote.boundingBox())!
  await page.mouse.move(image.x + image.width / 2, image.y + 1)
  await expect(layer.locator('.danmaku-flight[data-held="true"]')).toHaveCount(1)
  await expect(page.getByTestId('danmaku-hover-bar')).toBeVisible()

  // Emote picker clearly labels local replay images (never pretending unlocked room authorization)
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  const picker = page.getByTestId('emote-picker')
  await expect(picker).toContainText('仅本地回放')
  await expect(picker).not.toContainText('房间专属')
  const pickerImg = picker.getByTestId('replay-emote-pack').locator('img').first()
  await expect.poll(() => pickerImg.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)
  await picker.getByRole('button', { name: '选择本地回放表情 [表情01]' }).click()
  await expect(composer.getByRole('textbox', { name: '发送弹幕内容' })).toHaveValue('[表情01]')
  await expect.poll(() => composer.getByTestId('composer-draft-emote').locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)
  await composer.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toEqual({ roomId: '1001', text: '[表情01]', dmType: 0 })
  expect(serverPosts).toHaveLength(0)

  // Support library separates local replay stickers, shows thumbnail strip, previews {应援表情}, and previews captured local history image
  const panel = await openWordbank(composer)
  await expect(panel.getByLabel('本地回放应援表情')).toHaveAttribute('data-value', 'replay_01')
  await expect(panel.getByLabel('本房应援表情')).toHaveCount(0)
  await expect.poll(() => panel.getByTestId('library-emote-strip').locator('img').first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)
  await choose(panel.getByLabel('词库来源'), 'song')
  for (let i = 0; i < 3; i++) await panel.getByRole('button', { name: '下一条词句' }).click()
  await expect.poll(() => panel.getByTestId('library-line').locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)
  await panel.getByRole('button', { name: '带入发送框' }).click()
  await expect(composer.getByRole('textbox', { name: '发送弹幕内容' })).toHaveValue('[表情01]')

  await openWordbank(composer)
  await panel.getByRole('button', { name: '载入本房最近弹幕' }).click()
  await expect.poll(() => panel.getByTestId('library-line').locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)
  await expect(panel).toContainText('历史图片仅供预览')
})

test('switching rooms strips picked local replay emotes without cross-room leakage while preserving manual text and shared tokens', async ({ page }) => {
  const pngA1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mP8z8DwnwEIwDiqYBgqAAAvXQf5+m9lPAAAAABJRU5ErkJggg==', 'base64')
  const pngA2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mNk+M9QzwAEjDAGNzYAAIoaB/58kV+9AAAAAElFTkSuQmCC', 'base64')
  const pngB1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mNgYGD4z4AEGJG5I6YBAAn/AQX9L83VAAAAAElFTkSuQmCC', 'base64')
  const pngB2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mP8/5+hngEIGJHFI6YBAK2RAgX7V0jXAAAAAElFTkSuQmCC', 'base64')
  const assets: Record<string, Buffer> = {
    '/api/dd/live/emote-assets/1111111111111111.png': pngA1,
    '/api/dd/live/emote-assets/2222222222222222.png': pngA2,
    '/api/dd/live/emote-assets/3333333333333333.png': pngB1,
    '/api/dd/live/emote-assets/4444444444444444.png': pngB2,
  }

  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/emote-assets/*', route => {
    const pathname = new URL(route.request().url()).pathname
    const body = assets[pathname]
    return body ? route.fulfill({ contentType: 'image/png', body }) : route.fulfill({ status: 404 })
  })
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/emotes?*', route => {
    const room = new URL(route.request().url()).searchParams.get('room')
    if (room === '1001') {
      return route.fulfill({
        json: {
          roomId: '1001',
          maxLength: 20,
          packs: [{
            id: 'replay-1001',
            name: '测试一台历史回放表情',
            scope: 'replay',
            emotes: [
              { token: '[表情28]', unique: 'replay_1001_28', url: '/api/dd/live/emote-assets/1111111111111111.png', dmType: 0, unlocked: true },
              { token: '[表情22]', unique: 'replay_1001_22', url: '/api/dd/live/emote-assets/2222222222222222.png', dmType: 0, unlocked: true },
            ],
          }],
        },
      })
    }
    return route.fulfill({
      json: {
        roomId: '1002',
        maxLength: 20,
        packs: [{
          id: 'replay-1002',
          name: '测试二台历史回放表情',
          scope: 'replay',
          emotes: [
            { token: '[表情17]', unique: 'replay_1002_17', url: '/api/dd/live/emote-assets/3333333333333333.png', dmType: 0, unlocked: true },
            { token: '[表情22]', unique: 'replay_1002_22', url: '/api/dd/live/emote-assets/4444444444444444.png', dmType: 0, unlocked: true },
          ],
        }],
      },
    })
  })

  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  const draft = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const roomSelect = composer.getByRole('combobox', { name: '目标直播间' })
  await composer.getByRole('button', { name: '打开房间表情包' }).click()
  const picker = page.getByTestId('emote-picker')

  // Pick in room 1001, then replace with shared token [表情22]
  await picker.getByRole('button', { name: '选择本地回放表情 [表情28]' }).click()
  await expect(draft).toHaveValue('[表情28]')
  await expect(composer.getByTestId('composer-draft-emote').locator('img')).toHaveAttribute('src', '/api/dd/live/emote-assets/1111111111111111.png')

  await picker.getByRole('button', { name: '选择本地回放表情 [表情22]' }).click()
  await expect(draft).toHaveValue('[表情22]')
  await expect(composer.getByTestId('composer-draft-emote').locator('img')).toHaveAttribute('src', '/api/dd/live/emote-assets/2222222222222222.png')

  // Switch to room 1002: room 1001's picked [表情22] must be cleared, never leaking into room 1002
  await choose(roomSelect, '1002')
  await expect(picker).toContainText('测试二台历史回放表情')
  await expect(draft).toHaveValue('')
  await expect(composer.getByTestId('composer-draft-emote')).toHaveCount(0)

  // Pick in room 1002: clean single replacement without accumulating previous room tokens
  await picker.getByRole('button', { name: '选择本地回放表情 [表情17]' }).click()
  await expect(draft).toHaveValue('[表情17]')
  await expect(composer.getByTestId('composer-draft-emote').locator('img')).toHaveAttribute('src', '/api/dd/live/emote-assets/3333333333333333.png')

  await picker.getByRole('button', { name: '选择本地回放表情 [表情22]' }).click()
  await expect(draft).toHaveValue('[表情22]')
  await expect(composer.getByTestId('composer-draft-emote').locator('img')).toHaveAttribute('src', '/api/dd/live/emote-assets/4444444444444444.png')

  // Manual text + picked replay emote: room switch strips ONLY the picked emote and preserves manual text
  await draft.fill('手工保留 ')
  await picker.getByRole('button', { name: '选择本地回放表情 [表情17]' }).click()
  await expect(draft).toHaveValue('手工保留 [表情17]')
  await choose(roomSelect, '1001')
  await expect(picker).toContainText('测试一台历史回放表情')
  await expect(draft).toHaveValue('手工保留 ')
  await expect(composer.getByTestId('composer-draft-emote')).toHaveCount(0)

  // Manually typed token [表情22] is preserved across room switches
  await draft.fill('[表情22]')
  await choose(roomSelect, '1002')
  await expect(picker).toContainText('测试二台历史回放表情')
  await expect(draft).toHaveValue('[表情22]')
  await expect(composer.getByTestId('composer-draft-emote')).toHaveCount(0)
})

test('labels only the host sending in their own room across watchboard and wall', async ({ page }) => {
  const hostUid = '90071992547409931234'
  const fixtureRooms = [
    { ...rooms[0], ownerUid: hostUid },
    { ...rooms[1], ownerUid: '123456' },
  ]
  const now = Date.now()
  const base = { text: '同一句测试弹幕', occurredAt: now, sender: '同名用户' }
  const batch = [
    { ...base, id: 'host-message', roomId: '1001', senderUid: hostUid },
    { ...base, id: 'viewer-message', roomId: '1001', senderUid: '234567' },
    { ...base, id: 'visiting-message', roomId: '1002', senderUid: hostUid },
  ]
  const body = 'retry: 60000\n\n' + `event: danmaku-batch\ndata: ${JSON.stringify(batch)}\n\n`
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body }))

  const selectors = {
    host: '[data-message-id="host-message"]',
    viewer: '[data-message-id="viewer-message"]',
    visiting: '[data-message-id="visiting-message"]',
  }
  const prefix = '.danmaku-host-prefix'
  const assertScrolling = async (flow: Locator) => {
    await expect(flow.locator(selectors.host).locator(prefix)).toHaveText('主播')
    await expect(flow.locator(selectors.viewer)).toBeAttached()
    await expect(flow.locator(selectors.viewer).locator(prefix)).toHaveCount(0)
    await expect(flow.locator(selectors.visiting)).toBeAttached()
    await expect(flow.locator(selectors.visiting).locator(prefix)).toHaveCount(0)
  }

  await page.route('**/api/dd/live/entries?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const globalFlow = page.getByTestId('video-danmaku-layer').getByRole('region', { name: '滚动弹幕' })
  await assertScrolling(globalFlow)
  const tile = page.getByRole('article', { name: rooms[0].name, exact: true })
  await tile.getByRole('button', { name: '选择 ' + rooms[0].name }).dblclick()
  const focusFlow = tile.getByTestId('video-danmaku-layer').getByRole('region', { name: '滚动弹幕' })
  await expect(focusFlow.locator(selectors.host).locator(prefix)).toHaveText('主播')
  await expect(focusFlow.locator(selectors.visiting)).toHaveCount(0)

  await page.goto('/?view=danmaku&mode=list&rooms=1001,1002')
  const list = page.getByRole('list', { name: '实时弹幕' })
  await expect(list.getByTestId('danmaku-timeline-row')).toHaveCount(3)
  await expect(list.locator(prefix)).toHaveText('主播')
  await page.getByRole('radio', { name: '滚动', exact: true }).click()
  await assertScrolling(page.getByRole('region', { name: '滚动弹幕' }))
})

test('keeps Scheme B high-value gifts isolated from a multi-room danmaku burst', async ({ page }) => {
  await page.clock.install()
  await page.addInitScript(() => {
    const mockWindow = window as Window & { emitFeedLoad?: (type: string, body: unknown) => void; emitEngineLoad?: (type: string, body: unknown) => void }
    class TestFeed extends EventTarget {
      onopen?: (event: Event) => void
      close() {}
      constructor(url: string) {
        super()
        const isEngine = String(url).includes('/engine/stream')
        const emit = (type: string, body: unknown) => {
          this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(body) }))
        }
        if (isEngine) {
          mockWindow.emitEngineLoad = emit
          queueMicrotask(() => {
            this.onopen?.(new Event('open'))
            emit('snapshot', {
              engineId: 'burst-engine',
              latestSeq: 0,
              recentHighValue: [],
              recentByRoom: {},
              energy: {},
              markers: [],
              states: {},
            })
          })
        } else {
          mockWindow.emitFeedLoad = emit
          queueMicrotask(() => this.onopen?.(new Event('open')))
        }
      }
    }
    Object.defineProperty(window, 'EventSource', { value: TestFeed })
  })

  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const flow = page.getByTestId('video-danmaku-layer').getByRole('region', { name: '滚动弹幕' })
  await expect(flow).toHaveAttribute('data-tracks', /^[1-9]\d*$/)
  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('button', { name: '暂停滚动', exact: true }).click()
  const emitFeed = (type: string, body: unknown) => page.evaluate(([type, body]) => {
    const send = (window as Window & { emitFeedLoad?: (type: string, body: unknown) => void }).emitFeedLoad
    if (!send) throw new Error('Gift regression fixture has no active feed stream')
    send(type, body)
  }, [type, body] as const)
  const emitEngine = (type: string, body: unknown) => page.evaluate(([type, body]) => {
    const send = (window as Window & { emitEngineLoad?: (type: string, body: unknown) => void }).emitEngineLoad
    if (!send) throw new Error('Gift regression fixture has no active engine stream')
    send(type, body)
  }, [type, body] as const)
  const occurredAt = Date.now()
  await emitEngine('events', [{
    seq: 1,
    id: 'burst-gift',
    roomId: '1001',
    roomSessionId: '1001:s1',
    occurredAt,
    kind: 'gift',
    tier: 'A',
    amountRmb: 120,
    isPaid: true,
    giftId: '32001',
    giftName: '高峰不丢的璀璨礼',
    quantity: 1,
    text: '送出 高峰不丢的璀璨礼 ×1',
    sender: '老板甲',
    senderUid: '20001',
  }])

  const batch = (start: number) => Array.from({ length: 240 }, (_, index) => ({
    id: `burst-${start + index}`,
    roomId: rooms[index % rooms.length].id,
    text: `高峰弹幕 ${start + index}`,
    occurredAt,
  }))
  await emitFeed('danmaku-batch', batch(0))
  await page.clock.runFor(34)
  await emitFeed('danmaku-batch', batch(240))
  await expect(flow).toHaveAttribute('data-overload-skipped', /^[1-9]\d*$/)

  await page.getByRole('button', { name: '继续滚动', exact: true }).click()
  await expect(flow.locator('.danmaku-flight[data-kind="gift"]')).toHaveCount(0)
  await expect(page.getByTestId('live-gift-dock')).toContainText('高峰不丢的璀璨礼')
})

test('renders SSE gifts distinctly on both watchboard and standalone wall without distorting danmaku counts or Super Chats', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const now = Date.now()
  const giftPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mP8z8DwnwEIwDiqYBgqAAAvXQf5+m9lPAAAAABJRU5ErkJggg==', 'base64')
  const okGiftIcon = 'https://i0.hdslb.com/bfs/live/flower.png'
  const brokenGiftIcon = 'https://i0.hdslb.com/bfs/live/broken-gift.png'
  const fixtureRooms = [
    { id: '1001', name: '测试一台', title: '一号台', live: true },
    { id: '1002', name: '测试二台', title: '二号台', live: true },
    { id: '1003', name: '测试三台', title: '三号台', live: true },
  ]
  const packet = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  const sseBody = 'retry: 60000\n\n'
    + fixtureRooms.map(room => packet('room', { roomId: room.id, phase: 'joined' })).join('')
    + packet('danmaku-batch', [
      { id: 'dm-1001-1', roomId: '1001', text: '批次普通弹幕甲', sender: '观众甲', occurredAt: now - 3000 },
      { id: 'dm-1001-2', roomId: '1001', text: '批次普通弹幕乙', sender: '观众乙', occurredAt: now - 2500 },
      { id: 'dm-1002-1', roomId: '1002', text: '二台批次弹幕', sender: '观众丙', occurredAt: now - 2000 },
    ])
    + packet('gift', {
      id: 'gift-1001-1', roomId: '1001', occurredAt: now - 1500,
      giftName: '小花花', quantity: 3, giftId: '31036', iconUrl: okGiftIcon, sender: '送礼观众甲',
    })
    + packet('gift', {
      id: 'gift-1001-1', roomId: '1001', occurredAt: now - 1500,
      giftName: '小花花', quantity: 3, giftId: '31036', iconUrl: okGiftIcon, sender: '送礼观众甲',
    })
    + packet('gift', {
      id: 'gift-1001-broken', roomId: '1001', occurredAt: now - 1350,
      giftName: '缺图测试礼', quantity: 2, giftId: '31037', iconUrl: brokenGiftIcon, sender: '送礼观众乙',
    })
    + packet('gift', {
      id: 'gift-1003-1', roomId: '1003', occurredAt: now - 1200,
      giftName: '粉丝团灯牌', quantity: 1,
    })
    + packet('gift', {
      id: 'gift-unsubscribed', roomId: '9999', occurredAt: now - 1100,
      giftName: '越权房间礼物', quantity: 9,
    })
    + packet('gift', {
      id: 'gift-invalid-qty', roomId: '1001', occurredAt: now - 1050,
      giftName: '无效数量礼物', quantity: 0,
    })
    + packet('superchat', {
      id: 'sc:1001:1', roomId: '1001', text: '稳健醒目留言', amount: 50,
      sender: 'SC观众', occurredAt: now - 1000, durationSec: 120, expiresAt: now + 119_000,
    })
    + packet('superchat', {
      id: 'sc:1001:1', roomId: '1001', text: '稳健醒目留言', amount: 50,
      sender: 'SC观众', occurredAt: now - 1000, durationSec: 120, expiresAt: now + 119_000,
    })

  await page.route('https://**/*', route => route.abort())
  await page.route(okGiftIcon, route => route.fulfill({ contentType: 'image/png', body: giftPng }))
  await page.route(brokenGiftIcon, route => route.fulfill({ status: 404 }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: sseBody }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))

  // 1. Watchboard (常规观看台): Issue #126 keeps scrolling danmaku tracks pure (zero [礼物] mixed into flights), with batched danmaku, SC isolation, and focused-room isolation
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const overlay = page.getByTestId('video-danmaku-layer')
  await expect(overlay.getByText('批次普通弹幕甲', { exact: true })).toBeAttached()
  await expect(overlay.getByText('二台批次弹幕', { exact: true })).toBeAttached()

  await expect(overlay.locator('.danmaku-flight[data-kind="gift"]')).toHaveCount(0)
  await expect(overlay.getByText('越权房间礼物')).toHaveCount(0)
  await expect(overlay.getByText('无效数量礼物')).toHaveCount(0)

  await page.getByTestId('sidebar-tab-danmaku').click()
  await page.getByRole('switch', { name: '显示醒目留言卡片和回溯条' }).click()
  const watchScStack = page.getByTestId('superchat-stack')
  await expect(watchScStack).toBeVisible()
  await expect(watchScStack).toContainText('醒目留言 · 1')
  await expect(watchScStack).toContainText('稳健醒目留言')
  await expect(watchScStack).not.toContainText('小花花')
  await expect(watchScStack).not.toContainText('粉丝团灯牌')

  // Focus room 1001 -> keeps room 1001 ordinary danmaku isolated and excludes room 1002/1003 items
  const tile1 = page.getByRole('article', { name: '测试一台', exact: true })
  await tile1.getByRole('button', { name: '选择 测试一台' }).dblclick()
  const tile1Layer = tile1.getByTestId('video-danmaku-layer')
  await expect(tile1Layer.getByText('批次普通弹幕甲', { exact: true })).toBeAttached()
  await expect(tile1Layer.locator('.danmaku-flight[data-kind="gift"]')).toHaveCount(0)
  await expect(tile1Layer.getByText('粉丝团灯牌')).toHaveCount(0)

  // 2. Standalone Danmaku Wall (独立弹幕墙): distinct rooms, ordinary-only main danmaku (flow & list), bounded gift list with official icon fallback, and dedicated SC section
  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()

  // Room 1003 received only a gift and room 1001's SC stays out of ordinary counts: 2 heard rooms, 3 ordinary messages (2 / 1 / 0).
  // route.fulfill closes this finite SSE after the batch. History remains, joined does not.
  await expect(page.getByText(/^正在重连 · 0 \/ 3 路已连接 · 3 路连接中 · 2 路收到弹幕 · 3 条$/)).toBeVisible()
  const roomsAside = page.getByRole('complementary', { name: '弹幕来源' })
  await expect(roomsAside.getByRole('button', { name: /测试一台/ }).locator('.danmaku-count')).toHaveText('2')
  await expect(roomsAside.getByRole('button', { name: /测试二台/ }).locator('.danmaku-count')).toHaveText('1')
  await expect(roomsAside.getByRole('button', { name: /测试三台/ }).locator('.danmaku-count')).toHaveText('0')

  // Main flow area contains ONLY ordinary danmaku: no gifts and no Super Chats mixed in.
  const wallFlow = page.getByRole('region', { name: '滚动弹幕' })
  await expect(wallFlow.getByText('批次普通弹幕甲', { exact: true })).toBeAttached()
  await expect(wallFlow.locator('.danmaku-flight[data-kind="gift"]')).toHaveCount(0)
  await expect(wallFlow.getByText('小花花')).toHaveCount(0)
  await expect(wallFlow.getByText('粉丝团灯牌')).toHaveCount(0)
  await expect(wallFlow.getByText('稳健醒目留言')).toHaveCount(0)

  // Dedicated bounded gift section renders deduplicated gifts with official icons and clean fallbacks.
  const giftsSection = page.getByTestId('danmaku-gifts-section')
  const giftsList = page.getByTestId('danmaku-gifts-list')
  await expect(giftsSection).toBeVisible()
  await expect(giftsSection.getByTestId('danmaku-gifts-count')).toHaveText('3')
  const giftRows = giftsList.getByTestId('danmaku-gift-row')
  await expect(giftRows).toHaveCount(3)
  await expect(giftsList.getByText('越权房间礼物')).toHaveCount(0)
  await expect(giftsList.getByText('无效数量礼物')).toHaveCount(0)
  await expect(giftsList.getByText('稳健醒目留言')).toHaveCount(0)

  // Gift with valid iconUrl renders the official original image.
  const okGiftRow = giftRows.filter({ hasText: '小花花' })
  await expect(okGiftRow).toContainText('×3')
  await expect(okGiftRow).not.toContainText('送礼观众甲')
  await expect(okGiftRow.locator('.danmaku-gift-sender')).toHaveCount(0)
  const okGiftImg = okGiftRow.locator('img.danmaku-gift-icon[alt="小花花"]')
  await expect(okGiftImg).toBeVisible()
  await expect.poll(() => okGiftImg.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(8)

  // Gift whose iconUrl fails to load removes the broken image and falls back to monochrome icon frame, keeping name + quantity.
  const brokenGiftRow = giftRows.filter({ hasText: '缺图测试礼' })
  await expect(brokenGiftRow).toContainText('缺图测试礼')
  await expect(brokenGiftRow).toContainText('×2')
  await expect(brokenGiftRow.locator('img.danmaku-gift-icon')).toHaveCount(0)
  await expect(brokenGiftRow.locator('.dd-gift-icon-frame.is-fallback')).toHaveCount(1)

  // Gift without iconUrl keeps name + quantity with monochrome fallback frame.
  const noIconGiftRow = giftRows.filter({ hasText: '粉丝团灯牌' })
  await expect(noIconGiftRow).toContainText('粉丝团灯牌')
  await expect(noIconGiftRow).toContainText('×1')
  await expect(noIconGiftRow.locator('img.danmaku-gift-icon')).toHaveCount(0)
  await expect(noIconGiftRow.locator('.dd-gift-icon-frame.is-fallback')).toHaveCount(1)

  // Switch to list mode: ordinary danmaku timeline has ONLY the 3 ordinary messages (no gifts, no SC).
  await page.getByRole('radio', { name: '列表', exact: true }).click()
  const timeline = page.getByRole('list', { name: '实时弹幕' })
  await expect(timeline.getByRole('listitem')).toHaveCount(3)
  await expect(timeline.locator('li[data-kind="gift"]')).toHaveCount(0)
  await expect(timeline.getByText('小花花')).toHaveCount(0)
  await expect(timeline.getByText('稳健醒目留言')).toHaveCount(0)

  // Enabling "显示发送者昵称" reveals gift sender in the gift section too without adding empty sender for senderless gifts.
  await page.getByText('弹幕设置', { exact: true }).click()
  const wallShowSender = page.getByRole('checkbox', { name: '显示发送者昵称' })
  await expect(wallShowSender).not.toBeChecked()
  await wallShowSender.check()
  await expect(okGiftRow).toContainText('送礼观众甲')
  await expect(noIconGiftRow.locator('.danmaku-gift-sender')).toHaveCount(0)

  // Filtering to gift-only room 1003 shows ordinary empty state, isolates room 1003 gift, and shows SC empty state.
  await roomsAside.getByRole('button', { name: /测试三台/ }).click()
  await expect(timeline).toContainText('这个房间暂未收到弹幕')
  await expect(giftsList.getByTestId('danmaku-gift-row')).toHaveCount(1)
  await expect(giftsList.getByTestId('danmaku-gift-row')).toContainText('粉丝团灯牌')
  const scSection = page.getByTestId('danmaku-superchat-section')
  await expect(scSection.getByTestId('danmaku-superchat-empty')).toBeVisible()

  // Clear filter: SC section & history modal keep deduplicated SC without any gifts.
  await page.getByRole('button', { name: '全部房间' }).click()
  const wallScStack = scSection.getByTestId('superchat-stack')
  await expect(wallScStack).toBeVisible()
  await expect(wallScStack).toContainText('醒目留言 · 1')
  await expect(wallScStack).toContainText('稳健醒目留言')
  await expect(scSection).not.toContainText('小花花')
  await expect(scSection).not.toContainText('粉丝团灯牌')
  await page.getByRole('button', { name: '醒目留言', exact: true }).click()
  const scDialog = page.getByRole('dialog', { name: '醒目留言' })
  await expect(scDialog.getByText('稳健醒目留言')).toHaveCount(1)
  await expect(scDialog).not.toContainText('小花花')
  await expect(scDialog).not.toContainText('粉丝团灯牌')
})

test('guard body colors are an opt-in persisted toggle: only current-room guard matters, independent of source RGB and medals, in watch and wall views', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const now = Date.now()
  const fixtureRooms = [
    { id: '1001', name: '测试一台', title: '一号台', live: true, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' },
    { id: '1002', name: '测试二台', title: '二号台', live: true, playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8' },
  ]
  const packet = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  const message = (n: number, roomId: string, text: string, extra: Record<string, unknown> = {}) =>
    ({ id: `body-${n}`, roomId, text, sender: `观众${n}`, occurredAt: now - 3000 + n * 100, ...extra })
  const sseBody = 'retry: 60000\n\n'
    + fixtureRooms.map(room => packet('room', { roomId: room.id, phase: 'joined' })).join('')
    + packet('danmaku-batch', [
      message(1, '1001', '舰长自选红色', { textColor: 0xff0000, guardLevel: 3 }),
      message(2, '1001', '舰长默认发言', { textColor: 0xffffff, guardLevel: 3 }),
      message(3, '1001', '提督晚上好', { guardLevel: 2 }),
      message(4, '1002', '总督来了', { guardLevel: 1 }),
      message(5, '1002', '他房粉丝牌正文', { textColor: 0xff0000, medal: { name: '他房', level: 21 } }),
      message(6, '1001', '非法字段正文', { textColor: 0x1000000, guardLevel: 9 }),
    ])
  // Fixture for this spec only; the guard palette is the --danmaku-guard-N tokens in danmaku-flow.css.
  const expected = {
    '舰长自选红色': 'rgb(105, 173, 255)',
    '舰长默认发言': 'rgb(105, 173, 255)',
    '提督晚上好': 'rgb(232, 146, 255)',
    '总督来了': 'rgb(255, 117, 106)',
  }
  const themed = ['他房粉丝牌正文', '非法字段正文']

  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms: fixtureRooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: sseBody }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))

  const bodyColor = (scope: Locator, text: string) => scope.getByText(text, { exact: true }).first()
    .evaluate(el => getComputedStyle(el).color)
  const flightBody = (scope: Locator, text: string) =>
    scope.locator('.danmaku-flight').filter({ hasText: text }).locator('.danmaku-flight-text')
  async function bodies(scope: Locator, kind: 'flow' | 'list') {
    const out: Record<string, string> = {}
    for (const text of [...Object.keys(expected), ...themed]) {
      await expect(scope.getByText(text, { exact: true }).first()).toBeAttached()
      out[text] = kind === 'flow'
        ? await flightBody(scope, text).evaluate(el => getComputedStyle(el).color)
        : await bodyColor(scope, text)
    }
    return out
  }

  // Wide tiles put the first rows on the HLS color bars instead of the letterbox.
  await page.setViewportSize({ width: 1920, height: 540 })
  // Watch view: default OFF, so every body keeps the inherited theme color.
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const overlay = page.getByTestId('video-danmaku-layer')
  const off = await bodies(overlay, 'flow')
  expect(new Set(Object.values(off)).size).toBe(1)
  await expect(overlay.locator('[data-body-color]')).toHaveCount(0)

  await page.getByTestId('sidebar-tab-danmaku').click()
  const toggle = page.getByRole('checkbox', { name: '弹幕字体颜色' })
  await expect(toggle).not.toBeChecked()
  const medal = page.getByRole('checkbox', { name: '显示粉丝牌' })
  await medal.check()
  await expect(overlay.locator('.danmaku-flight-medal')).toHaveText('他房 21')
  await expect(overlay.locator('[data-body-color]')).toHaveCount(0)
  await expect.poll(() => overlay.evaluate(layer => {
    const right = layer.getBoundingClientRect().right
    return [...layer.querySelectorAll('.danmaku-flight')].every(row => row.getBoundingClientRect().right < right)
  }), { timeout: 8000 }).toBe(true)
  await page.getByRole('button', { name: '暂停滚动', exact: true }).click()
  const original = await flightBody(overlay, '提督晚上好').elementHandle()
  await toggle.check()
  await expect.poll(() => bodies(overlay, 'flow')).toMatchObject({ ...expected, '他房粉丝牌正文': off['他房粉丝牌正文'], '非法字段正文': off['非法字段正文'] })
  await expect(overlay.locator('[data-body-color]')).toHaveCount(Object.keys(expected).length)
  expect(await original!.evaluate(el => el.isConnected)).toBe(true)
  await page.getByRole('button', { name: '继续滚动', exact: true }).click()
  await testInfo.attach('watch-guard-colors', { body: await page.screenshot(), contentType: 'image/png' })
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup') ?? '{}').guardColors)).toBe(true)

  // Toggle the real appearance control. Video and standalone scrolling use bright text in both modes.
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '浅色' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.reload()
  await expect.poll(() => bodies(overlay, 'flow')).toMatchObject(expected)
  await expect.poll(() => overlay.evaluate(layer => {
    const right = layer.getBoundingClientRect().right
    return [...layer.querySelectorAll('.danmaku-flight')].every(row => row.getBoundingClientRect().right < right)
  }), { timeout: 8000 }).toBe(true)
  await testInfo.attach('watch-guard-light', { body: await page.screenshot(), contentType: 'image/png' })

  await page.setViewportSize({ width: 1440, height: 1000 })
  const timeline = page.getByRole('list', { name: '实时弹幕' })
  for (const theme of ['light', 'dark']) {
    await page.goto('/?view=danmaku&mode=flow')
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
    const wallFlow = page.getByRole('region', { name: '滚动弹幕' })
    await expect.poll(() => bodies(wallFlow, 'flow')).toMatchObject({ ...expected, '他房粉丝牌正文': off['他房粉丝牌正文'] })
    await page.getByRole('radio', { name: '列表', exact: true }).click()
    const palette = theme === 'light' ? {
      '舰长自选红色': 'rgb(7, 90, 190)',
      '舰长默认发言': 'rgb(7, 90, 190)',
      '提督晚上好': 'rgb(146, 37, 166)',
      '总督来了': 'rgb(184, 32, 28)',
    } : expected
    await expect.poll(() => bodies(timeline, 'list')).toMatchObject(palette)
    await expect(timeline.locator('.danmaku-flight-medal')).toHaveText('他房 21')
    const listed = await bodies(timeline, 'list')
    expect(listed['他房粉丝牌正文']).toBe(listed['非法字段正文'])
    expect(Object.values(palette)).not.toContain(listed['他房粉丝牌正文'])
    // The room palette uses pastels for video. Verify the list adapts these labels as well.
    const roomInk = await timeline.locator('.danmaku-origin').evaluateAll(labels => {
      const ctx = document.createElement('canvas').getContext('2d')!
      return labels.map(label => {
        ctx.fillStyle = getComputedStyle(label).color
        ctx.fillRect(0, 0, 1, 1)
        return Math.max(...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
      })
    })
    expect(roomInk).toHaveLength(6)
    expect(roomInk.every(channel => theme === 'light' ? channel < 125 : channel > 180)).toBe(true)
    await testInfo.attach(`wall-${theme}`, { body: await page.screenshot(), contentType: 'image/png' })
    if (theme === 'light') await page.evaluate(() => localStorage.setItem('openvup-dd:theme', 'dark'))
  }

  await page.getByText('弹幕设置', { exact: true }).click()
  const wallToggle = page.getByRole('checkbox', { name: '弹幕字体颜色' })
  await expect(wallToggle).toBeChecked()
  await wallToggle.uncheck()
  await expect(timeline.locator('[data-body-color]')).toHaveCount(0)
  const wallOff = await bodies(timeline, 'list')
  expect(new Set(Object.values(wallOff)).size).toBe(1)
})

type ScPayload = {
  id: string
  roomId: string
  text: string
  amount: number
  occurredAt: number
  expiresAt?: number
  durationSec?: number
  timingUnavailable?: true
  durationUnknown?: true
}

test('preserves Super Chat expiry across replay and refresh and keeps unknown timing out of the stack until it is known', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  // Controllable clock: Date and timers start 60s before the fixed test instant, then pause there and
  // only move when the test advances them (runFor). Nothing follows real time.
  let nowMs = Date.UTC(2026, 11, 4, 12, 0, 0)
  await page.clock.install({ time: nowMs - 60_000 })
  await page.clock.pauseAt(nowMs)
  // After each push the component's 1s interval is driven once, so the displayed instant is nowMs + 1000.
  const shownAt = () => nowMs + 1000
  const tick = async () => {
    await page.clock.runFor(1000)
    nowMs += 1000
  }
  // Target scale from the card's inline style: the span has a 950ms CSS transition on its own (real) clock,
  // so computed style lags behind the frozen Date; the inline value is the one the app derived from it.
  const scaleOf = (id: string) => page.locator(`[data-testid="superchat-card"][data-sc-id="${id}"] .sc-card-progress > span`)
    .evaluate(el => new DOMMatrix((el as HTMLElement).style.transform).a)

  // Controllable EventSource: the page subscribes normally, the test pushes events and replays the log.
  const log: Array<{ name: string; data: unknown }> = []
  await page.exposeFunction('__mockSseLog', () => log)
  await page.addInitScript(() => {
    const instances: MockSource[] = []
    class MockSource extends EventTarget {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSED = 2
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSED = 2
      readyState = 1
      withCredentials = false
      onopen: ((event: Event) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      constructor(readonly url: string) {
        super()
        instances.push(this)
        void (async () => {
          const open = new Event('open')
          this.onopen?.(open)
          this.dispatchEvent(open)
          // A (re)connection replays everything the upstream already sent.
          const past = await (window as unknown as { __mockSseLog: () => Promise<Array<{ name: string; data: unknown }>> }).__mockSseLog()
          for (const item of past) this.emit(item.name, item.data)
        })()
      }
      emit(name: string, data: unknown) {
        if (this.readyState === 2) return
        const event = new MessageEvent(name, { data: JSON.stringify(data) })
        if (name === 'message') this.onmessage?.(event)
        this.dispatchEvent(event)
      }
      close() { this.readyState = 2 }
    }
    ;(window as unknown as { EventSource: unknown }).EventSource = MockSource
    ;(window as unknown as { __mockSseEmit: (name: string, data: unknown) => void }).__mockSseEmit =
      (name, data) => instances.forEach(instance => instance.emit(name, data))
  })

  await page.route('https://**/*', route => route.abort())
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: rooms } }))
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms: rooms } }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({ json: { maxLength: 20, packs: [] } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))

  const send = async (name: string, data: unknown) => {
    log.push({ name, data })
    await page.evaluate(([n, d]) => (window as unknown as { __mockSseEmit: (a: string, b: unknown) => void }).__mockSseEmit(n as string, d), [name, data] as const)
  }
  const sendSc = async (payload: ScPayload) => {
    await send('superchat', payload)
    await tick()
  }

  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  for (const room of rooms) await send('room', { roomId: room.id, phase: 'joined' })

  const stack = page.getByTestId('superchat-stack')
  const card = (id: string) => page.locator(`[data-testid="superchat-card"][data-sc-id="${id}"]`)
  const expandStack = async () => {
    const expand = stack.getByRole('button', { name: /展开/ })
    if (await expand.count()) await expand.click()
  }
  const progress = (id: string) => card(id).locator('.sc-card-progress > span')
  const openHistory = async () => {
    await page.getByRole('button', { name: '醒目留言', exact: true }).click()
    return page.getByRole('dialog', { name: '醒目留言' })
  }
  const historyCount = async (text: string) => {
    const dialog = await openHistory()
    const count = await dialog.getByText(text, { exact: true }).count()
    await page.keyboard.press('Escape')
    return count
  }

  // 1. Opened mid-way: start is the original instant, 3600s window, 2528s elapsed -> 17:52, 1072/3600 = 0.2978.
  const idA = 'sc:1001:full'
  const textA = '完整时间醒目留言'
  const startA = shownAt() - 2528_000
  const fullA: ScPayload = {
    id: idA, roomId: '1001', text: textA, amount: 100,
    occurredAt: startA, expiresAt: startA + 3600_000, durationSec: 3600,
  }
  await sendSc(fullA)
  await expect(card(idA)).toHaveCount(1)
  await expect(card(idA).locator('.sc-card-timer')).toHaveText('17:52')
  await expect.poll(() => scaleOf(idA)).toBeCloseTo(0.2978, 3)
  // Rendered bar settles on the target once the transition ends (tolerant range, not an instantaneous value).
  await expect.poll(() => progress(idA).evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a)).toBeCloseTo(0.2978, 1)
  await expect(card(idA)).toContainText(textA)
  expect(await historyCount(textA)).toBe(1)

  // 2. Same-ID replay on the live connection keeps the absolute deadline: one second later it is 17:51, never full.
  await sendSc(fullA)
  await expect(card(idA)).toHaveCount(1)
  await expect(card(idA).locator('.sc-card-timer')).toHaveText('17:51')
  const replayScale = await scaleOf(idA)
  expect(replayScale).toBeGreaterThan(0.29)
  expect(replayScale).toBeLessThan(0.2978)
  expect(await historyCount(textA)).toBe(1)

  // 3. A real refresh reconnects, replays the log and still counts from the absolute deadline.
  await page.reload()
  await page.clock.pauseAt(nowMs)
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  await tick()
  await expect(card(idA)).toHaveCount(1)
  const afterRefreshScale = await scaleOf(idA)
  expect(afterRefreshScale).toBeLessThan(0.2978)
  expect(afterRefreshScale).toBeGreaterThan(0.29)
  expect(await card(idA).locator('.sc-card-timer').textContent()).toMatch(/^17:(4\d|50)$/)
  expect(await historyCount(textA)).toBe(1)

  // 4. A different business ID: fully unknown timing goes to history only.
  const idB = 'sc:1002:unknown'
  const textB = '时间未知醒目留言'
  const baseB: ScPayload = { id: idB, roomId: '1002', text: textB, amount: 30, occurredAt: shownAt() - 5_000 }
  await sendSc({ ...baseB, timingUnavailable: true })
  await expect(card(idB)).toHaveCount(0)
  await expect(stack).toContainText('醒目留言 · 1')
  expect(await historyCount(textB)).toBe(1)

  // 5. Same ID later gets a remaining time but no known duration: card shows remaining, no progress bar.
  await sendSc({ ...baseB, durationUnknown: true, expiresAt: shownAt() + 90_000 })
  await expandStack()
  await expect(card(idB)).toHaveCount(1)
  await expect(card(idB).locator('.sc-card-timer')).toHaveText('1:30')
  await expect(card(idB).locator('.sc-card-progress')).toHaveCount(0)
  await expect(stack).toContainText('醒目留言 · 2')
  expect(await historyCount(textB)).toBe(1)

  // 6. Complete start/end arrives: progress is restored (60s of 300s elapsed -> 240s left, 0.8).
  const startB = shownAt() - 60_000
  const fullB: ScPayload = { ...baseB, occurredAt: startB, durationSec: 300, expiresAt: startB + 300_000 }
  await sendSc(fullB)
  await expandStack()
  await expect(card(idB).locator('.sc-card-timer')).toHaveText('4:00')
  await expect.poll(() => scaleOf(idB)).toBeCloseTo(0.8, 3)
  await expect.poll(() => progress(idB).evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a)).toBeCloseTo(0.8, 1)
  expect(await historyCount(textB)).toBe(1)

  // 7. A late unknown packet must not overwrite the complete card (timer, progress, text).
  await sendSc({ ...baseB, timingUnavailable: true })
  await sendSc({ ...baseB, durationUnknown: true, expiresAt: shownAt() + 900_000 })
  await expandStack()
  await expect(card(idB)).toHaveCount(1)
  await expect(card(idB).locator('.sc-card-timer')).toHaveText('3:58')
  await expect(progress(idB)).toHaveCount(1)
  const keptScale = await scaleOf(idB)
  expect(keptScale).toBeGreaterThan(0.77)
  expect(keptScale).toBeLessThan(0.8)
  expect(await historyCount(textB)).toBe(1)

  // 8. A correction that is already expired removes the card; history keeps one entry and replays do not recount.
  const expired: ScPayload = { ...fullB, expiresAt: shownAt() - 1_000 }
  await sendSc(expired)
  await expect(card(idB)).toHaveCount(0)
  await expect(card(idA)).toHaveCount(1)
  await expect(stack).toContainText('醒目留言 · 1')
  await sendSc(expired)
  await sendSc({ ...baseB, timingUnavailable: true })
  await expect(card(idB)).toHaveCount(0)
  await expect(stack).toContainText('醒目留言 · 1')
  expect(await historyCount(textB)).toBe(1)
  expect(await historyCount(textA)).toBe(1)
})

test('composer feedback auto-dismisses on success and rejection, and routing follows the selected mode', async ({ page }) => {
  await page.clock.install()
  const sent: BridgeSendPayload[] = []
  let failNext = false
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    if (failNext) return { ok: false, code: 'muted', error: '该房间已禁言' }
    return { ok: true, messageId: String(sent.length) }
  })

  const composer = await openComposer(page)
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const sendBtn = composer.getByRole('button', { name: '发送', exact: true })
  const roomSelect = composer.getByRole('combobox', { name: '目标直播间' })
  const followMode = page.getByRole('complementary', { name: '观看控制面板' })
    .getByRole('radiogroup', { name: '默认发送目标' })
  const followClicked = followMode.getByRole('radio', { name: '跟随点选房间' })
  const followMain = followMode.getByRole('radio', { name: '跟随主焦点' })
  await expect(composer.getByRole('combobox')).toHaveCount(1)

  const feedback = composer.getByTestId('composer-status')
  await input.fill('测试自动消失')
  await sendBtn.click()
  await expect(feedback).toContainText('已发往「测试一台」')
  await page.clock.fastForward(3_100)
  await expect(feedback).toHaveCount(0)

  failNext = true
  const rejectedDraft = '测试拒绝后保留草稿'
  await input.fill(rejectedDraft)
  await sendBtn.click()
  await expect(feedback).toContainText('禁言')
  await page.clock.fastForward(3_100)
  await expect(feedback).toHaveCount(0)
  await expect(input).toHaveValue(rejectedDraft)
  failNext = false

  // 2. Pin room 1001 as main, then click room 1002 tile -> default ('跟随点选房间') targets 1002.
  const tile1 = page.getByRole('article', { name: '测试一台', exact: true })
  const tile2 = page.getByRole('article', { name: '测试二台', exact: true })
  await tile1.getByRole('button', { name: '放大 测试一台' }).click()
  await tile2.getByRole('button', { name: '选择 测试二台' }).click()
  const danmakuTab = page.getByTestId('sidebar-tab-danmaku')
  await danmakuTab.click()
  await expect(followClicked).toBeChecked()
  await expect(roomSelect).toHaveAttribute('data-value', '1002')

  // Switching follow mode to '跟随主焦点' targets pinned main 1001.
  await followMain.click()
  await expect(roomSelect).toHaveAttribute('data-value', '1001')
  await tile2.getByRole('button', { name: '工坊检视 测试二台' }).click()
  await expect(roomSelect).toHaveAttribute('data-value', '1002')
  // Leave Studio without dismissing the open composer (Escape closes it first).
  await page.getByTestId('topbar-studio-btn').click()
  await expect(page.getByTestId('studio-topbar')).toHaveCount(0)
  await expect(roomSelect).toHaveAttribute('data-value', '1001')

  // Even after toggling the default, a manual selection wins over the main room.
  await danmakuTab.click()
  await choose(roomSelect, '1002')
  await followClicked.click()
  await followMain.click()
  await expect(roomSelect).toHaveAttribute('data-value', '1002')
  await input.fill('测试指定发送房间')
  await sendBtn.click()
  await expect.poll(() => sent.at(-1)?.roomId).toBe('1002')

  await composer.getByRole('button', { name: '收起发送弹幕面板' }).click()
  await expect(composer).toHaveCount(0)
  await followClicked.click()
  await expect(followClicked).toBeChecked()
  await followMain.click()
  await page.reload()
  await danmakuTab.click()
  await expect(followMain).toBeChecked()
  expect(serverPosts).toHaveLength(0)
})

test('per-room wheels run concurrently with live line editing and manual send in another room', async ({ page }) => {
  const sent: BridgeSendPayload[] = []
  const serverPosts = await trackServerDanmakuPosts(page)
  await installMockBridge(page, payload => {
    sent.push(payload)
    return { ok: true, messageId: String(sent.length) }
  })

  const composer = await openComposer(page)
  const roomSelect = composer.getByRole('combobox', { name: '目标直播间' })
  const input = composer.getByRole('textbox', { name: '发送弹幕内容' })
  const sendBtn = composer.getByRole('button', { name: '发送', exact: true })

  await composer.getByRole('button', { name: '打开独轮车' }).click()
  const wheel = composer.getByTestId('wheel-panel')
  const wheelBox = wheel.getByRole('textbox', { name: '独轮车弹幕词库' })
  const intervalInput = wheel.getByRole('spinbutton', { name: '独轮车基础间隔' })
  const jitterSelect = wheel.getByRole('combobox', { name: '独轮车随机抖动' })

  // Start wheel in room 1001 with 3s interval, 0 jitter.
  await choose(roomSelect, '1001')
  await fillWheelLines(wheel, 'A首句')
  await intervalInput.fill('3')
  await choose(jitterSelect, '0')
  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect.poll(() => sent.some(item => item.roomId === '1001' && item.text.startsWith('A首句'))).toBe(true)

  // Edit room 1001 wheel lines while it is running -> next turn uses edited text.
  await wheel.getByTestId('wheel-subtab-bank').click()
  await expect(wheelBox).toBeEnabled()
  await wheelBox.fill('A改写后')

  // Switch to room 1002: independent draft, manual send works while room 1001 wheel is active.
  await choose(roomSelect, '1002')
  await expect(wheelBox).not.toHaveValue('A改写后')
  await input.fill('B手动弹幕')
  await sendBtn.click()
  await expect.poll(() => sent.some(item => item.roomId === '1002' && item.text === 'B手动弹幕')).toBe(true)

  // Start a second independent wheel in room 1002 concurrently.
  await fillWheelLines(wheel, 'B独轮车')
  await intervalInput.fill('3')
  await choose(jitterSelect, '0')
  await wheel.getByRole('button', { name: '启动独轮车' }).click()
  await expect.poll(() => sent.some(item => item.roomId === '1002' && item.text.startsWith('B独轮车'))).toBe(true)
  await expect(wheel.getByTestId('wheel-job-1001')).toBeVisible()
  await expect(wheel.getByTestId('wheel-job-1002')).toBeVisible()

  // Wait for room 1001's next turn to pick up the live-edited line.
  await expect.poll(() => sent.some(item => item.roomId === '1001' && item.text.startsWith('A改写后')), { timeout: 6_000 }).toBe(true)

  // Stop both jobs cleanly.
  await wheel.getByRole('button', { name: '停止 测试一台 独轮车' }).click()
  await wheel.getByRole('button', { name: '停止 测试二台 独轮车' }).click()
  expect(serverPosts).toHaveLength(0)
})
