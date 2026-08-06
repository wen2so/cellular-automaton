// =============================================================================
// camera.js —— 3D 轨道相机（CAD 风格操作）
//
// 数学模型：
//   - 相机位于球坐标系 (distance, theta, phi) 处，始终注视目标点 target：
//       eye = target + distance * (cos(phi)*sin(theta), cos(phi)*cos(theta), sin(phi))
//     （x 向右，y 向前，z 向上 —— 世界坐标约定）
//   - 相机 up 向量始终为世界 +z（近似），theta 绕 z 旋转，phi 俯仰角限制 ±89°。
//
// 操作方式（CAD 常见约定）：
//   - 中键拖动 或 Shift+左键拖动：旋转视角
//   - Shift+中键拖动 或 右键拖动：平移视口（地面投影）
//   - 滚轮：缩放（锚点为光标）；双击：围绕目标放大
//   - 左键（无修饰键）：不做任何事 —— 交给 main.js 处理绘制
//     （3D CAD 中左键是主操作键，留给具体工具）
//
// 坐标转换（main.js 绘制时使用）：
//   - screenToWorld(sx, sy, planeZ)：屏幕点 → 与 z=planeZ 平面的交点
//     （射线-平面求交，支持任意 z 层的绘制）。
// =============================================================================

/**
 * 3D 轨道相机。
 *
 * @param {HTMLCanvasElement} canvas 绑定的画布
 */
export class OrbitCamera {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    /** @type {HTMLCanvasElement} */
    this.canvas = canvas;
    /** @type {{x: number, y: number, z: number}} 注视目标点（世界坐标） */
    this.target = { x: 0, y: 0, z: 0 };
    /** @type {number} 相机到目标的距离（世界单位） */
    this.distance = 120;
    /** @type {number} 方位角 theta（弧度，绕 z 轴） */
    this.theta = Math.PI / 4;
    /** @type {number} 俯仰角 phi（弧度，-89°..89°） */
    this.phi = Math.PI / 3.2;    // 约 56°：略带俯视
    /** @type {number} 垂直视野角（弧度） */
    this.fov = (50 * Math.PI) / 180;
    /** @type {number} 近/远裁剪平面 */
    this.near = 0.1;
    this.far = 5000;
    /** @type {number} 最小/最大相机距离（世界单位） */
    this.minDistance = 2;
    this.maxDistance = 5000;

    /** @type {boolean} 是否正在交互 */
    this._dragging = false;
    /** @type {number} 当前拖动模式：1=旋转, 2=平移 */
    this._dragMode = 0;
    /** @type {{x: number, y: number}} 上一指针位置 */
    this._last = { x: 0, y: 0 };
    /** @type {(() => void) | null} 视图变化回调 */
    this.onViewChange = null;
    /** @type {boolean} 视图脏标记（渲染循环读取后清除） */
    this.dirty = true;

