// Sample in the same square, aspect-preserving coordinate system as object-fit: contain.
const side = 64
const transforms = new Map<string, string | null>()
const maxEntries = 256

export function visibleEmoteTransform(pixels: Uint8ClampedArray) {
  let left = side, top = side, right = 0, bottom = 0
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (pixels[(y * side + x) * 4 + 3] < 16) continue
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x + 1)
      bottom = Math.max(bottom, y + 1)
    }
  }
  // Keep a sample pixel on each edge for antialiasing. Ignore empty or noisy frames.
  const extent = Math.max(right - left, bottom - top)
  if (extent < 4 || extent >= side - 2) return ''
  const zoom = Math.min(2, side / (extent + 2))
  const offset = (start: number, end: number) => (side - start - end) * 50 * zoom / side
  return `translate(${offset(left, right)}%, ${offset(top, bottom)}%) scale(${zoom})`
}

function measure(image: HTMLImageElement) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = side
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return ''
  const ratio = side / Math.max(image.naturalWidth, image.naturalHeight)
  const width = image.naturalWidth * ratio, height = image.naturalHeight * ratio
  context.drawImage(image, (side - width) / 2, (side - height) / 2, width, height)
  return visibleEmoteTransform(context.getImageData(0, 0, side, side).data)
}

function remember(url: string, transform: string | null) {
  if (transforms.size >= maxEntries) transforms.delete(transforms.keys().next().value!)
  transforms.set(url, transform)
}

// The slot is sized before the flight is measured. Only the artwork inside it moves.
export function mountEmote(slot: HTMLElement, url: string, token: string) {
  const image = document.createElement('img')
  image.className = 'danmaku-emote'
  image.alt = token
  image.referrerPolicy = 'no-referrer'
  // Avoid cropping moving GIF/WebP artwork to one frame.
  const sample = transforms.get(url) !== null && /\.png(?:[?#]|$)/i.test(url)
  if (sample && url.startsWith('https:')) image.crossOrigin = 'anonymous'
  image.onload = () => {
    if (!sample) return
    if (!transforms.has(url)) {
      try { remember(url, measure(image)) }
      catch { remember(url, '') } // Canvas readback may be disabled.
    }
    image.style.transform = transforms.get(url) ?? ''
  }
  image.onerror = () => {
    if (image.crossOrigin) {
      // A CDN without CORS can still serve a normal image.
      image.onload = () => remember(url, null)
      image.removeAttribute('crossorigin')
      image.src = url
      return
    }
    slot.dataset.failed = 'true'
    slot.textContent = token
  }
  slot.replaceChildren(image)
  image.src = url
}
