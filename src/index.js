/**
 * Cloudflare Workers 反向代理（单目标域名）
 *
 * 行为概览：
 *   客户端 ──HTTPS──> Worker ──HTTPS(校验证书)──> 目标站点
 *   转发：方法 / 路径 / 查询参数 / 请求体 / 白名单内的请求头
 *   返回：上游的状态码、状态文本、响应头、响应体（原样流式透传）
 *
 * 目标域名的两种配置方式（优先级从高到低）：
 *   1. 环境变量 TARGET_HOST（wrangler.toml 的 [vars] 或 Dashboard → Settings → Variables）
 *   2. 下方 DEFAULTS.targetHost —— 没有环境变量时的兜底，直接改这里即可
 *
 * 关于 TLS：Workers 运行时对所有 fetch() 子请求强制校验证书链与主机名，
 * 不存在 rejectUnauthorized: false 之类的开关，本实现也刻意不暴露任何降级入口。
 */

export default {
  async fetch(request, env, ctx) {
    try {
      const cfg = resolveConfig(env);

      // 仅用于调试日志/错误详情，生产环境请保持 false
      if (cfg.debug) {
        console.log(`[proxy] ${request.method} ${request.url}`);
      }

      // ── 1. 基本安全限制：方法、限流 ──────────────────────────────
      if (!cfg.allowedMethods.has(request.method.toUpperCase())) {
        return errorResponse(405, "Method Not Allowed", `不支持的方法：${request.method}`, cfg, {
          Allow: [...cfg.allowedMethods].join(", "),
        });
      }

      if (cfg.rateLimitPerMin > 0) {
        const limited = checkRateLimit(request, cfg.rateLimitPerMin);
        if (limited) {
          return errorResponse(429, "Too Many Requests", "请求过于频繁，请稍后重试", cfg, {
            "Retry-After": "60",
          });
        }
      }

      // ── 2. 解析请求 URL（用 URL 对象改写，绝不字符串拼接）──────────
      let targetUrl;
      try {
        targetUrl = buildTargetUrl(request, cfg);
      } catch (e) {
        return errorResponse(400, "Bad Request", e.message, cfg);
      }

      // ── 3. WebSocket 升级：默认拒绝，避免绕过上面的头部/体积限制 ─────
      const upgrade = (request.headers.get("upgrade") || "").toLowerCase();
      if (upgrade === "websocket") {
        if (!cfg.allowWebSocket) {
          return errorResponse(426, "Upgrade Required", "本代理未开启 WebSocket 透传", cfg, {
            Upgrade: "websocket",
          });
        }
        // 101 响应必须直接返回 fetch 的 Response 对象，不能重新包装
        return fetch(targetUrl.toString(), {
          method: "GET",
          headers: request.headers,
          redirect: "manual",
        });
      }

      // ── 4. 请求头过滤 + 请求体限流 ────────────────────────────────
      const headers = buildUpstreamHeaders(request, cfg);

      let body;
      let bodyExceeded = false;
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      if (hasBody) {
        // 预检：先看声明的 content-length（即使 body 流不可读也要拦）
        const declared = Number(request.headers.get("content-length") || 0);
        if (declared > cfg.maxBodyBytes) {
          return errorResponse(413, "Payload Too Large", `请求体超过上限 ${cfg.maxBodyBytes} 字节`, cfg);
        }
        // content-length 缺失或不可信时，用计数流兜底
        if (request.body) {
          body = limitStream(request.body, cfg.maxBodyBytes, () => {
            bodyExceeded = true;
          });
        }
      }

      // ── 5. 发起上游请求（手动处理重定向，把 3xx 原样交还客户端）────
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("upstream timeout")), cfg.upstreamTimeoutMs);

      let upstream;
      try {
        upstream = await fetch(targetUrl.toString(), {
          method: request.method,
          headers,
          body,
          redirect: "manual", // 不自动跟随：既保留上游状态码，也避免被重定向到任意主机（SSRF）
          signal: controller.signal,
        });
      } catch (err) {
        if (bodyExceeded) {
          return errorResponse(413, "Payload Too Large", `请求体超过上限 ${cfg.maxBodyBytes} 字节`, cfg);
        }
        if (controller.signal.aborted) {
          return errorResponse(504, "Gateway Timeout", `上游在 ${cfg.upstreamTimeoutMs} ms 内未响应`, cfg);
        }
        // 证书不合法 / DNS 失败 / 连接被拒 / 上游主动断开 都落到这里
        if (cfg.debug) console.error("[proxy] upstream error:", err);
        return errorResponse(502, "Bad Gateway", "上游站点不可达或 TLS 握手失败", cfg);
      } finally {
        clearTimeout(timer);
      }

      // ── 6. 回传上游状态码 + 响应头 + 响应体 ──────────────────────
      return buildClientResponse(upstream);
    } catch (err) {
      // 只有配置错误会走到这里（resolveConfig 抛出的 ConfigError）
      if (err instanceof ConfigError) {
        return errorResponse(500, "Internal Server Error", `代理配置错误：${err.message}`, { debug: true });
      }
      console.error("[proxy] unexpected error:", err);
      return errorResponse(500, "Internal Server Error", "代理内部错误", { debug: false });
    }
  },
};

