import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

/**
 * electron-vite 三端构建配置：
 * - main:    src/main/index.ts        → out/main
 * - preload: src/preload/index.ts     → out/preload
 * - renderer: 4 个 HTML 入口（capture / pin / picker / settings）→ out/renderer
 */
export default defineConfig({
  main: {
    // nanoid v5 为 ESM-only，主进程产物是 CJS，需要打包进产物而非 externalize
    plugins: [externalizeDepsPlugin({ exclude: ['nanoid'] })],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@renderer': resolve(__dirname, 'src/renderer')
      }
    },
    build: {
      rollupOptions: {
        input: {
          capture: resolve(__dirname, 'src/renderer/capture/index.html'),
          pin: resolve(__dirname, 'src/renderer/pin/index.html'),
          picker: resolve(__dirname, 'src/renderer/picker/index.html'),
          settings: resolve(__dirname, 'src/renderer/settings/index.html')
        }
      }
    }
  }
})
