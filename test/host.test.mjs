/**
 * lib/index.js（Host 侧）行为测试。
 *
 * 用本地 http 服务当 chat.deepseek.com 的替身：配置 target 指过去、代理端口取
 * 0，再像浏览器那样请求代理。验证跨站拒绝、响应头剥离与重写、shell HTML 改写，
 * 以及上游中途断开不会冒成未捕获异常。
 */
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, createActivityHub } from '../lib/index.js'

/** 请求代理，收集完整响应；不跟随重定向。 */
function request(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

/** 假 cordis ctx：收下 webServer 路由与 effect 的 disposer。 */
function makeContext() {
  const routes = []
  const disposers = []
  const registered = new Set()
  let unregistered = 0
  return {
    routes,
    disposers,
    unregistered: () => unregistered,
    hasRoute: (path) => registered.has(path),
    webServer: {
      // 与真实 WebServer 同语义：重复 (kind,path) 抛错，register 返回注销函数。
      register: (route) => {
        if (registered.has(route.path)) throw new Error(`webserver: duplicate route "${route.path}"`)
        registered.add(route.path)
        routes.push(route)
        return () => { registered.delete(route.path); unregistered += 1 }
      },
    },
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    logger: { info() {}, warn() {}, error() {} },
  }
}

/** 调一次 webServer 路由处理器，返回 { status, headers, body }。 */
function invokeRoute(handler, reqLike) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const headers = {}
    let status = 0
    const res = {
      writeHead(code, values) { status = code; Object.assign(headers, values ?? {}) },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.from(chunk))
        resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') })
      },
    }
    try {
      handler(reqLike, res)
    } catch (error) {
      reject(error)
    }
  })
}

/** 起上游替身（及可选的静态资源替身）+ 插件，返回代理 origin 与关闭钩子。 */
async function start(upstreamHandler, { staticHandler = null } = {}) {
  let hits = 0
  const upstream = http.createServer((req, res) => {
    hits += 1
    upstreamHandler(req, res)
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  const targetOrigin = `http://127.0.0.1:${upstreamPort}`
  let staticOrigin = ''
  let staticHits = 0
  let staticServer = null
  if (staticHandler !== null) {
    staticServer = http.createServer((req, res) => {
      staticHits += 1
      staticHandler(req, res)
    })
    await new Promise((resolve) => staticServer.listen(0, '127.0.0.1', resolve))
    staticOrigin = `http://127.0.0.1:${staticServer.address().port}`
  }

  const ctx = makeContext()
  await apply(ctx, { port: 0, target: targetOrigin, ...(staticOrigin === '' ? {} : { staticTarget: staticOrigin }) })

  const route = ctx.routes.find((entry) => entry.path === '/dsh-deepseek-chat')
  const config = await invokeRoute(route.handler, { method: 'GET', url: '/dsh-deepseek-chat/config', headers: {} })
  const origin = JSON.parse(config.body).url.replace(/\/$/, '')

  // dsh webServer 替身：真实 http 服务，把请求交给插件注册的 prefix 路由。
  const web = http.createServer((req, res) => route.handler(req, res))
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve))
  const webOrigin = `http://127.0.0.1:${web.address().port}`

  return {
    origin,
    targetOrigin,
    staticOrigin,
    webOrigin,
    hits: () => hits,
    staticHits: () => staticHits,
    async close() {
      for (const dispose of ctx.disposers.splice(0).reverse()) await dispose()
      web.closeAllConnections()
      await new Promise((resolve) => web.close(resolve))
      upstream.closeAllConnections()
      await new Promise((resolve) => upstream.close(resolve))
      if (staticServer !== null) {
        staticServer.closeAllConnections()
        await new Promise((resolve) => staticServer.close(resolve))
      }
    },
  }
}

/** 轮询直到 check() 为真；超时抛错，避免测试静默卡住。 */
function waitUntil(check, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const poll = () => {
      if (check()) {
        resolve()
        return
      }
      if (Date.now() - startedAt > timeout) {
        reject(new Error('等待超时'))
        return
      }
      setTimeout(poll, 5)
    }
    poll()
  })
}

/** 从 SSE 文本里取出 data 帧的 streaming 序列。 */
function streamingStates(text) {
  return [...text.matchAll(/data: (\{[^}]*\})\n\n/g)].map((match) => JSON.parse(match[1]).streaming)
}

