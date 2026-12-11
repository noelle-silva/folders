import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  resolveAdjacentCategoryId,
  type CategoryNavigationBoundary,
  type CategoryNavigationDirection,
} from './categorySelection'
import { parseClipboardTextTarget } from './clipboardTextTarget'
import {
  createFolderGridMetrics,
  DESKTOP_ICON_GAP_MAX,
  DESKTOP_ICON_GAP_MIN,
  DESKTOP_ICON_SCALE_MAX,
  DESKTOP_ICON_SCALE_MIN,
  normalizeDesktopIconLayout,
  type FolderGridMetrics,
} from './folder-grid/iconLayout'
import { groupContainerCount, groupIdForPage, groupItemCount, itemHasGroup, itemMatchesGroup } from './groupMembership'
import {
  rememberGroupSelection,
  resolveAdjacentGroupId,
  resolveGroupSelection,
  type GroupSelectionByCategory,
} from './groupSelection'
import { assertItemCreationTarget, containerItemCreationTarget, desktopItemCreationTarget } from './itemCreationTarget'
import type {
  CategoryWorkspace,
  CollectionContainer,
  CollectionGroup,
  CollectionItem,
  CollectionTarget,
  CollectionViewCategoryId,
  DesktopIconLayout,
} from './types'

// 域纯函数属性测试：固定种子 + 固定运行次数，只从 PROPERTY_SEED 读取复现种子。
// 任何取值都不得依赖时钟或 Math.random，保证同一 seed 的输出完全可复现。
const DEFAULT_SEED = 20261210
const NUM_RUNS = 100

function resolvePropertySeed(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_SEED
  const value = raw.trim()
  if (!/^\d+$/.test(value)) {
    throw new Error(`PROPERTY_SEED 必须是安全非负整数，收到：${JSON.stringify(raw)}`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`PROPERTY_SEED 必须是安全非负整数，收到：${JSON.stringify(raw)}`)
  }
  return parsed
}

const PROPERTY_SEED = resolvePropertySeed(process.env.PROPERTY_SEED)
const PROPERTY_OPTIONS = { seed: PROPERTY_SEED, numRuns: NUM_RUNS }

const CATEGORY_IDS = ['all', 'folder', 'url', 'file'] as const satisfies readonly CollectionViewCategoryId[]

const categoryIdArb = fc.constantFrom<CollectionViewCategoryId>(...CATEGORY_IDS)
const directionArb = fc.constantFrom<CategoryNavigationDirection>('previous', 'next')
const boundaryArb = fc.constantFrom<CategoryNavigationBoundary>('wrap', 'stop')
const groupIdArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,10}$/)

const groupArb: fc.Arbitrary<CollectionGroup> = fc.record({
  id: groupIdArb,
  name: fc.string({ maxLength: 12 }),
})

const itemTargetArb = fc.constant<CollectionTarget>({ kind: 'folder', path: 'fixtures/sample' })

const itemArb: fc.Arbitrary<CollectionItem> = fc.record({
  id: fc.stringMatching(/^item-[A-Za-z0-9]{1,6}$/),
  name: fc.string({ maxLength: 10 }),
  target: itemTargetArb,
  groupId: fc.oneof(fc.constant(''), groupIdArb),
  pageOrder: fc.nat({ max: 9 }),
  createdAt: fc.constant('2026-01-01T00:00:00.000Z'),
  updatedAt: fc.constant('2026-01-01T00:00:00.000Z'),
  createdAtMs: fc.nat({ max: 2_000_000_000_000 }),
  updatedAtMs: fc.nat({ max: 2_000_000_000_000 }),
})

const containerArb: fc.Arbitrary<CollectionContainer> = fc.record({
  id: fc.stringMatching(/^container-[A-Za-z0-9]{1,6}$/),
  name: fc.string({ maxLength: 10 }),
  groupId: fc.oneof(fc.constant(''), groupIdArb),
  pageOrder: fc.nat({ max: 9 }),
  createdAt: fc.constant('2026-01-01T00:00:00.000Z'),
  updatedAt: fc.constant('2026-01-01T00:00:00.000Z'),
  createdAtMs: fc.nat({ max: 2_000_000_000_000 }),
  updatedAtMs: fc.nat({ max: 2_000_000_000_000 }),
})

function makeWorkspace(
  groups: CollectionGroup[],
  items: CollectionItem[],
  containers: CollectionContainer[],
): CategoryWorkspace {
  return {
    id: 'folder',
    groups,
    items,
    containers,
    desktop: { iconLayout: { rowGap: 0, columnGap: 0, iconScale: 1 } },
  }
}

