import type { IWallet } from '@arkade-os/sdk'
import {
  createTaxiSender,
  TaxiUnavailableError,
  type DirectTaxiSendArgs as TaxiSendArgs,
} from '@arkade-taxi/client/wallet'
import { hex } from '@scure/base'
import type { OperatorInfo } from '../providers/operator'
import { consoleError } from './logs'
import { walletArkadeContext, TAXI_REFUSAL_TEXT } from './receiverTaxi'
import { unreservedCoins } from './swapRepository'
import { readAssetPayment } from './pendingAssetPayment'
import { reserveTaxiInputs } from './taxiInputReservations'
import {
  readTaxiActivity,
  recordTaxiActivity,
  recordTaxiStatus,
  refreshTaxiActivity,
  taxiActivityKey,
  type TaxiActivity,
} from './taxiActivity'

export {
  FailedDirectTaxi,
  PendingDirectTaxi,
  ReturnedDirectTaxi,
  UnreadableTaxiPayment,
  taxiActivityFromPending,
  type DirectTaxiTerms,
} from '@arkade-taxi/client/wallet'

const sender = (operatorInfo?: OperatorInfo, assetPaymentSender?: string, serverUrl = operatorInfo?.url) =>
  createTaxiSender({
    storage: localStorage,
    runExclusive: async (key, run) => {
      if (!navigator.locks) throw new Error('This browser cannot safely coordinate Taxi payments')
      return navigator.locks.request(key, () => {
        if (operatorInfo && assetPaymentSender && readAssetPayment(assetPaymentSender, operatorInfo.network))
          throw new Error('Check asset payment before starting another')
        return run()
      })
    },
    getContext: async () => {
      if (!operatorInfo) throw new Error('Trusted Arkade context is unavailable')
      return walletArkadeContext(operatorInfo)
    },
    serverUnrollScript: hex.decode(operatorInfo?.checkpointTapscript ?? ''),
    unreservedCoins: (wallet) => unreservedCoins(wallet),
    reserveInputs: (wallet, record, inputs) => {
      if (!serverUrl) throw new Error('Trusted Arkade server is unavailable for payment recovery')
      return reserveTaxiInputs(
        wallet,
        record.network,
        serverUrl,
        `taxi-send:${record.taxiUrl}:${record.transferId}`,
        [...inputs],
        Boolean(record.attempt),
      )
    },
    pageProtocol: window.location.protocol,
    recordActivity: recordTaxiActivity,
    recordStatus: recordTaxiStatus,
    onHistoryError: (error) => consoleError(error, 'cannot record the Taxi payment in history'),
  })

export const getPendingDirectTaxi = (wallet: IWallet, network: string, serverUrl: string) =>
  sender(undefined, undefined, serverUrl).getPendingDirectTaxi(wallet, network)

export const withTaxiPaymentLock = <T>(
  wallet: Pick<IWallet, 'identity'>,
  network: string,
  run: (senderKey: string) => Promise<T>,
): Promise<T> => sender().withTaxiPaymentLock(wallet, network, run)

export const getPendingAssetPayment = async (wallet: Pick<IWallet, 'identity'>, network: string) =>
  readAssetPayment(hex.encode(await wallet.identity.xOnlyPublicKey()), network)

export const resumePendingDirectTaxi = (wallet: IWallet, network: string, transferId: string, serverUrl: string) =>
  sender(undefined, undefined, serverUrl).resumePendingDirectTaxi(wallet, network, transferId)

export const checkTaxiPayment = async (record: TaxiActivity, wallet: IWallet | undefined, serverUrl: string) => {
  await refreshTaxiActivity(record)
  const fresh = readTaxiActivity(record.network).find((other) => taxiActivityKey(other) === taxiActivityKey(record))
  if (record.role !== 'sender' || !wallet || !fresh || fresh.state === 'gone') return
  // A failed submission is final only once the payment has expired; the resume then frees its coins.
  if (fresh.submissionPhase === 'failed' && fresh.state !== 'expired') return
  await resumePendingDirectTaxi(wallet, record.network, record.transferId, serverUrl)
}

interface DirectTaxiSendArgs extends Omit<TaxiSendArgs, 'network'> {
  operatorInfo: OperatorInfo
}

export const sendDirectTaxi = async ({ operatorInfo, ...args }: DirectTaxiSendArgs): Promise<string> => {
  try {
    const senderKey = hex.encode(await args.wallet.identity.xOnlyPublicKey())
    return await sender(operatorInfo, senderKey).sendDirectTaxi({ ...args, network: operatorInfo.network })
  } catch (cause) {
    if (cause instanceof TaxiUnavailableError)
      throw new Error(`Taxi unavailable: ${TAXI_REFUSAL_TEXT[cause.reason]}`, { cause })
    throw cause
  }
}
