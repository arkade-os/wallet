import { translate } from './i18n'
import { getActiveLanguage } from './language'
import { invokeHost, isNativeHost } from './nativeBridge'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from './storageKeys'

export type SecretKey = typeof MNEMONIC_STORAGE_KEY | typeof NSEC_STORAGE_KEY

export interface SecretStore {
  getItem(key: SecretKey): Promise<string | null>
  setItem(key: SecretKey, value: string): Promise<void>
  removeItem(key: SecretKey): Promise<void>
}

const t = (key: string): string => translate(getActiveLanguage(), key)
const keys = [MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY] as const
const present = new Set<SecretKey>()
let initialized = false
let initializing: Promise<void> | undefined
let keyLost = false

export class VaultKeyLost extends Error {}

// Says nothing about the cause: an error of the vault may name the entry or its content.
const unavailable = () => new Error(t('native.vaultUnavailable'))

async function invoke<T>(command: string, args: { key: SecretKey; value?: string }): Promise<T> {
  try {
    return await invokeHost<T>(`plugin:wallet|secret_${command}`, args)
  } catch (error) {
    if (error instanceof Error && error.message.split(':', 1)[0] === 'KEY_LOST')
      throw new VaultKeyLost(t('native.keyLost'))
    throw unavailable()
  }
}

async function readNative(key: SecretKey): Promise<string | null> {
  const value = await invoke<unknown>('get', { key })
  if (value !== null && typeof value !== 'string') throw unavailable()
  return value
}

const browserStore: SecretStore = {
  getItem: async (key) => localStorage.getItem(key),
  setItem: async (key, value) => localStorage.setItem(key, value),
  removeItem: async (key) => localStorage.removeItem(key),
}

const nativeStore: SecretStore = {
  getItem: async (key) => {
    const value = await readNative(key)
    if (value === null) present.delete(key)
    else present.add(key)
    return value
  },
  setItem: async (key, value) => {
    await invoke('set', { key, value })
    if ((await readNative(key)) !== value) throw unavailable()
    present.add(key)
  },
  removeItem: async (key) => {
    await invoke('remove', { key })
    if ((await readNative(key)) !== null) throw unavailable()
    present.delete(key)
  },
}

/** Loads which credentials the vault holds, so that `hasSecret` can answer without waiting. */
export function initializeSecretStore(): Promise<void> {
  if (!isNativeHost() || initialized) return Promise.resolve()
  if (initializing) return initializing
  initializing = (async () => {
    keyLost = false
    for (const key of keys) await nativeStore.getItem(key)
    initialized = true
  })()
    .catch((error) => {
      keyLost = error instanceof VaultKeyLost
      throw error
    })
    .finally(() => {
      initializing = undefined
    })
  return initializing
}

export function getSecretStore(): SecretStore {
  if (!isNativeHost()) return browserStore
  if (!initialized) throw unavailable()
  return nativeStore
}

export function hasSecret(key: SecretKey): boolean {
  if (!isNativeHost()) return localStorage.getItem(key) !== null
  if (!initialized) throw unavailable()
  return present.has(key)
}

export const hasStoredSecret = (): boolean => keys.some(hasSecret)

/** An entry of the vault can outlive its wallet and be the last copy of its key, so only the same secret replaces it. */
export async function saveSecret(key: SecretKey, value: string, isSame: () => Promise<boolean>): Promise<void> {
  const store = getSecretStore()
  if (isNativeHost())
    for (const stored of keys)
      if (hasSecret(stored) && !(stored === key && (await isSame()))) throw new Error('The vault holds another key')
  await store.setItem(key, value)
  for (const other of keys) if (other !== key) await store.removeItem(other)
}

export async function clearSecrets(keep: SecretKey[] = []): Promise<void> {
  // Only permanent key loss allows a confirmed erase before the vault has opened.
  const store = isNativeHost() && keyLost ? nativeStore : getSecretStore()
  for (const key of keys) if (!keep.includes(key)) await store.removeItem(key)
  keyLost = false
}
