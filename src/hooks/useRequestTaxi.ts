import { useEffect, useState } from 'react'
import type { IWallet } from '@arkade-os/sdk'
import type { RequestedTaxi as RequestTaxi, TaxiReceiveRequest } from '@arkade-taxi/client/wallet'
import type { OperatorInfo } from '../providers/operator'
import { taxiWallet } from '../lib/taxi'

export { type RequestedTaxi as RequestTaxi } from '@arkade-taxi/client/wallet'
export type RequestTaxiAsk = TaxiReceiveRequest & { url: string }
type Wallet = Pick<IWallet, 'getSpendableVtxos'>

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
    if (!ask || !key) {
      setSettled(undefined)
      return
    }
    let active = true
    taxiWallet
      .forOperator(operatorInfo, wallet, ask.url)
      .request(ask)
      .then((taxi) => {
        if (active) setSettled({ key, taxi })
      })
    return () => {
      active = false
    }
    // The key names the request; the wallet is left out because its self-heal replaces it mid-request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  if (!key) return { checking: false }
  return settled?.key === key ? { checking: false, taxi: settled.taxi } : { checking: true }
}
