import { ArkErrorName, isArkError, type Identity, type IWallet, type Wallet } from '@arkade-os/sdk'
import {
  QuoteExpired,
  type AssetSwapRepository,
  type Quote,
  type SwapClient,
  type SwapClientConfig,
} from '@arkade-os/swap'
import { fundsFromWallet } from '@arkade-os/swap/advanced'
import { RefundNotLocallyPossibleError } from '@arkade-os/swap/protocol'
import { signerErrorOf } from './types'

/** An earlier payment has to be finished first. Nothing was stored and nothing was sent. */
export class InterruptedSendError extends Error {
  constructor() {
    super('An earlier payment is not finished yet. Finish it first.')
    this.name = 'InterruptedSendError'
  }
}

/**
 * The SDK looks for an interrupted payment only when it starts. This also finds one that was interrupted since then, and
 * makes the SDK refuse every other payment until it is finished.
 */
export const assertNoInterruptedSend = async (wallet: Wallet): Promise<void> => {
  if (await wallet.deferPendingTxRecovery()) throw new InterruptedSendError()
}

/** The money may be on its way. Accept the same quote again to find out, never a new one for the same payment. */
export class PaymentUnknownError extends Error {
  constructor(cause?: unknown) {
    super('It is not known yet whether this payment was sent.', { cause })
    this.name = 'PaymentUnknownError'
  }
}

/** `target` with some members replaced. All others stay bound to the original. */
const withMembers = <T extends object>(target: T, members: Partial<T>): T =>
  new Proxy(target, {
    get(_target, key) {
      if (Object.hasOwn(members, key)) return members[key as keyof T]
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

/**
 * The swap manager ends a refund for good when it fails more than two hours late, and a refund that waits for a
 * person is always late. Only "already spent" may end it, everything else has to be tried again.
 */
async function retryable<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request()
  } catch (error) {
    if (isArkError(error, ArkErrorName.VTXO_ALREADY_SPENT)) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new RefundNotLocallyPossibleError('unsignable-wallet', message, { cause: error })
  }
}

/**
 * A late refund that finds no coin counts as done. But without a network the stored coins may miss a payment, and the
 * coin of an interrupted payment can still arrive.
 */
export const syncedContracts = async (wallet: Wallet) => {
  const contracts = await wallet.getContractManager()
  return withMembers(contracts, {
    getContractsWithVtxos: (filter, pageSize, options) =>
      retryable(async () => {
        const rows = await contracts.getContractsWithVtxos(filter, pageSize, { ...options, requireSynced: true })
        if (!rows.some(({ vtxos }) => vtxos.length)) await assertNoInterruptedSend(wallet)
        return rows
      }),
  })
}

/** The wallet for the swap client, which signs with `identity`. `send` keeps the identity of the wallet. */
export const swapWallet = (wallet: Wallet, identity: Identity): Wallet =>
  withMembers(wallet, {
    identity,
    signerForDescriptor: async (descriptor) => {
      await wallet.signerForDescriptor(descriptor)
      return identity
    },
    getContractManager: () => syncedContracts(wallet),
  })

export const guardSwapOperator = (wallet: IWallet): NonNullable<SwapClientConfig['operator']> => ({
  getInfo: () => retryable(() => wallet.getOperatorInfo({ requireLive: true })),
  submitTx: (...args) => retryable(async () => (await wallet.getSubmitProvider()).submitTx(...args)),
  finalizeTx: (...args) => retryable(async () => (await wallet.getSubmitProvider()).finalizeTx(...args)),
})

/**
 * Makes `client.accept` safe for a signer that can refuse. `beforeAccept` throws while a payment is not finished. After
 * `PaymentUnknownError` the money may have left, after every other error it has not.
 */
export function guardSwapAccept(
  client: SwapClient,
  repository: AssetSwapRepository,
  beforeAccept: () => Promise<void>,
): void {
  const accept = client.accept.bind(client)
  const turns = new Map<string, Promise<unknown>>()
  /** The SDK queues only its own part, so a second tap could read the record before `explain` has changed it. */
  const inTurn = <T>({ id }: Quote, action: () => Promise<T>): Promise<T> => {
    const turn = (turns.get(id) ?? Promise.resolve()).catch(() => undefined).then(action)
    turns.set(id, turn)
    return turn
  }

  /**
   * The SDK marks the record `claimed` right before `wallet.send`, which makes every signature before it submits. If
   * that ever changes, `beforeAccept` finds this payment and throws.
   */
  const explain = async (quote: Quote, error: unknown): Promise<unknown> => {
    const record = await repository.getSwapRecord(quote.id)
    if (record?.fundingSend !== 'claimed' || record.fundingNotSubmitted) return error
    await beforeAccept()
    if (record.fundingTxid || !signerErrorOf(error)) return new PaymentUnknownError(error)
    await repository.saveSwapRecord({ ...record, fundingSend: 'unsent' })
    const life = (quote.expiresAt + 1) * 1000 - Date.now()
    setTimeout(() => inTurn(quote, () => close(quote)).catch(() => undefined), life)
    return error
  }

  /** The SDK closes a lapsed record. The deadline in the past makes it do so on a clock that was set back, too. */
  const close = async (quote: Quote) => {
    const record = await repository.getSwapRecord(quote.id)
    if (record?.fundingSend === 'unsent') await accept(quote, { validUntil: 1 })
  }

  client.accept = (quote, options) =>
    inTurn(quote, async () => {
      // The SDK never sends a claimed payment again, it only looks for it.
      if ((await repository.getSwapRecord(quote.id))?.fundingSend !== 'claimed') await beforeAccept()
      const validUntil = options?.validUntil ?? quote.expiresAt
      const swap = await accept(quote, { ...options, validUntil }).catch(async (error) => {
        throw await explain(quote, error).catch(() => new PaymentUnknownError(error))
      })
      if (swap.fundingTxid || !fundsFromWallet(quote.route)) return swap
      if (swap.outcome === 'cancelled') throw new QuoteExpired(quote.id, quote.expiresAt, Math.floor(Date.now() / 1000))
      throw new PaymentUnknownError()
    })
}

/** Everything that the swap client could not sign alone. `start` tries each live swap once and waits for it. */
export async function runSwapWork(client: SwapClient): Promise<void> {
  await client.stop()
  let failure: unknown
  try {
    for (const swap of await client.swaps())
      if (swap.outcome === 'cancelling')
        await client.cancel(swap.id).catch((error) => {
          // The client cancels a lapsed offer on its own, too, so its last try may have been faster.
          if (!isArkError(error, ArkErrorName.VTXO_ALREADY_SPENT)) failure ??= error
        })
  } finally {
    await client.start()
  }
  if (failure) throw failure
}
