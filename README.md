# domain-reverse

基于 Cloudflare Workers 的**单目标域名反向代理**。把一个域名（代理入口）的全部请求转发到另一个域名（目标站点），并原样带回上游的响应。

```
客户端 ──HTTPS──> Worker（代理入口）──HTTPS / 校验证书──> 目标站点
```

## 特性

- **目标域名可配置**：环境变量 `TARGET_HOST` 优先，未设置时回退到代码里的默认值。
- **强制 HTTPS + 证书校验**：目标站点永远通过 `https://` 访问；Workers 运行时强制校验证书链与主机名，本实现不提供任何降级入口。
- **完整转发**：HTTP 方法、路径、查询参数、请求体（流式）、可允许的请求头。
- **原样回传**：上游的状态码、状态文本、响应头、响应体；压缩响应流式透传，不解压不重压缩。
- **不吞重定向**：`redirect: "manual"`，上游 3xx 与 `Location` 直接交还客户端。
- **安全限制**：方法白名单、请求体上限、上游超时、内网/保留地址拦截、WebSocket 默认关闭、简易限流。

## 快速开始

```bash
# 1. 安装 Wrangler
npm i -g wrangler

# 2. 登录并部署
wrangler login
wrangler deploy
```

部署前至少改两处：

1. `wrangler.toml` 里的 `TARGET_HOST = "origin.example.com"` → 你的目标域名。
2. `wrangler.toml` 里取消 `routes` 注释，绑定你的代理入口域名。

也可以不改文件，直接在 Cloudflare Dashboard → Workers → 你的 Worker → **Settings → Variables** 里添加 `TARGET_HOST`。

## 配置

### 目标域名的两种配置方式（优先级从高到低）

| 方式 | 位置 | 说明 |
| --- | --- | --- |
| 环境变量 | `wrangler.toml` 的 `[vars] TARGET_HOST`，或 Dashboard 变量 | 推荐，部署后无需改代码 |
| 代码默认值 | `src/index.js` 顶部 `DEFAULTS.targetHost` | 没有环境变量时的兜底，**直接改这里** |

`TARGET_HOST` 只接受主机名，可带端口：`origin.example.com`、`origin.example.com:8443`、`https://origin.example.com`。
带路径、查询串、用户名密码的写法会被拒绝（返回 500 并给出原因），避免配置歧义。

### 全部环境变量

所有项都可省略，省略即使用 `src/index.js` 中 `DEFAULTS` 的默认值。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TARGET_HOST` | `example.com` | 目标域名（只填主机名，可带端口） |
| `UPSTREAM_TIMEOUT_MS` | `30000` | 上游超时（毫秒），超时返回 504 |
| `MAX_BODY_BYTES` | `10485760` | 请求体上限（字节），超限返回 413 |
| `ALLOWED_METHODS` | `GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS` | 允许转发的 HTTP 方法 |
| `ALLOWED_REQUEST_HEADERS` | 空 | 留空 = 转发除黑名单外的全部请求头；填写则切换为**严格白名单**（逗号分隔） |
| `FORWARD_CLIENT_IP` | `true` | 是否向上游传递 `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` |
| `ALLOW_WEBSOCKET` | `false` | 是否透传 WebSocket |
| `RATE_LIMIT_PER_MIN` | `0` | 每 IP 每分钟请求上限，`0` = 关闭 |
| `DEBUG` | `false` | 调试模式：输出日志，错误响应附带更多细节 |

## 转发规则

**请求方向**

- 方法、路径、查询参数原样透传；目标 origin 由配置决定，客户端无法通过路径或请求头改写目标。
- 请求体以流方式转发，不做缓冲。
- 剥离：逐跳头（`Connection`、`Keep-Alive`、`TE`、`Transfer-Encoding`、`Upgrade` 等）、`Host`、`Content-Length`、`cf-*`、客户端自带的 `x-forwarded-*` / `x-real-ip`。
- 重建：`X-Forwarded-For`（取 `CF-Connecting-IP`）、`X-Forwarded-Proto: https`、`X-Forwarded-Host`。
- `Connection` 头里点名的自定义逐跳头也会被剥离。

**响应方向**

- 状态码、状态文本、响应头、响应体原样返回。
- 仅剥离逐跳头；`Content-Encoding` / `Content-Length` 保留，压缩字节流直接透传。
- 多个 `Set-Cookie` 通过 `getSetCookie()` 逐条回传，不会被合并。

## 安全限制

| 限制 | 行为 |
| --- | --- |
| 开放代理 / SSRF | 目标域名只能来自配置；`localhost`、回环、私网、链路本地（`169.254.x`）、CGNAT、IPv6 字面量等一律拒绝 |
| 方法白名单 | 白名单外的方法返回 405（带 `Allow` 头） |
| 请求体上限 | 先按 `Content-Length` 预检，再用计数流兜底，超限返回 413 |
| 上游超时 | `AbortController` 控制，超时返回 504 |
| 重定向 | 不自动跟随，避免被重定向到任意主机 |
| WebSocket | 默认返回 426，需显式开启 |
| 限流 | 每 IP 每分钟计数，超限返回 429 |
| 信息泄露 | 上游错误详情仅在 `DEBUG=true` 时返回 |

> 限流是**单隔离实例**级别的近似限流，只用于挡突发流量。需要全局精确限流请接入 KV 或 Durable Object。

## 错误码

| 状态码 | 含义 |
| --- | --- |
| 400 | 请求 URL 非法（如包含用户信息） |
| 405 | 方法不在白名单 |
| 413 | 请求体超过 `MAX_BODY_BYTES` |
| 426 | WebSocket 未开启 |
| 429 | 触发限流 |
| 500 | 代理配置错误（如 `TARGET_HOST` 非法），响应体含具体原因 |
| 502 | 上游不可达 / TLS 握手失败 / 连接被拒 |
| 504 | 上游超时 |

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 填入本地调试用的 TARGET_HOST
wrangler dev
```

`.dev.vars` 已被 `.gitignore` 排除，不会被提交。

## 目录结构

```
.
├── src/index.js          # Worker 入口：配置解析、转发、响应构造、错误处理
├── wrangler.toml         # 部署配置与环境变量绑定
├── .dev.vars.example     # 本地开发环境变量示例
└── .gitignore
```

## 注意事项

- **证书问题无法绕过**：目标站点证书不合法、证书链不完整或主机名不匹配时，Workers 会直接拒绝连接，代理返回 502。请在源站修复证书，而不是寻找关闭校验的开关。
- **上游必须支持 HTTPS**：协议在代码中固定为 `https:`，不提供降级为 HTTP 的选项。
- **WebSocket 透传**：开启 `ALLOW_WEBSOCKET` 后，升级请求会绕过请求头过滤与体积限制，请仅在信任上游时开启。
- **缓存**：默认遵循 Cloudflare 的缓存规则；需要自定义可在 `fetch` 的 init 中添加 `cf` 选项。
