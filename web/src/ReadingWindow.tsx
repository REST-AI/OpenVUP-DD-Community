import { createEffect, createMemo, createSignal, Show } from 'solid-js'

/** Keep the actual rows, including expanded details, still while reading history. */
export function useReadingWindow<T>(source: () => readonly T[], key: (row: T) => string, scope: () => string) {
  const [snapshot, setSnapshot] = createSignal<{ rows: readonly T[]; keys: Set<string> }>()
  let list: HTMLOListElement | undefined

  function resume() {
    setSnapshot(undefined)
    if (list) list.scrollTop = 0
  }

  createEffect(scope, resume)
  const rows = createMemo(() => snapshot()?.rows ?? source())
  const pending = createMemo(() => {
    const frozen = snapshot()
    if (!frozen) return 0
    let count = 0
    for (const item of source()) if (!frozen.keys.has(key(item))) count++
    return count
  })

  function onScroll(event: Event & { currentTarget: HTMLOListElement }) {
    list = event.currentTarget
    if (list.scrollTop <= 1) setSnapshot(undefined)
    else if (list.scrollTop > 48 && !snapshot()) {
      const current = source()
      setSnapshot({ rows: current, keys: new Set(current.map(key)) })
    }
  }

  return { rows, pending, resume, onScroll }
}

export function ReadingNotice(props: { count: number; resume: () => void; testId: string }) {
  return (
    <Show when={props.count > 0}>
      <li class="dd-reading-notice" role="presentation">
        <button
          type="button"
          class="studio-scroll-freeze-pill"
          data-testid={props.testId}
          onClick={() => props.resume()}
        >
          {props.count} 条新事件 · 回顶部
        </button>
      </li>
    </Show>
  )
}
