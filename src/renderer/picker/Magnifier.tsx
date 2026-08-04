/**
 * 8× 放大镜 + 十字准星：从物理像素源 canvas 取局部区域放大渲染。
 */
import React, { useEffect, useRef } from 'react'
import { TOKENS } from '@shared/constants'

/** 采样区域边长（物理像素，奇数保证有中心像素） */
const SAMPLE_SIZE = 15
/** 放大倍率 */
const ZOOM = 8
/** 放大镜渲染尺寸 */
export const MAGNIFIER_SIZE = SAMPLE_SIZE * ZOOM

export interface MagnifierProps {
  /** 全屏帧源（物理像素） */
  source: HTMLCanvasElement | null
  /** 光标物理像素坐标 */
  px: number
  py: number
}

export function Magnifier({ source, px, py }: MagnifierProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !source) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.clearRect(0, 0, MAGNIFIER_SIZE, MAGNIFIER_SIZE)
    ctx.imageSmoothingEnabled = false
    const half = Math.floor(SAMPLE_SIZE / 2)
    ctx.drawImage(
      source,
      px - half,
      py - half,
      SAMPLE_SIZE,
      SAMPLE_SIZE,
      0,
      0,
      MAGNIFIER_SIZE,
      MAGNIFIER_SIZE
    )

    // 像素网格（细线）
    ctx.strokeStyle = 'rgba(255,255,255,0.12)'
    ctx.lineWidth = 1
    for (let i = 1; i < SAMPLE_SIZE; i++) {
      ctx.beginPath()
      ctx.moveTo(i * ZOOM + 0.5, 0)
      ctx.lineTo(i * ZOOM + 0.5, MAGNIFIER_SIZE)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(0, i * ZOOM + 0.5)
      ctx.lineTo(MAGNIFIER_SIZE, i * ZOOM + 0.5)
      ctx.stroke()
    }

    // 中心像素十字准星（accent 描边）
    const c = Math.floor(SAMPLE_SIZE / 2) * ZOOM
    ctx.strokeStyle = TOKENS.accent
    ctx.lineWidth = 2
    ctx.strokeRect(c - 1, c - 1, ZOOM + 2, ZOOM + 2)
  }, [source, px, py])

  return (
    <canvas
      ref={canvasRef}
      width={MAGNIFIER_SIZE}
      height={MAGNIFIER_SIZE}
      className="block rounded-card"
    />
  )
}
