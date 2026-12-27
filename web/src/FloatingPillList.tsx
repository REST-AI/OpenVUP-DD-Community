import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

/**
 * S2 Floating Glass Pill list wrapper.
 * Drives a single GPU-composited sliding pill behind options so selection changes
 * never cause layout shift, border clashes, or focus-outline collisions.
 */
export function FloatingPillList(props: {
  id?: string
  class?: string
  role?: JSX.AriaAttributes['role']
  tabindex?: number
  'aria-label'?: string
  selectedIndex: number
  itemHeight?: number
  gap?: number
  paddingTop?: number
  paddingX?: number
  onKeyDown?: JSX.EventHandler<HTMLDivElement, KeyboardEvent>
  ref?: (el: HTMLDivElement) => void
  children: JSX.Element
}) {
  const itemHeight = () => props.itemHeight ?? 32
  const gap = () => props.gap ?? 2
  const paddingTop = () => props.paddingTop ?? 0
  const paddingX = () => props.paddingX ?? 0

  return (
    <div
      ref={props.ref}
      id={props.id}
      role={props.role}
      tabindex={props.tabindex}
      aria-label={props['aria-label']}
      class={['floating-pill-list', props.class]}
      style={{
        '--pill-item-h': `${itemHeight()}px`,
        '--pill-gap': `${gap()}px`,
        '--pill-pad-top': `${paddingTop()}px`,
        '--pill-pad-x': `${paddingX()}px`,
      }}
      onKeyDown={props.onKeyDown}
    >
      <Show when={props.selectedIndex >= 0}>
        <div
          class="floating-pill-thumb"
          aria-hidden="true"
          style={{
            transform: `translate3d(0, ${props.selectedIndex * (itemHeight() + gap())}px, 0)`,
          }}
        />
      </Show>
      {props.children}
    </div>
  )
}
