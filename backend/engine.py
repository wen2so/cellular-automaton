# -*- coding: utf-8 -*-
"""
engine.py —— numpy 向量化稀疏元胞自动机引擎（3D 无限网格）

数据结构
--------
- 状态存储：两个数组 ``coords``（int64, shape (N,3)，活细胞坐标）与
  ``states``（uint8, shape (N,)，存每个细胞的状态值）。两者一一对应。
- 死亡细胞不存储 —— 这就是"无限网格"的实现方式：网格本身没有边界，
  只有当前非零细胞构成的稀疏点集。
- 另维护 ``keys`` 缓存（coords 的 key 编码，见 pack_keys），
  避免演化时重复打包。

演化算法（每个 tick 四阶段，全部向量化）：
  1. 候选集生成：遍历所有活细胞，把每个细胞及其邻居坐标
     拼接成一个候选数组；用 ``np.unique`` 按行去重得到本 tick
     可能发生状态变化的"影响域"集合（候选细胞）。
  2. 邻居计数：把候选细胞坐标与活细胞坐标编码为单一 int64 key
     （见 pack_keys 的推导），用 ``np.searchsorted`` 做 O(log N) 集合判定，
     统计每个候选细胞周围邻居中"有活细胞"的个数。每个邻居方向做一次
     全局 searchsorted（N 个候选 × 邻居数），再用 bincount 归并。
  3. 状态转移：根据规则（BSRule / DecayRule）对每个候选细胞
     计算新状态，得到新旧状态不同的细胞集合，即为 diff。
  4. 边界盒：若设置了世界边界（3D 盒），边界外的活细胞强制死亡。

主要复杂度（N = 活细胞数，M = 候选数 ≈ 27N）：
  去重 O(27N log 27N) + 邻居计数 O(邻居数 · (N+M) · log N)，全程无 Python 循环。

容量上限
--------
为避免单 tick 的扩散式增长（如 Seeds 规则下每 tick 细胞数可成倍增长）
拖垮后端与网络，引擎设有 ``max_cells`` 上限：若本 tick 演化后活细胞
总数超过上限，则回滚到上一 tick 状态并进入"溢出暂停"状态，等待用户
清场或调低密度。

坐标范围约定
------------
key 编码把 3D 坐标映射到 int64（每轴 21 位，见 pack_keys 的推导），
因此每轴坐标必须落在 [-2^20, 2^20)（约 ±100 万）。对可视化演示而言
这已经是"无限"；引擎在 set_cells 中对越界坐标抛 ValueError。
"""

from __future__ import annotations

import threading

import numpy as np

from .rules import BSRule, DecayRule, Rule

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

#: Moore 26 邻居的 27 个方位偏移（包含中心自身，用于候选集生成）
NEIGHBOR_OFFSETS_26: np.ndarray = np.array(
    [
        [dx, dy, dz]
        for dx in (-1, 0, 1)
        for dy in (-1, 0, 1)
        for dz in (-1, 0, 1)
    ],
    dtype=np.int64,
)

#: Moore 8 邻居的 9 个方位偏移（z=0 平面，2D 规则用）
NEIGHBOR_OFFSETS_8: np.ndarray = np.array(
    [
        [dx, dy, 0]
        for dx in (-1, 0, 1)
        for dy in (-1, 0, 1)
    ],
    dtype=np.int64,
)

#: Moore 6 邻居的 7 个方位偏移（轴向邻居，3D 最简规则用）
NEIGHBOR_OFFSETS_6: np.ndarray = np.array(
    [
        [dx, dy, dz]
        for dx, dy, dz in [
            (0, 0, 0), (1, 0, 0), (-1, 0, 0),
            (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1),
        ]
    ],
    dtype=np.int64,
)

#: Moore 18 邻居的 19 个方位偏移（面+边邻居，不含对角顶点）
NEIGHBOR_OFFSETS_18: np.ndarray = np.array(
    [
        [dx, dy, dz]
        for dx in (-1, 0, 1)
        for dy in (-1, 0, 1)
        for dz in (-1, 0, 1)
        if abs(dx) + abs(dy) + abs(dz) <= 2   # 切比雪夫距离 1 或 2（面+边）
    ],
    dtype=np.int64,
)

