import { chooseLevel, SwitchQueue, type Level, type Mode, type Pixels } from './quality.ts'

export const BILIBILI_ORIGINAL_QN = 10000

export type OriginalStatus = 'original' | 'fallback' | 'discovering' | 'not-applicable'
export type Pressure = 'healthy' | 'network' | 'decode' | 'render'
type Reason = Exclude<Pressure, 'healthy'> | 'size' | 'manual' | 'original' | 'native' | 'single' | 'confirmed'
export type QualityOption = Level & { key: string; label: string; qn?: number }
export type QualityRoomView = {
  id: string; name: string; options: { key: string; label: string }[]; preference: string | null
  activeLabel: string | null; targetLabel: string | null; reason: Reason; native: boolean
  acceptedReduction: string | null; originalStatus: OriginalStatus
}
export type MachineProfileRow = {
  rooms: number; samples: number; measuredAt: number; throughputMbps: number | null; decodeDropPct: number | null
  renderFrameMs: number | null; renderJankPct: number | null; pressure: Pressure
  videoMpixPerSecond?: number | null; maxStableMpixPerSecond?: number | null; autoStepDown?: number; limitCause?: Pressure
}
export type QualitySuggestion = {
  roomId: string; roomName: string; from: string; to: string; key: string; cause: Exclude<Pressure, 'healthy'>
}
type Snapshot = { mode: Mode; rooms: QualityRoomView[]; profiles: MachineProfileRow[]; suggestions: QualitySuggestion[] }
export type Transfer = { start: number; end: number; bytes: number }
export type PlaybackCounters = { frames: number | null; dropped: number | null; stalls: number; playing: boolean; transfers: Transfer[]; width?: number; height?: number }
export type RenderWindow = { frameMs: number | null; jankPct: number | null }
type Input = {
  name: string; options: QualityOption[]; active: string | null; observedLabel?: string; demand: Pixels; priority: number; native: boolean
  isBili?: boolean; discovering?: boolean
  sample: () => PlaybackCounters | undefined
}
type Entry = { input: Input; preference: string | null; target: string | null; reason: Reason; cut: number; cause: Pressure; bad: number; good: number; previous?: PlaybackCounters }
const profileKey = 'openvup-dd:quality-profile:v1'
const nullRender: RenderWindow = { frameMs: null, jankPct: null }

export function sanitizeBiliQualityLabel(qn: number, rawLabel?: string): string {
  const trimmed = rawLabel?.trim() ?? ''
  if (qn === BILIBILI_ORIGINAL_QN) return trimmed || '原画'
  if (!trimmed || trimmed === '原画') {
    if (qn === 30000) return '杜比'
    if (qn === 20000) return '4K'
    if (qn === 400) return '蓝光'
    if (qn === 250) return '超清'
    if (qn === 150) return '高清'
    if (qn === 80) return '流畅'
    return `QN ${qn}`
  }
  return trimmed
}

// Parallel requests share one connection budget. Divide all bytes by the union of their busy intervals.
export function aggregateThroughput(transfers: Transfer[]) {
  const valid = transfers.filter(t => t.end > t.start && t.bytes > 0).sort((a, b) => a.start - b.start)
  if (!valid.length) return null
  let end = -Infinity, busy = 0, bytes = 0
  for (const t of valid) {
    busy += Math.max(0, t.end - Math.max(t.start, end))
    end = Math.max(end, t.end)
    bytes += t.bytes
  }
  return busy > 0 ? bytes * 8 / (busy * 1000) : null
}

export function hlsQualityOptions(levels: Level[]): QualityOption[] {
  const options = levels.map(level => {
    const rate = Math.round(level.bitrate / 1000) + ' kbps'
    const duplicateHeight = levels.some(other => other.index !== level.index && other.height === level.height)
    let label = level.bitrate ? rate : '源流'
    if (level.height) label = level.height + 'p' + (duplicateHeight ? ' · ' + rate : '')
    return { ...level, key: `hls:${level.width}x${level.height}:${level.bitrate}`, label }
  })
  return options.sort((a, b) => a.height - b.height || a.bitrate - b.bitrate)
}

