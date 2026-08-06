# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概述

3D 元胞自动机（无限网格、多状态、规则可调）Web 可视化演示：Python/numpy 向量化稀疏引擎负责演化计算，浏览器端 WebGPU 渲染彩色圆点，前后端通过 WebSocket 以增量 diff 通信。项目无任何 JS 打包器/构建步骤，前端为原生 ES modules。

## 常用命令

```bash
# 环境准备（conda 环境名 ca-web，Python 3.12）
python scripts/setup_env.py          # 自动探测 conda 位置并创建/更新环境

# 启动服务器（默认 http://127.0.0.1:8000）
conda activate ca-web
python backend/server.py             # 或 python -m backend.server（两种方式均支持）

# 运行全部测试
python -m pytest tests/ -v

# 运行单个测试
python -m pytest tests/test_engine.py::TestLife::test_glider_moves -v
```

- Windows 下可用 `run.bat` 一键完成环境准备 + 启动。
- 浏览器要求支持 WebGPU（Chrome 113+ / Edge 113+ / Firefox 126+ / Safari 18+）。
- 无 lint/format 工具；后端唯一依赖 numpy/fastapi/uvicorn/pytest，无构建步骤。

## 架构

### 后端（backend/）

- **engine.py** — 稀疏元胞自动机引擎。活细胞存于 `coords`(int64, (N,3)) + `states`(uint8, (N,)) 平行数组，死亡细胞不存储（这就是"无限网格"）。`_keys` 缓存坐标的 int64 key 编码，保持数组按 key 有序。**演化每 tick 四阶段，全部向量化**：①候选集生成（活细胞按邻居偏移展开 + `np.unique` 去重）；②邻居计数（key 加偏移 + `searchsorted` 判定 + `bincount` 归并）；③状态转移（`_bs_transition` / `_decay_transition`）；④边界外活细胞强制死亡。演化后超过 `max_cells`（默认 200k）则回滚到上一 tick 快照并置 `overflowed` 标志、抛 `CellOverflowError`。
- **rules.py** — 不可变规则模型：`BSRule`（B/S 生死计数）与 `DecayRule`（多状态衰变，Brian's Brain / Cyclic）。任何参数修改通过 `with_params()` 返回新实例。`neighborhood` 字段决定邻居结构：`moore8`(2D 平面 z=0) / `moore26` / `moore18` / `moore6`（3D）。`PRESETS` 注册表提供 8 个内建预设；`DEFAULT_RULE` 为 BSRule(birth={5}, survive={6,7,8}, moore26)。
- **patterns.py** — 图案预置库（2D 经典图案 + 3D 立体，生成函数返回坐标列表）。
- **server.py** — FastAPI：静态文件伺服（根路径挂载，带 no-cache 中间件防止浏览器缓存旧 JS）+ `/ws` WebSocket + `/api/presets`、`/api/patterns` 两个 REST 端点。每个 WebSocket 连接对应一个独立 `SimulationSession`（独立引擎、独立演化任务、独立发送队列）。演化在 `asyncio.to_thread` 中执行（CPU 密集计算不阻塞事件循环）。发送队列有降级策略：队列满时丢弃最旧的非关键消息（diff/stats），关键消息（init/clear_ack/paused/error/draw_diff）必须送达。

### 关键数据约定（前后端共享）

- **key 编码**：3D 坐标打包为 int64，每轴 21 位，`key = x·2^42 + y·2^21 + z + 2^20`（JS 端为 `x * 4398046511104 + y * 2097152 + z + 1048576`）。保持字典序（排序==字典序）与平移同态（`pack(c+d) = pack(c) + pack_offset(d)`）。坐标合法范围 ±2^20-1，越界 `set_cells` 抛 `ValueError`。
- **diff 协议**：所有状态变更以 `[x, y, z, old, new]` 元组列表传输，只含变化的细胞。消息类型见 docs/protocol.md。单 tick diff 超过 50k 条时服务器自动暂停（`paused` 消息）。

### 前端（frontend/static/js/，原生 ES modules）

- **main.js** — 入口：组装所有模块、画布交互（绘制/旋转/平移）、统一渲染循环（每帧：网格线重建 → 数据上传 → 绘制）。出生动画通过 monkeypatch `WSClient.prototype.applyDiff` 挂钩标记出生细胞。提供 `window.__caDebug` 调试钩子。
- **wsClient.js** — `CellStore`（前端稀疏存储：平行数组 + `keyMap` Map 做 O(1) 查询，删除用尾部交换，空洞超 1/4 压缩，`dirtyVersion` 版本号驱动渲染增量更新）+ `WSClient`（WebSocket 客户端，2 秒自动重连）。
- **renderer.js** — WebGPU 渲染器（WGSL 着色器内嵌）：instanced billboard quad 绘制细胞圆点、自适应间距网格线、坐标轴、世界边界框。细胞实例上限 65536（`MAX_POINTS`/`MAX_RENDER`），超限截断并在 UI 警告。状态 1-7 固定调色板，>=8 自动 HSV 循环色相。
- **camera.js** — 3D 轨道相机（球坐标系 eye + 注视 target），`screenToWorld` 做屏幕→指定 z 平面交点（绘制与拾取用）。世界约定 x 右、y 前、z 上。
- **ui.js** — 工具栏、规则编辑器（BS 勾选块 + 衰变编辑器）、图案放置面板、状态栏。

## 关键陷阱

- **并发安全**：引擎有内部 `threading.RLock` 防并发修改 numpy 数组（否则出现 "boolean index did not match indexed array" 竞态崩溃）；`server.py` 的 `SimulationSession` 用 `asyncio.Lock` 保证演化 step（线程池）与 set_cells/clear（主事件循环）互斥。新增任何引擎修改路径必须持锁。
- **diff 语义**：`set_cells` 与 `step` 都返回 diff；前端必须按 diff 应用（set_cells 时若队列满丢弃 draw_diff 会导致前后端失步）。已存在细胞用 `_states[pos[exists]]` 覆盖，新坐标按 key 排序后批量 `np.insert`。
- **坐标范围**：key 编码限定了每轴坐标 [-2^20, 2^20)，改动编码必须同步前端 `_packKey` 与 `engine.pack_keys`（常量 `_AXIS_BITS`、`_AXIS_HALF`）。
- **规则对象不可变**：不要原地修改 `Rule` 实例字段（frozen dataclass），用 `with_params()`。
- **渲染容量**：单 draw 调用顶点上限 64K，细胞多于 MAX_RENDER 时静默截断（`renderer.truncated` 标志 + UI 警告），前端存储的细胞数可能与渲染数不同。

## 测试

`tests/test_engine.py` 覆盖引擎行为（2D 生命游戏兼容、3D 规则、diff 正确性、set_cells 语义、大坐标、容量回滚、衰变规则、世界边界、数据结构不变量），无前端测试。
