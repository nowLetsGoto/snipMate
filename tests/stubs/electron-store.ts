/**
 * electron-store 的内存替身：保留 `store` getter/setter 与 `set(key, value)` 语义，
 * 不落盘。用于验证 SettingsStore 的深合并 / 去重 / 截断逻辑。
 */
export default class Store<T extends Record<string, unknown>> {
  private data: T

  constructor(options: { name?: string; defaults: T }) {
    // electron-store 的真实行为：初次读取时以 defaults 填充
    this.data = { ...options.defaults }
  }

  get store(): T {
    return this.data
  }

  set store(value: T) {
    this.data = { ...value }
  }

  get<K extends keyof T>(key: K): T[K] {
    return this.data[key]
  }

  set<K extends keyof T>(key: K, value: T[K]): void {
    this.data = { ...this.data, [key]: value }
  }
}
