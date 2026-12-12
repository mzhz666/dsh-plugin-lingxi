/**
 * 灵犀凭据存储（多账号）
 *
 * > **原始实现：[@Simon404Error](https://github.com/Simon404Error)（PR #1）**
 * >
 * > 本文件基于他的 PR #1 修改而来，v4.0.0 采用。主要改动：
 * > - 新增 `note` 字段（用户自定义备注，与自动获取的 `nickname` 分开存）
 * > - `renameAccount` 改为写 `note` 而不是 `nickname`
 * > - 新增 `updateAccountNickname`（只更新昵称，不动 note）
 * >
 * > 原有的存储结构、`__legacy__` 迁移位、按 uid 幂等这些设计都是他的。
 *
 * ## 为什么从「一个对象」改成「账号列表」
 *
 * 3.7.x 及以前，`~/.dsh/lingxi-cred.json` 就是**一份**凭据：
 *
 * ```json
 * { "kso_sid": "…", "wps_sid": "…", "uid": "1000000001", "nickname": "…" }
 * ```
 *
 * 于是扫码登录、导入账号、refresh 脚本三条路都会**覆盖**它 —— 用户想同时
 * 挂着主号和小号轮换着用，只能反复登录/导入，且旧的号直接丢。
 *
 * 新格式（`version: 2`）在同一个文件里存账号数组 + 当前选中项：
 *
 * ```json
 * {
 *   "version": 2,
 *   "activeId": "1000000001",
 *   "accounts": [
 *     { "id": "1000000001", "uid": "1000000001", "kso_sid": "…", "wps_sid": "…",
 *       "nickname": "…", "captured_at": "…", "source": "browser-login", "enabled": true }
 *   ]
 * }
 * ```
 *
 * ## 向后兼容
 *
 * 读到老格式（顶层直接是 `kso_sid`/`wps_sid`/`uid`）时**在内存里**升成新格式，
 * 下一次写入才落成 v2。这样用户升级插件后不用重新登录，也不需要手动迁移 ——
 * 而且万一他想回退旧版本，旧版本读新文件会报「缺少字段」，不会拿着错误的
 * 凭据去发请求。
 *
 * ## 账号 id 用 uid
 *
 * uid 是灵犀侧稳定的数字账号标识，同一个人重复扫码登录只会**覆盖**同一条记录，
 * 不会堆出一串重复账号。不用随机 id 就是图这个幂等性。
 *
 * ## 这个文件只做纯存储
 *
 * 不读进程状态、不发网络请求、不碰 DSH 上下文 —— 所有函数都是
 * `(path, …) => result` 的形式，方便离线单测（见 `test/credential-store.test.mjs`）。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

/** 凭据文件格式版本 */
export const CREDENTIAL_STORE_VERSION = 2

/** 一条账号记录是否具备可用凭据 */
export function isUsableCredentialRecord(record) {
  return (
    !!record &&
    typeof record === 'object' &&
    !Array.isArray(record) &&
    typeof record.kso_sid === 'string' &&
    record.kso_sid !== '' &&
    typeof record.wps_sid === 'string' &&
    record.wps_sid !== '' &&
    String(record.uid ?? '').trim() !== ''
  )
}

/** 空存储 */
export function emptyStore() {
  return { version: CREDENTIAL_STORE_VERSION, activeId: null, accounts: [] }
}

/** 把任意来源的记录归一成存储里的账号项 */
export function normalizeAccountRecord(record, fallbackSource = 'file') {
  const uid = String(record.uid ?? '').trim()
  return {
    id: uid,
    uid,
    kso_sid: record.kso_sid,
    wps_sid: record.wps_sid,
    // WPS 侧的显示名（从 account.wps.cn 自动获取，不是用户改的）
    ...(record.nickname ? { nickname: String(record.nickname) } : {}),
    /**
     * 用户自己写的备注，用来区分「这个号是干什么的」。
     *
     * 和 `nickname` 分开存是刻意的：
     * - `nickname` 由上游决定，重新登录会被刷新成最新值
     * - `note` 是用户资产，任何自动流程都不该覆盖它
     *
     * 界面上优先显示 note（用户自己起的名字最有用），没有才退回 nickname，
     * 再没有就显示 uid。
     */
    ...(record.note ? { note: String(record.note) } : {}),
    captured_at: record.captured_at ?? new Date().toISOString(),
    source: record.source ?? fallbackSource,
    enabled: record.enabled !== false,
  }
}

/**
 * 把磁盘上的 JSON 归一成 v2 存储结构。
 *
 * 返回 `null` 表示这份文件根本不像凭据（既没有账号数组，也没有顶层三字段）。
 */
