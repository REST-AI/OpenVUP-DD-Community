import { createEffect, createMemo, createSignal, Show, type Accessor } from 'solid-js'
import type { Anchor } from './anchor-search.ts'
import { defaultAvatarCache, maxAvatarBatchSize, primeAnchorAvatars } from './avatar-cache.ts'
import { roomIdPattern } from './live-danmaku.ts'

const avatarPalettes = [
  'linear-gradient(135deg, #6366f1 0%, #3b82f6 100%)',
  'linear-gradient(135deg, #ec4899 0%, #f43f5e 100%)',
  'linear-gradient(135deg, #14b8a6 0%, #0ea5e9 100%)',
  'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)',
  'linear-gradient(135deg, #8b5cf6 0%, #d946ef 100%)',
  'linear-gradient(135deg, #10b981 0%, #06b6d4 100%)',
]

function avatarTone(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0
  return avatarPalettes[Math.abs(hash) % avatarPalettes.length]
}

function monogram(name: string): string {
  const trimmed = name.trim()
  return trimmed ? Array.from(trimmed)[0]!.toUpperCase() : '?'
}

const [avatarRevision, setAvatarRevision] = createSignal(0)
defaultAvatarCache.onChange(() => setAvatarRevision(v => v + 1))

export function readCachedAvatar(roomId: string, direct?: string): string | undefined {
  avatarRevision()
  return defaultAvatarCache.read(roomId, direct)
}

export function useAnchorAvatars(anchors: Accessor<readonly Anchor[]>, active: Accessor<boolean>) {
  createEffect(
    () => {
      const pairs: string[] = []
      for (const anchor of anchors()) {
        if (anchor.avatar && roomIdPattern.test(anchor.id)) {
          pairs.push(`${anchor.id}\0${anchor.avatar}`)
        }
      }
      return pairs.join('\n')
    },
    packed => {
      if (!packed) return
      const entries = packed.split('\n').map(line => {
        const sep = line.indexOf('\0')
        return { id: line.slice(0, sep), avatar: line.slice(sep + 1) }
      })
      primeAnchorAvatars(entries)
    },
  )

  createEffect(
    () => {
      if (!active()) return ''
      const ids: string[] = []
      const seen = new Set<string>()
      for (const anchor of anchors()) {
        if (anchor.avatar || !roomIdPattern.test(anchor.id) || seen.has(anchor.id)) continue
        seen.add(anchor.id)
        ids.push(anchor.id)
        if (ids.length >= maxAvatarBatchSize) break
      }
      return ids.join(',')
    },
    ids => {
      if (!ids) return
      return defaultAvatarCache.subscribe(ids.split(','))
    },
  )
}

export function AnchorAvatar(props: {
  roomId: string
  name: string
  avatar?: string
  live?: boolean | null
  size?: number
}) {
  const [failedSrc, setFailedSrc] = createSignal<string | undefined>(undefined)
  const src = createMemo(() => {
    const resolved = readCachedAvatar(props.roomId, props.avatar)
    return resolved && resolved !== failedSrc() ? resolved : undefined
  })
  const size = () => props.size ?? 34

  return (
    <span
      class={['anchor-avatar', { 'is-live': props.live === true }]}
      style={{ width: `${size()}px`, height: `${size()}px` }}
      aria-hidden="true"
    >
      <Show
        when={src()}
        fallback={
          <span
            class="anchor-avatar-fallback"
            style={{ background: avatarTone(props.roomId + props.name) }}
          >
            {monogram(props.name)}
          </span>
        }
      >
        {url => (
          <img
            src={url()}
            alt=""
            loading="lazy"
            referrerpolicy="no-referrer"
            onError={() => setFailedSrc(url())}
          />
        )}
      </Show>
      <Show when={props.live === true}>
        <i class="anchor-avatar-dot" />
      </Show>
    </span>
  )
}
