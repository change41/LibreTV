# LibreTV - 免费在线视频搜索与观看平台

<div align="center">
  <img src="image/logo.png" alt="LibreTV Logo" width="120">
  <br>
  <p><strong>自由观影，畅享精彩</strong></p>
</div>

## 📺 项目简介

LibreTV 是一个轻量级在线视频聚合搜索与播放平台，支持多用户权限组管理、独立管理后台、定时资源站测速巡检、服务端代理（含豆瓣图片反盗链/206 兼容处理与默认 1 天缓存）以及多端自适应播放体验。项目基于标准 Web API 与统一存储抽象设计（Cloudflare 环境使用 **D1 + Workers KV**，自托管 Docker / Node.js 环境使用 **SQLite 替代 D1 + Redis 替代 KV**），可灵活部署在 **Docker Compose（SQLite + Redis）**、**Cloudflare Workers**、**Cloudflare Pages** 或 **Node.js** 环境中。

> **重要变更说明**：为保持仓库纯净与合规，项目已**移除所有内置资源站配置**，并将原资源站整理为独立的示例配置文件 [`sources.example.json`](./sources.example.json)。新部署实例默认不包含任何视频源，请在管理后台通过「批量导入」按需导入或自行维护数据源。

---

## ✨ 核心特性

- **多用户与权限管控**：独立管理后台（`/admin.html`），支持首次访问可视化创建管理员、权限组（普通 / 高级 / 管理员）及用户级细粒度功能开关授权。
- **30 天本地鉴权缓存**：登录态支持 30 天会话与浏览器本地缓存秒进，仅在服务端返回 `401` 时自动失效并提示重新登录。
- **静态资源 CDN 加速 + 本地兜底**：`js-sha256`、`hls.js`、`artplayer` 等第三方库优先通过 jsDelivr CDN 加载以减轻主站带宽压力，CDN 不可达时自动同步回退至本地 `libs/`。
- **跨运行时存储抽象（SQLite 替代 D1，Redis 替代 KV）**：
  - **主数据库**：Cloudflare 使用 **D1**，Docker / Node.js 使用 **SQLite**（`lib/db.mjs` 完整兼容 D1 接口），统一存储用户、权限组、数据源、观看历史与搜索日志。
  - **KV 缓存层**：Cloudflare 使用 **Workers KV**，Docker / Node.js 使用 **Redis**（`lib/redis-kv.mjs` 完整兼容 KV 接口），负责配置与认证状态缓存（自托管模式下兼承接代理缓存）；Redis 暂不可用时自动降级直连 SQLite。
  - **豆瓣 1 天缓存**：豆瓣热门推荐数据与封面图片默认在浏览器本地与服务端/边缘代理层均缓存 **1 天（24 小时）**，点击豆瓣栏「刷新」按钮可强制绕过缓存获取最新数据并回写。
- **乐观更新与异步合并同步**：前后台功能开关与数据源启停均优先即时响应界面，并在后台按类型防抖合并提交，避免快速操作闪烁回弹。
- **独立数据源管理与深度诊断**：
  - 零内置源，支持 JSON 文件/粘贴、旧版 `API_SITES` 映射对象以及多行文本批量导入、导出、批量启用/禁用/删除/测速。
  - 后台每 5 分钟自动巡检资源站速度与连通性，连续失败达到阈值自动临时禁用 24 小时并到期恢复；测速异常（如 `403` WAF 或 Cloudflare `520-530`）时可点击查看详细诊断信息。
- **沉浸式播放体验**：基于 ArtPlayer + HLS.js，支持分片广告过滤；桌面端播放页右侧集成「可用资源一键切换（读取后台缓存延迟）」与「选集面板」，空闲 30 秒自动折叠并在右侧保留悬浮展开标签，移动端自动落至播放器下方。

### 存储组件对应关系

| 组件职责 | Cloudflare 部署（Workers / Pages） | 自托管部署（Docker / Node.js） |
| :--- | :--- | :--- |
| **关系型主数据库**（用户、权限、数据源、历史与日志） | **Cloudflare D1**（`DB`） | **SQLite**（替代 D1，`lib/db.mjs` 兼容层） |
| **KV 缓存层**（配置、认证状态等键值缓存） | **Cloudflare Workers KV**（`LIBRETV_PROXY_KV`） | **Redis 7**（替代 KV，`lib/redis-kv.mjs` 兼容层） |
| **高频代理缓存**（豆瓣 1 天缓存、VOD 短缓存） | **Edge Cache**（`caches.default`，免 KV 写入额度） | **Redis 7**（未配置 Redis 时豆瓣回退进程内存缓存） |

---

