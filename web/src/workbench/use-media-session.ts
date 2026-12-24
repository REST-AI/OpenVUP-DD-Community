import { createSignal, onSettled } from 'solid-js'
import { Mixer } from '../mixer.ts'
import { CaptionManager } from '../caption-manager.ts'
import { loadCaptionSettings, saveCaptionSettings, type CaptionSettings } from '../caption-settings.ts'
import { SwitchQueue } from '../quality.ts'
import { PlaybackRecovery } from '../playback-recovery.ts'
import { AutoFocusTracker } from '../auto-focus.ts'

export function useMediaSession() {
  const mixer = new Mixer()
  const captionManager = new CaptionManager(mixer)
  const queue = new SwitchQueue(2)
  const recovery = new PlaybackRecovery()
  const autoFocusTracker = new AutoFocusTracker()
  const [captionSettings, setCaptionSettings] = createSignal<CaptionSettings>(loadCaptionSettings())
  const [captionSnapshot, setCaptionSnapshot] = createSignal(captionManager.getSnapshot())

  function updateCaptionSettings(patch: Partial<CaptionSettings>) {
    setCaptionSettings(previous => {
      const next = { ...previous, ...patch }
      saveCaptionSettings(next)
      return next
    })
  }

  async function toggleCaptions() {
    if (captionSnapshot().enabled) {
      captionManager.disable()
      return
    }
    await captionManager.enable()
  }

  onSettled(() => {
    const unsubscribe = captionManager.subscribe(setCaptionSnapshot)
    return () => {
      unsubscribe()
      captionManager.dispose()
    }
  })

  return {
    mixer, recovery, captionManager, queue, autoFocusTracker, captionSettings, captionSnapshot,
    updateCaptionSettings, toggleCaptions,
  }
}

export type MediaSession = ReturnType<typeof useMediaSession>
