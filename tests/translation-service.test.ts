import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_SETTINGS } from '../src/shared/constants'
import type { AppSettings } from '../src/shared/types'

const mockState = vi.hoisted(() => {
  const root = `/tmp/snipmate-translation-test-${process.pid}`
  return {
    root,
    appPath: `${root}/app`,
    userDataPath: `${root}/user-data`,
    recognize: vi.fn(),
    reinitialize: vi.fn(),
    setParameters: vi.fn(),
    recognizeMacText: vi.fn(),
    terminate: vi.fn(),
    createWorker: vi.fn()
  }
})

vi.mock('electron', () => ({
  app: {
    getAppPath: (): string => mockState.appPath,
    getPath: (): string => mockState.userDataPath
  }
}))

vi.mock('tesseract.js', () => ({
  createWorker: mockState.createWorker
}))

vi.mock('../src/main/native-helper', () => ({
  recognizeMacText: mockState.recognizeMacText
}))

import {
  languageForTarget,
  normalizeOcrText,
  pageSegmentationMode,
  TranslationService
} from '../src/main/translation'

const worker = {
  recognize: mockState.recognize,
  reinitialize: mockState.reinitialize,
  setParameters: mockState.setParameters,
  terminate: mockState.terminate
}

function settings(
  appId = 'test-app-id',
  appKey = 'test-app-key',
  targetLang: AppSettings['translation']['targetLang'] = 'zh'
): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    translation: {
      provider: 'baidu',
      baidu: { appId, appKey },
      targetLang
    }
  }
}

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body
  } as Response
}

beforeAll(async () => {
  const tessdata = join(mockState.appPath, 'resources', 'tessdata')
  await mkdir(tessdata, { recursive: true })
  // 内容仅用于验证复制契约；Tesseract worker 在本测试中已替换。
  await writeFile(join(tessdata, 'chi_sim.traineddata.gz'), Buffer.from([0x1f, 0x8b, 1]))
  await writeFile(join(tessdata, 'eng.traineddata.gz'), Buffer.from([0x1f, 0x8b, 2]))
})

