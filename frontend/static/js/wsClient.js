// =============================================================================
// wsClient.js —— WebSocket 客户端 + 前端稀疏细胞存储（3D）
//
// 职责：
//   1. 维护与后端 /ws 的 WebSocket 连接（自动重连）；
//   2. 接收后端推送的 diff，更新前端稀疏细胞存储；
//   3. 把最新细胞数据交给渲染器（构建实例缓冲）。
//
// CellStore 数据结构（借鉴后端引擎的"稀疏数组"设计，3D 版）：
//   - coordsX/coordsY/coordsZ/states：平行数组，只存状态 != 0 的细胞；
//   - keyMap：Map<key, slotIdx>，坐标 → 数组槽位，O(1) 查询/修改；
//   - 删除用"尾部交换 + size 递减"（O(1)/个），槽位空洞定期压缩。
//   - key 编码：x·2^42 + y·2^21 + z + 2^20（与后端 pack_keys 一致）。
// =============================================================================

/** 每帧渲染的最大细胞数（与渲染器 MAX_POINTS 一致）。 */
export const MAX_RENDER = 65536;

// =============================================================================
// 前端稀疏细胞存储（3D）
// =============================================================================

/**
 * 前端稀疏细胞存储（平行数组 + key 索引）。
 *
 * 坐标语义：
 *   - 存储数组保存世界坐标（3D），keyMap 用 key 编码做索引；
 *   - 相机"浮动原点"在 3D 版中不需要（double 精度足够），
 *     坐标始终为绝对世界坐标。
 *
 * 操作复杂度：
 *   - 查询/更新已存在细胞：O(1)（keyMap 直接索引）
 *   - 新增：O(1)（数组尾部追加）
 *   - 删除：均摊 O(1)（尾部交换填充空洞）
 *   - 渲染数据重建：O(N)
 */
export class CellStore {
  constructor() {
    /** @type {Float64Array} x 坐标（平行数组） */
    this.coordsX = new Float64Array(1 << 12);
    /** @type {Float64Array} y 坐标 */
    this.coordsY = new Float64Array(1 << 12);
    /** @type {Float64Array} z 坐标 */
    this.coordsZ = new Float64Array(1 << 12);
    /** @type {Uint8Array} 状态 */
    this.states = new Uint8Array(1 << 12);
    /** @type {Map<number, number>} 坐标 key → 数组槽位 */
    this.keyMap = new Map();
    /** @type {number} 当前有效细胞数（数组前 size 个槽位有效） */
    this.size = 0;
    /** @type {number} 空洞计数（删除后未压缩的槽位数） */
    this._holes = 0;
    /** @type {number} 数据版本号：applyDiff/clear 时递增。
     *  渲染循环据此判断是否需要重建实例缓冲（增量更新，避免每帧全量重建） */
    this.dirtyVersion = 0;
  }

  /** 当前细胞总数。 */
  get count() {
    return this.size;
  }

  /** 3D 坐标 → key（与后端 pack_keys 一致：x·2^42 + y·2^21 + z + 2^20）。 */
  _packKey(x, y, z) {
    return x * 4398046511104 + y * 2097152 + z + 1048576;
  }

  /**
   * 更新或新增一个细胞。
   *
   * @param {number} x 世界坐标 x
   * @param {number} y 世界坐标 y
   * @param {number} z 世界坐标 z
   * @param {number} state 新状态（0 = 删除）
   */
  setCell(x, y, z, state) {
    const key = this._packKey(x, y, z);
    const idx = this.keyMap.get(key);
    if (idx !== undefined) {
      if (state === 0) {
        this._removeAt(idx, key);
      } else {
        this.states[idx] = state;
      }
    } else if (state !== 0) {
      this._append(x, y, z, state);
    }
  }

