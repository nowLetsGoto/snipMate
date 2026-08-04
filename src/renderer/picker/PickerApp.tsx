/**
 * 屏幕取色器：帧 → 离屏 canvas 取像素 + 8× 放大镜 + HEX/RGB 面板 + 历史色板。
 * 点击复制并自动关闭；Esc / 右键取消。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppSettings, CaptureInitData, ColorFormat, ColorSample } from '@shared/types'
import { Magnifier, MAGNIFIER_SIZE } from './Magnifier'
import type { RGB } from './color-utils'
import { toHex, toRgbString } from './color-utils'

/** 面板尺寸（定位翻转用） */
const PANEL_W = MAGNIFIER_SIZE + 24
const PANEL_H = MAGNIFIER_SIZE + 150
const CURSOR_GAP = 24

export function PickerApp(): React.JSX.Element {
  const ctx = useMemo(() => window.snip.getWindowContext(), [])
  const [init, setInit] = useState<CaptureInitData | null>(null)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const [rgb, setRgb] = useState<RGB | null>(null)
  const sourceRef = useRef<HTMLCanvasElement | null>(null)

  const scaleFactor = init?.frame.display.scaleFactor ?? ctx.scaleFactor

  // ---------- 初始化 ----------

  useEffect(() => {
    const off = window.snip.onCaptureInit((d) => setInit(d))
    void window.snip.getSettings().then(setSettings)
    return off
  }, [])

  useEffect(() => {
    if (!init) return
    const img = new Image()
    img.onload = (): void => {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      canvas.getContext('2d')?.drawImage(img, 0, 0)
      sourceRef.current = canvas
    }
    img.src = init.frame.dataURL
  }, [init])

  // ---------- 取样 ----------

  /** 光标 DIP → 物理像素坐标 */
  const physical = useMemo((): { x: number; y: number } | null => {
    if (!pos || !sourceRef.current) return null
    const canvas = sourceRef.current
    return {
      x: Math.min(canvas.width - 1, Math.max(0, Math.round(pos.x * scaleFactor))),
      y: Math.min(canvas.height - 1, Math.max(0, Math.round(pos.y * scaleFactor)))
    }
  }, [pos, scaleFactor])

  const handleMouseMove = useCallback(
    (e: React.MouseEvent): void => {
      setPos({ x: e.clientX, y: e.clientY })
      const canvas = sourceRef.current
      if (!canvas) return
      const px = Math.min(canvas.width - 1, Math.max(0, Math.round(e.clientX * scaleFactor)))
      const py = Math.min(canvas.height - 1, Math.max(0, Math.round(e.clientY * scaleFactor)))
      const data = canvas.getContext('2d')?.getImageData(px, py, 1, 1).data
      if (data) {
        setRgb({ r: data[0], g: data[1], b: data[2] })
      }
    },
    [scaleFactor]
  )

  const submit = useCallback(
    (format?: ColorFormat): void => {
      if (!rgb) return
      const sample: ColorSample = {
        hex: toHex(rgb),
        rgb: toRgbString(rgb),
        format: format ?? settings?.colorFormat ?? 'hex',
        pickedAt: Date.now()
      }
      void window.snip.submitColor(sample)
    },
    [rgb, settings]
  )

  // Esc 取消
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        window.snip.cancelPicker()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // ---------- 面板定位（靠近屏幕边缘翻转） ----------

  const panelStyle = useMemo((): React.CSSProperties => {
    if (!pos) return { display: 'none' }
    const sw = window.innerWidth
    const sh = window.innerHeight
    const left = pos.x + CURSOR_GAP + PANEL_W > sw ? pos.x - CURSOR_GAP - PANEL_W : pos.x + CURSOR_GAP
    const top = pos.y + CURSOR_GAP + PANEL_H > sh ? Math.max(8, pos.y - CURSOR_GAP - PANEL_H) : pos.y + CURSOR_GAP
    return { position: 'absolute', left, top, width: PANEL_W }
  }, [pos])

  const hex = rgb ? toHex(rgb) : '—'
  const rgbStr = rgb ? toRgbString(rgb) : '—'
  const history = settings?.colorHistory.slice(0, 6) ?? []

  return (
    <div
      className="relative h-screen w-screen"
      style={{ cursor: 'none' }}
      onMouseMove={handleMouseMove}
      onClick={() => submit()}
      onContextMenu={(e) => {
        e.preventDefault()
        window.snip.cancelPicker()
      }}
    >
      {/* 冻结帧底图 */}
      {init && (
        <img
          src={init.frame.dataURL}
          alt=""
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full"
        />
      )}

      {/* 放大镜 + 色值面板 */}
      {pos && physical && (
        <div className="pointer-events-none select-none rounded-card bg-paper p-3 shadow-pop" style={panelStyle}>
          <Magnifier source={sourceRef.current} px={physical.x} py={physical.y} />

          <div className="mt-2 flex items-center gap-2">
            <span
              className="h-6 w-6 shrink-0 rounded-ctrl border border-mist"
              style={{ background: rgb ? toRgbString(rgb) : 'transparent' }}
            />
            <div className="flex flex-col text-xs leading-5">
              <span className={settings?.colorFormat === 'hex' ? 'font-semibold text-ink' : 'text-ink-secondary'}>
                {hex}
              </span>
              <span className={settings?.colorFormat === 'rgb' ? 'font-semibold text-ink' : 'text-ink-secondary'}>
                {rgbStr}
              </span>
            </div>
          </div>

          {history.length > 0 && (
            <div className="mt-2 flex items-center gap-1.5 border-t border-mist pt-2">
              {history.map((c) => (
                <span
                  key={`${c.hex}-${c.pickedAt}`}
                  title={c.hex}
                  className="h-4 w-4 rounded-full border border-mist"
                  style={{ background: c.hex }}
                />
              ))}
            </div>
          )}

          <div className="mt-2 text-center text-[11px] text-ink-disabled">
            点击复制 {settings?.colorFormat === 'rgb' ? 'RGB' : 'HEX'} · Esc 取消
          </div>
        </div>
      )}
    </div>
  )
}
