import { describe, expect, it, vi } from 'vitest'
import { receiverPaidCarrier } from '../../lib/receiverPaidCarrier'

const taxi = vi.hoisted(() => ({ requestReceiveQuote: vi.fn(), verify: vi.fn() }))
vi.mock('@arkade-taxi/client/wallet', async (original) => ({
  ...(await original<typeof import('@arkade-taxi/client/wallet')>()),
  taxiClient: () => ({ requestReceiveQuote: taxi.requestReceiveQuote }),
}))
vi.mock('@arkade-taxi/client', async (original) => ({
  ...(await original<typeof import('@arkade-taxi/client')>()),
  verifyReceiveQuote: taxi.verify,
}))

const fare = (id: string, currency: string, units: string) => ({ id, currency, pricing: { kind: 'flat', units } })
const ctx = {
  serverKey: new Uint8Array(32),
  hrp: 'tark',
  dust: 330n,
  vtxoMinAmount: 1n,
  locktimeDomain: 'time' as const,
  clock: async () => 0n,
  assetId: 'fa'.repeat(34),
  receiverAddress: 'tark1receiver',
  fetch: vi.fn(),
  pageProtocol: 'https:',
}
const payer = { senderKey: new Uint8Array(32), fundingExpiry: 2000n, minimum: 1000n }

describe('receiverPaidCarrier', () => {
  it("asks for the Taxi's free sats fare when the request names none", async () => {
    taxi.verify.mockReturnValue({
      descriptor: { senderKey: 'ab'.repeat(32) },
      quote: { inputExpiryFloor: { kind: 'time', value: '2000' } },
    })
    const info = {
      operatorKey: 'cd'.repeat(32),
      assetRules: [
        {
          assetId: '*',
          fares: [fare('asset', 'sameAsset', '1'), fare('paid', 'sats', '5'), fare('free', 'sats', '0')],
        },
      ],
    }
    await receiverPaidCarrier({ url: 'https://taxi.test', payer: 'receiver' }, info as never, ctx, payer)
    expect(taxi.requestReceiveQuote).toHaveBeenCalledWith(expect.objectContaining({ fareId: 'free' }))
    expect(taxi.verify.mock.calls[0][0].expect).toMatchObject({ fareId: 'free', maxServiceFareSats: 0n })
  })
})
