import { useCallback, useEffect, useRef, useState } from 'react'
import type { IWallet } from '@arkade-os/sdk'
import {
  getPendingAssetPayment,
  getPendingDirectTaxi,
  UnreadableTaxiPayment,
  type PendingDirectTaxi,
} from '../lib/directTaxiSend'
import { UnreadableAssetPayment, type PendingAssetPayment } from '../lib/pendingAssetPayment'

export type TaxiGuardState = 'checking' | 'clear' | 'pending' | 'unreadable' | 'failed'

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

const RETRY_DELAYS = [1000, 2000, 4000]

const unreadableKeyOf = (error: unknown) =>
  error instanceof UnreadableTaxiPayment || error instanceof UnreadableAssetPayment ? error.key : undefined

type Verdict = Pick<TaxiPaymentGuard, 'state' | 'found' | 'unreadableKey'>

export const useTaxiPaymentGuard = ({ wallet, network, serverUrl, paused }: TaxiPaymentGuardArgs): TaxiPaymentGuard => {
  const [verdict, setVerdict] = useState<Verdict>({ state: 'checking' })
  const [check, setCheck] = useState(0)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const judged = useRef<string | null>(null)

  useEffect(() => {
    if (paused || !wallet) return
    let active = true
    let attempt = 0
    const run = () => {
      setVerdict({ state: 'checking' })
      Promise.all([getPendingDirectTaxi(wallet, network, serverUrl), getPendingAssetPayment(wallet, network)])
        .then(([payment, assetPayment]) => {
          if (!active) return
          setVerdict(
            payment || assetPayment ? { state: 'pending', found: { payment, assetPayment } } : { state: 'clear' },
          )
        })
        .catch((error) => {
          if (!active) return
          const unreadableKey = unreadableKeyOf(error)
          if (unreadableKey !== undefined) {
            judged.current = localStorage.getItem(unreadableKey)
            return setVerdict({ state: 'unreadable', unreadableKey })
          }
          if (attempt >= RETRY_DELAYS.length) return setVerdict({ state: 'failed' })
          timer.current = setTimeout(run, RETRY_DELAYS[attempt++])
        })
    }
    run()
    return () => {
      active = false
      clearTimeout(timer.current)
    }
  }, [wallet, network, serverUrl, paused, check])

  const retry = useCallback(() => setCheck((previous) => previous + 1), [])

  const key = verdict.state === 'unreadable' ? verdict.unreadableKey : undefined
  const discard = useCallback(() => {
    if (key === undefined) return
    const raw = localStorage.getItem(key)
    // Only the record this check judged unreadable: another tab may have put a live payment here
    // while the question was on screen.
    if (raw === null || raw !== judged.current) return retry()
    const copy = `${key}:discarded:${Math.floor(Date.now() / 1000)}`
    // Nothing is lost: without a readable copy the record stays, and the guard stays blocked.
    try {
      localStorage.setItem(copy, raw)
    } catch {
      return
    }
    if (localStorage.getItem(copy) !== raw) return
    localStorage.removeItem(key)
    retry()
  }, [key, retry])

  return { ...verdict, retry, discard }
}
