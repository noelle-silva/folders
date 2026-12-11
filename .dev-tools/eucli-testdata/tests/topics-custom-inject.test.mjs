import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { TestDataError } from '../engine/errors.mjs'
import { generate } from '../engine/runner.mjs'
import { customInjectTopic } from '../topics/custom-inject.mjs'
import { createRegistryWith, createTempDir, readJson } from './test-helpers.mjs'

// 负面用例的输入在运行时拼接，源码不出现宿主机盘符路径字面量。
const HOST_ABSOLUTE_PATH = ['C', ':', '\\', 'Users', '\\', 'demo'].join('')

const FULL_SPEC = {
  groups: [
    { categoryId: 'folder', id: 'custom-group-1', name: '自定义分组' },
    { categoryId: 'url', id: 'custom-group-2', name: '自定义网址分组' },
  ],
  items: [
    {
      categoryId: 'folder',
      id: 'custom-item-1',
      name: '自定义收藏目录',
      target: { kind: 'folder', path: 'placeholder/custom/dir-1' },
      groupId: 'custom-group-1',
      layout: { x: 40, y: 40 },
      icon: { kind: 'color', color: '#8fa99b' },
    },
    {
      categoryId: 'url',
      id: 'custom-item-2',
      name: '自定义网址',
      target: { kind: 'url', url: 'https://example.invalid/custom/page' },
      groupId: 'custom-group-2',
      pageOrder: 7,
    },
  ],
  allView: [
    { categoryId: 'folder', itemId: 'custom-item-1', layout: { x: 42, y: 42 } },
    { categoryId: 'url', itemId: 'custom-item-2' },
  ],
}

function generateFull(t, outDir, mode = 'fresh') {
  const registry = createRegistryWith(customInjectTopic)
  return generate(
    { outDir, mode, topics: ['custom-inject'], customSpecRaw: JSON.stringify(FULL_SPEC) },
    registry,
  )
}

test('custom-inject 定向追加分组、条目与聚合视图标记', (t) => {
  const outDir = path.join(createTempDir(t, 'custom-ok'), 'out')
  const result = generateFull(t, outDir)
  assert.deepEqual(result.counts['custom-inject'], { groups: 2, items: 2, allView: 2 })

  const doc = readJson(path.join(outDir, 'data.json'))
  const folder = doc.categories.find((category) => category.id === 'folder')
  const url = doc.categories.find((category) => category.id === 'url')

  assert.deepEqual(folder.groups.find((group) => group.id === 'custom-group-1'), {
    id: 'custom-group-1',
    name: '自定义分组',
  })
  const folderItem = folder.items.find((item) => item.id === 'custom-item-1')
  assert.equal(folderItem.name, '自定义收藏目录')
  assert.deepEqual(folderItem.target, { kind: 'folder', path: 'placeholder/custom/dir-1' })
  assert.equal(folderItem.groupId, 'custom-group-1')
  assert.deepEqual(folderItem.layout, { x: 40, y: 40 })
  assert.deepEqual(folderItem.icon, { kind: 'color', color: '#8FA99B' })

  const urlItem = url.items.find((item) => item.id === 'custom-item-2')
  assert.equal(urlItem.pageOrder, 7)
  assert.deepEqual(urlItem.target, { kind: 'url', url: 'https://example.invalid/custom/page' })

  assert.deepEqual(doc.allView.items[0], {
    categoryId: 'folder',
    itemId: 'custom-item-1',
    pageOrder: 0,
    layout: { x: 42, y: 42 },
  })
  assert.deepEqual(doc.allView.items[1], {
    categoryId: 'url',
    itemId: 'custom-item-2',
    pageOrder: 1,
  })
  assert.equal(doc.uiState.activeCategoryId, 'all')
})

test('custom-inject 同一规格跨批次幂等去重共存', (t) => {
  const outDir = path.join(createTempDir(t, 'custom-retry'), 'out')
  generateFull(t, outDir)
  const firstBytes = fs.readFileSync(path.join(outDir, 'data.json'))

  const appended = generateFull(t, outDir, 'append')
  assert.equal(appended.batchIndex, 2)
  assert.deepEqual(appended.counts['custom-inject'], { groups: 2, items: 2, allView: 2 })
  assert.ok(
    fs.readFileSync(path.join(outDir, 'data.json')).equals(firstBytes),
    '同一规格重复追加不应改写数据文件',
  )
})