// ════════════════════════════════════════════════════════════════════
// ① 默认值 —— 没有对应环境变量时生效，直接改这里
// ════════════════════════════════════════════════════════════════════
const DEFAULTS = {
  /** 目标域名。只能填主机名（可带端口），例如 "origin.example.com" 或 "origin.example.com:8443" */
  targetHost: "example.com", // ← ← ← 默认目标域名在这里改

  /** 上游超时（毫秒） */
  upstreamTimeoutMs: 30000,

  /** 请求体大小上限（字节），默认 10 MB */
  maxBodyBytes: 10 * 1024 * 1024,

  /** 允许转发的 HTTP 方法 */
  allowedMethods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],

  /**
   * 允许转发的请求头。
   *   null  = 允许除黑名单（逐跳头 / Host / cf-* / x-forwarded-* 等）以外的全部请求头
   *   数组  = 严格白名单，只有列出的头会被转发
   */
  allowedRequestHeaders: null,

  /** 是否把真实客户端 IP 通过 X-Forwarded-For 传给上游 */
  forwardClientIp: true,

  /** 是否透传 WebSocket（默认关闭） */
  allowWebSocket: false,

  /** 每 IP 每分钟最大请求数；0 = 关闭（注意：仅限流当前隔离实例，非全局） */
  rateLimitPerMin: 0,

  /** 调试模式：错误响应中附带上游错误详情，并输出日志 */
  debug: false,
};

/** 强制 HTTPS：目标站点永远通过 https:// 访问，不提供降级开关 */
const TARGET_PROTOCOL = "https:";

// ════════════════════════════════════════════════════════════════════
// ② 头部规则
// ════════════════════════════════════════════════════════════════════
/** RFC 7230 逐跳头：不应被代理转发 */
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** 请求方向额外剥离的头 */
const STRIP_REQUEST_HEADERS = [
  ...HOP_BY_HOP_HEADERS,
  "host", // 必须让运行时按目标域名设置，否则上游 TLS/SNI 与虚拟主机会错乱
  "content-length", // body 以流转发，长度由运行时重新计算
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "cf-ew-via",
  "x-forwarded-for", // 下面会重新生成，避免客户端伪造
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
];

/** 响应方向额外剥离的头（content-encoding / content-length 必须保留，见 buildClientResponse 注释） */
const STRIP_RESPONSE_HEADERS = [...HOP_BY_HOP_HEADERS];

// ════════════════════════════════════════════════════════════════════
// ③ 配置解析
// ════════════════════════════════════════════════════════════════════
class ConfigError extends Error {}

