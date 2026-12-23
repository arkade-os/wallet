import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IWallet } from '@arkade-os/sdk'
import { readAssetPayment, storeAssetPayment } from '../../lib/pendingAssetPayment'
import { getPendingAssetPayment, resumePendingDirectTaxi, sendDirectTaxi } from '../../lib/directTaxiSend'
import type { OperatorInfo } from '../../providers/operator'

const pending = {
  quoteId: 'quote-1',
  arkAddress: 'original-recipient',
  assetId: 'asset',
  amount: '500',
  payAmountSats: '1000',
}
const wallet = (byte: number) =>
  ({ identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(byte) } }) as IWallet
const locks = vi.fn(async (_key: string, run: () => Promise<unknown>) => run())
const send = () =>
  sendDirectTaxi({
    wallet: wallet(1),
    operatorInfo: { network: 'regtest' } as OperatorInfo,
    taxi: { url: 'https://taxi.example' },
    receiverAddress: 'new-recipient',
    assetId: 'another-asset',
    amount: 1n,
    mode: 'purchase',
    confirmPayment: async () => true,
  })

beforeEach(() => {
  localStorage.clear()
  locks.mockClear()
  Object.defineProperty(navigator, 'locks', { value: { request: locks }, configurable: true })
})

describe('durable pending asset payments', () => {
  it('reads pending state only for the same wallet identity and network', async () => {
    storeAssetPayment('01'.repeat(32), 'regtest', pending)
    expect(await getPendingAssetPayment(wallet(1), 'regtest')).toEqual(pending)
    expect(await getPendingAssetPayment(wallet(2), 'regtest')).toBeUndefined()
    expect(await getPendingAssetPayment(wallet(1), 'bitcoin')).toBeUndefined()
    expect(locks).not.toHaveBeenCalled()
  })

  it('coordinates resumes with the per-wallet Web Lock and fails closed without it', async () => {
    await resumePendingDirectTaxi(wallet(1), 'regtest', 'transfer-1', 'http://operator.local')
    expect(locks).toHaveBeenCalledWith(`directTaxiPending:regtest:${'01'.repeat(32)}`, expect.any(Function))

    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })
    storeAssetPayment('01'.repeat(32), 'regtest', pending)
    expect(await getPendingAssetPayment(wallet(1), 'regtest')).toEqual(pending)
    await expect(resumePendingDirectTaxi(wallet(1), 'regtest', 'transfer-1', 'http://operator.local')).rejects.toThrow(
      'cannot safely coordinate',
    )
    await expect(send()).rejects.toThrow('cannot safely coordinate')
  })

  it('refuses a new direct Taxi send using spare funds while native RFQ is unresolved', async () => {
    storeAssetPayment('01'.repeat(32), 'regtest', pending)
    await expect(send()).rejects.toThrow('Check asset payment')
    expect(readAssetPayment('01'.repeat(32), 'regtest')).toEqual(pending)
  })
})
