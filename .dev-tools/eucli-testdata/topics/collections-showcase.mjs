import {
  ICON_ASSETS_DIR,
  ICON_COLORS,
  WALLPAPER_ASSETS_DIR,
  assertWallpaperAssetId,
  assertWallpaperView,
  ensureContainer,
  ensureGroup,
  ensureItem,
  ensureUIState,
  findCategory,
  nextAllViewBandStart,
  nextDesktopBandStart,
  readDataDoc,
  writeDataDoc,
} from '../engine/data-io.mjs'
import { writePngAsset } from '../engine/assets.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject, stableStringify } from '../engine/validation.mjs'

const CATEGORY_PLANS = Object.freeze([
  {
    categoryId: 'folder',
    groupNames: ['项目资料', '设计素材', '验收记录'],
    containerCount: 2,
    itemCount: 8,
    itemLabels: ['项目大纲', '素材归档', '验收清单', '周会纪要', '研究笔记', '交付目录'],
    pathRoot: 'placeholder/folders',
  },
  {
    categoryId: 'url',
    groupNames: ['常用站点', '参考资料'],
    containerCount: 1,
    itemCount: 6,
    itemLabels: ['产品文档', '设计规范', '工程手册', '状态看板', '知识库', '示例站点'],
    urlRoot: 'https://example.invalid/collections',
  },
  {
    categoryId: 'file',
    groupNames: ['文档归档', '快捷文件'],
    containerCount: 1,
    itemCount: 5,
    itemLabels: ['项目说明', '接口约定', '发布清单', '排期表', '验收记录'],
    pathRoot: 'placeholder/files',
  },
])

const ALL_VIEW_PLAN = Object.freeze([
  { categoryId: 'folder', itemIndex: 0 },
  { categoryId: 'folder', itemIndex: 1 },
  { categoryId: 'url', itemIndex: 0 },
  { categoryId: 'url', itemIndex: 1 },
  { categoryId: 'file', itemIndex: 0 },
])

function padded(index) {
  return String(index).padStart(3, '0')
}

function batchId(prefix, kind, categoryId, index) {
  return `${kind}-${categoryId}-${prefix}-${padded(index)}`
}

function buildTarget(plan, prefix, index) {
  if (plan.categoryId === 'url') {
    return { kind: 'url', url: `${plan.urlRoot}/${prefix}-${padded(index)}` }
  }
  if (plan.categoryId === 'file') {
    return {
      kind: 'file',
      path: `${plan.pathRoot}/${prefix}-${padded(index)}.txt`,
    }
  }
  return {
    kind: 'folder',
    path: `${plan.pathRoot}/${prefix}-${padded(index)}`,
  }
}

function randomColor(rng) {
  return [rng.intRange(64, 220), rng.intRange(64, 220), rng.intRange(64, 220), 255]
}

function writeShowcaseAssets(context) {
  const icons = [
    writePngAsset(context.outDir, ICON_ASSETS_DIR, { width: 1, height: 1, color: randomColor(context.rng) }),
    writePngAsset(context.outDir, ICON_ASSETS_DIR, { width: 1, height: 1, color: randomColor(context.rng) }),
  ]
  const wallpapers = [
    writePngAsset(context.outDir, WALLPAPER_ASSETS_DIR, { width: 1, height: 1, color: randomColor(context.rng) }),
    writePngAsset(context.outDir, WALLPAPER_ASSETS_DIR, { width: 1, height: 1, color: randomColor(context.rng) }),
  ]
  return { icons, wallpapers }
}

function buildWallpaperPresets(context, wallpaperAssets) {
  return wallpaperAssets.map((asset, index) => {
    const suffix = index === 0 ? 'day' : 'night'
    return {
      id: `wp-${context.batchPrefix}-${suffix}`,
      name: `演示壁纸-${context.batchPrefix}-${suffix}`,
      assetId: assertWallpaperAssetId(asset.assetId, '壁纸素材 assetId'),
      view: assertWallpaperView({ x: 50, y: 50, scale: 1 }, `壁纸预设 ${suffix} 的 view`),
    }
  })
}

// 追加批次把新预设并入既有壁纸；同 ID 同内容幂等复用，同 ID 异内容立即失败。
function mergeWallpaperDesktop(desktop, presets) {
  if (!isPlainObject(desktop)) {
    throw new TestDataError('桌面状态必须是对象')
  }
  if (desktop.wallpaper === undefined || desktop.wallpaper === null) {
    desktop.wallpaper = { activeId: presets[0].id, presets: presets.map((preset) => ({ ...preset })) }
    return
  }
  const wallpaper = desktop.wallpaper
  if (!isPlainObject(wallpaper) || !Array.isArray(wallpaper.presets)) {
    throw new TestDataError('既有壁纸结构不合法，拒绝覆盖')
  }
  const existingById = new Map(wallpaper.presets.map((preset) => [preset.id, preset]))
  for (const preset of presets) {
    const existing = existingById.get(preset.id)
    if (existing) {
      if (stableStringify(existing) !== stableStringify(preset)) {
        throw new TestDataError(`壁纸预设 ${preset.id} 已存在且内容不同，拒绝覆盖`)
      }
      continue
    }
    wallpaper.presets.push({ ...preset })
    existingById.set(preset.id, preset)
  }
  if (!existingById.has(wallpaper.activeId)) {
    wallpaper.activeId = presets[0].id
  }
}

function ensureAllViewItem(doc, { categoryId, itemId, pageOrder, layoutX, layoutY }) {
  const items = doc.allView.items
  if (items.some((item) => item.categoryId === categoryId && item.itemId === itemId)) {
    return false
  }
  items.push({
    categoryId,
    itemId,
    pageOrder,
    layout: { x: layoutX, y: layoutY },
  })
  return true
}