#: 邻居偏移表注册表（规则 neighborhood 字段 → 偏移数组）
NEIGHBOR_OFFSETS: dict[str, np.ndarray] = {
    "moore8": NEIGHBOR_OFFSETS_8,
    "moore26": NEIGHBOR_OFFSETS_26,
    "moore6": NEIGHBOR_OFFSETS_6,
    "moore18": NEIGHBOR_OFFSETS_18,
}

#: 3D 坐标每轴的位数（key 编码用，见 pack_keys）
_AXIS_BITS = 21
_AXIS_MASK = (1 << _AXIS_BITS) - 1          # 21 位掩码
_AXIS_HALF = 1 << (_AXIS_BITS - 1)          # 2^20：轴的零点偏移
_AXIS_MAX = (1 << (_AXIS_BITS - 1)) - 1     # 2^20 - 1

#: 坐标的合法范围（key 编码的轴边界）
COORD_MIN: int = -(1 << (_AXIS_BITS - 1))
COORD_MAX: int = (1 << (_AXIS_BITS - 1)) - 1


class CellOverflowError(RuntimeError):
    """活细胞总数超过引擎上限时抛出（用于回滚 + 暂停提示）。"""


class CellularAutomatonEngine:
    """稀疏 numpy 向量化元胞自动机引擎（3D 无限网格）。

    参数：
        rule (Rule): 初始规则（默认为生命游戏 B3/S23）
        max_cells (int): 活细胞总数上限，超过则回滚并暂停
    """

    def __init__(self, rule: Rule | None = None, max_cells: int = 200_000):
        self.max_cells: int = int(max_cells)
        self._rule: Rule = rule if rule is not None else BSRule()
        #: 引擎内部互斥锁：所有修改操作（step/set_cells/clear/set_rule/
        #: set_boundary）必须持锁执行。服务器层用 asyncio.Lock 保护协程，
        #: 本锁作为线程级最后防线 —— 防止任何并发调用导致 numpy 数组
        #: 竞态崩溃（"boolean index did not match indexed array"）。
        self._lock = threading.RLock()
        #: 活细胞坐标数组 (N, 3)，int64；按 key（字典序）排序维护
        self._coords: np.ndarray = np.empty((0, 3), dtype=np.int64)
        #: 与 coords 对应的状态数组 (N,)，uint8
        self._states: np.ndarray = np.empty((0,), dtype=np.uint8)
        #: coords 的 key 编码缓存（pack_keys(coords)），与 coords 同步维护
        self._keys: np.ndarray = np.empty((0,), dtype=np.int64)
        #: 每 tick 演化前的原始状态备份（用于溢出回滚）
        self._prev_coords: np.ndarray | None = None
        self._prev_states: np.ndarray | None = None
        #: 上个 tick 是否发生溢出（服务器据此暂停并向客户端提示）
        self.overflowed: bool = False
        #: 引擎累计演化 tick 数（供 UI 展示）
        self.tick_count: int = 0
        #: 世界边界（可选的有限 3D 盒，None = 无限）
        #: 设置后：边界外不允许出生/存活，越界活细胞演化时强制死亡
        self._boundary: tuple[int, int, int, int, int, int] | None = None

    # ------------------------------------------------------------------
    # 只读属性
    # ------------------------------------------------------------------

    @property
    def rule(self) -> Rule:
        """当前规则对象（只读）。"""
        return self._rule

    @property
    def coords(self) -> np.ndarray:
        """活细胞坐标数组（视图，调用方不得修改）。"""
        return self._coords

    @property
    def states(self) -> np.ndarray:
        """活细胞状态数组（视图，调用方不得修改）。"""
        return self._states

    @property
    def cell_count(self) -> int:
        """当前活细胞总数。"""
        return int(self._coords.shape[0])

    # ------------------------------------------------------------------
    # 规则设置
    # ------------------------------------------------------------------

    def set_rule(self, rule: Rule) -> None:
        """替换当前规则（演化中途调用安全，下个 tick 生效；线程安全）。"""
        with self._lock:
            self._rule = rule

    def set_boundary(self, boundary: tuple[int, int, int, int, int, int] | None) -> None:
        """设置世界边界（有限 3D 盒；线程安全）。

        参数：
            boundary: (min_x, min_y, min_z, max_x, max_y, max_z) 盒区域；
                      None 表示无限世界（默认）。

        语义：
            - 边界外不允许出生（候选集被裁剪到边界内）；
            - 边界外的活细胞在演化时强制死亡（进入 diff，前端可见）；
            - 边界可在"无限"范围内任意扩大/缩小/移动（扩大即恢复
              更大范围的演化）。
        """
        with self._lock:
            if boundary is None:
                self._boundary = None
                return
            x0, y0, z0, x1, y1, z1 = (int(v) for v in boundary)
            # 规范化：确保 min <= max
            self._boundary = (
                min(x0, x1), min(y0, y1), min(z0, z1),
                max(x0, x1), max(y0, y1), max(z0, z1),
            )

    # ------------------------------------------------------------------
    # 状态编辑
    # ------------------------------------------------------------------

    def clear(self) -> None:
        """清空全部细胞（线程安全）。"""
        with self._lock:
            self._coords = np.empty((0, 3), dtype=np.int64)
            self._states = np.empty((0,), dtype=np.uint8)
            self._keys = np.empty((0,), dtype=np.int64)
            self._prev_coords = None
            self._prev_states = None
            self.overflowed = False

    def set_cells(self, cells: list[tuple[int, int, int]], state: int = 1) -> list[list[int]]:
        """批量设置细胞状态（用于绘制/预置图案）。

        参数：
            cells: (x, y, z) 坐标列表（x 列、y 行、z 层）
            state: 新状态值（>=1；state=0 表示删除该细胞）

        返回：
            本批操作造成的增量 diff（[[x, y, z, old, new], ...]），
            前端据此做增量更新（无需全量快照，避免画面清空闪烁）。

        说明：
            - 重复坐标以后出现的值为准（覆盖语义）；
            - state=0 的细胞若存在则被删除，不存在则忽略；
            - 坐标超出 [-2^20, 2^20) 范围会抛 ValueError。
        """
        if not cells:
            return []
        # 线程安全：整个批量操作持锁执行（防止与演化 step 并发修改数组）
        with self._lock:
            return self._set_cells_locked(cells, state)

    def _set_cells_locked(self, cells: list[tuple[int, int, int]], state: int) -> list[list[int]]:
        """set_cells 的实现（调用方必须已持有 self._lock）。"""
        arr = np.asarray(cells, dtype=np.int64).reshape(-1, 3)
        st = np.full(arr.shape[0], int(state), dtype=np.uint8)
        # 坐标范围校验：防止 key 编码溢出导致坐标混淆
        if arr.size and (arr.min() < COORD_MIN or arr.max() > COORD_MAX):
            raise ValueError(f"坐标超出可表示范围 [{COORD_MIN}, {COORD_MAX}]")

        # --- 处理删除（state=0）：若目标存在则从表中移除 -------------------
        dead_mask = st == 0
        diff_items: list[list[int]] = []
        if dead_mask.any():
            dead_coords = arr[dead_mask]          # 待删除的坐标
            dead_keys = pack_keys(dead_coords)
            if self._keys.shape[0] == 0:
                exists = np.zeros(dead_keys.shape[0], dtype=bool)
            else:
                hit = np.searchsorted(self._keys, dead_keys)
                hit = np.minimum(hit, self._keys.shape[0] - 1)
                exists = self._keys[hit] == dead_keys
            if exists.any():
                # 先记录被删细胞的旧状态（删除后状态表已变）
                # 注意：hit[exists] 是"存在的删除项"在活细胞表中的位置；
                # exists 的下标与 dead_coords 对齐（同一数组派生）
                removed_old = self._states[hit[exists]].astype(np.int64).tolist()
                keep = np.ones(self._keys.shape[0], dtype=bool)
                keep[hit[exists]] = False
                self._coords = self._coords[keep]
                self._states = self._states[keep]
                self._keys = self._keys[keep]
                # 删除的细胞进入 diff（old=原状态 → new=0）
                for i, dc in enumerate(dead_coords[exists]):
                    x, y, z = dc.tolist()
                    diff_items.append([x, y, z, removed_old[i], 0])
            arr = arr[~dead_mask]
            st = st[~dead_mask]
        if arr.shape[0] == 0:
            self._prev_coords = None
            self._prev_states = None
            return diff_items   # 只有删除操作：返回删除的 diff（非空列表）

        # --- 新增/覆盖：已存在坐标更新状态，不存在坐标插入 -----------------
        new_keys = pack_keys(arr)
        if self._keys.shape[0] == 0:
            exists = np.zeros(new_keys.shape[0], dtype=bool)
        else:
            pos = np.searchsorted(self._keys, new_keys)
            exists = (pos < self._keys.shape[0]) & (
                self._keys[np.minimum(pos, self._keys.shape[0] - 1)] == new_keys
            )
        # 记录 diff：已存在坐标 → (旧状态 → 新状态)；新坐标 → (0 → 新状态)
        # （diff_items 已在删除分支声明，此处复用追加）
        for i, key in enumerate(new_keys):
            x, y, z = arr[i].tolist()
            if exists[i]:
                old = int(self._states[pos[i]])
            else:
                old = 0
            diff_items.append([x, y, z, old, int(st[i])])
        # 已存在的坐标 → 用新状态覆盖
        if exists.any():
            self._states[pos[exists]] = st[exists]
        # 不存在的坐标 → 排序后一次性插入
        fresh = ~exists
        if fresh.any():
            fresh_coords = arr[fresh]
            fresh_states = st[fresh]
            fresh_keys = new_keys[fresh]
            # 批内去重（同一批重复坐标取最后一次状态）：unique 返回首次索引，
            # 用"逆序赋值"技巧让每组保留最后一次出现的值
            fresh_keys, f_idx = np.unique(fresh_keys, return_index=True)
            f_inv = np.searchsorted(fresh_keys, new_keys[fresh])   # 每组最后一次的位置
            last_states = np.empty(fresh_keys.shape[0], dtype=np.uint8)
            last_states[f_inv] = fresh_states
            fresh_coords = fresh_coords[f_idx]
            # 按 key 排序后定位插入位置（fresh_keys 已排序）
            ins = np.searchsorted(self._keys, fresh_keys)
            self._coords = np.insert(self._coords, ins, fresh_coords, axis=0)
            self._states = np.insert(self._states, ins, last_states)
            self._keys = np.insert(self._keys, ins, fresh_keys)
        self._prev_coords = None
        self._prev_states = None
        return diff_items

    # ------------------------------------------------------------------
    # 演化
    # ------------------------------------------------------------------

    def step(self) -> list[list[int]]:
        """前进一步演化，返回本 tick 的 diff。

        返回：
            形如 ``[[x, y, z, old, new], ...]`` 的列表（坐标与状态均为 int），
            列表中的每一项代表一个状态发生变化的细胞。

        异常：
            CellOverflowError: 演化后活细胞总数超过上限（此时状态已回滚，
                               引擎处于溢出暂停状态，可调用 clear 恢复）
        """
        # 线程安全：整个演化过程持锁执行（防止与 set_cells 并发修改数组）
        with self._lock:
            return self._step_locked()

    def _step_locked(self):
        """step 的实现（调用方必须已持有 self._lock）。"""
        self.tick_count += 1
        # 记录上一 tick 快照（供溢出回滚）
        self._prev_coords = self._coords.copy()
        self._prev_states = self._states.copy()

        # -- 阶段 1：候选集生成（影响域） ---------------------------------
        if self._coords.shape[0] == 0:
            # 空网格：无细胞则无演化
            return []

        # 邻居偏移表（按规则选择：26 邻居 3D / 8 邻居平面）
        nbr_offsets = self._rule.neighborhood_offsets()
        # 每个活细胞展开为 (1+邻居数) 个候选坐标（自身 + 邻居）
        cand = (
            self._coords[:, None, :] + nbr_offsets[None, :, :]
        ).reshape(-1, 3)
        # 按行去重 → 影响域候选集（已排序，形状 (M, 3)）
        cand, cand_first = np.unique(cand, axis=0, return_index=True)
        # 世界边界：裁剪掉边界外的候选（边界外不允许出生）
        # 注意：边界外的活细胞仍保留在活细胞表中参与"邻居计数"
        # （边界定义的是"允许存活/出生的区域"，不是"影响范围"），
        # 它们作为强制死亡项由边界外清理阶段处理。
        if self._boundary is not None:
            cand = cand[_inside_boundary(cand, self._boundary)]

        # -- 阶段 2：邻居计数 ----------------------------------------------
        # 对每个候选细胞统计其邻居中活细胞数（key 编码 + searchsorted）。
        # 每个邻居方向做一次全局 searchsorted（命中即该方向有活细胞），
        # 用 bincount 把各方向的命中归并到每个候选。
        cand_keys = pack_keys(cand)
        nbr_counts = np.zeros(cand.shape[0], dtype=np.int32)
        # 排除中心自身（偏移 (0,0,0)），只统计真邻居
        for dx, dy, dz in _surround_offsets(nbr_offsets):
            shifted = cand_keys + pack_offset(dx, dy, dz)
            hit = np.searchsorted(self._keys, shifted)
            hit = np.minimum(hit, self._keys.shape[0] - 1)
            match = self._keys[hit] == shifted
            if match.any():
                # 命中的候选索引（bincount 归并）
                nbr_counts += np.bincount(
                    np.flatnonzero(match), minlength=cand.shape[0]
                ).astype(np.int32)

        # -- 阶段 3：状态转移 ----------------------------------------------
        cand_states = _query_states(cand_keys, self._keys, self._states)
        new_states = self._transition(cand_states, nbr_counts)
        changed = new_states != cand_states
        diff_coords = cand[changed]
        diff_old = cand_states[changed].astype(np.int64)
        diff_new = new_states[changed].astype(np.int64)

        # -- 阶段 4：边界外活细胞强制死亡（计入 diff，前端可同步清除） -----
        if self._boundary is not None:
            outside_mask = ~_inside_boundary(self._coords, self._boundary)
            if outside_mask.any():
                exiled = self._coords[outside_mask]
                diff_coords = np.concatenate([diff_coords, exiled])
                diff_old = np.concatenate([
                    diff_old,
                    self._states[outside_mask].astype(np.int64),
                ])
                diff_new = np.concatenate([diff_new, np.zeros(exiled.shape[0], dtype=np.int64)])

        # -- 应用更新：删除死亡的、更新/插入存活的 -------------------------
        # 1) 移除新状态为 0 的细胞（必须存在于表中才移除）
        dead = diff_new == 0
        if dead.any():
            dead_keys = pack_keys(diff_coords[dead])
            if self._keys.shape[0] == 0:
                exists = np.zeros(dead_keys.shape[0], dtype=bool)
            else:
                hit = np.searchsorted(self._keys, dead_keys)
                hit = np.minimum(hit, self._keys.shape[0] - 1)
                exists = self._keys[hit] == dead_keys
            if exists.any():
                keep = np.ones(self._keys.shape[0], dtype=bool)
                keep[hit[exists]] = False
                self._coords = self._coords[keep]
                self._states = self._states[keep]
                self._keys = self._keys[keep]
        # 2) 插入/更新存活细胞（新状态覆盖旧状态）
        alive_mask = diff_new > 0
        if alive_mask.any():
            new_keys = pack_keys(diff_coords[alive_mask])
            new_states = diff_new[alive_mask].astype(np.uint8)
            if self._keys.shape[0] == 0:
                pos = np.zeros(new_keys.shape[0], dtype=np.int64)
                exists = np.zeros(new_keys.shape[0], dtype=bool)
            else:
                pos = np.searchsorted(self._keys, new_keys)
                exists = (pos < self._keys.shape[0]) & (
                    self._keys[np.minimum(pos, self._keys.shape[0] - 1)] == new_keys
                )
            # 已存在 → 覆盖状态
            if exists.any():
                self._states[pos[exists]] = new_states[exists]
            # 不存在 → 一次性插入（pos 已按 key 排序，可直接批量 insert）
            fresh = ~exists
            if fresh.any():
                ins = pos[fresh]
                self._coords = np.insert(self._coords, ins, diff_coords[alive_mask][fresh], axis=0)
                self._states = np.insert(self._states, ins, new_states[fresh])
                self._keys = np.insert(self._keys, ins, new_keys[fresh])

        # -- 容量上限检查：超过则回滚 --------------------------------------
        if self.cell_count > self.max_cells:
            self.overflowed = True
            self._coords = self._prev_coords
            self._states = self._prev_states
            self._keys = pack_keys(self._coords)
            self._prev_coords = None
            self._prev_states = None
            raise CellOverflowError(
                f"细胞总数 {self.cell_count} 超过上限 {self.max_cells}，已回滚并暂停"
            )

        self.overflowed = False
        self._prev_coords = None
        self._prev_states = None

        # 组装 diff（新旧状态不同的细胞）
        return [
            [int(x), int(y), int(z), int(o), int(n)]
            for x, y, z, o, n in zip(
                diff_coords[:, 0], diff_coords[:, 1], diff_coords[:, 2],
                diff_old, diff_new,
            )
        ]

    # ------------------------------------------------------------------
    # 内部辅助
    # ------------------------------------------------------------------

    def _transition(self, cand_states: np.ndarray, nbr_counts: np.ndarray) -> np.ndarray:
        """根据规则计算候选细胞的新状态。

        参数：
            cand_states: 候选细胞当前状态 (M,)
            nbr_counts: 候选细胞周围活细胞数 (M,)

        返回：
            新状态数组 (M,)
        """
        if isinstance(self._rule, BSRule):
            return _bs_transition(cand_states, nbr_counts, self._rule)
        if isinstance(self._rule, DecayRule):
            return _decay_transition(cand_states, nbr_counts, self._rule)
        raise TypeError(f"不支持的规则类型: {type(self._rule)!r}")

    # ------------------------------------------------------------------
    # 序列化辅助
    # ------------------------------------------------------------------

    def snapshot(self) -> list[list[int]]:
        """返回当前全部活细胞的 [x, y, z, state] 列表（用于连接初始化）。"""
        return [
            [int(x), int(y), int(z), int(s)]
            for x, y, z, s in zip(
                self._coords[:, 0], self._coords[:, 1], self._coords[:, 2],
                self._states,
            )
        ]


