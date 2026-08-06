# -*- coding: utf-8 -*-
"""
server.py —— FastAPI 服务器：静态文件伺服 + WebSocket 仿真控制

WebSocket 消息协议
------------------
客户端 → 服务器（请求，JSON 对象）：
    {"type": "init"}                     —— 请求初始快照（连接建立后发送）
    {"type": "set_rule", "rule": {...}}  —— 设置规则（rule 为 rules.Rule.as_dict()）
    {"type": "play"}                     —— 开始自动演化
    {"type": "pause"}                    —— 暂停自动演化
    {"type": "step"}                     —— 单步演化（无论是否在播放）
    {"type": "clear"}                    —— 清空全部细胞
    {"type": "set_cells", "cells": [[x,y],...], "state": n}  —— 批量绘制
    {"type": "reseed"}                   —— 随机撒播初始细胞

服务器 → 客户端（推送，JSON 对象）：
    {"type": "init", "rule": {...}, "cells": [[x,y,s],...], "stats": {...}}
    {"type": "diff", "cells": [[x,y,old,new],...], "stats": {...}}
    {"type": "stats", "stats": {...}}            —— 周期性统计心跳
    {"type": "paused", "reason": "overflow"|"user"|null}
    {"type": "error", "message": "..."}

注意：
    - 每个 WebSocket 连接拥有独立的仿真会话（互不干扰）；
    - 演化以固定 TPS 在 asyncio 任务中推进，不受网络延迟影响；
    - 细胞容量上限由引擎强制（默认 200k），超限自动暂停并回滚。
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import sys
from pathlib import Path

import numpy as np
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

# ---------------------------------------------------------------------------
# 包导入兼容：支持两种运行方式
#   1. python backend/server.py        （直接运行脚本）
#   2. python -m backend.server        （作为模块运行）
# 直接运行脚本时 sys.path[0] = backend/ 目录，相对导入失败，
# 因此需要把项目根目录加入 sys.path 并使用绝对导入。
# ---------------------------------------------------------------------------
ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from backend.engine import CellOverflowError, CellularAutomatonEngine  # noqa: E402
from backend.rules import PRESETS, DEFAULT_RULE, BSRule, DecayRule, Rule  # noqa: E402
from backend.patterns import PATTERNS, get_pattern  # noqa: E402

# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------

#: 前端静态文件根目录
STATIC_DIR = ROOT_DIR / "frontend" / "static"

#: 默认自动演化速度（ticks/秒）
DEFAULT_TPS = 10.0

#: TPS 可调范围（客户端可传任意 float，服务器裁剪到该范围）
TPS_MIN, TPS_MAX = 1.0, 120.0

#: 每 tick 最大 diff 条数（超过则暂停并提示；由 max_cells 间接约束）
MAX_DIFF_PER_TICK = 50_000

#: 单条 diff 消息的最大传输条数（大 diff 分片发送）
DIFF_CHUNK = 20_000

#: 引擎容量上限（活细胞总数）
MAX_CELLS = 200_000

#: 随机撒播的初始细胞数量（reseed 命令使用）
RESEED_COUNT = 1500

#: 统计心跳间隔（秒）
STATS_INTERVAL = 1.0

# ---------------------------------------------------------------------------
# 规则解析辅助
# ---------------------------------------------------------------------------

def rule_from_dict(d: dict) -> Rule:
    """从客户端 JSON 字典构造规则对象（协议兼容的容错解析）。

    参数：
        d: 形如 {"rule_type": "bs"|"decay", ...} 的字典；
           也兼容简写 {"type": "life"}（预设 id）与 {"bs": "B3/S23"}。

    返回：
        构造出的 Rule 实例；无法解析时返回默认规则。
    """
    # 简写 1：直接引用预设 id
    if isinstance(d.get("type"), str) and d["type"] in PRESETS:
        return PRESETS[d["type"]][0]
    rule_type = d.get("rule_type", "bs")
    if rule_type == "decay":
        try:
            return DecayRule.from_dict(d)
        except (ValueError, TypeError):
            return DEFAULT_RULE
    try:
        return BSRule.from_dict(d)
    except (ValueError, TypeError):
        return DEFAULT_RULE


# ---------------------------------------------------------------------------
# 仿真会话（每个 WebSocket 连接一个）
# ---------------------------------------------------------------------------

class SimulationSession:
    """单个 WebSocket 连接的仿真会话：引擎 + 演化任务 + 消息队列。"""

    def __init__(self, ws: WebSocket):
        self.ws = ws
        #: 本会话的引擎实例（独立状态）
        self.engine = CellularAutomatonEngine(rule=DEFAULT_RULE, max_cells=MAX_CELLS)
        #: 引擎互斥锁：演化 step 与 set_cells/clear 等修改操作互斥
        #: （step 在线程池中运行，set_cells 在主事件循环中运行 ——
        #:   若无锁保护，两者同时修改 numpy 数组会导致
        #:   "boolean index did not match indexed array" 竞态崩溃）
        self._engine_lock = asyncio.Lock()
        #: 是否已初始化（首次连接时自动随机撒种，避免空网格黑屏）
        self._seeded: bool = False
        #: 自动演化开关
        self.playing: bool = False
        #: 当前演化速度（ticks/秒）
        self.tps: float = DEFAULT_TPS
        #: 演化 asyncio 任务句柄（会话结束时取消）
        self._loop_task: asyncio.Task | None = None
        #: 发送队列（生产者：演化任务；消费者：本类 _send_loop）
        self._queue: asyncio.Queue = asyncio.Queue(maxsize=64)
        #: 发送循环任务句柄
        self._sender_task: asyncio.Task | None = None
        #: 是否已暂停（原因见 paused 消息）
        self._paused_reason: str | None = None
        #: 关闭标志
        self._closed: bool = False

    # ------------------------------------------------------------------
    # 生命周期
    # ------------------------------------------------------------------

    async def start(self) -> None:
        """启动发送循环与演化任务。"""
        self._sender_task = asyncio.create_task(self._send_loop())
        self._loop_task = asyncio.create_task(self._tick_loop())
        # 首次连接：自动随机撒种（否则默认空网格，用户看到一片黑屏）
        await self._handle_reseed()
        # 连接建立后立即推送初始快照
        await self._enqueue(self._build_init_message())

    async def close(self) -> None:
        """关闭会话：取消任务并关闭连接。"""
        self._closed = True
        if self._loop_task:
            self._loop_task.cancel()
        if self._sender_task:
            self._sender_task.cancel()
        try:
            await self.ws.close()
        except Exception:
            pass

    # ------------------------------------------------------------------
    # 消息接收（客户端请求处理）
    # ------------------------------------------------------------------

    async def handle(self, msg: dict) -> None:
        """处理一条客户端请求消息（分派到各命令处理函数）。"""
        mtype = msg.get("type")
        if mtype == "init":
            await self._enqueue(self._build_init_message())
        elif mtype == "set_rule":
            self._apply_rule(rule_from_dict(msg.get("rule", {})))
            await self._enqueue({
                "type": "rule_ack",
                "rule": self.engine.rule.as_dict(),
                "brief": self.engine.rule.to_brief(),
            })
        elif mtype == "play":
            self.playing = True
            self._paused_reason = None
            await self._enqueue({"type": "status", "playing": True})
        elif mtype == "pause":
            self.playing = False
            await self._enqueue({"type": "status", "playing": False})
        elif mtype == "step":
            await self._run_single_step()
        elif mtype == "clear":
            async with self._engine_lock:
                self.engine.clear()
            await self._enqueue({"type": "clear_ack"})
            await self._enqueue(self._build_init_message())
        elif mtype == "set_cells":
            await self._handle_set_cells(msg)
        elif mtype == "place_pattern":
            await self._handle_place_pattern(msg)
        elif mtype == "reseed":
            await self._handle_reseed()
        elif mtype == "set_tps":
            tps = float(msg.get("tps", DEFAULT_TPS))
            self.tps = min(max(tps, TPS_MIN), TPS_MAX)
        elif mtype == "set_boundary":
            boundary = msg.get("boundary")
            if boundary is None:
                # None = 无限世界
                self.engine.set_boundary(None)
            else:
                # [x0, y0, z0, x1, y1, z1] 3D 盒区域
                try:
                    x0, y0, z0, x1, y1, z1 = (int(v) for v in boundary)
                    self.engine.set_boundary((x0, y0, z0, x1, y1, z1))
                except (ValueError, TypeError):
                    await self._enqueue({"type": "error", "message": "Invalid boundary format, expected [x0,y0,z0,x1,y1,z1] or null"})
                    return
            await self._enqueue({
                "type": "boundary_ack",
                "boundary": self.engine._boundary,   # 引擎规范化的边界
            })
            # 边界设置后同步一次完整快照（前端更新边界框显示）
            await self._enqueue(self._build_init_message())
        else:
            await self._enqueue({"type": "error", "message": f"Unknown message type: {mtype}"})

    # ------------------------------------------------------------------
    # 命令实现
    # ------------------------------------------------------------------

    def _apply_rule(self, rule: Rule) -> None:
        """应用新规则（引擎在下一个 tick 生效）。"""
        self.engine.set_rule(rule)

    async def _handle_set_cells(self, msg: dict) -> None:
        """处理批量绘制请求（含坐标合法性校验）。

        响应：增量 diff（而非全量快照），前端本地增量更新 ——
        避免每次绘制都重建全量数据导致的"画面清空闪烁"。

        注意：必须在引擎锁内执行（与演化 step 互斥，防竞态）。
        """
        cells = msg.get("cells", [])
        state = int(msg.get("state", 1))
        try:
            async with self._engine_lock:
                diff = self.engine.set_cells(cells, state=state)
        except ValueError as exc:
            # 坐标越界等错误 → 告知客户端但不中断会话
            self._queue.put_nowait({"type": "error", "message": str(exc)})
            return
        # 增量 diff 推送（前端本地应用，无清空）
        # 标记为"绘制"类型：队列满时不可丢弃（丢弃会导致前端失步）
        self._queue.put_nowait({
            "type": "draw_diff",
            "cells": diff,
            "stats": self._stats(),
        })

    async def _handle_place_pattern(self, msg: dict) -> None:
        """处理图案放置请求（把图案平移到指定位置）。

        参数：
            msg: {"type": "place_pattern", "pattern": id, "x": cx, "y": cy, "z": cz}
                 图案以 (cx, cy, cz) 为中心放置（x/y/z 可为小数，自动取整）
        """
        pattern_id = str(msg.get("pattern", ""))
        coords = get_pattern(pattern_id)
        if coords is None:
            self._queue.put_nowait({"type": "error", "message": f"Unknown pattern: {pattern_id}"})
            return
        # 中心坐标（图案以其包围盒中心对齐放置点）
        cx = int(round(msg.get("x", 0)))
        cy = int(round(msg.get("y", 0)))
        cz = int(round(msg.get("z", 0)))
        xs = [c[0] for c in coords]
        ys = [c[1] for c in coords]
        zs = [c[2] for c in coords]
        ox = (min(xs) + max(xs)) // 2
        oy = (min(ys) + max(ys)) // 2
        oz = (min(zs) + max(zs)) // 2
        placed = [
            (x - ox + cx, y - oy + cy, z - oz + cz)
            for x, y, z in coords
        ]
        try:
            async with self._engine_lock:
                diff = self.engine.set_cells(placed)
        except ValueError as exc:
            self._queue.put_nowait({"type": "error", "message": str(exc)})
            return
        self._queue.put_nowait({
            "type": "draw_diff",
            "cells": diff,
            "stats": self._stats(),
        })

    async def _handle_reseed(self) -> None:
        """清场并随机撒播初始细胞（用当前规则生成起始图案）。

        3D 版本：在半径 ~35 的球体内随机撒播（含 z 方向）。
        3D 规则（moore26）需要更高密度才能自组织，撒播数翻倍。

        注意：必须在引擎锁内执行（与演化 step 互斥，防竞态）。
        """
        async with self._engine_lock:
            self.engine.clear()
            rng = random.Random()
            cells = []
            # 3D 规则的邻居数更多，需要更高密度才能形成稳定结构
            is_3d = getattr(self.engine.rule, "neighborhood", "moore8") == "moore26"
            count = RESEED_COUNT * 2 if is_3d else RESEED_COUNT
            span = 35
            for _ in range(count):
                x = rng.randint(-span, span)
                y = rng.randint(-span, span)
                z = rng.randint(-span // 2, span // 2)
                if x * x + y * y + z * z <= span * span:
                    cells.append((x, y, z))
            self.engine.set_cells(cells)
        self._queue.put_nowait(self._build_init_message())

    async def _run_single_step(self) -> None:
        """执行一次单步演化并推送 diff（步进命令专用）。

        注意：step 在线程池中执行，必须持有引擎锁 ——
        否则与主事件循环的 set_cells/clear 并发修改 numpy 数组
        会产生竞态崩溃（"boolean index did not match indexed array"）。
        """
        try:
            async with self._engine_lock:
                diff = await asyncio.to_thread(self.engine.step)
        except CellOverflowError:
            await self._notify_overflow()
            return
        await self._send_diff(diff)

    # ------------------------------------------------------------------
    # 演化主循环
    # ------------------------------------------------------------------

    async def _tick_loop(self) -> None:
        """自动演化主循环：按 tps 频率推进引擎并推送 diff。

        说明：
            - 每 tick 之间睡眠 ``1/tps`` 秒（最小间隔保护，防止忙轮询）；
            - ``asyncio.to_thread`` 把 CPU 密集的引擎计算移出事件循环，
              避免阻塞消息收发；
            - 若单 tick 计算耗时超过间隔，实际节奏会略慢于 tps。
        """
        try:
            while True:
                if self.playing and not self._closed:
                    await self._run_single_step()
                # 睡眠间隔：无论是否播放都让出事件循环
                await asyncio.sleep(max(0.004, 1.0 / self.tps))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logging.exception("演化循环异常: %s", exc)
            await self._enqueue({"type": "error", "message": f"演化异常: {exc}"})

    # ------------------------------------------------------------------
    # 消息发送
    # ------------------------------------------------------------------

    async def _send_loop(self) -> None:
        """从队列取消息并发送到 WebSocket（串行发送，保证顺序）。"""
        try:
            while True:
                msg = await self._queue.get()
                if self._closed:
                    break
                await self.ws.send_text(json.dumps(msg, separators=(",", ":")))
        except asyncio.CancelledError:
            raise
        except Exception:
            pass  # 连接断开后静默退出

    async def _enqueue(self, msg: dict) -> None:
        """入队消息（队列满时的降级策略）。

        背景：演化速度快时 diff 消息可能占满队列（maxsize=64）。
        若 set_cells/clear 等关键消息被挤出，前端 store 与后端失步
        （后端细胞少、前端残留旧细胞 —— "细胞为 0 但画布有大量细胞"
        的根因）。

        策略：
            - 非关键消息（diff/stats/status）：队列满时丢弃最旧消息后入队
              （旧 tick 的中间状态被新 tick 覆盖，丢弃无害）；
            - 关键消息（init 快照/clear_ack/paused/error）：必须送达。
              队列满时先弹出所有非关键消息腾出空间，再入队。
              若腾挪后仍失败（队列全是关键消息，几乎不可能），丢弃最旧。
        """
        critical = msg.get("type") in ("init", "clear_ack", "paused", "error", "draw_diff")
        try:
            self._queue.put_nowait(msg)
            return
        except asyncio.QueueFull:
            pass

        if not critical:
            # 非关键消息：丢弃最旧（通常是过期 diff/stats）
            try:
                self._queue.get_nowait()
                self._queue.put_nowait(msg)
            except Exception:
                pass
            return

        # 关键消息：弹出所有非关键消息腾出空间
        try:
            while self._queue.qsize() >= 2:
                oldest = self._queue.get_nowait()
                if oldest.get("type") in ("init", "clear_ack", "paused", "error", "draw_diff"):
                    # 关键消息不能丢：放回队尾（保持顺序）
                    self._queue.put_nowait(oldest)
                    break
            # 腾出至少一个空位
            if self._queue.full():
                self._queue.get_nowait()
            self._queue.put_nowait(msg)
        except Exception:
            # 极端情况：队列全是关键消息 → 丢弃最旧保证新消息送达
            try:
                self._queue.get_nowait()
                self._queue.put_nowait(msg)
            except Exception:
                pass

    def _build_init_message(self) -> dict:
        """构造初始快照消息（规则 + 全部细胞 + 统计）。"""
        cells = self.engine.snapshot()
        return {
            "type": "init",
            "rule": self.engine.rule.as_dict(),
            "brief": self.engine.rule.to_brief(),
            "cells": cells,
            "stats": self._stats(),
        }

    def _stats(self) -> dict:
        """构造统计信息（UI 展示用）。"""
        return {
            "cells": self.engine.cell_count,
            "tick": self.engine.tick_count,
            "playing": self.playing,
            "tps": self.tps,
            "boundary": self.engine._boundary,
        }

    async def _send_diff(self, diff: list[list[int]]) -> None:
        """把引擎 diff 分片推送；超出上限时暂停并提示。"""
        if not diff:
            return
        if len(diff) > MAX_DIFF_PER_TICK:
            # 超出单 tick 传输上限 → 暂停演化（防止网络拥塞）
            self.playing = False
            self._paused_reason = "overflow"
            await self._enqueue({
                "type": "paused",
                "reason": "overflow",
                "message": f"单 tick 变化量 {len(diff)} 超过上限 {MAX_DIFF_PER_TICK}，已自动暂停",
            })
            return
        for i in range(0, len(diff), DIFF_CHUNK):
            await self._enqueue({
                "type": "diff",
                "cells": diff[i:i + DIFF_CHUNK],
                "stats": self._stats(),
            })

    async def _notify_overflow(self) -> None:
        """引擎容量溢出通知（引擎已回滚，会话暂停）。"""
        self.playing = False
        self._paused_reason = "overflow"
        await self._enqueue({
            "type": "paused",
            "reason": "overflow",
            "message": f"活细胞数超过引擎上限 {MAX_CELLS}，已回滚并暂停（请清场或调整规则）",
        })


# ---------------------------------------------------------------------------
# FastAPI 应用
# ---------------------------------------------------------------------------

app = FastAPI(title="元胞自动机 Web 演示", version="1.0.0")


@app.get("/api/presets")
async def get_presets() -> dict:
    """返回预设规则列表（UI 初始化时拉取）。"""
    return {
        "presets": [
            {"id": pid, "name": name, "desc": desc, "rule": rule.as_dict(), "brief": rule.to_brief()}
            for pid, (rule, name, desc) in PRESETS.items()
        ]
    }


@app.get("/api/patterns")
async def get_patterns() -> dict:
    """返回图案预置库列表（UI 初始化时拉取）。"""
    return {
        "patterns": [
            {"id": pid, "name": name, "desc": desc, "kind": kind}
            for pid, (_, name, desc, kind) in PATTERNS.items()
        ]
    }


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    """WebSocket 端点：每个连接创建一个独立仿真会话。"""
    await ws.accept()
    session = SimulationSession(ws)
    await session.start()
    try:
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                await session._enqueue({"type": "error", "message": "Message is not valid JSON"})
                continue
            if not isinstance(msg, dict):
                await session._enqueue({"type": "error", "message": "Message must be a JSON object"})
                continue
            await session.handle(msg)
    except WebSocketDisconnect:
        pass
    finally:
        await session.close()


# 静态文件伺服：优先 index.html 入口
# 附加 no-cache 响应头：开发阶段避免浏览器缓存旧 JS（调试 WebGPU 着色器常见坑）
app.mount(
    "/",
    StaticFiles(directory=str(STATIC_DIR), html=True),
    name="static",
)


@app.middleware("http")
async def no_cache_headers(request, call_next):
    """开发环境禁用静态资源缓存（避免修改后浏览器仍用旧文件）。"""
    response = await call_next(request)
    if request.url.path.startswith(("/js/", "/css/", "/shaders/")):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return response


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    print("=" * 60)
    print("  Particle Field - Web Demo Server")
    print(f"  URL: http://127.0.0.1:8000")
    print("  Press Ctrl+C to stop")
    print("=" * 60)
    uvicorn.run(app, host="127.0.0.1", port=8000, log_level="warning")