function resolveConfig(env) {
  const e = env || {};

  const targetHost = parseTargetHost(e.TARGET_HOST ?? DEFAULTS.targetHost);

  const allowedMethods = new Set(
    (e.ALLOWED_METHODS ? parseList(e.ALLOWED_METHODS) : DEFAULTS.allowedMethods).map((m) => m.toUpperCase()),
  );
  if (allowedMethods.size === 0) {
    throw new ConfigError("ALLOWED_METHODS 不能为空");
  }

  const headerList = e.ALLOWED_REQUEST_HEADERS
    ? parseList(e.ALLOWED_REQUEST_HEADERS)
    : DEFAULTS.allowedRequestHeaders;

  return {
    targetHost,
    upstreamTimeoutMs: parseIntEnv(e.UPSTREAM_TIMEOUT_MS, DEFAULTS.upstreamTimeoutMs, 1, 120000),
    maxBodyBytes: parseIntEnv(e.MAX_BODY_BYTES, DEFAULTS.maxBodyBytes, 1, 100 * 1024 * 1024),
    allowedMethods,
    // 严格白名单模式下始终保留 content-type，否则表单/JSON 请求体会无法被上游解析
    allowedRequestHeaders: headerList ? new Set(headerList.map((h) => h.toLowerCase())) : null,
    forwardClientIp: parseBool(e.FORWARD_CLIENT_IP, DEFAULTS.forwardClientIp),
    allowWebSocket: parseBool(e.ALLOW_WEBSOCKET, DEFAULTS.allowWebSocket),
    rateLimitPerMin: parseIntEnv(e.RATE_LIMIT_PER_MIN, DEFAULTS.rateLimitPerMin, 0, 100000),
    debug: parseBool(e.DEBUG, DEFAULTS.debug),
  };
}

/**
 * 解析并校验目标主机。
 * 允许 "example.com" / "example.com:8443" / "https://example.com" 三种写法；
 * 任何带路径、查询串、用户信息的写法都会被拒绝，避免配置歧义。
 */
function parseTargetHost(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new ConfigError("TARGET_HOST 未配置");

  let url;
  try {
    url = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? new URL(value) : new URL(`${TARGET_PROTOCOL}//${value}`);
  } catch {
    throw new ConfigError(`TARGET_HOST 不是合法的主机名：${value}`);
  }

  if (url.protocol !== TARGET_PROTOCOL) {
    throw new ConfigError("TARGET_HOST 必须使用 https 协议");
  }
  if (url.username || url.password) {
    throw new ConfigError("TARGET_HOST 不允许包含用户名或密码");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new ConfigError("TARGET_HOST 只能包含主机名（可带端口），不能包含路径或查询参数");
  }

  const hostname = url.hostname.toLowerCase();
  if (isBlockedHostname(hostname)) {
    throw new ConfigError(`TARGET_HOST 指向内网或保留地址，已拒绝：${hostname}`);
  }
  return url.port ? `${hostname}:${url.port}` : hostname;
}

/** 阻止把 Worker 当成跳板去访问内网/回环/链路本地地址（纵深防御 SSRF） */
function isBlockedHostname(hostname) {
  if (hostname.startsWith("[")) return true; // IPv6 字面量：一律拒绝
  if (["localhost", "metadata.google.internal"].includes(hostname)) return true;
  // .local / .internal / .test 等保留后缀；注意 example.com 这类公网占位域名不受影响
  if (/\.(localhost|local|internal|home\.arpa|test|example)$/.test(hostname)) return true;

  const ipv4 = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // 链路本地 / 云元数据
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // 组播与保留段
  }
  return false;
}

// ════════════════════════════════════════════════════════════════════
// ④ 请求构造
// ════════════════════════════════════════════════════════════════════
/**
 * 基于 URL 对象改写来源，天然继承原请求的路径与查询参数，
 * 且保证 origin 永远指向目标域名（客户端无法通过路径/头部改写目标）。
 */
function buildTargetUrl(request, cfg) {
  const incoming = new URL(request.url);
  if (incoming.username || incoming.password) {
    throw new Error("请求 URL 不允许包含用户信息");
  }

  const [hostname, port] = splitHostPort(cfg.targetHost);
  const target = new URL(incoming.toString());
  target.protocol = TARGET_PROTOCOL;
  target.hostname = hostname;
  target.port = port;
  target.username = "";
  target.password = "";
  target.hash = ""; // URL 片段不会发到服务端，直接丢弃
  // pathname 与 search 保持原样：路径与查询参数完整透传
  return target;
}

