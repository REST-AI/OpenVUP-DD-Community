import { expect, test } from '@playwright/test'

test('shows selected entries in the focused room and clears them when focus changes', async ({ page }) => {
  const trackedUid = '9007199254740993'
  await page.clock.install()
  await page.addInitScript(uid => {
    localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ highlightUids: [uid] }))
    const streams: EventSource[] = []
    const Original = window.EventSource
    window.EventSource = class extends Original {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        if (this.url.includes('/api/dd/live/entries?')) streams.push(this)
      }
    }
    Object.assign(window, { entryTestStreams: streams })
  }, trackedUid)

  const rooms = [
    { id: '1001', name: '测试一台', title: '一号台', live: true, ownerUid: '10101' },
    { id: '1002', name: '测试二台', title: '二号台', live: true, ownerUid: '20202' },
  ]
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/entries?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))

  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const notices = page.getByRole('status', { name: '进房提醒' })
  const streamUrls = () => page.evaluate(() =>
    (window as unknown as { entryTestStreams: EventSource[] }).entryTestStreams.map(stream => stream.url),
  )
  const emit = (index: number, roomId: string, uid: string, sender?: string) => page.evaluate(
    payload => {
      const streams = (window as unknown as { entryTestStreams: EventSource[] }).entryTestStreams
      streams[payload.index].dispatchEvent(new MessageEvent('room-entry', { data: JSON.stringify(payload) }))
    },
    { index, roomId, uid, sender },
  )

  await expect.poll(async () => (await streamUrls()).length).toBe(1)
  const first = new URL((await streamUrls())[0])
  expect(first.searchParams.get('rooms')).toBe('1001')
  expect(first.searchParams.get('uids')?.split(',')).toEqual(['10101', trackedUid])
  await emit(0, '1001', '10101', '主播甲')
  await emit(0, '1001', trackedUid, '指定观众')
  await emit(0, '1001', '88888', '其他观众')
  await emit(0, '1002', trackedUid, '未聚焦观众')
  await expect(notices).toContainText('主播 · 主播甲 进入直播间')
  await expect(notices).toContainText('指定观众 进入直播间')
  await expect(notices).not.toContainText('其他观众')
  await expect(notices).not.toContainText('未聚焦观众')

  await page.getByRole('button', { name: '选择 测试二台' }).click()
  await expect.poll(async () => (await streamUrls()).length).toBe(2)
  const second = new URL((await streamUrls())[1])
  expect(second.searchParams.get('rooms')).toBe('1002')
  expect(second.searchParams.get('uids')?.split(',')).toEqual(['20202', trackedUid])
  await expect(notices).toBeEmpty()
  await emit(0, '1001', trackedUid, '过期订阅')
  await expect(notices).toBeEmpty()
  await emit(1, '1002', '20202')
  await expect(notices).toContainText('主播 · 测试二台 进入直播间')
  await page.clock.runFor(5001)
  await expect(notices).toBeEmpty()
})
