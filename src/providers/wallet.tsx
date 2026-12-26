import { ReactNode, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArkNote,
  ServiceWorkerWallet,
  NetworkName,
  SingleKey,
  MnemonicIdentity,
  AssetDetails,
  WalletBalance,
  IVtxoManager,
  IndexedDBWalletRepository,
  IndexedDBContractRepository,
  toXOnlySignerHex,
  type Activity,
  type Identity,
  type ServiceWorkerWalletMode,
} from '@arkade-os/sdk'
import {
  clearStorage,
  readWalletFromStorage,
  saveWalletToStorage,
  readLastSats,
  saveLastSats,
  saveAssetMetadataToStorage,
  readAssetMetadataFromStorage,
  readAllTransactionActivityMetadata,
  CachedAssetDetails,
  ASSET_METADATA_TTL_MS,
  ASSET_METADATA_FAILURE_TTL_MS,
  readAssetMetadataFailuresFromStorage,
  saveAssetMetadataFailuresToStorage,
  type TransactionActivityMetadata,
} from '../lib/storage'
import { NavigationContext, Pages } from './navigation'
import { canOpenWithCachedOperator, getBalance, getUnrolledVtxos, getVtxos, settleVtxos } from '../lib/operator'
import { decodeArkAddress } from '../lib/address'
import { resolveExits, subtractExitedAssets, type ExitRecord } from '../lib/exitHistory'
import { OperatorContext } from './operator'
import { AssetsContext } from './assets'
import { NotificationsContext } from './notifications'
import { FlowContext, type InitInfo } from './flow'
import { arkNoteInUrl } from '../lib/arknote'
import { cashTokenInUrl, deepLinkInUrl } from '../lib/deepLink'
import { assetNameChanged, referencedAssetIds } from '../lib/assets'
import { consoleError } from '../lib/logs'
import { Tx, Vtxo, Wallet } from '../lib/types'
import { activitiesToTxs, getActivities, mergeCashActivities } from '../lib/activityHistory'
import { arkTransactionToTx } from '../lib/transactionHistory'
import { Indexer } from '../lib/indexer'
import { lnSendViews, swapRecordResolver, type LnSendView } from '../lib/swapRecords'
import { clearLnurlPaymentsForReset, createLnurlActivityResolver } from '../lib/lnurlPaymentRepository'
import { createSentActivityResolver, forgetLnurlSends, resumeLnurlConfirmations } from '../lib/lnurlSends'
import { lnurlResyncOnPayment, syncLnurlActivity } from '../lib/lnurlActivitySync'
import { assetSwapRepository, type WalletAssetSwap } from '../lib/swapRepository'
import { nsecToPrivateKey, getPrivateKey, noUserDefinedPassword } from '../lib/privateKey'
import { hasMnemonic, getMnemonic, deriveNostrKeyFromMnemonic } from '../lib/mnemonic'
import { passkeyMnemonic } from '../lib/passkey'
import { resolveWalletMode } from '../lib/walletMode'
import { calcBatchLifetimeMs, calcNextRollover, unsupportedSigner } from '../lib/wallet'
import { hasStoredSecret } from '../lib/secretStore'
import { driverForRecord } from '../lib/signers/drivers'
import { createSignerLink } from '../lib/signers/link'
import { signerIdentity } from '../lib/signers/identity'
import { canJoinBatchSwap, SignerError, type SignerLink, type SignerRecordV1 } from '../lib/signers/types'
import { setLoadingStatus } from '../lib/loadingStatus'
import { hex } from '@scure/base'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { ConfigContext } from './config'
import {
  defaultPassword,
  getExecutorParams,
  getExecutorUrlForNetwork,
  isMainnet,
  maxPercentage,
} from '../lib/constants'
import { AssetIconApprovalManager } from '../lib/assetIconApproval'
import { BackupContext } from './backup'
import { getAssetSwaps } from '@arkade-os/swap/protocol'
import { useTranslation } from '../providers/language'
import { isValidUrl } from '@/lib/validators'
import { isNativeHost } from '../lib/nativeBridge'
import { isNativeAndroid } from '../lib/nativePlatform'
import { reminderVtxos } from '../lib/nativeReminder'
import { ForegroundWallet, watchWalletPayments, type WalletRuntime } from '../lib/walletRuntime'
import { clearNativeBackground } from '../lib/nativeBackground'
import {
  activities as cashActivities,
  issue as issueCashToken,
  claim as claimCashToken,
  refresh as refreshCashTokens,
  inspect as inspectCashToken,
} from '../lib/arkadeCash'
import { mergeCash, type CashRecord } from '../lib/arkadeCashTransfer'
import { encryptedSecretStorage } from '../lib/arkadeCashStore'

const SERVICE_WORKER_ACTIVATION_TIMEOUT_MS = 5_000
const MESSAGE_BUS_INIT_TIMEOUT_MS = 30_000
const DEV_AUTO_INIT_TIMEOUT_MS = 60_000
const DEV_INITIAL_DATA_TIMEOUT_MS = 20_000
const DEV_AUTO_INIT_RELOAD_KEY = 'arkade-dev-auto-init-reload-attempted'
const ASSET_METADATA_FETCH_CONCURRENCY = 4
const ASSET_METADATA_FETCH_TIMEOUT_MS = 5_000

interface InitSvcWorkerWalletParams {
  expectedNetwork?: NetworkName
  operatorUrl: string
  identity: Identity
  retryCount?: number
  maxRetries?: number
  executorUrl?: string
  walletMode?: ServiceWorkerWalletMode
  restoring?: boolean
}

const defaultWallet: Wallet = {
  network: '',
  nextRollover: 0,
}

export type WalletAuthState = 'unknown' | 'passwordless' | 'locked' | 'authenticated'

/** Where the Executor registration started at unlock stands. `no-executor` covers both "not configured" and "the
 * service worker has no executor manager"; `failure` means at least one of the two registrations threw. */
export type ExecutorStatus = 'no-executor' | 'pending' | 'success' | 'failure'

/** What `executorSettled` resolves with. */
export interface ExecutorSettlement {
  status: Exclude<ExecutorStatus, 'pending'>
}

const noExecutorSettlement: ExecutorSettlement = { status: 'no-executor' }

export interface WalletContextProps {
  signerLink?: SignerLink
  cashRecords?: CashRecord[]
  pendingCashToken?: { current?: string }
  issueCash?: (amount: number) => Promise<CashRecord>
  claimCash?: (token: string) => Promise<{ record: CashRecord; swept: number; recovering: number }>
  refreshCash?: () => Promise<CashRecord[]>
  initWallet: (credentials: {
    signer?: SignerRecordV1
    link?: SignerLink
    mnemonic?: string
    privateKey?: Uint8Array
    walletMode?: ServiceWorkerWalletMode
    restoring?: boolean
    /** Onboarding sets this; the unlock paths omit it and keep the flags already stored. */
    passkeyUnlock?: InitInfo['passkeyUnlock']
  }) => Promise<void>
  lockWallet: () => Promise<void>
  resetWallet: () => Promise<void>
  settlePreconfirmed: () => Promise<void>
  unlockWallet: (password: string) => Promise<void>
  unlockWithPasskey: () => Promise<void>
  updateWallet: (w: Wallet | ((prev: Wallet) => Wallet)) => void
  isLocked: () => Promise<boolean>
  reloadWallet: (svcWallet?: WalletRuntime) => Promise<void>
  restartWallet: (executorEnabled?: boolean) => Promise<void>
  /** Native only: closes the wallet for as long as `action` runs, without locking the app. */
  suspendWallet: <T>(action: () => Promise<T>) => Promise<T>
  wallet: Wallet
  walletLoaded: boolean
  svcWallet: WalletRuntime | undefined
  vtxoManager: IVtxoManager | undefined
  txs: Tx[]
  /** History rows before grouping, and deliberately not derived from
   * `assetSwaps`. The restore scan takes its candidates from `sent` rows, and
   * `txs` replaces a swap's funding row with the grouped one the moment its
   * record exists — so feeding it `txs` hides the very tx the record was built
   * from, and no later scan can re-answer that record. */
  ungroupedTxs: Tx[]
  /** Set by the asset-swaps provider, which owns the records. This provider
   * merges them into `txs`; the dependency runs one way, so they travel up
   * rather than being read back down. */
  setAssetSwaps: (swaps: WalletAssetSwap[]) => void
  vtxos: { spendable: Vtxo[]; spent: Vtxo[] }
  balance: WalletBalance['total']
  availableBalance: WalletBalance['available']
  /** Everything the wallet owns, including assets escrowed in a swap covenant,
   * intent-locked or awaiting recovery. Reporting only. */
  assetBalances: WalletBalance['assets']
  /** The subset generic spending will accept — the asset analogue of
   * `availableBalance`. Any selectable amount must come from here. */
  availableAssetBalances: WalletBalance['availableAssets']
  assetMetadataCache: Map<string, CachedAssetDetails>
  setCacheEntry: (assetId: string, details: AssetDetails) => CachedAssetDetails
  iconApprovalManager: AssetIconApprovalManager
  isVerifiedAsset: (assetId: string) => boolean
  dataReady: boolean
  /** Resolves once the unlock-time Executor registration has finished, on success or failure, and on lock, reset
   * and restart. Never rejects; callers that must not wait forever bound it themselves. */
  executorSettled: () => Promise<ExecutorSettlement>
  /** Bumped when a registration settles, for consumers that stopped waiting and need to read again. */
  executorSettledCount: number
  nextNativeReminder?: number
  executorStatus: ExecutorStatus
  /** The worker's first contract sync since setup has not landed: balances and history are stored data. */
  syncing?: boolean
  revalidatingOperator?: boolean
  operatorRevalidationFailed?: boolean
  satsPreview?: number
  booting?: boolean
  loadError: string | null
  dismissLoadError: () => void
  authState: WalletAuthState
  initialized?: boolean
  devAutoInitFailed?: boolean
}
export const WalletContext = createContext<WalletContextProps>({
  cashRecords: [],
  pendingCashToken: {},
  issueCash: async () => {
    throw new Error('Wallet is locked')
  },
  claimCash: async () => {
    throw new Error('Wallet is locked')
  },
  refreshCash: async () => [],
  initWallet: () => Promise.resolve(),
  lockWallet: () => Promise.resolve(),
  resetWallet: () => Promise.resolve(),
  settlePreconfirmed: () => Promise.resolve(),
  unlockWallet: () => Promise.resolve(),
  unlockWithPasskey: () => Promise.resolve(),
  updateWallet: () => {},
  reloadWallet: () => Promise.resolve(),
  restartWallet: () => Promise.resolve(),
  suspendWallet: (action) => action(),
  wallet: defaultWallet,
  walletLoaded: false,
  svcWallet: undefined,
  vtxoManager: undefined,
  isLocked: () => Promise.resolve(true),
  balance: 0,
  availableBalance: 0,
  assetBalances: [],
  availableAssetBalances: [],
  assetMetadataCache: new Map(),
  setCacheEntry: () => ({ cachedAt: 0 }) as CachedAssetDetails,
  iconApprovalManager: new AssetIconApprovalManager(),
  isVerifiedAsset: () => false,
  dataReady: false,
  executorSettled: () => Promise.resolve(noExecutorSettlement),
  executorSettledCount: 0,
  executorStatus: 'no-executor',
  syncing: false,
  loadError: null,
  dismissLoadError: () => {},
  authState: 'unknown',
  txs: [],
  ungroupedTxs: [],
  setAssetSwaps: () => {},
  vtxos: { spendable: [], spent: [] },
  devAutoInitFailed: false,
})