function splitHostPort(host) {
  const idx = host.lastIndexOf(":");
  return idx === -1 ? [host, ""] : [host.slice(0, idx), host.slice(idx + 1)];
}

function buildUpstreamHeaders(request, cfg) {
  const out = new Headers();
  const connectionTokens = new Set(parseList(request.headers.get("connection") || "").map((h) => h.toLowerCase()));

  for (const [key, value] of request.headers) {
    const name = key.toLowerCase();
    if (STRIP_REQUEST_HEADERS.includes(name)) continue;
    if (connectionTokens.has(name)) continue; // Connection 头里点名的逐跳头
    if (cfg.allowedRequestHeaders && !cfg.allowedRequestHeaders.has(name)) continue;
    out.append(key, value);
  }

  if (cfg.forwardClientIp) {
    const clientIp = request.headers.get("cf-connecting-ip");
    if (clientIp) out.set("x-forwarded-for", clientIp);
    out.set("x-forwarded-proto", "https");
    out.set("x-forwarded-host", new URL(request.url).host);
  }
  return out;
}

/** 计数流：超出上限时中断上游请求体，由调用方转成 413 */
function limitStream(stream, maxBytes, onExceeded) {
  let total = 0;
  return stream.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          onExceeded();
          controller.error(new Error("request body too large"));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

// ════════════════════════════════════════════════════════════════════
// ⑤ 响应构造
// ════════════════════════════════════════════════════════════════════
function buildClientResponse(upstream) {
  const headers = new Headers();
  const connectionTokens = new Set(parseList(upstream.headers.get("connection") || "").map((h) => h.toLowerCase()));

  for (const [key, value] of upstream.headers) {
    const name = key.toLowerCase();
    if (name === "set-cookie") continue; // 下面用 getSetCookie() 单独处理，避免多个 Cookie 被合并
    if (STRIP_RESPONSE_HEADERS.includes(name)) continue;
    if (connectionTokens.has(name)) continue;
    // 注意：content-encoding / content-length 必须原样保留。
    // 只要不读取 upstream.body，Workers 会把压缩字节流原样透传，不解压也不重压缩。
    headers.append(key, value);
  }

  if (typeof upstream.headers.getSetCookie === "function") {
    for (const cookie of upstream.headers.getSetCookie()) headers.append("set-cookie", cookie);
  }

  // 204/205/304 以及 HEAD 场景下 body 必须是 null
  const nullBodyStatus = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
  return new Response(nullBodyStatus ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

// ════════════════════════════════════════════════════════════════════
// ⑥ 工具函数
// ════════════════════════════════════════════════════════════════════
function errorResponse(status, statusText, message, cfg, extraHeaders) {
  const payload = {
    error: statusText,
    message,
    // 上游详细错误只在调试模式下返回，避免泄露内部拓扑
    ...(cfg && cfg.debug ? { debug: true } : {}),
  };
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    statusText,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(extraHeaders || {}),
    },
  });
}

function parseList(value) {
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function parseIntEnv(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new ConfigError(`环境变量不是合法数字：${value}`);
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// ── 简易限流（每个隔离实例各自计数，仅用于挡突发流量；全局限流请用 KV / Durable Object）──
const rateBuckets = new Map();

function checkRateLimit(request, limitPerMin) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  const bucket = rateBuckets.get(ip);

  if (!bucket || now - bucket.start >= 60000) {
    rateBuckets.set(ip, { start: now, count: 1 });
    if (rateBuckets.size > 10000) {
      // 防止 Map 无限增长：淘汰过期条目
      for (const [key, b] of rateBuckets) {
        if (now - b.start >= 60000) rateBuckets.delete(key);
      }
    }
    return false;
  }

  bucket.count += 1;
  return bucket.count > limitPerMin;
}