/** 打开 SSE 连接：收集文本分片，连接结束或被销毁时置 ended。 */
function sseConnect(url) {
  return new Promise((resolve, reject) => {
    let settled = false
    const req = http.request(url, { method: 'GET', headers: { accept: 'text/event-stream' } }, (res) => {
      settled = true
      res.setEncoding('utf8')
      const sse = {
        status: res.statusCode,
        headers: res.headers,
        text: '',
        ended: false,
        req,
        res,
        states() {
          return streamingStates(sse.text)
        },
      }
      res.on('data', (chunk) => { sse.text += chunk })
      res.on('end', () => { sse.ended = true })
      res.on('close', () => { sse.ended = true })
      res.on('error', () => { sse.ended = true })
      resolve(sse)
    })
    req.on('error', (error) => {
      if (!settled) reject(error)
    })
    req.end()
  })
}

/** 假 ServerResponse：记录响应头与写入分片，可手动触发 close。 */
function fakeResponse() {
  const listeners = new Map()
  const res = {
    head: null,
    writes: [],
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers) {
      res.head = { code, headers }
    },
    write(chunk) {
      res.writes.push(String(chunk))
      return true
    },
    end(chunk) {
      if (chunk !== undefined) res.writes.push(String(chunk))
      res.writableEnded = true
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return res
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    },
  }
  return res
}

test('CSP 只允许本机页面嵌入：外部站点无法把代理塞进 iframe', async () => {
  const s = await start((_req, res) => { res.writeHead(200); res.end('ok') })
  try {
    const r = await request(s.origin + '/')
    const csp = r.headers['content-security-policy']
    assert.match(csp, /frame-ancestors/)
    assert.match(csp, /http:\/\/127\.0\.0\.1:\*/)
    assert.match(csp, /http:\/\/localhost:\*/)
    assert.match(csp, /dsh-app:/, 'DSH desktop 的 dsh-app:// 渲染页必须能嵌入')
    assert.doesNotMatch(csp, /frame-ancestors 'none'/, '上游那条禁止嵌入的 CSP 不能残留')
  } finally {
    await s.close()
  }
})

test('同站请求被转发，Host / Origin / Referer 改写成上游', async () => {
  let seen
  const s = await start((req, res) => {
    seen = req.headers
    res.writeHead(200)
    res.end('ok')
  })
  try {
    const r = await request(s.origin + '/api/v0/x?y=1', {
      'sec-fetch-site': 'same-site',
      origin: s.origin,
      referer: s.origin + '/chat',
    })
    assert.equal(r.status, 200)
    assert.equal(r.body, 'ok')
    assert.equal(seen.host, new URL(s.targetOrigin).host)
    assert.equal(seen.origin, s.targetOrigin)
    assert.equal(seen.referer, s.targetOrigin + '/chat')
    assert.equal(seen['sec-fetch-site'], undefined, 'sec-fetch-* 不透传给上游')
    assert.equal(s.hits(), 1)
  } finally {
    await s.close()
  }
})

test('响应头：剥离 CSP / XFO / HSTS / COOP，重写 Location 与 Set-Cookie', async () => {
  const s = await start((_req, res) => {
    res.writeHead(302, {
      location: s.targetOrigin + '/next',
      'content-security-policy': "frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      'strict-transport-security': 'max-age=31536000',
      'cross-origin-opener-policy': 'same-origin',
      'set-cookie': ['sid=1; Domain=.deepseek.com; Secure; HttpOnly; Path=/; Partitioned'],
    })
    res.end()
  })
  try {
    const r = await request(s.origin + '/')
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, s.origin + '/next')
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'self'/, '换成只允许本机嵌入的 CSP')
    assert.doesNotMatch(r.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.equal(r.headers['x-frame-options'], undefined)
    assert.equal(r.headers['strict-transport-security'], undefined)
    assert.equal(r.headers['cross-origin-opener-policy'], undefined)
    assert.deepEqual(r.headers['set-cookie'], ['sid=1; HttpOnly; Path=/'])
  } finally {
    await s.close()
  }
})

