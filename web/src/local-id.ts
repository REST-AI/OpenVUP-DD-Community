// Browser-local display keys only. Authentication and network operations must
// retain their own requirements for secure randomness and failure handling.
export function tryLocalUuid(): string | undefined {
  try {
    return globalThis.crypto?.randomUUID?.()
  } catch {
    // A restricted WebView may expose the method but reject calls to it.
    return undefined
  }
}
