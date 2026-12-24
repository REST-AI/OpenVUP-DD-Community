import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentComponent } from '@ui-sdk/solid/agent'
import {
  AGENT_AUTHORIZED_ROOM_ATTR,
  AGENT_CAPABILITY_ATTR,
  AGENT_DIALOG_ACTION_ATTR,
  AGENT_SESSION_MODE_ATTR,
  AGENT_SUBMITTABLE_ATTR,
  BLOCKED_ANCESTOR_SELECTOR,
  isAllowedAgentStep,
  projectAgentActResult,
  projectAgentComponents,
  projectAgentQueryResult,
  type AgentElementLike,
  type SessionMode,
} from '../src/agent-policy.ts'

type MockElOptions = {
  capability?: string
  sessionMode?: SessionMode
  connected?: boolean
  hidden?: boolean
  inert?: boolean
  disabled?: boolean
  visible?: boolean
  dialogAction?: string
  submittable?: boolean
  authorizedRoom?: string
  ariaLabel?: string
  textContent?: string
  children?: AgentElementLike[]
  segmentedItems?: Array<{ value: string; label: string; disabled?: boolean }>
}

function mockElement(opts: MockElOptions = {}): AgentElementLike {
  const attrs = new Map<string, string>()
  if (opts.capability) attrs.set(AGENT_CAPABILITY_ATTR, opts.capability)
  if (opts.dialogAction) attrs.set(AGENT_DIALOG_ACTION_ATTR, opts.dialogAction)
  if (opts.submittable !== undefined) attrs.set(AGENT_SUBMITTABLE_ATTR, opts.submittable ? 'true' : 'false')
  if (opts.authorizedRoom) attrs.set(AGENT_AUTHORIZED_ROOM_ATTR, opts.authorizedRoom)
  if (opts.ariaLabel) attrs.set('aria-label', opts.ariaLabel)
  if (opts.disabled) attrs.set('aria-disabled', 'true')

  const sessionHost = opts.sessionMode
    ? {
      getAttribute(name: string) {
        return name === AGENT_SESSION_MODE_ATTR ? opts.sessionMode! : null
      },
      closest: () => null,
    }
    : null

  return {
    isConnected: opts.connected ?? true,
    textContent: opts.textContent ?? '',
    getAttribute(name: string) {
      return attrs.get(name) ?? null
    },
    hasAttribute(name: string) {
      if (name === 'disabled' && opts.disabled) return true
      return attrs.has(name)
    },
    closest(selector: string) {
      if (selector === BLOCKED_ANCESTOR_SELECTOR) {
        return opts.hidden || opts.inert ? {} : null
      }
      if (selector === `[${AGENT_SESSION_MODE_ATTR}]`) {
        return sessionHost
      }
      return null
    },
    matches(selector: string) {
      return selector === ':disabled' && !!opts.disabled
    },
    checkVisibility() {
      return opts.visible ?? true
    },
    querySelectorAll(selector: string) {
      if (selector === `[${AGENT_DIALOG_ACTION_ATTR}]`) {
        return opts.children ?? []
      }
      if (selector === '[data-slot="segmented-control-item"]') {
        return (opts.segmentedItems ?? []).map(item => mockElement({
          textContent: item.label,
          ariaLabel: item.label,
          disabled: item.disabled,
        }))
      }
      return []
    },
    querySelector(selector: string) {
      if (selector === `[${AGENT_AUTHORIZED_ROOM_ATTR}]`) {
        return opts.children?.find(child => child.getAttribute(AGENT_AUTHORIZED_ROOM_ATTR)) ?? null
      }
      return null
    },
  }
}

