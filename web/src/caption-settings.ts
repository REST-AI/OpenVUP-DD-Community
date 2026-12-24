export type CaptionSelectionMode = 'focus' | 'smart' | 'all'
export type CaptionFontFamily = 'sans' | 'rounded' | 'serif' | 'mono'
export type CaptionWrapMode = 'balanced' | 'standard' | 'compact'
export type CaptionFillersMode = 'clean' | 'keep'
export type CaptionMaxLines = 1 | 2 | 3 | 4

export type CaptionSettings = {
  selectionMode: CaptionSelectionMode
  providerId: string
  fillers: CaptionFillersMode
  maxLines: CaptionMaxLines
  fontSize: number
  fontFamily: CaptionFontFamily
  wrapMode: CaptionWrapMode
  speechBandFilter: boolean
  backgroundOpacity: number
  showMusicLayer: boolean
  displayOffsetMs: number
}

export const CAPTION_SETTINGS_KEY = 'openvup-dd:captions-settings'
export const CAPTION_FONT_SIZE_MIN = 12
export const CAPTION_FONT_SIZE_MAX = 28
export const CAPTION_BG_OPACITY_MIN = 0
export const CAPTION_BG_OPACITY_MAX = 100
export const CAPTION_BG_OPACITY_DEFAULT = 82
export const CAPTION_DISPLAY_OFFSET_MIN_MS = 0
export const CAPTION_DISPLAY_OFFSET_MAX_MS = 3000
export const CAPTION_DISPLAY_OFFSET_STEP_MS = 50

export const CAPTION_FONT_STACKS: Record<CaptionFontFamily, string> = {
  sans: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
  rounded: 'ui-rounded, "SF Pro Rounded", "PingFang SC", "Hiragino Maru Gothic ProN", system-ui, sans-serif',
  serif: 'ui-serif, "Songti SC", "Noto Serif CJK SC", Georgia, serif',
  mono: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
}

export const CAPTION_FONT_LABELS: Record<CaptionFontFamily, string> = {
  sans: '系统无衬线',
  rounded: '圆体',
  serif: '系统衬线',
  mono: '等宽',
}

export const CAPTION_WRAP_LABELS: Record<CaptionWrapMode, string> = {
  balanced: '均衡换行',
  standard: '标准换行',
  compact: '紧凑换行',
}

export const defaultCaptionSettings: CaptionSettings = {
  selectionMode: 'focus',
  providerId: '',
  fillers: 'clean',
  maxLines: 2,
  fontSize: 16,
  fontFamily: 'sans',
  wrapMode: 'balanced',
  speechBandFilter: false,
  backgroundOpacity: CAPTION_BG_OPACITY_DEFAULT,
  showMusicLayer: true,
  displayOffsetMs: 0,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function parseCaptionSettings(raw: unknown): CaptionSettings {
  if (!isRecord(raw)) return { ...defaultCaptionSettings }

  const selectionMode: CaptionSelectionMode =
    raw.selectionMode === 'focus' || raw.selectionMode === 'smart' || raw.selectionMode === 'all'
      ? raw.selectionMode
      : defaultCaptionSettings.selectionMode

  const providerId = typeof raw.providerId === 'string'
    ? raw.providerId.trim().slice(0, 64)
    : defaultCaptionSettings.providerId

  const fillers: CaptionFillersMode =
    raw.fillers === 'keep' || raw.fillers === 'clean'
      ? raw.fillers
      : defaultCaptionSettings.fillers

  const maxLinesNum = typeof raw.maxLines === 'number' && Number.isFinite(raw.maxLines)
    ? Math.round(raw.maxLines)
    : defaultCaptionSettings.maxLines
  const maxLines: CaptionMaxLines =
    maxLinesNum === 1 || maxLinesNum === 2 || maxLinesNum === 3 || maxLinesNum === 4
      ? maxLinesNum
      : defaultCaptionSettings.maxLines

  const fontSize = typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize)
    ? Math.max(CAPTION_FONT_SIZE_MIN, Math.min(CAPTION_FONT_SIZE_MAX, Math.round(raw.fontSize)))
    : defaultCaptionSettings.fontSize

  const fontFamily: CaptionFontFamily =
    raw.fontFamily === 'sans' || raw.fontFamily === 'rounded' || raw.fontFamily === 'serif' || raw.fontFamily === 'mono'
      ? raw.fontFamily
      : defaultCaptionSettings.fontFamily

  const wrapMode: CaptionWrapMode =
    raw.wrapMode === 'balanced' || raw.wrapMode === 'standard' || raw.wrapMode === 'compact'
      ? raw.wrapMode
      : defaultCaptionSettings.wrapMode

  const speechBandFilter = typeof raw.speechBandFilter === 'boolean'
    ? raw.speechBandFilter
    : defaultCaptionSettings.speechBandFilter

  const backgroundOpacity = typeof raw.backgroundOpacity === 'number' && Number.isFinite(raw.backgroundOpacity)
    ? Math.max(CAPTION_BG_OPACITY_MIN, Math.min(CAPTION_BG_OPACITY_MAX, Math.round(raw.backgroundOpacity)))
    : defaultCaptionSettings.backgroundOpacity

  const showMusicLayer = typeof raw.showMusicLayer === 'boolean'
    ? raw.showMusicLayer
    : defaultCaptionSettings.showMusicLayer

  const displayOffsetMs = typeof raw.displayOffsetMs === 'number' && Number.isFinite(raw.displayOffsetMs)
    ? Math.max(CAPTION_DISPLAY_OFFSET_MIN_MS, Math.min(CAPTION_DISPLAY_OFFSET_MAX_MS, Math.round(raw.displayOffsetMs)))
    : defaultCaptionSettings.displayOffsetMs

  return {
    selectionMode,
    providerId,
    fillers,
    maxLines,
    fontSize,
    fontFamily,
    wrapMode,
    speechBandFilter,
    backgroundOpacity,
    showMusicLayer,
    displayOffsetMs,
  }
}

export function loadCaptionSettings(storage?: Pick<Storage, 'getItem'>): CaptionSettings {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
    const raw = store?.getItem(CAPTION_SETTINGS_KEY)
    if (!raw) return { ...defaultCaptionSettings }
    return parseCaptionSettings(JSON.parse(raw))
  } catch {
    return { ...defaultCaptionSettings }
  }
}

export function saveCaptionSettings(settings: CaptionSettings, storage?: Pick<Storage, 'setItem'>): boolean {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
    if (!store) return false
    store.setItem(CAPTION_SETTINGS_KEY, JSON.stringify(settings))
    return true
  } catch {
    return false
  }
}

const CJK_FILLER_BOUNDARY = /(^|[，。！？、,.!?…\s])(?:嗯+|呃+|额+|啊+|那个|就是说|然后呢)(?=[，、,…\s]+)/g
const EN_FILLER_BOUNDARY = /(^|[,.\s!?])(?:uh+|um+|er+|erm+)(?=[,\s…]+)/gi

/**
 * Conservative client-side fallback display cleaner used ONLY when the user
 * requests `fillers: 'clean'` on a provider whose `fillers` capability flag is
 * false. Never blanks an entire utterance if nothing meaningful remains.
 */
export function cleanDisplayFillers(text: string): string {
  const original = text.trim()
  if (!original) return ''
  let cleaned = original
    .replace(CJK_FILLER_BOUNDARY, '$1')
    .replace(EN_FILLER_BOUNDARY, '$1')
    .replace(/^[，、,…\s]+/, '')
    .replace(/([，。！？、,.!?]){2,}/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return original
  return cleaned
}
