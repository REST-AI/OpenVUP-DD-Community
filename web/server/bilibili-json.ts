const unsafeIntHint = /[1-9]\d{15}/
const positiveUnsafeIntToken = /^[1-9]\d{15,19}$/

type JsonReviverContext = { source?: string }

export function hasUnsafeIntegerToken(text: string): boolean {
  return unsafeIntHint.test(text)
}

/**
 * Parses upstream Bilibili JSON while preserving positive integer literals beyond
 * Number.MAX_SAFE_INTEGER (up to 20 digits, e.g. 64-bit UIDs / IDs) as exact decimal strings.
 * Fast-paths directly to native JSON.parse when no 16+-digit integer sequence appears.
 */
export function parseBiliJson(text: string): unknown {
  if (!unsafeIntHint.test(text)) return JSON.parse(text)
  return (JSON.parse as (
    input: string,
    reviver: (key: string, value: unknown, context?: JsonReviverContext) => unknown,
  ) => unknown)(text, (_key, value, context) => {
    if (
      typeof value === 'number'
      && !Number.isSafeInteger(value)
      && typeof context?.source === 'string'
      && positiveUnsafeIntToken.test(context.source)
    ) {
      return context.source
    }
    return value
  })
}
