import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import type { FeedbackReportPayload } from '../src/feedback.ts'

const endpoint = 'https://vr287.com/api/openvup-feedback/v1/reports'
const statusURL = 'https://openvup.app/feedback/'
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const saved = { id: 'a3048234-52c9-49c8-bf68-0f32f4f87970', receivedAt: '2026-12-05T03:00:00Z' }

test.afterEach(async ({ page }) => {
  expect(await page.pageErrors()).toEqual([])
})

test.beforeEach(async ({ page }) => {
  await page.route(/^(?!http:\/\/127\.0\.0\.1:4173\/+)https?:\/\//, route => route.abort())
})

function progressCodeFor(requestId: string) {
  return `DD-${createHash('sha256').update(`openvup.app/feedback/dd/v1/${requestId.toLowerCase()}`).digest('hex')}`
}

async function paste(editor: Locator, plain: string, html = '') {
  await editor.evaluate((element, { plain, html }) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', plain)
    if (html) clipboardData.setData('text/html', html)
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  }, { plain, html })
}

async function openFeedbackFromMenu(page: Page) {
  await page.getByRole('button', { name: '更多功能与帮助' }).click()
  await page.getByRole('menuitem', { name: '提交问题反馈' }).click()
}

test('feedback accepts rich Bilibili content and retries with the same receipt key', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'openvupDDFeedbackEnvironment', {
      value: { client: 'desktop', version: '0.1.2', os: 'macos', arch: 'aarch64' },
    })
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async (text: string) => document.body.setAttribute('data-test-clipboard', text),
    })
  })
  const attempts: FeedbackReportPayload[] = []
  let finishFirstAttempt!: () => void
  const firstResponse = new Promise<void>(resolve => { finishFirstAttempt = resolve })
  await page.route(endpoint, async route => {
    attempts.push(route.request().postDataJSON())
    if (attempts.length === 1) {
      await firstResponse
      await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    } else {
      await route.fulfill({ status: 200, json: { ...saved, code: 'untrusted response code' } })
    }
  })
  await page.goto('/')
  const trigger = page.getByRole('button', { name: '反馈', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '反馈' })
  await expect(dialog.getByTestId('feedback-env-preview')).toContainText('0.1.2')
  await expect(dialog.getByTestId('feedback-env-preview')).toContainText('vr287.com')
  await expect(dialog.getByRole('link', { name: '网页反馈页' })).toHaveAttribute('href', 'https://vr287.com/openvup-app/DD/feedback')
  await dialog.getByLabel('标题', { exact: true }).fill('直播画面卡住')
  const editor = dialog.getByRole('textbox', { name: '反馈内容' })
  await editor.focus()
  await paste(editor, 'https://example.com/watch')
  await expect(dialog.getByTestId('feedback-editor-notice')).toBeVisible()
  await expect(editor).not.toContainText('example.com')
  await paste(editor, '伪装链接', '<a href="https://example.com/">伪装链接</a>')
  await expect(editor).not.toContainText('伪装链接')
  await paste(editor, 'B 站直播间 https://live.bilibili.com/287')
  await expect(editor).toContainText('https://live.bilibili.com/287')
  await paste(editor, '复现 直播间', '<p><strong>复现</strong> <a href="https://live.bilibili.com/287"><em>直播间</em></a></p>')
  await expect(editor.locator('strong')).toHaveText('复现')
  await expect(editor.locator('a')).toHaveAttribute('href', 'https://live.bilibili.com/287')
  await dialog.getByRole('button', { name: '提交反馈', exact: true }).click()
  try {
    await expect.poll(() => attempts.length).toBe(1)
    const pendingForm = dialog.locator('form')
    await expect.poll(() => pendingForm.evaluate(form => form instanceof HTMLFormElement && form.inert)).toBe(true)
    await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog.getByRole('status')).toHaveText('提交中…')
  } finally {
    finishFirstAttempt()
  }
  await expect(dialog.getByTestId('feedback-error')).toBeVisible()
  await expect(dialog.getByTestId('feedback-progress-code')).toHaveCount(0)
  await expect(editor).toContainText('复现')
  const retry = dialog.getByRole('button', { name: '重试提交', exact: true })
  await expect(retry).toBeFocused()
  await retry.click()
  await expect(dialog.getByTestId('feedback-receipt')).toContainText(saved.id)
  expect(attempts).toHaveLength(2)
  expect(attempts[0]).toEqual(attempts[1])
  expect(attempts[0].environment).toEqual({ client: 'desktop', version: '0.1.2', os: 'macos', arch: 'aarch64' })
  expect(attempts[1]).not.toHaveProperty('code')
  const code = progressCodeFor(attempts[1].requestId)
  await expect(dialog.getByTestId('feedback-progress-code')).toHaveText(code)
  await expect(dialog.getByTestId('feedback-receipt')).not.toContainText('untrusted response code')
  await expect(dialog.getByTestId('feedback-receipt')).toContainText('同步')
  const progressLink = dialog.getByRole('link', { name: '查询反馈进度' })
  await expect(progressLink).toHaveAttribute('href', statusURL)
  await expect(progressLink).toHaveAttribute('rel', 'noopener noreferrer')
  expect(code).not.toBe(progressCodeFor(saved.id))
  await dialog.getByRole('button', { name: '复制进度码' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-test-clipboard', code)
  await expect(dialog.getByText('已复制进度码', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '完成', exact: true }).click()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await expect(dialog.getByLabel('标题', { exact: true })).toBeFocused()
  await expect(dialog.getByTestId('feedback-progress-code')).toHaveCount(0)
})

