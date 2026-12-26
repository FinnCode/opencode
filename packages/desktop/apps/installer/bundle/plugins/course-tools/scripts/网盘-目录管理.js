// 百度网盘目录管理（在 pan.baidu.com 页面上下文运行，需先注入 网盘-注入-__bd.js）
// 用法：整段作为 browser.evaluate 的 script 执行一次，注入 window.__nd。
// 之后可调用（均在页面上下文，均需 await）：
//   __nd.list(dir)                → {errno, list:[{name, fs_id, isdir}]}
//   __nd.ensure(path)             → 幂等建目录，逐级补齐，缺哪建哪，不产生 _yyyyMMdd_HHmmss 脏夹
//   __nd.ensureMany(paths)        → 批量 ensure，返回 {created, existed, failed}
//   __nd.rename(path, newname)    → 改名（敏感词同步用）
//   __nd.move([{path, dest}])     → 移动文件/文件夹到 dest 目录
//   __nd.rm(paths)                → 删除（可多路径）
//   __nd.verify(path, expectNames) → 回读校验子项名称集合，返回 {missing, extra}
// 未实测：建夹/改名/删夹的接口片段来自 SOP §5，首次使用先拿一个测试目录验证 errno。
(async () => {
  const tok = () => window.__bd.token;
  const q = d => encodeURIComponent(d);

  const list = async (dir) => {
    const u = 'https://pan.baidu.com/api/list?order=name&desc=0&showempty=0&web=1&page=1&num=1000&dir=' + q(dir) +
      '&t=' + Date.now() + '&channel=chunlei&app_id=250528&bdstoken=' + tok() + '&clienttype=0';
    const j = await (await fetch(u, { credentials: 'include' })).json();
    if (j.errno !== 0) return { errno: j.errno, err_msg: j.err_msg, list: [] };
    return { errno: 0, list: (j.list || []).map(x => ({ name: x.server_filename, fs_id: x.fs_id, isdir: x.isdir })) };
  };

  const ensure = async (path) => {
    // 逐级构建，每级先查同名再建；返回 {created:[], existed:[], errno}
    const parts = path.split('/').filter(Boolean);
    let cur = '';
    const created = [], existed = [];
    for (const seg of parts) {
      const parent = cur || '/';
      cur = cur + '/' + seg;
      const r = await list(parent);
      if (r.errno !== 0) return { errno: r.errno, err_msg: r.err_msg, created, existed, at: parent };
      if (r.list.some(x => x.isdir && x.name === seg)) { existed.push(cur); continue; }
      const body = 'path=' + q(cur) + '&isdir=1&size=&block_list=%5B%5D&method=post';
      const u = 'https://pan.baidu.com/api/create?a=commit&bdstoken=' + tok() +
        '&clienttype=0&app_id=250528&web=1&channel=chunlei';
      const j = await (await fetch(u, { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })).json();
      if (j.errno === 0) created.push(cur);
      else if (j.errno === -8) existed.push(cur);   // -8 = 同名已存在
      else return { errno: j.errno, err_msg: j.err_msg, created, existed, at: cur };
      await new Promise(r => setTimeout(r, 200));   // 串行，避免风控
    }
    return { errno: 0, created, existed };
  };

  const rename = async (path, newname) => {
    const u = 'https://pan.baidu.com/api/filemanager?opera=rename&async=0&bdstoken=' + tok() +
      '&clienttype=0&app_id=250528&web=1&channel=chunlei&t=' + Date.now();
    const body = 'filelist=' + encodeURIComponent(JSON.stringify([{ path, newname }]));
    const j = await (await fetch(u, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })).json();
    return { errno: j.errno, info: j.info };
  };

  const move = async (items) => {
    // items: [{path, dest, newname?}]  dest = 目标目录绝对路径
    const u = 'https://pan.baidu.com/api/filemanager?opera=move&async=0&onnest=fail&bdstoken=' + tok() +
      '&clienttype=0&app_id=250528&web=1&channel=chunlei&t=' + Date.now();
    const list = [].concat(items).map(x => ({ path: x.path, dest: x.dest, newname: x.newname || x.path.split('/').pop(), ondup: 'fail' }));
    const body = 'filelist=' + encodeURIComponent(JSON.stringify(list));
    const j = await (await fetch(u, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })).json();
    return { errno: j.errno, info: j.info };
  };

  const rm = async (paths) => {
    const u = 'https://pan.baidu.com/api/filemanager?opera=delete&async=0&onnest=fail&bdstoken=' + tok() +
      '&clienttype=0&app_id=250528&web=1&channel=chunlei&t=' + Date.now();
    const body = 'filelist=' + encodeURIComponent(JSON.stringify([].concat(paths)));
    const j = await (await fetch(u, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })).json();
    const ok = j.errno === 0 && (j.info || []).every(x => x.errno === 0);
    return { ok, errno: j.errno, info: j.info };
  };

  const ensureMany = async (paths) => {
    const out = { created: [], existed: [], failed: [] };
    for (const p of paths) {
      const r = await ensure(p);
      if (r.errno === 0) { out.created.push(...r.created); out.existed.push(...r.existed); }
      else out.failed.push({ path: p, errno: r.errno, at: r.at });
      await new Promise(r2 => setTimeout(r2, 150));
    }
    return out;
  };

  const verify = async (path, expectNames) => {
    const r = await list(path);
    if (r.errno !== 0) return { errno: r.errno, missing: expectNames, extra: [] };
    const got = r.list.map(x => x.name);
    return {
      missing: expectNames.filter(n => !got.includes(n)),
      extra: got.filter(n => !expectNames.includes(n))
    };
  };

  window.__nd = { list, ensure, ensureMany, rename, move, rm, verify };
  return { injected: true, hasToken: !!tok() };
})()