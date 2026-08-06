// =============================================================================
// ui.js —— 界面控制逻辑（工具栏、规则编辑器、状态栏）
//
// 职责：
//   - 预设规则下拉框（从后端 /api/presets 拉取）
//   - BS 规则编辑器（出生/存活 0-8 勾选块）+ 自定义 B/S 字符串输入
//   - 衰变规则编辑器（状态数 k、出生/存活、衰变模式）
//   - 播放/单步/清空/随机按钮、速度滑块、画笔工具
//   - 状态栏与错误提示
// =============================================================================

/**
 * UI 控制器。
 *
 * @param {object} opts 依赖注入：
 *   - ws: WSClient 实例
 *   - getCamCenter(): () => {x, y} 相机中心（用于预设定位）
 *   - statusEl: 状态栏元素
 */
export class UI {
  /**
   * @param {{ws: import('./wsClient.js').WSClient, getCamCenter: () => {x: number, y: number}, statusEl: HTMLElement}} opts
   */
  constructor({ ws, getCamCenter, statusEl }) {
    this.ws = ws;
    this.getCamCenter = getCamCenter;
    this.statusEl = statusEl;
    /** @type {object} 当前规则描述（后端格式） */
    this.currentRule = null;
    /** @type {string} 当前规则类型（"bs" | "decay"） */
    this.ruleType = "bs";
    /** @type {boolean} 播放状态（按钮文案同步） */
    this.playing = false;
    /** @type {number} 画笔状态值（绘制用） */
    this.brushState = 1;

    this._cacheEls();
    this._bindToolbar();
    this._bindRuleEditor();
    this._loadPresets();
    this._loadPatterns();
  }

  // ------------------------------------------------------------------
  // DOM 缓存
  // ------------------------------------------------------------------

