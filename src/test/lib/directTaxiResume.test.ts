import { beforeEach, expect, it, vi } from 'vitest'
import type { IWallet } from '@arkade-os/sdk'
import { resumePendingDirectTaxi } from '../../lib/directTaxiSend'

const wallet = { identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(1) } } as IWallet
const locks = vi.fn(async (_key: string, run: () => Promise<unknown>) => run())

beforeEach(() => {
  localStorage.clear()
  locks.mockClear()
  Object.defineProperty(navigator, 'locks', { value: { request: locks }, configurable: true })
})

it('resumes a recorded payment under the lock a new send takes', async () => {
  await expect(
    resumePendingDirectTaxi(wallet, 'regtest', 'transfer-1', 'http://operator.local'),
  ).resolves.toBeUndefined()
  expect(locks).toHaveBeenCalledWith(`directTaxiPending:regtest:${'01'.repeat(32)}`, expect.any(Function))
})

it('refuses to resume when the browser cannot coordinate payments', async () => {
  Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })
  await expect(resumePendingDirectTaxi(wallet, 'regtest', 'transfer-1', 'http://operator.local')).rejects.toThrow(
    'cannot safely coordinate',
  )
})
