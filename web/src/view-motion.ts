import { createEffect } from 'solid-js'
import { CONTROLS_EASE } from './controls-motion.ts'

// Animate only the destination. The prior subscription, keyboard target and
// playback mode must change immediately, even during a rapid reversal.
export function createViewMotion(
  index: () => number,
  surface: (current: number, previous: number) => HTMLElement | null | undefined,
  axis: 'X' | 'Y' = 'X',
) {
  createEffect(index, (current, previous) => {
    if (previous === undefined || previous === current) return
    const panel = surface(current, previous)
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    if (!panel?.isConnected || !panel.animate || document.hidden || reduced.matches) return
    const step = current > previous ? 8 : -8
    const animation = panel.animate([
      { opacity: 0.45, transform: `translate${axis}(${step}px)` },
      { opacity: 1, transform: 'none' },
    ], { id: 'dd-view', duration: 165, easing: CONTROLS_EASE })
    const cancel = () => animation.cancel()
    const detach = () => reduced.removeEventListener('change', cancel)
    reduced.addEventListener('change', cancel)
    animation.finished.then(detach, detach)
    return () => {
      detach()
      animation.cancel()
    }
  })
}
