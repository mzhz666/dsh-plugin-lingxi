/**
 * 多账号凭据存储的离线测试
 *
 * > **本文件由 [@Simon404Error](https://github.com/Simon404Error) 编写**
 * > （PR #1），随 v4.0.0 采用。原样保留，未作修改。。
 *
 * 全部用临时目录 + 合成 cookie，不碰真实凭据、不发网络请求。
 *
 * 跑法：`node --test test/credential-store.test.mjs`
 * （Windows 上若默认临时目录不可写，可设 `DSH_TEST_TMP=D:/Temp`）
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  CREDENTIAL_STORE_VERSION,
  readCredentialStore,
  writeCredentialStore,
  loadCredential,
  saveCredential,
  importCredentials,
  removeAccount,
  selectAccount,
  renameAccount,
  updateAccountNickname,
  describeAccounts,
  normalizeCredentialStore,
} from '../lib/credential-store.js'

const BASE = process.env.DSH_TEST_TMP || tmpdir()

/** 每个用例一个独立临时目录，互不影响 */
function withStore(fn) {
  const dir = mkdtempSync(join(BASE, 'lingxi-cred-test-'))
  const path = join(dir, 'lingxi-cred.json')
  try {
    return fn(path, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 造一条合成账号记录 */
function rec(uid, extra = {}) {
  return { uid, kso_sid: `KSO-${uid}`, wps_sid: `WPS-${uid}`, ...extra }
}

test('老格式单份凭据能直接读，并在内存里升成 v2', () => {
  withStore((path) => {
    // 3.7.x 写出来的文件
    writeFileSync(
      path,
      JSON.stringify({
        kso_sid: 'KSO-OLD',
        wps_sid: 'WPS-OLD',
        uid: '111',
        nickname: '老账号',
        captured_at: '2026-12-01T00:00:00.000Z',
        source: 'browser-login',
      }),
      'utf8',
    )
    const r = readCredentialStore(path)
    assert.equal(r.ok, true)
    assert.equal(r.store.version, CREDENTIAL_STORE_VERSION)
    assert.equal(r.store.accounts.length, 1)
    assert.equal(r.store.activeId, '111')
    assert.equal(r.store.accounts[0].uid, '111')
    assert.equal(r.store.accounts[0].nickname, '老账号')
    // 升级只在内存里，文件仍是老格式（没触发写入）
    const onDisk = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(onDisk.accounts, undefined)
    assert.equal(onDisk.kso_sid, 'KSO-OLD')
  })
})

test('文件不存在 / 坏 JSON / 缺字段都返回 ok:false 且不抛', () => {
  withStore((path) => {
    assert.equal(readCredentialStore(path).ok, false)

    writeFileSync(path, '{ 坏掉的 json', 'utf8')
    const bad = readCredentialStore(path)
    assert.equal(bad.ok, false)
    assert.match(bad.message, /失败/)

    writeFileSync(path, JSON.stringify({ uid: '1' }), 'utf8')
    const missing = readCredentialStore(path)
    assert.equal(missing.ok, false)
    assert.match(missing.message, /缺少/)

    assert.equal(loadCredential(path).ok, false)
  })
})

test('重复登录同 uid 只更新 cookie，不堆出重复账号', () => {
  withStore((path) => {
    saveCredential(path, rec('111', { nickname: '主号' }))
    saveCredential(path, { ...rec('111'), kso_sid: 'KSO-NEW', nickname: '主号改' })
    const d = describeAccounts(path)
    assert.equal(d.accounts.length, 1)
    assert.equal(d.accounts[0].nickname, '主号改')
    assert.equal(loadCredential(path).kso_sid, 'KSO-NEW')
  })
})

test('两个账号可以共存，切换只改 activeId，且凭据跟着换', () => {
  withStore((path) => {
    saveCredential(path, rec('111', { nickname: '主号' }))
    saveCredential(path, rec('222', { nickname: '小号' }))

    const d1 = describeAccounts(path)
    assert.equal(d1.accounts.length, 2)
    // 后登录的成为当前账号
    assert.equal(d1.activeId, '222')
    assert.equal(loadCredential(path).uid, '222')

    const s = selectAccount(path, '111')
    assert.equal(s.ok, true)
    assert.equal(loadCredential(path).uid, '111')
    assert.equal(loadCredential(path).nickname, '主号')

    // 切到不存在的号要拒绝，且不破坏现有状态
    assert.equal(selectAccount(path, '999').ok, false)
    assert.equal(loadCredential(path).uid, '111')
  })
})

test('批量导入会全部落盘（不再只取第一条），且不顶掉正在用的号', () => {
  withStore((path) => {
    saveCredential(path, rec('111', { nickname: '主号' }))
    const r = importCredentials(path, [rec('222'), rec('333'), rec('444')])
    assert.equal(r.added, 3)
    assert.equal(r.updated, 0)
    assert.equal(r.total, 4)
    // 原本就有 active，导入不该改它
    assert.equal(r.activeId, '111')
    assert.equal(loadCredential(path).uid, '111')
  })
})

test('导入到空存储时，第一条成为当前账号', () => {
  withStore((path) => {
    const r = importCredentials(path, [rec('222'), rec('333')])
    assert.equal(r.total, 2)
    assert.equal(r.activeId, '222')
    assert.equal(loadCredential(path).uid, '222')
  })
})

test('导入同 uid 记为更新，cookie 被刷新', () => {
  withStore((path) => {
    saveCredential(path, rec('111'))
    const r = importCredentials(path, [{ ...rec('111'), kso_sid: 'KSO-IMPORTED' }])
    assert.equal(r.added, 0)
    assert.equal(r.updated, 1)
    assert.equal(r.total, 1)
    assert.equal(loadCredential(path).kso_sid, 'KSO-IMPORTED')
  })
})

test('移除当前账号时 active 顺延；移除最后一个则删文件回到未登录', () => {
  withStore((path) => {
    saveCredential(path, rec('111'))
    saveCredential(path, rec('222'))
    // 当前是 222，移除它 → 顺延到 111
    const r1 = removeAccount(path, '222')
    assert.equal(r1.ok, true)
    assert.equal(r1.total, 1)
    assert.equal(r1.activeId, '111')
    assert.equal(loadCredential(path).uid, '111')

    // 移除不存在的号
    assert.equal(removeAccount(path, '999').ok, false)

    // 移除最后一个 → 文件删除
    const r2 = removeAccount(path, '111')
    assert.equal(r2.ok, true)
    assert.equal(r2.total, 0)
    assert.equal(existsSync(path), false)
    assert.equal(loadCredential(path).ok, false)
  })
})

test('备注：空字符串清掉，非空覆盖，且不动 WPS 昵称', () => {
  withStore((path) => {
    saveCredential(path, rec('111', { nickname: 'WPS 上的名字' }))

    // 设置备注
    assert.equal(renameAccount(path, '111', '我的主号').ok, true)
    const d1 = describeAccounts(path).accounts[0]
    assert.equal(d1.note, '我的主号')
    // 关键：备注不影响昵称
    assert.equal(d1.nickname, 'WPS 上的名字')

    // 清空备注
    assert.equal(renameAccount(path, '111', '  ').ok, true)
    const d2 = describeAccounts(path).accounts[0]
    assert.equal(d2.note, '')
    assert.equal(d2.nickname, 'WPS 上的名字')

    // 不存在的账号
    assert.equal(renameAccount(path, '999', 'x').ok, false)
  })
})

test('更新昵称不动备注（用户资产不被自动流程覆盖）', () => {
  withStore((path) => {
    saveCredential(path, rec('111', { nickname: '旧昵称' }))
    renameAccount(path, '111', '主号-工作')

    // 模拟「重新登录 / 刷新名字」把昵称改成新值
    assert.equal(updateAccountNickname(path, '111', '新昵称').ok, true)
    const d = describeAccounts(path).accounts[0]
    assert.equal(d.nickname, '新昵称')
    assert.equal(d.note, '主号-工作') // 备注必须保住

    // 空昵称拒绝
    assert.equal(updateAccountNickname(path, '111', '').ok, false)
    // 不存在的账号
    assert.equal(updateAccountNickname(path, '999', 'x').ok, false)
  })
})

test('describeAccounts 绝不泄露 cookie', () => {
  withStore((path) => {
    saveCredential(path, rec('111', { nickname: '主号' }))
    const text = JSON.stringify(describeAccounts(path))
    assert.doesNotMatch(text, /KSO-111|WPS-111/)
    assert.match(text, /主号/)
  })
})

test('写入后文件是 v2 结构，权限字段齐备', () => {
  withStore((path) => {
    saveCredential(path, rec('111'))
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(doc.version, CREDENTIAL_STORE_VERSION)
    assert.equal(doc.activeId, '111')
    assert.equal(Array.isArray(doc.accounts), true)
    assert.equal(doc.accounts[0].kso_sid, 'KSO-111')
    // 顶层不再有单份凭据字段，旧版本读到会明确报「缺少字段」而不是误用
    assert.equal(doc.kso_sid, undefined)
  })
})

test('归一化：accounts 数组里字段不全的条目被丢弃，activeId 指向不存在时回退第一条', () => {
  const store = normalizeCredentialStore({
    version: 2,
    activeId: '不存在的号',
    accounts: [rec('111'), { uid: '222' }, null, '字符串'],
  })
  assert.equal(store.accounts.length, 1)
  assert.equal(store.activeId, '111')
  assert.equal(normalizeCredentialStore(null), null)
  assert.equal(normalizeCredentialStore([]), null)
  assert.equal(normalizeCredentialStore({ foo: 1 }), null)
})

test('空存储直接调用写/读不出错', () => {
  withStore((path) => {
    writeCredentialStore(path, { activeId: null, accounts: [] })
    const r = readCredentialStore(path)
    assert.equal(r.ok, false)
    assert.equal(r.store.accounts.length, 0)
    assert.equal(describeAccounts(path).accounts.length, 0)
  })
})
