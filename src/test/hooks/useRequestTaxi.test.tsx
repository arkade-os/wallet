import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkAddress } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { TAXI_CHECK_MS, useRequestTaxi, type RequestTaxiAsk } from '../../hooks/useRequestTaxi'
import fixtures from '../fixtures.json'

const RECEIVER = fixtures.lib.bip21.arkAddress
const SCRIPT = hex.encode(ArkAddress.decode(RECEIVER).pkScript)
const SIGNER = 'ab'.repeat(32)
const KEY = 'cd'.repeat(32)
const operator = {
  network: 'mutinynet',
  url: 'https://ark.test',
  signerPubkey: SIGNER,
  dust: 330n,
  vtxoMinAmount: 1n,
} as never
const holding = (...values: number[]) =>
  ({ getSpendableVtxos: async () => values.map((value) => ({ script: SCRIPT, value })) }) as never
const ask = (over: Partial<RequestTaxiAsk> = {}): RequestTaxiAsk => ({
  url: 'https://taxi.test',
  assetId: 'aa'.repeat(34),
  satoshis: 0,
  receiverAddress: RECEIVER,
  ...over,
})

type Fare = [id: string, currency: 'sats' | 'sameAsset', units: number]
const rule = (asset: string | null, claim: 'recycle' | 'either', fares: Fare[]) => ({
  assetId: asset,
  enabled: true,
  claim,
  maxTopupSats: null,
  unclaimedMode: 'reclaim',
  fares: fares.map(([id, currency, units]) => ({ id, currency, pricing: { kind: 'flat', units: String(units) } })),
})
const taxiInfo = (assetRules: object[]) => ({
  protocolVersion: 1,
  operatorKey: KEY,
  serverKey: SIGNER,
  arkdUrl: 'http://operator.local',
  dust: '330',
  vtxoMinAmount: '1',
  assetRules,
  maxPerPaymentTopupSats: '100000',
  paused: false,
})
// A new URL each time: the client keeps a URL's terms for 30 s.
let taxis = 0
const serve = (body: object | (() => Promise<Response>)) => {
  const url = `https://taxi-request-${++taxis}.test`
  const fetch = vi.fn(async () => (typeof body === 'function' ? body() : new Response(JSON.stringify(body))))
  vi.stubGlobal('fetch', fetch)
  return url
}
const receiveFree = [rule('*', 'either', [['free', 'sats', 0]])]
const receiveBitcoin = [
  rule(null, 'either', [
    ['paid', 'sats', 5],
    ['free', 'sats', 0],
  ]),
]
const asked = (url: string, payer: 'receiver' | 'sender') => ({
  checking: false,
  taxi: { payer, url, operatorKey: KEY },
})

beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useRequestTaxi', () => {
  it.each([
    [330, 'receiver'],
    [329, 'sender'],
  ] as const)('for an asset, with a %i-sat coin, asks the %s to repay', async (coin, payer) => {
    const url = serve(taxiInfo(receiveFree))
    const { result } = renderHook(() => useRequestTaxi(ask({ url }), operator, holding(coin)))
    expect(result.current).toEqual({ checking: true })
    await waitFor(() => expect(result.current).toEqual(asked(url, payer)))
  })

  it('names no Taxi for an asset the Taxi does not carry', async () => {
    const url = serve(taxiInfo([rule(null, 'either', [['free', 'sats', 0]])]))
    const { result } = renderHook(() => useRequestTaxi(ask({ url }), operator, holding(1_000)))
    await waitFor(() => expect(result.current).toEqual({ checking: false, taxi: undefined }))
  })

  it.each([
    [100, 230, 'receiver'],
    [100, 229, undefined],
    [0, 329, 'receiver'],
  ] as const)(
    'for %i sats, with a %i-sat coin, asks the %s to repay through the free fare',
    async (satoshis, coin, payer) => {
      const url = serve(taxiInfo(receiveBitcoin))
      const { result } = renderHook(() =>
        useRequestTaxi(ask({ url, assetId: undefined, satoshis }), operator, holding(coin)),
      )
      await waitFor(() =>
        expect(result.current).toEqual(payer ? asked(url, payer) : { checking: false, taxi: undefined }),
      )
    },
  )

  it('gives up after the wait, and a late answer never changes the request', async () => {
    vi.useFakeTimers()
    let answer!: (response: Response) => void
    const url = serve(() => new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useRequestTaxi(ask({ url }), operator, holding(1_000)))
    await act(async () => vi.advanceTimersByTime(TAXI_CHECK_MS))
    expect(result.current).toEqual({ checking: false, taxi: undefined })
    await act(async () => answer(new Response(JSON.stringify(taxiInfo(receiveFree)))))
    expect(result.current).toEqual({ checking: false, taxi: undefined })
  })

  it('checks again for a new address, never showing the old answer for it', async () => {
    const url = serve(taxiInfo(receiveFree))
    const { result, rerender } = renderHook(
      ({ address }) => useRequestTaxi(ask({ url, receiverAddress: address }), operator, holding(1_000)),
      {
        initialProps: { address: RECEIVER },
      },
    )
    await waitFor(() => expect(result.current).toEqual(asked(url, 'receiver')))
    rerender({ address: fixtures.lib.address.ark[1].address })
    expect(result.current).toEqual({ checking: true })
    await waitFor(() => expect(result.current).toEqual(asked(url, 'sender')))
  })

  it('checks again when a disabled request returns, never showing the old answer for it', async () => {
    const url = serve(taxiInfo(receiveFree))
    const request = ask({ url })
    const initialProps: { request: RequestTaxiAsk | undefined } = { request }
    const { result, rerender } = renderHook(
      ({ request }: { request: RequestTaxiAsk | undefined }) => useRequestTaxi(request, operator, holding(1_000)),
      { initialProps },
    )
    await waitFor(() => expect(result.current).toEqual(asked(url, 'receiver')))
    rerender({ request: undefined })
    expect(result.current).toEqual({ checking: false })
    rerender({ request })
    expect(result.current).toEqual({ checking: true })
    await waitFor(() => expect(result.current).toEqual(asked(url, 'receiver')))
  })

  it('checks nothing without a Taxi URL', () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { result } = renderHook(() => useRequestTaxi(undefined, operator, holding(1_000)))
    expect(result.current).toEqual({ checking: false })
    expect(fetch).not.toHaveBeenCalled()
  })
})
