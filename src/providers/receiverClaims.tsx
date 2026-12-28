import {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type {
  ClaimQueueSnapshot,
  HeldEntry,
  HeldSnapshot,
  HeldView,
  ReceiveSession,
  ReceiveSessionSnapshot,
  RememberedTaxi,
} from '@arkade-taxi/client/wallet'
import ErrorBoundary from '../components/ErrorBoundary'
import SheetModal from '../components/SheetModal'
import ClaimSheet from '../screens/Wallet/Receive/ClaimSheet'
import { ConfigContext } from './config'
import { OperatorContext } from './operator'
import { WalletContext } from './wallet'
import { useTranslation } from './language'
import { extractError } from '../lib/error'
import { ClaimSpent, CovenantSpendBusyError, offerKey, receiverFareOf } from '../lib/receiverClaims'
import { rememberReceiverTaxi } from '../lib/storage'
import { taxiWallet } from '../lib/taxi'
import { consoleError } from '../lib/logs'

const EMPTY_CLAIMS: ClaimQueueSnapshot = { offers: [], plans: new Map(), errors: new Map(), spent: new Set() }
const EMPTY_HELD: HeldSnapshot = { held: new Map() }
const EMPTY_SNAPSHOT: ReceiveSessionSnapshot = { claims: EMPTY_CLAIMS, held: EMPTY_HELD, records: [], taxis: [] }
const emptySnapshot = () => EMPTY_SNAPSHOT
const noSubscribe = () => () => {}

interface ReceiverClaimsContextProps {
  claimsClear: () => boolean
  /** Record a Taxi this wallet named in a request, so its claims are watched from now on. */
  remember: (taxi: RememberedTaxi) => void
  /** The `offerKey` of every verified delivery waiting to be claimed. */
  claimable: ReadonlySet<string>
  /** Put this delivery's claim sheet back in front of the user, even one he put off. */
  openClaim: (key: string) => void
  /** What each watched Taxi holds for this wallet, by `claimKey`. */
  held: ReadonlyMap<string, HeldView>
  /** Collect an entry that charges a fare: the owner's tap on the entry shown. Free entries collect themselves. */
  collect: (key: string, shown: HeldEntry) => void
}

export const ReceiverClaimsContext = createContext<ReceiverClaimsContextProps>({
  claimsClear: () => false,
  remember: (taxi) => void rememberReceiverTaxi(taxi),
  claimable: new Set(),
  openClaim: () => {},
  held: new Map(),
  collect: () => {},
})

const without = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => {
  if (!set.has(id)) return set
  const next = new Set(set)
  next.delete(id)
  return next
}

/** Connects the wallet's claim sheet to the shared Taxi receive session. */
export const ReceiverClaimsProvider = ({ children }: { children: ReactNode }) => {
  const { t } = useTranslation()
  const { operatorInfo } = useContext(OperatorContext)
  const { config, configLoaded } = useContext(ConfigContext)
  const autoClaims = configLoaded && config.autoClaimFreeTaxi !== false && Boolean(navigator.locks)
  const autoClaimsRef = useRef(autoClaims)
  useLayoutEffect(() => {
    autoClaimsRef.current = autoClaims
  }, [autoClaims])
  const { wallet, svcWallet, reloadWallet, initialized, authState, vtxos, executorSettledCount } =
    useContext(WalletContext)
  // As App routes it, only 'locked' is locked ('passwordless' counts); svcWallet survives locking, so it can't tell.
  const unlocked = Boolean(initialized) && authState !== 'locked'
  const unlockedRef = useRef(unlocked)
  useLayoutEffect(() => {
    unlockedRef.current = unlocked
  }, [unlocked])
  const reloadRef = useRef(reloadWallet)
  useLayoutEffect(() => {
    reloadRef.current = reloadWallet
  }, [reloadWallet])
  const vtxosRef = useRef(vtxos)
  useLayoutEffect(() => {
    vtxosRef.current = vtxos
  }, [vtxos])
  const executorSettledRef = useRef(executorSettledCount)
  const [declined, setDeclined] = useState<ReadonlySet<string>>(new Set())
  const [requested, setRequested] = useState<string>()
  const [session, setSession] = useState<ReceiveSession>()
  useLayoutEffect(() => {
    if (!svcWallet || !operatorInfo.url || !operatorInfo.network || !operatorInfo.signerPubkey) {
      setSession(undefined)
      return
    }
    let next: ReceiveSession
    try {
      // Share the worker wallet with ordinary sends. Claims reserve inputs there before signing.
      // The SDK rejects in-flight inputs and rechecks holds after selection (taxiClaimSendExclusion.test.ts).
      next = taxiWallet.receive({
        operatorInfo,
        wallet: svcWallet,
        active: unlockedRef.current,
        automatic: autoClaimsRef.current,
        reload: () => reloadRef.current(),
        getWalletCoins: async () => [...vtxosRef.current.spendable, ...vtxosRef.current.spent],
        onOffer: (offer) => setDeclined((prev) => without(prev, offerKey(offer))),
        onGone: (key) => setRequested((current) => (current === key ? undefined : current)),
        onClaimed: (offer) => setRequested((current) => (current === offerKey(offer) ? undefined : current)),
        onForeground: () => setDeclined(new Set()),
      })
    } catch (error) {
      consoleError(error, 'could not start the Taxi receive session')
      setSession(undefined)
      return
    }
    setSession(next)
    return () => next.dispose()
  }, [
    svcWallet,
    wallet.pubkey,
    operatorInfo.url,
    operatorInfo.network,
    operatorInfo.signerPubkey,
    operatorInfo.checkpointTapscript,
    operatorInfo.dust,
    operatorInfo.vtxoMinAmount,
    operatorInfo.vtxoTreeExpiry,
  ])
  useLayoutEffect(() => {
    session?.setActive(unlocked)
  }, [session, unlocked])
  useLayoutEffect(() => {
    session?.setAutomatic(autoClaims)
  }, [session, autoClaims])
  useEffect(() => {
    if (executorSettledRef.current === executorSettledCount) return
    executorSettledRef.current = executorSettledCount
    session?.resync()
  }, [session, executorSettledCount])
  useEffect(() => {
    session?.wake()
  }, [session, vtxos])

  const snapshot = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? emptySnapshot)
  const { offers, busy, plans, errors, spent } = snapshot.claims
  const held = snapshot.held.held
  const remember = useCallback(
    (taxi: RememberedTaxi) => {
      if (session) session.remember(taxi)
      else rememberReceiverTaxi(taxi)
    },
    [session],
  )
  const collect = useCallback((key: string, shown: HeldEntry) => session?.collect(key, shown), [session])

  const current = unlocked
    ? requested !== undefined
      ? offers.find((offer) => offerKey(offer) === requested)
      : offers.find((offer) => !declined.has(offerKey(offer)))
    : undefined
  const currentKey = current && offerKey(current)
  const plan = currentKey ? plans.get(currentKey) : undefined
  const failure = currentKey ? errors.get(currentKey) : undefined
  const error = !failure
    ? ''
    : failure instanceof CovenantSpendBusyError
      ? t('transaction.taxiClaimBusy')
      : extractError(failure instanceof ClaimSpent ? failure.reason : failure)
  const claiming = Boolean(busy)
  const showClaim =
    Boolean(current) &&
    (!autoClaims ||
      requested !== undefined ||
      spent.has(currentKey!) ||
      Boolean(error) ||
      (receiverFareOf(current!.claim)?.units ?? 0n) !== 0n ||
      plan?.kind === 'wait-for-reclaim')

  const decline = () => {
    if (currentKey) setDeclined((prev) => new Set(prev).add(currentKey))
    setRequested(undefined)
  }

  const openClaim = useCallback((key: string) => {
    setDeclined((prev) => without(prev, key))
    setRequested(key)
  }, [])

  const claim = () => {
    if (currentKey && !busy) void session?.claim(currentKey).catch(consoleError)
  }

  const claimable = useMemo(() => new Set(offers.map(offerKey)), [offers])
  const claimsClear = useCallback(() => {
    const live = session?.snapshot()
    return Boolean(live && !live.claims.busy && !live.claims.offers.length && !live.held.held.size)
  }, [session])
  const value = useMemo(
    () => ({ remember, claimable, openClaim, held, collect, claimsClear }),
    [remember, claimable, openClaim, held, collect, claimsClear],
  )

  return (
    <ReceiverClaimsContext.Provider value={value}>
      {children}
      {unlocked ? (
        <ErrorBoundary>
          <SheetModal isOpen={showClaim} onClose={decline}>
            {current && showClaim ? (
              <ClaimSheet
                claim={current.claim}
                plan={plan}
                claiming={claiming}
                spent={spent.has(offerKey(current))}
                error={error}
                onClaim={claim}
                onDismiss={decline}
              />
            ) : null}
          </SheetModal>
        </ErrorBoundary>
      ) : null}
    </ReceiverClaimsContext.Provider>
  )
}
