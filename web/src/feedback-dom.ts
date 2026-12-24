import {
  type FeedbackRun,
  type FeedbackBlock,
  type PasteSanitizeResult,
  type MinimalStyleLike,
  type MinimalDomNode,
} from './feedback-model.ts'
import {
  validateFeedbackHref,
  detectDisallowedUrlOrDomain,
  normalizeRunText,
  normalizeFeedbackBlocks,
} from './feedback-content.ts'

const IGNORED_HTML_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'IFRAME',
  'FRAME',
  'FRAMESET',
  'OBJECT',
  'EMBED',
  'APPLET',
  'SVG',
  'MATH',
  'TEMPLATE',
  'HEAD',
  'META',
  'LINK',
  'TITLE',
  'IMG',
  'PICTURE',
  'VIDEO',
  'AUDIO',
  'SOURCE',
  'TRACK',
  'CANVAS',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'BUTTON',
  'FORM',
])

const PARAGRAPH_CONTAINER_TAGS = new Set([
  'P',
  'DIV',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'MAIN',
  'ASIDE',
  'ADDRESS',
  'DT',
  'DD',
  'TR',
  'FIGCAPTION',
])

const LIST_CONTAINER_TAGS = new Set(['UL', 'OL'])

type InlineStyleMarks = {
  bold: boolean
  italic: boolean
  href?: string
}

function parseInlineWeightBold(weight: string | undefined): boolean {
  if (!weight) return false
  const lower = weight.trim().toLowerCase()
  if (lower === 'bold' || lower === 'bolder') return true
  const numeric = Number(lower)
  return Number.isFinite(numeric) && numeric >= 600
}

function parseInlineItalic(fontStyle: string | undefined): boolean {
  if (!fontStyle) return false
  const lower = fontStyle.trim().toLowerCase()
  return lower === 'italic' || lower === 'oblique'
}

function parseStyleAttribute(styleAttr: string | null | undefined): MinimalStyleLike {
  if (!styleAttr) return {}
  let fontWeight: string | undefined
  let fontStyle: string | undefined
  for (const declaration of styleAttr.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon === -1) continue
    const prop = declaration.slice(0, colon).trim().toLowerCase()
    const val = declaration.slice(colon + 1).trim()
    if (prop === 'font-weight') fontWeight = val
    else if (prop === 'font-style') fontStyle = val
  }
  return { fontWeight, fontStyle }
}

function elementMarks(node: MinimalDomNode, inherited: InlineStyleMarks): InlineStyleMarks {
  const tag = node.nodeName.toUpperCase()
  const styleAttr = node.getAttribute?.('style')
  const parsedStyle = styleAttr ? parseStyleAttribute(styleAttr) : undefined
  const bold = inherited.bold
    || tag === 'B'
    || tag === 'STRONG'
    || parseInlineWeightBold(node.style?.fontWeight)
    || parseInlineWeightBold(parsedStyle?.fontWeight)
  const italic = inherited.italic
    || tag === 'I'
    || tag === 'EM'
    || parseInlineItalic(node.style?.fontStyle)
    || parseInlineItalic(parsedStyle?.fontStyle)
  return { bold, italic, href: inherited.href }
}

type WalkFailure = {
  reason: 'disallowed-href' | 'plain-url' | 'unsafe-scheme' | 'bare-domain'
  message: string
}

