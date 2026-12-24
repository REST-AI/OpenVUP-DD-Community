import { expect, test } from '@playwright/test'

type RegisteredWebMcpTool = {
  name: string
  execute: (input: unknown, context?: { signal?: AbortSignal }) => unknown | Promise<unknown>
}

declare global {
  interface Window {
    __ddWebMcpTools?: Record<string, RegisteredWebMcpTool>
  }
}

async function installWebMcpShim(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const tools: Record<string, RegisteredWebMcpTool> = {}
    window.__ddWebMcpTools = tools
    Object.defineProperty(document, 'modelContext', {
      configurable: true,
      value: {
        registerTool(tool: RegisteredWebMcpTool) {
          tools[tool.name] = tool
          return Promise.resolve()
        },
        getTools() {
          return Promise.resolve(Object.values(tools))
        },
        executeTool(name: string, input: unknown) {
          const tool = tools[name]
          if (!tool) return Promise.reject(new Error(`Missing tool ${name}`))
          return Promise.resolve(tool.execute(input))
        },
      },
    })
  })
}

test('AnchorPicker SDK Combobox supports initial focus, CDP Chinese IME, virtual focus, More/retry, raw URL Enter, and one-action-per-Escape', async ({ page }) => {
  const searchedQueries: string[] = []
  let retryFailures = 1

  await page.route('**/api/dd/live/setup', route => route.fulfill({ status: 401, json: { loginUrl: 'https://openvup.app/login/' } }))
  await page.route('**/api/dd/live/search?*', route => {
    const url = new URL(route.request().url())
    const q = url.searchParams.get('q') ?? ''
    const pageParam = url.searchParams.get('page') ?? '1'
    searchedQueries.push(`${q}:${pageParam}`)

    if (q === '重试主播') {
      if (retryFailures > 0) {
        retryFailures -= 1
        return route.fulfill({ status: 503, json: { error: 'upstream unavailable' } })
      }
      return route.fulfill({
        json: {
          hasMore: false,
          anchors: [{ id: '888001', name: '重试主播一号', title: '杂谈回', live: true, popularity: 3200 }],
        },
      })
    }

    if (q === '枝堇') {
      return route.fulfill({
        json: pageParam === '1'
          ? {
            hasMore: true,
            anchors: [
              { id: '123', name: '枝堇二号', title: '歌回', live: true, popularity: 80 },
              { id: '1727076670', name: '枝堇Sumire', title: '游戏直播', live: true, popularity: 16_786 },
            ],
          }
          : {
            hasMore: false,
            anchors: [{ id: '125', name: '枝堇未开播', title: '', live: false, popularity: null }],
          },
      })
    }

    return route.fulfill({ json: { hasMore: false, anchors: [] } })
  })

  await page.goto('/?samples=3')
  const addTrigger = page.getByRole('button', { name: '添加直播源', exact: true })
  await addTrigger.click()

  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  const search = dialog.getByRole('combobox', { name: '直播源地址' })
  await expect(search).toBeFocused()
  await expect(search).toHaveAttribute('aria-autocomplete', 'list')

  // Chinese IME composition via CDP: composing preedit text must not trigger premature remote searches.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'zhijin', selectionStart: 6, selectionEnd: 6 })
  await page.waitForTimeout(260)
  expect(searchedQueries).toEqual([])

  // Commit Chinese characters and verify search + inline listbox open with ARIA wiring.
  await cdp.send('Input.insertText', { text: '枝堇' })
  await expect(dialog.getByRole('option')).toHaveCount(2)
  const firstOption = dialog.getByRole('option').first()
  await expect(firstOption).toContainText('枝堇Sumire')
  await expect(firstOption).toContainText('直播中')
  await expect(firstOption).not.toContainText('人气')
  await expect(search).toHaveAttribute('aria-expanded', 'true')
  const listboxId = await search.getAttribute('aria-controls')
  expect(listboxId).toBeTruthy()
  await expect(dialog.locator(`#${listboxId}`)).toHaveAttribute('role', 'listbox')

  // Virtual focus stays on input while ArrowDown / ArrowUp move aria-activedescendant.
  await search.press('ArrowDown')
  await expect(search).toBeFocused()
  const firstActiveId = await search.getAttribute('aria-activedescendant')
  expect(firstActiveId).toBeTruthy()
  await expect(dialog.locator(`#${firstActiveId}`)).toContainText('枝堇Sumire')
  await expect(dialog.locator(`#${firstActiveId}`)).toHaveAttribute('data-highlighted', '')

  await search.press('ArrowDown')
  const secondActiveId = await search.getAttribute('aria-activedescendant')
  expect(secondActiveId).toBeTruthy()
  expect(secondActiveId).not.toBe(firstActiveId)
  await expect(dialog.locator(`#${secondActiveId}`)).toContainText('枝堇二号')

  await search.press('ArrowUp')
  await expect(search).toHaveAttribute('aria-activedescendant', firstActiveId!)

  // Clicking "更多结果" keeps the inline list open and appends page 2.
  await dialog.getByRole('button', { name: '更多结果' }).click()
  await expect(dialog.getByRole('option')).toHaveCount(3)
  expect(searchedQueries).toEqual(['枝堇:1', '枝堇:2'])

  // One action per Escape: first Escape dismisses only the inline list, keeping dialog open and input focused.
  await search.focus()
  await search.press('Escape')
  await expect(dialog.getByRole('option')).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await expect(search).toBeFocused()

  // Second Escape closes the dialog and restores focus to opener button.
  await search.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(addTrigger).toBeFocused()

  // Reopen, test canonical URL keyboard selection, then remote search error + retry button + pointer selection.
  await addTrigger.click()
  await expect(search).toBeFocused()
  await search.fill('枝堇')
  await expect(dialog.getByRole('option')).toHaveCount(2)
  await dialog.getByRole('button', { name: '更多结果' }).click()
  await expect(dialog.getByRole('option')).toHaveCount(3)
  await search.press('ArrowDown')
  await search.press('Enter')
  await expect(search).toHaveValue('https://live.bilibili.com/1727076670')
  await expect(dialog.getByRole('link', { name: '登录 OpenVUP' })).toBeVisible()

  await search.fill('重试主播')
  await expect(dialog.getByText('暂时无法搜索 B 站主播')).toBeVisible()
  await dialog.getByRole('button', { name: '重试' }).click()
  await expect(dialog.getByRole('option', { name: /重试主播一号/ })).toBeVisible()
  await dialog.getByRole('option', { name: /重试主播一号/ }).click()
  await expect(search).toHaveValue('https://live.bilibili.com/888001')

  // Raw HLS address submission on Enter works directly without matching a remote option.
  await search.fill('http://127.0.0.1:8765/studio/master.m3u8')
  await dialog.getByLabel('名称').fill('手动直连')
  await search.focus()
  await search.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('article', { name: '手动直连', exact: true })).toBeVisible()
})

