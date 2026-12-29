import { useMemo, useSyncExternalStore } from 'react'
import {
  type HeldEntry,
  type PendingTaxiRecord,
  releaseTxidOf,
  type TaxiActivity,
  taxiActivityKey,
} from '@arkade-taxi/client/wallet'
import { atomicToUnits } from './assets'
import { pluralSats } from './carrierActivity'
import { prettyHide } from './format'
import { translate, type TranslationDict } from './i18n'
import { taxiWallet } from './taxi'
import type { CarrierReceiptRows } from './swapDisplay'
import { Language, type Tx } from './types'

export { taxiActivityKey, taxiActivityTxids, type TaxiActivity } from '@arkade-taxi/client/wallet'

export type TaxiTone = 'pending' | 'failed' | 'done' | 'void'

export interface TaxiActivityView {
  label: string
  tone: TaxiTone
  explanation: `transaction.${keyof TranslationDict['transaction']}`
  action: 'claim' | 'check' | 'none'
}

const { activity } = taxiWallet
export const forgetTaxiActivity = activity.forget

export const unverifiedRefundCopy = (records: TaxiActivity[]): string | undefined => {
  if (
    !records.length ||
    records.some((r) => {
      if (r.expectedReleaseTxid || r.releaseTxid) return true
      if (r.role === 'sender') return r.state !== 'refunded' || r.returnsTo === 'receiver'
      return r.returnsTo !== 'receiver' || !r.reportedReleaseTxid || !['recovered', 'refunded'].includes(r.state)
    })
  )
    return
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (
      !key ||
      /^(directTaxiPending|pending-asset-payment|taxi-input-reservations|taxi-collect-reservations):/.test(key)
    )
      return
  }
  return JSON.stringify(
    { status: 'unverified', refunds: records },
    [
      'status',
      'refunds',
      'role',
      'network',
      'taxiUrl',
      'transferId',
      'mode',
      'assetId',
      'units',
      'carrierSats',
      'fare',
      'currency',
      'destination',
      'returnsTo',
      'lockupTxid',
      'claimTxid',
      'spentTxid',
      'reportedReleaseTxid',
      'state',
      'submissionPhase',
      'failureCode',
      'failureDetail',
      'updatedAt',
      'createdAt',
    ],
    2,
  )
}

export const useTaxiActivity = (network: string): TaxiActivity[] => {
  const version = useSyncExternalStore(activity.subscribe, activity.getVersion, activity.getVersion)
  return useMemo(() => activity.read(network), [version, network])
}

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
  explanation: TaxiActivityView['explanation'],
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
    case 'refunded':
    case 'recovered': {
      const owner = sender || r.returnsTo === 'receiver'
      if (owner && releaseTxidOf(r))
        return sender
          ? view('transaction.taxiReturned', 'void', 'transaction.taxiExplainReturnedToYou')
          : view('transaction.completed', 'done', 'transaction.taxiExplainReturnedToYou')
      if (owner && (r.expectedReleaseTxid || r.reportedReleaseTxid) && r.state === 'recovered')
        return view('swap.pending', 'pending', 'transaction.taxiExplainPayoutPending')
      if (r.state === 'refunded')
        return owner
          ? view('transaction.taxiRefundReported', 'pending', 'transaction.taxiExplainRefundReported')
          : view('transaction.taxiRefundReported', 'void', 'transaction.taxiExplainReturnedToSender')
      // The reclaim pays the Taxi alone: the owner is owed a custody row, not a coin.
      return owner
        ? view('transaction.taxiHeld', 'pending', 'transaction.taxiExplainHeldForYou')
        : view('transaction.taxiNotClaimed', 'void', 'transaction.taxiExplainHeldForSender')
    }
    case 'recycled':
    case 'purchased':
      return view(
        'transaction.carrierClaimed',
        'done',
        sender ? 'transaction.taxiExplainClaimedByReceiver' : 'transaction.taxiExplainClaimed',
      )
    case 'expired':
      return view('transaction.taxiNotSent', 'void', 'transaction.taxiExplainNotSent')
    default:
      return view('common.unknown', 'void', 'transaction.taxiExplainUnknownState')
  }
}

export const taxiReturnNotice = (record: PendingTaxiRecord): TaxiActivityView['explanation'] | undefined => {
  const key = taxiActivityKey({ ...record, role: 'sender' })
  const last = activity.read(record.network).find((r) => taxiActivityKey(r) === key)
  return last?.lockupTxid === record.expectedTxid && ['expired', 'recovered', 'refunded'].includes(last.state)
    ? stateView(last).explanation
    : undefined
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
