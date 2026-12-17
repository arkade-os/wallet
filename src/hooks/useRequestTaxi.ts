import { useEffect, useState } from 'react'
import { ArkAddress, type IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { OperatorInfo } from '../providers/operator'
import { consoleError } from '../lib/logs'
import { unreservedCoins } from '../lib/swapRepository'
import { planTaxiRequest } from '../lib/taxiPlan'
import {
  arkadeContextOf,
  boundedFetch,
  probeBitcoinTaxi,
  probeOwnTaxi,
  vetAssetTaxi,
  vetBitcoinTaxi,
  type TaxiParams,
} from '../lib/receiverTaxi'

/** How long a QR that would name the Taxi waits for this check before it shows without it, for good. */
export const TAXI_CHECK_MS = 1_500

export interface RequestTaxi {
  payer: TaxiParams['payer']
  url: string
  operatorKey: string
}

export interface RequestTaxiAsk {
  url: string
  /** Absent for a bitcoin request, which only reaches here below dust. */
  assetId?: string
  satoshis: number
  receiverAddress: string
}

type Wallet = Pick<IWallet, 'getSpendableVtxos'>

/** Whether a recycle claim finds a coin to merge, as planReceiverClaim picks it: one of at least `needed` sats. */
const holdsClaimCoin = async (wallet: Wallet, receiverAddress: string, needed: bigint) => {
  const script = hex.encode(ArkAddress.decode(receiverAddress).pkScript)
  const coins = await unreservedCoins(wallet)
  return coins.some((coin) => coin.script === script && BigInt(coin.value) >= needed)
}

const requestTaxi = async (
  { url, assetId, satoshis, receiverAddress }: RequestTaxiAsk,
  operatorInfo: OperatorInfo,
  wallet?: Wallet,
): Promise<RequestTaxi | undefined> => {
  const ctx = {
    ...arkadeContextOf(operatorInfo, () => Promise.reject(new Error('a Taxi request reads no chain tip'))),
    receiverAddress,
    fetch: boundedFetch,
    pageProtocol: window.location.protocol,
  }
  const canRepay = async (needed: bigint) =>
    wallet
      ? holdsClaimCoin(wallet, receiverAddress, needed).catch((error) => {
          consoleError(error, 'cannot read the coins a Taxi claim would use')
          return false
        })
      : false
  if (assetId) {
    const probe = await probeOwnTaxi(url, { ...ctx, assetId })
    if (!probe.ok) return undefined
    const offers = vetAssetTaxi(probe.info, ctx, { receiverAddress, assetId, amount: 0n })
    const freeRecycle = offers.ok && offers.offers.some(({ mode, units }) => mode === 'recycle' && units === 0n)
    const payer = planTaxiRequest({
      asset: true,
      serves: offers.ok,
      freeRecycle,
      canRepay: freeRecycle && (await canRepay(ctx.dust)),
    })
    return payer && { payer, url, operatorKey: probe.info.operatorKey }
  }
  // With no amount asked, the sender may send the least the Taxi carries, which leaves the most to repay.
  const amount = BigInt(satoshis) > ctx.vtxoMinAmount ? BigInt(satoshis) : ctx.vtxoMinAmount
  const offer = await probeBitcoinTaxi({ url }, ctx, receiverAddress, amount)
  if (!offer.ok) return undefined
  const free = offer.fares.find(({ units }) => units === 0n)
  const vetted = free && vetBitcoinTaxi(offer.info, ctx, { receiverAddress, amount, fareId: free.fare.id })
  const freeRecycle = Boolean(vetted?.ok && vetted.modes.includes('recycle'))
  const payer = planTaxiRequest({
    asset: false,
    serves: true,
    freeRecycle,
    canRepay: freeRecycle && (await canRepay(ctx.dust - amount)),
  })
  return payer && { payer, url, operatorKey: offer.info.operatorKey }
}

/** What a receive request asks of its Taxi, settled once per request: checking until then. */
export const useRequestTaxi = (
  ask: RequestTaxiAsk | undefined,
  operatorInfo: OperatorInfo,
  wallet?: Wallet,
): { checking: boolean; taxi?: RequestTaxi } => {
  const key =
    ask &&
    [operatorInfo.url, operatorInfo.signerPubkey, ask.url, ask.assetId ?? '', ask.satoshis, ask.receiverAddress].join(
      ':',
    )
  const [settled, setSettled] = useState<{ key: string; taxi?: RequestTaxi }>()
  useEffect(() => {
    if (!ask || !key) return
    let done = false
    const settle = (taxi?: RequestTaxi) => {
      if (done) return
      done = true
      setSettled({ key, taxi })
    }
    const timer = setTimeout(() => settle(undefined), TAXI_CHECK_MS)
    requestTaxi(ask, operatorInfo, wallet)
      .catch((error) => {
        consoleError(error, 'error checking the Taxi')
        return undefined
      })
      .then(settle)
      .finally(() => clearTimeout(timer))
    return () => {
      done = true
      clearTimeout(timer)
    }
    // The key names the request; the wallet is left out because its self-heal replaces it mid-request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  if (!key) return { checking: false }
  return settled?.key === key ? { checking: false, taxi: settled.taxi } : { checking: true }
}
