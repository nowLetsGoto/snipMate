// electron.vite.config.ts
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
var __electron_vite_injected_dirname = "/Users/linanan/Desktop/\u622A\u56FE\u63D2\u4EF6";
var electron_vite_config_default = defineConfig({
  main: {
    // nanoid v5 为 ESM-only，主进程产物是 CJS，需要打包进产物而非 externalize
    plugins: [externalizeDepsPlugin({ exclude: ["nanoid"] })],
    resolve: {
      alias: {
        "@shared": resolve(__electron_vite_injected_dirname, "src/shared")
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__electron_vite_injected_dirname, "src/main/index.ts") }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        "@shared": resolve(__electron_vite_injected_dirname, "src/shared")
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__electron_vite_injected_dirname, "src/preload/index.ts") }
      }
    }
  },
  renderer: {
    root: resolve(__electron_vite_injected_dirname, "src/renderer"),
    plugins: [react()],
    resolve: {
      alias: {
        "@shared": resolve(__electron_vite_injected_dirname, "src/shared"),
        "@renderer": resolve(__electron_vite_injected_dirname, "src/renderer")
      }
    },
    build: {
      rollupOptions: {
        input: {
          capture: resolve(__electron_vite_injected_dirname, "src/renderer/capture/index.html"),
          pin: resolve(__electron_vite_injected_dirname, "src/renderer/pin/index.html"),
          picker: resolve(__electron_vite_injected_dirname, "src/renderer/picker/index.html"),
          settings: resolve(__electron_vite_injected_dirname, "src/renderer/settings/index.html")
        }
      }
    }
  }
});
export {
  electron_vite_config_default as default
};
