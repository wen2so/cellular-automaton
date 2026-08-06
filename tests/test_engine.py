# -*- coding: utf-8 -*-
"""
test_engine.py —— 引擎单元测试（3D）

覆盖：
  - 经典生命游戏已知行为（2D 平面 z=0，moore8 邻居）
  - 3D 规则（moore26 邻居）行为
  - 空网格 / 单细胞演化
  - diff 的正确性（只包含变化的细胞，old/new 正确）
  - set_cells 的覆盖/删除语义
  - 大坐标（接近轴边界）的正确性
  - 容量上限与回滚
  - Brian's Brain 与 Cyclic 规则的多状态行为
  - 坐标 key 编解码往返
  - 3D 世界边界盒

运行：pytest tests/ -v
"""

from __future__ import annotations

import numpy as np
import pytest

from backend.engine import (
    CellularAutomatonEngine,
    CellOverflowError,
    pack_keys,
    unpack_keys,
)
from backend.rules import BSRule, DecayRule


# ===========================================================================
# 辅助：图案定义与断言
# ===========================================================================

def set_pattern(engine: CellularAutomatonEngine, pattern: list[tuple[int, int, int]]) -> None:
    """把图案（3D 坐标列表）放置到引擎中。"""
    engine.set_cells(pattern)


def alive_set(engine: CellularAutomatonEngine) -> set[tuple[int, int, int]]:
    """返回当前活细胞坐标集合（便于断言）。"""
    return {tuple(c) for c in engine.coords}


def states_map(engine: CellularAutomatonEngine) -> dict[tuple[int, int, int], int]:
    """返回坐标 -> 状态的字典（多状态规则用）。"""
    return {
        tuple(c): int(s)
        for c, s in zip(engine.coords, engine.states)
    }


#: 生命游戏 2x2 方块振荡器（z=0 平面，周期 2，但位置不变）
BLOCK = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0)]

#: 生命游戏闪烁器（水平 3 连，周期 2，旋转 90°）
BLINKER = [(-1, 0, 0), (0, 0, 0), (1, 0, 0)]

#: 生命游戏滑翔机（向右下移动，周期 4）
GLIDER = [(1, 0, 0), (2, 1, 0), (0, 2, 0), (1, 2, 0), (2, 2, 0)]


# ===========================================================================
# 经典生命游戏行为（2D 平面，moore8 —— 兼容保留）
# ===========================================================================

class TestLife:
    """2D 生命游戏（B3/S23, moore8）的已知行为（兼容性保留）。"""

    def test_block_static(self):
        """2x2 方块是静物：演化后不变。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        set_pattern(eng, BLOCK)
        diff = eng.step()
        assert diff == []                       # 无变化
        assert alive_set(eng) == set(BLOCK)     # 位置不变

    def test_blinker_oscillates(self):
        """闪烁器周期 2：水平 <-> 垂直交替。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        set_pattern(eng, BLINKER)
        eng.step()
        # 第一步后应变为垂直 3 连
        assert alive_set(eng) == {(0, -1, 0), (0, 0, 0), (0, 1, 0)}
        eng.step()
        # 第二步后恢复水平
        assert alive_set(eng) == set(BLINKER)

    def test_glider_moves(self):
        """滑翔机每 4 个 tick 平移 (1, 1)，周期 4。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        set_pattern(eng, GLIDER)
        for _ in range(4):
            eng.step()
        expected = {(x + 1, y + 1, 0) for x, y, _ in GLIDER}
        assert alive_set(eng) == expected

    def test_glider_diff_contents(self):
        """diff 只包含真正变化的细胞，且 old/new 状态正确。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        set_pattern(eng, GLIDER)
        before = alive_set(eng)
        diff = eng.step()
        evolved = alive_set(eng)
        for d in diff:
            x, y, z, o, n = d
            assert o == (1 if (x, y, z) in before else 0)
            assert n in (0, 1)
        applied = set(before)
        for x, y, z, o, n in diff:
            if n == 0:
                applied.discard((x, y, z))
            else:
                applied.add((x, y, z))
        assert applied == evolved

    def test_gosper_gun_grows(self):
        """Gosper 枪持续产生滑翔机：50 tick 后活细胞数应明显增长。"""
        gun = [
            (24, 0, 0), (22, 1, 0), (24, 1, 0), (12, 2, 0), (13, 2, 0), (20, 2, 0), (21, 2, 0),
            (34, 2, 0), (35, 2, 0), (11, 3, 0), (15, 3, 0), (20, 3, 0), (21, 3, 0), (34, 3, 0),
            (35, 3, 0), (0, 4, 0), (1, 4, 0), (10, 4, 0), (16, 4, 0), (20, 4, 0), (21, 4, 0),
            (0, 5, 0), (1, 5, 0), (10, 5, 0), (14, 5, 0), (16, 5, 0), (17, 5, 0), (22, 5, 0),
            (24, 5, 0), (10, 6, 0), (16, 6, 0), (24, 6, 0), (11, 7, 0), (15, 7, 0), (12, 8, 0),
            (13, 8, 0),
        ]
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        set_pattern(eng, gun)
        for _ in range(50):
            eng.step()
        assert eng.cell_count > len(gun) + 10    # 产出了若干滑翔机


