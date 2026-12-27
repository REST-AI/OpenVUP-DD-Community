import type { SendDanmakuResult } from './live-danmaku.ts'
import type { DesktopAccountStatus } from './desktop-account.ts'
import type { pickNextWheelLine, ComposerFollowMode, SingleFlightSendQueue } from './danmaku-wheel.ts'
import type { Mixer } from './mixer.ts'
import type { RoomHistory } from './support-library.ts'

export type ComposerRoom = {
  roomId: string
  biliId: string
  name: string
  host?: string
  live: boolean | null
}

export type PanelTab = 'none' | 'emotes' | 'wheel' | 'library' | 'gift' | 'superchat'
export const unknownSendFailure: SendDanmakuResult = {
  ok: false,
  code: 'unavailable',
  delivery: 'unknown',
  error: '发送通道异常，请到直播间核对后再发。',
}

export type WheelJobView = {
  jobRoomId: string
  running: boolean
  followFocus: boolean
  boundAccountUid?: string
  sentCount: number
  nextAt?: number
  lastTarget?: string
  alert?: string
  lastLine: string
  note: string
}

export type WheelJobRuntime = {
  jobRoomId: string
  controller: AbortController
  timer?: number
  cursor: number
  lastIndex: number
  failures: number
  sentRef: number
  picked: ReturnType<typeof pickNextWheelLine>
}

export type ComposerProps = {
  mixer: Mixer
  history?: { current: RoomHistory }
  sendQueue: SingleFlightSendQueue
  rooms: readonly ComposerRoom[]
  activeBiliId?: string
  clickedBiliId?: string
  followMode: ComposerFollowMode
  open: boolean
  desktopMode?: boolean
  desktopAccountStatus?: DesktopAccountStatus | null
  desktopSendSupported?: boolean
  desktopPickerSupported?: boolean
  desktopEmoteRevision?: number
  onOpenChange: (open: boolean) => void
  onWheelRunningChange?: (running: boolean) => void
  onDanmakuSent?: (sent: { source: 'manual' | 'wheel'; roomId: string; messageId?: string; text: string }) => void
}
