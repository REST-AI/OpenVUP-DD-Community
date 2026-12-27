import { createSignal, onCleanup } from 'solid-js'
import { Check } from './icons.tsx'

async function copyRoomIdText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below when clipboard API is restricted.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    area.style.pointerEvents = 'none'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function RollingRoomId(props: {
  roomId: string
  roomName: string
  idleLabel?: string
  alwaysShowId?: boolean
  onCopied?: (roomId: string) => void
  onCopyFailed?: (roomId: string) => void
}) {
  const [copied, setCopied] = createSignal(false)
  let timer: number | undefined

  onCleanup(() => {
    if (timer !== undefined) window.clearTimeout(timer)
  })

  function handleCopy(event: MouseEvent) {
    event.preventDefault()
    event.stopPropagation()
    void copyRoomIdText(props.roomId).then(ok => {
      if (!ok) {
        props.onCopyFailed?.(props.roomId)
        return
      }
      setCopied(true)
      props.onCopied?.(props.roomId)
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(() => setCopied(false), 1200)
    })
  }

  return (
    <button
      type="button"
      class={[
        'rolling-id-pill',
        {
          'is-copied': copied(),
          'is-always-id': Boolean(props.alwaysShowId),
        },
      ]}
      data-testid={`rolling-room-id-${props.roomId}`}
      aria-label={`复制 ${props.roomName} 房间号 ${props.roomId}`}
      title={`点击复制房间号 ${props.roomId}`}
      onPointerDown={event => event.stopPropagation()}
      onClick={handleCopy}
    >
      <span class="rolling-id-face is-idle" aria-hidden="true">
        {props.alwaysShowId ? props.roomId : (props.idleLabel ?? '')}
      </span>
      <span class="rolling-id-face is-id" aria-hidden="true">
        {props.roomId}
      </span>
      <span class="rolling-id-face is-copied-face" aria-hidden="true">
        已复制 <Check size={10} strokeWidth={2.5} aria-hidden="true" />
      </span>
    </button>
  )
}
