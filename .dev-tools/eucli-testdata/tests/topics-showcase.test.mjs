import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  CONCRETE_CATEGORY_IDS,
  ICON_COLORS,
  MAX_LAYOUT_COORD,
  VIEW_CATEGORY_ORDER,
} from '../engine/data-io.mjs'
import { MANIFEST_FILE, readManifest, writeManifest } from '../engine/manifest.mjs'
import { generate } from '../engine/runner.mjs'
import { collectionsShowcaseTopic } from '../topics/collections-showcase.mjs'
import { createRegistryWith, createTempDir, readJson } from './test-helpers.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const WALLPAPER_ASSET_PATTERN = /^wallpapers\/[0-9a-f]{40}\.png$/u
const ICON_ASSET_PATTERN = /^icons\/[0-9a-f]{40}\.png$/u
const SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u

function assertLayout(layout, label) {
  assert.equal(Number.isInteger(layout?.x), true, `${label}.x 必须是整数`)
  assert.equal(Number.isInteger(layout?.y), true, `${label}.y 必须是整数`)
  assert.ok(layout.x >= 0 && layout.x <= MAX_LAYOUT_COORD, `${label}.x 超出范围`)
  assert.ok(layout.y >= 0 && layout.y <= MAX_LAYOUT_COORD, `${label}.y 超出范围`)
}

function assertRelativeTargetPath(value, label) {
  assert.equal(typeof value, 'string')
  assert.ok(value.length > 0, `${label} 不能为空`)
  assert.doesNotMatch(value, /^[A-Za-z]:[\\/]/u, `${label} 不能是宿主机盘符路径`)
  assert.doesNotMatch(value, /^[\\/]/u, `${label} 不能是绝对路径`)
}

