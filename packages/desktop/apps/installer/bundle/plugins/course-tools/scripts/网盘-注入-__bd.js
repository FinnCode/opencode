// 百度网盘分享助手（在 pan.baidu.com 页面上下文运行）
// 用法：把本文件整体作为 browser.evaluate 的 script 执行一次，即可注入 window.__bd。
// 之后可调用 window.__bd.loginStatus() / list(dir) / share(fs_id, pwd?) / shareSubfolders(dir)
(async () => {
  const getToken = () => {
    const m = document.documentElement.innerHTML.match(/bdstoken["':= ]+([a-f0-9]{32})/);
    return m && m[1];
  };
  const rnd = () => {
    const c = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < 4; i++) s += c[Math.floor(Math.random() * c.length)];
    return s;
  };
  window.__bd = {
    token: getToken(),
    // 登录态检查：errno=0 且能列出根目录即视为已登录
    async loginStatus() {
      try {
        const u = 'https://pan.baidu.com/api/list?order=name&desc=0&showempty=0&web=1&page=1&num=1&dir=%2F&t=' + Date.now() + '&channel=chunlei&app_id=250528&bdstoken=' + window.__bd.token + '&clienttype=0';
        const j = await (await fetch(u, { credentials: 'include' })).json();
        return { ok: j.errno === 0, errno: j.errno, err_msg: j.err_msg, token: window.__bd.token };
      } catch (e) { return { ok: false, error: String(e) }; }
    },
    // 读取目录：返回 [{name, fs_id, isdir}]
    async list(dir) {
      const u = 'https://pan.baidu.com/api/list?order=name&desc=0&showempty=0&web=1&page=1&num=1000&dir=' + encodeURIComponent(dir) + '&t=' + Date.now() + '&channel=chunlei&app_id=250528&bdstoken=' + window.__bd.token + '&clienttype=0';
      const j = await (await fetch(u, { credentials: 'include' })).json();
      if (j.errno !== 0) return { errno: j.errno, err_msg: j.err_msg, list: [] };
      return { errno: 0, list: (j.list || []).map(x => ({ name: x.server_filename, fs_id: x.fs_id, isdir: x.isdir })) };
    },
    // 创建分享：永久有效 + 随机4位提取码 + 链接自带 ?pwd= 自动填充。参数已写死。
    async share(fs_id, pwd) {
      pwd = pwd || rnd();
      const body = 'is_knowledge=0&public=0&period=0&pwd=' + pwd +
        '&eflag_disable=true&auto_transfer=0&linkOrQrcode=link&channel_list=%5B%5D&schannel=4&fid_list=%5B' + fs_id + '%5D';
      const u = 'https://pan.baidu.com/share/pset?channel=chunlei&bdstoken=' + window.__bd.token + '&clienttype=0&app_id=250528&web=1&dp-logid=' + Date.now();
      const j = await (await fetch(u, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })).json();
      if (j.errno !== 0) return { errno: j.errno, err_msg: j.err_msg };
      return { errno: 0, fs_id, link: j.link + '?pwd=' + pwd, shorturl: j.shorturl, pwd, shareid: j.shareid, ctime: j.ctime };
    },
    // 便捷：读取某目录下所有「子文件夹」，逐个创建分享
    async shareSubfolders(dir) {
      const { list } = await window.__bd.list(dir);
      const out = [];
      for (const f of list) {
        if (f.isdir) out.push(Object.assign({ name: f.name }, await window.__bd.share(f.fs_id)));
      }
      return out;
    }
  };
  return { injected: true, token: window.__bd.token, login: await window.__bd.loginStatus() };
})()