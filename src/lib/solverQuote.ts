import {
  planOffer,
  quoteOffer,
  orderSolverMarkets,
  rankSolverMarkets,
  solverDirectionKey,
  solverId,
  toAtomic,
  type DiscoveredMarket,
  type OfferPlan,
} from '@arkade-os/solver-discovery'
import { ASSET_CARRIER_SATS, BTC_ASSET_ID, findMarket, QUOTE_OPTIONS, validatePlan } from '@arkade-os/swap/protocol'
import { effectiveSolverRouting } from './solverRouting'
import { marketLegId } from './swapMarkets'
import { solverUsage } from './swapRecords'
import { solverHealth } from './solverHealth'
import { getActiveLanguage } from './language'
import { translations } from './i18n'

export class SolverDirectionUnavailable extends Error {
  readonly name: string = 'SolverDirectionUnavailable'
}

export class SolverAmountUnavailable extends SolverDirectionUnavailable {
  readonly name = 'SolverAmountUnavailable'

  constructor(readonly plan: OfferPlan) {
    const lang = getActiveLanguage()
    super(translations[lang].solvers.outOfBounds)
  }
}

export const previewSolverQuote = async (
  markets: DiscoveredMarket[],
  from: string,
  to: string,
  amount: string,
  network: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
  dust: bigint = ASSET_CARRIER_SATS,
): Promise<OfferPlan> => {
  const candidates = markets.flatMap((card) => {
    const pair = findMarket([card], from, to)
    return pair?.market ? [{ card, give: pair.give }] : []
  })
  if (!candidates.length) throw new SolverDirectionUnavailable('Swap unavailable for this pair')
  const first = candidates[0]
  const direction = solverDirectionKey(first.card, first.give, network)
  const prefs = {
    ...effectiveSolverRouting(network, direction, candidates),
    deprioritized: await solverHealth.deprioritized({ network, direction }),
  }
  const enabled = orderSolverMarkets(candidates, { network, preferences: prefs })
  if (!enabled.length) throw new SolverDirectionUnavailable('No enabled solver for this direction')
  const hasNegotiatedSolver = enabled.some(
    ({ card }) => typeof card.discovery_pubkey === 'string' && (card.transports?.nostr?.relays?.length ?? 0) > 0,
  )
  const usage =
    prefs.mode === 'usage'
      ? await solverUsage(
          network,
          direction,
          enabled.map(({ card }) => card),
        ).catch(() => undefined)
      : undefined
  const decimals = (enabled[0].give === 'base' ? enabled[0].card.base_asset : enabled[0].card.quote_asset).decimals
  const ordered = await rankSolverMarkets(enabled, {
    network,
    preferences: { ...prefs, usage },
    amount: { on: 'give', value: toAtomic(amount, decimals) },
    carrierSats: ASSET_CARRIER_SATS,
    fetchImpl,
    signal,
  })
  let invalidPlan: OfferPlan | undefined
  let quoteFailed = false
  let lastError: unknown = new Error('Quote unavailable')
  for (const { card, give } of ordered) {
    if (signal?.aborted) throw signal.reason
    let feedRequested = false
    try {
      const plan = await quoteOffer(card, {
        give,
        giveAmount: amount,
        carrierSats: ASSET_CARRIER_SATS,
        fetchImpl: async (input, init) => {
          feedRequested = true
          return fetchImpl(input, init)
        },
        signal,
        ...QUOTE_OPTIONS,
      })
      // A falsy violation means bounds and dust pass; the composer checks the actual wallet balance.
      if (!validatePlan(plan, plan.deposit.atomic, dust)) return plan
      invalidPlan ??= plan
      lastError = new Error('Amount outside solver bounds')
    } catch (error) {
      if (signal?.aborted) throw error
      quoteFailed = true
      const aborted = error && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
      if (feedRequested && !aborted)
        await solverHealth.record({ network, direction }, solverId(card, network), 'failure')
      lastError = error
    }
  }
  // Preserve an amount violation so the composer can explain why Continue is disabled.
  if (invalidPlan) {
    if (!quoteFailed && !hasNegotiatedSolver) throw new SolverAmountUnavailable(invalidPlan)
    return invalidPlan
  }
  throw lastError
}

/** A plan's price as a decimal string. It came from a decimal feed value, so it always terminates. */
const priceAsDecimal = ({ num, den }: OfferPlan['price']): string => {
  const maxPlaces = den.toString(2).length
  let places = 0
  let digits = num
  while (digits % den !== 0n) {
    if (++places > maxPlaces) throw new Error('price is not a decimal')
    digits *= 10n
  }
  return `${digits / den}e-${places}`
}

/**
 * The smallest or largest deposit, in atomic units, whose payout is within the plan's limits. The planner
 * inverts it, so every charge it applies counts: spread, flat fees, and the carrier charged or returned.
 */
export const giveLimit = (plan: OfferPlan, bound: 'min' | 'max', dust: bigint): bigint | undefined => {
  const limit = plan.limits[bound]
  if (!limit) return undefined
  try {
    const feedValue = priceAsDecimal(plan.price)
    /** The smallest deposit paying at least `wantAmount`. */
    const depositFor = (wantAmount: bigint) =>
      planOffer({
        // the plan's price is already in atomic units
        market: { ...plan.market, price_decimals: 0 },
        give: plan.give,
        wantAmount,
        feedValue,
        carrierSats: ASSET_CARRIER_SATS,
        safetyBps: plan.safetyBps,
      }).deposit.atomic
    const atLeast = (amount: bigint, floor: bigint) => (amount > floor ? amount : floor)
    if (bound === 'max') {
      // one less than what pays a unit too much, as several deposits can round down to the same payout
      const max = depositFor(limit.atomic + 1n) - 1n
      // a returned carrier can exceed the limit by itself, leaving no deposit that fits
      return max < 1n ? undefined : max
    }
    // dust binds the BTC side: the deposit when that is BTC, else the payout
    if (marketLegId(plan.deposit.asset) === BTC_ASSET_ID) return atLeast(depositFor(limit.atomic), dust)
    const receivesBtc = marketLegId(plan.receive.asset) === BTC_ASSET_ID
    return atLeast(depositFor(receivesBtc ? atLeast(limit.atomic, dust) : limit.atomic), 1n)
  } catch {
    // no deposit satisfies the limit, as when the spread takes the whole payout
    return undefined
  }
}