function makeContainer(id: string, groupId: string): CollectionContainer {
  return {
    id,
    name: id,
    groupId,
    pageOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAtMs: 0,
    updatedAtMs: 0,
  }
}

const workspaceArb: fc.Arbitrary<CategoryWorkspace> = fc.record({
  groups: fc.uniqueArray(groupArb, { selector: group => group.id, maxLength: 6 }),
  items: fc.array(itemArb, { maxLength: 8 }),
  containers: fc.array(containerArb, { maxLength: 5 }),
}).map(({ groups, items, containers }) => makeWorkspace(groups, items, containers))

const WILD_NUMBER = fc.oneof(
  fc.double({ noNaN: false, noDefaultInfinity: false }),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
)

const wildLayoutArb: fc.Arbitrary<Partial<DesktopIconLayout> | null | undefined> = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.constant({}),
  fc.record({
    rowGap: fc.option(WILD_NUMBER, { nil: undefined }),
    columnGap: fc.option(WILD_NUMBER, { nil: undefined }),
    iconScale: fc.option(WILD_NUMBER, { nil: undefined }),
  }),
)

const NUMERIC_METRIC_KEYS = [
  'cellHeight',
  'cellWidth',
  'containerPreviewGap',
  'containerPreviewPadding',
  'containerPreviewSize',
  'containerSurfaceRadius',
  'containerSurfaceSize',
  'contentWidth',
  'detailFontSize',
  'iconRadius',
  'iconScale',
  'iconSize',
  'itemHeight',
  'itemWidth',
  'columnGap',
  'minHeight',
  'padding',
  'rowGap',
  'titleFontSize',
] as const satisfies readonly (keyof FolderGridMetrics)[]

function toSelectionRecord(entries: Array<[CollectionViewCategoryId, string]>): GroupSelectionByCategory {
  const selections: GroupSelectionByCategory = {}
  for (const [categoryId, groupId] of entries) selections[categoryId] = groupId
  return selections
}

describe('属性 · 类别相邻切换', () => {
  it('任意类别序与选值下切换结果始终落在类别序内', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(categoryIdArb, { maxLength: CATEGORY_IDS.length }),
        categoryIdArb,
        directionArb,
        boundaryArb,
        (order, current, direction, boundary) => {
          const next = resolveAdjacentCategoryId(order, current, direction, boundary)
          if (next !== null) expect(order).toContain(next)
        },
      ),
      PROPERTY_OPTIONS,
    )
  })

  it('双成员及以上类别序的相邻切换可逆且停止模式不越界', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(categoryIdArb, { minLength: 2, maxLength: CATEGORY_IDS.length }),
        fc.nat(),
        directionArb,
        (order, offset, direction) => {
          const current = order[offset % order.length]
          const reverse = direction === 'next' ? 'previous' : 'next'
          const wrapped = resolveAdjacentCategoryId(order, current, direction, 'wrap')
          expect(wrapped).not.toBeNull()
          expect(resolveAdjacentCategoryId(order, wrapped!, reverse, 'wrap')).toBe(current)

          const stopped = resolveAdjacentCategoryId(order, current, direction, 'stop')
          if (stopped !== null) expect(stopped).toBe(wrapped)
          else expect(wrapped).not.toBeNull()
        },
      ),
      PROPERTY_OPTIONS,
    )
  })
})

