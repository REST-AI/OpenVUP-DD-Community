import { createSignal, Show } from 'solid-js'
import { liveApi, type LiveUpdate } from './live-danmaku.ts'

export function RoomRetry(props: { state?: LiveUpdate; name: string }) {
  const [pending, setPending] = createSignal<string>()
  const [failed, setFailed] = createSignal<string>()
  async function retry() {
    const state = props.state
    if (!state?.retryId || pending() === state.retryId) return
    setPending(state.retryId)
    setFailed(undefined)
    try {
      const result = await fetch(`${liveApi}retry?room=${encodeURIComponent(state.roomId)}`, {
        method: 'POST', headers: { 'X-DD-Retry': state.retryId }, signal: AbortSignal.timeout(5000),
      })
      if (!result.ok) setFailed(state.retryId)
    } catch { setFailed(state.retryId) }
    finally { if (pending() === state.retryId) setPending(undefined) }
  }
  return (
    <Show when={props.state?.retryId}>
      {id => (
        <button type="button" class="danmaku-inline-btn" disabled={pending() === id()}
          title={props.state?.reason} aria-label={`重试 ${props.name} 的弹幕连接`} onClick={retry}>
          {failed() === id() ? '请求失败，重试' : '重试'}
        </button>
      )}
    </Show>
  )
}
