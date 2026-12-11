import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertNonEmptyString,
  assertNonNegativeInteger,
  assertPlainObject,
  assertPositiveInteger,
  isNonEmptyString,
  isPlainObject,
  stableStringify,
} from './validation.mjs'

// 文件名与结构以 backend-go/main.go 与 backend-go/migration_runner.go 为准。
export const DATA_FILE = 'data.json'
export const META_FILE = '_meta.json'
export const MIGRATIONS_FILE = '_migrations.json'
export const ASSETS_DIR = 'assets'
export const ICON_ASSETS_DIR = 'icons'
export const WALLPAPER_ASSETS_DIR = 'wallpapers'

// 迁移账本格式版本是 migration_runner.go 的固定契约，与数据版本相互独立。
export const MIGRATIONS_SCHEMA_VERSION = 1
export const VIEW_CATEGORY_ORDER = Object.freeze(['all', 'folder', 'url', 'file'])
export const CONCRETE_CATEGORY_IDS = Object.freeze(['folder', 'url', 'file'])
export const DEFAULT_GROUP_ID = 'default'
export const DEFAULT_ICON_LAYOUT = Object.freeze({ rowGap: 0, columnGap: 0, iconScale: 0.75 })
export const MAX_LAYOUT_COORD = 2000
export const MIN_ICON_SCALE = 0.75
export const MAX_ICON_SCALE = 1.35
export const MAX_ICON_GAP = 64
export const MAX_GROUP_NAME_LENGTH = 40
export const MAX_NAME_LENGTH = 80

// backend-go/main.go 的 isSupportedIconColor 白名单。
export const ICON_COLORS = Object.freeze([
  '#8FA99B',
  '#8FA6B8',
  '#A79AB4',
  '#B7A38C',
  '#A9A18E',
  '#9AA38F',
  '#A08F8F',
  '#8F9FA3',
])

const GROUP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u
const RECORD_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const WALLPAPER_ASSET_PATTERN = /^wallpapers\/[0-9a-f]{40}\.png$/u
const ICON_ASSET_PATTERN = /^icons\/[0-9a-f]{40}\.png$/u
const WINDOWS_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/u

function assertRecordId(value, label) {
  if (typeof value !== 'string' || !RECORD_ID_PATTERN.test(value)) {
    throw new TestDataError(`${label} 必须由小写字母、数字、下划线或连字符组成且不超过 64 字符`)
  }
}

export function defaultIconLayout() {
  return { ...DEFAULT_ICON_LAYOUT }
}

// 规范化默认数据：三个必备分类、聚合视图与 UI 状态全部就位，
// 与 backend-go/main.go 的 defaultCollectionsDoc 语义一致。
export function createDefaultDataDoc({ dataSchemaVersion, dataVersion, updatedAt }) {
  assertPositiveInteger(dataSchemaVersion, 'dataSchemaVersion')
  assertPositiveInteger(dataVersion, 'dataVersion')
  assertNonEmptyString(updatedAt, 'updatedAt')

  const categories = CONCRETE_CATEGORY_IDS.map((categoryId) => ({
    id: categoryId,
    groups: [{ id: DEFAULT_GROUP_ID, name: '默认' }],
    items: [],
    containers: [],
    desktop: { iconLayout: defaultIconLayout() },
  }))

  return {
    schemaVersion: dataSchemaVersion,
    dataVersion,
    activeCategoryId: 'folder',
    categoryOrder: [...VIEW_CATEGORY_ORDER],
    categories,
    allView: { items: [], desktop: { iconLayout: defaultIconLayout() } },
    uiState: {
      activeCategoryId: 'all',
      groupIdByCategory: {
        all: DEFAULT_GROUP_ID,
        folder: DEFAULT_GROUP_ID,
        url: DEFAULT_GROUP_ID,
        file: DEFAULT_GROUP_ID,
      },
    },
    updatedAt,
  }
}

