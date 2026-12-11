import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE, readManifest, writeManifest } from '../engine/manifest.mjs'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const BATCH_ONE_BASE_TIME_MS = Date.UTC(2026, 0, 1) + 86400000
const BATCH_ONE_BASE_TIME_ISO = new Date(BATCH_ONE_BASE_TIME_MS).toISOString()

test('fresh → append → reset → clean 全生命周期', (t) => {
  const workspace = createTempDir(t, 'lifecycle')
  const outDir = path.join(workspace, 'out')
  const metaPath = path.join(outDir, '_meta.json')
  const migrationsPath = path.join(outDir, '_migrations.json')
  const dataPath = path.join(outDir, 'data.json')

  // fresh：在不存在目录中铺设必备基底。
  const fresh = generate({ outDir })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.mode, 'fresh')
  assert.equal(fresh.batchIndex, 1)
  assert.equal(fresh.batchPrefix, 'b001')
  assert.equal(fresh.preset, 'fresh-empty')
  assert.deepEqual(fresh.topics, ['base'])
  assert.equal(fresh.reused, false)
  assert.deepEqual(fresh.counts, { base: { meta: 1, migrations: 1, data: 1 } })

  assert.deepEqual(readJson(metaPath), {
    schemaVersion: fresh.dataSchemaVersion,
    dataVersion: fresh.dataVersion,
    updatedAt: BATCH_ONE_BASE_TIME_ISO,
  })
  assert.deepEqual(readJson(migrationsPath), {
    schemaVersion: 1,
    updatedAt: BATCH_ONE_BASE_TIME_MS,
    applied: [],
  })

  const doc = readJson(dataPath)
  assert.equal(doc.schemaVersion, fresh.dataSchemaVersion)
  assert.equal(doc.dataVersion, fresh.dataVersion)
  assert.equal(doc.activeCategoryId, 'folder')
  assert.deepEqual(doc.categoryOrder, ['all', 'folder', 'url', 'file'])
  assert.deepEqual(doc.categories.map((category) => category.id), ['folder', 'url', 'file'])
  for (const category of doc.categories) {
    assert.deepEqual(category.groups, [{ id: 'default', name: '默认' }])
    assert.deepEqual(category.items, [])
    assert.deepEqual(category.containers, [])
    assert.deepEqual(category.desktop, { iconLayout: { rowGap: 0, columnGap: 0, iconScale: 0.75 } })
  }
  assert.deepEqual(doc.allView, {
    items: [],
    desktop: { iconLayout: { rowGap: 0, columnGap: 0, iconScale: 0.75 } },
  })
  assert.deepEqual(doc.uiState, {
    activeCategoryId: 'all',
    groupIdByCategory: { all: 'default', folder: 'default', url: 'default', file: 'default' },
  })
  assert.equal(doc.updatedAt, BATCH_ONE_BASE_TIME_ISO)

  const freshManifest = readManifest(outDir)
  assert.equal(freshManifest.tool, 'folders-testdata')
  assert.equal(freshManifest.batches.length, 1)
  assert.equal(freshManifest.batches[0].mode, 'fresh')
  assert.deepEqual(freshManifest.batches[0].topics, ['base'])

  // append：批次顺延，且绝不复写既有基底文件。
  const bytesBeforeAppend = new Map(
    [metaPath, migrationsPath, dataPath].map((filePath) => [filePath, fs.readFileSync(filePath)]),
  )
  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.ok, true)
  assert.equal(append.mode, 'append')
  assert.equal(append.batchIndex, 2)
  assert.equal(append.batchPrefix, 'b002')
  assert.equal(append.reused, true)
  assert.deepEqual(append.counts, { base: { meta: 0, migrations: 0, data: 0 } })
  assert.equal(append.notes.length, 1)
  assert.match(append.notes[0], /复用已有基底文件/u)
  for (const [filePath, before] of bytesBeforeAppend) {
    assert.ok(fs.readFileSync(filePath).equals(before), `append 不应改写：${path.basename(filePath)}`)
  }

  const appendedManifest = readManifest(outDir)
  assert.equal(appendedManifest.batches.length, 2)
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchPrefix),
    ['b001', 'b002'],
  )

  // reset：清空重建，批次回到 1，数据回到规范化默认态。
  const reset = generate({ outDir, mode: 'reset' })
  assert.equal(reset.ok, true)
  assert.equal(reset.mode, 'reset')
  assert.equal(reset.batchIndex, 1)
  assert.equal(reset.batchPrefix, 'b001')
  assert.equal(readJson(dataPath).items, undefined)
  const resetManifest = readManifest(outDir)
  assert.equal(resetManifest.batches.length, 1)
  assert.equal(resetManifest.batches[0].mode, 'reset')

  // clean：仅凭本工具合法清单递归删除。
  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.deepEqual(cleaned, {
    ok: true,
    outDir: path.resolve(outDir),
    tool: 'folders-testdata',
    batches: 1,
  })
  assert.equal(fs.existsSync(outDir), false)
})

