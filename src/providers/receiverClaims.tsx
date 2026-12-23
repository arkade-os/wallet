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
import { type NetworkName, type ServiceWorkerWallet } from '@arkade-os/sdk'
import {
  HeldCollectQueue,
  type HeldEntry,
  type HeldSnapshot,
  type HeldView,
  TaxiClaimQueue,
  collectHeld,
  rememberConfiguredTaxi,
  senderHeldWatch,
  watchReceiverSession,
  watchSenderHeldSession,
  type ClaimQueueSnapshot,
  type RememberedTaxi,
} from '@arkade-taxi/client/wallet'
import ErrorBoundary from '../components/ErrorBoundary'
import SheetModal from '../components/SheetModal'
import ClaimSheet from '../screens/Wallet/Receive/ClaimSheet'
import { ConfigContext } from './config'
import { OperatorContext } from './operator'
import { WalletContext } from './wallet'
import { useTranslation } from './language'
import { extractError } from '../lib/error'
import { consoleError } from '../lib/logs'
import {
  ClaimSpent,
  CovenantSpendBusyError,
  claimKey,
  offerKey,
  receiverFareOf,
  taxiActivityFromOffer,
  walletClaimWatch,
} from '../lib/receiverClaims'
import { browserStorage, readReceiverTaxis, rememberReceiverTaxi } from '../lib/storage'
import { unreservedCoins } from '../lib/swapRepository'
import { getReceiverTaxiUrlForNetwork } from '../lib/constants'
import { boundedFetch, taxiClient } from '../lib/receiverTaxi'
import { getPendingDirectTaxi, taxiActivityFromPending, withTaxiPaymentLock } from '../lib/directTaxiSend'
import {
  confirmSenderReleases,
  expectSenderRelease,
  isTaxiReleased,
  pollTaxiActivity,
  readTaxiActivity,
  recordTaxiActivity,
  recordTaxiRelease,
  refreshTaxiActivity,
  useTaxiActivity,
  watchTaxiActivity,
} from '../lib/taxiActivity'
import { isCanonicalTxid } from '../lib/carrierActivity'
import { collectReservations, reconcileTaxiInputReservations, reserveTaxiClaim } from '../lib/taxiInputReservations'

const RESERVATION_CHECK_MS = 30_000
const EMPTY_QUEUE: ClaimQueueSnapshot = { offers: [], plans: new Map(), errors: new Map(), spent: new Set() }
const emptySnapshot = () => EMPTY_QUEUE
const EMPTY_HELD: HeldSnapshot = { held: new Map() }
const emptyHeld = () => EMPTY_HELD
const noSubscribe = () => () => {}

/** Spendable coins no Taxi payment holds; reads only, so it needs no lock. */
const freeCoins = async (svcWallet: ServiceWorkerWallet, network: string, serverUrl: string) => {
  const [coins, pending] = await Promise.all([
    unreservedCoins(svcWallet),
    getPendingDirectTaxi(svcWallet, network, serverUrl),
  ])
  const held = new Set(pending?.record.attempt?.senderInputs?.map(({ txid, vout }) => `${txid}:${vout}`) ?? [])
  return coins.filter((coin) => !held.has(`${coin.txid}:${coin.vout}`))
}

