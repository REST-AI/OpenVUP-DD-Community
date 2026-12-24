type Field = bigint | Buffer
export type Fields = Map<number, Field[]>
export function fields(input: Buffer): Fields {
  let offset = 0
  const result: Fields = new Map()
  function varint() {
    let value = 0n
    for (let n = 0; n < 10 && offset < input.length; n++) {
      const byte = input[offset++]
      if (n === 9 && byte > 1) break
      value |= BigInt(byte & 127) << BigInt(n * 7)
      if (byte < 128) return value
    }
    throw Error('Invalid protobuf varint')
  }
  for (let count = 0; offset < input.length; count++) {
    const tag = varint(), num = Number(tag >> 3n), wire = Number(tag & 7n)
    if (num < 1 || num > 0x1fffffff || count >= 4096) throw Error('Invalid protobuf field')
    let value: Field
    if (wire === 0) value = varint()
    else {
      const size = wire === 1 ? 8 : wire === 5 ? 4 : wire === 2 ? Number(varint()) : -1
      if (size < 0 || size > input.length - offset) throw Error('Invalid protobuf size')
      value = input.subarray(offset, offset + size)
      offset += size
      if (wire !== 2) continue
    }
    const previous = result.get(num)
    if (previous) previous.push(value)
    else result.set(num, [value])
  }
  return result
}

export function stringField(record: Fields, number: number) {
  const field = record.get(number)?.at(-1)
  return Buffer.isBuffer(field) ? field.toString('utf8') : undefined
}

// Missing nested messages have protobuf defaults. Malformed messages must be
// distinguishable so an unreadable privacy flag cannot expose fallback identity.
export function nestedFields(parent: Fields | null, tag: number): Fields | null {
  const raw = parent?.get(tag)?.at(-1)
  if (raw === undefined) return new Map()
  if (!Buffer.isBuffer(raw)) return null
  try { return fields(raw) } catch { return null }
}
