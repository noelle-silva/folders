#!/usr/bin/env node
// verify-testdata：folders 测试数据生成器端到端验收原子。
//
// 场景 A：在 eucli-inst 命名租约内用 eucli-testdata 灌入 showcase 预设，
// 再以 --append --topics custom-inject 追加定向标记；通过 eucli-inst up 拉起
// 真实轻量托管实例（真实编译的 folders-backend.exe 与 Vite 开发服务器），
// 经真实 WebSocket RPC 逐项核验分类、分组、条目、容器、聚合视图、壁纸与图标。
// 最后断言 down 的 protectReport.clean、租约释放与源工作区零污染。
//
// 场景 B：用冻结异常样本对真实侧车做反证：future-version 启动必须显式拒绝，
// corrupt-data / corrupt-migrations 必须显式报错且不静默覆盖损坏字节；
// 最后验证 eucli-testdata clean 的安全回收与非生成器目录拒绝。
//
// 协议对齐 backend-go/rpc_protocol.go：请求帧 { id, type: "request", method, params }，
// 响应帧 { id, type: "response", ok, result?, error? }。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，所有租约与临时目录在 finally 中回收。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DATA_FILE, CONCRETE_CATEGORY_IDS } from '../../eucli-testdata/engine/data-io.mjs'
import { stableStringify } from '../../eucli-testdata/engine/validation.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const MANIFEST_REL = 'launch/eucli-inst.toml'

const IS_WINDOWS = process.platform === 'win32'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const E2E_MARKER = 'verified-ok'
const INJECT_GROUP_ID = 'e2e-marker-group'
const INJECT_ITEM_ID = 'e2e-marker-item'
const INJECT_SPEC = {
  groups: [{ categoryId: 'folder', id: INJECT_GROUP_ID, name: '端到端标记分组' }],
  items: [
    {
      categoryId: 'folder',
      id: INJECT_ITEM_ID,
      name: `端到端标记条目-${E2E_MARKER}`,
      target: { kind: 'folder', path: 'placeholder/e2e-marker' },
      groupId: INJECT_GROUP_ID,
      pageOrder: 999,
      layout: { x: 60, y: 60 },
    },
  ],
  allView: [{ categoryId: 'folder', itemId: INJECT_ITEM_ID, layout: { x: 70, y: 70 } }],
}

const WALLPAPER_ASSET_PATTERN = /^wallpapers\/[0-9a-f]{40}\.png$/u
const ICON_FILE_PATTERN = /^[0-9a-f]{40}\.png$/u

const BACKEND_BUILD_TIMEOUT_MS = 180000
const INST_UP_TIMEOUT_MS = 180000
const INST_DOWN_TIMEOUT_MS = 60000
const INST_COMMAND_TIMEOUT_MS = 60000
const SIDECAR_EXIT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_TIMEOUT_MS = 20000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 15000
const POLL_INTERVAL_MS = 250
const STOP_CHILD_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// JSON 字段顺序由 Go 结构体决定，比较时必须忽略键序、只比较语义。
function sameJson(left, right) {
  return stableStringify(left) === stableStringify(right)
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120000 })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, {
    timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
  })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

export function assertHealthPayload(result, expected) {
  assert(isPlainObject(result), 'collections.health 结果不是对象')
  assert(result.ok === true, `collections.health ok 应为 true，实际 ${String(result.ok)}`)
  assert(typeof result.dataDir === 'string' && result.dataDir !== '', 'collections.health dataDir 为空')
  assert(isPlainObject(result.data), 'collections.health data 不是对象')
  assert(result.data.ok === true, `collections.health data.ok 应为 true，实际 ${String(result.data.ok)}`)
  assert(
    result.data.schemaVersion === expected.dataSchemaVersion,
    `collections.health schemaVersion 应为 ${expected.dataSchemaVersion}，实际 ${String(result.data.schemaVersion)}`,
  )
  assert(
    result.data.dataVersion === expected.dataVersion,
    `collections.health dataVersion 应为 ${expected.dataVersion}，实际 ${String(result.data.dataVersion)}`,
  )
  return {
    dataDir: result.dataDir,
    schemaVersion: result.data.schemaVersion,
    dataVersion: result.data.dataVersion,
  }
}