## 🚀 部署指南

### 方式一：Docker Compose 部署（推荐自托管，SQLite 替代 D1 + Redis 替代 KV）

项目已内置生产级多阶段 [`Dockerfile`](./Dockerfile)（基于 `node:22-alpine`，非 root 用户运行，内置 `/healthz` 健康检查）与开箱即用的 [`docker-compose.yml`](./docker-compose.yml)，包含：
- **`libretv` 服务（SQLite 替代 D1）**：使用 Node.js 内置 SQLite 存储全部持久化数据，位于容器 `/app/data/libretv.db`（通过 Docker 卷 `libretv_data` 持久化）。
- **`redis` 服务（Redis 替代 Workers KV）**：`redis:7-alpine`（开启 AOF 持久化与 `128mb` LRU 内存上限，仅内网通信不暴露宿主机端口），完整替代 Cloudflare Workers KV 缓存层，并同时承接自托管模式下的豆瓣 1 天与采集站短缓存。

#### 1. 拉取 GitHub Actions 预构建镜像启动（推荐）
```bash
# 1. 下载 docker-compose.yml 与环境变量模板
cp .env.example .env

# 2. 在 .env 中填入你的镜像地址（默认使用 GHCR 镜像，替换为你的 GitHub 用户名/仓库名）
# LIBRETV_IMAGE=ghcr.io/<你的GitHub用户名>/<仓库名>:latest
# PORT=3000

# 3. 拉取镜像并后台启动（SQLite + Redis）
docker compose pull
docker compose up -d
```

#### 2. 本地源码直接构建启动
```bash
git clone https://github.com/LibreSpark/LibreTV.git
cd LibreTV
cp .env.example .env
docker compose up -d --build
```

#### 3. 常用维护命令
```bash
# 查看运行状态与健康检查
docker compose ps
curl http://localhost:3000/healthz

# 查看实时日志
docker compose logs -f libretv

# 拉取最新镜像并平滑更新
docker compose pull && docker compose up -d
```

> **数据持久化说明**：默认使用 Docker 命名卷 `libretv_data` 与 `redis_data`，避免宿主机目录权限冲突。如需改为宿主机绑定目录 `./data:/app/data`，请先执行 `mkdir -p data && chown -R 1000:1000 data`，再取消 `docker-compose.yml` 中对应绑定注释。

#### 4. Docker CLI 单容器运行（可选）
```bash
docker build -t libretv:local .
docker run -d \
  --name libretv \
  --restart unless-stopped \
  -p 3000:3000 \
  -e PORT=3000 \
  -e SQLITE_DB_PATH=/app/data/libretv.db \
  -e REDIS_URL=redis://你的Redis地址:6379/0 \
  -v libretv_data:/app/data \
  libretv:local
```
> 若不配置 `REDIS_URL`，容器仍可独立运行于 SQLite + 进程内存缓存模式。

---

### GitHub Actions 自动构建 Docker 镜像

仓库已内置 [`.github/workflows/docker-build.yml`](./.github/workflows/docker-build.yml)，支持自动测试验证、多架构（`linux/amd64`、`linux/arm64`）构建与发布：

- **触发时机**：
  - 推送代码到 `main` / `master` 分支 -> 自动发布 `latest`、分支名、`sha-<短哈希>` 标签。
  - 推送语义化版本标签（如 `git tag v1.2.0 && git push --tags`）-> 自动发布 `1.2.0`、`1.2` 等版本标签。
  - 提交 Pull Request -> 仅执行构建、测试与镜像打包校验，不推送镜像。
  - 在 GitHub **Actions** 页面点击 **Run workflow** 手动触发。
- **零配置推送至 GHCR（默认启用）**：
  - 工作流直接使用内置 `GITHUB_TOKEN` 将镜像推送至 `ghcr.io/<你的GitHub用户名>/<仓库名>:latest`，无需额外配置密码。
  - 首次推送后，如需公开拉取镜像，可前往 GitHub 仓库右侧 **Packages** -> 选择 `libretv` -> **Package settings** -> 将可见性调整为 **Public**。
  - 每次成功构建还会自动生成并上传已填入当前仓库镜像地址的 `docker-compose-sqlite-redis` 产物文件，可直接下载使用。
- **可选同步推送至 Docker Hub**：
  - 在仓库 **Settings -> Secrets and variables -> Actions** 中添加 `DOCKER_USERNAME` 与 `DOCKER_PASSWORD`（建议使用 Access Token），工作流会自动同时推送至 `<DOCKER_USERNAME>/libretv`。

---

### 方式二：Cloudflare Workers 部署（支持 5 分钟定时测速）

