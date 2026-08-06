# =============================================================================
# setup_env.py —— 自动创建/更新 conda 环境 ca-web
#
# 背景：用户的 miniconda3 可能未加入系统 PATH，因此本脚本：
#   1. 尝试在 PATH 中寻找 conda；
#   2. 若找不到，则在常见安装路径中探测（用户主目录下的 miniconda3 /
#      anaconda3、ProgramData 等）；
#   3. 用探测到的 conda 可执行文件创建环境（若不存在）或更新依赖（若存在）。
#
# 用法：python scripts/setup_env.py
# =============================================================================

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

#: 项目根目录（本脚本位于 <root>/scripts/ 下）
ROOT = Path(__file__).resolve().parent.parent

#: conda 环境名称（必须与 environment.yml 顶部的 name 一致）
ENV_NAME = "ca-web"

#: conda 可执行文件的常见安装位置（Windows 优先，兼顾 Unix 风格路径）
CANDIDATE_CONDA_PATHS = [
    # Windows：用户级安装
    Path(os.environ.get("USERPROFILE", "")) / "miniconda3",
    Path(os.environ.get("USERPROFILE", "")) / "anaconda3",
    Path(os.environ.get("USERPROFILE", "")) / "miniforge3",
    # Windows：系统级安装
    Path("C:/ProgramData/miniconda3"),
    Path("C:/ProgramData/anaconda3"),
    Path("C:/ProgramData/miniforge3"),
    # Unix：用户级安装
    Path.home() / "miniconda3",
    Path.home() / "anaconda3",
    Path.home() / "miniforge3",
    Path.home() / ".local" / "share" / "micromamba",
]


def find_conda() -> str | None:
    """在 PATH 与常见安装位置中查找 conda 可执行文件。

    返回可执行文件路径字符串；找不到时返回 ``None``。
    """
    # 1) 先在 PATH 中查找（Windows 下 conda 的 shim 是 conda.bat / conda.exe）
    which = shutil.which("conda")
    if which:
        return which
    # 2) 在常见安装目录中探测 <根>/Scripts/conda.exe 与 <根>/condabin/conda.bat
    for base in CANDIDATE_CONDA_PATHS:
        for candidate in (
            base / "Scripts" / "conda.exe",
            base / "condabin" / "conda.bat",
            base / "Scripts" / "conda",
            base / "bin" / "conda",
        ):
            if candidate.exists():
                return str(candidate)
    return None


def conda_env_exists(conda: str) -> bool:
    """判断名为 ENV_NAME 的 conda 环境是否已存在。"""
    result = subprocess.run(
        [conda, "env", "list", "--json"],
        capture_output=True, text=True,
    )
    if result.returncode != 0:
        return False
    # 解析 JSON 输出中的环境路径列表，按文件名（如 ca-web）匹配
    try:
        import json
        envs = json.loads(result.stdout).get("envs", [])
    except Exception:
        envs = []
    return any(Path(e).name == ENV_NAME for e in envs)


def main() -> int:
    """脚本入口：创建（或更新）conda 环境。"""
    print(f"[setup] 项目根目录: {ROOT}")
    conda = find_conda()
    if conda is None:
        print(
            "[setup] 错误：未找到 conda。\n"
            "        请先安装 Miniconda（https://docs.conda.io/en/latest/miniconda.html），"
            "或在系统 PATH 中加入 conda。",
            file=sys.stderr,
        )
        return 1
    print(f"[setup] 使用 conda: {conda}")

    env_file = ROOT / "environment.yml"
    if conda_env_exists(conda):
        print(f"[setup] 环境 {ENV_NAME} 已存在，执行更新（install）以同步依赖变更…")
        # 用 install 而非 update：install 只新增缺失依赖，不升级已有包，更安全
        subprocess.run([conda, "env", "update", "-n", ENV_NAME, "-f", str(env_file)], check=True)
    else:
        print(f"[setup] 创建环境 {ENV_NAME}（首次运行，需要几分钟）…")
        subprocess.run([conda, "env", "create", "-f", str(env_file)], check=True)

    print(f"[setup] 完成。请运行 run.bat 启动演示，或手动执行：")
    print(f"        conda activate {ENV_NAME}")
    print(f"        python backend/server.py")
    return 0


if __name__ == "__main__":
    sys.exit(main())
