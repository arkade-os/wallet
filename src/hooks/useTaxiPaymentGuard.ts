import { browserStorage } from '../lib/storage'
import { useCallback, useEffect, useState } from 'react'
import type { IWallet } from '@arkade-os/sdk'
import {
  checkTaxiPayments,
  type TaxiPaymentStatus,
  type PendingAssetPayment,
  type PendingDirectTaxi,
} from '@arkade-taxi/client/wallet'
import { getPendingAssetPayment, getPendingDirectTaxi } from '../lib/directTaxiSend'

export type TaxiGuardState = TaxiPaymentStatus['state']
export interface TaxiPaymentGuard {
  /** No new send may start in any state but 'clear'. In 'pending' the only action the screen may
   * offer is the check of the payment `found` names. */
  state: TaxiGuardState
  /** The journals the last check found. It is that check's finding, so a screen that resolves a
   * payment must stop blocking on its own record rather than wait for this to change. */
  found?: { payment?: PendingDirectTaxi; assetPayment?: PendingAssetPayment }
  /** Where the record that cannot be read lives; set only while state is 'unreadable'. */
  unreadableKey?: string
  retry: () => void
  /** Copies the unreadable record aside, removes it, and checks again. */
  discard: () => void
}

interface TaxiPaymentGuardArgs {
  wallet: IWallet | undefined
  network: string
  serverUrl: string
  /** Stops the check for a record another wallet or network left behind: it can never be read here. */
  paused?: boolean
}

export const useTaxiPaymentGuard = ({ wallet, network, serverUrl, paused }: TaxiPaymentGuardArgs): TaxiPaymentGuard => {
  const [verdict, setVerdict] = useState<TaxiPaymentStatus>({ state: 'checking' })
  const [check, setCheck] = useState(0)

  useEffect(() => {
    if (paused || !wallet) return setVerdict({ state: 'checking' })
    return checkTaxiPayments(
      {
        storage: browserStorage,
        direct: () => getPendingDirectTaxi(wallet, network, serverUrl),
        asset: () => getPendingAssetPayment(wallet, network),
      },
      setVerdict,
    )
  }, [wallet, network, serverUrl, paused, check])

  const retry = useCallback(() => setCheck((previous) => previous + 1), [])
  const discard = useCallback(() => {
    if (verdict.state === 'unreadable' && verdict.discard()) retry()
  }, [verdict, retry])
  return { ...verdict, retry, discard }
}
