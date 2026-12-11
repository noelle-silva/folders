import path from 'node:path'
import {
  DATA_FILE,
  META_FILE,
  MIGRATIONS_FILE,
  MIGRATIONS_SCHEMA_VERSION,
  assertDataDocContract,
  createDefaultDataDoc,
  readJsonObjectFile,
  writeDataDoc,
  writeMetaFile,
  writeMigrationsFile,
} from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { defaultRegistry } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

function assertMetaContract(meta, context) {
  if (meta.schemaVersion !== context.dataSchemaVersion) {
    throw new TestDataError(
      `数据契约元信息 schemaVersion=${String(meta.schemaVersion)} 与当前仓库 ` +
        `dataSchemaVersion=${context.dataSchemaVersion} 不一致，拒绝 --append`,
    )
  }
  if (meta.dataVersion !== context.dataVersion) {
    throw new TestDataError(
      `数据契约元信息 dataVersion=${String(meta.dataVersion)} 与当前仓库 ` +
        `dataVersion=${context.dataVersion} 不一致，拒绝 --append`,
    )
  }
  if (typeof meta.updatedAt !== 'string' || meta.updatedAt.trim() === '') {
    throw new TestDataError('数据契约元信息 updatedAt 必须是非空字符串')
  }
}

function assertMigrationsLedger(ledger) {
  if (!isPlainObject(ledger)) {
    throw new TestDataError('数据迁移账本必须是对象')
  }
  if (ledger.schemaVersion !== MIGRATIONS_SCHEMA_VERSION) {
    throw new TestDataError(
      `数据迁移账本 schemaVersion 必须是 ${MIGRATIONS_SCHEMA_VERSION}，` +
        `实际为 ${String(ledger.schemaVersion)}`,
    )
  }
  if (!Array.isArray(ledger.applied)) {
    throw new TestDataError('数据迁移账本 applied 必须是数组')
  }
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
function reuseExistingBase(context) {
  assertMetaContract(readJsonObjectFile(path.join(context.outDir, META_FILE), '数据契约元信息'), context)
  assertMigrationsLedger(
    readJsonObjectFile(path.join(context.outDir, MIGRATIONS_FILE), '数据迁移账本'),
  )
  const doc = readJsonObjectFile(path.join(context.outDir, DATA_FILE), '数据文件')
  assertDataDocContract(doc, context)

  return {
    counts: { meta: 0, migrations: 0, data: 0 },
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

function writeFreshBase(context) {
  writeMetaFile(context.outDir, {
    dataSchemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    updatedAt: context.baseTimeISO,
  })
  writeMigrationsFile(context.outDir, { updatedAtMs: context.baseTimeMs })
  writeDataDoc(
    context.outDir,
    createDefaultDataDoc({
      dataSchemaVersion: context.dataSchemaVersion,
      dataVersion: context.dataVersion,
      updatedAt: context.baseTimeISO,
    }),
  )

  return {
    counts: { meta: 1, migrations: 1, data: 1 },
    notes: [],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：数据契约元信息、迁移账本与规范化默认 data.json',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
