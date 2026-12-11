#!/usr/bin/env node
// dev-web-harness：轻量快检档的前端开发服务器编排进程。
//
// 由 eucli-inst 以托管进程方式拉起：先启动真实 folders-backend.exe 并解析其
// stdout 就绪帧，再把后台 WebSocket 地址、会话令牌与租约数据目录注入 Vite
// 开发服务器。Vite 就绪后，/__folders_dev_endpoint 由 vite.config.ts 的开发期
// 桥接插件对外提供，eucli-inst 的就绪探针即以此为准。
//
// 进程纪律：SIGINT / SIGTERM 或任一子进程意外退出时，Windows 下用
// taskkill /T /F 回收整棵进程树，绝不把浏览器开发服务器或后台遗留到宿主机。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IS_WINDOWS = process.platform === 'win32'
const BACKEND_READY_TIMEOUT_MS = 30_000
const VITE_ENTRY = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')

class HarnessError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HarnessError'
  }
}

function log(message) {
  process.stdout.write(`[dev-web-harness] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new HarnessError(`缺少环境变量 ${name}`)
  return value
}

function requirePort(name, value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError(`环境变量 ${name} 不是合法端口：${value}`)
  }
  return port
}

function killProcessTree(pid) {
  if (!pid) return
  if (IS_WINDOWS) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // 进程已退出时忽略。
  }
}

function waitForBackendReady(child) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false

    const finish = (error, url) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(url)
    }

    const onData = chunk => {
      buffer += String(chunk)
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf('\n')
        if (!line) continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        const url = frame?.type === 'ready' ? frame?.ipc?.url : ''
        if (typeof url === 'string' && url.startsWith('ws://127.0.0.1:')) {
          finish(null, url)
          return
        }
      }
    }

    const onExit = (code, signal) => {
      finish(new HarnessError(`后台进程在就绪前退出（code=${code}，signal=${signal}）`))
    }

    const onError = error => {
      finish(new HarnessError(`后台进程启动失败：${errorText(error)}`))
    }

    const timer = setTimeout(() => {
      finish(new HarnessError(`后台进程 ${BACKEND_READY_TIMEOUT_MS}ms 内未输出 ready 帧`))
    }, BACKEND_READY_TIMEOUT_MS)

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

const children = { backend: null, vite: null }
let shuttingDown = false

function shutdown(exitCode, reason) {
  if (shuttingDown) return
  shuttingDown = true
  if (reason) log(reason)
  const { backend, vite } = children
  killProcessTree(vite?.pid)
  killProcessTree(backend?.pid)
  process.exit(exitCode)
}

process.on('SIGINT', () => shutdown(0, '收到 SIGINT，回收 Vite 与后台进程树'))
process.on('SIGTERM', () => shutdown(0, '收到 SIGTERM，回收 Vite 与后台进程树'))

async function main() {
  const webPort = requirePort('FOLDERS_HARNESS_WEB_PORT', requireEnv('FOLDERS_HARNESS_WEB_PORT'))
  const dataDir = path.resolve(requireEnv('FOLDERS_HARNESS_DATA_DIR'))
  const tempDir = path.resolve(requireEnv('FOLDERS_HARNESS_TEMP_DIR'))
  const backendExe = path.resolve(requireEnv('FOLDERS_HARNESS_BACKEND_EXE'))

  if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
    throw new HarnessError(`后台可执行文件不存在：${backendExe}`)
  }
  if (!fs.existsSync(VITE_ENTRY) || !fs.statSync(VITE_ENTRY).isFile()) {
    throw new HarnessError(`Vite 入口不存在：${VITE_ENTRY}；请先在仓库根运行 pnpm install --frozen-lockfile`)
  }

  const sessionToken = crypto.randomBytes(32).toString('hex')
  log(`租约数据目录：${dataDir}`)
  log(`租约临时目录：${tempDir}`)
  log(`启动后台：${backendExe}`)

  const backend = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FW_APP_SESSION_TOKEN: sessionToken,
      FW_APP_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  })
  children.backend = backend

  const backendUrl = await waitForBackendReady(backend)
  log(`后台就绪：${backendUrl}`)

  const vite = spawn(
    process.execPath,
    [VITE_ENTRY, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        FOLDERS_DEV_BACKEND_URL: backendUrl,
        FOLDERS_DEV_BACKEND_TOKEN: sessionToken,
        FOLDERS_DEV_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    },
  )
  children.vite = vite
  log(`启动 Vite 开发服务器：http://127.0.0.1:${webPort}/`)

  backend.once('exit', (code, signal) => {
    shutdown(code || 1, `后台进程意外退出（code=${code}，signal=${signal}），回收进程树`)
  })
  backend.once('error', error => {
    shutdown(1, `后台进程错误：${errorText(error)}`)
  })
  vite.once('exit', (code, signal) => {
    shutdown(code || 1, `Vite 进程意外退出（code=${code}，signal=${signal}），回收进程树`)
  })
  vite.once('error', error => {
    shutdown(1, `Vite 进程错误：${errorText(error)}`)
  })
}

main().catch(error => {
  shutdown(1, `启动失败：${errorText(error)}`)
})
