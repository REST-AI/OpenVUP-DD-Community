import { createMemo } from 'solid-js'
import { connectionSummary } from '../live-feed-store.ts'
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
    const states = danmakuStates()
    const current = danmakuRoom()?.bili?.id
    const problems = [...labels.keys()].flatMap(id => {
      const state = states[id]
      return state?.phase === 'unavailable' || state?.phase === 'retrying'
        ? [{ state, name: labels.get(id)?.name ?? id }] : []
    })
    return {
      summary: connectionSummary(labels.keys(), states),
      problems: problems.sort((a, b) => Number(b.state.roomId === current) - Number(a.state.roomId === current)),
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