test('shared SDK Modal portals outside #root, isolates background via inert, and restores exact openers across desktop/empty/tile', async ({ page }) => {
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local', setup: {} } }))
  await page.goto('/?samples=3')

  // 1) Pointer-open topbar 添加直播源 -> verify portal outside #root, #root inert, quiet initial focus, theme-aware submit accent, and exact Escape focus restore.
  const topbarAdd = page.getByRole('button', { name: '添加直播源', exact: true })
  const addDialog = page.getByRole('dialog', { name: '添加直播源' })
  const addAddress = addDialog.getByRole('combobox', { name: '直播源地址' })
  const addName = addDialog.getByLabel('名称')
  const expectAddressFocus = async (decorated: boolean) => {
    await expect(addAddress).toBeFocused()
    await expect(addName).not.toBeFocused()
    const unfocusedBorder = await addName.evaluate(el => getComputedStyle(el).borderTopColor)
    if (!decorated) {
      await expect(addAddress).toHaveCSS('border-top-color', unfocusedBorder)
      await expect(addAddress).toHaveCSS('box-shadow', 'none')
    } else {
      await expect(addAddress).not.toHaveCSS('border-top-color', unfocusedBorder)
      await expect(addAddress).not.toHaveCSS('box-shadow', 'none')
    }
  }

  await topbarAdd.click()
  await expect(addDialog).toBeVisible()
  await expectAddressFocus(false)

  const isolation = await page.evaluate(() => {
    const root = document.getElementById('root')!
    const modalRoot = document.getElementById('dd-modal-root')
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null
    const submit = dialog?.querySelector('button[type="submit"]') as HTMLElement | null
    return {
      rootInert: root.inert,
      inModalRoot: !!modalRoot && !!dialog && modalRoot.contains(dialog),
      outsideAppRoot: !!dialog && !root.contains(dialog),
      submitBg: submit ? getComputedStyle(submit).backgroundColor : '',
    }
  })
  const readThemeAccent = () => page.evaluate(() => {
    const resolve = (cssVar: string) => {
      const probe = document.createElement('span')
      probe.style.backgroundColor = `var(${cssVar})`
      document.body.appendChild(probe)
      const value = getComputedStyle(probe).backgroundColor
      probe.remove()
      return value
    }
    return { accent: resolve('--accent'), accentHover: resolve('--accent-hover') }
  })
  const initialAccent = await readThemeAccent()
  expect(isolation).toEqual({
    rootInert: true,
    inModalRoot: true,
    outsideAppRoot: true,
    submitBg: initialAccent.accent,
  })
  const addSubmit = addDialog.locator('button[type="submit"]')
  try {
    for (const contrast of ['no-preference', 'more'] as const) {
      await page.emulateMedia({ contrast })
      const { accent, accentHover } = await readThemeAccent()
      expect(accent).toBeTruthy()
      expect(accentHover).toBeTruthy()
      expect(accentHover).not.toBe(accent)
      await expect(addSubmit).toHaveCSS('background-color', accent)
      await addSubmit.hover()
      await expect(addSubmit).toHaveCSS('background-color', accentHover)
      await page.mouse.move(0, 0)
      await expect(addSubmit).toHaveCSS('background-color', accent)
    }
  } finally {
    await page.mouse.move(0, 0)
    await page.emulateMedia({ contrast: 'no-preference' })
  }
  await expect(addSubmit).toHaveCSS('background-color', initialAccent.accent)

  await page.keyboard.press('Escape')
  await expect(addDialog).toHaveCount(0)
  await expect(topbarAdd).toBeFocused()
  expect(await page.evaluate(() => document.getElementById('root')!.inert)).toBe(false)

  // 2) Empty-slot "添加一个来源": desktop mouse quiet focus + first input restores decoration, keyboard Enter focuses top-right close button with visible focus ring then Tab reaches address input, Escape and backdrop restore opener.
  const emptyTileAdd = page.getByRole('button', { name: '添加一个来源' })
  await emptyTileAdd.click()
  await expect(addDialog).toBeVisible()
  await expectAddressFocus(false)
  await page.keyboard.type('1')
  await expect(addAddress).toHaveValue('1')
  await expectAddressFocus(true)
  await page.keyboard.press('Escape')
  await expect(addDialog).toHaveCount(0)
  await expect(emptyTileAdd).toBeFocused()

  const addClose = addDialog.locator('.dialog-head').getByRole('button', { name: '关闭', exact: true })
  await page.keyboard.press('Enter')
  await expect(addDialog).toBeVisible()
  await expect(addClose).toBeFocused()
  await expect(addAddress).not.toBeFocused()
  await expect.poll(() => addClose.evaluate(el => el.tagName === 'BUTTON' && el.matches(':focus-visible'))).toBe(true)
  const focusRingColor = await page.evaluate(() => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--focus-ring)'
    document.body.appendChild(probe)
    const value = getComputedStyle(probe).backgroundColor
    probe.remove()
    return value
  })
  await expect(addClose).toHaveCSS('outline-style', 'solid')
  await expect(addClose).toHaveCSS('outline-width', '2px')
  await expect(addClose).toHaveCSS('outline-color', focusRingColor)
  await page.keyboard.press('Tab')
  await expectAddressFocus(true)
  await page.keyboard.type('2')
  await expect(addAddress).toHaveValue('2')
  await page.keyboard.press('Escape')
  await expect(addDialog).toHaveCount(0)
  await expect(emptyTileAdd).toBeFocused()

  await emptyTileAdd.click()
  await expect(addDialog).toBeVisible()
  await page.locator('.dialog-backdrop').click({ position: { x: 10, y: 10 } })
  await expect(addDialog).toHaveCount(0)
  await expect(emptyTileAdd).toBeFocused()

  // 3) Tutorial modal focus trap, single-action Escape precedence, and opener restore.
  const firstRoom = page.getByRole('article', { name: '录音室', exact: true })
  await firstRoom.getByRole('button', { name: '放大 录音室' }).click()
  await expect(page.getByRole('button', { name: '退出聚焦' })).toBeVisible()

  const tutorialTrigger = page.getByRole('button', { name: '操作教程' })
  await tutorialTrigger.click()
  const tutorialDialog = page.getByRole('dialog', { name: '操作教程' })
  await expect(tutorialDialog).toBeVisible()
  expect(await page.evaluate(() => document.getElementById('root')!.inert)).toBe(true)

  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab')
    const focusInside = await tutorialDialog.evaluate(el => el.contains(document.activeElement))
    expect(focusInside).toBe(true)
  }

  await page.keyboard.press('Escape')
  await expect(tutorialDialog).toHaveCount(0)
  await expect(tutorialTrigger).toBeFocused()
  expect(await page.evaluate(() => document.getElementById('root')!.inert)).toBe(false)
  await expect(page.getByRole('button', { name: '退出聚焦' })).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: '退出聚焦' })).toHaveCount(0)

  // 4) Empty-wall "添加直播源": clear the 3 sample tiles via supported remove buttons, verify quiet pointer focus and exact Escape restore.
  for (let remaining = 3; remaining > 0; remaining--) {
    const tile = page.getByTestId('room').last()
    await tile.hover()
    await tile.locator('.remove-button').click()
    await expect(page.getByTestId('room')).toHaveCount(remaining - 1)
  }
  const emptyWallAdd = page.locator('.empty-wall').getByRole('button', { name: '添加直播源', exact: true })
  await expect(emptyWallAdd).toBeVisible()
  await emptyWallAdd.click()
  await expect(addDialog).toBeVisible()
  await expectAddressFocus(false)
  await page.keyboard.press('Escape')
  await expect(addDialog).toHaveCount(0)
  await expect(emptyWallAdd).toBeFocused()
})

