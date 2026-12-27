import { TaxiUnavailableError } from '@arkade-taxi/client/wallet'
import { TAXI_REFUSAL_TEXT, taxiWallet } from './taxi'

export {
  FailedDirectTaxi,
  PendingDirectTaxi,
  ReturnedDirectTaxi,
  UnreadableTaxiPayment,
  taxiActivityFromPending,
  type DirectTaxiTerms,
} from '@arkade-taxi/client/wallet'

export const {
  getPendingDirectTaxi,
  getPendingAssetPayment,
  withTaxiPaymentLock,
  resumePendingDirectTaxi,
  checkTaxiPayment,
} = taxiWallet

export const sendDirectTaxi: typeof taxiWallet.sendDirectTaxi = async (args) => {
  try {
    return await taxiWallet.sendDirectTaxi(args)
  } catch (cause) {
    if (cause instanceof TaxiUnavailableError)
      throw new Error(`Taxi unavailable: ${TAXI_REFUSAL_TEXT[cause.reason]}`, { cause })
    throw cause
  }
}
