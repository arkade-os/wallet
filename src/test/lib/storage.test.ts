import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  saveAssetMetadataToStorage,
  readAssetMetadataFromStorage,
  CachedAssetDetails,
  ASSET_METADATA_TTL_MS,
  readAssetMetadataFailuresFromStorage,
  saveAssetMetadataFailuresToStorage,
  readAllTransactionActivityMetadata,
  saveTransactionActivityMetadata,
  readReceiverTaxis,
  rememberReceiverTaxi,
} from '../../lib/storage'

describe('asset metadata storage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  const makeCached = (assetId: string, name: string, cachedAt = Date.now()): CachedAssetDetails => ({
    assetId,
    supply: BigInt(1000),
    metadata: { name, ticker: 'TKN', decimals: 8 },
    cachedAt,
  })

  it('should save and read cache roundtrip', () => {
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('asset1', makeCached('asset1', 'Token A'))
    cache.set('asset2', makeCached('asset2', 'Token B'))

    saveAssetMetadataToStorage(cache)
    const loaded = readAssetMetadataFromStorage()

    expect(loaded).toBeDefined()
    expect(loaded!.size).toBe(2)
    expect(loaded!.get('asset1')?.metadata?.name).toBe('Token A')
    expect(loaded!.get('asset2')?.metadata?.name).toBe('Token B')
    expect(loaded!.get('asset1')?.cachedAt).toBeTypeOf('number')
  })

  it('should return undefined when nothing stored', () => {
    const loaded = readAssetMetadataFromStorage()
    expect(loaded).toBeUndefined()
  })

  it('should return undefined for corrupt data', () => {
    localStorage.setItem('assetMetadataCache', 'not json')
    const loaded = readAssetMetadataFromStorage()
    expect(loaded).toBeUndefined()
  })

  it('should evict expired entries when saving', () => {
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('fresh', makeCached('fresh', 'Fresh Token'))
    cache.set('stale', makeCached('stale', 'Stale Token', Date.now() - ASSET_METADATA_TTL_MS - 1))

    saveAssetMetadataToStorage(cache)
    const loaded = readAssetMetadataFromStorage()

    expect(loaded!.size).toBe(1)
    expect(loaded!.has('fresh')).toBe(true)
    expect(loaded!.has('stale')).toBe(false)
  })

  it('keeps an expired entry that a row still has to name', () => {
    // The owned-balance prefetch never refreshes an asset the wallet no longer
    // holds, so evicting its entry deletes the only name and icon its swap row
    // has. That is the 24h-late failure this exemption exists to stop.
    const expired = Date.now() - ASSET_METADATA_TTL_MS - 1
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('swapped-away', makeCached('swapped-away', 'DePix', expired))
    cache.set('forgotten', makeCached('forgotten', 'Nothing References Me', expired))

    saveAssetMetadataToStorage(cache, new Set(['swapped-away']))
    const loaded = readAssetMetadataFromStorage()

    expect(loaded!.get('swapped-away')?.metadata?.name).toBe('DePix')
    // unreferenced entries still expire, so localStorage stays bounded
    expect(loaded!.has('forgotten')).toBe(false)
  })

  it('evicts expired entries when no referenced set is given', () => {
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('stale', makeCached('stale', 'Stale Token', Date.now() - ASSET_METADATA_TTL_MS - 1))

    saveAssetMetadataToStorage(cache)

    expect(readAssetMetadataFromStorage()!.has('stale')).toBe(false)
  })

  it('should overwrite on re-save', () => {
    const cache1 = new Map<string, CachedAssetDetails>()
    cache1.set('a', makeCached('a', 'First'))
    saveAssetMetadataToStorage(cache1)

    const cache2 = new Map<string, CachedAssetDetails>()
    cache2.set('b', makeCached('b', 'Second'))
    saveAssetMetadataToStorage(cache2)

    const loaded = readAssetMetadataFromStorage()
    expect(loaded!.size).toBe(1)
    expect(loaded!.has('a')).toBe(false)
    expect(loaded!.get('b')?.metadata?.name).toBe('Second')
  })

  it('a valid icon URL round-trips intact', () => {
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('icon-token', {
      ...makeCached('icon-token', 'Icon Token'),
      metadata: { icon: 'https://example.com/icon.png' },
    })

    saveAssetMetadataToStorage(cache)
    const loaded = readAssetMetadataFromStorage()

    expect(loaded!.get('icon-token')?.metadata?.icon).toBe('https://example.com/icon.png')
  })

  it('an invalid icon URL (no scheme, bare hostname) is stripped on read and the entry otherwise survives.', () => {
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('bad-icon', {
      ...makeCached('bad-icon', 'Bad Icon Token'),
      metadata: { icon: 'example.com/icon.png' },
    })

    saveAssetMetadataToStorage(cache)
    const loaded = readAssetMetadataFromStorage()

    expect(loaded!.get('bad-icon')?.metadata?.icon).toBeUndefined()
    expect(loaded!.get('bad-icon')?.metadata).toBeDefined()
  })

  it('a non-string icon value does not throw and does not drop the cache entry.', () => {
    const cache = new Map<string, CachedAssetDetails>()
    cache.set('bad-icon-type', {
      ...makeCached('bad-icon-type', 'Bad Icon Type Token'),
      metadata: { icon: 12345 as unknown as string },
    })

    saveAssetMetadataToStorage(cache)
    const loaded = readAssetMetadataFromStorage()

    expect(loaded!.get('bad-icon-type')?.metadata?.icon).toBeUndefined()
    expect(loaded!.get('bad-icon-type')?.metadata).toBeDefined()
  })

  it('roundtrips unexpired metadata failures and drops expired ones', () => {
    saveAssetMetadataFailuresToStorage(
      new Map([
        ['failed-now', Date.now() + 60_000],
        ['failed-before', Date.now() - 1],
      ]),
    )

    expect(readAssetMetadataFailuresFromStorage()).toEqual(new Map([['failed-now', expect.any(Number)]]))
  })

  it('saves only the 100 failures that expire latest', () => {
    const now = Date.now()
    const entries: [string, number][] = Array.from({ length: 105 }, (_, index) => [
      `asset-${index}`,
      now + 60_000 + index * 1_000,
    ])

    saveAssetMetadataFailuresToStorage(new Map([...entries].reverse()))

    const stored = JSON.parse(localStorage.getItem('assetMetadataFailures')!)
    expect(Object.entries(stored)).toEqual(entries.slice(5))
  })

  it('reads only the 100 failures that expire latest', () => {
    const now = Date.now()
    const entries: [string, number][] = Array.from({ length: 105 }, (_, index) => [
      `asset-${index}`,
      now + 60_000 + index * 1_000,
    ])
    localStorage.setItem('assetMetadataFailures', JSON.stringify(Object.fromEntries([...entries].reverse())))

    expect([...readAssetMetadataFailuresFromStorage()]).toEqual(entries.slice(5))
  })
})

describe('transaction activity metadata storage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('roundtrips destination, network fee, and asset action by transaction ID', () => {
    saveTransactionActivityMetadata('ark-txid', {
      assetAction: 'reissued',
      destination: 'tark1destination',
      networkFee: 0,
    })

    const stored = readAllTransactionActivityMetadata()

    expect(stored['ark-txid']).toMatchObject({
      assetAction: 'reissued',
      destination: 'tark1destination',
      networkFee: 0,
    })
    expect(stored['missing']).toBeUndefined()
  })
})

describe('rememberReceiverTaxi', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('reports failure instead of remembering a Taxi whose write failed', () => {
    const taxi = { network: 'regtest', url: 'https://taxi.test', operatorKey: 'ab'.repeat(32) }
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('full')
    })
    expect(rememberReceiverTaxi(taxi)).toBe(false)
    expect(readReceiverTaxis()).toEqual([])
    expect(rememberReceiverTaxi(taxi)).toBe(true)
    expect(rememberReceiverTaxi(taxi)).toBe(false)
  })
})
