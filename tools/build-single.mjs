/**
 * 把桌面上的单文件 index.html 拆成「外壳 + app.css + app.js」，再打成一个可直接
 * 粘贴到 Cloudflare 后台的 Worker 文件。
 *
 * 用法：node build-single.mjs
 * 源文件：../index.html（桌面的单文件版本，开发时直接双击就能用）
 * 产物：
 *   pages-upload/index.html   外壳：启动页 + 全部 DOM + 内联的启动页样式（十几 KB，首屏就靠它）
 *   pages-upload/app.css      其余样式
 *   pages-upload/app.js       主程序
 *   pages-upload/version.json
 *   pages-upload/manifest.json + icon-180/192/512.png
 *   单文件Worker.js           以上全部内嵌，没有静态资源绑定也能跑
 *
 * 为什么要拆：手机上白屏的根子是「首屏要等整份文档到齐」。整份 200KB 里 113KB 是
 * 主程序、50KB 是样式，而启动页只需要几百字节。拆开之后首屏只等外壳（十几 KB），
 * 样式和脚本并行下载、还能被浏览器缓存，第二次打开几乎不再下载。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const here = path.dirname(new URL(import.meta.url).pathname);
const sourcePath = process.env.SRC || path.join(here, '..', 'index.html');
if (!fs.existsSync(sourcePath)) {
  console.error(`找不到源文件 ${sourcePath}`);
  process.exit(1);
}

const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
let src = fs.readFileSync(sourcePath, 'utf8');
const outDir = path.join(here, 'pages-upload');
fs.mkdirSync(outDir, { recursive: true });

// ---------- 1. 切 CSS ----------
const styleOpen = '<style>';
const styleClose = '</style>';
const cssStart = src.indexOf(styleOpen);
const cssEnd = src.indexOf(styleClose, cssStart);
if (cssStart < 0 || cssEnd < 0) { console.error('没找到 <style> 块'); process.exit(1); }
const fullCss = src.slice(cssStart + styleOpen.length, cssEnd);

// 启动页那一段单独留出来（打包时内联进外壳），其余进 app.css
// 注意：要连同标记前面的 /* 一起切，否则内联出来的第一句是「@boot-css-start ...」，
// 浏览器会当成一条非法 at-rule，把后面的 #bootScreen 规则整个吞掉
const bootA = fullCss.indexOf('@boot-css-start');
const bootB = fullCss.indexOf('@boot-css-end');
if (bootA < 0 || bootB < 0) { console.error('没找到 @boot-css-start / @boot-css-end 标记'); process.exit(1); }
const bootCommentStart = fullCss.lastIndexOf('/*', bootA);
const bootEnd = fullCss.indexOf('*/', bootB) + 2;
const bootCss = fullCss.slice(bootCommentStart, bootEnd).trim();
const appCss = (fullCss.slice(0, bootCommentStart) + fullCss.slice(bootEnd)).trim();
if (!bootCss.startsWith('/*') || !bootCss.includes('#bootScreen{')) {
  console.error('启动页样式抽取异常，检查 @boot-css-start 标记');
  process.exit(1);
}
if (appCss.endsWith('/*') || appCss.includes('@boot-css-start')) {
  console.error('app.css 抽取异常（尾部注释没闭合）');
  process.exit(1);
}

// ---------- 2. 切主程序 ----------
const tagOpen = '<script type="text/plain" id="appSrc">';
const tagStart = src.indexOf(tagOpen);
if (tagStart < 0) { console.error('没找到 appSrc 脚本块'); process.exit(1); }
const tagBodyStart = tagStart + tagOpen.length;
const tagCloseAt = src.indexOf('</script>', tagBodyStart);
if (tagCloseAt < 0) { console.error('appSrc 块没有闭合'); process.exit(1); }
let appJs = src.slice(tagBodyStart, tagCloseAt);
if (!/const APP_BUILD = '[^']*';/.test(appJs)) { console.error('app.js 里没找到 APP_BUILD'); process.exit(1); }
appJs = appJs.replace(/const APP_BUILD = '[^']*';/, `const APP_BUILD = '${stamp}';`).trim() + '\n';

// ---------- 3. 组外壳 ----------
let shell = src;

// 3a-0. 预取脚本：样式和主程序一起开始下载，但都不阻塞解析。
// 之所以不用 <link rel="stylesheet">：它要么同步阻塞首屏（白屏变长），要么用
// media="print" 再翻回 all —— 那条路上「样式到底解析完没有」只能靠 cssRules 轮询猜，
// 猜早了就是用户看到的那种「先闪一下没样式的样子」。改成 fetch 取文本后一次性
// 塞进 <style>，样式是整体生效的，不存在中间态。
const bootPrefetch = `<script>
// 并行预取 app.css / app.js，不阻塞解析。启动页只依赖上面那几百字节内联样式，
// 所以第一帧不用等这两个文件；界面什么时候露面，由页面末尾的加载器决定。
window.__bootFetch = (function(){
  function get(u){
    if (!window.fetch) return null;
    return fetch(u, { credentials: 'same-origin' }).then(function(r){
      if (!r.ok) throw new Error(u + ' ' + r.status);
      return r.text();
    });
  }
  return { css: get('app.css?v=${stamp}'), js: get('app.js?v=${stamp}') };
})();
</script>`;