/** The asset legs stored swap records mention.
 *
 * Read straight from the repository rather than from this provider's
 * `assetSwaps` state: that state is published upward by `AssetSwapsProvider`
 * and is still empty on the reload that renders the first history, which is
 * exactly the reload whose rows need naming. A read failure yields no ids
 * rather than failing the reload — an unnamed row beats no wallet. */
const readSwapRecordAssets = async (): Promise<string[]> => {
  try {
    const swaps = (await getAssetSwaps(assetSwapRepository)) as WalletAssetSwap[]
    return swaps.flatMap((swap) => [swap.fromAsset, swap.toAsset])
  } catch (err) {
    consoleError(err, 'failed to read swap records while prefetching asset metadata')
    return []
  }
}

export const WalletProvider = ({ children }: { children: ReactNode }) => {
  const { operatorInfo } = useContext(OperatorContext)
  const { isRegistered } = useContext(AssetsContext)
  const {
    initialiseNostrBackup,
    getCashRecords = () => [],
    backupCashRecords = async () => {},
  } = useContext(BackupContext)
  const { config, updateConfig } = useContext(ConfigContext)
  const { navigate } = useContext(NavigationContext)
  const { setNoteInfo, noteInfo, setDeepLinkInfo, deepLinkInfo } = useContext(FlowContext)
  const { notifyTxSettled } = useContext(NotificationsContext)
  const { t } = useTranslation()

  // One atomic snapshot: the metadata graft must land in the same render as
  // the history it belongs to.
  const [history, setHistory] = useState<{
    activities: Activity[]
    metadata: Record<string, TransactionActivityMetadata>
    lnSends: LnSendView[]
    exits: ExitRecord[]
  }>({ activities: [], metadata: {}, lnSends: [], exits: [] })
  const [assetSwaps, setAssetSwaps] = useState<WalletAssetSwap[]>([])
  const [cashRecords, setCashRecords] = useState<CashRecord[]>([])
  const cashRecordsRef = useRef(cashRecords)
  cashRecordsRef.current = cashRecords
  const cashStoreRef = useRef<ReturnType<typeof encryptedSecretStorage>>()
  const pendingCashToken = useRef<string>()
  const cashKeyRef = useRef<string>()
  const cashDeepLinkHandled = useRef(false)
  const cashMutation = useRef<Promise<unknown>>(Promise.resolve())
  const mutateCash = (action: () => Promise<void>) => {
    cashMutation.current = cashMutation.current.then(action, action)
    return cashMutation.current
  }

  const [wallet, setWallet] = useState(() => readWalletFromStorage() ?? defaultWallet)
  const satsPreview = useMemo(() => readLastSats(wallet.pubkey), [wallet.pubkey])
  const [balance, setBalance] = useState(() => readLastSats(wallet.pubkey) ?? 0)
  const [availableBalance, setAvailableBalance] = useState(0)
  const walletLoaded = true
  const [initialized, setInitialized] = useState<boolean>(false)
  const [svcWallet, setSvcWallet] = useState<WalletRuntime>()
  const signerLink = useRef<SignerLink>()
  const [dataReady, setDataReady] = useState(false)
  const [syncing, setSyncing] = useState(() => Boolean(wallet.pubkey))
  const [operatorRevalidation, setOperatorRevalidation] = useState<'ready' | 'checking' | 'failed'>('ready')
  const revalidatingOperator = operatorRevalidation !== 'ready'
  const [booting, setBooting] = useState(() => Boolean(wallet.pubkey))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [authState, setAuthState] = useState<WalletAuthState>('unknown')
  const [vtxos, setVtxos] = useState<{ spendable: Vtxo[]; spent: Vtxo[] }>({ spendable: [], spent: [] })
  const [assetBalances, setAssetBalances] = useState<WalletBalance['assets']>([])
  const [availableAssetBalances, setAvailableAssetBalances] = useState<WalletBalance['availableAssets']>([])

  const [vtxoManager, setVtxoManager] = useState<IVtxoManager>()

  const hasLoadedOnce = useRef(false)
  // A passkey-unlocked wallet has no default password to test, so whether it is open is whether this session opened it.
  const openedThisSession = useRef(false)
  const assetMetadataCache = useRef<Map<string, CachedAssetDetails>>(readAssetMetadataFromStorage() ?? new Map())
  const assetMetadataFailures = useRef(readAssetMetadataFailuresFromStorage())
  const assetMetadataFetches = useRef(new Set<string>())
  const assetMetadataPrefetchRunning = useRef<{
    pending?: { wallet: WalletRuntime; assetIds: Set<string> }
  } | null>(null)
  // Every asset the UI can still be asked to name (see `referencedAssetIds`).
  // A ref because it gates persistence in `setCacheEntry`, not rendering.
  const referencedAssetIdsRef = useRef<Set<string>>(new Set())
  const iconApprovalManager = useRef(new AssetIconApprovalManager()).current

  // Rows name assets through `assetMetadataCache`, which is a ref, so filling it
  // repaints nothing on its own. The metadata prefetch answers over the network
  // and routinely lands after the first history load, and a restored wallet has
  // an empty cache to start with, so every asset row rendered its truncated id
  // until some unrelated change happened to rebuild this memo — which is why
  // making one new swap named every older row at once. Bumped by `setCacheEntry`
  // when it writes a name that differs from the one already cached.
  const [assetDisplayVersion, setAssetDisplayVersion] = useState(0)

  // Derived rather than merged once at load: the swap records are read from
  // IndexedDB, so they can arrive after the first history load — recomputing on
  // either input is what keeps a cold start from flashing bare funding rows.
  const txs = useMemo(
    () =>
      activitiesToTxs(history.activities, {
        swaps: assetSwaps,
        metadata: history.metadata,
        lnSends: history.lnSends,
        exits: history.exits,
        network: operatorInfo.network,
        assetDisplay: (id) => assetMetadataCache.current.get(id)?.metadata,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [history, assetSwaps, operatorInfo.network, assetDisplayVersion],
  )

  const ungroupedTxs = useMemo(
    () => history.activities.flatMap((activity) => activity.txs).map((tx) => arkTransactionToTx(tx)),
    [history],
  )

  const verifiedAssetsFetched = useRef(false)
  const statusPingInterval = useRef<ReturnType<typeof setInterval>>()
  const reloadTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const lnurlResyncRef = useRef<ReturnType<typeof lnurlResyncOnPayment>>()
  const stopWatchingRef = useRef<() => void>()
  const reinitInProgress = useRef(false)
  const restartForSigner = useRef<string>()
  const initAbortRef = useRef<AbortController | null>(null)
  // One per init session; a session that no longer owns it cannot settle, store an address or reload for the next.
  const executorSessionRef = useRef<{
    signal: AbortSignal
    promise: Promise<ExecutorSettlement>
    resolve: (settlement: ExecutorSettlement) => void
  } | null>(null)
  const [executorStatus, setExecutorStatus] = useState<ExecutorStatus>('no-executor')
  const [executorSettledCount, setExecutorSettledCount] = useState(0)
  const [nextNativeReminder, setNextNativeReminder] = useState<number>()
  // Stable identity: consumers put it in effect dependencies. Reads the live session, so a promise created after
  // the consumer rendered is still the one it gets.
  const executorSettled = useRef(
    (): Promise<ExecutorSettlement> => executorSessionRef.current?.promise ?? Promise.resolve(noExecutorSettlement),
  ).current
  const reinitSvcWalletRef = useRef<((identity: Identity) => Promise<void>) | null>(null)
  // reloadWallet runs from long-lived listeners (service-worker messages, the
  // swap SSE monitor) whose closures captured an early `config` — theme still
  // the default Themes.Auto. Read the live config through a ref so the assets-
  // app auto-enable write below never spreads a stale snapshot and resets the
  // user's saved theme (applyTheme(Auto) then falls back to the OS palette).
  const configRef = useRef(config)
  configRef.current = config
  const walletRef = useRef(wallet)
  walletRef.current = wallet
  // Same hazard: a listener that captured an early `operatorInfo` captured it before
  // the server answered, when the network was still unset. The exit timestamp
  // lookup needs the live one to pick an explorer. Synced after commit rather
  // than during render, so the ref only ever holds a network React actually
  // rendered with — a render that gets discarded must not leave its network
  // behind for `reloadWallet` to pick an explorer from. Declared here, above
  // every effect that reloads, so it is the first to run on the commit that
  // brings the network in.
  const networkRef = useRef(operatorInfo.network)
  const operatorUnreachable = useRef(operatorInfo.unreachable)
  useEffect(() => {
    networkRef.current = operatorInfo.network
    operatorUnreachable.current = operatorInfo.unreachable
  }, [operatorInfo.network, operatorInfo.unreachable])

  // Each init gets its own AbortSignal; lock/reset aborts the current signal
  // with 'lock-reset' so stale paths can decide whether to tear down the SW.
  // A new init aborts the previous with 'init', which means "abandon, don't clear".
  const startInitSession = (): AbortSignal => {
    initAbortRef.current?.abort('init')
    endExecutorSession()
    initAbortRef.current = new AbortController()
    return initAbortRef.current.signal
  }

  const abortInitSession = () => {
    initAbortRef.current?.abort('lock-reset')
    initAbortRef.current = null
    endExecutorSession()
  }

  // Lock, reset and a restarting init: nobody should keep waiting on, or read the address of, the session that ended.
  const endExecutorSession = () => {
    executorSessionRef.current?.resolve(noExecutorSettlement)
    executorSessionRef.current = null
    setExecutorStatus('no-executor')
  }

  const beginExecutorSession = (signal: AbortSignal) => {
    let resolve!: (settlement: ExecutorSettlement) => void
    const promise = new Promise<ExecutorSettlement>((r) => (resolve = r))
    const session = { signal, promise, resolve }
    executorSessionRef.current = session
    setExecutorStatus('pending')
    return session
  }

  const clearIfLockReset = async (svcWallet: WalletRuntime, signal: AbortSignal) => {
    if (!signal.aborted || signal.reason !== 'lock-reset') return
    try {
      await svcWallet.clear()
    } catch (err) {
      consoleError(err, 'Error clearing stale service worker wallet')
    }
  }

  const removeServiceWorkerMessageHandler = () => {
    stopWatchingRef.current?.()
    stopWatchingRef.current = undefined
  }

  const stopWatchingWallet = () => {
    if (statusPingInterval.current) clearInterval(statusPingInterval.current)
    statusPingInterval.current = undefined
    clearTimeout(reloadTimerRef.current)
    reloadTimerRef.current = undefined
    lnurlResyncRef.current?.cancel()
    removeServiceWorkerMessageHandler()
  }

  useEffect(() => {
    const link = signerLink.current
    if (!link || !(svcWallet instanceof ForegroundWallet)) return
    const pause = () => link.cancel()
    const resume = () => {
      if (!svcWallet.closing) void svcWallet.refreshExecutorWatches().catch(consoleError)
    }
    window.addEventListener('arkade-native-paused', pause)
    window.addEventListener('arkade-native-resumed', resume)
    return () => {
      window.removeEventListener('arkade-native-paused', pause)
      window.removeEventListener('arkade-native-resumed', resume)
    }
  }, [svcWallet])

  useEffect(() => {
    return () => {
      if (!isNativeHost() || (!initAbortRef.current && !signerLink.current)) return
      const closing = signerLink.current?.close()
      signerLink.current = undefined
      abortInitSession()
      stopWatchingWallet()
      void Promise.all([closing, ForegroundWallet.close()]).catch(consoleError)
    }
  }, [])

  // Currency identity (flags, fiat rates, fiat-style formatting) must be pinned to
  // asset IDs present in a curated list — never inferred from self-reported tickers,
  // which anyone can mint.
  const isVerifiedAsset = (assetId: string): boolean =>
    Boolean(assetId) && (iconApprovalManager.isVerified(assetId) || isRegistered(assetId))

  const cacheAssetDetails = (assetId: string, details: AssetDetails): CachedAssetDetails => {
    const hasIcon = !!details.metadata?.icon
    const moderated =
      hasIcon && (!iconApprovalManager.isApproved(assetId) || !isValidUrl(details.metadata?.icon ?? ''))
        ? { ...details, metadata: { ...details.metadata, icon: undefined } }
        : details
    const entry: CachedAssetDetails = { ...moderated, cachedAt: Date.now(), hasIcon }
    const previous = assetMetadataCache.current.get(assetId)
    assetMetadataCache.current.set(assetId, entry)
    // Only what `assetDisplay` reads is worth a repaint. A TTL refresh rewriting
    // the same name must not re-derive every row.
    if (assetNameChanged(previous?.metadata, entry.metadata)) setAssetDisplayVersion((version) => version + 1)
    return entry
  }

  const setCacheEntry = (assetId: string, details: AssetDetails): CachedAssetDetails => {
    const entry = cacheAssetDetails(assetId, details)
    if (assetMetadataFailures.current.delete(assetId)) {
      saveAssetMetadataFailuresToStorage(assetMetadataFailures.current)
    }
    saveAssetMetadataToStorage(assetMetadataCache.current, referencedAssetIdsRef.current)
    return entry
  }

  const prefetchAssetMetadata = async (swWallet: WalletRuntime, assetIds: Set<string>) => {
    if (assetMetadataPrefetchRunning.current) {
      // The latest reload is authoritative; coalesce overlapping requests into one follow-up.
      assetMetadataPrefetchRunning.current.pending = { wallet: swWallet, assetIds }
      return
    }
    const run: { pending?: { wallet: WalletRuntime; assetIds: Set<string> } } = {}
    assetMetadataPrefetchRunning.current = run
    try {
      const now = Date.now()
      let failuresChanged = false
      for (const [assetId, expiresAt] of assetMetadataFailures.current) {
        if (expiresAt <= now) {
          assetMetadataFailures.current.delete(assetId)
          failuresChanged = true
        }
      }
      const ids = [...assetIds].filter((assetId) => {
        const cached = assetMetadataCache.current.get(assetId)
        if (cached && now - cached.cachedAt < ASSET_METADATA_TTL_MS) return false
        if ((assetMetadataFailures.current.get(assetId) ?? 0) > now) return false
        if (assetMetadataFetches.current.has(assetId)) return false
        assetMetadataFetches.current.add(assetId)
        return true
      })
      let nextIndex = 0
      let cacheChanged = false

      const fetchNext = async () => {
        while (nextIndex < ids.length) {
          const assetId = ids[nextIndex++]
          let timeout: ReturnType<typeof setTimeout> | undefined
          let request: Promise<AssetDetails | undefined> | undefined
          let timedOut = false
          try {
            request = Promise.resolve().then(() => swWallet.assetManager.getAssetDetails(assetId))
            const meta = await Promise.race([
              request,
              new Promise<never>((_, reject) => {
                timeout = setTimeout(() => {
                  timedOut = true
                  reject(new Error('Asset metadata request timed out'))
                }, ASSET_METADATA_FETCH_TIMEOUT_MS)
              }),
            ])
            if (meta) {
              cacheAssetDetails(assetId, meta)
              cacheChanged = true
              failuresChanged ||= assetMetadataFailures.current.delete(assetId)
            } else {
              assetMetadataFailures.current.set(assetId, Date.now() + ASSET_METADATA_FAILURE_TTL_MS)
              failuresChanged = true
            }
          } catch (err) {
            assetMetadataFailures.current.set(assetId, Date.now() + ASSET_METADATA_FAILURE_TTL_MS)
            failuresChanged = true
            if (timedOut) {
              saveAssetMetadataFailuresToStorage(assetMetadataFailures.current)
              failuresChanged = false
            }
            consoleError(err, `error prefetching metadata for ${assetId}`)
          } finally {
            if (timeout) clearTimeout(timeout)
            if (timedOut && request) await request.catch(() => undefined)
            assetMetadataFetches.current.delete(assetId)
          }
        }
        if (cacheChanged) {
          saveAssetMetadataToStorage(assetMetadataCache.current, referencedAssetIdsRef.current)
          cacheChanged = false
        }
        if (failuresChanged) {
          saveAssetMetadataFailuresToStorage(assetMetadataFailures.current)
          failuresChanged = false
        }
      }

      await Promise.all(Array.from({ length: Math.min(ASSET_METADATA_FETCH_CONCURRENCY, ids.length) }, fetchNext))
    } finally {
      if (assetMetadataPrefetchRunning.current === run) {
        assetMetadataPrefetchRunning.current = null
        if (run.pending) {
          prefetchAssetMetadata(run.pending.wallet, run.pending.assetIds).catch((err) =>
            consoleError(err, 'Error prefetching asset metadata'),
          )
        }
      }
    }
  }

  // wallet is read synchronously in useState initializer above

  const devMnemonic = import.meta.env.VITE_DEV_MNEMONIC as string | undefined
  const devNsec = import.meta.env.VITE_DEV_NSEC as string | undefined
  const isDevAutoInit = import.meta.env.DEV && (Boolean(devMnemonic) || Boolean(devNsec))
  const [devAutoInitFailed, setDevAutoInitFailed] = useState(false)

  // dev-only: auto-initialize wallet from VITE_DEV_MNEMONIC / VITE_DEV_NSEC, bypassing onboarding and unlock
  useEffect(() => {
    if (!isDevAutoInit || devAutoInitFailed) return
    if (initialized) return
    if (!operatorInfo.url) return

    let cancelled = false
    let watchdog: ReturnType<typeof setTimeout> | undefined

    const autoInit = async () => {
      try {
        watchdog = setTimeout(() => {
          if (cancelled) return
          consoleError(new Error('Dev wallet auto-init timed out'), 'Dev auto-init watchdog')
          try {
            if (sessionStorage.getItem(DEV_AUTO_INIT_RELOAD_KEY)) {
              setDevAutoInitFailed(true)
              return
            }
            sessionStorage.setItem(DEV_AUTO_INIT_RELOAD_KEY, 'true')
          } catch {
            // keep recovering even if session storage is unavailable
          }
          navigator.serviceWorker
            ?.getRegistration()
            .then((reg) => reg?.unregister())
            .finally(() => window.location.reload())
        }, DEV_AUTO_INIT_TIMEOUT_MS)
        if (cancelled) return
        clearTimeout(watchdog)
        try {
          sessionStorage.removeItem(DEV_AUTO_INIT_RELOAD_KEY)
        } catch {
          // ignore session storage errors
        }
        if (devMnemonic) await initWallet({ mnemonic: devMnemonic })
        else if (devNsec) await initWallet({ privateKey: nsecToPrivateKey(devNsec) })
        setAuthState('authenticated')
      } catch (err) {
        clearTimeout(watchdog)
        if (cancelled) return
        consoleError(err, 'Dev auto-init failed')
        setDevAutoInitFailed(true)
      }
    }

    autoInit()
    return () => {
      cancelled = true
      clearTimeout(watchdog)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operatorInfo.url, initialized, devAutoInitFailed, isDevAutoInit, devMnemonic, devNsec])

  useEffect(() => {
    // skip auth check when dev auto-init will handle it
    if (isDevAutoInit && !devAutoInitFailed) {
      if (!initialized) return
      setAuthState('authenticated')
      return
    }

    if (!wallet.pubkey) {
      setAuthState('authenticated')
      return
    }

    let cancelled = false
    setAuthState('unknown')

    if ((wallet.passkeyPrf || wallet.lockedByBiometrics) && openedThisSession.current) {
      setAuthState('authenticated')
      return
    }

    const detectPasswordState = async () => {
      if (wallet.signer) return true
      if (wallet.passkeyPrf) return false // only its passkey opens it
      if (hasMnemonic()) {
        try {
          await getMnemonic(defaultPassword)
          return true // passwordless
        } catch {
          return false // has custom password
        }
      }
      return noUserDefinedPassword()
    }

    detectPasswordState()
      .then((noPassword) => {
        // The native boot asks for the password of a wallet that it restores from the vault.
        const opened = isNativeHost() && openedThisSession.current
        if (!cancelled) setAuthState(noPassword ? 'passwordless' : opened ? 'authenticated' : 'locked')
      })
      .catch(() => {
        if (!cancelled) setAuthState('locked')
      })

    return () => {
      cancelled = true
    }
  }, [wallet.pubkey, wallet.signer?.driver])

  // Local history must be usable even when the swap client's restore needs the indexer.
  const wasOperatorUnreachable = useRef(operatorInfo.unreachable)
  useEffect(() => {
    const reconnected = wasOperatorUnreachable.current && !operatorInfo.unreachable
    wasOperatorUnreachable.current = operatorInfo.unreachable
    if (!svcWallet) return
    if (reconnected || operatorInfo.unreachable || !operatorInfo.url || !operatorInfo.network)
      reloadWallet().catch(consoleError)
  }, [svcWallet, operatorInfo.unreachable, operatorInfo.url, operatorInfo.network])

  useEffect(() => {
    if (!import.meta.env.DEV || !isDevAutoInit) return
    if (!initialized || dataReady || loadError) return

    const timer = window.setTimeout(() => {
      if (hasLoadedOnce.current) return
      consoleError(new Error('Dev initial wallet data load timed out'), 'Dev initial data watchdog')
      hasLoadedOnce.current = true
      setDataReady(true)
      setBooting(false)
    }, DEV_INITIAL_DATA_TIMEOUT_MS)

    return () => window.clearTimeout(timer)
  }, [initialized, dataReady, loadError, isDevAutoInit])

  // calculate thresholdMs and next rollover
  useEffect(() => {
    if (!initialized || !vtxos || !svcWallet) return
    const computeThresholds = async () => {
      try {
        const allVtxos = await svcWallet.getVtxos({ withRecoverable: true })
        const batchLifetimeMs = await calcBatchLifetimeMs(allVtxos, new Indexer(operatorInfo))
        const thresholdMs = Math.floor((batchLifetimeMs * maxPercentage) / 100)
        const nextRollover = await calcNextRollover(vtxos.spendable, svcWallet, operatorInfo)
        updateWallet((prev) => ({ ...prev, nextRollover, thresholdMs }))
      } catch (err) {
        consoleError(err, 'Error computing rollover thresholds')
      }
    }
    computeThresholds()
  }, [initialized, vtxos, svcWallet, operatorInfo])

  useEffect(() => {
    if (!isNativeAndroid()) return
    if (!initialized || !svcWallet || !vtxos.spendable.length) {
      setNextNativeReminder(undefined)
      return
    }
    let stale = false
    const refresh = async () => {
      const coins = await reminderVtxos(vtxos.spendable, svcWallet, operatorInfo)
      if (stale) return
      const filtered = coins.length !== vtxos.spendable.length
      const deadline = filtered ? await calcNextRollover(coins, svcWallet, operatorInfo) : undefined
      if (!stale) setNextNativeReminder(deadline)
    }
    void refresh().catch(() => {
      if (!stale) setNextNativeReminder(undefined)
    })
    return () => {
      stale = true
    }
  }, [initialized, vtxos, svcWallet, operatorInfo, executorSettledCount])

  // fetch verified assets list once on startup
  useEffect(() => {
    const verifiedUrl = import.meta.env.VITE_VERIFIED_ASSETS_URL
    if (!verifiedUrl || verifiedAssetsFetched.current) return
    if (!initialized) return
    verifiedAssetsFetched.current = true

    fetch(verifiedUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      })
      .then((data) => {
        if (!Array.isArray(data) || !data.every((id) => typeof id === 'string')) {
          throw new Error('Invalid verified assets response')
        }
        iconApprovalManager.setVerifiedAssets(data)
      })
      .catch((err) => consoleError(err, 'Failed to fetch verified assets'))
  }, [initialized])

  // if ark note is present in the URL, decode it and set the note info
  useEffect(() => {
    const dlInfo = deepLinkInUrl()
    if (dlInfo) {
      setDeepLinkInfo(dlInfo)
    }
    const note = arkNoteInUrl()
    if (note) {
      try {
        const { value } = ArkNote.fromString(note)
        setNoteInfo({ note, satoshis: value })
      } catch {
        consoleError(new Error('Invalid note'), 'error decoding ark note ')
      }
    }
    pendingCashToken.current = cashTokenInUrl()
    window.location.hash = ''
  }, [])

  useEffect(() => {
    // Precedence is given to NoteInfo, but they are mutually exclusive because depend on window.location.hash
    if (!initialized || !dataReady) return
    if (!cashDeepLinkHandled.current) {
      cashDeepLinkHandled.current = true
      if (pendingCashToken.current) {
        navigate(Pages.CashClaim)
        return
      }
    }
    if (noteInfo.satoshis) {
      // if voucher present, go to redeem page
      navigate(Pages.NotesRedeem)
      return
    }
    // if app url is present, navigate to it
    if (!deepLinkInfo?.appId) return
    switch (deepLinkInfo?.appId) {
      default:
        navigate(Pages.Wallet)
    }
  }, [initialized, dataReady, noteInfo.satoshis, deepLinkInfo])

  const reloadWallet = async (swWallet: WalletRuntime | undefined = svcWallet) => {
    if (!swWallet) return
    const pubkeyAtStart = walletRef.current.pubkey
    const stillThisWallet = () => walletRef.current.pubkey === pubkeyAtStart
    const isFirstLoad = !hasLoadedOnce.current
    if (isFirstLoad && stillThisWallet()) {
      setLoadError(null)
      setBooting(true)
    }
    try {
      if (isFirstLoad) setLoadingStatus(t('loading.fetchingCoins'))
      const reader = swWallet instanceof ForegroundWallet ? await swWallet.reader() : swWallet
      const vtxos = await getVtxos(reader)
      // Fetched apart from the set above, which must not learn about exits —
      // see `getUnrolledVtxos`. Cheap: the worker answers both from its local
      // repo, so this is a postMessage, not a request.
      const unrolledVtxos = await getUnrolledVtxos(reader)
      if (isFirstLoad) setLoadingStatus(t('loading.fetchingTransactions'))
      const regularActivities = await getActivities(reader)
      const vouchers = await cashActivities(reader, cashRecordsRef.current).catch((error) => {
        consoleError(error, 'Failed to load Arkade Cash activity')
        return []
      })
      const activities = mergeCashActivities([...regularActivities, ...vouchers])
      // Before the metadata snapshot below, not after: `resolveExits` persists
      // what it learns, and the history memo reads a snapshot taken here, so a
      // write that lands after this line stays invisible until the next reload.
      const exits = await resolveExits(unrolledVtxos, networkRef.current)
      const metadata = readAllTransactionActivityMetadata()
      // Read, never resolved here: the swap client owns a send's outcome and
      // has already written it (see providers/swaps), so this pass only picks
      // up what the store says.
      const lnSends = await lnSendViews()
      if (isFirstLoad) setLoadingStatus(t('loading.updatingBalance'))
      const { total, available, assets, availableAssets, unrolled, boarding } = await getBalance(reader)
      if (boarding?.loaded === false) setBalance(-1)
      else setBalance(total - unrolled)
      // An exited coin is no longer Arkade money: it cannot be spent offchain,
      // no batch can lift it back, and this wallet has no path that moves it —
      // the sweep belongs to the exit tool. The SDK's `total` is right for what
      // it claims (every sat the wallet owns), but this headline means the
      // narrower thing, so the bucket is netted out at the display boundary and
      // the exit is explained by a history row instead. `available` already
      // excludes it, so Send, Swap and coin selection need nothing.
      const ownedAssets = subtractExitedAssets(assets, unrolledVtxos)
      // Naming is not a property of the balance sheet. A row names an asset
      // long after the wallet stops holding it — swap the last of an asset away
      // and its swap rows still have to say what was traded — so the prefetch
      // covers every asset the UI can reference, not just the owned ones. Only
      // the owned list was covered before, which is why such a row fell back to
      // a truncated asset id with a letter where its logo belongs, and why the
      // fall happened a day late: the entry survived until the TTL evicted it.
      const referenced = referencedAssetIds({
        owned: ownedAssets,
        rows: activities.flatMap((activity) =>
          activity.txs.flatMap((tx) => (arkTransactionToTx(tx).assets ?? []).map((asset) => asset.assetId)),
        ),
        swaps: await readSwapRecordAssets(),
      })
      if (!stillThisWallet()) return
      referencedAssetIdsRef.current = referenced
      if (isFirstLoad && referenced.size > 0) setLoadingStatus(t('loading.loadingAssetMetadata'))
      if (boarding?.loaded !== false && pubkeyAtStart) saveLastSats(pubkeyAtStart, total - unrolled)
      setAvailableBalance(available)
      setAssetBalances(ownedAssets)
      setAvailableAssetBalances(availableAssets)
      if (ownedAssets.length > 0 && !configRef.current.apps.assets.enabled) {
        const live = configRef.current
        updateConfig({ ...live, apps: { ...live.apps, assets: { enabled: true } } })
      }
      setVtxos(vtxos)
      setHistory({ activities, metadata, lnSends, exits })
      const pendingToken = cashRecordsRef.current.find((record) => record.status === 'unissued')?.token
      if (pendingToken) {
        const report = await inspectCashToken(swWallet, pendingToken).catch((error) => {
          consoleError(error, 'Failed to inspect pending voucher')
          return undefined
        })
        if (report && !cashRecordsRef.current.some((record) => record.id === report.cashId)) {
          await saveCash({
            id: report.cashId,
            action: 'claimed',
            amount: report.amount,
            outcome: report.status,
            issues: report.issues,
            claims: report.claims,
            createdAt: Math.floor(Date.now() / 1000),
            updatedAt: Date.now(),
            status: report.status,
            token: pendingToken,
          })
        }
      }
      if (!hasLoadedOnce.current) {
        hasLoadedOnce.current = true
        setDataReady(true)
        setBooting(false)
      }
      prefetchAssetMetadata(swWallet, referenced).catch((err) => consoleError(err, 'Error prefetching asset metadata'))
    } catch (err) {
      if (!stillThisWallet()) return
      consoleError(err, 'Error reloading wallet')
      if (!hasLoadedOnce.current) {
        setBooting(false)
        setLoadError('Unable to load wallet data. Check your connection and try again.')
      }
    }
  }

  const saveCash = async (record: CashRecord) => {
    await mutateCash(async () => {
      const records = mergeCash(cashRecordsRef.current, [record])
      await cashStoreRef.current?.save(records)
      cashRecordsRef.current = records
      setCashRecords(records)
      void backupCashRecords(records).catch((error) => consoleError(error, 'Arkade Cash backup failed'))
    })
  }

  const issueCash = async (amount: number) => {
    if (!svcWallet || !cashStoreRef.current || !initialized) throw new Error('Unlock the wallet first')
    let result!: CashRecord
    await mutateCash(async () => {
      result = await issueCashToken(svcWallet, amount)
      const records = mergeCash(cashRecordsRef.current, [result])
      await cashStoreRef.current?.save(records)
      cashRecordsRef.current = records
      setCashRecords(records)
      void backupCashRecords(records).catch((error) => consoleError(error, 'Arkade Cash backup failed'))
    })
    return result
  }

  const claimCash = async (token: string) => {
    if (!svcWallet || !cashStoreRef.current || !initialized) throw new Error('Unlock the wallet first')
    let result!: Awaited<ReturnType<typeof claimCashToken>>
    pendingCashToken.current = token
    try {
      await mutateCash(async () => {
        const store = cashStoreRef.current
        if (!store) throw new Error('Unlock the wallet first')
        const previous = cashRecordsRef.current.find((item) => item.token === token)
        result = await claimCashToken(svcWallet, token, previous)
        const records = mergeCash(cashRecordsRef.current, [result.record])
        await store.save(records)
        cashRecordsRef.current = records
        setCashRecords(records)
        void backupCashRecords(records).catch((error) => consoleError(error, 'Arkade Cash backup failed'))
      })
      await reloadWallet(svcWallet)
    } finally {
      pendingCashToken.current = undefined
    }
    return result
  }

  const refreshCash = async () => {
    if (!svcWallet || !cashStoreRef.current) return []
    let result = cashRecordsRef.current
    let statusChanged = false
    await mutateCash(async () => {
      const store = cashStoreRef.current
      if (!store) throw new Error('Unlock the wallet first')
      const previous = cashRecordsRef.current
      result = mergeCash(previous, await refreshCashTokens(svcWallet, previous))
      statusChanged = result.some((next) => {
        const before = previous.find((record) => record.id === next.id)
        return (
          !before ||
          before.status !== next.status ||
          before.outcome !== next.outcome ||
          before.token !== next.token ||
          before.issues.length !== next.issues.length ||
          before.claims.length !== next.claims.length
        )
      })
      await store.save(result)
      cashRecordsRef.current = result
      setCashRecords(result)
      void backupCashRecords(result).catch((error) => consoleError(error, 'Arkade Cash backup failed'))
    })
    if (statusChanged) await reloadWallet(svcWallet)
    return result
  }

  const dismissLoadError = () => {
    setLoadError(null)
    hasLoadedOnce.current = true
    setDataReady(true)
    setBooting(false)
  }

  const initSvcWorkerWallet = async (params: InitSvcWorkerWalletParams): Promise<boolean> => {
    const signal = startInitSession()
    if (svcWallet && signerLink.current) {
      await signerLink.current.close()
      if (signal.aborted) return false
    }
    return runInitAttempt(signal, params.identity, params)
  }

  // Retries inherit the signal minted by the top-level call so a lock/reset
  // that fires between retries is observable via signal.aborted.
  const runInitAttempt = async (
    signal: AbortSignal,
    identity: Identity,
    params: InitSvcWorkerWalletParams,
  ): Promise<boolean> => {
    const {
      operatorUrl,
      expectedNetwork,
      retryCount = 0,
      maxRetries = 2,
      executorUrl,
      walletMode,
      restoring = false,
    } = params
    try {
      setLoadingStatus(t('loading.startingWallet'))
      const manual = Boolean(signerLink.current)
      const mode = manual ? 'static' : (walletMode ?? config.walletMode ?? 'static')
      const settlementConfig = manual
        ? false
        : { vtxoThreshold: wallet.thresholdMs ? Math.floor(wallet.thresholdMs / 1000) : 1 }

      const openServiceWorkerWallet = async () => {
        const walletRepository = new IndexedDBWalletRepository()
        const contractRepository = new IndexedDBContractRepository()

        // Zombie SW detection and IndexedDB warmup are independent — run them
        // concurrently. The zombie ping timeout is 500ms: alive workers respond
        // in <10ms, so anything slower is dead.
        const zombieCheck = (async () => {
          const existingReg = await navigator.serviceWorker.getRegistration()
          const active = existingReg?.active
          if (active) {
            const alive = await new Promise<boolean>((resolve) => {
              const channel = new MessageChannel()
              const timer = setTimeout(() => {
                channel.port1.close()
                resolve(false)
              }, 500)
              channel.port1.onmessage = (event) => {
                clearTimeout(timer)
                channel.port1.close()
                resolve(event.data?.type === 'PONG')
              }
              active.postMessage({ type: 'PING' }, [channel.port2])
            })
            if (!alive) {
              await existingReg.unregister()
            }
          }
        })()

        await Promise.all([walletRepository.getWalletState(), zombieCheck])
        setLoadingStatus(t('loading.connectingToServiceWorker'))

        return ServiceWorkerWallet.setup({
          serviceWorkerPath: '/wallet-service-worker.mjs',
          identity,
          expectedNetwork,
          operatorUrl,
          executorUrl,
          walletMode: mode,
          lazyInitialization: true,
          lazyBoarding: true,
          storage: { walletRepository, contractRepository },
          serviceWorkerActivationTimeoutMs: SERVICE_WORKER_ACTIVATION_TIMEOUT_MS,
          messageBusTimeoutMs: MESSAGE_BUS_INIT_TIMEOUT_MS,
          messageTimeouts: {
            SETTLE: 60_000,
            SEND: 60_000,
          },
          settlementConfig,
        })
      }

      const svcWallet: WalletRuntime = isNativeHost()
        ? await ForegroundWallet.open({
            identity,
            network: expectedNetwork ?? (operatorInfo.network as NetworkName),
            operatorUrl,
            executorUrl,
            walletMode: mode,
            settlementConfig,
          })
        : await openServiceWorkerWallet()

      // The first data load waits on the swap client (see SwapsProvider), so
      // the worker is no longer what the screen is waiting on.
      setLoadingStatus(t('loading.loadingWalletData'))

      // The registry ships with the SDK built-ins already in it; only ours has
      // to be added, and `use()` is idempotent by id across reinit paths. Both
      // families over the client's own records, which is now all of them. Its
      // corridor half is what labels a Lightning row and gives it the outcome
      // token the receipt renders — turning a swap's funding tx, and the claim
      // or refund that follows it, into one labelled activity rather than two
      // unrelated rows.
      // The reader, not `getVtxos()`, which drops spent coins — and a claimed
      // lockup is spent. Needs no client lock, so a passive tab still groups.
      svcWallet.activity.use(
        swapRecordResolver(undefined, async (script) => {
          if (operatorUnreachable.current) return []
          const reader = await svcWallet.getOutputIndexer()
          const { vtxos } = await reader.getVtxos({ scripts: [script] })
          return vtxos
        }),
      )
      svcWallet.activity.use(createLnurlActivityResolver())
      svcWallet.activity.use(createSentActivityResolver())

      // Before `setSvcWallet`: the swap client is built only once the wallet is
      // set, and its construction restore rebuilds swaps from the history this
      // fills in. Swaps are not restored here — that is the client's job.
      if (restoring) {
        setLoadingStatus(t('loading.recoveringAddresses'))
        try {
          await svcWallet.restore()
        } catch (err) {
          consoleError(err, 'Error scanning for rotated addresses on restore')
        }
      }

      const vtxoMgr = await svcWallet.getVtxoManager()
      const { walletInitialized, providerConnectionState } = await svcWallet.getStatus()

      // Single checkpoint before any state/listener commits. Migration and
      // getVtxoManager/getStatus are side-effect-free w.r.t. React/DOM, so
      // running them after an abort is wasteful but safe.
      if (signal.aborted) {
        await clearIfLockReset(svcWallet, signal)
        return false
      }

      setSvcWallet(svcWallet)
      setVtxoManager(vtxoMgr)
      setInitialized(walletInitialized)
      setSyncing(true)
      if (providerConnectionState?.mode === 'degraded' && providerConnectionState.provider === 'arkade') {
        setOperatorRevalidation('checking')
      }

      // Safe on every unlock: watches are keyed by txid and the confirmation queue ignores a key it already holds.
      if (!manual) resumeLnurlConfirmations()
      // Receives that completed while the wallet was closed are the ones it can
      // never witness first-hand, so pull them once the wallet is usable.
      // Deliberately not awaited: an unreachable lnurl-server must cost the
      // activity view its attribution, never the wallet its startup.
      let lnurlSyncTail = Promise.resolve(0)
      const syncLnurl = (isCurrentSession: () => boolean = () => !signal.aborted) => {
        const next = lnurlSyncTail
          .catch(() => 0)
          .then(async () => {
            if (!isCurrentSession()) return 0
            const arkadeAddress = await svcWallet.getAddress()
            if (!isCurrentSession()) return 0
            const boardingAddress = await svcWallet.getBoardingAddress().catch(() => undefined)
            if (!isCurrentSession()) return 0
            const { synced, failures } = await syncLnurlActivity(identity, arkadeAddress, { boardingAddress, signal })
            if (failures.length) consoleError(failures, 'lnurl activity sync failed')
            return synced
          })
        lnurlSyncTail = next
        return next
      }
      const reloadAfterSync = () => {
        if (!signal.aborted) reloadWallet(svcWallet).catch(consoleError)
      }
      const refreshLnurlActivity = (isCurrentSession?: () => boolean) => {
        if (manual) return
        syncLnurl(isCurrentSession)
          .then((synced) => {
            if (synced > 0) reloadAfterSync()
          })
          .catch((error) => {
            consoleError(error, 'lnurl activity sync failed')
          })
      }
      // Idempotent on the Executor. Not awaited: an unreachable Executor leaves the wallet's own boarding address,
      // and the wallet renews its coins itself. The session lets Receive wait (bounded) for the outcome, because the
      // SDK answers `getBoardingAddress()` with the wallet's own address until the watch is registered.
      if (executorUrl) {
        const network = operatorInfo.network as NetworkName
        const session = beginExecutorSession(signal)
        const isCurrent = () => executorSessionRef.current === session && !signal.aborted
        const settle = (settlement: ExecutorSettlement) => {
          if (!isCurrent()) return
          setExecutorStatus(settlement.status)
          setExecutorSettledCount((n) => n + 1)
          session.resolve(settlement)
        }
        // async, so that even a synchronous throw lands in the catch rather than failing the startup
        ;(async () => {
          const executor = await svcWallet.getExecutorManager()
          if (!isCurrent()) return
          if (!executor) return settle(noExecutorSettlement)
          const params = getExecutorParams(network)
          let failed = false
          let registered = false
          // Boarding first: renewal also covers every key that holds a live boarding watch. Each failure
          // is its own, so a refused renewal neither hides a registered boarding nor skips its reload.
          try {
            await executor.registerBoarding(params)
            registered = true
            if (isCurrent()) reloadWallet(svcWallet).catch(consoleError)
          } catch (err) {
            failed = true
            consoleError(err, 'Executor boarding registration failed')
          }
          // Boarding cannot be cancelled: a lock, reset or newer init may have ended this session while it ran.
          if (!isCurrent()) return
          try {
            await executor.registerRenewal(params)
            registered = true
            if (isCurrent()) {
              reloadWallet(svcWallet).catch(consoleError)
              refreshLnurlActivity(isCurrent)
            }
          } catch (err) {
            failed = true
            consoleError(err, 'Executor renewal registration failed')
          }
          // The SDK's restore() finds delegated coins only through the watches the wallet holds, and a wallet
          // restored from its seed had none when it ran above: scan again, for rotated HD keys and the other
          // contract of the same params. Before settling, so Receive does not show an address this moves past.
          if (restoring && registered && isCurrent()) {
            try {
              await svcWallet.restore()
              if (isCurrent()) reloadWallet(svcWallet).catch(consoleError)
            } catch (err) {
              consoleError(err, 'Error scanning for delegated coins on restore')
            }
          }
          settle({ status: failed ? 'failure' : 'success' })
        })().catch((err) => {
          consoleError(err, 'Executor registration failed')
          settle({ status: 'failure' })
        })
      }
      refreshLnurlActivity()

      // Cancel any pending reload from a previous wallet instance
      clearTimeout(reloadTimerRef.current)
      lnurlResyncRef.current?.cancel()
      lnurlResyncRef.current = manual ? undefined : lnurlResyncOnPayment(syncLnurl, reloadAfterSync)

      const scheduleReload = () => {
        // Debounced reload: short delay lets the indexer update its cache.
        // If multiple updates arrive in quick succession, only the last
        // one triggers a reload (avoids redundant fetches).
        clearTimeout(reloadTimerRef.current)
        reloadTimerRef.current = setTimeout(() => reloadWallet(svcWallet), 1000)
      }

      // handle messages from the service worker
      // we listen for UTXO/VTXO updates to refresh the tx history and balance
      const handleServiceWorkerMessages = (event: MessageEvent) => {
        const { type, payload } = event.data ?? {}
        // A lazy boot's first sync can land before VTXO_UPDATE's worker listener exists; CONTRACT_EVENT's is set up first.
        const coinEvent = type === 'CONTRACT_EVENT' && ['vtxo_received', 'vtxo_spent'].includes(payload?.event?.type)
        if (coinEvent || ['VTXO_UPDATE', 'UTXO_UPDATE'].includes(type)) {
          scheduleReload()
          // On native, only a message that names received coins is a payment; the web keeps every message.
          if (!isNativeHost() || payload?.newVtxos?.length || payload?.coins?.length)
            lnurlResyncRef.current?.onPayment()
        }
      }

      // Until the lazy boot's first sync lands the screen shows stored data, and a coin whose status
      // changed in place (preconfirmed to settled) raises no coin event, so reload once it has landed.
      let awaitingFirstSync = true
      const checkFirstSync = async () => {
        try {
          const { lastSyncedAt } = (await svcWallet.getContractManager()).getSyncState()
          if (!lastSyncedAt || signal.aborted) return
          awaitingFirstSync = false
          setSyncing(false)
          scheduleReload()
        } catch (err) {
          consoleError(err, 'Error reading contract sync state')
        }
      }

      removeServiceWorkerMessageHandler()
      // Late is safe with a lazy boot: the worker persists coins before announcing them, and the first reload runs after this.
      stopWatchingRef.current = watchWalletPayments(svcWallet, handleServiceWorkerMessages)

      // ping the service worker wallet status every 1 second
      if (statusPingInterval.current) clearInterval(statusPingInterval.current)
      let consecutivePingFailures = 0
      let pingInProgress = false
      statusPingInterval.current = setInterval(async () => {
        if (pingInProgress) return
        pingInProgress = true
        try {
          const statusTimeout = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('status ping timed out')), 3_000),
          )
          const { walletInitialized } = await Promise.race([svcWallet.getStatus(), statusTimeout])
          consecutivePingFailures = 0
          if (!signal.aborted) setInitialized(walletInitialized)
          if (awaitingFirstSync) await checkFirstSync()
        } catch (err) {
          consoleError(err, 'Error pinging wallet status')
          consecutivePingFailures++
          // Guard with signal so a stale in-flight ping from a dead session
          // cannot clear the new session's interval or trigger a reinit.
          if (consecutivePingFailures >= 3 && !signal.aborted) {
            clearInterval(statusPingInterval.current)
            reinitSvcWalletRef.current?.(identity)
          }
        } finally {
          pingInProgress = false
        }
      }, 1_000)

      // Renew expiring coins on startup. The SDK leaves coins under a live Executor renewal watch to the
      // Executor until half its window before expiry; the rest are the wallet's to renew: coins at its own
      // address, those still at a contract of the retired delegator, and the Executor's if it never came.
      if (!manual) vtxoMgr.renewVtxos().catch(() => {})
      return true
    } catch (err) {
      if (signal.aborted) return false

      const isTimeoutError =
        err instanceof Error &&
        (err.message.includes('Service worker activation timed out') || err.message.includes('MessageBus timed out'))

      if (isTimeoutError && retryCount < maxRetries) {
        // exponential backoff: wait 1s, 2s, 4s, 8s, 16s for each retry
        const delay = Math.pow(2, retryCount) * 1000
        setLoadingStatus(t('loading.retryingConnection'))
        consoleError(
          new Error(
            `Service worker activation timed out, retrying in ${delay}ms (attempt ${retryCount + 1}/${maxRetries})`,
          ),
          'Service worker activation retry',
        )
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (signal.aborted) return false
        return runInitAttempt(signal, identity, { ...params, retryCount: retryCount + 1 })
      }

      // If we are here, either retries are exhausted or it's a different error.
      // When the SW is permanently unresponsive (all retries exhausted), unregister
      // it so the next page load gets a fresh registration instead of reusing the
      // broken activation. This makes the one-time reload recovery effective.
      if (isTimeoutError && retryCount >= maxRetries) {
        try {
          const reg = await navigator.serviceWorker.getRegistration()
          if (reg) await reg.unregister()
        } catch {
          // best-effort cleanup
        }
      }

      // Surface the failure so the unlock flow cannot proceed silently without an initialized wallet.
      throw err
    }
  }

  const initWallet = async (credentials: Parameters<typeof startWallet>[0]) => {
    try {
      await startWallet(credentials)
    } catch (error) {
      if (credentials.link && credentials.link !== signerLink.current) await credentials.link.close()
      // A native wallet that is already open must not run on behind the error. The caller sets the state to return to.
      if (isNativeHost()) await lockWallet('authenticated')
      throw error
    }
  }

  const startWallet = async (credentials: Parameters<WalletContextProps['initWallet']>[0]) => {
    if (unsupportedSigner(wallet))
      throw new Error('This build does not support the stored wallet. Your wallet data is preserved.')
    const operatorUrl = operatorInfo.url
    const network = operatorInfo.network as NetworkName
    if (!network || operatorUrl !== config.operatorUrl) throw new Error('Operator information is unavailable')
    if (operatorInfo.unreachable && !canOpenWithCachedOperator(wallet, operatorInfo)) {
      throw new Error('Operator information is unavailable')
    }

    let identity: Identity
    let pubkey: string
    let walletMode: ServiceWorkerWalletMode

    const executorUrl = config.executor ? getExecutorUrlForNetwork(network) : undefined

    const { signer, link } = credentials
    if (signer || link || wallet.signer || signerLink.current) {
      const driver = driverForRecord(signer, network, wallet.pubkey || signer?.publicKey)
      if (
        !isNativeHost() ||
        !signer ||
        !driver ||
        (link && driver !== link.driver) ||
        (wallet.pubkey && (!wallet.signer || wallet.signer.driver !== signer.driver || wallet.network !== network)) ||
        credentials.mnemonic ||
        credentials.privateKey ||
        credentials.passkeyUnlock ||
        hasStoredSecret()
      )
        throw new SignerError('unsupported')
      const current = link ?? createSignerLink({ driver, network })
      if (signerLink.current && signerLink.current !== current) void signerLink.current.close()
      signerLink.current = current
      current.adopt(signer, (next) => {
        if (signerLink.current === current) updateWallet((prev) => ({ ...prev, signer: next }))
      })
      pubkey = signer.publicKey
      identity = signerIdentity(current, hex.decode(pubkey), 'wallet')
      walletMode = 'static'
    } else if (credentials.mnemonic) {
      const mnemonicIdentity = MnemonicIdentity.fromMnemonic(credentials.mnemonic, { isMainnet: isMainnet(network) })
      identity = mnemonicIdentity
      pubkey = hex.encode(await mnemonicIdentity.compressedPublicKey())
      // HD-capable: honor the requested mode (creation) or the persisted mode (unlock)
      walletMode = resolveWalletMode({
        hasMnemonic: true,
        requested: credentials.walletMode,
        persisted: config.walletMode,
      })
      initialiseNostrBackup(deriveNostrKeyFromMnemonic(credentials.mnemonic, isMainnet(network)))
      updateConfig({ ...config, pubkey, walletMode })
    } else if (credentials.privateKey) {
      identity = SingleKey.fromPrivateKey(credentials.privateKey)
      pubkey = hex.encode(secp256k1.getPublicKey(credentials.privateKey))
      walletMode = 'static'
      initialiseNostrBackup(credentials.privateKey)
      updateConfig({ ...config, pubkey, walletMode })
    } else {
      throw new Error('Either mnemonic or privateKey must be provided')
    }

    const didInit = await initSvcWorkerWallet({
      identity,
      expectedNetwork: network,
      operatorUrl,
      executorUrl,
      walletMode,
      restoring: credentials.restoring,
    })
    if (!didInit) return
    cashStoreRef.current = undefined
    if (signer) {
      updateConfig({ ...config, pubkey, walletMode, nostrBackup: false })
    } else {
      const secret = credentials.mnemonic
        ? deriveNostrKeyFromMnemonic(credentials.mnemonic, isMainnet(network))
        : credentials.privateKey!
      cashStoreRef.current = encryptedSecretStorage(secret)
      const keyId = hex.encode(secret)
      let loadFailed = false
      const local =
        cashKeyRef.current && cashKeyRef.current !== keyId
          ? await cashStoreRef.current.clear().then(() => [])
          : await cashStoreRef.current.load().catch((error) => {
              consoleError(error, 'Failed to load Cash vouchers')
              loadFailed = true
              return []
            })
      const restored = getCashRecords()
      const records = mergeCash(local, restored)
      if (!loadFailed) await cashStoreRef.current.save(records)
      cashKeyRef.current = keyId
      setCashRecords(records)
    }
    openedThisSession.current = true
    // One write with the pubkey: a failed init leaves no unlock method on a wallet that has none.
    updateWallet((current) => ({ ...current, network, operatorUrl, pubkey, signer, ...credentials.passkeyUnlock }))
    setInitialized(true)
  }

  const unlockWallet = async (password: string) => {
    try {
      if (wallet.signer) {
        setAuthState('authenticated')
        await initWallet({ signer: wallet.signer })
      } else if (hasMnemonic()) {
        const mnemonic = await getMnemonic(password)
        setAuthState('authenticated')
        await initWallet({ mnemonic })
      } else {
        const privateKey = await getPrivateKey(password)
        setAuthState('authenticated')
        await initWallet({ privateKey })
      }
    } catch (err) {
      setAuthState(authState === 'passwordless' && operatorInfo.retryable ? 'passwordless' : 'locked')
      if (err instanceof DOMException) throw new Error('Invalid password')
      throw err instanceof Error ? err : new Error('Invalid password')
    }
  }

  const unlockWithPasskey = async () => {
    const mnemonic = await passkeyMnemonic(wallet, isMainnet(operatorInfo.network))
    setAuthState('authenticated')
    try {
      await initWallet({ mnemonic })
    } catch (err) {
      setAuthState('locked')
      throw err
    }
  }

  /**
   * Reinitialize the service-worker wallet in-place so runtime config changes
   * (e.g., Executor on/off) take effect without forcing a lock/unlock cycle.
   * Keeps local tx/balance state; just rebuilds the SW wallet with the current
   * executorUrl flag.
   */
  const restartWallet = async (executorEnabled = config.executor, restoring = false) => {
    if (!svcWallet) return
    const identity = svcWallet.identity as Identity
    const operatorUrl = operatorInfo.url
    const executorUrl = executorEnabled ? getExecutorUrlForNetwork(operatorInfo.network as NetworkName) : undefined
    try {
      await initSvcWorkerWallet({
        identity,
        expectedNetwork: wallet.network || undefined,
        operatorUrl,
        executorUrl,
        restoring,
      })
    } catch (error) {
      // The old native wallet is closed by now, so without this the app would wait for it on the loading screen.
      if (isNativeHost()) await lockWallet(wallet.signer || (await noUserDefinedPassword()) ? 'passwordless' : 'locked')
      throw error
    }
  }

  const suspendWallet = async <T,>(action: () => Promise<T>): Promise<T> => {
    const session = startInitSession()
    stopWatchingWallet()
    try {
      if (signerLink.current) await signerLink.current.close()
      session.throwIfAborted()
      return await ForegroundWallet.whileClosed(action)
    } finally {
      // A lock or a newer start has taken over. A failed start shows the unlock, so it must not hide the result.
      if (!session.aborted) await restartWallet().catch((error) => consoleError(error, 'Error reopening the wallet'))
    }
  }

  useEffect(() => {
    if (!svcWallet) return
    if (operatorInfo.unreachable) {
      setOperatorRevalidation('checking')
      return
    }
    if (!revalidatingOperator || !operatorInfo.signerPubkey) return
    let cancelled = false
    const validateSigner = async () => {
      const { serverPubKey } = decodeArkAddress(await svcWallet.getAddress())
      if (cancelled) return
      const signer = toXOnlySignerHex(operatorInfo.signerPubkey)
      if (serverPubKey === signer) {
        restartForSigner.current = undefined
        setOperatorRevalidation('ready')
        return
      }
      const scope = `${wallet.pubkey}:${operatorInfo.url}:${signer}`
      if (restartForSigner.current === scope) {
        setOperatorRevalidation('failed')
        return
      }
      restartForSigner.current = scope
      setOperatorRevalidation('checking')
      await restartWallet()
    }
    validateSigner().catch((error) => {
      if (!cancelled) setOperatorRevalidation('failed')
      consoleError(error, 'Error revalidating the operator signer')
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operatorInfo, revalidatingOperator, svcWallet, wallet.pubkey])

  // Self-heal when the SW dies: re-run setup with the existing identity so
  // SwapsProvider and other consumers re-bind via setSvcWallet, instead of
  // reloading the page (which would discard FlowProvider state and UI context).
  // Identity is passed in by the caller because the setInterval that triggers
  // reinit captures this closure from the render before svcWallet state was
  // populated.
  const reinitSvcWallet = async (identity: Identity) => {
    if (reinitInProgress.current) return
    reinitInProgress.current = true
    try {
      const operatorUrl = operatorInfo.url
      const executorUrl = config.executor ? getExecutorUrlForNetwork(operatorInfo.network as NetworkName) : undefined
      const initialized = await initSvcWorkerWallet({
        identity,
        expectedNetwork: wallet.network || undefined,
        operatorUrl,
        executorUrl,
      })
      if (!initialized) return
    } catch (err) {
      consoleError(err, 'SW reinit failed; falling back to full reload')
      window.location.reload()
    } finally {
      reinitInProgress.current = false
    }
  }

  useEffect(() => {
    reinitSvcWalletRef.current = reinitSvcWallet
  })

  const lockWallet = async (nextAuthState: WalletAuthState = 'locked') => {
    const closing = signerLink.current?.close()
    signerLink.current = undefined
    abortInitSession()
    if (!svcWallet && !isNativeHost()) throw new Error('Service worker not initialized')
    stopWatchingWallet()
    // A native wallet finishes its work in flight before it closes, so the screen locks first.
    if (isNativeHost()) setSvcWallet(undefined)
    else await svcWallet?.clear()
    setCashRecords([])
    cashRecordsRef.current = []
    cashStoreRef.current = undefined
    openedThisSession.current = false
    setAuthState(nextAuthState)
    setInitialized(false)
    setDataReady(false)
    setBooting(true)
    hasLoadedOnce.current = false
    assetMetadataFailures.current = new Map()
    assetMetadataFetches.current = new Set()
    assetMetadataPrefetchRunning.current = null
    if (isNativeHost()) await Promise.all([closing, ForegroundWallet.close()])
  }

  const resetWallet = async () => {
    try {
      await eraseWallet()
    } catch (error) {
      // The wallet record is still there, so let the wallet run on. A wiped database has lost its rotated addresses.
      if (isNativeHost())
        await restartWallet(undefined, true).catch((err) => consoleError(err, 'Error reopening the wallet'))
      throw error
    }
  }

  const eraseWallet = async () => {
    const closing = signerLink.current?.close()
    // Aborting the session stops the LNURL history sync writing, so the purge below has nothing racing it.
    abortInitSession()
    lnurlResyncRef.current?.cancel()
    if (!svcWallet) throw new Error('Service worker not initialized')
    if (closing) await closing
    // Before anything destructive, and fatal: these records hold preimages, so a
    // reset that completed without them gone would hand the next wallet the
    // previous one's payment history. Rejecting here leaves the wallet intact,
    // and still showing balance updates, as the listeners stop only after it.
    await clearLnurlPaymentsForReset()
    stopWatchingWallet()
    forgetLnurlSends()
    await clearNativeBackground()
    if (svcWallet instanceof ForegroundWallet) {
      // Before the wallet record: a database that is left without one would block every later restore.
      await svcWallet.clearStorage()
      await assetSwapRepository.clear()
    }
    // clearStorage() wipes every key, so contacts and recents go with it.
    await clearStorage()
    await cashStoreRef.current?.clear()
    cashStoreRef.current = undefined
    setCashRecords([])
    cashRecordsRef.current = []
    // swap records outlive localStorage now: without this a reset leaves the
    // previous wallet's swaps in the activity list. Never fatal — a reset that
    // aborted here would leave the wallet itself half-cleared, which is worse
    // than stale swap rows.
    await assetSwapRepository.clear().catch((err) => consoleError(err, 'failed to clear swap records'))
    setAssetSwaps([])
    await svcWallet.clear()
    if (!(svcWallet instanceof ForegroundWallet)) {
      await svcWallet.walletRepository.clear()
      await svcWallet.contractRepository.clear()
    }
    openedThisSession.current = false
    signerLink.current = undefined
    setDataReady(false)
    setBooting(false)
    hasLoadedOnce.current = false
    assetMetadataFailures.current = new Map()
    assetMetadataFetches.current = new Set()
    assetMetadataPrefetchRunning.current = null
  }

  const settlePreconfirmed = async () => {
    const link = signerLink.current
    if (link && !canJoinBatchSwap(link.driver, link.getSnapshot().transport)) throw new SignerError('unsupported')
    if (operatorInfo.unreachable) throw new Error(t('init.operatorUnreachable'))
    if (revalidatingOperator) {
      throw new Error(t(operatorRevalidation === 'failed' ? 'wallet.operatorSignerUnverified' : 'wallet.syncing'))
    }
    if (!svcWallet || !vtxoManager) throw new Error('Service worker not initialized')
    await settleVtxos(svcWallet, vtxoManager, operatorInfo.dust, wallet.thresholdMs, operatorInfo.fees?.intentFee)
    notifyTxSettled()
  }

  const updateWallet = (data: Wallet | ((prev: Wallet) => Wallet)) => {
    setWallet((prev) => {
      const next = typeof data === 'function' ? (data as (prev: Wallet) => Wallet)(prev) : data
      saveWalletToStorage(next)
      return { ...next }
    })
  }

  const isLocked = async () => {
    if (!svcWallet) return true
    try {
      const { walletInitialized } = await svcWallet.getStatus()
      return !walletInitialized
    } catch {
      return true
    }
  }

  return (
    <WalletContext.Provider
      value={{
        authState,
        signerLink: svcWallet && signerLink.current,
        initWallet,
        isLocked,
        initialized,
        resetWallet,
        settlePreconfirmed,
        unlockWallet,
        unlockWithPasskey,
        updateWallet,
        wallet,
        walletLoaded,
        svcWallet,
        vtxoManager,
        lockWallet,
        restartWallet,
        suspendWallet,
        txs,
        ungroupedTxs,
        setAssetSwaps,
        balance,
        availableBalance,
        assetBalances,
        availableAssetBalances,
        assetMetadataCache: assetMetadataCache.current,
        setCacheEntry,
        iconApprovalManager,
        isVerifiedAsset,
        dataReady,
        executorSettled,
        executorSettledCount,
        nextNativeReminder,
        executorStatus,
        satsPreview,
        booting,
        syncing: !operatorInfo.unreachable && (syncing || operatorRevalidation === 'checking'),
        revalidatingOperator,
        operatorRevalidationFailed: operatorRevalidation === 'failed',
        loadError,
        dismissLoadError,
        reloadWallet,
        devAutoInitFailed,
        cashRecords,
        pendingCashToken,
        issueCash,
        claimCash,
        refreshCash,
        vtxos: vtxos ?? { spendable: [], spent: [] },
      }}
    >
      {children}
    </WalletContext.Provider>
  )
}
