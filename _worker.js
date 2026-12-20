/**
 * RianTool · Flashcard — 云端同步 Worker（注册制 / 多用户）
 *
 * 职责：
 *   1. 托管静态页面（public/index.html，同源，所以不需要处理 CORS）
 *   2. 提供接口：注册 / 登录 / 登出 / 读数据 / 写数据
 *   3. 每个用户的数据独立存在 Workers KV，带版本号防止互相覆盖
 *
 * 需要的绑定：
 *   VOCAB_KV   KV 命名空间（唯一必填项）
 *   ASSETS     静态资源（Pages / Workers 的静态资源绑定，自动提供）
 *
 * 可选环境变量：
 *   ALLOW_REGISTER   设为 0 / false 可关闭注册（默认开启）
 *   JWT_SECRET       签名密钥，不填则每个用户用自己密码哈希派生
 *
 * KV 键位：
 *   user:<小写账号>    { u, hash, createdAt }   ← 密码为 PBKDF2-SHA256 哈希
 *   data:<小写账号>    { version, updatedAt, data }
 *   rl:login:<IP>      登录失败计数
 *   rl:reg:<IP>        注册频率计数
 *   sys:users          已注册人数
 *
 * 关于密码存储：新注册的用户只保存 PBKDF2-SHA256 哈希（10 万次迭代 + 随机盐），
 * KV 里看不到明文密码。早期明文记录（字段 pw）仍可正常登录，
 * 首次登录成功后会自动升级成哈希记录，无需手动迁移。
 */

const SESSION_COOKIE = 'sid';
const PBKDF2_ITERATIONS = 100000; // Cloudflare Workers 的 WebCrypto 上限就是 10 万，不能更高
const MAX_ATTEMPTS = 5;
const LOCK_SECONDS = 600;
const MAX_REG_PER_HOUR = 10;
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const USER_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{2,24}$/;
const MIN_PASS = 6;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    if (url.pathname.startsWith('/api/')) {
      let res;
      try {
        res = await handleApi(request, env, url);
      } catch (err) {
        res = json({ error: 'server_error', message: String((err && err.message) || err) }, 500);
      }
      const headers = new Headers(res.headers);
      const cors = corsHeaders(request, env);
      for (const k of Object.keys(cors)) headers.set(k, cors[k]);
      headers.set('Cache-Control', 'no-store');
      return new Response(res.body, { status: res.status, headers });
    }

    // 其余请求交给静态资源（public/ 目录）
    if (!env.ASSETS) return new Response('静态资源未配置', { status: 500 });
    return env.ASSETS.fetch(request);
  }
};

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/health' && method === 'GET') {
    let users = 0;
    if (env.VOCAB_KV) {
      users = parseInt((await env.VOCAB_KV.get('sys:users')) || '0', 10) || 0;
    }
    return json({
      ok: true,
      mode: 'kv-users',
      pwMode: 'pbkdf2',
      hasKv: !!env.VOCAB_KV,
      registerOpen: registerOpen(env),
      users
    });
  }

  if (path === '/api/register' && method === 'POST') return register(request, env);
  if (path === '/api/login' && method === 'POST') return login(request, env);
  if (path === '/api/logout' && method === 'POST') return logout(request);

  if (path === '/api/data') {
    if (!env.VOCAB_KV) {
      return json({ error: 'kv_not_configured', message: '还没绑定 VOCAB_KV（KV 命名空间）' }, 500);
    }
    const user = await requireAuth(request, env);
    if (!user) return json({ error: 'unauthorized' }, 401);
    if (method === 'GET') return getData(env, user);
    if (method === 'PUT') return putData(request, env, user);
  }

  return json({ error: 'not_found' }, 404);
}

/* ---------- 账号 ---------- */

