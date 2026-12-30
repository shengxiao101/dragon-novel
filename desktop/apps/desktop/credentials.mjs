import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

const linuxBackends = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'])

export function createCredentialStore(home, storage, platform = process.platform) {
  const file = join(home, 'secrets.enc.json')
  const linux = platform === 'linux'
  const source = linux ? 'linux-keyring' : 'windows-protected-storage'

  // Electron 40 uses synchronous safeStorage. Keep the read/modify/rename
  // together so two providers saved in succession cannot lose each other's keys.
  function available() {
    try {
      return storage.isEncryptionAvailable() &&
        (!linux || linuxBackends.has(storage.getSelectedStorageBackend()))
    } catch { return false }
  }

  return function credential(method, [key, value]) {
    let doc = {}
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8')
      try {
        doc = JSON.parse(raw)
        if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
            Object.values(doc).some(item => typeof item !== 'string')) throw Error('invalid format')
      } catch {
        throw Error('本机密钥文件损坏，请先备份 secrets.enc.json，再恢复有效副本。')
      }
    }
    const configured = Object.hasOwn(doc, key) && !!doc[key]
    if (method === 'describe') return {configured, writable: available(), source}
    if (method === 'resolve' && !configured) return {value: ''}
    if (method === 'unset') {
      if (!configured) return {ok: true}
      delete doc[key]
    } else {
      if (!available()) throw Error(linux
        ? '系统密钥环不可用，请启用并解锁 GNOME 密钥环或 KWallet 后重启应用。'
        : '系统凭据加密暂不可用，请稍后重试。')
      if (method === 'resolve') return {value: storage.decryptString(Buffer.from(doc[key], 'base64'))}
      if (method !== 'set') throw Error('未知凭据操作')
      doc[key] = storage.encryptString(value).toString('base64')
    }
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(doc), {mode: 0o600})
    renameSync(tmp, file)
    return {ok: true}
  }
}
