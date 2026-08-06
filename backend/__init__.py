# -*- coding: utf-8 -*-
"""
backend 包 —— 元胞自动机演示的后端实现。

包含：
    - rules.py  : 参数化统一规则模型（BSRule / DecayRule）与预设规则
    - engine.py : numpy 向量化稀疏引擎（无限网格）
    - server.py : FastAPI 服务器（静态文件 + WebSocket）
"""