# ===========================================================================
# 辅助函数（模块级，便于单元测试）
# ===========================================================================

def _surround_offsets(offsets: np.ndarray) -> np.ndarray:
    """从包含中心的偏移表剔除中心，返回纯邻居偏移。"""
    return offsets[offsets.any(axis=1)]


def _inside_boundary(coords: np.ndarray, boundary: tuple[int, int, int, int, int, int]) -> np.ndarray:
    """判断坐标是否在世界边界内（含边界本身，闭区域）。

    参数：
        coords: (N,3) 坐标数组
        boundary: (min_x, min_y, min_z, max_x, max_y, max_z)

    返回：
        (N,) bool 数组，True = 在边界内
    """
    x0, y0, z0, x1, y1, z1 = boundary
    return (
        (coords[:, 0] >= x0) & (coords[:, 0] <= x1)
        & (coords[:, 1] >= y0) & (coords[:, 1] <= y1)
        & (coords[:, 2] >= z0) & (coords[:, 2] <= z1)
    )


def pack_keys(coords: np.ndarray) -> np.ndarray:
    """把 (N,3) 坐标编码为 (N,) 的 int64 key，保持字典序与平移同态。

    编码规则：每轴 21 位，key = x'·2^42 + y'·2^21 + z'，
    其中 x' = x + 2^20（轴偏移，把 [-2^20, 2^20) 映射到 [0, 2^21) 且保序）。

    推导（为什么这样编码是正确的）：
      - 保序性：key 的数值排序 == (x, y, z) 的字典序排序。
        每轴编码后为非负 21 位值且保序；高位轴每 +1 使 key 增加 2^42，
        大于任何低位轴的变化。
      - 平移同态：pack(c + d) = pack(c) + pack_offset(d)（精确相等，
        无模运算截断），因为算术加乘对整数严格同态。
        → 邻居计数时对候选 key 直接加偏移 key 即得邻居坐标的 key。
      - 逆操作：unpack(key) = (x' - 2^20, y' - 2^20, z' - 2^20)。

    参数：
        coords: (N,3) int64 坐标数组

    返回：
        (N,) int64 key 数组
    """
    x = coords[:, 0].astype(np.int64)
    y = coords[:, 1].astype(np.int64)
    z = coords[:, 2].astype(np.int64)
    return (
        (x + _AXIS_HALF) * (1 << (2 * _AXIS_BITS))
        + (y + _AXIS_HALF) * (1 << _AXIS_BITS)
        + (z + _AXIS_HALF)
    )


