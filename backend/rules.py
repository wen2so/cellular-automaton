# -*- coding: utf-8 -*-
"""
rules.py —— 元胞自动机的参数化统一规则模型

本模块定义了两类规则：
  1. ``BSRule``   —— 生死计数规则（经典生命游戏及其变体）。
                     每个细胞只有两种状态（0=死, 1=活），下一状态由
                     邻居中活细胞的数量决定：
                       - 活细胞若其活邻居数 ∈ ``birth``（出生集）则继续存活；
                       - 死细胞若其活邻居数 ∈ ``survive``（存活集）则变为活；
                     （注：习惯命名中 birth 指"死→活"，survive 指"活→活"；
                        B3/S23 即 birth={3}, survive={2,3}）
  2. ``DecayRule`` —— 带衰变的多状态规则（Brian's Brain、Cyclic CA 等）。
                     每个细胞有 ``k`` 个状态（0=死, 1..k-1 为不同活性等级）。
                     状态 1 的"新鲜活细胞"按生死计数规则演化
                     （出生集/存活集语义同上），而状态 >= 2 的细胞
                     每 tick 自动向下衰变（状态 x -> x-1），直至回到 0。

所有规则都提供：
  - ``apply_bs`` / ``apply_decay``：由引擎调用的演化内核（numpy 实现见 engine.py）
  - ``as_dict`` / ``from_dict``：与 JSON 协议的序列化互转
  - ``to_brief``：规则的人类可读简述（用于 UI 展示）

规则对象不可变：任何参数修改都通过 ``with_params()`` 返回新实例，
避免演化中途规则被并发修改导致的不一致。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


# ===========================================================================
# 规则基类
# ===========================================================================

class Rule:
    """所有规则类型的公共基类（主要用于类型标注与 isinstance 判断）。"""

    #: 规则类型名（JSON 协议中的 ``rule_type`` 字段取值）
    type_name: str = ""

    def as_dict(self) -> dict[str, Any]:
        """返回可 JSON 序列化的规则描述字典。"""
        raise NotImplementedError

    def to_brief(self) -> str:
        """返回人类可读的规则简述（如 ``B3/S23``）。"""
        raise NotImplementedError


# ===========================================================================
# 生死计数规则（经典生命游戏家族）
# ===========================================================================

@dataclass(frozen=True)
class BSRule(Rule):
    """生死计数规则。

    参数：
        birth (frozenset[int]): 死细胞变为活的邻居活细胞数集合
        survive (frozenset[int]): 活细胞继续存活的邻居活细胞数集合
        neighborhood (str): 邻居结构
            - "moore26" : 3D 26 邻居（面+边+体对角，邻居数 0-26）
            - "moore18" : 3D 18 邻居（面+边，不含体对角，邻居数 0-18）
            - "moore6"  : 3D 6 邻居（仅轴向，邻居数 0-6）
            - "moore8"  : 2D 平面 8 邻居（z=0，经典生命游戏，邻居数 0-8）

    经典预设（全部 3D）：
        - life3d   : B5/S678（moore26）：3D 生命游戏，稳定块结构
        - life3d2  : B45/S5678（moore26）：更活跃的 3D 生命
        - highlife3d: B4/S34（moore18）：3D HighLife 变体
        - seeds3d  : B2/S（moore26）：3D 种子（仅出生，雪花蔓延）
        - maze3d   : B3/S123（moore26）：3D 迷宫
        - daynight3d: B35678/S34678（moore6）：3D 日夜
        - briansbrain3d: Decay k=3（moore6）：3D 脉冲
        - cyclic3d : Decay k=6（moore6）：3D 螺旋
    """

    birth: frozenset[int] = field(default_factory=lambda: frozenset({5}))
    survive: frozenset[int] = field(default_factory=lambda: frozenset({6, 7, 8}))
    neighborhood: str = "moore26"
    type_name: str = "bs"

    def __post_init__(self):
        """校验邻居类型与邻居数范围（构造时自动执行）。"""
        if self.neighborhood not in ("moore8", "moore26", "moore6", "moore18"):
            raise ValueError(f"不支持的邻居类型: {self.neighborhood!r}")
        max_n = {
            "moore8": 8, "moore26": 26, "moore6": 6, "moore18": 18,
        }[self.neighborhood]
        if any(v < 0 or v > max_n for v in self.birth):
            raise ValueError(f"出生邻居数超出 {max_n} 范围: {self.birth}")
        if any(v < 0 or v > max_n for v in self.survive):
            raise ValueError(f"存活邻居数超出 {max_n} 范围: {self.survive}")

    # -- 序列化 ------------------------------------------------------------
    def as_dict(self) -> dict[str, Any]:
        """返回 JSON 描述：{rule_type, birth, survive, neighborhood}。"""
        return {
            "rule_type": self.type_name,
            "birth": sorted(self.birth),
            "survive": sorted(self.survive),
            "neighborhood": self.neighborhood,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "BSRule":
        """从 JSON 字典构造规则（键缺失时回退到默认值）。"""
        return cls(
            birth=frozenset(d.get("birth", [5])),
            survive=frozenset(d.get("survive", [6, 7, 8])),
            neighborhood=str(d.get("neighborhood", "moore26")),
        )

    def with_params(self, birth=None, survive=None, neighborhood=None) -> "BSRule":
        """返回参数修改后的新规则实例（原规则不变）。"""
        return BSRule(
            birth=self.birth if birth is None else frozenset(birth),
            survive=self.survive if survive is None else frozenset(survive),
            neighborhood=self.neighborhood if neighborhood is None else str(neighborhood),
        )

    def to_brief(self) -> str:
        """返回 B/S 记法简述，如 ``B5/S678 3D``。"""
        b = "".join(map(str, sorted(self.birth))) or "none"
        s = "".join(map(str, sorted(self.survive))) or "none"
        tag = {"moore26": "3D26", "moore18": "3D18", "moore6": "3D6", "moore8": "2D8"}[self.neighborhood]
        return f"B{b}/S{s} {tag}"

    def neighborhood_offsets(self):
        """返回邻居偏移表（3D 坐标，含中心自身）。"""
        from .engine import NEIGHBOR_OFFSETS
        return NEIGHBOR_OFFSETS[self.neighborhood]


# ===========================================================================
# 带衰变的多状态规则（Brian's Brain / Cyclic CA）
# ===========================================================================

@dataclass(frozen=True)
class DecayRule(Rule):
    """带衰变的多状态规则。

    参数：
        k (int): 状态总数（>=2）。状态 0 为死亡，1..k-1 为活性等级。
        birth (frozenset[int]): 死细胞→状态1 所需的邻居状态1细胞数集合
        survive (frozenset[int]): 状态1 细胞保持状态1的邻居状态1细胞数集合
        decay_mode (str): 衰变方式
            - "countdown" : 状态 x -> x-1，走完整个状态序列（Cyclic CA 风格）
            - "recycle"   : 状态 1 -> 2（必须走衰变），状态 x -> x-1；
                            x>=2 的细胞不再参与出生判定（Brian's Brain 风格）

    经典预设：
        - Brian's Brain : k=3, birth={2}, survive={}, decay_mode="recycle"
        - Cyclic        : k=6, birth={2}, survive={}, decay_mode="countdown"
    """

    k: int = 3
    birth: frozenset[int] = field(default_factory=lambda: frozenset({2}))
    survive: frozenset[int] = field(default_factory=lambda: frozenset())
    decay_mode: str = "recycle"
    neighborhood: str = "moore6"
    type_name: str = "decay"

    def __post_init__(self):
        """校验邻居类型（构造时自动执行）。"""
        if self.neighborhood not in ("moore8", "moore26", "moore6", "moore18"):
            raise ValueError(f"不支持的邻居类型: {self.neighborhood!r}")

    # -- 序列化 ------------------------------------------------------------
    def as_dict(self) -> dict[str, Any]:
        """返回 JSON 描述：{rule_type, k, birth, survive, decay_mode, neighborhood}。"""
        return {
            "rule_type": self.type_name,
            "k": self.k,
            "birth": sorted(self.birth),
            "survive": sorted(self.survive),
            "decay_mode": self.decay_mode,
            "neighborhood": self.neighborhood,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "DecayRule":
        """从 JSON 字典构造规则（键缺失时回退到默认值）。"""
        return cls(
            k=int(d.get("k", 3)),
            birth=frozenset(d.get("birth", [2])),
            survive=frozenset(d.get("survive", [])),
            decay_mode=str(d.get("decay_mode", "recycle")),
            neighborhood=str(d.get("neighborhood", "moore6")),
        )

    def with_params(self, k=None, birth=None, survive=None, decay_mode=None, neighborhood=None) -> "DecayRule":
        """返回参数修改后的新规则实例（原规则不变）。"""
        return DecayRule(
            k=self.k if k is None else int(k),
            birth=self.birth if birth is None else frozenset(birth),
            survive=self.survive if survive is None else frozenset(survive),
            decay_mode=self.decay_mode if decay_mode is None else str(decay_mode),
            neighborhood=self.neighborhood if neighborhood is None else str(neighborhood),
        )

    def to_brief(self) -> str:
        """返回简述，如 ``Decay k=3 ... 3D6``。"""
        tag = {"moore26": "3D26", "moore18": "3D18", "moore6": "3D6", "moore8": "2D8"}[self.neighborhood]
        return f"Decay k={self.k} B{''.join(map(str, sorted(self.birth)))}/S{''.join(map(str, sorted(self.survive)))}({self.decay_mode}) {tag}"

    def neighborhood_offsets(self):
        """返回邻居偏移表（3D 坐标，含中心自身）。"""
        from .engine import NEIGHBOR_OFFSETS
        return NEIGHBOR_OFFSETS[self.neighborhood]


# ===========================================================================
# 预设规则注册表
# ===========================================================================

#: 预设规则表：id -> (规则实例, 展示名, 详细描述)
PRESETS: dict[str, tuple[Rule, str, str]] = {
    "life3d": (
        BSRule(birth=frozenset({5}), survive=frozenset({6, 7, 8}), neighborhood="moore26"),
        "Stable Aggregate",
        "B5/S678 · 26 邻居（面+边+体对角）\n"
        "经典三维演化法则：空位周围恰好 5 个活跃粒子时产生新粒子，\n"
        "活跃粒子在 6-8 个活跃邻居时维持。支持稳定的立体块结构，\n"
        "适合观察三维结构的演化与稳定。",
    ),
    "life3d2": (
        BSRule(birth=frozenset({4, 5}), survive=frozenset({5, 6, 7, 8}), neighborhood="moore26"),
        "Active Aggregate",
        "B45/S5678 · 26 邻居（面+边+体对角）\n"
        "更活跃的演化变体：产生条件放宽到 4-5 个活跃邻居，\n"
        "产生更丰富多样的立体结构，适合观赏。",
    ),
    "highlife3d": (
        BSRule(birth=frozenset({4}), survive=frozenset({3, 4, 5}), neighborhood="moore18"),
        "Adjacent Aggregate",
        "B4/S345 · 18 邻居（面+边，不含体对角）\n"
        "邻居只计算面相邻和边相邻的演化法则，\n"
        "支持特殊的复制结构行为。",
    ),
    "seeds3d": (
        BSRule(birth=frozenset({2}), survive=frozenset(), neighborhood="moore26"),
        "Spreading Particles",
        "B2/S · 26 邻居（面+边+体对角）\n"
        "仅产生法则：任何恰好 2 个活跃邻居的空位都会产生新粒子，\n"
        "产生雪花般的蔓延图案，没有稳定结构。",
    ),
    "maze3d": (
        BSRule(birth=frozenset({3}), survive=frozenset({1, 2, 3}), neighborhood="moore26"),
        "Maze Texture",
        "B3/S123 · 26 邻居（面+边+体对角）\n"
        "在 3D 空间中生成迷宫般的纹理结构，\n"
        "初始随机种子会长成复杂的通道网络。",
    ),
    "daynight3d": (
        BSRule(birth=frozenset({3, 4, 5, 6}), survive=frozenset({3, 4, 5, 6}), neighborhood="moore6"),
        "Mirror Symmetry",
        "B3456/S3456 · 6 邻居（仅轴向）\n"
        "自互补法则：只使用轴向 6 邻居，\n"
        "图案镜像对称，适合慢速演化观察。",
    ),
    "briansbrain3d": (
        DecayRule(k=3, birth=frozenset({2}), survive=frozenset(), decay_mode="recycle"),
        "Pulse Waves",
        "三态衰变 · 6 邻居（仅轴向）\n"
        "脉冲信号沿三维网格传播，\n"
        "形成闪烁的波浪结构。适合观察三维传播。",
    ),
    "cyclic3d": (
        DecayRule(k=6, birth=frozenset({2}), survive=frozenset(), decay_mode="countdown"),
        "Cyclic Spiral",
        "六态循环 · 6 邻居（仅轴向）\n"
        "状态逐级循环的演化法则，\n"
        "自组织形成旋转的三维螺旋波。",
    ),
}

#: Default starting rule (Stable Aggregate)
DEFAULT_RULE = BSRule()


def parse_bs_notation(text: str) -> BSRule:
    """解析 ``B3/S23`` 形式的字符串为 ``BSRule``。

    参数：
        text: 形如 ``B3/S23`` 的规则字符串（B 与 S 部分均可为 ``none`` 或空）

    返回：
        解析出的 ``BSRule`` 实例

    异常：
        ValueError: 字符串格式不合法（缺少 B/S 段、含非数字字符、数字超出 0-8）
    """
    # 分割 B 段与 S 段；B 段在前（兼容省略 S 段的写法）
    text = text.strip().upper().replace(" ", "")
    if "/" in text:
        b_part, s_part = text.split("/", 1)
    else:
        b_part, s_part = text, ""
    # 去掉段前缀字母，逐字符解析为整数集合
    def parse_digits(part: str) -> frozenset[int]:
        # 段格式：可选前缀字母(B/S) + 若干数字；先去掉前缀再严格校验
        stripped = part[1:] if part.startswith(("B", "S")) else part
        if stripped not in ("", "NONE") and any(ch not in "0123456789" for ch in stripped):
            raise ValueError(f"规则字符串含非法字符: {text!r}")
        vals = {int(ch) for ch in stripped if ch.isdigit()}
        if any(v > 8 for v in vals):
            raise ValueError(f"邻居数不能超过 8: {text!r}")
        return frozenset(vals)

    return BSRule(birth=parse_digits(b_part), survive=parse_digits(s_part))
