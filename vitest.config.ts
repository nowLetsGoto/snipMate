import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * 单元测试配置：只跑 tests/ 下的纯逻辑测试（不启动 electron）。
 * electron / electron-store 通过别名指向 tests/stubs 下的轻量替身，
 * 使 main 层的纯逻辑（设置深合并等）可脱离 electron 运行时被验证。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@renderer': resolve(__dirname, 'src/renderer'),
      electron: resolve(__dirname, 'tests/stubs/electron.ts'),
      'electron-store': resolve(__dirname, 'tests/stubs/electron-store.ts')
    }
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globals: false,
    reporters: ['default']
  }
})
