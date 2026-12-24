import { createMemo, Show } from 'solid-js'
import { DanmakuFlow } from '../DanmakuFlow.tsx'
import { createSolidFeedState } from './feed.ts'
import { WALL_RENDERER, type DanmakuWallFlowProps } from './types.ts'

export function DanmakuWallFlow(props: DanmakuWallFlowProps) {
  const { feed } = createSolidFeedState(() => props.store)
  const history = createMemo(() => (props.filter ? feed().byRoom[props.filter] : feed()))
  const streamKey = createMemo(() => `${props.streamVersion}:${props.filter ?? ''}`)

  return (
    <Show when={streamKey()} keyed>
      <DanmakuFlow
        messages={history()?.messages ?? []}
        total={history()?.total ?? 0}
        roomMap={props.roomMap}
        filter={props.filter}
        paused={props.paused}
        settings={props.settings}
        skipRequest={props.skipRequest}
        allowSuperChatInline={false}
        renderer={WALL_RENDERER}
      />
    </Show>
  )
}
