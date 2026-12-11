> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构。完整脚本清单（含细分功能测试脚本）以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

仓内验证与造数入口统一由 `eucli-run` 按动作名编排，动作清单以仓根 `eucli-run.json` 为准。最常用的上层入口：

```powershell
eucli-run run folders verify-fast     # 快速闭环：静态检查 + 属性单测 + 轻量界面验收
eucli-run run folders verify-all      # 整仓全量验收：静态 + 全部单测 + 界面快检 + 测试数据真机 + 桌面静默实机
eucli-run run folders testdata-list   # 查看测试数据生成器预设与主题清单
```

底层 `atom-*` 原子只做一件事、可独立直调；上层 `verify-*` 仅按动作名引用并自由叠层串行编排，真实动作与契约以 `eucli-run.json` 为准。各工具的参数、用法与细节见对应说明（父只指路，子讲细节）：

- [开发工具总览](../.dev-tools/README.md)
- [长期验证原子与封装入口](../.dev-tools/general-verification-tools/README.md)
- [测试数据生成器](../.dev-tools/eucli-testdata/README.md)

<!-- edm-dep: package.json @ 5676a99bc2f2 -->
<!-- edm-dep: fw-app.json @ 63b1d08ca598 -->