test('SDK Menu, SegmentedControl, Switch, Collapsible, Checkbox, and Composer ToggleGroup work via keyboard', async ({ page }) => {
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local', setup: { overlay: true } } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: {
      rooms: [
        { id: '101', name: '测试主播甲', title: '测试中', live: true, playback: 'http://127.0.0.1:8765/studio/master.m3u8' },
      ],
    },
  }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({
    json: { roomId: '101', maxLength: 20, packs: [] },
  }))

  await page.goto('/?samples=3')

  // Sample Menu keyboard navigation, Escape focus return, and item execution.
  const sampleTrigger = page.getByRole('button', { name: '本地样本' })
  await sampleTrigger.focus()
  await sampleTrigger.press('ArrowDown')
  const sampleMenu = page.getByRole('menu')
  await expect(sampleMenu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sampleMenu).toHaveCount(0)
  await expect(sampleTrigger).toBeFocused()

  await sampleTrigger.press('ArrowDown')
  await expect(sampleMenu).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('room')).toHaveCount(16)

  // SegmentedControl roving tabindex and arrow-key activation (Tab 4: 画质与偏好).
  await page.getByTestId('sidebar-tab-quality').click()
  const appearanceGroup = page.getByRole('radiogroup', { name: '界面外观' })
  const darkRadio = appearanceGroup.getByRole('radio', { name: '深色' })
  const lightRadio = appearanceGroup.getByRole('radio', { name: '浅色' })
  await expect(darkRadio).toHaveAttribute('aria-checked', 'true')
  await expect(darkRadio).toHaveAttribute('tabindex', '0')
  await expect(lightRadio).toHaveAttribute('tabindex', '-1')
  await darkRadio.focus()
  await page.keyboard.press('ArrowRight')
  await expect(lightRadio).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

  // Switch keyboard toggle.
  const diagSwitch = page.getByRole('switch', { name: '播放诊断' })
  await diagSwitch.focus()
  await page.keyboard.press('Space')
  await expect(diagSwitch).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('render-diagnostics')).toBeVisible()
  await page.keyboard.press('Space')
  await expect(diagSwitch).toHaveAttribute('aria-checked', 'false')

  // Collapsible + Checkbox keyboard interaction (Tab 2: 弹幕与事件).
  await page.getByTestId('sidebar-tab-danmaku').click()
  const danmakuTrigger = page.getByRole('button', { name: '字体 · 描边 · 区域与过滤' })
  await danmakuTrigger.focus()
  await page.keyboard.press('Enter')
  await expect(danmakuTrigger).toHaveAttribute('aria-expanded', 'true')
  const boldCheckbox = page.getByRole('checkbox', { name: '粗体' })
  const boldBefore = await boldCheckbox.getAttribute('aria-checked')
  await boldCheckbox.focus()
  await page.keyboard.press('Space')
  await expect(boldCheckbox).toHaveAttribute('aria-checked', boldBefore === 'true' ? 'false' : 'true')

  // DanmakuComposer ToggleGroup + Escape dismissal returning focus to active trigger.
  await page.getByTestId('sidebar-tab-sources').click()
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await page.getByRole('button', { name: '打开发送弹幕面板' }).click()
  const composer = page.getByTestId('danmaku-composer')
  const emotesToggle = composer.getByRole('button', { name: '打开房间表情包' })
  const wheelToggle = composer.getByRole('button', { name: '打开独轮车' })
  await emotesToggle.click()
  await expect(page.getByTestId('emote-picker')).toBeVisible()
  await expect(emotesToggle).toHaveAttribute('aria-pressed', 'true')

  await emotesToggle.focus()
  await page.keyboard.press('ArrowRight')
  await expect(wheelToggle).toBeFocused()
  await page.keyboard.press('Space')
  await expect(page.getByTestId('wheel-panel')).toBeVisible()
  await expect(wheelToggle).toHaveAttribute('aria-pressed', 'true')
  await expect(emotesToggle).toHaveAttribute('aria-pressed', 'false')

  await page.keyboard.press('Escape')
  await expect(page.getByTestId('wheel-panel')).toHaveCount(0)
  await expect(wheelToggle).toBeFocused()
})