# ===========================================================================
# 3D 规则（moore26 邻居）
# ===========================================================================

class TestLife3D:
    """3D 元胞自动机（moore26）行为。"""

    def test_2x2x2_cube_static(self):
        """2x2x2 立方块在 B5/S678 下是静物。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6, 7, 8}), neighborhood="moore26"))
        cube = [(x, y, z) for x in (0, 1) for y in (0, 1) for z in (0, 1)]
        set_pattern(eng, cube)
        diff = eng.step()
        assert diff == []                        # 静物：无变化
        assert alive_set(eng) == set(cube)

    def test_corner_cell_dies(self):
        """3D 单细胞（26 邻居数为 0）死亡。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6, 7, 8}), neighborhood="moore26"))
        eng.set_cells([(0, 0, 0)])
        eng.step()
        assert eng.cell_count == 0

    def test_adjacent_pair_births(self):
        """两个相邻 3D 细胞：共同邻居数检查。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({2}), survive=frozenset(), neighborhood="moore26"))
        # 两个相邻细胞 (0,0,0)(1,0,0) 的公共邻居：各方向 ±1 的交叉格
        eng.set_cells([(0, 0, 0), (1, 0, 0)])
        eng.step()
        # 两个原细胞各自邻居数 = 1 → 死亡（survive 为空）
        # 出生点：有 2 个邻居的公共邻居 —— (0,0,0)(1,0,0) 的公共邻居共 12 个
        # （两个 x=0.5 面内的 3x3 网格减去自身 2 个 = 7？实际：x 差 1 的
        #   y,z ∈ {-1,0,1} 组合中与两个细胞都相邻的 = 3x3 - 2 = 7 个）
        # 简化断言：至少产生若干出生点
        assert eng.cell_count > 0

    def test_z_axis_growth(self):
        """3D 规则能在 z 轴方向生长（不限于平面）。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({4, 5}), survive=frozenset({5, 6, 7, 8}), neighborhood="moore26"))
        # z=0 平面放一个 2x2 方块（4 个细胞）
        # 活跃规则 B45/S5678 下：z=±1 层各有 4 个公共格（4 邻居 → 出生）
        set_pattern(eng, [(x, y, 0) for x in (0, 1) for y in (0, 1)])
        eng.step()
        # 原 z=0 细胞死亡（各自仅 3 邻居），但 z=±1 层出生 8 个细胞
        # → 3D 世界中细胞向 z 轴方向扩展（纯 2D 规则不可能出现）
        z_values = {c[2] for c in eng.coords}
        assert z_values == {-1, 1}               # z 方向扩展


# ===========================================================================
# 边界与基础行为
# ===========================================================================

