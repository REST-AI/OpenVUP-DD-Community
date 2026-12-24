import { createSignal, onSettled, Show } from 'solid-js'
import { Portal } from '@solidjs/web'
import { captionAction, type WindowAction } from './native-titlebar.ts'

export function WindowControls() {
  const invoke = window.openvupDDWindow
  if (typeof invoke !== 'function') return null

  const [maximized, setMaximized] = createSignal(false)
  const toggleLabel = () => maximized() ? '向下还原' : '最大化'
  const root = document.documentElement
  let revision = 0
  let active = false

  async function run(action: WindowAction) {
    const query = action === 'attach' || action === 'isMaximized'
    const current = query ? ++revision : revision
    try {
      const value = await invoke!(action)
      if (query && current === revision) {
        setMaximized(value)
        if (action === 'attach') {
          active = true
          root.dataset.ddWindow = ''
        }
      }
      if (action === 'toggleMaximize') void run('isMaximized')
    } catch {
      // Never remove working controls unless the OS has taken over again.
      if (!active) return
      try {
        await invoke!('systemFrame')
        active = false
        delete root.dataset.ddWindow
      } catch { /* Keep the current controls available for a retry. */ }
    }
  }

  onSettled(() => {
    let pending = 0
    const refresh = () => {
      if (active && !pending) pending = requestAnimationFrame(() => {
        pending = 0
        void run('isMaximized')
      })
    }
    const onCaption = (event: MouseEvent) => {
      if (!active || !(event.target instanceof Element)
          || !event.target.matches('.topbar, .topbar > :is(.topbar-left, .topbar-center, .top-actions), .window-drag-space')) return
      const action = captionAction(event)
      if (!action) return
      event.preventDefault()
      void run(action)
    }
    document.addEventListener('mousedown', onCaption)
    window.addEventListener('resize', refresh)
    window.addEventListener('focus', refresh)
    void run('attach')
    return () => {
      revision++
      active = false
      cancelAnimationFrame(pending)
      document.removeEventListener('mousedown', onCaption)
      window.removeEventListener('resize', refresh)
      window.removeEventListener('focus', refresh)
      delete root.dataset.ddWindow
    }
  })

  // Dialogs make #root inert. Keep the caption buttons outside it so that
  // minimizing a window never requires closing an account or export dialog.
  return (
    <>
      <span class="window-drag-space" aria-hidden="true" />
      <Portal>
        <div class="window-controls" role="group" aria-label="窗口控制" data-agent-hidden="">
          <button type="button" aria-label="最小化" title="最小化" onClick={() => void run('minimize')}>
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6.5h10" /></svg>
          </button>
          <button type="button" aria-label={toggleLabel()} title={toggleLabel()} onClick={() => void run('toggleMaximize')}>
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <Show when={maximized()} fallback={<rect x="1.5" y="1.5" width="9" height="9" rx="1" />}>
                <path d="M3.5 2.5v-1h7v7h-1" />
                <rect x="1.5" y="3.5" width="7" height="7" rx=".75" />
              </Show>
            </svg>
          </button>
          <button class="window-close" type="button" aria-label="关闭窗口" title="关闭窗口" onClick={() => void run('close')}>
            <svg viewBox="0 0 12 12" aria-hidden="true"><path d="m1.5 1.5 9 9m0-9-9 9" /></svg>
          </button>
        </div>
      </Portal>
    </>
  )
}
