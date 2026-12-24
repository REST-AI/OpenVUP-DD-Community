import { createMemo } from 'solid-js'
import type { LiveUpdate } from '../live-danmaku.ts'
import type { WallState } from './use-wall-state.ts'
import type { AccountSession } from './use-account-session.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'

export function useWallStatus(deps: {
  wallState: WallState
  accountSession: AccountSession
  liveRooms: LiveRooms
  wallFocus: WallFocus
}) {
  const { selected } = deps.wallState
  const { access } = deps.accountSession
  const { danmakuStates, liveLabels } = deps.liveRooms
  const { visible, activePinned, focused, danmakuRoom } = deps.wallFocus

  const samplesAgentAllowed = createMemo(() => {
    const mode = access().mode
    return mode !== 'account' && mode !== 'loading'
  })
  const localAgentAllowed = createMemo(() => access().mode === 'local')

  const ambientRoomId = createMemo(() => {
    const currentFocused = focused()
    const currentPinned = activePinned()
    return (currentFocused && currentPinned.includes(currentFocused.id) ? currentFocused.id : currentPinned[0])
      ?? currentFocused?.id ?? visible()[0]?.id
  })

  const entryRoom = createMemo(() => visible().find(room => room.id === ambientRoomId())?.bili)

  const danmakuStatus = createMemo(() => {
    const labels = liveLabels()
    if (!labels.size) return null
    const currentRoom = danmakuRoom()
    const states = danmakuStates()
    if (currentRoom?.bili) {
      const state = states[currentRoom.bili.id]
      if (state?.phase === 'unavailable') {
        return {
          className: 'inline-alert',
          text: `当前房间弹幕暂不可用${state.reason ? `（${state.reason}）` : ''}。`,
        }
      }
      if (state?.phase === 'retrying') {
        return {
          className: 'restricted-note',
          text: `当前房间弹幕正在重连${state.reason ? `（${state.reason}）` : ''}…`,
        }
      }
      return null
    }
    const problemStates = [...labels.keys()].map(id => states[id])
      .filter((state): state is LiveUpdate => state?.phase === 'unavailable' || state?.phase === 'retrying')
    if (!problemStates.length) return null
    const reason = problemStates.find(state => state.reason)?.reason
    return {
      className: 'restricted-note',
      text: `${problemStates.length} / ${labels.size} 路弹幕正在重连或暂不可用${reason ? `（${reason}）` : ''}。`,
    }
  })

  const selectedVisibleRooms = createMemo(() => {
    const currentSelected = selected()
    return visible().filter(room => currentSelected.includes(room.id))
  })

  return {
    samplesAgentAllowed, localAgentAllowed, ambientRoomId, entryRoom, danmakuStatus,
    selectedVisibleRooms,
  }
}

export type WallStatus = ReturnType<typeof useWallStatus>
