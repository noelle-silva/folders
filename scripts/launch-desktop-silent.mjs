#!/usr/bin/env node
// launch-desktop-silent：完整静默实机档的桌面副本启动器。
//
// 绝不改写源应用包：把源 app_dir 整体复制到租约临时目录下的 app/，在副本旁
// 用 JSON.stringify 直接写出合法的 launch.local.json（实例名 + 租约数据目录，
// 避免文本模板替换破坏 Windows 路径），再以 --fw-launched --fw-action hide
// 静默拉起副本里的 folders.exe，并通过 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
// 打开本租约独占的 CDP 端口供验收原子接入。
//
// 进程纪律：SIGINT / SIGTERM 或桌面进程退出时，Windows 下用
// taskkill /T /F 回收整棵桌面进程树（含 WebView2 子进程）。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const IS_WINDOWS = process.platform === 'win32'
const EXECUTABLE_NAME = IS_WINDOWS ? 'folders.exe' : 'folders'

class LauncherError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LauncherError'
  }
}

function log(message) {
  process.stdout.write(`[launch-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new LauncherError(`缺少环境变量 ${name}`)
  return value
}

function requirePort(name, value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LauncherError(`环境变量 ${name} 不是合法端口：${value}`)
  }
  return port
}

function requireDirectory(name, value) {
  const resolved = path.resolve(value)
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new LauncherError(`环境变量 ${name} 指向的目录不存在：${resolved}`)
  }
  return resolved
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

function prepareAppCopy(sourceDir, tempDir) {
  const runDir = path.join(tempDir, 'app')
  fs.mkdirSync(tempDir, { recursive: true })
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.cpSync(sourceDir, runDir, { recursive: true })
  const executablePath = path.join(runDir, EXECUTABLE_NAME)
  if (!fs.existsSync(executablePath) || !fs.statSync(executablePath).isFile()) {
    throw new LauncherError(`应用副本缺少可执行文件：${executablePath}`)
  }
  return { runDir, executablePath }
}

let desktop = null
let shuttingDown = false

function shutdown(exitCode, reason) {
  if (shuttingDown) return
  shuttingDown = true
  if (reason) log(reason)
  killProcessTree(desktop?.pid)
  process.exit(exitCode)
}

process.on('SIGINT', () => shutdown(0, '收到 SIGINT，回收桌面进程树'))
process.on('SIGTERM', () => shutdown(0, '收到 SIGTERM，回收桌面进程树'))

function main() {
  const appDir = requireDirectory('FOLDERS_SILENT_APP_DIR', requireEnv('FOLDERS_SILENT_APP_DIR'))
  const tempDir = requireDirectory('FOLDERS_SILENT_TEMP_DIR', requireEnv('FOLDERS_SILENT_TEMP_DIR'))
  const dataDir = path.resolve(requireEnv('FOLDERS_SILENT_DATA_DIR'))
  const instance = requireEnv('FOLDERS_SILENT_INSTANCE')
  const cdpPort = requirePort('FOLDERS_SILENT_CDP_PORT', requireEnv('FOLDERS_SILENT_CDP_PORT'))

  log(`源应用目录：${appDir}`)
  const { runDir, executablePath } = prepareAppCopy(appDir, tempDir)
  const launchConfigPath = path.join(runDir, 'launch.local.json')
  fs.writeFileSync(launchConfigPath, JSON.stringify({ instance, dataDir }, null, 2))
  log(`已组装静默副本：${runDir}`)
  log(`实例：${instance}；数据目录：${dataDir}；CDP 端口：${cdpPort}`)

  desktop = spawn(executablePath, ['--fw-launched', '--fw-action', 'hide'], {
    cwd: runDir,
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  })
  log(`已拉起静默桌面进程（pid=${desktop.pid}）`)

  desktop.once('exit', (code, signal) => {
    if (signal) {
      shutdown(1, `桌面进程被信号终止（signal=${signal}），回收进程树`)
      return
    }
    shutdown(code || 0, `桌面进程退出（code=${code}）`)
  })
  desktop.once('error', error => {
    shutdown(1, `桌面进程启动失败：${errorText(error)}`)
  })
}

try {
  main()
} catch (error) {
  shutdown(1, `启动失败：${errorText(error)}`)
}