  _cacheEls() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      btnPlay: $("btn-play"),
      btnStep: $("btn-step"),
      btnClear: $("btn-clear"),
      btnReseed: $("btn-reseed"),
      tps: $("tps"),
      tpsValue: $("tps-value"),
      statCells: $("stat-cells"),
      statTick: $("stat-tick"),
      statFps: $("stat-fps"),
      brushDraw: $("brush-draw"),
      brushEraser: $("brush-eraser"),
      brushSize: $("brush-size"),
      brushState: $("brush-state"),
      btnApplyBoundary: $("btn-apply-boundary"),
      btnClearBoundary: $("btn-clear-boundary"),
      statePicker: $("state-picker"),
      presetSelect: $("preset-select"),
      presetDesc: $("preset-desc"),
      bsEditor: $("bs-editor"),
      decayEditor: $("decay-editor"),
      neighborhoodSelect: $("neighborhood-select"),
      birthBoxes: $("birth-boxes"),
      surviveBoxes: $("survive-boxes"),
      ruleBrief: $("rule-brief"),
      btnApplyRule: $("btn-apply-rule"),
      decayK: $("decay-k"),
      decayKValue: $("decay-k-value"),
      decayBirthBoxes: $("decay-birth-boxes"),
      decaySurviveBoxes: $("decay-survive-boxes"),
      decayMode: $("decay-mode"),
      ruleBriefDecay: $("rule-brief-decay"),
      btnApplyRuleDecay: $("btn-apply-rule-decay"),
      patternSelect: $("pattern-select"),
      patternDesc: $("pattern-desc"),
      btnPlacePattern: $("btn-place-pattern"),
    };
  }

  // ------------------------------------------------------------------
  // 工具栏
  // ------------------------------------------------------------------

  _bindToolbar() {
    const el = this.el;

    // 播放/暂停
    el.btnPlay.addEventListener("click", () => {
      this.playing ? this.ws.pause() : this.ws.play();
    });
    // 单步
    el.btnStep.addEventListener("click", () => this.ws.step());
    // 清空
    el.btnClear.addEventListener("click", () => this.ws.clear());
    // 随机撒播
    el.btnReseed.addEventListener("click", () => this.ws.reseed());

    // 速度滑块
    el.tps.addEventListener("input", () => {
      el.tpsValue.textContent = `${el.tps.value} t/s`;
      this.ws.setTps(Number(el.tps.value));
    });

    // 画笔工具
    el.brushDraw.addEventListener("click", () => this._setBrushMode("draw"));
    el.brushEraser.addEventListener("click", () => this._setBrushMode("erase"));

    // 边界控件
    el.btnApplyBoundary?.addEventListener("click", () => this.applyBoundary());
    el.btnClearBoundary?.addEventListener("click", () => this.clearBoundary());

    // 键盘快捷键
    window.addEventListener("keydown", (e) => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        this.playing ? this.ws.pause() : this.ws.play();
      } else if (e.key === "s" || e.key === "S") {
        this.ws.step();
      }
    });

    // 面板折叠开关
    const toggle = document.getElementById("panel-toggle");
    const panel = document.getElementById("panel");
    if (toggle && panel) {
      toggle.addEventListener("click", () => panel.classList.toggle("hidden"));
    }
  }

  /**
   * 设置画笔模式（切换按钮高亮）。
   *
   * @param {"draw" | "erase"} mode
   */
  _setBrushMode(mode) {
    this.brushMode = mode;
    this.el.brushDraw.classList.toggle("active", mode === "draw");
    this.el.brushEraser.classList.toggle("active", mode === "erase");
  }

  /** 当前画笔是否为擦除模式。 */
  get erasing() {
    return this.brushMode === "erase";
  }

  /** 当前画笔半径（格）。 */
  get brushRadius() {
    return Number(this.el.brushSize.value);
  }

  // ------------------------------------------------------------------
  // 规则编辑器
  // ------------------------------------------------------------------

  /**
   * 从后端拉取预设列表并填充下拉框。
   */
  async _loadPresets() {
    try {
      const res = await fetch("/api/presets");
      const data = await res.json();
      /** @type {Array<{id, name, desc, rule, brief}>} */
      this.presets = data.presets;
      const sel = this.el.presetSelect;
      sel.innerHTML = "";
      for (const p of this.presets) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.brief})`;
        sel.appendChild(opt);
      }
      sel.addEventListener("change", () => this._applyPreset(sel.value));
    } catch (err) {
      this.setStatus(`Failed to load presets: ${err.message}`, "error");
    }
  }

  /**
   * 应用一个预设规则（发送到后端并更新编辑器显示）。
   *
   * @param {string} presetId
   */
  _applyPreset(presetId) {
    const p = this.presets.find((x) => x.id === presetId);
    if (!p) return;
    this.el.presetDesc.textContent = p.desc || "";
    this.ws.setRule(p.rule);
    this._syncRuleEditor(p.rule);
  }

  /**
   * 同步规则编辑器显示（根据规则类型切换 BS/衰变编辑区）。
   *
   * @param {object} rule 后端规则描述
   */
  _syncRuleEditor(rule) {
    this.currentRule = rule;
    this.ruleType = rule.rule_type;
    const showBS = rule.rule_type === "bs";
    this.el.bsEditor.hidden = !showBS;
    this.el.decayEditor.hidden = showBS;
    if (showBS) {
      // 邻居类型下拉框（默认 3D 26 邻居）
      const nb = rule.neighborhood || "moore26";
      if (this.el.neighborhoodSelect) {
        this.el.neighborhoodSelect.value = nb;
      }
      this._buildChips(this.el.birthBoxes, rule.birth || [5], "birth", nb);
      this._buildChips(this.el.surviveBoxes, rule.survive || [6, 7, 8], "survive", nb);
      this._updateRuleBrief();
      this._buildStatePicker(1);
    } else {
      this._buildChips(this.el.decayBirthBoxes, rule.birth || [2], "decay-birth");
      this._buildChips(this.el.decaySurviveBoxes, rule.survive || [], "decay-survive");
      this.el.decayK.value = rule.k || 3;
      this.el.decayKValue.textContent = String(rule.k || 3);
      this.el.decayMode.value = rule.decay_mode || "recycle";
      this._updateDecayBrief();
      this._buildStatePicker(rule.k || 3);
    }
  }

  /**
   * 构建 0-N 的勾选块（出生/存活选择）。
   *
   * @param {HTMLElement} container 容器
   * @param {number[]} selected 已选中的值
   * @param {string} kind 用途标识
   * @param {string} [neighborhood] 邻居类型（决定勾选块范围）
   */
  _buildChips(container, selected, kind, neighborhood = "moore26") {
    container.innerHTML = "";
    const sel = new Set(selected);
    // 勾选块范围：按邻居类型（26/18/6/8）；衰变规则固定 0-8
    const max = kind.startsWith("decay")
      ? 8
      : { moore26: 26, moore18: 18, moore6: 6, moore8: 8 }[neighborhood] || 26;
    for (let v = 0; v <= max; v++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip" + (sel.has(v) ? " on" : "");
      btn.textContent = String(v);
      btn.addEventListener("click", () => {
        btn.classList.toggle("on");
        // 实时更新规则预览（不发送，等"应用"）
        if (kind.startsWith("birth")) this._updateRuleBrief();
        else if (kind.startsWith("survive")) this._updateRuleBrief();
        else if (kind === "decay-birth" || kind === "decay-survive") this._updateDecayBrief();
      });
      container.appendChild(btn);
    }
  }

  /** 从勾选块读取当前选中的值集合。 */
  _readChips(container) {
    const vals = [];
    for (const btn of container.children) {
      if (btn.classList.contains("on")) vals.push(Number(btn.textContent));
    }
    return vals;
  }

  /** 更新 BS 规则简述（Bxxx/Sxxx）。 */
  _updateRuleBrief() {
    const b = this._readChips(this.el.birthBoxes).join("") || "none";
    const s = this._readChips(this.el.surviveBoxes).join("") || "none";
    this.el.ruleBrief.textContent = `B${b}/S${s}`;
  }

  /** 更新衰变规则简述。 */
  _updateDecayBrief() {
    const k = Number(this.el.decayK.value);
    const b = this._readChips(this.el.decayBirthBoxes).join("") || "none";
    const s = this._readChips(this.el.decaySurviveBoxes).join("") || "none";
    this.el.ruleBriefDecay.textContent =
      `Decay k=${k} B${b}/S${s} (${this.el.decayMode.value})`;
  }

  /** 绑定规则应用按钮与衰变编辑器控件。 */
  _bindRuleEditor() {
    this.el.btnApplyRule.addEventListener("click", () => {
      const neighborhood = this.el.neighborhoodSelect?.value || "moore26";
      // 邻居类型变化时重建勾选块（范围 0-26/18/6/8）
      this._buildChips(this.el.birthBoxes, this._readChips(this.el.birthBoxes), "birth", neighborhood);
      this._buildChips(this.el.surviveBoxes, this._readChips(this.el.surviveBoxes), "survive", neighborhood);
      this.ws.setRule({
        rule_type: "bs",
        birth: this._readChips(this.el.birthBoxes),
        survive: this._readChips(this.el.surviveBoxes),
        neighborhood,
      });
    });
    // 邻居类型变化 → 实时重建勾选块
    this.el.neighborhoodSelect?.addEventListener("change", () => {
      const nb = this.el.neighborhoodSelect.value;
      this._buildChips(this.el.birthBoxes, this._readChips(this.el.birthBoxes), "birth", nb);
      this._buildChips(this.el.surviveBoxes, this._readChips(this.el.surviveBoxes), "survive", nb);
      this._updateRuleBrief();
    });
    this.el.btnApplyRuleDecay.addEventListener("click", () => {
      this.ws.setRule({
        rule_type: "decay",
        k: Number(this.el.decayK.value),
        birth: this._readChips(this.el.decayBirthBoxes),
        survive: this._readChips(this.el.decaySurviveBoxes),
        decay_mode: this.el.decayMode.value,
      });
    });
    // k 滑块与衰变模式变化 → 实时更新简述
    this.el.decayK.addEventListener("input", () => {
      this.el.decayKValue.textContent = this.el.decayK.value;
      this._updateDecayBrief();
    });
    this.el.decayMode.addEventListener("change", () => this._updateDecayBrief());
  }

  // ------------------------------------------------------------------
  // 状态选择器（多状态规则）
  // ------------------------------------------------------------------

  /**
   * 构建画笔状态选择（1..k-1）。
   *
   * @param {number} k 状态总数
   */
  _buildStatePicker(k) {
    const el = this.el;
    const n = Math.max(1, k - 1);
    el.statePicker.hidden = n <= 1;
    el.brushState.innerHTML = "";
    for (let s = 1; s <= n; s++) {
      const opt = document.createElement("option");
      opt.value = String(s);
      opt.textContent = `状态 ${s}`;
      el.brushState.appendChild(opt);
    }
    if (this.brushState > n) this.brushState = 1;
    el.brushState.value = String(this.brushState);
    el.brushState.addEventListener("change", () => {
      this.brushState = Number(el.brushState.value);
    });
  }

  /** 当前绘制状态值。 */
  get drawState() {
    return this.erasing ? 0 : this.brushState;
  }

  // ------------------------------------------------------------------
  // 导航/绘制模式
  // ------------------------------------------------------------------

  /**
   * 同步模式按钮状态。
   *
   * @param {"nav" | "draw"} mode
   */
  setMode(mode) {
    this.mode = mode;
    const btn = this.el.modeDraw || document.getElementById("mode-draw");
    if (btn) btn.classList.toggle("active", mode === "draw");
  }

  // ------------------------------------------------------------------
  // 世界边界（3D 盒）
  // ------------------------------------------------------------------

  /** 当前绘制层（z 坐标）。 */
  get drawLayer() {
    const el = document.getElementById("layer-select");
    const v = parseInt(el?.value, 10);
    return Number.isFinite(v) ? v : 0;
  }

  /**
   * 应用世界边界（从 UI 输入读取，发送到后端）。
   */
  applyBoundary() {
    const v = (id) => {
      const el = document.getElementById(id);
      const val = parseInt(el?.value, 10);
      return Number.isFinite(val) ? val : 0;
    };
    const x0 = v("boundary-x0"), y0 = v("boundary-y0"), z0 = v("boundary-z0");
    const x1 = v("boundary-x1"), y1 = v("boundary-y1"), z1 = v("boundary-z1");
    this.ws.setBoundary([x0, y0, z0, x1, y1, z1]);
    this.setStatus(`Boundary set: [${x0},${y0},${z0}] - [${x1},${y1},${z1}]`, "ok");
  }

  /**
   * 清除世界边界（恢复无限世界）。
   */
  clearBoundary() {
    this.ws.setBoundary(null);
    this.setStatus("Boundary cleared (infinite space)", "ok");
  }

  // ------------------------------------------------------------------
  // 图案库
  // ------------------------------------------------------------------

  /**
   * 从后端拉取图案列表并填充下拉框。
   */
  async _loadPatterns() {
    try {
      const res = await fetch("/api/patterns");
      const data = await res.json();
      /** @type {Array<{id, name, desc, kind}>} */
      this.patterns = data.patterns;
      const sel = this.el.patternSelect;
      sel.innerHTML = "";
      for (const p of this.patterns) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = `${p.name}${p.kind === "3d" ? " (3D)" : ""}`;
        sel.appendChild(opt);
      }
      sel.addEventListener("change", () => {
        const p = this.patterns.find((x) => x.id === sel.value);
        if (p) this.el.patternDesc.textContent = p.desc || "";
      });
      // 触发一次初始描述
      sel.dispatchEvent(new Event("change"));
      // 放置按钮：放置到相机中心（z 取当前绘制层）
      this.el.btnPlacePattern.addEventListener("click", () => {
        const p = this.patterns.find((x) => x.id === sel.value);
        if (!p) return;
        const c = this.getCamCenter();
        this.ws.placePattern(p.id, c.x, c.y, this.drawLayer);
        this.setStatus(`Placed structure: ${p.name}`, "ok");
      });
    } catch (err) {
      this.setStatus(`Failed to load structures: ${err.message}`, "error");
    }
  }

  // ------------------------------------------------------------------
  // 状态栏 / 统计
  // ------------------------------------------------------------------

  /**
   * 设置状态栏文本与样式。
   *
   * @param {string} text
   * @param {"info" | "ok" | "error"} kind
   */
  setStatus(text, kind = "info") {
    this.statusEl.textContent = text;
    this.statusEl.className = "status" + (kind === "error" ? " error" : kind === "ok" ? " ok" : "");
  }

  /**
   * 更新统计显示。
   *
   * @param {object} stats {cells, tick, playing}
   */
  updateStats(stats) {
    this.el.statCells.textContent = `Particles: ${stats.cells.toLocaleString()}`;
    this.el.statTick.textContent = `tick: ${stats.tick.toLocaleString()}`;
    if (stats.playing !== undefined) this._setPlaying(stats.playing);
  }

  /**
   * 更新 FPS 显示。
   *
   * @param {number} fps
   */
  updateFps(fps) {
    this.el.statFps.textContent = `fps: ${fps.toFixed(0)}`;
  }

  /**
   * 同步播放按钮状态。
   *
   * @param {boolean} playing
   */
  _setPlaying(playing) {
    this.playing = playing;
    this.el.btnPlay.textContent = playing ? "⏸ Pause" : "▶ Run";
    this.el.btnPlay.classList.toggle("primary", !playing);
  }

  /**
   * 应用规则成功回调（更新编辑器显示）。
   *
   * @param {object} rule
   * @param {string} brief
   */
  onRuleAck(rule, brief) {
    this._syncRuleEditor(rule);
    this.setStatus(`Rule applied: ${brief}`, "ok");
  }
}
