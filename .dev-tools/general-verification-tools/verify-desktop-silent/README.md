> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档验收

把真实应用包复制到 `eucli-inst` 租约临时目录，注入合法 `launch.local.json`，以 `--fw-launched --fw-action hide` 静默启动真实 Tauri 客户端与 WebView2 远程调试端口，完成隐藏窗口、进程树、端口与真机运行时硬验收。

## 前提

- 已构建可运行的应用包：目录内包含 `folders.exe`、`folders-backend.exe` 与 `assets/`；
- `playwright-cli` 在 `PATH` 中（真机 CDP 接入首选），`chrome-devtools` 作为自动回退；
- Windows 环境具备 PowerShell 与 `user32.dll`（静默窗口核验）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing
```

| 参数 | 说明 |
| --- | --- |
| `--app-dir <dir>` | 直接指定应用包目录 |
| `--build-if-missing` | 未探测到应用包时先执行 `pnpm run build:app:dev` |
| `-h` / `--help` | 打印中文用法并以退出码 `0` 退出 |

未传 `--app-dir` 时按顺序探测 `dist-app/v5-windows/package`、`dist-app/v5-windows-dev/package`。

## 内层核验

1. 等待 `/json/version` 与 `/json/list` 出现应用页面目标（`http://tauri.localhost` 或 `http://127.0.0.1`）；
2. 通过 PowerShell + `user32.dll` 的 `EnumWindows` / `IsWindowVisible` / `GetClassName` 核验 `<tempDir>\app\` 下 `folders.exe` 的可见应用窗口为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI` 基础设施窗口），`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向基础设施窗口；
3. 优先 `playwright-cli attach --cdp` 接入真机 WebView2，失败自动回退 `chrome-devtools`，`finally` 必执行 `detach` / `stop`；
4. `typeof window.__TAURI_INTERNALS__ === 'object'`，主界面与顶部工具栏正常渲染且无加载失败提示；
5. `msedgewebview2.exe` 进程命令行指向本次租约 `EUCLI_INST_DATA_DIR`；
6. `console error`、页面未捕获异常与未处理 Promise 拒绝均为 0，保存截图与报告。

## 外层核验

1. 输出包含 `protect: clean` 与内层报告标记；
2. Win32 `Win32_Process` 查询确认 `<leaseTempDir>\app\` 下或命令行含 `<leaseDataDir>` 的残留进程数为 0；
3. TCP 探针确认 `127.0.0.1:<cdpPort>` 已关闭不可建连；
4. 证据目录内的 `verify-desktop-silent.report.json` 为 `ok: true`，租约编号与本次运行一致。

## 隔离与回收

- 源应用包只读：脚本把整个目录复制到 `<tempDir>/app` 后再写 `launch.local.json`，绝不改写源包；
- `launch.local.json` 用 `JSON.stringify` 直接写出，避免 Windows 反斜杠被文本模板破坏；
- 动态 `cdp` 端口与 `data` / `temp` / `logs` / `user_data` / `evidence` 目录全部由租约提供；
- `[protect] git_clean = true` 要求运行前后 Git 工作区保持不变；
- 桌面进程树由 `eucli-inst` 托管回收，外层再做残留进程与端口双重复核。
