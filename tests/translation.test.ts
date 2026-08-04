/**
 * 翻译纯函数单测：百度签名 / 语言码映射 / 查询参数构造。
 * 不依赖 electron，直接跑 node 环境。
 */
import { describe, expect, it } from 'vitest'
import {
  baiduSign,
  buildBaiduQuery,
  toBaiduLang
} from '../src/shared/translation'
import type { TranslationSettings } from '../src/shared/types'

/** 百度官方签名示例：md5(appid + q + salt + key) */
const OFFICIAL_APPID = '2015063000000001'
const OFFICIAL_Q = 'apple'
const OFFICIAL_SALT = '1435660288'
const OFFICIAL_KEY = '12345678'
const OFFICIAL_SIGN = 'f89f9594663708c1605f3d736d01d2d4'

function makeSettings(over: Partial<TranslationSettings> = {}): TranslationSettings {
  return {
    provider: 'baidu',
    baidu: { appId: OFFICIAL_APPID, appKey: OFFICIAL_KEY },
    targetLang: 'zh',
    ...over
  }
}

describe('baiduSign', () => {
  it('复算百度官方示例签名', () => {
    expect(baiduSign(OFFICIAL_Q, OFFICIAL_APPID, OFFICIAL_KEY, OFFICIAL_SALT)).toBe(
      OFFICIAL_SIGN
    )
  })

  it('相同输入稳定输出（可复算校验）', () => {
    const a = baiduSign('hello', 'id', 'key', '1')
    const b = baiduSign('hello', 'id', 'key', '1')
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{32}$/)
  })

  it('不同输入产生不同签名', () => {
    const s1 = baiduSign('a', 'id', 'key', '1')
    const s2 = baiduSign('b', 'id', 'key', '1')
    expect(s1).not.toBe(s2)
  })
})

describe('toBaiduLang（UI code → 百度 API code）', () => {
  it('映射正确：ja→jp, ko→kor, fr→fra, es→spa，其余不变', () => {
    expect(toBaiduLang('zh')).toBe('zh')
    expect(toBaiduLang('en')).toBe('en')
    expect(toBaiduLang('ja')).toBe('jp')
    expect(toBaiduLang('ko')).toBe('kor')
    expect(toBaiduLang('fr')).toBe('fra')
    expect(toBaiduLang('de')).toBe('de')
    expect(toBaiduLang('ru')).toBe('ru')
    expect(toBaiduLang('es')).toBe('spa')
  })

  it('未知 code 透传（容错）', () => {
    // 类型上只能是已知枚举，但运行期透传避免误伤
    expect(toBaiduLang('xx' as never)).toBe('xx')
  })

  it('旧设置缺少目标语言时回退中文', () => {
    expect(toBaiduLang(undefined as never)).toBe('zh')
  })
})

describe('buildBaiduQuery', () => {
  it('包含 q / appid / from=auto，且 from 固定 auto', () => {
    const p = buildBaiduQuery('hello world', makeSettings())
    expect(p.get('q')).toBe('hello world')
    expect(p.get('appid')).toBe(OFFICIAL_APPID)
    expect(p.get('from')).toBe('auto')
  })

  it('目标语言已映射为百度 code（ja → jp）', () => {
    const p = buildBaiduQuery('こんにちは', makeSettings({ targetLang: 'ja' }))
    expect(p.get('to')).toBe('jp')
  })

  it('目标语言 en 保持 en', () => {
    const p = buildBaiduQuery('hi', makeSettings({ targetLang: 'en' }))
    expect(p.get('to')).toBe('en')
  })

  it('签名可由 baiduSign 用返回参数复算校验', () => {
    const settings = makeSettings({ targetLang: 'fr' })
    const p = buildBaiduQuery('bonjour', settings)
    const q = p.get('q')!
    const salt = p.get('salt')!
    const sign = p.get('sign')!
    expect(salt).toMatch(/^\d+$/)
    expect(sign).toBe(baiduSign(q, settings.baidu.appId, settings.baidu.appKey, salt))
  })

  it('缺少 AppID/密钥时仍按约定构造（主进程再据此返回 NO_BAIDU_KEY）', () => {
    const p = buildBaiduQuery('x', makeSettings({ baidu: { appId: '', appKey: '' } }))
    expect(p.get('appid')).toBe('')
    expect(p.get('sign')).toBe(baiduSign('x', '', '', p.get('salt')!))
  })
})
