#!/usr/bin/env node
// verify-ui-property：folders 界面级随机属性探索原子。
//
// 外层模式（默认）：在 os.tmpdir() 现场编译最新 folders-backend.exe（或复用
// --backend-exe），再通过 eucli-inst 托管 launch/eucli-inst.toml，把真实后台与
// Vite 开发服务器拉进租约隔离目录；随后核验零污染标记、租约回收、终态截图与
// 内层报告。
//
// 内层模式（--inner）：由 eucli-inst 在被测命令中执行，以纯确定性 Mulberry32
// 伪随机序列驱动无头 playwright-cli 对真实页面连续执行多步加权动作，每一步都
// 校验硬不变量。任何一步失守都会立即截取故障截图、写出含完整轨迹的失败报告
// 并打印可直接复现的命令；全部通过时留存终态截图与 ok:true 报告。
//
// 所有等待都是带上限超时的条件轮询，绝不盲目 sleep；finally 必关闭无头浏览器。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-property/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_REL = 'launch/eucli-inst.toml'
const REPRODUCE_REL = '.dev-tools/general-verification-tools/verify-ui-property/run.mjs'
const REPORT_FILE = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT_FILE = 'ui-property-final.png'
const FAILURE_SCREENSHOT_FILE = 'ui-property-failure.png'
const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const INITIAL_VIEWPORT = { width: 1280, height: 800 }
const VIEWPORT_PRESETS = [
  { width: 1280, height: 800 },
  { width: 1180, height: 760 },
  { width: 1024, height: 720 },
  { width: 1440, height: 900 },
]
const SEARCH_TEXTS = ['收藏', '示例条目', '项目', 'zzz-不存在', 'note', '工作 归档']
const NAVIGATION_KEYS = ['Escape', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
// 加权动作空间：reload_page 权重最低，避免随机序列被整页重载主导。
const ACTIONS = [
  { name: 'switch_category_tab', weight: 6 },
  { name: 'fill_search', weight: 4 },
  { name: 'clear_search', weight: 2 },
  { name: 'open_and_close_group_or_settings_dialog', weight: 4 },
  { name: 'press_navigation_key', weight: 4 },
  { name: 'resize_viewport', weight: 2 },
  { name: 'reload_page', weight: 1 },
]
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
  process.stdout.write(`[verify-ui-property] ${message}\n`)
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

function reproduceCommand(seed, steps) {
  return `node ${REPRODUCE_REL} --seed ${seed} --steps ${steps}`
}

// ---------------------------------------------------------------------------
// 确定性伪随机序列：Mulberry32，只由 seed 决定，不读取时钟或 Math.random。
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6D2B79F5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function createRandom(seed) {
  const next = mulberry32(seed)
  return {
    next,
    int(maxExclusive) {
      return Math.floor(next() * maxExclusive)
    },
    pick(list) {
      return list[this.int(list.length)]
    },
    weighted(actions) {
      const total = actions.reduce((sum, action) => sum + action.weight, 0)
      let cursor = next() * total
      for (const action of actions) {
        cursor -= action.weight
        if (cursor < 0) return action
      }
      return actions[actions.length - 1]
    },
  }
}

function parseSafeInt(raw, flag) {
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ToolError(`${flag} 需要安全非负整数，收到：${JSON.stringify(raw)}`)
  }
  return value
}