test('fresh 接受已存在的空目录', (t) => {
  const workspace = createTempDir(t, 'empty-fresh')
  const outDir = path.join(workspace, 'empty')
  fs.mkdirSync(outDir)
  const result = generate({ outDir })
  assert.equal(result.batchIndex, 1)
  assert.equal(fs.existsSync(path.join(outDir, MANIFEST_FILE)), true)
  assert.equal(fs.existsSync(path.join(outDir, 'data.json')), true)
})

test('append 的基准时间随批次推进，且基底时间保持不变', (t) => {
  const workspace = createTempDir(t, 'batch-time')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })
  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.batchIndex, 2)
  assert.equal(readJson(path.join(outDir, MANIFEST_FILE)).batches[1].batchIndex, 2)
  assert.equal(readJson(path.join(outDir, '_meta.json')).updatedAt, BATCH_ONE_BASE_TIME_ISO)
})

test('非生成器目录拒绝 fresh / reset / append / clean 且原文件完好', (t) => {
  const workspace = createTempDir(t, 'plain-dir')
  const dir = path.join(workspace, 'plain')
  const keepPath = path.join(dir, 'keep.txt')
  fs.mkdirSync(dir)
  fs.writeFileSync(keepPath, 'keep')

  assert.throws(() => generate({ outDir: dir }), /非空/u)
  assert.throws(() => generate({ outDir: dir, mode: 'reset' }), /没有本工具合法清单/u)
  assert.throws(() => generate({ outDir: dir, mode: 'append' }), /合法清单/u)
  assert.throws(() => clean({ outDir: dir, root: REPO_ROOT }), /缺少本工具清单/u)

  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
  assert.deepEqual(fs.readdirSync(dir), ['keep.txt'])
})

test('外来 tool 清单拒绝 clean 与 reset 且文件完好', (t) => {
  const workspace = createTempDir(t, 'foreign-manifest')
  const dir = path.join(workspace, 'foreign')
  const keepPath = path.join(dir, 'keep.txt')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), `${JSON.stringify({
    tool: 'other-tool',
    schemaVersion: 1,
    dataSchemaVersion: 1,
    dataVersion: 9,
    batches: [],
  }, null, 2)}\n`)
  fs.writeFileSync(keepPath, 'keep')

  assert.throws(() => clean({ outDir: dir, root: REPO_ROOT }), /tool/u)
  assert.throws(() => generate({ outDir: dir, mode: 'reset' }), /tool/u)
  assert.throws(() => generate({ outDir: dir }), /非空/u)

  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
  assert.equal(fs.existsSync(path.join(dir, MANIFEST_FILE)), true)
})