shell = shell.slice(0, cssStart) +
  `<style>\n${bootCss}\n</style>\n` +
  bootPrefetch + '\n' +
  shell.slice(cssEnd + styleClose.length);

// 3b. 去掉惰性的主程序块（已经拆成 app.js）
const s2 = shell.indexOf(tagOpen);
const e2 = shell.indexOf('</script>', s2) + '</script>'.length;
shell = shell.slice(0, s2) + shell.slice(e2);

// 3c. 换掉加载器：改成插入外链 app.js
const mark = '// 主程序加载器';
const markAt = shell.indexOf(mark);
if (markAt < 0) { console.error('没找到主程序加载器'); process.exit(1); }
const scriptStart = shell.lastIndexOf('<script>', markAt);
const scriptEnd = shell.indexOf('</script>', markAt) + '</script>'.length;
const newLoader = `<script>
// 主程序加载器。三条铁律：
//   1. 启动页必须尽快上屏 —— 样式是内联的，脚本是预取的，谁都不挡第一帧
//   2. 绝不能让界面在没有样式的状态下露脸 —— 所以先把整份 app.css 塞进 <style>，
//      样式是整体生效的，不可能出现「闪一下半成品」
//   3. 样式和脚本都到齐、并且启动页已经画过一帧之后，才把界面放出来
(function(){
  var started = false, painted = false, ready = false, payload = null;

  function afterPaint(cb){
    if (window.requestAnimationFrame) {
      requestAnimationFrame(function(){ requestAnimationFrame(function(){ setTimeout(cb, 0); }); });
    } else setTimeout(cb, 0);
  }

  function runInline(text){
    var s = document.createElement('script');
    s.textContent = text;
    document.body.appendChild(s);
  }

  function showCss(text){
    var st = document.createElement('style');
    st.id = 'appCssInline';
    st.textContent = text;
    document.head.appendChild(st);
  }

  // 没有 fetch 的老浏览器（iOS 10 以前）：老实挂外链，慢一点但不会错
  function fallback(){
    if (started) return;
    started = true;
    var l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = 'app.css?v=${stamp}';
    l.onload = l.onerror = function(){
      var s = document.createElement('script');
      s.src = 'app.js?v=${stamp}';
      document.body.appendChild(s);
    };
    document.head.appendChild(l);
  }

  function maybeStart(){
    if (started || !painted || !ready) return;
    started = true;
    window.__appStarted = true;
    showCss(payload[0]);
    runInline(payload[1]);
  }

  var F = window.__bootFetch || {};
  if (!F.css || !F.js) { afterPaint(fallback); return; }

  afterPaint(function(){ painted = true; maybeStart(); });
  Promise.all([F.css, F.js]).then(function(r){
    payload = r; ready = true; maybeStart();
  }, function(e){
    console.error('资源预取失败，改走外链', e);
    afterPaint(fallback);
  });
})();
</script>`;
shell = shell.slice(0, scriptStart) + newLoader + shell.slice(scriptEnd);

fs.writeFileSync(path.join(outDir, 'index.html'), shell, 'utf8');
fs.writeFileSync(path.join(outDir, 'app.css'), appCss + '\n', 'utf8');
fs.writeFileSync(path.join(outDir, 'app.js'), appJs, 'utf8');
fs.writeFileSync(path.join(outDir, 'version.json'), JSON.stringify({ v: stamp }) + '\n', 'utf8');

// ---------- 4. 图标 / manifest ----------
const assetFiles = [
  ['icon-180.png', 'image/png'],
  ['icon-192.png', 'image/png'],
  ['icon-512.png', 'image/png'],
  ['manifest.json', 'application/manifest+json']
];
const embedded = {};
for (const [name, type] of assetFiles) {
  const from = path.join(here, 'assets', name);
  if (!fs.existsSync(from)) { console.error(`缺少 assets/${name}`); process.exit(1); }
  const buf = fs.readFileSync(from);
  fs.writeFileSync(path.join(outDir, name), buf);
  embedded['/' + name] = { t: type, b: buf.toString('base64') };
}

// ---------- 5. 单文件 Worker ----------
const worker = fs.readFileSync(path.join(here, 'worker.js'), 'utf8');

