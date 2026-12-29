import { createEffect, createMemo, createRenderEffect, createSignal, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
  type DialogController,
  type DialogFinalFocus,
  type DialogInitialFocus,
} from '@ui-sdk/solid/dialog'
import { X } from './icons.tsx'

const MODAL_PORTAL_ID = 'dd-modal-root'
const FOCUS_INTERACTION_EVENTS = ['pointerdown', 'keydown', 'input', 'compositionstart', 'focusout'] as const

let activeModalCount = 0
let rootWasInert = false

function getModalPortalRoot(): HTMLElement | undefined {
  if (typeof document === 'undefined' || !document.body) return undefined
  let container = document.getElementById(MODAL_PORTAL_ID)
  if (!container) {
    container = document.createElement('div')
    container.id = MODAL_PORTAL_ID
    document.body.appendChild(container)
  }
  return container
}

function acquireAppBackgroundInert(): () => void {
  if (typeof document === 'undefined') return () => {}
  const appRoot = document.getElementById('root')
  if (!appRoot) return () => {}

  if (activeModalCount === 0) {
    rootWasInert = appRoot.inert
    if (!rootWasInert) {
      appRoot.inert = true
    }
  }
  activeModalCount += 1

  let released = false
  return () => {
    if (released) return
    released = true
    activeModalCount = Math.max(0, activeModalCount - 1)
    if (activeModalCount === 0 && !rootWasInert) {
      appRoot.inert = false
    }
  }
}

export function isFocusableOpener(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return false
  if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return false
  return el.getClientRects().length > 0
}

export function resolveModalFinalFocus(
  opener: HTMLElement | null | undefined,
  fallbacks: Array<() => HTMLElement | null | undefined> = [],
): HTMLElement | undefined {
  if (isFocusableOpener(opener)) return opener
  for (const fallback of fallbacks) {
    const candidate = fallback()
    if (isFocusableOpener(candidate)) return candidate
  }
  return undefined
}

// An automatic prompt has no trigger (null). When moving between dialogs the
// button may already be gone or never focused by WebKit. Keep its bounds
// separate from the persistent control that will receive focus on dismissal.
function dialogOrigin(bounds?: DOMRect | null, finalFocus?: DialogFinalFocus) {
  if (bounds === null) return {}
  let rect = bounds
  if (!rect) {
    const source = (typeof finalFocus === 'function' ? finalFocus() : finalFocus) ?? document.activeElement
    if (!(source instanceof HTMLElement) || source === document.body || !source.getClientRects().length) return {}
    rect = source.getBoundingClientRect()
  }
  const offset = (delta: number) => Math.round(Math.max(-24, Math.min(24, delta * .06))) + 'px'
  return {
    '--dd-from-x': offset(rect.left + rect.width / 2 - window.innerWidth / 2),
    '--dd-from-y': offset(rect.top + rect.height / 2 - window.innerHeight / 2),
  }
}

