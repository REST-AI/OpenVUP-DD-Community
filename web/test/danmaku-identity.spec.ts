import { expect, test } from '@playwright/test'

test('medal and color controls sync between Studio and the event machine without changing other rooms', async ({ context, page }, testInfo) => {
  const rooms = [
    { id: '9001', name: '一号房', title: '', live: true, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' },
    { id: '9002', name: '二号房', title: '', live: true, playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8' },
  ]
  const comment = {
    seq: 1, id: 'evt:1', roomId: '9001', roomSessionId: 's1', occurredAt: Date.now(), kind: 'danmaku',
    tier: 'C', isPaid: false, amountRmb: 0, sender: '观众', senderUid: '1234', text: '本房舰长发言',
    textColor: 0xffffff, guardLevel: 3, medal: { name: '小花', level: 23 },
  }
  const admiral = { ...comment, seq: 2, id: 'evt:2', text: '提督 · 晚上好', guardLevel: 2, medal: undefined, textColor: 0xff0000 }
  const governor = { ...comment, seq: 3, id: 'evt:3', text: '总督 · 再来一首', guardLevel: 1, medal: undefined, textColor: 0x00ff55 }
  const fan = { ...comment, seq: 4, id: 'evt:4', text: '戴牌观众发言', guardLevel: undefined, textColor: 0xff0000 }
  const viewer = { ...fan, seq: 5, id: 'evt:5', text: '普通观众发言', medal: undefined, textColor: undefined }
  const gift = { ...comment, seq: 6, id: 'evt:6', text: '送出礼物', kind: 'gift', amountRmb: 10, isPaid: true }
  const snapshot = {
    latestSeq: 6, recentByRoom: { '9001': [gift, viewer, fan, governor, admiral, comment] }, recentHighValue: [],
    energy: {}, markers: [], states: {},
  }
  await context.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local' } }))
  await context.route('**/api/dd/live/{channels,directory}*', route => route.fulfill({ json: { rooms } }))
  await context.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await context.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await context.route('**/api/dd/live/{feed,entries}?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await context.route('**/api/dd/live/engine/stream?*', route => route.fulfill({
    contentType: 'text/event-stream', body: `retry: 60000\n\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
  }))
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '工坊检视 一号房' }).click()
  const studio = page.getByTestId('studio-inspector')
  const sub = await context.newPage()
  await sub.goto('/?view=danmaku&rooms=9001&follow=0')
  const machine = sub.getByTestId('dd-event-machine')
  for (const panel of [studio, machine]) {
    await expect(panel.getByText(comment.text)).toBeAttached()
    await expect(panel.locator('[data-body-color], .danmaku-flight-medal')).toHaveCount(0)
  }
  await machine.getByRole('checkbox', { name: '显示粉丝牌' }).check()
  await expect(studio.getByText('小花 23')).toHaveCount(2)
  await expect(studio.locator('[data-body-color]')).toHaveCount(0)
  await studio.getByRole('checkbox', { name: '弹幕字体颜色' }).check()
  async function verifyTheme(theme: 'dark' | 'light') {
    const [red, violet, blue] = theme === 'dark'
      ? ['rgb(255, 117, 106)', 'rgb(232, 146, 255)', 'rgb(105, 173, 255)']
      : ['rgb(184, 32, 28)', 'rgb(146, 37, 166)', 'rgb(7, 90, 190)']
    for (const panel of [studio, machine]) {
      await expect(panel.getByRole('checkbox', { name: '弹幕字体颜色' })).toBeChecked()
      await expect(panel.getByText(governor.text)).toHaveCSS('color', red)
      await expect(panel.getByText(admiral.text)).toHaveCSS('color', violet)
      await expect(panel.getByText(comment.text)).toHaveCSS('color', blue)
      const plain = await panel.getByText(viewer.text).evaluate(el => getComputedStyle(el).color)
      await expect(panel.getByText(fan.text)).toHaveCSS('color', plain)
      expect([red, violet, blue]).not.toContain(plain)
      await expect(panel.locator('[data-body-color]')).toHaveCount(3)
      await expect(panel.getByText(gift.text)).not.toHaveAttribute('data-body-color', 'true')
      await expect(panel.getByText('小花 23')).toHaveCount(2)
    }
    await testInfo.attach(`studio-${theme}`, { body: await studio.screenshot(), contentType: 'image/png' })
    await testInfo.attach(`machine-${theme}`, { body: await sub.screenshot(), contentType: 'image/png' })
  }
  await verifyTheme('dark')
  await page.keyboard.press('Escape')
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '浅色' }).click()
  await expect(sub.locator('html')).toHaveAttribute('data-theme', 'light')
  await page.getByRole('button', { name: '工坊检视 一号房' }).click()
  await verifyTheme('light')
  await sub.reload()
  await expect(machine.getByText(comment.text)).toHaveCSS('color', 'rgb(7, 90, 190)')
  await machine.getByRole('checkbox', { name: '弹幕字体颜色' }).uncheck()
  await expect(studio.locator('[data-body-color]')).toHaveCount(0)
  await expect(studio.getByText('小花 23')).toHaveCount(2)
  const saved = await sub.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:danmaku-setup')!))
  expect(saved.guardColors).toBe(false)
  expect(saved.showMedal).toBe(false)
  expect(saved.roomOverrides['9001']).toMatchObject({ guardColors: false, showMedal: true })
  expect(saved.roomOverrides['9002']).toBeUndefined()
})