function registerOpen(env) {
  const v = String(env.ALLOW_REGISTER ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off');
}

function userKey(name) { return 'user:' + String(name).trim().toLowerCase(); }
function dataKey(name) { return 'data:' + String(name).trim().toLowerCase(); }

// 签名密钥：优先用 JWT_SECRET；否则用该用户的密码哈希派生（哈希不会变，会话稳定）
function signKey(env, record) {
  return env.JWT_SECRET || ('u::' + (record.pw !== undefined ? record.pw : record.hash));
}

async function register(request, env) {
  if (!env.VOCAB_KV) {
    return json({ error: 'kv_not_configured', message: '还没绑定 VOCAB_KV（KV 命名空间）' }, 500);
  }
  if (!registerOpen(env)) {
    return json({ error: 'register_closed', message: '管理员已关闭注册' }, 403);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rlKey = 'rl:reg:' + ip;
  const hits = parseInt((await env.VOCAB_KV.get(rlKey)) || '0', 10) || 0;
  if (hits >= MAX_REG_PER_HOUR) {
    return json({ error: 'too_many_registrations', message: '注册太频繁了，请过一会儿再试' }, 429);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }

  const username = String(body.username || '').trim();
  const password = String(body.password || '');

  if (!USER_RE.test(username)) {
    return json({ error: 'bad_username', message: '账号需 2–24 位，只能是中英文、数字、下划线或短横线' }, 400);
  }
  if (password.length < MIN_PASS) {
    return json({ error: 'weak_password', message: `密码至少 ${MIN_PASS} 位` }, 400);
  }
  if (password.length > 200) {
    return json({ error: 'bad_password', message: '密码太长了' }, 400);
  }

  const key = userKey(username);
  if (await env.VOCAB_KV.get(key)) {
    return json({ error: 'username_taken', message: '这个账号已经被注册了' }, 409);
  }

  const record = {
    u: username,
    hash: await hashPassword(password),
    createdAt: Date.now()
  };
  await env.VOCAB_KV.put(key, JSON.stringify(record));
  await env.VOCAB_KV.put(rlKey, String(hits + 1), { expirationTtl: 3600 });

  const total = parseInt((await env.VOCAB_KV.get('sys:users')) || '0', 10) || 0;
  await env.VOCAB_KV.put('sys:users', String(total + 1));

  return withSession(request, env, record, body.remember, { ok: true, user: record.u, created: true });
}

async function login(request, env) {
  if (!env.VOCAB_KV) {
    return json({ error: 'kv_not_configured', message: '还没绑定 VOCAB_KV（KV 命名空间）' }, 500);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const rlKey = 'rl:login:' + ip;
  const fails = parseInt((await env.VOCAB_KV.get(rlKey)) || '0', 10) || 0;
  if (fails >= MAX_ATTEMPTS) {
    return json({ error: 'too_many_attempts', message: `失败次数过多，请 ${LOCK_SECONDS / 60} 分钟后再试` }, 429);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }

  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) {
    return json({ error: 'bad_request', message: '请填写账号和密码' }, 400);
  }

  const record = await readUser(env, username);
  const passOk = record ? await verifyPassword(password, record) : false;

  if (!record || !passOk) {
    await env.VOCAB_KV.put(rlKey, String(fails + 1), { expirationTtl: LOCK_SECONDS });
    return json({ error: 'invalid_credentials', message: '账号或密码不正确' }, 401);
  }

  await env.VOCAB_KV.delete(rlKey);

  // 早期明文记录（字段 pw）：登录成功后顺手升级成哈希记录，明文不再留在 KV 里。
  // 会话签名跟着换成基于新记录的 key，所以用 current 而不是 record。
  let current = record;
  if (record.pw !== undefined && !record.hash) {
    current = {
      u: record.u,
      hash: await hashPassword(password),
      createdAt: record.createdAt || Date.now()
    };
    await env.VOCAB_KV.put(userKey(username), JSON.stringify(current));
  }

  return withSession(request, env, current, body.remember, { ok: true, user: current.u });
}

function logout(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  const res = json({ ok: true });
  res.headers.append('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
  return res;
}

async function readUser(env, username) {
  const raw = await env.VOCAB_KV.get(userKey(username));
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec) return null;
    // 兼容两种记录：{ hash } 哈希模式（新），{ pw } 明文模式（旧，登录后自动升级）
    return (rec.pw !== undefined || rec.hash) ? rec : null;
  } catch { return null; }
}

async function withSession(request, env, record, remember, payload) {
  const maxAge = remember ? 30 * 24 * 3600 : 12 * 3600;
  const now = Math.floor(Date.now() / 1000);
  const token = await signJwt({ sub: record.u, iat: now, exp: now + maxAge }, signKey(env, record));
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  const res = json(Object.assign({ expiresIn: maxAge }, payload));
  res.headers.append('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
  return res;
}

/* ---------- 数据读写（按用户隔离） ---------- */

async function getData(env, user) {
  const raw = await env.VOCAB_KV.get(dataKey(user));
  if (!raw) return json({ version: 0, updatedAt: 0, data: null });
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return json({ version: 0, updatedAt: 0, data: null }); }
  return json({
    version: Number(parsed.version) || 0,
    updatedAt: Number(parsed.updatedAt) || 0,
    data: parsed.data || null
  });
}

async function putData(request, env, user) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: 'too_large' }, 413);

  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'bad_request' }, 400); }
  if (!body || typeof body !== 'object' || !body.data) return json({ error: 'bad_request' }, 400);

  const key = dataKey(user);
  const incoming = Number(body.version) || 0;
  const raw = await env.VOCAB_KV.get(key);
  let current = { version: 0, data: null };
  if (raw) { try { current = JSON.parse(raw); } catch {} }
  const currentVersion = Number(current.version) || 0;

  if (incoming !== currentVersion) {
    return json({ error: 'conflict', version: currentVersion, updatedAt: Number(current.updatedAt) || 0 }, 409);
  }

  const next = { version: currentVersion + 1, updatedAt: Date.now(), data: body.data };
  await env.VOCAB_KV.put(key, JSON.stringify(next));
  return json({ ok: true, version: next.version, updatedAt: next.updatedAt });
}

