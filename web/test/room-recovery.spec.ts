import { expect, test } from '@playwright/test'

test('room recovery counts only joined rooms across watch, Studio, machine and classic wall', async ({ context, page }) => {
  const rooms = Array.from({ length: 5 }, (_, i) => ({
    id: String(1001 + i), name: `测试台${i + 1}`, title: '', live: true,
    playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
  }))
  await context.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await context.route('**/api/dd/live/{channels,directory}*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')?.split(',')
    return route.fulfill({ json: { rooms: ids ? rooms.filter(room => ids.includes(room.id)) : rooms.slice(0, 4) } })
  })
  await context.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await context.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  const retries: string[] = []
  await context.route('**/api/dd/live/retry?*', route => {
    const request = route.request()
    retries.push([request.method(), new URL(request.url()).searchParams.get('room'), request.headers()['x-dd-retry']].join(' '))
    return route.fulfill({ status: 204 })
  })
  await context.addInitScript(() => {
    class Events extends EventTarget {
      static CLOSED = 2
      readyState = 1
      onopen?: () => void
      onerror?: () => void
      close() { this.readyState = 2 }
      constructor(path: string) {
        super()
        const url = new URL(path, location.href)
        const ids = url.searchParams.get('rooms')?.split(',') ?? []
        if (!/\/(feed|engine\/stream)$/.test(url.pathname)) return
        const send = (data: unknown) => this.dispatchEvent(new MessageEvent('room', { data: JSON.stringify(data) }))
        queueMicrotask(() => {
          this.onopen?.()
          for (const roomId of ids) {
            send(roomId === '1004'
              ? { roomId, phase:'retrying', limited:true, retryId:'attempt', reason:'请求受限' }
              : { roomId, phase:'joined' })
          }
        })
        window.addEventListener('fixture-state', event => {
          if (this.readyState === Events.CLOSED) return
          const state = (event as CustomEvent).detail
          if (state === 'disconnect') this.onerror?.()
          else send(state)
        })
      }
    }
    Object.defineProperty(window, 'EventSource', { value: Events })
  })
  const wall = await context.newPage()
  await wall.goto('/?view=danmaku&rooms=1001,1002,1003,1004&follow=0')
  const summary = wall.getByTestId('events-status-line')
  await expect(summary).toContainText('3 / 4 路已连接 · 1 路受限')
  const last = wall.locator('[data-testid=dd-matrix-room][data-room-id="1004"]')
  await expect(last).toContainText('受限 · 0 条')
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByTestId('sidebar-tab-danmaku').click()
  const main = page.getByTestId('danmaku-connections')
  await expect(main).toContainText('3 / 4 路已连接 · 1 路受限')
  await page.getByRole('button', { name: '工坊检视 测试台4' }).click()
  const studio = page.getByTestId('studio-inspector')
  await expect(studio).toContainText('受限')
  await last.getByRole('button', { name: '重试 测试台4 的弹幕连接' }).click()
  await expect.poll(() => retries).toEqual(['POST 1004 attempt'])
  for (const target of [wall, page]) {
    await target.evaluate(() => window.dispatchEvent(new CustomEvent('fixture-state', { detail:{roomId:'1004',phase:'joined'} })))
  }
  await expect(summary).toContainText('4 / 4 路已连接')
  await expect(studio).toContainText('已连接')
  await expect(last.getByRole('button', { name: /重试/ })).toHaveCount(0)
  await wall.evaluate(() => window.dispatchEvent(new CustomEvent('fixture-state', { detail:'disconnect' })))
  await expect(summary).toContainText('0 / 4 路已连接')
  await wall.getByTestId('switch-to-classic-wall-btn').click()
  await expect(wall.getByText(/3 \/ 4 路已连接 · 1 路受限 · 0 路收到弹幕/)).toBeVisible()
  await wall.goto('/?view=danmaku&rooms=1001,1002,1003,1004,1005&follow=0')
  await expect(summary).toContainText('4 / 5 路已连接 · 1 路受限')
})
