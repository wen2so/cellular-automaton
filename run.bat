@echo off
rem =============================================================================
rem run.bat —— 一键启动元胞自动机演示
rem
rem 流程：
rem   1. 用项目自带的 conda 探测脚本创建/更新环境 ca-web（首次运行较慢）
rem   2. 用该环境中的 python 启动 backend/server.py（默认 127.0.0.1:8000）
rem
rem 说明：自动探测 conda 位置（含未加入 PATH 的 miniconda3），
rem       通过 pythonw 隐藏控制台窗口（可用 conda run 执行）。
rem =============================================================================
setlocal
cd /d "%~dp0"

rem --- 如果当前 python 已在 ca-web 环境中，则直接启动（避免重复创建检查）---
where python >nul 2>nul && python -c "import sys; sys.exit(0 if sys.prefix.endswith('ca-web') else 1)" >nul 2>nul
if %errorlevel%==0 (
    echo [run] 已在 ca-web 环境中，直接启动服务器...
    goto :start_server
)

rem --- 运行环境探测/创建脚本（找不到 conda 时会给出中文提示）---
echo [run] 首次运行将自动创建 conda 环境 ca-web，可能需要几分钟...
python scripts\setup_env.py
if errorlevel 1 (
    echo [run] 环境准备失败，请检查上方错误信息。
    pause
    exit /b 1
)

rem --- 用 ca-web 环境中的 python 启动服务器 ---
:start_server
where conda >nul 2>nul
if %errorlevel%==0 (
    call conda activate ca-web
    python backend\server.py
) else (
    rem conda 不在 PATH 时：直接调用环境内的 python.exe（自动探测常见路径）
    for %%P in ("%USERPROFILE%\miniconda3" "%USERPROFILE%\anaconda3" "C:\ProgramData\miniconda3" "C:\ProgramData\anaconda3") do (
        if exist "%%~P\envs\ca-web\python.exe" (
            "%%~P\envs\ca-web\python.exe" backend\server.py
            goto :eof
        )
    )
    echo [run] 未能定位 ca-web 环境的 python，请手动执行：
    echo       conda activate ca-web ^&^& python backend\server.py
    pause
)