export function normalizeCredentialStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null

  // 已经是 v2：{ accounts: [...] }
  if (Array.isArray(raw.accounts)) {
    const accounts = raw.accounts.filter(isUsableCredentialRecord).map((a) => normalizeAccountRecord(a))
    const ids = new Set(accounts.map((a) => a.id))
    const activeId =
      typeof raw.activeId === 'string' && ids.has(raw.activeId)
        ? raw.activeId
        : accounts.length > 0
          ? accounts[0].id
          : null
    return { version: CREDENTIAL_STORE_VERSION, activeId, accounts }
  }

  // 老格式：顶层直接是单份凭据
  if (isUsableCredentialRecord(raw)) {
    const only = normalizeAccountRecord(raw)
    return { version: CREDENTIAL_STORE_VERSION, activeId: only.id, accounts: [only] }
  }

  return null
}

/**
 * 读凭据存储。
 *
 * 不抛异常：文件缺失 / 坏 JSON / 结构不认识都折成 `{ ok:false, message }`，
 * 上层照旧拿 `.ok` 判断，和改造前的契约一致。
 */
export function readCredentialStore(path) {
  if (!existsSync(path)) {
    return {
      ok: false,
      store: emptyStore(),
      message:
        `尚未登录灵犀。请在 设置 → 插件 → DSH Connect 灵犀 里点「扫码登录」。` +
        `（也可以在完全退出灵犀后运行插件目录下的 refresh-lingxi-cred.ps1，从本机客户端复用登录态。）`,
    }
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    return { ok: false, store: emptyStore(), message: `读取 ${path} 失败: ${e.message}` }
  }
  const store = normalizeCredentialStore(raw)
  if (!store) {
    return { ok: false, store: emptyStore(), message: `${path} 缺少 kso_sid / wps_sid / uid，请重新登录` }
  }
  if (store.accounts.length === 0) {
    return {
      ok: false,
      store,
      message: `${path} 里没有可用账号（缺少 kso_sid / wps_sid / uid），请重新登录`,
    }
  }
  return { ok: true, store, message: null }
}

/** 原子写凭据存储（临时文件 + rename，权限 0600） */
export function writeCredentialStore(path, store) {
  const doc = {
    version: CREDENTIAL_STORE_VERSION,
    activeId: store.activeId ?? (store.accounts[0]?.id ?? null),
    accounts: store.accounts,
  }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, path)
    return doc
  } catch (e) {
    try {
      unlinkSync(temp)
    } catch {
      /* 忽略 */
    }
    throw e
  }
}

/** 取存储里当前选中的那条账号 */
export function activeAccountOf(store) {
  if (!store || !Array.isArray(store.accounts) || store.accounts.length === 0) return null
  return store.accounts.find((a) => a.id === store.activeId) ?? store.accounts[0]
}

/** 账号记录 → 上游要用的凭据对象（保持改造前的字段契约） */
export function credentialFromAccount(account) {
  if (!account) return null
  return {
    ok: true,
    accountId: account.id,
    kso_sid: account.kso_sid,
    wps_sid: account.wps_sid,
    uid: account.uid,
    nickname: account.nickname,
    capturedAt: account.captured_at,
    source: account.source ?? 'file',
    enabled: account.enabled !== false,
  }
}

/**
 * 读凭据（**当前选中账号**）。
 *
 * 语义与改造前一致：返回 `{ ok:true, kso_sid, wps_sid, uid, … }` 或
 * `{ ok:false, message }`。多出来的 `accountId` 让调用方能区分「换了个号」。
 */
export function loadCredential(path) {
  const r = readCredentialStore(path)
  if (!r.ok) return { ok: false, message: r.message }
  const active = activeAccountOf(r.store)
  if (!active) return { ok: false, message: `${path} 里没有可用账号，请重新登录` }
  return credentialFromAccount(active)
}

/**
 * 把一份凭据写入存储（**新增或覆盖同 uid 的账号**），并把它设为当前账号。
 *
 * 扫码登录与导入都走这里 —— 两者的差别只在 `source` 字段。
 * 同 uid 重复登录不会堆出重复记录，而是就地更新 cookie（cookie 会过期，
 * 用户重扫就是为了刷新它）。
 */
export function saveCredential(path, cred, options = {}) {
  const r = readCredentialStore(path)
  const store = r.store
  const record = normalizeAccountRecord(
    {
      uid: cred.uid,
      kso_sid: cred.kso_sid,
      wps_sid: cred.wps_sid,
      nickname: cred.nickname,
      captured_at: new Date().toISOString(),
      source: cred.source ?? 'browser-login',
    },
    cred.source ?? 'browser-login',
  )
  const at = store.accounts.findIndex((a) => a.id === record.id)
  if (at >= 0) {
    // 保留用户自己关掉的启用状态，只更新凭据本身
    store.accounts[at] = { ...store.accounts[at], ...record, enabled: store.accounts[at].enabled }
  } else {
    store.accounts.push(record)
  }
  if (options.makeActive !== false) store.activeId = record.id
  writeCredentialStore(path, store)
  return record
}

/**
 * 批量导入账号记录。
 *
 * 与单条 `saveCredential` 的区别：
 * - **全部导入**，不再「多条只取第一条」（3.7.x 的限制）
 * - 同 uid 覆盖 cookie，新 uid 追加
 * - 当前账号只在「原本没有可用账号」时才被改成第一条，避免导入备用号
 *   把用户正在用的号顶掉
 *
 * @returns {{ added: number, updated: number, total: number, activeId: string|null }}
 */
