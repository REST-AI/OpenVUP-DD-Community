import { voiceBandEdges } from './voice-profile.ts'

export type VoiceCandidate = { id: string; group?: string; pitch?: number; spectrum?: readonly number[] }
export type Side = -1 | 1
export type RoomAudioContent = 'chat' | 'singing' | 'other'

export function roomAudioContent(title: string, preference?: RoomAudioContent): RoomAudioContent {
  if (preference) return preference
  if (/歌回|歌枠|唱歌|点歌|翻唱|清唱|\bkaraoke\b/i.test(title)) return 'singing'
  if (/杂谈|聊天|闲聊|闲谈|茶话|电台|谈话|\bjust chatting\b/i.test(title)) return 'chat'
  return 'other'
}

export function focusAudioPlan(
  rooms: readonly { id: string; group?: string; content: RoomAudioContent }[],
  focus: string | undefined,
  pinned: readonly string[],
  muted: ReadonlySet<string>,
) {
  const byId = new Map(rooms.map(room => [room.id, room]))
  const used = new Set<string>()
  const reserve = (id: string) => {
    const room = byId.get(id)
    if (!room) return false
    const key = room.group ?? id
    if (used.has(key)) return false
    used.add(key)
    return true
  }
  if (focus) reserve(focus)
  const secondary = pinned.find(reserve)
  const conversations = new Map(rooms.flatMap(room =>
    room.content === 'chat' && !muted.has(room.id) && !used.has(room.group ?? room.id)
      ? [[room.id, room.group] as const] : [],
  ))
  return { focus, secondary, conversations }
}

export function conversationPans(
  candidates: VoiceCandidate[],
  current: ReadonlyMap<string, Side>,
  manual?: ReadonlyMap<string, number>,
) {
  const ordered = [...candidates].sort((a, b) => Number(current.has(b.id)) - Number(current.has(a.id)))
  const pans = new Map<string, Side>()
  const free = new Set<Side>([-1, 1])
  const groups = new Set<string>()
  const automatic: VoiceCandidate[] = []
  for (const voice of ordered) {
    const side = manual?.get(voice.id)
    if (side !== -1 && side !== 1) automatic.push(voice)
    else if (!groups.has(voice.group ?? voice.id) && free.delete(side)) {
      groups.add(voice.group ?? voice.id)
      pans.set(voice.id, side)
    }
  }
  const remaining = automatic.filter(voice => {
    const group = voice.group ?? voice.id
    if (groups.has(group)) return false
    groups.add(group)
    return true
  })
  if (free.size === 2) return backgroundPans(remaining.slice(0, 2), undefined, current, 1)
  for (const side of free) {
    const voice = remaining.find(candidate => current.get(candidate.id) === side) ?? remaining[0]
    if (voice) pans.set(voice.id, side)
  }
  return pans
}

const bandCount = voiceBandEdges.length - 1

export function backgroundPans(speaking: VoiceCandidate[], focus: string | undefined, current: ReadonlyMap<string, Side>, maxPerSide = 3) {
  const candidates = speaking.filter(voice => voice.id !== focus)
  const pitched = candidates.filter(voice => voice.pitch !== undefined).sort((a, b) => a.pitch! - b.pitch!)
  const ranges: VoiceCandidate[][] = [[], [], []]
  pitched.forEach((voice, index) => {
    const range = pitched.length <= 6 ? Math.floor(index / 2) : Math.floor(index * 3 / pitched.length)
    ranges[range].push(voice)
  })
  if (pitched.length > 6) {
    ranges[2].reverse()
    const middle = ranges[1][Math.floor(ranges[1].length / 2)].pitch!
    ranges[1].sort((a, b) => Math.abs(a.pitch! - middle) - Math.abs(b.pitch! - middle))
  }
  const choose = (range: VoiceCandidate[], limit: number) => [...range].sort((a, b) =>
    Number(current.has(b.id)) - Number(current.has(a.id))).slice(0, limit)
  const pairs = ranges.map(range => choose(range, 2)).filter(range => range.length)
  const free = 6 - pairs.reduce((count, range) => count + range.length, 0)
  const unpitched = choose(candidates.filter(voice => voice.pitch === undefined), Math.min(2, free))
  if (unpitched.length) pairs.push(unpitched)

  let best = new Map<string, Side>()
  let bestScore = Infinity
  const leftEnergy = new Float64Array(bandCount)
  const rightEnergy = new Float64Array(bandCount)
  const trial = new Map<string, Side>()
  function shiftEnergy(voice: VoiceCandidate, target: Float64Array, sign: number) {
    for (let b = 0; b < bandCount; b++) target[b] += (voice.spectrum?.[b] ?? 1 / bandCount) * sign
  }
  function search(index: number, left: number, right: number, changes: number) {
    if (left > maxPerSide || right > maxPerSide) return
    if (index === pairs.length) {
      let score = Math.abs(left - right) * .24 + changes * .18
      for (let b = 0; b < bandCount; b++) {
        score += Math.abs(leftEnergy[b] / Math.max(1, left) - rightEnergy[b] / Math.max(1, right))
      }
      if (score + 1e-9 < bestScore) {
        bestScore = score
        best = new Map(trial)
      }
      return
    }
    const [first, second] = pairs[index]
    for (const side of [-1, 1] as const) {
      const firstEnergy = side === -1 ? leftEnergy : rightEnergy
      const secondEnergy = side === -1 ? rightEnergy : leftEnergy
      const secondSide = side === -1 ? 1 : -1
      shiftEnergy(first, firstEnergy, 1)
      trial.set(first.id, side)
      if (second) {
        shiftEnergy(second, secondEnergy, 1)
        trial.set(second.id, secondSide)
      }
      const changed = Number(current.has(first.id) && current.get(first.id) !== side)
        + Number(!!second && current.has(second.id) && current.get(second.id) !== secondSide)
      search(index + 1, left + Number(side === -1 || !!second), right + Number(side === 1 || !!second), changes + changed)
      shiftEnergy(first, firstEnergy, -1)
      trial.delete(first.id)
      if (second) {
        shiftEnergy(second, secondEnergy, -1)
        trial.delete(second.id)
      }
    }
  }
  search(0, 0, 0, 0)
  return best
}

export function levelingGain(rms: number | undefined) {
  return rms ? Math.min(4, Math.max(.35, .105 / rms)) : 1
}
