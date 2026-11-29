# cf-adapter（folders 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## 两条入口

| 入口 | 面向 | 职责 |
|---|---|---|
| `index.mjs` | `eucli-cf`（自动注入 `EUCLI_CF_*` 环境变量） | 契约命令实现：依赖、构建、实例启停、回归测试与正式发布打包 |
| `run-ephemeral.mjs` | `eucli-run.json` | 极薄隔离调度：开临时分支 → 在分支内执行 → 按需退役，仅用 Node 内置模块、不写磁盘 |

## 契约子命令（`eucli-cf exec -- node .dev-tools/cf-adapter/index.mjs <子命令>`）

`deps`、`build`、`start`、`health`、`stop`、`seed`、`test` 的行为与 `{"status":"ok"}` 输出契约保持不变；日志一律走 stderr。

## `package`：临时分支内的正式发布打包

```text
node .dev-tools/cf-adapter/index.mjs package
```

由 `eucli-cf exec` 注入环境变量后运行，执行真实的 Release 编译，与 `verify` 的快速档位彻底隔离：

1. 复用共享依赖：创建 `EUCLI_CF_DEPS_DIR` 与 `EUCLI_CF_DEPS_STORE` 必要子目录，按锁文件缓存挂载 `node_modules`；
2. 在当前分支自己的 `EUCLI_CF_BUILD_DIR` 内构建：`release-cargo-target/`（Cargo 目标目录）、`release-stage/package/`（装配区）、`release-out/`（原始 ZIP）；
3. 顺序执行 `npm run build:ui` 与 `cargo build --release --manifest-path src-tauri/Cargo.toml`，不设置任何 `CARGO_PROFILE_RELEASE_*` 降级变量，保留 `CARGO_HOME`、npm、Go 与空间级 sccache、rust-lld 共享缓存；
4. 复用本仓 `scripts/lib/v5-app-packaging.mjs` 的配置与版本加载、`scripts/lib/v5-app-artifact-validation.mjs` 的 exe 元数据校验与 `.fast-window-dev-protocol/fast-window-dev-tool.mjs` 的 ZIP 打包；
5. 按 `fw-app.build.json` 的 `profiles.release.files` 装配并写出运行时 `fw-app.json`，产出 `folders-<version>-windows.zip`；
6. `finally` 中清理工作树中间产物并还原行尾，工作树不留 `dist/`、`dist-app/`、`.tmp/`、`src-tauri/binaries/`、`src-tauri/target/`。

**输出契约（与其余子命令不同）**：成功时 stdout 仅一行紧凑 JSON，无 `{ status: 'ok', data }` 包装，日志全部走 stderr；失败时只写 stderr 并以退出码 `1` 结束。

```json
{"appId":"folders","version":"x.y.z","zipName":"folders-x.y.z-windows.zip","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

## `run-ephemeral.mjs`：`eucli-run.json` 的隔离调度

### `package`

```text
node .dev-tools/cf-adapter/run-ephemeral.mjs package
```

1. 生成唯一临时分支 `000-ephemeral/pkg-<时间戳>-<pid>`，`eucli-cf branch new` 并等待作业完成，确认依赖未失败；
2. 在该分支工作树内执行 `eucli-cf exec --branch <分支> -- node .dev-tools/cf-adapter/index.mjs package`，stderr 实时转发、stdout 捕获；
3. **成功**：保留临时分支（ZIP 就在该分支运行区里），把 `branch` 字段合并进结果，向 stdout 写单行 JSON；
4. **失败**（命令失败、输出不是合法 JSON 或缺 `zipPath`）：立即 `eucli-cf branch retire` 退役分支，错误写 stderr，退出码 `1`。

### `package-cleanup [branch]`

```text
node .dev-tools/cf-adapter/run-ephemeral.mjs package-cleanup -- <branch>
```

发布结束后由 `fw-release-protocol` 自动调用，销毁临时分支、工作树与运行区：

- 传入 `branch`：校验其以 `000-ephemeral/pkg-` 开头（严防误退役普通开发分支）后退役；
- 未传入：读取 `eucli-cf status`，逐一退役所有 `000-ephemeral/pkg-*` 分支；
- 成功时 stdout 输出 `{"status":"ok","retired":[...]}`，退出码 `0`。

### `test`

```text
node .dev-tools/cf-adapter/run-ephemeral.mjs test
```

在 `000-ephemeral/test-<时间戳>-<pid>` 临时分支内运行 `npm run test`（stdout/stderr 实时透传），**无论成败都退役该分支**，并按测试退出码退出。

## 平台细节

- Windows 下通过 `cmd.exe /d /s /c` 调用 `eucli-cf.cmd` 并对参数做 `cmdQuote`，避免 `.cmd` shim 报 `ENOENT`；
- 作业命令一律 `eucli-cf wait <作业号> --timeout 300`，`state === 'running'` 时继续等待（最多 6 轮），最终 `succeeded` 才视为完成。
