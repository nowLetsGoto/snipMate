import type { CapturePresentedPayload } from '@shared/ipc'

/** 只依赖 rAF 的最小时钟接口，便于对呈现时序做确定性测试。 */
export interface PresentationFrameClock {
  requestAnimationFrame(callback: FrameRequestCallback): number
  cancelAnimationFrame(handle: number): void
}

/**
 * React commit 后跨过两个合成帧再回执主进程。
 *
 * 第一个 rAF 后 Chromium 才有机会把本次 DOM 提交绘制出去；第二个 rAF
 * 证明至少已跨过一次真实的绘制边界。返回的取消函数使 Esc 或新 F1
 * 能作废旧 token，防止旧回执解锁新会话。
 */
export function scheduleCapturePresented(
  payload: CapturePresentedPayload,
  notify: (payload: CapturePresentedPayload) => void,
  clock: PresentationFrameClock = window
): () => void {
  const token = { ...payload }
  let cancelled = false
  let firstFrame: number | null = null
  let secondFrame: number | null = null

  firstFrame = clock.requestAnimationFrame(() => {
    firstFrame = null
    if (cancelled) return
    secondFrame = clock.requestAnimationFrame(() => {
      secondFrame = null
      if (!cancelled) notify(token)
    })
  })

  return () => {
    cancelled = true
    if (firstFrame !== null) clock.cancelAnimationFrame(firstFrame)
    if (secondFrame !== null) clock.cancelAnimationFrame(secondFrame)
  }
}
