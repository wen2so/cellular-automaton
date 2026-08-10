# WebSocket 消息协议

前后端通过 `/ws` 端点以 JSON 文本帧通信。消息一律为 JSON 对象，含 `type` 字段。

## 客户端 → 服务器（请求）

| type | 字段 | 说明 |
|------|------|------|
| `init` | — | 请求初始快照（连接建立后自动发送） |
| `set_rule` | `rule` (object) | 设置规则。rule 形如 `{"rule_type":"bs", "birth":[...], "survive":[...]}` 或 `{"rule_type":"decay", "k":n, "birth":[...], "survive":[...], "decay_mode":"recycle"\|"countdown"}`；也可用简写 `{"type":"life"}` 引用预设 id |
| `play` | — | 开始自动演化 |
| `pause` | — | 暂停自动演化 |
| `step` | — | 单步演化（播放状态下也生效） |
| `clear` | — | 清空全部细胞 |
| `set_cells` | `cells` ([[x,y,z],...]), `state` (int) | 批量绘制。state=0 表示删除 |
| `place_pattern` | `pattern` (str), `x`, `y`, `z` (number) | 放置图案库中的图案，以 (x, y, z) 为中心（可为小数，自动取整） |
| `set_boundary` | `boundary` ([x0,y0,z0,x1,y1,z1] 或 null) | 设置有限 3D 盒边界；null = 无限世界 |
| `reseed` | — | 清场并随机撒播 ~1500 个细胞 |
| `set_tps` | `tps` (float) | 演化速度（1–120 ticks/s） |

## 服务器 → 客户端（推送）

| type | 字段 | 说明 |
|------|------|------|
| `init` | `rule`, `brief`, `cells` ([[x,y,z,state],...]), `stats` | 全量快照（连接建立 / 清空 / 边界设置后推送） |
| `diff` | `cells` ([[x,y,z,old,new],...]), `stats` | 增量变化，每次 tick 一条 |
| `draw_diff` | `cells` ([[x,y,z,old,new],...]), `stats` | 绘制 / 图案放置产生的增量 diff（关键消息，队列满时不可丢弃） |
| `stats` | `stats` | 周期性统计心跳 |
| `paused` | `reason` ("overflow"), `message` | 引擎容量溢出 / 单 tick 变化超限，已自动暂停 |
| `error` | `message` | 错误信息（坐标越界、边界格式无效、未知消息类型等） |
| `rule_ack` | `rule`, `brief` | 规则应用确认 |
| `clear_ack` | — | 清空确认 |
| `boundary_ack` | `boundary` | 边界设置确认（附引擎规范化后的边界） |
| `status` | `playing` (bool) | 播放状态变化 |

## 坐标约定

- 坐标均为整数三元组 (x, y, z)（x 为列、y 为前、z 为上），范围 ±2^20-1
  （约 ±100 万格，受 key 编码限制）。
- 引擎为无限网格：只有活细胞被存储与传输，死亡细胞不占任何资源。
- diff 中的 `old`/`new` 为 0–255 的状态值（0 = 死亡）。