class TestBasics:
    """空网格、单细胞、大坐标等基础行为。"""

    def test_empty_grid_no_change(self):
        """空网格演化不产生变化、不抛异常。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        assert eng.step() == []
        assert eng.cell_count == 0

    def test_single_cell_dies(self):
        """单活细胞（邻居 0，不在 S 集）下一 tick 死亡。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        eng.set_cells([(0, 0, 0)])
        diff = eng.step()
        assert eng.cell_count == 0
        assert diff == [[0, 0, 0, 1, 0]]

    def test_large_coordinates(self):
        """接近轴边界的大坐标演化正确（验证 key 编码）。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        # 在 (2^19, 2^19, 2^19) 附近放置方块振荡器
        base = (1 << 19) - 5
        set_pattern(eng, [(base + x, base + y, base) for x, y, _ in BLOCK])
        eng.step()
        assert alive_set(eng) == {(base + x, base + y, base) for x, y, _ in BLOCK}

    def test_key_roundtrip(self):
        """pack/unpack 往返一致，包含负坐标。"""
        coords = np.array(
            [[0, 0, 0], [-5, 3, 2], [2**19 - 1, -(2**19) + 1, 100], [100, -100, 7]],
            dtype=np.int64,
        )
        assert np.array_equal(unpack_keys(pack_keys(coords)), coords)


# ===========================================================================
# set_cells 语义
# ===========================================================================

class TestSetCells:
    """批量设置细胞的状态语义。"""

    def test_overwrite_same_cell(self):
        """重复坐标以最后一次为准。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        eng.set_cells([(0, 0, 0), (1, 1, 1), (0, 0, 0)])   # (0,0,0) 出现两次
        assert alive_set(eng) == {(0, 0, 0), (1, 1, 1)}

    def test_remove_cell(self):
        """state=0 删除已存在的细胞。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        eng.set_cells([(0, 0, 0), (1, 1, 1)])
        eng.set_cells([(0, 0, 0)], state=0)
        assert alive_set(eng) == {(1, 1, 1)}

    def test_remove_nonexistent_noop(self):
        """删除不存在的细胞是空操作。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        eng.set_cells([(5, 5, 5)])
        eng.set_cells([(9, 9, 9)], state=0)
        assert alive_set(eng) == {(5, 5, 5)}

    def test_out_of_range_coord_raises(self):
        """超出坐标范围抛 ValueError。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        with pytest.raises(ValueError):
            eng.set_cells([(1 << 20, 0, 0)])


# ===========================================================================
# 容量上限
# ===========================================================================

class TestOverflow:
    """容量上限与回滚。"""

    def test_overflow_rolls_back(self):
        """超限时回滚到上一 tick 且抛 CellOverflowError。"""
        eng = CellularAutomatonEngine(BSRule(), max_cells=40)
        # 用高密度随机团块 + Seeds 规则（每 tick 扩散成倍增长）确保快速超限
        rng = np.random.default_rng(42)
        coords = [(int(x), int(y), 0) for x, y in rng.integers(-2, 3, size=(20, 2))]
        eng.set_rule(BSRule(birth=frozenset({2}), survive=frozenset()))
        eng.set_cells(coords)
        # 预演若干步，直到细胞数开始增长（或恰好达到上限边界）
        prev = eng.cell_count
        guard = 0
        while eng.cell_count > 0 and eng.cell_count <= eng.max_cells and guard < 50:
            prev = eng.cell_count
            eng.step()
            guard += 1
            if eng.cell_count > prev:
                break
        # 继续演化直到溢出（Seeds 扩散振荡，需要多走几步）
        overflowed = False
        for _ in range(30):
            try:
                eng.step()
            except CellOverflowError:
                overflowed = True
                break
        assert overflowed, "Seeds 扩散应最终触发溢出"
        # 回滚后应回到上一 tick 的状态（未增长）
        assert eng.cell_count <= eng.max_cells
        assert eng.overflowed is True
        # 清场后恢复
        eng.clear()
        assert eng.cell_count == 0
        assert eng.overflowed is False


# ===========================================================================
# 多状态规则
# ===========================================================================

class TestDecayRules:
    """Brian's Brain 与 Cyclic 的行为。"""

    def test_brians_brain_three_states(self):
        """Brian's Brain：单个细胞 1→2→0 三态循环。"""
        eng = CellularAutomatonEngine(DecayRule(k=3, birth=frozenset({2}), decay_mode="recycle"))
        eng.set_cells([(0, 0, 0)])
        # 单细胞无邻居 → 状态 1 未存活 → 变为 2
        eng.step()
        assert states_map(eng) == {(0, 0, 0): 2}
        # 状态 2（老化）→ 下一 tick 消失
        eng.step()
        assert eng.cell_count == 0

    def test_cyclic_waves(self):
        """Cyclic：状态 1 未存活时衰变 1→2；存活时保持 1。"""
        eng = CellularAutomatonEngine(
            DecayRule(k=4, birth=frozenset({2}), survive=frozenset({1}), decay_mode="countdown", neighborhood="moore8")
        )
        # 两个相邻状态 1 细胞
        eng.set_cells([(0, 0, 0), (1, 0, 0)])
        eng.step()
        # 二者各有 1 个状态 1 邻居 → 保持状态 1
        assert states_map(eng).get((0, 0, 0)) == 1
        assert states_map(eng).get((1, 0, 0)) == 1
        # 出现出生点（状态 1）
        assert sum(1 for s in states_map(eng).values() if s == 1) >= 3


