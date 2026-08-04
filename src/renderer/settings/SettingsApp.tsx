/**
 * 设置面板：① 快捷键 ② 取色 ③ 常规（开机自启/标注默认样式）④ 关于 + 保存/取消。
 * 480×520 无边框圆角窗，顶栏可拖动。
 */
import React, { useCallback, useEffect, useState } from 'react'
import type { AppSettings, ColorFormat } from '@shared/types'
import { ANNOTATION_COLORS, STROKE_WIDTHS, TOKENS, TRANSLATE_TARGET_LANGS } from '@shared/constants'
import { HotkeyInput } from './HotkeyInput'

function SectionCard({ title, children }: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="rounded-card bg-paper p-4 shadow-soft">
      <h2 className="mb-3 text-sm font-semibold text-ink">{title}</h2>
      {children}
    </section>
  )
}

function FieldRow({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-center justify-between py-1.5">
      <span className="text-xs text-ink-secondary">{label}</span>
      {children}
    </div>
  )
}

/** 开关控件 */
function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={`relative h-5 w-9 rounded-full transition-colors duration-200 ${checked ? 'bg-primary' : 'bg-gray-300'}`}
      onClick={() => onChange(!checked)}
    >
      <span
        className="absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all duration-200"
        style={{ left: checked ? 18 : 2 }}
      />
    </button>
  )
}

