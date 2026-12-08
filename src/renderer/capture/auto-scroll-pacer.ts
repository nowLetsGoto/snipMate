/**
 * 自动滚动的闭环节拍：每发一次系统滚轮都必须等待下一帧验证，
 * 只有确认长图向下增长才允许发下一次。无位移则小幅重试，连续重试失败
 * 判定到达底部；帧间断层或反向滚动立即停止，绝不继续把不可信帧硬拼进长图。
 */
import type { AppendFrameResult } from './stitch'

export type AutoScrollAction = 'advance' | 'retry' | 'pause' | 'complete'

/** IPC 错误会带 Electron 的 invoke 前缀；权限错误要转成用户能执行的提示。 */
export function formatAutoScrollError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  if (/辅助功能|Accessibility|accessibility/i.test(raw)) {
    return '辅助功能授权记录与当前签名/版本不匹配：请在系统设置 → 隐私与安全性 → 辅助功能中删除旧的 SnipMate 条目，重新添加 /Applications/SnipMate.app，然后重启应用再试'
  }
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
}

export interface AutoScrollSnapshot {
  outputHeight: number
  frameCount: number
}

export interface AutoScrollObservation {
  result: AppendFrameResult | 'error' | null
  before: AutoScrollSnapshot
  after: AutoScrollSnapshot
  direction: 'forward' | 'reverse' | null
  /** 本次自动采集的方向：forward=向下、reverse=向上；反向滚动即暂停。 */
  mode?: 'forward' | 'reverse'
}

export interface AutoScrollDecision {
  action: AutoScrollAction
  reason: string
  /** 下一步滚轮倍率；静止时稍加大步长，超过边界前由调用方收敛。 */
  stepScale: number
}

export class AutoScrollPacer {
  private stalled = 0

  constructor(
    private readonly stallLimit = 4,
    private readonly maxStepScale = 2
  ) {}

  reset(): void {
    this.stalled = 0
  }

  observe(observation: AutoScrollObservation): AutoScrollDecision {
    const { result, before, after, direction, mode = 'forward' } = observation
    if (result === 'error' || result === null) {
      this.stalled = 0
      return { action: 'pause', reason: '抓帧失败或截图会话已结束', stepScale: 1 }
    }
    if (result === 'no-overlap') {
      this.stalled = 0
      return { action: 'pause', reason: '相邻帧没有可信重叠，自动滚动已停止', stepScale: 1 }
    }
    if (result === 'reverse' || (direction !== null && direction !== mode)) {
      this.stalled = 0
      return {
        action: 'pause',
        reason:
          mode === 'forward'
            ? '检测到向上滚动，自动滚动已停止'
            : '检测到向下滚动，自动滚动已停止',
        stepScale: 1
      }
    }

    const progressed =
      after.outputHeight > before.outputHeight || after.frameCount > before.frameCount
    if (!progressed) {
      this.stalled += 1
      if (this.stalled >= this.stallLimit) {
        this.stalled = 0
        return {
          action: 'complete',
          reason:
            mode === 'forward'
              ? '连续多帧无新增内容，已到页面底部'
              : '连续多帧无新增内容，已到页面顶部',
          stepScale: 1
        }
      }
      return {
        action: 'retry',
        reason: '滚轮尚未产生可见位移，稍后重试',
        stepScale: Math.min(this.maxStepScale, 1 + this.stalled * 0.25)
      }
    }

    this.stalled = 0
    return { action: 'advance', reason: '已确认新增内容', stepScale: 1 }
  }
}
