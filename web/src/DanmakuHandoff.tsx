import { createPanelContent } from './panel-presence.ts'
import { createSignal, Show } from 'solid-js'
import type { DDEvent } from './dd-events.ts'
import { BookOpen, X } from './icons.tsx'

const [notice, setNotice] = createSignal('')
let active: AbortController | undefined
let dismiss: number | undefined

const outcomes = {
  exact: '弹幕机已定位到原事件',
  nearby: '弹幕机已显示附近记录，未精确命中',
  empty: '弹幕机没有找到该时段的记录',
  failed: '弹幕机未能读取记录，请重试',
  expired: '本次定位已过期，请重试',
}

async function post(action: 'create' | 'status', body: object, signal: AbortSignal) {
  const response = await fetch('/api/dd/live/handoff/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal, cache: 'no-store', redirect: 'error',
  })
  if (!response.ok) throw Error()
  return await response.json()
}

function clearNotice() {
  window.clearTimeout(dismiss)
  active?.abort()
  active = undefined
  setNotice('')
}

async function openReview(roomId: string, event?: DDEvent) {
  if (active || event?.retracted) return
  clearNotice()
  const operation = new AbortController()
  active = operation
  const deadline = window.setTimeout(() => operation.abort(), 30000)
  let popup: Window | null = null
  let failure = '无法创建定位，请检查 DD 本机服务后重试'
  try {
    const openNative = window.openvupDDDesktopAccount?.openDanmaku ?? window.openvupDDOpenDanmaku
    if (!openNative) {
      if (window.openvupDDDesktopAccount || location.origin !== 'http://127.0.0.1:5341') {
        setNotice('请使用新版 DD 桌面端或本机 127.0.0.1:5341')
        return
      }
      // Reserve the tab during the user gesture, and sever its opener before navigation.
      popup = window.open('about:blank', '_blank')
      if (!popup) {
        setNotice('请允许 DD 打开新标签页后重试')
        return
      }
      popup.opener = null
    }
    setNotice('正在打开弹幕机…')
    const anchor = event
      ? { roomId: event.roomId, at: event.occurredAt, seq: event.seq, roomSessionId: event.roomSessionId }
      : { roomId, at: Date.now() }
    const { ticket } = await post('create', anchor, operation.signal)
    operation.signal.throwIfAborted()
    if (typeof ticket !== 'string' || !/^[a-f0-9]{32}$/.test(ticket)) throw Error()
    failure = '无法打开弹幕机，请确认已安装支持联动的版本'
    if (openNative) {
      await Promise.race([
        openNative(ticket),
        new Promise<never>((_, reject) => {
          operation.signal.addEventListener('abort', () => reject(operation.signal.reason), { once: true })
        }),
      ])
    } else if (popup && !popup.closed) {
      popup.location.replace('http://127.0.0.1:5299/dd-review.html#' + ticket)
      popup = null
    } else throw Error()
    operation.signal.throwIfAborted()
    failure = '未收到弹幕机确认，请检查本机服务后重试'
    setNotice('等待弹幕机接收…')
    while (!operation.signal.aborted) {
      const { status } = await post('status', { ticket }, operation.signal)
      operation.signal.throwIfAborted()
      if (status === 'claimed') setNotice('弹幕机正在查找记录…')
      else if (status !== 'pending') {
        if (typeof status !== 'string' || !Object.hasOwn(outcomes, status)) throw Error()
        setNotice(!event && status === 'nearby'
          ? '弹幕机已显示该房间的附近记录'
          : outcomes[status as keyof typeof outcomes])
        return
      }
      await new Promise(resolve => window.setTimeout(resolve, 650))
    }
    throw Error()
  } catch {
    if (active === operation) setNotice(operation.signal.aborted ? '弹幕机响应超时，请确认已启动后重试' : failure)
  } finally {
    popup?.close()
    window.clearTimeout(deadline)
    if (active === operation) {
      active = undefined
      dismiss = window.setTimeout(clearNotice, 8000)
    }
  }
}

export function HandoffNotice() {
  const panel = createPanelContent(() => notice() || undefined)
  return (
    <Show when={panel.shown()}>
      <div data-dd-panel={panel.phase()} inert={panel.leaving()} class="dd-capture-toast dd-handoff-notice" data-testid="dd-handoff-notice">
        <span role="status">{panel.value()}</span>
        <button type="button" class="dd-capture-toast-close" aria-label="关闭弹幕机定位提示" onClick={clearNotice}>
          <X size={14} />
        </button>
      </div>
    </Show>
  )
}

export function HandoffButton(props: { class: string; roomId: string; event?: DDEvent; roomName?: string }) {
  const label = () => props.event ? '在弹幕机查看此事件' : '在弹幕机查看 ' + (props.roomName ?? props.roomId)
  return (
    <Show when={!props.event?.retracted}>
      <button type="button" class={props.class} aria-label={label()} title={label()} data-testid="dd-handoff"
        onClick={e => {
          e.stopPropagation()
          void openReview(props.roomId, props.event)
        }}
      >
        <Show when={props.roomName} fallback="弹幕机"><BookOpen size={15} aria-hidden="true" /></Show>
      </button>
    </Show>
  )
}