export function renderWindow(intervals: number[]): RenderWindow {
  if (intervals.length < 8) return nullRender
  const ordered = [...intervals].sort((a,b) => a-b)
  const baseline = ordered[Math.floor(ordered.length * .2)]
  // Chromium can alternate full and half refresh (160/80, 120/60, 60/30 Hz)
  // on the same visible display. A regular double interval is not a long frame.
  const longFrameMs = Math.max(22, Math.min(36, baseline * 2.15))
  const slow = intervals.filter(ms => ms > longFrameMs).length
  return { frameMs: intervals.reduce((sum, ms) => sum + ms, 0) / intervals.length, jankPct: slow * 100 / intervals.length }
}

function loadRows(storage?: Pick<Storage, 'getItem'>): MachineProfileRow[] {
  try {
    const rows: unknown = JSON.parse(storage?.getItem(profileKey) ?? '[]')
    if (!Array.isArray(rows)) return []
    return rows.filter((r): r is MachineProfileRow => r && Number.isInteger(r.rooms) && r.rooms > 0 && r.rooms <= 32 &&
      Number.isInteger(r.samples) && r.samples > 0 && Number.isFinite(r.measuredAt) &&
      ['healthy','network','decode','render'].includes(r.pressure) &&
      ['throughputMbps','decodeDropPct','renderFrameMs','renderJankPct'].every(k => r[k] === null || Number.isFinite(r[k]) && r[k] >= 0)).slice(-32)
  } catch { return [] }
}

export class QualityDirector {
  readonly discovery = new SwitchQueue(2)
  private entries = new Map<string, Entry>()
  private preferences = new Map<string, string>()
  private listeners = new Set<() => void>()
  private mode: Mode
  private reductions = new Map<string, string>()
  private dismissed = new Set<string>()
  private suggestions: QualitySuggestion[] = []
  private profiles: MachineProfileRow[]
  private snapshot: Snapshot
  private store?: Pick<Storage, 'getItem' | 'setItem'>
  private previousCount = 0
  private transfers: Transfer[] = []
  private lastSave = 0
  private lastEvaluation = 0

