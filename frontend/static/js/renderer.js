// =============================================================================
// renderer.js —— 3D WebGPU 元胞渲染器（亮色主题）
//
// 渲染内容（全部在 3D 空间中）：
//   1. 细胞圆点：instanced billboard quad（相机空间展开，始终面向相机），
//      片元内圆形裁剪；颜色 = 状态调色板（0-7 固定色 + HSV 循环色相），
//      与背景色（亮色）明确区分；出生脉冲动画（白热放大）。
//   2. 地面网格线：亮色主题下的浅灰网格，自适应间距（1/2/5/10/20/50/100），
//      随缩放倍率变化（网格线间距始终对应 ~80 屏幕像素）。
//   3. 坐标轴：x 红 / y 绿 / z 蓝。
//   4. 世界边界框：深蓝色线框（12 条边）+ 8 个角点手柄（可拖动调整）。
//   5. 边界手柄：渲染为小立方体标记，鼠标悬停/拖动时高亮。
//
// 亮色主题配色：
//   - 背景：#f2f4f8（浅灰蓝白）
//   - 网格线：#d0d6e0（浅灰）
//   - 坐标轴：红/绿/蓝（饱和度降低）
//   - 细胞：状态 1 蓝色、2 橙色、3 黄色、4 绿色、5 青色、6 紫色、7 红色
//     （与亮色背景对比强烈，不用白色/浅色）
// =============================================================================

/** GPU 细胞实例数上限。64K × 20B = 1.25MB 上传，瞬时完成。 */
const MAX_POINTS = 65536;

/**
 * 出生脉冲的帧数（出生后白热放大的持续帧数）。
 * 导出供 main.js 的出生动画记录年龄用（与 WGSL 着色器中的 10u 保持一致）。
 */
export const BIRTH_FLASH_FRAMES = 10;

/**
 * 状态调色板（与亮色背景对比强烈的深色系）。
 * 状态 0 不会渲染（死亡细胞不显示），从状态 1 开始。
 */
const STATE_COLORS = [
  [0.20, 0.40, 0.95],   // 1：蓝色（主状态）
  [0.95, 0.50, 0.10],   // 2：橙色
  [0.90, 0.75, 0.10],   // 3：黄色
  [0.20, 0.75, 0.35],   // 4：绿色
  [0.10, 0.70, 0.75],   // 5：青色
  [0.60, 0.30, 0.90],   // 6：紫色
  [0.90, 0.25, 0.30],   // 7：红色
];

/**
 * 3D WebGPU 渲染器。
 *
 * @param {GPUDevice} device WebGPU 设备
 * @param {HTMLCanvasElement} canvas 画布
 * @param {OrbitCamera} camera 3D 轨道相机
 */
export class CellRenderer {
  /**
   * @param {GPUDevice} device
   * @param {HTMLCanvasElement} canvas
   * @param {import('./camera.js').OrbitCamera} camera
   */
  constructor(device, canvas, camera) {
    /** @type {GPUDevice} */
    this.device = device;
    /** @type {HTMLCanvasElement} */
    this.canvas = canvas;
    /** @type {import('./camera.js').OrbitCamera} */
    this.camera = camera;
    /** @type {GPURenderPipeline} 细胞管线 */
    this.cellPipeline = null;
    /** @type {GPURenderPipeline} 线条管线（网格/轴/边界框） */
    this.linePipeline = null;
    /** @type {GPUBuffer} 四边形单位顶点缓冲（静态） */
    this.quadBuffer = null;
    /** @type {GPUBuffer} 细胞实例缓冲（stride 16） */
    this.instanceBuffer = null;
    /** @type {GPUBuffer} 线条顶点缓冲（动态重建） */
    this.lineBuffer = null;
    /** @type {number} 线条缓冲当前容量（顶点数） */
    this._lineCapacity = 0;
    /** @type {GPUBuffer} 视图 uniform 缓冲 */
    this.viewUniformBuffer = null;
    /** @type {GPUBuffer} 深度纹理 */
    this.depthTexture = null;
    /** @type {GPUBindGroup} */
    this.cellBindGroup = null;
    /** @type {GPUBindGroup} */
    this.lineBindGroup = null;
    /** @type {number} 当前细胞实例数 */
    this.instanceCount = 0;
    /** @type {boolean} 细胞超限截断标记 */
    this.truncated = false;

    // CPU 侧实例暂存（共享 ArrayBuffer，stride 24）：
    //   Float32Array 视图写坐标（vec3f，offset 0，12B）+ 大小（offset 12）
    //   Uint32Array 视图写打包状态（offset 16）
    this._instBuffer = new ArrayBuffer(MAX_POINTS * 24);
    this._instPos = new Float32Array(this._instBuffer);
    this._instSize = new Float32Array(this._instBuffer);
    this._instPacked = new Uint32Array(this._instBuffer);

    // 网格线状态（间距/范围变化时重建）
    this._gridSpacing = 0;
    this._gridCenter = { x: 0, y: 0 };
    this._gridExtent = 0;
    this._gridVertCount = 0;
    this._boundaryKey = null;   // 边界缓存键（变化时强制重建线条）

    // 世界边界（来自后端 set_boundary；null = 无限）
    this.boundary = null;

    // 订阅相机视图变化（标记脏，渲染循环统一处理）
    this.camera.onViewChange = () => { this._viewDirty = true; };
    this._viewDirty = true;
  }