test('损坏清单拒绝 clean 与 reset 且文件完好', (t) => {
  const workspace = createTempDir(t, 'broken-manifest')
  const dir = path.join(workspace, 'broken')
  const keepPath = path.join(dir, 'keep.txt')
  fs.mkdirSync(dir)
  fs.writeFileSync(keepPath, 'keep')
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), '{ broken json')

  assert.throws(() => clean({ outDir: dir, root: REPO_ROOT }), /不是合法 JSON/u)
  assert.throws(() => generate({ outDir: dir, mode: 'reset' }), /不是合法 JSON/u)
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
})

test('数据契约版本不匹配拒绝 append', (t) => {
  const workspace = createTempDir(t, 'version-mismatch')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })

  const manifestPath = path.join(outDir, MANIFEST_FILE)
  const original = readJson(manifestPath)
  const dataBytes = fs.readFileSync(path.join(outDir, 'data.json'))

  const wrongDataVersion = { ...original, dataVersion: original.dataVersion + 1 }
  writeManifest(outDir, wrongDataVersion)
  assert.throws(() => generate({ outDir, mode: 'append' }), /dataVersion/u)
  assert.ok(fs.readFileSync(path.join(outDir, 'data.json')).equals(dataBytes))

  const wrongSchemaVersion = {
    ...original,
    dataSchemaVersion: original.dataSchemaVersion + 1,
  }
  writeManifest(outDir, wrongSchemaVersion)
  assert.throws(() => generate({ outDir, mode: 'append' }), /dataSchemaVersion/u)
})

test('缺少必备基底文件时 append 拒绝且不写清单', (t) => {
  const workspace = createTempDir(t, 'missing-base')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })
  fs.rmSync(path.join(outDir, 'data.json'))

  assert.throws(() => generate({ outDir, mode: 'append' }), /数据文件/u)
  assert.equal(readManifest(outDir).batches.length, 1)
})

test('standaloneRaw 主题拒绝混跑与 append', (t) => {
  const workspace = createTempDir(t, 'standalone')
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic({
    name: 'raw-pack',
    category: 'synthetic',
    description: '独立原始包测试主题',
    standaloneRaw: true,
    generate(context) {
      fs.writeFileSync(path.join(context.outDir, 'raw.txt'), 'raw')
      return { counts: { files: 1 } }
    },
  })

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: ['raw-pack', 'base'] }, registry),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append-only')
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: ['raw-pack'] }, registry),
    /不支持 --append/u,
  )
  assert.equal(fs.existsSync(appendDir), false)

  const standaloneDir = path.join(workspace, 'standalone-ok')
  const standalone = generate({ outDir: standaloneDir, topics: ['raw-pack'] }, registry)
  assert.deepEqual(standalone.topics, ['raw-pack'])
  assert.equal(fs.existsSync(path.join(standaloneDir, 'raw.txt')), true)
  assert.equal(fs.existsSync(path.join(standaloneDir, '_meta.json')), false)
})

test('fresh / reset 新建目录后主题失败会自动回滚', (t) => {
  const workspace = createTempDir(t, 'rollback')
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic({
    name: 'broken',
    category: 'custom',
    description: '用于验证回滚的失败主题',
    standaloneRaw: false,
    generate() {
      throw new Error('主题内部失败')
    },
  })

  const outDir = path.join(workspace, 'rollback-out')
  assert.throws(() => generate({ outDir, topics: ['broken'] }, registry), /主题内部失败/u)
  assert.equal(fs.existsSync(outDir), false)

  const emptyResetDir = path.join(workspace, 'rollback-reset-empty')
  fs.mkdirSync(emptyResetDir)
  assert.throws(
    () => generate({ outDir: emptyResetDir, mode: 'reset', topics: ['broken'] }, registry),
    /主题内部失败/u,
  )
  assert.equal(fs.existsSync(emptyResetDir), false)
})

test('clean 拒绝不存在的目录', (t) => {
  const workspace = createTempDir(t, 'clean-missing')
  assert.throws(
    () => clean({ outDir: path.join(workspace, 'missing'), root: REPO_ROOT }),
    /目标目录不存在/u,
  )
})
