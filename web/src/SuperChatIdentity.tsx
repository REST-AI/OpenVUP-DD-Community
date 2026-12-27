import { createMemo, createSignal, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Check, ChevronRight, Copy } from './icons.tsx'
import { emoteUrl, superChatPrice, type SuperChat } from './live-danmaku.ts'

// Studio's three display tiers are independent of platform expiry and progress.
export function superChatCardClass(amount: number) {
  const tier = amount >= 500 ? 'S' : amount >= 100 ? 'A' : 'B'
  return 'studio-glass-card model-l sc-event is-tier-' + tier
}

export function SuperChatIdentity(props: {
  message: SuperChat
  roomName?: string
  onFocusRoom?: (roomId: string) => void
  onCopyUid?: (uid: string) => void
  uidCopied?: boolean
  children: JSX.Element
}) {
  const [failed, setFailed] = createSignal('')
  const src = createMemo(() => emoteUrl(props.message.avatar))
  const sender = () => props.message.sender?.trim() || '未提供昵称'
  const room = () => props.roomName || '直播间 ' + props.message.roomId
  return (
    <>
      <span class="sc-card-avatar" aria-hidden="true">
        <Show when={src() && src() !== failed()} fallback={Array.from(sender())[0]}>
          <img src={src()} alt="" loading="lazy" referrerpolicy="no-referrer"
            onError={e => setFailed(e.currentTarget.getAttribute('src') ?? '')} />
        </Show>
      </span>
      <div class="sc-identity">
        <Show when={props.onCopyUid && props.message.senderUid} fallback={
          <strong class="sc-card-sender" title={sender()}>{sender()}</strong>
        }>
          {uid => (
            <button
              type="button"
              class="studio-name-btn sc-name"
              data-copied={props.uidCopied ? '' : undefined}
              aria-label={`复制 UID ${uid()} · ${sender()}`}
              onClick={() => props.onCopyUid?.(uid())}
            >
              <span class="sc-card-sender" title={sender()}>{sender()}</span>
              <span class="sc-uid" aria-hidden="true">
                UID {uid()}
                <Show when={props.uidCopied} fallback={<Copy size={12} />}>
                  <Check size={12} />
                </Show>
              </span>
            </button>
          )}
        </Show>
        <Show when={props.onFocusRoom} fallback={
          <span class="dd-room-label" title={room() + ' · ' + props.message.roomId}>
            <span>{room()}</span>
          </span>
        }>
          {focus => (
            <button type="button" class="sc-card-room" title={`聚焦到 ${room()} · ${props.message.roomId}`}
              onClick={() => focus()(props.message.roomId)}>
              <span>{room()}</span><ChevronRight size={11} aria-hidden="true" />
            </button>
          )}
        </Show>
      </div>
      <div class="sc-figures">
        {props.children}
        <strong class="sc-card-price">{superChatPrice(props.message.amount)}</strong>
      </div>
    </>
  )
}
