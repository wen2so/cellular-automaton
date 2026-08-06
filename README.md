# 元胞自动机 WebGPU 可视化演示

一个**无限网格**、**多状态**、**规则可调**的元胞自动机交互式演示。
Python（numpy 向量化）负责元胞自动机演化计算，浏览器端用 **WebGPU** 绘制
彩色圆点，前后端通过 WebSocket 以增量 diff 通信。

![技术栈](https://img.shields.io/badge/后端-Python%20%2F%20numpy-3776AB)
![技术栈](https://img.shields.io/badge/渲染-WebGPU%20(WGSL)-orange)
![技术栈](https://img.shields.io/badge/通信-WebSocket-2ea44f)

---

## 特性

| 需求 | 实现方式 |
|------|----------|
| 🧮 **无限大小** | 稀疏存储：只保存活细胞（死亡细胞不占内存）；引擎坐标范围 ±2^20-1 格（约 ±100 万），配合 key 编码（每轴 21 位 int64）实现超大范围漫游 |
| 🎨 **彩色圆点** | WebGPU instanced quad 渲染，每个细胞一个圆点，颜色按状态映射（状态 1..7 固定调色板，>=8 自动 HSV 循环色相） |
| ⚙️ **可调整元胞行为** | 参数化规则模型 + 8 个内建预设 + 规则编辑器（出生/存活数、状态数 k、衰变模式全部可调） |
| 🚀 **不卡顿** | 引擎全向量化（无 Python 循环）；通信只传增量 diff；渲染单次 draw 调用批量完成 |
| 🧪 **多状态规则** | 支持 Brian's Brain（三态）、Cyclic（任意 k 态）等带衰变规则 |

## 快速开始

```bash
# 1. 创建 conda 环境（自动探测 conda 位置，含未加入 PATH 的安装）
python scripts/setup_env.py
# 或直接双击 run.bat（一键完成创建 + 启动）

# 2. 启动服务器
conda activate ca-web
python backend/server.py

# 3. 浏览器打开
#    http://127.0.0.1:8000
```

> **浏览器要求**：WebGPU 需要 Chrome 113+ / Edge 113+ / Firefox 126+ /
> Safari 18+（2026 年主流浏览器均支持）。

## 操作指南

| 操作 | 功能 |
|------|------|
| 左键拖动 | 平移视口（无限漫游） |
| 右键单击 | 绘制细胞（画笔大小可调） |
| 右键拖动 / Shift+左键拖动 | 旋转视角 |
| Ctrl+左键单击 / 拖动 | 绘制 / 擦除（画笔状态与大小可调） |
| 滚轮 | 缩放（锚点为光标） |
| 空格 | 播放 / 暂停 |
| S | 单步演化 |
| 顶部工具栏 | 播放控制、速度（1–120 ticks/s）、画笔、统计 |
| 右侧面板 | 预设规则、规则编辑器、图案库、操作提示 |

## 内置规则

| 预设 | 规则 | 描述 |
|------|------|------|
| 生命游戏 | B3/S23 | 经典规则，滑翔机等移动结构 |
| HighLife | B36/S23 | 含复制结构（replicator） |
| Seeds | B2/S | 雪花般蔓延，无稳定结构 |
| Day & Night | B35678/S34678 | 自互补镜像规则 |
| Maze | B3/S12345 | 迷宫纹理 |
| Gnarl | B1/S1 | 蔓生缠绕结构 |
| Brian's Brain | 三态衰变 | 脉冲信号传播 |
| Cyclic | 六态循环 | 旋转螺旋波 |

## 架构

```
┌─────────────────────────── 浏览器（WebGPU 渲染） ───────────────────────────┐
│  main.js ── 画布交互 / 渲染循环 / 原点迁移同步                               │
│  wsClient.js ── WebSocket 客户端 + 前端稀疏存储（CellStore）                 │
│  renderer.js ── WebGPU instanced quad 圆点渲染（WGSL 着色器）               │
│  camera.js ── 3D 轨道相机（旋转 / 平移 / 缩放）                            │
│  ui.js ── 规则编辑器 / 控制面板                                             │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ WebSocket（JSON 增量 diff）
┌──────────────────────────────────┴──────────────────────────────────────────┐
│  backend/server.py ── FastAPI：静态文件 + WebSocket 会话管理                 │
│  backend/engine.py  ── numpy 向量化稀疏引擎（无限网格演化）                  │
│  backend/rules.py   ── 参数化规则模型 + 预设注册表                           │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 性能设计（关键决策）

1. **稀疏引擎**：`coords/states` 平行数组只存活细胞。每个 tick 三阶段全向量化：
   候选集生成（9N 展开 + 去重）→ 邻居计数（坐标编码为 int64 key +
   `searchsorted` 集合判定，O((N+M)·log N)）→ 状态转移（`np.isin` 查表）。
   5 万细胞实测约 18 ticks/s。
2. **增量 diff 通信**：每 tick 只传状态变化的细胞（坐标 + 新旧状态），
   附容量上限（50k/tick），超限自动暂停防网络拥塞。
3. **大范围坐标**：坐标经 key 编码（每轴 21 位 int64）后支持 ±2^20-1 格范围，
   远超可视需求；前端用 double 精度直接存储绝对世界坐标，无需浮点迁移。
4. **单 draw 调用渲染**：所有细胞拼进一个实例缓冲（stride 12B），
   一次 `draw(6, N)` 完成，GPU 顶点上限 64K（超限截断显示，UI 警告）。

## 项目结构

```
cellular-automaton/
├── backend/
│   ├── engine.py        # numpy 向量化引擎（稀疏网格 + diff 生成）
│   ├── rules.py         # 规则模型（BSRule / DecayRule）+ 预设
│   ├── server.py        # FastAPI 服务器（静态文件 + WebSocket）
│   └── __init__.py
├── frontend/static/
│   ├── index.html       # 页面骨架
│   ├── css/style.css    # 样式
│   └── js/
│       ├── main.js      # 入口：组装 + 交互 + 渲染循环
│       ├── camera.js    # 3D 轨道相机（旋转 / 平移 / 缩放）
│       ├── renderer.js  # WebGPU 渲染器（WGSL 着色器内嵌）
│       ├── wsClient.js  # WebSocket 客户端 + 前端稀疏存储
│       └── ui.js        # 界面控制
├── scripts/setup_env.py # conda 环境自动创建
├── tests/test_engine.py # 引擎单元测试（18 项）
├── environment.yml      # conda 环境定义
└── run.bat              # 一键启动脚本
```

## 开发

```bash
# 运行单元测试
conda activate ca-web
python -m pytest tests/ -v
```

## WebSocket 协议（简）

客户端 → 服务器：
`init` / `set_rule` / `play` / `pause` / `step` / `clear` /
`set_cells` / `reseed` / `set_tps`

服务器 → 客户端：
`init`（全量快照）/ `diff`（增量变化）/ `stats` / `paused` / `error` /
`rule_ack` / `clear_ack` / `status`

详见 [docs/protocol.md](docs/protocol.md)。