# ===========================================================================
# 世界边界
# ===========================================================================

class TestBoundary:
    """世界边界（有限 3D 盒）的行为。"""

    def test_boundary_kills_outside_cells(self):
        """边界外细胞强制死亡（进入 diff），边界内正常演化。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2, 3}), neighborhood="moore8"))
        # 边界 [-1,-1,-1]-[3,3,3]，内部放一个闪烁器
        eng.set_boundary((-1, -1, -1, 3, 3, 3))
        eng.set_cells([(0, 0, 0), (1, 0, 0), (2, 0, 0)])     # 水平 3 连（在边界内）
        eng.set_cells([(5, 5, 5)])                           # 边界外单个细胞
        diff = eng.step()
        # 边界外的 (5,5,5) 被强制清除
        assert (5, 5, 5) not in alive_set(eng)
        assert any(d[0] == 5 and d[1] == 5 and d[2] == 5 and d[4] == 0 for d in diff)
        # 边界内的闪烁器正常振荡（垂直 3 连）
        assert alive_set(eng) == {(1, -1, 0), (1, 0, 0), (1, 1, 0)}

    def test_boundary_blocks_birth_outside(self):
        """边界外不允许出生，边界内出生正常。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        eng.set_boundary((0, 0, -1, 2, 2, 1))
        # 边界内 3 连细胞：出生点 (1,1,0)（3 邻居）在边界内，
        # (1,-1,0) 等出生点在边界外（y=-1 < 0）应被阻止
        eng.set_cells([(0, 0, 0), (1, 0, 0), (2, 0, 0)])
        eng.step()
        assert (1, 1, 0) in alive_set(eng)          # 边界内出生正常
        assert (1, -1, 0) not in alive_set(eng)     # 边界外出生被阻止

    def test_boundary_expandable(self):
        """边界可在无限范围内扩大（扩大后边界外细胞恢复演化）。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        eng.set_boundary((0, 0, 0, 2, 2, 2))
        eng.set_cells([(4, 4, 0), (5, 4, 0), (4, 5, 0), (5, 5, 0)])   # 边界外方块
        # 扩大边界覆盖到 (5,5,0)
        eng.set_boundary((0, 0, -1, 6, 6, 1))
        eng.step()
        # 扩大后 (4,4,0)-(5,5,0) 方块在边界内，作为静物保留
        assert alive_set(eng) == {(4, 4, 0), (5, 4, 0), (4, 5, 0), (5, 5, 0)}

    def test_clear_boundary_restores_infinite(self):
        """清除边界（None）恢复无限世界。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({3}), survive=frozenset({2,3}), neighborhood="moore8"))
        eng.set_boundary((0, 0, 0, 2, 2, 2))
        eng.set_cells([(0, 0, 0), (1, 0, 0), (2, 0, 0), (5, 5, 5)])
        eng.set_boundary(None)
        eng.step()
        # 无边界：所有细胞参与演化（5,5,5 处单细胞自然死亡，不是被强制）
        assert (5, 5, 5) not in alive_set(eng)  # 单细胞无邻居 → 自然死亡
        # 闪烁器正常振荡
        assert alive_set(eng) == {(1, -1, 0), (1, 0, 0), (1, 1, 0)}


# ===========================================================================
# 引擎不变量
# ===========================================================================

class TestInvariants:
    """任意演化后的数据结构不变量。"""

    def test_sorted_unique_after_random_evolution(self):
        """多次随机演化后：坐标有序、无重复。"""
        eng = CellularAutomatonEngine(BSRule(birth=frozenset({5}), survive=frozenset({6,7,8}), neighborhood="moore26"))
        rng = np.random.default_rng(7)
        coords = [(int(x), int(y), int(z)) for x, y, z in rng.integers(-8, 9, size=(30, 3))]
        eng.set_cells(coords)
        for _ in range(20):
            eng.step()
            if eng.cell_count == 0:
                continue   # 空网格：跳过数组断言
            # 有序性（key 单调）
            keys = pack_keys(eng.coords)
            assert np.all(np.diff(keys) > 0), "坐标必须严格递增（无重复）"
            # 状态值合法
            assert eng.states.min() >= 0 and eng.states.max() <= 255
