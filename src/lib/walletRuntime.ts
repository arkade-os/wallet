import { hex } from '@scure/base'
import {
  ActivityRegistry,
  addArkadeCashRecord,
  ArkadeCash,
  arkadeCashId,
  arkadeCashResolver,
  createArkadeCashTracker,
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
  type NetworkName,
  type ProviderConnectionState,
  type WalletConfig,
} from '@arkade-os/sdk'
import { consoleError } from './logs'

const PENDING_SEND_RETRY_MS = 10_000

type OpenOptions = Pick<WalletConfig, 'identity' | 'settlementConfig' | 'walletMode'> & {
  network: NetworkName
  operatorUrl: string
  executorUrl?: string
}

/** The native host's wallet: it runs in the page and does there what the service worker does on the web. */
export class ForegroundWallet extends Wallet {
  /** Emits the `message` events a service worker posts to its pages. */
  readonly messages = new EventTarget()
  /** Wipes the stored data, which `clear()` keeps. */
  clearStorage: () => Promise<void> = async () => {}
  private closing?: Promise<void>
  private pendingSendTimer?: ReturnType<typeof setTimeout>
  private subscriptions: (() => void)[] = []

  static async open({ network, operatorUrl, executorUrl, ...config }: OpenOptions): Promise<ForegroundWallet> {
    const { createNativeRepositories } = await import('./nativeRepositories')
    const { clear, ...storage } = await createNativeRepositories({
      network,
      publicKey: hex.encode(await config.identity.compressedPublicKey()),
      legacyDatabase: 'arkade-service-worker',
    })
    const wallet = await ForegroundWallet.create({
      ...config,
      storage,
      operatorProvider: new RestOperatorProvider(operatorUrl),
      indexerProvider: new RestIndexerProvider(operatorUrl),
      executorProvider: executorUrl ? new RestExecutorProvider(executorUrl) : undefined,
      lazyInitialization: true,
    })
    wallet.clearStorage = clear
    try {
      if (wallet.network.name !== network) throw new Error('Operator network differs from the wallet network')
      await wallet.getVtxoManager()
      // Blocks new sends until an interrupted one is settled; without one there is nothing to block.
      await wallet.deferPendingTxRecovery()
    } catch (error) {
      await wallet.clear().catch(consoleError)
      throw error
    }
    void wallet.finishPendingSends()
    wallet.watchPayments().catch((error) => consoleError(error, 'Unable to watch incoming payments'))
    return wallet
  }

  async getStatus(): Promise<{ walletInitialized: boolean; providerConnectionState?: ProviderConnectionState }> {
    return { walletInitialized: !this.closing, providerConnectionState: this.getProviderConnectionState() }
  }

  async reload(): Promise<void> {
    if (this.closing) throw new Error('Wallet is locked')
    await Promise.all([this.getSpendableVtxos({ maxSyncAgeMs: 0, requireSynced: true }), this.getBoardingUtxos()])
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
    const history = { activity, getTransactionHistory: () => this.getTransactionHistory() }
    const activities = await super.getActivityHistory.call(history as unknown as ForegroundWallet)
    return activities.filter(({ intent }) => intent?.kind === 'arkade-cash')
  }

  /** Locks the wallet and keeps its data, as `ServiceWorkerWallet.clear()` does. */
  override clear(): Promise<void> {
    return (this.closing ??= this.close())
  }

  private async close(): Promise<void> {
    clearTimeout(this.pendingSendTimer)
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe()
    await this.dispose()
  }

  private async finishPendingSends(): Promise<void> {
    if (!this.hasDeferredPendingTxRecovery) return
    try {
      await this.resumeDeferredPendingTxs(() => !this.closing)
    } catch (error) {
      if (this.closing) return
      // Still deferred means the failure was transient, such as being offline.
      if (this.hasDeferredPendingTxRecovery)
        this.pendingSendTimer = setTimeout(() => void this.finishPendingSends(), PENDING_SEND_RETRY_MS)
      else consoleError(error, 'Unable to finish an interrupted payment')
    }
  }

  private async watchPayments(): Promise<void> {
    const post = (type: string, payload: unknown) =>
      this.messages.dispatchEvent(new MessageEvent('message', { data: { type, payload } }))
    const own = (unsubscribe: () => void) => {
      if (this.closing) unsubscribe()
      else this.subscriptions.push(unsubscribe)
    }
    const contracts = await this.getContractManager()
    own(contracts.onContractEvent((event) => post('CONTRACT_EVENT', { event })))
    own(
      await this.notifyIncomingFunds(({ type, ...funds }) =>
        post(type === 'vtxo' ? 'VTXO_UPDATE' : 'UTXO_UPDATE', funds),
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
