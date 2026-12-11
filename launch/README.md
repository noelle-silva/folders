> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1435 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## 托管验收清单（eucli-inst）

两份声明式清单把整套运行数据托管到 `eucli-inst` 的租约临时目录，配合 `[protect] git_clean = true` 保证源码工作区零污染：

| 清单 | 用途 | 资源与进程 |
|---|---|---|
| [`eucli-inst.toml`](eucli-inst.toml) | 轻量快检档：真实 Go 后台 + Vite 开发服务器 | `web` 动态端口；`data` / `temp` / `logs` / `evidence` 隔离目录；`scripts/dev-web-harness.mjs` 负责注入 `FOLDERS_DEV_BACKEND_URL` / `FOLDERS_DEV_BACKEND_TOKEN` / `FOLDERS_DEV_DATA_DIR` |
| [`eucli-inst-desktop.toml`](eucli-inst-desktop.toml) | 完整静默实机档：租约内组装桌面副本并静默启动真实 Tauri 客户端 | `cdp` 动态端口；`data` / `temp` / `logs` / `user_data` / `evidence` 隔离目录；`scripts/launch-desktop-silent.mjs` 负责复制应用包、写出 `launch.local.json` 并注入 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` |

模板变量：

- `{{port.web}}` / `{{port.cdp}}`：由 `eucli-inst` 分配的防冲突端口；
- `{{dir.data}}` / `{{dir.temp}}` 等：租约隔离目录；
- `{{instance}}`：本次租约实例名，用于桌面单实例标识；
- `{{var.backend_exe}}` / `{{var.app_dir}}`：由验收脚本通过 `--var` 注入的后台可执行文件与源应用包目录。

对应验收原子：

- [轻量快检档验收（verify-ui-light）](../.dev-tools/general-verification-tools/verify-ui-light/README.md)
- [完整静默实机档验收（verify-desktop-silent）](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md)

<!-- edm-dep: launch/launch.example.json @ 41e586bc405c -->
