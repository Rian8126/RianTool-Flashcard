// ===== State =====
let data = { folders: [] };
let editingFolderId = null;
let editingListId = null;
let studyQueue = [];
let studyOrder = localStorage.getItem('vocab_studyOrder') || 'shuffle'; // alpha | preview | shuffle
let pendingStudy = null; // { pool, deckName, ctx } —— 等用户选完顺序再开背
let curIdx = 0;
let studyCtx = null; // {folderId, listId, mode: 'all'|'hard'|'hard-all', from: 'home'|'hardwords'|'draw'}
let sessionKnown = 0, sessionDontKnow = 0;
// 背诵期间挂起云端上传：只有整轮背完、点了「返回词表 / 返回难词本」才推一次。
// 中途退出 / 全对没有新难词 → 不上传。
let studyGate = false;
// 这一轮开始前的数据快照：中途退出就整份还原，等于没背过
let studySnapshot = null;
// 背诵中点顶栏入口（词表/难词本/抽词）：记下确认退出后要去哪
let pendingNav = null;
let dirHandle = null; // FileSystemDirectoryHandle
let currentModalAction = null;
let starFilter = new Set([1,2,3,4,5]); // which star levels to study
// 难词本里被折叠起来的词表（key = 文件夹id::词表id），状态持久化
let hwCollapsed = new Set();
try { hwCollapsed = new Set(JSON.parse(localStorage.getItem('vocab_hwCollapsed') || '[]')); } catch (e) { hwCollapsed = new Set(); }

const $ = id => document.getElementById(id);

// ===== IndexedDB for dir handle =====
function idbOpen() {
  return new Promise((res, rej) => {
    const req = indexedDB.open('vocab-flash', 1);
    req.onupgradeneeded = e => { e.target.result.createObjectStore('kv'); };
    req.onsuccess = e => res(e.target.result);
    req.onerror = e => rej(e);
  });
}
async function idbSet(key, val) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(val, key);
    tx.oncomplete = res; tx.onerror = rej;
  });
}
async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const rq = db.transaction('kv').objectStore('kv').get(key);
    rq.onsuccess = () => res(rq.result); rq.onerror = rej;
  });
}

// ===== Persistence =====
async function saveData(opts) {
  localStorage.setItem('vocab_data_v2', JSON.stringify(data));
  if (dirHandle) {
    try {
      const fh = await dirHandle.getFileHandle('vocab-data.json', { create: true });
      const w = await fh.createWritable();
      await w.write(JSON.stringify(data, null, 2));
      await w.close();
    } catch(e) { console.warn('file save failed', e); }
  } else {
    console.warn('数据文件夹未连接，本次更改仅存于浏览器缓存');
  }
  // 云端推送（来自云端的写入不再回推，避免回声）
  if (!opts || !opts.fromCloud) scheduleCloudPush();
}

async function loadFromDir() {
  if (!dirHandle) return false;
  try {
    const fh = await dirHandle.getFileHandle('vocab-data.json');
    const file = await fh.getFile();
    const text = await file.text();
    data = JSON.parse(text);
    return true;
  } catch(e) { return false; }
}

// ===== 云端账号与同步 =====
// 构建时由 build-single.mjs 替换成真实时间戳，用来判断页面版本是否有更新
const APP_BUILD = '20261030-0714';

const CLOUD = {
  url: (localStorage.getItem('vocab_cloud_url') || '').replace(/\/+$/, ''),
  user: localStorage.getItem('vocab_cloud_user') || '',
  loggedIn: localStorage.getItem('vocab_cloud_logged') === '1',
  lastSync: parseInt(localStorage.getItem('vocab_cloud_last') || '0', 10) || 0,
  version: parseInt(localStorage.getItem('vocab_cloud_ver') || '0', 10) || 0,
  dirty: localStorage.getItem('vocab_cloud_dirty') === '1',
  cloudAhead: localStorage.getItem('vocab_cloud_ahead') === '1'
};
let cloudPushTimer = null, cloudBusy = false;
// 用户在「登录后询问」里选了「暂不上传」：不再自动推送，
// 直到他自己点上传 / 点立即同步。刷新后依然保持这个选择。
let cloudHold = localStorage.getItem('vocab_cloud_hold') === '1';
// 这次启动时从数据文件夹里读到了别处写入的改动（还没登录，先记下来，
// 等登录时用「文件夹里的改动」这套文案去问）
let pendingFileChange = false;
function setCloudHold(v) {
  cloudHold = !!v;
  localStorage.setItem('vocab_cloud_hold', cloudHold ? '1' : '0');
}

// 页面和 API 同源托管时（从 Worker 网址打开），自动用当前网址，不用手填
const CLOUD_SAME_ORIGIN = (location.protocol === 'http:' || location.protocol === 'https:');
if (CLOUD_SAME_ORIGIN) {
  const autoFilled = localStorage.getItem('vocab_cloud_url_auto') === '1';
  if (!CLOUD.url || autoFilled) {
    CLOUD.url = location.origin;
    localStorage.setItem('vocab_cloud_url', CLOUD.url);
    localStorage.setItem('vocab_cloud_url_auto', '1');
  }
}

function cloudReady() { return !!CLOUD.url; }

function saveCloudState() {
  localStorage.setItem('vocab_cloud_url', CLOUD.url);
  localStorage.setItem('vocab_cloud_user', CLOUD.user);
  localStorage.setItem('vocab_cloud_logged', CLOUD.loggedIn ? '1' : '0');
  localStorage.setItem('vocab_cloud_last', String(CLOUD.lastSync));
  localStorage.setItem('vocab_cloud_ver', String(CLOUD.version));
  localStorage.setItem('vocab_cloud_dirty', CLOUD.dirty ? '1' : '0');
  localStorage.setItem('vocab_cloud_ahead', CLOUD.cloudAhead ? '1' : '0');
}

function cloudApi(path, opts) {
  opts = opts || {};
  return fetch(CLOUD.url + path, {
    method: opts.method || 'GET',
    credentials: 'include',
    headers: Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {}),
    body: opts.body
  });
}

function relTime(ts) {
  if (!ts) return '从未';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 45) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return Math.floor(s / 86400) + ' 天前';
}

// —— 顶栏账号按钮 ——
function renderAccountUI() {
  const btn = $('acctBtn'), av = $('acctAvatar'), nm = $('acctName'), dot = $('acctDot');
  if (!btn) return;
  btn.classList.toggle('on', CLOUD.loggedIn);
  av.innerHTML = CLOUD.loggedIn
    ? escapeHtml((CLOUD.user[0] || '?').toUpperCase())
    : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg>';
  nm.textContent = CLOUD.loggedIn ? CLOUD.user : '登录';
  btn.title = CLOUD.loggedIn
    ? `已登录：${CLOUD.user}${CLOUD.dirty ? '（有改动待同步）' : ''}`
    : (CLOUD.dirty
        ? '有本地改动还没同步到云端，点击登录'
        : (cloudReady() ? '点击登录云端账号' : '点击登录（需先在设置里填写云端地址）'));
  dot.className = 'acct-dot';
  if (!navigator.onLine) dot.classList.add('offline');
  else if (CLOUD.loggedIn && CLOUD.dirty) dot.classList.add('dirty');
  else if (!CLOUD.loggedIn && CLOUD.dirty) dot.classList.add('unsynced'); // 未登录但本地有改动
  renderSyncFab();
}

function onAccountClick() {
  // 从设置抽屉里点「账号」时，先收起设置，避免两层遮罩叠在一起
  if ($('settingsOverlay').classList.contains('show')) closeSettings();
  CLOUD.loggedIn ? openAccountPanel() : openLogin();
}

// —— 登录 / 注册 ——
let authMode = 'login';

function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  const reg = authMode === 'register';
  $('tabLogin').classList.toggle('on', !reg);
  $('tabReg').classList.toggle('on', reg);
  $('regPass2Field').style.display = reg ? '' : 'none';
  $('authTitle').textContent = reg ? '注册云端账号' : '登录云端账号';
  $('authSub').textContent = reg ? '账号只存在你自己的 Cloudflare KV 里' : '登录后词库在你的设备之间自动同步';
  $('loginBtn').textContent = reg ? '创建账号' : '登录';
  $('loginPass').setAttribute('autocomplete', reg ? 'new-password' : 'current-password');
  loginErr('');
  setTimeout(() => { $(reg ? 'loginUser' : 'loginUser').focus(); }, 30);
}

function submitAuth() {
  authMode === 'register' ? doRegister() : doLogin();
}

function openLogin() {
  $('loginUser').value = CLOUD.user || '';
  $('loginPass').value = '';
  if ($('regPass2')) $('regPass2').value = '';
  setAuthMode('login');
  loginErr('');
  const notice = $('loginNotice'), btn = $('loginBtn');
  if (!cloudReady()) {
    notice.innerHTML = '还没有配置云端地址。请先到 <b>设置 → 数据 → 云端同步</b> 填入你的 Worker 地址，再回来登录。';
    notice.style.display = 'block';
    btn.disabled = true; btn.style.opacity = '.5';
  } else {
    notice.style.display = 'none';
    btn.disabled = false; btn.style.opacity = '1';
    checkRegisterOpen();
  }
  $('loginOverlay').classList.add('show');
  setTimeout(() => { ($('loginUser').value ? $('loginPass') : $('loginUser')).focus(); }, 60);
}

// 服务端关掉注册时，把「注册新账号」这个页签藏掉
async function checkRegisterOpen() {
  try {
    const r = await cloudApi('/api/health');
    if (!r.ok) return;
    const h = await r.json();
    if (h.registerOpen === false) {
      $('authTabs').style.display = 'none';
      if (authMode === 'register') setAuthMode('login');
    }
  } catch (e) {}
}

function closeLogin() { $('loginOverlay').classList.remove('show'); }
function loginErr(msg) {
  const e = $('loginErr');
  e.textContent = msg || '';
  e.style.display = msg ? 'block' : 'none';
}

async function doLogin() {
  const u = $('loginUser').value.trim();
  const p = $('loginPass').value;
  if (!cloudReady()) { loginErr('请先在设置里填写云端地址'); return; }
  if (!u) { loginErr('请填写账号'); $('loginUser').focus(); return; }
  if (!p) { loginErr('请填写密码'); $('loginPass').focus(); return; }
  const btn = $('loginBtn');
  btn.disabled = true; btn.textContent = '登录中…'; loginErr('');
  try {
    const r = await cloudApi('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: u, password: p, remember: $('loginRemember').checked })
    });
    if (r.ok) {
      onAuthOk(u, '已登录：' + u);
    } else {
      loginErr(await authErrorText(r, '账号或密码不正确'));
    }
  } catch (e) {
    loginErr('连不上云端，请检查地址与网络');
  } finally {
    btn.textContent = authMode === 'register' ? '创建账号' : '登录';
    btn.disabled = !cloudReady();
    btn.style.opacity = cloudReady() ? '1' : '.5';
  }
}

async function doRegister() {
  const u = $('loginUser').value.trim();
  const p = $('loginPass').value;
  const p2 = $('regPass2').value;
  if (!cloudReady()) { loginErr('请先在设置里填写云端地址'); return; }
  if (!u) { loginErr('请填写账号'); $('loginUser').focus(); return; }
  if (!p) { loginErr('请填写密码'); $('loginPass').focus(); return; }
  if (p.length < 6) { loginErr('密码至少 6 位'); $('loginPass').focus(); return; }
  if (p !== p2) { loginErr('两次输入的密码不一致'); $('regPass2').focus(); return; }
  const btn = $('loginBtn');
  btn.disabled = true; btn.textContent = '创建中…'; loginErr('');
  try {
    const r = await cloudApi('/api/register', {
      method: 'POST',
      body: JSON.stringify({ username: u, password: p, remember: $('loginRemember').checked })
    });
    if (r.ok) {
      onAuthOk(u, '账号已创建：' + u);
    } else {
      loginErr(await authErrorText(r, '注册失败'));
    }
  } catch (e) {
    loginErr('连不上云端，请检查地址与网络');
  } finally {
    btn.textContent = authMode === 'register' ? '创建账号' : '登录';
    btn.disabled = !cloudReady();
    btn.style.opacity = cloudReady() ? '1' : '.5';
  }
}

// —— 登录前的本地改动：询问要不要同步 ——
let mergeResolve = null;

function statOfData(d) {
  if (!d || !Array.isArray(d.folders)) return '0 个词表 · 0 词';
  let lists = 0, words = 0;
  d.folders.forEach(f => (f.lists || []).forEach(l => {
    lists++; words += (l.words || []).length;
  }));
  return lists + ' 个词表 · ' + words + ' 词';
}

