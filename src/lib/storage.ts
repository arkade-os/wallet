import { createRememberedTaxiStore } from '@arkade-taxi/client/wallet'
import { AssetDetails } from '@arkade-os/sdk'
import { Config, LnSendActivity, Wallet } from '../lib/types'
import { consoleError } from './logs'
import { newRequestId } from './requestId'
import { isValidUrl } from './validators'

export const browserStorage = {
  get length() {
    return localStorage.length
  },
  key: (index: number) => localStorage.key(index),
  getItem: (key: string) => localStorage.getItem(key),
  setItem: (key: string, value: string) => localStorage.setItem(key, value),
  removeItem: (key: string) => localStorage.removeItem(key),
}

// clear localStorage but persist config (with asset data reset)
export async function clearStorage(): Promise<void> {
  const config = readConfigFromStorage()
  localStorage.clear()
  if (config) {
    config.importedAssets = []
    config.apps.assets.enabled = false
    saveConfigToStorage(config)
  }
}

export const getStorageItem = <T>(key: string, fallback: T, parser: (val: string) => T): T => {
  try {
    const item = localStorage.getItem(key)
    return item !== null ? parser(item) : fallback
  } catch {
    return fallback
  }
}

const setStorageItem = (key: string, value: string): void => {
  localStorage.setItem(key, value)
}

/** For non-critical persistence where a failed write (quota, private mode)
 * should degrade silently rather than fail the caller. */
export const setStorageItemSafely = (key: string, value: string, context: string): boolean => {
  try {
    setStorageItem(key, value)
    return true
  } catch (err) {
    consoleError(err, context)
    return false
  }
}

export const saveConfigToStorage = (config: Config): void => {
  setStorageItem('config', JSON.stringify(config))
}

export const readConfigFromStorage = (): Config | undefined => {
  return getStorageItem('config', undefined, (val) => JSON.parse(val))
}

type StoredWallet = Wallet & { instanceId?: string }
const instanceKey = (pubkey: string) => `walletInstance:${pubkey}`

const writeWallet = (wallet: StoredWallet): void => {
  const raw = JSON.stringify(wallet)
  if (!wallet.pubkey) return setStorageItem('wallet', raw)
  const key = instanceKey(wallet.pubkey)
  const before = localStorage.getItem(key)
  const next = wallet.instanceId ?? null
  const setId = (id: string | null) => (id === null ? localStorage.removeItem(key) : setStorageItem(key, id))
  if (before !== next) setId(next)
  try {
    setStorageItem('wallet', raw)
  } catch (error) {
    if (before !== next && localStorage.getItem(key) === next) setId(before)
    throw error
  }
}

export const saveWalletToStorage = (wallet: Wallet): void => {
  const previous = readWalletFromStorage()
  // Giving a legacy wallet an ID on a settings save would invalidate its active Taxi session.
  const instanceId = previous?.pubkey === wallet.pubkey ? previous?.instanceId : newRequestId()
  writeWallet({ ...wallet, instanceId })
}

export const readWalletFromStorage = (): StoredWallet | undefined => {
  return getStorageItem('wallet', undefined, (val) => {
    const wallet = JSON.parse(val) as StoredWallet
    // Older tabs can overwrite the settings snapshot without its current installation ID.
    const current = wallet?.pubkey && localStorage.getItem(instanceKey(wallet.pubkey))
    if (current) wallet.instanceId = current
    return wallet
  })
}

export const guardWalletReset = (check: () => void) => {
  const owner = readWalletFromStorage()
  const current = () => {
    const saved = readWalletFromStorage()
    return owner?.pubkey && saved?.pubkey === owner.pubkey && saved.instanceId === owner.instanceId ? saved : undefined
  }
  const validate = (revoke = false) => {
    const saved = current()
    if (!saved) throw new Error('Wallet changed during reset')
    if (!revoke) return check()
    // Invalidate peer receive sessions before the last read, even if their storage event is delayed.
    const instanceId = newRequestId()
    writeWallet({ ...saved, instanceId })
    try {
      check()
    } catch (error) {
      if (readWalletFromStorage()?.instanceId === instanceId) writeWallet(saved)
      throw error
    }
  }
  return { current, validate }
}

const LAST_SATS_KEY = 'lastSats'

export const readLastSats = (pubkey: string | undefined): number | undefined => {
  if (!pubkey) return
  return getStorageItem<number | undefined>(LAST_SATS_KEY, undefined, (raw) => {
    const parsed = JSON.parse(raw) as { pubkey?: string; sats?: unknown }
    if (
      parsed.pubkey !== pubkey ||
      typeof parsed.sats !== 'number' ||
      !Number.isFinite(parsed.sats) ||
      parsed.sats < 0
    ) {
      return undefined
    }
    return parsed.sats
  })
}

export const saveLastSats = (pubkey: string, sats: number): void => {
  if (!pubkey || !Number.isFinite(sats) || sats < 0) return
  setStorageItemSafely(LAST_SATS_KEY, JSON.stringify({ pubkey, sats }), 'Failed to save last balance')
}

export type TransactionActivityMetadata = {
  assetAction?: 'issued' | 'reissued' | 'burned'
  destination?: string
  /** When a unilaterally exited VTXO's exit transaction confirmed onchain, in
   * unix seconds. Shares its entry with the receive row that was created by the
   * same txid — harmless, since the graft in `activityHistory` reads none of
   * the other fields from here. See `lib/exitHistory`. */
  exitedAt?: number
  lnSend?: LnSendActivity
  networkFee?: number
  savedAt: number
}

