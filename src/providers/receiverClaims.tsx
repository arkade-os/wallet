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
import { toXOnlySignerHex, type NetworkName, type ServiceWorkerWallet } from '@arkade-os/sdk'
import { sdkAssetId } from '@arkade-taxi/client'
import {
  TaxiClaimQueue,
  collectHeld,
  isFreeHeld,
  type ClaimQueueSnapshot,
  type RememberedTaxi,
} from '@arkade-taxi/client/wallet'
import { hex } from '@scure/base'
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
  renewalAddresses,
  taxiActivityFromOffer,
  walletClaimWatch,
  watchReceiverClaims,
} from '../lib/receiverClaims'
import { readReceiverTaxis, rememberReceiverTaxi } from '../lib/storage'
import { unreservedCoins } from '../lib/swapRepository'
import { getReceiverTaxiUrlForNetwork } from '../lib/constants'
import { boundedFetch, taxiClient } from '../lib/receiverTaxi'
import { getPendingDirectTaxi, taxiActivityFromPending, withTaxiPaymentLock } from '../lib/directTaxiSend'
import {
  isTaxiReleased,
  pollTaxiActivity,
  readTaxiActivity,
  recordTaxiActivity,
  recordTaxiRelease,
  refreshTaxiActivity,
  releaseTxidOf,
  useTaxiActivity,
  watchTaxiActivity,
  type TaxiActivity,
} from '../lib/taxiActivity'
import { isBoundedSats, isCanonicalTxid } from '../lib/carrierActivity'
import { reconcileTaxiInputReservations, reserveTaxiClaim } from '../lib/taxiInputReservations'
import {
  HeldCollectQueue,
  collectReservations,
  type HeldEntry,
  type HeldSnapshot,
  type HeldView,
} from '../lib/heldCollect'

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

/** Sends a Taxi took back whose payout has not reached this wallet: what that Taxi may hold for it. */
const heldAsSender = (records: readonly TaxiActivity[]) =>
  records.filter(
    (r) => r.role === 'sender' && r.state === 'recovered' && r.returnsTo !== 'receiver' && !releaseTxidOf(r),
  )

const assetOf = ({ asset }: HeldEntry) => {
  try {
    return asset && sdkAssetId({ txid: hex.decode(asset.assetId.txid), groupIndex: asset.assetId.groupIndex })
  } catch {
    // The decoder passes ids the SDK refuses, such as a zero txid: no record names one.
    return undefined
  }
}

