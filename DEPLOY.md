# 部署指南 · Deploy Guide

把自己的一份 RianTool · Flashcard 部署到你的 Cloudflare 账号上。全程免费，不需要服务器、不需要域名、不需要信用卡。

> 术语先对齐：Cloudflare **Pages** 负责托管静态页面，**Workers KV** 负责存账号和词库。
> 本仓库根目录的 `_worker.js` 会被 Pages 当成「后端函数」自动识别（Advanced mode），并自动注入静态资源绑定 `ASSETS`。

---

## 0. 你需要准备

- 一个 Cloudflare 账号（[dash.cloudflare.com](https://dash.cloudflare.com) 注册即可，免费）
- 一个 GitHub 账号（推荐走 Git 接入，以后改代码自动重新部署）
- 什么都不用装：不需要 Node、不需要 wrangler、不需要命令行

---

## 方案 A：从 GitHub 接入（推荐）

### A1. Fork 本仓库

打开仓库页面，右上角 **Fork** → 创建到你自己的账号下。

### A2. 在 Cloudflare 创建 Pages 项目

1. 登录 Cloudflare Dashboard
2. 左侧 **Workers & Pages** → **Create** → 切到 **Pages** 标签 → **Connect to Git**
3. 授权 GitHub，选择你刚 Fork 的 `RianTool-Flashcard`
4. **Begin setup** 页面按下表填写：

| 字段 | 填什么 |
| --- | --- |
| Project name | 随便，会成为 `xxx.pages.dev` 的子域 |
| Production branch | `main` |
| Framework preset | `None` |
| Build command | **留空**（本项目没有构建步骤） |
| Build output directory | `/`（根目录，一定要填根，因为 `_worker.js` 就在根） |

5. **Save and Deploy**，等 20 秒左右出现 `Success`。这时页面已经能打开了，但**还没有存储**，注册会报 `kv_not_configured`。

### A3. 创建 KV 命名空间（关键一步）

1. Cloudflare Dashboard → **Storage & Databases** → **KV** → **Create instance**
2. 名字随便填（例如 `riantool-kv`），创建完不用做别的配置

### A4. 绑定到 Pages 项目

1. 回到 **Workers & Pages** → 你的 Pages 项目 → **Settings** → **Bindings**（旧界面在 Functions → KV namespace bindings）
2. **Add** → **KV namespace**
3. 填写：

| 字段 | 填什么 | 说明 |
| --- | --- | --- |
| Variable name | `VOCAB_KV` | **必须一字不差**，代码里写死了这个名字 |
| KV namespace | 选你在 A3 建的那个 | |

4. 保存

> ⚠️ 绑定（Binding）属于「运行时环境」，新增或修改之后**必须重新部署一次**才会生效。

### A5. 设置环境变量（强烈建议）

同一个 **Settings** 页面 → **Variables and Secrets**（或 Environment variables）→ 添加：

| 变量名 | 值 | 作用 |
| --- | --- | --- |
| `JWT_SECRET` | 一长串随机字符，比如 `openssl rand -hex 32` 的结果 | 会话签名密钥。不设置会用用户密码哈希兜底，安全性更弱 |
| `ALLOW_REGISTER` | 先留空，注册完自己的账号后改成 `0` | 关闭注册，防止别人占用你的 KV 和你的人头数 |

`JWT_SECRET` 改了之后所有已登录设备需要重新登录，这是预期行为。

### A6. 重新部署

**Deployments** → 找到最新一条 → 右侧 **⋯** → **Retry deployment**（或再 push 一次 commit）。

### A7. 验证

浏览器打开：

```
https://<你的项目名>.pages.dev/api/health
```

期望看到：

```json
{ "ok": true, "mode": "kv-users", "pwMode": "pbkdf2", "hasKv": true, "registerOpen": true, "users": 0 }
```

- `hasKv: true` → KV 绑定成功
- `registerOpen: true` → 注册开放，可以去页面注册自己的账号了

注册完成后回到 A5 把 `ALLOW_REGISTER` 改成 `0`，再 Retry 一次部署。

---

## 方案 B：直接上传（不想连 GitHub）

1. 到 [Releases](https://github.com/Rian8126/RianTool-Flashcard/releases) 下载 `RianTool-Flashcard-v0.2.1-pages.zip` 并解压（约 100 KB，里面就是那 9 个文件；想自己从仓库打包也行）
2. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Upload assets**
3. 把解压出来的文件**全选拖进去**（注意：要的是文件本身，不要多套一层文件夹）
4. Deploy 之后，按上面的 **A3 → A4 → A5 → A6** 建 KV、绑定、设变量、重新部署

缺点：以后更新得手动再传一次。想省事还是用方案 A。

---

## 方案 C：单文件 Worker（不用 Pages，粘一个文件就行）

项目早期还有一种打包方式：把所有资源内联进一个 Worker 文件，直接贴到 Cloudflare 后台。

- 这样部署**没有静态资源绑定**，需要自己用 `tools/build-single.mjs` 打出来（或者找作者要现成的）
- 功能与 Pages 版一致，但不享受 CDN 分文件缓存，首屏会慢一点
- 除特殊需求，**推荐用方案 A**

---

## 日常维护

### 更新到新版本

方案 A：Fork 的仓库 → **Sync fork** → Cloudflare 自动重新部署（如果 Fork 后你改过代码，就手动 pull 一下）。

### 换绑定 / 改变量后页面还报错？

99% 是忘了 **Retry deployment**。Binding 和 Variables 都只在部署时注入。

### 想用自己的域名

Pages 项目 → **Custom domains** → **Set up a domain** → 输入你的域名（域名需要在同一个 Cloudflare 账号下）。
绑定后建议再确认一次 `/api/health`，因为换域等于换了 Cookie 的域，旧会话要重新登录。

### 换 KV 命名空间（迁移数据）

KV 数据不会自动搬家。两台 KV 之间需要手动导：用 `wrangler kv key list/get/put`，或者重新登录一次让客户端把本地词库重新推上去（手机上还留着本地数据的话最省事）。

---

## 常见报错对照表

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 页面能开，注册报 `kv_not_configured` | 没有绑定 KV，或变量名不是 `VOCAB_KV` | 按 A4 绑定，变量名一字不差，然后 Retry deployment |
| `/api/health` 里 `hasKv: false` | 同上，绑定没生效 | 改完 binding 必须重新部署 |
| 访问页面返回 `静态资源未配置` | `_worker.js` 不在输出目录根，或项目没走 Advanced mode | 确认 `_worker.js` 与 `index.html` 同层；输出目录填 `/` |
| 注册报 `register_closed` | `ALLOW_REGISTER` 已经是 `0` | 改回空值或 `1`，Retry deployment |
| 登录报 `too_many_attempts` | 同一 IP 连续失败 5 次 | 等 10 分钟；或删掉 KV 里 `rl:login:<IP>` 这个键 |
| 注册报 `too_many_registrations` | 同 IP 一小时超过 10 次 | 等一小时，或删掉 `rl:reg:<IP>` |
| 突然全部设备变未登录 | 换过 `JWT_SECRET` | 重新登录即可 |
| 保存时提示冲突（`409 conflict`） | 另一台设备刚写过数据，版本号对不上 | 客户端会提示「云端更新」，选择用云端或覆盖云端 |
| 保存报 `too_large` | 单次提交超过 20 MB | 词库太大了，考虑拆词库或清理无用词表 |
| 首页白屏、控制台 404 | 只上传了 `index.html`，漏了 `app.css` / `app.js` | 重新上传全部 9 个文件 |

---

## 免费额度够不够

Cloudflare 免费版给 KV 的额度大约是：**读 10 万次/天、写 1000 次/天、存储 1 GB、列 key 1000 次/天**。

这个应用的写入发生在「词库有改动并同步」时，正常个人使用一天几十次，**完全够用**。
真正需要留意的是把网址公开分享出去之后别人注册产生的写入量——所以务必关掉注册。

Pages 静态资源请求不限量，放心刷。

---

## 部署清单（打勾用）

- [ ] Fork 仓库 / 下载 ZIP
- [ ] 创建 Pages 项目，输出目录 `/`
- [ ] 创建 KV 命名空间
- [ ] 绑定为 `VOCAB_KV`
- [ ] 设置 `JWT_SECRET`
- [ ] Retry deployment
- [ ] `/api/health` 返回 `hasKv: true`
- [ ] 注册自己的账号并登录
- [ ] 设置 `ALLOW_REGISTER=0` 并再次 Retry deployment
- [ ] 手机浏览器「添加到主屏幕」验证 PWA
