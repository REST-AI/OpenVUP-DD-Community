export type WindowAction = 'attach' | 'systemFrame' | 'isMaximized' | 'drag' | 'minimize' | 'toggleMaximize' | 'close'
export type WindowBridge = (action: WindowAction) => Promise<boolean>

declare global {
  interface Window {
    readonly openvupDDWindow?: WindowBridge
  }
}

// Act only on bare header surfaces. Child buttons, labels, links, room strips
// and popovers must retain their own pointer and double-click gestures.
export function captionAction(event: Pick<MouseEvent, 'button' | 'buttons' | 'detail' | 'defaultPrevented'>) {
  if (event.defaultPrevented || event.button !== 0 || event.buttons !== 1) return
  return event.detail === 2 ? 'toggleMaximize' : 'drag'
}
