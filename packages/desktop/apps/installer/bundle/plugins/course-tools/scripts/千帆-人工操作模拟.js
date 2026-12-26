/**
 * 小红书千帆 · 人工操作模拟脚本
 * 注入全局名：window.__human
 *
 * 用途：给千帆页面脚本提供接近人工的节奏与动作——随机等待、平滑滚动、鼠标移入移出、
 *       分块粘贴/逐字输入、风控验证检测、提交前浏览页面、多册间隔随机值。
 * 用法：整段作为 browser.evaluate 的 script 注入一次，规格列表/规格表格脚本会自动调用；
 *       也可在页面上下文单独调用（全部 async）：
 *   await window.__human.sleep(800)                  // 固定等待
 *   window.__human.jitter(600)                       // 600ms 上下浮动 ±35%
 *   await window.__human.moveTo(el)                  // 平滑滚动到元素并把鼠标移入
 *   await window.__human.moveAway(el)                // 鼠标移出到页面空白处
 *   await window.__human.pasteTo(el, '文本')         // 移入、点击、分块输入（短文本可 {mode:'type'} 逐字）
 *   await window.__human.write(el, '文本')           // pasteTo + change/blur + 移出
 *   await window.__human.browse({steps:4})           // 上下滚动浏览，返回 {captcha,y}
 *   window.__human.captcha()                         // {yes, text}：是否出现滑动拼图/人机验证
 *   window.__human.volumeGapMs()                     // 多册之间的随机间隔（180000~300000ms）
 *   window.__human.submitWaitMs()                    // 提交前停留（60000~120000ms）
 */
