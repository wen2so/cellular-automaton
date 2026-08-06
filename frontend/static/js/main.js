// =============================================================================
// main.js —— 应用入口（3D 版）
//
// 组装流程：
//   1. 创建 3D 轨道相机（OrbitCamera）
//   2. 异步初始化 WebGPU（navigator.gpu.requestDevice）
//   3. 创建 3D 渲染器（CellRenderer）
//   4. 创建前端细胞存储（CellStore）与 WebSocket 客户端（WSClient）
//   5. 创建 UI 控制器
//   6. 绑定画布交互（导航 / 绘制双模式）
//   7. 统一渲染循环：每帧重建数据 → 上传 → 绘制（与交互无关，
//      保证拖动时与静止时刷新一致）
//
// 交互设计（3D）：
//   - 左键拖动：旋转视角（导航模式）/ 绘制细胞（绘制模式，空格切换）
//   - 中键/右键拖动：平移视口
//   - 滚轮：缩放（锚点为光标）；双击：放大
//   - 空格：导航/绘制模式切换；P：播放/暂停；S：单步
//
// 出生动画：WSClient 的 diff 回调记录"出生细胞"（new>0 && old==0），
//   渲染循环按帧计数递减年龄，出生后约 10 帧白热放大。
// =============================================================================

import { OrbitCamera } from "./camera.js";
import { CellRenderer } from "./renderer.js";
import { CellStore, WSClient, MAX_RENDER } from "./wsClient.js";
import { UI } from "./ui.js";

/** 画布元素 */
const canvas = document.getElementById("canvas");
/** 状态栏元素 */
const statusEl = document.getElementById("status-line");

// ---------------------------------------------------------------------------
// 1. 相机
// ---------------------------------------------------------------------------
const camera = new OrbitCamera(canvas);

// ---------------------------------------------------------------------------
// 2. WebGPU 初始化
// ---------------------------------------------------------------------------

/**
 * 异步初始化 WebGPU 设备。
 *
 * @returns {Promise<GPUDevice>}
 */
async function initWebGPU() {
  if (!navigator.gpu) {
    throw new Error("WebGPU is not supported in this browser. Please use Chrome 113+ / Edge 113+ / Firefox 126+ / Safari 18+.");
  }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    throw new Error("Failed to get GPU adapter (no GPU available).");
  }
  return adapter.requestDevice();
}

// ---------------------------------------------------------------------------
// 3-5. 核心对象
// ---------------------------------------------------------------------------
const store = new CellStore();

/** 渲染数据构建临时数组（避免每帧 GC 压力） */
const renderCells = new Array(MAX_RENDER);

// UI 实例（先创建以绑定事件，回调中再初始化渲染器）
const ui = new UI({ ws: null, getCamCenter: () => camera.target, statusEl });

// WSClient 回调集合
const wsClient = new WSClient(store, {
  onInit(rule, brief, stats) {
    ui.setStatus(`Connected · Rule ${brief}`, "ok");
    ui.onRuleAck(rule, brief);
    // 同步边界（快照中携带 boundary 字段时）
    if (renderer && stats && stats.boundary !== undefined) {
      renderer.setBoundary(stats.boundary);
    }
  },
  onStats(stats) {
    ui.updateStats(stats);
  },
  onPaused(reason, message) {
    ui.setStatus(message || "Paused", "error");
  },
  onError(message) {
    ui.setStatus(message, "error");
  },
  onStatusChange(connected) {
    ui.setStatus(connected ? "Connected" : "Disconnected, reconnecting…", connected ? "ok" : "error");
  },
  onRuleAck(rule, brief) {
    ui.onRuleAck(rule, brief);
  },
  // diff 回调：记录出生细胞（用于出生脉冲动画）
  onDiff() {
    collectBirths();
  },
});

// 回填 ws 依赖（UI 与 WSClient 相互引用）
ui.ws = wsClient;

// ---------------------------------------------------------------------------
// 出生动画状态
// ---------------------------------------------------------------------------

/** 出生细胞年龄表：key(打包坐标) → 出生后帧数（递减） */
const birthAges = new Map();

/**
 * 把出生细胞标记进年龄表（由 wsClient 的 diff 钩子调用）。
 *
 * @param {Array<[number, number, number, number, number]>} cells diff 项
 *        （[x, y, z, old, new]）
 */
function markBorn(cells) {
  for (const c of cells) {
    if (c[4] > 0 && c[3] === 0) {
      birthAges.set(packCoord(c[0], c[1], c[2]), BIRTH_FLASH_FRAMES);
    }
  }
}

