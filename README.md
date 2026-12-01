# 大桥大件运输许可与让行确认

两岸厂商的车队要整趟过桥。这个服务把「整趟申请 → 逐段放行 → 按实际值守
事实继续或停止」串起来：签发席只看整趟许可和改线选择，手持终端只拿自己
那一段，运输人查自己的车在哪、为什么没能继续。

## 运行

准备 Node.js 22.23.4 与 npm 后：

```sh
npm ci --offline
npm test
npm run sources   # 资料服务，默认 8040 端口
npm start         # 办理服务，默认 8050 端口
```

资料服务 `GET /feeds` 返回资料清单，`GET /feeds/资料名` 返回原始记录。
办理服务默认载入 `samples` 作为初始资料与已登记回执，`SEED_FACTS=0`
可只载入基础资料、不预置通行事实。

## 目录

- `src/data.mjs`：读入来源表并建立索引（窗口合并轴荷/宽车定义）。
- `src/route.mjs`：把登记路线展开为有方向的段链，枚举连接点之间的简单路径。
- `src/itinerary.mjs`：逐段排程。车队逐车进入同一段，每辆车都要落在同一
  窗口内；段与段必须实际相接，任一段排不下整条路径作废。
- `src/actuals.mjs`：从值守回执推导实际通行状态。同一终端同一 `device_seq`
  只认 `received_at` 最晚的一条，迟到更正会替换旧车号/事件。
- `src/service.mjs`：申请、签发、改线/拆分/掉队提议、公报、窗口更新、
  终端队列、交班、运输查询、审计。
- `src/server.mjs`：HTTP 接口。

## 排程规则

- 路段 `weight_limit` 按整体车重核对，`width_mm` 按车宽核对；窗口的
  `axle_limit` 按单轴申报核对，`wide_threshold_mm` 只用于区分超宽车。
- 窗口必须同时覆盖本段每位成员的实际进入与驶出。前导车到达不等于主车
  已经过桥，所以不允许只按第一辆车判断窗口够用。
- 在无待行区（`staging_limit` 为 0）的节点不能整队等待；等待只能发生在
  起点或上一段。待行区按同时等待的车辆数核对。
- 变更公告 `stop_new_starts` 只拦「尚未进入」的车辆。公告开始前已进入
  本段的车按原空档走完，不会因为公告把后卫车的空档让给对向车头。
- 已签发许可的预留时段、尚未清空的路段、闭桥广播都会阻挡新排程；已签发
  方的承诺保持有效，后到申请只能改线、另排时段或拆成先后两队。

## 承诺与提议

- `proposeReroute` / `proposeSplit` / `proposeDetached` 只产生提议，不占新
  承诺。提议要由运输负责人（`by: '运输负责人'`）接受后才逐队签发许可；
  署名不符会被拒绝。
- 拆分时必须覆盖全部车辆、每队各自连通，后一队避开前一队已占的时段。
- 掉队车单独走同样要运输负责人确认。

## 值守与放行

- `POST /checkpoints` 记录进段、出段、掉队、停靠。迟到回执按设备序号覆盖。
- `POST /broadcasts` 记录闭桥/重开；`POST /changes` 登记新的变更公告；
  `POST /windows` 发布新窗口，`PATCH /windows/:id` 修改已有窗口。
- 窗口被改到使后续段走不通时，服务会把许可标为待复核，给出最后可停位置
  （按实际进出确认的段）、失败路段、以及仍欠哪个单位接单
  （路权部门加窗口 / 值守单位确认清空 / 运输负责人调整掉队）。
- `releaseReservation` 只能释放尚未入场车辆的预留。车队已有车辆进入时，
  后卫车空档受保护；闭桥广播发生在进入之后时不能从上游撤掉空档。
- `GET /terminals/:id/handover` 只按实际进出和有效公报重建待放行队列；
  计划离桥时间不构成桥面已清空，不能据此再次发证。

## 接口一览

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health` | 存活与计数 |
| POST | `/applications` | 提交整趟申请并试排 |
| GET | `/applications/:id` | 申请与可行方案/断口 |
| POST | `/applications/:id/issue` | 为整趟签发 |
| POST | `/applications/:id/reroute` | 提出改线 |
| POST | `/applications/:id/split` | 提出拆队 |
| POST | `/proposals/:id/accept` | 运输负责人接受提议 |
| GET | `/permits/:id` | 许可、逐段实际进出与依据快照 |
| GET | `/permits/:id/continuation` | 从时点起还能否继续 |
| POST | `/permits/:id/release` | 释放未入场预留 |
| POST | `/permits/:id/detached` | 掉队车单独走的提议 |
| POST | `/checkpoints` | 值守回执 |
| POST | `/broadcasts` | 闭桥/重开公报 |
| POST | `/changes` | 变更公告 |
| POST | `/windows` | 发布窗口 |
| PATCH | `/windows/:id` | 修改窗口 |
| GET | `/desk` | 签发席视图 |
| GET | `/terminals/:id/queue` | 手持终端本段队列 |
| GET | `/terminals/:id/handover` | 交班重建队列 |
| GET | `/transport/:convoy` | 运输人查车与阻断原因 |
| GET | `/audit` | 已用路段、旧证明、公报与操作 |

## 资料约定

`road_sections.weight_limit` 用千克，`width_mm` 用毫米，`run_minutes` 是
保守段内行驶时长。节点 `staging_limit` 是能同时停靠的整车数量。
`route_points` 按 `seq` 排列并指向路段。`windows.conflict` 取 `exclusive`
（任何同窗口反向车冲突）或 `wide_only`（只拦超宽车相遇）。`checkpoints`
中 `device_seq` 是终端产生的单调序号，只在该终端有效；`entered`/`exited`
是实际通行事实。

原始资料的空值以 JSON null 表示，编号按各表的来源解释；带时区的时间戳按
实际时点比较。

- `nodes`：`id`、`staging_limit`
- `road_sections`：`id`、`from`、`to`、`weight_limit`、`width_mm`、`run_minutes`
- `windows`：`id`、`section`、`direction`、`from`、`to`、`conflict`
- `convoy_vehicles`：`id`、`convoy`、`position`、`width_mm`、`weight_kg`
- `checkpoints`：`id`、`section`、`terminal`、`device_seq`、`vehicle`、`event`、`observed_at`、`received_at`
- `changes`：`id`、`section`、`kind`、`begin`、`end`
- `route_points`：`id`、`convoy`、`seq`、`section`
- `window_limits`：`id`、`window`、`axle_limit`、`wide_threshold_mm`
- `vehicle_axles`：`id`、`vehicle`、`largest_axle_kg`