describe('属性 · 分组归属计数', () => {
  it('分组 ID 归一化幂等且首尾空白不影响匹配结果', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), rawGroupId => {
        const normalized = groupIdForPage(rawGroupId)
        expect(normalized).toBe(rawGroupId.trim())
        expect(groupIdForPage(normalized)).toBe(normalized)
      }),
      PROPERTY_OPTIONS,
    )

    fc.assert(
      fc.property(itemArb, fc.string({ maxLength: 20 }), (item, rawGroupId) => {
        expect(itemHasGroup(item, rawGroupId)).toBe(item.groupId === rawGroupId)
        expect(itemMatchesGroup(item, rawGroupId)).toBe(itemHasGroup(item, groupIdForPage(rawGroupId)))
        expect(itemMatchesGroup(item, ` \t${rawGroupId}\n `)).toBe(itemMatchesGroup(item, rawGroupId))
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('项目与收纳夹计数非负且与过滤结果长度一致', () => {
    fc.assert(
      fc.property(workspaceArb, fc.string({ maxLength: 12 }), (workspace, groupId) => {
        const itemCount = groupItemCount(workspace, groupId)
        expect(itemCount).toBeGreaterThanOrEqual(0)
        expect(itemCount).toBeLessThanOrEqual(workspace.items.length)
        expect(itemCount).toBe(workspace.items.filter(item => itemHasGroup(item, groupId)).length)

        const containerCount = groupContainerCount(workspace, groupId)
        expect(containerCount).toBeGreaterThanOrEqual(0)
        expect(containerCount).toBeLessThanOrEqual(workspace.containers.length)
        expect(containerCount).toBe(workspace.containers.filter(container => container.groupId === groupId).length)
      }),
      PROPERTY_OPTIONS,
    )
  })
})

describe('属性 · 分组选择', () => {
  it('空与非空分组列表的选择均闭合且幂等', () => {
    fc.assert(
      fc.property(workspaceArb, fc.string({ maxLength: 20 }), (workspace, preferredGroupId) => {
        const resolved = resolveGroupSelection(workspace, preferredGroupId)
        if (workspace.groups.length === 0) expect(resolved).toBe('')
        else expect(workspace.groups.some(group => group.id === resolved)).toBe(true)
        expect(resolveGroupSelection(workspace, resolved)).toBe(resolved)

        const trimmed = preferredGroupId.trim()
        if (trimmed && workspace.groups.some(group => group.id === trimmed)) expect(resolved).toBe(trimmed)
      }),
      PROPERTY_OPTIONS,
    )

    expect(resolveGroupSelection(makeWorkspace([], [], []), 'anything')).toBe('')
  })

  it('记忆分组选择不篡改其他类别键且不修改入参', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(categoryIdArb, fc.string({ maxLength: 12 })), { maxLength: 5 }),
        categoryIdArb,
        fc.string({ maxLength: 12 }),
        (entries, categoryId, groupId) => {
          const selections = toSelectionRecord(entries)
          const snapshot = { ...selections }
          const next = rememberGroupSelection(selections, categoryId, groupId)

          expect(next).not.toBe(selections)
          expect(next[categoryId]).toBe(groupId.trim())
          for (const key of Object.keys(selections) as CollectionViewCategoryId[]) {
            if (key === categoryId) continue
            expect(next[key]).toBe(selections[key])
          }
          expect(selections).toEqual(snapshot)
        },
      ),
      PROPERTY_OPTIONS,
    )
  })

  it('相邻分组切换在分组集合内闭合且可逆', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(groupArb, { selector: group => group.id, maxLength: 6 }),
        fc.string({ maxLength: 12 }),
        directionArb,
        boundaryArb,
        (groups, currentGroupId, direction, boundary) => {
          const workspace = makeWorkspace(groups, [], [])
          const next = resolveAdjacentGroupId(workspace, currentGroupId, direction, boundary)
          if (next !== null) expect(groups.some(group => group.id === next)).toBe(true)
        },
      ),
      PROPERTY_OPTIONS,
    )

    fc.assert(
      fc.property(
        fc.uniqueArray(groupArb, { selector: group => group.id, minLength: 2, maxLength: 6 }),
        fc.nat(),
        directionArb,
        (groups, offset, direction) => {
          const workspace = makeWorkspace(groups, [], [])
          const currentGroupId = groups[offset % groups.length].id
          const reverse = direction === 'next' ? 'previous' : 'next'
          const wrapped = resolveAdjacentGroupId(workspace, currentGroupId, direction, 'wrap')
          expect(wrapped).not.toBeNull()
          expect(resolveAdjacentGroupId(workspace, wrapped!, reverse, 'wrap')).toBe(currentGroupId)

          const stopped = resolveAdjacentGroupId(workspace, currentGroupId, direction, 'stop')
          if (stopped !== null) expect(stopped).toBe(wrapped)
        },
      ),
      PROPERTY_OPTIONS,
    )

    expect(resolveAdjacentGroupId(makeWorkspace([], [], []), 'anything', 'next', 'wrap')).toBeNull()
  })
})

