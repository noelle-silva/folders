import {
  ICON_COLORS,
  MAX_LAYOUT_COORD,
  ensureContainer,
  ensureGroup,
  ensureItem,
  ensureUIState,
  findCategory,
  nextDesktopBandStart,
  readDataDoc,
  writeDataDoc,
} from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { assertSafeInteger } from '../engine/validation.mjs'

const CATEGORY_LABELS = Object.freeze({
  folder: '批量目录',
  url: '批量网址',
  file: '批量文件',
})

const ITEM_LABEL_POOL = Object.freeze([
  '批量条目',
  '压力样本',
  '网格占位',
  '回归样例',
  '布局验证',
])

const DESKTOP_COLUMNS = 8
const BAND_GAP = 2
const PAGE_ORDER_STRIDE = 10_000_000

function padded(index, width = 3) {
  return String(index).padStart(width, '0')
}

function buildTarget(categoryId, prefix, index) {
  const suffix = padded(index)
  if (categoryId === 'url') {
    return { kind: 'url', url: `https://example.invalid/bulk/${prefix}-${suffix}` }
  }
  if (categoryId === 'file') {
    return { kind: 'file', path: `placeholder/bulk/files/${prefix}-${suffix}.txt` }
  }
  return { kind: 'folder', path: `placeholder/bulk/folders/${prefix}-${suffix}` }
}

function assertGridCoordinate(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_LAYOUT_COORD) {
    throw new TestDataError(
      `${label}=${String(value)} 超出真实侧车网格上限 0-${MAX_LAYOUT_COORD}；请减小 --scale`,
    )
  }
  return value
}

// 规模线性放缩：分组数、容器数与条目数都严格按 scale 倍增；
// 所有桌面坐标由全局序号派生且互不冲突，容器内布局独立计算。
export const bulkItemsTopic = {
  name: 'bulk-items',
  category: 'synthetic',
  description: '按 --scale 线性放缩的确定性分组、容器与无冲突网格坐标条目',
  standaloneRaw: false,
  generate(context) {
    const doc = readDataDoc(context.outDir, context)
    const scale = Math.max(1, context.scale)
    const pageOrderBase = (context.batchIndex - 1) * PAGE_ORDER_STRIDE
    assertSafeInteger(pageOrderBase, '批次页序基数')
    const totals = { groups: 0, containers: 0, items: 0 }

    for (const categoryId of ['folder', 'url', 'file']) {
      const category = findCategory(doc, categoryId)
      const groupCount = scale * 4
      const containerCount = scale * 2
      const itemCount = scale * 6
      const label = CATEGORY_LABELS[categoryId]
      const bandStart = nextDesktopBandStart(category, context.batchPrefix)
      const groups = []
      let localOrder = 0

      for (let index = 0; index < groupCount; index += 1) {
        const group = {
          id: `bulk-grp-${categoryId}-${context.batchPrefix}-${padded(index + 1)}`,
          name: `${label}分组-${context.batchPrefix}-${padded(index + 1)}`,
        }
        ensureGroup(doc, categoryId, group)
        groups.push(group)
        totals.groups += 1
      }

      const containers = []
      for (let index = 0; index < containerCount; index += 1) {
        const group = groups[index % groups.length]
        const container = {
          id: `bulk-box-${categoryId}-${context.batchPrefix}-${padded(index + 1)}`,
          name: `${label}收纳夹-${context.batchPrefix}-${padded(index + 1)}`,
          groupId: group.id,
          pageOrder: pageOrderBase + localOrder,
          createdAt: context.baseTimeISO,
          updatedAt: context.baseTimeISO,
          createdAtMs: context.baseTimeMs,
          updatedAtMs: context.baseTimeMs,
          layout: {
            x: assertGridCoordinate((index % 4) * 3, '容器 x'),
            y: assertGridCoordinate(bandStart, '容器 y'),
          },
        }
        localOrder += 1
        ensureContainer(doc, categoryId, container)
        containers.push(container)
        totals.containers += 1
      }

      const containerItemCount = new Map()
      let desktopIndex = 0
      for (let index = 0; index < itemCount; index += 1) {
        const inContainer = index % 3 === 0
        let container = null
        let layout = null
        let containerLayout = null
        if (inContainer) {
          container = containers[Math.floor(index / 3) % containers.length]
          const innerIndex = containerItemCount.get(container.id) ?? 0
          containerItemCount.set(container.id, innerIndex + 1)
          containerLayout = {
            x: assertGridCoordinate((innerIndex % 4) * 2, '容器内条目 x'),
            y: assertGridCoordinate(2 + Math.floor(innerIndex / 4) * 2, '容器内条目 y'),
          }
        } else {
          layout = {
            x: assertGridCoordinate((desktopIndex % DESKTOP_COLUMNS) * 2, '桌面条目 x'),
            y: assertGridCoordinate(
              bandStart + BAND_GAP + Math.floor(desktopIndex / DESKTOP_COLUMNS) * 2,
              '桌面条目 y',
            ),
          }
          desktopIndex += 1
        }

        const groupId = container ? container.groupId : groups[index % groups.length].id
        const item = {
          id: `bulk-itm-${categoryId}-${context.batchPrefix}-${padded(index + 1)}`,
          name: `${ITEM_LABEL_POOL[index % ITEM_LABEL_POOL.length]}-${context.batchPrefix}-${padded(index + 1)}`,
          target: buildTarget(categoryId, context.batchPrefix, index + 1),
          groupId,
          pageOrder: pageOrderBase + localOrder,
          createdAt: context.baseTimeISO,
          updatedAt: context.baseTimeISO,
          createdAtMs: context.baseTimeMs,
          updatedAtMs: context.baseTimeMs,
        }
        localOrder += 1
        if (container) {
          item.containerId = container.id
          item.containerLayout = containerLayout
        } else {
          item.layout = layout
        }
        if (index % 5 === 0) {
          item.icon = { kind: 'color', color: context.rng.pick(ICON_COLORS) }
        }
        ensureItem(doc, categoryId, item)
        totals.items += 1
      }
    }

    ensureUIState(doc)
    writeDataDoc(context.outDir, doc)

    return {
      counts: totals,
      notes: [
        `按 scale=${scale} 生成确定性压力批次 ${context.batchPrefix}`,
        '桌面坐标全局唯一，容器内坐标独立唯一，均落在真实侧车上限内',
      ],
    }
  },
}

registerTopic(bulkItemsTopic)
