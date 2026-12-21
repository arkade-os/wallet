import type { OperatorInfo } from '@arkade-os/sdk'
import { createClaimWatch, type ClaimWatch, type RememberedTaxi } from '@arkade-taxi/client/wallet'
import { consoleError } from './logs'
import { walletArkadeContext } from './receiverTaxi'

export { CovenantSpendBusyError } from '@arkade-taxi/client'
export {
  ClaimSpent,
  claimKey,
  deliveredAssetId,
  offerKey,
  receiverFareOf,
  taxiActivityFromOffer,
  type ClaimPlan,
  type ReceiverClaim,
} from '@arkade-taxi/client/wallet'

export const walletClaimWatch = (args: {
  operatorInfo: Pick<
    OperatorInfo,
    'network' | 'signerPubkey' | 'dust' | 'vtxoMinAmount' | 'vtxoTreeExpiry' | 'checkpointTapscript'
  > & { url: string }
  taxis: readonly RememberedTaxi[]
  receiverAddresses: readonly string[]
  initialOffers?: ClaimWatch['initialOffers']
  onOffer: ClaimWatch['onOffer']
  onGone: ClaimWatch['onGone']
  senderKey?: ClaimWatch['senderKey']
  onHeld?: ClaimWatch['onHeld']
}): ClaimWatch => {
  const { operatorInfo, ...rest } = args
  return createClaimWatch({
    ...rest,
    context: walletArkadeContext(operatorInfo),
    network: operatorInfo.network,
    arkdUrl: operatorInfo.url,
    serverUnrollScript: operatorInfo.checkpointTapscript,
    onError: consoleError,
  })
}
