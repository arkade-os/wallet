import { hex } from '@scure/base'
import {
  ActivityRegistry,
  addArkadeCashRecord,
  ArkadeCash,
  arkadeCashId,
  arkadeCashResolver,
  createArkadeCashTracker,
  isRetryableProviderError,
  readArkadeCash,
  RestExecutorProvider,
  RestIndexerProvider,
  RestOperatorProvider,
  ServiceWorkerWallet,
  Wallet,
  type Activity,
  type ArkadeCashRecord,
  type ArkadeCashRequest,
  type ArkadeCashResponse,
  type ContractManager,
  type GetVtxosOptions,
  type NetworkName,
  type ProviderConnectionState,
  type VtxoManager,
  type WalletConfig,
} from '@arkade-os/sdk'
import { electrumProvider } from './electrum'
import { consoleError } from './logs'
import { sleep } from './sleep'

const RETRY_MS = 10_000
const READ_LIMIT_MS = 10_000

type OpenOptions = Pick<WalletConfig, 'identity' | 'settlementConfig' | 'walletMode'> & {
  network: NetworkName
  operatorUrl: string
  executorUrl?: string
}

/** The native host's wallet: it runs in the page and does there what the service worker does on the web. */
export class ForegroundWallet extends Wallet {
  private static running?: ForegroundWallet
  private static queue: Promise<unknown> = Promise.resolve()
  /** Emits the `message` events a service worker posts to its pages. */
  readonly messages = new EventTarget()
  /** Wipes the stored data, which `clear()` keeps. */
  clearStorage: () => Promise<void> = async () => {}
  private contracts?: Promise<ContractManager>
  closing?: Promise<void>
  private subscriptions: (() => void)[] = []

  /**
   * Runs `action` while no wallet is open. Every start, export and wipe takes its turn here, because two wallets on
   * one database would spend the same coins.
   */
  static whileClosed<T>(action: () => Promise<T>): Promise<T> {
    const turn = ForegroundWallet.queue.then(async () => {
      await ForegroundWallet.running?.clear()
      ForegroundWallet.running = undefined
      return action()
    })
    ForegroundWallet.queue = turn.catch(() => undefined)
    return turn
  }

  static open(options: OpenOptions): Promise<ForegroundWallet> {
    return ForegroundWallet.whileClosed(async () => (ForegroundWallet.running = await ForegroundWallet.start(options)))
  }

  /** Also closes a wallet that is still opening. */
  static close(): Promise<void> {
    return ForegroundWallet.whileClosed(async () => {})
  }

  private static async start({ network, operatorUrl, executorUrl, ...config }: OpenOptions): Promise<ForegroundWallet> {
    const { clearNativeRepositories, openNativeRepositories } = await import('./nativeRepositories')
    const database = { network, publicKey: hex.encode(await config.identity.compressedPublicKey()) }
    const wallet = await ForegroundWallet.create({
      ...config,
      storage: await openNativeRepositories(database),
      operatorProvider: new RestOperatorProvider(operatorUrl),
      indexerProvider: new RestIndexerProvider(operatorUrl),
      executorProvider: executorUrl ? new RestExecutorProvider(executorUrl) : undefined,
      // The SDK asks for it before it writes anything, and a database belongs to one network.
      onchainProvider: (operatorNetwork) => {
        if (operatorNetwork !== network) throw new Error('Operator network differs from the wallet network')
        return electrumProvider(network)
      },
      lazyInitialization: true,
    })
    wallet.clearStorage = () => ForegroundWallet.whileClosed(() => clearNativeRepositories(database))
    try {
      // Blocks new sends until an interrupted one is settled; without one there is nothing to block.
      await wallet.deferPendingTxRecovery()
    } catch (error) {
      await wallet.clear()
      throw error
    }
    if (config.settlementConfig !== false) {
      void wallet.retry('Unable to finish an interrupted payment', async () => {
        if (wallet.hasDeferredPendingTxRecovery) await wallet.resumeDeferredPendingTxs(() => !wallet.closing)
      })
    }
    void wallet.retry('Unable to read the on-chain coins', async () => {
      // The stored balance counts as unknown until the chain has answered once.
      await wallet.getBoardingUtxos()
      wallet.post('UTXO_UPDATE', { coins: [] })
    })
    wallet.watchPayments().catch((error) => consoleError(error, 'Unable to watch incoming payments'))
    return wallet
  }

  /**
   * This wallet as the screen reads it: from the database, like the service worker, so that an outage does not hide
   * the coins. Whatever spends needs the live reads of the wallet itself.
   */
  async reader(): Promise<ForegroundWallet> {
    const limit = sleep(READ_LIMIT_MS)
    // The operator can announce a coin before it lists it. The worker stores what is announced, here a sync catches up.
    const sync = this.getContractManager().then((contracts) => contracts.refreshVtxos())
    await Promise.race([sync.catch(() => undefined), limit])
    return Object.create(this, {
      getContractManager: { value: () => this.getContractManager() },
      getBalance: { value: () => this.getStoredBalance() },
      contractSnapshot: { value: () => this.contractSnapshotStored() },
      // No repository keeps these: without the chain, only the rows of on-chain deposits are missing.
      getBoardingTxs: {
        value: () => this.getBoardingTxs().catch(() => ({ boardingTxs: [], commitmentsToIgnore: new Set() })),
      },
      // The history asks it for the dates of some rows, and estimates those that are missing.
      indexerProvider: {
        value: {
          getVtxos: (options: GetVtxosOptions) =>
            Promise.race([this.indexerProvider.getVtxos(options), limit.then(() => ({ vtxos: [] }))]),
        },
      },
    })
  }

