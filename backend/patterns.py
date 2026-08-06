# -*- coding: utf-8 -*-
"""
patterns.py —— 图案预置库

提供经典元胞自动机图案（2D 平面 z=0 与 3D 立体），供前端"图案库"
面板一键放置。每个图案是相对坐标列表（放置时由前端平移到光标位置）。

图案分类：
  - 2D 经典（z=0 平面，配合 moore8 规则使用）：
      滑翔机、Gosper 枪、方块、闪烁器、脉冲星、滑翔机枪
  - 3D 立体（配合 moore26/moore6 规则使用）：
      3D 立方体、3D 十字、3D 球体、3D 螺旋
"""

from __future__ import annotations


# ===========================================================================
# 2D 经典图案（z=0 平面）
# ===========================================================================

#: 滑翔机（向右下移动，周期 4）
GLIDER = [(1, 0, 0), (2, 1, 0), (0, 2, 0), (1, 2, 0), (2, 2, 0)]

#: Gosper 滑翔机枪（持续产生滑翔机）
GOSPER_GUN = [
    (24, 0, 0), (22, 1, 0), (24, 1, 0), (12, 2, 0), (13, 2, 0), (20, 2, 0), (21, 2, 0),
    (34, 2, 0), (35, 2, 0), (11, 3, 0), (15, 3, 0), (20, 3, 0), (21, 3, 0), (34, 3, 0),
    (35, 3, 0), (0, 4, 0), (1, 4, 0), (10, 4, 0), (16, 4, 0), (20, 4, 0), (21, 4, 0),
    (0, 5, 0), (1, 5, 0), (10, 5, 0), (14, 5, 0), (16, 5, 0), (17, 5, 0), (22, 5, 0),
    (24, 5, 0), (10, 6, 0), (16, 6, 0), (24, 6, 0), (11, 7, 0), (15, 7, 0), (12, 8, 0),
    (13, 8, 0),
]

#: 2x2 方块（静物）
BLOCK = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0)]

#: 闪烁器（水平 3 连，周期 2）
BLINKER = [(-1, 0, 0), (0, 0, 0), (1, 0, 0)]

#: 脉冲星（周期 3 的振荡器）
PULSAR = [
    (2, 0, 0), (3, 0, 0), (4, 0, 0), (8, 0, 0), (9, 0, 0), (10, 0, 0),
    (0, 2, 0), (5, 2, 0), (7, 2, 0), (12, 2, 0),
    (0, 3, 0), (5, 3, 0), (7, 3, 0), (12, 3, 0),
    (0, 4, 0), (5, 4, 0), (7, 4, 0), (12, 4, 0),
    (2, 5, 0), (3, 5, 0), (4, 5, 0), (8, 5, 0), (9, 5, 0), (10, 5, 0),
    (2, 7, 0), (3, 7, 0), (4, 7, 0), (8, 7, 0), (9, 7, 0), (10, 7, 0),
    (0, 8, 0), (5, 8, 0), (7, 8, 0), (12, 8, 0),
    (0, 9, 0), (5, 9, 0), (7, 9, 0), (12, 9, 0),
    (0, 10, 0), (5, 10, 0), (7, 10, 0), (12, 10, 0),
    (2, 12, 0), (3, 12, 0), (4, 12, 0), (8, 12, 0), (9, 12, 0), (10, 12, 0),
]

#: 轻型飞船（水平移动）
LWSS = [
    (1, 0, 0), (4, 0, 0),
    (0, 1, 0), (0, 2, 0), (0, 3, 0),
    (1, 3, 0), (2, 3, 0), (3, 3, 0),
]


# ===========================================================================
# 3D 立体图案
# ===========================================================================

def make_cube(size: int = 2) -> list[tuple[int, int, int]]:
    """生成 size×size×size 实心立方体（以原点为中心）。

    参数：
        size: 边长（>=1）

    返回：
        立方体全部格点坐标列表
    """
    half = size // 2
    return [
        (x, y, z)
        for x in range(-half, -half + size)
        for y in range(-half, -half + size)
        for z in range(-half, -half + size)
    ]


def make_cross(radius: int = 3) -> list[tuple[int, int, int]]:
    """生成 3D 十字（三个轴向的臂）。

    参数：
        radius: 臂长（从中心到臂端的距离）

    返回：
        十字坐标列表（中心 + 六个方向的臂）
    """
    cells = [(0, 0, 0)]
    for r in range(1, radius + 1):
        cells.extend([
            (r, 0, 0), (-r, 0, 0),
            (0, r, 0), (0, -r, 0),
            (0, 0, r), (0, 0, -r),
        ])
    return cells


def make_sphere(radius: int = 3) -> list[tuple[int, int, int]]:
    """生成实心球体（以原点为中心，半径 radius）。

    参数：
        radius: 球半径（格）

    返回：
        球内全部格点坐标列表
    """
    return [
        (x, y, z)
        for x in range(-radius, radius + 1)
        for y in range(-radius, radius + 1)
        for z in range(-radius, radius + 1)
        if x * x + y * y + z * z <= radius * radius
    ]


def make_helix(turns: int = 2, radius: int = 4, pitch: int = 2) -> list[tuple[int, int, int]]:
    """生成 3D 螺旋（绕 z 轴旋转上升）。

    参数：
        turns: 旋转圈数
        radius: 螺旋半径（格）
        pitch: 每圈上升的 z 高度（格）

    返回：
        螺旋线坐标列表
    """
    import math
    cells = []
    steps = turns * 16   # 每圈 16 个采样点
    for i in range(steps):
        angle = (2 * math.pi * i) / 16
        x = round(radius * math.cos(angle))
        y = round(radius * math.sin(angle))
        z = round(pitch * i / 16)
        cells.append((x, y, z))
    return cells


# ===========================================================================
# 图案注册表
# ===========================================================================

#: 图案表：id -> (坐标列表, 展示名, 描述, 适用规则类型)
PATTERNS: dict[str, tuple[list, str, str, str]] = {
    "glider": (
        GLIDER, "Glider", "Classic 2D glider: moves diagonally, period 4 (for 2D rules)", "2d",
    ),
    "gosper": (
        GOSPER_GUN, "Gosper Gun", "Classic oscillator that continuously emits gliders (for 2D rules)", "2d",
    ),
    "block": (
        BLOCK, "Block", "2x2 still life: never changes (2D rules)", "2d",
    ),
    "blinker": (
        BLINKER, "Blinker", "Horizontal line of 3: period-2 oscillator (2D rules)", "2d",
    ),
    "pulsar": (
        PULSAR, "Pulsar", "Large period-3 oscillator (2D rules)", "2d",
    ),
    "lwss": (
        LWSS, "LWSS", "Lightweight spaceship flying horizontally (2D rules)", "2d",
    ),
    "cube3d": (
        make_cube(3), "3D Cube", "3x3x3 solid cube (for 3D rules, stable under B5/S678)", "3d",
    ),
    "cross3d": (
        make_cross(3), "3D Cross", "Cross arms along three axes (for 3D rules)", "3d",
    ),
    "sphere3d": (
        make_sphere(3), "3D Sphere", "Solid sphere of radius 3 (for 3D rules)", "3d",
    ),
    "helix3d": (
        make_helix(2, 4, 2), "3D Helix", "Spiral rising around the z-axis (for 3D rules)", "3d",
    ),
}


def get_pattern(pattern_id: str) -> list[tuple[int, int, int]] | None:
    """按 id 获取图案坐标列表（不存在时返回 None）。"""
    entry = PATTERNS.get(pattern_id)
    return entry[0] if entry else None