export const collectionsShowcaseTopic = {
  name: 'collections-showcase',
  category: 'curated',
  description: '完整演示态：多分类分组、容器与网格坐标条目、壁纸与图标素材',
  standaloneRaw: false,
  generate(context) {
    const doc = readDataDoc(context.outDir, context)
    const assets = writeShowcaseAssets(context)
    const wallpaperPresets = buildWallpaperPresets(context, assets.wallpapers)
    const totals = {
      groups: 0,
      containers: 0,
      items: 0,
      icons: 0,
      wallpaperAssets: assets.wallpapers.length,
      wallpaperPresets: 0,
      allViewItems: 0,
    }
    const itemIdsByCategory = new Map()
    // 页序只由批次序号与批内计划位置派生，与目录当前内容无关：
    // 同一批次重试必须得到完全一致的记录，才能幂等共存。
    const pageOrderBase = (context.batchIndex - 1) * 1000

    for (const plan of CATEGORY_PLANS) {
      const category = findCategory(doc, plan.categoryId)
      totals.groups += plan.groupNames.length
      totals.containers += plan.containerCount
      totals.items += plan.itemCount
      const itemIds = []
      const bandStart = nextDesktopBandStart(category, context.batchPrefix)
      let localOrder = 0

      const groups = plan.groupNames.map((name, index) => {
        const group = {
          id: batchId(context.batchPrefix, 'grp', plan.categoryId, index + 1),
          name: `${name}-${context.batchPrefix}-${padded(index + 1)}`,
        }
        ensureGroup(doc, plan.categoryId, group)
        return group
      })

      const containers = []
      for (let index = 0; index < plan.containerCount; index += 1) {
        const group = groups[index % groups.length]
        const container = {
          id: batchId(context.batchPrefix, 'box', plan.categoryId, index + 1),
          name: `收纳夹-${plan.categoryId}-${context.batchPrefix}-${padded(index + 1)}`,
          groupId: group.id,
          pageOrder: pageOrderBase + localOrder,
          createdAt: context.baseTimeISO,
          updatedAt: context.baseTimeISO,
          createdAtMs: context.baseTimeMs,
          updatedAtMs: context.baseTimeMs,
          layout: { x: index * 4, y: bandStart },
        }
        localOrder += 1
        ensureContainer(doc, plan.categoryId, container)
        containers.push(container)
      }

      let desktopIndex = 0
      for (let index = 0; index < plan.itemCount; index += 1) {
        const containerSlot = index < plan.containerCount * 2 ? containers[Math.floor(index / 2)] : null
        const groupId = containerSlot ? containerSlot.groupId : groups[index % groups.length].id
        const item = {
          id: batchId(context.batchPrefix, 'itm', plan.categoryId, index + 1),
          name: `${plan.itemLabels[index % plan.itemLabels.length]}-${context.batchPrefix}-${padded(index + 1)}`,
          target: buildTarget(plan, context.batchPrefix, index + 1),
          groupId,
          pageOrder: pageOrderBase + localOrder,
          createdAt: context.baseTimeISO,
          updatedAt: context.baseTimeISO,
          createdAtMs: context.baseTimeMs,
          updatedAtMs: context.baseTimeMs,
        }
        localOrder += 1

        if (containerSlot) {
          item.containerId = containerSlot.id
          item.containerLayout = { x: (index % 2) * 2, y: 2 }
        } else {
          item.layout = {
            x: (desktopIndex % 6) * 2,
            y: bandStart + 2 + Math.floor(desktopIndex / 6) * 2,
          }
          desktopIndex += 1
        }

        if (plan.categoryId === 'folder' && index === 1) {
          item.icon = { kind: 'image', assetId: assets.icons[0].assetId }
          totals.icons += 1
        } else if (plan.categoryId === 'url' && index === 0) {
          item.icon = { kind: 'image', assetId: assets.icons[1].assetId }
          totals.icons += 1
        } else if (index % 3 === 0) {
          item.icon = { kind: 'color', color: context.rng.pick(ICON_COLORS) }
          totals.icons += 1
        }

        ensureItem(doc, plan.categoryId, item)
        itemIds.push(item.id)
      }

      itemIdsByCategory.set(plan.categoryId, itemIds)
      mergeWallpaperDesktop(category.desktop, wallpaperPresets)
    }

    mergeWallpaperDesktop(doc.allView.desktop, wallpaperPresets)
    totals.wallpaperPresets = wallpaperPresets.length * (CATEGORY_PLANS.length + 1)
    const allViewBandStart = nextAllViewBandStart(doc, context.batchPrefix)

    for (const [index, ref] of ALL_VIEW_PLAN.entries()) {
      const itemId = itemIdsByCategory.get(ref.categoryId)?.[ref.itemIndex]
      if (!itemId) {
        throw new TestDataError(`聚合视图引用缺失：${ref.categoryId}[${ref.itemIndex}]`)
      }
      if (ensureAllViewItem(doc, {
        categoryId: ref.categoryId,
        itemId,
        pageOrder: (context.batchIndex - 1) * 1000 + index,
        layoutX: (index % 5) * 2,
        layoutY: allViewBandStart,
      })) {
        totals.allViewItems += 1
      }
    }

    ensureUIState(doc)
    doc.uiState.activeCategoryId = 'all'
    writeDataDoc(context.outDir, doc)

    return {
      counts: totals,
      notes: [
        `壁纸素材写入 assets/${WALLPAPER_ASSETS_DIR}/，图标素材写入 assets/${ICON_ASSETS_DIR}/`,
        `网格坐标与容器布局均可被真实侧车直接读取（批次 ${context.batchPrefix}）`,
      ],
    }
  },
}

registerTopic(collectionsShowcaseTopic)