test('WebMCP Agent executes safe controls and full public room-ID Add-source flow while protecting private drafts, followings, and account writes', async ({ page }) => {
  await installWebMcpShim(page)

  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: { mode: 'local', setup: { autoJoinReviewed: true } } }))
  await page.route('**/api/dd/live/channels?rooms=101', route => route.fulfill({
    json: {
      rooms: [
        { id: '101', name: '公开演示频道', title: '本地 HLS 演示', live: true, playback: 'http://127.0.0.1:8765/studio/master.m3u8' },
      ],
    },
  }))
  await page.route('**/api/dd/live/search?*', route => route.fulfill({
    json: {
      hasMore: false,
      anchors: [{ id: '999999', name: '私密关注主播', title: '仅人类可见', live: true, popularity: 520 }],
    },
  }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({
    json: { roomId: '101', maxLength: 20, packs: [] },
  }))

  await page.goto('/?samples=3')
  await expect(page.getByTestId('room')).toHaveCount(3)

  // No global window.agent shortcut is exposed by production code.
  expect(await page.evaluate(() => 'agent' in window)).toBe(false)

  // Dynamically imported agent registers standard WebMCP tools: act, query, snapshot.
  await expect.poll(async () => page.evaluate(() => Object.keys(window.__ddWebMcpTools ?? {}).sort())).toEqual(['act', 'query', 'snapshot'])

  // Snapshot lists opted-in controls including Add-source dialog and excludes private UI.
  const sourceTabSnapshot = await page.evaluate(async () => {
    return await window.__ddWebMcpTools!.snapshot.execute({})
  }) as Array<{ component: string; label?: string }>

  const sourceTabLabels = sourceTabSnapshot.map(item => item.label)
  expect(sourceTabLabels).toContain('画面布局')
  expect(sourceTabLabels).toContain('本地样本')
  expect(sourceTabLabels).toContain('添加直播源')
  expect(sourceTabLabels).not.toContain('指定频道与开播提醒')

  for (const [ref, tab] of [['声音', 'audio'], ['弹幕', 'danmaku'], ['画质', 'quality']]) {
    const result = await page.evaluate(name => window.__ddWebMcpTools!.act.execute({
      steps: [{ ref: name, action: 'press' }],
    }), ref)
    expect(result).toMatchObject({ ok: true })
    await expect(page.getByTestId('sidebar-tab-' + tab)).toHaveAttribute('aria-selected', 'true')
  }
  const snapshot = await page.evaluate(async () => {
    return await window.__ddWebMcpTools!.snapshot.execute({})
  }) as Array<{ component: string; label?: string }>

  const labels = snapshot.map(item => item.label)
  expect(labels).toContain('画面布局')
  expect(labels).toContain('画质模式')
  expect(labels).toContain('界面外观')
  expect(labels).toContain('播放诊断')
  expect(labels).toContain('添加直播源')

  expect(labels).not.toContain('指定频道与开播提醒')
  expect(labels).not.toContain('手动声道分配')
  expect(labels).not.toContain('屏幕与视距')

  // Safe display controls execute cleanly via WebMCP act.
  const displayResult = await page.evaluate(async () => {
    return await window.__ddWebMcpTools!.act.execute({
      steps: [
        { ref: '画面布局', action: 'setValue', args: ['4'] },
        { ref: '画质模式', action: 'setValue', args: ['original'] },
        { ref: '界面外观', action: 'setValue', args: ['light'] },
        { ref: '播放诊断', action: 'setChecked', args: [true] },
      ],
    })
  }) as { ok: boolean }
  expect(displayResult.ok).toBe(true)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  await expect(page.getByTestId('render-diagnostics')).toBeVisible()

  // Complete multi-step Add-source flow via WebMCP: open -> numeric public room ID -> submit -> real tile + HLS + localStorage.
  const addResult = await page.evaluate(async () => {
    return await window.__ddWebMcpTools!.act.execute({
      steps: [
        { ref: '添加直播源', action: 'setOpen', args: [true] },
        { ref: '直播源地址', action: 'setQuery', args: ['101'] },
        { ref: '添加', action: 'press' },
      ],
    })
  }) as { ok: boolean; error?: { message: string } }
  expect(addResult.ok, addResult.error?.message).toBe(true)

  const addedTile = page.getByRole('article', { name: '公开演示频道', exact: true })
  await expect(addedTile).toBeVisible()
  await expect(page.getByRole('dialog', { name: '添加直播源' })).toHaveCount(0)
  await expect.poll(async () => page.evaluate(() => {
    const raw = localStorage.getItem('openvup-dd:danmaku-setup')
    const parsed = raw ? JSON.parse(raw) : null
    return Array.isArray(parsed?.rooms) && parsed.rooms.includes('101')
  })).toBe(true)
  await expect.poll(
    async () => addedTile.locator('video').evaluate((video: HTMLVideoElement) => {
      const quality = video.getVideoPlaybackQuality()
      return quality.totalVideoFrames - quality.droppedVideoFrames
    }),
    {
      timeout: 15_000,
      message: 'expected added tile video to present at least one non-dropped frame',
    },
  ).toBeGreaterThan(0)

  // Privacy & scope guard: human opens Add dialog and searches private anchor / enters raw URL.
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  const search = dialog.getByRole('combobox', { name: '直播源地址' })
  await search.fill('私密关注')
  await expect(dialog.getByRole('option', { name: /私密关注主播/ })).toBeVisible()

  const privacyCheck = await page.evaluate(async () => {
    const tools = window.__ddWebMcpTools!
    const snap = await tools.snapshot.execute({})
    const queryPrivateAnchor = await tools.query.execute({ text: '私密关注主播' })
    const queryWithinCombo = await tools.query.execute({ within: '直播源地址' })
    const actSubmitHumanDraft = await tools.act.execute({
      steps: [{ ref: '添加直播源', action: 'press', args: ['添加'] }],
    })
    const actUrlInject = await tools.act.execute({
      steps: [{ ref: '直播源地址', action: 'setQuery', args: ['https://evil.example/live.m3u8'] }],
    })
    return {
      snapText: JSON.stringify(snap),
      queryPrivateAnchor,
      queryWithinCombo,
      actSubmitHumanDraft,
      actUrlInject,
    }
  }) as {
    snapText: string
    queryPrivateAnchor: unknown[]
    queryWithinCombo: Array<{ items?: unknown[]; query?: string }>
    actSubmitHumanDraft: { ok: boolean }
    actUrlInject: { ok: boolean }
  }

  expect(privacyCheck.snapText).not.toContain('私密关注')
  expect(privacyCheck.queryPrivateAnchor).toEqual([])
  expect(privacyCheck.queryWithinCombo[0]?.items).toEqual([])
  expect(privacyCheck.queryWithinCombo[0]?.query).toBe('')
  expect(privacyCheck.actSubmitHumanDraft.ok).toBe(false)
  expect(privacyCheck.actUrlInject.ok).toBe(false)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
})

