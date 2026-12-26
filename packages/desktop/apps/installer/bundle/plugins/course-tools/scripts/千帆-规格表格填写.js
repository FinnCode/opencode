/**
 * 小红书千帆 · 规格表格填写脚本（售价 / 库存 / 链接 / 说明）
 * 职责：把每行的 售价 / 库存 / 自动发货链接 / 自动发货内容说明 写进表格。
 * 不负责：规格值与规格类型、规格图开关 —— 那是 scripts/千帆-规格列表填写.js（window.__spec）。
 * 用法：整段作为 browser.evaluate 的 script 执行一次，注入 window.__xhsFill，然后：
 *   await window.__xhsFill.fillSpecs(rows, { price: '12.9', stock: '500' })
 *   rows = [{ sku: '一年级上册', link: 'https://pan.baidu.com/s/xxx?pwd=abcd', pwd: 'abcd' }]
 *   window.__xhsFill.verify(rows)      // 返回不一致的行
 *   window.__xhsFill.checkLinks(rows)  // 核对链接/提取码/年级/重复
 *   window.__xhsFill.progress()        // 必填项进度文本
 *   await window.__xhsFill.fillRows(specs)  // 逐行填写：滚动到行、鼠标移入移出、随机停顿、检测验证即中止
 *     specs = [{ sku, price, stock, link, pwd, content? }]，返回 { captcha, done, total, log }
 * 分录：browser.evaluate 单次约 30s 超时，多行时分批传入（每批 20 行），start = 该批起始下标、total = 全部行数：
 *   for (let i = 0; i < specs.length; i += 20)
 *     await window.__xhsFill.fillRows(specs.slice(i, i + 20), { start: i, total: specs.length });
 * 限制：fillSpecs 只能全表同价同库存（默认 12.9/500）；课件逐行价格不同，须逐行 _set 或 fillRows。
 * 节奏：若已注入 scripts/千帆-人工操作模拟.js（window.__human），_set 会走鼠标移入、分块输入、移出。
 */
