import { describe, expect, it } from 'vitest'
import type { AssetTaxiOffer, BitcoinTaxiOffer } from '@arkade-taxi/client/wallet'
import { planAssetSend, planSubdustSend, planTaxiRequest, taxiParamsFor, taxiTargetFor } from '../../lib/taxiPlan'

const DEFAULT = 'https://taxi.example'
const OTHER = 'http://localhost:7080'
const offer = (mode: AssetTaxiOffer['mode'], units: bigint, fareId = `${mode}-${units}`): AssetTaxiOffer => ({
  mode,
  fareId,
  units,
})
const taxi = (...offers: AssetTaxiOffer[]) => ({ ok: true as const, info: {} as never, offers })
const send = {
  payer: 'receiver' as const,
  amount: 10n,
  balance: 10n,
  sats: 0n,
  dust: 330n,
}

describe('planAssetSend', () => {
  it.each([
    [
      'free recycle, which the receiver repays',
      { taxi: taxi(offer('recycle', 0n), offer('sponsored', 0n)) },
      'recycle',
    ],
    [
      'no recycle without the receiver asking',
      { payer: undefined, balance: 20n, sats: 330n, taxi: taxi(offer('recycle', 0n)) },
      'refuse',
    ],
    ['free sponsored for any receiver', { payer: 'sender', taxi: taxi(offer('sponsored', 0n)) }, 'sponsored'],
    ['a plain send over a paid Taxi', { balance: 11n, sats: 660n, taxi: taxi(offer('sponsored', 1n)) }, 'normal'],
    [
      'paid recycle when a plain send is short',
      { balance: 20n, sats: 335n, taxi: taxi(offer('recycle', 5n)) },
      'recycle',
    ],
    ['paid sponsored when a plain send is short', { balance: 11n, taxi: taxi(offer('sponsored', 1n)) }, 'sponsored'],
    [
      'nothing a priced Taxi cannot fund',
      { balance: 11n, sats: 4n, taxi: taxi(offer('recycle', 5n), offer('sponsored', 2n)) },
      'refuse',
    ],
    ['never purchase on a direct send', { balance: 20n, taxi: taxi(offer('purchase', 0n)) }, 'refuse'],
  ] as const)('chooses %s', (_, changes, kind) => {
    const plan = planAssetSend({ ...send, ...changes })
    expect(plan.kind === 'taxi' ? plan.mode : plan.kind).toBe(kind)
  })

  it('plans the cheapest fare it can fund, and names it', () => {
    const plan = planAssetSend({
      ...send,
      balance: 13n,
      taxi: taxi(offer('sponsored', 9n, 'dear'), offer('sponsored', 2n, 'cheap'), offer('sponsored', 2n, 'later')),
    })
    expect(plan).toEqual({ kind: 'taxi', mode: 'sponsored', fareId: 'cheap', fare: 2n })
  })

  it('counts the change carrier a partial recycle needs', () => {
    const partial = { ...send, balance: 20n, taxi: taxi(offer('recycle', 0n)) }
    expect(planAssetSend({ ...partial, sats: 329n }).kind).toBe('refuse')
    expect(planAssetSend({ ...partial, sats: 330n })).toMatchObject({ mode: 'recycle', fare: 0n })
  })

  it('sends plainly whenever it can: in full, or partly with two carriers', () => {
    expect(planAssetSend({ ...send, payer: undefined }).kind).toBe('normal')
    expect(planAssetSend({ ...send, payer: undefined, balance: 20n, sats: 659n }).kind).toBe('refuse')
    expect(planAssetSend({ ...send, payer: undefined, balance: 20n, sats: 660n }).kind).toBe('normal')
  })

  it("names the Taxi's refusal when nothing else funds the send", () => {
    const paused = { ok: false as const, reason: 'paused' as const }
    expect(planAssetSend({ ...send, balance: 20n, taxi: paused })).toEqual({ kind: 'refuse', taxiRefusal: 'paused' })
  })
})

describe('planSubdustSend', () => {
  const free: BitcoinTaxiOffer = {
    ok: true,
    info: {} as never,
    topup: 330n,
    fare: { id: 'sats' } as never,
    fareUnits: 0n,
    fares: [],
    modes: ['recycle', 'sponsored'],
  }

  it('carries the exact amount for free when the receiver repays', () => {
    expect(planSubdustSend('receiver', free)).toEqual({ kind: 'taxi', mode: 'recycle', fareId: 'sats', fare: 0n })
  })

  it.each([
    ['the receiver did not ask', undefined, free],
    ['the receiver cannot repay', 'sender', free],
    ['the Taxi cannot carry it', 'receiver', { ok: false, reason: 'paused' }],
    ['the fare is not free', 'receiver', { ...free, fareUnits: 1n, modes: ['sponsored'] }],
  ] as const)('sends a plain sub-dust coin when %s', (_, payer, vetted) => {
    expect(planSubdustSend(payer, vetted as BitcoinTaxiOffer)).toEqual({ kind: 'subdust' })
  })
})

describe('planTaxiRequest', () => {
  it.each([
    [{ asset: true, serves: true, freeRecycle: true, canRepay: true }, 'receiver'],
    [{ asset: true, serves: true, freeRecycle: true, canRepay: false }, 'sender'],
    [{ asset: true, serves: true, freeRecycle: false, canRepay: true }, 'sender'],
    [{ asset: true, serves: false, freeRecycle: false, canRepay: true }, undefined],
    [{ asset: false, serves: true, freeRecycle: true, canRepay: true }, 'receiver'],
    [{ asset: false, serves: true, freeRecycle: true, canRepay: false }, undefined],
    [{ asset: false, serves: true, freeRecycle: false, canRepay: true }, undefined],
  ])('asks %o of the sender as %s', (facts, payer) => {
    expect(planTaxiRequest(facts)).toBe(payer)
  })
})

describe('Taxi URL in a request', () => {
  it("names a Taxi only when it is not the network's default", () => {
    expect(taxiParamsFor('receiver', DEFAULT, DEFAULT)).toEqual({ payer: 'receiver' })
    expect(taxiParamsFor('sender', OTHER, DEFAULT)).toEqual({ payer: 'sender', url: OTHER })
    expect(taxiParamsFor('receiver', OTHER, undefined)).toEqual({ payer: 'receiver', url: OTHER })
  })

  it("resolves an unnamed Taxi to the network's default, or to none", () => {
    expect(taxiTargetFor({ payer: 'receiver' }, DEFAULT)).toEqual({ url: DEFAULT, payer: 'receiver' })
    expect(taxiTargetFor({ payer: 'sender', url: OTHER }, DEFAULT)).toEqual({ url: OTHER, payer: 'sender' })
    expect(taxiTargetFor({ payer: 'receiver' }, undefined)).toBeUndefined()
    expect(taxiTargetFor(undefined, DEFAULT)).toBeUndefined()
  })
})