describe('属性 · 桌面图标布局归一化', () => {
  it('任意极端数值归一化后闭合并按整数与两位小数量化', () => {
    fc.assert(
      fc.property(wildLayoutArb, layout => {
        const normalized = normalizeDesktopIconLayout(layout)

        expect(Number.isInteger(normalized.rowGap)).toBe(true)
        expect(Number.isInteger(normalized.columnGap)).toBe(true)
        expect(normalized.rowGap).toBeGreaterThanOrEqual(DESKTOP_ICON_GAP_MIN)
        expect(normalized.rowGap).toBeLessThanOrEqual(DESKTOP_ICON_GAP_MAX)
        expect(normalized.columnGap).toBeGreaterThanOrEqual(DESKTOP_ICON_GAP_MIN)
        expect(normalized.columnGap).toBeLessThanOrEqual(DESKTOP_ICON_GAP_MAX)
        expect(normalized.iconScale).toBeGreaterThanOrEqual(DESKTOP_ICON_SCALE_MIN)
        expect(normalized.iconScale).toBeLessThanOrEqual(DESKTOP_ICON_SCALE_MAX)
        expect(Math.abs(normalized.iconScale * 100 - Math.round(normalized.iconScale * 100))).toBeLessThan(1e-9)

        expect(normalizeDesktopIconLayout(normalized)).toEqual(normalized)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('派生网格尺寸为有限正数且只由归一化布局决定', () => {
    fc.assert(
      fc.property(wildLayoutArb, layout => {
        const normalized = normalizeDesktopIconLayout(layout)
        const metrics = createFolderGridMetrics(layout)

        expect(createFolderGridMetrics(normalized)).toEqual(metrics)
        for (const key of NUMERIC_METRIC_KEYS) expect(Number.isFinite(metrics[key])).toBe(true)

        expect(metrics.itemWidth).toBeGreaterThan(0)
        expect(metrics.itemHeight).toBeGreaterThan(0)
        expect(metrics.cellWidth).toBeGreaterThan(0)
        expect(metrics.cellHeight).toBeGreaterThan(0)
        expect(metrics.iconScale).toBe(normalized.iconScale)
        expect(metrics.rowGap).toBe(normalized.rowGap)
        expect(metrics.columnGap).toBe(normalized.columnGap)
        expect(metrics.cellWidth).toBe(metrics.itemWidth + normalized.columnGap)
        expect(metrics.cellHeight).toBe(metrics.itemHeight + normalized.rowGap)
      }),
      PROPERTY_OPTIONS,
    )
  })
})

describe('属性 · 剪贴板文本与项目创建目标', () => {
  it('任意剪贴板文本解析永不抛错且结果自洽', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), text => {
        expect(() => parseClipboardTextTarget(text)).not.toThrow()
        const parsed = parseClipboardTextTarget(text)
        if (!parsed) return

        if (parsed.kind === 'url') {
          expect(parsed.categoryId).toBe('url')
          expect(parsed.target).toMatch(/^https?:\/\//i)
          expect(parsed.name.length).toBeGreaterThan(0)
          return
        }

        expect(parsed.target.length).toBeGreaterThan(0)
        expect(parsed.target).toBe(parsed.target.trim())
        expect(parsed.target).not.toContain('\0')
        expect(parsed.target).toMatch(/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/)
      }),
      PROPERTY_OPTIONS,
    )
  })

  it('桌面与收纳夹创建目标不变量恒成立', () => {
    fc.assert(
      fc.property(workspaceArb, fc.nat(), fc.nat(), (workspace, groupOffset, containerOffset) => {
        if (workspace.groups.length > 0) {
          const group = workspace.groups[groupOffset % workspace.groups.length]
          const target = desktopItemCreationTarget(workspace, `  ${group.id}\t`)
          expect(target).toEqual({ groupId: group.id })
          expect(target.containerId).toBeUndefined()
          expect(workspace.groups.some(current => current.id === target.groupId)).toBe(true)
          expect(() => assertItemCreationTarget(workspace, target)).not.toThrow()
        }

        if (workspace.containers.length > 0) {
          const container = workspace.containers[containerOffset % workspace.containers.length]
          if (workspace.groups.some(group => group.id === container.groupId)) {
            const target = containerItemCreationTarget(workspace, container)
            expect(target.groupId).toBe(container.groupId)
            expect(target.containerId).toBe(container.id)
            expect(() => assertItemCreationTarget(workspace, target)).not.toThrow()
          } else {
            expect(() => containerItemCreationTarget(workspace, container)).toThrow(/container group does not exist/)
          }
        }

        const missingGroupId = `missing:${workspace.groups[0]?.id ?? 'group'}`
        expect(() => desktopItemCreationTarget(workspace, missingGroupId)).toThrow(/does not exist/)

        const existingGroupId = workspace.groups[0]?.id
        if (existingGroupId) {
          const foreignContainer = makeContainer(`missing:${existingGroupId}`, existingGroupId)
          expect(() => containerItemCreationTarget(workspace, foreignContainer)).toThrow(/container does not exist/)
        }

        if (workspace.groups.length >= 2 && workspace.containers.length > 0) {
          const container = workspace.containers[0]
          const otherGroup = workspace.groups.find(group => group.id !== container.groupId)
          if (otherGroup) {
            expect(() => assertItemCreationTarget(workspace, { groupId: otherGroup.id, containerId: container.id })).toThrow()
          }
        }
      }),
      PROPERTY_OPTIONS,
    )
  })
})
