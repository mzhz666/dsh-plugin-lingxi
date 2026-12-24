/**
 * 极简 WebSocket **客户端**（RFC 6455 子集），只依赖 `node:tls` / `node:net`。
 *
 * ## 为什么不用全局 `WebSocket` 或 `ws` 包
 *
 * 灵犀云端专家流（`/api/aioffice/v1/cowork/sessions/{sid}/sandbox/completions/ws`）
 * 要求握手时带 `Cookie` 等自定义请求头。插件要跑在 DSH 宿主里，宿主内嵌的
 * Node 是否支持 `new WebSocket(url, { headers })` 不确定；而 `ws` 包不是本插件
 * 的依赖（只有桌面 profile 里碰巧装着）。自己用 `node:tls` 写一个最小实现，
 * 不引入任何第三方依赖，Node 22+ 都能跑。
 *
 * ## 支持范围（够用就好，不是通用库）
 *
 * - 只做客户端；`ws:` / `wss:` 均可（测试用 `ws:` 起本地假服务端）
 * - 握手校验 `101` 与 `Sec-WebSocket-Accept`
 * - 帧：文本 / 二进制 / 分片续传 / ping→pong / close
 * - 发送的帧一律按规范加掩码
 * - 失败通过 `onError` / `onClose` 回调通知，不抛到事件循环外
 *
 * @module ws-lite
 */

import net from 'node:net'
import tls from 'node:tls'
import { createHash, randomBytes } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/**
 * 连一个 WebSocket 地址。
 *
 * @param {string} rawUrl  `ws://host:port/path` 或 `wss://host/path`
 * @param {object} [opts]
 * @param {Record<string,string>} [opts.headers]  附加握手头（Cookie、User-Agent、Origin…）
 * @param {number} [opts.timeoutMs]               握手超时（默认 20s）
 * @param {() => void} [opts.onOpen]
 * @param {(text: string) => void} [opts.onMessage]   收到的文本消息（分片自动拼好）
 * @param {(code: number, reason: string) => void} [opts.onClose]
 * @param {(err: Error) => void} [opts.onError]
 * @returns {{send:(text:string)=>void, close:()=>void, destroy:()=>void}}
 */