test('browser supplies its version and allows opting out for a rating', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await page.addInitScript(() => {
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined })
  })
  const attempts: FeedbackReportPayload[] = []
  await page.route(endpoint, async route => {
    attempts.push(route.request().postDataJSON())
    await route.fulfill({ status: 201, json: saved })
  })
  await page.goto('/')
  await openFeedbackFromMenu(page)
  const dialog = page.getByRole('dialog', { name: '反馈' })
  await expect(dialog.getByTestId('feedback-env-preview')).toContainText(version)
  await dialog.getByText('使用评价', { exact: true }).click()
  await dialog.getByRole('radio', { name: '4 星' }).click()
  await dialog.getByRole('checkbox', { name: '附带版本与基础环境信息' }).uncheck()
  await dialog.getByRole('button', { name: '提交反馈', exact: true }).click()
  await expect(dialog.getByTestId('feedback-receipt')).toBeVisible()
  expect(attempts[0]).toMatchObject({ product: 'DD', kind: 'review', rating: 4, body: [] })
  expect(attempts[0]).not.toHaveProperty('environment')
  const code = dialog.getByTestId('feedback-progress-code')
  await expect(code).toHaveText(progressCodeFor(attempts[0].requestId))
  expect(await code.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
  await expect(dialog.getByRole('heading', { name: '反馈已提交' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(dialog.getByRole('link', { name: '查询反馈进度' })).toBeFocused()
  expect(await page.evaluate(value => [localStorage, sessionStorage]
    .some(storage => JSON.stringify(storage).includes(value)), progressCodeFor(attempts[0].requestId))).toBe(false)
})

test('lost receipt, edit and undo reuse the request ID, then a confirmed conflict rotates it', async ({ page }) => {
  const attempts: FeedbackReportPayload[] = []
  await page.route(endpoint, async route => {
    attempts.push(route.request().postDataJSON())
    if (attempts.length === 1) return route.abort('failed')
    if (attempts.length === 2) return route.fulfill({ status: 409, json: { error: 'request_conflict' } })
    await route.fulfill({ status: 201, json: saved })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '反馈', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '反馈' })
  const title = dialog.getByLabel('标题', { exact: true })
  await title.fill('反馈重试')
  await dialog.getByRole('textbox', { name: '反馈内容' }).fill('重试时保留反馈正文')
  const submit = dialog.locator('button[type="submit"]')
  await submit.click()
  await expect(dialog.getByTestId('feedback-error')).toContainText('网络连接失败')
  await title.fill('重新编辑')
  await title.fill('反馈重试')
  await submit.click()
  await expect(dialog.getByTestId('feedback-error')).toContainText('提交编号已用于其他反馈')
  await expect(title).toHaveValue('反馈重试')
  expect(attempts[1]).toEqual(attempts[0])
  await submit.click()
  await expect(dialog.getByTestId('feedback-receipt')).toContainText(saved.id)
  expect(attempts).toHaveLength(3)
  expect(attempts[2].requestId).not.toBe(attempts[1].requestId)
  expect(attempts[2]).toEqual({ ...attempts[1], requestId: attempts[2].requestId })
  await expect(dialog.getByTestId('feedback-progress-code')).toHaveText(progressCodeFor(attempts[2].requestId))
})

for (const missing of ['secure random', 'digest'] as const) {
  test(`feedback keeps the old receipt without ${missing} in a narrow viewport`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 })
    await page.addInitScript(unavailable => {
      const methods = unavailable === 'secure random' ? ['randomUUID', 'getRandomValues'] : ['subtle']
      for (const method of methods) {
        Object.defineProperty(globalThis.crypto, method, { value: undefined })
      }
    }, missing)
    await page.route(endpoint, route => route.fulfill({ status: 201, json: saved }))
    await page.goto('/')
    await openFeedbackFromMenu(page)
    const dialog = page.getByRole('dialog', { name: '反馈' })
    await dialog.getByLabel('标题', { exact: true }).fill('反馈回执')
    await dialog.getByRole('textbox', { name: '反馈内容' }).fill('这里是测试内容')
    await dialog.getByRole('button', { name: '提交反馈', exact: true }).click()
    await expect(dialog.getByTestId('feedback-receipt')).toContainText(saved.id)
    await expect(dialog.getByRole('heading', { name: '反馈已提交' })).toBeFocused()
    await expect(dialog.getByTestId('feedback-progress-code')).toHaveCount(0)
    await expect(dialog.getByRole('link', { name: '查询反馈进度' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('button', { name: '更多功能与帮助' })).toBeFocused()
  })
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`feedback receipt fades intact and a new draft starts clean (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await page.route(endpoint, route => route.fulfill({ status: 201, json: saved }))
    await page.goto('/')
    const opener = page.getByRole('button', { name: '反馈', exact: true })
    const dialog = page.getByRole('dialog', { name: '反馈' })
    await opener.click()
    await dialog.getByLabel('标题', { exact: true }).fill('回执测试')
    await dialog.getByRole('textbox', { name: '反馈内容' }).fill('虚构问题')
    await dialog.getByRole('button', { name: '提交反馈', exact: true }).click()
    await expect(dialog.getByTestId('feedback-receipt')).toContainText(saved.id)
    await expect(dialog).toHaveCSS('opacity', '1')
    const frames = await dialog.getByRole('button', { name: '完成', exact: true }).evaluate(async button => {
      const el = button.closest('[role="dialog"]')!
      const content = el.textContent
      ;(button as HTMLButtonElement).click()
      const frames = []
      while (el.isConnected && frames.length < 2) {
        await new Promise(requestAnimationFrame)
        if (el.isConnected && el.hasAttribute('inert')) frames.push(el.textContent === content && !el.querySelector('form'))
      }
      return frames
    })
    if (reducedMotion === 'no-preference') expect(frames.length).toBeGreaterThan(0)
    expect(frames.every(Boolean)).toBe(true)
    await expect(opener).toBeFocused()
    await opener.click()
    await expect(dialog.getByLabel('标题', { exact: true })).toHaveValue('')
    await expect(dialog.getByTestId('feedback-receipt')).toHaveCount(0)
  })
}
