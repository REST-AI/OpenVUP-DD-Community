import { hostProfile, type UidProfile } from '../src/uid-profile.ts'
import { knownRoomName, type HistoryRoom } from '../src/history-room.ts'
import { normalizeBiliUid, roomIdPattern, type LiveRoom } from '../src/live-danmaku.ts'

type Source = NonNullable<HistoryRoom['roomSource']>

/** One lookup table per DD identity. Retained rows keep their own reference even
 * when the table rotates or a later admission reports a different host/name. */
export function createRoomSources() {
  const recent = new Map<string, Source>()
  // Store verified pairs separately. Room labels can be learned before the UID,
  // and neither those labels nor avatar URLs belong on every event.
  const profiles = new Map<string, { roomId: string; profile: UidProfile }>()
  function forget(id: string) {
    const uid = recent.get(id)?.ownerUid
    if (uid && profiles.get(uid)?.roomId === id) profiles.delete(uid)
  }
  let retained = (_id: string) => false

  function store(id: string, source: Source) {
    recent.delete(id)
    recent.set(id, source)
    if (recent.size > 512) {
      // A directory browse must not displace a subscribed room (even before
      // its first event). Taps and buffers are themselves bounded by the engine.
      for (const key of recent.keys()) {
        if (retained(key)) continue
        forget(key)
        recent.delete(key)
        break
      }
    }
    return source
  }

  function remember(room: Pick<LiveRoom, 'id'> & Partial<LiveRoom>) {
    const { id, name, ownerUid } = room
    if (!roomIdPattern.test(id)) return
    const label = knownRoomName(name, id)
    const uid = normalizeBiliUid(ownerUid)
    if (!label && !uid) return
    const previous = recent.get(id)
    // Late metadata can fill a gap in the original object. Never rewrite the
    // name on a past event or attach a previous owner's name to a new UID.
    const changedOwner = previous?.ownerUid && uid && previous.ownerUid !== uid
    if (changedOwner) forget(id)
    const renamed = previous?.name && label && previous.name !== label
    if (previous?.ownerUid && !uid && renamed) return
    const source: Source = !previous || changedOwner || renamed ? {} : previous
    if (label) source.name = label
    if (uid) source.ownerUid = uid
    store(id, source)
    const pair = hostProfile(room)
    if (pair && recent.has(id)) {
      const prior = profiles.get(pair.uid)?.profile
      profiles.set(pair.uid, { roomId: id, profile: {
        uid: pair.uid, name: pair.name ?? prior?.name, avatar: pair.avatar ?? prior?.avatar,
      } })
    }
  }

  return {
    remember,
    profile: (uid: string) => profiles.get(uid)?.profile,
    rememberAvatar(id: string, uid: string, avatar: string) {
      if (recent.get(id)?.ownerUid === uid) remember({ id, ownerUid: uid, avatar })
    },
    retainWhile: (keep: (id: string) => boolean) => { retained = keep },
    // A later broadcast may supply previously missing metadata. Preserve only
    // the already-known fields and detach earlier rows before any backfill.
    endSession(id: string) {
      const source = recent.get(id)
      if (source) store(id, { ...source })
    },
    capture: (id: string) => recent.get(id) ?? store(id, {}),
  }
}