/** 每帧对年龄表做一次衰减，清理过期项。 */
function ageBirths() {
  if (birthAges.size === 0) return;
  for (const [k, v] of birthAges) {
    if (v <= 1) birthAges.delete(k);
    else birthAges.set(k, v - 1);
  }
}

/** 3D 坐标 → 表 key（与后端 pack_keys 一致）。 */
function packCoord(x, y, z) {
  return x * 4398046511104 + y * 2097152 + z + 1048576;
}

/**
 * 细胞大小系数（0.4-1.2，星星般的大小差异）。
 *
 * 规则：
 *   - 位置哈希（每格固定随机值）→ 星星般随机大小；
 *   - 状态越高 → 越大（状态 2+ 比状态 1 大，多状态规则层次分明）。
 *
 * @param {number} x 世界坐标 x
 * @param {number} y 世界坐标 y
 * @param {number} z 世界坐标 z
 * @param {number} state 状态值
 * @returns {number} 大小系数 0.4-1.2
 */
function cellSizeFactor(x, y, z, state) {
  // 位置哈希：确定性伪随机（每格固定值，不闪烁）
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = ((h ^ (h >>> 13)) * 1274126177) | 0;
  h = (h ^ (h >>> 16)) >>> 0;
  const rand = h / 4294967296;                    // 0-1 均匀
  // 基础大小 0.4-1.1（星星般随机），状态 >1 时额外增大
  const base = 0.4 + rand * 0.7;
  const stateBoost = Math.min(state - 1, 6) * 0.05;   // 状态越高越大
  return Math.min(base + stateBoost, 1.2);
}

// 把 markBorn 挂钩到 WSClient 的 applyDiff（在 wsClient 层调用）
// —— 通过 monkeypatch：WSClient.applyDiff 原方法包装
const _origApplyDiff = WSClient.prototype.applyDiff;
WSClient.prototype.applyDiff = function (cells) {
  _origApplyDiff.call(this, cells);
  markBorn(cells);
};

// ---------------------------------------------------------------------------
// 6. 画布交互（CAD 风格：右键旋转 / 左键平移 / Ctrl+左键绘制）
// ---------------------------------------------------------------------------

/** 是否正在绘制 */
let drawing = false;
/** 上一绘制位置（世界坐标，用于连线） */
let lastDrawPos = null;
/** 右键按下时的起点（区分"右键单击绘制"与"右键拖动旋转"） */
let rightDownPos = null;

canvas.addEventListener("pointerdown", (e) => {
  // 左键：Ctrl 修饰 → 绘制；裸左键 → 平移（camera 处理）
  if (e.button === 0 && e.ctrlKey && !e.shiftKey) {
    drawing = true;
    lastDrawPos = null;
    paintAt(e.clientX, e.clientY);
  }
  // 右键：记录按下位置（单击绘制，拖动则旋转）
  if (e.button === 2) {
    rightDownPos = { x: e.clientX, y: e.clientY };
  }
});

canvas.addEventListener("pointermove", (e) => {
  if (drawing && (e.buttons & 1)) {
    const w = camera.screenToWorld(e.clientX, e.clientY, ui.drawLayer);
    if (lastDrawPos) {
      const dist = Math.hypot(w.x - lastDrawPos.x, w.y - lastDrawPos.y);
      const steps = Math.max(1, Math.ceil(dist));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        paintAt(
          e.clientX, e.clientY,
          lastDrawPos.x + (w.x - lastDrawPos.x) * t,
          lastDrawPos.y + (w.y - lastDrawPos.y) * t,
        );
      }
    }
    lastDrawPos = w;
  }
});

window.addEventListener("pointerup", (e) => {
  // 右键单击（未拖动）→ 绘制该点（快捷绘制）
  if (e.button === 2 && rightDownPos) {
    const moved = Math.hypot(e.clientX - rightDownPos.x, e.clientY - rightDownPos.y);
    if (moved < 5) {
      // 右键单击：绘制（若未移动则视为单击绘制）
      paintAt(e.clientX, e.clientY);
    }
    rightDownPos = null;
  }
  drawing = false;
  lastDrawPos = null;
});

// 阻止右键菜单（右键 = 旋转 + 快捷绘制）
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

// ---------------------------------------------------------------------------
// Hover 细胞信息
// ---------------------------------------------------------------------------

/** Hover 信息浮层元素 */
const hoverInfo = document.getElementById("hover-info");
/** 最近一次悬停的屏幕位置（防抖动用） */
let lastHoverScreen = null;

