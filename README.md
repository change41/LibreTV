# LibreTV - 免费在线视频搜索与观看平台

<div align="center">
  <img src="image/logo.png" alt="LibreTV Logo" width="120">
  <br>
  <p><strong>自由观影，畅享精彩</strong></p>
</div>

## 📺 项目简介

LibreTV 是一个轻量级在线视频聚合搜索与播放平台，支持多用户权限组管理、独立管理后台、定时资源站测速巡检、服务端代理（含豆瓣图片反盗链/206 兼容处理）以及多端自适应播放体验。项目基于标准 Web API 与跨运行时 SQLite/D1 存储设计，可灵活部署在 **Cloudflare Workers（推荐）**、**Cloudflare Pages**、**Docker** 或 **Node.js** 环境中。

> **重要变更说明**：为保持仓库纯净与合规，项目已**移除所有内置资源站配置**，并将原资源站整理为独立的示例配置文件 [`sources.example.json`](./sources.example.json)。新部署实例默认不包含任何视频源，请在管理后台通过「批量导入」按需导入或自行维护数据源。

---

## ✨ 核心特性

- **多用户与权限管控**：独立管理后台（`/admin.html`），支持首次访问可视化创建管理员、权限组（普通 / 高级 / 管理员）及用户级细粒度功能开关授权。
- **30 天本地鉴权缓存**：登录态支持 30 天会话与浏览器本地缓存秒进，仅在服务端返回 `401` 时自动失效并提示重新登录。
- **乐观更新与异步合并同步**：前后台功能开关与数据源启停均优先即时响应界面，并在后台按类型防抖合并提交，减少网络延迟体感。
- **独立数据源管理与深度诊断**：
  - 零内置源，开箱支持 JSON 文件/粘贴、旧版 `API_SITES` 映射对象以及多行文本批量导入、导出、批量启用/禁用/删除/测速。
  - 后台每 5 分钟自动巡检资源站速度与连通性，记录毫秒级延迟；测试失败（如 `403` Cloudflare WAF 拦截）时可点击查看完整 HTTP 状态码、响应头与响应摘要诊断详情。
- **沉浸式播放体验**：基于 ArtPlayer + HLS.js，视频流直连播放并支持分片广告过滤；桌面端播放页右侧集成「可用资源一键切换（读取后台缓存延迟）」与「选集面板」，空闲 30 秒自动折叠并在右侧边缘保留悬浮展开标签，移动端自动回落至播放器下方。

---

## 🚀 部署指南

### 方式一：Cloudflare Workers 部署（推荐，支持 5 分钟定时测速）

项目已内置统一的 Cloudflare Workers 入口 [`worker.js`](./worker.js)（静态资源由 Workers Static Assets 托管，自动屏蔽后端源码与敏感配置文件）以及每 5 分钟执行一次的数据源测速 Cron Trigger。

#### 1. 准备与构建
```bash
git clone https://github.com/LibreSpark/LibreTV.git
cd LibreTV
npm install
npm run build
```
> ⚠️ `npm run build` 会同步第三方播放器库到 `libs/` 并编译 `css/tailwind.css`，部署前必须执行。

#### 2. 创建 D1 数据库与 KV 命名空间
```bash
# 登录 Cloudflare
npx wrangler login

# 创建 D1 数据库（必选，绑定名固定为 DB）
npx wrangler d1 create libretv-db

# 初始化数据库表结构（也可跳过，首次请求会自动初始化）
npx wrangler d1 execute libretv-db --remote --file=./migrations/0001_init.sql

# 创建 KV 命名空间（可选，用于代理与配置缓存，绑定名固定为 LIBRETV_PROXY_KV）
npx wrangler kv namespace create LIBRETV_PROXY_KV
```

#### 3. 配置 `wrangler.toml`
复制示例配置并填入上一步生成的 `database_id` 与 KV `id`：
```bash
cp wrangler.toml.example wrangler.toml
```
关键配置说明（详见 [`wrangler.toml.example`](./wrangler.toml.example)）：
```toml
name = "libretv"
main = "worker.js"
compatibility_date = "2025-01-01"

[assets]
directory = "."
binding = "ASSETS"
run_worker_first = true

# 每 5 分钟自动触发数据源测速巡检
[triggers]
crons = ["*/5 * * * *"]

[[d1_databases]]
binding = "DB"
database_name = "libretv-db"
database_id = "替换为你的 D1 database_id"
migrations_dir = "migrations"

[[kv_namespaces]]
binding = "LIBRETV_PROXY_KV"
id = "替换为你的 KV namespace id"
```

