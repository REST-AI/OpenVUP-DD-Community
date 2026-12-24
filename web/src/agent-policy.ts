import type { AgentAction, AgentComponent } from '@ui-sdk/solid/agent'
import { roomIdPattern } from './live-danmaku.ts'

export const AGENT_CAPABILITY_ATTR = 'data-agent-capability'
export const AGENT_SESSION_MODE_ATTR = 'data-agent-session-mode'
export const AGENT_DIALOG_ACTION_ATTR = 'data-agent-dialog-action'
export const AGENT_SUBMITTABLE_ATTR = 'data-agent-submittable'
export const AGENT_AUTHORIZED_ROOM_ATTR = 'data-agent-authorized-room'
export const HIDDEN_AGENT_SELECTOR = '[data-agent-hidden]'
export const BLOCKED_ANCESTOR_SELECTOR = '[data-agent-hidden], [inert], [hidden], [aria-hidden="true"]'

export type SessionMode = 'loading' | 'local' | 'account' | 'sign-in' | 'unavailable'

export type AgentCapabilityId =
  | 'layout.grid'
  | 'layout.dual'
  | 'layout.reset'
  | 'controls.toggle'
  | 'controls.tab'
  | 'audio.mode'
  | 'audio.hover'
  | 'audio.auto-focus'
  | 'quality.mode'
  | 'quality.rooms'
  | 'quality.profile'
  | 'diagnostics.toggle'
  | 'appearance.theme'
  | 'danmaku.superchat-stack'
  | 'danmaku.view-mode'
  | 'danmaku.options-panel'
  | 'danmaku.overlay'
  | 'danmaku.option'
  | 'samples.menu'
  | 'add-source.dialog'
  | 'add-source.room-id'
  | 'add-source.submit'

type SessionRule = 'always' | 'local-only' | 'non-account'

type CapabilityRule = {
  component: string
  session: SessionRule
  actions: readonly string[]
}

export const CAPABILITY_RULES: Readonly<Record<AgentCapabilityId, CapabilityRule>> = {
  'layout.grid': { component: 'segmented-control', session: 'always', actions: ['setValue'] },
  'layout.dual': { component: 'segmented-control', session: 'always', actions: ['setValue'] },
  'layout.reset': { component: 'button', session: 'always', actions: ['press'] },
  'controls.tab': { component: 'button', session: 'always', actions: ['press'] },
  'controls.toggle': { component: 'toggle', session: 'always', actions: ['toggle', 'setPressed'] },
  'audio.mode': { component: 'segmented-control', session: 'always', actions: ['setValue'] },
  'audio.hover': { component: 'switch', session: 'always', actions: ['toggle', 'setChecked'] },
  'audio.auto-focus': { component: 'switch', session: 'always', actions: ['toggle', 'setChecked'] },
  'quality.mode': { component: 'segmented-control', session: 'always', actions: ['setValue'] },
  'quality.rooms': { component: 'collapsible', session: 'always', actions: ['open', 'close', 'toggle', 'setOpen'] },
  'quality.profile': { component: 'collapsible', session: 'always', actions: ['open', 'close', 'toggle', 'setOpen'] },
  'diagnostics.toggle': { component: 'switch', session: 'always', actions: ['toggle', 'setChecked'] },
  'appearance.theme': { component: 'segmented-control', session: 'always', actions: ['setValue'] },
  'danmaku.superchat-stack': { component: 'switch', session: 'always', actions: ['toggle', 'setChecked'] },
  'danmaku.view-mode': { component: 'segmented-control', session: 'always', actions: ['setValue'] },
  'danmaku.options-panel': { component: 'collapsible', session: 'always', actions: ['open', 'close', 'toggle', 'setOpen'] },
  'danmaku.overlay': { component: 'switch', session: 'local-only', actions: ['toggle', 'setChecked'] },
  'danmaku.option': { component: 'checkbox', session: 'local-only', actions: ['toggle', 'setChecked'] },
  'samples.menu': { component: 'menu', session: 'non-account', actions: ['open', 'close', 'setOpen', 'press'] },
  'add-source.dialog': { component: 'dialog', session: 'local-only', actions: ['open', 'close', 'setOpen', 'press'] },
  'add-source.room-id': { component: 'combobox', session: 'local-only', actions: ['setQuery', 'clear'] },
  'add-source.submit': { component: 'button', session: 'local-only', actions: ['press'] },
}

