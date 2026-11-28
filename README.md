# 大桥大件运输许可与让行确认

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources
```

默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
`GET /feeds` 返回资料名称清单，`GET /feeds/资料名` 返回对应原始记录的 JSON 数组。所有资料也可直接从 `samples` 读取。
测试检查资料与读取接口、来源记录之间的关联和原始记录内容。

## 资料约定

road_sections 的 weight_limit 用千克，width_mm 用毫米，run_minutes 是合成调度演练的保守段内行驶时长。节点 staging_limit 是能同时停靠的整车数量。route_points 按 seq 排列并指向路段标识。weight_limit 在本次演练按整体车重核对，windows 列的 axle_limit 则按单轴申报核对。wide_threshold_mm 为本窗口的宽车定义。windows 的 conflict 取 exclusive 或 wide_only，分别表示任何同窗口反向车冲突，或只拦超宽车辆相遇。checkpoints 中 device_seq 是终端产生的单调序号，只在该终端有效，entered 和 exited 是实际通行事实。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

- `nodes` 包含 `id`、`staging_limit`。
- `road_sections` 包含 `id`、`from`、`to`、`weight_limit`、`width_mm`、`run_minutes`。
- `windows` 包含 `id`、`section`、`direction`、`from`、`to`、`conflict`。
- `convoy_vehicles` 包含 `id`、`convoy`、`position`、`width_mm`、`weight_kg`。
- `checkpoints` 包含 `id`、`section`、`terminal`、`device_seq`、`vehicle`、`event`、`observed_at`、`received_at`。
- `changes` 包含 `id`、`section`、`kind`、`begin`、`end`。
- `route_points` 包含 `id`、`convoy`、`seq`、`section`。
- `window_limits` 包含 `id`、`window`、`axle_limit`、`wide_threshold_mm`。
- `vehicle_axles` 包含 `id`、`vehicle`、`largest_axle_kg`。
