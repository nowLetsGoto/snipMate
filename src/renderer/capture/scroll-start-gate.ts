import type { Rect } from '@shared/types'

/**
 * 滚动截图首帧门闩：占位帧期间只缓存选区，真实冻结帧到达后仅放行一次。
 */
export class ScrollStartGate {
  private pendingRegion: Rect | null = null

  request(region: Rect, frameDataURL: string): Rect | null {
    if (!frameDataURL) {
      this.pendingRegion = region
      return null
    }
    this.pendingRegion = null
    return region
  }

  take(frameDataURL: string): Rect | null {
    if (!frameDataURL || !this.pendingRegion) return null
    const region = this.pendingRegion
    this.pendingRegion = null
    return region
  }

  clear(): void {
    this.pendingRegion = null
  }
}