export type AgentElementLike = {
  isConnected?: boolean
  getAttribute: (name: string) => string | null
  hasAttribute?: (name: string) => boolean
  closest: (selector: string) => AgentElementLike | null | unknown
  matches?: (selector: string) => boolean
  querySelectorAll?: (selector: string) => Iterable<AgentElementLike>
  querySelector?: (selector: string) => AgentElementLike | null
  textContent?: string | null
  checkVisibility?: (options?: { visibilityProperty?: boolean; checkVisibilityCSS?: boolean }) => boolean
}

export type AgentChoiceOption = {
  value: string
  label: string
}

export type AgentPolicyContext = {
  sessionMode?: SessionMode | null
  choices?: readonly AgentChoiceOption[]
}

function normalizeText(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function isCapabilityId(value: string | null): value is AgentCapabilityId {
  return value !== null && Object.hasOwn(CAPABILITY_RULES, value)
}

export function isStrictPublicRoomId(value: unknown): value is string {
  return typeof value === 'string' && roomIdPattern.test(value.trim())
}

export function readSessionMode(element: AgentElementLike | null, fallbackDoc?: Document): SessionMode | null {
  const host = element?.closest?.(`[${AGENT_SESSION_MODE_ATTR}]`) as AgentElementLike | null | undefined
  const raw = host?.getAttribute?.(AGENT_SESSION_MODE_ATTR)
    ?? fallbackDoc?.querySelector?.(`[${AGENT_SESSION_MODE_ATTR}]`)?.getAttribute(AGENT_SESSION_MODE_ATTR)
    ?? null
  if (raw === 'loading' || raw === 'local' || raw === 'account' || raw === 'sign-in' || raw === 'unavailable') {
    return raw
  }
  return null
}

export function isSessionAllowed(rule: SessionRule, sessionMode: SessionMode | null): boolean {
  if (rule === 'always') return true
  if (rule === 'non-account') {
    return sessionMode !== 'account' && sessionMode !== 'loading'
  }
  return sessionMode === 'local'
}

export function isElementDisabled(element: AgentElementLike): boolean {
  if (element.getAttribute('aria-disabled') === 'true') return true
  if (element.hasAttribute?.('disabled') || element.hasAttribute?.('data-disabled')) return true
  try {
    if (element.matches?.(':disabled')) return true
  } catch {
    // Some mock elements may not implement pseudo-class matching.
  }
  return false
}

export function isElementInteractive(element: AgentElementLike | null): element is AgentElementLike {
  if (!element) return false
  if (element.isConnected === false) return false
  if (element.closest(BLOCKED_ANCESTOR_SELECTOR)) return false
  if (element.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) === false) return false
  return true
}

export function resolveDirectCapability(
  element: AgentElementLike | null,
  expectedComponent?: string,
  sessionMode: SessionMode | null = null,
): { id: AgentCapabilityId; rule: CapabilityRule } | null {
  if (!isElementInteractive(element)) return null
  // Strict per-control opt-in: never inherit data-agent-capability from an ancestor.
  const raw = element.getAttribute(AGENT_CAPABILITY_ATTR)
  if (!isCapabilityId(raw)) return null
  const rule = CAPABILITY_RULES[raw]
  if (expectedComponent && rule.component !== expectedComponent) return null
  if (!isSessionAllowed(rule.session, sessionMode)) return null
  return { id: raw, rule }
}

function buttonAccessibleLabel(button: AgentElementLike): string {
  const aria = button.getAttribute('aria-label')
  if (aria && aria.trim()) return normalizeText(aria)
  return normalizeText(button.textContent)
}

