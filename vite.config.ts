import { defineConfig } from 'vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

const DEV_ENDPOINT_PATH = '/__folders_dev_endpoint'

// 开发期只读桥接：仅当 dev-web-harness 注入了后台地址与令牌时，
// 在开发服务器上提供 /__folders_dev_endpoint。环境变量缺失时完全
// 保持普通开发服务器行为，绝不进入 vite build 正式产物。
function foldersDevEndpointPlugin(): Plugin {
  return {
    name: 'folders-dev-endpoint',
    apply: 'serve',
    configureServer(server) {
      const backendUrl = process.env.FOLDERS_DEV_BACKEND_URL
      const backendToken = process.env.FOLDERS_DEV_BACKEND_TOKEN
      if (!backendUrl || !backendToken) return
      const dataDir = process.env.FOLDERS_DEV_DATA_DIR ?? ''
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' || !req.url) {
          next()
          return
        }
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname
        if (pathname !== DEV_ENDPOINT_PATH) {
          next()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify({ url: backendUrl, token: backendToken, dataDir }))
      })
    },
  }
}

export default defineConfig({
  clearScreen: false,
  plugins: [react(), foldersDevEndpointPlugin()],
  server: {
    host: '127.0.0.1',
    // 端口取自启动配置（launch/launch.local.json 的 devServerPort），缺省 1435；
    // 托管快检档由 Vite 命令行 --port 覆盖为租约动态端口。
    port: devServerPort(),
    strictPort: true,
    // 构建产物与 Rust / Go 源码不参与前端监听，缩短首屏加载时的扫描耗时。
    watch: {
      ignored: ['**/src-tauri/**', '**/backend-go/**', '**/dist/**', '**/dist-app/**', '**/.tmp/**'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})