test('authorizes opted-in controls by stable capability ID and live SDK choices, independent of UI labels', () => {
  const layoutEl = mockElement({ capability: 'layout.grid', sessionMode: 'local' })
  const layoutChoices = [
    { value: 'auto', label: '自动布局' },
    { value: '4', label: '4 格布局' },
  ]

  // Label can be localized or changed without breaking authorization.
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'segmented-control', label: 'Grid Layout', action: 'setValue', args: ['4'] },
    layoutEl,
    { choices: layoutChoices },
  ), true)
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'segmented-control', label: '画面布局', action: 'setValue', args: ['自动布局'] },
    layoutEl,
    { choices: layoutChoices },
  ), true)
  // Rejects choice not present in live options.
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'segmented-control', label: '画面布局', action: 'setValue', args: ['64'] },
    layoutEl,
    { choices: layoutChoices },
  ), false)

  assert.equal(isAllowedAgentStep(
    { ref: 'c2', component: 'switch', label: 'Diagnostics', action: 'setChecked', args: [true] },
    mockElement({ capability: 'diagnostics.toggle', sessionMode: 'account' }),
  ), true)
  assert.equal(isAllowedAgentStep(
    { ref: 'c3', component: 'collapsible', label: 'Per-room quality (3)', action: 'open', args: [] },
    mockElement({ capability: 'quality.rooms', sessionMode: 'account' }),
  ), true)
  assert.equal(isAllowedAgentStep(
    { ref: 'c4', component: 'toggle', label: 'Controls', action: 'toggle', args: [] },
    mockElement({ capability: 'controls.toggle', sessionMode: 'account' }),
  ), true)
  assert.equal(isAllowedAgentStep(
    { ref: 'c5', component: 'button', label: 'Reset', action: 'press', args: [] },
    mockElement({ capability: 'layout.reset', sessionMode: 'account' }),
  ), true)

  const sampleChoices = [
    { value: '3', label: '装载 3 路样本' },
    { value: '16', label: '装载 16 路样本' },
  ]
  assert.equal(isAllowedAgentStep(
    { ref: 'c6', component: 'menu', label: 'Local fixtures', action: 'press', args: ['装载 3 路样本'] },
    mockElement({ capability: 'samples.menu', sessionMode: 'local' }),
    { choices: sampleChoices },
  ), true)
  assert.equal(isAllowedAgentStep(
    { ref: 'c6', component: 'menu', label: 'Local fixtures', action: 'press', args: ['999'] },
    mockElement({ capability: 'samples.menu', sessionMode: 'local' }),
    { choices: sampleChoices },
  ), false)
})

test('rejects unmarked, disconnected, hidden, inert, invisible, disabled, confirm, and mismatched-component controls', () => {
  const choices = [{ value: '4', label: '4 格布局' }]
  const step = { ref: 'c1', component: 'segmented-control', label: '画面布局', action: 'setValue', args: ['4'] }

  assert.equal(isAllowedAgentStep(step, null, { choices }), false)
  assert.equal(isAllowedAgentStep(step, mockElement({ sessionMode: 'local' }), { choices }), false) // unmarked (no inheritance)
  assert.equal(isAllowedAgentStep(step, mockElement({ capability: 'layout.grid', connected: false, sessionMode: 'local' }), { choices }), false)
  assert.equal(isAllowedAgentStep(step, mockElement({ capability: 'layout.grid', hidden: true, sessionMode: 'local' }), { choices }), false)
  assert.equal(isAllowedAgentStep(step, mockElement({ capability: 'layout.grid', inert: true, sessionMode: 'local' }), { choices }), false)
  assert.equal(isAllowedAgentStep(step, mockElement({ capability: 'layout.grid', visible: false, sessionMode: 'local' }), { choices }), false)
  assert.equal(isAllowedAgentStep(step, mockElement({ capability: 'layout.grid', disabled: true, sessionMode: 'local' }), { choices }), false)
  assert.equal(isAllowedAgentStep({ ...step, confirm: 'Confirm' }, mockElement({ capability: 'layout.grid', sessionMode: 'local' }), { choices }), false)
  // Mismatched component kind for capability ID is rejected.
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'button', label: '画面布局', action: 'press', args: [] },
    mockElement({ capability: 'layout.grid', sessionMode: 'local' }),
  ), false)
})