    this._bindEvents();
  }

  // ------------------------------------------------------------------
  // 相机姿态
  // ------------------------------------------------------------------

  /** 相机位置（世界坐标）。 */
  get eye() {
    const { distance, theta, phi, target } = this;
    return {
      x: target.x + distance * Math.cos(phi) * Math.sin(theta),
      y: target.y + distance * Math.cos(phi) * Math.cos(theta),
      z: target.z + distance * Math.sin(phi),
    };
  }

  /**
   * 视图矩阵（标准 lookAt，列主序 mat4，WebGPU 相机看向 -z）。
   *
   * 构造（右手系）：
   *   - f = normalize(target - eye)          （forward，指向场景）
   *   - s = normalize(cross(f, up_z))        （right，侧向）
   *   - u = cross(s, f)                      （up，保证 z 分量 > 0）
   *   - 视图矩阵（列主序）：
   *       [ s.x  u.x  -f.x  -dot(s,eye) ]
   *       [ s.y  u.y  -f.y  -dot(u,eye) ]
   *       [ s.z  u.z  -f.z   dot(f,eye) ]
   *       [ 0    0    0     1           ]
   *     第三行用 -f：相机看向 -z，可见点相机空间 z < 0。
   *     （早期版本误用 +f，导致所有点落在相机后方被深度裁剪 ——
   *       表现为"斜视角下细胞不可见"的真实 bug。）
   *
   * @returns {Float32Array} 16 个元素的列主序矩阵
   */
  viewMatrix() {
    const eye = this.eye;
    const t = this.target;
    // forward：指向场景（target - eye）
    let fX = t.x - eye.x, fY = t.y - eye.y, fZ = t.z - eye.z;
    const flen = Math.hypot(fX, fY, fZ) || 1;
    fX /= flen; fY /= flen; fZ /= flen;
    // right = normalize(cross(f, up_z))，up_z = (0,0,1)
    let sX = fY, sY = -fX, sZ = 0;          // cross((0,0,1), f) 的等价形式
    const slen = Math.hypot(sX, sY);
    if (slen < 1e-8) {
      // f 与 up 平行（俯视/仰视 90°）→ 退化，回退到 x 轴
      sX = 1; sY = 0; sZ = 0;
    } else {
      sX /= slen; sY /= slen;
    }
    // up = cross(s, f)
    const uX = sY * fZ - sZ * fY;
    const uY = sZ * fX - sX * fZ;
    const uZ = sX * fY - sY * fX;
    // 视图矩阵（列主序存储 m[col*4+row] = M[row][col]）。
    // 行主序 lookAt：
    //   行 0: (s.x, s.y, s.z, -s·eye)
    //   行 1: (u.x, u.y, u.z, -u·eye)
    //   行 2: (-f.x, -f.y, -f.z, f·eye)
    // 转置成列主序存储后，m[0..2] 是行 0 的列 0-2，m[4..6] 是行 1 的列 0-2，
    // 即**交错排列**：
    //   m[0]=s.x, m[1]=u.x, m[2]=-f.x
    //   m[4]=s.y, m[5]=u.y, m[6]=-f.y
    //   m[8]=s.z, m[9]=u.z, m[10]=-f.z
    // 平移列（M[0][3], M[1][3], M[2][3]）：
    //   m[12]=-s·eye, m[13]=-u·eye, m[14]=f·eye
    // （早期版本误把 m[0],m[4],m[8] 填成 (s.x, u.x, -f.x) —— 那是行主序
    //   思维；target=(0,0,0) 时因对称性巧合通过验证，target 一移动
    //   就导致"拖动平移方向与鼠标不一致"的真实 bug。）
    const m = new Float32Array(16);
    m[0] = sX; m[1] = uX; m[2] = -fX; m[3] = 0;
    m[4] = sY; m[5] = uY; m[6] = -fY; m[7] = 0;
    m[8] = sZ; m[9] = uZ; m[10] = -fZ; m[11] = 0;
    m[12] = -(sX * eye.x + sY * eye.y + sZ * eye.z);
    m[13] = -(uX * eye.x + uY * eye.y + uZ * eye.z);
    m[14] = fX * eye.x + fY * eye.y + fZ * eye.z;
    m[15] = 1;
    return m;
  }

  /**
   * 透视投影矩阵（列主序 mat4，WebGPU NDC z∈[0,1]）。
   *
   * @returns {Float32Array} 16 个元素的列主序矩阵
   */
  projectionMatrix() {
    const { fov, near, far } = this;
    const aspect = this.aspect();
    const f = 1 / Math.tan(fov / 2);
    const m = new Float32Array(16);
    m[0] = f / aspect;
    m[5] = f;
    m[10] = far / (near - far);       // WebGPU NDC：z ∈ [0, 1]
    m[11] = -1;
    m[14] = (far * near) / (near - far);
    return m;
  }

  /** 画布宽高比。 */
  aspect() {
    const { w, h } = this._cssSize();
    return Math.max(1, w) / Math.max(1, h);
  }

  /**
   * 画布 CSS 尺寸（带兜底）。
   *
   * 说明：隐藏面板/后台标签页中 clientWidth/clientHeight 可能为 0，
   * 此时回退到 canvas buffer 尺寸（DPR 还原）或窗口尺寸，保证
   * 坐标换算不产生 NaN。
   *
   * @returns {{w: number, h: number}}
   */
  _cssSize() {
    const dpr = window.devicePixelRatio || 1;
    const cw = this.canvas.clientWidth || this.canvas.width / dpr || window.innerWidth || 1024;
    const ch = this.canvas.clientHeight || this.canvas.height / dpr || window.innerHeight || 768;
    return { w: cw, h: ch };
  }

  // ------------------------------------------------------------------
  // 坐标转换（地面平面交互）
  // ------------------------------------------------------------------

  /**
   * 屏幕坐标 → 世界坐标（与 z=planeZ 平面的交点）。
   *
   * 步骤：
   *   1. 屏幕坐标 → NDC；
   *   2. NDC → 相机空间射线（近远平面两点）；
   *   3. 射线与世界平面 z=planeZ 求交。
   *
   * @param {number} sx 屏幕 x（CSS 像素）
   * @param {number} sy 屏幕 y
   * @param {number} [planeZ] 目标平面高度（默认 0）
   * @returns {{x: number, y: number, z: number}} 平面交点
   */
  screenToWorld(sx, sy, planeZ = 0) {
    const { w, h } = this._cssSize();
    // NDC（y 翻转，WebGPU NDC y 向上）
    const ndcX = (sx / w) * 2 - 1;
    const ndcY = 1 - (sy / h) * 2;

    // 相机空间射线（NDC → 相机空间）。
    // 关键：invProj 的结果是裁剪空间齐次坐标，必须先做透视除法
    // （除以 w 分量）才是真正的相机空间坐标 —— 省略该步骤会导致
    // 坐标被 w 缩放（真实 bug：平移尺度测量失真、与相机距离无关）。
    const invProj = invertMat4(this.projectionMatrix());
    const nearClip = applyMat4(invProj, ndcX, ndcY, 0, 1);
    const farClip = applyMat4(invProj, ndcX, ndcY, 1, 1);
    const nearCam = {
      x: nearClip.x / nearClip.w,
      y: nearClip.y / nearClip.w,
      z: nearClip.z / nearClip.w,
    };
    const farCam = {
      x: farClip.x / farClip.w,
      y: farClip.y / farClip.w,
      z: farClip.z / farClip.w,
    };

    // 相机空间 → 世界空间（视图矩阵逆，w=1）
    const invView = invertMat4(this.viewMatrix());
    const nearW = applyMat4(invView, nearCam.x, nearCam.y, nearCam.z, 1);
    const farW = applyMat4(invView, farCam.x, farCam.y, farCam.z, 1);

    // 射线 (origin=nearW, dir=farW-nearW) 与 z=planeZ 平面求交
    const dirX = farW.x - nearW.x;
    const dirY = farW.y - nearW.y;
    const dirZ = farW.z - nearW.z;
    const t = (planeZ - nearW.z) / dirZ;   // nearW.z + t*dirZ = planeZ
    return {
      x: nearW.x + dirX * t,
      y: nearW.y + dirY * t,
      z: planeZ,
    };
  }

  /**
   * 世界坐标 → 屏幕坐标（3D 点投影，供调试）。
   *
   * @param {number} wx
   * @param {number} wy
   * @param {number} wz
   * @returns {{x: number, y: number}}
   */
  worldToScreen(wx, wy, wz = 0) {
    const { w, h } = this._cssSize();
    const clip = applyMat4(
      mulMat4(this.projectionMatrix(), this.viewMatrix()),
      wx, wy, wz, 1,
    );
    if (clip.w <= 0) return { x: -1e9, y: -1e9 };
    const ndcX = clip.x / clip.w;
    const ndcY = clip.y / clip.w;
    return {
      x: ((ndcX + 1) / 2) * w,
      y: ((1 - ndcY) / 2) * h,
    };
  }

  // ------------------------------------------------------------------
  // 相机操作
  // ------------------------------------------------------------------

  /**
   * 旋转视角（拖动距离 → 角度增量）。
   *
   * @param {number} dxPx 屏幕 x 位移（像素）
   * @param {number} dyPx 屏幕 y 位移
   */
  rotate(dxPx, dyPx) {
    // 灵敏度：约 1 像素 = 0.3°（随距离缩放，近处更灵敏）
    const s = 0.005;
    this.theta -= dxPx * s;
    this.phi = clamp(this.phi - dyPx * s, -1.55, 1.55);   // ±88.8°
    this._notify();
  }

  /**
   * 缩放（滚轮或双击）。
   *
   * @param {number} factor 倍率（>1 拉近）
   */
  zoom(factor) {
    this.distance = clamp(this.distance / factor, this.minDistance, this.maxDistance);
    this._notify();
  }

  /**
   * 平移视口（屏幕位移 → 地面平移量）。
   *
   * 实现（CAD"抓取地面"语义）：
   *   1. 计算鼠标从 from 到 to 时，光标下地面点的世界位移 (p2 - p1)；
   *   2. 让该地面点跟随光标到新位置 → target 反向移动同样量：
   *      target -= (p2 - p1)。
   *   效果：鼠标向右拖 → 地面内容"被抓住"一起右移；无论视角/透视
   *   如何，平移方向始终与鼠标一致，且量随缩放自动变化。
   *
   * @param {{x: number, y: number}} from 上一帧鼠标屏幕位置
   * @param {{x: number, y: number}} to 当前鼠标屏幕位置
   */
  pan(from, to) {
    // 两帧鼠标位置的地面交点
    const p1 = this.screenToWorld(from.x, from.y);
    const p2 = this.screenToWorld(to.x, to.y);
    // 光标下地面点跟随鼠标 → target 反向移动
    this.target.x -= (p2.x - p1.x);
    this.target.y -= (p2.y - p1.y);
    this._notify();
  }

  /**
   * 围绕目标缩放（保持屏幕锚点下的世界点不动）。
   *
   * @param {number} factor 倍率（>1 拉近）
   * @param {number} sx 锚点屏幕 x
   * @param {number} sy 锚点屏幕 y
   */
  zoomAt(factor, sx, sy) {
    const before = this.screenToWorld(sx, sy);
    this.zoom(factor);
    const after = this.screenToWorld(sx, sy);
    // 保持锚点世界坐标不变 → 平移目标
    this.target.x += before.x - after.x;
    this.target.y += before.y - after.y;
    this._notify();
  }

  /** 相机初始化（对焦到原点，适度缩放）。 */
  reset() {
    this.target = { x: 0, y: 0, z: 0 };
    this.distance = 120;
    this.theta = Math.PI / 4;
    this.phi = Math.PI / 3.2;
    this._notify();
  }

  // ------------------------------------------------------------------
  // 事件绑定
  // ------------------------------------------------------------------

  _bindEvents() {
    const c = this.canvas;

    c.addEventListener("pointerdown", (e) => {
      this._last = { x: e.clientX, y: e.clientY };
      this._dragging = true;
      // 操作约定（CAD 风格）：
      //   - 右键（button 2）→ 旋转视角
      //   - 左键（button 0）→ 平移视口（裸左键）
      //   - Shift+左键 → 旋转视角（备用）
      //   - Ctrl+左键 → 不处理（交给 main.js 的绘制工具）
      //   - 滚轮 → 缩放
      const shift = e.shiftKey;
      const ctrl = e.ctrlKey;
      if (e.button === 2) {
        this._dragMode = 1;                // 右键：旋转
      } else if (e.button === 0) {
        if (shift) {
          this._dragMode = 1;              // Shift+左键：旋转（备用）
        } else if (ctrl) {
          this._dragMode = 0;              // Ctrl+左键：绘制（不处理）
        } else {
          this._dragMode = 2;              // 裸左键：平移
        }
      } else {
        this._dragMode = 0;
      }
      if (e.button === 2) e.preventDefault();
    });

    window.addEventListener("pointermove", (e) => {
      if (!this._dragging || this._dragMode === 0) return;
      const from = { x: this._last.x, y: this._last.y };
      const dx = e.clientX - from.x;
      const dy = e.clientY - from.y;
      this._last = { x: e.clientX, y: e.clientY };
      if (this._dragMode === 1) {
        this.rotate(dx, dy);
      } else {
        this.pan(from, { x: e.clientX, y: e.clientY });
      }
    });

    window.addEventListener("pointerup", () => {
      this._dragging = false;
      this._dragMode = 0;
    });

    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.001);
      this.zoomAt(factor, e.clientX, e.clientY);
    }, { passive: false });

    window.addEventListener("resize", () => this._notify());
  }

  // ------------------------------------------------------------------
  // 通知
  // ------------------------------------------------------------------

  /** 视图变化 → 标记脏 + 通知订阅者。 */
  _notify() {
    this.dirty = true;
    if (this.onViewChange) this.onViewChange();
  }
}