interface ReceiverClaimsContextProps {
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

/** Watches the claim feed of every Taxi this wallet has named, keeps history's Taxi records current, and asks before
 * charging a receiver. Free claims are processed sequentially. */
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
  const [taxisVersion, setTaxisVersion] = useState(0)
  const [declined, setDeclined] = useState<ReadonlySet<string>>(new Set())
  const [requested, setRequested] = useState<string>()
  const reloadRef = useRef(reloadWallet)
  useLayoutEffect(() => {
    reloadRef.current = reloadWallet
  }, [reloadWallet])
  const identity = svcWallet?.identity
  const [queue, setQueue] = useState<TaxiClaimQueue>()
  const activeQueue = useRef<TaxiClaimQueue>()
  useLayoutEffect(() => {
    if (!svcWallet || !identity || !operatorInfo.url) {
      setQueue(undefined)
      return
    }
    const network = operatorInfo.network
    const next = new TaxiClaimQueue({
      identity,
      automatic: autoClaimsRef.current,
      allowed: () => unlockedRef.current,
      getCoins: async () => {
        await reconcileTaxiInputReservations(svcWallet, network, operatorInfo.url)
        return freeCoins(svcWallet, network, operatorInfo.url)
      },
      coordinate: navigator.locks ? (run) => withTaxiPaymentLock(svcWallet, network, run) : undefined,
      reserve: navigator.locks
        ? (offer, plan) => reserveTaxiClaim(svcWallet, network, operatorInfo.url, offer, plan)
        : undefined,
      reload: () => reloadRef.current().catch(consoleError),
      recordClaim: (offer, plan, claimTxid) => {
        try {
          recordTaxiActivity({
            ...taxiActivityFromOffer(offer),
            state: plan.kind === 'purchase' ? 'purchased' : 'recycled',
            ...(isCanonicalTxid(claimTxid) ? { claimTxid } : {}),
            updatedAt: Math.floor(Date.now() / 1000),
          })
        } finally {
          if (activeQueue.current === next) setRequested((prev) => (prev === offerKey(offer) ? undefined : prev))
        }
      },
      onError: (err, key) => consoleError(err, `claiming Taxi transfer ${key} failed`),
    })
    next.setActive(unlockedRef.current)
    activeQueue.current = next
    setQueue(next)
    return () => {
      activeQueue.current = undefined
      next.dispose()
    }
  }, [
    svcWallet,
    identity,
    operatorInfo.url,
    operatorInfo.network,
    operatorInfo.signerPubkey,
    operatorInfo.checkpointTapscript,
  ])
  useLayoutEffect(() => {
    queue?.setActive(unlocked)
  }, [queue, unlocked])
  useLayoutEffect(() => {
    queue?.setAutomatic(autoClaims)
  }, [queue, autoClaims])
  const { offers, busy, plans, errors, spent } = useSyncExternalStore(
    queue?.subscribe ?? noSubscribe,
    queue?.snapshot ?? emptySnapshot,
  )
  useEffect(() => queue?.wake(), [queue, vtxos])

  const [collector, setCollector] = useState<HeldCollectQueue>()
  useLayoutEffect(() => {
    // A failed /v1/info read keeps the URL and drops the network: the empty journal would erase every kept coin's stamp.
    if (
      !svcWallet ||
      !identity ||
      !URL.canParse(operatorInfo.url) ||
      !operatorInfo.network ||
      !wallet.pubkey ||
      !navigator.locks
    ) {
      setCollector(undefined)
      return
    }
    const network = operatorInfo.network
    const operator = new URL(operatorInfo.url)
    const scope = `${network}:${operator.origin}${operator.pathname.replace(/\/$/, '')}:${wallet.pubkey.slice(-64)}`
    const next = new HeldCollectQueue({
      storage: {
        getItem: (key) => browserStorage.getItem(`${key}:${scope}`) ?? browserStorage.getItem(key),
        setItem: (key, value) => browserStorage.setItem(`${key}:${scope}`, value),
      },
      identity,
      allowed: () => unlockedRef.current,
      getCoins: () => freeCoins(svcWallet, network, operatorInfo.url),
      // Only for the coin this queue holds, which every spendable read leaves out.
      findCoin: async ({ txid, vout }) => {
        const at = (coin: { txid: string; vout: number }) => coin.txid === txid && coin.vout === vout
        const found = (await svcWallet.getVtxos({ withRecoverable: false })).find(at)
        if (!found || found.operatorKeyTweaks) return found
        // That read is the worker's store, which keeps no operator key tweaks; without them the operator refuses the spend.
        const stored = await svcWallet
          .getContractManager()
          .then((manager) => manager.getStoredContractsWithVtxos())
          .catch((err) => {
            consoleError(err, 'resuming a Taxi collect without the operator key tweaks its coin may need')
            return []
          })
        const operatorKeyTweaks = stored.flatMap(({ vtxos }) => vtxos).find(at)?.operatorKeyTweaks
        return operatorKeyTweaks ? { ...found, operatorKeyTweaks } : found
      },
      coordinate: (run) => withTaxiPaymentLock(svcWallet, network, run),
      reservations: collectReservations(svcWallet, network, operatorInfo.url),
      collect: (url, held, coin, signer) =>
        collectHeld({
          client: taxiClient(url, boundedFetch),
          held,
          coin,
          identity: signer,
          beforeSubmit: (txid) => expectSenderRelease(network, url, held, txid),
        }),
      collected: (key) => isTaxiReleased(network, key),
      onCollected: (url, entry, txid) => {
        if (entry.owner === 'receiver') recordTaxiRelease(network, url, entry, txid)
        reloadRef.current().catch(consoleError)
      },
      onError: (err, key) => consoleError(err, `collecting Taxi transfer ${key} failed`),
    })
    next.setActive(unlockedRef.current)
    setCollector(next)
    return () => next.dispose()
  }, [svcWallet, identity, operatorInfo.url, operatorInfo.network, wallet.pubkey])
  useLayoutEffect(() => {
    collector?.setActive(unlocked)
  }, [collector, unlocked])
  const { held } = useSyncExternalStore(collector?.subscribe ?? noSubscribe, collector?.snapshot ?? emptyHeld)
  useEffect(() => collector?.wake(), [collector, vtxos])