  constructor(storage?: Pick<Storage, 'getItem' | 'setItem'>, mode: Mode = 'original') {
    this.store = storage
    this.mode = mode
    this.profiles = loadRows(storage)
    this.snapshot = { mode: this.mode, rooms: [], profiles: this.profiles, suggestions: [] }
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getSnapshot = () => this.snapshot
  target(id: string) { return this.entries.get(id)?.target ?? null }

  setMode(mode: Mode) {
    if (this.mode === mode) return
    this.mode = mode
    this.suggestions = []
    this.reductions.clear()
    this.dismissed.clear()
    for (const entry of this.entries.values()) {
      entry.cut = 0
      entry.bad = entry.good = 0
    }
    this.publish()
  }
  setPreference(id: string, key: string | null) {
    const e = this.entries.get(id)
    if (!e || (key !== null && !e.input.options.some(o => o.key === key))) return
    e.preference = key
    e.bad = e.good = 0
    this.reductions.delete(id)
    this.dismissed.delete(id)
    this.suggestions = this.suggestions.filter(item => item.roomId !== id)
    if (key === null) this.preferences.delete(id)
    else this.preferences.set(id, key)
    this.publish()
  }

  declineSuggestions() {
    for (const item of this.suggestions) this.dismissed.add(item.roomId)
    this.suggestions = []
    this.publish()
  }

  acceptSuggestions(items: readonly QualitySuggestion[]) {
    for (const item of items) {
      const entry = this.entries.get(item.roomId)
      const pending = this.suggestions.some(s => s.roomId === item.roomId && s.key === item.key)
      if (!entry || !pending || this.isManual(entry)) continue
      this.reductions.set(item.roomId, item.key)
      entry.bad = entry.good = 0
    }
    this.suggestions = []
    this.publish()
  }

  update(id: string, input: Input) {
    const e = this.entries.get(id)
    if (e) e.input = input
    else this.entries.set(id, { input, preference: this.preferences.get(id) ?? null, target: null, reason: 'size', cut: 0, cause: 'healthy', bad: 0, good: 0 })
    this.publish()
  }
  remove(id: string) { if (this.entries.delete(id)) this.publish() }
  retainRooms(ids: Set<string>) {
    for (const id of this.preferences.keys()) if (!ids.has(id)) this.preferences.delete(id)
    for (const id of this.reductions.keys()) if (!ids.has(id)) this.reductions.delete(id)
    for (const id of this.dismissed) if (!ids.has(id)) this.dismissed.delete(id)
  }
  private isManual(e: Entry) { return e.preference !== null && e.input.options.some(o => o.key === e.preference) }
  resetSample(id: string) { const e = this.entries.get(id); if (e) e.previous = undefined }

  private baseRank(e: Entry) {
    const { options, demand } = e.input
    if (options.some(o => o.qn)) {
      // QN labels convey a ranking, not a guaranteed video resolution.
      const fraction = Math.max(0, Math.min(1, (demand.height - 360) / 720))
      return Math.round(fraction * (options.length - 1))
    }
    const previous = options.find(o => o.key === e.target)
    const index = chooseLevel(options, demand, 'auto', e.cut || e.reason !== 'size' ? null : previous?.index)
    return Math.max(0, options.findIndex(o => o.index === index))
  }

  private publish() {
    const rooms = [...this.entries].map(([id, e]): QualityRoomView => {
      const { options, active, native, name } = e.input
      const manual = options.find(o => o.key === e.preference)
      let choice = options[Math.max(0, this.baseRank(e) - e.cut)]
      let reason: Reason = e.cut && e.cause !== 'healthy' ? e.cause : 'size'
      const original = options.find(option => option.qn === BILIBILI_ORIGINAL_QN)
      const originalStatus: OriginalStatus = !e.input.isBili ? 'not-applicable'
        : original ? 'original' : e.input.discovering ? 'discovering' : 'fallback'
      const reduction = options.find(option => option.key === this.reductions.get(id))
      if (manual) { choice = manual; reason = 'manual' }
      else if (this.mode === 'original') {
        choice = reduction ?? original ?? options.at(-1)!
        reason = reduction ? 'confirmed' : 'original'
      }
      if (!options.length && native) reason = 'native'
      else if (options.length <= 1) reason = 'single'
      e.target = choice?.key ?? null
      e.reason = reason
      return { id, name, options, native, preference: e.preference, activeLabel: options.find(o => o.key === active)?.label ?? e.input.observedLabel ?? null,
        targetLabel: choice?.label ?? null, reason, originalStatus, acceptedReduction: reduction?.key ?? null }
    })
    this.suggestions = this.suggestions.filter(item => {
      const room = rooms.find(candidate => candidate.id === item.roomId)
      return room && !room.preference && room.options.some(option => option.key === item.key)
    })
    this.snapshot = { mode: this.mode, rooms, profiles: this.profiles, suggestions: this.suggestions }
    for (const listener of this.listeners) listener()
  }

  evaluate(now: number, render: RenderWindow, measuredAt = Date.now()) {
    const elapsed = this.lastEvaluation ? (now - this.lastEvaluation) / 1000 : 0
    this.lastEvaluation = now
    let active = 0, frames = 0, dropped = 0, stalls = 0, requiredBps = 0, reservedBps = 0, pixels = 0
    const byDecode = new Map<Entry, number>()
    const stalled = new Set<Entry>()
    const playing: Entry[] = []
    for (const e of this.entries.values()) {
      const current = e.input.sample()
      if (!current) continue
      const previous = e.previous
      e.previous = current
      if (!current.playing) continue
      this.transfers.push(...current.transfers)
      active++
      playing.push(e)
      const choice = e.input.options.find(o => o.key === (e.input.active ?? e.target))
      const pending = e.input.options.find(o => o.key === e.target)
      requiredBps += choice?.bitrate ?? 0
      reservedBps += Math.max(choice?.bitrate ?? 0, pending?.bitrate ?? 0)
      if (!previous?.playing) continue
      const delta = Math.max(0, current.stalls - previous.stalls)
      if (delta) stalled.add(e)
      stalls += delta
      if (current.frames === null || previous.frames === null || current.dropped === null || previous.dropped === null) continue
      const n = Math.max(0, current.frames - previous.frames)
      const d = Math.max(0, current.dropped - previous.dropped)
      frames += n
      dropped += d
      pixels += Math.max(0, n - d) * (current.width ?? 0) * (current.height ?? 0)
      if (n >= 12) byDecode.set(e, d / n)
    }
    this.transfers = this.transfers.filter(t => t.end >= now - 8_000)
    if (!active) {
      this.previousCount = 0
      if (this.suggestions.length) { this.suggestions = []; this.publish() }
      return
    }
    const old = this.profiles.find(r => r.rooms === active)
    if (this.previousCount !== active) {
      // Reuse measured headroom only for a matching, recent wall load. New foreground samples can undo it.
      if (this.mode === 'auto' && old && old.samples >= 3 && old.measuredAt <= measuredAt && measuredAt - old.measuredAt < 7 * 86400000 && Number.isInteger(old.autoStepDown) && old.autoStepDown! > 0) {
        const secondary = Math.min(...playing.map(e => e.input.priority))
        for (const e of playing) if (!this.isManual(e) && e.input.priority === secondary) {
          e.cut = Math.min(old.autoStepDown!, this.baseRank(e))
          e.cause = old.limitCause ?? old.pressure
        }
      }
      for (const e of playing) e.good = e.bad = 0
      this.previousCount = active
    }
    const throughput = aggregateThroughput(this.transfers)
    const dropPct = frames > 0 ? 100 * dropped / frames : null
    const sharedNetwork = throughput !== null && requiredBps > throughput * 900_000 || stalled.size > 1
    const renderBusy = (render.jankPct ?? 0) >= 10 || (render.frameMs ?? 0) > 50
    const decodeBusy = (rate: number) => rate >= .06 || (dropPct ?? 0) >= 3 && rate >= .03
    const pressure: Pressure = sharedNetwork || stalls ? 'network' : [...byDecode.values()].some(decodeBusy) ? 'decode' :
      renderBusy ? 'render' : 'healthy'
    const measured = frames > 0 || this.transfers.length > 0
    const roomPressure = (entry: Entry): Pressure => sharedNetwork || stalled.has(entry) ? 'network' :
      decodeBusy(byDecode.get(entry) ?? 0) ? 'decode' : renderBusy ? 'render' : 'healthy'
    if (this.mode === 'original') {
      this.suggestReductions(playing, roomPressure)
    } else {
      const falling: Entry[] = []
      const recovering: { entry: Entry; extraBps: number }[] = []
      for (const e of playing) {
        const reason = roomPressure(e)
        if (this.isManual(e)) continue
        if (reason !== 'healthy') {
          e.good = 0
          e.bad++
          if (e.bad >= 2) {
            if (e.cut > 0) e.cause = reason
            if (e.cut < this.baseRank(e)) { e.cause = reason; falling.push(e) }
          }
        } else if (measured) {
          e.bad = 0
          e.good++
          const rank = Math.max(0, this.baseRank(e) - e.cut)
          const extra = Math.max(0, (e.input.options[rank + 1]?.bitrate ?? 0) - (e.input.options[rank]?.bitrate ?? 0))
          if (e.good >= 4 && e.cut) recovering.push({ entry: e, extraBps: extra })
        }
      }
      const step = Math.max(1, Math.ceil(active / 4))
      falling.sort((a, b) => a.input.priority - b.input.priority || (byDecode.get(b) ?? 0) - (byDecode.get(a) ?? 0))
      recovering.sort((a, b) => b.entry.input.priority - a.entry.input.priority)
      for (const e of falling) e.bad = 0
      for (const e of falling.slice(0, step)) e.cut++
      // A group of simultaneous upgrades must fit the same remaining budget, including switches already queued.
      let headroom = throughput === null ? Infinity : Math.max(0, throughput * 800_000 - reservedBps)
      let upgraded = 0
      for (const { entry, extraBps } of recovering) {
        if (extraBps > headroom) continue
        headroom -= extraBps
        entry.cut--
        entry.good = 0
        if (++upgraded >= step) break
      }
    }
    if (measured) {
      const videoMpixPerSecond = pixels && elapsed > 0 && elapsed < 15 ? pixels / elapsed / 1e6 : null
      const row: MachineProfileRow = { rooms: active, measuredAt, samples: (old?.samples ?? 0) + 1, pressure,
        throughputMbps: throughput, decodeDropPct: dropPct, renderFrameMs: render.frameMs, renderJankPct: render.jankPct,
        videoMpixPerSecond, maxStableMpixPerSecond: pressure === 'healthy' && videoMpixPerSecond !== null ?
          Math.max(old?.maxStableMpixPerSecond ?? 0, videoMpixPerSecond) : old?.maxStableMpixPerSecond ?? null,
        autoStepDown: Math.max(0, ...playing.filter(e => !this.isManual(e)).map(e => e.cut)),
        limitCause: playing.find(e => e.cut > 0 && !this.isManual(e))?.cause }
      this.profiles = [...this.profiles.filter(r => r.rooms !== active), row].sort((a,b) => a.rooms - b.rooms)
      if (!this.lastSave || measuredAt - this.lastSave >= 12_000) { this.save(); this.lastSave = measuredAt }
    }
    this.publish()
  }

  private suggestReductions(playing: Entry[], pressure: (entry: Entry) => Pressure) {
    const active = new Set(playing)
    const suggestions: QualitySuggestion[] = []
    for (const [roomId, entry] of this.entries) {
      if (!active.has(entry) || this.isManual(entry) || entry.input.native) {
        entry.bad = entry.good = 0
        continue
      }
      const cause = pressure(entry)
      if (cause === 'healthy') {
        entry.bad = 0
        if (++entry.good >= 2) this.dismissed.delete(roomId)
        continue
      }
      entry.good = 0
      if (++entry.bad < 2 || this.dismissed.has(roomId)) continue
      const { options, name } = entry.input
      const index = options.findIndex(option => option.key === entry.target)
      const current = options[index]
      const lower = options[index - 1]
      if (current && lower) suggestions.push({ roomId, roomName: name, from: current.label, to: lower.label, key: lower.key, cause })
    }
    this.suggestions = suggestions
  }

  save() { try { this.store?.setItem(profileKey, JSON.stringify(this.profiles)) } catch { /* A private browser may disable storage. */ } }

  start() {
    let animation = 0, last = 0, start = 0
    let intervals: number[] = []
    const frame = (time: number) => {
      if (last) intervals.push(time - last)
      last = time
      if (!start) start = time
      if (time - start >= 2500) {
        this.evaluate(time, renderWindow(intervals))
        start = time
        intervals = []
      }
      animation = requestAnimationFrame(frame)
    }
    const visibility = () => {
      cancelAnimationFrame(animation)
      intervals = []; last = start = this.lastEvaluation = 0
      for (const e of this.entries.values()) { e.input.sample(); e.previous = undefined }
      this.transfers = []
      if (document.hidden) this.save()
      else animation = requestAnimationFrame(frame)
    }
    visibility()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', this.saveOnHide)
    return () => { cancelAnimationFrame(animation); document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', this.saveOnHide); this.save() }
  }
  private saveOnHide = () => this.save()
}
