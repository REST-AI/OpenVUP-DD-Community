import { createDialogView, createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, createUniqueId, For, Show, untrack } from 'solid-js'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { DialogClose, type DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { copyText } from './clipboard.ts'
import {
  buildSafeDomNodesForBlocks,
  buildSafeRunNode,
  createRequestIdController,
  detectDisallowedUrlOrDomain,
  extractFeedbackBlocksFromElement,
  FEEDBACK_DRAG_DROP_MESSAGE,
  FEEDBACK_FALLBACK_URL,
  FEEDBACK_LINK_POLICY_MESSAGE,
  FEEDBACK_MAX_BLOCKS,
  FEEDBACK_MAX_CHARS,
  FEEDBACK_MAX_RUNS,
  FEEDBACK_STATUS_URL,
  FEEDBACK_TITLE_MAX_LENGTH,
  formatFeedbackReceiptTime,
  measureFeedbackBlocks,
  resolveFeedbackEnvironment,
  sanitizePastedHtmlDocument,
  sanitizePlainPastedText,
  submitFeedbackReport,
  validateAndBuildFeedbackPayload,
  validateFeedbackHref,
  type FeedbackBlock,
  type FeedbackKind,
  type FeedbackRating,
  type FeedbackReceipt,
  type MinimalDomNode,
} from './feedback.ts'
import { Bold, Check, ExternalLink, Italic, Link2, List, Star } from './icons.tsx'
import { Modal } from './Modal.tsx'

const FEEDBACK_KINDS: ReadonlyArray<{ value: FeedbackKind; label: string }> = [
  { value: 'issue', label: '问题反馈' },
  { value: 'suggestion', label: '功能建议' },
  { value: 'review', label: '使用评价' },
]

const RATING_VALUES: readonly FeedbackRating[] = [1, 2, 3, 4, 5]

type FormatState = {
  bold: boolean
  italic: boolean
  bullet: boolean
}

function isNodeInside(root: Node, target: Node | null): boolean {
  return Boolean(target && (target === root || root.contains(target)))
}

function placeCaretAtEnd(el: HTMLElement): Range {
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  const selection = window.getSelection()
  if (selection) {
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return range
}

function placeCaretAfterNode(node: Node) {
  const range = document.createRange()
  range.setStartAfter(node)
  range.collapse(true)
  const selection = window.getSelection()
  if (selection) {
    selection.removeAllRanges()
    selection.addRange(range)
  }
}

function findDirectChildBlock(root: HTMLElement, node: Node | null): ChildNode | null {
  let current: Node | null = node
  while (current && current.parentNode !== root) {
    current = current.parentNode
  }
  return current && current.parentNode === root ? (current as ChildNode) : null
}

function editorLooksEmpty(root: HTMLElement): boolean {
  const text = (root.textContent ?? '').replace(/\u200b/g, '').trim()
  if (text.length > 0) return false
  return !root.querySelector('a, ul, ol')
}

function readSelectionFormatState(root: HTMLElement): FormatState {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || !isNodeInside(root, selection.anchorNode)) {
    return { bold: false, italic: false, bullet: false }
  }
  let bold = false
  let italic = false
  let bullet = false
  let current: Node | null = selection.anchorNode
  while (current && current !== root) {
    if (current.nodeType === 1) {
      const el = current as HTMLElement
      const tag = el.tagName.toUpperCase()
      if (tag === 'B' || tag === 'STRONG') bold = true
      if (tag === 'I' || tag === 'EM') italic = true
      if (tag === 'LI' || tag === 'UL' || tag === 'OL') bullet = true
    }
    current = current.parentNode
  }
  try {
    if (!bold && document.queryCommandState('bold')) bold = true
    if (!italic && document.queryCommandState('italic')) italic = true
    if (!bullet && document.queryCommandState('insertUnorderedList')) bullet = true
  } catch {
    // Ignore unsupported queryCommandState errors in restricted environments.
  }
  return { bold, italic, bullet }
}

function unwrapUnauthorizedAnchors(root: HTMLElement): boolean {
  let stripped = false
  const anchors = Array.from(root.querySelectorAll('a'))
  for (const anchor of anchors) {
    const trusted = anchor.getAttribute('data-dd-feedback-link') === '1'
    const href = anchor.getAttribute('href') ?? ''
    const valid = trusted && validateFeedbackHref(href).ok
    if (!valid) {
      const replacement = document.createTextNode(anchor.textContent ?? '')
      anchor.replaceWith(replacement)
      stripped = true
    }
  }
  return stripped
}

export function FeedbackModal(props: {
  open: boolean
  onDismiss: () => void
  finalFocus?: DialogFinalFocus
}) {
  const titleId = createUniqueId()
  const editorId = createUniqueId()
  const envCheckboxId = createUniqueId()
  const linkUrlId = createUniqueId()
  const linkTextId = createUniqueId()

  const requestIdCtrl = createRequestIdController()
  let inFlight = false
  let savedRange: Range | null = null
  let titleInputEl: HTMLInputElement | undefined
  let submitButtonEl: HTMLButtonElement | undefined
  let receiptHeadingEl: HTMLHeadingElement | undefined
  let linkUrlInputEl: HTMLInputElement | undefined
  let linkTriggerEl: HTMLButtonElement | undefined
  let ratingButtons: Array<HTMLButtonElement | undefined> = []

  const [kind, setKind] = createSignal<FeedbackKind>('issue')
  const [title, setTitle] = createSignal('')
  const [rating, setRating] = createSignal<FeedbackRating | null>(null)
  const [blocks, setBlocks] = createSignal<FeedbackBlock[]>([])
  const [includeEnvironment, setIncludeEnvironment] = createSignal(true)
  const [submitting, setSubmitting] = createSignal(false)
  const [submitError, setSubmitError] = createSignal<string | null>(null)
  const [editorNotice, setEditorNotice] = createSignal<string | null>(null)
  const [receipt, setReceipt] = createSignal<(FeedbackReceipt & { progressCode: string | null }) | null>(null)
  const [copyNotice, setCopyNotice] = createSignal('')

  const [linkBarOpen, setLinkBarOpen] = createSignal(false)
  const linkBar = createPanelPresence(linkBarOpen)
  const [linkUrl, setLinkUrl] = createSignal('')
  const [linkText, setLinkText] = createSignal('')
  const [linkError, setLinkError] = createSignal<string | null>(null)

  const [editorEl, setEditorEl] = createSignal<HTMLDivElement | null>(null)
  const [formats, setFormats] = createSignal<FormatState>({ bold: false, italic: false, bullet: false })

  const environment = createMemo(() => {
    void props.open
    return resolveFeedbackEnvironment()
  })

  const metrics = createMemo(() => measureFeedbackBlocks(blocks()))
  const titleLength = createMemo(() => title().trim().length)
  const bodyEmpty = createMemo(() => blocks().length === 0)
  const metricsOverLimit = createMemo(() => {
    const m = metrics()
    return m.blocks > FEEDBACK_MAX_BLOCKS || m.runs > FEEDBACK_MAX_RUNS || m.chars > FEEDBACK_MAX_CHARS
  })

  function markDraftEdited() {
    if (submitError()) setSubmitError(null)
  }

  function resetDraft() {
    setKind('issue')
    setTitle('')
    setRating(null)
    setBlocks([])
    setIncludeEnvironment(true)
    setSubmitError(null)
    setEditorNotice(null)
    setReceipt(null)
    setCopyNotice('')
    setLinkBarOpen(false)
    setLinkUrl('')
    setLinkText('')
    setLinkError(null)
    setFormats({ bold: false, italic: false, bullet: false })
    savedRange = null
    requestIdCtrl.reset()
    const el = editorEl()
    if (el) el.replaceChildren()
  }

  async function copyProgressCode(code: string) {
    const copied = await copyText(code)
    if (receipt()?.progressCode === code) {
      setCopyNotice(copied ? '已复制进度码' : '复制失败，请手动选择进度码')
    }
  }

  function handleDismiss() {
    setLinkBarOpen(false)
    setLinkError(null)
    if (receipt() !== null) {
      resetDraft()
    }
    props.onDismiss()
  }

  function syncFromEditor(edited: boolean) {
    const el = editorEl()
    if (!el) return
    if (unwrapUnauthorizedAnchors(el)) {
      setEditorNotice(FEEDBACK_LINK_POLICY_MESSAGE)
    }
    const nextBlocks = extractFeedbackBlocksFromElement(el)
    setBlocks(nextBlocks)
    setFormats(readSelectionFormatState(el))
    if (edited) markDraftEdited()
  }

  function insertSafeBlocksAtSelection(el: HTMLElement, pastedBlocks: readonly FeedbackBlock[]) {
    if (pastedBlocks.length === 0) return
    el.focus()
    const selection = window.getSelection()
    let range: Range
    if (selection && selection.rangeCount > 0 && isNodeInside(el, selection.anchorNode)) {
      range = selection.getRangeAt(0)
    } else {
      range = placeCaretAtEnd(el)
    }

    range.deleteContents()

    if (pastedBlocks.length === 1 && pastedBlocks[0].type === 'paragraph') {
      const targetParent = editorLooksEmpty(el) ? document.createElement('p') : null
      let lastNode: Node | null = null
      if (targetParent) {
        for (const run of pastedBlocks[0].runs) {
          const node = buildSafeRunNode(document, run)
          targetParent.appendChild(node)
          lastNode = node
        }
        el.replaceChildren(targetParent)
      } else {
        for (const run of pastedBlocks[0].runs) {
          const node = buildSafeRunNode(document, run)
          range.insertNode(node)
          range.setStartAfter(node)
          range.collapse(true)
          lastNode = node
        }
      }
      if (lastNode) placeCaretAfterNode(lastNode)
      return
    }

    const safeNodes = buildSafeDomNodesForBlocks(document, pastedBlocks)
    if (safeNodes.length === 0) return

    if (editorLooksEmpty(el)) {
      el.replaceChildren(...safeNodes)
    } else {
      const directBlock = findDirectChildBlock(el, range.endContainer)
      if (directBlock && directBlock.parentNode === el) {
        let anchor: ChildNode = directBlock
        for (const node of safeNodes) {
          anchor.after(node)
          anchor = node as ChildNode
        }
      } else {
        for (const node of safeNodes) {
          el.appendChild(node)
        }
      }
    }

    const lastInserted = safeNodes[safeNodes.length - 1]
    if (lastInserted) {
      const endRange = document.createRange()
      endRange.selectNodeContents(lastInserted)
      endRange.collapse(false)
      const sel = window.getSelection()
      if (sel) {
        sel.removeAllRanges()
        sel.addRange(endRange)
      }
    }
  }

  function handlePaste(event: ClipboardEvent) {
    event.preventDefault()
    const el = editorEl()
    if (!el) return

    const html = event.clipboardData?.getData('text/html') ?? ''
    const plain = event.clipboardData?.getData('text/plain') ?? ''

    const plainResult = sanitizePlainPastedText(plain)
    const template = document.createElement('template')
    template.innerHTML = html
    let sanitized = plainResult.ok && html.trim()
      ? sanitizePastedHtmlDocument(template.content as unknown as MinimalDomNode)
      : plainResult

    if (sanitized.ok && sanitized.blocks.length === 0 && plain.trim()) {
      sanitized = sanitizePlainPastedText(plain)
    }

    if (!sanitized.ok) {
      setEditorNotice(sanitized.message)
      return
    }

    setEditorNotice(null)
    insertSafeBlocksAtSelection(el, sanitized.blocks)
    syncFromEditor(true)
  }

  function applyFormat(command: 'bold' | 'italic' | 'insertUnorderedList') {
    const el = editorEl()
    if (!el) return
    el.focus()
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || !isNodeInside(el, selection.anchorNode)) {
      placeCaretAtEnd(el)
    }
    try {
      document.execCommand(command, false)
    } catch {
      // Ignore execCommand failures on unsupported engines.
    }
    setEditorNotice(null)
    syncFromEditor(true)
  }

  function openLinkBar() {
    const el = editorEl()
    if (el) {
      const selection = window.getSelection()
      if (selection && selection.rangeCount > 0 && isNodeInside(el, selection.anchorNode)) {
        savedRange = selection.getRangeAt(0).cloneRange()
      } else {
        savedRange = null
      }
    }
    const selectedText = savedRange?.toString().trim() ?? ''
    setLinkText(selectedText)
    setLinkUrl('')
    setLinkError(null)
    setLinkBarOpen(true)
    queueMicrotask(() => {
      linkUrlInputEl?.focus()
    })
  }

  function closeLinkBar(focusTarget: 'editor' | 'button' = 'editor') {
    setLinkBarOpen(false)
    setLinkError(null)
    if (focusTarget === 'button') {
      linkTriggerEl?.focus()
    } else {
      editorEl()?.focus()
    }
  }

  function confirmInsertLink() {
    const checked = validateFeedbackHref(linkUrl())
    if (!checked.ok) {
      setLinkError(checked.message)
      linkUrlInputEl?.focus()
      return
    }

    const customText = linkText().trim()
    if (customText) {
      const unsafeInLabel = detectDisallowedUrlOrDomain(customText)
      if (unsafeInLabel && unsafeInLabel.kind !== 'plain-url') {
        setLinkError(unsafeInLabel.message)
        return
      }
      if (unsafeInLabel && unsafeInLabel.kind === 'plain-url' && !validateFeedbackHref(unsafeInLabel.match).ok) {
        setLinkError(FEEDBACK_LINK_POLICY_MESSAGE)
        return
      }
    }

    const el = editorEl()
    if (!el) return

    el.focus()
    let range: Range
    if (savedRange && isNodeInside(el, savedRange.startContainer) && isNodeInside(el, savedRange.endContainer)) {
      range = savedRange
      const selection = window.getSelection()
      if (selection) {
        selection.removeAllRanges()
        selection.addRange(range)
      }
    } else {
      range = placeCaretAtEnd(el)
    }

    range.deleteContents()

    const anchorNode = buildSafeRunNode(document, {
      text: customText || checked.href,
      href: checked.href,
    })
    const trailingSpace = document.createTextNode(' ')

    if (editorLooksEmpty(el)) {
      const p = document.createElement('p')
      p.appendChild(anchorNode)
      p.appendChild(trailingSpace)
      el.replaceChildren(p)
    } else {
      range.insertNode(trailingSpace)
      range.insertNode(anchorNode)
    }

    placeCaretAfterNode(trailingSpace)
    savedRange = null
    setLinkBarOpen(false)
    setLinkUrl('')
    setLinkText('')
    setLinkError(null)
    setEditorNotice(null)
    syncFromEditor(true)
  }

  // Hydrate contenteditable safely from canonical blocks while form is active and wire native listeners.
  createEffect(
    () => ({ open: props.open, el: editorEl(), hasReceipt: receipt() !== null }),
    ({ open, el, hasReceipt }) => {
      if (!open || !el || hasReceipt) return
      el.contentEditable = 'true'
      const savedBlocks = untrack(blocks)
      if (savedBlocks.length > 0) {
        el.replaceChildren(...buildSafeDomNodesForBlocks(document, savedBlocks))
      } else {
        el.replaceChildren()
      }

      const controller = new AbortController()
      const signal = controller.signal

      el.addEventListener('paste', handlePaste, { signal })
      el.addEventListener('dragover', event => {
        event.preventDefault()
      }, { signal })
      el.addEventListener('drop', event => {
        event.preventDefault()
        setEditorNotice(FEEDBACK_DRAG_DROP_MESSAGE)
      }, { signal })
      el.addEventListener('input', () => {
        syncFromEditor(true)
      }, { signal })

      const updateFormats = () => {
        setFormats(readSelectionFormatState(el))
      }
      el.addEventListener('keyup', updateFormats, { signal })
      el.addEventListener('mouseup', updateFormats, { signal })
      el.addEventListener('focus', updateFormats, { signal })
      document.addEventListener('selectionchange', updateFormats, { signal })

      return () => {
        controller.abort()
      }
    },
  )

  function handleRatingKeyDown(event: KeyboardEvent, current: FeedbackRating) {
    let next: FeedbackRating | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      next = (current === 5 ? 1 : current + 1) as FeedbackRating
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      next = (current === 1 ? 5 : current - 1) as FeedbackRating
    }
    if (next !== null) {
      event.preventDefault()
      setRating(next)
      markDraftEdited()
      ratingButtons[next - 1]?.focus()
    }
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault()
    if (inFlight) return

    const el = editorEl()
    const currentBlocks = el ? extractFeedbackBlocksFromElement(el) : blocks()
    if (el) setBlocks(currentBlocks)

    const built = validateAndBuildFeedbackPayload({
      requestId: requestIdCtrl.current(),
      kind: kind(),
      title: title(),
      rating: kind() === 'review' ? rating() : null,
      blocks: currentBlocks,
      includeEnvironment: includeEnvironment(),
      environment: environment(),
    })

    if (!built.ok) {
      setSubmitError(built.message)
      if (built.field === 'title') {
        titleInputEl?.focus()
      } else if (built.field === 'rating') {
        ratingButtons[0]?.focus()
      } else if (built.field === 'body') {
        editorEl()?.focus()
      }
      return
    }

    inFlight = true
    setSubmitting(true)
    setSubmitError(null)

    try {
      const submitted = requestIdCtrl.forSubmission(built.payload)
      const result = await submitFeedbackReport(submitted)
      if (result.ok) {
        const progressCode = await requestIdCtrl.progressCodeFor(submitted.requestId)
        setReceipt({ ...result.receipt, progressCode })
        setSubmitError(null)
        setEditorNotice(null)
        setLinkBarOpen(false)
        queueMicrotask(() => {
          if (props.open) receiptHeadingEl?.focus()
        })
      } else {
        if (result.status === 409) requestIdCtrl.reset()
        setSubmitError(result.message)
        requestAnimationFrame(() => {
          if (props.open && !submitting() && submitError() && submitButtonEl?.isConnected) {
            submitButtonEl.focus()
          }
        })
      }
    } finally {
      inFlight = false
      setSubmitting(false)
    }
  }

  const { session, view } = createDialogView(() => props.open, () => ({
    receipt: receipt(), copyNotice: copyNotice(),
  }))
  return (
    <Modal
      open={props.open}
      title="反馈"
      className="feedback-dialog"
      closeDisabled={submitting()}
      onDismiss={handleDismiss}
      initialFocus={() => (receipt() ? undefined : (titleInputEl?.isConnected ? titleInputEl : undefined))}
      finalFocus={props.finalFocus}
    >
      <Show when={session()} keyed>
        <span class="sr-only" role="status">{submitting() ? '提交中…' : ''}</span>
        <Show
          when={view()?.receipt}
          fallback={(
            <form class="feedback-form" inert={submitting()} onSubmit={event => void handleSubmit(event)}>
              <div class="feedback-section">
                <span class="feedback-label">反馈类型</span>
                <SegmentedControl
                  class="segmented feedback-kind-seg"
                  aria-label="反馈类型"
                  value={kind()}
                  onValueChange={next => {
                    if (next === 'issue' || next === 'suggestion' || next === 'review') {
                      if (next !== kind()) {
                        setKind(next)
                        markDraftEdited()
                      }
                    }
                  }}
                >
                  <For each={FEEDBACK_KINDS} keyed={option => option.value}>
                    {option => (
                      <SegmentedControlItem value={option().value}>
                        {option().label}
                      </SegmentedControlItem>
                    )}
                  </For>
                </SegmentedControl>
              </div>

              <Show when={kind() === 'review'}>
                <div class="feedback-section">
                  <div class="feedback-label-row">
                    <span class="feedback-label">评分（必填，1–5 星）</span>
                    <Show when={rating()}>
                      {selected => <span class="feedback-meta-count">{selected()} / 5</span>}
                    </Show>
                  </div>
                  <div class="feedback-rating-group" role="radiogroup" aria-label="使用评分">
                    <For each={RATING_VALUES} keyed={value => value}>
                      {star => {
                        const value = star()
                        const checked = createMemo(() => rating() === value)
                        const filled = createMemo(() => (rating() ?? 0) >= value)
                        return (
                          <button
                            ref={el => { ratingButtons[value - 1] = el }}
                            type="button"
                            role="radio"
                            aria-checked={checked() ? 'true' : 'false'}
                            aria-label={`${value} 星`}
                            tabindex={checked() || (rating() === null && value === 1) ? 0 : -1}
                            class={['feedback-star-btn', { 'is-filled': filled(), 'is-selected': checked() }]}
                            onClick={() => {
                              setRating(value)
                              markDraftEdited()
                            }}
                            onKeyDown={event => handleRatingKeyDown(event, value)}
                          >
                            <Star size={18} filled={filled()} aria-hidden="true" />
                            <span>{value}</span>
                          </button>
                        )
                      }}
                    </For>
                  </div>
                </div>
              </Show>

              <div class="feedback-section">
                <div class="feedback-label-row">
                  <label class="feedback-label" for={titleId}>
                    {kind() === 'review' ? '标题（可选）' : '标题'}
                  </label>
                  <span
                    class={['feedback-meta-count', { 'is-over': titleLength() > FEEDBACK_TITLE_MAX_LENGTH }]}
                  >
                    {titleLength()} / {FEEDBACK_TITLE_MAX_LENGTH}
                  </span>
                </div>
                <input
                  ref={el => { titleInputEl = el }}
                  id={titleId}
                  type="text"
                  maxlength={FEEDBACK_TITLE_MAX_LENGTH}
                  value={title()}
                  placeholder={
                    kind() === 'issue'
                      ? '简要概括遇到的问题（1–120 字）'
                      : kind() === 'suggestion'
                        ? '简要概括希望改进或新增的功能（1–120 字）'
                        : '可选：补充一句评价标题（可留空）'
                  }
                  onInput={event => {
                    setTitle(event.currentTarget.value)
                    markDraftEdited()
                  }}
                />
              </div>

              <div class="feedback-section">
                <div class="feedback-label-row">
                  <label class="feedback-label" for={editorId}>
                    {kind() === 'review' ? '详细内容（可选，可仅评分）' : '详细内容'}
                  </label>
                  <span
                    class={['feedback-meta-count', { 'is-over': metricsOverLimit() }]}
                    data-testid="feedback-metrics"
                  >
                    {metrics().blocks}/{FEEDBACK_MAX_BLOCKS} 段 · {metrics().runs}/{FEEDBACK_MAX_RUNS} 片段 · {metrics().chars}/{FEEDBACK_MAX_CHARS} 字
                  </span>
                </div>

                <div class="feedback-editor-shell">
                  <div class="feedback-toolbar" role="toolbar" aria-label="富文本格式工具栏">
                    <button
                      type="button"
                      class={['icon-button feedback-tool-btn', { 'is-active': formats().bold }]}
                      aria-label="加粗"
                      title="加粗"
                      aria-pressed={formats().bold ? 'true' : 'false'}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => applyFormat('bold')}
                    >
                      <Bold size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      class={['icon-button feedback-tool-btn', { 'is-active': formats().italic }]}
                      aria-label="斜体"
                      title="斜体"
                      aria-pressed={formats().italic ? 'true' : 'false'}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => applyFormat('italic')}
                    >
                      <Italic size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      class={['icon-button feedback-tool-btn', { 'is-active': formats().bullet }]}
                      aria-label="项目符号"
                      title="项目符号"
                      aria-pressed={formats().bullet ? 'true' : 'false'}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => applyFormat('insertUnorderedList')}
                    >
                      <List size={14} aria-hidden="true" />
                    </button>
                    <button
                      ref={el => { linkTriggerEl = el }}
                      type="button"
                      class={['icon-button feedback-tool-btn', { 'is-active': linkBarOpen() }]}
                      aria-label="插入链接"
                      title="插入 B 站链接"
                      aria-expanded={linkBarOpen() ? 'true' : 'false'}
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => {
                        if (linkBarOpen()) closeLinkBar('editor')
                        else openLinkBar()
                      }}
                    >
                      <Link2 size={14} aria-hidden="true" />
                    </button>
                    <span class="feedback-toolbar-hint">仅允许 B 站官方链接</span>
                  </div>

                  <Show when={linkBar.shown()}>
                    <div
                      class="feedback-link-bar"
                      data-dd-panel={linkBar.phase()}
                      inert={linkBar.leaving()}
                      role="region"
                      aria-label="插入链接"
                      onKeyDown={event => {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          event.stopPropagation()
                          closeLinkBar('button')
                        } else if (event.key === 'Enter') {
                          event.preventDefault()
                          event.stopPropagation()
                          confirmInsertLink()
                        }
                      }}
                    >
                      <div class="feedback-link-fields">
                        <label class="feedback-link-field" for={linkUrlId}>
                          <span>链接地址</span>
                          <input
                            ref={el => { linkUrlInputEl = el }}
                            id={linkUrlId}
                            type="text"
                            value={linkUrl()}
                            placeholder="https://live.bilibili.com/..."
                            onInput={event => {
                              setLinkUrl(event.currentTarget.value)
                              if (linkError()) setLinkError(null)
                            }}
                          />
                        </label>
                        <label class="feedback-link-field" for={linkTextId}>
                          <span>显示文本（可选）</span>
                          <input
                            id={linkTextId}
                            type="text"
                            value={linkText()}
                            placeholder="默认使用链接地址"
                            onInput={event => {
                              setLinkText(event.currentTarget.value)
                              if (linkError()) setLinkError(null)
                            }}
                          />
                        </label>
                      </div>
                      <Show when={linkError()}>
                        {error => <p class="form-error feedback-inline-error" role="alert">{error()}</p>}
                      </Show>
                      <div class="feedback-link-actions">
                        <button
                          type="button"
                          class="quiet-button compact-btn"
                          onClick={() => closeLinkBar('button')}
                        >
                          取消插入
                        </button>
                        <button
                          type="button"
                          class="add-button compact-btn"
                          onClick={confirmInsertLink}
                        >
                          确认插入
                        </button>
                      </div>
                    </div>
                  </Show>

                  <div
                    ref={el => { setEditorEl(el) }}
                    id={editorId}
                    class="feedback-editor"
                    role="textbox"
                    aria-multiline="true"
                    aria-label="反馈内容"
                    tabindex={0}
                    data-empty={bodyEmpty() ? 'true' : 'false'}
                    data-placeholder={
                      kind() === 'review'
                        ? '可补充使用体验，支持加粗、斜体、项目符号与 B 站链接…'
                        : '请描述现象、复现步骤或具体建议，支持加粗、斜体、项目符号与 B 站链接…'
                    }
                  />
                </div>

                <Show when={editorNotice()}>
                  {notice => (
                    <p class="form-error feedback-inline-error" role="alert" data-testid="feedback-editor-notice">
                      {notice()}
                    </p>
                  )}
                </Show>
              </div>

              <div class={['feedback-env-card', { 'is-excluded': !includeEnvironment() }]} data-testid="feedback-env-preview">
                <div class="feedback-env-header">
                  <Checkbox
                    id={envCheckboxId}
                    class="sdk-checkbox"
                    aria-label="附带版本与基础环境信息"
                    checked={includeEnvironment()}
                    onCheckedChange={value => {
                      const next = value === true
                      if (next !== includeEnvironment()) {
                        setIncludeEnvironment(next)
                        markDraftEdited()
                      }
                    }}
                  >
                    <CheckboxIndicator class="sdk-checkbox-indicator">
                      <Check size={11} strokeWidth={3} aria-hidden="true" />
                    </CheckboxIndicator>
                  </Checkbox>
                  <label class="feedback-env-toggle-label" for={envCheckboxId}>
                    附带版本与基础环境信息（默认开启，可取消勾选）
                  </label>
                </div>

                <Show
                  when={includeEnvironment()}
                  fallback={
                    <p class="feedback-env-omitted">已取消附带：本次提交不包含任何版本或运行环境字段。</p>
                  }
                >
                  <dl class="feedback-env-grid">
                    <div>
                      <dt>客户端</dt>
                      <dd>{environment().client}</dd>
                    </div>
                    <div>
                      <dt>版本</dt>
                      <dd>{environment().version}</dd>
                    </div>
                    <Show when={environment().os}>
                      {os => (
                        <div>
                          <dt>系统</dt>
                          <dd>{os()}</dd>
                        </div>
                      )}
                    </Show>
                    <Show when={environment().arch}>
                      {arch => (
                        <div>
                          <dt>架构</dt>
                          <dd>{arch()}</dd>
                        </div>
                      )}
                    </Show>
                    <Show when={environment().browser}>
                      {browser => (
                        <div>
                          <dt>浏览器</dt>
                          <dd>{browser()}</dd>
                        </div>
                      )}
                    </Show>
                  </dl>
                </Show>
                <p class="feedback-privacy-note">
                  反馈将发送至 vr287.com，由 OpenVUP 维护者查收。不会自动附带登录信息、直播间列表或日志。请勿粘贴 Cookie、令牌等隐私信息。
                </p>
              </div>

              <Show when={submitError()}>
                {error => (
                  <p class="form-error feedback-submit-error" role="alert" data-testid="feedback-error">
                    {error()}
                  </p>
                )}
              </Show>

              <div class="feedback-footer">
                <a
                  class="feedback-fallback-link"
                  href={FEEDBACK_FALLBACK_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  网页反馈页
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
                <div class="feedback-footer-actions">
                  <DialogClose class="quiet-button">
                    取消
                  </DialogClose>
                  <button
                    class="add-button"
                    type="submit"
                    ref={el => { submitButtonEl = el }}
                    disabled={submitting()}
                  >
                    {submitting() ? '提交中…' : submitError() ? '重试提交' : '提交反馈'}
                  </button>
                </div>
              </div>
            </form>
          )}
        >
          {done => (
            <div class="feedback-receipt" role="status" data-testid="feedback-receipt">
              <div class="feedback-receipt-badge" aria-hidden="true">
                <Check size={18} strokeWidth={2.5} />
              </div>
              <h3 class="feedback-receipt-title" ref={el => { receiptHeadingEl = el }} tabindex={-1}>反馈已提交</h3>
              <p class="feedback-receipt-desc">感谢你的反馈，系统已成功接收并生成回执。</p>
              <dl class="feedback-receipt-meta">
                <div>
                  <dt>回执编号</dt>
                  <dd class="feedback-mono">{done().id}</dd>
                </div>
                <div>
                  <dt>接收时间</dt>
                  <dd class="feedback-mono">{formatFeedbackReceiptTime(done().receivedAt)}</dd>
                </div>
                <Show when={done().progressCode}>
                  {code => (
                    <div>
                      <dt>进度码</dt>
                      <dd class="feedback-mono" data-testid="feedback-progress-code">{code()}</dd>
                    </div>
                  )}
                </Show>
              </dl>
              <Show when={done().progressCode}>
                {code => (
                  <div>
                    <p class="feedback-privacy-note">请妥善保存进度码。反馈同步后可在官网查询。</p>
                    <div class="feedback-footer">
                      <a
                        class="feedback-fallback-link"
                        href={FEEDBACK_STATUS_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        查询反馈进度
                        <ExternalLink size={12} aria-hidden="true" />
                      </a>
                      <button type="button" class="quiet-button compact-btn" onClick={() => void copyProgressCode(code())}>
                        复制进度码
                      </button>
                    </div>
                    <p class="feedback-privacy-note" aria-live="polite">{view()?.copyNotice}</p>
                  </div>
                )}
              </Show>
              <div class="feedback-footer">
                <a
                  class="feedback-fallback-link"
                  href={FEEDBACK_FALLBACK_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  网页反馈页
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
                <div class="feedback-footer-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    onClick={() => {
                      resetDraft()
                      queueMicrotask(() => titleInputEl?.focus())
                    }}
                  >
                    继续提交新反馈
                  </button>
                  <button
                    type="button"
                    class="add-button"
                    onClick={handleDismiss}
                  >
                    完成
                  </button>
                </div>
              </div>
            </div>
          )}
        </Show>
      </Show>
    </Modal>
  )
}
