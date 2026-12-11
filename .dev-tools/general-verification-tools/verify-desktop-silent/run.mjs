#!/usr/bin/env node
// verify-desktop-silent：folders 完整静默实机档桌面验收原子。
//
// 外层模式（默认）：定位（或按需构建）真实应用包，经 eucli-inst run 托管
// launch/eucli-inst-desktop.toml；退出后硬核验 protect: clean、内层报告标记、
// Win32 进程树零残留与 CDP 端口关闭。
//
// 内层模式（--inner）：在真实 folders.exe + WebView2 运行期间完成 CDP 目标
// 探活、Win32 静默隐藏窗口硬验收、真机 playwright-cli 接入（失败自动回退
// chrome-devtools）、运行时与隔离断言、截图与报告留证。所有等待均为带上限
// 超时的条件轮询；finally 必回收浏览器附着会话。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-desktop-silent/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_REL = 'launch/eucli-inst-desktop.toml'
const REPORT_FILE = 'verify-desktop-silent.report.json'
const SCREENSHOT_FILE = 'desktop-silent-verified.png'
const INNER_MARKER = 'verify-desktop-silent: inner-ok'
const APP_DIR_CANDIDATES = ['dist-app/v5-windows/package', 'dist-app/v5-windows-dev/package']
const EXECUTABLE_NAME = process.platform === 'win32' ? 'folders.exe' : 'folders'
const IS_WINDOWS = process.platform === 'win32'
const COMMAND_TIMEOUT_MS = 120_000
const UI_READY_TIMEOUT_MS = 30_000
const STEP_TIMEOUT_MS = 20_000
const INFRASTRUCTURE_WINDOW_CLASSES = new Set(['tao thread event target', 'ime', 'msctfime ui'])

class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolError'
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function truncate(text, limit = 4000) {
  const value = String(text || '')
  return value.length > limit ? `${value.slice(0, limit)}\n...（已截断，共 ${value.length} 字符）` : value
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(description, probe, timeoutMs = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let lastDetail = '条件暂不满足'
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      lastDetail = errorText(error)
    }
    await delay(250)
  }
  throw new ToolError(`等待「${description}」超时（${timeoutMs}ms）：${lastDetail}`)
}

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: COMMAND_TIMEOUT_MS,
    ...options,
  })
  if (result.error) throw new ToolError(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

function toArray(value) {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

function isAppUrl(value) {
  const url = String(value || '')
  return url.startsWith('http://tauri.localhost') || url.startsWith('http://127.0.0.1')
}

function parseArgs(argv) {
  const options = { appDir: '', buildIfMissing: false, inner: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--app-dir') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new ToolError('参数 --app-dir 缺少取值')
      options.appDir = value
      index += 1
      continue
    }
    if (arg === '--build-if-missing') {
      options.buildIfMissing = true
      continue
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write([
        '用法：node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [--app-dir <dir>] [--build-if-missing]',
        '说明：未传 --app-dir 时依次探测 dist-app/v5-windows/package、dist-app/v5-windows-dev/package；',
        '      均缺且传入 --build-if-missing 时先执行 pnpm run build:app:dev。',
        '',
      ].join('\n'))
      process.exit(0)
    }
    throw new ToolError(`未知参数：${arg}`)
  }
  return options
}

// ---------------------------------------------------------------------------
// 外层模式：应用包定位、托管运行与硬核验
// ---------------------------------------------------------------------------

function isAppPackage(directory) {
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) return false
  return fs.existsSync(path.join(directory, EXECUTABLE_NAME))
}

function resolveAppDir(options) {
  if (options.appDir) {
    const directory = path.resolve(options.appDir)
    if (!isAppPackage(directory)) throw new ToolError(`--app-dir 不是有效应用包（缺少 ${EXECUTABLE_NAME}）：${directory}`)
    log(`使用调用方提供的应用包：${directory}`)
    return directory
  }

  const candidates = APP_DIR_CANDIDATES.map(relative => path.join(REPO_ROOT, relative))
  const found = candidates.find(isAppPackage)
  if (found) {
    log(`探测到应用包：${found}`)
    return found
  }
  if (!options.buildIfMissing) {
    throw new ToolError([
      '未找到可用应用包，已探测：',
      ...candidates.map(candidate => `  - ${candidate}`),
      '请传入 --app-dir，或追加 --build-if-missing 先执行 pnpm run build:app:dev。',
    ].join('\n'))
  }

  log('未找到应用包，执行 pnpm run build:app:dev ...')
  const result = IS_WINDOWS
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'pnpm run build:app:dev'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    })
    : spawnSync('pnpm', ['run', 'build:app:dev'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    })
  if (result.error) throw new ToolError(`无法执行 pnpm run build:app:dev：${errorText(result.error)}`)
  if (result.status !== 0) throw new ToolError(`pnpm run build:app:dev 失败（退出码 ${result.status}）`)

  const built = candidates.find(isAppPackage)
  if (!built) {
    throw new ToolError(`构建结束后仍未发现有效应用包：\n${candidates.map(candidate => `  - ${candidate}`).join('\n')}`)
  }
  log(`构建完成，应用包：${built}`)
  return built
}