def pack_offset(dx: int, dy: int, dz: int) -> int:
    """把单个方位偏移编码成可加性的 key 增量。

    返回 dx·2^42 + dy·2^21 + dz，满足 pack(c+d) = pack(c) + pack_offset(d)。
    """
    return (
        dx * (1 << (2 * _AXIS_BITS))
        + dy * (1 << _AXIS_BITS)
        + dz
    )


def unpack_keys(keys: np.ndarray) -> np.ndarray:
    """把 (N,) 的 key 解码回 (N,3) 坐标（与 pack_keys 互逆）。"""
    z = (keys & _AXIS_MASK) - _AXIS_HALF
    y = ((keys >> _AXIS_BITS) & _AXIS_MASK) - _AXIS_HALF
    x = (keys >> (2 * _AXIS_BITS)) - _AXIS_HALF
    return np.stack([x, y, z], axis=1)


def _query_states(cand_keys: np.ndarray, live_keys: np.ndarray, live_states: np.ndarray) -> np.ndarray:
    """查询候选坐标的当前状态（不在活细胞表中 → 0）。

    参数：
        cand_keys: 候选坐标的 key (M,)，已排序且无重复
        live_keys: 活细胞 key (N,)，已排序
        live_states: 活细胞状态 (N,)

    返回：
        (M,) 状态数组
    """
    out = np.zeros(cand_keys.shape[0], dtype=np.uint8)
    if live_keys.shape[0] == 0:
        return out
    pos = np.searchsorted(live_keys, cand_keys)
    pos = np.minimum(pos, live_keys.shape[0] - 1)
    hit = live_keys[pos] == cand_keys
    out[hit] = live_states[pos[hit]]
    return out