  async getStatus(): Promise<{ walletInitialized: boolean; providerConnectionState?: ProviderConnectionState }> {
    return { walletInitialized: !this.closing, providerConnectionState: this.getProviderConnectionState() }
  }

  async reload(): Promise<void> {
    await Promise.all([this.getSpendableVtxos({ maxSyncAgeMs: 0, requireSynced: true }), this.getBoardingUtxos()])
  }

  // The SDK would start a new manager for a closed wallet. The work in flight keeps the old one until it has ended.
  override getContractManager(): Promise<ContractManager> {
    if (!this.closing) this.contracts = super.getContractManager()
    return this.contracts ?? Promise.reject(new Error('Wallet is locked'))
  }

  override async getVtxoManager(): Promise<VtxoManager> {
    if (this.closing) throw new Error('Wallet is locked')
    try {
      return await super.getVtxoManager()
    } catch (error) {
      // `create()` ends with this call and hands out no wallet that could be closed when it fails.
      await this.clear()
      throw error
    }
  }

  /** Answers the voucher requests a `ServiceWorkerWallet` passes to its worker. */
  async arkadeCash(request: ArkadeCashRequest): Promise<ArkadeCashResponse> {
    switch (request.action) {
      case 'create':
        return { action: 'create', token: await this.createCash(request.amount) }
      case 'claim':
        return { action: 'claim', ...(await this.claimCash(request.token)) }
      case 'activities':
        return { action: 'activities', activities: await this.cashActivities(request.records) }
    }
    const cashId = arkadeCashId(ArkadeCash.fromString(request.token))
    if (request.action === 'reveal') return { action: 'reveal', cashId }
    const info = await this.getOperatorInfo()
    const report = await readArkadeCash(request.token, this.indexerProvider, info, this.onchainProvider)
    return { action: 'get', cashId, ...report }
  }

  private async cashActivities(records: ArkadeCashRecord[]): Promise<Activity[]> {
    const state = await this.walletRepository.getWalletState()
    const recovered: Partial<ArkadeCashRecord>[] = state?.settings?.arkadeCashRecovery ?? []
    const tracker = createArkadeCashTracker()
    for (const record of [...records, ...recovered.filter(({ issues, claims }) => issues && claims)])
      addArkadeCashRecord(tracker, record as ArkadeCashRecord)
    const activity = new ActivityRegistry()
    activity.use(arkadeCashResolver(tracker))
    // The SDK has no public builder for one resolver, so its history method runs against this registry.
    const history: ForegroundWallet = Object.create(this, { activity: { value: activity } })
    const activities = await history.getActivityHistory()
    return activities.filter(({ intent }) => intent?.kind === 'arkade-cash')
  }

  /** Locks the wallet and keeps its data, which the SDK's own `clear()` would delete. */
  override clear(): Promise<void> {
    return (this.closing ??= this.stop())
  }

  private async stop(): Promise<void> {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe()
    await this.dispose().catch((error) => consoleError(error, 'Error closing the wallet'))
    this.contracts = undefined
  }

  /** Repeats `action` until it works. A reason that is no outage can come back every time, so it is logged once. */
  private async retry(failure: string, action: () => Promise<void>): Promise<void> {
    const reported = new Set<string>()
    while (!this.closing) {
      try {
        return await action()
      } catch (error) {
        if (this.closing) return
        if (!isRetryableProviderError(error) && !reported.has(String(error))) consoleError(error, failure)
        reported.add(String(error))
        await sleep(RETRY_MS)
      }
    }
  }

  private post(type: string, payload: unknown): void {
    if (!this.closing) this.messages.dispatchEvent(new MessageEvent('message', { data: { type, payload } }))
  }

  private async watchPayments(): Promise<void> {
    const own = (unsubscribe: () => void) => {
      if (this.closing) unsubscribe()
      else this.subscriptions.push(unsubscribe)
    }
    const contracts = await this.getContractManager()
    own(contracts.onContractEvent((event) => this.post('CONTRACT_EVENT', { event })))
    own(
      await this.notifyIncomingFunds(({ type, ...funds }) =>
        this.post(type === 'vtxo' ? 'VTXO_UPDATE' : 'UTXO_UPDATE', funds),
      ),
    )
  }
}

export type WalletRuntime = ServiceWorkerWallet | ForegroundWallet

export function watchWalletPayments(wallet: WalletRuntime, callback: (event: MessageEvent) => void): () => void {
  const source: EventTarget = wallet instanceof ForegroundWallet ? wallet.messages : navigator.serviceWorker
  const listener = callback as EventListener
  source.addEventListener('message', listener)
  return () => source.removeEventListener('message', listener)
}