canvas.addEventListener("pointermove", (e) => {
  // 绘制中不显示 hover（避免干扰）
  if (drawing) {
    hideHover();
    return;
  }
  // 节流：每 3 像素移动刷新一次
  if (lastHoverScreen) {
    const dx = e.clientX - lastHoverScreen.x;
    const dy = e.clientY - lastHoverScreen.y;
    if (dx * dx + dy * dy < 9) return;
  }
  lastHoverScreen = { x: e.clientX, y: e.clientY };
  updateHover(e.clientX, e.clientY);
});

canvas.addEventListener("pointerleave", hideHover);

/**
 * 更新 hover 信息：沿相机射线扫描 3D 空间找光标下的细胞。
 *
 * 拾取逻辑（3D 空间，不限于绘制层）：
 *   1. 用相机射线求交 z=planeZ 平面得到世界坐标（光标中心）；
 *   2. 对光标附近的 3×3×3 立方体区域（x/y/z 各 ±1 格）查询
 *      CellStore 的 keyMap，找到最近的活细胞显示信息。
 *      （3D 细胞散布在各 z 层，不能只查当前绘制层平面）
 *
 * @param {number} sx 屏幕 x
 * @param {number} sy 屏幕 y
 */
function updateHover(sx, sy) {
  const planeZ = ui.drawLayer;
  const w = camera.screenToWorld(sx, sy, planeZ);
  const cx = Math.round(w.x);
  const cy = Math.round(w.y);
  const cz = Math.round(w.z);

  // 光标附近 5×5×5 立方体区域（x/y/z 各 ±2 格，覆盖斜视角投影误差），
  // 命中多个时选离光标射线交点最近的
  let best = null;
  let bestDist = Infinity;
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        const x = cx + dx, y = cy + dy, z = cz + dz;
        const idx = store.keyMap.get(store._packKey(x, y, z));
        if (idx !== undefined) {
          // 距离：世界坐标与光标交点的切比雪夫距离（+曼哈顿加权，优先近轴）
          const dist = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
          if (dist < bestDist) {
            bestDist = dist;
            best = { x, y, z, state: store.states[idx] };
          }
        }
      }
    }
  }

  if (best) {
    showHover(sx, sy, best.x, best.y, best.z, best.state);
  } else {
    hideHover();
  }
}

/**
 * 显示 hover 信息浮层。
 *
 * @param {number} sx 屏幕 x
 * @param {number} sy 屏幕 y
 * @param {number} x 细胞世界坐标 x
 * @param {number} y 细胞世界坐标 y
 * @param {number} z 细胞世界坐标 z
 * @param {number} state 细胞状态
 */
function showHover(sx, sy, x, y, z, state) {
  hoverInfo.hidden = false;
  // 状态颜色指示点（与服务端状态色对应：状态 1 蓝 2 橙 3 黄 ...）
  const stateColors = ["#2f6fd6", "#f2801a", "#e6c41a", "#2fbf59", "#1ab2bf", "#9a4df2", "#e6404d"];
  const chipColor = stateColors[Math.min(state - 1, stateColors.length - 1)] || "#555";
  hoverInfo.innerHTML = `
    <span class="state-chip" style="background:${chipColor}"></span>
    State <b>${state}</b><br>
    <span class="coord">(${x}, ${y}, ${z})</span>
  `;
  // 浮层跟随鼠标（+12px 偏移避免遮挡）
  hoverInfo.style.left = `${sx + 14}px`;
  hoverInfo.style.top = `${sy + 14}px`;
  // 防溢出屏幕右/下边缘
  const rect = hoverInfo.getBoundingClientRect();
  if (rect.right > window.innerWidth) {
    hoverInfo.style.left = `${sx - rect.width - 8}px`;
  }
  if (rect.bottom > window.innerHeight) {
    hoverInfo.style.top = `${sy - rect.height - 8}px`;
  }
}

/** 隐藏 hover 信息浮层。 */
function hideHover() {
  hoverInfo.hidden = true;
}

/**
 * 在屏幕坐标处执行绘制/擦除（射线 → 指定 z 层平面交点）。
 *
 * @param {number} sx 屏幕 x
 * @param {number} sy 屏幕 y
 * @param {number} [wx] 世界 x（插值用）
 * @param {number} [wy] 世界 y
 */
function paintAt(sx, sy, wx, wy) {
  const w = wx !== undefined
    ? { x: wx, y: wy, z: ui.drawLayer }
    : camera.screenToWorld(sx, sy, ui.drawLayer);
  const r = ui.brushRadius;
  const cells = [];
  const state = ui.drawState;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy <= r * r) {
        cells.push([Math.round(w.x) + dx, Math.round(w.y) + dy, Math.round(w.z)]);
      }
    }
  }
  wsClient.setCells(cells, state);
}

// ---------------------------------------------------------------------------
// 7. 统一渲染循环
// ---------------------------------------------------------------------------

