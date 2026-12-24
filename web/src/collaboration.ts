import { maxLiveRooms } from './live-danmaku.ts'

export type MemberChange =
  | { kind: 'add' | 'remove'; id: string }
  | { kind: 'replace'; id: string; target: string }

export type CollaborationDraft = {
  original: readonly string[] | null
  members: string[]
}

export function sameGroup(group: readonly string[], original: readonly string[] | null) {
  return group.length === original?.length && group.every((id, i) => original[i] === id)
}

// A saved room may be off the wall. Keep it in its own group, but never offer
// it to a different group. Newly picked rooms must still be on the wall.
export function eligibleMembers(
  live: Iterable<string>,
  groups: readonly (readonly string[])[],
  original: readonly string[] | null,
) {
  const available = new Set(live)
  for (const group of groups) {
    if (sameGroup(group, original)) continue
    for (const id of group) available.delete(id)
  }
  if (original) for (const id of original) available.add(id)
  return Array.from(available)
}

export function changeMembers(members: string[], change: MemberChange): string[] {
  const { id } = change
  if (change.kind === 'remove') return members.filter(member => member !== id)
  if (members.includes(id)) return members
  if (change.kind === 'replace') return members.map(member => member === change.target ? id : member)
  return members.length < maxLiveRooms ? [...members, id] : members
}

// Apply a complete edit in one setup update. A stale editor cannot overwrite
// another tab's changes or silently claim a room from another group.
export function changeGroups(groups: string[][], original: readonly string[] | null, next: string[] | null) {
  const index = groups.findIndex(group => sameGroup(group, original))
  if (original && index < 0) return groups
  if (!next) return original ? groups.filter((_, i) => i !== index) : groups
  if (next.length < 2 || next.length > maxLiveRooms || new Set(next).size !== next.length) return groups
  if (groups.some((group, i) => i !== index && group.some(id => next.includes(id)))) return groups
  if (original) return groups.map((group, i) => i === index ? next : group)
  return groups.length < maxLiveRooms ? [...groups, next] : groups
}