test('shell HTML 去掉 crossorigin / integrity，content-length 重算', async () => {
  const html = '<html><script crossorigin integrity="sha384-x" src="/a.js"></script></html>'
  const s = await start((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  try {
    const r = await request(s.origin + '/', { accept: 'text/html' })
    assert.equal(r.status, 200)
    assert.doesNotMatch(r.body, /crossorigin|integrity/, '去掉 crossorigin / integrity')
    assert.match(r.body, /<script src="\/a\.js"><\/script><\/html>$/)
    assert.match(r.body, /^<script>\(function\(\)\{if\(location\.protocol!=="http:"\)return/, '垫片在最前面注入')
    assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.body))
  } finally {
    await s.close()
  }
})

test('shell HTML 与 CDN 文本里的静态资源引用都改成同源代理路径', async () => {
  let staticOrigin = ''
  const seenStaticHosts = []
  const s = await start((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<html><head><link rel="stylesheet" href="${staticOrigin}/chat/static/app.css"></head>`
      + `<body><script src="//${new URL(staticOrigin).host}/chat/static/app.js"></script></body></html>`)
  }, {
    staticHandler: (req, res) => {
      seenStaticHosts.push(req.headers.host)
      if (req.url === '/chat/static/app.css') {
        res.writeHead(200, { 'content-type': 'text/css' })
        res.end(`@font-face{src:url(//${new URL(staticOrigin).host}/chat/static/f.woff2)}`)
        return
      }
      if (req.url === '/chat/static/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' })
        res.end(`var p="https://${new URL(staticOrigin).host}/chat/";`)
        return
      }
      res.writeHead(404)
      res.end()
    },
  })
  staticOrigin = s.staticOrigin
  try {
    const page = await request(s.origin + '/', { accept: 'text/html' })
    assert.equal(page.status, 200)
    assert.ok(page.body.includes(`${s.origin}/__dshdc_cdn/chat/static/app.css`), '绝对 URL 指向本地 CDN 路径')
    assert.ok(page.body.includes(`src="${s.origin}/__dshdc_cdn/chat/static/app.js"`), '协议相对 URL 也指向本地 CDN 路径')
    assert.equal(page.body.includes(new URL(s.staticOrigin).host), false, '原始 CDN host 不再出现')

    const css = await request(s.origin + '/__dshdc_cdn/chat/static/app.css')
    assert.equal(css.status, 200)
    assert.equal(css.body, `@font-face{src:url(${s.origin}/__dshdc_cdn/chat/static/f.woff2)}`, 'CSS 里的字体 URL 同源化')
    assert.equal(Number(css.headers['content-length']), Buffer.byteLength(css.body), '改写后重算 content-length')

    const js = await request(s.origin + '/__dshdc_cdn/chat/static/app.js')
    assert.equal(js.body, `var p="${s.origin}/__dshdc_cdn/chat/";`, 'JS 的 publicPath 同源化')
    assert.equal(s.staticHits(), 2, '两个静态文本请求都交给了静态资源上游')
    assert.deepEqual(seenStaticHosts, [new URL(s.staticOrigin).host, new URL(s.staticOrigin).host], '静态请求的 Host 是静态资源 origin')
  } finally {
    await s.close()
  }
})

test('转发只保留 DeepSeek cookie；静态资源请求不带 cookie', async () => {
  let mainCookie
  let staticCookie = 'unset'
  const s = await start((req, res) => {
    mainCookie = req.headers.cookie
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  }, {
    staticHandler: (req, res) => {
      staticCookie = req.headers.cookie
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end('ok')
    },
  })
  try {
    await request(s.origin + '/api/v0/users', {
      cookie: 'dsh-auth-AAAA=secret; ds_session_id=abc; theme=dark',
    })
    assert.equal(mainCookie, 'ds_session_id=abc; theme=dark', 'DSH 会话 cookie 不随请求转发给 chat.deepseek.com')
    await request(s.origin + '/__dshdc_cdn/chat/x.js', {
      cookie: 'dsh-auth-AAAA=secret; ds_session_id=abc',
    })
    assert.equal(staticCookie, undefined, '静态资源请求不需要 cookie')
    assert.equal(s.staticHits(), 1)
  } finally {
    await s.close()
  }
})

