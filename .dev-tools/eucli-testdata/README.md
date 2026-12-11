> 归属：[开发工具](../README.md)

# eucli-testdata：folders 测试数据生成器

开发期测试数据生成器：在独立目录里生成可重复、可核验的 `folders` 应用数据，用于空桌面起始态、完整演示态、桌面压力态、定向注入与损坏样本回归。纯 Node ESM 实现，零第三方依赖，不修改产品源码、`package.json` 或 `pnpm-lock.yaml`。

全部 5 颗主题原子与 3 套自由叠层封装均已挂载：

- 预设：`fresh-empty`、`showcase`、`stress-desktop`；
- 主题：`base`、`bulk-items`、`collections-showcase`、`corrupt-and-legacy`、`custom-inject`。

## 快速开始

在仓库根运行：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-demo" --preset showcase
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-demo" --append --topics custom-inject --custom-json '{"groups":[{"categoryId":"folder","id":"demo-group","name":"演示分组"}]}'
node .dev-tools/eucli-testdata/cli.mjs clean --out "$env:TEMP\eucli-demo" --json
```

`generate` 的常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出目录，必填；必须是仓库之外的安全目录 |
| `--root <dir>` | 仓库根，缺省时从工具所在位置向上定位 |
| `--preset <name>` | 预设名称；与 `--topics` 同时给出时先预设后显式去重合并 |
| `--topics <a,b>` | 主题名称列表，逗号分隔 |
| `--seed <int>` | 随机种子，默认 `20261211` |
| `--scale <int>` | 生成规模，默认 `1`，必须大于等于 1 |
| `--reset` | 清空并重建本工具生成的目录 |
| `--append` | 在已有生成目录追加批次 |
| `--custom-file <path>` | 读取自定义规格原文 |
| `--custom-json <json>` | 直接提供自定义规格原文 |
| `--json` | 以 JSON 输出结果 |

退出码：成功 `0`，运行失败 `1`，参数错误 `2`。`clean --json` 额外返回 `removed`，表示目录是否真的从文件系统消失。

## 预设（自由叠层封装）

封装只声明主题组合与主题缺省值，不携带生成逻辑；`base` 由引擎自动前置，无需写入封装。

| 预设 | 主题组合 | 用途 |
| --- | --- | --- |
| `fresh-empty` | 仅引擎自动前置的 `base` | 空桌面收藏起始态：三个分类、聚合视图与 UI 状态全部就位 |
| `showcase` | `collections-showcase` | 分类、分组、容器、壁纸与图标的完整演示态 |
| `stress-desktop` | `collections-showcase`、`bulk-items` | 完整演示态之上叠加大规模桌面图标与容器压力批次 |

## 主题原子

| 主题 | 类别 | 落盘模式 | 职责 |
| --- | --- | --- | --- |
| `base` | base | 常规 | 写入 `_meta.json`、`_migrations.json` 与规范化默认 `data.json`；`--append` 时只核验并复用 |
| `collections-showcase` | curated | 常规 | 多分类分组、桌面容器、网格坐标条目、1×1 PNG 壁纸与图标素材 |
| `bulk-items` | synthetic | 常规 | 按 `--scale` 线性放缩的确定性分组、容器与无冲突网格坐标条目 |
| `custom-inject` | custom | 常规 | 按 JSON 规格定向追加自定义分组、条目与聚合视图标记 |
| `corrupt-and-legacy` | legacy | standaloneRaw | 冻结高版本与损坏样本，独立成批，禁止 `--append` 或与常规主题混跑 |

`collections-showcase` 会写入：

- `assets/wallpapers/<40 位十六进制>.png` 与 `assets/icons/<40 位十六进制>.png`：素材名取内容 SHA-1，与真实侧车 `importAsset` 的命名机制一致；
- 每个分类与聚合视图的 `desktop.wallpaper`，以及合法的 `desktop.iconLayout`；
- 文件夹、网址与文件三种目标类型的条目，桌面坐标与容器内坐标互不冲突。

`bulk-items` 生成的分组数、容器数与条目数严格按 `scale` 线性放缩；批次坐标从其他批次的最大桌面 y 之后继续排布，因此多次追加不会互相覆盖。规模过大导致坐标超出真实侧车上限 `2000` 时会显式失败并回滚，绝不写出非法数据。

## custom-inject 规格

```json
{
  "groups": [{ "categoryId": "folder", "id": "custom-group-1", "name": "自定义分组" }],
  "items": [{
    "categoryId": "folder",
    "id": "custom-item-1",
    "name": "自定义收藏",
    "target": { "kind": "folder", "path": "placeholder/custom/item-1" },
    "groupId": "custom-group-1",
    "layout": { "x": 40, "y": 40 }
  }],
  "allView": [{ "categoryId": "folder", "itemId": "custom-item-1", "layout": { "x": 42, "y": 42 } }]
}
```

- 顶层只允许 `groups`、`items`、`allView`，至少一个数组非空；
- `items[].target.kind` 必须与 `categoryId` 一致；`folder` / `file` 的 `path` 拒绝宿主机绝对路径，`url` 只接受 http 或 https；
- `allView` 是聚合桌面标记，引用条目必须已存在（可在同一规格的 `items` 中定义）；
- 未显式提供 `pageOrder` 时按规格内位置派生；同一规格跨批次重复注入会按显式 ID 幂等跳过，同 ID 异内容立即报错。

## corrupt-and-legacy 变体

`corrupt-and-legacy` 在 `<outDir>/` 下生成 3 个隔离变体目录：

- `future-version/`：`dataVersion = 999`，触发侧车启动期高版本拒绝；
- `corrupt-data/`：`data.json` 被截断，触发启动期 JSON 解析失败；
- `corrupt-migrations/`：`_migrations.json` 被截断，触发迁移账本解析失败。

可通过 `--custom-json '{"variant":"future-version"}'` 只生成指定变体；缺省或 `all-variants` 生成全部。冻结样本的时间戳固定为 `2024-01-01T00:00:00Z`，绝不读取当前时钟。

## 数据契约来源

所有文件名、字段名与契约版本均以真实 Go 源码为准，生成器不硬编码版本数字：

- `backend-go/main.go`：`dataSchemaVersion`、`dataVersion`、`_meta.json`、`data.json`、`assets/icons/`、`assets/wallpapers/`、分类 / 分组 / 条目 / 容器 / 桌面布局结构体；
- `backend-go/migration_runner.go`：`_migrations.json` 的账本结构与高版本拒绝逻辑。

`engine/paths.mjs` 在每次运行时解析 `backend-go/main.go` 中的两个整数常量；`engine/data-io.mjs` 按真实结构体字段生成数据。分支升级数据版本后生成器自动跟随。

## 输出结构

常规主题在 `fresh` / `reset` 批次写入：

```text
<outDir>/
  .testdata-manifest.json
  _meta.json
  _migrations.json
  data.json
  assets/                     # collections-showcase 主题写入
    icons/<sha1>.png
    wallpapers/<sha1>.png
