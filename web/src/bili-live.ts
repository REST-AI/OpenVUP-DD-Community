import type { Fragment, LevelDetails } from 'hls.js'

type LivePlaylist = Pick<LevelDetails, 'live' | 'startTimeOffset'> & {
  fragments: Pick<Fragment, 'duration' | 'start' | 'gap' | 'tagList'>[]
}

// Bilibili's target duration is the fragment length, not the distance
// between independent frames. Its sliding window can contain two GOPs.
export function biliWindow(details: LivePlaylist, through = Infinity) {
  if (!details.live) return
  let start: number | undefined
  let span = 0
  let longest = 0
  for (const frag of details.fragments) {
    if (frag.start > through) break
    const marker = frag.tagList.find(tag => tag[0] === 'EXT-BILI-AUX')?.[1]?.split('|')[1]
    if (marker === 'K' && !frag.gap) {
      start = frag.start
      span = 0
    } else if (marker !== 'N' || frag.gap) {
      start = undefined
      span = 0
      continue
    }
    if (start !== undefined) {
      span += frag.duration
      longest = Math.max(longest, span)
    }
  }
  if (start === undefined) return
  // Cover the dependency chain plus rounding at the MSE eviction boundary.
  // Never allocate an unbounded history from playlist metadata.
  return {
    start: details.startTimeOffset === 0 ? start : undefined,
    ahead: Math.min(10, Math.max(4, Math.ceil(span))),
    history: Math.min(20, Math.ceil(longest) + 1),
  }
}

// Resume inside already decoded media when possible. Otherwise request
// the preceding independent frame, never the middle of a missing GOP.
export function biliResume(details: LivePlaylist, buffered: TimeRanges, target: number) {
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= target && target < buffered.end(i)) return target
  }
  return biliWindow(details, target)?.start ?? target
}