  const remember = useCallback((taxi: RememberedTaxi) => {
    if (rememberReceiverTaxi(taxi)) setTaxisVersion((version) => version + 1)
  }, [])

  useEffect(() => {
    const network = operatorInfo.network as NetworkName
    const url = getReceiverTaxiUrlForNetwork(network)
    if (!unlocked || !operatorInfo.url || !url) return
    return rememberConfiguredTaxi({
      network,
      url,
      signerPubkey: operatorInfo.signerPubkey,
      remembered: readReceiverTaxis(),
      info: () => taxiClient(url).info(),
      remember,
      onError: consoleError,
    })
  }, [unlocked, operatorInfo.url, operatorInfo.network, operatorInfo.signerPubkey, remember])

  useEffect(() => {
    if (!queue || !unlocked || !svcWallet || !operatorInfo.url) return
    const taxis = readReceiverTaxis().filter((taxi) => taxi.network === operatorInfo.network)
    if (taxis.length === 0) return
    return watchReceiverSession({
      network: operatorInfo.network,
      wallet: svcWallet,
      createWatch: (receiverAddresses, senderKey) =>
        walletClaimWatch({
          operatorInfo,
          taxis,
          receiverAddresses,
          senderKey,
          initialOffers: queue.snapshot().offers,
          onOffer: (offer) => {
            const key = offerKey(offer)
            try {
              recordTaxiActivity(taxiActivityFromOffer(offer))
            } catch (err) {
              consoleError(err)
            }
            queue.offer(offer)
            setDeclined((prev) => without(prev, key))
          },
          onGone: (key) => {
            queue.withdraw(key)
            setRequested((current) => (current === key ? undefined : current))
            const record = readTaxiActivity(operatorInfo.network).find(
              (r) => r.role === 'receiver' && claimKey(r.taxiUrl, r.transferId) === key,
            )
            if (record) refreshTaxiActivity(record).catch((err) => consoleError(err, `could not re-read ${key}`))
          },
        }),
      readActivity: readTaxiActivity,
      recordRelease: recordTaxiRelease,
      onHeld: (url, entries) => collector?.update(url, entries),
      onError: consoleError,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    queue,
    collector,
    unlocked,
    svcWallet,
    operatorInfo.url,
    operatorInfo.network,
    taxisVersion,
    executorSettledCount,
  ])

  const records = useTaxiActivity(operatorInfo.network)
  useEffect(() => {
    if (unlocked && records.some((r) => r.expectedReleaseTxid && !r.releaseTxid))
      confirmSenderReleases(operatorInfo.network, [...vtxos.spendable, ...vtxos.spent])
  }, [unlocked, records, operatorInfo.network, vtxos])
  const senderWatch = useMemo(
    () =>
      senderHeldWatch(
        records,
        readReceiverTaxis()
          .filter((taxi) => taxi.network === operatorInfo.network)
          .map((taxi) => taxi.url),
      ),
    [records, operatorInfo.network, taxisVersion],
  )
  useEffect(() => {
    if (!unlocked || !svcWallet || !operatorInfo.url || senderWatch.urls.length === 0) return
    const network = operatorInfo.network
    return watchSenderHeldSession({
      network,
      urls: senderWatch.urls,
      wallet: svcWallet,
      createWatch: (url, senderKey) =>
        walletClaimWatch({
          operatorInfo,
          // A payee named this Taxi: it gets no address, and with no operator key none of its claims is trusted.
          taxis: [{ network, url, operatorKey: '' }],
          receiverAddresses: [],
          senderKey,
          onOffer: () => {},
          onGone: () => {},
        }),
      readActivity: readTaxiActivity,
      recordRelease: recordTaxiRelease,
      onHeld: (url, entries) => collector?.update(url, entries),
      onError: consoleError,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    collector,
    unlocked,
    svcWallet,
    operatorInfo.url,
    operatorInfo.network,
    operatorInfo.signerPubkey,
    operatorInfo.checkpointTapscript,
    senderWatch.key,
    taxisVersion,
  ])

  useEffect(() => {
    if (!unlocked || !svcWallet) return
    const network = operatorInfo.network
    let stopped = false
    const reconcile = () => {
      if (!stopped && document.visibilityState === 'visible')
        withTaxiPaymentLock(svcWallet, network, () =>
          reconcileTaxiInputReservations(svcWallet, network, operatorInfo.url),
        ).catch(consoleError)
    }
    // The stream follows open transfers; a read on show catches up a page that slept or an older Taxi.
    const poll = () => {
      if (!stopped && document.visibilityState === 'visible') pollTaxiActivity(network).catch(consoleError)
      reconcile()
    }
    const stopWatching = watchTaxiActivity(network)
    // A journal written before this store existed has no record yet; the rank rule keeps a newer one as it is.
    getPendingDirectTaxi(svcWallet, network, operatorInfo.url)
      .then((pending) => {
        const createdAt = pending?.record.attempt?.quote.expiresAt ?? Math.floor(Date.now() / 1000)
        if (pending) recordTaxiActivity(taxiActivityFromPending(pending.record, createdAt))
      })
      .catch((err) => consoleError(err, 'could not read the pending Taxi payment'))
      .finally(poll)
    const timer = setInterval(reconcile, RESERVATION_CHECK_MS)
    window.addEventListener('focus', poll)
    document.addEventListener('visibilitychange', poll)
    return () => {
      stopped = true
      stopWatching()
      clearInterval(timer)
      window.removeEventListener('focus', poll)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [unlocked, svcWallet, operatorInfo.network, operatorInfo.url])

  useEffect(() => {
    const reoffer = () => {
      if (document.visibilityState === 'visible') {
        setDeclined(new Set())
        queue?.wake()
      }
    }
    window.addEventListener('focus', reoffer)
    document.addEventListener('visibilitychange', reoffer)
    return () => {
      window.removeEventListener('focus', reoffer)
      document.removeEventListener('visibilitychange', reoffer)
    }
  }, [queue])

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
    if (currentKey && !busy) queue?.claim(currentKey).catch(consoleError)
  }

  const claimable = useMemo(() => new Set(offers.map(offerKey)), [offers])
  const collect = useCallback((key: string, shown: HeldEntry) => collector?.collect(key, shown), [collector])
  const value = useMemo(
    () => ({ remember, claimable, openClaim, held, collect }),
    [remember, claimable, openClaim, held, collect],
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
