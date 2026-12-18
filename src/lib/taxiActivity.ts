import { useMemo, useSyncExternalStore } from 'react'
import {
  TaxiActivityStore,
  claimKey,
  taxiActivityTxids as storedTxids,
  type TaxiActivity as StoredTaxiActivity,
} from '@arkade-taxi/client/wallet'
import { atomicToUnits } from './assets'
import { isCanonicalTxid, pluralSats } from './carrierActivity'
import type { HeldEntry } from './heldCollect'
import { prettyHide } from './format'
import { translate } from './i18n'
import { consoleError } from './logs'
import { boundedFetch, taxiClient } from './receiverTaxi'
import type { CarrierReceiptRows } from './swapDisplay'
import { Language, type Tx } from './types'

export { taxiActivityKey } from '@arkade-taxi/client/wallet'

/** A record as stored, plus the release that paid out what its Taxi held, which the store keeps but never reads. */
export type TaxiActivity = StoredTaxiActivity & { releaseTxid?: string }

export const releaseTxidOf = (r: TaxiActivity): string | undefined =>
  isCanonicalTxid(r.releaseTxid) ? r.releaseTxid : undefined

export const taxiActivityTxids = (r: TaxiActivity): string[] => [
  ...storedTxids(r),
  ...[releaseTxidOf(r)].filter((txid): txid is string => Boolean(txid)),
]

export type TaxiTone = 'pending' | 'failed' | 'done' | 'void'

export interface TaxiActivityView {
  label: string
  tone: TaxiTone
  explanation: string
  action: 'claim' | 'check' | 'none'
}

const activityStore = new TaxiActivityStore({
  storage: {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  },
  client: (url) => taxiClient(url, boundedFetch),
  onError: (error, message) => consoleError(error, message),
})

export const readTaxiActivity: (network: string) => TaxiActivity[] = activityStore.read
export const recordTaxiActivity = activityStore.record
export const recordTaxiStatus = activityStore.recordStatus
export const forgetTaxiActivity = activityStore.forget
export const getTaxiActivityVersion = activityStore.getVersion
export const subscribeTaxiActivity = activityStore.subscribe
export const refreshTaxiActivity = activityStore.refresh
export const pollTaxiActivity = (network: string, pageProtocol = window.location.protocol): Promise<void> =>
  activityStore.poll(network, pageProtocol)
export const watchTaxiActivity = (network: string, pageProtocol = window.location.protocol): (() => void) =>
  activityStore.watch(network, { pageProtocol })

export const useTaxiActivity = (network: string): TaxiActivity[] => {
  const version = useSyncExternalStore(subscribeTaxiActivity, getTaxiActivityVersion, getTaxiActivityVersion)
  return useMemo(() => readTaxiActivity(network), [version, network])
}

/** Notes on this wallet's record of `held` the release that paid it out. */
export const recordTaxiRelease = (network: string, url: string, held: HeldEntry, releaseTxid: string): void => {
  if (!isCanonicalTxid(releaseTxid)) return
  const r = readTaxiActivity(network).find(
    (r) => r.role === held.owner && r.taxiUrl === url && r.transferId === held.transferId,
  )
  if (!r || r.releaseTxid === releaseTxid) return
  const next: TaxiActivity = { ...r, releaseTxid }
  recordTaxiActivity(next)
}

/** By claim key alone, so a page that has not heard the entry listed since a reload can tell. */
export const isTaxiReleased = (network: string, key: string): boolean =>
  readTaxiActivity(network).some((r) => claimKey(r.taxiUrl, r.transferId) === key && releaseTxidOf(r))

/** What collecting `held` costs, in the receipt's units. */
export const heldFareText = (
  held: HeldEntry,
  language: Language,
  asset?: { ticker?: string; decimals?: number },
): string =>
  [
    held.fareSats !== '0' && pluralSats(held.fareSats, language),
    held.asset &&
      held.asset.fareUnits !== '0' &&
      `${atomicToUnits(BigInt(held.asset.fareUnits), asset?.decimals ?? 0)} ${asset?.ticker ?? ''}`.trim(),
  ]
    .filter(Boolean)
    .join(' + ')

const view = (
  label: string,
  tone: TaxiTone,
  explanation: string,
  action: TaxiActivityView['action'] = 'none',
): TaxiActivityView => ({ label, tone, explanation, action })

