// Keep short requests compatible with EventSource. A full 1024 × 20-digit
// list alone exceeds Node's HTTP header limit. Send it with each request,
// including reconnects, so there is no mutable server-side list or token.
export function uidRequest(path: string, owner: string, uids = '', entries = false) {
  const headers: Record<string, string> = {}
  if (owner.startsWith('account:')) headers['X-DD-Account'] = owner.slice('account:'.length)
  const param = entries ? 'uids' : 'highlightUids'
  const suffix = uids ? new URLSearchParams({ [param]: uids }).toString() : ''
  if (suffix.length > 2048) {
    headers['Content-Type'] = 'application/json'
    return { url: path, init: { method: 'POST', headers, body: JSON.stringify({ uids }) } }
  }
  const url = suffix ? path + (path.includes('?') ? '&' : '?') + suffix : path
  return { url, init: { method: 'GET', headers } }
}

export type UidStream = Pick<EventSource, 'readyState' | 'onopen' | 'onerror' | 'close'> & EventTarget

export function openUidStream(path: string, owner: string, uids: string, entries = false): UidStream {
  const { url, init } = uidRequest(path, owner, uids, entries)
  if (init.method === 'GET') return new EventSource(url)
  return new PostedStream(url, init, entries)
}

// The DD server emits LF-delimited named events, one or more JSON data
// lines, and pulse events. Reconnect and cursor handling stay with the owner.
class PostedStream extends EventTarget {
  readyState = 0
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  private controller = new AbortController()

  constructor(url: string, init: RequestInit, entries: boolean) {
    super()
    let deadline = setTimeout(() => this.finish(), 15_000)
    this.controller.signal.addEventListener('abort', () => clearTimeout(deadline), { once: true })
    // Entries have no engine watchdog. Expect a pulse every 15 seconds,
    // even in a quiet room, and abandon a socket that misses three.
    const activity = () => {
      clearTimeout(deadline)
      if (entries) deadline = setTimeout(() => this.finish(), 45_000)
    }
    void this.read(url, init, activity, entries).then(() => this.finish(), () => this.finish())
  }

  close() {
    this.readyState = 2
    this.controller.abort()
  }

  private finish() {
    if (this.controller.signal.aborted) return
    this.close()
    this.onerror?.()
  }

  private async read(url: string, init: RequestInit, activity: () => void, entries: boolean) {
    const { signal } = this.controller
    const response = await fetch(url, { ...init, signal })
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream') || signal.aborted) return
    activity()
    this.readyState = 1
    this.onopen?.()
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let pending = ''
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done || signal.aborted) return
      if (entries) activity()
      pending += value
      let end: number
      while ((end = pending.indexOf('\n\n')) >= 0 && !signal.aborted) {
        const lines = pending.slice(0, end).split('\n')
        pending = pending.slice(end + 2)
        const event = lines.find(line => line.startsWith('event: '))?.slice(7)
        if (!event) continue
        const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
        this.dispatchEvent(new MessageEvent(event, { data }))
      }
    }
  }
}