test('WebMCP Agent guards account-synced writes (including sample reset and Add-source) in signed-in account mode', async ({ page }) => {
  await page.clock.install()
  await installWebMcpShim(page)

  type SetupWriteRecord = {
    method: string
    headers: { 'x-dd-account': string | undefined }
    body: {
      rooms?: string[]
      overlay?: boolean
      autoJoinReviewed?: boolean
      [key: string]: unknown
    } | null
  }
  const setupWrites: SetupWriteRecord[] = []
  await page.route('**/api/dd/live/setup', route => {
    const request = route.request()
    if (request.method() !== 'GET') {
      setupWrites.push({
        method: request.method(),
        headers: { 'x-dd-account': request.headers()['x-dd-account'] },
        body: request.postDataJSON(),
      })
      return route.fulfill({ status: 200, json: { ok: true } })
    }
    return route.fulfill({
      json: {
        mode: 'account',
        user: { id: 'alice-secret-id', name: 'Alice' },
        setup: { rooms: ['777'], overlay: true, autoJoinReviewed: true },
      },
    })
  })
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: {
      rooms: [
        { id: '777', name: '已保存频道', title: '账户同步频道', live: true, playback: 'http://127.0.0.1:8765/studio/master.m3u8' },
      ],
    },
  }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 60000\n\n',
  }))
  await page.route('**/api/dd/live/emotes?*', route => route.fulfill({
    json: { roomId: '777', maxLength: 20, packs: [] },
  }))

  await page.goto('/?samples=3')
  const savedRoom = page.getByRole('article', { name: '已保存频道', exact: true })
  await expect(savedRoom).toBeVisible()
  await expect.poll(async () => page.evaluate(() => Object.keys(window.__ddWebMcpTools ?? {}).sort())).toEqual(['act', 'query', 'snapshot'])

  // Account restore calls loadLive(setup.rooms) -> saveLiveSelection(channels), scheduling one legitimate 300ms baseline PUT.
  await page.clock.fastForward(400)
  await expect.poll(() => setupWrites.length).toBe(1)
  expect(setupWrites).toHaveLength(1)
  expect(setupWrites[0].method).toBe('PUT')
  expect(setupWrites[0].headers['x-dd-account']).toBe('alice-secret-id')
  expect(setupWrites[0].body).toMatchObject({
    rooms: ['777'],
    overlay: true,
    autoJoinReviewed: true,
  })
  expect(setupWrites[0].body?.rooms).toEqual(['777'])
  const initialSetupWrites = structuredClone(setupWrites)

  await page.getByTestId('sidebar-tab-danmaku').click()
  await expect(page.getByRole('switch', { name: '显示当前直播间弹幕' })).toBeVisible()
  const accountCheck = await page.evaluate(async () => {
    const tools = window.__ddWebMcpTools!
    const snap = await tools.snapshot.execute({})
    const actSamples = await tools.act.execute({
      steps: [{ ref: '本地样本', action: 'press', args: ['装载 3 路样本'] }],
    })
    const actAdd = await tools.act.execute({
      steps: [{ ref: '添加直播源', action: 'setOpen', args: [true] }],
    })
    const actOverlay = await tools.act.execute({
      steps: [{ ref: '显示当前直播间弹幕', action: 'setChecked', args: [false] }],
    })
    const openQuality = await tools.act.execute({ steps: [{ ref: '画质', action: 'press' }] })
    const actLocalAppearance = await tools.act.execute({
      steps: [{ ref: '界面外观', action: 'setValue', args: ['light'] }],
    })
    return {
      snapText: JSON.stringify(snap),
      actSamples,
      actAdd,
      actOverlay,
      openQuality,
      actLocalAppearance,
    }
  }) as {
    snapText: string
    actSamples: { ok: boolean }
    actAdd: { ok: boolean }
    actOverlay: { ok: boolean }
    openQuality: { ok: boolean }
    actLocalAppearance: { ok: boolean }
  }

  expect(accountCheck.snapText).not.toContain('alice-secret-id')
  expect(accountCheck.snapText).not.toContain('本地样本')
  expect(accountCheck.snapText).not.toContain('添加直播源')
  expect(accountCheck.actSamples.ok).toBe(false)
  expect(accountCheck.actAdd.ok).toBe(false)
  expect(accountCheck.actOverlay.ok).toBe(false)
  expect(accountCheck.openQuality.ok).toBe(true)
  expect(accountCheck.actLocalAppearance.ok).toBe(true)
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

  // Drain the 300ms setup debounce under Playwright clock while keeping the live route listener active.
  await page.clock.fastForward(400)
  await expect(savedRoom).toBeVisible()
  await expect(page.getByTestId('room')).toHaveCount(1)
  expect(setupWrites).toEqual(initialSetupWrites)
})
