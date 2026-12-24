import { maskedAuthor } from './bilibili-events.ts'
import { emoteUrl, isGuardLevel, normalizeBiliUid } from '../src/live-danmaku.ts'
import { fields, nestedFields, stringField } from './bilibili-wire.ts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

type Entry = { uid: string; sender?: string; avatar?: string; medal?: { name: string; level: number }; guardLevel?: 1 | 2 | 3 }

function entry(uidValue: unknown, senderValue: unknown): Entry | undefined {
  const uid = normalizeBiliUid(uidValue)
  if (!uid) return
  const sender = typeof senderValue === 'string' ? senderValue.trim().slice(0, 64) : ''
  return sender ? { uid, sender } : { uid }
}

export function readRoomEntry(cmd: string, payload: unknown) {
  if (cmd !== 'INTERACT_WORD' && cmd !== 'INTERACT_WORD_V2' && cmd !== 'ENTRY_EFFECT') return
  const data = record(payload)
  if (maskedAuthor(data, data.uinfo)) return
  if (cmd !== 'INTERACT_WORD_V2') {
    if (cmd === 'INTERACT_WORD' && data.msg_type !== 1 && data.msg_type !== '1') return
    const user = record(data.uinfo)
    const uid = normalizeBiliUid(data.uid) ?? normalizeBiliUid(user.uid)
    const uname = typeof data.uname === 'string' && data.uname.trim() ? data.uname : undefined
    return entry(uid, uname ?? record(user.base).name)
  }

  // InteractWordV2 tags follow the OpenVUP Pulse SDK. Only explicit Enter events trigger a notice.
  const pb = data.pb
  if (typeof pb !== 'string' || !pb.length || pb.length > 64 * 1024
    || pb.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pb)) return
  try {
    const wire = fields(Buffer.from(pb, 'base64'))
    if (wire.get(5)?.at(-1) !== 1n) return
    const user = nestedFields(wire, 22), base = nestedFields(user, 2), anon = nestedFields(user, 9)
    if (!user || !base || !anon || anon.get(5)?.at(-1) === 1n) return
    const uid = normalizeBiliUid(wire.get(1)?.at(-1)) ?? normalizeBiliUid(user.get(1)?.at(-1))
    const identity = entry(uid, stringField(wire, 2)?.trim() || stringField(base, 1))
    if (!identity) return
    const avatar = emoteUrl(stringField(base, 2))
    const userMedal = nestedFields(user, 3), eventMedal = nestedFields(wire, 9)
    const name = (userMedal && stringField(userMedal, 1)) || (eventMedal && stringField(eventMedal, 3))
    const level = Number(userMedal?.get(2)?.at(-1) ?? eventMedal?.get(2)?.at(-1))
    const guardLevel = Number(wire.get(16)?.at(-1) || eventMedal?.get(9)?.at(-1))
    return {
      ...identity,
      ...(avatar ? { avatar } : {}),
      ...(name?.trim() && Number.isInteger(level) && level > 0 && level <= 999 ? { medal: { name:name.trim().slice(0, 32), level } } : {}),
      ...(isGuardLevel(guardLevel) ? { guardLevel } : {}),
    }
  } catch {
    return
  }
}
