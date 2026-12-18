import type {
  AssetTaxiOffer,
  AssetTaxiOffers,
  Bip21Taxi,
  BitcoinTaxiOffer,
  ProbeRefusal,
  TaxiParams,
} from '@arkade-taxi/client/wallet'

type Payer = TaxiParams['payer']
type TaxiChoice = { kind: 'taxi'; mode: 'recycle' | 'sponsored'; fareId: string; fare: bigint }

export type AssetSendPlan = { kind: 'normal' } | TaxiChoice | { kind: 'refuse'; taxiRefusal?: ProbeRefusal }
export type SubdustSendPlan = { kind: 'subdust' } | TaxiChoice

export interface AssetSendFacts {
  /** Who the request says repays the carrier; recycle needs `receiver`. */
  payer?: Payer
  /** The Taxi's offers for this amount; absent when no Taxi is configured. */
  taxi?: AssetTaxiOffers
  amount: bigint
  /** Asset units the sender holds. */
  balance: bigint
  /** Spendable sats, those on asset coins included. */
  sats: bigint
  dust: bigint
}

// Only recycle and sponsored offers reach it: purchase costs what sponsored does and needs a claim.
const choose = ({ mode, fareId, units }: AssetTaxiOffer): TaxiChoice => ({
  kind: 'taxi',
  mode: mode as TaxiChoice['mode'],
  fareId,
  fare: units,
})

/** Free first, then a plain send, then the cheapest paid Taxi the sender can fund. */
export const planAssetSend = (f: AssetSendFacts): AssetSendPlan => {
  const partial = f.amount < f.balance
  const funds = ({ mode, units }: AssetTaxiOffer) =>
    mode === 'recycle' ? f.sats >= units + (partial ? f.dust : 0n) : f.balance >= f.amount + units
  const cheapest = (mode: AssetTaxiOffer['mode']) =>
    (f.taxi?.ok ? f.taxi.offers : [])
      .filter((offer) => offer.mode === mode && funds(offer))
      .reduce<
        AssetTaxiOffer | undefined
      >((best, offer) => (best && best.units <= offer.units ? best : offer), undefined)
  const recycle = f.payer === 'receiver' ? cheapest('recycle') : undefined
  const sponsored = cheapest('sponsored')
  if (recycle?.units === 0n) return choose(recycle)
  if (sponsored?.units === 0n) return choose(sponsored)
  // A plain partial send pays a carrier for the receiver and another for its own change.
  if (!partial || f.sats >= 2n * f.dust) return { kind: 'normal' }
  const paid = recycle ?? sponsored
  if (paid) return choose(paid)
  return f.taxi?.ok === false ? { kind: 'refuse', taxiRefusal: f.taxi.reason } : { kind: 'refuse' }
}

/** Below dust, only a free recycle keeps the exact amount; otherwise the coin goes plainly. */
export const planSubdustSend = (payer: Payer | undefined, offer: BitcoinTaxiOffer | undefined): SubdustSendPlan =>
  payer === 'receiver' && offer?.ok && offer.fareUnits === 0n && offer.modes.includes('recycle')
    ? { kind: 'taxi', mode: 'recycle', fareId: offer.fare.id, fare: 0n }
    : { kind: 'subdust' }

/** What a receive request asks of its sender: `sender` only matters to an asset bought through the solver. */
export const planTaxiRequest = (f: {
  asset: boolean
  serves: boolean
  freeRecycle: boolean
  canRepay: boolean
}): Payer | undefined =>
  f.serves && f.freeRecycle && f.canRepay ? 'receiver' : f.asset && f.serves ? 'sender' : undefined

export const taxiParamsFor = (payer: Payer, url: string, defaultUrl: string | undefined): TaxiParams =>
  url === defaultUrl ? { payer } : { payer, url }

export const taxiTargetFor = (
  params: TaxiParams | undefined,
  defaultUrl: string | undefined,
): Bip21Taxi | undefined => {
  const url = params?.url ?? defaultUrl
  return params && url ? { url, payer: params.payer } : undefined
}
