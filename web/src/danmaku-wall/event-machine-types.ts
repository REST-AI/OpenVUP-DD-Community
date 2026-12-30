import type { UidBank } from '../use-uid-bank.ts'
import type { DanmakuIdentitySettings, DanmakuSetup, RoomLabel } from '../danmaku-setup.ts'
import type { DDEventClientSnapshot } from '../dd-event-client-store.ts'
import type { DDEvent, DDEventKind, DDUidFootprint } from '../dd-events.ts'
import type { LiveRoom } from '../live-danmaku.ts'
import type { DDContextResponse, DDSearchResponse } from '../use-dd-event-engine.ts'

export type DDEventMachineProps = {
  apple: boolean
  active: boolean
  rooms: readonly LiveRoom[]
  roomMap: ReadonlyMap<string, RoomLabel>
  filter?: string
  mainFocusedRoomId?: string
  mainStudioRoomId?: string
  followingMain: boolean
  setup: DanmakuSetup
  singleRoomId?: string
  onIdentityChange: (roomId: string | undefined, patch: Partial<DanmakuIdentitySettings>) => void
  engineSnapshot: DDEventClientSnapshot
  paused: boolean
  onPausedChange: (paused: boolean) => void
  onFilterChange: (roomId: string | undefined) => void
  onSyncMainFocus: (roomId: string) => void
  onOpenMainStudio: (roomId: string, anchor?: { at: number; seq?: number }) => void
  onExitMainStudio?: () => void
  onToggleFollowMain?: (follow: boolean) => void
  onToggleHighlightUid: (uid: string) => void
  searchEngine: (params: {
    q?: string
    rooms?: readonly string[]
    kinds?: readonly DDEventKind[]
    minAmount?: number
    foldFreeGifts?: boolean
    limit?: number
    signal?: AbortSignal
  }) => Promise<DDSearchResponse>
  loadContextWindow: (params: {
    roomId: string
    at?: number
    seq?: number
    windowMs?: number
    signal?: AbortSignal
  }) => Promise<DDContextResponse>
  uidBank: UidBank
  loadUidFootprint: (uid: string, signal?: AbortSignal) => Promise<DDUidFootprint | undefined>
  onCreateMarker: (roomId: string, trigger?: DDEvent) => void
  onDeleteMarker: (id: string) => void
}
