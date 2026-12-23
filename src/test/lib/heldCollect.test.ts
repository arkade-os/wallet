import { afterEach, expect, it, vi } from 'vitest'
import { COLLECT_JOURNAL } from '@arkade-taxi/client/wallet'
import { heldCoinFixture, ownerKey } from './heldCoin'
import {
  collectReservations,
  readTaxiInputReservations,
  reconcileTaxiInputReservations,
} from '../../lib/taxiInputReservations'

const SERVER = 'http://arkd.test'
const TAXI = 'https://taxi.test'
const ID = `taxi-collect:${TAXI} t1`

afterEach(() => localStorage.clear())

it('keeps a collection hold in the wallet journal until both SDK views observe the spend', async () => {
  const coin = heldCoinFixture('aa', 1_000)
  const release = vi.fn()
  let stored = { vtxos: [{ ...coin, isSpent: false }] }
  const wallet = {
    identity: { xOnlyPublicKey: async () => ownerKey },
    getArkadeReader: async () => ({ getVtxos: async () => ({ vtxos: [{ ...coin, isSpent: true }] }) }),
    getContractManager: async () => ({
      refreshOutpoints: vi.fn(),
      getStoredContractsWithVtxos: async () => [stored],
    }),
    reserveVtxos: vi.fn(async () => ({ release })),
  } as unknown as Parameters<typeof collectReservations>[0]
  const holds = collectReservations(wallet, 'regtest', SERVER)
  const hold = await holds.reserve(ID, coin, false)
  await hold.release('ee'.repeat(32))
  expect(release).not.toHaveBeenCalled()
  expect(await readTaxiInputReservations(wallet, 'regtest', SERVER, COLLECT_JOURNAL)).toHaveLength(1)

  stored = { vtxos: [{ ...coin, isSpent: true }] }
  await reconcileTaxiInputReservations(wallet, 'regtest', SERVER, COLLECT_JOURNAL)
  expect(release).toHaveBeenCalledOnce()
  expect(await readTaxiInputReservations(wallet, 'regtest', SERVER, COLLECT_JOURNAL)).toEqual([])
})