test('guards account-synced writes including sample reset, danmaku setup, and Add-source in account/loading sessions', () => {
  const sampleChoices = [{ value: '3', label: '装载 3 路样本' }]

  // Account session denies sample reset (which calls updateSetup({ rooms: [] })) and setup writes.
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'menu', label: '本地样本', action: 'press', args: ['装载 3 路样本'] },
    mockElement({ capability: 'samples.menu', sessionMode: 'account' }),
    { choices: sampleChoices },
  ), false)
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'menu', label: '本地样本', action: 'press', args: ['装载 3 路样本'] },
    mockElement({ capability: 'samples.menu', sessionMode: 'loading' }),
    { choices: sampleChoices },
  ), false)
  // Non-account static/unavailable mode allows local fixture menu.
  assert.equal(isAllowedAgentStep(
    { ref: 'c1', component: 'menu', label: '本地样本', action: 'press', args: ['装载 3 路样本'] },
    mockElement({ capability: 'samples.menu', sessionMode: 'unavailable' }),
    { choices: sampleChoices },
  ), true)

  assert.equal(isAllowedAgentStep(
    { ref: 'c2', component: 'switch', label: '显示跨画面弹幕', action: 'setChecked', args: [false] },
    mockElement({ capability: 'danmaku.overlay', sessionMode: 'account' }),
  ), false)
  assert.equal(isAllowedAgentStep(
    { ref: 'c3', component: 'checkbox', label: '粗体', action: 'setChecked', args: [true] },
    mockElement({ capability: 'danmaku.option', sessionMode: 'account' }),
  ), false)
  assert.equal(isAllowedAgentStep(
    { ref: 'c4', component: 'dialog', label: '添加直播源', action: 'setOpen', args: [true] },
    mockElement({ capability: 'add-source.dialog', sessionMode: 'account' }),
  ), false)
  assert.equal(isAllowedAgentStep(
    { ref: 'c5', component: 'combobox', label: '直播源地址', action: 'setQuery', args: ['101'] },
    mockElement({ capability: 'add-source.room-id', sessionMode: 'account' }),
  ), false)
  assert.equal(isAllowedAgentStep(
    { ref: 'c6', component: 'button', label: '添加', action: 'press', args: [] },
    mockElement({ capability: 'add-source.submit', sessionMode: 'account', submittable: true }),
  ), false)
})

test('allows structured public numeric room-ID Add-source workflow in local mode and enforces draft scope guard', () => {
  const cancelBtn = mockElement({ dialogAction: 'cancel', textContent: '取消', sessionMode: 'local' })
  const unsubmittableBtn = mockElement({ dialogAction: 'submit', submittable: false, textContent: '添加', sessionMode: 'local' })
  const submittableBtn = mockElement({ dialogAction: 'submit', submittable: true, textContent: '添加', sessionMode: 'local' })
  const syncBtn = mockElement({ textContent: '同步关注', sessionMode: 'local' }) // no dialogAction

  const dialogBeforeDraft = mockElement({
    capability: 'add-source.dialog',
    sessionMode: 'local',
    children: [cancelBtn, unsubmittableBtn, syncBtn],
  })
  const dialogAfterDraft = mockElement({
    capability: 'add-source.dialog',
    sessionMode: 'local',
    children: [cancelBtn, submittableBtn, syncBtn],
  })

  // Opening dialog and pressing Cancel are allowed; pressing unapproved sync button or unsubmittable submit is denied.
  assert.equal(isAllowedAgentStep({ ref: 'd1', component: 'dialog', label: '添加直播源', action: 'setOpen', args: [true] }, dialogBeforeDraft), true)
  assert.equal(isAllowedAgentStep({ ref: 'd1', component: 'dialog', label: '添加直播源', action: 'press', args: ['取消'] }, dialogBeforeDraft), true)
  assert.equal(isAllowedAgentStep({ ref: 'd1', component: 'dialog', label: '添加直播源', action: 'press', args: ['同步关注'] }, dialogBeforeDraft), false)
  assert.equal(isAllowedAgentStep({ ref: 'd1', component: 'dialog', label: '添加直播源', action: 'press', args: ['添加'] }, dialogBeforeDraft), false)
  assert.equal(isAllowedAgentStep({ ref: 'd1', component: 'dialog', label: '添加直播源', action: 'press', args: ['添加'] }, dialogAfterDraft), true)

  // Combobox only accepts strictly numeric public room IDs via setQuery (and clear); rejects URLs, names, setValue, setOpen.
  const comboEl = mockElement({ capability: 'add-source.room-id', sessionMode: 'local' })
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'setQuery', args: ['101'] }, comboEl), true)
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'clear', args: [] }, comboEl), true)
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'setQuery', args: ['https://evil.example/live.m3u8'] }, comboEl), false)
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'setQuery', args: ['枝堇'] }, comboEl), false)
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'setQuery', args: ['0123'] }, comboEl), false)
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'setValue', args: ['101'] }, comboEl), false)
  assert.equal(isAllowedAgentStep({ ref: 'cb1', component: 'combobox', label: '直播源地址', action: 'setOpen', args: [true] }, comboEl), false)

  // Submit Button primitive requires data-agent-submittable="true".
  assert.equal(isAllowedAgentStep(
    { ref: 'b1', component: 'button', label: '添加', action: 'press', args: [] },
    mockElement({ capability: 'add-source.submit', sessionMode: 'local', submittable: false }),
  ), false)
  assert.equal(isAllowedAgentStep(
    { ref: 'b1', component: 'button', label: '添加', action: 'press', args: [] },
    mockElement({ capability: 'add-source.submit', sessionMode: 'local', submittable: true }),
  ), true)
})

