/**
 * 小红书千帆 · 规格列表填写脚本（规格类型 / 规格图开关 / 规格值）
 * 职责：选「套装规格」→ 关闭「添加规格图」→ 逐条录入规格值 → 状态核对，全部在页面内完成。
 * 不负责：售价 / 库存 / 自动发货链接 / 发货说明 —— 那是 scripts/千帆-规格表格填写.js（window.__xhsFill）。
 * 用法：整段作为 browser.evaluate 的 script 执行一次，注入 window.__spec，然后：
 *   await window.__spec.run({ values: ['一上','一下'] })   // 一步到位，默认先 reset
 * 分录：browser.evaluate 单次约 30s 超时；实测约 1.16s/组，故逐批传入：
 *   const v = specs.map(s => s.sku);
 *   for (let i = 0; i < v.length; i += 20) await window.__spec.fill(v.slice(i, i + 20), { gap: 150 });
 * 方法：run / reset / stable / selectType / closeImage / fill / writeValue / state
 * 节奏：若已注入 scripts/千帆-人工操作模拟.js（window.__human），逐条录入会用随机停顿、鼠标移入移出、分块输入；
 *       检测到滑动拼图/人机验证时中止并返回 captcha: true，由外层暂停等待。
 * 已关闭「添加规格图」的判据：.variant-info .d-switch input.checked === false 且行内无 [class*=main-spec-image-wrapper]。
 */
