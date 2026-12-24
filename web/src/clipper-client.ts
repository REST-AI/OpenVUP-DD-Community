import type {
  ClipExportJob,
  ClipExportRequest,
  DvrCapabilities,
  DvrPreviewData,
  DvrSourceSession,
} from './studio-clipper-model.ts'

export type DvrSourcesResponse = {
  available: boolean
  capabilities: DvrCapabilities
  sources: DvrSourceSession[]
}

export const DEFAULT_DVR_CAPABILITIES: DvrCapabilities = {
  containers: ['mp4', 'mov'],
  supportsRemux: true,
  supportsSideBySide: true,
  supportsSidecarAss: true,
}

const API_BASE = '/api/dd'

export async function fetchDvrSources(signal?: AbortSignal): Promise<DvrSourcesResponse> {
  try {
    const res = await fetch(`${API_BASE}/dvr/sources`, {
      signal,
      headers: { Accept: 'application/json' },
    })
    if (res.status === 404 || res.status === 501) {
      return { available: false, capabilities: DEFAULT_DVR_CAPABILITIES, sources: [] }
    }
    if (!res.ok) {
      return { available: false, capabilities: DEFAULT_DVR_CAPABILITIES, sources: [] }
    }
    const data = await res.json() as Partial<{
      capabilities: Partial<DvrCapabilities>
      sources: DvrSourceSession[]
    }>
    const rawSources = Array.isArray(data.sources) ? data.sources : []
    const capabilities: DvrCapabilities = {
      containers: Array.isArray(data.capabilities?.containers) && data.capabilities.containers.length
        ? data.capabilities.containers
        : DEFAULT_DVR_CAPABILITIES.containers,
      supportsRemux: data.capabilities?.supportsRemux ?? true,
      supportsSideBySide: data.capabilities?.supportsSideBySide ?? true,
      supportsSidecarAss: data.capabilities?.supportsSidecarAss ?? true,
    }
    return { available: true, capabilities, sources: rawSources }
  } catch {
    return { available: false, capabilities: DEFAULT_DVR_CAPABILITIES, sources: [] }
  }
}

export async function fetchDvrPreview(
  params: {
    sourceId: string
    sessionId: string
    startMs: number
    endMs: number
    buckets?: number
  },
  signal?: AbortSignal,
): Promise<DvrPreviewData | undefined> {
  try {
    const qs = new URLSearchParams({
      sourceId: params.sourceId,
      sessionId: params.sessionId,
      startMs: String(Math.round(params.startMs)),
      endMs: String(Math.round(params.endMs)),
      buckets: String(params.buckets ?? 120),
    })
    const res = await fetch(`${API_BASE}/dvr/preview?${qs.toString()}`, {
      signal,
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return undefined
    const data = await res.json() as DvrPreviewData
    return Array.isArray(data.audioPeaks) ? data : undefined
  } catch {
    return undefined
  }
}

export type SubmitClipExportResult =
  | { ok: true; job: ClipExportJob }
  | { ok: false; code: string; message: string }

const ERROR_MESSAGES: Record<string, string> = {
  INVALID_RANGE: '选区时长无效或超出范围',
  BUFFER_EXPIRED: '所选片段已滑出 DVR 缓冲窗口，请重新框选',
  SOURCE_NOT_FOUND: '目标来源的 DVR 会话不存在或已结束',
  WORKER_BUSY: '后端导出队列繁忙，请稍后重试',
}

export async function submitClipExport(request: ClipExportRequest): Promise<SubmitClipExportResult> {
  try {
    const res = await fetch(`${API_BASE}/clips/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(request),
    })
    const payload = await res.json().catch(() => ({})) as {
      job?: ClipExportJob
      code?: string
      error?: string | { code?: string; message?: string }
      message?: string
    }
    if (!res.ok || !payload.job) {
      const code = payload.code
        ?? (typeof payload.error === 'object' ? payload.error?.code : undefined)
        ?? `HTTP_${res.status}`
      const message = payload.message
        ?? (typeof payload.error === 'object' ? payload.error?.message : payload.error)
        ?? ERROR_MESSAGES[code]
        ?? `导出提交失败 (${res.status})`
      return { ok: false, code, message }
    }
    return { ok: true, job: { ...payload.job, requestSnapshot: request } }
  } catch {
    return { ok: false, code: 'NETWORK_ERROR', message: '无法连接切片导出服务' }
  }
}

export async function fetchClipJobs(signal?: AbortSignal): Promise<ClipExportJob[] | undefined> {
  try {
    const res = await fetch(`${API_BASE}/clips/jobs`, {
      signal,
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return undefined
    const data = await res.json() as { jobs?: ClipExportJob[] }
    return Array.isArray(data.jobs) ? data.jobs : []
  } catch {
    return undefined
  }
}

export async function cancelOrDeleteClipJob(jobId: string): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/clips/jobs/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
    })
    return res.ok
  } catch {
    return false
  }
}

export function subscribeClipJobStream(handlers: {
  onJobUpdate: (job: ClipExportJob) => void
  onReconnect?: () => void
}): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  let closed = false
  let es: EventSource | undefined
  let retryTimer: number | undefined
  let attempt = 0

  function connect() {
    if (closed) return
    try {
      es = new EventSource(`${API_BASE}/clips/jobs/stream`)
    } catch {
      scheduleReconnect()
      return
    }
    es.onopen = () => {
      attempt = 0
      // Cover jobs that finished between the first snapshot and subscription.
      handlers.onReconnect?.()
    }
    es.addEventListener('job-update', event => {
      try {
        const job = JSON.parse((event as MessageEvent).data) as ClipExportJob
        if (job && typeof job.jobId === 'string') handlers.onJobUpdate(job)
      } catch {
        // Ignore malformed frame
      }
    })
    es.onerror = () => {
      es?.close()
      es = undefined
      scheduleReconnect()
    }
  }

  function scheduleReconnect() {
    if (closed) return
    const delay = Math.min(15_000, 1_000 * Math.pow(2, Math.min(attempt, 4)))
    attempt += 1
    window.clearTimeout(retryTimer)
    retryTimer = window.setTimeout(connect, delay)
  }

  connect()

  return () => {
    closed = true
    window.clearTimeout(retryTimer)
    es?.close()
  }
}
