import type { IWallet } from '@arkade-os/sdk'
import type { OperatorInfo } from '../providers/operator'
import { boundedFetch } from '@arkade-taxi/client/wallet'
import type { AssetRfqSendDeps, PayRailUi } from './assetRfqWorkflow'
import { walletArkadeContext } from './receiverTaxi'
import { unreservedCoins } from './swapRepository'
import { consoleError } from './logs'
export {
  hasSatsForReceiverTaxi,
  payAssetRequest,
  PaymentDeclined,
  routesToReceiverTaxi,
  type AssetPaymentTerms,
  type PayRailUi,
} from './assetRfqWorkflow'
export const walletAssetRfqDeps = (args: {
  operatorInfo: OperatorInfo
  wallet: IWallet
  ui: PayRailUi
  quoteAssetPayment: AssetRfqSendDeps['quoteAssetPayment']
  acceptAssetPayment: AssetRfqSendDeps['acceptAssetPayment']
}): AssetRfqSendDeps => ({
  wallet: args.wallet,
  arkade: walletArkadeContext(args.operatorInfo),
  ui: args.ui,
  fetch: boundedFetch,
  pageProtocol: window.location.protocol,
  unreservedCoins,
  quoteAssetPayment: args.quoteAssetPayment,
  acceptAssetPayment: args.acceptAssetPayment,
  onError: consoleError,
})