async function peekCloud() {
  try {
    const r = await cloudApi('/api/data');
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}

function askMerge(cloudInfo, mode) {
  const title = $('mergeTitle'), sub = $('mergeSub');
  if (mode === 'file') {
    title.textContent = '文件夹里的改动要同步吗？';
    sub.textContent = '这个数据文件夹里的词库被别处改过，还没上传';
  } else {
    title.textContent = '登录前的改动要同步吗？';
    sub.textContent = '这台设备在你登录前改过词库，还没上传';
  }
  $('mergeLocalStat').textContent = statOfData(data);
  $('mergeCloudStat').textContent = statOfData(cloudInfo && cloudInfo.data);
  $('mergeOverlay').classList.add('show');
  return new Promise(res => { mergeResolve = res; });
}

function resolveMerge(choice) {
  $('mergeOverlay').classList.remove('show');
  const r = mergeResolve; mergeResolve = null;
  if (r) r(choice);
}

// 本机有没上传的改动时统一走这里：
// 云端已有数据就先问一句（合并 / 暂不上传），再合并 + 补推
// mode: 'login' 登录前攒的改动 | 'file' 数据文件夹被别处改过
async function syncLocalChanges(mode, opts) {
  opts = opts || {};
  if (!CLOUD.dirty) return 'nothing';
  const info = await peekCloud();
  let merged = false;
  if (info && info.data) {
    const choice = await askMerge(info, mode);
    if (choice === 'later') {
      // 用户说先不上传：连兜底定时器和联网/切后台的抢推也一并停掉
      setCloudHold(true);
      CLOUD.dirty = true; saveCloudState();
      renderAccountUI(); renderSyncFab();
      showToast(opts.laterToast || '已保留本机改动，点右下角上传按钮可随时同步');
      return 'later';
    }
    setCloudHold(false);
    merged = true;
  }
  await pullFromCloud(true);
  // 本地攒下的改动，拉取时已合并进来，这里补一次上传
  if (CLOUD.dirty) {
    const ok = await pushToCloud(false);
    if (ok) showToast(merged ? (opts.mergedToast || '已合并本机与云端，并上传') : (opts.pushToast || '本机改动已上传'));
  } else if (merged) {
    showToast('已合并云端数据');
  }
  return merged ? 'merged' : 'pushed';
}

async function onAuthOk(u, toast) {
  // 换了账号就把版本号归零，否则会拿上一个账号的版本去推，触发无意义的冲突合并
  if (CLOUD.user && CLOUD.user !== u) { CLOUD.version = 0; CLOUD.dirty = false; }
  CLOUD.user = u; CLOUD.loggedIn = true; saveCloudState();
  closeLogin(); renderAccountUI();
  showToast(toast);

  // 登录前攒下的改动（或文件夹里读到的改动），且云端已有数据时，先问一句
  await syncLocalChanges(pendingFileChange ? 'file' : 'login');
  pendingFileChange = false;
  scheduleAutoPull(); // 登录完就把 5 分钟自动拉取的计时挂上
}

async function authErrorText(r, fallback) {
  let info = null;
  try { info = await r.json(); } catch (e) {}
  const detail = info && info.message ? info.message : '';
  if (r.status === 429) return detail || '尝试次数过多，请稍后再试';
  if (r.status >= 500) {
    const hint = await diagnoseCloud();
    return hint || detail || ('服务端出错（HTTP ' + r.status + '），请检查 KV 绑定');
  }
  return detail || (fallback + '（HTTP ' + r.status + '）');
}

// 服务端 500 时，问一下 /api/health，把缺哪项配置说清楚
async function diagnoseCloud() {
  try {
    const r = await cloudApi('/api/health');
    if (!r.ok) return '云端 /api 接口异常（HTTP ' + r.status + '），确认 _worker.js 已部署';
    const h = await r.json();
    if (h.hasKv === false) return '服务端缺少 VOCAB_KV 绑定，加完要 Retry deployment 才生效';
    return '';
  } catch (e) { return ''; }
}

// —— 账号面板 ——
function openAccountPanel() {
  $('acctUserName').textContent = CLOUD.user || '—';
  $('acctUrl').textContent = CLOUD.url || '未配置';
  $('acctUrl').title = CLOUD.url || '';
  $('acctSyncState').innerHTML = !navigator.onLine
    ? '<span style="color:#c0392b">离线</span>'
    : (CLOUD.dirty ? '<span style="color:#c08a2b">有改动待同步</span>' : '<span style="color:#2d6a4f">已同步</span>');
  $('acctLastSync').textContent = relTime(CLOUD.lastSync);
  document.body.classList.add('drawer-open');
  $('acctOverlay').classList.add('show');
}
function closeAccount() {
  $('acctOverlay').classList.remove('show');
  if (!$('settingsOverlay').classList.contains('show')) document.body.classList.remove('drawer-open');
}

async function doLogout() {
  try { if (cloudReady()) await cloudApi('/api/logout', { method: 'POST' }); } catch (e) {}
  CLOUD.loggedIn = false; CLOUD.user = ''; CLOUD.dirty = false; CLOUD.lastSync = 0;
  CLOUD.version = 0; // 版本号属于账号，退出后清掉，避免换账号时拿错版本去推
  setCloudHold(false);
  saveCloudState();
  closeAccount();
  renderAccountUI();
  renderCloudStatus();
  showToast('已退出登录，数据仍保留在本地');
}

// —— 同步 ——
let cloudQueued = false;

// 合并云端数据：以本地为准（本地是刚改过的），云端独有的文件夹 / list / 单词补进来
function mergeCloudIntoLocal(local, cloud) {
  if (!cloud || !Array.isArray(cloud.folders)) return local;
  if (!local || !Array.isArray(local.folders)) return cloud;
  cloud.folders.forEach(cf => {
    if (!cf || !cf.id) return;
    const lf = local.folders.find(f => f && f.id === cf.id);
    if (!lf) { local.folders.push(cf); return; }
    const lLists = new Map((lf.lists || []).filter(l => l && l.id).map(l => [l.id, l]));
    (cf.lists || []).forEach(cl => {
      if (!cl || !cl.id) return;
      const ll = lLists.get(cl.id);
      if (!ll) { (lf.lists = lf.lists || []).push(cl); return; }
      mergeWordList(ll, cl);
    });
  });
  return local;
}

function mergeWordList(ll, cl) {
  ll.words = ll.words || [];
  const seen = new Set(ll.words.filter(w => w && w.word).map(w => String(w.word).trim().toLowerCase()));
  (cl.words || []).forEach(w => {
    if (!w || !w.word) return;
    const k = String(w.word).trim().toLowerCase();
    if (seen.has(k)) return;
    ll.words.push(w); seen.add(k);
  });

  ll.hardWords = ll.hardWords || [];
  const hardIdx = new Map(ll.hardWords.filter(h => h && h.word).map(h => [String(h.word).trim().toLowerCase(), h]));
  (cl.hardWords || []).forEach(h => {
    if (!h || !h.word) return;
    const k = String(h.word).trim().toLowerCase();
    const cur = hardIdx.get(k);
    if (!cur) { ll.hardWords.push(h); hardIdx.set(k, h); }
    else if ((Number(h.stars) || 1) > (Number(cur.stars) || 1)) cur.stars = Number(h.stars) || 1;
  });
}

// 改动后不再立刻自动推送：右下角出现上传按钮，超时没手动上传才兜底自动推
// 电脑有本地文件夹时是第二份副本，5 分钟够；手机只有 localStorage 一份，收紧到 60 秒
const AUTO_PUSH_MS_DESKTOP = 5 * 60 * 1000;
const AUTO_PUSH_MS_MOBILE = 60 * 1000;

function hasLocalFileCopy() { return !!dirHandle; }
function autoPushDelay() { return hasLocalFileCopy() ? AUTO_PUSH_MS_DESKTOP : AUTO_PUSH_MS_MOBILE; }

function scheduleCloudPush() {
  // 即使没登录也要记下「本地有未同步改动」：
  // 否则以后登录时会把云端数据整份盖到本地，登录前加的改动就没了
  CLOUD.dirty = true; saveCloudState(); renderAccountUI();
  // 背诵中先只记本地：等整轮背完点了返回再传，中途退出不上传
  if (studyGate) return;
  if (!cloudReady() || !CLOUD.loggedIn) return;
  renderSyncFab();
  if (cloudHold) return; // 用户明确说了先不上传，别偷偷传
  clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(() => {
    if (!CLOUD.dirty) return;
    pushToCloud(false).then(ok => { if (ok) showToast('一段时间未手动上传，已自动上传至云端'); });
  }, autoPushDelay());
}

// 右下角按钮的状态
function renderSyncFab() {
  const fab = $('syncFab'), tip = $('syncFabTip');
  if (!fab) return;
  const show = !studyGate && CLOUD.loggedIn && cloudReady() && (CLOUD.dirty || cloudBusy);
  fab.classList.toggle('show', show);
  fab.classList.toggle('dirty', !!CLOUD.dirty && !cloudBusy);
  fab.classList.toggle('busy', !!cloudBusy);
  fab.classList.toggle('pending', !!CLOUD.cloudAhead && !cloudBusy);
  fab.classList.toggle('risky', !hasLocalFileCopy());
  if (tip) {
    if (cloudBusy) {
      tip.textContent = '正在上传…';
    } else if (CLOUD.cloudAhead) {
      tip.textContent = '云端有新内容，点此合并后上传';
    } else if (cloudHold) {
      tip.textContent = '已选择暂不上传，点这里上传至云端';
    } else if (hasLocalFileCopy()) {
      tip.textContent = '数据有改动，请手动上传至云端（本机已存盘）';
    } else {
      tip.textContent = '改动只在浏览器缓存里，请尽快上传至云端';
    }
  }
  renderRefreshDot(); // 云端有新词时，刷新按钮亮绿点
}

function onFabClick() {
  if (cloudBusy) return;
  if (!CLOUD.loggedIn) { openLogin(); return; }
  pushToCloud(true);
}

// —— 右下角常驻刷新按钮：单击拉取云端，长按刷新整页 ——
let refreshPressTimer = null, refreshLongPressed = false;

async function doPullNow() {
  if (!CLOUD.loggedIn) { openLogin(); return; }
  const btn = $('refreshFab');
  btn.classList.add('spin');
  try {
    if (CLOUD.dirty) {
      // 本地有未上传的改动：不覆盖，只提示
      const ahead = await cloudHasNewer();
      if (ahead) {
        CLOUD.cloudAhead = true; saveCloudState(); renderSyncFab();
        showToast('云端有新内容，点上传按钮合并');
      } else {
        showToast('本地有改动还没上传，先点上传按钮');
      }
      return;
    }
    const ok = await pullFromCloud(true);
    if (!ok) showToast('拉取失败，请检查网络或重新登录');
  } finally {
    btn.classList.remove('spin');
    checkAppVersion();
  }
}

function hardReload() {
  if (CLOUD.dirty && !confirm('还有改动没上传到云端。刷新后本机数据不会丢，但其他设备看不到。继续刷新？')) return;
  location.reload();
}

// 页面代码有更新时，给刷新按钮亮个绿点
async function checkAppVersion() {
  try {
    const r = await fetch('version.json?_=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const j = await r.json();
    if (j && j.v && j.v !== APP_BUILD) {
      appUpdateAvailable = true;
      renderRefreshDot();
      showToast('页面有新版本，长按刷新按钮更新');
    }
  } catch (e) {}
}

(function bindRefreshFab() {
  const btn = $('refreshFab');
  if (!btn) return;
  const startPress = () => {
    refreshLongPressed = false;
    clearTimeout(refreshPressTimer);
    refreshPressTimer = setTimeout(() => { refreshLongPressed = true; hardReload(); }, 650);
  };
  const cancelPress = () => clearTimeout(refreshPressTimer);
  btn.addEventListener('pointerdown', startPress);
  btn.addEventListener('pointerup', cancelPress);
  btn.addEventListener('pointerleave', cancelPress);
  btn.addEventListener('pointercancel', cancelPress);
  btn.addEventListener('contextmenu', e => e.preventDefault()); // 手机长按别弹系统菜单
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    if (refreshLongPressed) { refreshLongPressed = false; return; }
    doPullNow();
  });
})();

// 自动路径只「看一眼」云端有没有新东西，从不改本地数据：
// 有就点亮刷新按钮的绿点，拉不拉由用户决定。
let lastAutoPull = 0;
const AUTO_PULL_MS = 5 * 60 * 1000;
let autoPullTimer = null;
function scheduleAutoPull() {
  clearTimeout(autoPullTimer);
  autoPullTimer = setTimeout(async () => {
    try { await checkCloudNews(); } catch (e) {}
    scheduleAutoPull(); // 不管这次查到没有，都重新开始 5 分钟
  }, AUTO_PULL_MS);
}
async function checkCloudNews() {
  if (!CLOUD.loggedIn || !cloudReady() || cloudBusy) return;
  if (studyGate) return; // 背诵中不打扰
  if (document.hidden || !navigator.onLine) return;
  if (document.querySelector('#view-edit.active') || document.querySelector('.modal-overlay.show')) return;
  if (Date.now() - lastAutoPull < 15000) return; // 15 秒内不重复
  lastAutoPull = Date.now();
  try {
    const ahead = await cloudHasNewer();
    if (ahead) {
      CLOUD.cloudAhead = true;
      saveCloudState();
      renderSyncFab();
      renderRefreshDot();
    }
  } catch (e) {}
}

// 刷新按钮上的绿点：云端有新词 / 页面有新版本
let appUpdateAvailable = false;
function renderRefreshDot() {
  const btn = $('refreshFab'), tip = $('refreshFabTip');
  if (!btn) return;
  const news = !!CLOUD.cloudAhead;
  btn.classList.toggle('has-update', news || appUpdateAvailable);
  if (appUpdateAvailable) tip.textContent = '页面有新版本，长按此按钮更新';
  else if (news) tip.textContent = '云端有新词，点一下拉取';
  else tip.textContent = '单击拉取云端最新（长按刷新页面）';
}

async function cloudHasNewer() {
  try {
    const r = await cloudApi('/api/data');
    if (!r.ok) return false;
    const j = await r.json();
    return (Number(j && j.version) || 0) > CLOUD.version;
  } catch (e) { return false; }
}

// 409 时把云端拉下来合并，并接受云端的版本号，然后重推
async function adoptCloudVersion(manual) {
  try {
    const r = await cloudApi('/api/data');
    if (!r.ok) return false;
    const j = await r.json();
    if (j && j.data) {
      data = mergeCloudIntoLocal(data, j.data);
      await saveData({ fromCloud: true });
      refreshCurrentView();
    }
    CLOUD.version = Number(j && j.version) || 0;
    CLOUD.dirty = true;
    saveCloudState();
    if (manual) showToast('云端有别的设备改过，已合并后重传');
    return true;
  } catch (e) { return false; }
}

async function pushToCloud(manual) {
  if (!cloudReady() || !CLOUD.loggedIn) return false;
  // 背诵没结束前，任何自动推送（定时器、online、切后台、兜底）都跳过；
  // 手动点上传按钮不受影响
  if (!manual && studyGate) return false;
  if (cloudBusy) { cloudQueued = true; return false; }  // 正忙就排队，不丢这次改动
  cloudBusy = true; renderSyncFab();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await cloudApi('/api/data', {
        method: 'PUT',
        body: JSON.stringify({ version: CLOUD.version, data: data })
      });

      if (r.status === 409) {
        // 版本冲突：合并云端再推一次，绝不丢掉本地改动
        if (attempt === 0 && await adoptCloudVersion(manual)) continue;
        CLOUD.dirty = true; saveCloudState(); renderAccountUI();
        if (manual) showToast('云端版本冲突，请再点一次「立即同步」');
        return false;
      }
      if (r.status === 401) {
        CLOUD.loggedIn = false; saveCloudState(); renderAccountUI();
        if (manual) showToast('登录已过期，请重新登录');
        return false;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);

      const j = await r.json().catch(() => ({}));
      if (j && j.version) CLOUD.version = j.version;
      CLOUD.dirty = false; CLOUD.cloudAhead = false; CLOUD.lastSync = Date.now();
      setCloudHold(false); // 已经传上去了，恢复常规自动推送
      clearTimeout(cloudPushTimer);
      saveCloudState(); renderAccountUI(); renderCloudStatus(); renderSyncFab();
      if (manual) showToast('已上传至云端');
      return true;
    }
    return false;
  } catch (e) {
    CLOUD.dirty = true; saveCloudState(); renderAccountUI(); renderSyncFab();
    if (manual) showToast('同步失败：连不上云端');
    return false;
  } finally {
    cloudBusy = false; renderSyncFab();
    if (cloudQueued && !cloudHold) { cloudQueued = false; setTimeout(() => pushToCloud(false), 400); }
    else if (cloudQueued) cloudQueued = false;
  }
}

