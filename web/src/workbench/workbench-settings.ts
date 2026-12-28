import { QualityDirector } from '../quality-director.ts'
import { parseComposerFollowMode, type ComposerFollowMode } from '../danmaku-wheel.ts'
import { DEFAULT_GIFT_OVERLAY, parseGiftOverlayThreshold, type GiftOverlaySettings } from '../gift-display.ts'

export const tutorialSeenKey = 'openvup-dd:tutorial-seen'
export const superChatOverlayKey = 'openvup-dd:superchat-overlay'
export const giftOverlayKey = 'openvup-dd:gift-overlay'
export const themeKey = 'openvup-dd:theme'
export const mirrorLayoutKey = 'openvup-dd:mirror-layout'
export const composerFollowModeKey = 'openvup-dd:composer-follow-mode'
export type Appearance = 'dark' | 'light'
export type AddOpenSource = 'default' | 'pointer' | 'close'

export function classifyAddOpenSource(event?: MouseEvent): AddOpenSource {
  if (!event) return 'default'
  const pointerType = 'pointerType' in event ? (event as PointerEvent).pointerType : undefined
  if (pointerType === 'touch') return 'close'
  if (pointerType === 'pen' || (event.detail > 0 && pointerType !== '')) return 'pointer'
  return 'close'
}

export function readSuperChatOverlay() {
  const defaults = { visible: false, opacity: 65 }
  try {
    const saved = JSON.parse(localStorage.getItem(superChatOverlayKey) ?? 'null')
    return {
      visible: saved?.visible === true,
      opacity: Number.isInteger(saved?.opacity) && saved.opacity >= 0 && saved.opacity <= 100
        ? saved.opacity as number : defaults.opacity,
    }
  } catch { return defaults }
}

export function readGiftOverlay(): GiftOverlaySettings {
  try {
    const saved = JSON.parse(localStorage.getItem(giftOverlayKey) ?? 'null')
    if (!saved || typeof saved !== 'object') return { ...DEFAULT_GIFT_OVERLAY }
    return {
      threshold: parseGiftOverlayThreshold(saved.threshold),
      opacity: Number.isInteger(saved.opacity) && saved.opacity >= 0 && saved.opacity <= 100
        ? saved.opacity as number
        : DEFAULT_GIFT_OVERLAY.opacity,
    }
  } catch {
    return { ...DEFAULT_GIFT_OVERLAY }
  }
}

export function readInitialAppearance(): Appearance {
  try { return localStorage.getItem(themeKey) === 'light' ? 'light' : 'dark' } catch { return 'dark' }
}

export function readInitialMirrorLayout(): boolean {
  try { return localStorage.getItem(mirrorLayoutKey) === '1' } catch { return false }
}

export function readInitialComposerFollowMode(): ComposerFollowMode {
  try { return parseComposerFollowMode(localStorage.getItem(composerFollowModeKey)) }
  catch { return 'clicked' }
}

export function readInitialWelcome(): boolean {
  try { return localStorage.getItem(tutorialSeenKey) !== '1' } catch { return true }
}

export function createQualityDirector(): QualityDirector {
  try { return new QualityDirector(localStorage) } catch { return new QualityDirector() }
}