export function SettingsApp(): React.JSX.Element {
  const [draft, setDraft] = useState<AppSettings | null>(null)
  const [saved, setSaved] = useState(false)

  const load = useCallback((): void => {
    void window.snip.getSettings().then(setDraft)
  }, [])

  useEffect(() => {
    load()
    // 其他窗口修改设置后同步（渲染层不缓存可写副本）
    return window.snip.onSettingsChanged(setDraft)
  }, [load])

  const patch = useCallback(<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void => {
    setDraft((cur) => (cur ? { ...cur, [key]: value } : cur))
    setSaved(false)
  }, [])

  const handleSave = useCallback(async (): Promise<void> => {
    if (!draft) return
    await window.snip.setSettings({
      hotkeys: draft.hotkeys,
      colorFormat: draft.colorFormat,
      launchAtLogin: draft.launchAtLogin,
      annotation: draft.annotation,
      translation: draft.translation
    })
    setSaved(true)
    window.close()
  }, [draft])

  const handleCancel = useCallback((): void => {
    load()
    window.close()
  }, [load])

  if (!draft) {
    return <div className="h-screen w-screen rounded-card bg-mist" />
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden rounded-card bg-mist shadow-pop">
      {/* 顶栏（可拖动） */}
      <header
        className="flex shrink-0 items-center justify-between px-4 py-3"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <div className="flex items-center gap-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-ctrl bg-primary">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round">
              <rect x="7" y="7" width="10" height="10" rx="2" />
            </svg>
          </span>
          <h1 className="text-base font-semibold text-ink">SnipMate 设置</h1>
        </div>
        <button
          type="button"
          className="flex h-7 w-7 items-center justify-center rounded-ctrl text-ink-secondary transition-colors hover:bg-danger-soft hover:text-danger"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onClick={handleCancel}
          title="关闭"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </header>

      {/* 分区卡片 */}
      <main className="flex-1 space-y-3 overflow-y-auto px-4 pb-3">
        <SectionCard title="快捷键">
          <FieldRow label="截图">
            <HotkeyInput
              value={draft.hotkeys.capture}
              onChange={(v) => patch('hotkeys', { ...draft.hotkeys, capture: v })}
            />
          </FieldRow>
          <FieldRow label="贴图（剪贴板）">
            <HotkeyInput
              value={draft.hotkeys.pin}
              onChange={(v) => patch('hotkeys', { ...draft.hotkeys, pin: v })}
            />
          </FieldRow>
          <FieldRow label="屏幕取色">
            <HotkeyInput
              value={draft.hotkeys.picker}
              onChange={(v) => patch('hotkeys', { ...draft.hotkeys, picker: v })}
            />
          </FieldRow>
          <FieldRow label="关闭贴图">
            <HotkeyInput
              value={draft.hotkeys.closePin}
              onChange={(v) => patch('hotkeys', { ...draft.hotkeys, closePin: v })}
            />
          </FieldRow>
          <FieldRow label="滚动截图">
            <HotkeyInput
              value={draft.hotkeys.scroll}
              onChange={(v) => patch('hotkeys', { ...draft.hotkeys, scroll: v })}
            />
          </FieldRow>
          <p className="mt-1 text-[11px] leading-4 text-ink-disabled">
            若快捷键被其他应用占用会注册失败，届时功能仍可从托盘菜单触发。
          </p>
        </SectionCard>

        <SectionCard title="取色">
          <FieldRow label="默认复制格式">
            <div className="flex gap-1 rounded-ctrl bg-mist p-0.5">
              {(['hex', 'rgb'] as ColorFormat[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`rounded-ctrl px-3 py-1 text-xs font-medium transition-colors duration-150 ${
                    draft.colorFormat === f ? 'bg-paper text-primary shadow-soft' : 'text-ink-secondary'
                  }`}
                  onClick={() => patch('colorFormat', f)}
                >
                  {f.toUpperCase()}
                </button>
              ))}
            </div>
          </FieldRow>
          {draft.colorHistory.length > 0 && (
            <FieldRow label="最近取色">
              <div className="flex gap-1.5">
                {draft.colorHistory.slice(0, 8).map((c) => (
                  <span
                    key={`${c.hex}-${c.pickedAt}`}
                    title={c.hex}
                    className="h-4 w-4 rounded-full border border-gray-200"
                    style={{ background: c.hex }}
                  />
                ))}
              </div>
            </FieldRow>
          )}
        </SectionCard>

        <SectionCard title="常规">
          <FieldRow label="开机自启动">
            <Toggle checked={draft.launchAtLogin} onChange={(v) => patch('launchAtLogin', v)} />
          </FieldRow>
          <FieldRow label="标注默认颜色">
            <div className="flex gap-1.5">
              {ANNOTATION_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  title={color}
                  className="h-5 w-5 rounded-full border transition-transform duration-150 hover:scale-110"
                  style={{
                    background: color,
                    borderColor: color === '#FFFFFF' ? '#E2E8F0' : color,
                    boxShadow: draft.annotation.color === color ? `0 0 0 2px ${TOKENS.accent}` : 'none'
                  }}
                  onClick={() => patch('annotation', { ...draft.annotation, color })}
                />
              ))}
            </div>
          </FieldRow>
          <FieldRow label="标注默认粗细">
            <div className="flex gap-1">
              {STROKE_WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`flex h-7 w-7 items-center justify-center rounded-ctrl transition-colors duration-150 ${
                    draft.annotation.strokeWidth === w ? 'bg-accent-soft' : 'hover:bg-mist'
                  }`}
                  onClick={() => patch('annotation', { ...draft.annotation, strokeWidth: w })}
                >
                  <span
                    className="rounded-full"
                    style={{
                      width: w + 2,
                      height: w + 2,
                      background: draft.annotation.strokeWidth === w ? TOKENS.accent : TOKENS.inkSecondary
                    }}
                  />
                </button>
              ))}
            </div>
          </FieldRow>
        </SectionCard>

        <SectionCard title="翻译">
          <p className="-mt-1 mb-1 text-[11px] leading-4 text-ink-disabled">
            贴图右键「翻译」会先本地 OCR 识别图中文字，再调用翻译后端。OCR 完全离线免费。
          </p>
          <FieldRow label="服务商">
            <span className="text-xs text-ink-secondary">百度翻译（免费额度）</span>
          </FieldRow>
          <FieldRow label="AppID">
            <input
              type="text"
              value={draft.translation.baidu.appId}
              placeholder="百度翻译 AppID"
              onChange={(e) =>
                patch('translation', {
                  ...draft.translation,
                  baidu: { ...draft.translation.baidu, appId: e.target.value.trim() }
                })
              }
              className="w-44 rounded-ctrl border border-gray-200 px-2 py-1 text-xs text-ink outline-none focus:border-primary"
            />
          </FieldRow>
          <FieldRow label="密钥">
            <input
              type="password"
              value={draft.translation.baidu.appKey}
              placeholder="百度翻译密钥"
              onChange={(e) =>
                patch('translation', {
                  ...draft.translation,
                  baidu: { ...draft.translation.baidu, appKey: e.target.value.trim() }
                })
              }
              className="w-44 rounded-ctrl border border-gray-200 px-2 py-1 text-xs text-ink outline-none focus:border-primary"
            />
          </FieldRow>
          <FieldRow label="目标语言">
            <select
              value={draft.translation.targetLang}
              onChange={(e) =>
                patch('translation', {
                  ...draft.translation,
                  targetLang: e.target.value as typeof draft.translation.targetLang
                })
              }
              className="rounded-ctrl border border-gray-200 bg-paper px-2 py-1 text-xs text-ink outline-none focus:border-primary"
            >
              {TRANSLATE_TARGET_LANGS.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </FieldRow>
        </SectionCard>

        <SectionCard title="关于">
          <p className="text-xs leading-5 text-ink-secondary">
            SnipMate v1.0.0 · 类 Snipaste 的截图贴图小工具
            <br />
            F1 截图 · F5 滚动截图 · F3 贴图 · F4 关贴图
            <br />
            macOS 首次使用需授予「屏幕录制」权限
          </p>
        </SectionCard>
      </main>

      {/* 底部按钮 */}
      <footer className="flex shrink-0 items-center justify-end gap-2 px-4 py-3">
        {saved && <span className="mr-auto text-xs text-primary">已保存</span>}
        <button type="button" className="btn-secondary" onClick={handleCancel}>
          取消
        </button>
        <button type="button" className="btn-primary" onClick={() => void handleSave()}>
          保存
        </button>
      </footer>
    </div>
  )
}