function assertItemVector(items, categoryId, label) {
  assert(Array.isArray(items), `${label}.items 不是数组`)
  for (const item of items) {
    assert(isPlainObject(item), `${label} 含非对象条目`)
    assert(typeof item.id === 'string' && item.id !== '', `${label} 条目缺少 id`)
    assert(isPlainObject(item.target), `${label} 条目 ${item.id} 缺少 target`)
    assert(
      item.target.kind === categoryId,
      `${label} 条目 ${item.id} 的 target.kind 应为 ${categoryId}，实际 ${String(item.target.kind)}`,
    )
    assert(isPlainObject(item.layout) || item.containerId !== undefined, `${label} 条目 ${item.id} 缺少布局信息`)
  }
}

// 真实侧车读回的视图必须与生成器落盘的分类工作区逐字段一致。
export function assertCategoryMatchesFixture(view, fixtureCategory, expected) {
  assert(isPlainObject(view), 'collections.category.get 结果不是对象')
  assert(view.id === fixtureCategory.id, `分类 id 不一致：${String(view.id)} ≠ ${fixtureCategory.id}`)
  assert(view.schemaVersion === expected.dataSchemaVersion, '分类视图 schemaVersion 与生成数据不一致')
  assert(view.dataVersion === expected.dataVersion, '分类视图 dataVersion 与生成数据不一致')
  assert(sameJson(view.groups, fixtureCategory.groups), `分类 ${view.id} 的 groups 与生成数据不一致`)
  assert(sameJson(view.items, fixtureCategory.items), `分类 ${view.id} 的 items 与生成数据不一致`)
  assert(sameJson(view.containers, fixtureCategory.containers), `分类 ${view.id} 的 containers 与生成数据不一致`)
  assert(sameJson(view.desktop, fixtureCategory.desktop), `分类 ${view.id} 的 desktop 与生成数据不一致`)
  assertItemVector(view.items, view.id, `分类 ${view.id}`)
  return {
    categoryId: view.id,
    groups: view.groups.length,
    items: view.items.length,
    containers: view.containers.length,
  }
}

export function assertAllViewMatchesFixture(view, doc, expected) {
  assert(isPlainObject(view), '聚合视图结果不是对象')
  assert(view.id === 'all', `聚合视图 id 应为 all，实际 ${String(view.id)}`)
  assert(view.schemaVersion === expected.dataSchemaVersion, '聚合视图 schemaVersion 与生成数据不一致')
  assert(view.dataVersion === expected.dataVersion, '聚合视图 dataVersion 与生成数据不一致')
  assert(Array.isArray(view.items), '聚合视图 items 不是数组')
  assert(
    view.items.length === doc.allView.items.length,
    `聚合视图条目数应为 ${doc.allView.items.length}，实际 ${view.items.length}`,
  )
  const expectedRefs = new Map(
    doc.allView.items.map((item) => [`${item.categoryId}:${item.itemId}`, item]),
  )
  for (const item of view.items) {
    const key = `${item.sourceCategoryId}:${item.sourceItemId}`
    const ref = expectedRefs.get(key)
    assert(ref !== undefined, `聚合视图包含未知来源条目：${key}`)
    assert(
      item.pageOrder === ref.pageOrder,
      `聚合视图条目 ${key} 的 pageOrder 不一致：${item.pageOrder} ≠ ${ref.pageOrder}`,
    )
    assert(sameJson(item.layout, ref.layout), `聚合视图条目 ${key} 的 layout 不一致`)
    assert(CONCRETE_CATEGORY_IDS.includes(item.sourceCategoryId), `聚合视图条目来源分类非法：${key}`)
  }
  assert(sameJson(view.desktop, doc.allView.desktop), '聚合视图 desktop 与生成数据不一致')
  return { allViewItems: view.items.length }
}

export function assertMarkerPresent(view) {
  assert(
    view.groups.some((group) => group.id === INJECT_GROUP_ID),
    `custom-inject 分组未出现在真实侧车视图中：${INJECT_GROUP_ID}`,
  )
  const marker = view.items.find((item) => item.id === INJECT_ITEM_ID)
  assert(marker !== undefined, `custom-inject 条目未出现在真实侧车视图中：${INJECT_ITEM_ID}`)
  assert(
    marker.name.includes(E2E_MARKER),
    `custom-inject 条目标记丢失：${String(marker.name)}`,
  )
  assert(marker.groupId === INJECT_GROUP_ID, 'custom-inject 条目未落入注入分组')
  return { groupId: INJECT_GROUP_ID, itemId: INJECT_ITEM_ID, name: marker.name }
}