// =============================================================================
// 小工具：矩阵运算（4x4，列主序 Float32Array）
// =============================================================================

/** 4x4 矩阵乘法（列主序）。 */
function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += a[k * 4 + row] * b[col * 4 + k];
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/** 4x4 矩阵求逆（高斯消元，通用实现）。 */
function invertMat4(m) {
  const out = new Float32Array(16);
  // 扩展矩阵 [m | I]
  const a = new Float32Array(32);
  for (let i = 0; i < 16; i++) {
    a[i] = m[i];
    a[16 + i] = i % 5 === 0 ? 1 : 0;   // 对角单位阵
  }
  // 行变换（列主序矩阵按行访问：row r 的元素在 r, r+4, r+8, r+12）
  for (let col = 0; col < 4; col++) {
    // 选主元
    let pivot = col;
    let best = Math.abs(a[col * 4 + col]);
    for (let r = col + 1; r < 4; r++) {
      const v = Math.abs(a[col * 4 + r]);
      if (v > best) { best = v; pivot = r; }
    }
    if (best < 1e-12) return m;   // 奇异矩阵，原样返回
    if (pivot !== col) {
      for (let c = 0; c < 8; c++) {
        const t = a[c * 4 + col];
        a[c * 4 + col] = a[c * 4 + pivot];
        a[c * 4 + pivot] = t;
      }
    }
    const d = a[col * 4 + col];
    for (let c = 0; c < 8; c++) a[c * 4 + col] /= d;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = a[col * 4 + r];
      if (f === 0) continue;
      for (let c = 0; c < 8; c++) a[c * 4 + r] -= f * a[c * 4 + col];
    }
  }
  for (let i = 0; i < 16; i++) out[i] = a[16 + i];
  return out;
}

/** 矩阵 × 齐次向量（列主序）。 */
function applyMat4(m, x, y, z, w) {
  return {
    x: m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    y: m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    z: m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    w: m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  };
}

/** 数值钳制。 */
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