export function importCredentials(path, records) {
  const r = readCredentialStore(path)
  const store = r.store
  const hadActive = store.accounts.some((a) => a.id === store.activeId)
  let added = 0
  let updated = 0
  for (const raw of records) {
    if (!isUsableCredentialRecord(raw)) continue
    const record = normalizeAccountRecord({ ...raw, source: raw.source ?? 'import' }, 'import')
    const at = store.accounts.findIndex((a) => a.id === record.id)
    if (at >= 0) {
      store.accounts[at] = { ...store.accounts[at], ...record, enabled: store.accounts[at].enabled }
      updated++
    } else {
      store.accounts.push(record)
      added++
    }
  }
  if (!hadActive && store.accounts.length > 0) store.activeId = store.accounts[0].id
  if (store.accounts.length > 0) writeCredentialStore(path, store)
  return { added, updated, total: store.accounts.length, activeId: store.activeId }
}

/**
 * 从存储里移除一个账号。
 *
 * 移除的是当前账号时，active 顺延到剩下的第一条（并写回文件）；
 * 一个都不剩就把文件删掉，让状态回到「未登录」而不是留个空壳。
 */
export function removeAccount(path, id) {
  const r = readCredentialStore(path)
  const store = r.store
  const before = store.accounts.length
  store.accounts = store.accounts.filter((a) => a.id !== id)
  if (store.accounts.length === before) return { ok: false, error: '账号不存在' }
  if (store.accounts.length === 0) {
    try {
      rmSync(path, { force: true })
    } catch {
      /* 已不存在 */
    }
    return { ok: true, removed: id, total: 0, activeId: null }
  }
  if (!store.accounts.some((a) => a.id === store.activeId)) store.activeId = store.accounts[0].id
  writeCredentialStore(path, store)
  return { ok: true, removed: id, total: store.accounts.length, activeId: store.activeId }
}

/** 切换当前账号 */
export function selectAccount(path, id) {
  const r = readCredentialStore(path)
  const store = r.store
  if (!store.accounts.some((a) => a.id === id)) return { ok: false, error: '账号不存在' }
  store.activeId = id
  writeCredentialStore(path, store)
  return { ok: true, activeId: id }
}

/**
 * 设置某个账号的**备注**；空字符串表示清掉。
 *
 * ## 为什么写 note 而不是 nickname
 *
 * 3.9.x 时这个函数改的是 `nickname`，而 `nickname` 是 WPS 那边的显示名。
 * 多账号之后那样会出问题：用户给账号起了个「小号-测试用」的名字，
 * 下次重新登录刷新昵称就被覆盖了。
 *
 * 现在 `nickname` 归上游（自动获取），`note` 归用户（手动设置），
 * 两者互不干扰。
 *
 * @param {string} path
 * @param {string} id - 账号 uid
 * @param {string} note - 备注；空串清掉
 */
export function renameAccount(path, id, note) {
  const store = readCredentialStore(path).store
  const at = store.accounts.findIndex((a) => a.id === id)
  if (at < 0) return { ok: false, error: '账号不存在' }
  const text = String(note ?? '').trim()
  if (text === '') delete store.accounts[at].note
  else store.accounts[at].note = text
  writeCredentialStore(path, store)
  return { ok: true, id, note: store.accounts[at].note ?? '' }
}

/**
 * 更新某个账号从上游拿到的**显示名**。
 *
 * 由验证 / 刷新流程调用 —— 用户换了 WPS 昵称后，这里把新名字写回去。
 * 不动 `note`（那是用户资产）。
 *
 * @param {string} path
 * @param {string} id - 账号 uid
 * @param {string|null} nickname - 上游返回的显示名；null 表示拿不到，保持原样
 */
export function updateAccountNickname(path, id, nickname) {
  const name = typeof nickname === 'string' ? nickname.trim() : ''
  if (!name) return { ok: false, error: '没有可写入的昵称' }
  const store = readCredentialStore(path).store
  const at = store.accounts.findIndex((a) => a.id === id)
  if (at < 0) return { ok: false, error: '账号不存在' }
  store.accounts[at].nickname = name
  writeCredentialStore(path, store)
  return { ok: true, id, nickname: name }
}

/**
 * 给界面用的账号列表（**脱敏**）。
 *
 * 只回 id / uid / 昵称 / 来源 / 时间 / 是否当前，**绝不回 cookie** ——
 * 这条结果会经过 HTTP 路由进浏览器，凭据不能出本进程。
 */
export function describeAccounts(path) {
  const r = readCredentialStore(path)
  return {
    signedIn: r.ok,
    activeId: r.store.activeId,
    accounts: r.store.accounts.map((a) => ({
      id: a.id,
      uid: a.uid,
      nickname: a.nickname ?? '',
      note: a.note ?? '',
      source: a.source ?? 'file',
      capturedAt: a.captured_at ?? null,
      enabled: a.enabled !== false,
      active: a.id === r.store.activeId,
    })),
  }
}
