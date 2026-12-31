/**
 * 通道开关热切换控制器（纯状态机，不依赖 DSH / 网络 / 定时器，便于离线测试）。
 *
 * ## 解决的问题
 *
 * 以前 `httpEnabled` / `rpcEnabled` 只在插件 `apply()` 启动时读取一次：设置页保存开关
 * 只是写进设置文件，必须重启 DSH 才会重新创建客户端、重新注册/发布模型。
 *
 * 现在由本控制器管理「当前在用的客户端实例」：
 *
 * - **启用**：对应通道没有实例时立刻调用注入的 `createHttp` / `createRpc` 创建一个；
 * - **停用**：立刻把当前实例摘掉（新请求不再走它）。若它还有在途请求，**延迟到最后一个
 *   在途请求结束后再释放**，已经开始的回合不会被中途切断；空闲时立即释放；
 * - **在途计数**：调用方在请求开始时 `track(kind, client)` 拿一个幂等的 release 函数，
 *   请求结束（含异常）时调用它。只有「已经不是当前实例」的旧客户端才在归零时释放；
 *   当前实例的计数归零不会释放它；
 * - **停用后马上又启用**：会创建一个新实例；旧实例在途结束后发现已不是当前实例，自行释放。
 *
 * 控制器只负责客户端实例与其生命周期；开关状态本身仍由 `cfgRef.current` 保存，
 * 目录刷新、广播、配置落盘由调用方（lib/index.js）负责。
 *
 * @module dsh-connect-lingxi/channel-hot
 */

/**
 * @param {object} options
 * @param {() => object} options.createHttp 创建 HTTP 通道客户端
 * @param {() => object} options.createRpc  创建 RPC(app-server) 通道客户端
 * @param {(client: object) => void} [options.disposeHttp] 释放 HTTP 客户端（默认调 client.dispose()，退而调 creditMeter.dispose()）
 * @param {(client: object) => void} [options.disposeRpc]  释放 RPC 客户端（默认调 client.dispose()）
 * @param {object} [options.logger]
 */
export function createChannelHotSwitch(options = {}) {
  const logger = options.logger
  const createClient = {
    http: options.createHttp,
    rpc: options.createRpc,
  }
  const disposeClient = {
    http:
      options.disposeHttp ??
      ((client) => {
        if (typeof client?.dispose === 'function') client.dispose()
        else client?.creditMeter?.dispose?.()
      }),
    rpc: options.disposeRpc ?? ((client) => client?.dispose?.()),
  }

  /** 当前通道实例（null = 该通道当前关闭/尚未创建） */
  let http = null
  let rpc = null
  /** 开关快照（最近一次 apply 的值） */
  let flags = { httpEnabled: false, rpcEnabled: false }
  /** 每个客户端实例的在途请求数（Map<client, number>） */
  const inflight = { http: new Map(), rpc: new Map() }

  function currentOf(kind) {
    return kind === 'rpc' ? rpc : http
  }

  /** 已经释放过的实例（避免 disposeAll 之后再调用旧 release 造成重复 dispose） */
  const disposedEver = new WeakSet()

  function safeDispose(kind, client) {
    if (!client || disposedEver.has(client)) return
    disposedEver.add(client)
    try {
      disposeClient[kind]?.(client)
    } catch (e) {
      logger?.warn?.(`dsh-connect-lingxi: 释放 ${kind} 客户端失败 — ${e?.message ?? e}`)
    }
  }

  function countOf(kind, client) {
    return inflight[kind]?.get(client) ?? 0
  }

  /**
   * 结束（或开始）一次在途使用。
   * delta=+1 开始；delta=-1 结束。归零且已不是当前实例 → 释放旧客户端。
   */
  function change(kind, client, delta) {
    if (!client || !inflight[kind]) return
    const map = inflight[kind]
    const next = Math.max(0, (map.get(client) ?? 0) + delta)
    if (next > 0) {
      map.set(client, next)
      return
    }
    map.delete(client)
    if (client !== currentOf(kind)) safeDispose(kind, client)
  }

  /**
   * 标记一次在途请求。返回的 release 幂等，可在 finally 里放心调用。
   *
   * @param {'http'|'rpc'} kind
   * @param {object|null|undefined} client
   * @returns {() => void}
   */
  function track(kind, client) {
    if (!client) return () => {}
    change(kind, client, +1)
    let released = false
    return () => {
      if (released) return
      released = true
      change(kind, client, -1)
    }
  }

  /**
   * 按新的开关状态同步客户端实例。可以重复调用（幂等）。
   *
   * @param {{httpEnabled?: boolean, rpcEnabled?: boolean}} next
   * @returns {{httpEnabled: boolean, rpcEnabled: boolean, httpCreated: boolean, rpcCreated: boolean, httpDisposed: boolean, rpcDisposed: boolean, httpDeferred: boolean, rpcDeferred: boolean}}
   */
  function apply(next = {}) {
    const httpEnabled = next.httpEnabled !== false
    const rpcEnabled = next.rpcEnabled === true
    flags = { httpEnabled, rpcEnabled }
    const result = {
      httpEnabled,
      rpcEnabled,
      httpCreated: false,
      rpcCreated: false,
      httpDisposed: false,
      rpcDisposed: false,
      /** true = 停用了但还有在途请求，等释放后再 dispose */
      httpDeferred: false,
      rpcDeferred: false,
    }

    if (httpEnabled) {
      if (!http) {
        http = createClient.http()
        result.httpCreated = true
      }
    } else if (http) {
      const old = http
      http = null
      if (countOf('http', old) > 0) result.httpDeferred = true
      else {
        safeDispose('http', old)
        result.httpDisposed = true
      }
    }

    if (rpcEnabled) {
      if (!rpc) {
        rpc = createClient.rpc()
        result.rpcCreated = true
      }
    } else if (rpc) {
      const old = rpc
      rpc = null
      if (countOf('rpc', old) > 0) result.rpcDeferred = true
      else {
        safeDispose('rpc', old)
        result.rpcDisposed = true
      }
    }

    return result
  }

  /** 当前 HTTP 客户端（停用时为 null） */
  function currentHttp() {
    return http
  }
  /** 当前 RPC 客户端（停用时为 null） */
  function currentRpc() {
    return rpc
  }
  /** 当前开关快照 */
  function state() {
    return { ...flags, httpClient: http, rpcClient: rpc }
  }
  /** 某个客户端当前在途请求数（测试 / 诊断用） */
  function inFlightOf(kind, client) {
    return countOf(kind, client)
  }

  /** 插件卸载时调用：释放当前实例以及所有仍在在途的旧实例，并清空计数 */
  function disposeAll() {
    const https = new Set([http, ...inflight.http.keys()].filter(Boolean))
    const rpcs = new Set([rpc, ...inflight.rpc.keys()].filter(Boolean))
    http = null
    rpc = null
    inflight.http.clear()
    inflight.rpc.clear()
    for (const c of https) safeDispose('http', c)
    for (const c of rpcs) safeDispose('rpc', c)
  }

  return {
    apply,
    track,
    state,
    http: currentHttp,
    rpc: currentRpc,
    inFlightOf,
    disposeAll,
  }
}
