import { createEffect, createMemo } from 'solid-js'
import type { AudienceByRoom } from '../live-feed-store.ts'
import type { LiveUpdate } from '../live-danmaku.ts'
import type { AccountSession } from './use-account-session.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'

export function useDanmakuFeed(
  accountSession: AccountSession,
  liveRooms: LiveRooms,
  wallFocus: WallFocus,
) {
  const { liveAccess } = accountSession
  const { setDanmakuStates, setDanmakuAudience, setOwnMessageIds, liveLabels } = liveRooms
  const { collaborationFocus } = wallFocus

  const danmakuWallHref = createMemo(() => {
    const biliIds = [...liveLabels().keys()]
    return biliIds.length
      ? `?view=danmaku&mode=events&rooms=${encodeURIComponent(biliIds.join(','))}`
      : '?view=danmaku&mode=events'
  })

  const danmakuEventsHref = createMemo(() => {
    const biliIds = [...liveLabels().keys()]
    return biliIds.length
      ? `?view=danmaku&mode=events&rooms=${encodeURIComponent(biliIds.join(','))}`
      : '?view=danmaku&mode=events'
  })

  const collaborationEventsHref = createMemo(() => {
    const group = collaborationFocus()
    if (!group) return undefined
    const ids = [...liveLabels().keys()].filter(id => group.members.has(id))
    return `?view=danmaku&mode=events&rooms=${encodeURIComponent(ids.join(','))}&follow=0`
  })

  function handleDanmakuStates(states: Record<string, LiveUpdate>) {
    setDanmakuStates(states)
  }

  function handleDanmakuAudience(audience: AudienceByRoom) {
    setDanmakuAudience(audience)
  }

  function handleDanmakuSent({ roomId, messageId }: { roomId: string; messageId?: string; text: string }) {
    if (!messageId) return
    const entry = `${roomId}:${messageId}`
    setOwnMessageIds(previous => {
      if (previous.has(entry)) return previous
      const next = new Set(previous)
      next.add(entry)
      while (next.size > 120) next.delete(next.values().next().value!)
      return next
    })
  }

  createEffect(
    () => ({ access: liveAccess(), count: liveLabels().size }),
    ({ access: currentAccess, count }) => {
      if (!currentAccess || !count) setDanmakuStates({})
    },
  )

  return {
    danmakuWallHref, danmakuEventsHref, collaborationEventsHref, handleDanmakuStates,
    handleDanmakuAudience, handleDanmakuSent,
  }
}

export type DanmakuFeed = ReturnType<typeof useDanmakuFeed>