export function readJsonObjectFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new TestDataError(`缺少${label}：${filePath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new TestDataError(`${label}不是合法 JSON：${filePath}`, { cause: error })
  }
  assertPlainObject(parsed, label)
  return parsed
}

export function readDataDoc(outDir, expected) {
  const filePath = path.join(outDir, DATA_FILE)
  const doc = readJsonObjectFile(filePath, '数据文件')
  assertDataDocContract(doc, expected)
  return doc
}

export function writeDataDoc(outDir, doc) {
  assertPlainObject(doc, '数据文件')
  writeJsonAtomic(path.join(outDir, DATA_FILE), doc)
  return doc
}

export function writeMetaFile(outDir, { dataSchemaVersion, dataVersion, updatedAt }) {
  assertPositiveInteger(dataSchemaVersion, 'dataSchemaVersion')
  assertPositiveInteger(dataVersion, 'dataVersion')
  assertNonEmptyString(updatedAt, 'updatedAt')
  writeJsonAtomic(path.join(outDir, META_FILE), {
    schemaVersion: dataSchemaVersion,
    dataVersion,
    updatedAt,
  })
}

export function writeMigrationsFile(outDir, { updatedAtMs }) {
  assertNonNegativeInteger(updatedAtMs, '迁移账本 updatedAt')
  writeJsonAtomic(path.join(outDir, MIGRATIONS_FILE), {
    schemaVersion: MIGRATIONS_SCHEMA_VERSION,
    updatedAt: updatedAtMs,
    applied: [],
  })
}

// 复用既有基底时的契约核验：版本必须与当前源码完全一致。
export function assertDataDocContract(doc, expected) {
  if (expected === undefined) return doc
  assertPlainObject(doc, '数据文件')
  if (doc.schemaVersion !== expected.dataSchemaVersion) {
    throw new TestDataError(
      `数据文件 schemaVersion=${String(doc.schemaVersion)} 与当前仓库 ` +
        `dataSchemaVersion=${expected.dataSchemaVersion} 不一致，拒绝 --append`,
    )
  }
  if (doc.dataVersion !== expected.dataVersion) {
    throw new TestDataError(
      `数据文件 dataVersion=${String(doc.dataVersion)} 与当前仓库 ` +
        `dataVersion=${expected.dataVersion} 不一致，拒绝 --append`,
    )
  }
  return doc
}

export function findCategory(doc, categoryId) {
  if (!CONCRETE_CATEGORY_IDS.includes(categoryId)) {
    throw new TestDataError(`分类必须是 ${CONCRETE_CATEGORY_IDS.join('、')} 之一：${String(categoryId)}`)
  }
  const categories = Array.isArray(doc.categories) ? doc.categories : []
  const category = categories.find((item) => item?.id === categoryId)
  if (!category) {
    throw new TestDataError(`数据文件缺少分类：${categoryId}`)
  }
  if (!Array.isArray(category.groups) || !Array.isArray(category.items) || !Array.isArray(category.containers)) {
    throw new TestDataError(`分类 ${categoryId} 的 groups / items / containers 必须是数组`)
  }
  return category
}

export function assertLayout(layout, label) {
  assertPlainObject(layout, label)
  for (const axis of ['x', 'y']) {
    const value = layout[axis]
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_LAYOUT_COORD) {
      throw new TestDataError(`${label}.${axis} 必须是 0-${MAX_LAYOUT_COORD} 的整数`)
    }
  }
  return { x: layout.x, y: layout.y }
}

export function assertHostIndependentPath(value, label) {
  assertNonEmptyString(value, label)
  const target = value.trim()
  if (WINDOWS_ABSOLUTE_PATTERN.test(target) || target.startsWith('\\\\') || target.startsWith('/')) {
    throw new TestDataError(`${label} 不能是宿主机绝对路径：${target}`)
  }
  return target
}

export function assertHttpUrl(value, label) {
  assertNonEmptyString(value, label)
  const target = value.trim()
  let parsed
  try {
    parsed = new URL(target)
  } catch (error) {
    throw new TestDataError(`${label} 不是合法 URL：${target}`, { cause: error })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TestDataError(`${label} 必须是 http 或 https URL：${target}`)
  }
  if (parsed.hostname === '') {
    throw new TestDataError(`${label} 缺少主机名：${target}`)
  }
  return target
}

export function assertIcon(icon, label) {
  assertPlainObject(icon, label)
  const kind = icon.kind === undefined ? 'color' : icon.kind
  if (kind === 'color') {
    const color = typeof icon.color === 'string' ? icon.color.toUpperCase() : ''
    if (!ICON_COLORS.includes(color)) {
      throw new TestDataError(`${label}.color 必须是真实侧车支持的图标颜色之一：${String(icon.color)}`)
    }
    return { kind: 'color', color }
  }
  if (kind === 'image') {
    if (typeof icon.assetId !== 'string' || !ICON_ASSET_PATTERN.test(icon.assetId)) {
      throw new TestDataError(`${label}.assetId 必须是 icons/<40 位十六进制>.png`)
    }
    return { kind: 'image', assetId: icon.assetId }
  }
  throw new TestDataError(`${label}.kind 必须是 color 或 image`)
}

export function assertWallpaperAssetId(value, label) {
  if (typeof value !== 'string' || !WALLPAPER_ASSET_PATTERN.test(value)) {
    throw new TestDataError(`${label} 必须是 wallpapers/<40 位十六进制>.png`)
  }
  return value
}

export function assertWallpaperView(view, label) {
  assertPlainObject(view, label)
  const { x, y, scale } = view
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 100) {
    throw new TestDataError(`${label}.x 必须是 0-100 的数字`)
  }
  if (typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 100) {
    throw new TestDataError(`${label}.y 必须是 0-100 的数字`)
  }
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < 1 || scale > 4) {
    throw new TestDataError(`${label}.scale 必须是 1-4 的数字`)
  }
  return { x, y, scale }
}

export function assertIconLayout(layout, label) {
  assertPlainObject(layout, label)
  for (const key of ['rowGap', 'columnGap']) {
    const value = layout[key]
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_ICON_GAP) {
      throw new TestDataError(`${label}.${key} 必须是 0-${MAX_ICON_GAP} 的整数`)
    }
  }
  if (
    typeof layout.iconScale !== 'number' ||
    !Number.isFinite(layout.iconScale) ||
    layout.iconScale < MIN_ICON_SCALE ||
    layout.iconScale > MAX_ICON_SCALE
  ) {
    throw new TestDataError(`${label}.iconScale 必须是 ${MIN_ICON_SCALE}-${MAX_ICON_SCALE} 的数字`)
  }
  return {
    rowGap: layout.rowGap,
    columnGap: layout.columnGap,
    iconScale: layout.iconScale,
  }
}

function isRecordOfBatch(record, batchPrefix, idField) {
  const id = record?.[idField]
  return typeof id === 'string' && id.includes(`-${batchPrefix}-`)
}

// 批次坐标分层：从其他批次的最大桌面 y 之后继续排布，
// 重试同一批次时排除本批次自身记录，保证幂等重试得到同一布局。
export function nextDesktopBandStart(category, batchPrefix) {
  let maxY = -1
  const consider = (layout, record, idField) => {
    if (!isPlainObject(layout) || !Number.isSafeInteger(layout.y)) return
    if (isRecordOfBatch(record, batchPrefix, idField)) return
    if (layout.y > maxY) maxY = layout.y
  }
  for (const container of category.containers) consider(container.layout, container, 'id')
  for (const item of category.items) {
    if (item.containerId) continue
    consider(item.layout, item, 'id')
  }
  return maxY < 0 ? 0 : maxY + 2
}

export function nextAllViewBandStart(doc, batchPrefix) {
  let maxY = -1
  const items = Array.isArray(doc.allView?.items) ? doc.allView.items : []
  for (const item of items) {
    if (!isPlainObject(item.layout) || !Number.isSafeInteger(item.layout.y)) continue
    if (isRecordOfBatch(item, batchPrefix, 'itemId')) continue
    if (item.layout.y > maxY) maxY = item.layout.y
  }
  return maxY < 0 ? 0 : maxY + 2
}

export function findGroup(category, groupId) {
  return category.groups.find((group) => group.id === groupId) ?? null
}

export function findContainer(category, containerId) {
  return category.containers.find((container) => container.id === containerId) ?? null
}

export function findItem(category, itemId) {
  return category.items.find((item) => item.id === itemId) ?? null
}

// 主题按批次前缀生成稳定 ID；重复运行同一批次时必须语义一致，
// 这样才能在追加失败后安全重试，而不会写出互斥数据。
export function ensureGroup(doc, categoryId, group) {
  assertPlainObject(group, '分组')
  assertRecordId(group.id, '分组 id')
  assertNonEmptyString(group.name, '分组 name')
  if ([...group.name].length > MAX_GROUP_NAME_LENGTH) {
    throw new TestDataError(`分组 name 超过 ${MAX_GROUP_NAME_LENGTH} 字符：${group.name}`)
  }
  const category = findCategory(doc, categoryId)
  const existing = findGroup(category, group.id)
  const record = { id: group.id, name: group.name }
  if (existing) {
    if (stableStringify(existing) !== stableStringify(record)) {
      throw new TestDataError(`分组 ${group.id} 已存在且内容不同，拒绝覆盖`)
    }
    return { created: false }
  }
  category.groups.push(record)
  return { created: true }
}

export function ensureContainer(doc, categoryId, container) {
  assertPlainObject(container, '桌面容器')
  assertRecordId(container.id, '桌面容器 id')
  assertNonEmptyString(container.name, '桌面容器 name')
  if ([...container.name].length > MAX_NAME_LENGTH) {
    throw new TestDataError(`桌面容器 name 超过 ${MAX_NAME_LENGTH} 字符：${container.name}`)
  }
  assertNonNegativeInteger(container.pageOrder, '桌面容器 pageOrder')
  const category = findCategory(doc, categoryId)
  if (!findGroup(category, container.groupId)) {
    throw new TestDataError(`桌面容器 ${container.id} 引用了不存在的分组：${String(container.groupId)}`)
  }
  const record = {
    id: container.id,
    name: container.name,
    groupId: container.groupId,
    pageOrder: container.pageOrder,
    createdAt: container.createdAt,
    updatedAt: container.updatedAt,
    createdAtMs: container.createdAtMs,
    updatedAtMs: container.updatedAtMs,
  }
  if (container.layout !== undefined) {
    record.layout = assertLayout(container.layout, `桌面容器 ${container.id} 的 layout`)
  }
  const existing = findContainer(category, container.id)
  if (existing) {
    if (stableStringify(existing) !== stableStringify(record)) {
      throw new TestDataError(`桌面容器 ${container.id} 已存在且内容不同，拒绝覆盖`)
    }
    return { created: false }
  }
  category.containers.push(record)
  return { created: true }
}

const ITEM_TIMESTAMP_FIELDS = Object.freeze(['createdAt', 'updatedAt', 'createdAtMs', 'updatedAtMs'])

function withoutItemTimestamps(record) {
  const copy = { ...record }
  for (const key of ITEM_TIMESTAMP_FIELDS) delete copy[key]
  return copy
}

// options.compareWithoutTimestamps 用于「以显式 ID 为身份」的跨批次幂等注入：
// 批次基准时间必然不同，但除时间戳外的内容一致时应视为同一记录。
export function ensureItem(doc, categoryId, item, options = {}) {
  assertPlainObject(item, '条目')
  assertRecordId(item.id, '条目 id')
  assertNonEmptyString(item.name, '条目 name')
  if ([...item.name].length > MAX_NAME_LENGTH) {
    throw new TestDataError(`条目 name 超过 ${MAX_NAME_LENGTH} 字符：${item.name}`)
  }
  assertNonNegativeInteger(item.pageOrder, '条目 pageOrder')
  const category = findCategory(doc, categoryId)
  if (!findGroup(category, item.groupId)) {
    throw new TestDataError(`条目 ${item.id} 引用了不存在的分组：${String(item.groupId)}`)
  }

  assertPlainObject(item.target, `条目 ${item.id} 的 target`)
  if (item.target.kind !== categoryId) {
    throw new TestDataError(`条目 ${item.id} 的 target.kind 必须与分类 ${categoryId} 一致`)
  }
  let target
  if (categoryId === 'url') {
    target = { kind: 'url', url: assertHttpUrl(item.target.url, `条目 ${item.id} 的 target.url`) }
  } else {
    target = {
      kind: categoryId,
      path: assertHostIndependentPath(item.target.path, `条目 ${item.id} 的 target.path`),
    }
  }

  const record = {
    id: item.id,
    name: item.name,
    target,
    groupId: item.groupId,
    pageOrder: item.pageOrder,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    createdAtMs: item.createdAtMs,
    updatedAtMs: item.updatedAtMs,
  }
  assertNonEmptyString(record.createdAt, '条目 createdAt')
  assertNonEmptyString(record.updatedAt, '条目 updatedAt')
  assertPositiveInteger(record.createdAtMs, '条目 createdAtMs')
  assertPositiveInteger(record.updatedAtMs, '条目 updatedAtMs')

  if (item.layout !== undefined) {
    record.layout = assertLayout(item.layout, `条目 ${item.id} 的 layout`)
  }

  if (item.containerId !== undefined && item.containerId !== '') {
    const container = findContainer(category, item.containerId)
    if (!container) {
      throw new TestDataError(`条目 ${item.id} 引用了不存在的桌面容器：${item.containerId}`)
    }
    if (container.groupId !== item.groupId) {
      throw new TestDataError(`条目 ${item.id} 与桌面容器 ${item.containerId} 的分组不一致`)
    }
    record.containerId = item.containerId
    if (item.containerLayout !== undefined) {
      record.containerLayout = assertLayout(
        item.containerLayout,
        `条目 ${item.id} 的 containerLayout`,
      )
    }
  } else if (item.containerLayout !== undefined) {
    throw new TestDataError(`条目 ${item.id} 的 containerLayout 需要同时提供 containerId`)
  }

  if (item.icon !== undefined) {
    record.icon = assertIcon(item.icon, `条目 ${item.id} 的 icon`)
  }

  const existing = findItem(category, item.id)
  if (existing) {
    const left = options.compareWithoutTimestamps ? withoutItemTimestamps(existing) : existing
    const right = options.compareWithoutTimestamps ? withoutItemTimestamps(record) : record
    if (stableStringify(left) !== stableStringify(right)) {
      throw new TestDataError(`条目 ${item.id} 已存在且内容不同，拒绝覆盖`)
    }
    return { created: false }
  }
  category.items.push(record)
  return { created: true }
}

// 确保 UI 状态指向真实存在的聚合视图与分组，避免侧车读取时拒绝整份数据。
export function ensureUIState(doc) {
  assertPlainObject(doc.uiState, '数据文件 uiState')
  if (!VIEW_CATEGORY_ORDER.includes(doc.uiState.activeCategoryId)) {
    doc.uiState.activeCategoryId = 'all'
  }
  const groupMap = isPlainObject(doc.uiState.groupIdByCategory) ? doc.uiState.groupIdByCategory : {}
  const nextMap = { all: DEFAULT_GROUP_ID }
  for (const categoryId of CONCRETE_CATEGORY_IDS) {
    const category = findCategory(doc, categoryId)
    const current = groupMap[categoryId]
    nextMap[categoryId] =
      typeof current === 'string' && findGroup(category, current)
        ? current
        : category.groups[0]?.id ?? ''
  }
  doc.uiState.groupIdByCategory = nextMap
  if (!CONCRETE_CATEGORY_IDS.includes(doc.activeCategoryId)) {
    doc.activeCategoryId = 'folder'
  }
  return doc.uiState
}
