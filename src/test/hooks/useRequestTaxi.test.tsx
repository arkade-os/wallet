import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { TAXI_CHECK_MS, useRequestTaxi, type RequestTaxiAsk } from '../../hooks/useRequestTaxi'
import { probeBitcoinTaxi, probeOwnTaxi, vetAssetTaxi, vetBitcoinTaxi } from '../../lib/receiverTaxi'
import fixtures from '../fixtures.json'

vi.mock('../../lib/receiverTaxi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/receiverTaxi')>()),
  arkadeContextOf: () => ({ serverKey: new Uint8Array(32), hrp: 'tark', dust: 330n, vtxoMinAmount: 1n }),
  probeOwnTaxi: vi.fn(),
  probeBitcoinTaxi: vi.fn(),
  vetAssetTaxi: vi.fn(),
  vetBitcoinTaxi: vi.fn(),
}))

const RECEIVER = fixtures.lib.bip21.arkAddress
const SCRIPT = hex.encode(ArkAddress.decode(RECEIVER).pkScript)
const KEY = 'ab'.repeat(32)
const info = { operatorKey: KEY } as never
const operator = { network: 'mutinynet', url: 'https://ark.test', signerPubkey: 'cd'.repeat(32) } as never
const holding = (...values: number[]) =>
  ({ getSpendableVtxos: async () => values.map((value) => ({ script: SCRIPT, value })) }) as never
const ask = (over: Partial<RequestTaxiAsk> = {}): RequestTaxiAsk => ({
  url: 'https://taxi.test',
  assetId: 'aa'.repeat(34),
  satoshis: 0,
  receiverAddress: RECEIVER,
  ...over,
})
const taxi = (payer: 'receiver' | 'sender') => ({ payer, url: 'https://taxi.test', operatorKey: KEY })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(probeOwnTaxi).mockResolvedValue({ ok: true, info })
  vi.mocked(vetAssetTaxi).mockReturnValue({ ok: true, info, offers: [{ mode: 'recycle', fareId: 'free', units: 0n }] })
  vi.mocked(probeBitcoinTaxi).mockResolvedValue({
    ok: true,
    info,
    fares: [
      { fare: { id: 'paid' }, units: 5n },
      { fare: { id: 'free' }, units: 0n },
    ],
  } as never)
  vi.mocked(vetBitcoinTaxi).mockReturnValue({ ok: true, info, modes: ['recycle', 'purchase', 'sponsored'] } as never)
})
afterEach(() => vi.useRealTimers())

describe('useRequestTaxi', () => {
  it.each([
    [330, taxi('receiver')],
    [329, taxi('sender')],
  ])('for an asset, with a %i-sat coin, asks for %o', async (coin, expected) => {
    const { result } = renderHook(() => useRequestTaxi(ask(), operator, holding(coin)))
    expect(result.current).toEqual({ checking: true })
    await waitFor(() => expect(result.current).toEqual({ checking: false, taxi: expected }))
  })

  it('names no Taxi for an asset the Taxi does not carry', async () => {
    vi.mocked(vetAssetTaxi).mockReturnValue({ ok: false, reason: 'asset-not-served' })
    const { result } = renderHook(() => useRequestTaxi(ask(), operator, holding(1_000)))
    await waitFor(() => expect(result.current).toEqual({ checking: false, taxi: undefined }))
  })

  it.each([
    [100, 230, taxi('receiver')],
    [100, 229, undefined],
    [0, 329, taxi('receiver')],
  ])('for %i sats, with a %i-sat coin, asks for %o through the free fare', async (satoshis, coin, expected) => {
    const { result } = renderHook(() => useRequestTaxi(ask({ assetId: undefined, satoshis }), operator, holding(coin)))
    await waitFor(() => expect(result.current).toEqual({ checking: false, taxi: expected }))
    expect(vi.mocked(vetBitcoinTaxi).mock.calls[0][2]).toMatchObject({ fareId: 'free', amount: BigInt(satoshis || 1) })
  })

  it('gives up after the wait, and a late answer never changes the request', async () => {
    vi.useFakeTimers()
    let answer!: (result: Awaited<ReturnType<typeof probeOwnTaxi>>) => void
    vi.mocked(probeOwnTaxi).mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useRequestTaxi(ask(), operator, holding(1_000)))
    await act(async () => vi.advanceTimersByTime(TAXI_CHECK_MS))
    expect(result.current).toEqual({ checking: false, taxi: undefined })
    await act(async () => answer({ ok: true, info }))
    expect(result.current).toEqual({ checking: false, taxi: undefined })
  })

  it('checks again for a new address, never showing the old answer for it', async () => {
    const { result, rerender } = renderHook(
      ({ address }) => useRequestTaxi(ask({ receiverAddress: address }), operator, holding(1_000)),
      {
        initialProps: { address: RECEIVER },
      },
    )
    await waitFor(() => expect(result.current.taxi).toEqual(taxi('receiver')))
    vi.mocked(probeOwnTaxi).mockReturnValue(new Promise(() => {}))
    rerender({ address: fixtures.lib.address.ark[1].address })
    expect(result.current).toEqual({ checking: true })
  })

  it('checks nothing without a Taxi URL', () => {
    const { result } = renderHook(() => useRequestTaxi(undefined, operator, holding(1_000)))
    expect(result.current).toEqual({ checking: false })
    expect(probeOwnTaxi).not.toHaveBeenCalled()
  })
})
