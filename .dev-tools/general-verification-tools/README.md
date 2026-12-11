> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `folders` 的长期验证工具，一个工具一个子目录。全部工具可独立直调，并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层：底层原子只做一件事，上层封装只做串行编排，支持任意多层嵌套。

## 原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 三语言统一静态检查：`tsc --noEmit`、`eslint .`、Go `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档：`eucli-inst` 托管真实 Go 后台与 Vite 开发服务器，无头 `playwright-cli` 完成核心交互、刷新持久化回环与截图留证 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：确定性 Mulberry32 序列驱动多步加权交互，逐步校验硬不变量，失败时留存种子、完整轨迹与故障截图 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档：租约内组装桌面副本并静默启动真实 Tauri 客户端，硬验收隐藏窗口、进程树清零、CDP 端口关闭与真机运行时 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据端到端验收：`eucli-inst` 租约内真实侧车 RPC 核验生成数据、冻结异常样本反证与 `clean` 安全回收 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层只按动作名串行调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-version-check` | 静态检查、密钥扫描与版本一致性 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-layout` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-secret-scan` → `atom-test-testdata` | 构建脚本单测、Vitest 单测、布局分组单测、Go 单测、Rust 单测、域属性单测、密钥扫描单测与测试数据生成器单测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 轻量界面验收与界面级随机属性探索 |
| `verify-all` | `verify-static` → `verify-unit` → `verify-ui-fast` → `atom-inst-testdata` → `atom-desktop-silent` | 全量闭环：静态、单测、界面快检、测试数据真机验收与静默桌面验收 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 静态检查、域属性单测与轻量界面验收的快速回归 |

密钥扫描相关动作：

- `atom-secret-scan`：以仓根 `.gitleaks.toml` 依次执行 `dir`、`staged`、`git` 三种范围的静态密钥扫描（默认 `all`）；
- `atom-test-secret-scan`：密钥扫描原子的参数解析、三级定位与真实 `gitleaks` 负向反证单测。

属性测试相关动作：

- `atom-test-property`：`pnpm run test:property`，以固定种子运行 `src/**/*.property.test.ts` 的 fast-check 域属性单测（`PROPERTY_SEED` 可覆盖复现）；
- `atom-ui-property`：`node .dev-tools/general-verification-tools/verify-ui-property/run.mjs`，以默认种子与步数执行界面级随机属性探索。

测试数据相关动作：

- `testdata-list`：`node .dev-tools/eucli-testdata/cli.mjs list`，列出生成器已挂载的预设与主题；
- `atom-test-testdata`：生成器与端到端验收原子的 `node:test` 单测；
- `atom-inst-testdata`：`node .dev-tools/general-verification-tools/verify-testdata/run.mjs`，真机验收生成数据与冻结异常样本。

在仓库根运行封装：

```text
eucli-run run folders verify-static
eucli-run run folders verify-unit
```

封装统一使用 `ProcessStartInfo('cmd.exe')` `/d /c` 的无插值命令形态：只按动作名从 `eucli-run.json` 取值，不做 PowerShell 变量插值，失败立即透传退出码。因此任意封装都可以安全地嵌套引用其他封装；也可在仓库根直接以 `pwsh` 执行同名动作命令完成同样演练。

<!-- edm-dep: eucli-run.json @ 5676a99bc2f2 -->
