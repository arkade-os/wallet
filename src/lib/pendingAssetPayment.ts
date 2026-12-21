import { browserStorage } from './storage'
import { assetPaymentJournal } from '@arkade-taxi/client/wallet'
export { UnreadableAssetPayment, type PendingAssetPayment } from '@arkade-taxi/client/wallet'
export const { readAssetPayment, storeAssetPayment, clearAssetPayment } = assetPaymentJournal(browserStorage)