function readDomSegmentedChoices(element: AgentElementLike): AgentChoiceOption[] {
  if (!element.querySelectorAll) return []
  const out: AgentChoiceOption[] = []
  for (const item of element.querySelectorAll('[data-slot="segmented-control-item"]')) {
    if (!isElementInteractive(item) || isElementDisabled(item)) continue
    const value = item.getAttribute('data-value') ?? item.getAttribute('value') ?? ''
    const label = item.getAttribute('aria-label')?.trim() || (item.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (value || label) out.push({ value, label })
  }
  return out
}

function matchesLiveChoice(candidate: string, choices: readonly AgentChoiceOption[]): boolean {
  const needle = normalizeText(candidate)
  if (!needle) return false
  return choices.some(choice =>
    (choice.value && normalizeText(choice.value) === needle)
    || (choice.label && normalizeText(choice.label) === needle),
  )
}

function readAuthorizedRoomId(element: AgentElementLike): string | null {
  const direct = element.getAttribute(AGENT_AUTHORIZED_ROOM_ATTR)
  if (isStrictPublicRoomId(direct)) return direct.trim()
  const input = element.querySelector?.(`[${AGENT_AUTHORIZED_ROOM_ATTR}]`) ?? null
  const nested = input?.getAttribute(AGENT_AUTHORIZED_ROOM_ATTR) ?? null
  return isStrictPublicRoomId(nested) ? nested.trim() : null
}

function findApprovedDialogButton(dialogEl: AgentElementLike, targetLabel: string): AgentElementLike | null {
  if (!dialogEl.querySelectorAll) return null
  const needle = normalizeText(targetLabel)
  if (!needle) return null
  const matches: AgentElementLike[] = []
  for (const button of dialogEl.querySelectorAll(`[${AGENT_DIALOG_ACTION_ATTR}]`)) {
    if (!isElementInteractive(button) || isElementDisabled(button)) continue
    if (buttonAccessibleLabel(button) === needle) matches.push(button)
  }
  return matches.length === 1 ? matches[0] : null
}

export function isAllowedAgentStep(
  step: AgentAction,
  element: AgentElementLike | null,
  context: AgentPolicyContext = {},
): boolean {
  if (step.confirm) return false
  if (!element || isElementDisabled(element)) return false

  const sessionMode = context.sessionMode !== undefined
    ? context.sessionMode
    : readSessionMode(element, typeof document !== 'undefined' ? document : undefined)

  const capability = resolveDirectCapability(element, step.component, sessionMode)
  if (!capability) return false
  if (!capability.rule.actions.includes(step.action)) return false

  switch (capability.id) {
    case 'layout.grid':
    case 'layout.dual':
    case 'audio.mode':
    case 'quality.mode':
    case 'appearance.theme':
    case 'danmaku.view-mode': {
      if (step.action !== 'setValue' || step.args.length !== 1 || typeof step.args[0] !== 'string') return false
      const liveChoices = context.choices?.length ? context.choices : readDomSegmentedChoices(element)
      return liveChoices.length > 0 && matchesLiveChoice(step.args[0], liveChoices)
    }

    case 'audio.hover':
    case 'audio.auto-focus':
    case 'diagnostics.toggle':
    case 'danmaku.superchat-stack':
    case 'danmaku.overlay':
    case 'danmaku.option': {
      if (step.action === 'toggle') return step.args.length === 0
      return step.action === 'setChecked' && step.args.length === 1 && typeof step.args[0] === 'boolean'
    }

    case 'quality.rooms':
    case 'quality.profile':
    case 'danmaku.options-panel': {
      if (step.action === 'open' || step.action === 'close' || step.action === 'toggle') {
        return step.args.length === 0
      }
      return step.action === 'setOpen' && step.args.length === 1 && typeof step.args[0] === 'boolean'
    }

    case 'controls.toggle': {
      if (step.action === 'toggle') return step.args.length === 0
      return step.action === 'setPressed' && step.args.length === 1 && typeof step.args[0] === 'boolean'
    }

    case 'controls.tab':
    case 'layout.reset': {
      return step.action === 'press' && step.args.length === 0
    }

    case 'samples.menu': {
      if (step.action === 'open' || step.action === 'close') return step.args.length === 0
      if (step.action === 'setOpen') return step.args.length === 1 && typeof step.args[0] === 'boolean'
      if (step.action === 'press') {
        if (step.args.length !== 1 || typeof step.args[0] !== 'string') return false
        const liveChoices = context.choices ?? []
        return liveChoices.length > 0 && matchesLiveChoice(step.args[0], liveChoices)
      }
      return false
    }

    case 'add-source.dialog': {
      if (step.action === 'open' || step.action === 'close') return step.args.length === 0
      if (step.action === 'setOpen') return step.args.length === 1 && typeof step.args[0] === 'boolean'
      if (step.action === 'press') {
        if (step.args.length === 0) return true
        if (step.args.length !== 1 || typeof step.args[0] !== 'string') return false
        const button = findApprovedDialogButton(element, step.args[0])
        if (!button) return false
        const actionKind = button.getAttribute(AGENT_DIALOG_ACTION_ATTR)
        if (actionKind === 'close' || actionKind === 'cancel') return true
        if (actionKind === 'submit') {
          return button.getAttribute(AGENT_SUBMITTABLE_ATTR) === 'true'
        }
        return false
      }
      return false
    }

    case 'add-source.room-id': {
      if (step.action === 'clear') return step.args.length === 0
      if (step.action === 'setQuery') {
        return step.args.length === 1 && isStrictPublicRoomId(step.args[0])
      }
      return false
    }

    case 'add-source.submit': {
      if (step.action !== 'press' || step.args.length !== 0) return false
      return element.getAttribute(AGENT_SUBMITTABLE_ATTR) === 'true'
    }

    default:
      return false
  }
}

export function projectAgentComponent(
  component: AgentComponent,
  element: AgentElementLike | null,
  sessionMode: SessionMode | null,
): AgentComponent | null {
  if (component.offPage) return null
  if (!element) return null
  const capability = resolveDirectCapability(element, component.component, sessionMode)
  if (!capability) return null

  const projected: AgentComponent = {
    ref: component.ref,
    component: component.component,
    actions: component.disabled
      ? []
      : component.actions.filter(action => capability.rule.actions.includes(action)),
  }

  if (component.label) projected.label = component.label
  if (component.disabled) projected.disabled = true
  if (typeof component.open === 'boolean') projected.open = component.open
  if (typeof component.checked === 'boolean') projected.checked = component.checked
  if (typeof component.pressed === 'boolean') projected.pressed = component.pressed
  if (component.section) projected.section = component.section

  if (capability.id === 'add-source.room-id') {
    const authorizedRoom = readAuthorizedRoomId(element)
    projected.value = null
    projected.query = authorizedRoom ?? ''
    return projected
  }

  if (capability.id === 'add-source.dialog') {
    if (component.open && element.querySelectorAll) {
      const approvedButtons: string[] = []
      for (const button of element.querySelectorAll(`[${AGENT_DIALOG_ACTION_ATTR}]`)) {
        if (!isElementInteractive(button) || isElementDisabled(button)) continue
        const label = button.getAttribute('aria-label')?.trim() || (button.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (label) approvedButtons.push(label)
      }
      if (approvedButtons.length) projected.buttons = approvedButtons
    }
    return projected
  }

  if (capability.id === 'add-source.submit') {
    if (element.getAttribute(AGENT_SUBMITTABLE_ATTR) !== 'true') {
      projected.actions = []
    }
    return projected
  }

  if ('value' in component && component.value !== undefined) {
    projected.value = component.value
  }
  if (component.items?.length) {
    projected.items = component.items
  }
  if (component.buttons?.length) {
    projected.buttons = component.buttons
  }
  return projected
}

export function projectAgentComponents(
  components: readonly AgentComponent[],
  resolveElement: (ref: string) => AgentElementLike | null,
  sessionMode: SessionMode | null,
): AgentComponent[] {
  const out: AgentComponent[] = []
  for (const component of components) {
    if (component.component === 'more') continue
    const projected = projectAgentComponent(component, resolveElement(component.ref), sessionMode)
    if (projected) out.push(projected)
  }
  return out
}

export function projectAgentQueryResult(
  result: AgentComponent[] | { error: string },
  input: { text?: string; within?: string; kind?: string; closed?: boolean; from?: number },
  resolveElement: (ref: string) => AgentElementLike | null,
  sessionMode: SessionMode | null,
): AgentComponent[] | { error: string } {
  if (!Array.isArray(result)) return result
  const needle = input.text ? normalizeText(input.text) : ''
  const out: AgentComponent[] = []
  for (const component of result) {
    const element = resolveElement(component.ref)
    const capability = resolveDirectCapability(element, component.component, sessionMode)
    if (!capability) continue
    const projected = projectAgentComponent(component, element, sessionMode)
    if (!projected) continue
    // Never reveal add-source.room-id merely because a private combobox item matched `text`.
    if (capability.id === 'add-source.room-id' && needle) {
      const label = normalizeText(projected.label)
      if (!label.includes(needle)) continue
    }
    if (capability.id === 'add-source.room-id' && input.within) {
      projected.items = []
    }
    out.push(projected)
  }
  return out
}

export type AgentActOutput = {
  ok: boolean
  error?: { step: number; message: string }
  steps: Array<{
    step: number
    ref: string
    result?: unknown
    changes?: Array<{ component: string; label?: string; key: string; value: unknown }>
    gone?: string[]
  }>
  open?: AgentComponent[]
  appeared: AgentComponent[]
  values: Record<string, unknown>
}

export function projectAgentActResult(
  output: AgentActOutput,
  resolveElement: (ref: string) => AgentElementLike | null,
  sessionMode: SessionMode | null,
): AgentActOutput {
  const allowedRefs = new Map<string, { id: AgentCapabilityId; element: AgentElementLike }>()
  const inspectRef = (ref: string) => {
    const cached = allowedRefs.get(ref)
    if (cached) return cached
    const element = resolveElement(ref)
    const capability = resolveDirectCapability(element, undefined, sessionMode)
    if (!capability || !element) return null
    const info = { id: capability.id, element }
    allowedRefs.set(ref, info)
    return info
  }

  const appeared = projectAgentComponents(output.appeared ?? [], resolveElement, sessionMode)
  const open = output.open ? projectAgentComponents(output.open, resolveElement, sessionMode) : undefined

  const values: Record<string, unknown> = {}
  for (const [key, rawValue] of Object.entries(output.values ?? {})) {
    const ref = key.split(' ')[0]
    const info = inspectRef(ref)
    if (!info) continue
    if (info.id === 'add-source.room-id') {
      values[key] = readAuthorizedRoomId(info.element) ?? ''
    } else {
      values[key] = rawValue
    }
  }

  const steps = (output.steps ?? []).map(step => {
    const info = inspectRef(step.ref)
    const sanitizedChanges = step.changes
      ?.filter(change => change.component !== 'combobox' || info?.id === 'add-source.room-id')
      .map(change => {
        if (change.component === 'combobox' && info?.id === 'add-source.room-id') {
          return {
            ...change,
            value: readAuthorizedRoomId(info.element) ?? '',
          }
        }
        return change
      })
    return {
      step: step.step,
      ref: step.ref,
      ...(step.result !== undefined && { result: step.result }),
      ...(sanitizedChanges && sanitizedChanges.length ? { changes: sanitizedChanges } : {}),
    }
  })

  return {
    ok: output.ok,
    ...(output.error ? { error: output.error } : {}),
    steps,
    ...(open && open.length ? { open } : {}),
    appeared,
    values,
  }
}
