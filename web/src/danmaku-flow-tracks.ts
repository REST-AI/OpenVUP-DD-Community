import { presentEntry, type OwnReceipt } from './danmaku-entry.ts'
import { admissionEngine, loadAdmissionKernel, selectRecent } from './danmaku-admission.ts'
import { commentParts, isRoomHostDanmaku, isStandaloneEmote, superChatPrice, type LiveGift, type LiveMessage } from './live-danmaku.ts'
import { mountEmote } from './danmaku-emote.ts'
import { danmakuBodyColor } from './danmaku-body-color.ts'
import { defaultSetup, fonts, isHighlightedDanmaku, isWithinMergeWindow, messageKey, type DanmakuSetup, type RoomLabel } from './danmaku-setup.ts'

export type RoomLabels = ReadonlyMap<string, RoomLabel>
export type FlowItem = {
  message: LiveMessage
  gift?: LiveGift
  room: RoomLabel
  count: number
  showEmotes: boolean
  own?: boolean
  live?: boolean
  entry?: OwnReceipt
  queuedAt?: number
  members?: LiveMessage[]
  mixedBodyColor?: boolean
  mixedMedal?: boolean
  mixedSenderUid?: boolean
  badge?: HTMLElement
}

const maxPending = 300
const maxActive = 180
const verticalSpace = { normal: 17, more: 9, overlap: 9 }

function isPriority(item: FlowItem): boolean {
  return Boolean(item.gift || item.own || item.message.amount !== undefined)
}

export class FlowTracks {
  private readonly viewport: HTMLDivElement
  private readonly onSkipped: (count: number) => void
  private readonly onNodeRemoved?: (node: HTMLElement) => void
  private readonly interactiveNodes: boolean
  private readonly observer: ResizeObserver
  private readonly active = new Map<HTMLElement, { animation: Animation; item: FlowItem; launchSpeed: number; width: number }>()
  private readonly heldNodes = new Set<HTMLElement>()
  private readonly recent = new Map<string, FlowItem>()
  private pending: FlowItem[] = []
  private readyAt: number[] = []
  private congestedUntil = 0
  private overloadCount = 0
  private lastServedRoom = ''
  private overloadNotice: number | undefined
  private width = 0
  private rowHeight = 0
  private emoteSize = 0
  private speed = defaultSetup.speed
  private settings = defaultSetup
  private highlightUids = new Set<string>()
  private source: DanmakuSetup['source'] | undefined
  private userPaused = false
  private hiddenAt: number | undefined
  private acceptAfter = -Infinity
  private pausedAt: number | undefined
  private timePaused = 0
  private timer: number | undefined

  constructor(
    viewport: HTMLDivElement,
    onSkipped: (count: number) => void,
    options: { interactiveNodes?: boolean; onNodeRemoved?: (node: HTMLElement) => void } = {},
  ) {
    this.viewport = viewport
    this.onSkipped = onSkipped
    this.interactiveNodes = Boolean(options.interactiveNodes)
    this.onNodeRemoved = options.onNodeRemoved
    this.observer = new ResizeObserver(() => this.layout())
    this.observer.observe(viewport)
    void loadAdmissionKernel().then(() => { viewport.dataset.admissionEngine = admissionEngine() })
    document.addEventListener('visibilitychange', this.updateVisibility)
    this.updateVisibility()
  }

  dispose() {
    this.observer.disconnect()
    window.clearTimeout(this.overloadNotice)
    document.removeEventListener('visibilitychange', this.updateVisibility)
    this.clearActive()
    this.pending = []
  }