  /**
   * 批量应用一个 diff。
   *
   * @param {Array<[number, number, number, number, number]>} cells diff 列表
   *        （[x, y, z, oldState, newState]）
   */
  applyDiff(cells) {
    // 先收集删除（diff 中 new=0 的项），再统一删除，避免逐个删除时
    // 尾部交换影响尚未处理的 keyMap 位置
    const toRemoveKeys = [];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const key = this._packKey(c[0], c[1], c[2]);
      const idx = this.keyMap.get(key);
      if (c[4] === 0) {
        if (idx !== undefined) toRemoveKeys.push(key);
      } else {
        if (idx !== undefined) {
          this.states[idx] = c[4];
        } else {
          this._append(c[0], c[1], c[2], c[4]);
        }
      }
    }
    // 批量删除（尾部交换）。
    // 关键：不能缓存删除前的 idx —— _removeAt 的尾部交换会改变
    // 后续细胞的位置，用旧 idx 删除会错位（残留幽灵细胞）。
    // 必须每删一个都重新查询 keyMap 的最新位置。
    for (let i = 0; i < toRemoveKeys.length; i++) {
      const key = toRemoveKeys[i];
      const idx = this.keyMap.get(key);
      if (idx !== undefined) {
        this._removeAt(idx, key);
      }
    }
    // 空洞过多时压缩数组
    if (this._holes > this.size / 4) {
      this._compact();
    }
    this.dirtyVersion++;   // 数据已变化 → 通知渲染循环重建
  }

  /** 清空全部细胞。 */
  clear() {
    this.size = 0;
    this._holes = 0;
    this.keyMap.clear();
    this.dirtyVersion++;
  }

  /**
   * 遍历所有活细胞（用于渲染数据构建）。
   *
   * @param {(x: number, y: number, z: number, state: number) => void} fn 回调
   */
  forEach(fn) {
    for (let i = 0; i < this.size; i++) {
      fn(this.coordsX[i], this.coordsY[i], this.coordsZ[i], this.states[i]);
    }
  }

  // ------------------------------------------------------------------
  // 内部
  // ------------------------------------------------------------------

  /** 追加细胞（尾部）。 */
  _append(x, y, z, state) {
    if (this.size >= this.coordsX.length) this._grow();
    this.coordsX[this.size] = x;
    this.coordsY[this.size] = y;
    this.coordsZ[this.size] = z;
    this.states[this.size] = state;
    this.keyMap.set(this._packKey(x, y, z), this.size);
    this.size++;
  }

  /** 按槽位删除（尾部交换 + size 递减，O(1)）。 */
  _removeAt(idx, key) {
    const last = this.size - 1;
    if (idx !== last) {
      // 尾部细胞换到被删位置
      this.coordsX[idx] = this.coordsX[last];
      this.coordsY[idx] = this.coordsY[last];
      this.coordsZ[idx] = this.coordsZ[last];
      this.states[idx] = this.states[last];
      this.keyMap.set(this._packKey(this.coordsX[idx], this.coordsY[idx], this.coordsZ[idx]), idx);
    }
    this.size--;
    this.keyMap.delete(key);
    this._holes++;
  }

  /** 压缩：去掉尾部空洞区，重建 keyMap。 */
  _compact() {
    // 把有效细胞前移（原地过滤）
    let w = 0;
    for (let r = 0; r < this.size; r++) {
      this.coordsX[w] = this.coordsX[r];
      this.coordsY[w] = this.coordsY[r];
      this.coordsZ[w] = this.coordsZ[r];
      this.states[w] = this.states[r];
      w++;
    }
    // 重建 keyMap（此时所有有效细胞都在 [0, size) 内）
    this.keyMap.clear();
    for (let i = 0; i < w; i++) {
      this.keyMap.set(this._packKey(this.coordsX[i], this.coordsY[i], this.coordsZ[i]), i);
    }
    this.size = w;
    this._holes = 0;
  }

  /** 容量扩充（2 倍）。 */
  _grow() {
    const newLen = this.coordsX.length * 2;
    this.coordsX = this._growArray(this.coordsX, newLen);
    this.coordsY = this._growArray(this.coordsY, newLen);
    this.coordsZ = this._growArray(this.coordsZ, newLen);
    this.states = this._growArray(this.states, newLen);
  }

  /** 数组扩容（内容复制到新数组）。 */
  _growArray(arr, newLen) {
    const out = new (arr.constructor)(newLen);
    out.set(arr);
    return out;
  }
}

// =============================================================================
// WebSocket 客户端
// =============================================================================

/**
 * 元胞自动机 WebSocket 客户端。
 *
 * @param {CellStore} store 前端细胞存储
 * @param {object} callbacks 回调集合：
 *   - onInit(rule, brief, stats) 收到初始快照（规则变更/清空后）
 *   - onStats(stats)             统计信息
 *   - onPaused(reason, message)  后端暂停（溢出等）
 *   - onError(message)           错误提示
 *   - onStatusChange(connected)  连接状态变化
 *   - onDiff()                   diff 已应用
 */