window.__human = {
  // 默认倍率：填表时实测 0.15 刚好，再放慢 50% → 0.225（需要更快/更慢时改这里）
  rate: 0.225,
  blankFocusRate: 0.25,
  rnd: function (a, b) { return a + Math.random() * (b - a); },
  int: function (a, b) { return Math.floor(this.rnd(a, b + 1)); },
  sleep: function (ms) { return new Promise(r => setTimeout(r, Math.max(0, ms * this.rate))); },
  jitter: function (ms, ratio) {
    ratio = ratio == null ? 0.35 : ratio;
    return Math.round(ms * this.rnd(1 - ratio, 1 + ratio));
  },

  /** 检测可见的滑动拼图 / 人机验证弹层；captchaTtl 内复用上次结果，避免逐字段全页扫描（force=true 强制重扫） */
  captcha: function (force) {
    const now = Date.now();
    if (!force && this._captchaCache && now - this._captchaCache.at < this.captchaTtl) return this._captchaCache.res;
    const res = this._captchaScan();
    this._captchaCache = { at: now, res: res };
    return res;
  },
  captchaTtl: 400,

  _captchaScan: function () {
    const boxSel = '[class*=captcha],[id*=captcha],[class*=slider-verify],[class*=verify-slider],[class*=slider-check],[class*=puzzle]';
    const box = [...document.querySelectorAll(boxSel)].find(e => {
      const r = e.getBoundingClientRect();
      return e.offsetParent && r.width > 40 && r.height > 20;
    });
    const txt = [...document.querySelectorAll('body *')].find(e => {
      if (!e.offsetParent || e.children.length > 2) return false;
      const t = (e.innerText || '').trim();
      return t.length > 0 && t.length <= 40 && /(滑动拼图|拖动滑块|向右滑动|请拖动|安全验证|人机验证|请完成验证|验证码|captcha)/i.test(t);
    });
    const hit = box || txt;
    if (!hit) return { yes: false };
    return { yes: true, text: ((hit.innerText || hit.className || '') + '').replace(/\s+/g, ' ').slice(0, 80) };
  },

  /** 把鼠标移入元素（多次 mousemove，带随机停顿）；元素不在视口内才平滑滚动 */
  moveTo: async function (el) {
    if (!el) return false;
    const r0 = el.getBoundingClientRect();
    if (r0.top < 0 || r0.bottom > window.innerHeight || r0.left < 0 || r0.right > window.innerWidth) {
      const sc = document.scrollingElement || document.documentElement;
      const top = window.scrollY + r0.top - (window.innerHeight - r0.height) / 2;
      await this.smoothScroll(sc, top);
      await this.sleep(this.int(120, 300));
    }
    const r = el.getBoundingClientRect();
    const n = this.int(2, 4);
    for (let i = 0; i < n; i++) {
      const x = r.left + r.width * this.rnd(0.25, 0.75);
      const y = r.top + r.height * this.rnd(0.3, 0.7);
      const ev = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
      el.dispatchEvent(new MouseEvent('mouseover', ev));
      el.dispatchEvent(new MouseEvent('mousemove', ev));
      await this.sleep(this.int(40, 120));
    }
    return true;
  },

  /** 鼠标移出到页面空白处 */
  moveAway: async function (el) {
    const x = this.int(60, Math.max(120, window.innerWidth - 80));
    const y = this.int(40, 200);
    document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, view: window, clientX: x, clientY: y }));
    if (el) {
      el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, view: window, clientX: x, clientY: y }));
      el.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, view: window, clientX: x, clientY: y }));
    }
    await this.sleep(this.int(120, 360));
  },

  /** 用原生 setter 写值并派发 input 事件（一次性写入，不走逐字模拟） */
  setValue: function (el, v) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },

  /** 把焦点从当前元素松开到 body */
  blurActive: function () {
    const a = document.activeElement;
    if (a && a !== document.body && a.blur) a.blur();
  },

  _append: function (el, chunk, append) {
    let ok = false;
    const full = append ? (el.value || '') + chunk : chunk;
    try { ok = document.execCommand('insertText', false, chunk); } catch (e) { ok = false; }
    if (!append && ok && el.value === chunk) return true;
    if (append && ok && el.value === full) return true;
    this.setValue(el, full);
    return false;
  },

  /** 移入 + 点击 + 选中 + 分块粘贴（或短文本逐字输入），不 blur */
  pasteTo: async function (el, v, opts) {
    opts = opts || {};
    if (!el) return false;
    v = String(v);
    await this.moveTo(el);
    if (opts.click !== false) el.click();
    el.focus();
    await this.sleep(this.int(90, 280));
    if (el.select) el.select();
    else if (el.setSelectionRange) el.setSelectionRange(0, (el.value || '').length);
    await this.sleep(this.int(60, 180));
    if (opts.mode === 'type' || v.length <= 48) {
      for (const ch of v) {
        this._append(el, ch, true);
        await this.sleep(this.int(35, 110));
      }
    } else {
      let i = 0;
      while (i < v.length) {
        const chunk = v.slice(i, i + this.int(2, 6));
        i += chunk.length;
        this._append(el, chunk, true);
        await this.sleep(this.int(30, 95));
      }
    }
    // 分块输入偶发丢字符（如空格被组件吞掉）时，整段重写兜底
    if (el.value !== v) {
      this.setValue(el, v);
      await this.sleep(this.int(60, 140));
    }
    await this.sleep(this.int(60, 160));
    return el.value === v;
  },

  /** 离参考元素最近的若干文本类输入框（按中心点距离排序；排除单选/复选等可改变状态控件） */
  nearInputs: function (el, n) {
    const BAD = /^(radio|checkbox|file|submit|button|image|reset|range|color|hidden)$/i;
    const ins = [...document.querySelectorAll('input, textarea')].filter(e => e !== el && e.offsetParent && e.type !== 'hidden' && !BAD.test(e.type || '') && !e.disabled && !e.readOnly);
    if (!el || !el.getBoundingClientRect) return ins.slice(0, n || 6);
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const dist = e => {
      const b = e.getBoundingClientRect();
      const dx = b.left + b.width / 2 - cx, dy = b.top + b.height / 2 - cy;
      return dx * dx + dy * dy;
    };
    return ins.sort((a, b) => dist(a) - dist(b)).slice(0, n || 6);
  },

  /** 随机把焦点松开到附近空白处（只用 mousemove + blur，不点可交互元素）；不加等待 */
  focusBlank: function (ref) {
    const BLOCK = 'a, button, label, input, textarea, select, summary, [role="button"], [role="link"], [onclick], [tabindex]:not([tabindex="-1"]), [class*="btn"], [class*="Btn"], [class*="link"], [class*="Link"], [class*="clickable"], [class*="pointer"], header, nav, aside, footer, [class*="header"], [class*="nav"], [class*="menu"], [class*="tab"], [class*="sidebar"], [class*="dropdown"], [class*="tooltip"]';
    const safe = e => {
      if (!e || !e.offsetParent) return false;
      if (e.closest(BLOCK)) return false;
      const cs = getComputedStyle(e);
      if (cs.cursor === 'pointer') return false;
      const r = e.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
    };
    const rr = ref && ref.getBoundingClientRect ? ref.getBoundingClientRect() : null;
    const cx = rr ? rr.left + rr.width / 2 : window.innerWidth / 2;
    const cy = rr ? rr.top + rr.height / 2 : window.innerHeight / 2;
    for (let i = 0; i < 30; i++) {
      // 围绕参考元素附近取点，偶尔放宽到整屏
      const span = i < 24 ? 140 : window.innerWidth;
      const x = Math.min(window.innerWidth - 4, Math.max(4, Math.round(cx + this.rnd(-span, span))));
      const y = Math.min(window.innerHeight - 4, Math.max(4, Math.round(cy + this.rnd(-span * 0.6, span * 0.6))));
      const el = document.elementFromPoint(x, y);
      if (el && safe(el)) {
        el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
        this.blurActive();
        return true;
      }
    }
    this.blurActive();
    return false;
  },

  /** 随机把焦点落到附近输入框或附近空白处（不加等待） */
  focusElsewhere: function (el) {
    const near = this.nearInputs(el, 6);
    if (near.length && Math.random() < 0.5) {
      near[Math.floor(Math.random() * near.length)].focus();
      return true;
    }
    return this.focusBlank(el);
  },

  /** 触发 change/blur 并把鼠标移出；有时把焦点松开到页面空白处一下 */
  /** 平滑滚动容器到目标位置：线性插值 + 轻微随机抖动（时长随机，rate 缩放）；不加额外等待 */
  smoothScroll: async function (el, to, opts) {
    opts = opts || {};
    if (!el) return false;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    to = Math.max(0, Math.min(Math.round(to), max));
    const from = el.scrollTop;
    if (Math.abs(to - from) < 1) return true;
    const dur = Math.max(80, (opts.duration || this.int(420, 820)) * this.rate);
    const t0 = performance.now();
    const jitterAmp = opts.jitter == null ? 2 : opts.jitter;
    return new Promise(resolve => {
      const step = () => {
        const t = Math.min(1, (performance.now() - t0) / dur);
        const pos = from + (to - from) * t + (t < 1 ? this.rnd(-jitterAmp, jitterAmp) : 0);
        el.scrollTop = Math.round(pos);
        if (t < 1) setTimeout(step, 16);
        else { el.scrollTop = to; resolve(true); }
      };
      step();
    });
  },

  /** 不等待的随机焦点散开：立刻落到附近空白，或稍后（170ms）落到附近输入框（期间已开始填下一格则跳过） */
  nudgeFocus: function (el) {
    if (Math.random() >= this.blankFocusRate) return;
    if (Math.random() < 0.5) this.focusBlank(el);
    else this.scheduleFocusElsewhere(el);
  },

  /** 不等待的随机失焦（后台 170ms 后执行；期间若已有别的输入框被激活则跳过） */
  scheduleFocusElsewhere: function (el) {
    setTimeout(() => {
      const a = document.activeElement;
      if (a && a !== document.body) return;
      this.focusElsewhere(el);
    }, 170);
  },

  finish: async function (el) {
    if (el) {
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      el.blur();
    }
    // 随机再把焦点散到附近输入框/附近空白处，后台执行不加等待
    if (Math.random() < this.blankFocusRate) this.scheduleFocusElsewhere(el);
    await this.moveAway(el);
  },

  /** 开始监听页面提示条（toast），把新出现的文本记进 _toasts */
  watchToasts: function () {
    if (this._toastMo) return;
    this._toasts = [];
    const SEL = '[class*="message"],[class*="Message"],[class*="toast"],[class*="Toast"],[class*="notice"],[class*="alert"],[class*="Alert"],[role="alert"]';
    const grab = () => {
      const seen = new Set();
      for (const e of document.querySelectorAll(SEL)) {
        const t = (e.innerText || '').trim();
        if (!t || !e.offsetParent || seen.has(t)) continue;
        seen.add(t);
        const last = this._toasts[this._toasts.length - 1];
        if (!last || last.t !== t) this._toasts.push({ t: t.slice(0, 120), at: Date.now() });
      }
    };
    this._toastMo = new MutationObserver(grab);
    this._toastMo.observe(document.body, { childList: true, subtree: true, characterData: true });
    grab();
  },

  /** 取最近 ms 内出现过的提示文本（默认 2000ms）；无则返回 null */
  recentToast: function (ms) {
    if (!this._toasts) return null;
    const since = Date.now() - (ms || 2000);
    const hit = this._toasts.filter(x => x.at >= since);
    return hit.length ? hit[hit.length - 1].t : null;
  },

  /** 清空提示记录（每步开始前调用） */
  clearToasts: function () { this._toasts = []; },

  /** 写入完整文本（块粘贴 + 收尾事件），返回是否写入成功 */
  write: async function (el, v, opts) {
    if (!el) return false;
    v = String(v);
    const ok = await this.pasteTo(el, v, opts);
    await this.finish(el);
    return ok && el.value === v;
  },

  /** 滚动一小段（平滑），默认随机方向 */
  scrollStep: async function (opts) {
    opts = opts || {};
    const dir = opts.dir || (Math.random() < 0.5 ? -1 : 1);
    window.scrollBy({ top: dir * window.innerHeight * this.rnd(0.35, 0.85), behavior: 'smooth' });
    await this.sleep(this.int(900, 2100));
    return { y: Math.round(window.scrollY), h: document.documentElement.scrollHeight };
  },

  /** 上下浏览页面若干次，遇验证立即返回 */
  browse: async function (opts) {
    opts = opts || {};
    const steps = opts.steps || this.int(3, 5);
    for (let i = 0; i < steps; i++) {
      if (this.captcha().yes) return { captcha: true, y: Math.round(window.scrollY) };
      await this.scrollStep({ dir: opts.dir });
      await this.sleep(this.int(700, 2200));
    }
    return { captcha: false, y: Math.round(window.scrollY) };
  },

  /** 多册上架之间的随机间隔：3~5 分钟 */
  volumeGapMs: function () { return this.int(180000, 300000); },

  /** 填完后到点击提交前的随机停留：1~2 分钟 */
  submitWaitMs: function () { return this.int(60000, 120000); }
};