  configure(settings: DanmakuSetup, source: DanmakuSetup['source'] | undefined) {
    const before = this.settings
    const sourceChanged = source !== this.source
    const highlightChanged = before.highlightUids.length !== settings.highlightUids.length
      || before.highlightUids.some((uid, index) => uid !== settings.highlightUids[index])
    this.settings = settings
    if (highlightChanged) {
      this.highlightUids = new Set(settings.highlightUids)
      this.recent.clear()
      for (const [node, { item }] of this.active) this.applyNodeHighlight(node, this.isHighlightedItem(item))
    }
    if (before.guardColors !== settings.guardColors) {
      this.recent.clear()
      for (const [node, { item }] of this.active) {
        const body = node.querySelector<HTMLElement>('.danmaku-flight-text')
        if (!body) continue
        const color = this.bodyColor(item)
        body.style.color = color ?? ''
        if (color) body.dataset.bodyColor = 'true'
        else delete body.dataset.bodyColor
      }
    }
    this.source = source
    if (sourceChanged || before.merge !== settings.merge || before.showSender !== settings.showSender
      || before.showMedal !== settings.showMedal || before.bold !== settings.bold || before.font !== settings.font || before.density !== settings.density
      || JSON.stringify(before.styles) !== JSON.stringify(settings.styles)) {
      if (!settings.merge || before.showMedal !== settings.showMedal) this.recent.clear()
      this.width = 0
    }
    this.layout()
  }

  private bodyColor(item: FlowItem) {
    return item.gift || item.mixedBodyColor ? undefined : danmakuBodyColor(item.message, this.settings.guardColors)
  }

  private isHighlightedItem(item: FlowItem): boolean {
    return !item.gift && !item.mixedSenderUid && isHighlightedDanmaku(item.message, this.highlightUids)
  }

  private applyNodeHighlight(node: HTMLElement, highlighted: boolean) {
    if (highlighted) {
      node.dataset.uidHighlight = 'true'
      if (!node.querySelector('[data-uid-highlight-cue]')) {
        const cue = document.createElement('span')
        cue.className = 'sr-only'
        cue.dataset.uidHighlightCue = ''
        cue.textContent = '高亮 UID'
        node.append(cue)
      }
    } else {
      delete node.dataset.uidHighlight
      node.querySelector('[data-uid-highlight-cue]')?.remove()
    }
  }

  setPaused(paused: boolean) {
    this.userPaused = paused
    this.syncPause()
  }

  holdNode(node: HTMLElement) {
    const entry = this.active.get(node)
    if (!entry) return
    this.heldNodes.add(node)
    node.dataset.held = 'true'
    entry.animation.pause()
  }

  releaseNode(node: HTMLElement) {
    if (!this.heldNodes.delete(node)) return
    delete node.dataset.held
    const entry = this.active.get(node)
    if (entry && this.pausedAt === undefined) entry.animation.play()
  }

  getActiveItem(node: HTMLElement): FlowItem | undefined {
    return this.active.get(node)?.item
  }