function parseEvidenceDir(output) {
  const match = output.match(/^\s*evidence:\s*(.+?)\s*$/m)
  if (!match) throw new ToolError(`无法从 eucli-inst 输出解析 evidence 目录：\n${truncate(output)}`)
  return path.resolve(match[1])
}

function parseLeaseId(output) {
  const match = output.match(/run finished: lease\s+(\S+)/)
  if (!match) throw new ToolError(`无法从 eucli-inst 输出解析租约编号：\n${truncate(output)}`)
  return match[1]
}

function runManagedInstance(appDir) {
  const args = [
    'run',
    '--repo', REPO_ROOT,
    '--manifest', MANIFEST_REL,
    '--var', `app_dir=${appDir}`,
    '--',
    process.execPath,
    SCRIPT_PATH,
    '--inner',
  ]
  log(`托管运行：eucli-inst ${args.join(' ')}`)
  const child = spawn('eucli-inst', args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let output = ''
  child.stdout.on('data', chunk => {
    output += String(chunk)
    process.stdout.write(chunk)
  })
  child.stderr.on('data', chunk => {
    output += String(chunk)
    process.stderr.write(chunk)
  })
  return new Promise((resolve, reject) => {
    child.once('error', error => reject(new ToolError(`无法执行 eucli-inst：${errorText(error)}`)))
    child.once('exit', status => resolve({ status, output }))
  })
}

function assertLeaseReclaimed(leaseId) {
  const result = runSync('eucli-inst', ['ls', '--json'], { cwd: REPO_ROOT })
  if (result.status !== 0) {
    throw new ToolError(`eucli-inst ls --json 失败（退出码 ${result.status}）：\n${truncate(result.stderr)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(result.stdout)
  } catch (error) {
    throw new ToolError(`eucli-inst ls --json 输出不是合法 JSON：${errorText(error)}\n${truncate(result.stdout)}`)
  }
  if (JSON.stringify(payload).includes(leaseId)) {
    throw new ToolError(`租约 ${leaseId} 仍出现在 eucli-inst ls 中，未彻底回收`)
  }
  log(`租约回收确认：${leaseId} 已不在 eucli-inst ls 中`)
}

function readInnerReport(evidenceDir) {
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  if (!fs.existsSync(reportPath)) throw new ToolError(`缺少内层报告：${reportPath}`)
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch (error) {
    throw new ToolError(`内层报告不是合法 JSON：${errorText(error)}`)
  }
  if (report.ok !== true) throw new ToolError(`内层报告未通过：${truncate(JSON.stringify(report, null, 2))}`)
  for (const field of ['leaseTempDir', 'leaseDataDir']) {
    if (typeof report[field] !== 'string' || !report[field]) throw new ToolError(`内层报告缺少 ${field}`)
  }
  if (!Number.isInteger(Number(report.cdpPort)) || Number(report.cdpPort) < 1) {
    throw new ToolError(`内层报告 cdpPort 不合法：${String(report.cdpPort)}`)
  }
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
  if (!fs.existsSync(screenshotPath)) throw new ToolError(`缺少截图：${screenshotPath}`)
  const screenshotSize = fs.statSync(screenshotPath).size
  if (screenshotSize <= 0) throw new ToolError(`截图为空：${screenshotPath}`)
  log(`留证核验通过：报告 ok=true；截图 ${screenshotSize} 字节`)
  return report
}

const RESIDUAL_PROCESS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$leaseTemp = [Environment]::GetEnvironmentVariable('FOLDERS_VERIFY_LEASE_TEMP')",
  "$leaseData = [Environment]::GetEnvironmentVariable('FOLDERS_VERIFY_LEASE_DATA')",
  "$appPrefix = $leaseTemp.TrimEnd('\\') + '\\app\\'",
  '$items = @(Get-CimInstance Win32_Process | Where-Object {',
  '  ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($appPrefix, [System.StringComparison]::OrdinalIgnoreCase)) -or',
  '  ($_.CommandLine -and $_.CommandLine.IndexOf($leaseData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)',
  '} | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; path = $_.ExecutablePath; commandLine = $_.CommandLine } })',
  '[pscustomobject]@{ count = $items.Count; processes = $items } | ConvertTo-Json -Depth 5 -Compress',
].join('\n')

function queryResidualProcesses(leaseTempDir, leaseDataDir) {
  const result = runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RESIDUAL_PROCESS_SCRIPT], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FOLDERS_VERIFY_LEASE_TEMP: leaseTempDir,
      FOLDERS_VERIFY_LEASE_DATA: leaseDataDir,
    },
  })
  if (result.status !== 0) {
    throw new ToolError(`Win32_Process 残留查询失败（退出码 ${result.status}）：\n${truncate(result.stderr)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(String(result.stdout).trim())
  } catch (error) {
    throw new ToolError(`残留进程查询输出不是合法 JSON：${errorText(error)}\n${truncate(result.stdout)}`)
  }
  return { count: Number(payload?.count || 0), processes: toArray(payload?.processes) }
}

async function assertNoResidualProcesses(leaseTempDir, leaseDataDir) {
  await waitFor('桌面进程树清零', () => queryResidualProcesses(leaseTempDir, leaseDataDir).count === 0, 15_000)
  const summary = queryResidualProcesses(leaseTempDir, leaseDataDir)
  if (summary.count !== 0) {
    throw new ToolError(`仍有 ${summary.count} 个残留进程：\n${truncate(JSON.stringify(summary.processes, null, 2))}`)
  }
  log(`进程树清零确认：${leaseTempDir}\\app\\ 与 ${leaseDataDir} 下无残留进程`)
}

function probeTcpPort(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = open => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(2000, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function assertPortClosed(port) {
  await waitFor('CDP 端口关闭', async () => !(await probeTcpPort(port)), 15_000)
  log(`CDP 端口关闭确认：127.0.0.1:${port} 不可建连`)
}

async function runOuter(options) {
  const appDir = resolveAppDir(options)
  const { status, output } = await runManagedInstance(appDir)
  if (status !== 0) throw new ToolError(`eucli-inst 托管运行失败（退出码 ${status}）`)
  if (!output.includes('protect: clean')) throw new ToolError('eucli-inst 输出缺少 protect: clean')
  if (!output.includes(INNER_MARKER)) throw new ToolError(`eucli-inst 输出缺少内层报告标记 ${INNER_MARKER}`)

  const leaseId = parseLeaseId(output)
  const evidenceDir = parseEvidenceDir(output)
  log(`租约：${leaseId}`)
  log(`证据目录：${evidenceDir}`)

  assertLeaseReclaimed(leaseId)
  const report = readInnerReport(evidenceDir)
  if (report.leaseId !== leaseId) {
    throw new ToolError(`内层报告租约 ${report.leaseId} 与本次运行 ${leaseId} 不一致`)
  }
  await assertNoResidualProcesses(report.leaseTempDir, report.leaseDataDir)
  await assertPortClosed(Number(report.cdpPort))
  log(`PASS：完整静默实机档桌面验收通过（CDP 端口 ${report.cdpPort}，附着方式 ${report.attachMode}）`)
}

// ---------------------------------------------------------------------------
// 内层模式：Win32 静默窗口、真机 CDP 与运行时断言
// ---------------------------------------------------------------------------

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new ToolError(`内层模式缺少环境变量 ${name}`)
  return value
}

function requireDirectoryEnv(name) {
  const value = path.resolve(requireEnv(name))
  if (!fs.existsSync(value) || !fs.statSync(value).isDirectory()) {
    throw new ToolError(`${name} 指向的目录不存在：${value}`)
  }
  return value
}

function findOnPath(names) {
  const directories = String(process.env.PATH || '').split(path.delimiter)
  for (const directory of directories) {
    if (!directory) continue
    for (const name of names) {
      const candidate = path.join(directory, name)
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return ''
}

function jsEntryFromShim(shimPath) {
  let text = ''
  try {
    text = fs.readFileSync(shimPath, 'utf8')
  } catch {
    return ''
  }
  const matches = [...text.matchAll(/"([^"\r\n]*\.js)"/g)].map(match => match[1])
  for (const candidate of matches.reverse()) {
    const expanded = candidate.replace(/%~dp0%?|%dp0%/gi, `${path.dirname(shimPath)}${path.sep}`)
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(path.dirname(shimPath), expanded)
    if (resolved.endsWith('.js') && fs.existsSync(resolved)) return resolved
  }
  return ''
}

function resolveNodeCli({ envName, shimNames, fallbackSegments, label }) {
  const override = String(process.env[envName] || '').trim()
  if (override) {
    const resolved = path.resolve(override)
    if (!fs.existsSync(resolved)) throw new ToolError(`${envName} 指向的入口不存在：${resolved}`)
    return resolved
  }
  const shim = findOnPath(shimNames)
  if (shim) {
    const entry = jsEntryFromShim(shim)
    if (entry) return entry
  }
  const directories = String(process.env.PATH || '').split(path.delimiter)
  for (const directory of directories) {
    if (!directory) continue
    const candidate = path.join(directory, ...fallbackSegments)
    if (fs.existsSync(candidate)) return candidate
  }
  throw new ToolError(`找不到 ${label}：请确认它已加入 PATH，或通过 ${envName} 指定入口`)
}

function resolvePlaywrightCli() {
  return resolveNodeCli({
    envName: 'PLAYWRIGHT_CLI_JS',
    shimNames: ['playwright-cli.cmd', 'playwright-cli.bat', 'playwright-cli'],
    fallbackSegments: ['node_modules', '@playwright', 'cli', 'playwright-cli.js'],
    label: 'playwright-cli',
  })
}

function resolveChromeDevtoolsCli() {
  return resolveNodeCli({
    envName: 'CHROME_DEVTOOLS_JS',
    shimNames: ['chrome-devtools.cmd', 'chrome-devtools.bat', 'chrome-devtools'],
    fallbackSegments: ['node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools.js'],
    label: 'chrome-devtools',
  })
}

function sanitizeSessionName(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, '-')
}

function readEvalResult(result, label) {
  const text = String(result.stdout || '')
  const marker = '### Result'
  const markerIndex = text.lastIndexOf(marker)
  if (markerIndex < 0) {
    throw new ToolError(`playwright-cli 未返回「${label}」结果：\n${truncate(text)}\n${truncate(result.stderr)}`)
  }
  let content = text.slice(markerIndex + marker.length)
  const nextSection = content.search(/\n### /)
  if (nextSection >= 0) content = content.slice(0, nextSection)
  content = content.trim()
  try {
    return JSON.parse(content)
  } catch (error) {
    throw new ToolError(`「${label}」结果不是合法 JSON：${errorText(error)}\n${truncate(content)}`)
  }
}

const INSTALL_ERROR_LISTENERS = `() => {
  window.__foldersVerify = { consoleErrors: [], pageErrors: [], rejections: [] }
  window.addEventListener('error', event => {
    const message = event && event.message ? event.message : '页面错误'
    window.__foldersVerify.pageErrors.push(String(message))
  })
  window.addEventListener('unhandledrejection', event => {
    const reason = event && event.reason
    window.__foldersVerify.rejections.push(String((reason && reason.message) || reason || '未处理的 Promise 拒绝'))
  })
  const originalError = console.error
  console.error = (...args) => {
    window.__foldersVerify.consoleErrors.push(args.map(item => String(item)).join(' '))
    originalError.apply(console, args)
  }
  return true
}`

const READY_STATE_EXPRESSION = `() => {
  const visible = element => Boolean(element && element.getClientRects().length > 0)
  const group = document.querySelector('[aria-label="收藏类别"]')
  const search = document.querySelector('input[placeholder="按名称或路径搜索"]')
  const settings = Array.from(document.querySelectorAll('button')).find(element => (element.textContent || '').trim() === '设置')
  const statusChips = Array.from(document.querySelectorAll('.MuiChip-root')).map(element => (element.textContent || '').trim())
  const blockingAlert = Array.from(document.querySelectorAll('.MuiAlert-root')).find(element => /MuiAlert-(standard|filled)(Error|Warning)/.test(element.className))
  return {
    groupVisible: visible(group),
    searchVisible: visible(search),
    settingsVisible: visible(settings),
    starting: statusChips.includes('启动中') || statusChips.includes('需处理') || statusChips.includes('数据异常'),
    blockingAlert: blockingAlert ? (blockingAlert.textContent || '').trim() : '',
    url: location.href,
  }
}`

function createPlaywrightDriver(cliEntry, session, evidenceDir) {
  function run(args, options = {}) {
    const result = runSync(process.execPath, [cliEntry, `-s=${session}`, ...args], {
      cwd: evidenceDir,
      ...options,
    })
    if (result.status !== 0 && !options.allowFailure) {
      throw new ToolError(`playwright-cli「${args[0]}」失败（退出码 ${result.status}）：\n${truncate(result.stdout)}\n${truncate(result.stderr)}`)
    }
    return result
  }

  return {
    kind: 'playwright',
    run,
    evaluate(expression, label) {
      return readEvalResult(run(['eval', expression]), label)
    },
    async waitReady() {
      return waitFor('真机主界面就绪', () => {
        const state = this.evaluate(READY_STATE_EXPRESSION, '真机主界面状态')
        if (!state.groupVisible || !state.settingsVisible || !state.searchVisible) return false
        if (state.blockingAlert) throw new ToolError(`真机主界面出现错误提示：${state.blockingAlert}`)
        if (state.starting) return false
        return state
      }, UI_READY_TIMEOUT_MS)
    },
    screenshot(filename) {
      run(['screenshot', '--filename', filename])
      return verifyScreenshot(evidenceDir, filename)
    },
    close() {
      run(['detach'], { allowFailure: true })
    },
  }
}

function createChromeDevtoolsDriver(cliEntry, evidenceDir, cdpPort) {
  const state = { started: false, pageId: 0 }

  function run(args, options = {}) {
    const result = runSync(process.execPath, [cliEntry, ...args], {
      cwd: evidenceDir,
      ...options,
    })
    if (result.status !== 0 && !options.allowFailure) {
      throw new ToolError(`chrome-devtools「${args[0]}」失败（退出码 ${result.status}）：\n${truncate(result.stdout)}\n${truncate(result.stderr)}`)
    }
    return result
  }

  function evaluate(expression, label) {
    const result = run(['evaluate_script', expression, '--pageId', String(state.pageId), '--output-format', 'json'])
    let payload = null
    try {
      payload = JSON.parse(String(result.stdout))
    } catch (error) {
      throw new ToolError(`chrome-devtools「${label}」输出不是合法 JSON：${errorText(error)}\n${truncate(result.stdout)}`)
    }
    const message = String(payload?.message || '')
    const fenced = message.match(/```json\r?\n([\s\S]*?)\r?\n```/)
    const content = fenced ? fenced[1] : message
    try {
      return JSON.parse(content)
    } catch (error) {
      throw new ToolError(`chrome-devtools「${label}」结果不是合法 JSON：${errorText(error)}\n${truncate(message)}`)
    }
  }

  return {
    kind: 'chrome-devtools',
    start() {
      run(['start', '-u', `http://127.0.0.1:${cdpPort}`])
      state.started = true
      const pagesResult = run(['list_pages', '--output-format', 'json'])
      const pagesPayload = JSON.parse(String(pagesResult.stdout))
      const pages = toArray(pagesPayload?.pages)
      const page = pages.find(item => isAppUrl(item?.url)) || pages.find(item => item?.selected) || pages[0]
      if (!page) throw new ToolError('chrome-devtools 未发现可接入页面')
      state.pageId = page.id
    },
    evaluate,
    async waitReady() {
      return waitFor('真机主界面就绪', () => {
        const readyState = evaluate(READY_STATE_EXPRESSION, '真机主界面状态')
        if (!readyState.groupVisible || !readyState.settingsVisible || !readyState.searchVisible) return false
        if (readyState.blockingAlert) throw new ToolError(`真机主界面出现错误提示：${readyState.blockingAlert}`)
        if (readyState.starting) return false
        return readyState
      }, UI_READY_TIMEOUT_MS)
    },
    screenshot(filename) {
      run(['take_screenshot', String(state.pageId), '--format', 'png', '--filePath', path.join(evidenceDir, filename)])
      return verifyScreenshot(evidenceDir, filename)
    },
    close() {
      if (state.started) run(['stop'], { allowFailure: true })
    },
  }
}

function verifyScreenshot(evidenceDir, filename) {
  const target = path.join(evidenceDir, filename)
  if (!fs.existsSync(target)) throw new ToolError(`截图未生成：${target}`)
  const size = fs.statSync(target).size
  if (size <= 0) throw new ToolError(`截图为空：${target}`)
  return size
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new ToolError(`请求 ${url} 返回 HTTP ${response.status}`)
  return response.json()
}

async function waitForCdpPage(cdpPort) {
  return waitFor('WebView2 CDP 页面目标', async () => {
    const version = await fetchJson(`http://127.0.0.1:${cdpPort}/json/version`)
    const targets = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`)
    const page = toArray(targets).find(target => target && target.type === 'page' && isAppUrl(target.url))
    return page ? { version, page } : false
  }, UI_READY_TIMEOUT_MS)
}

const APP_PROCESS_COUNT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$leaseTemp = [Environment]::GetEnvironmentVariable('FOLDERS_VERIFY_LEASE_TEMP')",
  "$appPrefix = $leaseTemp.TrimEnd('\\') + '\\app\\'",
  '$apps = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appPrefix, [System.StringComparison]::OrdinalIgnoreCase) })',
  '$apps.Count',
].join('\n')

function queryAppProcessCount(leaseTempDir) {
  const result = runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', APP_PROCESS_COUNT_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, FOLDERS_VERIFY_LEASE_TEMP: leaseTempDir },
  })
  if (result.status !== 0) {
    throw new ToolError(`Win32_Process 应用进程查询失败（退出码 ${result.status}）：\n${truncate(result.stderr)}`)
  }
  const count = Number(String(result.stdout).trim())
  if (!Number.isInteger(count) || count < 0) {
    throw new ToolError(`Win32_Process 应用进程查询输出不合法：${truncate(result.stdout)}`)
  }
  return count
}

const HIDDEN_WINDOW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$leaseTemp = [Environment]::GetEnvironmentVariable('FOLDERS_VERIFY_LEASE_TEMP')",
  "$appPrefix = $leaseTemp.TrimEnd('\\') + '\\app\\'",
  '$apps = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appPrefix, [System.StringComparison]::OrdinalIgnoreCase) })',
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Collections.Generic;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class FoldersWindowProbe {',
  '  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
  '  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);',
  '  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);',
  '  [DllImport("user32.dll")] private static extern int GetClassName(IntPtr hWnd, StringBuilder buffer, int maxCount);',
  '  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
  '  public static string ClassName(long handle) { var buffer = new StringBuilder(256); GetClassName(new IntPtr(handle), buffer, buffer.Capacity); return buffer.ToString(); }',
  '  public static string[] Visible(uint[] pids) {',
  '    var set = new HashSet<uint>(pids);',
  '    var list = new List<string>();',
  '    EnumWindows((hWnd, lParam) => {',
  '      uint pid;',
  '      GetWindowThreadProcessId(hWnd, out pid);',
  '      if (!set.Contains(pid) || !IsWindowVisible(hWnd)) return true;',
  '      var buffer = new StringBuilder(256);',
  '      GetClassName(hWnd, buffer, buffer.Capacity);',
  '      list.Add(pid.ToString() + "|" + buffer.ToString() + "|" + hWnd.ToInt64().ToString());',
  '      return true;',
  '    }, IntPtr.Zero);',
  '    return list.ToArray();',
  '  }',
  '}',
  "'@",
  '$pids = @($apps | ForEach-Object { [uint32]$_.ProcessId })',
  '$visible = @()',
  'if ($pids.Count -gt 0) { $visible = @([FoldersWindowProbe]::Visible($pids)) }',
  '$mainWindows = @()',
  'foreach ($app in $apps) {',
  '  $process = Get-Process -Id $app.ProcessId -ErrorAction SilentlyContinue',
  '  if ($null -eq $process) { continue }',
  '  $handle = $process.MainWindowHandle.ToInt64()',
  "  $className = ''",
  '  if ($handle -ne 0) { $className = [FoldersWindowProbe]::ClassName([long]$handle) }',
  '  $mainWindows += [pscustomobject]@{ pid = $app.ProcessId; mainWindowHandle = $handle; mainWindowClass = $className }',
  '}',
  '[pscustomobject]@{ appProcessCount = $apps.Count; visibleWindows = $visible; mainWindows = $mainWindows } | ConvertTo-Json -Depth 5 -Compress',
].join('\n')

function queryHiddenWindows(leaseTempDir) {
  const result = runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', HIDDEN_WINDOW_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, FOLDERS_VERIFY_LEASE_TEMP: leaseTempDir },
  })
  if (result.status !== 0) {
    throw new ToolError(`Win32 窗口枚举失败（退出码 ${result.status}）：\n${truncate(result.stderr)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(String(result.stdout).trim())
  } catch (error) {
    throw new ToolError(`Win32 窗口枚举输出不是合法 JSON：${errorText(error)}\n${truncate(result.stdout)}`)
  }
  const visibleWindows = toArray(payload?.visibleWindows).map(line => {
    const parts = String(line).split('|')
    return { pid: Number(parts[0] || 0), className: parts[1] || '', handle: parts[2] || '' }
  })
  return {
    appProcessCount: Number(payload?.appProcessCount || 0),
    visibleWindows,
    mainWindows: toArray(payload?.mainWindows),
  }
}

async function assertSilentHiddenWindow(leaseTempDir) {
  await waitFor('桌面应用进程启动', () => queryAppProcessCount(leaseTempDir) > 0, STEP_TIMEOUT_MS)
  const probe = queryHiddenWindows(leaseTempDir)
  if (probe.appProcessCount <= 0) throw new ToolError('Win32 窗口枚举未发现运行中的应用进程')

  const visibleAppWindows = probe.visibleWindows.filter(item => !INFRASTRUCTURE_WINDOW_CLASSES.has(item.className.toLowerCase()))
  if (visibleAppWindows.length > 0) {
    throw new ToolError(`检测到 ${visibleAppWindows.length} 个可见应用窗口：\n${truncate(JSON.stringify(visibleAppWindows, null, 2))}`)
  }
  if (probe.visibleWindows.some(item => item.className === 'Tauri Window')) {
    throw new ToolError('Tauri 主窗口处于可见状态，静默运行被破坏')
  }
  for (const item of probe.mainWindows) {
    const handle = Number(item?.mainWindowHandle || 0)
    if (handle === 0) continue
    const className = String(item?.mainWindowClass || '')
    if (!INFRASTRUCTURE_WINDOW_CLASSES.has(className.toLowerCase())) {
      throw new ToolError(`MainWindowHandle 指向非基础设施窗口：pid=${item.pid}，class=${className}`)
    }
  }
  log(`静默窗口硬验收通过：应用进程 ${probe.appProcessCount} 个，可见应用窗口 0 个`)
  return probe
}

const WEBVIEW2_PROCESS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$leaseData = [Environment]::GetEnvironmentVariable('FOLDERS_VERIFY_LEASE_DATA')",
  '$items = @(Get-CimInstance Win32_Process -Filter "Name = \'msedgewebview2.exe\'" | Where-Object {',
  '  $_.CommandLine -and $_.CommandLine.IndexOf($leaseData, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
  '} | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; commandLine = $_.CommandLine } })',
  '[pscustomobject]@{ count = $items.Count; processes = $items } | ConvertTo-Json -Depth 4 -Compress',
].join('\n')

function queryWebView2Processes(leaseDataDir) {
  const result = runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WEBVIEW2_PROCESS_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, FOLDERS_VERIFY_LEASE_DATA: leaseDataDir },
  })
  if (result.status !== 0) {
    throw new ToolError(`WebView2 进程查询失败（退出码 ${result.status}）：\n${truncate(result.stderr)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(String(result.stdout).trim())
  } catch (error) {
    throw new ToolError(`WebView2 进程查询输出不是合法 JSON：${errorText(error)}\n${truncate(result.stdout)}`)
  }
  return { count: Number(payload?.count || 0), processes: toArray(payload?.processes) }
}

async function assertWebView2Isolation(leaseDataDir) {
  const summary = await waitFor('WebView2 进程指向租约数据目录', () => {
    const current = queryWebView2Processes(leaseDataDir)
    return current.count > 0 ? current : false
  }, STEP_TIMEOUT_MS)
  log(`WebView2 隔离确认：${summary.count} 个 msedgewebview2.exe 进程命令行指向租约数据目录`)
  return summary
}

async function attachBrowser(cdpPort, evidenceDir, leaseId) {
  const session = sanitizeSessionName(`desktop-silent-${leaseId}`)
  const failures = []

  try {
    const playwrightCli = resolvePlaywrightCli()
    const driver = createPlaywrightDriver(playwrightCli, session, evidenceDir)
    const attached = driver.run(['attach', '--cdp', `http://127.0.0.1:${cdpPort}`], { allowFailure: true })
    if (attached.status === 0) {
      const targetUrl = driver.evaluate('() => location.href', '附着页面地址')
      if (isAppUrl(targetUrl)) {
        log(`已通过 playwright-cli 接入真机 WebView2：${targetUrl}`)
        return { driver, targetUrl }
      }
      failures.push(`playwright-cli 附着的页面不是应用页面：${String(targetUrl)}`)
      driver.run(['detach'], { allowFailure: true })
    } else {
      failures.push(`playwright-cli attach 退出码 ${attached.status}`)
    }
  } catch (error) {
    failures.push(`playwright-cli 接入失败：${errorText(error)}`)
  }

  log(`playwright-cli 接入不可用，回退 chrome-devtools（${failures.join('；')}）`)
  const chromeDevtoolsCli = resolveChromeDevtoolsCli()
  const driver = createChromeDevtoolsDriver(chromeDevtoolsCli, evidenceDir, cdpPort)
  try {
    driver.start()
    const targetUrl = driver.evaluate('() => location.href', '附着页面地址')
    if (!isAppUrl(targetUrl)) throw new ToolError(`chrome-devtools 附着的页面不是应用页面：${String(targetUrl)}`)
    log(`已通过 chrome-devtools 接入真机 WebView2：${targetUrl}`)
    return { driver, targetUrl }
  } catch (error) {
    driver.close()
    throw new ToolError(`两种 CDP 接入方式均失败：${errorText(error)}\n${failures.join('\n')}`)
  }
}

function collectFailures(collector) {
  const value = collector && typeof collector === 'object' ? collector : {}
  const pick = name => Array.isArray(value[name]) ? value[name].map(item => String(item)) : []
  return {
    consoleErrors: pick('consoleErrors'),
    pageErrors: pick('pageErrors'),
    rejections: pick('rejections'),
  }
}

function writeReport(evidenceDir, report) {
  const target = path.join(evidenceDir, REPORT_FILE)
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`)
  return target
}

async function runInner() {
  const evidenceDir = requireDirectoryEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const leaseDataDir = path.resolve(requireEnv('EUCLI_INST_DATA_DIR'))
  const leaseTempDir = requireDirectoryEnv('EUCLI_INST_TEMP_DIR')
  const instance = requireEnv('EUCLI_INST_INSTANCE')
  const cdpPort = Number(requireEnv('EUCLI_INST_PORT_CDP'))
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    throw new ToolError(`EUCLI_INST_PORT_CDP 不是合法端口：${String(cdpPort)}`)
  }

  const report = {
    ok: false,
    leaseId,
    instance,
    copiedAppDir: path.join(leaseTempDir, 'app'),
    leaseTempDir,
    leaseDataDir,
    cdpPort,
    target: null,
    attachMode: '',
    steps: [],
    silentWindowProbe: null,
    webview2: null,
    consoleErrors: [],
    pageErrors: [],
    rejections: [],
    screenshot: SCREENSHOT_FILE,
  }

  let driver = null
  try {
    log(`内层启动：租约 ${leaseId}，实例 ${instance}，CDP 端口 ${cdpPort}`)
    const cdp = await waitForCdpPage(cdpPort)
    report.target = { url: cdp.page.url, title: cdp.page.title || '', browser: cdp.version?.Browser || '' }
    report.steps.push('cdp-target-verified')
    log(`CDP 目标就绪：${cdp.page.url}`)

    report.silentWindowProbe = await assertSilentHiddenWindow(leaseTempDir)
    report.steps.push('silent-window-verified')

    const attached = await attachBrowser(cdpPort, evidenceDir, leaseId)
    driver = attached.driver
    report.attachMode = driver.kind
    report.target.url = attached.targetUrl
    report.steps.push(`browser-attached:${driver.kind}`)

    const tauriRuntime = driver.evaluate(`() => typeof window.__TAURI_INTERNALS__ === 'object' && window.__TAURI_INTERNALS__ !== null`, 'Tauri 运行时')
    if (tauriRuntime !== true) throw new ToolError('window.__TAURI_INTERNALS__ 不是 object，未运行在真实 Tauri WebView2 中')
    report.steps.push('tauri-runtime-verified')

    driver.evaluate(INSTALL_ERROR_LISTENERS, '异常监听器')
    await driver.waitReady()
    report.steps.push('main-ui-ready')
    log('真机主界面就绪')

    report.webview2 = await assertWebView2Isolation(leaseDataDir)
    report.steps.push('webview2-isolation-verified')

    Object.assign(report, collectFailures(driver.evaluate('() => window.__foldersVerify', '异常收集器')))
    report.screenshotBytes = driver.screenshot(SCREENSHOT_FILE)

    if (report.consoleErrors.length || report.pageErrors.length || report.rejections.length) {
      throw new ToolError([
        `控制台错误 ${report.consoleErrors.length} 条`,
        `页面未捕获异常 ${report.pageErrors.length} 条`,
        `未处理 Promise 拒绝 ${report.rejections.length} 条`,
        ...report.consoleErrors,
        ...report.pageErrors,
        ...report.rejections,
      ].join('\n'))
    }

    report.ok = true
    log(INNER_MARKER)
  } catch (error) {
    report.error = errorText(error)
    throw error
  } finally {
    if (driver) driver.close()
    const reportPath = writeReport(evidenceDir, report)
    log(`内层报告：${reportPath}`)
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) {
    await runInner()
    return
  }
  await runOuter(options)
}

main().catch(error => {
  process.stderr.write(`[verify-desktop-silent] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
