import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from '../engine/atomic-file.mjs'
import {
  DATA_FILE,
  META_FILE,
  MIGRATIONS_FILE,
  MIGRATIONS_SCHEMA_VERSION,
  createDefaultDataDoc,
} from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 全部冻结快照的时间戳固定不变，绝不读取当前时钟。
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00Z'
const FROZEN_TIMESTAMP_MS = 1704067200000
const ALL_VARIANTS_SELECTOR = 'all-variants'

const VARIANT_NAMES = Object.freeze(['corrupt-data', 'corrupt-migrations', 'future-version'])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

function buildMeta(context, dataVersion) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion,
    updatedAt: FROZEN_TIMESTAMP,
  }
}

function buildMigrations() {
  return {
    schemaVersion: MIGRATIONS_SCHEMA_VERSION,
    updatedAt: FROZEN_TIMESTAMP_MS,
    applied: [],
  }
}

function buildData(context, dataVersion) {
  const doc = createDefaultDataDoc({
    dataSchemaVersion: context.dataSchemaVersion,
    dataVersion,
    updatedAt: FROZEN_TIMESTAMP,
  })
  doc.dataVersion = dataVersion
  return doc
}

// data.json 被写入过程中截断：命中启动期 json.Unmarshal 失败路径。
function buildCorruptDataText(context) {
  return [
    '{',
    `  "schemaVersion": ${context.dataSchemaVersion},`,
    `  "dataVersion": ${context.dataVersion},`,
    '  "activeCategoryId": "folder",',
    '  "categoryOrder": ["all", "folder", "url", "file"],',
    '  "categories": [',
    '',
  ].join('\n')
}

// 迁移账本被截断：命中 loadMigrationState 的 json.Unmarshal 失败路径。
function buildCorruptMigrationsText() {
  return [
    '{',
    `  "schemaVersion": ${MIGRATIONS_SCHEMA_VERSION},`,
    `  "updatedAt": ${FROZEN_TIMESTAMP_MS},`,
    '  "applied": [',
    '',
  ].join('\n')
}

// 每个变体都是完整的真实数据目录三件套，只在指定维度刻意破坏。
function buildVariantFiles(context, variantName) {
  if (variantName === 'future-version') {
    return {
      [META_FILE]: buildMeta(context, 999),
      [MIGRATIONS_FILE]: buildMigrations(),
      [DATA_FILE]: buildData(context, 999),
    }
  }
  if (variantName === 'corrupt-data') {
    return {
      [META_FILE]: buildMeta(context, context.dataVersion),
      [MIGRATIONS_FILE]: buildMigrations(),
      [DATA_FILE]: buildCorruptDataText(context),
    }
  }
  if (variantName === 'corrupt-migrations') {
    return {
      [META_FILE]: buildMeta(context, context.dataVersion),
      [MIGRATIONS_FILE]: buildCorruptMigrationsText(),
      [DATA_FILE]: buildData(context, context.dataVersion),
    }
  }
  throw new TestDataError(`未知变体：${variantName}`)
}

function variantError(reason) {
  return new TestDataError(`corrupt-and-legacy ${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(
      `corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`,
      { cause: error },
    )
  }
  if (!isPlainObject(spec)) {
    throw variantError('的 customSpecRaw 必须是形如 {"variant":"future-version"} 的 JSON 对象')
  }
  const unknownKeys = Object.keys(spec).filter((key) => key !== 'variant')
  if (unknownKeys.length > 0) {
    throw variantError(`的 customSpecRaw 含未知字段：${unknownKeys.join('、')}`)
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`的未知变体「${rawVariant}」`)
  }
  return [variant]
}

function writeVariant(outDir, context, variantName) {
  const variantDir = path.join(outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })
  const files = buildVariantFiles(context, variantName)
  for (const [fileName, content] of Object.entries(files)) {
    if (typeof content === 'string') {
      writeFileAtomic(path.join(variantDir, fileName), content)
    } else {
      writeJsonAtomic(path.join(variantDir, fileName), content)
    }
  }
  return Object.keys(files).length
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结高版本、损坏数据与损坏迁移账本的隔离样本',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    let files = 0
    for (const variantName of variants) {
      files += writeVariant(context.outDir, context, variantName)
    }
    return {
      counts: { variants: variants.length, files },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