export function Modal(props: {
  open?: boolean
  controller?: DialogController
  children: JSX.Element
  onOpenChange?: (open: boolean) => void
  onDismiss: () => void
  title: string
  closeLabel?: string
  closeDisabled?: boolean
  className?: string
  initialFocus?: DialogInitialFocus | 'close'
  finalFocus?: DialogFinalFocus
  motionOrigin?: () => DOMRect | null | undefined
  suppressInitialFocus?: boolean
  onFocusInteraction?: () => void
  agentHidden?: boolean
  agentCapability?: string
  agentCloseAction?: string
}) {
  const open = createMemo(() => props.open ?? true)
  const agentHidden = createMemo(() => props.agentHidden ?? true)
  const suppressInitialFocus = createMemo(() => open() && Boolean(props.suppressInitialFocus))
  const origin = createMemo<JSX.CSSProperties>(previous => open()
    ? untrack(() => dialogOrigin(props.motionOrigin?.(), props.finalFocus))
    : previous ?? {},
  )
  const [contentEl, setContentEl] = createSignal<HTMLElement | null>(null)
  let closeButtonEl: HTMLButtonElement | undefined
  const resolvedInitialFocus = createMemo<DialogInitialFocus | undefined>(() =>
    props.initialFocus === 'close'
      ? () => (closeButtonEl?.isConnected ? closeButtonEl : undefined)
      : props.initialFocus,
  )

  // Overlap-safe #root inert lifecycle: render-phase cleanup un-inerts #root before
  // child Dialog effects restore focus to the opener.
  createRenderEffect(
    () => open() ? origin() : undefined,
    bounds => {
      if (!bounds) return
      return acquireAppBackgroundInert()
    },
  )

  createEffect(
    () => ({ active: suppressInitialFocus(), el: contentEl(), clear: props.onFocusInteraction }),
    ({ active, el, clear }) => {
      if (!active || !el || !clear) return
      const controller = new AbortController()
      const handleInteraction = (event: Event) => {
        if (event.type === 'focusout' && !(event.target instanceof HTMLElement && event.target.hasAttribute('data-autofocus'))) {
          return
        }
        clear()
      }
      for (const type of FOCUS_INTERACTION_EVENTS) {
        el.addEventListener(type, handleInteraction, { capture: true, signal: controller.signal })
      }
      return () => controller.abort()
    },
  )

  // When DialogTrigger opens via touch with initialFocus='close', the SDK may leave focus on
  // the dialog container itself; move that initial container focus once to the close button.
  createEffect(
    () => ({ active: open() && props.initialFocus === 'close', el: contentEl() }),
    ({ active, el }) => {
      if (!active || !el) return
      let done = false
      const controller = new AbortController()
      const stop = () => {
        done = true
        controller.abort()
      }
      const redirect = () => {
        const closeButton = closeButtonEl
        if (done || document.activeElement !== el || !closeButton?.isConnected) return
        stop()
        closeButton.focus({ preventScroll: true })
      }
      el.addEventListener(
        'focusin',
        event => {
          if (event.target === el) queueMicrotask(redirect)
          else stop()
        },
        { signal: controller.signal },
      )
      if (document.activeElement === el) queueMicrotask(redirect)
      return stop
    },
  )

  const portalContainer = getModalPortalRoot()

  return (
    <Dialog
      open={open()}
      controller={props.controller}
      container={portalContainer}
      persistentElements={['.window-controls']}
      onOpenChange={(next, details) => {
        if (!next && props.closeDisabled) return
        if (!next || details.reason !== 'trigger-press') props.onFocusInteraction?.()
        props.onOpenChange?.(next)
        if (!next) props.onDismiss()
      }}
      modal={open()}
      closeOnOutsidePress={!props.closeDisabled}
    >
      <DialogBackdrop class="dialog-backdrop" />
      <DialogContent
        ref={el => { setContentEl(el) }}
        class={props.className ? `dialog ${props.className}` : 'dialog'}
        style={origin()}
        inert={!open()}
        initialFocus={resolvedInitialFocus()}
        finalFocus={props.finalFocus}
        data-initial-focus-quiet={suppressInitialFocus() ? '' : undefined}
        data-agent-hidden={agentHidden() ? '' : undefined}
        data-agent-capability={!agentHidden() ? props.agentCapability : undefined}
      >
        <div class="dialog-head">
          <DialogTitle>{props.title}</DialogTitle>
          <DialogClose
            ref={el => { closeButtonEl = el }}
            class="icon-button"
            disabled={props.closeDisabled}
            aria-label={props.closeLabel ?? '关闭'}
            data-agent-dialog-action={!agentHidden() ? props.agentCloseAction : undefined}
          >
            <X size={17} aria-hidden="true" />
          </DialogClose>
        </div>
        {props.children}
      </DialogContent>
    </Dialog>
  )
}
