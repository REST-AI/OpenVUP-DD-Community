import { Match, Switch } from 'solid-js'
import { Check, CircleHelp, Send, X } from './icons.tsx'
import type { SendDanmakuResult } from './live-danmaku.ts'

export function receiptKind(result: SendDanmakuResult) {
  if (result.ok) return 'sent'
  if (result.delivery === 'unknown') return 'unknown'
  return result.code === 'rate-limited' ? 'limited' : 'rejected'
}

export type ReceiptKind = ReturnType<typeof receiptKind>

export function ReceiptIcon(props: { kind?: ReceiptKind }) {
  return (
    <Switch fallback={<Send size={14} />}>
      <Match when={props.kind === 'sent'}><Check size={16} /></Match>
      <Match when={props.kind === 'rejected'}><X size={16} /></Match>
      <Match when={props.kind === 'unknown'}><CircleHelp size={15} /></Match>
      <Match when={props.kind === 'limited'}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
          <circle cx="8" cy="8" r="6.5" /><path d="M8 4v4l3 2" stroke-linecap="round" />
        </svg>
      </Match>
    </Switch>
  )
}
