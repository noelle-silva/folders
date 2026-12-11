#!/usr/bin/env node
// verify-ui-light：folders 轻量快检档界面自动化验收原子。
//
// 外层模式（默认）：在 os.tmpdir() 现场编译最新 folders-backend.exe（或复用
// --backend-exe），再通过 eucli-inst run 托管 launch/eucli-inst.toml，把真实
// 后台与 Vite 开发服务器拉进租约隔离目录；随后核验零污染标记、租约回收、
// 截图与内层报告。
//
// 内层模式（--inner）：由 eucli-inst 在被测命令中执行，以无头 playwright-cli
// 驱动真实页面完成核心交互与持久化回环，全程工作目录为 EUCLI_INST_EVIDENCE_DIR。
// 所有等待都是带上限超时的条件轮询，绝不盲目 sleep；finally 必关闭无头浏览器。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-light/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_REL = 'launch/eucli-inst.toml'
const REPORT_FILE = 'verify-ui-light.report.json'
const SCREENSHOT_FILE = 'ui-light-verified.png'
const GROUP_NAME = '烟测分组-01'
const VIEWPORT = { width: 1280, height: 800 }
const IS_WINDOWS = process.platform === 'win32'
const COMMAND_TIMEOUT_MS = 120_000
const UI_READY_TIMEOUT_MS = 30_000
const STEP_TIMEOUT_MS = 20_000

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
  process.stdout.write(`[verify-ui-light] ${message}\n`)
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

function normalizedPath(value) {
  const resolved = path.resolve(String(value))
  return IS_WINDOWS ? resolved.toLowerCase() : resolved
}

function parseArgs(argv) {
  const options = { backendExe: '', inner: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new ToolError('参数 --backend-exe 缺少取值')
      options.backendExe = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write([
        '用法：node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [--backend-exe <path>]',
        '说明：默认在系统临时目录现场编译最新 folders-backend.exe，并由 eucli-inst 托管完整快检链路。',
        '',
      ].join('\n'))
      process.exit(0)
    }
    throw new ToolError(`未知参数：${arg}`)
  }
  return options
}

// ---------------------------------------------------------------------------
// 外层模式：编译后台、托管运行与硬核验
// ---------------------------------------------------------------------------

function buildBackendToTemp() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folders-ui-light-backend-'))
  const backendExe = path.join(tempDir, IS_WINDOWS ? 'folders-backend.exe' : 'folders-backend')
  log(`未传入 --backend-exe，现场编译最新后台：go -C backend-go build -o ${backendExe}`)
  const result = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) throw new ToolError(`无法执行 go build：${errorText(result.error)}`)
  if (result.status !== 0) throw new ToolError(`go -C backend-go build 失败（退出码 ${result.status}）`)
  if (!fs.existsSync(backendExe)) throw new ToolError(`后台编译产物不存在：${backendExe}`)
  return { tempDir, backendExe }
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