function assertPngFile(filePath, label) {
  assert.ok(fs.existsSync(filePath), `${label} 不存在：${filePath}`)
  const buffer = fs.readFileSync(filePath)
  assert.ok(buffer.length > PNG_SIGNATURE.length, `${label} 不是有效 PNG`)
  assert.ok(buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${label} PNG 魔数无效`)
}

function assertWallpaper(wallpaper, outDir, label) {
  assert.ok(wallpaper && typeof wallpaper === 'object', `${label} 缺失`)
  assert.equal(typeof wallpaper.activeId, 'string')
  assert.ok(Array.isArray(wallpaper.presets) && wallpaper.presets.length > 0, `${label}.presets 为空`)
  const ids = new Set()
  for (const preset of wallpaper.presets) {
    assert.ok(!ids.has(preset.id), `${label} 含重复预设：${preset.id}`)
    ids.add(preset.id)
    assert.equal(typeof preset.name, 'string')
    assert.match(preset.assetId, WALLPAPER_ASSET_PATTERN, `${label} 素材 ID 不合法`)
    assertLayout({ x: preset.view?.x, y: preset.view?.y }, `${label}.view`)
    assert.ok(preset.view.scale >= 1 && preset.view.scale <= 4, `${label}.view.scale 超出范围`)
    assertPngFile(path.join(outDir, 'assets', ...preset.assetId.split('/')), `${label} 素材`)
  }
  assert.ok(ids.has(wallpaper.activeId), `${label}.activeId 不在预设中`)
}

function verifyShowcaseDoc(doc, outDir) {
  assert.deepEqual(doc.categoryOrder, [...VIEW_CATEGORY_ORDER])
  assert.deepEqual(doc.categories.map((category) => category.id), [...CONCRETE_CATEGORY_IDS])
  assert.equal(typeof doc.updatedAt, 'string')
  assert.ok(doc.uiState && doc.uiState.groupIdByCategory, 'uiState 缺失')
  const iconCounts = new Map()

  for (const category of doc.categories) {
    assert.ok(category.groups.length >= 2, `${category.id} 分组不足`)
    const groupIds = new Set(category.groups.map((group) => group.id))
    assert.ok(groupIds.has('default'), `${category.id} 缺少默认分组`)
    for (const group of category.groups) {
      assert.match(group.id, SAFE_ID_PATTERN)
      assert.ok(group.name.trim().length > 0)
    }

    const containerIds = new Set(category.containers.map((container) => container.id))
    assert.ok(category.containers.length > 0, `${category.id} 缺少桌面容器`)
    const containerCoordinates = new Set()
    for (const container of category.containers) {
      assert.match(container.id, SAFE_ID_PATTERN)
      assert.ok(groupIds.has(container.groupId), `${container.id} 引用了不存在的分组`)
      assert.ok(Number.isInteger(container.pageOrder) && container.pageOrder >= 0)
      assertLayout(container.layout, `${container.id} 的 layout`)
      const key = `${container.layout.x}:${container.layout.y}`
      assert.ok(!containerCoordinates.has(key), `${container.id} 与其他容器坐标冲突`)
      containerCoordinates.add(key)
    }

    const itemIds = new Set()
    const desktopCoordinates = new Set()
    const containerInnerCoordinates = new Map()
    let iconCount = 0
    for (const item of category.items) {
      assert.match(item.id, SAFE_ID_PATTERN)
      assert.ok(!itemIds.has(item.id), `条目 ID 重复：${item.id}`)
      itemIds.add(item.id)
      assert.ok(item.name.trim().length > 0)
      assert.ok(groupIds.has(item.groupId), `${item.id} 引用了不存在的分组`)
      assert.equal(item.target.kind, category.id, `${item.id} 的 target.kind 不匹配分类`)
      if (category.id === 'url') {
        assert.match(item.target.url, /^https?:\/\//u)
        assert.doesNotMatch(item.target.url, /^https?:\/\/[^/]*[A-Za-z]:/u)
      } else {
        assertRelativeTargetPath(item.target.path, `${item.id} 的 target.path`)
      }
      assert.ok(Number.isInteger(item.pageOrder) && item.pageOrder >= 0)

      if (item.containerId !== undefined) {
        assert.ok(containerIds.has(item.containerId), `${item.id} 引用了不存在的容器`)
        const container = category.containers.find((entry) => entry.id === item.containerId)
        assert.equal(container.groupId, item.groupId, `${item.id} 与容器分组不一致`)
        assertLayout(item.containerLayout, `${item.id} 的 containerLayout`)
        const innerKey = `${item.containerId}:${item.containerLayout.x}:${item.containerLayout.y}`
        assert.ok(!containerInnerCoordinates.has(innerKey), `${item.id} 与其他容器内条目坐标冲突`)
        containerInnerCoordinates.set(innerKey, true)
      } else {
        assertLayout(item.layout, `${item.id} 的 layout`)
        const key = `${item.layout.x}:${item.layout.y}`
        assert.ok(!desktopCoordinates.has(key), `${item.id} 与其他桌面条目坐标冲突`)
        desktopCoordinates.add(key)
      }

      if (item.icon !== undefined) {
        iconCount += 1
        if (item.icon.kind === 'color') {
          assert.ok(ICON_COLORS.includes(item.icon.color), `${item.id} 图标颜色不受支持`)
        } else {
          assert.equal(item.icon.kind, 'image')
          assert.match(item.icon.assetId, ICON_ASSET_PATTERN)
          assertPngFile(path.join(outDir, 'assets', ...item.icon.assetId.split('/')), `${item.id} 图标素材`)
        }
      }
    }

    assertWallpaper(category.desktop.wallpaper, outDir, `${category.id} 壁纸`)
    const uiGroup = doc.uiState.groupIdByCategory[category.id]
    assert.ok(uiGroup === '' || groupIds.has(uiGroup), `${category.id} 的 UI 分组不存在`)
    iconCounts.set(category.id, iconCount)
  }

  assertWallpaper(doc.allView.desktop.wallpaper, outDir, 'all 壁纸')
  const refKeys = new Set()
  for (const ref of doc.allView.items) {
    assert.ok(CONCRETE_CATEGORY_IDS.includes(ref.categoryId))
    const category = doc.categories.find((entry) => entry.id === ref.categoryId)
    assert.ok(category.items.some((item) => item.id === ref.itemId), `聚合视图引用缺失：${ref.categoryId}#${ref.itemId}`)
    assert.ok(Number.isInteger(ref.pageOrder) && ref.pageOrder >= 0)
    assertLayout(ref.layout, `聚合视图条目 ${ref.itemId} 的 layout`)
    const key = `${ref.categoryId}:${ref.itemId}`
    assert.ok(!refKeys.has(key), `聚合视图引用重复：${key}`)
    refKeys.add(key)
  }

  const iconDir = path.join(outDir, 'assets', 'icons')
  const iconFiles = fs.readdirSync(iconDir).sort()
  assert.ok(iconFiles.length > 0)
  for (const fileName of iconFiles) {
    assert.match(fileName, /^[0-9a-f]{40}\.png$/u)
    assertPngFile(path.join(iconDir, fileName), `图标素材 ${fileName}`)
  }
  return {
    icons: [...iconCounts.values()].reduce((sum, value) => sum + value, 0),
    iconFiles: iconFiles.length,
  }
}