window.__xhsFill = {
  _setNative: function (el, v) {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },

  _set: async function (el, v) {
    if (!el) return false;
    v = String(v);
    const human = window.__human;
    const setNative = (node, val) => (human ? human.setValue(node, val) : this._setNative(node, val));
    // 链接与自动发货说明直接粘贴（一次性写入 + 事件），其他字段仍走人工节奏
    if (/^https?:\/\//.test(v) || v.indexOf('\n') >= 0) {
      el.focus();
      setNative(el, v);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      el.blur();
      if (human && Math.random() < human.blankFocusRate) human.scheduleFocusElsewhere(el);
      await new Promise(r => setTimeout(r, 20));
      return el.value === v;
    }
    if (human) {
      const ok = await human.write(el, v);
      return ok && el.value === v;
    }
    el.focus();
    if (el.select) el.select();
    else if (el.setSelectionRange) el.setSelectionRange(0, (el.value || '').length);
    let ok = false;
    try { ok = document.execCommand('insertText', false, v); } catch (e) { ok = false; }
    if (!ok || el.value !== v) setNative(el, v);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    await new Promise(r => setTimeout(r, 25));
    return el.value === v;
  },

  _rows: function () {
    const tables = [...document.querySelectorAll('table')];
    const table = tables[tables.length - 1];
    if (!table) return [];
    return [...table.querySelectorAll('tbody tr')].map(tr => {
      const inputs = [...tr.querySelectorAll('input')];
      const tas = [...tr.querySelectorAll('textarea')];
      return {
        sku: (tr.querySelector('.sku-variant-value') || {}).textContent ? tr.querySelector('.sku-variant-value').textContent.trim() : '',
        price: inputs[0], stock: inputs[1], link: tas[0], content: tas[1]
      };
    }).filter(r => r.sku);
  },

  fillSpecs: async function (rows, opts) {
    opts = opts || {};
    const price = opts.price || '12.9';
    const stock = opts.stock || '500';
    const map = {};
    this._rows().forEach(r => { map[r.sku] = r; });
    const log = [];
    for (const row of rows) {
      const c = map[row.sku];
      if (!c) { log.push(row.sku + ':行未找到'); continue; }
      const content = row.content || (row.sku + '试卷\n提取码' + row.pwd + '\n请复制链接，使用百度网盘获取资料');
      const a = await this._set(c.price, price);
      const b = await this._set(c.stock, stock);
      const d = await this._set(c.link, row.link);
      const e = await this._set(c.content, content);
      log.push(row.sku + ':' + (a && b && d && e ? 'ok' : '值未写入'));
    }
    return log;
  },

  verify: function (rows) {
    const map = {};
    this._rows().forEach(r => { map[r.sku] = r; });
    return rows.filter(row => {
      const c = map[row.sku];
      if (!c) return true;
      const content = row.content || (row.sku + '试卷\n提取码' + row.pwd + '\n请复制链接，使用百度网盘获取资料');
      return c.price.value !== '12.9' || c.stock.value !== '500' || c.link.value !== row.link || c.content.value !== content;
    }).map(r => r.sku);
  },


  /**
   * 核对每行规格的「自动发货链接」与「自动发货内容说明」是否与数据源一致
   * rows = [{ sku, link, pwd }]
   * 返回 { ok, total, problems:[{sku, field, got, want}], duplicates:[...] }
   */
  checkLinks: function (rows) {
    const map = {};
    this._rows().forEach(r => { map[r.sku] = r; });
    const problems = [];
    const seen = {};
    let okCount = 0;
    for (const row of rows) {
      const c = map[row.sku];
      if (!c) { problems.push({ sku: row.sku, field: '行', got: '未找到', want: '存在' }); continue; }
      const link = (c.link && c.link.value || '').trim();
      const content = (c.content && c.content.value || '');
      if (link !== row.link) problems.push({ sku: row.sku, field: '链接', got: link, want: row.link });
      if (row.pwd && !content.includes(row.pwd)) problems.push({ sku: row.sku, field: '提取码', got: content.slice(0, 40), want: row.pwd });
      if (!content.includes(row.sku)) problems.push({ sku: row.sku, field: '说明年级', got: content.slice(0, 20), want: row.sku });
      if (link) {
        if (seen[link] && seen[link] !== row.sku) problems.push({ sku: row.sku, field: '重复链接', got: link, want: '唯一（已被 ' + seen[link] + ' 使用）' });
        else seen[link] = row.sku;
      }
      if (!problems.some(p => p.sku === row.sku)) okCount++;
    }
    // 反向检查：表单里是否有数据源之外的行/多余链接
    const extra = Object.keys(map).filter(sku => !rows.some(r => r.sku === sku));
    return { ok: problems.length === 0 && extra.length === 0, total: rows.length, okCount, problems, extraRows: extra };
  },
  progress: function () {
    const t = document.body.innerText;
    return (t.match(/必填项进度[\s\S]{0,16}/) || [''])[0];
  },

  _scrollTo: async function (c, to, h) {
    if (h && h.smoothScroll) { await h.smoothScroll(c, to); await h.sleep(h.int(60, 130)); }
    else { c.scrollTop = Math.round(to); await new Promise(r => setTimeout(r, 350)); }
  },

  /** 在虚拟滚动表格里找到某行：未渲染时按行位置平滑滚动 .d-table__content 后再找 */
  _findRow: async function (sku, idx, total, h) {
    const find = () => [...document.querySelectorAll('table tbody tr')].find(t => ((t.querySelector('.sku-variant-value') || {}).textContent || '').trim() === sku);
    let tr = find();
    if (tr) return tr;
    const c = document.querySelector('.d-table__content');
    if (!c) return null;
    const max = Math.max(0, c.scrollHeight - c.clientHeight);
    await this._scrollTo(c, max * ((idx + 0.5) / Math.max(1, total)), h);
    tr = find();
    if (!tr) {
      await this._scrollTo(c, max * (idx / Math.max(1, total - 1)), h);
      tr = find();
    }
    return tr || null;
  },

  /**
   * 逐行填写表格（售价/库存/链接/说明）。每行先平滑滚动到可见区，再依次写入；
   * 行内字段间、行与行之间随机停顿；检测到滑动拼图/人机验证立即返回 captcha: true 并停止。
   * specs = [{ sku, price, stock, link, pwd, content? }]
   */
  fillRows: async function (specs, opts) {
    opts = opts || {};
    const h = window.__human || null;
    const log = [];
    const base = opts.start || 0;
    const total = opts.total || (base + specs.length);
    for (let i = 0; i < specs.length; i++) {
      const gidx = base + i;
      if (h && h.captcha().yes) return { captcha: true, done: gidx, total: specs.length, log: log };
      const sp = specs[i];
      const tr = await this._findRow(sp.sku, gidx, total, h);
      if (!tr) { log.push({ sku: sp.sku, ok: false, err: '行未找到' }); continue; }
      const box = document.querySelector('.d-table__content');
      if (box && h && h.smoothScroll) {
        const br = box.getBoundingClientRect(), trr = tr.getBoundingClientRect();
        // 行已完整在表格可视区内就不再滚动
        if (trr.top < br.top + 4 || trr.bottom > br.bottom - 4) {
          const to = box.scrollTop + (trr.top - br.top) - (box.clientHeight - trr.height) / 2;
          await h.smoothScroll(box, to);
          await h.sleep(h.int(30, 70));
        }
      } else tr.scrollIntoView({ block: 'center', behavior: 'auto' });
      const rr = this._rows().find(r => r.sku === sp.sku);
      if (!rr) { log.push({ sku: sp.sku, ok: false, err: '滚动后行未找到' }); continue; }
      const content = sp.content || (sp.sku + '\n提取码' + sp.pwd + '\n请复制链接，使用百度网盘获取资料');
      const fields = [[rr.price, sp.price], [rr.stock, sp.stock], [rr.link, sp.link], [rr.content, content]];
      let written = true;
      for (const [el, val] of fields) {
        if (h && h.captcha().yes) return { captcha: true, done: i, total: specs.length, log: log };
        const w = await this._set(el, String(val));
        if (!w) written = false;
        // 原来随机 N ms 等待，拆成 等待 N/2 → 随机焦点移到附近 → 等待 N/2
        if (h) {
          const gap = h.int(60, 200);
          await h.sleep(gap / 2);
          if (h.nudgeFocus) h.nudgeFocus(el);
          await h.sleep(gap / 2);
        }
      }
      const back = this._rows().find(r => r.sku === sp.sku);
      const same = !!back && back.price.value === String(sp.price) && back.stock.value === String(sp.stock) && back.link.value === sp.link && back.content.value === content;
      log.push({ sku: sp.sku, ok: written && same });
      if (h) await h.sleep(h.int(100, 300));
    }
    return { captcha: false, done: specs.length, total: specs.length, log: log };
  }
};
