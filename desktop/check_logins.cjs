/**
 * 检查各平台内置会话的登录态
 * 输出：Cookie 数量、关键登录凭证、是否已登录
 */
const { app, session } = require('electron');
const fs = require('fs');
const path = require('path');

app.setPath('userData', require('path').join(process.env.APPDATA, 'wangfengqi-desktop'));
app.on('window-all-closed', () => {});
setTimeout(() => process.exit(3), 60000);

// 各平台「登录成功」的标志性 Cookie
const SIGNALS = {
  '1688': {
    name: '1688 批发',
    loginCookies: ['__cn_logon__', '_cn_logon__', 'cookie2', '_m_h5_tk', 'lgc', 'cna', 'tracknick'],
    requiredAny: ['__cn_logon__', 'cookie2', 'lgc', 'tracknick'],
  },
  taobao: {
    name: '淘宝',
    loginCookies: ['cookie2', '_tb_token_', 'tracknick', 'lgc', 'thw', 'cna'],
    requiredAny: ['cookie2', 'tracknick', 'lgc'],
  },
  gwdang: {
    name: '购物党',
    loginCookies: ['GWD_USER_TOKEN', 'GWD_ACCESS_TOKEN', 'plt_uid', 'plt_user_nk', 'PHPSESSID', 'dfp', 'fp'],
    requiredAny: ['GWD_USER_TOKEN', 'GWD_ACCESS_TOKEN', 'plt_uid'],
  },
  manmanbuy: {
    name: '慢慢买',
    loginCookies: ['PHPSESSID', 'Hm_lvt', 'smzdm_id'],
    requiredAny: [],
  },
  jd: { name: '京东', loginCookies: ['thor', 'pt_key', 'pt_pin'], requiredAny: ['pt_key', 'thor'] },
  pdd: { name: '拼多多', loginCookies: ['PASS_ID', 'pdd_user_id'], requiredAny: ['PASS_ID', 'pdd_user_id'] },
};

app.whenReady().then(async () => {
  const rows = [];
  for (const [id, meta] of Object.entries(SIGNALS)) {
    const ses = session.fromPartition(`persist:${id}`);
    let cookies = [];
    try {
      cookies = await ses.cookies.get({});
    } catch (e) {
      rows.push({ id, name: meta.name, error: e.message });
      continue;
    }
    const names = cookies.map(c => c.name);
    const hit = meta.requiredAny.filter(n => names.some(x => x === n || x.startsWith(n)));
    const notable = meta.loginCookies.filter(n => names.some(x => x === n || x.startsWith(n)));
    rows.push({
      id,
      name: meta.name,
      total: cookies.length,
      loggedIn: meta.requiredAny.length ? hit.length > 0 : null,
      hit,
      notable,
      allNames: names.sort(),
    });
  }

  console.log('\n================ 平台登录态 ================\n');
  for (const r of rows) {
    if (r.error) { console.log(`${r.name.padEnd(10)} 读取失败: ${r.error}`); continue; }
    const flag = r.loggedIn === null ? '—' : r.loggedIn ? '✅ 已登录' : '❌ 未登录';
    console.log(`${r.name.padEnd(10)} Cookie ${String(r.total).padStart(3)} 个   ${flag}`);
    if (r.hit.length) console.log(`           登录凭证: ${r.hit.join(', ')}`);
    console.log(`           关键 Cookie: ${r.notable.join(', ') || '(无)'}`);
    console.log('');
  }

  fs.writeFileSync(path.resolve(__dirname, '..', 'output', 'login-state.json'), JSON.stringify(rows, null, 2), 'utf8');
  app.quit();
});
