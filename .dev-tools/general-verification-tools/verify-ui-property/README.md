> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索

以确定性伪随机序列驱动无头 `playwright-cli`，对 `eucli-inst` 托管的真实页面连续执行多步加权交互，并在每一步之后校验硬不变量。失败时保留最小复现种子、完整动作轨迹与故障截图；全部通过时留存终态截图与 `ok: true` 报告。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs
```

默认使用种子 `20261210`、执行 `24` 步。脚本默认在 `os.tmpdir()` 现场执行 `go -C backend-go build` 编译最新后台，并在 `finally` 中清理临时目录；已有后台可执行文件时用 `--backend-exe <path>` 复用。

| 参数 | 说明 |
| --- | --- |
| `--seed <safeInt>` | 伪随机种子，默认 `20261210`；同一 seed 与步数产生完全相同的动作序列 |
| `--steps <1..500>` | 随机交互步数，默认 `24` |
| `--backend-exe <path>` | 复用指定后台可执行文件，跳过现场编译 |
| `-h` / `--help` | 打印中文用法并以退出码 `0` 退出 |

非法参数（未知参数、非安全整数种子、步数越界）立即以非零退出，不做静默回落。

## 伪随机模型

内层只使用纯确定性 `mulberry32(seed)`，不读取时钟、`Date.now()` 或 `Math.random()`。动作选择为权重化抽样，`reload_page` 权重最低，避免随机序列被整页重载主导。

| 动作 | 权重 | 行为 |
| --- | --- | --- |
| `switch_category_tab` | 6 | 在 `aria-label="收藏类别"` 切换组内随机点击一个类别，并等待其成为唯一激活类别 |
| `fill_search` | 4 | 向搜索框写入确定性检索词，并等待受控值一致 |
| `clear_search` | 2 | 清空搜索框并等待受控值一致 |
| `open_and_close_group_or_settings_dialog` | 4 | 随机打开分组弹窗或设置弹窗，等待标题出现后以 `Escape` 关闭 |
| `press_navigation_key` | 4 | 发送 `Escape` / `Tab` / 方向键之一 |
| `resize_viewport` | 2 | 在四个视口预设间切换并等待 `innerWidth` / `innerHeight` 生效 |
| `reload_page` | 1 | 重载页面，等待标记清除、`readyState` 为 `complete` 并重新安装异常监听 |

## 逐步骤硬不变量

每一步交互完成后立即校验，任一条件失守即判定该步失败：

1. 页面未捕获异常、`unhandledrejection` 与 `console.error` 均为 0；
2. `aria-label="收藏类别"` 切换组与搜索框始终健康挂载且可见，切换组内有且仅有一个 `aria-pressed="true"` 的激活类别，页面无 `MuiAlert` 错误或警告横幅；
3. 页面处于就绪状态：`readyState` 为 `complete`，且不出现“启动中”“需处理”“数据异常”状态；
4. `reload_page` 后页面恢复就绪、异常监听重新安装且异常计数归零。

所有等待都是带上限超时与失败诊断的条件轮询，不使用盲目 `sleep`。无头浏览器会话名由 `EUCLI_INST_LEASE_ID` 派生，`finally` 必执行 `close` 清理。

## 外层核验

1. `eucli-inst run --manifest launch/eucli-inst.toml` 退出码为 `0`，输出包含 `protect: clean`；
2. `eucli-inst ls --json` 中不再出现本次租约，确认彻底回收；
3. 证据目录存在 `ui-property-final.png`（大于 1KB）与 `verify-ui-property.report.json`；
4. 报告为 `ok: true`，`seed` / `steps` 与请求一致，`trace` 覆盖全部步骤且每步通过。

## 故障复现

任意一步失守时，内层会：

1. 立即截取 `ui-property-failure.png`；
2. 写出包含 `seed`、`failedStep`、完整 `trace`、`reproduceCommand` 与异常摘要的报告 JSON；
3. 向 stderr 打印可直接复现的命令，例如：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261210 --steps 24
```

以相同 `--seed` 与 `--steps` 重跑即可复现同一动作序列，`trace` 中 `ok: false` 的步骤即为最小失败定位点。

## 隔离与回收

- 动态 `web` 端口与 `data` / `temp` / `logs` / `evidence` 目录全部由 `eucli-inst` 租约提供；
- `[protect] git_clean = true` 要求运行前后 Git 工作区保持不变，运行前须先提交工作区改动；
- 无头浏览器、Vite 与后台进程树由 `eucli-inst` 托管回收，外层再以 `ls --json` 复核；
- 截图与报告留在独立证据区，便于失败回溯。
