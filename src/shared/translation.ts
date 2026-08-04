/**
 * 翻译相关纯函数（无 electron / 渲染依赖，便于单元测试与复用）。
 */
import { createHash } from 'node:crypto'
import type { TranslationSettings, TranslateTargetLang } from './types'

/**
 * 百度翻译 API 支持的语言代码（与本项目的 UI code 不同，需映射）。
 * 参考 https://fanyi-api.baidu.com/product/11
 *   zh=中文(含auto) en=英语 jp=日语 kor=韩语 fra=法语 de=德语 ru=俄语 spa=西班牙语
 */
const BAIDU_LANG_MAP: Record<TranslateTargetLang, string> = {
  zh: 'zh',
  en: 'en',
  ja: 'jp',
  ko: 'kor',
  fr: 'fra',
  de: 'de',
  ru: 'ru',
  es: 'spa'
}

/** 将 UI 目标语言 code 映射为百度 API 语言 code */
export function toBaiduLang(code: TranslateTargetLang): string {
  // 旧版本设置可能没有 targetLang；空值回退中文，避免请求发送 to=undefined。
  if (!code) return BAIDU_LANG_MAP.zh
  return BAIDU_LANG_MAP[code] ?? code
}

/** 百度翻译签名：md5(appid + q + salt + key) */
export function baiduSign(q: string, appId: string, appKey: string, salt: string): string {
  return createHash('md5').update(appId + q + salt + appKey).digest('hex')
}

/**
 * 构造百度翻译查询参数（纯函数）。
 * 注意 salt 随机，但签名可由 baiduSign 复算校验；to 已映射为百度语言 code。
 */
export function buildBaiduQuery(text: string, settings: TranslationSettings): URLSearchParams {
  const salt = String(Math.floor(Math.random() * 1_000_000_000))
  const sign = baiduSign(text, settings.baidu.appId, settings.baidu.appKey, salt)
  const to = toBaiduLang(settings.targetLang)
  return new URLSearchParams({
    q: text,
    appid: settings.baidu.appId,
    salt,
    sign,
    from: 'auto',
    to
  })
}