function walkDomToBlocks(
  root: MinimalDomNode,
  mode: 'paste' | 'editor',
): { ok: true; blocks: FeedbackBlock[] } | { ok: false; failure: WalkFailure } {
  const blocks: FeedbackBlock[] = []
  let currentBlock: FeedbackBlock | null = null

  function flushBlock() {
    if (currentBlock && currentBlock.runs.length > 0) {
      blocks.push(currentBlock)
    }
    currentBlock = null
  }

  function appendRun(type: 'paragraph' | 'bullet', text: string, marks: InlineStyleMarks) {
    const cleaned = normalizeRunText(text)
    if (!cleaned) return
    if (!currentBlock || currentBlock.type !== type) {
      flushBlock()
      currentBlock = { type, runs: [] }
    }
    const run: FeedbackRun = { text: cleaned }
    if (marks.bold) run.bold = true
    if (marks.italic) run.italic = true
    if (marks.href) run.href = marks.href
    currentBlock.runs.push(run)
  }

  function walk(
    node: MinimalDomNode,
    blockType: 'paragraph' | 'bullet',
    marks: InlineStyleMarks,
  ): WalkFailure | null {
    // Text node
    if (node.nodeType === 3) {
      const rawText = node.textContent ?? ''
      if (!rawText) return null
      const lines = rawText.replace(/\r\n?/g, '\n').split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (i > 0) flushBlock()
        if (lines[i].length > 0) {
          appendRun(blockType, lines[i], marks)
        }
      }
      return null
    }

    // Element or DocumentFragment
    if (node.nodeType !== 1 && node.nodeType !== 11) {
      return null
    }

    const tag = node.nodeName.toUpperCase()
    if (IGNORED_HTML_TAGS.has(tag)) {
      return null
    }

    const children = node.childNodes ? Array.from(node.childNodes) : []

    if (tag === 'BR') {
      flushBlock()
      return null
    }

    if (tag === 'A') {
      const rawHref = node.getAttribute?.('href')
      let nextHref = marks.href
      if (rawHref !== null && rawHref !== undefined && rawHref.trim() !== '') {
        const checked = validateFeedbackHref(rawHref)
        if (!checked.ok) {
          if (mode === 'paste') {
            return {
              reason: checked.reason === 'unsafe-scheme'
                ? 'unsafe-scheme'
                : checked.reason === 'bare-domain'
                  ? 'bare-domain'
                  : 'disallowed-href',
              message: checked.message,
            }
          }
          nextHref = undefined
        } else {
          nextHref = checked.href
        }
      }
      const nextMarks = elementMarks(node, { ...marks, href: nextHref })
      for (const child of children) {
        const err = walk(child, blockType, nextMarks)
        if (err) return err
      }
      return null
    }

    if (LIST_CONTAINER_TAGS.has(tag)) {
      flushBlock()
      for (const child of children) {
        const err = walk(child, 'bullet', marks)
        if (err) return err
      }
      flushBlock()
      return null
    }

    if (tag === 'LI') {
      flushBlock()
      const nextMarks = elementMarks(node, marks)
      for (const child of children) {
        const err = walk(child, 'bullet', nextMarks)
        if (err) return err
      }
      flushBlock()
      return null
    }

    if (PARAGRAPH_CONTAINER_TAGS.has(tag)) {
      flushBlock()
      const nextMarks = elementMarks(node, marks)
      for (const child of children) {
        const err = walk(child, blockType, nextMarks)
        if (err) return err
      }
      flushBlock()
      return null
    }

    const nextMarks = elementMarks(node, marks)
    for (const child of children) {
      const err = walk(child, blockType, nextMarks)
      if (err) return err
    }
    return null
  }

  const topChildren = root.childNodes ? Array.from(root.childNodes) : []
  for (const child of topChildren) {
    const err = walk(child, 'paragraph', { bold: false, italic: false })
    if (err) return { ok: false, failure: err }
  }
  flushBlock()
  return { ok: true, blocks: normalizeFeedbackBlocks(blocks) }
}

export function sanitizePastedHtmlDocument(root: MinimalDomNode): PasteSanitizeResult {
  const result = walkDomToBlocks(root, 'paste')
  if (!result.ok) {
    return {
      ok: false,
      reason: result.failure.reason,
      message: result.failure.message,
    }
  }
  for (const block of result.blocks) {
    const issue = detectDisallowedUrlOrDomain(block.runs.map(run => run.text).join(''))
    if (issue) return { ok: false, reason: issue.kind, message: issue.message }
  }
  return { ok: true, blocks: result.blocks }
}

export function sanitizePlainPastedText(text: string): PasteSanitizeResult {
  const violation = detectDisallowedUrlOrDomain(text)
  if (violation) {
    return { ok: false, reason: violation.kind, message: violation.message }
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: FeedbackBlock[] = []
  for (const line of lines) {
    if (line.trim().length > 0) {
      blocks.push({ type: 'paragraph', runs: [{ text: normalizeRunText(line) }] })
    }
  }
  return { ok: true, blocks: normalizeFeedbackBlocks(blocks) }
}

export function extractFeedbackBlocksFromElement(root: HTMLElement): FeedbackBlock[] {
  const result = walkDomToBlocks(root as unknown as MinimalDomNode, 'editor')
  return result.ok ? result.blocks : []
}

export function buildSafeRunNode(doc: Document, run: FeedbackRun): Node {
  let node: Node = doc.createTextNode(run.text)
  if (run.italic) {
    const em = doc.createElement('em')
    em.appendChild(node)
    node = em
  }
  if (run.bold) {
    const strong = doc.createElement('strong')
    strong.appendChild(node)
    node = strong
  }
  if (run.href) {
    const checked = validateFeedbackHref(run.href)
    if (checked.ok) {
      const anchor = doc.createElement('a')
      anchor.href = checked.href
      anchor.target = '_blank'
      anchor.rel = 'noopener noreferrer'
      anchor.setAttribute('data-dd-feedback-link', '1')
      anchor.appendChild(node)
      node = anchor
    }
  }
  return node
}

export function buildSafeDomNodesForBlocks(doc: Document, blocks: readonly FeedbackBlock[]): Node[] {
  const nodes: Node[] = []
  let activeList: HTMLUListElement | null = null

  for (const block of blocks) {
    if (block.type === 'bullet') {
      if (!activeList) {
        activeList = doc.createElement('ul')
        nodes.push(activeList)
      }
      const li = doc.createElement('li')
      for (const run of block.runs) {
        li.appendChild(buildSafeRunNode(doc, run))
      }
      activeList.appendChild(li)
    } else {
      activeList = null
      const p = doc.createElement('p')
      for (const run of block.runs) {
        p.appendChild(buildSafeRunNode(doc, run))
      }
      nodes.push(p)
    }
  }

  return nodes
}
