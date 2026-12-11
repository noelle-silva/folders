> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- `general-verification-tools/`：长期验证原子目录，一个工具一个子目录，存放静态检查与密钥扫描等可独立直调的验证脚本；由仓根 `eucli-run.json` 的薄封装按动作名编排。见 [general-verification-tools/README.md](general-verification-tools/README.md)。

<!-- edm-dep: .dev-tools/adapter.toml @ 41e586bc405c -->