test('拒绝 //host、绝对形式与越出静态 origin 的请求目标', async () => {
  const s = await start((_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  try {
    const protocolRelative = await request(s.origin + '//example.com/x')
    assert.equal(protocolRelative.status, 400)
    const escapedCdn = await request(s.origin + '/__dshdc_cdn//example.com/x')
    assert.equal(escapedCdn.status, 400)
    const absolute = await new Promise((resolve, reject) => {
      const url = new URL(s.origin)
      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: 'http://example.com/x',
        method: 'GET',
      }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(absolute, 400)
    assert.equal(s.hits(), 0, '非法请求目标不会转发到上游')
  } finally {
    await s.close()
  }
})

test('上游中途断开：响应以网络错误结束，不会变成未捕获异常', async () => {
  const s = await start((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '1000' })
    res.write('partial')
    setTimeout(() => res.destroy(), 20)
  })
  try {
    await assert.rejects(request(s.origin + '/'), '客户端应看到连接被中断')
    // 未捕获的 IncomingMessage 'error' 会打崩进程；留一点时间给它冒出来。
    await new Promise((resolve) => setTimeout(resolve, 100))
  } finally {
    await s.close()
  }
})

test('/activity 立即回一帧当前状态，带 SSE 响应头', async () => {
  const s = await start((_req, res) => { res.writeHead(200); res.end('ok') })
  const sse = await sseConnect(s.webOrigin + '/dsh-deepseek-chat/activity')
  try {
    assert.equal(sse.status, 200)
    assert.equal(sse.headers['content-type'], 'text/event-stream; charset=utf-8')
    assert.equal(sse.headers['cache-control'], 'no-store')
    assert.equal(sse.headers.connection, 'keep-alive')
    await waitUntil(() => sse.states().length === 1)
    assert.deepEqual(sse.states(), [false])
    assert.equal(sse.text, 'data: {"streaming":false}\n\n')
  } finally {
    sse.req.destroy()
    await s.close()
  }
})

test('上游 SSE 流打开与结束驱动 streaming 状态', async () => {
  let upstream
  const s = await start((_req, res) => {
    upstream = res
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    res.write('data: first\n\n')
  })
  const sse = await sseConnect(s.webOrigin + '/dsh-deepseek-chat/activity')
  try {
    await waitUntil(() => sse.states().length === 1)
    const pending = request(s.origin + '/api/chat')
    await waitUntil(() => sse.states().includes(true))
    upstream.end('data: [DONE]\n\n')
    await pending
    await waitUntil(() => sse.states().length >= 3)
    assert.deepEqual(sse.states(), [false, true, false])
  } finally {
    sse.req.destroy()
    await s.close()
  }
})

test('普通 JSON 响应不会进入生成中状态', async () => {
  const s = await start((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{"ok":true}')
  })
  const sse = await sseConnect(s.webOrigin + '/dsh-deepseek-chat/activity')
  try {
    await waitUntil(() => sse.states().length === 1)
    const r = await request(s.origin + '/api/v0/users')
    assert.equal(r.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(sse.states(), [false])
    assert.equal(s.hits(), 1)
  } finally {
    sse.req.destroy()
    await s.close()
  }
})

test('dispose 结束 /activity 连接', async () => {
  const s = await start((_req, res) => { res.writeHead(200); res.end('ok') })
  const sse = await sseConnect(s.webOrigin + '/dsh-deepseek-chat/activity')
  try {
    await waitUntil(() => sse.states().length === 1)
    await s.close()
    await waitUntil(() => sse.ended)
  } finally {
    sse.req.destroy()
  }
})

test('活动中枢：订阅即写头与首帧，0→1 与 1→0 才广播', () => {
  const hub = createActivityHub()
  const res = fakeResponse()
  try {
    hub.subscribe(res)
    assert.deepEqual(res.head, {
      code: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      },
    })
    assert.deepEqual(streamingStates(res.writes.join('')), [false])

    const first = hub.track()
    const second = hub.track()
    assert.deepEqual(streamingStates(res.writes.join('')), [false, true])

    first()
    assert.deepEqual(streamingStates(res.writes.join('')), [false, true])
    second()
    assert.deepEqual(streamingStates(res.writes.join('')), [false, true, false])
  } finally {
    hub.dispose()
  }
})

test('每条流的 release 只减一次计数', () => {
  const hub = createActivityHub()
  const res = fakeResponse()
  try {
    hub.subscribe(res)
    const release = hub.track()
    release()
    release()
    assert.deepEqual(streamingStates(res.writes.join('')), [false, true, false])
    const later = hub.track()
    later()
    assert.deepEqual(streamingStates(res.writes.join('')), [false, true, false, true, false])
  } finally {
    hub.dispose()
  }
})

test('订阅者断开后移除，不再接收广播', () => {
  const hub = createActivityHub()
  const gone = fakeResponse()
  try {
    hub.subscribe(gone)
    gone.emit('close')
    const before = gone.writes.length
    const release = hub.track()
    release()
    assert.equal(gone.writes.length, before)

    const live = fakeResponse()
    hub.subscribe(live)
    assert.deepEqual(streamingStates(live.writes.join('')), [false])
  } finally {
    hub.dispose()
  }
})

test('心跳每 15s 一帧，dispose 后停止并结束响应', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const hub = createActivityHub()
  const res = fakeResponse()
  try {
    hub.subscribe(res)
    t.mock.timers.tick(14_999)
    assert.equal(res.writes.filter((chunk) => chunk === ': ping\n\n').length, 0)
    t.mock.timers.tick(1)
    assert.equal(res.writes.filter((chunk) => chunk === ': ping\n\n').length, 1)
  } finally {
    hub.dispose()
  }
  assert.equal(res.writableEnded, true)
  t.mock.timers.tick(30_000)
  assert.equal(res.writes.filter((chunk) => chunk === ': ping\n\n').length, 1)
})

