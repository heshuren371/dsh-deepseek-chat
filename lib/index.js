// src/host/index.ts
import http from "node:http";
import https from "node:https";
var name = "deepseek-chat";
var inject = ["webServer"];
var DEFAULT_TARGET = "https://chat.deepseek.com";
var DEFAULT_STATIC_TARGET = "https://fe-static.deepseek.com";
var DEFAULT_PORT = 3377;
var CDN_PREFIX = "/__dshdc_cdn";
function createUpstreamAgent(protocol) {
  const options = {
    keepAlive: true,
    keepAliveMsecs: 3e4,
    maxSockets: 32,
    maxFreeSockets: 8,
    timeout: 6e4,
    scheduling: "lifo"
  };
  return protocol === "http:" ? new http.Agent(options) : new https.Agent(options);
}
function upstreamRequest(url, options, agent, onResponse) {
  return url.protocol === "http:" ? http.request(url, { ...options, agent }, onResponse) : https.request(url, { ...options, agent }, onResponse);
}
var HOP_BY_HOP = /* @__PURE__ */ new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);
var STRIP_RESPONSE_HEADERS = /* @__PURE__ */ new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  // HSTS 绝不能透传：浏览器会把 127.0.0.1 整个 host（含 DSH 自身端口）
  // 升级到 https，代理与 GUI 会双双挂掉。
  "strict-transport-security"
]);
var FRAME_ANCESTORS = "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:* dsh-app: dsh:";
function rewriteStaticOrigin(text, proxyOrigin, staticTarget) {
  const base = proxyOrigin + CDN_PREFIX;
  const host = staticTarget.host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = String.raw`(?=[/:?#"'\\\s>)]|$)`;
  return text.replace(new RegExp(`https?://${host}${boundary}`, "g"), base).replace(new RegExp(`//${host}${boundary}`, "g"), base);
}
function resolveUpstreamUrl(rawUrl, target, staticTarget) {
  if (rawUrl === void 0 || rawUrl === "" || rawUrl[0] !== "/" || rawUrl.startsWith("//")) return null;
  try {
    if (rawUrl === CDN_PREFIX || rawUrl.startsWith(CDN_PREFIX + "/") || rawUrl.startsWith(CDN_PREFIX + "?")) {
      const rest = rawUrl.slice(CDN_PREFIX.length) || "/";
      const url2 = new URL(rest, staticTarget);
      return url2.origin === staticTarget.origin ? { url: url2, isCdn: true } : null;
    }
    const url = new URL(rawUrl, target);
    return url.origin === target.origin ? { url, isCdn: false } : null;
  } catch {
    return null;
  }
}
function withoutDshAuthCookies(value) {
  return value.split(";").map((part) => part.trim()).filter((part) => part !== "" && !part.startsWith("dsh-auth-")).join("; ");
}
function isRewritableText(contentType) {
  const type = contentType.split(";", 1)[0].trim().toLowerCase();
  return type === "text/css" || type === "text/javascript" || type === "application/javascript" || type === "application/x-javascript" || type === "application/json" || type === "application/manifest+json" || type === "image/svg+xml" || type === "text/plain";
}
var WS_SCHEME_SHIM = `<script>(function(){if(location.protocol!=="http:")return;var Native=window.WebSocket;if(typeof Native!=="function")return;var secure="wss://"+location.host;var plain="ws://"+location.host;function Patched(url,protocols){if(typeof url==="string"&&url.indexOf(secure)===0)url=plain+url.slice(secure.length);return protocols===undefined?new Native(url):new Native(url,protocols)}Patched.prototype=Native.prototype;var names=["CONNECTING","OPEN","CLOSING","CLOSED"];for(var i=0;i<names.length;i++)Patched[names[i]]=Native[names[i]];window.WebSocket=Patched})();</script>`;
var IFRAME_KEY_BRIDGE = `<script>(function(){try{if(window.parent===window)return;function post(type){window.parent.postMessage({source:"dsh-deepseek-chat",type:type},"*")}window.addEventListener("keydown",function(event){if(event.isComposing||event.keyCode===229)return;if(event.altKey&&(event.metaKey||event.ctrlKey)&&(event.code==="KeyJ"||String(event.key).toLowerCase()==="j")){event.preventDefault();post("toggle")}},true);window.addEventListener("keydown",function(event){if(event.defaultPrevented||event.isComposing||event.keyCode===229)return;if(event.key==="Escape")post("escape")},false)}catch(error){}})();</script>`;
function rewriteShellHtml(html, proxyOrigin, staticTarget) {
  const rewritten = rewriteStaticOrigin(html, proxyOrigin, staticTarget).replace(/\s+crossorigin(="[^"]*")?/g, "").replace(/\s+integrity="[^"]*"/g, "");
  const head = /<head[^>]*>/i.exec(rewritten);
  const shims = WS_SCHEME_SHIM + IFRAME_KEY_BRIDGE;
  if (head === null) return shims + rewritten;
  const at = head.index + head[0].length;
  return rewritten.slice(0, at) + shims + rewritten.slice(at);
}
function rewriteSetCookie(value) {
  const parts = value.split(";");
  const kept = [];
  for (let i = 0; i < parts.length; i++) {
    const trimmed = parts[i].trim();
    const attr = trimmed.split("=", 1)[0].toLowerCase();
    if (i === 0) {
      kept.push(trimmed);
      continue;
    }
    if (attr === "domain" || attr === "secure" || attr === "partitioned") continue;
    kept.push(trimmed);
  }
  return kept.join("; ");
}
function rewriteLocation(value, target, proxyOrigin) {
  if (value.startsWith(target.origin)) return proxyOrigin + value.slice(target.origin.length);
  return value;
}
var HEARTBEAT_MS = 15e3;
function stateFrame(streaming) {
  return `data: ${JSON.stringify({ streaming })}

`;
}
function createActivityHub() {
  let activeStreams = 0;
  const subscribers = /* @__PURE__ */ new Set();
  let heartbeat = null;
  const writeToAll = (chunk) => {
    for (const res of subscribers) {
      if (res.writableEnded || res.destroyed) continue;
      res.write(chunk);
    }
  };
  const stopHeartbeat = () => {
    if (heartbeat === null) return;
    clearInterval(heartbeat);
    heartbeat = null;
  };
  const drop = (res) => {
    subscribers.delete(res);
    if (subscribers.size === 0) stopHeartbeat();
  };
  return {
    track() {
      activeStreams += 1;
      if (activeStreams === 1) writeToAll(stateFrame(true));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeStreams -= 1;
        if (activeStreams === 0) writeToAll(stateFrame(false));
      };
    },
    subscribe(res) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive"
      });
      subscribers.add(res);
      res.write(stateFrame(activeStreams > 0));
      res.on("close", () => drop(res));
      res.on("error", () => drop(res));
      if (heartbeat === null) {
        heartbeat = setInterval(() => writeToAll(": ping\n\n"), HEARTBEAT_MS);
      }
    },
    dispose() {
      stopHeartbeat();
      for (const res of subscribers) {
        if (!res.writableEnded && !res.destroyed) res.end();
      }
      subscribers.clear();
    }
  };
}
function proxyRequest(target, staticTarget, agent, proxyOrigin, activity, req, res) {
  const requested = resolveUpstreamUrl(req.url, target, staticTarget);
  if (requested === null) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "invalid request target" }));
    return;
  }
  const upstreamUrl = requested.url;
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === void 0) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower.startsWith("sec-fetch-")) continue;
    if (lower === "x-forwarded-for" || lower === "x-forwarded-host" || lower === "x-forwarded-proto" || lower === "forwarded") continue;
    if (lower === "host") continue;
    if (lower === "origin") {
      headers["origin"] = upstreamUrl.origin;
      continue;
    }
    if (lower === "cookie") {
      if (requested.isCdn) continue;
      const kept = withoutDshAuthCookies(String(value));
      if (kept !== "") headers[key] = kept;
      continue;
    }
    if (lower === "referer") {
      headers["referer"] = String(value).startsWith(proxyOrigin) ? target.origin + String(value).slice(proxyOrigin.length) : target.origin + "/";
      continue;
    }
    headers[key] = value;
  }
  headers["host"] = upstreamUrl.host;
  const wantsHtml = String(req.headers["accept"] ?? "").includes("text/html");
  if (wantsHtml || requested.isCdn) headers["accept-encoding"] = "identity";
  const upstream = upstreamRequest(upstreamUrl, { method: req.method, headers, timeout: 0 }, agent, (up) => {
    const contentType = String(up.headers["content-type"] ?? "");
    const release = contentType.startsWith("text/event-stream") ? activity.track() : null;
    if (release !== null) {
      up.on("end", release);
      res.on("close", release);
    }
    up.on("error", (error) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "upstream stream error" }));
        return;
      }
      res.destroy(error);
    });
    const outHeaders = {};
    for (const [key, value] of Object.entries(up.headers)) {
      if (value === void 0) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
      if (lower === "location") {
        outHeaders["location"] = rewriteLocation(Array.isArray(value) ? value[0] : String(value), target, proxyOrigin);
        continue;
      }
      if (lower === "set-cookie") {
        const list = Array.isArray(value) ? value : [String(value)];
        outHeaders["set-cookie"] = list.map(rewriteSetCookie);
        continue;
      }
      outHeaders[key] = value;
    }
    outHeaders["content-security-policy"] = FRAME_ANCESTORS;
    const contentEncoding = String(up.headers["content-encoding"] ?? "identity");
    const isHtml = contentType.startsWith("text/html");
    const rewriteBody = isHtml || requested.isCdn && isRewritableText(contentType);
    if (rewriteBody && (contentEncoding === "identity" || contentEncoding === "") && up.statusCode === 200 && req.method !== "HEAD") {
      delete outHeaders["content-length"];
      delete outHeaders["etag"];
      const chunks = [];
      up.on("data", (chunk) => chunks.push(chunk));
      up.on("end", () => {
        const source = Buffer.concat(chunks).toString("utf8");
        const rewritten = isHtml ? rewriteShellHtml(source, proxyOrigin, staticTarget) : rewriteStaticOrigin(source, proxyOrigin, staticTarget);
        const body = Buffer.from(rewritten, "utf8");
        outHeaders["content-length"] = String(body.byteLength);
        res.writeHead(up.statusCode ?? 502, outHeaders);
        res.end(body);
      });
      return;
    }
    res.writeHead(up.statusCode ?? 502, outHeaders);
    up.pipe(res);
  });
  upstream.on("error", (error) => {
    if (res.destroyed) return;
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    }
    res.end(JSON.stringify({ error: `upstream error: ${error.message}` }));
  });
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}
function rawHead(status, message, rawHeaders) {
  const lines = [`HTTP/1.1 ${status} ${message}`];
  for (let i = 0; i < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  return `${lines.join("\r\n")}\r
\r
`;
}
function forwardUpgrade(target, staticTarget, proxyOrigin, req, socket, head) {
  const requested = resolveUpstreamUrl(req.url, target, staticTarget);
  if (requested === null) {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  const upstreamUrl = requested.url;
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === void 0) continue;
    const lower = key.toLowerCase();
    if (lower === "host") continue;
    if (lower.startsWith("sec-fetch-")) continue;
    if (lower === "x-forwarded-for" || lower === "x-forwarded-host" || lower === "x-forwarded-proto" || lower === "forwarded") continue;
    if (lower === "origin") {
      headers["origin"] = upstreamUrl.origin;
      continue;
    }
    if (lower === "cookie") {
      if (requested.isCdn) continue;
      const kept = withoutDshAuthCookies(String(value));
      if (kept !== "") headers[key] = kept;
      continue;
    }
    if (lower === "referer") {
      headers["referer"] = String(value).startsWith(proxyOrigin) ? target.origin + String(value).slice(proxyOrigin.length) : target.origin + "/";
      continue;
    }
    headers[key] = value;
  }
  headers["host"] = upstreamUrl.host;
  headers["connection"] = "Upgrade";
  headers["upgrade"] = "websocket";
  const transport = upstreamUrl.protocol === "http:" ? http : https;
  const upstream = transport.request({
    protocol: upstreamUrl.protocol,
    hostname: upstreamUrl.hostname,
    port: upstreamUrl.port === "" ? void 0 : Number(upstreamUrl.port),
    path: upstreamUrl.pathname + upstreamUrl.search,
    method: req.method ?? "GET",
    headers,
    agent: false
  });
  upstream.on("upgrade", (upRes, upSocket, upHead) => {
    socket.write(rawHead(upRes.statusCode ?? 101, upRes.statusMessage ?? "Switching Protocols", upRes.rawHeaders));
    if (upHead.byteLength > 0) socket.write(upHead);
    if (head.byteLength > 0) upSocket.write(head);
    socket.pipe(upSocket);
    upSocket.pipe(socket);
    const destroy = () => {
      socket.destroy();
      upSocket.destroy();
    };
    socket.on("close", destroy);
    upSocket.on("close", destroy);
    socket.on("error", destroy);
    upSocket.on("error", destroy);
  });
  upstream.on("response", (upRes) => {
    socket.write(rawHead(upRes.statusCode ?? 502, upRes.statusMessage ?? "Bad Gateway", upRes.rawHeaders));
    upRes.pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  upstream.end();
}
async function startProxy(config, log) {
  const target = new URL(config.target ?? DEFAULT_TARGET);
  const staticTarget = new URL(config.staticTarget ?? DEFAULT_STATIC_TARGET);
  if (target.protocol !== "http:" && target.protocol !== "https:" || staticTarget.protocol !== "http:" && staticTarget.protocol !== "https:") {
    throw new Error(`DeepSeek 代理只支持 http/https 目标，收到 ${target.protocol} / ${staticTarget.protocol}`);
  }
  const agent = createUpstreamAgent(target.protocol);
  const activity = createActivityHub();
  let server = null;
  let origin = "";
  const listen = (port) => new Promise((resolve, reject) => {
    const candidate = http.createServer();
    candidate.timeout = 0;
    candidate.requestTimeout = 0;
    candidate.headersTimeout = 6e4;
    candidate.on("error", reject);
    candidate.listen(port, "127.0.0.1", () => {
      candidate.removeListener("error", reject);
      server = candidate;
      resolve(candidate.address().port);
    });
  });
  let boundPort;
  try {
    boundPort = await listen(config.port ?? DEFAULT_PORT);
  } catch {
    boundPort = await listen(0);
    log(`[deepseek-chat] 端口 ${config.port ?? DEFAULT_PORT} 被占用，代理改用 ${boundPort}`);
  }
  origin = `http://127.0.0.1:${boundPort}`;
  server.on("connection", (socket) => socket.setNoDelay(true));
  server.on("request", (req, res) => {
    try {
      proxyRequest(target, staticTarget, agent, origin, activity, req, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  server.on("upgrade", (req, socket, head) => {
    try {
      forwardUpgrade(target, staticTarget, origin, req, socket, head);
    } catch {
      socket.destroy();
    }
  });
  log(`[deepseek-chat] DeepSeek 网页版代理已启动：${origin} -> ${target.origin}`);
  return { server, agent, origin, activity };
}
async function apply(ctx, config = {}) {
  const log = (msg) => ctx.logger?.info(msg);
  const { server, agent, origin, activity } = await startProxy(config, log);
  ctx.effect(() => () => {
    activity.dispose();
    server.close();
    server.closeAllConnections?.();
    agent.destroy();
  }, "deepseek-chat: upstream proxy");
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: "/dsh-deepseek-chat",
    handler: (req, res) => {
      const pathname = (req.url ?? "").split("?", 1)[0];
      if (req.method === "GET" && (pathname === "/dsh-deepseek-chat" || pathname === "/dsh-deepseek-chat/" || pathname === "/dsh-deepseek-chat/config")) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ url: origin + "/", target: config.target ?? DEFAULT_TARGET }));
        return;
      }
      if (req.method === "GET" && pathname === "/dsh-deepseek-chat/activity") {
        activity.subscribe(res);
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not found" }));
    }
  }), "deepseek-chat: config route");
}
export {
  apply,
  createActivityHub,
  inject,
  name
};