export function connectWebSocket(rawUrl, opts = {}) {
  const u = new URL(rawUrl)
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error(`不支持的 WebSocket 协议：${u.protocol}`)
  const secure = u.protocol === 'wss:'
  const host = u.hostname
  const port = Number(u.port || (secure ? 443 : 80))
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 20_000
  const extraHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : {}
  const key = randomBytes(16).toString('base64')

  const socket = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port })
  socket.setNoDelay?.(true)

  let upgraded = false
  let closed = false
  let errorEmitted = false
  let lastCode = 1006
  let lastReason = ''
  let buffer = Buffer.alloc(0)
  let fragments = []
  let fragmentOpcode = 0

  const handshakeTimer = setTimeout(() => {
    emitError(new Error('WebSocket 握手超时'))
    try {
      socket.destroy()
    } catch {
      /* ignore */
    }
  }, timeoutMs)
  handshakeTimer.unref?.()

  function emitError(err) {
    if (errorEmitted || closed) return
    errorEmitted = true
    try {
      opts.onError?.(err instanceof Error ? err : new Error(String(err)))
    } catch {
      /* 回调自己抛错不影响收尾 */
    }
  }

  function finish(code, reason) {
    if (closed) return
    closed = true
    clearTimeout(handshakeTimer)
    try {
      opts.onClose?.(code, reason)
    } catch {
      /* ignore */
    }
  }

  function sendFrame(opcode, payload) {
    const len = payload.length
    let header
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len])
    } else if (len < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    const mask = randomBytes(4)
    const masked = Buffer.allocUnsafe(len)
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3]
    socket.write(Buffer.concat([header, mask, masked]))
  }

  function deliver(opcode, payload) {
    if (opcode === 0x1 || opcode === 0x2) {
      try {
        opts.onMessage?.(payload.toString('utf8'))
      } catch {
        /* 回调抛错不影响后续帧 */
      }
    }
  }

  function handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x0: {
        // continuation
        fragments.push(payload)
        if (fin) {
          const data = Buffer.concat(fragments)
          const op = fragmentOpcode
          fragments = []
          fragmentOpcode = 0
          deliver(op, data)
        }
        break
      }
      case 0x1:
      case 0x2: {
        if (fin) deliver(opcode, payload)
        else {
          fragmentOpcode = opcode
          fragments = [payload]
        }
        break
      }
      case 0x8: {
        // close
        let code = 1005
        let reason = ''
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0)
          reason = payload.subarray(2).toString('utf8')
        }
        try {
          sendFrame(0x8, Buffer.from([(code >> 8) & 0xff, code & 0xff]))
        } catch {
          /* ignore */
        }
        lastCode = code
        lastReason = reason
        socket.end()
        finish(code, reason)
        break
      }
      case 0x9: {
        // ping → pong（带同一 payload）
        try {
          sendFrame(0xa, payload)
        } catch {
          /* ignore */
        }
        break
      }
      case 0xa:
        break
      default:
        break
    }
  }

  function parseFrames() {
    while (!closed) {
      if (buffer.length < 2) return
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (buffer.length < offset + 2) return
        len = buffer.readUInt16BE(offset)
        offset += 2
      } else if (len === 127) {
        if (buffer.length < offset + 8) return
        const big = buffer.readBigUInt64BE(offset)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          emitError(new Error('WebSocket 帧过长'))
          try {
            socket.destroy()
          } catch {
            /* ignore */
          }
          return
        }
        len = Number(big)
        offset += 8
      }
      let maskKey = null
      if (masked) {
        if (buffer.length < offset + 4) return
        maskKey = buffer.subarray(offset, offset + 4)
        offset += 4
      }
      if (buffer.length < offset + len) return
      let payload = buffer.subarray(offset, offset + len)
      if (masked) {
        const copy = Buffer.from(payload)
        for (let i = 0; i < copy.length; i++) copy[i] ^= maskKey[i & 3]
        payload = copy
      }
      buffer = buffer.subarray(offset + len)
      handleFrame(fin, opcode, payload)
    }
  }

  socket.on(secure ? 'secureConnect' : 'connect', () => {
    const lines = [
      `GET ${u.pathname}${u.search} HTTP/1.1`,
      `Host: ${u.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ]
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v === undefined || v === null) continue
      if (/^(host|upgrade|connection|sec-websocket-key|sec-websocket-version)$/i.test(k)) continue
      lines.push(`${k}: ${v}`)
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n')
  })

  socket.on('data', (chunk) => {
    if (closed) return
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    if (!upgraded) {
      const idx = buffer.indexOf('\r\n\r\n')
      if (idx === -1) return
      const head = buffer.subarray(0, idx).toString('utf8')
      buffer = buffer.subarray(idx + 4)
      const [statusLine, ...headerLines] = head.split('\r\n')
      const headers = {}
      for (const line of headerLines) {
        const p = line.indexOf(':')
        if (p > 0) headers[line.slice(0, p).trim().toLowerCase()] = line.slice(p + 1).trim()
      }
      const expected = createHash('sha1').update(key + WS_GUID).digest('base64')
      if (!/^HTTP\/1\.1 101\b/.test(statusLine) || headers['sec-websocket-accept'] !== expected) {
        emitError(new Error(`WebSocket 握手失败：${statusLine}`))
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
        return
      }
      upgraded = true
      clearTimeout(handshakeTimer)
      try {
        opts.onOpen?.()
      } catch {
        /* ignore */
      }
    }
    parseFrames()
  })

  socket.on('error', (err) => {
    emitError(err instanceof Error ? err : new Error(String(err)))
  })

  socket.on('close', () => {
    finish(lastCode, lastReason)
  })

  return {
    send(text) {
      if (!upgraded || closed) throw new Error('WebSocket 尚未连接或已关闭')
      sendFrame(0x1, Buffer.from(String(text), 'utf8'))
    },
    close() {
      if (socket.destroyed) return
      try {
        sendFrame(0x8, Buffer.from([0x03, 0xe8]))
      } catch {
        /* ignore */
      }
      try {
        socket.end()
      } catch {
        /* ignore */
      }
    },
    destroy() {
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
    },
  }
}
