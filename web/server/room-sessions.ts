/** Reconnecting the transport is not a new show. Only a transition back
 * to LIVE after PREPARING separates adjacent gift bursts. */
export function createRoomSessions() {
  const history = new Map<string, { number: number; offline: boolean }>()

  function observe(roomId: string, command: 'PREPARING' | 'LIVE') {
    const state = history.get(roomId) ?? { number: 1, offline: false }
    if (command === 'PREPARING') state.offline = true
    else if (state.offline) {
      state.offline = false
      state.number++
    }
    history.delete(roomId)
    history.set(roomId, state)
    if (history.size > 256) history.delete(history.keys().next().value!)
  }

  return { observe, id: (roomId: string) => `${roomId}:s${history.get(roomId)?.number ?? 1}` }
}