/** @type {CellRenderer | null} 渲染器（异步初始化后赋值） */
let renderer = null;
/** FPS 统计 */
let fpsFrames = 0;
let fpsLast = performance.now();
/** store 版本缓存（增量更新用：版本变化才重建实例缓冲） */
let lastStoreVersion = 0;

/**
 * 渲染一帧：统一重建数据 → 上传 → 绘制。
 *
 * 说明：所有视觉变化（相机交互、diff 更新、出生动画衰减）
 * 都在这一帧内完成 —— 不存在"拖动时刷新"与"静止时刷新"
 * 两条不同的路径，彻底消除刷新不一致问题。
 */
function renderFrame() {
  if (!renderer) return;

  // 出生动画年龄衰减
  ageBirths();

  // --- 网格线（自适应间距，随缩放变化） ---
  const cam = camera;
  // 视口世界宽度（通过地面射线采样估算）：中心 ± 半个对角线
  const c0 = cam.screenToWorld(canvas.clientWidth / 2, canvas.clientHeight / 2);
  const c1 = cam.screenToWorld(0, 0);
  const viewRadius = Math.hypot(c1.x - c0.x, c1.y - c0.y) || 10;
  // 目标 ~80 像素一格，取 1/2/5 步进。
  // 地面每像素的世界单位数 ≈ 2*tan(fov/2)/h * distance，
  // 因此 80 像素对应的世界间距 = 80 * 2*tan(fov/2)/h * distance。
  // 注意：用 canvas.height（buffer 尺寸）而非 clientHeight ——
  // 后台标签页中 clientHeight 可能为 0（布局未计算），buffer 尺寸始终有效。
  const viewH = Math.max(1, canvas.height / (window.devicePixelRatio || 1));
  const unitsPerPixelAtGround = (2 * Math.tan(cam.fov / 2)) / viewH * cam.distance;
  const targetSpacing = 80 * unitsPerPixelAtGround;
  const spacing = niceStep(targetSpacing);
  // 网格中心对齐到间距倍数（避免每帧抖动重建）
  const gridCx = Math.round(c0.x / spacing) * spacing;
  const gridCy = Math.round(c0.y / spacing) * spacing;
  renderer.rebuildLines(spacing, viewRadius + spacing * 4, { x: gridCx, y: gridCy });

  // --- 细胞数据（增量更新：仅在 store 变化时重建实例缓冲） ---
  // 背景：每帧全量重建在细胞量大时浪费 GPU 上传带宽。
  // 方案：CellStore 维护 dirtyVersion（applyDiff/init 时递增），
  // 渲染循环只在版本变化时重建（每 tick 一次，静止帧零开销）。
  if (store.dirtyVersion !== lastStoreVersion) {
    lastStoreVersion = store.dirtyVersion;
    let n = 0;
    store.forEach((x, y, z, state) => {
      if (n < MAX_RENDER) {
        const age = birthAges.get(packCoord(x, y, z)) || 0;
        renderCells[n++] = {
          x, y, z, state, age,
          // 大小系数：位置哈希（星星般随机大小）+ 状态越高越大
          size: cellSizeFactor(x, y, z, state),
        };
      }
    });
    renderer.uploadCells(renderCells, n);
  }

  // --- 绘制 ---
  renderer.draw();

  // FPS 统计
  fpsFrames++;
  const now = performance.now();
  if (now - fpsLast > 500) {
    ui.updateFps((fpsFrames * 1000) / (now - fpsLast));
    fpsFrames = 0;
    fpsLast = now;
  }
  requestAnimationFrame(renderFrame);
}

/** 取 1/2/5 步进的"漂亮"间距（≥ 目标值）。 */
function niceStep(target) {
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(target, 1e-6))));
  const frac = target / pow;
  const step = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return step * pow;
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function main() {
  ui.setStatus("Initializing WebGPU…");
  try {
    const device = await initWebGPU();
    renderer = new CellRenderer(device, canvas, camera);
    await renderer.init();

    // 调试钩子（供控制台/自动化验证）
    window.__caDebug = {
      get instanceCount() { return renderer.instanceCount; },
      get truncated() { return renderer.truncated; },
      get device() { return device; },
      get renderer() { return renderer; },
      get camera() { return camera; },
      forceRender() {
        renderFrame();
        return renderer.instanceCount;
      },
    };

    ui.setStatus("WebGPU ready, connecting to server…");
    wsClient.connect();
    requestAnimationFrame(renderFrame);
  } catch (err) {
    ui.setStatus(`Initialization failed: ${err.message}`, "error");
    console.error(err);
  }
}

main();