/* ---------- 会话 ---------- */

async function requireAuth(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(b64uDecode(parts[1]))); } catch { return null; }
  if (!payload || !payload.sub) return null;

  const record = await readUser(env, payload.sub);
  if (!record) return null;

  const ok = await verifyJwt(token, signKey(env, record));
  return ok ? record.u : null;
}

function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  for (const p of raw.split(';')) {
    const idx = p.indexOf('=');
    if (idx < 0) continue;
    if (p.slice(0, idx).trim() === name) return p.slice(idx + 1).trim();
  }
  return '';
}

/* ---------- JWT (HS256) ---------- */

async function signJwt(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const data = b64uEncode(new TextEncoder().encode(JSON.stringify(header))) + '.' +
               b64uEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSign(data, secret);
  return data + '.' + b64uEncode(new Uint8Array(sig));
}

async function verifyJwt(token, secret) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const data = parts[0] + '.' + parts[1];
    const expected = await hmacSign(data, secret);
    const actual = b64uDecode(parts[2]);
    if (!timingSafeEqual(new Uint8Array(expected), actual)) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64uDecode(parts[1])));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

async function hmacSign(data, secret) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
}

/* ---------- 密码 ---------- */

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, PBKDF2_ITERATIONS, 32);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64uEncode(salt)}$${b64uEncode(bits)}`;
}

async function verifyPassword(password, record) {
  // 旧明文记录（已不新写入）：定长比较后返回，登录成功后会被改写成哈希
  if (record.pw !== undefined) {
    return timingSafeEqual(new TextEncoder().encode(password), new TextEncoder().encode(String(record.pw)));
  }
  // 旧哈希记录：仍可正常登录
  try {
    const parts = String(record.hash).split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
    const iterations = parseInt(parts[1], 10) || PBKDF2_ITERATIONS;
    const salt = b64uDecode(parts[2]);
    const expected = b64uDecode(parts[3]);
    const actual = await pbkdf2(password, salt, iterations, expected.length);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

async function pbkdf2(password, salt, iterations, length) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, length * 8
  );
  return new Uint8Array(bits);
}

function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/* ---------- 工具 ---------- */

function json(obj, status = 200, extraHeaders) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(obj), { status, headers });
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  if (env && env.ALLOWED_ORIGIN && origin === env.ALLOWED_ORIGIN) {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET,PUT,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };
  }
  return {};
}

function b64uEncode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