  /**
   * 异步初始化：创建管线、缓冲与深度纹理。
   *
   * @returns {Promise<void>}
   */
  async init() {
    const device = this.device;
    const format = navigator.gpu.getPreferredCanvasFormat();

    // ---------- 配置画布（buffer 尺寸与 CSS 一致，DPR 感知） ----------
    this._syncCanvasSize();
    window.addEventListener("resize", () => {
      this._syncCanvasSize();
      this._resizeDepthTexture();
      this.camera._notify();
    });
    const context = this.canvas.getContext("webgpu");
    context.configure({ device, format, alphaMode: "opaque" });
    this.context = context;
    this.format = format;

    // ---------- 四边形单位顶点（静态） ----------
    const quadVerts = new Float32Array([
      0, 0,   1, 0,   0, 1,
      1, 0,   0, 1,   1, 1,
    ]);
    this.quadBuffer = device.createBuffer({
      size: quadVerts.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.quadBuffer, 0, quadVerts);

    // ---------- 细胞实例缓冲（每帧全量重建） ----------
    this.instanceBuffer = device.createBuffer({
      size: MAX_POINTS * 24,      // stride 24：vec3f(12B) + f32(4B) + u32(4B) + 对齐(4B)
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });

    // ---------- 线条缓冲（按需扩容） ----------
    this.lineBuffer = device.createBuffer({
      size: 4096 * 16,            // 初值：4096 顶点 × (vec3 12B + u32 4B)
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this._lineCapacity = 4096;

    // ---------- 视图 uniform 缓冲 ----------
    this.viewUniformBuffer = device.createBuffer({
      size: 4 * 48,               // mat4 view(64B) + mat4 proj(64B) + vec4(16B) + vec4(16B)
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    // ---------- 深度纹理 ----------
    this._resizeDepthTexture();

    // ---------- 着色器 ----------
    const shader = device.createShaderModule({ code: SHADER_CODE });

    // ---------- 绑定组布局（细胞与线条共用） ----------
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout],
    });

    // ---------- 细胞管线（instanced billboard） ----------
    this.cellPipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: {
        module: shader,
        entryPoint: "vs_cell",
        buffers: [
          // 顶点缓冲 0：四边形单位坐标（每顶点）
          { arrayStride: 8, stepMode: "vertex", attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }] },
          // 顶点缓冲 1：实例数据（每实例，stride 24）
          {
            arrayStride: 24,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 1, offset: 0, format: "float32x3" },   // 世界坐标 (x,y,z)
              { shaderLocation: 2, offset: 12, format: "float32" },    // 大小系数
              { shaderLocation: 3, offset: 16, format: "uint32" },     // 打包状态
            ],
          },
        ],
      },
      fragment: {
        module: shader,
        entryPoint: "fs_cell",
        targets: [{
          format,
          // 半透明混合：srcAlpha 混合（细胞需要透明叠加效果）
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-list" },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less",
      },
    });

    // ---------- 线条管线（网格/轴/边界框） ----------
    this.linePipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex: {
        module: shader,
        entryPoint: "vs_line",
        buffers: [
          {
            arrayStride: 16,
            stepMode: "vertex",
            attributes: [
              { shaderLocation: 3, offset: 0, format: "float32x3" },   // 世界坐标
              { shaderLocation: 4, offset: 12, format: "unorm8x4" },   // 颜色（RGBA 字节）
            ],
          },
        ],
      },
      fragment: {
        module: shader,
        entryPoint: "fs_line",
        targets: [{ format }],
      },
      primitive: { topology: "line-list" },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: true,
        depthCompare: "less",
      },
    });

    // ---------- 绑定组 ----------
    this.cellBindGroup = device.createBindGroup({
      layout: bindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: this.viewUniformBuffer } }],
    });
    this.lineBindGroup = device.createBindGroup({
      layout: bindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: this.viewUniformBuffer } }],
    });
  }

  // ------------------------------------------------------------------
  // 数据更新接口（由 main.js 的渲染循环调用）
  // ------------------------------------------------------------------

  /**
   * 设置世界边界（渲染边界框）。
   *
   * @param {null | {x0: number, y0: number, x1: number, y1: number}} boundary
   */
  setBoundary(boundary) {
    this.boundary = boundary;
    // 强制重建网格/边界（下帧生效）
    this._gridSpacing = 0;
  }

  /**
   * 用细胞数据填充实例缓冲（每帧重建）。
   *
   * @param {Array<{x: number, y: number, state: number, age: number}>} cells
   *        x/y 世界坐标，state 状态值，age 出生后的帧数（0 = 非新出生）
   * @param {number} count 有效项数
   */
  uploadCells(cells, count) {
    const n = Math.min(count, MAX_POINTS);
    this.truncated = count > MAX_POINTS;
    // 半透明排序：细胞按"到相机的距离"从远到近排序后上传 ——
    // 半透明混合要求远者先绘、近者后绘（painter's algorithm），
    // 否则前后重叠的细胞混合顺序错误（视觉缺陷）。
    const eye = this.camera.eye;
    const dists = new Float64Array(n);
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      order[i] = i;
      const c = cells[i];
      const dx = c.x - eye.x, dy = c.y - eye.y, dz = c.z - eye.z;
      dists[i] = dx * dx + dy * dy + dz * dz;
    }
    order.sort((a, b) => dists[b] - dists[a]);   // 远 → 近

    for (let k = 0; k < n; k++) {
      const c = cells[order[k]];
      // 交错布局（stride 24）：坐标（f32×3，offset 0）→ 大小（f32，offset 12）→ 状态（u32，offset 16）
      this._instPos[k * 6] = c.x;
      this._instPos[k * 6 + 1] = c.y;
      this._instPos[k * 6 + 2] = c.z;
      this._instSize[k * 6 + 3] = c.size ?? 1.0;   // 大小系数（星星般的大小差异）
      // 打包：低 8 位 = 状态，高 8 位 = 出生年龄（帧，饱和 255）
      const state = c.state & 0xFF;
      const age = Math.min(c.age >>> 0, 255) & 0xFF;
      this._instPacked[k * 6 + 4] = state | (age << 8);
    }
    this.instanceCount = n;
    this.device.queue.writeBuffer(this.instanceBuffer, 0, this._instBuffer, 0, n * 24);
  }

  /**
   * 重建网格线/坐标轴/边界框顶点（间距或范围变化时）。
   *
   * @param {number} spacing 网格间距（世界单位）
   * @param {number} extent 网格半宽（世界单位，覆盖视口）
   * @param {{x: number, y: number}} center 网格中心
   */
  rebuildLines(spacing, extent, center) {
    // 缓存命中（间距/范围/中心/边界均不变）→ 跳过重建
    // 注意：边界变化（设置/清除/移动）必须强制重建 —— 否则旧边界框
    // 线条（含角点手柄）会残留显示（"细胞为 0 但界面仍有图形"的根因）
    if (spacing === this._gridSpacing && extent === this._gridExtent &&
        center.x === this._gridCenter.x && center.y === this._gridCenter.y &&
        this._boundaryKey === boundaryKey(this.boundary)) {
      return;
    }
    this._gridSpacing = spacing;
    this._gridExtent = extent;
    this._gridCenter = { x: center.x, y: center.y };
    this._boundaryKey = boundaryKey(this.boundary);

    // 顶点缓冲（vec3 坐标 + RGBA 颜色字节，unorm8x4 属性）
    const verts = [];
    const push = (x, y, z, r, g, b, a = 255) => {
      // unorm8x4 按 RGBA 字节序读取：r 在最低字节
      verts.push(x, y, z, (a << 24) | (b << 16) | (g << 8) | r);
    };

    // --- 网格线（z=0 平面，深蓝灰）+ 坐标轴 ---
    const x0 = Math.floor((center.x - extent) / spacing) * spacing;
    const x1 = Math.ceil((center.x + extent) / spacing) * spacing;
    const y0 = Math.floor((center.y - extent) / spacing) * spacing;
    const y1 = Math.ceil((center.y + extent) / spacing) * spacing;
    const gcol = [190, 198, 214];   // 网格颜色（亮色主题浅灰蓝）
    for (let x = x0; x <= x1; x += spacing) {
      push(x, y0, 0, ...gcol); push(x, y1, 0, ...gcol);
    }
    for (let y = y0; y <= y1; y += spacing) {
      push(x0, y, 0, ...gcol); push(x1, y, 0, ...gcol);
    }

    // --- 坐标轴（x 淡红 / y 淡绿 / z 淡蓝），长度 = 5 格间距 ---
    // 使用淡色调：坐标轴是辅助图形，不能与细胞（深色）混淆 ——
    // 鲜艳的三色线条在空网格上会被误认为细胞（用户反馈的真实问题）
    const alen = spacing * 5;
    push(0, 0, 0, 235, 190, 190); push(alen, 0, 0, 235, 190, 190);       // x
    push(0, 0, 0, 190, 230, 190); push(0, alen, 0, 190, 230, 190);       // y
    push(0, 0, 0, 190, 200, 240); push(0, 0, alen, 190, 200, 240);       // z

    // --- 3D 边界盒（淡蓝色线框，12 条边）+ 角点手柄 ---
    if (this.boundary) {
      const { x0: bx0, y0: by0, z0: bz0, x1: bx1, y1: by1, z1: bz1 } = this.boundary;
      const bcol = [150, 180, 235];   // 边界框颜色（淡蓝，不与细胞混淆）
      // 底面 z0 四条边
      push(bx0, by0, bz0, ...bcol); push(bx1, by0, bz0, ...bcol);
      push(bx1, by0, bz0, ...bcol); push(bx1, by1, bz0, ...bcol);
      push(bx1, by1, bz0, ...bcol); push(bx0, by1, bz0, ...bcol);
      push(bx0, by1, bz0, ...bcol); push(bx0, by0, bz0, ...bcol);
      // 顶面 z1 四条边
      push(bx0, by0, bz1, ...bcol); push(bx1, by0, bz1, ...bcol);
      push(bx1, by0, bz1, ...bcol); push(bx1, by1, bz1, ...bcol);
      push(bx1, by1, bz1, ...bcol); push(bx0, by1, bz1, ...bcol);
      push(bx0, by1, bz1, ...bcol); push(bx0, by0, bz1, ...bcol);
      // 四条垂直边（z0→z1）
      push(bx0, by0, bz0, ...bcol); push(bx0, by0, bz1, ...bcol);
      push(bx1, by0, bz0, ...bcol); push(bx1, by0, bz1, ...bcol);
      push(bx1, by1, bz0, ...bcol); push(bx1, by1, bz1, ...bcol);
      push(bx0, by1, bz0, ...bcol); push(bx0, by1, bz1, ...bcol);
      // 8 个角点手柄（小十字标记，淡橙色）
      const hcol = [255, 200, 150];
      const hs = 1.5;   // 手柄半尺寸（世界单位）
      const corners = [
        [bx0, by0, bz0], [bx1, by0, bz0], [bx1, by1, bz0], [bx0, by1, bz0],
        [bx0, by0, bz1], [bx1, by0, bz1], [bx1, by1, bz1], [bx0, by1, bz1],
      ];
      for (const [hx, hy, hz] of corners) {
        // 三个方向的十字线
        push(hx - hs, hy, hz, ...hcol); push(hx + hs, hy, hz, ...hcol);
        push(hx, hy - hs, hz, ...hcol); push(hx, hy + hs, hz, ...hcol);
        push(hx, hy, hz - hs, ...hcol); push(hx, hy, hz + hs, ...hcol);
      }
    }

    // 上传（空数组时跳过；必要时扩容）
    const n = verts.length / 4;
    if (n === 0) {
      this._lineVertCount = 0;
      return;
    }
    const need = n * 16;
    if (need > this._lineCapacity * 16) {
      this._lineCapacity = Math.ceil(n / 1024) * 1024;
      this.lineBuffer.destroy();
      this.lineBuffer = this.device.createBuffer({
        size: this._lineCapacity * 16,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
    }
    // 上传：坐标与颜色分别用正确类型的视图写入 ——
    //   坐标：Float32Array（浮点）
    //   颜色：Uint32Array（整数位模式）
    // 关键：不能把混有颜色整数的 verts 直接传给 Float32Array.set()，
    // 会把颜色整数按 IEEE754 位模式解释成浮点（完全错乱）。
    const buf = new ArrayBuffer(n * 16);
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    for (let i = 0; i < n; i++) {
      f32[i * 4] = verts[i * 4];         // 坐标 x
      f32[i * 4 + 1] = verts[i * 4 + 1]; // 坐标 y
      f32[i * 4 + 2] = verts[i * 4 + 2]; // 坐标 z
      u32[i * 4 + 3] = verts[i * 4 + 3]; // 颜色位模式（a<<24|b<<16|g<<8|r）
    }
    this.device.queue.writeBuffer(this.lineBuffer, 0, buf);
    this._lineVertCount = n;
  }

  // ------------------------------------------------------------------
  // 渲染
  // ------------------------------------------------------------------

  /**
   * 渲染一帧（统一入口：更新 uniform → 绘制全部内容）。
   */
  draw() {
    const device = this.device;
    if (!this.cellPipeline) return;
    this._viewDirty = false;

    // ---------- 更新 uniform（view + proj + 点尺寸参数） ----------
    const cam = this.camera;
    // 用 canvas buffer 高度（后台标签页 clientHeight 可能为 0）
    const h = Math.max(1, this.canvas.height / (window.devicePixelRatio || 1));
    const f = 1 / Math.tan(cam.fov / 2);
    // 1 屏幕像素 ≈ (2*tan(fov/2)/h) 相机空间单位（z=1 处）
    const pxPerUnit = (2 * Math.tan(cam.fov / 2)) / h;
    const uniform = new Float32Array(48);
    uniform.set(cam.viewMatrix(), 0);          // mat4 view（offset 0，16 float）
    uniform.set(cam.projectionMatrix(), 16);   // mat4 proj（offset 64B = 16 float）
    // 注意 WGSL struct 的 vec4 对齐：每个 vec4 从 4-float 边界开始
    uniform[32] = 0.3;                          // cellRadius.x（offset 128B = float 32）
    uniform[36] = 1.8;                          // minScreenR.x（offset 144B = float 36）
    uniform[40] = pxPerUnit;                    // pxPerUnit.x（offset 160B = float 40）

    device.queue.writeBuffer(this.viewUniformBuffer, 0, uniform);

    // ---------- 提交绘制 ----------
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        clearValue: { r: 0.95, g: 0.96, b: 0.98, a: 1 },   // 亮色背景 #f2f4f8
        loadOp: "clear",
        storeOp: "store",
      }],
      depthStencilAttachment: {
        view: this.depthTexture.createView(),
        depthClearValue: 1.0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });

    // --- 细胞（billboard 圆点） ---
    if (this.instanceCount > 0) {
      pass.setPipeline(this.cellPipeline);
      pass.setBindGroup(0, this.cellBindGroup);
      pass.setVertexBuffer(0, this.quadBuffer);
      pass.setVertexBuffer(1, this.instanceBuffer);
      pass.draw(6, this.instanceCount);
    }

    // --- 网格线 / 坐标轴 / 边界框 ---
    if (this._lineVertCount > 0) {
      pass.setPipeline(this.linePipeline);
      pass.setBindGroup(0, this.lineBindGroup);
      pass.setVertexBuffer(0, this.lineBuffer);
      pass.draw(this._lineVertCount);
    }

    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  // ------------------------------------------------------------------
  // 内部
  // ------------------------------------------------------------------

  /** 同步 canvas buffer 尺寸与 CSS 尺寸（DPR 感知）。 */
  _syncCanvasSize() {
    const dpr = window.devicePixelRatio || 1;
    // 隐藏面板/后台标签页中 clientWidth 可能为 0 → 用 window 尺寸兜底
    const cssW = this.canvas.clientWidth || window.innerWidth || 1024;
    const cssH = this.canvas.clientHeight || window.innerHeight || 768;
    const w = Math.max(1, Math.floor(cssW * dpr));
    const h = Math.max(1, Math.floor(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  /** 重建深度纹理（尺寸变化时）。 */
  _resizeDepthTexture() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor((this.canvas.clientWidth || window.innerWidth || 1024) * dpr));
    const h = Math.max(1, Math.floor((this.canvas.clientHeight || window.innerHeight || 768) * dpr));
    this.depthTexture?.destroy();
    this.depthTexture = this.device.createTexture({
      size: [w, h],
      format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }

  /** 释放 GPU 资源。 */
  destroy() {
    this.quadBuffer?.destroy();
    this.instanceBuffer?.destroy();
    this.lineBuffer?.destroy();
    this.viewUniformBuffer?.destroy();
    this.depthTexture?.destroy();
  }
}

// =============================================================================
// 小工具
// =============================================================================

/** 边界对象 → 缓存键（用于检测边界变化强制重建线条）。 */
function boundaryKey(b) {
  if (!b) return null;
  return `${b.x0},${b.y0},${b.z0},${b.x1},${b.y1},${b.z1}`;
}

// =============================================================================
// WGSL 着色器
// =============================================================================

const SHADER_CODE = /* wgsl */ `
// ---------------------------------------------------------------------------
// 统一缓冲：view / proj / 点尺寸
// ---------------------------------------------------------------------------
struct ViewUniform {
  view       : mat4x4<f32>,
  proj       : mat4x4<f32>,
  cellRadius : vec4f,    // x = 细胞半径（世界单位）
  minScreenR : vec4f,    // x = 最小屏幕半径（像素）
  pxPerUnit  : vec4f,    // x = 1 像素对应的相机空间单位（z=1 处）
};

@group(0) @binding(0) var<uniform> u : ViewUniform;

// ---------------------------------------------------------------------------
// 状态 → 颜色（多彩 + 半透明）
//
// 配色策略：每个细胞颜色 = 位置哈希色相（每格独特）+ 状态色相偏移
//   - 基础色相来自坐标哈希（每个细胞颜色不同，不再单调）；
//   - 状态 1 保持基础色相；状态 >1 色相偏移（每级 +20°），
//     同一位置的细胞在不同状态阶段颜色明显不同（多状态规则可分辨）；
//   - 饱和度/亮度随大小系数微调（星星般层次）。
// 半透明：alpha 0.55-0.8（片元输出，需管线开启混合）。
// ---------------------------------------------------------------------------
fn hash_hue(px : f32, py : f32) -> f32 {
  // 坐标 → 确定性色相（0-1）
  let hx = u32(bitcast<f32>(px));
  let hy = u32(bitcast<f32>(py));
  let h = hx * 374761393u + hy * 668265263u;
  let h2 = (h ^ (h >> 13u)) * 1274126177u;
  let h3 = (h2 ^ (h2 >> 16u)) & 0xFFFFFFu;
  return f32(h3) / 16777215.0;
}

fn cell_color(world : vec3f, state : u32, sizeF : f32) -> vec4f {
  // 基础色相：位置哈希（每格独特）
  var hue = hash_hue(world.x, world.y);
  // 状态偏移：状态 >1 每级 +0.055（约 20°），同一位置不同状态不同色
  if (state > 1u) {
    hue = fract(hue + f32(state - 1u) * 0.055);
  }
  // 饱和度/亮度随大小微调（大细胞更饱和更亮，星星层次）
  let sat = 0.85;
  let val = 0.55 + 0.3 * sizeF;   // 0.67 - 0.91，深色系亮色背景可辨
  let c = hsv(hue, sat, val);
  // 半透明：alpha 0.55-0.8（大小越大越不透明）
  let alpha = 0.55 + 0.25 * clamp(sizeF, 0.0, 1.0);
  return vec4f(c, alpha);
}

// HSV → RGB（六角锥模型）
fn hsv(h : f32, s : f32, v : f32) -> vec3f {
  let h6 = h * 6.0;
  let i = floor(h6);
  let f = h6 - i;
  let p = v * (1.0 - s);
  let q = v * (1.0 - s * f);
  let t = v * (1.0 - s * (1.0 - f));
  if (i < 1.0) { return vec3f(v, t, p); }
  if (i < 2.0) { return vec3f(q, v, p); }
  if (i < 3.0) { return vec3f(p, v, t); }
  if (i < 4.0) { return vec3f(p, q, v); }
  if (i < 5.0) { return vec3f(t, p, v); }
  return vec3f(v, p, q);
}

// ---------------------------------------------------------------------------
// 细胞顶点着色器：instanced billboard
// ---------------------------------------------------------------------------
struct VsCellOut {
  @builtin(position) pos  : vec4f,
  @location(0) local      : vec2f,   // 四边形内归一化坐标 (0..1)
  @location(1) @interpolate(flat) packed : u32,   // 状态 + 年龄
  @location(2) @interpolate(flat) world : vec3f,  // 世界坐标（颜色哈希用）
  @location(3) @interpolate(flat) sizeF : f32,    // 大小系数（颜色亮度用）
};

@vertex
fn vs_cell(
  @location(0) unit   : vec2f,    // 单位 quad 角点 (0..1)
  @location(1) world  : vec3f,    // 细胞世界坐标（每实例）
  @location(2) sizeF  : f32,      // 大小系数（每实例，0.4-1.2 星星大小差异）
  @location(3) packed : u32,      // 打包状态（每实例）
) -> VsCellOut {
  var out : VsCellOut;
  out.local = unit;
  out.packed = packed;
  out.world = world;
  out.sizeF = sizeF;

  // 世界 → 相机空间（billboard 的展开在相机空间进行，保证始终面向相机）
  let cam = u.view * vec4f(world, 1.0);
  // 点尺寸：基础半径 × 大小系数（星星般的大小差异），
  // 同时保证最小屏幕半径（随距离缩放，远处不消失）
  let dist = -cam.z;                        // 相机到细胞的距离（正）
  let screenMin = u.minScreenR.x * u.pxPerUnit.x * dist;   // 最小屏幕半径 → 世界
  let r = max(u.cellRadius.x, screenMin) * max(sizeF, 0.3);
  // 相机空间展开：x 右 / y 上（相机空间即屏幕方向）
  let offset = (unit - vec2f(0.5, 0.5)) * 2.0 * r;
  let camPos = vec4f(cam.x + offset.x, cam.y + offset.y, cam.z, 1.0);
  out.pos = u.proj * camPos;
  return out;
}

// ---------------------------------------------------------------------------
// 细胞片元着色器：圆形裁剪 + 多彩半透明色 + 出生脉冲
// ---------------------------------------------------------------------------
@fragment
fn fs_cell(in : VsCellOut) -> @location(0) vec4f {
  // 圆形裁剪
  let d = distance(in.local, vec2f(0.5, 0.5)) * 2.0;
  if (d > 1.0) { discard; }

  // 解包：状态（低 8 位）+ 出生年龄（高 8 位，帧）
  let state = in.packed & 0xFFu;
  let age = in.packed >> 8u;

  // 多彩半透明色（位置哈希色相 + 状态偏移 + 大小调制）
  var col = cell_color(in.world, state, in.sizeF);

  // 出生脉冲：出生后 BIRTH_FLASH_FRAMES 帧内提亮 + 更不透明
  let flash = 1.0 - f32(min(age, 10u)) / 10.0;   // 1 → 0 线性衰减
  col = vec4f(mix(col.rgb, vec3f(1.0), flash * 0.4), min(col.a + flash * 0.2, 1.0));

  // 边缘柔化（alpha 在边缘渐隐）
  let edge = smoothstep(1.0, 0.8, d);
  return vec4f(col.rgb, col.a * edge);
}

// ---------------------------------------------------------------------------
// 线条顶点着色器（网格 / 坐标轴 / 边界框）
// ---------------------------------------------------------------------------
struct VsLineOut {
  @builtin(position) pos   : vec4f,
  @location(5) @interpolate(flat) color : vec4f,
};

@vertex
fn vs_line(
  @location(3) world : vec3f,    // 世界坐标
  @location(4) color : vec4f,    // RGBA（unorm8x4 自动归一化）
) -> VsLineOut {
  var out : VsLineOut;
  out.color = color;
  // 深度偏移：网格线 z 略高于地面（避免与细胞 z-fighting）
  let w = vec4f(world.x, world.y, world.z, 1.0);
  out.pos = u.proj * (u.view * w);
  return out;
}

@fragment
fn fs_line(in : VsLineOut) -> @location(0) vec4f {
  return in.color;
}
`;