test('custom-inject 空规格、非法 JSON 与未知字段均显式报错', (t) => {
  const workspace = createTempDir(t, 'custom-errors')
  const registry = createRegistryWith(customInjectTopic)
  const cases = [
    { name: 'missing-raw', raw: null, pattern: /custom-inject 需要/u },
    { name: 'empty-object', raw: '{}', pattern: /规格为空/u },
    { name: 'empty-arrays', raw: '{"groups":[],"items":[],"allView":[]}', pattern: /规格为空/u },
    { name: 'invalid-json', raw: '{invalid', pattern: /不是合法 JSON/u },
    { name: 'not-object', raw: '[]', pattern: /必须是 JSON 对象/u },
    { name: 'unknown-top', raw: '{"extra":{}}', pattern: /未知字段：extra/u },
    {
      name: 'unknown-group-field',
      raw: JSON.stringify({ groups: [{ categoryId: 'folder', id: 'g', name: 'n', extra: 1 }] }),
      pattern: /未知字段：extra/u,
    },
    {
      name: 'bad-category',
      raw: JSON.stringify({ groups: [{ categoryId: 'all', id: 'g', name: 'n' }] }),
      pattern: /categoryId 必须是/u,
    },
    {
      name: 'target-kind-mismatch',
      raw: JSON.stringify({ items: [{
        categoryId: 'folder',
        id: 'i',
        name: 'n',
        target: { kind: 'url', url: 'https://example.invalid/x' },
        groupId: 'default',
      }] }),
      pattern: /target.kind 必须与分类 folder 一致/u,
    },
    {
      name: 'host-absolute-path',
      raw: JSON.stringify({ items: [{
        categoryId: 'folder',
        id: 'i',
        name: 'n',
        target: { kind: 'folder', path: HOST_ABSOLUTE_PATH },
        groupId: 'default',
      }] }),
      pattern: /宿主机绝对路径/u,
    },
    {
      name: 'unknown-group',
      raw: JSON.stringify({ groups: [{ categoryId: 'folder', id: 'g', name: 'n' }], items: [{
        categoryId: 'folder',
        id: 'i',
        name: 'n',
        target: { kind: 'folder', path: 'placeholder/x' },
        groupId: 'missing',
      }] }),
      pattern: /不存在的分组/u,
    },
    {
      name: 'missing-allview-source',
      raw: JSON.stringify({ allView: [{ categoryId: 'folder', itemId: 'nope' }] }),
      pattern: /引用的条目不存在/u,
    },
    {
      name: 'bad-layout',
      raw: JSON.stringify({ items: [{
        categoryId: 'folder',
        id: 'i',
        name: 'n',
        target: { kind: 'folder', path: 'placeholder/x' },
        groupId: 'default',
        layout: { x: -1, y: 0 },
      }] }),
      pattern: /layout.x 必须是/u,
    },
    {
      name: 'bad-icon-color',
      raw: JSON.stringify({ items: [{
        categoryId: 'folder',
        id: 'i',
        name: 'n',
        target: { kind: 'folder', path: 'placeholder/x' },
        groupId: 'default',
        icon: { kind: 'color', color: '#FFFFFF' },
      }] }),
      pattern: /图标颜色/u,
    },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.name)
    let captured = null
    assert.throws(
      () => generate({ outDir, topics: ['custom-inject'], customSpecRaw: item.raw }, registry),
      (error) => {
        captured = error
        assert.ok(error instanceof TestDataError)
        assert.match(error.message, item.pattern)
        return true
      },
      `${item.name} 未按其语义显式报错`,
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false, `${item.name} 失败后应回滚输出目录`)
  }
})

test('custom-inject 同 ID 异内容立即失败，不静默覆盖', (t) => {
  const outDir = path.join(createTempDir(t, 'custom-conflict'), 'out')
  generateFull(t, outDir)
  const docBytes = fs.readFileSync(path.join(outDir, 'data.json'))
  const registry = createRegistryWith(customInjectTopic)
  const conflicting = {
    groups: [{ categoryId: 'folder', id: 'custom-group-1', name: '被篡改的分组名' }],
  }

  assert.throws(
    () => generate({
      outDir,
      mode: 'append',
      topics: ['custom-inject'],
      customSpecRaw: JSON.stringify(conflicting),
    }, registry),
    /已存在且内容不同/u,
  )
  assert.ok(fs.readFileSync(path.join(outDir, 'data.json')).equals(docBytes))
})