def _bs_transition(states: np.ndarray, nbr: np.ndarray, rule: BSRule) -> np.ndarray:
    """生死计数规则的状态转移：活细胞查存活集，死细胞查出生集。

    - 死细胞（0）: 邻居数 ∈ rule.birth → 变活（状态 1）
    - 活细胞（1）: 邻居数 ∈ rule.survive → 保持；否则死亡（0）
    """
    out = states.copy()
    alive = states > 0
    b = np.fromiter(sorted(rule.birth), dtype=np.int32, count=len(rule.birth))
    s = np.fromiter(sorted(rule.survive), dtype=np.int32, count=len(rule.survive))
    out[~alive & np.isin(nbr, b)] = 1    # 出生
    out[alive & ~np.isin(nbr, s)] = 0    # 死亡
    return out


def _decay_transition(states: np.ndarray, nbr: np.ndarray, rule: DecayRule) -> np.ndarray:
    """带衰变规则的状态转移（Brian's Brain / Cyclic）。

    规则（详见 rules.py 的 DecayRule docstring）：
        - 死细胞（0）: 邻居数 ∈ rule.birth → 变为状态 1（出生）
        - 状态 1 细胞: 邻居数 ∈ rule.survive → 保持 1；否则变为 2
        - 状态 >= 2 细胞: 按 decay_mode 衰变
            - "recycle"  : 状态 2 → 0（Brian's Brain：老化细胞直接消失）
            - "countdown": 状态 x → x-1（Cyclic：逐级递减）
    """
    out = states.copy()
    b = np.fromiter(sorted(rule.birth), dtype=np.int32, count=len(rule.birth))
    s = np.fromiter(sorted(rule.survive), dtype=np.int32, count=len(rule.survive))
    dead = states == 0
    fresh = states == 1
    out[dead & np.isin(nbr, b)] = 1                                   # 出生 → 1
    out[fresh & ~np.isin(nbr, s)] = 2                                 # 未存活 → 2（衰变开始）
    if rule.decay_mode == "recycle":
        out[states == 2] = 0                                          # 老化直接消失
    else:  # countdown
        decay = states >= 3
        out[decay] = states[decay] - 1                                # 逐级递减
    return out