test('showcase 产出完整演示数据且全部字段满足真实契约', (t) => {
  const outDir = path.join(createTempDir(t, 'showcase'), 'out')
  const registry = createRegistryWith(collectionsShowcaseTopic)
  const result = generate({ outDir, topics: ['collections-showcase'] }, registry)

  const doc = readJson(path.join(outDir, 'data.json'))
  assert.equal(doc.schemaVersion, result.dataSchemaVersion)
  assert.equal(doc.dataVersion, result.dataVersion)
  const summary = verifyShowcaseDoc(doc, outDir)

  const counts = result.counts['collections-showcase']
  const groupTotal = doc.categories.reduce(
    (sum, category) => sum + category.groups.filter((group) => group.id !== 'default').length,
    0,
  )
  assert.deepEqual(counts, {
    groups: groupTotal,
    containers: doc.categories.reduce((sum, category) => sum + category.containers.length, 0),
    items: doc.categories.reduce((sum, category) => sum + category.items.length, 0),
    icons: summary.icons,
    wallpaperAssets: 2,
    wallpaperPresets: 4 * 2,
    allViewItems: doc.allView.items.length,
  })

  const meta = readJson(path.join(outDir, '_meta.json'))
  const migrations = readJson(path.join(outDir, '_migrations.json'))
  assert.equal(meta.schemaVersion, result.dataSchemaVersion)
  assert.equal(meta.dataVersion, result.dataVersion)
  assert.equal(migrations.schemaVersion, 1)
  assert.deepEqual(migrations.applied, [])
})

test('showcase 追加批次互不冲突，同批次重试幂等', (t) => {
  const outDir = path.join(createTempDir(t, 'showcase-append'), 'out')
  const registry = createRegistryWith(collectionsShowcaseTopic)
  generate({ outDir, topics: ['collections-showcase'] }, registry)
  const firstBytes = fs.readFileSync(path.join(outDir, 'data.json'))

  const appended = generate({ outDir, mode: 'append', topics: ['collections-showcase'] }, registry)
  assert.equal(appended.batchIndex, 2)
  const afterAppend = readJson(path.join(outDir, 'data.json'))
  verifyShowcaseDoc(afterAppend, outDir)

  for (const categoryId of CONCRETE_CATEGORY_IDS) {
    const category = afterAppend.categories.find((entry) => entry.id === categoryId)
    const itemIds = category.items.map((item) => item.id)
    assert.equal(new Set(itemIds).size, itemIds.length, `${categoryId} 条目 ID 冲突`)
    assert.ok(itemIds.some((id) => id.includes('b001')))
    assert.ok(itemIds.some((id) => id.includes('b002')))
    assert.equal(category.desktop.wallpaper.presets.length, 4)
  }
  assert.equal(afterAppend.allView.items.length, 10)
  assert.equal(fs.readdirSync(path.join(outDir, 'assets', 'wallpapers')).length, 4)

  // 模拟批次 2 数据已落盘但清单未提交的失败重试：再跑同一批次必须逐字节幂等。
  const appendedBytes = fs.readFileSync(path.join(outDir, 'data.json'))
  const manifest = readManifest(outDir)
  manifest.batches.pop()
  writeManifest(outDir, manifest)
  const retried = generate({ outDir, mode: 'append', topics: ['collections-showcase'] }, registry)
  assert.equal(retried.batchIndex, 2)
  assert.ok(
    fs.readFileSync(path.join(outDir, 'data.json')).equals(appendedBytes),
    '同批次重试必须产生完全一致的数据文件',
  )
  assert.equal(readManifest(outDir).batches.length, 2)
  assert.ok(fs.readFileSync(path.join(outDir, MANIFEST_FILE)).length > 0)
  assert.ok(!firstBytes.equals(appendedBytes))
})
