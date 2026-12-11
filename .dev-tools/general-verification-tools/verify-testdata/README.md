> 归属：[长期验证原子](../README.md)

# verify-testdata：测试数据生成器真机端到端验收

把 `eucli-testdata` 生成的数据灌入 `eucli-inst` 命名租约，拉起真实编译的 `folders-backend.exe` 与 Vite 轻量托管实例，经真实 WebSocket RPC 逐项核验分类、分组、条目、容器、聚合视图、壁纸与图标素材；再用冻结异常样本对真实侧车做反证，最后验证 `clean` 的安全回收与源码零污染。

## 前置条件

- Node 22+（使用原生全局 `WebSocket`）；
- Go 工具链可执行 `go -C backend-go build`；
- `eucli-inst-server` 正在运行，`eucli-inst` 已在 PATH 中；
- 仓库依赖已安装（`dev-web` 托管需要 `node_modules/vite`）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：真实租约 + 真实本地侧车 IPC

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 以唯一命名租约申请 `eucli-inst` 隔离目录，向 `data` 目录写入两批测试数据：
   - `--preset showcase`：完整分类、分组、容器、壁纸与图标素材；
   - `--append --topics custom-inject --custom-json '{"groups":[...],"items":[...],"allView":[...]}'`：追加唯一标记分组、条目与聚合视图引用。
3. 通过 `eucli-inst up` 拉起 `dev-web` 轻量托管实例，读取 `http://127.0.0.1:<port.web>/__folders_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
4. 按 `backend-go/rpc_protocol.go` 的真实帧协议逐项断言：
   - `collections.health`：`ok === true`、`data.ok === true`，`schemaVersion` 与 `dataVersion` 与生成器输出一致；
   - `collections.category.get("folder"/"url"/"file")`：分类视图的 `groups`、`items`、`containers`、`desktop` 与生成器落盘的 `data.json` 逐字段一致；
   - `collections.category.get("all")`：聚合视图条目数、来源引用、页序与布局与 `allView` 一致；
   - custom-inject 标记分组与条目出现在真实侧车视图中；
   - 分类分组、容器、条目与聚合视图总数与生成器 `counts` 一致；
   - `collections.desktop.wallpaper.deck`：四个视图的壁纸与生成数据一致，素材 ID 合法；
   - `assets/wallpapers/` 与 `assets/icons/` 下的 PNG 魔数合法。
5. `eucli-inst down` 后断言 `protectReport.clean === true`，释放租约后断言 `eucli-inst ls --json` 不含本次租约。

## 场景 B：冻结异常样本反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --json`。
2. 以 `FW_APP_DATA_DIR=<tmp>/future-version` 启动真实侧车，断言进程非零退出且 stderr 明确报告 `folders data version 999 is newer than supported version`。
3. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-data` 启动真实侧车，断言非零退出且 stderr 报告数据文件解析失败，截断的 `data.json` 字节未被静默覆盖。
4. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-migrations` 启动真实侧车，断言非零退出且 stderr 报告迁移账本解析失败，截断的 `_migrations.json` 字节未被静默覆盖。
5. 建立普通目录并调用 `eucli-testdata clean --json`，断言退出码 `1`、结构化错误明确报告清单缺失且目录内文件完好。
6. 对生成器输出目录执行 `clean --json`，断言 `ok: true`、`removed: true` 且目录彻底消失。

## 收尾与零污染

- 命名租约在 `finally` 中保证 `down` 与 `lease release`，即使中途失败也不残留实例；
- 临时侧车与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归删除；
- 运行前后比对 `git status --porcelain=v1 --untracked-files=all`，断言源码工作区零变化。

## 备注

- 本原子只验证客户端数据与本地侧车的真实读取链路，不依赖任何外部服务在线；
- 冻结样本的版本号与截断位置是刻意设计的异常输入，不能被当作正常数据模板复用；
- 生成器本身的参数、生命周期与确定性由 [eucli-testdata README](../../eucli-testdata/README.md) 说明。
