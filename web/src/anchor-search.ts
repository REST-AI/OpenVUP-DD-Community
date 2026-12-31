import { emoteUrl, normalizeBiliUid, roomIdPattern, type LiveRoom } from './live-danmaku.ts'

export type Anchor = LiveRoom & { live: boolean | null; popularity: number | null; avatar?: string }
export type AnchorPage = { anchors: Anchor[]; hasMore: boolean }
export const maxAnchorPage = 50
export const maxSearchLength = 64

export function anchorQuery(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ')
}

export function readAnchor(value: unknown): Anchor | undefined {
  if (!value || typeof value !== 'object') return
  const raw = value as Partial<Anchor> & { face?: unknown; uface?: unknown }
  const { id, name, title, live, popularity } = raw
  if (typeof id !== 'string' || !roomIdPattern.test(id) || typeof name !== 'string' || !name.trim()) return
  const ownerUid = normalizeBiliUid(raw.ownerUid)
  const avatar = emoteUrl(raw.avatar ?? raw.face ?? raw.uface)
  return {
    id, name: name.trim().slice(0, 64), title: typeof title === 'string' ? title.slice(0, 120) : '',
    live: typeof live === 'boolean' ? live : null,
    popularity: live === true && typeof popularity === 'number' && Number.isSafeInteger(popularity) && popularity >= 0 ? popularity : null,
    ...(avatar ? { avatar } : {}),
    ...(ownerUid ? { ownerUid } : {}),
  }
}

const compact = (value: string) => anchorQuery(value).toLowerCase().replace(/[\s\p{P}]/gu, '')

function nameScore(name: string, query: string, transpositions: readonly string[]) {
  if (name === query) return 100
  if (name.startsWith(query)) return 84
  if (name.includes(query)) return 74
  if (transpositions.some(candidate => name.includes(candidate))) return 54
  if (query.length < 3) return 0
  let cursor = 0
  let start = -1
  for (let i = 0; i < name.length; i++) {
    if (name[i] !== query[cursor]) continue
    if (!cursor) start = i
    if (++cursor === query.length) return Math.max(30, 52 - (i - start + 1 - cursor))
  }
  return 0
}

export function rankAnchors(query: string, followed: readonly Anchor[], publicResults: readonly Anchor[]) {
  const term = compact(query)
  const transpositions = term.length >= 4 ? Array.from({ length: term.length - 1 }, (_, i) =>
    term.slice(0, i) + term[i + 1] + term[i] + term.slice(i + 2)) : []
  const publicById = new Map(publicResults.map(anchor => [anchor.id, anchor]))
  const matches = new Map<string, Anchor & { followed: boolean; score: number }>()
  const score = (anchor: Anchor) => nameScore(compact(anchor.name), term, transpositions)
    || (compact(anchor.title).includes(term) ? 24 : 0)
  const popularity = (value: Anchor) => Math.min(20, Math.log10(1 + (value.popularity ?? 0)) * 3)
  for (const anchor of followed) {
    const publicAnchor = publicById.get(anchor.id)
    const merged = publicAnchor ? {
      ...anchor,
      title: publicAnchor.title || anchor.title,
      live: publicAnchor.live ?? anchor.live,
      popularity: publicAnchor.live === false ? null : publicAnchor.popularity ?? anchor.popularity,
      ...(publicAnchor.avatar || anchor.avatar ? { avatar: publicAnchor.avatar ?? anchor.avatar } : {}),
    } : anchor
    const relevant = term ? Math.max(score(anchor), score(merged)) : 0
    if (term && !relevant && !publicAnchor) continue
    matches.set(anchor.id, { ...merged, followed: true, score: (relevant || 10) + popularity(merged) })
  }
  if (term) for (const anchor of publicResults) {
    if (matches.has(anchor.id)) continue
    matches.set(anchor.id, { ...anchor, followed: false, score: (score(anchor) || 10) + popularity(anchor) })
  }
  return [...matches.values()].sort((a, b) => Number(b.followed) - Number(a.followed) || b.score - a.score
    || Number(b.live === true) - Number(a.live === true) || (b.popularity ?? -1) - (a.popularity ?? -1))
}