// app.css / app.js 在打包时就压好：Worker 返回的响应 Cloudflare 不会自动压缩，
// 不压的话手机上要多下 150KB（光 app.js 就 111KB）。图标本来就压过，原样存。
function gzB64(str) {
  return zlib.gzipSync(Buffer.from(str, 'utf8'), { level: 9 }).toString('base64');
}
embedded['/app.css'] = { t: 'text/css; charset=utf-8', b: gzB64(appCss + '\n'), gz: 1 };
embedded['/app.js'] = { t: 'application/javascript; charset=utf-8', b: gzB64(appJs), gz: 1 };
embedded['/version.json'] = { t: 'application/json', b: Buffer.from(JSON.stringify({ v: stamp }) + '\n').toString('base64') };

const shellB64 = Buffer.from(shell, 'utf8').toString('base64');
const chunks = shellB64.match(/.{1,300}/g) || [];

const pageBlock = `
/* ---------- 内嵌页面（由 build-single.mjs 自动生成，勿手改） ---------- */
const PAGE_B64 = [
${chunks.map(c => `'${c}'`).join(',\n')}
].join('');

const BUILD = '${stamp}';

const EMBED_ASSETS = {
${Object.entries(embedded).map(([k, v]) => `  '${k}': { t: '${v.t}', gz: ${v.gz ? 1 : 0}, b: '${v.b}' }`).join(',\n')}
};

function b64ToBytes(b) {
  const bin = atob(b);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// 静态资源响应：css/js 存的是打包时压好的 gzip，直接发，省一次压缩
async function assetResponse(asset, p, request) {
  const ae = request.headers.get('Accept-Encoding') || '';
  const headers = {
    'Content-Type': asset.t,
    'Cache-Control': p === '/version.json'
      ? 'no-store'
      : (p === '/app.css' || p === '/app.js'
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=604800'),
    'Vary': 'Accept-Encoding'
  };
  const bytes = b64ToBytes(asset.b);
  if (!asset.gz) return new Response(bytes, { headers });
  if (/\\bgzip\\b/.test(ae)) {
    headers['Content-Encoding'] = 'gzip';
    return new Response(bytes, { headers });
  }
  // 极老的客户端不认 gzip：现场解压再发
  if (typeof DecompressionStream === 'undefined') return new Response(bytes, { headers });
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream, { headers });
}

function pageHtml() {
  return new TextDecoder().decode(b64ToBytes(PAGE_B64));
}

// 页面响应：ETag 让重复打开变 304，gzip 让首包小一半
async function pageResponse(request) {
  const ae = request.headers.get('Accept-Encoding') || '';
  const gz = /\\bgzip\\b/.test(ae) && typeof CompressionStream !== 'undefined';
  const etag = '"' + BUILD + (gz ? '-gz' : '') + '"';
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'ETag': etag,
    'Vary': 'Accept-Encoding'
  };
  const inm = request.headers.get('If-None-Match') || '';
  if (inm && inm.indexOf(etag) !== -1) return new Response(null, { status: 304, headers });
  let body = pageHtml();
  if (gz) {
    headers['Content-Encoding'] = 'gzip';
    body = new Response(body).body.pipeThrough(new CompressionStream('gzip'));
  }
  return new Response(body, { headers });
}
`;

const target = `if (!env.ASSETS) return new Response('静态资源未配置', { status: 500 });`;
if (!worker.includes(target)) {
  console.error('worker.js 里没找到静态资源那行，可能被改过，请检查');
  process.exit(1);
}

let out = worker.replace(
  target,
  `if (!env.ASSETS) {
      // 没有静态资源绑定（单文件部署）：外壳、app.css、app.js、图标都走内嵌
      const p = url.pathname === '/' ? '/index.html' : url.pathname;
      const asset = EMBED_ASSETS[p];
      if (asset) return assetResponse(asset, p, request);
      return pageResponse(request);
    }`
);

out = out.replace('export default {', pageBlock + '\nexport default {');

const header = `/* 单文件版本：页面已内嵌，直接粘贴到 Cloudflare 后台即可，无需 wrangler 与静态资源绑定。
   由 build-single.mjs 于 ${new Date().toISOString().slice(0, 19).replace('T', ' ')} 生成。
   外壳 ${(shell.length / 1024).toFixed(1)} KB + 样式 ${(appCss.length / 1024).toFixed(1)} KB + 脚本 ${(appJs.length / 1024).toFixed(1)} KB，打包后 ${(out.length / 1024).toFixed(1)} KB。 */
`;

fs.writeFileSync(path.join(here, '单文件Worker.js'), header + out, 'utf8');

console.log(`版本 ${stamp}`);
console.log(`外壳 index.html  ${(shell.length / 1024).toFixed(1)} KB`);
console.log(`样式 app.css     ${(appCss.length / 1024).toFixed(1)} KB`);
console.log(`脚本 app.js      ${(appJs.length / 1024).toFixed(1)} KB`);
console.log(`单文件Worker.js  ${(out.length / 1024).toFixed(1)} KB`);
