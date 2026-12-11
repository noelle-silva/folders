import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// fresh-empty 已在 engine/registry.mjs 预注册，这里只登记新增两套。

registerPreset({
  name: 'showcase',
  description: '分类、分组、容器、壁纸与图标的完整演示态',
  topics: ['collections-showcase'],
})

registerPreset({
  name: 'stress-desktop',
  description: '完整演示态之上叠加大规模桌面图标与容器压力批次',
  topics: ['collections-showcase', 'bulk-items'],
})