```

- `_meta.json`：`schemaVersion`、`dataVersion`、`updatedAt`（取本批次的确定性基准时间）；
- `_migrations.json`：`schemaVersion`、`updatedAt`、`applied: []`；
- `data.json`：三个必备分类 `folder` / `url` / `file`、聚合视图 `all`、`uiState` 与 `categoryOrder`；
- `assets/`：1×1 RGBA PNG，文件名严格为 40 位小写十六进制加 `.png`。

`append` 批次的 `base` 只核验上述基底文件存在、JSON 合法且版本与当前仓库一致，随后原样复用，绝不覆盖已有内容；其余主题按各自语义合并。

清单 `.testdata-manifest.json` 由本工具独占维护：

```json
{
  "tool": "folders-testdata",
  "schemaVersion": 1,
  "dataSchemaVersion": 1,
  "dataVersion": 9,
  "batches": [
    {
      "batchIndex": 1,
      "batchPrefix": "b001",
      "mode": "fresh",
      "seed": 20261211,
      "preset": "showcase",
      "topics": ["base", "collections-showcase"],
      "counts": { "base": { "meta": 1, "migrations": 1, "data": 1 } }
    }
  ]
}
```

`counts` 按主题名分组，指标值均为非负整数。清单采用同目录临时文件 + 原子重命名落盘。

## 确定性

- 批次基准时间固定为 `Date.UTC(2026, 0, 1) + batchIndex * 86400000`，绝不读取当前时钟；
- 每个主题的伪随机源由 `(seed, batchIndex, topicName)` 经 FNV-1a 与 mulberry32 派生，相同输入产出逐位一致的序列；
- 相同 `--seed`、相同批次与主题组合，在两个目录生成的产物逐字节一致；
- 同一批次失败后重试会得到完全一致的 ID、页序与坐标，支持幂等共存。

## 安全守则

- 输出目录必须是仓库之外、文件系统根目录之外、当前用户主目录之外，且不能是当前工作目录、仓库根、仓库根的任意子路径或上级目录；
- 路径判定前先消解已存在父目录的符号链接；
- `fresh` 只接受不存在或为空的目录；
- `reset` 只接受空目录或带本工具合法清单的生成器目录；
- `clean` 只删除带本工具合法清单的目录，普通目录与外来清单一律拒绝；
- `append` 要求合法清单且数据契约版本一致；
- `fresh` / `reset` 在新建目录后若主题失败，自动回滚删除，不留半成品。

## 目录与模块

```text
.dev-tools/eucli-testdata/
  cli.mjs                 CLI 入口：挂载全部主题与预设
  presets.mjs             新增 2 套自由叠层封装
  engine/
    errors.mjs            统一错误类型
    validation.mjs        共享值校验与稳定序列化
    atomic-file.mjs       原子落盘
    paths.mjs             仓库根定位、契约版本动态解析、输出目录守卫
    prng.mjs              确定性伪随机源
    registry.mjs          主题与预设注册表
    manifest.mjs          清单结构与读写
    lifecycle.mjs         fresh / reset / append / clean 生命周期
    data-io.mjs           真实数据契约、upsert 与批次坐标分层
    assets.mjs            SHA-1 素材命名与 PNG 落盘
    png.mjs               零依赖 PNG 二进制构造
    runner.mjs            批次上下文与主题编排
  topics/
    base.mjs              必备基底主题
    collections-showcase.mjs 完整演示态主题
    bulk-items.mjs        确定性压力主题
    custom-inject.mjs     定向注入主题
    corrupt-and-legacy.mjs 冻结异常样本主题
  tests/                  node:test 单测
```

## 主题接口

```js
{
  name: 'topic-name',
  category: 'base' | 'curated' | 'synthetic' | 'custom' | 'legacy',
  description: '主题说明',
  standaloneRaw: false,
  generate(context) {
    return { counts: { metric: 1 }, notes: ['可选说明'] }
  },
}
```

- `generate` 返回对象可省略；`counts` 为可选的非负整数指标表，`notes` 为可选的字符串说明数组；
- `standaloneRaw: true` 的主题不前置 `base`，且禁止与常规主题混跑、禁止用于 `--append`；
- 常规主题自动前置 `base`；
- 预设对象为 `{ name, description, topics, defaults? }`，`defaults` 会深拷贝写入共享的 `context.state.presetDefaults`。

## 验证

```text
node .dev-tools/eucli-testdata/cli.mjs list --json
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

单测覆盖受保护路径守卫、完整生命周期、逐字节确定性、非生成器目录拒绝、版本不匹配拒绝、`standaloneRaw` 约束、预设展开与叠加去重、各主题产物合法性（含 PNG 头校验）与 CLI 退出码；`verify-testdata` 覆盖 `eucli-inst` 租约、真实本地侧车 RPC、冻结样本反证与 `clean` 安全回收。
