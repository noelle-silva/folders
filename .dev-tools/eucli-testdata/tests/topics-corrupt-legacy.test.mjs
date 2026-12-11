import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE } from '../engine/manifest.mjs'
import { loadDataContractVersion } from '../engine/paths.mjs'
import { defaultRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { corruptAndLegacyTopic } from '../topics/corrupt-and-legacy.mjs'
import { REPO_ROOT, assertSameTree, createRegistryWith, createTempDir } from './test-helpers.mjs'

const TOPIC_NAME = 'corrupt-and-legacy'
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00Z'
const CONTRACT = loadDataContractVersion(REPO_ROOT)
const VARIANT_NAMES = Object.freeze(['corrupt-data', 'corrupt-migrations', 'future-version'])
const VARIANT_FILE_NAMES = Object.freeze(['_meta.json', '_migrations.json', 'data.json'])

const INPUT_CASES = Object.freeze([
  { id: 'corrupt-data', spec: '{"variant":"corrupt-data"}', variants: ['corrupt-data'] },
  { id: 'corrupt-migrations', spec: '{"variant":"corrupt-migrations"}', variants: ['corrupt-migrations'] },
  { id: 'future-version', spec: '{"variant":"future-version"}', variants: ['future-version'] },
  { id: 'all-variants', spec: '{"variant":"all-variants"}', variants: VARIANT_NAMES },
  { id: 'empty-variant', spec: '{"variant":""}', variants: VARIANT_NAMES },
  { id: 'default', spec: null, variants: VARIANT_NAMES },
])

function readVariantFile(outDir, variant, fileName) {
  return fs.readFileSync(path.join(outDir, variant, fileName), 'utf8')
}

// 逐一核验冻结变体的内容特征：合法文件可解析，损坏文件必然解析失败。
function verifyFrozenVariant(outDir, variant) {
  const meta = JSON.parse(readVariantFile(outDir, variant, '_meta.json'))
  const migrationsText = readVariantFile(outDir, variant, '_migrations.json')
  const dataText = readVariantFile(outDir, variant, 'data.json')
  assert.equal(meta.updatedAt, FROZEN_TIMESTAMP)

  if (variant === 'corrupt-data') {
    assert.equal(meta.dataVersion, CONTRACT.dataVersion)
    assert.throws(() => JSON.parse(dataText), SyntaxError)
    assert.match(dataText, /"categories"/u)
    assert.equal(dataText.trimEnd().endsWith('}'), false)
    const migrations = JSON.parse(migrationsText)
    assert.equal(migrations.schemaVersion, 1)
    assert.deepEqual(migrations.applied, [])
    return
  }

  if (variant === 'corrupt-migrations') {
    assert.equal(meta.dataVersion, CONTRACT.dataVersion)
    assert.throws(() => JSON.parse(migrationsText), SyntaxError)
    assert.match(migrationsText, /"applied"/u)
    assert.equal(migrationsText.trimEnd().endsWith('}'), false)
    const data = JSON.parse(dataText)
    assert.equal(data.dataVersion, CONTRACT.dataVersion)
    return
  }

  if (variant === 'future-version') {
    assert.equal(meta.dataVersion, 999)
    const migrations = JSON.parse(migrationsText)
    assert.equal(migrations.schemaVersion, 1)
    const data = JSON.parse(dataText)
    assert.equal(data.schemaVersion, CONTRACT.schemaVersion)
    assert.equal(data.dataVersion, 999)
    return
  }

  assert.fail(`未知变体：${variant}`)
}

test('主题声明为 legacy 独立原始主题并自动注册进默认注册表', () => {
  assert.equal(corruptAndLegacyTopic.name, TOPIC_NAME)
  assert.equal(corruptAndLegacyTopic.category, 'legacy')
  assert.equal(corruptAndLegacyTopic.standaloneRaw, true)
  assert.equal(typeof corruptAndLegacyTopic.generate, 'function')

  const registered = defaultRegistry.listTopics().find((topic) => topic.name === TOPIC_NAME)
  assert.ok(registered)
  assert.equal(registered.category, 'legacy')
  assert.equal(registered.standaloneRaw, true)
})

test('与常规主题混跑及 --append 均被引擎明确拒绝', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-reject')
  const registry = createRegistryWith(corruptAndLegacyTopic)

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: [TOPIC_NAME, 'base'] }, registry),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append')
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: [TOPIC_NAME] }, registry),
    /不支持 --append/u,
  )
  assert.equal(fs.existsSync(appendDir), false)
})

test('全部输入形式的落盘路径、冻结内容与两次运行逐字节一致', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-inputs')
  const registry = createRegistryWith(corruptAndLegacyTopic)

  for (const inputCase of INPUT_CASES) {
    const firstDir = path.join(workspace, `${inputCase.id}-first`)
    const secondDir = path.join(workspace, `${inputCase.id}-second`)
    const request = { topics: [TOPIC_NAME], outDir: firstDir }
    if (inputCase.spec !== null) request.customSpecRaw = inputCase.spec

    const first = generate(request, registry)
    const second = generate({ ...request, outDir: secondDir }, registry)

    assert.deepEqual(first.topics, [TOPIC_NAME])
    assert.equal(first.counts[TOPIC_NAME].variants, inputCase.variants.length)
    assert.equal(first.counts[TOPIC_NAME].files, inputCase.variants.length * 3)
    assert.deepEqual(second.counts, first.counts)
    assertSameTree(firstDir, secondDir)

    assert.deepEqual(fs.readdirSync(firstDir).sort(), [MANIFEST_FILE, ...inputCase.variants].sort())
    for (const variant of inputCase.variants) {
      assert.deepEqual(fs.readdirSync(path.join(firstDir, variant)).sort(), [...VARIANT_FILE_NAMES].sort())
      verifyFrozenVariant(firstDir, variant)
    }
  }
})

test('未知变体、坏 JSON 与非对象规格均显式报错并列出全部合法变体', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-errors')
  const registry = createRegistryWith(corruptAndLegacyTopic)
  const cases = [
    { id: 'unknown', raw: '{"variant":"mystery"}', pattern: /未知变体/u },
    { id: 'bad-json', raw: '{"variant":', pattern: /不是合法 JSON/u },
    { id: 'non-object', raw: '["future-version"]', pattern: /JSON 对象/u },
    { id: 'non-string', raw: '{"variant":42}', pattern: /必须是字符串/u },
    { id: 'unknown-key', raw: '{"variant":"corrupt-data","extra":true}', pattern: /未知字段：extra/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.id)
    let captured = null
    assert.throws(
      () => generate({ topics: [TOPIC_NAME], outDir, customSpecRaw: item.raw }, registry),
      (error) => {
        captured = error
        assert.match(error.message, item.pattern)
        for (const variantName of [...VARIANT_NAMES, 'all-variants']) {
          assert.ok(error.message.includes(variantName), `错误消息应列出合法变体：${variantName}`)
        }
        return true
      },
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false)
  }
})

test('clean 依据清单彻底回收含全部变体子目录的输出目录', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-clean')
  const registry = createRegistryWith(corruptAndLegacyTopic)
  const outDir = path.join(workspace, 'out')
  generate({ topics: [TOPIC_NAME], outDir }, registry)

  for (const variant of VARIANT_NAMES) {
    assert.ok(fs.existsSync(path.join(outDir, variant)))
  }
  assert.ok(fs.existsSync(path.join(outDir, MANIFEST_FILE)))

  const result = clean({ outDir, root: REPO_ROOT })
  assert.equal(result.ok, true)
  assert.equal(result.batches, 1)
  assert.equal(fs.existsSync(outDir), false)
})