const TRANSACTION_ACTIVITY_METADATA_KEY = 'transactionActivityMetadata'
const TRANSACTION_ACTIVITY_METADATA_LIMIT = 250

export const saveTransactionActivityMetadata = (
  txid: string,
  metadata: Omit<TransactionActivityMetadata, 'savedAt'>,
): void => {
  if (!txid) return
  const stored = getStorageItem<Record<string, TransactionActivityMetadata>>(
    TRANSACTION_ACTIVITY_METADATA_KEY,
    {},
    (value) => JSON.parse(value),
  )
  stored[txid] = { ...stored[txid], ...metadata, savedAt: Date.now() }
  const entries = Object.entries(stored)
    .sort(([, a], [, b]) => a.savedAt - b.savedAt)
    .slice(-TRANSACTION_ACTIVITY_METADATA_LIMIT)
  setStorageItemSafely(
    TRANSACTION_ACTIVITY_METADATA_KEY,
    JSON.stringify(Object.fromEntries(entries)),
    'Failed to save transaction activity metadata',
  )
}

export const readAllTransactionActivityMetadata = (): Record<string, TransactionActivityMetadata> =>
  getStorageItem<Record<string, TransactionActivityMetadata>>(TRANSACTION_ACTIVITY_METADATA_KEY, {}, (value) =>
    JSON.parse(value),
  )

export const { read: readReceiverTaxis, remember: rememberReceiverTaxi } = createRememberedTaxiStore(
  browserStorage,
  consoleError,
)

// local storage caches the asset details for 24 hours
export const ASSET_METADATA_TTL_MS = 24 * 60 * 60 * 1000
export const ASSET_METADATA_FAILURE_TTL_MS = 15 * 60 * 1000
const ASSET_METADATA_FAILURE_LIMIT = 100
const ASSET_METADATA_FAILURES_KEY = 'assetMetadataFailures'

export type CachedAssetDetails = AssetDetails & { cachedAt: number; hasIcon?: boolean }

/**
 * Persist the asset metadata cache, dropping stale entries.
 *
 * `keep` names the assets the UI can still be asked to render — every asset a
 * swap record or history row mentions, not just the ones the wallet currently
 * holds. Those are exempt from the TTL eviction: their metadata is not
 * refreshed by the owned-balance prefetch, so evicting one deletes the only
 * name and icon the row has and it never comes back. A swap out of the last of
 * an asset used to go unnamed exactly 24h later for precisely this reason.
 * Unreferenced entries still expire, which is what keeps localStorage bounded.
 */
export const saveAssetMetadataToStorage = (
  cache: Map<string, CachedAssetDetails>,
  keep: ReadonlySet<string> = new Set(),
): void => {
  const now = Date.now()
  const obj: Record<string, CachedAssetDetails> = {}
  cache.forEach((v, k) => {
    // evict expired entries to prevent unbounded localStorage growth
    if (now - v.cachedAt >= ASSET_METADATA_TTL_MS && !keep.has(k)) return
    obj[k] = v
  })
  setStorageItem(
    'assetMetadataCache',
    JSON.stringify(obj, (key, value) => (typeof value === 'bigint' ? value.toString() : value)),
  )
}

export const readAssetMetadataFromStorage = (): Map<string, CachedAssetDetails> | undefined => {
  return getStorageItem('assetMetadataCache', undefined, (val) => {
    const obj = JSON.parse(val) as Record<string, CachedAssetDetails>
    Object.values(obj).forEach((x) => {
      x.supply = BigInt(x.supply)
      if (x.metadata?.icon && (typeof x.metadata.icon !== 'string' || !isValidUrl(x.metadata.icon))) {
        delete x.metadata.icon
      }
    })
    return new Map(Object.entries(obj))
  })
}

export const readAssetMetadataFailuresFromStorage = (): Map<string, number> => {
  const now = Date.now()
  const failures = getStorageItem<Record<string, number>>(ASSET_METADATA_FAILURES_KEY, {}, (value) => JSON.parse(value))
  return new Map(
    Object.entries(failures ?? {})
      .filter(([assetId]) => typeof assetId === 'string' && assetId.length > 0)
      .filter(([, expiresAt]) => Number.isFinite(expiresAt) && expiresAt > now)
      .sort(([, first], [, second]) => first - second)
      // Keep the latest-expiring failures so the oldest can be retried sooner.
      .slice(-ASSET_METADATA_FAILURE_LIMIT),
  )
}

export const saveAssetMetadataFailuresToStorage = (failures: ReadonlyMap<string, number>): void => {
  const entries = [...failures]
    .filter(([, expiresAt]) => Number.isFinite(expiresAt) && expiresAt > Date.now())
    .sort(([, first], [, second]) => first - second)
    // Keep the latest-expiring failures so the oldest can be retried sooner.
    .slice(-ASSET_METADATA_FAILURE_LIMIT)
  setStorageItemSafely(
    ASSET_METADATA_FAILURES_KEY,
    JSON.stringify(Object.fromEntries(entries)),
    'Failed to save asset metadata failures',
  )
}