const stateView = (r: TaxiActivity, { claimable = false, pending = false } = {}): TaxiActivityView => {
  const sender = r.role === 'sender'
  switch (r.state) {
    case 'gone':
      return view('common.unknown', 'void', 'transaction.taxiExplainGone')
    case 'quoted':
    case 'locking':
      if (r.submissionPhase === 'failed')
        return view('transaction.carrierFailed', 'failed', 'transaction.taxiExplainFailed', 'check')
      return view(
        'swap.pending',
        'pending',
        !sender
          ? 'transaction.taxiExplainVerifying'
          : pending
            ? 'transaction.taxiExplainUnconfirmed'
            : 'transaction.taxiExplainSending',
        'check',
      )
    case 'locked':
      if (!sender)
        return claimable
          ? view('transaction.carrierClaimable', 'pending', 'transaction.taxiExplainReadyToClaim', 'claim')
          : view('transaction.carrierClaimable', 'pending', 'transaction.taxiExplainVerifying', 'check')
      return r.mode === 'sponsored'
        ? view('transaction.completed', 'done', 'transaction.taxiExplainDelivered')
        : view('transaction.taxiAwaitingClaim', 'pending', 'transaction.taxiExplainAwaitingClaim', 'check')
    case 'recovering':
      return view(
        'transaction.taxiNotClaimed',
        'pending',
        sender || r.returnsTo === 'receiver'
          ? 'transaction.taxiExplainTakingBackForYou'
          : 'transaction.taxiExplainTakingBackForSender',
        'check',
      )
    case 'recovered':
      if (releaseTxidOf(r) && (sender || r.returnsTo === 'receiver'))
        return sender
          ? view('transaction.taxiReturned', 'void', 'transaction.taxiExplainReturnedToYou')
          : view('transaction.completed', 'done', 'transaction.taxiExplainReturnedToYou')
      // The reclaim pays the Taxi alone: the owner is owed a custody row, not a coin.
      return sender || r.returnsTo === 'receiver'
        ? view('transaction.taxiHeld', 'pending', 'transaction.taxiExplainHeldForYou')
        : view('transaction.taxiNotClaimed', 'void', 'transaction.taxiExplainHeldForSender')
    case 'recycled':
    case 'purchased':
      return view(
        'transaction.carrierClaimed',
        'done',
        sender ? 'transaction.taxiExplainClaimedByReceiver' : 'transaction.taxiExplainClaimed',
      )
    case 'expired':
      return view('transaction.taxiNotSent', 'void', 'transaction.taxiExplainNotSent')
    case 'refunded':
      if (sender) return view('transaction.taxiReturned', 'void', 'transaction.taxiExplainReturnedToYou')
      return r.returnsTo === 'receiver'
        ? view('transaction.completed', 'done', 'transaction.taxiExplainReturnedToYou')
        : view('transaction.taxiReturned', 'void', 'transaction.taxiExplainReturnedToSender')
    default:
      return view('common.unknown', 'void', 'transaction.taxiExplainUnknownState')
  }
}

/** What a record means to its owner, as i18n keys, and what they can do about it. */
export const taxiActivityView = (
  r: TaxiActivity,
  options: { claimable?: boolean; pending?: boolean } = {},
): TaxiActivityView => {
  const v = stateView(r, options)
  // The poller records an outcome without touching the journal, which blocks every new send until a check clears it.
  return options.pending && v.action === 'none' && r.state !== 'gone' ? { ...v, action: 'check' } : v
}

/** The receipt's carrier rows, in the shape `carrierDetails` gives a descriptor. */
export const taxiCarrierRows = (
  r: TaxiActivity,
  language = Language.English,
  asset?: { ticker?: string; decimals?: number },
): CarrierReceiptRows => {
  const satsLabel = translate(language, 'common.sats')
  const sats = (value: string) => {
    let formatted: string
    try {
      formatted = pluralSats(value, language)
    } catch {
      return undefined
    }
    return { value: formatted, masked: prettyHide(value, satsLabel) }
  }
  const carrierSats = r.carrierSats ? sats(r.carrierSats) : undefined
  const borrowed = (amount: string) => translate(language, 'transaction.carrierBorrowed', { amount })
  const fare =
    r.fare?.currency === 'sats'
      ? sats(r.fare.units)
      : r.fare && {
          value: `${atomicToUnits(BigInt(r.fare.units), asset?.decimals ?? 0)} ${asset?.ticker ?? ''}`.trim(),
          masked: prettyHide(r.fare.units, asset?.ticker ?? ''),
        }
  return {
    ...(carrierSats && r.mode === 'recycle'
      ? {
          carrierLoan: {
            value: borrowed(carrierSats.value),
            masked: borrowed(carrierSats.masked),
          },
        }
      : {}),
    ...(carrierSats && r.mode && r.mode !== 'recycle' ? { carrierPurchase: carrierSats } : {}),
    ...(fare ? { carrierFare: fare } : {}),
    carrierDelivery: translate(language, taxiActivityView(r).label),
  }
}

/** A row only the record answers for: none of its transactions has reached this wallet's history. */
export const isTaxiOnlyTx = (tx: Pick<Tx, 'taxi' | 'redeemTxid' | 'roundTxid' | 'boardingTxid'>): boolean =>
  Boolean(tx.taxi) && !tx.redeemTxid && !tx.roundTxid && !tx.boardingTxid
