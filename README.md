# RianTool · Flashcard

[中文](#中文) · [English](#english)

> 一个自己部署、自己用、不收费的背单词工具。
> 单页应用 + Cloudflare Pages + KV，零依赖、零构建、免服务器。

作为一名学生，我找了很多背单词软件，要么特别难用，要么要花钱，于是干脆自己（借助 AI）写了一个。

最早它只是一个双击就能打开的 HTML 文件，所有数据存在浏览器里；后来把它搬到了 Cloudflare Pages 上，
加了一个 `_worker.js` 做后端，用 Workers KV 存账号和词库，于是手机、平板、电脑上打开的是同一份数据。
整个项目没有任何 npm 依赖，也不需要打包步骤，`git push` 之后 Cloudflare 会自动部署。

<p align="center">
  <img src="docs/screenshots/home.png" width="196" alt="词表列表">
  <img src="docs/screenshots/card-front.png" width="196" alt="卡片正面">
  <img src="docs/screenshots/card-reveal.png" width="196" alt="显示释义">
  <img src="docs/screenshots/hard-words.png" width="196" alt="难词本">
  <img src="docs/screenshots/preview.png" width="196" alt="预览与编辑">
</p>
<p align="center"><sub>词表列表 · 卡片正面 · 两步确认的第二屏 · 难词本 · 预览与编辑</sub></p>

## 三种用法

| 用法 | 适合谁 | 数据存在哪 |
| --- | --- | --- |
| 直接打开 `index.html` | 只想本地用 | 浏览器 localStorage / 可选本地文件夹 `vocab-data.json` |
| 部署到自己的 Cloudflare Pages | 想在多设备同步 | 你自己的 Workers KV（免费额度足够个人使用） |
| 单文件 Worker 版 | 不想用 Git，直接粘贴到 CF 后台 | 同上 |

不想连 GitHub 也行：到 [Releases](https://github.com/Rian8126/RianTool-Flashcard/releases) 下载
`RianTool-Flashcard-v0.2.1-pages.zip`（约 100 KB，就是可直接部署的 9 个文件），解压后拖进 Pages 的 Upload assets 即可。

## 功能

- **词表管理**：文件夹 → 词表 → 单词 三级结构，支持重命名、折叠、自动排序、CSV 批量导入
- **卡片背诵**：两步确认（先判断认识/不认识 → 显示释义 → 再确认），认识/不认识按钮 3:1 放大，键盘左右键可操作
- **难词本**：选「不认识」自动入本，星级 1–5，按星级排序与筛选，可导出 CSV
- **抽词模式**：勾选多个文件夹组词池，可选「全部词 / 仅难词」，数量 10/20/50/自定义，结束后可重背错词
- **预览与编辑**：点开词表即看全部单词，直接点文字改释义，支持多选删除、从 Excel 粘贴两列批量添加
- **云同步**：注册/登录后自动把词库推到 KV，带版本号乐观锁，两台设备不会互相覆盖
- **PWA**：可添加到手机主屏，全屏打开，带启动页
- **外观**：亮色 / 暗色 / 自动跟随系统

## 技术架构

```
浏览器
  index.html   ── 外壳：启动页 + 全部 DOM + 资源加载器（首屏只等它）
  app.css      ── 样式
  app.js       ── 主程序（无框架，原生 JS）
        │
        │  fetch('/api/...')  同源，不需要处理 CORS
        ▼
Cloudflare Pages
  _worker.js   ── Pages Function：注册 / 登录 / 登出 / 读数据 / 写数据
        │       其余请求交给静态资源绑定 ASSETS
        ▼
Workers KV  (VOCAB_KV)
  user:<账号>  ── { u, hash, createdAt }
  data:<账号>  ── { version, updatedAt, data }
  rl:login:<IP> / rl:reg:<IP> / sys:users
```

## 目录结构

```
.
├─ index.html      # 页面外壳：启动页 + DOM + 资源加载器
├─ app.css         # 样式
├─ app.js          # 主程序（含 APP_BUILD 版本号）
├─ _worker.js      # 后端：账号 + KV 同步（Advanced mode 会自动注入 ASSETS 绑定）
├─ version.json    # 版本戳，前端据此提示「有新版本」
├─ manifest.json   # PWA 声明
├─ icon-*.png      # 主屏图标 180 / 192 / 512
├─ docs/USAGE.md   # 使用手册
├─ docs/screenshots/  # 界面截图（README 用）
├─ update/         # 历史版本存档（可以看到项目一路是怎么长起来的）
└─ tools/          # build-single.mjs：把单文件版拆成上面这套结构
```

## 部署

完整步骤、KV 绑定、环境变量和报错对照见 **[DEPLOY.md](DEPLOY.md)**。三步速览：

1. Fork 本仓库
2. Cloudflare Dashboard → Workers & Pages → Create → Pages → 连接该仓库，框架选 `None`，构建命令留空，输出目录填 `/`
3. 创建一个 KV 命名空间，在 Pages 项目的 Settings → Bindings 里绑定，**变量名必须是 `VOCAB_KV`**，然后重新部署

部署后访问 `/api/health`，看到 `hasKv: true` 就说明后端接上了。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 自检：KV 是否绑定、注册是否开放、已注册人数 |
| POST | `/api/register` | 注册并直接登录 |
| POST | `/api/login` | 登录，写入 HttpOnly 会话 Cookie（JWT/HS256） |
| POST | `/api/logout` | 清除会话 |
| GET | `/api/data` | 取当前用户词库 `{ version, updatedAt, data }` |
| PUT | `/api/data` | 写入词库，需带当前 `version`，不一致返回 `409` |

## 安全说明

- 密码以 **PBKDF2-SHA256（10 万次迭代 + 随机盐）** 存进 KV，KV 里看不到明文；
  早期明文记录会在下一次登录成功时自动升级为哈希，无需迁移。
- 会话是 HttpOnly + SameSite=Lax 的 JWT Cookie，默认 12 小时，勾选「记住我」30 天。
- 登录失败 5 次锁定 10 分钟；同一 IP 每小时最多注册 10 个账号（计数存在 KV 里）。
- **部署完请先注册自己的账号，再把 `ALLOW_REGISTER` 设为 `0` 关掉注册**，否则任何知道网址的人都能注册。
- 建议设置 `JWT_SECRET`（随机长字符串）。不设置时会退化成用该用户的密码哈希签名，安全性较弱。
- KV 里的数据是明文的（只有密码做了哈希）。存私密内容请自己想清楚。

## 本地开发

没有构建步骤，改完直接刷新页面即可。

```bash
# 纯前端预览（不含账号与云同步）
python3 -m http.server 8000

# 带后端预览（需要 Node，会读取 _worker.js 与 KV 绑定）
npx wrangler pages dev .

# 重新生成「外壳 + app.css + app.js」（源文件是单文件版 index.html）
SRC=~/Desktop/index.html node tools/build-single.mjs
```

## 更新记录

见 [CHANGELOG.md](CHANGELOG.md)。历史版本的可运行文件放在 [`update/`](update/) 里。

## License

[MIT](LICENSE)

---

## English

**RianTool · Flashcard** is a self-hosted vocabulary flashcard web app for SAT / TOEFL style word lists.

I tried a bunch of vocabulary apps as a student — either clunky or paid — so I built my own: a single page,
no framework, no build step, running on Cloudflare Pages with a tiny `_worker.js` backend and Workers KV
for per-user storage. Deploy it to your own Cloudflare account and your phone, tablet and laptop share one word list.

Interface screenshots are at the top of this README (full size in [`docs/screenshots/`](docs/screenshots/)).

### Features

- **Three-level organization**: folder → word list → word, with rename, collapse, auto-sort and CSV import
- **Two-step card review**: judge known / unknown → reveal meaning → confirm; oversized buttons, keyboard arrows supported
- **Hard-word book**: unknown words are collected automatically with a 1–5 star system, filterable and exportable
- **Random drill**: build a pool from multiple folders, choose "all words" or "hard words only" (10/20/50/custom)
- **Preview & edit**: click any text to edit, multi-select delete, paste two columns straight from Excel
- **Cloud sync**: register / log in and your list is pushed to KV with optimistic version locking, so two devices never clobber each other
- **PWA**: installable to the home screen, own launch screen, light / dark / auto theme

### Deploy in three steps

1. Fork this repo
2. Cloudflare Dashboard → Workers & Pages → Create → Pages → connect the repo. Framework: `None`, build command: empty, output directory: `/`
3. Create a KV namespace, bind it in the Pages project under Settings → Bindings with the variable name **`VOCAB_KV`**, then redeploy

Visit `/api/health` afterwards — `hasKv: true` means the backend is wired up. Full guide (bindings, env vars,
troubleshooting) is in [DEPLOY.md](DEPLOY.md).

### Stack

Vanilla JS single page + `app.css` + `_worker.js` (Cloudflare Pages Function) + Workers KV. Zero dependencies,
zero build. `index.html` is only the shell and launch screen, so the first paint does not wait for the 112 KB app bundle.

### Security notes

Passwords are stored as PBKDF2-SHA256 hashes (100k iterations, random salt); legacy plaintext records are upgraded
automatically on next login. Sessions are HttpOnly JWT cookies. After deploying, register your own account and set
`ALLOW_REGISTER=0`, and set a random `JWT_SECRET`. Word data itself is stored unencrypted in KV.

### License

MIT
