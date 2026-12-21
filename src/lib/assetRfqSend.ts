import type { IWallet } from '@arkade-os/sdk'
import type { OperatorInfo } from '../providers/operator'
import { boundedFetch, type AssetRfqSendDeps, type PayRailUi } from '@arkade-taxi/client/wallet'
import { SwapRefusal, type Quote, type Swap } from '@arkade-os/swap'
import { walletArkadeContext } from './receiverTaxi'
import { unreservedCoins } from './swapRepository'
import { consoleError } from './logs'
export { payAssetRequest, PaymentDeclined, type AssetPaymentTerms, type PayRailUi } from '@arkade-taxi/client/wallet'

type PaymentDeps = AssetRfqSendDeps<Quote, Swap>

export const walletAssetRfqDeps = (args: {
  operatorInfo: OperatorInfo
  wallet: IWallet
  ui: PayRailUi
  quoteAssetPayment: PaymentDeps['quoteAssetPayment']
  acceptAssetPayment: PaymentDeps['acceptAssetPayment']
}): PaymentDeps => ({
  senderKey: () => args.wallet.identity.xOnlyPublicKey(),
  refusal: (error) => (error instanceof SwapRefusal ? error : undefined),
  arkade: walletArkadeContext(args.operatorInfo),
  ui: args.ui,
  fetch: boundedFetch,
  pageProtocol: window.location.protocol,
  unreservedCoins: () => unreservedCoins(args.wallet),
  quoteAssetPayment: args.quoteAssetPayment,
  acceptAssetPayment: args.acceptAssetPayment,
  onError: consoleError,
})

export const routesToReceiverTaxi = (
  send: { account?: unknown; assets?: { assetId: string; amount: bigint }[] },
  decodedTaxi: { assetId: string } | undefined,
  assetBalance: bigint,
): boolean => {
  const [wanted] = send.assets ?? []
  return Boolean(
    decodedTaxi && !send.account && wanted?.assetId === decodedTaxi.assetId && wanted.amount > assetBalance,
  )
}

export const hasSatsForReceiverTaxi = (liquidSats: number, dust: bigint): boolean =>
  BigInt(Math.floor(liquidSats)) >= dust
