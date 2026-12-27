import { createEffect, onCleanup, untrack } from 'solid-js'
import type { SendDanmakuResult } from './live-danmaku.ts'
import { DANMAKU_TEXT_TRANSPORT_MAX_LENGTH, fetchRoomEmotes, resolveEmoteForRoom, sendDanmaku } from './danmaku-send.ts'
import {
  applyAntiDuplicate,
  computeWheelDelayMs,
  hasWheelTargetConflict,
  parseWheelLines,
  pickNextWheelLine,
} from './danmaku-wheel.ts'
import { unknownSendFailure, type WheelJobView, type WheelJobRuntime, type ComposerProps } from './composer-types.ts'
import type { ComposerState } from './use-composer-state.ts'

export function useWheelJobs(props: ComposerProps, state: ComposerState) {
  const {
    wheelJobs, setWheelJobs, setNowTick, wheelRuntimes, composerLifetime, canManualSend,
    desktopBlockReason, catalog, focusId, getWheelConfig, runningWheelJobs, hasRunningWheel,
    activeDesktopAccountUid, textLimitForRoom, desktopExpectedAccountUid,
  } = state

  function updateWheelJob(jobRoomId: string, updater: (prev: WheelJobView | undefined) => WheelJobView) {
    setWheelJobs(previous => ({
      ...previous,
      [jobRoomId]: updater(previous[jobRoomId]),
    }))
  }

  function stopWheelJob(jobRoomId: string, reason?: string, alert?: string) {
    const runtime = wheelRuntimes.get(jobRoomId)
    if (runtime) {
      runtime.controller.abort()
      window.clearTimeout(runtime.timer)
      wheelRuntimes.delete(jobRoomId)
    }
    updateWheelJob(jobRoomId, prev => ({
      jobRoomId,
      running: false,
      followFocus: prev?.followFocus ?? false,
      boundAccountUid: undefined,
      sentCount: prev?.sentCount ?? 0,
      nextAt: undefined,
      lastLine: prev?.lastLine ?? '',
      note: reason ?? prev?.note ?? '',
      alert,
    }))
  }

  function stopAllWheelJobs(reason?: string) {
    const runningIds = [...wheelRuntimes.keys()]
    for (const jobRoomId of runningIds) {
      stopWheelJob(jobRoomId, reason)
    }
  }

  onCleanup(() => {
    composerLifetime.abort()
    for (const runtime of wheelRuntimes.values()) {
      runtime.controller.abort()
      window.clearTimeout(runtime.timer)
    }
    wheelRuntimes.clear()
  })

  createEffect(
    () => ({
      jobs: runningWheelJobs(),
      focus: focusId(),
      rooms: props.rooms,
      canSend: canManualSend(),
      blockReason: desktopBlockReason(),
      accountUid: activeDesktopAccountUid(),
    }),
    ({ jobs, focus, rooms, canSend, blockReason, accountUid }) => {
      if (!jobs.length) return
      if (!canSend) {
        stopAllWheelJobs(blockReason ?? '弹幕发送授权已关闭，独轮车已自动停止。')
        return
      }
      for (const job of jobs) {
        if (props.desktopMode && job.boundAccountUid && accountUid !== job.boundAccountUid) {
          stopWheelJob(job.jobRoomId, '当前本机 B 站账号已切换，独轮车已自动停止。')
          continue
        }
        const effectiveId = job.followFocus ? focus : job.jobRoomId
        const room = rooms.find(r => r.biliId === effectiveId)
        if (!room) {
          stopWheelJob(job.jobRoomId, '目标直播间已移除，独轮车已自动停止。')
        } else if (room.live === false) {
          stopWheelJob(job.jobRoomId, `「${room.name}」已下播，独轮车已自动停止。`)
        }
      }
    },
  )

  createEffect(
    () => hasRunningWheel(),
    running => {
      if (!running) return
      setNowTick(Date.now())
      const id = window.setInterval(() => setNowTick(Date.now()), 200)
      return () => window.clearInterval(id)
    },
  )

  function scheduleWheelTurn(jobRoomId: string, runtime: WheelJobRuntime, delayMs: number) {
    if (runtime.controller.signal.aborted || wheelRuntimes.get(jobRoomId) !== runtime) return
    if (delayMs > 86_400_000) {
      stopWheelJob(jobRoomId, '已停止。上游要求等待超过 24 小时。')
      return
    }
    const nextAt = Date.now() + delayMs
    updateWheelJob(jobRoomId, prev => ({
      jobRoomId,
      running: true,
      followFocus: prev?.followFocus ?? false,
      boundAccountUid: prev?.boundAccountUid,
      sentCount: prev?.sentCount ?? runtime.sentRef,
      nextAt,
      lastTarget: prev?.lastTarget,
      lastLine: prev?.lastLine ?? '',
      note: prev?.note ?? '',
    }))
    runtime.timer = window.setTimeout(() => void fireWheelJob(jobRoomId, runtime), delayMs)
  }

  async function fireWheelJob(jobRoomId: string, runtime: WheelJobRuntime) {
    const { signal } = runtime.controller
    if (signal.aborted || wheelRuntimes.get(jobRoomId) !== runtime) return

    updateWheelJob(jobRoomId, prev => ({
      jobRoomId,
      running: true,
      followFocus: prev?.followFocus ?? false,
      boundAccountUid: prev?.boundAccountUid,
      sentCount: prev?.sentCount ?? runtime.sentRef,
      nextAt: undefined,
      lastLine: prev?.lastLine ?? '',
      note: prev?.note ?? '',
    }))

    const snapshot = untrack(() => {
      const cfg = getWheelConfig(jobRoomId)
      const job = wheelJobs()[jobRoomId]
      return {
        cfg,
        followFocus: job?.followFocus ?? cfg.followFocus,
        boundAccountUid: job?.boundAccountUid,
        focusRoomId: focusId(),
        desktopMode: Boolean(props.desktopMode),
        catalog: catalog(),
        onDanmakuSent: props.onDanmakuSent,
      }
    })

    const lines = parseWheelLines(snapshot.cfg.raw)
    const effectiveId = snapshot.followFocus ? snapshot.focusRoomId : jobRoomId
    if (!effectiveId || !lines.length) {
      stopWheelJob(jobRoomId, '弹幕列表为空或无目标房间，独轮车已停止。')
      return
    }
    if (snapshot.cfg.maxCount > 0 && runtime.sentRef >= snapshot.cfg.maxCount) {
      stopWheelJob(jobRoomId, `已达到上限 ${snapshot.cfg.maxCount} 条，独轮车已完成。`)
      return
    }

    if (snapshot.followFocus) {
      const hasConflict = untrack(() =>
        hasWheelTargetConflict(runningWheelJobs(), jobRoomId, effectiveId, focusId()),
      )
      if (hasConflict) {
        updateWheelJob(jobRoomId, prev => ({
          ...(prev ?? { jobRoomId, running: true, followFocus: true, sentCount: runtime.sentRef, lastLine: '', note: '' }),
          note: '当前焦点房间已有独立独轮车运行，已避让等待。',
        }))
        scheduleWheelTurn(jobRoomId, runtime, computeWheelDelayMs(snapshot.cfg.interval, snapshot.cfg.jitter))
        return
      }
    }

    runtime.picked ??= pickNextWheelLine(lines, snapshot.cfg.mode, runtime.cursor, runtime.lastIndex)
    const picked = runtime.picked
    if (!picked) {
      stopWheelJob(jobRoomId, '弹幕列表为空。')
      return
    }

    const targetCatalog = effectiveId === snapshot.catalog?.roomId
      ? snapshot.catalog
      : await fetchRoomEmotes(effectiveId, signal)
    if (signal.aborted || wheelRuntimes.get(jobRoomId) !== runtime) return

    if (snapshot.followFocus && effectiveId !== untrack(focusId)) {
      scheduleWheelTurn(jobRoomId, runtime, 0)
      return
    }

    const wheelTextLimit = untrack(() => textLimitForRoom(effectiveId)) ?? DANMAKU_TEXT_TRANSPORT_MAX_LENGTH
    const rawLine = applyAntiDuplicate(picked.text, runtime.sentRef, wheelTextLimit, snapshot.cfg.antiDup)
    const resolved = resolveEmoteForRoom({ text: rawLine }, effectiveId, targetCatalog)
    const expectedUid = desktopExpectedAccountUid(snapshot.boundAccountUid)
    const sendPayload = expectedUid ? { ...resolved.payload, accountUid: expectedUid } : resolved.payload

    const destination = untrack(() => props.rooms.find(r => r.biliId === effectiveId)?.name)
    const label = destination ? `${destination} ${effectiveId}` : effectiveId
    let skippedBeforeDispatch: 'retarget' | 'conflict' | 'edited' | undefined
    const result = await props.sendQueue.enqueue<SendDanmakuResult>({
      priority: 'wheel',
      signal,
      beforeDispatch: () => {
        if (signal.aborted || wheelRuntimes.get(jobRoomId) !== runtime) {
          return { ok: false, reason: '发送已取消。' }
        }
        if (runtime.picked !== picked) {
          skippedBeforeDispatch = 'edited'
          return { ok: false, reason: '词库已更新。' }
        }
        if (snapshot.desktopMode && snapshot.boundAccountUid && untrack(activeDesktopAccountUid) !== snapshot.boundAccountUid) {
          return { ok: false, reason: '当前本机 B 站账号已切换，独轮车已自动停止。' }
        }
        if (!untrack(canManualSend)) {
          return { ok: false, reason: untrack(desktopBlockReason) ?? '弹幕发送授权已关闭，独轮车已自动停止。' }
        }
        const liveRoom = untrack(() => props.rooms.find(r => r.biliId === effectiveId))
        if (!liveRoom) {
          return { ok: false, reason: '目标直播间已移除，独轮车已自动停止。' }
        }
        if (liveRoom.live === false) {
          return { ok: false, reason: `「${liveRoom.name}」已下播，独轮车已自动停止。` }
        }
        if (snapshot.followFocus) {
          if (effectiveId !== untrack(focusId)) {
            skippedBeforeDispatch = 'retarget'
            return { ok: false, reason: 'retarget' }
          }
          if (untrack(() => hasWheelTargetConflict(runningWheelJobs(), jobRoomId, effectiveId, focusId()))) {
            skippedBeforeDispatch = 'conflict'
            return { ok: false, reason: 'conflict' }
          }
        }
        return { ok: true }
      },
      // Stopping the timer can cancel a queued turn. A dispatched send retains the
      // shared slot through its receipt so another room cannot race the same account.
      run: () => {
        // The first turn can run before the job view is published. Read the
        // pending state in the setter so a stale countdown cannot replace it.
        if (snapshot.followFocus) {
          setWheelJobs(previous => {
            const job = previous[jobRoomId]
            return job?.running ? { ...previous, [jobRoomId]: { ...job, lastTarget: label } } : previous
          })
        }
        return sendDanmaku(sendPayload)
      },
      onCancelled: reason => ({ ok: false, code: 'unavailable', error: reason }),
    }).catch(() => unknownSendFailure)

    if (composerLifetime.signal.aborted) return
    if (result.ok) {
      snapshot.onDanmakuSent?.({ source: 'wheel', roomId: effectiveId, messageId: result.messageId, text: resolved.payload.text })
    }
    const failure = result.ok ? '' : result.delivery === 'unknown' && !result.error.includes('直播间核对')
      ? `「${label}」发送结果未知，请到直播间核对后再发。原因：${result.error}`
      : `「${label}」${result.error}`
    if (signal.aborted || wheelRuntimes.get(jobRoomId) !== runtime) {
      const stopped = wheelJobs()[jobRoomId]
      if (stopped && !stopped.running) {
        if (result.ok) {
          updateWheelJob(jobRoomId, () => ({
            ...stopped,
            sentCount: stopped.sentCount + 1,
            lastLine: resolved.payload.text,
            note: `${stopped.note} 最后一条「${label}」已收到成功回执。`,
          }))
        } else if (result.delivery === 'unknown') {
          updateWheelJob(jobRoomId, () => ({
            ...stopped,
            note: `已停止。最后一条${failure}`,
            alert: failure,
          }))
        }
      }
      return
    }

    if (skippedBeforeDispatch === 'retarget' || skippedBeforeDispatch === 'edited') {
      scheduleWheelTurn(jobRoomId, runtime, 0)
      return
    }
    if (skippedBeforeDispatch === 'conflict') {
      updateWheelJob(jobRoomId, prev => ({
        ...(prev ?? { jobRoomId, running: true, followFocus: true, sentCount: runtime.sentRef, lastLine: '', note: '' }),
        note: '当前焦点房间已有独立独轮车运行，已避让等待。',
      }))
      scheduleWheelTurn(jobRoomId, runtime, computeWheelDelayMs(snapshot.cfg.interval, snapshot.cfg.jitter))
      return
    }

    if (result.ok) {
      runtime.cursor = picked.nextCursor
      runtime.lastIndex = picked.pickedIndex
      runtime.picked = null
      runtime.failures = 0
      runtime.sentRef += 1
      const latestCfg = untrack(() => getWheelConfig(jobRoomId))
      updateWheelJob(jobRoomId, prev => ({
        jobRoomId,
        running: true,
        followFocus: prev?.followFocus ?? snapshot.followFocus,
        boundAccountUid: prev?.boundAccountUid ?? snapshot.boundAccountUid,
        sentCount: runtime.sentRef,
        nextAt: undefined,
        lastLine: resolved.payload.text,
        lastTarget: label,
        note: `已发往「${label}」：${resolved.payload.text}`,
      }))
      if (latestCfg.maxCount > 0 && runtime.sentRef >= latestCfg.maxCount) {
        stopWheelJob(jobRoomId, `已发送 ${latestCfg.maxCount} 条，独轮车已完成。最后一条发往「${label}」。`)
        return
      }
      const nextDelay = Math.max(result.cooldownMs ?? 0, computeWheelDelayMs(latestCfg.interval, latestCfg.jitter))
      scheduleWheelTurn(jobRoomId, runtime, nextDelay)
    } else {
      if (result.delivery === 'unknown') {
        stopWheelJob(jobRoomId, `已停止。${failure}`, failure)
        return
      }
      runtime.failures += 1
      if (result.code !== 'rate-limited') {
        stopWheelJob(jobRoomId, `已停止：${failure}`, failure)
        return
      }
      if (runtime.failures >= 3) {
        stopWheelJob(jobRoomId, `连续失败 3 次已自动停机：${failure}`, failure)
        return
      }
      const latestCfg = untrack(() => getWheelConfig(jobRoomId))
      updateWheelJob(jobRoomId, prev => ({
        jobRoomId,
        running: true,
        followFocus: prev?.followFocus ?? snapshot.followFocus,
        boundAccountUid: prev?.boundAccountUid ?? snapshot.boundAccountUid,
        sentCount: runtime.sentRef,
        nextAt: undefined,
        lastLine: prev?.lastLine ?? '',
        note: `发送受阻（${runtime.failures}/3），退避重试：${failure}`,
      }))
      const backoff = Math.max(result.retryAfterMs ?? 0, computeWheelDelayMs(latestCfg.interval + 4, latestCfg.jitter))
      scheduleWheelTurn(jobRoomId, runtime, backoff)
    }
  }

  function startWheelForRoom(jobRoomId: string | undefined) {
    if (!jobRoomId) return
    const blockReason = desktopBlockReason()
    if (blockReason) {
      updateWheelJob(jobRoomId, prev => ({
        jobRoomId,
        running: false,
        followFocus: prev?.followFocus ?? false,
        sentCount: prev?.sentCount ?? 0,
        lastLine: prev?.lastLine ?? '',
        note: blockReason,
      }))
      return
    }
    const cfg = getWheelConfig(jobRoomId)
    if (!parseWheelLines(cfg.raw).length) {
      updateWheelJob(jobRoomId, prev => ({
        jobRoomId,
        running: false,
        followFocus: cfg.followFocus,
        sentCount: prev?.sentCount ?? 0,
        lastLine: prev?.lastLine ?? '',
        note: '请先输入至少一条弹幕文案。',
      }))
      return
    }
    if (cfg.followFocus && runningWheelJobs().some(job => job.jobRoomId !== jobRoomId && job.followFocus)) {
      updateWheelJob(jobRoomId, prev => ({
        jobRoomId,
        running: false,
        followFocus: cfg.followFocus,
        sentCount: prev?.sentCount ?? 0,
        lastLine: prev?.lastLine ?? '',
        note: '已有跟随焦点的独轮车正在运行，请先停止后再开启。',
      }))
      return
    }

    stopWheelJob(jobRoomId)
    const runtime: WheelJobRuntime = {
      jobRoomId,
      controller: new AbortController(),
      cursor: 0,
      lastIndex: -1,
      failures: 0,
      sentRef: 0,
      picked: null,
    }
    wheelRuntimes.set(jobRoomId, runtime)
    updateWheelJob(jobRoomId, () => ({
      jobRoomId,
      running: true,
      followFocus: cfg.followFocus,
      boundAccountUid: activeDesktopAccountUid(),
      sentCount: 0,
      nextAt: undefined,
      lastLine: '',
      note: '',
    }))
    void fireWheelJob(jobRoomId, runtime)
  }

  return {
    stopWheelJob, stopAllWheelJobs, startWheelForRoom,
  }
}