function runManagedInstance(backendExe) {
  const args = [
    'run',
    '--repo', REPO_ROOT,
    '--manifest', MANIFEST_REL,
    '--var', `backend_exe=${backendExe}`,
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

function assertEvidence(evidenceDir) {
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  if (!fs.existsSync(screenshotPath)) throw new ToolError(`缺少截图：${screenshotPath}`)
  const screenshotSize = fs.statSync(screenshotPath).size
  if (screenshotSize <= 1024) throw new ToolError(`截图小于 1KB：${screenshotPath}（${screenshotSize} 字节）`)
  if (!fs.existsSync(reportPath)) throw new ToolError(`缺少内层报告：${reportPath}`)
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch (error) {
    throw new ToolError(`内层报告不是合法 JSON：${errorText(error)}`)
  }
  if (report.ok !== true) throw new ToolError(`内层报告未通过：${truncate(JSON.stringify(report, null, 2))}`)
  log(`留证核验通过：截图 ${screenshotSize} 字节；报告 ok=true`)
  return report
}

async function runOuter(options) {
  let ownedTempDir = ''
  let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
  try {
    if (!backendExe) {
      const built = buildBackendToTemp()
      ownedTempDir = built.tempDir
      backendExe = built.backendExe
    } else {
      if (!fs.existsSync(backendExe)) throw new ToolError(`--backend-exe 指定的文件不存在：${backendExe}`)
      log(`复用调用方提供的后台：${backendExe}`)
    }

    const { status, output } = await runManagedInstance(backendExe)
    if (status !== 0) throw new ToolError(`eucli-inst 托管运行失败（退出码 ${status}）`)
    if (!output.includes('protect: clean')) throw new ToolError('eucli-inst 输出缺少 protect: clean')

    const leaseId = parseLeaseId(output)
    const evidenceDir = parseEvidenceDir(output)
    log(`租约：${leaseId}`)
    log(`证据目录：${evidenceDir}`)

    assertLeaseReclaimed(leaseId)
    const report = assertEvidence(evidenceDir)
    log(`PASS：轻量快检档界面验收通过（webPort=${report.webPort}，URL=${report.endpoint?.url || '未知'}）`)
  } finally {
    if (ownedTempDir) {
      try {
        fs.rmSync(ownedTempDir, { recursive: true, force: true })
        log(`已清理临时后台目录：${ownedTempDir}`)
      } catch (error) {
        log(`警告：清理临时后台目录失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 内层模式：无头 playwright-cli 驱动真实页面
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

function resolvePlaywrightCli() {
  const override = String(process.env.PLAYWRIGHT_CLI_JS || '').trim()
  if (override) {
    const resolved = path.resolve(override)
    if (!fs.existsSync(resolved)) throw new ToolError(`PLAYWRIGHT_CLI_JS 指向的入口不存在：${resolved}`)
    return resolved
  }
  const shim = findOnPath(['playwright-cli.cmd', 'playwright-cli.bat', 'playwright-cli'])
  if (shim) {
    const entry = jsEntryFromShim(shim)
    if (entry) return entry
  }
  const directories = String(process.env.PATH || '').split(path.delimiter)
  for (const directory of directories) {
    if (!directory) continue
    const candidate = path.join(directory, 'node_modules', '@playwright', 'cli', 'playwright-cli.js')
    if (fs.existsSync(candidate)) return candidate
  }
  throw new ToolError('找不到 playwright-cli：请确认它已加入 PATH，或通过 PLAYWRIGHT_CLI_JS 指定入口')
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

const GROUP_EDITOR_EXPRESSION = `() => {
  const labels = ['编辑分组', '新分组']
  const button = Array.from(document.querySelectorAll('button')).find(element => labels.includes((element.textContent || '').trim()))
  return button ? { label: (button.textContent || '').trim(), disabled: Boolean(button.disabled) } : null
}`

function createPlaywrightDriver(playwrightCli, session, evidenceDir) {
  function run(args, options = {}) {
    const result = runSync(process.execPath, [playwrightCli, `-s=${session}`, ...args], {
      cwd: evidenceDir,
      ...options,
    })
    if (result.status !== 0 && !options.allowFailure) {
      throw new ToolError(`playwright-cli「${args[0]}」失败（退出码 ${result.status}）：\n${truncate(result.stdout)}\n${truncate(result.stderr)}`)
    }
    return result
  }

  return {
    run,
    evaluate(expression, label) {
      return readEvalResult(run(['eval', expression]), label)
    },
    waitReady(description) {
      return waitFor(description, () => {
        const state = this.evaluate(READY_STATE_EXPRESSION, '主界面状态')
        if (!state.groupVisible || !state.searchVisible || !state.settingsVisible) return false
        if (state.blockingAlert) throw new ToolError(`主界面出现错误提示：${state.blockingAlert}`)
        if (state.starting) return false
        return state
      }, UI_READY_TIMEOUT_MS)
    },
    screenshot(filename) {
      run(['screenshot', '--filename', filename])
      const target = path.join(evidenceDir, filename)
      if (!fs.existsSync(target)) throw new ToolError(`截图未生成：${target}`)
      const size = fs.statSync(target).size
      if (size <= 1024) throw new ToolError(`截图小于 1KB：${target}（${size} 字节）`)
      return size
    },
    close() {
      run(['close'], { allowFailure: true })
    },
  }
}

async function verifyEndpoint(webPort, dataDir) {
  return waitFor('开发桥接端点就绪', async () => {
    const response = await fetch(`http://127.0.0.1:${webPort}/__folders_dev_endpoint`, { cache: 'no-store' })
    const cacheControl = response.headers.get('cache-control') || ''
    const contentType = response.headers.get('content-type') || ''
    const payload = await response.json().catch(() => null)
    return {
      status: response.status,
      cacheControl,
      contentType,
      payload,
    }
  }, UI_READY_TIMEOUT_MS).then(endpoint => {
    if (endpoint.status !== 200) throw new ToolError(`开发桥接端点返回 HTTP ${endpoint.status}`)
    if (!/\bno-store\b/i.test(endpoint.cacheControl)) {
      throw new ToolError(`开发桥接端点 Cache-Control 不是 no-store：${endpoint.cacheControl}`)
    }
    if (!endpoint.contentType.toLowerCase().includes('application/json')) {
      throw new ToolError(`开发桥接端点 Content-Type 不是 JSON：${endpoint.contentType}`)
    }
    const payload = endpoint.payload || {}
    if (typeof payload.url !== 'string' || !payload.url.startsWith('ws://127.0.0.1:')) {
      throw new ToolError(`开发桥接端点 url 不合法：${String(payload.url)}`)
    }
    if (typeof payload.token !== 'string' || !payload.token) throw new ToolError('开发桥接端点 token 缺失')
    if (typeof payload.dataDir !== 'string' || !payload.dataDir) throw new ToolError('开发桥接端点 dataDir 缺失')
    if (normalizedPath(payload.dataDir) !== normalizedPath(dataDir)) {
      throw new ToolError(`开发桥接端点 dataDir（${payload.dataDir}）与 EUCLI_INST_DATA_DIR（${dataDir}）不同址`)
    }
    return endpoint
  })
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

function mergeFailures(target, source) {
  target.consoleErrors.push(...source.consoleErrors)
  target.pageErrors.push(...source.pageErrors)
  target.rejections.push(...source.rejections)
}

function writeReport(evidenceDir, report) {
  const target = path.join(evidenceDir, REPORT_FILE)
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`)
  return target
}

async function runInner() {
  const evidenceDir = requireDirectoryEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const dataDir = path.resolve(requireEnv('EUCLI_INST_DATA_DIR'))
  const webPort = requireEnv('EUCLI_INST_PORT_WEB')
  const session = sanitizeSessionName(`ui-light-${leaseId}`)
  const playwrightCli = resolvePlaywrightCli()
  const report = {
    ok: false,
    leaseId,
    webPort: Number(webPort),
    dataDir,
    evidenceDir,
    endpoint: null,
    viewport: VIEWPORT,
    groupName: GROUP_NAME,
    consoleErrors: [],
    pageErrors: [],
    rejections: [],
    steps: [],
    screenshot: SCREENSHOT_FILE,
  }

  const driver = createPlaywrightDriver(playwrightCli, session, evidenceDir)

  try {
    log(`内层启动：租约 ${leaseId}，端口 ${webPort}，证据目录 ${evidenceDir}`)
    const endpoint = await verifyEndpoint(webPort, dataDir)
    report.endpoint = {
      url: endpoint.payload.url,
      dataDir: endpoint.payload.dataDir,
      cacheControl: endpoint.cacheControl,
    }
    report.steps.push('endpoint-verified')
    log(`桥接端点校验通过：${endpoint.payload.url}`)

    driver.run(['open', `http://127.0.0.1:${webPort}/`])
    driver.run(['resize', String(VIEWPORT.width), String(VIEWPORT.height)])
    const viewport = driver.evaluate('() => ({ width: window.innerWidth, height: window.innerHeight })', '视口尺寸')
    if (viewport.width !== VIEWPORT.width || viewport.height !== VIEWPORT.height) {
      throw new ToolError(`视口不是 ${VIEWPORT.width}x${VIEWPORT.height}：${viewport.width}x${viewport.height}`)
    }
    driver.evaluate(INSTALL_ERROR_LISTENERS, '异常监听器')
    await driver.waitReady('主界面就绪')
    report.steps.push('main-ui-ready')
    log('主界面就绪')

    driver.run(['click', 'button[aria-label="网址"]'])
    await waitFor('网址分类加载完成', () => {
      const state = driver.evaluate(`() => ({
        pressed: document.querySelector('button[aria-label="网址"]')?.getAttribute('aria-pressed') === 'true',
        emptyTitle: document.body.textContent.includes('暂无收藏网址'),
        blockingAlert: (() => {
          const alert = Array.from(document.querySelectorAll('.MuiAlert-root')).find(element => /MuiAlert-(standard|filled)(Error|Warning)/.test(element.className))
          return alert ? (alert.textContent || '').trim() : ''
        })(),
      })`, '分类状态')
      if (state.blockingAlert) throw new ToolError(`切换分类后出现错误提示：${state.blockingAlert}`)
      return state.pressed && state.emptyTitle
    })
    report.steps.push('category-switched')
    log('已切换到网址分类')

    const editor = await waitFor('分组编辑入口可用', () => {
      const state = driver.evaluate(GROUP_EDITOR_EXPRESSION, '分组编辑入口')
      return state && !state.disabled ? state : false
    })
    driver.run(['click', `button:has-text("${editor.label}")`])
    await waitFor('分组管理弹窗打开', () => driver.evaluate('() => Boolean(document.querySelector(".MuiDialog-root"))', '分组弹窗'))
    driver.run(['click', '.MuiDialog-root button:has-text("新建")'])
    await waitFor('创建分组表单就绪', () => driver.evaluate('() => { const root = document.querySelector(".MuiDialog-root"); return Boolean(root && (root.textContent || "").includes("创建分组")) }', '创建分组表单'))
    driver.run(['fill', '.MuiDialog-root input.MuiInputBase-input', GROUP_NAME])
    driver.run(['click', '.MuiDialog-root button:has-text("保存")'])
    await waitFor('分组保存完成', () => driver.evaluate('() => !Array.from(document.querySelectorAll(".MuiDialog-root")).some(element => element.getClientRects().length > 0)', '分组弹窗关闭'), STEP_TIMEOUT_MS)
    report.steps.push('group-created')
    log(`分组已创建：${GROUP_NAME}`)

    driver.run(['click', '[aria-labelledby="folders-group-filter-label"]'])
    await waitFor('分组菜单出现新分组', () => driver.evaluate(`() => Boolean(Array.from(document.querySelectorAll('li[role="option"]')).find(element => (element.textContent || '').includes(${JSON.stringify(GROUP_NAME)})))`, '分组选项'))
    driver.run(['click', `li[role="option"]:has-text("${GROUP_NAME}")`])
    await waitFor('分组选择器选中新分组', () => driver.evaluate(`() => {
      const combobox = document.querySelector('[aria-labelledby="folders-group-filter-label"]')
      return Boolean(combobox && (combobox.textContent || '').includes(${JSON.stringify(GROUP_NAME)}))
    }`, '分组选中状态'))
    report.steps.push('group-selected')
    log('分组选择器已选中新分组')

    mergeFailures(report, collectFailures(driver.evaluate('() => window.__foldersVerify', '异常收集器')))

    driver.evaluate(`() => { window.__foldersVerifyReloadMarker = 'before-reload'; return true }`, '重载标记')
    driver.run(['reload'])
    await waitFor('页面重载完成', () => {
      const state = driver.evaluate('() => ({ marker: window.__foldersVerifyReloadMarker ?? null, readyState: document.readyState })', '重载状态')
      return state.marker === null && state.readyState === 'complete'
    })
    driver.evaluate(INSTALL_ERROR_LISTENERS, '重载后异常监听器')
    await driver.waitReady('重载后主界面就绪')
    report.steps.push('reloaded')
    log('页面已重载，异常监听器已重新安装')

    driver.run(['click', 'button[aria-label="网址"]'])
    await waitFor('重载后网址分类加载完成', () => {
      const state = driver.evaluate(`() => ({
        pressed: document.querySelector('button[aria-label="网址"]')?.getAttribute('aria-pressed') === 'true',
        emptyTitle: document.body.textContent.includes('暂无收藏网址'),
      })`, '重载后分类状态')
      return state.pressed && state.emptyTitle
    })
    driver.run(['click', '[aria-labelledby="folders-group-filter-label"]'])
    await waitFor('重载后分组菜单包含持久化分组', () => driver.evaluate(`() => Boolean(Array.from(document.querySelectorAll('li[role="option"]')).find(element => (element.textContent || '').includes(${JSON.stringify(GROUP_NAME)})))`, '重载后分组选项'))
    driver.run(['click', `li[role="option"]:has-text("${GROUP_NAME}")`])
    await waitFor('重载后分组可再次选中', () => driver.evaluate(`() => {
      const combobox = document.querySelector('[aria-labelledby="folders-group-filter-label"]')
      return Boolean(combobox && (combobox.textContent || '').includes(${JSON.stringify(GROUP_NAME)}))
    }`, '重载后分组选中状态'))
    report.steps.push('persistence-verified')
    log('刷新后分组依然存在并可选中')

    mergeFailures(report, collectFailures(driver.evaluate('() => window.__foldersVerify', '重载后异常收集器')))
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
    log('PASS：内层快检交互与持久化回环全部通过')
  } catch (error) {
    report.error = errorText(error)
    throw error
  } finally {
    driver.close()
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
  process.stderr.write(`[verify-ui-light] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