#### 4. 发布上线
```bash
npx wrangler deploy
```
> 若通过 Cloudflare Dashboard 连接 Git 仓库自动部署 Workers，请在构建设置中将**构建命令**设为 `npm run build`，并在 Workers 的 **Settings -> Bindings** 中绑定 `DB`（D1）与 `LIBRETV_PROXY_KV`（KV）。

---

### 方式二：Cloudflare Pages 部署（完整兼容）

项目保留了 `functions/` 目录以完全兼容 Cloudflare Pages 部署：

1. Fork 或克隆本仓库到你的 GitHub 账户。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) -> **Workers & Pages** -> **创建 Pages 项目**，连接仓库。
3. 构建配置：
   - **构建命令**：`npm run build`
   - **输出目录**：`.`（根目录）
4. 在项目 **设置 -> 绑定（Bindings）** 中添加：
   - **D1 数据库**（必选）：变量名 `DB`
   - **KV 命名空间**（可选）：变量名 `LIBRETV_PROXY_KV`
5. 保存并重新部署。

> 提示：Cloudflare Pages 本身不支持 Cron Triggers，数据源自动巡检会在后台访问时按间隔惰性触发；如需严格每 5 分钟后台定时测速，推荐使用**方式一（Cloudflare Workers）**。

---

### 方式三：Docker / Docker Compose 部署

本地容器运行使用 Node.js 内置 SQLite 数据库（默认存储于 `/app/data/libretv.db`），**务必挂载数据卷以持久化管理员账号、数据源与历史记录**。

#### 使用 Docker Compose（推荐）
```yaml
services:
  libretv:
    build: .
    container_name: libretv
    ports:
      - "3000:3000"
    environment:
      - PORT=3000
      - ADMIN_USERNAME=admin        # 可选：预设初始管理员账号
      - ADMIN_PASSWORD=your_pass    # 可选：预设初始管理员密码
      - WATCH_HISTORY_RETENTION_DAYS=30
      - SEARCH_LOG_RETENTION_DAYS=7
    volumes:
      - ./data:/app/data            # 持久化 SQLite 数据库
    restart: unless-stopped
```
构建并启动：
```bash
docker compose up -d --build
```

#### 使用 Docker CLI
```bash
docker build -t libretv:local .
docker run -d \
  --name libretv \
  --restart unless-stopped \
  -p 3000:3000 \
  -e PORT=3000 \
  -v $(pwd)/data:/app/data \
  libretv:local
```

---

### 方式四：Node.js 本地 / VPS 部署

> 运行环境要求：**Node.js >= 22**（使用内置 `node:sqlite`，无需编译本地 C++ 依赖）。

```bash
# 1. 复制环境变量模板（按需修改）
cp .env.example .env

# 2. 安装依赖并构建前端静态资源
npm install
npm run build

# 3. 启动生产服务（开发调试可使用 npm run dev）
npm start
```
默认监听 `http://localhost:3000`（可在 `.env` 中通过 `PORT` 修改）。

> ⚠️ 请勿使用纯静态服务器（如 `python -m http.server`）运行，否则 `/api/*` 管理接口与 `/proxy/*` 代理服务将不可用。

---

## ⚙️ 首次初始化与资源站导入

部署完成后，按以下步骤完成初始化：

