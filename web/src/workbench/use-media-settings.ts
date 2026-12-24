import { createEffect, createSignal, onSettled } from 'solid-js'
import type { ManualPan } from '../mixer.ts'
import { initialDiagnostics } from './room-sources.ts'
import { createQualityDirector } from './workbench-settings.ts'
import type { WallState } from './use-wall-state.ts'

export function useMediaSettings(wallState: WallState) {
  const { rooms } = wallState

  const qualityDirector = createQualityDirector()
  onSettled(() => qualityDirector.start())
  createEffect(
    () => rooms(),
    currentRooms => {
      qualityDirector.retainRooms(new Set(currentRooms.map(room => room.id)))
    },
  )

  const [diagonal, setDiagonal] = createSignal('')
  const [distance, setDistance] = createSignal('')
  const [diagnostics, setDiagnostics] = createSignal(initialDiagnostics)
  const [renderPerf, setRenderPerf] = createSignal({ jankFrames: 0, avgFrameMs: 16.6 })
  const [audio, setAudio] = createSignal(false)
  const [audioError, setAudioError] = createSignal(false)
  const [audioMode, setAudioMode] = createSignal<'focus' | 'mix'>('focus')
  const [mixTracks, setMixTracks] = createSignal<Map<string, number> | undefined>(undefined)
  const [manualPans, setManualPans] = createSignal<Map<string, ManualPan>>(new Map())
  const [hoverAudio, setHoverAudio] = createSignal(true)
  const [autoFocusEnabled, setAutoFocusEnabled] = createSignal(false)
  const [autoFocusNote, setAutoFocusNote] = createSignal('')
  const [restrictedAudioCount, setRestrictedAudioCount] = createSignal(0)
  const [ambient, setAmbient] = createSignal(10)
  const [master, setMaster] = createSignal(80)
  const [mutes, setMutes] = createSignal<Set<string>>(new Set())

  return {
    qualityDirector, diagonal, setDiagonal, distance, setDistance, diagnostics, setDiagnostics,
    renderPerf, setRenderPerf, audio, setAudio, audioError, setAudioError, audioMode, setAudioMode,
    mixTracks, setMixTracks, manualPans, setManualPans, hoverAudio, setHoverAudio,
    autoFocusEnabled, setAutoFocusEnabled, autoFocusNote, setAutoFocusNote, restrictedAudioCount,
    setRestrictedAudioCount, ambient, setAmbient, master, setMaster, mutes, setMutes,
  }
}

export type MediaSettings = ReturnType<typeof useMediaSettings>
