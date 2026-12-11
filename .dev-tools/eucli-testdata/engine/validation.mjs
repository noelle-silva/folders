import { TestDataError } from './errors.mjs'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new TestDataError(`${label} 必须是对象`)
  }
}

export function assertNonEmptyString(value, label) {
  if (!isNonEmptyString(value)) {
    throw new TestDataError(`${label} 必须是非空字符串`)
  }
}

export function assertPositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TestDataError(`${label} 必须是正整数`)
  }
}

export function assertNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TestDataError(`${label} 必须是非负安全整数`)
  }
}

export function assertSafeInteger(value, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是安全整数`)
  }
}

export function assertBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new TestDataError(`${label} 必须是布尔值`)
  }
}

export function assertStringArray(value, label) {
  if (!Array.isArray(value)) {
    throw new TestDataError(`${label} 必须是字符串数组`)
  }
  value.forEach((item, index) => {
    if (typeof item !== 'string') {
      throw new TestDataError(`${label}[${index}] 必须是字符串`)
    }
  })
}

// 稳定序列化：对象键排序后再序列化，用于比较两条记录的语义一致性。
export function stableStringify(value) {
  return JSON.stringify(sortValue(value))
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue)
  if (isPlainObject(value)) {
    const sorted = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortValue(value[key])
    }
    return sorted
  }
  return value
}

export function deepCloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}