export class WSClient {
  /**
   * @param {CellStore} store
   * @param {object} callbacks
   */
  constructor(store, callbacks) {
    this.store = store;
    this.cb = callbacks;
    /** @type {WebSocket | null} */
    this.ws = null;
    /** @type {boolean} 是否已连接 */
    this.connected = false;
    /** @type {number} 自动重连定时器 */
    this._reconnectTimer = null;
  }

  /** 建立连接（自动重连）。 */
  connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(`${proto}//${location.host}/ws`);
    this.ws.onopen = () => {
      this.connected = true;
      this.cb.onStatusChange?.(true);
      // 请求初始快照
      this.send({ type: "init" });
    };
    this.ws.onmessage = (ev) => this._onMessage(JSON.parse(ev.data));
    this.ws.onclose = () => {
      this.connected = false;
      this.cb.onStatusChange?.(false);
      // 2 秒后重连
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = setTimeout(() => this.connect(), 2000);
    };
    this.ws.onerror = () => this.ws?.close();
  }

  /**
   * 发送请求消息。
   *
   * @param {object} msg 消息对象
   */
  send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  // ------------------------------------------------------------------
  // 协议命令（供 UI 调用）
  // ------------------------------------------------------------------

  /** 开始/暂停自动演化。 */
  play() { this.send({ type: "play" }); }
  pause() { this.send({ type: "pause" }); }

  /** 单步演化。 */
  step() { this.send({ type: "step" }); }

  /** 清空全部细胞。 */
  clear() { this.send({ type: "clear" }); }

  /** 随机撒播。 */
  reseed() { this.send({ type: "reseed" }); }

  /**
   * 批量设置细胞（绘制/擦除，3D 坐标）。
   *
   * @param {Array<[number, number, number]>} cells 坐标列表
   * @param {number} state 状态（0 = 擦除）
   */
  setCells(cells, state) {
    this.send({ type: "set_cells", cells, state });
  }

  /** 设置规则（rule 为后端规则的 JSON 描述）。 */
  setRule(rule) {
    this.send({ type: "set_rule", rule });
  }

  /** 设置演化速度。 */
  setTps(tps) {
    this.send({ type: "set_tps", tps });
  }

  /**
   * 设置世界边界（有限 3D 盒；null = 无限）。
   *
   * @param {null | [number, number, number, number, number, number]} boundary
   *        [min_x, min_y, min_z, max_x, max_y, max_z]
   */
  setBoundary(boundary) {
    this.send({ type: "set_boundary", boundary });
  }

  /**
   * 放置图案到指定位置。
   *
   * @param {string} patternId 图案 id（来自 /api/patterns）
   * @param {number} x 放置中心 x
   * @param {number} y 放置中心 y
   * @param {number} z 放置中心 z（层）
   */
  placePattern(patternId, x, y, z = 0) {
    this.send({ type: "place_pattern", pattern: patternId, x, y, z });
  }

  // ------------------------------------------------------------------
  // 消息处理
  // ------------------------------------------------------------------

  /**
   * 处理一条服务器推送消息。
   *
   * @param {object} msg 消息对象
   */
  _onMessage(msg) {
    switch (msg.type) {
      case "init": {
        // 初始快照：重建存储
        this.store.clear();
        const cells = msg.cells || [];
        for (let i = 0; i < cells.length; i++) {
          const c = cells[i];
          this.store.setCell(c[0], c[1], c[2], c[3]);
        }
        this.cb.onInit?.(msg.rule, msg.brief, msg.stats);
        this.cb.onStats?.(msg.stats);
        break;
      }
      case "diff":
      case "draw_diff": {
        // 增量更新（演化 diff 与绘制 diff 同样处理）
        this.store.applyDiff(msg.cells);
        this.cb.onStats?.(msg.stats);
        this.cb.onDiff?.(msg.cells);
        break;
      }
      case "stats":
        this.cb.onStats?.(msg.stats);
        break;
      case "paused":
        this.cb.onPaused?.(msg.reason, msg.message);
        break;
      case "error":
        this.cb.onError?.(msg.message);
        break;
      case "rule_ack":
        this.cb.onRuleAck?.(msg.rule, msg.brief);
        break;
      case "clear_ack":
        this.cb.onClear?.();
        break;
      case "status":
        this.cb.onStatus?.(msg.playing);
        break;
      default:
        break;
    }
  }
}