  hitTest(clientX: number, clientY: number): { node: HTMLElement; item: FlowItem; rect: DOMRect } | null {
    let hit: { node: HTMLElement; item: FlowItem; rect: DOMRect } | null = null
    for (const [node, entry] of this.active) {
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        hit = { node, item: entry.item, rect }
      }
    }
    return hit
  }

  private updateVisibility = () => {
    if (document.hidden) {
      this.hiddenAt ??= Date.now()
    } else {
      const now = Date.now()
      if (!this.userPaused && this.hiddenAt !== undefined && now - this.hiddenAt >= 15_000) {
        this.clearActive()
        this.pending = []
        this.recent.clear()
        this.readyAt.fill(0)
        this.acceptAfter = now - 5000
      }
      this.hiddenAt = undefined
    }
    this.syncPause()
  }

  private syncPause() {
    const paused = this.userPaused || this.hiddenAt !== undefined
    if (paused && this.pausedAt === undefined) {
      this.pausedAt = performance.now()
      window.clearTimeout(this.timer)
      for (const { animation } of this.active.values()) animation.pause()
    } else if (!paused && this.pausedAt !== undefined) {
      this.timePaused += performance.now() - this.pausedAt
      this.pausedAt = undefined
      for (const [node, { animation }] of this.active) {
        if (!this.heldNodes.has(node)) animation.play()
      }
      this.pump()
    }
  }

  add(items: FlowItem[], missed = 0) {
    if (missed > 0) this.noteOverload(missed)
    const now = this.clock()
    const changedBadges = new Set<FlowItem>()
    for (const item of items) {
      if (item.message.occurredAt < this.acceptAfter) continue
      const key = messageKey(item.message, this.settings.guardColors, this.highlightUids, item.room.ownerUid, this.settings.showMedal)
      const merging = this.settings.merge && item.message.amount === undefined && !item.own && !item.gift
      const previous = merging ? this.recent.get(key) : undefined
      if (previous && isWithinMergeWindow(previous.message, item.message)) {
        previous.count++
        if (!this.settings.guardColors && !previous.mixedBodyColor
          && danmakuBodyColor(previous.message, true) !== danmakuBodyColor(item.message, true)) {
          previous.mixedBodyColor = true
        }
        if (previous.message.medal?.name !== item.message.medal?.name || previous.message.medal?.level !== item.message.medal?.level) {
          previous.mixedMedal = true
        }
        if (previous.message.senderUid !== item.message.senderUid) previous.mixedSenderUid = true
        if (!previous.members) previous.members = [previous.message]
        if (previous.members.length < 32) previous.members.push(item.message)
        if (previous.badge) changedBadges.add(previous)
      } else {
        if (!item.members) item.members = [item.message]
        item.queuedAt = now
        this.pending.push(item)
        if (merging) this.recent.set(key, item)
      }
    }
    for (const item of changedBadges) this.writeCount(item)
    this.pump(true)
  }

  skip(count: number) {
    const removed = this.pending.splice(0, count)
    for (const item of removed) this.release(item)
    if (removed.length) this.onSkipped(removed.reduce((total, item) => total + item.count, 0))
  }

  markOwn(ownReceipts?: ReadonlyMap<string, OwnReceipt>) {
    if (!ownReceipts?.size) return
    const isOwnMessage = (message: LiveMessage) => Boolean(message.messageId && ownReceipts.has(`${message.roomId}:${message.messageId}`))
    const splitItems: FlowItem[] = []
    const inspect = (item: FlowItem, node?: HTMLElement) => {
      if (item.own || item.gift) return
      const members = item.members ?? [item.message]
      const ownMessages = members.filter(isOwnMessage)
      if (!ownMessages.length) return
      if (item.count <= 1) {
        item.own = true
        this.release(item)
        if (node) node.dataset.own = 'true'
        else if (item.live) item.entry = ownReceipts.get(`${item.message.roomId}:${item.message.messageId}`)
        return
      }
      const remaining = members.filter(message => !isOwnMessage(message))
      item.members = remaining
      item.count = Math.max(1, item.count - ownMessages.length)
      if (remaining.length) item.message = remaining[0]
      // Truncated groups cannot safely be assigned a single identity after a late receipt.
      if (remaining.length === item.count) {
        const first = item.message
        item.mixedMedal = remaining.some(m => m.medal?.name !== first.medal?.name || m.medal?.level !== first.medal?.level)
        const color = danmakuBodyColor(first, true)
        item.mixedBodyColor = remaining.some(m => danmakuBodyColor(m, true) !== color)
        item.mixedSenderUid = remaining.some(m => m.senderUid !== first.senderUid)
      }
      if (item.badge) item.badge.textContent = item.count > 1 ? (item.count > 999 ? '×999+' : `×${item.count}`) : ''
      for (const message of ownMessages) {
        splitItems.push({ message, room: item.room, count: 1, showEmotes: item.showEmotes, own: true, members: [message] })
      }
    }
    for (const item of this.pending) inspect(item)
    for (const [node, entry] of this.active) inspect(entry.item, node)
    if (splitItems.length) {
      this.pending.unshift(...splitItems)
      this.pump()
    }
  }

  private release(item: FlowItem) {
    if (item.gift) return
    const key = messageKey(item.message, this.settings.guardColors, this.highlightUids, item.room.ownerUid, this.settings.showMedal)
    if (this.recent.get(key) === item) this.recent.delete(key)
  }

  private writeCount(item: FlowItem) {
    if (item.badge && item.count > 1) item.badge.textContent = item.count > 999 ? '×999+' : `×${item.count}`
  }

  private clearActive(requeue = false) {
    window.clearTimeout(this.timer)
    if (requeue) this.pending.unshift(...[...this.active.values()].map(({ item }) => item))
    for (const [node, { animation, item }] of this.active) {
      animation.cancel()
      node.remove()
      item.badge = undefined
      if (this.heldNodes.delete(node)) this.onNodeRemoved?.(node)
      if (!requeue) this.release(item)
    }
    this.active.clear()
  }

  private layout() {
    const width = this.viewport.clientWidth
    const height = this.viewport.clientHeight
    const scale = this.settings.scaleWithScreen ? Math.max(.65, Math.min(1.65, width / 960, height / 540)) : 1
    const size = Math.round(this.settings.size * scale)
    const areaHeight = Math.floor(height * this.settings.area / 100)
    const emoteSize = Math.round(size * (this.settings.density === 'normal' ? 2 : 1.65))
    const rowHeight = Math.max(size + verticalSpace[this.settings.density], emoteSize + 2)
    const count = Math.max(1, Math.floor(areaHeight / rowHeight))
    const visibleHeight = Math.min(rowHeight, areaHeight)
    this.viewport.style.setProperty('--danmaku-row-height', visibleHeight + 'px')
    const slotSize = Math.min(emoteSize, Math.max(1, visibleHeight - 2))
    this.viewport.style.setProperty('--danmaku-emote-size', slotSize + 'px')
    const speed = this.settings.speed * scale
    this.viewport.style.fontSize = size + 'px'
    if (!this.width || rowHeight !== this.rowHeight || slotSize !== this.emoteSize) {
      this.clearActive(true)
      this.width = width
      this.rowHeight = rowHeight
      this.emoteSize = slotSize
      this.readyAt = Array<number>(count).fill(0)
      this.viewport.dataset.tracks = String(count)
    } else if (width !== this.width || count !== this.readyAt.length) {
      // A second focus changes the viewport of the first one. Preserve its DOM
      // nodes and elapsed travel so already-visible lines do not start over.
      this.readyAt = Array.from({ length: count }, (_, i) => this.readyAt[i] ?? 0)
      for (const [node, entry] of this.active) {
        if (Number(node.dataset.lane) >= count) {
          entry.animation.cancel()
          node.remove()
          if (this.heldNodes.delete(node)) this.onNodeRemoved?.(node)
          this.release(entry.item)
          this.active.delete(node)
        } else if (width !== this.width) {
          const effect = entry.animation.effect as KeyframeEffect
          effect.setKeyframes(this.keyframes(width, entry.width))
          effect.updateTiming({ duration: (width + entry.width) * 1000 / entry.launchSpeed })
        }
      }
      this.width = width
      this.viewport.dataset.tracks = String(count)
    }
    if (speed !== this.speed) {
      const now = this.clock()
      this.readyAt = this.readyAt.map(ready => now + Math.max(0, ready - now) * this.speed / speed)
      for (const { animation, launchSpeed } of this.active.values()) animation.updatePlaybackRate(speed / launchSpeed)
    }
    this.speed = speed
    this.pump()
  }

  private noteOverload(count: number) {
    if (!count) return
    this.overloadCount += count
    this.viewport.dataset.overloadSkipped = String(this.overloadCount)
    // Keep the changing counter outside framework reconciliation and out of screen-reader live regions.
    const notice = this.viewport.parentElement?.querySelector<HTMLElement>('[data-overload-notice]')
    if (!notice) return
    notice.hidden = false
    notice.textContent = '高峰已略过 ' + this.overloadCount + ' 条'
    window.clearTimeout(this.overloadNotice)
    this.overloadNotice = window.setTimeout(() => { notice.hidden = true }, 2500)
  }

  private compact(capacity: number, oldest: number) {
    const waiting: FlowItem[] = []
    let skipped = 0
    const discard = (item: FlowItem) => { this.release(item); skipped += item.count }
    for (const item of this.pending) {
      if (!isPriority(item) && (item.queuedAt ?? Infinity) < oldest) discard(item)
      else waiting.push(item)
    }
    if (waiting.length > capacity) {
      const roomNumbers = new Map<string, number>()
      const rooms = Uint8Array.from(waiting, item => {
        let id = roomNumbers.get(item.room.id)
        if (id === undefined) { id = roomNumbers.size; roomNumbers.set(item.room.id, id) }
        return id | (isPriority(item) ? 32 : 0)
      })
      const keep = selectRecent(rooms, capacity)
      this.viewport.dataset.admissionEngine = admissionEngine()
      this.pending = waiting.filter((item, index) => {
        if (keep[index]) return true
        discard(item)
        return false
      })
    } else this.pending = waiting
    this.noteOverload(skipped)
  }

  private pump(newTraffic = false) {
    window.clearTimeout(this.timer)
    this.timer = undefined
    if (!this.pending.length) return
    if (this.pausedAt !== undefined || !this.width) {
      if (this.pending.length > maxPending) this.compact(maxPending, -Infinity)
      return
    }
    const now = this.clock()
    const lanes = this.readyAt.length
    const free = this.readyAt.filter(time => time <= now).length
    const backlog = this.pending.length - free
    const age = now - (this.pending[0]?.queuedAt ?? now)
    if (newTraffic && (backlog > Math.max(96, 2 * lanes) || (backlog > 4 && age > 250))) this.congestedUntil = now + 1400
    // Keep the final waiting batch on its freshness deadline even after input
    // stops. Otherwise the last few comments can appear seconds after a burst.
    const congested = this.congestedUntil > now || (!newTraffic && this.congestedUntil > 0)
    if (congested) {
      const capacity = free + Math.min(12, Math.max(4, lanes))
      if (newTraffic && this.pending.length > capacity) this.congestedUntil = now + 1400
      this.compact(capacity, now - 380)
    } else this.congestedUntil = 0
    if (!this.pending.length || this.active.size >= maxActive) return

    const launches: { node: HTMLElement; item: FlowItem; lane: number }[] = []
    const fragment = document.createDocumentFragment()
    for (let lane = 0; lane < lanes && this.pending.length && this.active.size + launches.length < maxActive; lane++) {
      if (this.readyAt[lane] > now) continue
      let index = 0
      if (congested) {
        const important = this.pending.findIndex(isPriority)
        const other = this.pending.findIndex(item => item.room.id !== this.lastServedRoom)
        index = important >= 0 ? important : Math.max(0, other)
      }
      const [item] = this.pending.splice(index, 1)
      this.lastServedRoom = item.room.id
      const node = this.makeNode(item, lane)
      fragment.append(node)
      launches.push({ node, item, lane })
    }
    if (launches.length) {
      this.viewport.append(fragment)
      const widths = launches.map(({ node }) => node.offsetWidth + 1)
      launches.forEach(({ node, item, lane }, index) => {
        const width = widths[index]
        // Only this lane waits for the handoff. A missing or moving surface
        // must never interrupt the real message or the rest of the batch.
        let delay = 0
        if (item.entry) {
          try { delay = presentEntry(item.entry, this.viewport, node) }
          catch { /* Continue with ordinary scrolling. */ }
          item.entry = undefined
        }
        item.live = false
        this.animate(node, item, width, delay)
        const distance = this.settings.density === 'overlap' ? Math.max(60, width * .58)
          : width + (this.settings.density === 'more' ? 11 : 26)
        this.readyAt[lane] = now + delay + distance * 1000 / this.speed
      })
    }
    if (this.pending.length && this.active.size < maxActive) {
      const delay = Math.min(...this.readyAt) - now
      this.timer = window.setTimeout(() => this.pump(), Math.max(12, congested ? Math.min(delay, 390) : delay))
    }
  }

  private clock() {
    return (this.pausedAt ?? performance.now()) - this.timePaused
  }

  private makeNode(item: FlowItem, lane: number) {
    const node = document.createElement('div')
    node.className = 'danmaku-flight'
    node.dataset.room = item.message.roomId
    node.dataset.messageId = item.message.id
    node.dataset.lane = String(lane)
    if (item.message.senderUid) node.dataset.senderUid = item.message.senderUid
    if (this.interactiveNodes) node.dataset.interactive = 'true'
    if (item.own) node.dataset.own = 'true'
    if (this.isHighlightedItem(item)) this.applyNodeHighlight(node, true)
    if (item.gift) {
      node.dataset.kind = 'gift'
      if (item.gift.giftId) node.dataset.giftId = item.gift.giftId
    }
    node.style.top = `${lane * this.rowHeight}px`
    const appearance = this.settings.styles[item.room.id] ?? item.room
    const font = this.settings.font === 'room' ? appearance.font : this.settings.font
    node.style.fontFamily = fonts[font]
    node.style.fontWeight = this.settings.bold ? '700' : ['yaheiLight', 'notoLight'].includes(font) ? '350' : '400'
    if (this.source) {
      node.style.setProperty('--source-color', appearance.color)
      node.dataset.sourceStyle = this.source
      node.title = item.room.name
    }
    if (this.source === 'header') {
      const origin = document.createElement('span')
      origin.className = 'danmaku-flight-origin'
      origin.textContent = item.room.name
      node.append(origin)
    }

    if (item.gift) {
      const tag = document.createElement('span')
      tag.className = 'danmaku-flight-gift'
      tag.textContent = '礼物'
      node.append(tag)
    }

    if (!item.gift && isRoomHostDanmaku(item.message, item.room.ownerUid)) {
      const prefix = document.createElement('span')
      prefix.className = 'danmaku-host-prefix'
      prefix.textContent = '主播'
      node.append(prefix)
    }

    if (this.settings.showSender && item.message.sender) {
      const sender = document.createElement('span')
      sender.className = 'danmaku-flight-sender'
      sender.textContent = item.gift ? item.message.sender : `${item.message.sender}：`
      node.append(sender)
    }

    if (!item.gift && !item.mixedMedal && this.settings.showMedal && item.message.medal) {
      const medal = document.createElement('span')
      medal.className = 'danmaku-flight-medal'
      medal.textContent = item.message.medal.name + ' ' + item.message.medal.level
      node.append(medal)
    }
    if (!item.gift && item.message.amount !== undefined) {
      const price = document.createElement('span')
      price.className = 'danmaku-flight-price'
      price.textContent = superChatPrice(item.message.amount)
      node.append(price)
    }
    const text = document.createElement('span')
    text.className = 'danmaku-flight-text'
    const bodyColor = this.bodyColor(item)
    if (bodyColor) {
      text.style.color = bodyColor
      text.dataset.bodyColor = 'true'
    }
    const standalone = isStandaloneEmote(item.message)
    const allowEmotes = !item.gift && ((!this.source && item.showEmotes) || standalone || Boolean(item.own))
    for (const part of commentParts(item.message, allowEmotes)) {
      if (!part.url) { text.append(part.token); continue }
      node.dataset.emote = standalone ? 'standalone' : 'inline'
      const slot = document.createElement('span')
      slot.className = 'danmaku-emote-wrap'
      if (standalone) slot.dataset.standalone = 'true'
      mountEmote(slot, part.url, part.token)
      text.append(slot)
    }
    node.append(text)
    if (this.settings.merge && item.message.amount === undefined && !item.gift) {
      const badge = document.createElement('span')
      badge.className = 'danmaku-flight-count'
      item.badge = badge
      this.writeCount(item)
      node.append(badge)
    }
    return node
  }

  private keyframes(viewportWidth: number, width: number) {
    return [
      { transform: `translateX(${viewportWidth}px)` },
      { transform: `translateX(${-width}px)` },
    ]
  }

  private animate(node: HTMLElement, item: FlowItem, width: number, delay: number) {
    const animation = node.animate(this.keyframes(this.width, width), {
      delay, duration: (this.width + width) * 1000 / this.speed, easing: 'linear', fill: 'both',
    })
    this.active.set(node, { animation, item, launchSpeed: this.speed, width })
    animation.onfinish = () => {
      this.active.delete(node)
      if (this.heldNodes.delete(node)) this.onNodeRemoved?.(node)
      this.release(item)
      node.remove()
      if (this.timer === undefined && this.pending.length) this.pump()
    }
  }
}