test('卸载时注销 webServer 路由：路由表不残留', async () => {
  const upstream = http.createServer((_req, res) => { res.writeHead(200); res.end('ok') })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const ctx = makeContext()
  try {
    await apply(ctx, { port: 0, target: `http://127.0.0.1:${upstream.address().port}` })
    assert.equal(ctx.hasRoute('/dsh-deepseek-chat'), true, '装配后路由已注册')

    for (const dispose of ctx.disposers.splice(0).reverse()) await dispose()

    assert.equal(ctx.hasRoute('/dsh-deepseek-chat'), false, '卸载后路由已移除')
    assert.equal(ctx.unregistered(), 1, 'register 返回的注销函数被执行')
  } finally {
    upstream.closeAllConnections()
    await new Promise((resolve) => upstream.close(resolve))
  }
})

test('WebSocket 升级转发到上游：改写 Host/Origin，双向透传', async () => {
  const seen = []
  const sockets = new Set()
  const upstream = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  upstream.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  upstream.on('upgrade', (req, socket) => {
    seen.push(req.headers)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (chunk) => socket.write(chunk))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port

  const ctx = makeContext()
  await apply(ctx, { port: 0, target: `http://127.0.0.1:${upstreamPort}` })
  const route = ctx.routes.find((entry) => entry.path === '/dsh-deepseek-chat')
  const config = await invokeRoute(route.handler, { method: 'GET', url: '/dsh-deepseek-chat/config', headers: {} })
  const origin = new URL(JSON.parse(config.body).url)

  const socket = net.connect(Number(origin.port), '127.0.0.1')
  const chunks = []
  socket.on('data', (chunk) => chunks.push(chunk))
  await new Promise((resolve) => socket.once('connect', resolve))
  socket.write([
    'GET /api/v0/chat/tts/?ticket=abc&format=pcm HTTP/1.1',
    `Host: ${origin.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    `Origin: ${origin.origin}`,
    'Cookie: dsh-auth-AAAA=secret; ds_session_id=abc',
    '',
    '',
  ].join('\r\n'))

  await waitUntil(() => Buffer.concat(chunks).includes('\r\n\r\n'))
  assert.match(Buffer.concat(chunks).toString('utf8'), /^HTTP\/1\.1 101 /)
  assert.equal(seen.length, 1, '上游收到升级请求')
  assert.equal(seen[0].host, `127.0.0.1:${upstreamPort}`, 'Host 改写成上游')
  assert.equal(seen[0].origin, `http://127.0.0.1:${upstreamPort}`, 'Origin 改写成上游')
  assert.equal(seen[0]['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==')
  assert.equal(seen[0].upgrade, 'websocket')
  assert.equal(seen[0].cookie, 'ds_session_id=abc', '升级请求同样不带 DSH 会话 cookie')

  chunks.length = 0
  socket.write('ping')
  await waitUntil(() => Buffer.concat(chunks).toString('utf8').includes('ping'))
  socket.destroy()

  for (const dispose of ctx.disposers.splice(0).reverse()) await dispose()
  // 升级后的 socket 不归 closeAllConnections 管，显式销毁，否则 close 回调永远不触发。
  for (const socket of sockets) socket.destroy()
  upstream.closeAllConnections()
  await new Promise((resolve) => upstream.close(resolve))
})

test('shell HTML 在 head 最前面注入 WebSocket 协议垫片', async () => {
  const s = await start((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><title>DeepSeek</title><script src="/a.js"></script></head><body></body></html>')
  })
  try {
    const r = await request(s.origin + '/')
    const shim = r.body.indexOf('location.protocol')
    const title = r.body.indexOf('<title>')
    assert.ok(shim > 0, '注入了垫片')
    assert.ok(shim < title, '垫片必须先于应用脚本执行')
    assert.match(r.body, /wss:\/\/"\+location\.host/, '同源 wss 改写成 ws')
    assert.match(r.body, /window\.parent\.postMessage/, '注入 iframe 键盘桥')
    assert.match(r.body, /event\.code==="KeyJ"/, '桥接 Cmd/Ctrl+Alt+J')
    assert.ok(r.body.indexOf('window.parent.postMessage') < title, '键盘桥也先于应用脚本执行')
    assert.equal(r.headers['content-length'], String(Buffer.byteLength(r.body)))
  } finally {
    await s.close()
  }
})
