import {
  agentTools,
  createAgent,
  registerTools,
  type AgentAction,
  type AgentComponent,
} from '@ui-sdk/solid/agent'
import { elementOf } from '@ui-sdk/solid/observe'
import { preloadAddRoomForm } from './AddRoomModal.tsx'
import {
  AGENT_CAPABILITY_ATTR,
  CAPABILITY_RULES,
  isAllowedAgentStep,
  projectAgentActResult,
  projectAgentComponents,
  projectAgentQueryResult,
  readSessionMode,
  resolveDirectCapability,
  type AgentActOutput,
  type AgentCapabilityId,
  type AgentChoiceOption,
  type AgentElementLike,
} from './agent-policy.ts'

type ModelContextTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: {
    readOnlyHint?: boolean
    untrustedContentHint?: boolean
    consequentialHint?: boolean
  }
  execute: (input: unknown, context?: { signal?: AbortSignal }) => unknown | Promise<unknown>
}

type ModelContext = {
  registerTool: (tool: ModelContextTool, options?: { signal?: AbortSignal }) => unknown
}

const SDK_SWITCH_INPUT_SELECTOR = 'input[data-slot="switch-input"][type="checkbox"][aria-hidden="true"]'
const SDK_SWITCH_BUTTON_SELECTOR = `button[data-slot="switch"][role="switch"][${AGENT_CAPABILITY_ATTR}]`

function safeElementOf(ref: string): HTMLElement | null {
  try {
    const el = elementOf(ref) ?? null
    if (!el) return null
    // When a modal Dialog or Menu is open, elementOf(ref) may return its trigger
    // (which sits inside inert #root for a modal). Resolve to the live content part.
    if (el.hasAttribute('data-open')) {
      const controlsId = el.getAttribute('aria-controls')
      if (controlsId) {
        const content = document.getElementById(controlsId)
        if (content) return content
      }
    }
    // Public Solid SDK elementOf(ref) for switches points to the hidden checkbox input,
    // while explicit capability opt-in and aria-label live on the immediately preceding
    // switch button. Map only that exact SDK pair so all policy checks run on the button.
    if (el.matches(SDK_SWITCH_INPUT_SELECTOR)) {
      const switchButton = el.previousElementSibling
      if (switchButton instanceof HTMLElement && switchButton.matches(SDK_SWITCH_BUTTON_SELECTOR)) {
        const capabilityId = switchButton.getAttribute(AGENT_CAPABILITY_ATTR)
        if (
          capabilityId
          && Object.hasOwn(CAPABILITY_RULES, capabilityId)
          && CAPABILITY_RULES[capabilityId as AgentCapabilityId].component === 'switch'
        ) {
          return switchButton
        }
      }
      return null
    }
    return el
  } catch {
    return null
  }
}

let sdkAgent: ReturnType<typeof createAgent> | null = null

function liveChoicesFor(ref: string): readonly AgentChoiceOption[] | undefined {
  if (!sdkAgent) return undefined
  const match = sdkAgent.snapshot().find(component => component.ref === ref)
  return match?.items
}

async function allowAgentAction(step: AgentAction): Promise<boolean> {
  const element = safeElementOf(step.ref)
  const sessionMode = readSessionMode(element, document)
  const choices = step.component === 'segmented-control' || step.component === 'menu'
    ? liveChoicesFor(step.ref)
    : undefined

  const allowed = isAllowedAgentStep(step, element, { sessionMode, choices })
  if (!allowed) return false

  // Preload the lazy AddRoomForm chunk before the Add dialog opens so multi-step
  // agent `act` calls immediately find the room-id combobox and submit control.
  const capability = resolveDirectCapability(element, step.component, sessionMode)
  if (
    capability?.id === 'add-source.dialog'
    && (
      step.action === 'open'
      || (step.action === 'setOpen' && step.args[0] === true)
      || (step.action === 'press' && step.args.length === 0)
    )
  ) {
    await preloadAddRoomForm()
  }

  return true
}

const agent = createAgent({ allow: allowAgentAction })
sdkAgent = agent

function currentSessionMode() {
  return readSessionMode(null, document)
}

function resolveElementLike(ref: string): AgentElementLike | null {
  return safeElementOf(ref)
}

function registerProjectedWebMcpTools(
  targetAgent: ReturnType<typeof createAgent>,
): () => void {
  const modelContext = (document as Document & { modelContext?: ModelContext }).modelContext
  if (!modelContext || typeof modelContext.registerTool !== 'function') {
    return registerTools(targetAgent, { allow: allowAgentAction })
  }

  const controller = new AbortController()
  for (const tool of agentTools) {
    const execute: ModelContextTool['execute'] = async (input, context) => {
      if (tool.name === 'snapshot') {
        const raw = targetAgent.snapshot() as AgentComponent[]
        return projectAgentComponents(raw, resolveElementLike, currentSessionMode())
      }
      if (tool.name === 'query') {
        const queryInput = (input && typeof input === 'object' ? input : {}) as {
          text?: string
          within?: string
          kind?: string
          closed?: boolean
          from?: number
        }
        const raw = await targetAgent.query(queryInput)
        return projectAgentQueryResult(raw, queryInput, resolveElementLike, currentSessionMode())
      }
      if (tool.name === 'act') {
        const actInput = input as Parameters<typeof targetAgent.act>[0]
        const raw = await targetAgent.act(actInput, { signal: context?.signal }) as AgentActOutput
        return projectAgentActResult(raw, resolveElementLike, currentSessionMode())
      }
      return { error: `Unknown tool "${tool.name}".` }
    }

    void Promise.resolve(
      modelContext.registerTool(
        {
          ...tool,
          annotations: {
            readOnlyHint: tool.name === 'snapshot',
            untrustedContentHint: true,
            consequentialHint: tool.name === 'act',
          },
          execute,
        },
        { signal: controller.signal },
      ),
    ).catch(() => {})
  }

  return () => controller.abort()
}

const unregister = registerProjectedWebMcpTools(agent)

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unregister()
  })
}
