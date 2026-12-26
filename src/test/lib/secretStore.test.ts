import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from '../../lib/storageKeys'

type HostWindow = Window & { __ARKADE_NATIVE__?: unknown; __TAURI__?: unknown }
const host = window as HostWindow
const phrase = 'abandon '.repeat(11) + 'about'
const key = new Uint8Array(32).fill(1)

function vault(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
    const key = String(args.key)
    if (command === 'plugin:wallet|secret_get') return values.get(key) ?? null
    if (command === 'plugin:wallet|secret_set') values.set(key, String(args.value))
    else if (command === 'plugin:wallet|secret_remove') values.delete(key)
    else throw new Error('Unexpected command')
    return undefined
  })
  host.__ARKADE_NATIVE__ = { version: 1, platform: 'android' }
  host.__TAURI__ = { core: { invoke } }
  return { values, invoke }
}

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
})

afterEach(() => {
  delete host.__ARKADE_NATIVE__
  delete host.__TAURI__
})

describe('native credential storage', () => {
  it('uses browser encrypted storage when running as a PWA', async () => {
    const { getSecretStore, hasSecret, initializeSecretStore, clearSecrets } = await import('../../lib/secretStore')
    await initializeSecretStore()
    await getSecretStore().setItem(MNEMONIC_STORAGE_KEY, 'encrypted-blob')
    expect(localStorage.getItem(MNEMONIC_STORAGE_KEY)).toBe('encrypted-blob')
    expect(hasSecret(MNEMONIC_STORAGE_KEY)).toBe(true)
    await clearSecrets()
    expect(hasSecret(MNEMONIC_STORAGE_KEY)).toBe(false)
  })

  it('keeps reads closed before native initialization and loads existing vault presence at boot', async () => {
    vault({ [NSEC_STORAGE_KEY]: 'encrypted-key' })
    const store = await import('../../lib/secretStore')
    expect(() => store.hasSecret(NSEC_STORAGE_KEY)).toThrow('Secure wallet storage is unavailable')
    expect(() => store.getSecretStore()).toThrow('Secure wallet storage is unavailable')
    await store.initializeSecretStore()
    expect(store.hasSecret(MNEMONIC_STORAGE_KEY)).toBe(false)
    expect(store.hasSecret(NSEC_STORAGE_KEY)).toBe(true)
    expect(await store.getSecretStore().getItem(NSEC_STORAGE_KEY)).toBe('encrypted-key')
    expect(localStorage.getItem(NSEC_STORAGE_KEY)).toBeNull()
  })

  it('retries a failed initialization once the storage is unlocked, without losing credentials', async () => {
    const native = vault({ [NSEC_STORAGE_KEY]: 'existing-encrypted-key' })
    native.invoke.mockRejectedValueOnce('Vault locked: sensitive native details')
    const store = await import('../../lib/secretStore')
    await expect(store.initializeSecretStore()).rejects.toThrow(
      'Secure wallet storage is unavailable. Restart the app to retry.',
    )
    expect(() => store.getSecretStore()).toThrow('Secure wallet storage is unavailable')
    expect(() => store.hasSecret(NSEC_STORAGE_KEY)).toThrow('Secure wallet storage is unavailable')

    let unlock!: () => void
    const unlocked = new Promise<void>((resolve) => {
      unlock = resolve
    })
    native.invoke.mockClear()
    native.invoke.mockImplementationOnce(async (_command, args) => {
      await unlocked
      return native.values.get(String(args.key)) ?? null
    })
    const retry = store.initializeSecretStore()
    expect(store.initializeSecretStore()).toBe(retry)
    expect(native.invoke).toHaveBeenCalledOnce()
    expect(() => store.getSecretStore()).toThrow('Secure wallet storage is unavailable')
    unlock()
    await retry

    expect(native.invoke.mock.calls).toEqual([
      ['plugin:wallet|secret_get', { key: MNEMONIC_STORAGE_KEY }],
      ['plugin:wallet|secret_get', { key: NSEC_STORAGE_KEY }],
    ])
    expect(store.hasSecret(MNEMONIC_STORAGE_KEY)).toBe(false)
    expect(await store.getSecretStore().getItem(NSEC_STORAGE_KEY)).toBe('existing-encrypted-key')
    await store.initializeSecretStore()
    expect(native.invoke).toHaveBeenCalledTimes(3)
  })

  it('reports a credential the vault did not keep', async () => {
    const native = vault()
    const store = await import('../../lib/secretStore')
    await store.initializeSecretStore()
    native.invoke.mockImplementation(async (command) => (command.endsWith('secret_get') ? 'something else' : undefined))
    await expect(store.getSecretStore().setItem(MNEMONIC_STORAGE_KEY, 'encrypted-blob')).rejects.toThrow(
      'Secure wallet storage is unavailable',
    )
    expect(store.hasSecret(MNEMONIC_STORAGE_KEY)).toBe(false)
  })

  it('never falls back to browser storage when the native bridge is missing', async () => {
    host.__ARKADE_NATIVE__ = { version: 1, platform: 'android' }
    localStorage.setItem(NSEC_STORAGE_KEY, 'browser-blob')
    const store = await import('../../lib/secretStore')
    await expect(store.initializeSecretStore()).rejects.toThrow('Secure wallet storage is unavailable')
    expect(localStorage.getItem(NSEC_STORAGE_KEY)).toBe('browser-blob')
  })

  it('clears vault credentials even after localStorage was cleared separately', async () => {
    const native = vault({ [MNEMONIC_STORAGE_KEY]: 'mnemonic-blob', [NSEC_STORAGE_KEY]: 'key-blob' })
    const store = await import('../../lib/secretStore')
    await store.initializeSecretStore()
    localStorage.clear()
    await store.clearSecrets()
    expect(native.values.size).toBe(0)
    expect(store.hasSecret(MNEMONIC_STORAGE_KEY)).toBe(false)
    expect(store.hasSecret(NSEC_STORAGE_KEY)).toBe(false)
  })

  it('refuses to report a reset as complete when removing a vault credential fails', async () => {
    const native = vault({ [MNEMONIC_STORAGE_KEY]: 'mnemonic-blob' })
    const store = await import('../../lib/secretStore')
    await store.initializeSecretStore()
    localStorage.setItem('wallet', 'existing-wallet-metadata')
    native.invoke.mockImplementation(async (command, args) => {
      if (command === 'plugin:wallet|secret_remove') throw new Error('Unavailable')
      return native.values.get(String(args.key)) ?? null
    })
    const { clearStorage } = await import('../../lib/storage')
    await expect(clearStorage()).rejects.toThrow('Secure wallet storage is unavailable')
    expect(native.values.get(MNEMONIC_STORAGE_KEY)).toBe('mnemonic-blob')
    expect(localStorage.getItem('wallet')).toBe('existing-wallet-metadata')
  })

  it('creates and restores a mnemonic wallet using vault storage and the existing password format', async () => {
    const native = vault()
    const { initializeSecretStore } = await import('../../lib/secretStore')
    await initializeSecretStore()
    let mnemonic = await import('../../lib/mnemonic')
    let passwords = await import('../../lib/privateKey')
    await mnemonic.setMnemonic(phrase, 'test-password')
    expect(mnemonic.hasMnemonic()).toBe(true)
    expect(localStorage.getItem(MNEMONIC_STORAGE_KEY)).toBeNull()
    expect(native.values.get(MNEMONIC_STORAGE_KEY)).not.toContain('abandon')
    expect(await passwords.isValidPassword('wrong-password')).toBe(false)
    expect(await passwords.isValidPassword('test-password')).toBe(true)

    vi.resetModules()
    await (await import('../../lib/secretStore')).initializeSecretStore()
    mnemonic = await import('../../lib/mnemonic')
    passwords = await import('../../lib/privateKey')
    expect(mnemonic.hasMnemonic()).toBe(true)
    expect(await mnemonic.getMnemonic('test-password')).toBe(phrase)
    expect(await passwords.isValidPassword('test-password')).toBe(true)

    await mnemonic.setMnemonic(phrase, 'new-password', 'test-password')
    expect(await passwords.isValidPassword('test-password')).toBe(false)
    expect(await passwords.isValidPassword('new-password')).toBe(true)
  })

  it('switches to a private-key wallet in the browser without leaving the previous mnemonic', async () => {
    const mnemonic = await import('../../lib/mnemonic')
    const privateKey = await import('../../lib/privateKey')
    await mnemonic.setMnemonic(phrase, 'test-password')
    await privateKey.setPrivateKey(key, 'other-password')
    expect(mnemonic.hasMnemonic()).toBe(false)
    expect(await privateKey.getPrivateKey('other-password')).toEqual(key)
    await mnemonic.setMnemonic(phrase, 'test-password')
    expect(localStorage.getItem(NSEC_STORAGE_KEY)).toBeNull()
    await mnemonic.forgetStoredSecret()
    expect(mnemonic.hasMnemonic()).toBe(false)
  })

  it('creates a private-key wallet in the vault and changes its password', async () => {
    const native = vault()
    await (await import('../../lib/secretStore')).initializeSecretStore()
    const privateKey = await import('../../lib/privateKey')
    await privateKey.setPrivateKey(key, 'test-password')
    expect(native.values.has(NSEC_STORAGE_KEY)).toBe(true)
    expect(localStorage.getItem(NSEC_STORAGE_KEY)).toBeNull()
    expect(await privateKey.isValidPassword('wrong-password')).toBe(false)
    await privateKey.setPrivateKey(key, 'new-password', 'test-password')
    expect(await privateKey.getPrivateKey('new-password')).toEqual(key)
  })

  it.each(['words', 'private key'])('never replaces the %s of another wallet in the vault', async (kind) => {
    const native = vault()
    await (await import('../../lib/secretStore')).initializeSecretStore()
    const { forgetStoredSecret, setMnemonic } = await import('../../lib/mnemonic')
    const { setPrivateKey } = await import('../../lib/privateKey')
    if (kind === 'words') await setMnemonic(phrase, 'test-password')
    else await setPrivateKey(key, 'test-password')
    const stored = [...native.values]
    await expect(setMnemonic('zoo '.repeat(11) + 'wrong', 'test-password')).rejects.toThrow('holds another key')
    await expect(setPrivateKey(new Uint8Array(32).fill(2), 'test-password')).rejects.toThrow('Failed to set')
    // Without the old password nobody can tell whether it is the same secret.
    if (kind === 'words') await expect(setMnemonic(phrase, 'new-password')).rejects.toThrow('holds another key')
    else await expect(setPrivateKey(key, 'new-password')).rejects.toThrow('Failed to set')
    await expect(forgetStoredSecret()).rejects.toThrow('holds another key')
    expect([...native.values]).toEqual(stored)
  })
})