beforeEach(async () => {
  await rm(mockState.userDataPath, { recursive: true, force: true })
  mockState.recognize.mockReset().mockResolvedValue({ data: { text: '  hello world  ' } })
  mockState.reinitialize.mockReset().mockResolvedValue(undefined)
  mockState.setParameters.mockReset().mockResolvedValue(undefined)
  mockState.recognizeMacText.mockReset().mockResolvedValue(null)
  mockState.terminate.mockReset().mockResolvedValue(undefined)
  mockState.createWorker.mockReset().mockResolvedValue(worker)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(async () => {
  await rm(mockState.root, { recursive: true, force: true })
})

describe('OCR 语言与文本归一化', () => {
  it('按目标语言选择单语 Vision/Tesseract 源语言', () => {
    expect(languageForTarget('en')).toBe('zh-Hans')
    expect(languageForTarget('zh')).toBe('en-US')
    expect(languageForTarget('ja')).toBe('auto')
  })

  it('横向短选区使用单行分割，其他图片保留通用模式', () => {
    const png = Buffer.alloc(24)
    png.writeUInt32BE(0x89504e47, 0)
    png.writeUInt32BE(0x0d0a1a0a, 4)
    png.writeUInt32BE(138, 16)
    png.writeUInt32BE(30, 20)
    expect(pageSegmentationMode(png)).toBe('7')
    expect(pageSegmentationMode(null)).toBe('3')
  })

  it('移除中文字符之间的 OCR 伪空格，同时保留英文单词间空格', () => {
    expect(normalizeOcrText('已 完 成 翻 译 方 向 功 能\r\nhello  world')).toBe(
      '已完成翻译方向功能\nhello world'
    )
  })
})

describe('TranslationService OCR 初始化', () => {
  it('把 gzip 内容复制为 .traineddata，并通过只读 cachePath 创建 worker', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ from: 'en', trans_result: [{ src: 'hello world', dst: '你好，世界' }] })
    )
    vi.stubGlobal('fetch', fetchMock)

    const service = new TranslationService(() => settings())
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result).toEqual({
      source: 'hello world',
      target: '你好，世界',
      from: 'en',
      to: 'zh',
      error: ''
    })
    expect(mockState.createWorker).toHaveBeenCalledTimes(1)
    const [langs, oem, options] = mockState.createWorker.mock.calls[0]
    expect(langs).toBe('chi_sim+eng')
    expect(oem).toBe(1)
    expect(options).toMatchObject({
      cachePath: join(mockState.userDataPath, 'tessdata'),
      cacheMethod: 'readOnly',
      errorHandler: expect.any(Function)
    })
    expect(options).not.toHaveProperty('langPath')
    expect(options.workerPath).toMatch(/tesseract\.js.+worker-script.+node.+index\.js$/)
    expect(mockState.reinitialize).toHaveBeenCalledWith('eng', 1)
    expect(mockState.setParameters).toHaveBeenCalledWith({
      tessedit_pageseg_mode: '3',
      preserve_interword_spaces: '0',
      user_defined_dpi: '300'
    })
    expect(
      await readFile(join(mockState.userDataPath, 'tessdata', 'eng.traineddata'))
    ).toEqual(Buffer.from([0x1f, 0x8b, 2]))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, request] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://fanyi-api.baidu.com/api/trans/vip/translate')
    expect(request.method).toBe('POST')
    expect(request.headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
    })
    expect(request.signal).toBeInstanceOf(AbortSignal)
    const body = request.body as URLSearchParams
    expect(body.get('q')).toBe('hello world')
    expect(body.get('appid')).toBe('test-app-id')
    expect(body.get('to')).toBe('zh')
  })

  it('macOS Vision 有结果时优先使用原文，不再经过 Tesseract 二次误识别', async () => {
    mockState.recognizeMacText.mockResolvedValue('已完成翻译方向功能')
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ from: 'zh', trans_result: [{ src: '已完成翻译方向功能', dst: 'Translation direction complete' }] })
    )
    vi.stubGlobal('fetch', fetchMock)

    const service = new TranslationService(() => settings('test-app-id', 'test-app-key', 'en'))
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result.source).toBe('已完成翻译方向功能')
    expect(result.target).toBe('Translation direction complete')
    expect(mockState.recognizeMacText).toHaveBeenCalledWith(expect.any(Buffer), 'zh-Hans')
    expect(mockState.createWorker).not.toHaveBeenCalled()
  })

  it('Vision 冷启动返回空结果时回退到 Tesseract，而不是返回空原文', async () => {
    mockState.recognizeMacText.mockResolvedValue('')
    mockState.recognize.mockResolvedValue({ data: { text: '已 完 成 翻 译 方 向 功 能' } })
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ from: 'zh', trans_result: [{ src: '已完成翻译方向功能', dst: 'Translation direction complete' }] })
    )
    vi.stubGlobal('fetch', fetchMock)

    const service = new TranslationService(() => settings('test-app-id', 'test-app-key', 'en'))
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result.source).toBe('已完成翻译方向功能')
    expect(mockState.createWorker).toHaveBeenCalledTimes(1)
    expect(mockState.reinitialize).toHaveBeenCalledWith('chi_sim', 1)
  })

  it('发现残缺缓存时重新复制完整语言包，而不是永久复用坏文件', async () => {
    const cacheDir = join(mockState.userDataPath, 'tessdata')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(join(cacheDir, 'eng.traineddata'), Buffer.from([0]))

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({ from: 'en', trans_result: [{ src: 'hello world', dst: '你好，世界' }] })
      )
    )

    const service = new TranslationService(() => settings())
    await service.translateImage('data:image/png;base64,AA==')

    expect(await readFile(join(cacheDir, 'eng.traineddata'))).toEqual(Buffer.from([0x1f, 0x8b, 2]))
  })

  it('worker 初始化错误通过结果返回，不抛到主进程', async () => {
    mockState.createWorker.mockImplementation(
      (_langs: string, _oem: number, options: { errorHandler: (e: unknown) => void }) => {
        queueMicrotask(() => options.errorHandler('TypeError: worker failed'))
        return new Promise(() => undefined)
      }
    )

    const service = new TranslationService(() => settings())
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result.error).toBe('OCR 失败：TypeError: worker failed')
  })
})

describe('TranslationService 百度翻译', () => {
  it('缺少密钥时保留 OCR 原文并且不请求网络', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const service = new TranslationService(() => settings('', ''))
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result.source).toBe('hello world')
    expect(result.error).toBe('NO_BAIDU_KEY')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('按设置的目标语言翻译，并将 UI 语言码映射为百度语言码', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ from: 'en', trans_result: [{ src: 'hello world', dst: '你好，世界' }] })
    )
    vi.stubGlobal('fetch', fetchMock)

    const service = new TranslationService(() => settings('test-app-id', 'test-app-key', 'ja'))
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result.to).toBe('ja')
    expect(result.target).toBe('你好，世界')
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect((request.body as URLSearchParams).get('to')).toBe('jp')
  })

  it('HTTP 非成功状态转换为可展示错误', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({}, 503, 'Service Unavailable')))

    const service = new TranslationService(() => settings())
    const result = await service.translateImage('data:image/png;base64,AA==')

    expect(result.source).toBe('hello world')
    expect(result.error).toBe('翻译请求失败：HTTP 503 Service Unavailable')
  })

  it('百度业务错误和空译文不会被当作成功', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error_code: '52003', error_msg: 'UNAUTHORIZED USER' }))
      .mockResolvedValueOnce(jsonResponse({ from: 'en', trans_result: [] }))
    vi.stubGlobal('fetch', fetchMock)

    const service = new TranslationService(() => settings())
    const first = await service.translateImage('data:image/png;base64,AA==')
    const second = await service.translateImage('data:image/png;base64,AA==')

    expect(first.error).toBe('百度翻译错误 52003：UNAUTHORIZED USER')
    expect(second.error).toBe('百度翻译未返回译文')
    expect(mockState.createWorker).toHaveBeenCalledTimes(1)
  })
})