function parseArgs(argv) {
  const options = { backendExe: '', inner: false, seed: DEFAULT_SEED, steps: DEFAULT_STEPS }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--seed' || arg === '--steps' || arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new ToolError(`参数 ${arg} 缺少取值`)
      if (arg === '--seed') options.seed = parseSafeInt(value, '--seed')
      else if (arg === '--steps') {
        const steps = parseSafeInt(value, '--steps')
        if (steps < MIN_STEPS || steps > MAX_STEPS) {
          throw new ToolError(`--steps 必须在 ${MIN_STEPS}..${MAX_STEPS} 范围内，收到：${value}`)
        }
        options.steps = steps
      } else options.backendExe = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write([
        '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [--seed <safeInt>] [--steps <1..500>] [--backend-exe <path>]',
        `说明：默认种子 ${DEFAULT_SEED}、默认 ${DEFAULT_STEPS} 步；默认在系统临时目录现场编译最新 folders-backend.exe，`,
        '并由 eucli-inst 托管完整随机属性探索链路。任意一步失守都会输出最小复现种子与完整动作轨迹。',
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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folders-ui-property-backend-'))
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

function runManagedInstance(backendExe, options) {
  const args = [
    'run',
    '--repo', REPO_ROOT,
    '--manifest', MANIFEST_REL,
    '--var', `backend_exe=${backendExe}`,
    '--',
    process.execPath,
    SCRIPT_PATH,
    '--inner',
    '--seed', String(options.seed),
    '--steps', String(options.steps),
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

function assertEvidence(evidenceDir, options) {
  const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_FILE)
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  if (!fs.existsSync(screenshotPath)) throw new ToolError(`缺少终态截图：${screenshotPath}`)
  const screenshotSize = fs.statSync(screenshotPath).size
  if (screenshotSize <= 1024) throw new ToolError(`终态截图小于 1KB：${screenshotPath}（${screenshotSize} 字节）`)
  if (!fs.existsSync(reportPath)) throw new ToolError(`缺少内层报告：${reportPath}`)

  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch (error) {
    throw new ToolError(`内层报告不是合法 JSON：${errorText(error)}`)
  }
  if (report.ok !== true) throw new ToolError(`内层报告未通过：${truncate(JSON.stringify(report, null, 2))}`)
  if (report.seed !== options.seed) {
    throw new ToolError(`内层报告 seed（${report.seed}）与请求种子（${options.seed}）不一致`)
  }
  if (report.steps !== options.steps) {
    throw new ToolError(`内层报告 steps（${report.steps}）与请求步数（${options.steps}）不一致`)
  }
  if (!Array.isArray(report.trace) || report.trace.length !== options.steps) {
    throw new ToolError(`内层报告 trace 不完整：期望 ${options.steps} 条，实际 ${Array.isArray(report.trace) ? report.trace.length : '非数组'}`)
  }
  const traceComplete = report.trace.every((entry, index) => entry && entry.step === index + 1 && entry.ok === true)
  if (!traceComplete) throw new ToolError('内层报告 trace 存在缺失步骤或未通过步骤')
  log(`留证核验通过：截图 ${screenshotSize} 字节；报告 ok=true，trace ${report.trace.length} 条`)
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

    const { status, output } = await runManagedInstance(backendExe, options)
    if (status !== 0) throw new ToolError(`eucli-inst 托管运行失败（退出码 ${status}）\n复现命令：${reproduceCommand(options.seed, options.steps)}`)
    if (!output.includes('protect: clean')) throw new ToolError('eucli-inst 输出缺少 protect: clean')

    const leaseId = parseLeaseId(output)
    const evidenceDir = parseEvidenceDir(output)
    log(`租约：${leaseId}`)
    log(`证据目录：${evidenceDir}`)

    assertLeaseReclaimed(leaseId)
    const report = assertEvidence(evidenceDir, options)
    log(`PASS：界面级随机属性探索通过（seed=${report.seed}，steps=${report.steps}，webPort=${report.webPort}）`)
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
  window.__foldersUiProperty = { consoleErrors: [], pageErrors: [], rejections: [] }
  window.addEventListener('error', event => {
    const message = event && event.message ? event.message : '页面错误'
    window.__foldersUiProperty.pageErrors.push(String(message))
  })
  window.addEventListener('unhandledrejection', event => {
    const reason = event && event.reason
    window.__foldersUiProperty.rejections.push(String((reason && reason.message) || reason || '未处理的 Promise 拒绝'))
  })
  const originalError = console.error
  console.error = (...args) => {
    window.__foldersUiProperty.consoleErrors.push(args.map(item => String(item)).join(' '))
    originalError.apply(console, args)
  }
  return true
}`

const HEALTH_STATE_EXPRESSION = `() => {
  const visible = element => Boolean(element && element.getClientRects().length > 0)
  const group = document.querySelector('[aria-label="收藏类别"]')
  const search = document.querySelector('input[placeholder="按名称或路径搜索"]')
  const pressed = group ? Array.from(group.querySelectorAll('button[aria-pressed="true"]')) : []
  const blockingAlert = Array.from(document.querySelectorAll('.MuiAlert-root')).find(element => /MuiAlert-(standard|filled)(Error|Warning)/.test(element.className))
  const chips = Array.from(document.querySelectorAll('.MuiChip-root')).map(element => (element.textContent || '').trim())
  return {
    groupMounted: Boolean(group),
    groupVisible: visible(group),
    searchMounted: Boolean(search),
    searchVisible: visible(search),
    activeCount: pressed.length,
    activeLabel: pressed[0] ? (pressed[0].getAttribute('aria-label') || '') : '',
    starting: chips.includes('启动中') || chips.includes('需处理') || chips.includes('数据异常'),
    blockingAlert: blockingAlert ? (blockingAlert.textContent || '').trim() : '',
    readyState: document.readyState,
    href: location.href,
  }
}`

const ERROR_STATE_EXPRESSION = `() => {
  const state = window.__foldersUiProperty || {}
  const pick = name => Array.isArray(state[name]) ? state[name].map(item => String(item)) : []
  return { consoleErrors: pick('consoleErrors'), pageErrors: pick('pageErrors'), rejections: pick('rejections') }
}`

const SEARCH_INPUT_SELECTOR = 'input[placeholder="按名称或路径搜索"]'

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
        const state = this.evaluate(HEALTH_STATE_EXPRESSION, '界面健康状态')
        if (state.blockingAlert) throw new ToolError(`界面出现错误提示：${state.blockingAlert}`)
        if (!state.groupVisible || !state.searchVisible || state.starting) return false
        if (state.activeCount !== 1) return false
        return state
      }, UI_READY_TIMEOUT_MS)
    },
    hasVisibleDialog() {
      return this.evaluate('() => Array.from(document.querySelectorAll(".MuiDialog-root")).some(element => element.getClientRects().length > 0)', '弹窗可见性')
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

function readFailures(driver) {
  const value = driver.evaluate(ERROR_STATE_EXPRESSION, '页面异常计数')
  const pick = name => Array.isArray(value[name]) ? value[name].map(item => String(item)) : []
  return {
    consoleErrors: pick('consoleErrors'),
    pageErrors: pick('pageErrors'),
    rejections: pick('rejections'),
  }
}

function assertNoPageErrors(failures) {
  if (!failures.consoleErrors.length && !failures.pageErrors.length && !failures.rejections.length) return
  throw new ToolError([
    `控制台错误 ${failures.consoleErrors.length} 条`,
    `页面未捕获异常 ${failures.pageErrors.length} 条`,
    `未处理 Promise 拒绝 ${failures.rejections.length} 条`,
    ...failures.consoleErrors,
    ...failures.pageErrors,
    ...failures.rejections,
  ].join('\n'))
}

function assertHealthyState(state) {
  if (!state.groupMounted || !state.groupVisible) throw new ToolError('收藏类别切换组未健康挂载')
  if (!state.searchMounted || !state.searchVisible) throw new ToolError('搜索框未健康挂载')
  if (state.activeCount !== 1) throw new ToolError(`激活类别数量应为 1，实际 ${state.activeCount}`)
  if (state.blockingAlert) throw new ToolError(`出现错误提示横幅：${state.blockingAlert}`)
  if (state.starting) throw new ToolError('界面仍处于启动或异常状态，未恢复就绪')
  if (state.readyState !== 'complete') throw new ToolError(`页面 readyState 非 complete：${state.readyState}`)
}

function verifyStep(driver) {
  const health = driver.evaluate(HEALTH_STATE_EXPRESSION, '界面健康状态')
  assertHealthyState(health)
  const failures = readFailures(driver)
  assertNoPageErrors(failures)
  return { health, failures }
}

function jsonString(value) {
  return JSON.stringify(value)
}

async function switchCategoryTab(driver, random) {
  const labels = driver.evaluate(
    `() => Array.from(document.querySelectorAll('[aria-label="收藏类别"] button[aria-label]')).map(element => element.getAttribute('aria-label') || '').filter(Boolean)`,
    '类别标签列表',
  )
  if (!labels.length) throw new ToolError('未找到收藏类别切换按钮')
  const label = random.pick(labels)
  driver.run(['click', `[aria-label="收藏类别"] button[aria-label=${jsonString(label)}]`])
  await waitFor(`类别「${label}」激活`, () => {
    const state = driver.evaluate(HEALTH_STATE_EXPRESSION, '类别激活状态')
    return state.activeCount === 1 && state.activeLabel === label && !state.starting
  })
  return `切换到类别「${label}」`
}

async function fillSearch(driver, random) {
  const text = random.pick(SEARCH_TEXTS)
  driver.run(['fill', SEARCH_INPUT_SELECTOR, text])
  await waitFor(`搜索框写入「${text}」`, () => {
    const value = driver.evaluate(
      `() => { const input = document.querySelector(${jsonString(SEARCH_INPUT_SELECTOR)}); return input ? input.value : null }`,
      '搜索框取值',
    )
    return value === text
  })
  return `搜索框写入「${text}」`
}

async function clearSearch(driver) {
  driver.run(['fill', SEARCH_INPUT_SELECTOR, ''])
  await waitFor('搜索框清空', () => {
    const value = driver.evaluate(
      `() => { const input = document.querySelector(${jsonString(SEARCH_INPUT_SELECTOR)}); return input ? input.value : null }`,
      '搜索框取值',
    )
    return value === ''
  })
  return '清空搜索框'
}

async function openAndCloseDialog(driver, random) {
  const groupButtonLabel = driver.evaluate(
    `() => {
      const labels = ['新分组', '编辑分组']
      const button = Array.from(document.querySelectorAll('button')).find(element => labels.includes((element.textContent || '').trim()) && !element.disabled)
      return button ? (button.textContent || '').trim() : null
    }`,
    '分组编辑入口',
  )
  const useGroupDialog = Boolean(groupButtonLabel) && random.next() < 0.5
  const triggerLabel = useGroupDialog ? groupButtonLabel : '设置'
  const expectedTitle = useGroupDialog ? /^(创建分组|编辑分组)$/ : /^设置$/

  driver.run(['click', `button:has-text(${jsonString(triggerLabel)})`])
  const title = await waitFor('目标弹窗打开', () => {
    const currentTitle = driver.evaluate(
      `() => {
        const dialog = Array.from(document.querySelectorAll('.MuiDialog-root')).find(element => element.getClientRects().length > 0)
        if (!dialog) return ''
        const heading = dialog.querySelector('h2, h3')
        return heading ? (heading.textContent || '').trim() : ''
      }`,
      '弹窗标题',
    )
    return expectedTitle.test(currentTitle) ? currentTitle : false
  })
  driver.run(['press', 'Escape'])
  await waitFor('目标弹窗关闭', () => !driver.hasVisibleDialog())
  return `打开并关闭「${title}」弹窗`
}

async function pressNavigationKey(driver, random) {
  const key = random.pick(NAVIGATION_KEYS)
  driver.run(['press', key])
  return `按下导航键 ${key}`
}

async function resizeViewport(driver, random) {
  const preset = random.pick(VIEWPORT_PRESETS)
  driver.run(['resize', String(preset.width), String(preset.height)])
  await waitFor(`视口调整为 ${preset.width}x${preset.height}`, () => {
    const viewport = driver.evaluate('() => ({ width: window.innerWidth, height: window.innerHeight })', '视口尺寸')
    return viewport.width === preset.width && viewport.height === preset.height
  })
  return `视口调整为 ${preset.width}x${preset.height}`
}

async function reloadPage(driver) {
  const before = readFailures(driver)
  assertNoPageErrors(before)

  driver.evaluate('() => { window.__foldersUiPropertyReloadMarker = "pending"; return true }', '重载标记')
  driver.run(['reload'])
  await waitFor('页面重载完成', () => {
    const state = driver.evaluate(
      '() => ({ marker: window.__foldersUiPropertyReloadMarker ?? null, readyState: document.readyState })',
      '重载状态',
    )
    return state.marker === null && state.readyState === 'complete'
  }, UI_READY_TIMEOUT_MS)

  driver.evaluate(INSTALL_ERROR_LISTENERS, '重载后异常监听器')
  await driver.waitReady('重载后界面就绪')
  return '页面重载并恢复就绪'
}

const ACTION_EXECUTORS = {
  switch_category_tab: switchCategoryTab,
  fill_search: fillSearch,
  clear_search: clearSearch,
  open_and_close_group_or_settings_dialog: openAndCloseDialog,
  press_navigation_key: pressNavigationKey,
  resize_viewport: resizeViewport,
  reload_page: reloadPage,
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

async function runInner(options) {
  const evidenceDir = requireDirectoryEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const dataDir = path.resolve(requireEnv('EUCLI_INST_DATA_DIR'))
  const webPort = requireEnv('EUCLI_INST_PORT_WEB')
  const session = sanitizeSessionName(`ui-property-${leaseId}`)
  const playwrightCli = resolvePlaywrightCli()
  const random = createRandom(options.seed)
  const report = {
    ok: false,
    seed: options.seed,
    steps: options.steps,
    leaseId,
    webPort: Number(webPort),
    dataDir,
    evidenceDir,
    actionSpace: ACTIONS.map(action => ({ name: action.name, weight: action.weight })),
    reproduceCommand: reproduceCommand(options.seed, options.steps),
    trace: [],
    consoleErrors: [],
    pageErrors: [],
    rejections: [],
  }

  const driver = createPlaywrightDriver(playwrightCli, session, evidenceDir)

  try {
    log(`内层启动：租约 ${leaseId}，seed=${options.seed}，steps=${options.steps}，证据目录 ${evidenceDir}`)
    driver.run(['open', `http://127.0.0.1:${webPort}/`])
    driver.run(['resize', String(INITIAL_VIEWPORT.width), String(INITIAL_VIEWPORT.height)])
    const viewport = driver.evaluate('() => ({ width: window.innerWidth, height: window.innerHeight })', '初始视口尺寸')
    if (viewport.width !== INITIAL_VIEWPORT.width || viewport.height !== INITIAL_VIEWPORT.height) {
      throw new ToolError(`初始视口不是 ${INITIAL_VIEWPORT.width}x${INITIAL_VIEWPORT.height}：${viewport.width}x${viewport.height}`)
    }
    driver.evaluate(INSTALL_ERROR_LISTENERS, '异常监听器')
    await driver.waitReady('主界面就绪')
    log('主界面就绪，开始随机属性探索')

    for (let step = 1; step <= options.steps; step += 1) {
      const action = random.weighted(ACTIONS)
      let detail = ''
      try {
        detail = await ACTION_EXECUTORS[action.name](driver, random)
        const { health, failures } = verifyStep(driver)
        mergeFailures(report, failures)
        report.trace.push({
          step,
          action: action.name,
          detail,
          ok: true,
          activeCategory: health.activeLabel,
          invariants: {
            groupVisible: health.groupVisible,
            searchVisible: health.searchVisible,
            activeCategoryCount: health.activeCount,
            blockingAlert: health.blockingAlert,
            consoleErrors: failures.consoleErrors.length,
            pageErrors: failures.pageErrors.length,
            rejections: failures.rejections.length,
          },
        })
        log(`步骤 ${step}/${options.steps} 通过：${action.name}（${detail}）`)
      } catch (error) {
        report.trace.push({ step, action: action.name, detail, ok: false, error: errorText(error) })
        report.failedStep = step
        throw error
      }
    }

    report.screenshot = FINAL_SCREENSHOT_FILE
    report.screenshotBytes = driver.screenshot(FINAL_SCREENSHOT_FILE)
    report.ok = true
    log(`PASS：${options.steps} 步随机属性探索全部通过（seed=${options.seed}）`)
  } catch (error) {
    report.ok = false
    report.error = errorText(error)
    try {
      report.failureScreenshot = FAILURE_SCREENSHOT_FILE
      report.failureScreenshotBytes = driver.screenshot(FAILURE_SCREENSHOT_FILE)
    } catch (screenshotError) {
      report.failureScreenshotError = errorText(screenshotError)
    }
    process.stderr.write(`[verify-ui-property] 失败：${errorText(error)}\n`)
    process.stderr.write(`[verify-ui-property] 复现命令：${reproduceCommand(options.seed, options.steps)}\n`)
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
    await runInner(options)
    return
  }
  await runOuter(options)
}

main().catch(error => {
  process.stderr.write(`[verify-ui-property] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
