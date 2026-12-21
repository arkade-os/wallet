import { afterEach, expect, it, vi } from 'vitest'
import type { Identity } from '@arkade-os/sdk'
import { heldCoinFixture, ownerKey, heldOwnerKey } from './heldCoin'
import { COLLECT_JOURNAL, HeldCollectQueue, type HeldEntry } from '@arkade-taxi/client/wallet'
import { browserStorage } from '../../lib/storage'
import { collectReservations, readTaxiInputReservations } from '../../lib/taxiInputReservations'

const SERVER = 'http://arkd.test'
const TAXI = 'https://taxi.test'

afterEach(() => localStorage.clear())

it('keeps the paid collection journal until both SDK views observe the spend', async () => {
  const coin = heldCoinFixture('aa', 1_000)
  const entry: HeldEntry = {
    transferId: 't1',
    owner: 'sender',
    ownerKey: heldOwnerKey,
    state: 'held',
    owedSats: '100',
    fareSats: '10',
    neededSats: '500',
    collectable: true,
    expiresAt: 2_000_000_000,
    updatedAt: 1,
  }
  const key = `${TAXI} ${entry.transferId}`
  const release = vi.fn()
  const spent = { vtxos: [{ ...coin, isSpent: true }] }
  const wallet = {
    identity: { xOnlyPublicKey: async () => ownerKey },
    getArkadeReader: async () => ({ getVtxos: async () => spent }),
    getContractManager: async () => ({
      refreshOutpoints: vi.fn(),
      getStoredContractsWithVtxos: async () => [spent],
    }),
    reserveVtxos: vi.fn(async () => ({ release })),
  } as unknown as Parameters<typeof collectReservations>[0]
  const reservations = collectReservations(wallet, 'regtest', SERVER)
  const collect = vi.fn(async () => {
    expect(await reservations.list()).toMatchObject([{ id: `taxi-collect:${key}`, phase: 'submitting' }])
    expect(release).not.toHaveBeenCalled()
    return 'ee'.repeat(32)
  })
  const queue = new HeldCollectQueue({
    storage: browserStorage,
    identity: wallet.identity as Identity,
    allowed: () => true,
    getCoins: async () => [coin],
    findCoin: async () => coin,
    coordinate: (run) => run(),
    reservations,
    collect,
  })
  try {
    queue.update(TAXI, [entry])
    await vi.waitFor(() => expect(queue.snapshot().held.get(key)).toMatchObject({ coin: true }))
    expect(collect).not.toHaveBeenCalled()
    queue.collect(key, entry)
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    expect(collect).toHaveResolvedWith('ee'.repeat(32))
    expect(await readTaxiInputReservations(wallet, 'regtest', SERVER, COLLECT_JOURNAL)).toEqual([])
    expect(JSON.parse(localStorage.getItem('taxiCollectAccepted') ?? '{}')).toEqual({ [key]: '10/0' })
  } finally {
    queue.dispose()
  }
})