async function pullFromCloud(manual) {
  if (!cloudReady() || !CLOUD.loggedIn) return false;
  if (CLOUD.dirty && !manual) return false; // 本地有未推的改动，别用云端覆盖
  try {
    const r = await cloudApi('/api/data');
    if (r.status === 401) {
      CLOUD.loggedIn = false; saveCloudState(); renderAccountUI();
      if (manual) showToast('登录已过期，请重新登录');
      return false;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const cloudVer = Number(j && j.version) || 0;

    if (j && j.data) {
      if (cloudVer > CLOUD.version) {
        // 本地有没推上去的改动时走合并，绝不整份覆盖
        const hadLocal = CLOUD.dirty;
        data = hadLocal ? mergeCloudIntoLocal(data, j.data) : j.data;
        CLOUD.version = cloudVer;
        CLOUD.lastSync = Date.now();
        CLOUD.cloudAhead = false;
        saveCloudState();
        await saveData({ fromCloud: true }); // 顺带写回本地文件和缓存
        refreshCurrentView();
        renderAccountUI(); renderCloudStatus(); renderSyncFab();
        if (manual) showToast(hadLocal ? '已合并云端数据' : '已拉取云端最新数据');
        else showToast('云端有新内容，已更新');
        return true;
      }
      // 云端不比本地新：只更新时间戳，dirty 保持不变，等推送
      CLOUD.lastSync = Date.now();
      saveCloudState(); renderCloudStatus();
      return true;
    }

    // 云端还是空的：把本地这份作为初始版本推上去（第一台设备登录时走这里）
    const hasLocal = data && data.folders && data.folders.length > 0;
    if (hasLocal) {
      CLOUD.version = cloudVer;
      CLOUD.dirty = true;
      saveCloudState();
      await pushToCloud(false);
      if (manual) showToast('已把本地词库上传到云端');
    }
    CLOUD.lastSync = Date.now();
    saveCloudState(); renderAccountUI(); renderCloudStatus();
    return true;
  } catch (e) {
    if (manual) showToast('拉取失败：连不上云端');
    return false;
  } finally {
    // 不管是手动点刷新、切回页面还是 5 分钟定时，只要拉过一次就重新计时
    scheduleAutoPull();
  }
}

async function syncNow() {
  if (!CLOUD.loggedIn) { closeAccount(); openLogin(); return; }
  setCloudHold(false); // 手动点同步 = 用户主动要传，解除暂缓
  showToast('正在同步…');
  // 先推：本地有改动就先把改动送上去（冲突会合并），推送成功就不必再拉
  if (CLOUD.dirty) {
    const ok = await pushToCloud(true);
    if (!ok) await pullFromCloud(true);
  } else {
    await pullFromCloud(true);
  }
  openAccountPanel();
}

function refreshCurrentView() {
  const active = document.querySelector('.view.active');
  if (!active) return;
  const name = active.id.replace('view-', '');
  if (name === 'home') renderHome();
  else if (name === 'hardwords') renderHardWords();
}

// —— 设置里的云端地址 ——
function renderCloudStatus() {
  const el = $('cloudStatusLine');
  if (!el) return;
  if (!CLOUD.url) {
    el.innerHTML = '<span style="color:#999">未配置 — 数据只保存在本地</span>';
    return;
  }
  const state = CLOUD.loggedIn
    ? '<b style="color:#2d6a4f">已登录</b>'
    : '<b style="color:#c0392b">未登录</b>';
  const auto = CLOUD.url === location.origin && CLOUD_SAME_ORIGIN
    ? '<br><span style="color:#2d6a4f;font-size:12px">已自动使用当前网址（页面与接口同源）</span>'
    : '';
  el.innerHTML = state + ' · ' + escapeHtml(CLOUD.url) + auto +
    '<br><span style="color:#aaa;font-size:12px">上次同步：' + relTime(CLOUD.lastSync) + '</span>';
}

function saveCloudUrl() {
  let v = ($('cloudUrlInput').value || '').trim().replace(/\/+$/, '');
  if (v && !/^https?:\/\//i.test(v)) v = 'https://' + v;
  CLOUD.url = v;
  // 填的就是当前网址 -> 视为自动识别；否则记为手动配置
  const isSame = CLOUD_SAME_ORIGIN && v === location.origin;
  localStorage.setItem('vocab_cloud_url_auto', isSame ? '1' : '0');
  if (!v) { CLOUD.loggedIn = false; CLOUD.user = ''; }
  saveCloudState();
  renderCloudStatus(); renderAccountUI();
  showToast(v ? '云端地址已保存' : '已清空云端地址');
}

async function testCloud() {
  if (!cloudReady()) { showToast('请先填写云端地址'); return; }
  showToast('正在测试连接…');
  try {
    const r = await cloudApi('/api/data');
    if (r.ok) showToast('连接正常，云端有数据');
    else if (r.status === 401) showToast('连接正常，但还没登录');
    else showToast('连上了，但返回 HTTP ' + r.status);
  } catch (e) {
    showToast('连不上，检查地址或 Worker 是否已部署');
  }
}

async function pickNewFolder() {
  if (!window.showDirectoryPicker) { showToast('浏览器不支持'); return; }
  try {
    const handle = await window.showDirectoryPicker();
    dirHandle = handle;
    await idbSet('dirHandle', handle);
    await loadFromDir();
    await saveData();
    renderHome();
    showToast('已切换到：' + handle.name);
  } catch(e) {}
}

async function chooseDataFolder() {
  if (!window.showDirectoryPicker) {
    showToast('当前浏览器不支持指定文件夹，数据将保存在浏览器本地');
    return;
  }
  // First, try to restore previously saved handle and request permission
  try {
    const saved = await idbGet('dirHandle');
    if (saved) {
      const perm = await saved.requestPermission({ mode: 'readwrite' });
      if (perm === 'granted') {
        dirHandle = saved;
        await loadFromDir();
        await saveData(); // push current state to file
        renderHome();
        showToast('已连接数据文件夹：' + saved.name);
        return;
      }
    }
  } catch(e) {}
  // No saved handle or permission denied - pick a new folder
  try {
    const handle = await window.showDirectoryPicker();
    dirHandle = handle;
    await idbSet('dirHandle', handle);
    const loaded = await loadFromDir();
    if (!loaded) await saveData();
    renderHome();
    showToast('数据文件夹已设置：' + handle.name);
  } catch(e) {}
}

async function restoreDirHandle() {
  if (!window.showDirectoryPicker) return false;
  try {
    const handle = await idbGet('dirHandle');
    if (!handle) return false;
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      // permission not auto-granted - 提示去设置里重新授权
      showToast('数据文件夹未授权，可在「设置 → 数据」里重新连接');
      return false;
    }
    dirHandle = handle;
    const cachedStr = JSON.stringify(data); // 本 origin 缓存里的数据
    const ok = await loadFromDir();         // 现在 data = 文件里的数据（文件是跨 origin 的唯一真相源）
    if (!ok) return false;
    if (JSON.stringify(data) === cachedStr) return false; // 一致，什么都不用做
    // 文件被别处改过（比如用桌面上的 index.html 加了词）：
    // 当作「本机有未上传的改动」，否则启动时的自动拉取会把文件里的新词覆盖掉
    CLOUD.dirty = true; saveCloudState(); renderAccountUI(); renderSyncFab();
    await saveData({ fromCloud: true }); // 文件内容同步进缓存，但不触发推送
    return true;
  } catch(e) { return false; }
}

// ===== Helpers =====
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function findFolder(fid) { return data.folders.find(f => f.id === fid); }
function findList(fid, lid) { const f = findFolder(fid); return f ? f.lists.find(l => l.id === lid) : null; }

// 词表显示顺序：默认按名称；自定义 / 锁定都用数组本身的顺序（锁定时禁止拖动）
function sortedLists(f) {
  const arr = [...(f.lists || [])];
  const fixed = f.order === 'custom' || f.order === 'locked';
  return fixed ? arr : arr.sort((a, b) => a.name.localeCompare(b.name));
}
function escapeHtml(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
function escapeAttr(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

let toastTimer;
function showToast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// 回车提交：中文输入法选词时按的回车（isComposing / keyCode 229）不能当提交
function enterToAdd(e, fn) {
  if (e.key !== 'Enter') return;
  if (e.isComposing || e.keyCode === 229) return;
  fn();
}

// ===== Modal =====
function openModal(type, extra) {
  currentModalAction = { type, extra };
  $('modalOverlay').classList.add('show');
  if (type === 'folder') { $('modalTitle').textContent = '新建文件夹名称'; }
  else if (type === 'list') { $('modalTitle').textContent = `新建词表（在 ${extra.folderName} 下）`; }
  else if (type === 'rename-folder') { $('modalTitle').textContent = '重命名文件夹'; $('modalInput').value = extra.oldName; }
  else if (type === 'rename-list') { $('modalTitle').textContent = '重命名词表'; $('modalInput').value = extra.oldName; }
  $('modalInput').value = type.includes('rename') ? extra.oldName : '';
  setTimeout(() => $('modalInput').focus(), 50);
}
function closeModal() { $('modalOverlay').classList.remove('show'); currentModalAction = null; }

function confirmExit() { pendingNav = null; $('exitOverlay').classList.add('show'); }
function closeExitDialog() { pendingNav = null; $('exitOverlay').classList.remove('show'); }
// 背诵中点顶栏入口：先弹和「退出」一样的确认框，确认后作废本轮再跳过去
function navTo(view) {
  if (studyGate) { pendingNav = view; $('exitOverlay').classList.add('show'); return; }
  // 从导航进抽词页，「返回」回词表；从难词本「背诵难词」进来时由那个函数改成回难词本
  if (view === 'draw') { drawBackTo = 'home'; showView('draw'); } else showView(view);
}
function doExit() {
  $('exitOverlay').classList.remove('show');
  // 中途退出：这一轮作废，本地也不留，云端更不传
  const from = (studyCtx && studyCtx.from) || 'home';
  const target = pendingNav;
  pendingNav = null;
  abortStudy();
  if (target) showView(target);
  else backToOrigin(from);
  showToast('本轮已作废，没有记录');
}
$('exitOverlay').addEventListener('click', e => { if (e.target === $('exitOverlay')) closeExitDialog(); });

// Suppress star warning for 1 min
function suppressStarWarnActive() {
  const t = localStorage.getItem('suppressStarWarnUntil');
  return t && Date.now() < parseInt(t);
}
function toggleSuppressStarWarnUI() {
  if (suppressStarWarnActive()) {
    localStorage.removeItem('suppressStarWarnUntil');
  } else {
    localStorage.setItem('suppressStarWarnUntil', Date.now() + 60*1000);
  }
  updateGuardBtn();
}
function updateGuardBtn() {
  const on = suppressStarWarnActive();
  const btn = $('suppressStarWarnBtn');
  btn.className = on ? 'btn btn-primary' : 'btn btn-ghost';
  btn.textContent = on ? '已开启，1分钟内不再提示' : '1分钟内不再提示取消星星确认';
}

// In-app confirm
let confirmCb = null;
function showConfirm(text, cb, okText) {
  $('confirmText').textContent = text;
  $('confirmOk').textContent = okText || '确认删除';
  confirmCb = cb;
  $('confirmOverlay').classList.add('show');
}
$('confirmCancel').onclick = () => { $('confirmOverlay').classList.remove('show'); confirmCb = null; };
$('confirmOk').onclick = () => { $('confirmOverlay').classList.remove('show'); if (confirmCb) confirmCb(); confirmCb = null; };
$('confirmOverlay').addEventListener('click', e => { if (e.target === $('confirmOverlay')) { $('confirmOverlay').classList.remove('show'); confirmCb = null; } });

// ===== Draw =====
let drawScopeSel = 'all', drawN = 10, drawSelectedFolders = new Set();
// 「仅难词本」时再按星级筛（可多选），默认 0–5 全选；0 星就是难词本里显示成「—」的已掌握词
let drawStars = new Set([0, 1, 2, 3, 4, 5]);
// 抽词页的「返回」回到哪儿：默认词表；从难词本点「背诵难词」过来时回难词本
let drawBackTo = 'home';
function leaveDraw() { showView(drawBackTo === 'hardwords' ? 'hardwords' : 'home'); }
function renderDraw() {
  drawSelectedFolders = new Set();
  drawScopeSel = 'all'; drawN = 10;
  drawStars = new Set([0, 1, 2, 3, 4, 5]);
  renderDrawFolders();
  drawScope('all'); drawCount(10);
  $('drawCustomN').value = '';
}
function renderDrawFolders() {
  $('drawFolders').innerHTML = data.folders.length === 0
    ? '<div style="color:#aaa;font-size:13px">暂无文件夹</div>'
    : data.folders.map(f => `
      <button class="btn btn-ghost draw-folder" data-fid="${f.id}" onclick="toggleDrawFolder('${f.id}')" style="font-size:13px">${escapeHtml(f.name)}</button>`).join('');
}
function toggleDrawFolder(fid) {
  if (drawSelectedFolders.has(fid)) drawSelectedFolders.delete(fid);
  else drawSelectedFolders.add(fid);
  document.querySelectorAll('.draw-folder').forEach(b => {
    const on = drawSelectedFolders.has(b.dataset.fid);
    b.style.background = on ? '#3d5a80' : '';
    b.style.color = on ? '#fff' : '';
    b.style.borderColor = on ? '#3d5a80' : '';
  });
}
// 星级胶囊：只有「仅难词本」才显示；没有该星级的词时变淡，且点了不生效
// 0 星（难词本里显示成「—」的已掌握词）也算一级，排在最右
function drawAvailStars() {
  const avail = new Set();
  data.folders.forEach(f => f.lists.forEach(l => l.hardWords.forEach(h => { avail.add(h.stars ?? 1); })));
  return avail;
}
function renderDrawStars() {
  const avail = drawAvailStars();
  let html = '';
  for (let s = 5; s >= 0; s--) {
    // 没有这个星级的词时：变淡且不显示成选中态，免得以为选了却没效果
    const has = avail.has(s);
    const on = has && drawStars.has(s);
    const label = s === 0 ? '—' : '★'.repeat(s);
    html += `<button class="btn btn-ghost draw-star" data-s="${s}" onclick="toggleDrawStar(${s})"${s === 0 ? ' title="无星级（已掌握）"' : ''}
      style="font-size:13px;padding:6px 12px;${on ? 'background:#3d5a80;color:#fff;border-color:#3d5a80;' : ''}${has ? '' : 'opacity:.35'}">${label}</button>`;
  }
  $('drawStars').innerHTML = html;
}
function toggleDrawStar(s) {
  if (!drawAvailStars().has(s)) return; // 这一级没有词，点了也没意义
  if (drawStars.has(s)) drawStars.delete(s); else drawStars.add(s);
  renderDrawStars();
}
function drawScope(s) {
  drawScopeSel = s;
  document.querySelectorAll('.draw-scope').forEach(b => {
    const on = b.dataset.scope === s;
    b.style.background = on ? '#3d5a80' : ''; b.style.color = on ? '#fff' : '';
  });
  // 星级只在「仅难词本」下出现，位置在数量之前
  $('drawStarBlock').style.display = s === 'hard' ? '' : 'none';
  if (s === 'hard') renderDrawStars();
}
function drawCount(n) {
  drawN = n;
  $('drawCustomN').value = ''; // 选了预设就清掉自定义，避免两处同时亮着
  document.querySelectorAll('.draw-count').forEach(b => {
    const on = parseInt(b.dataset.n) === n;
    b.style.background = on ? '#3d5a80' : ''; b.style.color = on ? '#fff' : '';
  });
}
// 在自定义框里打字时，取消预设按钮的高亮
function drawCustomTyped(el) {
  const v = parseInt(el.value);
  if (v > 0) {
    document.querySelectorAll('.draw-count').forEach(b => { b.style.background = ''; b.style.color = ''; });
  } else {
    document.querySelectorAll('.draw-count').forEach(b => {
      const on = parseInt(b.dataset.n) === drawN;
      b.style.background = on ? '#3d5a80' : ''; b.style.color = on ? '#fff' : '';
    });
  }
}
function startDraw() {
  const custom = parseInt($('drawCustomN').value);
  if (custom > 0) drawN = custom;
  if (drawSelectedFolders.size === 0) { showToast('请至少选一个词表文件夹'); return; }
  if (drawScopeSel === 'hard' && ![...drawAvailStars()].some(s => drawStars.has(s))) { showToast('请至少选一个星级'); return; }
  const pool = [];
  data.folders.forEach(f => {
    if (!drawSelectedFolders.has(f.id)) return;
    f.lists.forEach(l => {
      const src = drawScopeSel === 'hard'
        ? l.hardWords.filter(h => drawStars.has(h.stars ?? 1))
        : l.words;
      src.forEach(w => pool.push({ ...w, _fid: f.id, _lid: l.id }));
    });
  });
  if (pool.length === 0) { showToast(drawScopeSel === 'hard' ? '所选范围内没有符合星级的难词' : '所选范围内没有单词'); return; }
  // drawN = 0 表示「全部」
  const take = drawN > 0 ? Math.min(drawN, pool.length) : pool.length;
  // 抽哪些词是随机的，抽出来之后按上次选定的顺序排列
  studyQueue = applyStudyOrder(shuffle(pool).slice(0, take), studyOrder);
  studyCtx = { mode: 'draw', from: 'draw', dontKnowWords: [], pool: [...studyQueue], deckName: `抽词 ${take} 个` };
  beginStudy(`抽词 ${take} 个`);
}
// ===== Settings =====
function settingsTab(cat) {
  document.querySelectorAll('.drawer-tab').forEach(el => {
    el.classList.toggle('on', el.dataset.cat === cat);
  });
  $('settings-panel-data').style.display = cat === 'data' ? '' : 'none';
  $('settings-panel-appearance').style.display = cat === 'appearance' ? '' : 'none';
  $('settings-panel-guard').style.display = cat === 'guard' ? '' : 'none';
  if (cat === 'appearance') updateThemeButtons();
}

// ===== Theme =====
function applyTheme() {
  const t = localStorage.getItem('vocab_theme') || 'auto';
  const isDark = t === 'dark' || (t === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.body.classList.toggle('dark', isDark);
}
function setTheme(t) {
  localStorage.setItem('vocab_theme', t);
  applyTheme();
  updateThemeButtons();
}
function updateThemeButtons() {
  const t = localStorage.getItem('vocab_theme') || 'auto';
  document.querySelectorAll('.theme-btn').forEach(b => {
    const on = b.dataset.theme === t;
    b.style.background = on ? '#3d5a80' : '';
    b.style.color = on ? '#fff' : '';
  });
}
applyTheme();
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
function openSettings() {
  const el = $('settingsDataLoc');
  if (dirHandle) {
    el.innerHTML = '<b style="color:#2d6a4f">已连接</b> · 📁 ' + dirHandle.name;
  } else {
    el.innerHTML = '<b style="color:#c0392b">未连接</b> — 数据仅存于浏览器缓存';
  }
  settingsTab('data');
  $('cloudUrlInput').value = CLOUD.url;
  renderCloudStatus();
  updateGuardBtn();
  document.querySelectorAll('.nav-link').forEach(b => b.classList.remove('active'));
  document.querySelector('.nav-link[data-view="settings"]').classList.add('active');
  document.body.classList.add('drawer-open');
  $('settingsOverlay').classList.add('show');
}
function closeSettings() {
  $('settingsOverlay').classList.remove('show');
  if (!$('acctOverlay').classList.contains('show')) document.body.classList.remove('drawer-open');
  const activeView = document.querySelector('.view.active');
  if (activeView) {
    const name = activeView.id.replace('view-','');
    document.querySelectorAll('.nav-link[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  }
}
$('settingsOverlay').addEventListener('click', e => { if (e.target === $('settingsOverlay')) closeSettings(); });

// ===== Search =====
function doSearch(q) {
  const box = $('searchResults');
  q = q.trim().toLowerCase();
  if (!q) { box.style.display = 'none'; return; }
  const listHits = [];
  const wordHits = [];
  data.folders.forEach(f => f.lists.forEach(l => {
    if (l.name.toLowerCase().includes(q)) listHits.push({ folder: f, list: l });
    const matched = [];
    l.words.forEach(w => {
      if (w.word && (w.word.toLowerCase().includes(q) || (w.meaning && w.meaning.toLowerCase().includes(q)))) matched.push(w);
    });
    l.hardWords.forEach(w => {
      if (w.word && (w.word.toLowerCase().includes(q) || (w.meaning && w.meaning.toLowerCase().includes(q)))) matched.push(w);
    });
    if (matched.length) wordHits.push({ folder: f, list: l, words: matched });
  }));
  let html = '';
  if (listHits.length === 0 && wordHits.length === 0) {
    html = '<div style="padding:16px;color:#aaa;font-size:13px;text-align:center">无匹配结果</div>';
  } else {
    if (listHits.length) {
      html += '<div style="padding:8px 16px;font-size:11px;color:#aaa;background:#faf8f3">词表</div>';
      html += listHits.map(r => `
        <div onclick="openListModal('${r.folder.id}','${r.list.id}')" class="search-result-item" style="padding:10px 16px;cursor:pointer;border-bottom:1px solid #f5f2ed">
          <div style="font-size:14px;font-weight:600">${escapeHtml(r.list.name)}</div>
          <div style="font-size:12px;color:#999">${escapeHtml(r.folder.name)} · ${r.list.words.length} 词 · ${r.list.hardWords.length} 难词</div>
        </div>`).join('');
    }
    if (wordHits.length) {
      html += '<div style="padding:8px 16px;font-size:11px;color:#aaa;background:#faf8f3">单词</div>';
      let count = 0;
      wordHits.forEach(h => {
        h.words.slice(0, 8).forEach(w => {
          if (count >= 40) return;
          count++;
          html += `
          <div onclick="openListModal('${h.folder.id}','${h.list.id}','${w.word.replace(/'/g,"\\'")}')" class="search-result-item" style="padding:9px 16px;cursor:pointer;border-bottom:1px solid #f5f2ed">
            <div style="font-size:14px;font-weight:600">${escapeHtml(w.word)} <span style="font-size:12px;font-weight:400;color:#666">${escapeHtml(w.meaning || '')}</span></div>
            <div style="font-size:12px;color:#999">${escapeHtml(h.folder.name)} · ${escapeHtml(h.list.name)}</div>
          </div>`;
        });
      });
    }
  }
  box.innerHTML = html;
  box.style.display = 'block';
}

// 搜索：平时只是一个放大镜，点开才展开成输入框
function toggleSearch(force) {
  const wrap = $('searchWrap'), head = document.querySelector('.home-header');
  if (!wrap) return;
  const open = force === undefined ? !wrap.classList.contains('open') : !!force;
  wrap.classList.toggle('open', open);
  if (head) head.classList.toggle('searching', open);
  if (open) {
    setTimeout(() => { const i = $('searchInput'); if (i) i.focus(); }, 90);
  } else {
    const i = $('searchInput');
    if (i) i.value = '';
    doSearch('');
  }
}

// 手机端菜单抽屉（桌面不显示，调用也无副作用）
function toggleNavSheet(force) {
  const sheet = $('navSheet'), scrim = $('navScrim');
  if (!sheet) return;
  const open = force === undefined ? !sheet.classList.contains('open') : !!force;
  sheet.classList.toggle('open', open);
  if (scrim) scrim.classList.toggle('open', open);
}
function closeNavSheet() { toggleNavSheet(false); }

document.addEventListener('click', e => {
  if (!e.target.closest('#searchInput') && !e.target.closest('#searchResults')) {
    $('searchResults').style.display = 'none';
  }
  // 点到搜索以外的地方就收起来
  const wrap = $('searchWrap');
  if (wrap && wrap.classList.contains('open') && !e.target.closest('#searchWrap')) toggleSearch(false);
  // 排列方式菜单：点外面收起来
  if ($('sortMenu').classList.contains('open') && !e.target.closest('#sortMenu') && !e.target.closest('.order-btn')) closeSortMenu();
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if ($('sortMenu').classList.contains('open')) { closeSortMenu(); return; }
  if ($('navSheet') && $('navSheet').classList.contains('open')) { closeNavSheet(); return; }
  if ($('searchWrap') && $('searchWrap').classList.contains('open')) toggleSearch(false);
});

// 滚动或改窗口大小时菜单位置就失效了，直接收起
window.addEventListener('scroll', () => { if ($('sortMenu').classList.contains('open')) closeSortMenu(); }, true);
window.addEventListener('resize', () => { if ($('sortMenu').classList.contains('open')) closeSortMenu(); });

// ===== List View Modal =====
let lmFid = null, lmLid = null, lmOnlyHard = false;
let lmMulti = false, lmSelected = new Set();
// 释义遮盖：只是展示层开关，不写数据；lmRevealed 记录本次弹窗内已揭晓的词
let lmMask = localStorage.getItem('vocab_lmMask') === '1';
let lmRevealed = new Set();
// 编辑模式：默认关闭，避免「点一下看释义」被误当成改内容
let lmEditMode = false;
function syncLmMaskUI() {
  const btn = $('lmMaskBtn');
  // 文字固定不变，只靠颜色（.on）表示开/关，避免「遮盖释义」变「显示释义」让人误以为是另一个功能
  btn.classList.toggle('on', lmMask);
  btn.title = lmMask ? '遮盖释义：已开启，点此关闭（全部显示）' : '遮盖释义：已关闭，点此开启（用灰块盖住释义）';
}
function syncLmEditUI() {
  const btn = $('lmEditBtn');
  btn.classList.toggle('on', lmEditMode);
  btn.title = lmEditMode ? '编辑模式已开启：可直接点单词/释义修改，点此关闭' : '编辑模式关闭：只能看，点此开启后可修改单词和释义';
}
function lmToggleMask() {
  lmMask = !lmMask;
  localStorage.setItem('vocab_lmMask', lmMask ? '1' : '0');
  lmRevealed.clear();
  syncLmMaskUI();
  renderLmWords();
}
function lmToggleEdit() {
  lmEditMode = !lmEditMode;
  if (lmEditMode) lmHideTip(); // 进入编辑模式就不再弹悬窗，免得挡着改字
  syncLmEditUI();
  renderLmWords();
}
// 点灰块揭晓，再点文字重新盖上，可反复
function lmToggleReveal(word) {
  if (!lmMask) return;
  if (lmRevealed.has(word)) lmRevealed.delete(word); else lmRevealed.add(word);
  renderLmWords();
}
// 释义单元格：遮盖时是一根定宽灰条；揭晓后未开编辑模式则可再点回去
function lmMeaningCell(word, meaning, editIdx) {
  const canEdit = lmEditMode && editIdx != null;
  const text = escapeHtml(meaning || '');
  const wAttr = `data-word="${escapeAttr(word)}" onclick="event.stopPropagation();lmToggleReveal(this.dataset.word)"`;
  if (lmMask && !lmRevealed.has(word)) {
    return { cls: 'lm-meaning', extra: `${wAttr} title="点击显示释义"`, inner: '<span class="lm-maskbar"></span>' };
  }
  if (lmMask && !canEdit) {
    return { cls: 'lm-meaning lm-remask', extra: `${wAttr} title="点击重新遮盖"`, inner: text };
  }
  return {
    cls: 'lm-meaning',
    extra: canEdit
      ? `contenteditable="true" onblur="lmSaveEdit(${editIdx},'meaning',this.textContent.trim())" onclick="event.stopPropagation()"`
      : 'onclick="event.stopPropagation()"',
    inner: text
  };
}

// ===== 单词信息小窗：点行尾的 ⓘ 弹出（固定尺寸，以图标为中心） =====
let lmInfoAnchor = null;
function lmHideTip() {
  lmInfoAnchor = null;
  $('lmTip').classList.remove('show');
}
// 行尾信息按钮：内联 SVG 的 ⓘ，不用 emoji
// masked=true 时（当前视图里这个词的释义还盖着），小窗只显示英文、不剧透释义
function lmInfoBtn(word, meaning, masked) {
  return `<button class="lm-info" title="查看单词信息" aria-label="查看单词信息"
    data-word="${escapeAttr(word)}" data-meaning="${escapeAttr(meaning || '')}" data-masked="${masked ? '1' : '0'}"
    onclick="event.stopPropagation();lmToggleInfo(this)">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
      <circle cx="12" cy="12" r="9"/><path d="M12 11.2v5.6"/><path d="M12 7.4h.01"/>
    </svg>
  </button>`;
}
function lmToggleInfo(btn) {
  const tip = $('lmTip');
  // 再点同一个图标 = 收起
  if (lmInfoAnchor === btn && tip.classList.contains('show')) { lmHideTip(); return; }
  lmInfoAnchor = btn;
  const word = btn.dataset.word || '';
  // 开着「遮盖释义」且这个词还没点开时，小窗里也不给释义，免得自测时被剧透
  const masked = btn.dataset.masked === '1';
  const meaning = masked ? '' : (btn.dataset.meaning || '').trim();
  $('lmTipWord').textContent = word;
  $('lmTipMeaning').textContent = meaning;
  $('lmTipMeaning').style.display = meaning ? '' : 'none';
  tip.classList.add('show'); // 先上屏才能量到真实尺寸
  const r = btn.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  // 以图标中心为中心；贴近视口边缘时夹回可视区域
  const left = Math.max(8, Math.min(cx - w / 2, window.innerWidth - w - 8));
  const top  = Math.max(8, Math.min(cy - h / 2, window.innerHeight - h - 8));
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}
function openListModal(fid, lid, targetWord) {
  lmFid = fid; lmLid = lid; lmOnlyHard = false;
  const l = findList(fid, lid);
  if (!l) return;
  $('listModalTitle').textContent = l.name;
  lmRevealed.clear();
  lmEditMode = false;
  syncLmHardUI();
  syncLmMaskUI();
  syncLmEditUI();
  renderLmWords();
  $('listModalOverlay').classList.add('show');
  $('searchResults').style.display = 'none';
  $('searchInput').value = '';
  if (targetWord) {
    // 要等弹窗从 display:none 变成可见、列表真正有了高度之后再滚，
    // 否则 scrollIntoView 作用在一个还没有布局的列表上，等于空操作
    setTimeout(() => {
      const rows = [...document.querySelectorAll('#lmWordList > div')];
      const match = rows.find(r => r.dataset.word === targetWord);
      if (match) match.scrollIntoView({ block: 'center' });
    }, 0);
  }
}
// 筛选状态（lmOnlyHard）与添加表单可见性是两个独立关注点：
// 前者决定「看什么」，后者只是「仅难词视图下不允许新增单词」的连带结果，
// 统一由本函数从 lmOnlyHard 推导，避免两处手写样式各自漂移
function syncLmHardUI() {
  const btn = $('lmToggleHard');
  // 同上：文字固定为「仅难词」，开/关只看有没有颜色
  btn.classList.toggle('on-hard', lmOnlyHard);
  btn.title = lmOnlyHard ? '仅难词：已开启，点此显示全部单词' : '仅难词：已关闭，点此只看难词';
  $('lmAddForm').style.display = lmOnlyHard ? 'none' : 'flex';
}
function lmToggleHard() {
  lmOnlyHard = !lmOnlyHard;
  syncLmHardUI();
  renderLmWords();
}
function closeListModal() {
  $('listModalOverlay').classList.remove('show');
  lmHideTip();
  lmFid = null; lmLid = null;
  // refresh underlying views
  showView(document.querySelector('.view.active').id.replace('view-',''));
}
function renderLmWords() {
  const l = findList(lmFid, lmLid);
  if (!l) return;
  lmHideTip();
  let display, title;
  if (lmOnlyHard) {
    display = l.hardWords.map(h => ({ ...h, _origWord: h.word }));
    title = `${l.name} · 难词 ${l.hardWords.length}`;
  } else {
    display = l.words;
    title = `${l.name} · ${l.words.length} 词`;
  }
  $('listModalTitle').textContent = title;
  if (lmOnlyHard) {
    display = [...display].sort((a,b) => (b.stars ?? 1) - (a.stars ?? 1));
    $('lmWordList').innerHTML = display.length === 0
      ? '<div style="padding:40px;text-align:center;color:#aaa;font-size:13px">该词表暂无难词</div>'
      : display.map(h => {
          const origIdx = l.words.findIndex(w => w.word === h.word);
          const mc = lmMeaningCell(h.word, h.meaning, null);
          return `<div class="lm-row">
            <div class="lm-star" style="color:#e8a838;font-size:13px">${'★'.repeat(h.stars||1)}</div>
            <div class="lm-main">
              <div class="lm-word">${escapeHtml(h.word)}</div>
              <div class="${mc.cls}" ${mc.extra}>${mc.inner}</div>
            </div>
            <span class="lm-rowacts">
              ${lmInfoBtn(h.word, h.meaning, lmMask && !lmRevealed.has(h.word))}
              <button onclick="lmRemoveHard('${h.word.replace(/'/g,"\\'")}')" style="color:#c0392b;font-size:12px;padding:3px 8px;border-radius:5px;white-space:nowrap;flex-shrink:0">移出难词本</button>
            </span>
          </div>`;
        }).join('');
  } else {
    $('lmWordList').innerHTML = display.map((w,i) => {
      const hw = l.hardWords.find(h => h.word === w.word);
      const starCount = hw ? (hw.stars || 1) : 0;
      const starChar = starCount > 0 ? '★'.repeat(starCount) : '☆';
      const starColor = starCount > 0 ? '#e8a838' : '#ccc';
      const sel = lmSelected.has(i);
      const checkbox = lmMulti ? `<div onclick="lmToggleSel(${i})" style="min-width:22px;width:22px;height:22px;border-radius:50%;border:2px solid ${sel?'#3d5a80':'#ccc'};background:${sel?'#3d5a80':'transparent'};cursor:pointer;display:flex;align-items:center;justify-content:center;color:#fff;font-size:13px">${sel?'✓':''}</div>` : '';
      const starEl = lmMulti ? '' : `<div class="lm-star" style="color:${starColor}" onclick="lmToggleStarIdx(${i})">${starChar}</div>`;
      const delBtn = lmMulti ? '' : `<button onclick="lmDeleteWord(${i})" style="color:#c0392b;font-size:12px;padding:3px 8px;border-radius:5px">删除</button>`;
      const rowActs = lmMulti ? '' : `<span class="lm-rowacts">${lmInfoBtn(w.word, w.meaning, lmMask && !lmRevealed.has(w.word))}${delBtn}</span>`;
      const mc = lmMeaningCell(w.word, w.meaning, i);
      const wordAttrs = lmEditMode
        ? `contenteditable="true" onblur="lmSaveEdit(${i},'word',this.textContent.trim())" onclick="event.stopPropagation()"`
        : `onclick="event.stopPropagation()"`;
      return `<div class="lm-row" data-word="${escapeHtml(w.word)}" style="cursor:${lmMulti?'pointer':'default'}" ${lmMulti?`onclick="lmToggleSel(${i})"`:''}>
        ${checkbox}
        ${starEl}
        <div class="lm-main">
          <div class="lm-word" ${wordAttrs}>${escapeHtml(w.word)}</div>
          <div class="${mc.cls}" ${mc.extra}>${mc.inner}</div>
        </div>
        ${rowActs}
      </div>`;
    }).join('') || '<div style="padding:40px;text-align:center;color:#aaa;font-size:13px">词表为空</div>';
  }
  if (lmMulti) $('lmSelCount').textContent = `已选 ${lmSelected.size} 个`;
}
async function lmSaveEdit(idx, field, val) {
  if (!val) return;
  const l = findList(lmFid, lmLid);
  l.words[idx][field] = val;
  await saveData();
}
async function lmToggleStarIdx(idx) {
  const l = findList(lmFid, lmLid);
  const w = l.words[idx];
  if (!w) return;
  const hw = l.hardWords.find(h => h.word === w.word);
  if (hw) {
    const stars = hw.stars || 1;
    if (stars >= 2 && !suppressStarWarnActive()) {
      showConfirm(`该词的星星数大于1，说明你还不太熟哦，取消星星后该词将直接踢出难词本`, () => {
        l.hardWords = l.hardWords.filter(h => h.word !== w.word);
        saveData();
        renderLmWords();
      }, '确认取消');
      return;
    }
    l.hardWords = l.hardWords.filter(h => h.word !== w.word);
  } else {
    l.hardWords.push({ word: w.word, meaning: w.meaning, stars: 1 });
  }
  await saveData();
  renderLmWords();
}
async function lmRemoveHard(word) {
  const l = findList(lmFid, lmLid);
  l.hardWords = l.hardWords.filter(h => h.word !== word);
  await saveData();
  renderLmWords();
}
async function lmAddWord() {
  const w = $('lmWord').value.trim();
  const m = $('lmMeaning').value.trim();
  // 英文和中文都必须填，缺一个就不让加
  if (!w) { showToast('请填写英文单词'); $('lmWord').focus(); return; }
  if (!m) { showToast('请填写中文释义'); $('lmMeaning').focus(); return; }
  const l = findList(lmFid, lmLid);
  l.words.push({ word: w, meaning: m });
  $('lmWord').value = ''; $('lmMeaning').value = '';
  await saveData();
  renderLmWords();
  $('lmWord').focus();
}
async function lmDeleteWord(i) {
  const l = findList(lmFid, lmLid);
  const w = l.words[i];
  showConfirm(`是否删除「${w.word}」？`, async () => {
    l.words.splice(i, 1);
    await saveData();
    renderLmWords();
  }, '确认删除');
}
function lmToggleMulti() {
  lmMulti = !lmMulti;
  lmSelected.clear();
  $('lmMultiBtn').classList.toggle('on', lmMulti);
  $('lmMultiBar').style.display = lmMulti ? 'flex' : 'none';
  renderLmWords();
}
function lmToggleSel(i) {
  if (lmSelected.has(i)) lmSelected.delete(i); else lmSelected.add(i);
  renderLmWords();
}
function lmSelectAll() {
  const l = findList(lmFid, lmLid);
  if (lmSelected.size === l.words.length) lmSelected.clear();
  else { lmSelected.clear(); for (let i = 0; i < l.words.length; i++) lmSelected.add(i); }
  renderLmWords();
}
function lmDeleteSelected() {
  if (lmSelected.size === 0) return;
  const n = lmSelected.size;
  showConfirm(`是否删除选中的 ${n} 个词？`, async () => {
    const l = findList(lmFid, lmLid);
    const toRemove = [...lmSelected].sort((a,b) => b-a);
    toRemove.forEach(i => l.words.splice(i, 1));
    lmSelected.clear();
    await saveData();
    renderLmWords();
  }, '确认删除');
}
// 预览弹窗：点击遮罩（窗口外）不关闭，只能通过右上角 ✕ 退出，避免看词时误触丢进度
// 信息小窗改为点击触发：点别处 / 滚动列表就收起（图标自己的点击已 stopPropagation）
document.addEventListener('click', e => {
  if (e.target.closest && e.target.closest('.lm-info')) return;
  lmHideTip();
});
$('lmWordList').addEventListener('scroll', lmHideTip, { passive: true });
$('hwContainer').addEventListener('scroll', lmHideTip, { passive: true });
$('lmWord').addEventListener('keydown', e => enterToAdd(e, lmAddWord));
$('lmMeaning').addEventListener('keydown', e => enterToAdd(e, lmAddWord));

$('modalConfirm').onclick = async () => {
  const name = $('modalInput').value.trim();
  if (!name) { showToast('请输入名称'); return; }
  const a = currentModalAction;
  if (a.type === 'folder') {
    data.folders.push({ id: uid(), name, lists: [], collapsed: false });
  } else if (a.type === 'list') {
    const f = findFolder(a.extra.folderId);
    if (f) f.lists.push({ id: uid(), name, words: [], hardWords: [] });
  } else if (a.type === 'rename-folder') {
    const f = findFolder(a.extra.folderId);
    if (f) f.name = name;
  } else if (a.type === 'rename-list') {
    const l = findList(a.extra.folderId, a.extra.listId);
    if (l) l.name = name;
  }
  await saveData();
  closeModal();
  renderHome();
};
$('modalInput').addEventListener('keydown', e => enterToAdd(e, () => $('modalConfirm').click()));
$('modalOverlay').addEventListener('click', e => { if (e.target === $('modalOverlay')) closeModal(); });

// ===== CSV =====
function parseCSV(text) {
  const rows = []; let cur='', inQ=false; let row=[];
  for (let i=0;i<text.length;i++) {
    const c=text[i];
    if(inQ){ if(c==='"'){ if(text[i+1]==='"'){cur+='"';i++;} else inQ=false; } else cur+=c; }
    else {
      if(c==='"') inQ=true;
      else if(c===','){row.push(cur);cur='';}
      else if(c==='\n'||c==='\r'){ if(c==='\r'&&text[i+1]==='\n')i++; row.push(cur);cur=''; if(row.some(f=>f.trim()))rows.push(row); row=[]; }
      else cur+=c;
    }
  }
  row.push(cur); if(row.some(f=>f.trim())) rows.push(row);
  let s=0;
  if(rows.length){const f=rows[0][0]?rows[0][0].trim().toLowerCase():''; if(['word','english','英文','单词','term'].includes(f))s=1;}
  const words=[];
  for(let i=s;i<rows.length;i++){const r=rows[i]; if(!r[0]||!r[0].trim())continue; words.push({word:r[0].trim(),meaning:(r[1]||'').trim()});}
  return words;
}

// ===== Render Home =====
// 词表行右侧的「上次背诵」：7 天内用相对说法，再早显示日期，没背过显示未背过
function lastStudiedLabel(l) {
  const t = l && l.lastStudied;
  if (!t) return '未背过';
  const d = new Date(t);
  if (isNaN(d.getTime())) return '未背过';
  const now = new Date();
  const dayStart = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (days <= 0) return '今天背过';
  if (days === 1) return '昨天背过';
  if (days < 7) return days + ' 天前背过';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) return '上次 ' + mm + '-' + dd;
  return '上次 ' + d.getFullYear() + '-' + mm + '-' + dd;
}
function lastStudiedTitle(l) {
  if (!l || !l.lastStudied) return '还没背过这个词表';
  const d = new Date(l.lastStudied);
  if (isNaN(d.getTime())) return '还没背过这个词表';
  const p = n => String(n).padStart(2, '0');
  return `上次背诵：${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function renderHome() {
  const c = $('listContainer');
  if (data.folders.length === 0) {
    c.innerHTML = `<div class="empty-state">
      <div class="empty-icon">Aa</div>
      <div class="empty-title">开始建立你的词表</div>
      <div class="empty-desc">先新建一个文件夹（如 SAT难词），再在里面上传 CSV 词表。词表数据保存在你指定的本地文件夹中。</div>
      <button class="btn btn-primary" onclick="openModal('folder')">+ 新建文件夹</button>
    </div>`;
    return;
  }
  c.innerHTML = [...data.folders].sort((a,b) => a.name.localeCompare(b.name)).map(f => {
    const totalHard = f.lists.reduce((s,l) => s + l.hardWords.length, 0);
    const totalWords = f.lists.reduce((s,l) => s + l.words.length, 0);
    return `<div class="folder ${f.collapsed?'collapsed':''}">
      <div class="folder-head" onclick="toggleFolder('${f.id}')">
        <div class="folder-name">
          <span class="folder-toggle">▼</span>
          ${escapeHtml(f.name)}
        </div>
        <div style="display:flex;align-items:center;gap:12px">
          <span class="folder-meta">${f.lists.length} 个词表 · ${totalWords} 词 · ${totalHard} 难词</span>
          <div class="folder-actions" onclick="event.stopPropagation()">
            <button class="order-btn" title="选择排列方式" onclick="openSortMenu(event,'${f.id}')">${orderLabel(f)}</button>
            <button onclick="openModal('list',{folderId:'${f.id}',folderName:'${escapeHtml(f.name)}'})">+ List</button>
            <button onclick="openModal('rename-folder',{folderId:'${f.id}',oldName:'${escapeHtml(f.name)}'})">重命名</button>
            <button onclick="deleteFolder('${f.id}')">删除</button>
          </div>
        </div>
      </div>
      ${f.collapsed?'':`<div class="list-items" data-fid="${f.id}">
        ${f.lists.length === 0 ? '<div style="padding:12px 16px;color:#aaa;font-size:13px">暂无词表，点上方 + List 新建或上传 CSV</div>' : ''}
        ${sortedLists(f).map((l) => `
          <div class="list-item${f.order === 'custom' ? ' has-move' : ''}" data-lid="${l.id}">
            ${f.order === 'custom' ? `<span class="drag-handle" title="按住拖动调整顺序">⠿</span>` : ''}
            <div class="list-info" onclick="startStudyList('${f.id}','${l.id}')">
              <div class="list-name">${escapeHtml(l.name)}</div>
              <div class="list-meta">
                <span class="list-counts">${l.words.length} 词 · <span class="hard-badge">${l.hardWords.length} 难词</span></span>
                <span class="list-last" title="${lastStudiedTitle(l)}">${lastStudiedLabel(l)}</span>
              </div>
            </div>
            <div class="list-actions">
              <button class="act-btn act-study" onclick="startStudyList('${f.id}','${l.id}')">开始背诵</button>
              <button class="act-btn act-edit" onclick="openListModal('${f.id}','${l.id}')">预览</button>
              <button class="act-btn act-edit" onclick="editList('${f.id}','${l.id}')">编辑</button>
              <span class="act-icons">
                <button class="act-btn act-icon" title="上传 CSV" onclick="uploadCSVToList('${f.id}','${l.id}')">↑</button>
                <button class="act-btn act-icon" title="重命名" onclick="openModal('rename-list',{folderId:'${f.id}',listId:'${l.id}',oldName:'${escapeHtml(l.name)}'})">✎</button>
                <button class="act-btn act-icon" title="删除" onclick="deleteList('${f.id}','${l.id}')">✕</button>
              </span>
            </div>
          </div>
        `).join('')}
      </div>`}
    </div>`;
  }).join('');
}

function toggleFolder(fid) {
  const f = findFolder(fid);
  if (f) { f.collapsed = !f.collapsed; renderHome(); }
}

// 排序方式：点按钮弹出菜单自己选（按名称 / 自定义 / 锁定），不再循环切换
function orderLabel(f) {
  if (f.order === 'custom') return '⠿ 自定义';
  if (f.order === 'locked') return '🔒 锁定';
  return '⇅ 按名称';
}

const ORDER_OPTIONS = [
  { key: 'name',   ico: '⇅', name: '按名称', desc: '按首字自动排序' },
  { key: 'custom', ico: '⠿', name: '自定义', desc: '按住 ⠿ 拖动调整' },
  { key: 'locked', ico: '🔒', name: '锁定',   desc: '顺序固定，拖动不生效' }
];

let sortMenuFid = null;

function currentOrder(f) {
  return (f.order === 'custom' || f.order === 'locked') ? f.order : 'name';
}

function openSortMenu(e, fid) {
  if (e) { e.stopPropagation(); e.preventDefault(); }
  const f = findFolder(fid);
  if (!f) return;
  const menu = $('sortMenu');
  const cur = currentOrder(f);
  sortMenuFid = fid;
  menu.innerHTML = `<div class="sort-menu-title">排列方式</div>` + ORDER_OPTIONS.map(o => `
    <button class="sort-opt${o.key === cur ? ' on' : ''}" onclick="chooseOrder('${o.key}')">
      <span class="so-ico">${o.ico}</span>
      <span class="so-main">
        <span class="so-name">${o.name}</span>
        <span class="so-desc">${o.desc}</span>
      </span>
      <span class="so-check">✓</span>
    </button>`).join('');
  menu.classList.add('open');

  // 贴着按钮下方弹出，超出屏幕就翻到上方 / 往里收
  const btn = e && e.currentTarget;
  const r = btn ? btn.getBoundingClientRect() : { left: 20, top: 60, bottom: 60 };
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function closeSortMenu() {
  const menu = $('sortMenu');
  if (menu) menu.classList.remove('open');
  sortMenuFid = null;
}

function chooseOrder(order) {
  const fid = sortMenuFid;
  closeSortMenu();
  const f = findFolder(fid);
  if (!f) return;
  if (currentOrder(f) === order) return; // 已经是这个方式，不用动
  // 按名称会真的重排数组，自定义顺序回不来，先提醒一句
  if (order === 'name') {
    showConfirm('选择按名称排列后，原有的自定义排列顺序有可能会被改变且无法恢复。',
      () => applyOrder(fid, 'name'), '按名称排列');
    return;
  }
  applyOrder(fid, order);
}

function applyOrder(fid, order) {
  const f = findFolder(fid);
  if (!f) return;
  if (order === 'name') {
    f.lists = [...f.lists].sort((a, b) => a.name.localeCompare(b.name));
  }
  f.order = order;
  saveData(); renderHome();
  showToast(order === 'name' ? '已按名称排列'
    : order === 'custom' ? '自定义排列：按住 ⠿ 拖动调整'
    : '已锁定顺序：拖动不会打乱，滑动时不误触');
}

// ===== 自定义排序：拖动 ⠿ 调整词表顺序（鼠标 / 触屏通用）=====
let dragState = null;

function onDragStart(e, handle) {
  if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
  const row = handle.closest('.list-item');
  const container = row && row.closest('.list-items');
  if (!row || !container || dragState) return;
  e.preventDefault();

  const rect = row.getBoundingClientRect();
  // 占位块：把行从文档流里摘出来时，用同高的空块顶住，避免其他行跳位
  const ph = document.createElement('div');
  ph.className = 'drag-ph';
  ph.style.height = rect.height + 'px';
  container.insertBefore(ph, row);

  row.classList.add('dragging');
  row.style.position = 'fixed';
  row.style.left = rect.left + 'px';
  row.style.top = rect.top + 'px';
  row.style.width = rect.width + 'px';
  row.style.height = rect.height + 'px';
  row.style.margin = '0';

  dragState = { row, ph, container, fid: container.dataset.fid, startY: e.clientY, startTop: rect.top, moved: false };
  window.addEventListener('pointermove', onDragMove, { passive: false });
  window.addEventListener('pointerup', onDragEnd);
  window.addEventListener('pointercancel', onDragEnd);
}

function onDragMove(e) {
  if (!dragState) return;
  const dy = e.clientY - dragState.startY;
  if (!dragState.moved && Math.abs(dy) < 4) return; // 手抖不算拖动
  dragState.moved = true;
  e.preventDefault();
  dragState.row.style.top = (dragState.startTop + dy) + 'px';

  // 找到应该插到第几个之前：比指针中心线更靠下的第一个
  const others = [...dragState.container.querySelectorAll('.list-item')].filter(el => el !== dragState.row);
  let idx = others.length;
  for (let i = 0; i < others.length; i++) {
    const r = others[i].getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) { idx = i; break; }
  }
  const before = others[idx] || null;
  if (before) {
    if (dragState.ph.nextElementSibling !== before) dragState.container.insertBefore(dragState.ph, before);
  } else if (dragState.ph.nextElementSibling) {
    dragState.container.appendChild(dragState.ph);
  }
}

function onDragEnd() {
  if (!dragState) return;
  const { row, ph, container, fid, moved } = dragState;
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  window.removeEventListener('pointercancel', onDragEnd);

  // 把行挪到占位块的位置，这样 DOM 顺序就是最终顺序
  container.insertBefore(row, ph);
  row.classList.remove('dragging');
  row.removeAttribute('style');
  ph.remove();
  dragState = null;

  if (!moved) return; // 只是点了一下，没拖动
  const f = findFolder(fid);
  if (!f) { renderHome(); return; }
  const ids = [...container.querySelectorAll('.list-item')].map(el => el.dataset.lid).filter(Boolean);
  const byId = new Map(f.lists.map(l => [l.id, l]));
  const next = ids.map(id => byId.get(id)).filter(Boolean);
  // 兜底：万一有对不上的，补在末尾，绝不丢词表
  f.lists.forEach(l => { if (!next.includes(l)) next.push(l); });
  if (next.every((l, i) => f.lists[i] && l.id === f.lists[i].id)) { renderHome(); return; }
  f.lists = next;
  saveData(); renderHome();
  showToast('顺序已更新');
}

function deleteFolder(fid) {
  const f = findFolder(fid);
  if (!f) return;
  showConfirm(`删除文件夹「${f.name}」及其 ${f.lists.length} 个词表？`, () => {
    data.folders = data.folders.filter(x => x.id !== fid);
    saveData(); renderHome();
  });
}

function deleteList(fid, lid) {
  const l = findList(fid, lid);
  if (!l) return;
  showConfirm(`删除词表「${l.name}」（${l.words.length} 词）？`, () => {
    const f = findFolder(fid);
    f.lists = f.lists.filter(x => x.id !== lid);
    saveData(); renderHome();
  });
}

let pendingUploadList = null;
function uploadCSVToList(fid, lid) {
  pendingUploadList = { fid, lid };
  $('fileInput').click();
}

$('fileInput').addEventListener('change', async e => {
  const files = e.target.files;
  if (!files.length) return;
  if (!pendingUploadList) { showToast('请先选择一个词表再上传'); return; }
  const l = findList(pendingUploadList.fid, pendingUploadList.lid);
  if (!l) return;
  let added = 0;
  for (const file of files) {
    const text = await file.text();
    const words = parseCSV(text);
    l.words.push(...words);
    added += words.length;
  }
  await saveData();
  showToast(`追加了 ${added} 个单词到「${l.name}」`);
  pendingUploadList = null;
  e.target.value = '';
  renderHome();
});

// ===== Edit List =====
function editList(fid, lid) {
  editingFolderId = fid; editingListId = lid;
  const l = findList(fid, lid);
  $('editTitle').textContent = l.name + `（${l.words.length} 词）`;
  renderWordTable();
  showView('edit');
}

function renderWordTable() {
  const l = findList(editingFolderId, editingListId);
  if (!l) return;
  $('wordTable').innerHTML = l.words.map((w, i) => `
    <div class="word-row">
      <div class="wr-word" contenteditable="true" data-i="${i}" data-field="word" onblur="saveEdit(this)">${escapeHtml(w.word)}</div>
      <div class="wr-meaning" contenteditable="true" data-i="${i}" data-field="meaning" onblur="saveEdit(this)">${escapeHtml(w.meaning)}</div>
      <button class="wr-del" onclick="deleteWord(${i})">删除</button>
    </div>
  `).join('') || '<div style="padding:40px;text-align:center;color:#aaa">词表为空，用上方表单添加</div>';
}
async function saveEdit(el) {
  const i = parseInt(el.dataset.i);
  const field = el.dataset.field;
  const l = findList(editingFolderId, editingListId);
  const newVal = el.textContent.trim();
  if (!newVal) { renderWordTable(); return; }
  l.words[i][field] = newVal;
  await saveData();
}

function toggleBulkEdit() {
  const el = $('bulkEditBox');
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}
async function bulkAddWords() {
  const text = $('bulkEditText').value.trim();
  if (!text) return;
  const l = findList(editingFolderId, editingListId);
  let count = 0, skipped = 0;
  text.split('\n').forEach(line => {
    line = line.trim();
    if (!line) return;
    const parts = line.split(/\t|,/);
    const w = (parts[0] || '').trim();
    const m = parts.slice(1).join(' ').trim();
    // 和手动添加一致：英文、中文缺一个就不入库
    if (w && m) { l.words.push({ word: w, meaning: m }); count++; }
    else skipped++;
  });
  $('bulkEditText').value = '';
  $('bulkEditBox').style.display = 'none';
  await saveData();
  $('editTitle').textContent = l.name + `（${l.words.length} 词）`;
  renderWordTable();
  showToast(skipped ? `已导入 ${count} 个词，跳过 ${skipped} 行（缺英文或中文）` : `已导入 ${count} 个词`);
}
async function addWord() {
  const w = $('newWord').value.trim();
  const m = $('newMeaning').value.trim();
  // 英文和中文都必须填，缺一个就不让加
  if (!w) { showToast('请填写英文单词'); $('newWord').focus(); return; }
  if (!m) { showToast('请填写中文释义'); $('newMeaning').focus(); return; }
  const l = findList(editingFolderId, editingListId);
  l.words.push({ word: w, meaning: m });
  $('newWord').value = ''; $('newMeaning').value = '';
  await saveData();
  $('editTitle').textContent = l.name + `（${l.words.length} 词）`;
  renderWordTable();
  $('newWord').focus();
}

async function deleteWord(i) {
  const l = findList(editingFolderId, editingListId);
  l.words.splice(i, 1);
  await saveData();
  $('editTitle').textContent = l.name + `（${l.words.length} 词）`;
  renderWordTable();
}

// ===== Study =====
function shuffle(arr) {
  const a=[...arr];
  for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];}
  return a;
}

// 背词顺序：alpha=字母顺序 / preview=预览顺序（词表里的原始排列）/ shuffle=打乱
const STUDY_ORDERS = [
  { key: 'alpha',   label: '字母顺序', desc: '按单词字母 A → Z 排列，同首字母的词挨在一起' },
  { key: 'preview', label: '预览顺序', desc: '和预览界面里看到的排列顺序完全一致' },
  { key: 'shuffle', label: '打乱顺序', desc: '每次随机，避免靠位置记住词义' }
];

function applyStudyOrder(arr, order) {
  if (order === 'alpha') {
    return [...arr].sort((a, b) => String(a.word || '').localeCompare(String(b.word || ''), 'en', { sensitivity: 'base' }));
  }
  if (order === 'preview') return [...arr];
  return shuffle(arr);
}

function studyOrderLabel(order) {
  const o = STUDY_ORDERS.find(x => x.key === order);
  return o ? o.label : '';
}

// 统一入口：先记下待背的池子，弹出顺序选择，选完再 beginStudy
function requestStudy(pool, deckName, ctx) {
  if (!pool || pool.length === 0) return;
  pendingStudy = { pool: [...pool], deckName, ctx: { ...ctx, from: studyOrigin() } };
  renderOrderOptions();
  $('orderOverlay').classList.add('show');
}

function renderOrderOptions() {
  $('orderOptions').innerHTML = STUDY_ORDERS.map(o => `
    <button class="order-opt ${o.key === studyOrder ? 'on' : ''}" onclick="chooseStudyOrder('${o.key}')">
      <div class="oo-main">
        <div class="oo-title">${o.label}${o.key === studyOrder ? '<span style="font-size:11px;font-weight:400;color:#3d5a80;margin-left:6px">上次用这个</span>' : ''}</div>
        <div class="oo-desc">${o.desc}</div>
      </div>
      <div class="oo-check">✓</div>
    </button>
  `).join('');
}

function chooseStudyOrder(order) {
  studyOrder = order;
  localStorage.setItem('vocab_studyOrder', order);
  $('orderOverlay').classList.remove('show');
  const p = pendingStudy;
  pendingStudy = null;
  if (!p) return;
  studyQueue = applyStudyOrder(p.pool, order);
  studyCtx = { ...p.ctx, dontKnowWords: [], pool: p.pool, deckName: p.deckName };
  beginStudy(p.deckName);
}

function closeOrderModal() {
  $('orderOverlay').classList.remove('show');
  pendingStudy = null;
}
$('orderOverlay').addEventListener('click', e => { if (e.target === $('orderOverlay')) closeOrderModal(); });

function startStudyList(fid, lid) {
  const l = findList(fid, lid);
  if (!l || l.words.length === 0) { showToast('词表为空，请先上传 CSV 或添加单词'); return; }
  requestStudy(l.words, l.name, { folderId: fid, listId: lid, mode: 'all' });
}

function studyAllHard() {
  // 不再直接开背：跳到抽词页，范围先替你选好「仅难词本」，
  // 文件夹和数量留空让你自己挑（showView('draw') 会先把这两项重置成默认）
  showView('draw');
  drawScope('hard');
  drawBackTo = 'hardwords'; // 这一页的「返回」回到难词本
}

function studyListHard(fid, lid) {
  const l = findList(fid, lid);
  if (!l || l.hardWords.length === 0) { showToast('该词表暂无难词'); return; }
  const filtered = l.hardWords.filter(h => h.stars >= 1 && starFilter.has(h.stars)).map(h => ({ ...h, _fid: fid, _lid: lid }));
  if (filtered.length === 0) { showToast('所选星级的难词为空'); return; }
  requestStudy(filtered, l.name + ' · 难词', { folderId: fid, listId: lid, mode: 'hard' });
}

function beginStudy(deckName) {
  curIdx = 0; sessionKnown = 0; sessionDontKnow = 0;
  // 进入背诵页：先掐掉可能已经排上的自动上传，本轮结束前不往云端写
  studyGate = true;
  clearTimeout(cloudPushTimer);
  // 记下这一轮开始前的样子，中途退出时整份还原
  studySnapshot = { json: JSON.stringify(data), dirty: CLOUD.dirty };
  renderSyncFab();
  $('deckTag').innerHTML = escapeHtml(deckName) +
    `<span style="opacity:.6;margin-left:6px;font-size:11px">· ${studyOrderLabel(studyOrder)}</span>`;
  $('deckTag').title = '背词顺序：' + studyOrderLabel(studyOrder);
  $('progTotal').textContent = studyQueue.length;
  showView('study');
  showCard();
}

// 这一轮是从哪儿进来的：决定背完的按钮是「返回词表」还是「返回难词本」
function studyOrigin() {
  if ($('view-draw') && $('view-draw').classList.contains('active')) return 'draw';
  const v = document.querySelector('.view.active');
  if (v) {
    if (v.id === 'view-hardwords') return 'hardwords';
    if (v.id === 'view-home') return 'home';
  }
  // 已经在背诵页里（再来一轮）：沿用上一轮的来源
  return (studyCtx && studyCtx.from) || 'home';
}

function backToOrigin(from) {
  if (from === 'draw') showView('draw');
  else if (from === 'hardwords') showView('hardwords');
  else showView('home');
}

// 整轮背完、点「返回」时走这里：有新难词就立刻自动上传，不用手动点
function leaveStudy() {
  const from = (studyCtx && studyCtx.from) || 'home';
  const unknown = (studyCtx && studyCtx.dontKnowWords) ? studyCtx.dontKnowWords.length : 0;
  studyGate = false;
  studySnapshot = null; // 正常背完，不回滚
  clearTimeout(cloudPushTimer);
  // 全对（没有新增难词）就不用传：这次唯一可能的变化是难词降星，不值得写云端
  if (unknown > 0 && !cloudHold) {
    pushToCloud(false).then(ok => { if (ok) showToast('难词本已同步到云端'); });
  } else if (CLOUD.dirty) {
    // 只是降星之类的改动：交给常规延时推送，不用立刻传，也不用手动点
    scheduleCloudPush();
  }
  backToOrigin(from);
  renderSyncFab();
}

// 中途退出：这一轮完全作废，本地也还原到开始前的样子（不算背过）
function abortStudy() {
  studyGate = false;
  clearTimeout(cloudPushTimer);
  if (studySnapshot) {
    try { data = JSON.parse(studySnapshot.json); } catch (e) { console.warn('回滚失败', e); }
    CLOUD.dirty = studySnapshot.dirty; // 连「有未上传改动」的标记也一起还原
    studySnapshot = null;
    saveCloudState();
    saveData({ fromCloud: true }); // 只写本地（缓存 + 文件夹），不触发上传
    renderAccountUI(); renderCloudStatus();
  }
  renderSyncFab();
}

function restartStudy() {
  // 沿用上一轮已经选定的顺序，不再重复弹选择框
  if (studyCtx && studyCtx.pool && studyCtx.pool.length) {
    studyQueue = applyStudyOrder(studyCtx.pool, studyOrder);
    studyCtx.dontKnowWords = [];
    beginStudy(studyCtx.deckName || '再来一轮');
    return;
  }
  if (studyCtx.mode === 'all') startStudyList(studyCtx.folderId, studyCtx.listId);
  else if (studyCtx.mode === 'hard') studyListHard(studyCtx.folderId, studyCtx.listId);
  else studyAllHard();
}

let guessPhase = 0; // 0=first guess, 1=confirm
let firstChoice = null;

function showCard() {
  if (curIdx >= studyQueue.length) { finishStudy(); return; }
  guessPhase = 0; firstChoice = null;
  const w = studyQueue[curIdx];
  $('cardWord').textContent = w.word;

  // hide meaning instantly (no fade) so it doesn't flash while switching
  const meaningEl = $('cardMeaning');
  meaningEl.classList.add('noanim');
  meaningEl.classList.remove('show');
  meaningEl.textContent = w.meaning || '(无释义)';
  void meaningEl.offsetHeight;

  requestAnimationFrame(() => { meaningEl.classList.remove('noanim'); });

  const stars = w.stars || 0;
  $('cardStars').textContent = stars > 0 ? '★'.repeat(stars) : '';
  $('cardPos').textContent = (curIdx+1) + ' / ' + studyQueue.length;
  $('progCur').textContent = curIdx+1;
  $('progFill').style.width = (curIdx/studyQueue.length*100)+'%';
  // reset buttons to equal width
  $('btnDontKnow').style.flex = '1';
  $('btnKnow').style.flex = '1';
}

function firstGuess(choice) {
  if (guessPhase !== 0) return;
  guessPhase = 1;
  firstChoice = choice;
  $('cardMeaning').classList.add('show');
  // resize buttons 3:1 based on first choice
  if (choice === 'know') {
    $('btnKnow').style.flex = '3';
    $('btnDontKnow').style.flex = '1';
  } else {
    $('btnDontKnow').style.flex = '3';
    $('btnKnow').style.flex = '1';
  }
}

function confirmGuess(choice) {
  applyResult(choice === 'know');
}

function applyResult(isKnow) {
  const w = studyQueue[curIdx];
  if (isKnow) {
    sessionKnown++;
  } else {
    sessionDontKnow++;
    studyCtx.dontKnowWords.push(w);
  }
  const fid = w._fid || studyCtx.folderId;
  const lid = w._lid || studyCtx.listId;
  const l = findList(fid, lid);
  if (!l) { nextCard(); return; }
  // 记下「上次背诵」时间：只改内存，背完整轮才落盘；中途退出会被快照整份还原
  l.lastStudied = Date.now();
  const hw = l.hardWords.find(h => h.word === w.word);
  if (isKnow) {
    if (hw) { hw.stars = Math.max(0, (hw.stars ?? 1) - 1); saveData(); }
  } else if (studyCtx.redo) {
    // 错词重背里再点「不认识」：不加星、也不重复计入难词本。
    // 这些词本来就是因为上一轮背错才进来的，星星在那一轮已经加过了，
    // 再背一遍还错只是「还没记住」，不该被同一个错误罚两次。
  } else {
    if (hw) { hw.stars = Math.min(5, (hw.stars ?? 1) + 1); }
    else { l.hardWords.push({ word: w.word, meaning: w.meaning, stars: 1 }); }
    saveData();
  }
  nextCard();
}

function nextCard() { curIdx++; showCard(); }

function finishStudy() {
  // 整轮背完了：这一轮的结果（含各词表的 lastStudied）落盘，并解除背诵期的上传挂起。
  // 同时清掉回滚快照——已经背完的一轮不该再被「中途退出」的逻辑整份还原。
  studyGate = false;
  studySnapshot = null;
  saveData();
  $('progFill').style.width = '100%';
  $('doneTitle').textContent = '本轮完成！';
  $('doneStats').innerHTML = `认识 <b style="color:#2d6a4f">${sessionKnown}</b> 个 · 不认识 <b style="color:#c0392b">${sessionDontKnow}</b> 个`;
  const drawRes = $('drawResult');
  const doneActs = $('doneActions');
  const dkw = studyCtx.dontKnowWords || [];
  // 从难词本进来的，背完回难词本；词表 / 抽词进来的还是回词表
  const backLabel = studyCtx.from === 'hardwords' ? '返回难词本'
    : (studyCtx.from === 'draw' ? '返回抽词' : '返回词表');
  if (dkw.length > 0) {
    drawRes.style.display = '';   // 交回给 .dr-card 的 display:flex
    renderDoneList();
    doneActs.innerHTML = `<button class="btn btn-primary" onclick="restartDrawWrong()">再背错词 (${dkw.length})</button>
      <button class="btn btn-ghost" onclick="leaveStudy()">${backLabel}</button>
      <div class="done-note">点「${backLabel}」后会自动同步难词本</div>`;
  } else {
    drawRes.style.display = 'none';
    $('drBody').innerHTML = '';
    doneActs.innerHTML = `<div style="font-size:15px;color:#2d6a4f;margin-bottom:8px">全对，厉害！</div>
      <button class="btn btn-ghost" onclick="leaveStudy()">${backLabel}</button>`;
  }
  showView('done');
}

// ===== 结算页的「仍不认识」表格 =====
// 遮盖释义只作用于这张表，跟预览弹窗 / 难词本的 lmMask 互不影响：
// 结算时默认不遮（要能直接看），想自测再点开
let dkMask = false;
let dkRevealed = new Set();
function syncDkMaskUI() {
  const btn = $('drMaskBtn');
  if (!btn) return;
  // 文字固定不变，只用颜色表示开/关（跟其他开关按钮一个规矩）
  btn.classList.toggle('on', dkMask);
  btn.title = dkMask ? '遮盖释义：已开启，点此关闭（全部显示）' : '遮盖释义：已关闭，点此开启（用灰块盖住释义）';
}
function toggleDkMask() {
  dkMask = !dkMask;
  dkRevealed.clear();
  syncDkMaskUI();
  renderDoneList();
}
function dkReveal(k) {
  if (dkRevealed.has(k)) dkRevealed.delete(k); else dkRevealed.add(k);
  renderDoneList();
}
function renderDoneList() {
  const dkw = (studyCtx && studyCtx.dontKnowWords) || [];
  $('drCount').textContent = dkw.length ? `（${dkw.length}）` : '';
  $('drBody').innerHTML = dkw.map(w => {
    const k = hwKey(w.word);
    let m;
    if (!dkMask) {
      m = escapeHtml(w.meaning || '(无释义)');
    } else if (!dkRevealed.has(k)) {
      m = `<span class="lm-maskbar" data-dk="${escapeAttr(k)}" onclick="dkReveal(this.dataset.dk)" title="点击显示释义"></span>`;
    } else {
      m = `<span class="lm-remask" data-dk="${escapeAttr(k)}" onclick="dkReveal(this.dataset.dk)" title="点击重新遮盖">${escapeHtml(w.meaning || '(无释义)')}</span>`;
    }
    return `<div class="dr-row">
      <div class="dr-w" title="${escapeAttr(w.word)}">${escapeHtml(w.word)}</div>
      <div class="dr-m">${m}</div>
    </div>`;
  }).join('');
  syncDkMaskUI();
}

function restartDrawWrong() {
  const dkw = studyCtx.dontKnowWords;
  const name = `错词重背 ${dkw.length} 个`;
  studyQueue = applyStudyOrder(dkw, studyOrder);
  // 带上原来的 folderId / listId / from，否则错词重背的结果找不到词表，星星改不上
  // redo: 这一轮是重背，再点「不认识」不再加星（同一批错误只算一次）
  studyCtx = { ...studyCtx, dontKnowWords: [], pool: [...dkw], deckName: name, redo: true };
  beginStudy(name);
  showToast('错词重背：再点「不认识」不会影响难词本星级');
}

// ===== Hard Words View =====
// 难词本的遮盖释义：与预览弹窗同一套逻辑（灰条盖住 → 点一下揭晓 → 再点盖上）
// 开关状态共用 lmMask（存在 vocab_lmMask 里），这里只管本视图里哪些词已经揭晓
let hwRevealed = new Set();
// 是否按星级分组：默认分组；关掉就是「纯词表顺序」的平铺
let hwGrouped = localStorage.getItem('vocab_hwGrouped') !== '0';
function toggleHwGroup() {
  hwGrouped = !hwGrouped;
  localStorage.setItem('vocab_hwGrouped', hwGrouped ? '1' : '0');
  renderHardWords();
}
function hwKey(w) { return String(w || '').trim().toLowerCase(); }
function hwReveal(k) {
  if (hwRevealed.has(k)) hwRevealed.delete(k); else hwRevealed.add(k);
  renderHardWords();
}
function hwMeaningCell(word, meaning) {
  if (!lmMask) return escapeHtml(meaning || '');
  const k = hwKey(word);
  const attr = `data-hw="${escapeAttr(k)}" onclick="hwReveal(this.dataset.hw)"`;
  if (!hwRevealed.has(k)) return `<span class="lm-maskbar" ${attr} title="点击显示释义"></span>`;
  return `<span class="lm-remask" ${attr} title="点击重新遮盖">${escapeHtml(meaning || '')}</span>`;
}
function toggleHwMask() {
  lmMask = !lmMask;
  localStorage.setItem('vocab_lmMask', lmMask ? '1' : '0');
  hwRevealed.clear();
  renderHardWords();
}

function renderHardWords() {
  renderStarFilter();
  const c = $('hwContainer');
  let total = 0;
  const html = [...data.folders].sort((a,b) => a.name.localeCompare(b.name)).map(f => {
    const blocks = sortedLists(f).map(l => {
      if (l.hardWords.length === 0) return '';
      total += l.hardWords.length;
      // 词表里找不到的词排到最后，保持原相对顺序
      const pos = new Map();
      l.words.forEach((w, i) => { const k = hwKey(w.word); if (!pos.has(k)) pos.set(k, i); });
      const at = h => pos.has(hwKey(h.word)) ? pos.get(hwKey(h.word)) : 1e9;
      const rows = l.hardWords.map((h, i) => ({ h, i }))
        .sort((a, b) => (at(a.h) - at(b.h)) || (a.i - b.i));
      const rowHtml = ({ h, i }) => {
        const dim = (h.stars < 1 || starFilter.has(h.stars)) ? '' : 'opacity:0.35';
        return `
          <div class="hw-word-row" style="${dim}">
            <div class="hw-stars">${h.stars >= 1 ? '★'.repeat(h.stars) : '—'}</div>
            <div class="hw-w">${escapeHtml(h.word)}</div>
            <div class="hw-m">${hwMeaningCell(h.word, h.meaning)}</div>
            <span class="lm-rowacts">
              ${lmInfoBtn(h.word, h.meaning, lmMask && !hwRevealed.has(hwKey(h.word)))}
              <button class="hw-remove" onclick="removeHardWord('${f.id}','${l.id}',${i})">移除</button>
            </span>
          </div>`;
      };
      let groupHtml;
      if (hwGrouped) {
        // 分组模式：按星级从高到低分段；每段内部仍按词表顺序（rows 已排好，这里只分组不重排）
        const groups = new Map();
        rows.forEach(r => {
          const s = r.h.stars ?? 1;
          if (!groups.has(s)) groups.set(s, []);
          groups.get(s).push(r);
        });
        groupHtml = [...groups.keys()].sort((a, b) => b - a).map(s =>
          `<div class="hw-group-head">${'★'.repeat(+s)}${+s === 0 ? ' — 已掌握' : ''}</div>` +
          groups.get(s).map(rowHtml).join('')
        ).join('');
      } else {
        // 平铺模式：整段就是词表顺序
        groupHtml = rows.map(rowHtml).join('');
      }
      return `<div class="hw-list-block ${hwCollapsed.has(f.id+'::'+l.id)?'collapsed':''}">
        <div class="hw-list-head" onclick="toggleHwList('${f.id}','${l.id}',this)">
          <div class="hw-list-name"><span class="hw-list-caret">▼</span>${escapeHtml(l.name)}</div>
          <div style="display:flex;align-items:center;gap:10px">
            <span class="hw-list-count">${l.hardWords.length} 词</span>
            <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation();studyListHard('${f.id}','${l.id}')">背诵</button>
          </div>
        </div>
        ${groupHtml}
      </div>`;
    }).join('');
    if (!blocks) return '';
    return `<div class="hw-section"><div class="hw-folder-name">${escapeHtml(f.name)}</div>${blocks}</div>`;
  }).join('');
  $('studyAllHardBtn').style.display = total > 0 ? 'block' : 'none';
  c.innerHTML = html || '<div style="flex:1;display:flex;align-items:center;justify-content:center;color:#aaa;font-size:15px">难词本为空 — 背诵时选「不认识」的词会自动收录到这里</div>';
}

function toggleHwList(fid, lid, headEl) {
  const block = headEl.closest('.hw-list-block');
  if (!block) return;
  const key = fid + '::' + lid;
  const collapsed = block.classList.toggle('collapsed');
  if (collapsed) hwCollapsed.add(key); else hwCollapsed.delete(key);
  try { localStorage.setItem('vocab_hwCollapsed', JSON.stringify([...hwCollapsed])); } catch (e) {}
}

function renderStarFilter() {
  const el = $('starFilter');
  let available = new Set();
  data.folders.forEach(f => f.lists.forEach(l => l.hardWords.forEach(h => { if (h.stars >= 1) available.add(h.stars); })));
  let pills = '<span class="star-filter-label">背诵星级：</span><div class="star-pills">';
  for (let s = 5; s >= 1; s--) {
    const has = available.has(s);
    const active = starFilter.has(s);
    pills += `<span class="star-pill ${active?'active':''}" style="${has?'':'opacity:0.3'}" onclick="toggleStar(${s})">${'★'.repeat(s)}</span>`;
  }
  pills += '</div>';
  // 右侧工具组：星级分组 / 遮盖释义（手机端整组掉到星级下面一行）
  // 两个按钮的文字都固定不变，开/关只靠颜色表示
  pills += `<div class="hw-tools">
    <button class="tb-pill hw-group ${hwGrouped?'on':''}" onclick="toggleHwGroup()" title="${hwGrouped?'星级分组：已开启（按星级分段），点此关闭改成词表顺序平铺':'星级分组：已关闭（词表顺序平铺），点此按星级分段'}">星级分组</button>
    <button class="tb-pill hw-mask ${lmMask?'on':''}" onclick="toggleHwMask()" title="${lmMask?'遮盖释义：已开启，点此关闭（全部显示）':'遮盖释义：已关闭，点此开启（用灰块盖住释义）'}">遮盖释义</button>
  </div>`;
  el.innerHTML = pills;
}

function toggleStar(s) {
  if (starFilter.has(s)) starFilter.delete(s);
  else starFilter.add(s);
  renderHardWords();
}

async function removeHardWord(fid, lid, i) {
  const l = findList(fid, lid);
  if (!l) return;
  const hw = l.hardWords[i];
  const doRemove = async () => {
    l.hardWords.splice(i, 1); await saveData(); renderHardWords();
  };
  if ((hw.stars || 1) >= 2 && !suppressStarWarnActive()) {
    showConfirm(`该词的星星数大于1，说明你还不太熟哦，取消星星后该词将直接踢出难词本`, doRemove, '确认取消');
  } else {
    doRemove();
  }
}

function exportAllHard() {
  const rows = [['folder','list','word','meaning','stars']];
  data.folders.forEach(f => f.lists.forEach(l => l.hardWords.forEach(h => {
    rows.push([f.name, l.name, h.word, h.meaning, h.stars||1]);
  })));
  if (rows.length === 1) { showToast('难词本为空'); return; }
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g,'""')}"`).join(',')).join('\n');
  const blob = new Blob(['\uFEFF'+csv], {type:'text/csv;charset=utf-8'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'hard_words.csv';
  a.click();
  showToast('已导出');
}

// ===== View Routing =====
function showView(name) {
  // 从背诵页直接切走（点顶栏等）：当作中途退出，这一轮作废、本地还原
  if (studyGate && name !== 'study' && name !== 'done') abortStudy();
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('view-'+name).classList.add('active');
  if (name !== 'study' && name !== 'done') {
    document.querySelectorAll('.nav-link[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  }
  if (name === 'home') renderHome();
  if (name === 'hardwords') renderHardWords();
  if (name === 'draw') renderDraw();
}

// ===== Keyboard =====
document.addEventListener('keydown', e => {
  // 顺序选择框打开时：Enter 沿用上次顺序，Esc 取消
  if ($('orderOverlay').classList.contains('show')) {
    if (e.key === 'Enter') { e.preventDefault(); chooseStudyOrder(studyOrder); }
    else if (e.key === 'Escape') { e.preventDefault(); closeOrderModal(); }
    return;
  }
  if (!$('view-study').classList.contains('active')) return;
  if (e.code === 'ArrowLeft') {
    e.preventDefault();
    if (guessPhase === 0) firstGuess('dontknow');
    else confirmGuess('dontknow');
  }
  else if (e.code === 'ArrowRight') {
    e.preventDefault();
    if (guessPhase === 0) firstGuess('know');
    else confirmGuess('know');
  }
});

// ===== Drag & drop CSV onto list (simple: just prompt) =====
// ===== 启动加载页收尾 =====
// 首屏内容画好之后才调用：本机很快就绪就直接撤掉（桌面本来就不慢，别硬等），
// 慢的时候至少把开场动画放完，再收缩淡出，避免闪一下就没
//
// 关键：撤掉之前必须确认「加载页真的已经画到屏幕上了」。
// 手机上主脚本要跑一两秒，Safari 会等整份 HTML 解析完才画第一帧；
// 只按时间判断的话，会在它还没画出来之前就把它收掉 —— 用户看到的是一片白。
function hasPainted() {
  try {
    const e = performance.getEntriesByType('paint');
    return !!(e && e.length);
  } catch (err) { return true; }
}
function waitForPaint() {
  return new Promise(resolve => {
    if (hasPainted()) return resolve();
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    // 优先听 paint 事件（buffered 能把之前错过的补上）
    try {
      const po = new PerformanceObserver(() => { try { po.disconnect(); } catch (e) {} fin(); });
      po.observe({ type: 'paint', buffered: true });
    } catch (e) {}
    // rAF 兜底：回调在「下一次绘制之前」触发，两帧基本等于已经画过一帧
    if (window.requestAnimationFrame) {
      requestAnimationFrame(() => requestAnimationFrame(fin));
    }
    // 极端情况下（后台标签页 / 动画被掐）不能卡死，最多等 1.2s
    setTimeout(fin, 1200);
  });
}

// 第一帧是什么时候画出来的（拿不到就返回 null）
function firstPaintAt() {
  try {
    const e = performance.getEntriesByType('paint');
    if (e && e.length) return e[0].startTime;
  } catch (err) {}
  return null;
}

// 启动页至少露脸这么久再撤。太短会变成「一闪而过」，反而像出了 bug
const BOOT_MIN_MS = 420;
const BOOT_FADE_MS = 240;

function endBoot() {
  const el = document.getElementById('bootScreen');
  if (!el || el.__ended) return;
  el.__ended = true;
  // 从「启动页真正画到屏幕上」那一刻开始算，而不是从文档开始下载算：
  // 手机上脚本跑得慢，按下载时间算的话会在它还没露脸的时候就撤掉，用户看到的就是一片白
  // 优先用 first-paint 的时间戳：那才是它露脸的时刻。拿不到才退回主脚本记的时间。
  const shownAt = firstPaintAt() || window.__bootShownAt || performance.now();
  const visible = Math.max(0, performance.now() - shownAt);
  const wait = Math.max(0, BOOT_MIN_MS - visible);
  setTimeout(() => {
    el.classList.add('closing');
    setTimeout(() => el.classList.add('done'), BOOT_FADE_MS);
  }, wait);
}

// ===== Boot =====
(async function() {
  renderAccountUI(); // 先把账号按钮画出来，别等异步
  const saved = localStorage.getItem('vocab_data_v2');
  if (saved) { try { data = JSON.parse(saved); } catch(e) {} }
  renderHome();      // 先出内容，不等 IndexedDB 恢复文件夹
  // 撤加载页之前先确认它真的画到屏幕上了：手机上主脚本跑完才轮到第一帧，
  // 只按时间算会把它在「还没出现」的时候就收掉，那就是一片白
  await waitForPaint();
  window.__bootShownAt = performance.now(); // 兜底时间戳（正常情况用 first-paint 那个更准）
  endBoot();         // 首屏内容已经在底下了，撤掉加载页
  // 恢复文件夹最多等 1.2s，别让它卡住后面的云端同步
  const fileChanged = await Promise.race([
    restoreDirHandle(),
    new Promise(r => setTimeout(() => r(false), 1200))
  ]);
  if (fileChanged) pendingFileChange = true;
  if (dirHandle) refreshCurrentView(); // 文件夹里有更新的数据就再刷一次
  // 已登录且配置了云端：启动时补一次同步（有本地改动就推，没有就拉）
  if (CLOUD.loggedIn && cloudReady()) {
    scheduleAutoPull(); // 先起 5 分钟计时，后面任何一次拉取都会重新计时
    setTimeout(() => {
      // 文件夹被别处改过：和登录时一样问一句，避免云端把文件覆盖掉
      if (fileChanged && !cloudHold) {
        syncLocalChanges('file', {
          laterToast: '已保留文件夹里的改动，点右下角上传按钮可随时同步',
          mergedToast: '文件夹里的改动已合并上传',
          pushToast: '文件夹里的改动已上传'
        });
        return;
      }
      if (!CLOUD.dirty) { pullFromCloud(false); return; }
      if (cloudHold) { renderSyncFab(); return; } // 上次选了「暂不上传」，别一刷新就偷偷传
      pushToCloud(false);
    }, 300);
  }
})();

// 登录/账号面板：点遮罩关闭
$('loginOverlay').addEventListener('click', e => { if (e.target === $('loginOverlay')) closeLogin(); });
$('acctOverlay').addEventListener('click', e => { if (e.target === $('acctOverlay')) closeAccount(); });
// 点遮罩当「暂不上传」，不会误删本机内容
$('mergeOverlay').addEventListener('click', e => { if (e.target === $('mergeOverlay')) resolveMerge('later'); });
// 拖动排序：委托到列表容器，重新渲染后不用重新绑定
$('listContainer').addEventListener('pointerdown', e => {
  const h = e.target.closest('.drag-handle');
  if (h) onDragStart(e, h);
});
// 网络状态变化
window.addEventListener('online', () => { renderAccountUI(); renderCloudStatus(); if (CLOUD.loggedIn && CLOUD.dirty && !cloudHold) pushToCloud(false); });
window.addEventListener('offline', () => { renderAccountUI(); renderCloudStatus(); });

// 有未上传的改动时，离开页面前提醒（浏览器只给系统默认文案，改不了）
window.addEventListener('beforeunload', (e) => {
  if (CLOUD.loggedIn && CLOUD.dirty) { e.preventDefault(); e.returnValue = ''; }
});

// 切回页面 / 重新获得焦点：只查一眼有没有新词，亮绿点，不自动改数据
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { checkCloudNews(); return; }
  // 手机上没有本地文件副本、也没有离开确认，页面被隐藏时尽量抢推一次
  if (!CLOUD.loggedIn || !CLOUD.dirty || cloudBusy || cloudHold) return;
  if (hasLocalFileCopy() || !navigator.onLine) return;
  pushToCloud(false);
});
window.addEventListener('pagehide', () => {
  if (!CLOUD.loggedIn || !CLOUD.dirty || cloudBusy || cloudHold) return;
  if (hasLocalFileCopy() || !navigator.onLine) return;
  pushToCloud(false);
});
window.addEventListener('focus', checkCloudNews);
// iOS 把页面放进后台再回来时，可能只走 bfcache 恢复、不发 visibilitychange
window.addEventListener('pageshow', e => { if (e.persisted) checkCloudNews(); });