export function assertWallpaperDeckPayload(deck, doc) {
  assert(isPlainObject(deck), 'collections.desktop.wallpaper.deck 结果不是对象')
  assert(deck.schemaVersion === doc.schemaVersion, '壁纸 deck schemaVersion 与数据文件不一致')
  assert(deck.dataVersion === doc.dataVersion, '壁纸 deck dataVersion 与数据文件不一致')
  assert(Array.isArray(deck.categories), '壁纸 deck categories 不是数组')
  assert(
    deck.categories.length === doc.categoryOrder.length,
    `壁纸 deck 分类数应为 ${doc.categoryOrder.length}，实际 ${deck.categories.length}`,
  )

  const categoryById = new Map(doc.categories.map((category) => [category.id, category]))
  const assetIds = []
  for (const [index, entry] of deck.categories.entries()) {
    assert(entry.categoryId === doc.categoryOrder[index], `壁纸 deck 分类顺序错误：${String(entry.categoryId)}`)
    const wallpaper =
      entry.categoryId === 'all'
        ? doc.allView.desktop.wallpaper
        : categoryById.get(entry.categoryId)?.desktop.wallpaper
    assert(wallpaper !== undefined && wallpaper !== null, `壁纸 deck 缺少分类壁纸：${entry.categoryId}`)
    assert(
      sameJson(entry.wallpaper, wallpaper),
      `壁纸 deck 分类 ${entry.categoryId} 的 wallpaper 与生成数据不一致`,
    )
    assert(Array.isArray(entry.wallpaper.presets) && entry.wallpaper.presets.length > 0, '壁纸预设为空')
    assert(
      entry.wallpaper.presets.some((preset) => preset.id === entry.wallpaper.activeId),
      `壁纸 activeId 不在预设中：${String(entry.wallpaper.activeId)}`,
    )
    for (const preset of entry.wallpaper.presets) {
      assert(
        typeof preset.assetId === 'string' && WALLPAPER_ASSET_PATTERN.test(preset.assetId),
        `壁纸素材 ID 不合法：${String(preset.assetId)}`,
      )
      assert(
        typeof preset.view?.x === 'number' &&
          preset.view.x >= 0 &&
          preset.view.x <= 100 &&
          typeof preset.view?.y === 'number' &&
          preset.view.y >= 0 &&
          preset.view.y <= 100 &&
          typeof preset.view?.scale === 'number' &&
          preset.view.scale >= 1 &&
          preset.view.scale <= 4,
        `壁纸视图参数不合法：${preset.id}`,
      )
      assetIds.push(preset.assetId)
    }
  }
  return { categoryIds: deck.categories.map((entry) => entry.categoryId), assetIds: [...new Set(assetIds)].sort() }
}

export function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

export function assertAssetPngFiles(dataDir, wallpaperAssetIds) {
  const wallpaperDir = path.join(dataDir, 'assets', 'wallpapers')
  const iconDir = path.join(dataDir, 'assets', 'icons')
  assert(fs.existsSync(wallpaperDir), `壁纸素材目录不存在：${wallpaperDir}`)
  assert(fs.existsSync(iconDir), `图标素材目录不存在：${iconDir}`)

  for (const assetId of wallpaperAssetIds) {
    const filePath = path.join(dataDir, 'assets', ...assetId.split('/'))
    assert(fs.existsSync(filePath), `壁纸素材文件不存在：${assetId}`)
    assert(isPngBuffer(fs.readFileSync(filePath)), `壁纸素材不是合法 PNG：${assetId}`)
  }

  const iconFiles = fs.readdirSync(iconDir).filter((name) => name.toLowerCase().endsWith('.png')).sort()
  assert(iconFiles.length > 0, '图标素材目录为空')
  for (const fileName of iconFiles) {
    assert(ICON_FILE_PATTERN.test(fileName), `图标素材文件名不符合真实侧车约束：${fileName}`)
    assert(isPngBuffer(fs.readFileSync(path.join(iconDir, fileName))), `图标素材不是合法 PNG：${fileName}`)
  }
  return { wallpaperFiles: wallpaperAssetIds.length, iconFiles: iconFiles.length }
}

