import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  CONCRETE_CATEGORY_IDS,
  ICON_COLORS,
  MAX_LAYOUT_COORD,
} from '../engine/data-io.mjs'
import { generate } from '../engine/runner.mjs'
import { bulkItemsTopic } from '../topics/bulk-items.mjs'
import { assertSameTree, createRegistryWith, createTempDir, readJson } from './test-helpers.mjs'

function collectCoordinates(doc, categoryId) {
  const category = doc.categories.find((entry) => entry.id === categoryId)
  const desktop = new Set()
  const containers = new Set()
  const inner = new Map()
  for (const container of category.containers) {
    assert.ok(container.layout.x >= 0 && container.layout.x <= MAX_LAYOUT_COORD)
    assert.ok(container.layout.y >= 0 && container.layout.y <= MAX_LAYOUT_COORD)
    const key = `${container.layout.x}:${container.layout.y}`
    assert.ok(!containers.has(key), `${categoryId} 容器坐标冲突：${key}`)
    containers.add(key)
  }
  for (const item of category.items) {
    if (item.containerId !== undefined) {
      assert.ok(item.containerLayout.x >= 0 && item.containerLayout.x <= MAX_LAYOUT_COORD)
      assert.ok(item.containerLayout.y >= 0 && item.containerLayout.y <= MAX_LAYOUT_COORD)
      const key = `${item.containerId}:${item.containerLayout.x}:${item.containerLayout.y}`
      assert.ok(!inner.has(key), `${categoryId} 容器内坐标冲突：${key}`)
      inner.set(key, true)
    } else {
      assert.ok(item.layout.x >= 0 && item.layout.x <= MAX_LAYOUT_COORD)
      assert.ok(item.layout.y >= 0 && item.layout.y <= MAX_LAYOUT_COORD)
      const key = `${item.layout.x}:${item.layout.y}`
      assert.ok(!desktop.has(key), `${categoryId} 桌面坐标冲突：${key}`)
      desktop.add(key)
    }
    assert.ok(!item.icon || ICON_COLORS.includes(item.icon.color))
  }
  return { desktop, containers, inner }
}

test('bulk-items 按 scale 线性放缩分组、容器与条目', (t) => {
  const workspace = createTempDir(t, 'bulk-scale')
  const registry = createRegistryWith(bulkItemsTopic)
  const outOne = path.join(workspace, 'one')
  const outTwo = path.join(workspace, 'two')

  const one = generate({ outDir: outOne, topics: ['bulk-items'], seed: 7, scale: 1 }, registry)
  const two = generate({ outDir: outTwo, topics: ['bulk-items'], seed: 7, scale: 2 }, registry)

  const countsOne = one.counts['bulk-items']
  const countsTwo = two.counts['bulk-items']
  assert.deepEqual(countsOne, { groups: 12, containers: 6, items: 18 })
  assert.deepEqual(countsTwo, {
    groups: countsOne.groups * 2,
    containers: countsOne.containers * 2,
    items: countsOne.items * 2,
  })

  const docOne = readJson(path.join(outOne, 'data.json'))
  const docTwo = readJson(path.join(outTwo, 'data.json'))
  for (const categoryId of CONCRETE_CATEGORY_IDS) {
    const categoryOne = docOne.categories.find((entry) => entry.id === categoryId)
    const categoryTwo = docTwo.categories.find((entry) => entry.id === categoryId)
    assert.equal(categoryOne.groups.length, 1 + 4)
    assert.equal(categoryTwo.groups.length, 1 + 8)
    assert.equal(categoryOne.containers.length, 2)
    assert.equal(categoryTwo.containers.length, 4)
    assert.equal(categoryOne.items.length, 6)
    assert.equal(categoryTwo.items.length, 12)
    collectCoordinates(docOne, categoryId)
    collectCoordinates(docTwo, categoryId)
    const itemIds = categoryOne.items.map((item) => item.id)
    assert.equal(new Set(itemIds).size, itemIds.length)
  }
})

test('bulk-items 相同种子与规模在两个目录逐字节一致', (t) => {
  const workspace = createTempDir(t, 'bulk-bytes')
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  const registry = createRegistryWith(bulkItemsTopic)

  generate({ outDir: outA, topics: ['bulk-items'], seed: 20261211, scale: 2 }, registry)
  generate({ outDir: outB, topics: ['bulk-items'], seed: 20261211, scale: 2 }, registry)
  assertSameTree(outA, outB)
})

test('bulk-items 追加批次 ID 与坐标继续无冲突', (t) => {
  const outDir = path.join(createTempDir(t, 'bulk-append'), 'out')
  const registry = createRegistryWith(bulkItemsTopic)
  generate({ outDir, topics: ['bulk-items'], scale: 1 }, registry)
  const before = readJson(path.join(outDir, 'data.json'))

  const second = generate({ outDir, mode: 'append', topics: ['bulk-items'], scale: 1 }, registry)
  assert.deepEqual(second.counts['bulk-items'], { groups: 12, containers: 6, items: 18 })
  const after = readJson(path.join(outDir, 'data.json'))

  for (const categoryId of CONCRETE_CATEGORY_IDS) {
    const category = after.categories.find((entry) => entry.id === categoryId)
    const previous = before.categories.find((entry) => entry.id === categoryId)
    assert.equal(category.groups.length, previous.groups.length + 4)
    assert.equal(category.containers.length, previous.containers.length + 2)
    assert.equal(category.items.length, previous.items.length + 6)
    const itemIds = category.items.map((item) => item.id)
    assert.equal(new Set(itemIds).size, itemIds.length)
    assert.ok(itemIds.some((id) => id.includes('b001')))
    assert.ok(itemIds.some((id) => id.includes('b002')))
    collectCoordinates(after, categoryId)
  }
})

test('scale 过大导致坐标越限时显式失败并回滚', (t) => {
  const outDir = path.join(createTempDir(t, 'bulk-overflow'), 'out')
  const registry = createRegistryWith(bulkItemsTopic)
  assert.throws(
    () => generate({ outDir, topics: ['bulk-items'], scale: 2100 }, registry),
    /超出真实侧车网格上限/u,
  )
  assert.equal(fs.existsSync(outDir), false)
})