test('projects snapshot, query, and act results without leaking private anchor lists, human drafts, or unmarked controls', () => {
  const elements = new Map<string, AgentElementLike>([
    ['c1', mockElement({ capability: 'add-source.room-id', sessionMode: 'local' })], // human draft, NOT authorized
    ['c2', mockElement({ capability: 'add-source.room-id', sessionMode: 'local', authorizedRoom: '101' })],
    ['c3', mockElement({ sessionMode: 'local' })], // unmarked private control
    ['c4', mockElement({ capability: 'diagnostics.toggle', sessionMode: 'local' })],
  ])
  const resolve = (ref: string) => elements.get(ref) ?? null

  const rawComboWithPrivateData: AgentComponent = {
    ref: 'c1',
    component: 'combobox',
    label: '直播源地址',
    value: 'https://private.internal/token=secret.m3u8',
    query: '私密关注主播',
    items: [{ value: '999', label: '私密关注主播' }],
    more: 12,
    actions: ['setOpen', 'setValue', 'clear', 'setQuery'],
  }
  const rawAuthorizedCombo: AgentComponent = {
    ref: 'c2',
    component: 'combobox',
    label: '直播源地址',
    value: null,
    query: '101',
    items: [{ value: '999', label: '私密关注主播' }],
    actions: ['setOpen', 'setValue', 'clear', 'setQuery'],
  }
  const rawUnmarked: AgentComponent = {
    ref: 'c3',
    component: 'switch',
    label: '私有开关',
    checked: true,
    actions: ['setChecked'],
  }
  const rawSafe: AgentComponent = {
    ref: 'c4',
    component: 'switch',
    label: '播放诊断',
    checked: false,
    actions: ['setChecked'],
  }

  const snapshot = projectAgentComponents([rawComboWithPrivateData, rawAuthorizedCombo, rawUnmarked, rawSafe], resolve, 'local')
  assert.equal(snapshot.length, 3)
  assert.equal(snapshot.some(item => item.ref === 'c3'), false)

  const humanCombo = snapshot.find(item => item.ref === 'c1')!
  assert.equal(humanCombo.query, '')
  assert.equal(humanCombo.value, null)
  assert.equal(humanCombo.items, undefined)
  assert.equal(humanCombo.more, undefined)
  assert.deepEqual(humanCombo.actions, ['clear', 'setQuery'])

  const agentCombo = snapshot.find(item => item.ref === 'c2')!
  assert.equal(agentCombo.query, '101')
  assert.equal(agentCombo.items, undefined)

  // Querying by a followed anchor's name must NOT return the combobox.
  const privateTextQuery = projectAgentQueryResult([rawComboWithPrivateData], { text: '私密关注主播' }, resolve, 'local')
  assert.deepEqual(privateTextQuery, [])

  // Querying `within` the combobox must return empty items.
  const withinQuery = projectAgentQueryResult([rawComboWithPrivateData], { within: '直播源地址' }, resolve, 'local')
  assert.ok(Array.isArray(withinQuery))
  assert.equal(withinQuery.length, 1)
  assert.deepEqual(withinQuery[0].items, [])

  // Act result projection strips private drafts and unmarked controls from values/appeared/changes.
  const actProjected = projectAgentActResult(
    {
      ok: true,
      steps: [
        {
          step: 0,
          ref: 'c1',
          changes: [{ component: 'combobox', label: '直播源地址', key: 'query', value: '私密草稿' }],
        },
      ],
      appeared: [rawComboWithPrivateData, rawUnmarked],
      values: {
        'c1 直播源地址': '私密草稿',
        'c2 直播源地址': '101',
        'c3 私有开关': true,
        'c4 播放诊断': false,
      },
    },
    resolve,
    'local',
  )
  assert.equal(actProjected.appeared.length, 1)
  assert.equal(actProjected.appeared[0].query, '')
  assert.equal(actProjected.values['c1 直播源地址'], '')
  assert.equal(actProjected.values['c2 直播源地址'], '101')
  assert.equal('c3 私有开关' in actProjected.values, false)
  assert.equal(actProjected.values['c4 播放诊断'], false)
  assert.equal(actProjected.steps[0].changes?.[0].value, '')
})