window.__spec = {
  _wait: function (ms) { return new Promise(r => setTimeout(r, ms)); },

  /** 原生 setter 写值 + input 事件 */
  _native: function (el, v) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },

  _setText: async function (el, v) {
    if (!el) return false;
    v = String(v);
    if (window.__human) return await window.__human.pasteTo(el, v, { click: false });
    el.focus();
    if (el.select) el.select();
    let ok = false;
    try { ok = document.execCommand('insertText', false, v); } catch (e) { ok = false; }
    if (!ok || el.value !== v) this._native(el, v);
    return el.value === v;
  },

  /** 当前规格类型计数文本，如 "(1/1)" */
  count: function () {
    const m = (document.body.innerText.match(/添加规格类型 \((\d+)\/(\d+)\)/) || []);
    return { text: m[0] || '', n: m[1] ? +m[1] : null, max: m[2] ? +m[2] : null };
  },

  /** 价格库存区表头列名 */
  headers: function () {
    return [...document.querySelectorAll('th')].map(e => e.innerText.trim().replace(/\n/g, ''));
  },

  /** 已录入的规格值（按顺序，含末尾空框） */
  values: function () {
    return [...document.querySelectorAll('input')].filter(e => e.placeholder === '请输入规格值').map(e => e.value);
  },

  /** 表格行（按行号读规格名与关键输入） */
  rows: function () {
    const tables = [...document.querySelectorAll('table')];
    const table = tables[tables.length - 1];
    if (!table) return [];
    return [...table.querySelectorAll('tbody tr')].map(tr => ({
      sku: (tr.innerText || '').trim().split('\n')[0],
      inputs: [...tr.querySelectorAll('input')].map(el => el.value),
      tareas: [...tr.querySelectorAll('textarea')].map(el => el.value)
    }));
  },

  /** 等规格值输入框数量与规格类型计数连续两次采样一致（DOM 已稳定） */
  stable: async function (timeout) {
    timeout = timeout || 6000;
    const sig = () => {
      const boxes = [...document.querySelectorAll('input')].filter(e => e.placeholder === '请输入规格值');
      return boxes.length + '|' + this.count().text;
    };
    let last = '', same = 0;
    for (let i = 0; i < timeout / 200; i++) {
      const s = sig();
      same = (s === last) ? same + 1 : 0;
      last = s;
      if (same >= 2) return { stable: true, sig: s };
      await this._wait(200);
    }
    return { stable: false, sig: last };
  },

  /** 选中规格类型（幂等）。返回 {before, after} */
  selectType: async function (name) {
    name = name || '套装规格';
    const before = this.count();
    if (before.n === 1) return { before: before.text, after: before.text, skipped: true };
    const label = [...document.querySelectorAll('span.d-checkbox-label')].find(s => s.innerText.trim() === name);
    if (!label) return { error: '未找到候选 ' + name };
    label.click();
    for (let i = 0; i < 8; i++) { await this._wait(200); if (this.count().n === 1) break; }
    return { before: before.text, after: this.count().text };
  },

  /** 「添加规格图」是否开启。真实判据只有两个，别用 th 文本或 sim 的 class：
   *  - .variant-info .d-switch 内 input.checked
   *  - 行内规格图上传位数量（[class*=main-spec-image-wrapper]），开着时每行 1 个
   *  sim 的 class 永不更新（点后仍带 checked），纯属误导。
   *  注意：受控组件，setter 改 checked / dispatch change 都不改业务状态，必须真实 click。 */
  imageOn: function () {
    const inp = document.querySelector('.variant-info .d-switch input');
    return {
      checked: !!(inp && inp.checked),
      wrappers: document.querySelectorAll('[class*=main-spec-image-wrapper]').length
    };
  },

  /** 关闭「添加规格图」（幂等）。返回关闭前后的真实状态 */
  closeImage: async function () {
    const read = () => this.imageOn();
    const before = read();
    if (!before.checked && before.wrappers === 0) return { wasOpen: false, state: before };
    for (let i = 0; i < 3; i++) {
      const inp = document.querySelector('.variant-info .d-switch input');
      if (!inp) return { error: '未找到 .variant-info .d-switch input', state: read() };
      inp.click();
      for (let k = 0; k < 10; k++) { await this._wait(200); const s = read(); if (!s.checked && s.wrappers === 0) break; }
      const s = read(); if (!s.checked && s.wrappers === 0) break;
    }
    const after = read();
    return { wasOpen: true, closed: !after.checked && after.wrappers === 0, state: after };
  },

  /** 清空规格（取消再重选套装规格）。之后开关会重新被打开，需再调 closeImage()。 */
  reset: async function () {
    const label = () => [...document.querySelectorAll('span.d-checkbox-label')].find(s => s.innerText.trim() === '套装规格');
    if (!label()) return { error: '未找到候选 套装规格' };
    if (this.count().n === 1) { label().click(); for (let i = 0; i < 8; i++) { await this._wait(200); if (this.count().n === 0) break; } }
    label().click();
    for (let i = 0; i < 8; i++) { await this._wait(200); if (this.count().n === 1) break; }
    return { count: this.count().text, values: this.values() };
  },

  /** 写入末尾「请输入规格值」空框，供外层发真实 Tab 提交。
   *  会先等末尾框为空（上一次 Tab 后的新空框渲染完成），避免覆盖未提交值。 */
  writeValue: async function (v, waitMs) {
    const boxes = () => [...document.querySelectorAll('input')].filter(e => e.placeholder === '请输入规格值');
    const deadline = (waitMs || 3000) / 200;
    let last = boxes()[boxes().length - 1];
    for (let i = 0; i < deadline; i++) {
      const bs = boxes();
      last = bs[bs.length - 1];
      if (last && last.value === '') break;
      await this._wait(200);
    }
    if (!last) return { ok: false, error: '未找到规格值输入框' };
    if (last.value !== '') return { ok: false, error: '末尾框非空: ' + last.value, needTab: true };
    const ok = await this._setText(last, v);
    last.focus();
    return { ok: ok && last.value === v, n: boxes().length, value: last.value, needTab: true };
  },

  /** 批量录入规格值：逐个别写入末尾空框，再 blur + 焦点转移触发提交。
   *  实测：只 dispatch blur 事件无效，必须真正 el.blur() 并把焦点移走；
   *        合成 Tab / change 事件都不触发提交。全部在页面内完成，无需真实按键。
   *  返回 {ok, added, values, rows} */
  /** 把焦点从规格值框移走（一次只做一个落点，且 blur/focus 之间隔一小拍，避免组件同时显示两个激活框）。
   *  落点：附近文本输入框 或 附近空白处。 */
  _focusAway: async function (el) {
    const h = window.__human || null;
    el.blur();
    const BAD = /^(radio|checkbox|file|submit|button|image|reset|range|color|hidden)$/i;
    const pool = h && h.nearInputs ? h.nearInputs(el, 6)
      : [...document.querySelectorAll('input')].filter(e => e !== el && e.offsetParent && !BAD.test(e.type || '') && !e.disabled && !e.readOnly);
    if (!pool.length || Math.random() < 0.5) {
      // 落到附近空白处：不会出现两个激活框，无需等待
      if (h && h.focusBlank) return h.focusBlank(el);
      if (pool.length) pool[0].focus();
      return true;
    }
    // 组件在失焦后约 130ms 才撤掉激活态，隔一小拍再给新焦点，避免两个框同时高亮
    await new Promise(r => setTimeout(r, 170));
    pool[Math.floor(Math.random() * pool.length)].focus();
    return true;
  },

  /** 提交末尾输入框里已有的值（不覆盖）。返回是否提交成功 */
  _commitPending: async function (gap) {
    const boxes = () => [...document.querySelectorAll('input')].filter(e => e.placeholder === '请输入规格值');
    const rows = () => this.rows().length;
    for (let k = 0; k < 6; k++) {
      const bs = boxes();
      const last = bs[bs.length - 1];
      if (!last || last.value === '') return { clean: true };
      const beforeRows = rows(), beforeN = bs.length;
      await this._focusAway(last);
      let done = false;
      for (let i = 0; i < 12; i++) {
        await this._wait((gap || 225) / 4);
        if (rows() > beforeRows || boxes().length > beforeN) { done = true; break; }
      }
      if (done) continue;
      return { clean: false, stuck: last.value };
    }
    return { clean: true };
  },

  /** 修正输入框里被组件吞掉空格的规格值（仅当忽略空白后文本一致时才重写）。 */
  repair: async function (list, start) {
    const boxes = () => [...document.querySelectorAll('input')].filter(e => e.placeholder === '请输入规格值');
    const norm = s => String(s || '').replace(/\s+/g, '');
    if (start == null) start = Math.max(0, boxes().length - 1 - list.length);
    let fixed = 0;
    for (let round = 0; round < 3; round++) {
      const bs = boxes();
      let bad = 0;
      for (let i = 0; i < list.length; i++) {
        const want = list[i];
        const el = bs[start + i];
        if (!el || el.value === want || norm(el.value) !== norm(want)) continue;
        el.focus();
        this._native(el, want);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        fixed++;
        bad++;
      }
      if (!bad) break;
      await this._wait(600);
    }
    const vals = this.values();
    const ok = list.every((v, i) => vals[start + i] === v);
    return { fixed: fixed, ok: ok, got: vals.slice(start, start + list.length) };
  },

  /** 批量录入规格值。绝不覆盖未提交的残留值（提交失败会中止并报错）。 */
  fill: async function (list, opts) {
    opts = opts || {};
    const gap = opts.gap || 225;
    const boxes = () => [...document.querySelectorAll('input')].filter(e => e.placeholder === '请输入规格值');
    const rowsN = () => this.rows().length;
    const pend = await this._commitPending(gap);
    if (!pend.clean) return { ok: false, error: '有未提交的残留规格值: ' + pend.stuck, values: this.values(), rows: rowsN() };

    const h = window.__human || null;
    if (h && h.watchToasts) h.watchToasts();
    const log = [];
    let captcha = false;
    for (const v of list) {
      if (h && h.captcha().yes) { captcha = true; break; }
      let entry = { v: v, ok: false, appear: false, tries: 0 };
      for (let attempt = 0; attempt < 5; attempt++) {
        entry.tries = attempt + 1;
        if (attempt > 0) await (h ? h.sleep(h.int(700, 1600)) : this._wait(500));
        const bs = boxes();
        const beforeN = bs.length, beforeRows = rowsN();
        const el = bs[bs.length - 1];
        if (!el) { entry.error = '无输入框'; break; }
        if (el.value !== '' && el.value !== v) { entry.error = '末尾框被占用: ' + el.value; break; }
        if (h && h.clearToasts) h.clearToasts();
        entry.ok = await this._setText(el, v);
        if (h) await h.moveAway(el);
        await this._focusAway(el);
        for (let i = 0; i < 20; i++) {
          await (h ? h.sleep(h.int(Math.max(160, gap / 4), Math.max(320, gap / 2))) : this._wait(Math.max(120, gap / 4)));
          if (boxes().length > beforeN || rowsN() > beforeRows) { entry.appear = true; break; }
          const toast = h && h.recentToast ? h.recentToast(300) : null;
          if (toast) { entry.error = toast; break; }
        }
        if (entry.appear || entry.error) break;
      }
      log.push(entry);
      if (!entry.appear) break;
      if (h) await h.sleep(h.int(600, 1800));
    }
    return { ok: log.length === list.length && log.every(x => x.ok && x.appear), captcha: captcha, log: log, values: this.values(), rows: rowsN() };
  },

  /** 一步到位：选规格类型 → 关规格图 → 写入规格值列表 → 复核。
   *  例：await window.__spec.run({ values: ['一上','一下'] }) */
  run: async function (opts) {
    opts = opts || {};
    const h = window.__human || null;
    const reset = opts.reset === false ? { skipped: true } : await this.reset();
    // reset 会重渲染整块规格区，必须等 DOM 稳定后再写，否则第一个值被清掉
    if (reset && !reset.skipped) await this.stable(opts.stableTimeout);
    if (h && h.captcha().yes) return { captcha: true, stage: 'reset', reset: reset };
    if (h) await this._wait(h.int(400, 1100));
    const sel = await this.selectType(opts.type || '套装规格');
    if (h) await this._wait(h.int(350, 900));
    const img1 = await this.closeImage();
    if (h) await this._wait(h.int(500, 1300));
    if (h && h.captcha().yes) return { captcha: true, stage: 'beforeFill', reset: reset, selectType: sel, closeImage: img1 };
    const fill = await this.fill(opts.values || [], { gap: opts.gap });
    if (fill.captcha) return { captcha: true, stage: 'fill', reset: reset, selectType: sel, closeImage: img1, fill: fill };
    const rep = await this.repair(opts.values || [], 0);
    const img2 = await this.closeImage();
    return { reset: reset, selectType: sel, closeImage: img1, fill: fill, repair: rep, imageAfterFill: img2, state: this.state() };
  },

  /** 一键状态快照，用于每步核对 */
  state: function () {
    const t = document.body.innerText;
    return {
      count: this.count().text,
      headers: this.headers(),
      values: this.values(),
      rows: this.rows(),
      progress: (t.match(/必填项进度[\s\S]{0,16}/) || [''])[0].replace(/\s+/g, ' '),
      imageOn: this.imageOn(),
      // 仅统计表单区内的规格图校验错误；助手侧栏的提示不计
      imageErrors: [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && /请上传规格图/.test(e.innerText || '') && !e.closest('[class*=assistant]')).length
    };
  }
};