const takeHeld = (network: string, collector: HeldCollectQueue | undefined, url: string, listed: HeldEntry[]) => {
  const records = readTaxiActivity(network)
  // A screen names a fare in units in its record's asset, which a record written later would name unchecked.
  const named = (entry: HeldEntry) => {
    if ((entry.asset?.fareUnits ?? '0') === '0') return true
    const record = records.find((r) => r.role === entry.owner && r.taxiUrl === url && r.transferId === entry.transferId)
    const id = assetOf(entry)
    return id !== undefined && record?.assetId === id
  }
  // The client's decoder takes any decimal; the screens format these and throw past the Bitcoin supply.
  const entries = listed.filter(
    (entry) => [entry.owedSats, entry.fareSats, entry.neededSats].every(isBoundedSats) && named(entry),
  )
  for (const entry of entries) if (entry.releaseTxid) recordTaxiRelease(network, url, entry, entry.releaseTxid)
  collector?.update(url, entries)
}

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
  const { svcWallet, reloadWallet, initialized, authState, vtxos, executorSettledCount } = useContext(WalletContext)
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
    if (!svcWallet || !identity || !operatorInfo.url || !operatorInfo.network || !navigator.locks) {
      setCollector(undefined)
      return
    }
    const network = operatorInfo.network
    const next = new HeldCollectQueue({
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
        collectHeld({ client: taxiClient(url, boundedFetch), held, coin, identity: signer }),
      collected: (url, entry) => isTaxiReleased(network, url, entry),
      onCollected: (url, entry, txid) => {
        recordTaxiRelease(network, url, entry, txid)
        reloadRef.current().catch(consoleError)
      },
      onError: (err, key) => consoleError(err, `collecting Taxi transfer ${key} failed`),
    })
    next.setActive(unlockedRef.current)
    setCollector(next)
    return () => next.dispose()
  }, [svcWallet, identity, operatorInfo.url, operatorInfo.network])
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
    if (readReceiverTaxis().some((taxi) => taxi.network === network && taxi.url === url)) return
    let stopped = false
    taxiClient(url)
      .info()
      .then((info) => {
        if (stopped) return
        // No emulator key to check: /v1/info carries none, and every covenant leaf names the operator signer.
        if (info.serverKey !== toXOnlySignerHex(operatorInfo.signerPubkey))
          throw new Error('Configured Taxi uses a different Arkade server')
        remember({ network, url, operatorKey: info.operatorKey })
      })
      .catch((err) => consoleError(err, 'could not watch configured Taxi'))
    return () => {
      stopped = true
    }
  }, [unlocked, operatorInfo.url, operatorInfo.network, operatorInfo.signerPubkey, remember])

  useEffect(() => {
    if (!queue || !unlocked || !svcWallet || !operatorInfo.url) return
    const taxis = readReceiverTaxis().filter((taxi) => taxi.network === operatorInfo.network)
    if (taxis.length === 0) return
    let stop = () => {}
    let stopped = false
    // A Taxi binds the address its request named, so every address Receive may have shown is watched.
    const watch = (receiverAddresses: string[], senderKey?: string) => {
      if (stopped || receiverAddresses.length === 0) return
      stop = watchReceiverClaims(
        walletClaimWatch({
          operatorInfo,
          taxis,
          receiverAddresses,
          senderKey,
          onHeld: (url, entries) => {
            if (!stopped) takeHeld(operatorInfo.network, collector, url, entries)
          },
          initialOffers: queue.snapshot().offers,
          onOffer: (offer) => {
            if (stopped) return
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
            if (stopped) return
            queue.withdraw(key)
            const record = readTaxiActivity(operatorInfo.network).find(
              (r) => r.role === 'receiver' && claimKey(r.taxiUrl, r.transferId) === key,
            )
            if (record) refreshTaxiActivity(record).catch((err) => consoleError(err, `could not re-read ${key}`))
          },
        }),
      )
    }
    // The contract shown now (the renewal twin once registered), whatever its key; the rows cover earlier sessions.
    Promise.all([
      svcWallet.getAddress().then(
        (address) => [address],
        (err) => {
          consoleError(err, 'could not watch Taxi claims')
          return []
        },
      ),
      renewalAddresses(svcWallet).catch((err) => {
        consoleError(err, 'could not watch Taxi claims at Executor renewal contracts')
        return []
      }),
      Promise.resolve()
        .then(async () => hex.encode(await svcWallet.identity.xOnlyPublicKey()))
        .catch((err) => {
          consoleError(err, 'could not watch what Taxis hold for this wallet as a sender')
          return undefined
        }),
    ])
      .then(([own, renewal, senderKey]) => watch([...new Set([...own, ...renewal])], senderKey))
      .catch((err) => consoleError(err, 'could not watch Taxi claims'))
    return () => {
      stopped = true
      stop()
    }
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
  // By send, not by Taxi: a Taxi may list a send before this wallet sees it recovered, and not list it again.
  const heldSends = useMemo(
    () =>
      JSON.stringify(
        heldAsSender(records)
          .map((r) => claimKey(r.taxiUrl, r.transferId))
          .sort(),
      ),
    [records],
  )
  useEffect(() => {
    if (!unlocked || !svcWallet || !operatorInfo.url) return
    const network = operatorInfo.network
    const remembered = new Set(
      readReceiverTaxis()
        .filter((taxi) => taxi.network === network)
        .map((taxi) => taxi.url),
    )
    const urls = [...new Set((JSON.parse(heldSends) as string[]).map((key) => key.slice(0, key.indexOf(' '))))].filter(
      (url) => url && !remembered.has(url),
    )
    if (urls.length === 0) return
    const stops: (() => void)[] = []
    let stopped = false
    Promise.resolve()
      .then(async () => hex.encode(await svcWallet.identity.xOnlyPublicKey()))
      .then((senderKey) => {
        for (const url of urls) {
          if (stopped) return
          // One watch per Taxi, so that one with nothing left to take stops alone.
          const stop = watchReceiverClaims(
            walletClaimWatch({
              operatorInfo,
              // A payee named this Taxi: it gets no address, and with no operator key none of its claims is trusted.
              taxis: [{ network, url, operatorKey: '' }],
              receiverAddresses: [],
              senderKey,
              onHeld: (_, entries) => {
                if (stopped) return
                const sent = new Set(
                  heldAsSender(readTaxiActivity(network))
                    .filter((r) => r.taxiUrl === url)
                    .map((r) => r.transferId),
                )
                // A payee chose this Taxi: a fare it names may be in any asset, which the screen shows as a bare number.
                takeHeld(
                  network,
                  collector,
                  url,
                  entries.filter((entry) => sent.has(entry.transferId) && isFreeHeld(entry)),
                )
                const open = [...sent].some((id) => {
                  const entry = entries.find((listed) => listed.transferId === id)
                  return !entry || (isFreeHeld(entry) && (entry.state === 'held' || entry.state === 'releasing'))
                })
                if (!open) queueMicrotask(stop)
              },
              onOffer: () => {},
              onGone: () => {},
            }),
          )
          stops.push(stop)
        }
      })
      .catch((err) => consoleError(err, 'could not watch what Taxis hold for this wallet as a sender'))
    return () => {
      stopped = true
      for (const stop of stops) stop()
      for (const url of urls) collector?.update(url, [])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collector, unlocked, svcWallet, operatorInfo.url, operatorInfo.network, heldSends, taxisVersion])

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
