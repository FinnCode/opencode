/**
 * 小红书千帆 · 单课规格批量上架脚本
 * 注入全局名：window.__hyin
 *
 * 用途：给已有商品批量追加「单课 SKU」：关规格图 → 写规格值 → 填价格/库存/链接/说明 → 开上下架。
 * 不负责：提交商品（由外层点「提交商品」）、建/改网盘分享链接、规格图上传。
 *
 * 用法：
 *   await window.__hyin.closeImage()                      // 关「添加规格图」，加规格值前先调
 *   await window.__hyin.addValues(['1.1.1 xxx 课件ppt、教案'])
 *   await window.__hyin.fillRow(name, {price:29.9, stock:500, link, note, on:true})
 *   await window.__hyin.run([{name, link, pwd}], {gap:600})   // 上面三步一次跑完
 *   window.__hyin.verify()                                // 回读核对
 *
 * 参数：price 默认 29.9；stock 默认 500；note 默认「名称 + 链接/提取码 + 保存提示」三段式。
 */
(function () {
  'use strict';

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const q = {
    valuesInputs: () => [...document.querySelectorAll('input')].filter((e) => e.placeholder === '请输入规格值'),
    table: () => [...document.querySelectorAll('table')].pop(),
    rows: () => {
      const tb = q.table();
      return tb ? [...tb.querySelectorAll('tbody tr')] : [];
    },
    byName: (name) => {
      const tr = q.rows().find((x) => {
        const v = x.querySelector('.sku-variant-value');
        return v && v.textContent.trim() === name;
      });
      return tr || null;
    },
    scrollBottom: () => {
      const c = [...document.querySelectorAll('.d-table__content')].pop();
      if (c) c.scrollTop = c.scrollHeight;
      return !!c;
    },
    errorItems: () =>
      [...document.querySelectorAll('.assistant-result-layout.error')].map((e) =>
        (e.innerText || '').replace(/\n+/g, ' | ').slice(0, 120)
      ),
    pendingCount: () => {
      const m = (document.body.innerText || '').match(/(\d+)\s*项待填写/);
      return m ? Number(m[1]) : null;
    },
  };

  const setInput = (el, v) => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new FocusEvent('blur'));
    el.blur();
  };

  const setArea = (el, v) => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new FocusEvent('blur'));
    el.blur();
  };

  const api = {
    /** 「添加规格图」是否开启。判据：.variant-info .d-switch 内 input.checked，及行内图位 [class*=main-spec-image-wrapper] 数量。
     *  该开关是受控组件：只认真实 click，setter/change 不改业务状态。 */
    imageOn: function () {
      const inp = document.querySelector('.variant-info .d-switch input');
      return {
        checked: !!(inp && inp.checked),
        wrappers: document.querySelectorAll('[class*=main-spec-image-wrapper]').length,
      };
    },

    /** 关闭「添加规格图」（幂等）。添加规格值之前必须先调这个。 */
    closeImage: async function () {
      const read = () => api.imageOn();
      const before = read();
      if (!before.checked && before.wrappers === 0) return { wasOpen: false, state: before };
      for (let i = 0; i < 3; i++) {
        const inp = document.querySelector('.variant-info .d-switch input');
        if (!inp) return { error: '未找到 .variant-info .d-switch input', state: read() };
        inp.click();
        for (let k = 0; k < 10; k++) {
          await wait(200);
          const s = read();
          if (!s.checked && s.wrappers === 0) break;
        }
        const s = read();
        if (!s.checked && s.wrappers === 0) break;
      }
      const after = read();
      return { wasOpen: true, closed: !after.checked && after.wrappers === 0, state: after };
    },

    /** 把焦点从规格值框移走（真 blur + 焦点交给另一个真实输入框） */
    _focusAway: function (el) {
      el.blur();
      const target = [...document.querySelectorAll('input')].find(
        (e) => e !== el && e.offsetParent && (/条形码/.test(e.placeholder || '') || (e.value || '').length > 3)
      );
      if (!target) {
        document.body.focus();
        return false;
      }
      target.focus();
      for (const type of ['mousedown', 'mouseup', 'click']) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
      return true;
    },

    /** 提交末尾输入框里已填但未提交的值 */
    _commitPending: async function (gap) {
      const rowsN = () => q.rows().length;
      for (let k = 0; k < 6; k++) {
        const bs = q.valuesInputs();
        const last = bs[bs.length - 1];
        if (!last || last.value === '') return { clean: true };
        const beforeRows = rowsN();
        const beforeN = bs.length;
        api._focusAway(last);
        let done = false;
        for (let i = 0; i < 12; i++) {
          await wait((gap || 600) / 4);
          if (rowsN() > beforeRows || q.valuesInputs().length > beforeN) {
            done = true;
            break;
          }
        }
        if (done) continue;
        return { clean: false, stuck: last.value };
      }
      return { clean: true };
    },

    /** 批量写入规格值（每条写入末尾空框后触发提交）。返回逐条结果。 */
    addValues: async function (names, gap) {
      const pend = await api._commitPending(gap);
      if (!pend.clean) return { ok: false, error: '有未提交的残留规格值: ' + pend.stuck };
      const log = [];
      for (const nm of names) {
        let ok = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          const bs = q.valuesInputs();
          let last = bs[bs.length - 1];
          if (!last) {
            await wait(400);
            continue;
          }
          if (last.value !== '') {
            await api._commitPending(gap);
            continue;
          }
          setInput(last, nm);
          await wait(120);
          api._focusAway(last);
          for (let i = 0; i < 12; i++) {
            await wait(250);
            if (q.byName(nm) || q.valuesInputs().length > bs.length) {
              ok = true;
              break;
            }
          }
          if (ok) break;
        }
        log.push({ name: nm.slice(0, 8), ok });
        await wait(200);
      }
      return { ok: log.every((x) => x.ok), log, rows: q.rows().length };
    },

    /** 给某一行填价格 / 库存 / 链接 / 说明 / 上下架。不涉及规格图。
     *  字段定位统一走行内 anchor id（[id$="-price"] 等）。 */
    fillRow: async function (name, opt) {
      opt = opt || {};
      let tr = q.byName(name);
      if (!tr) {
        q.scrollBottom();
        await wait(800);
        tr = q.byName(name);
      }
      if (!tr) return { name: name.slice(0, 8), ok: false, error: 'norow' };
      const cell = (suffix) => tr.querySelector('[id$="-' + suffix + '"]');
      const priceEl = cell('price') && cell('price').querySelector('input');
      const stockEl = cell('stock') && cell('stock').querySelector('input');
      const linkEl = cell('deliveryLink') && cell('deliveryLink').querySelector('textarea');
      const noteEl = cell('deliveryContent') && cell('deliveryContent').querySelector('textarea');
      if (opt.price != null && priceEl) {
        setInput(priceEl, String(opt.price));
        await wait(180);
      }
      if (opt.stock != null && stockEl) {
        setInput(stockEl, String(opt.stock));
        await wait(180);
      }
      if (opt.link && linkEl) {
        setArea(linkEl, opt.link);
        await wait(180);
      }
      if (opt.note && noteEl) {
        setArea(noteEl, opt.note);
        await wait(220);
      }
      const sw = cell('available');
      if (opt.on !== false && sw) {
        const sim = sw.querySelector('.d-switch-simulator');
        const off = sim && (sim.className || '').toString().includes('unchecked');
        if (off) {
          (sw.querySelector('.d-switch-box') || sw).click();
          await wait(400);
        }
      }
      const sw2 = cell('available');
      return {
        name: name.slice(0, 8),
        ok: true,
        price: priceEl ? priceEl.value : null,
        stock: stockEl ? stockEl.value : null,
        link: linkEl ? linkEl.value.slice(-8) : null,
        noteLen: noteEl ? noteEl.value.length : null,
        on: ((sw2 && sw2.querySelector('.d-switch-simulator') || {}).className || '').includes('unchecked') ? 'off' : 'on',
      };
    },

    /** 批量：关规格图 → 加规格值 → 填字段。items = [{name, link, pwd, price, stock, note}] */
    run: async function (items, opts) {
      opts = opts || {};
      const close = await api.closeImage();
      if (!(close.closed || close.wasOpen === false)) return { ok: false, step: 'closeImage', close };
      const add = await api.addValues(items.map((x) => x.name), opts.gap);
      const filled = [];
      for (const it of items) {
        const note = it.note || it.name + '\n链接: ' + it.link + ' 提取码: ' + it.pwd + '\n请使用百度网盘保存、下载';
        filled.push(await api.fillRow(it.name, {
          price: it.price == null ? 29.9 : it.price,
          stock: it.stock == null ? 500 : it.stock,
          link: it.link,
          note: note,
          on: true,
        }));
      }
      return { ok: add.ok && filled.every((f) => f.ok), close, add, filled, rows: q.rows().length, pending: q.pendingCount(), errors: q.errorItems() };
    },

    /** 核对已存在的单课行：价格/库存/说明长度/上下架 */
    verify: function () {
      const out = q.rows()
        .filter((tr) => {
          const v = tr.querySelector('.sku-variant-value');
          return v && /^\d\.\d\.\d/.test(v.textContent.trim());
        })
        .map((tr) => {
          const cell = (s) => tr.querySelector('[id$="-' + s + '"]');
          const priceEl = cell('price') && cell('price').querySelector('input');
          const stockEl = cell('stock') && cell('stock').querySelector('input');
          const noteEl = cell('deliveryContent') && cell('deliveryContent').querySelector('textarea');
          const sw2 = cell('available');
          return {
            name: tr.querySelector('.sku-variant-value').textContent.trim().slice(0, 10),
            price: priceEl ? priceEl.value : null,
            stock: stockEl ? stockEl.value : null,
            noteLen: noteEl ? noteEl.value.length : null,
            on: ((sw2 && sw2.querySelector('.d-switch-simulator') || {}).className || '').includes('unchecked') ? 'off' : 'on',
          };
        });
      return { count: out.length, rows: out, image: api.imageOn(), pending: q.pendingCount(), errors: q.errorItems() };
    },
  };

  window.__hyin = api;
  return 'injected';
})();
