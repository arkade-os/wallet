import type { IWallet } from '@arkade-os/sdk'
import type { OperatorInfo } from '../providers/operator'
import type { AssetRfqSendDeps, PayRailUi } from '@arkade-taxi/client/wallet'
import { SwapRefusal, type Quote, type Swap } from '@arkade-os/swap'
import { taxiWallet } from './taxi'
export { payAssetRequest, PaymentDeclined, type AssetPaymentTerms, type PayRailUi } from '@arkade-taxi/client/wallet'

type PaymentDeps = AssetRfqSendDeps<Quote, Swap>

export const walletAssetRfqDeps = (args: {
  operatorInfo: OperatorInfo
  wallet: IWallet
  ui: PayRailUi
  quoteAssetPayment: PaymentDeps['quoteAssetPayment']
  acceptAssetPayment: PaymentDeps['acceptAssetPayment']
}): PaymentDeps =>
  taxiWallet.assetPayment<Quote, Swap>({
    ...args,
    refusal: (error) => (error instanceof SwapRefusal ? error : undefined),
  })