1. **创建管理员账号**：首次访问站点首页或 `/admin.html`，页面会引导创建初始管理员账号与密码（若已在环境变量中设置了 `ADMIN_USERNAME` / `ADMIN_PASSWORD`，也可直接登录）。
2. **导入独立资源站配置**：
   - 进入管理后台 `/admin.html` -> **「数据源管理」** -> 点击 **「批量导入」**。
   - **JSON 导入**：切换到「JSON 文件 / 粘贴」标签，上传项目根目录的独立配置文件 [`sources.example.json`](./sources.example.json)（或自定义 JSON 文件），点击执行导入即可。
   - **文本批量导入**：也支持切换到「多行文本粘贴」标签，每行输入一条数据源，支持附带标签（未配置标签时自动赋予默认标签 `默认`，也可在导入弹窗自定义默认标签）：
     ```text
     示例资源A,https://api-a.example.com/api.php/provide/vod,影视/常规
     示例资源B|https://api-b.example.com/api.php/provide/vod|成人|成人
     示例资源C https://api-c.example.com/api.php/provide/vod
     https://api-d.example.com/api.php/provide/vod
     ```
3. **标签分组与自动授权**：可在数据源管理中为资源站配置标签（如 `影视`、`短剧`、`动漫`、`默认`），并在「权限组」或「用户管理」中选择 **按资源标签自动过滤**；此后新增或调整对应标签的数据源时，用户可见范围会自动同步生效。
4. **验证与测速**：导入后可在数据源列表一键勾选并点击 **「批量测速」**，查看各站点毫秒延迟与连通状态；若出现 `403` 等异常，点击「查看详情」即可定位具体响应头与 WAF 拦截原因。

### 独立配置文件格式说明（`sources.example.json`）

```json
{
  "name": "LibreTV-DataSources",
  "version": "1.0.0",
  "sources": [
    {
      "code": "demo",
      "name": "示例资源站",
      "apiUrl": "https://api.example.com/api.php/provide/vod",
      "detailUrl": "",
      "isAdult": false,
      "enabled": true,
      "sortOrder": 10,
      "tags": ["影视", "常规"]
    }
  ]
}
```
> 若导入项未配置 `tags` 或为空，系统将自动使用默认标签 `["默认"]`。出于安全考虑，`worker.js`、`.assetsignore` 与 `server.mjs` 均已默认阻止通过 Web 公开下载 `sources.example.json` 与 `sources.json`。

### API 兼容性
数据源支持标准苹果 CMS V10 JSON 接口格式：
- 列表/搜索：`https://example.com/api.php/provide/vod?ac=videolist&wd=关键词`
- 详情接口：`https://example.com/api.php/provide/vod?ac=videolist&ids=视频ID`

---

## 🔧 常用环境变量

完整列表见 [`.env.example`](./.env.example)：

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `PORT` | Node.js 服务监听端口 | `3000` |
| `SQLITE_DB_PATH` | Node.js 模式自定义 SQLite 文件路径 | `./data/libretv.db` |
| `ADMIN_USERNAME` | 可选：预设初始管理员用户名 | 留空（网页引导创建） |
| `ADMIN_PASSWORD` | 可选：预设初始管理员密码 | 留空（网页引导创建） |
| `WATCH_HISTORY_RETENTION_DAYS` | 观看历史自动清理保留天数 | `30` |
| `SEARCH_LOG_RETENTION_DAYS` | 搜索日志自动清理保留天数 | `7` |
| `CACHE_TTL` | Workers/Pages 代理缓存时间（秒） | `86400` |
| `DEBUG` | 是否开启代理调试日志 | `false` |

---

## ⌨️ 播放器快捷键

- **空格键**：播放 / 暂停
- **左右方向键**：快退 / 快进
- **上下方向键**：音量调节
- **M 键**：静音 / 取消静音
- **F 键**：进入 / 退出全屏
- **Esc 键**：退出全屏

---

## 🛠️ 技术栈

- **前端**：HTML5 + Tailwind CSS v4 + Vanilla ES6+
- **播放核心**：ArtPlayer + HLS.js
- **服务端 / 边缘运行时**：Cloudflare Workers（Static Assets + Cron Triggers）/ Cloudflare Pages Functions / Express (Node.js)
- **数据存储**：Cloudflare D1 / Node.js `node:sqlite` + 可选 Workers KV 缓存

---

## 🚨 免责声明

- 本项目仅供学习与个人自建使用，**仓库不包含任何内置第三方影视资源站**，所有视频内容均来自部署者自行配置的第三方公开 API 接口，本站不存储、上传或分发任何视频文件。
- 请勿将部署实例用于商业用途或公开传播；使用本项目时请严格遵守当地法律法规，如因违规使用产生的任何法律责任由部署者自行承担。