项目内置统一的 Cloudflare Workers 入口 [`worker.js`](./worker.js)（静态资源由 Workers Static Assets 托管，自动屏蔽后端源码与敏感配置文件）以及每 5 分钟执行一次的数据源测速 Cron Trigger。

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

# 创建 KV 命名空间（可选，仅用于低频配置缓存，高频代理缓存走免费 Edge Cache）
npx wrangler kv namespace create LIBRETV_PROXY_KV
```

#### 3. 配置 `wrangler.toml` 并发布
复制示例配置 [`wrangler.toml.example`](./wrangler.toml.example) 为 `wrangler.toml`，填入上一步生成的 `database_id` 与 KV `id`：
```bash
cp wrangler.toml.example wrangler.toml
npx wrangler deploy
```
> 若通过 Cloudflare Dashboard 连接 Git 仓库自动部署 Workers，请将**构建命令**设为 `npm run build`，并在 **Settings -> Bindings** 中绑定 `DB`（D1）与可选的 `LIBRETV_PROXY_KV`（KV）。

---

### 方式三：Cloudflare Pages 部署（完整兼容）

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

> 提示：Cloudflare Pages 不支持 Cron Triggers，数据源自动巡检会在访问后台时按间隔惰性触发；同时自定义域名接入 Pages 后可充分发挥 `caches.default` 免费边缘缓存能力。如需严格每 5 分钟后台定时测速，推荐使用 **Docker Compose** 或 **Cloudflare Workers**。

---

### 方式四：Node.js 本地 / VPS 部署

> 运行环境要求：**Node.js >= 22**（使用内置 `node:sqlite`，无需编译本地 C++ 依赖）。

```bash
# 1. 复制环境变量模板（按需配置 REDIS_URL 等参数）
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
4. **验证与测速**：导入后可在数据源列表一键勾选并点击 **「批量测速」**，查看各站点毫秒延迟与连通状态；若出现 `403` 或 `520` 等异常，点击「查看详情」即可定位具体响应头与源站拦截原因。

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
| `PORT` | Node.js / Docker 服务监听端口 | `3000` |
| `SQLITE_DB_PATH` | SQLite 主数据库文件路径（替代 D1，Docker 内默认 `/app/data/libretv.db`） | `./data/libretv.db` |
| `REDIS_URL` | Redis 连接地址（替代 Workers KV，如 `redis://redis:6379/0`） | 留空（禁用 Redis） |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_DB` | Redis 分项连接配置（仅当 `REDIS_URL` 未设置时生效） | 留空 / `6379` / 留空 / `0` |
| `REDIS_KEY_PREFIX` | Redis 缓存键前缀 | `libretv:` |
| `LIBRETV_IMAGE` | `docker-compose.yml` 使用的容器镜像地址 | `ghcr.io/librespark/libretv:latest` |
| `ADMIN_USERNAME` | 可选：预设初始管理员用户名 | 留空（网页引导创建） |
| `ADMIN_PASSWORD` | 可选：预设初始管理员密码 | 留空（网页引导创建） |
| `WATCH_HISTORY_RETENTION_DAYS` | 观看历史自动清理保留天数 | `30` |
| `SEARCH_LOG_RETENTION_DAYS` | 搜索日志自动清理保留天数 | `7` |
| `CACHE_TTL` | 豆瓣与通用代理缓存时间（秒，豆瓣最低 1 天） | `86400` |
| `VOD_CACHE_TTL` | Redis 模式下 VOD 采集接口缓存时间（秒） | `300` |
| `DEBUG` | 是否开启代理与后台巡检调试日志 | `false` |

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

- **前端**：HTML5 + Tailwind CSS v4 + Vanilla ES6+（第三方库经 jsDelivr CDN 加载并保留本地自动回退）
- **播放核心**：ArtPlayer + HLS.js
- **服务端 / 边缘运行时**：Node.js 22 + Express（Docker Compose）/ Cloudflare Workers（Static Assets + Cron Triggers）/ Cloudflare Pages Functions
- **数据存储与缓存**：
  - 自托管模式：Node.js `node:sqlite`（替代 D1）+ Redis 7（替代 Workers KV）
  - Cloudflare 模式：Cloudflare D1 + Workers KV + Edge Cache (`caches.default`)

---

## 🚨 免责声明

- 本项目仅供学习与个人自建使用，**仓库不包含任何内置第三方影视资源站**，所有视频内容均来自部署者自行配置的第三方公开 API 接口，本站不存储、上传或分发任何视频文件。
- 请勿将部署实例用于商业用途或公开传播；使用本项目时请严格遵守当地法律法规，如因违规使用产生的任何法律责任由部署者自行承担。