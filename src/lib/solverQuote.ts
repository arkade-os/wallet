import {
  LIMIT_KEYS,
  quoteOffer,
  orderSolverMarkets,
  rankSolverMarkets,
  solverDirectionKey,
  solverId,
  toAtomic,
  type DiscoveredMarket,
  type OfferPlan,
} from '@arkade-os/solver-discovery'
import { ASSET_CARRIER_SATS, findMarket, QUOTE_OPTIONS, validatePlan } from '@arkade-os/swap/protocol'
import { effectiveSolverRouting } from './solverRouting'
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

/** `validatePlan`, for solvers that list each direction as its own row. `0/0` marks the side a row never
 * pays out, so depositing it is all that row serves, but the SDK refuses it as a disabled side. */
export const validateSwapPlan: typeof validatePlan = (plan, giveBalance, dust) => {
  const { min, max } = LIMIT_KEYS[plan.give]
  if (plan.market[min] !== '0' || plan.market[max] !== '0') return validatePlan(plan, giveBalance, dust)
  const market = { ...plan.market, [min]: '1', [max]: plan.deposit.atomic.toString() }
  return validatePlan({ ...plan, market }, giveBalance, dust)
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
      if (!validateSwapPlan(plan, plan.deposit.atomic, dust)) return plan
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