// ---------------------------------------------------------------------------
// 侧车真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + 轻量托管实例 + 真实本地侧车 IPC
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST_REL,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'up',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST_REL,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  const data = run.payload?.data
  const report = data?.protectReport
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

function assertLeaseAbsent(leaseName, leaseId) {
  const data = expectInstSuccess(['ls', '--json'], '租约列表查询')
  const leases = Array.isArray(data) ? data : []
  const stillActive = leases.some(
    (lease) => String(lease?.leaseId || '') === leaseId || String(lease?.name || '') === leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${leaseName}（${leaseId}）`)
  return { activeLeases: leases.length }
}

function generateManagedFixtures(dataDir) {
  const preset = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--json'],
    'showcase 批次生成',
  )
  assert(preset.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(preset.topics), 'showcase 批次缺少 topics')
  assert(preset.topics.includes('collections-showcase'), 'showcase 未展开 collections-showcase 主题')

  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify(INJECT_SPEC),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')

  const doc = JSON.parse(fs.readFileSync(path.join(dataDir, DATA_FILE), 'utf8'))
  return {
    expected: { dataSchemaVersion: preset.dataSchemaVersion, dataVersion: preset.dataVersion },
    presetCounts: preset.counts['collections-showcase'],
    injectCounts: append.counts['custom-inject'],
    doc,
  }
}

async function waitForDevEndpoint(port, expectedDataDir) {
  const endpointUrl = `http://127.0.0.1:${port}/__folders_dev_endpoint`
  return pollUntil(
    'dev-web 开发桥接端点',
    async () => {
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(
        cacheControl.toLowerCase().includes('no-store'),
        `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`,
      )
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

function assertFixtureCounts(doc, presetCounts, injectCounts) {
  const concrete = CONCRETE_CATEGORY_IDS.map((categoryId) => doc.categories.find((item) => item.id === categoryId))
  const groupTotal = concrete.reduce(
    (sum, category) => sum + category.groups.filter((group) => group.id !== 'default').length,
    0,
  )
  const containerTotal = concrete.reduce((sum, category) => sum + category.containers.length, 0)
  const itemTotal = concrete.reduce((sum, category) => sum + category.items.length, 0)
  assert(
    groupTotal === presetCounts.groups + injectCounts.groups,
    `分类分组总数 ${groupTotal} 与主题计数 ${presetCounts.groups + injectCounts.groups} 不一致`,
  )
  assert(
    containerTotal === presetCounts.containers + 0,
    `分类容器总数 ${containerTotal} 与主题计数 ${presetCounts.containers} 不一致`,
  )
  assert(
    itemTotal === presetCounts.items + injectCounts.items,
    `分类条目总数 ${itemTotal} 与主题计数 ${presetCounts.items + injectCounts.items} 不一致`,
  )
  assert(
    doc.allView.items.length === presetCounts.allViewItems + injectCounts.allView,
    `聚合视图条目数 ${doc.allView.items.length} 与主题计数不一致`,
  )
  return {
    groups: groupTotal,
    containers: containerTotal,
    items: itemTotal,
    allViewItems: doc.allView.items.length,
  }
}

async function verifySidecarRpc(endpoint, fixtures) {
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'collections.health', {}, 'collections.health')
    recordCheck('collections.health', assertHealthPayload(health, fixtures.expected))

    const views = {}
    for (const categoryId of CONCRETE_CATEGORY_IDS) {
      const view = await requestOk(
        rpc,
        'collections.category.get',
        { categoryId },
        `collections.category.get(${categoryId})`,
      )
      const fixtureCategory = fixtures.doc.categories.find((item) => item.id === categoryId)
      recordCheck(
        `category:${categoryId}`,
        assertCategoryMatchesFixture(view, fixtureCategory, fixtures.expected),
      )
      views[categoryId] = view
    }

    const allView = await requestOk(
      rpc,
      'collections.category.get',
      { categoryId: 'all' },
      'collections.category.get(all)',
    )
    recordCheck('category:all', assertAllViewMatchesFixture(allView, fixtures.doc, fixtures.expected))
    recordCheck('custom-inject-marker', assertMarkerPresent(views.folder))
    recordCheck('fixture-counts', assertFixtureCounts(fixtures.doc, fixtures.presetCounts, fixtures.injectCounts))

    const deck = await requestOk(
      rpc,
      'collections.desktop.wallpaper.deck',
      {},
      'collections.desktop.wallpaper.deck',
    )
    const deckSummary = assertWallpaperDeckPayload(deck, fixtures.doc)
    recordCheck('wallpaper-deck', { categoryIds: deckSummary.categoryIds, assetIds: deckSummary.assetIds.length })
    recordCheck('asset-png', assertAssetPngFiles(endpoint.dataDir, deckSummary.assetIds))
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    recordCheck('lease-acquire', { leaseId: lease.leaseId, leaseName })

    const fixtures = generateManagedFixtures(lease.dirs.data)
    recordCheck('generate-fixtures', {
      dataVersion: fixtures.expected.dataVersion,
      presetTopics: fixtures.presetCounts,
      injectCounts: fixtures.injectCounts,
    })

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, fixtures)

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const remaining = assertLeaseAbsent(leaseName, released.leaseId)
    recordCheck('lease-list', remaining)
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function sidecarEnvironment(dataDir, token) {
  return {
    ...process.env,
    FW_APP_SESSION_TOKEN: token,
    FW_APP_DATA_DIR: dataDir,
  }
}

function runRejectedSidecar(backendExe, dataDir, label, patterns, watchedFiles) {
  const before = new Map(
    watchedFiles.map((fileName) => [fileName, fs.readFileSync(path.join(dataDir, fileName))]),
  )
  const token = crypto.randomBytes(32).toString('hex')
  const result = spawnSync(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`${label} 侧车无法执行：${errorText(result.error)}`)
  const stderr = String(result.stderr || '')
  assert(
    result.status !== 0 && result.status !== null,
    `${label} 侧车应显式失败，实际退出码 ${result.status ?? 'null'}`,
  )
  for (const pattern of patterns) {
    assert(pattern.test(stderr), `${label} 侧车 stderr 未匹配 ${String(pattern)}：${compactOutput(stderr)}`)
  }
  for (const [fileName, originalBytes] of before) {
    const afterBytes = fs.readFileSync(path.join(dataDir, fileName))
    assert(afterBytes.equals(originalBytes), `${label} 的 ${fileName} 被侧车静默覆盖`)
  }
  return { status: result.status, errorLine: compactOutput(stderr, 300) }
}

function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of ['future-version', 'corrupt-data', 'corrupt-migrations']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: generated.counts?.['corrupt-and-legacy']?.variants,
  })

  const future = runRejectedSidecar(
    backendExe,
    path.join(outDir, 'future-version'),
    'future-version',
    [/newer than supported version/u, /999/u],
    [DATA_FILE, '_meta.json'],
  )
  recordCheck('future-version-rejected', future)

  const corruptData = runRejectedSidecar(
    backendExe,
    path.join(outDir, 'corrupt-data'),
    'corrupt-data',
    [/parse folders data for migration failed/u],
    [DATA_FILE],
  )
  recordCheck('corrupt-data-rejected', corruptData)

  const corruptMigrations = runRejectedSidecar(
    backendExe,
    path.join(outDir, 'corrupt-migrations'),
    'corrupt-migrations',
    [/parse folders migration ledger failed/u],
    ['_migrations.json'],
  )
  recordCheck('corrupt-migrations-rejected', corruptMigrations)

  const plainDir = path.join(tempRoot, 'plain-dir')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(keepPath, 'keep')
  const rejectedClean = runProcess(
    process.execPath,
    [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'],
    { timeoutMs: 120000 },
  )
  assert(rejectedClean.status === 1, `非生成器目录 clean 应以 1 退出，实际 ${rejectedClean.status ?? 'null'}`)
  const rejectedPayload = parseJsonOutput(rejectedClean.stderr, '非生成器目录 clean 错误输出')
  assert(rejectedPayload.ok === false, '非生成器目录 clean 未返回结构化错误')
  assert(/本工具清单/u.test(String(rejectedPayload.error)), '非生成器目录 clean 未明确报告清单缺失')
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录中的文件被改动')
  recordCheck('clean-rejected', { outDir: plainDir })

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eucli-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = IS_WINDOWS ? 'folders-backend.exe' : 'folders-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
