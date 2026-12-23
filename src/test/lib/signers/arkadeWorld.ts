import { vi } from 'vitest'
import { base64, bech32, hex } from '@scure/base'
import { schnorr } from '@noble/curves/secp256k1.js'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  ArkAddress,
  ArkError,
  asset,
  buildOffchainTx,
  ConditionWitness,
  CSVMultisigTapscript,
  EsploraProvider,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  P2A,
  ProviderUnavailableError,
  RestIndexerProvider,
  RestOperatorProvider,
  setArkPsbtField,
  SingleKey,
  Transaction,
  UnifiedHTLC,
  type arkade,
  type GetVtxosOptions,
  type Identity,
  type OperatorInfo,
  type SignRequest,
  type VirtualCoin,
} from '@arkade-os/sdk'
import type { SwapClientConfig } from '@arkade-os/swap'
import {
  ASSET_SWAP_DIRECTED_NONCE_V2,
  assetRfqNonce,
  LIGHTNING_RECEIVE_PAIR,
  LIGHTNING_SEND_PAIR,
  offerContract,
  unilateralClaimDelay,
  type RfqQuote,
} from '@arkade-os/swap/protocol'
import { planOffer, type DiscoveredMarket } from '@arkade-os/solver-discovery'
import { toInvoiceFacts } from '../../../lib/lnSwap'
import type { SignerError, SignerUser } from '../../../lib/signers/types'

export const HOUR = 3600
export const START = 1_800_000_000
export const PREIMAGE = new Uint8Array(32).fill(7)
export const REFUND_AFTER = 200 * HOUR

const secret = (fill: number) => new Uint8Array(32).fill(fill)
const xOnly = (fill: number) => schnorr.getPublicKey(secret(fill))
const p2tr = (key: Uint8Array) => Uint8Array.from([0x51, 0x20, ...key])
const key = { solver: xOnly(1), operator: xOnly(3), discovery: xOnly(4), payout: xOnly(6), solverRefund: xOnly(8) }
const unroll = CSVMultisigTapscript.encode({ timelock: { type: 'blocks', value: 10n }, pubkeys: [key.operator] })
const now = () => Math.floor(Date.now() / 1000)
const seconds = (value: number) => ({ type: 'seconds' as const, value: BigInt(value) })
const psbt = (tx: Transaction) => base64.encode(tx.toPSBT())
const fromPsbt = (tx: string) => Transaction.fromPSBT(base64.decode(tx))
const outpoint = (coin: { txid: string; vout: number }) => `${coin.txid}:${coin.vout}`

const operatorInfo = (): OperatorInfo =>
  ({
    signerPubkey: `02${hex.encode(key.operator)}`,
    forfeitPubkey: `02${hex.encode(key.operator)}`,
    vtxoTreeExpiry: 604_672n,
    unilateralExitDelay: 4096n,
    boardingExitDelay: 8192n,
    network: 'regtest',
    dust: 330n,
    forfeitAddress: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
    checkpointTapscript: hex.encode(unroll.script),
    deprecatedSigners: [],
    digest: '00'.repeat(32),
    fees: {
      intentFee: { offchainInput: '0', offchainOutput: '0', onchainInput: '0', onchainOutput: '0' },
      txFeeRate: '0',
    },
    serviceStatus: {},
    sessionDuration: 60n,
    utxoMaxAmount: -1n,
    utxoMinAmount: 0n,
    vtxoMaxAmount: -1n,
    vtxoMinAmount: 0n,
    version: '0.0.0-fixture',
  }) as unknown as OperatorInfo

const card = {
  discovery_pubkey: hex.encode(key.discovery),
  transports: { nostr: { relays: ['wss://relay.example'] } },
  base_asset: { id: 'btc', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
  fee_bps: 30,
  min_base_amount: '1000',
  max_base_amount: '50000000',
  min_quote_amount: '50',
  max_quote_amount: '50000000',
  solver: 'solver',
  source: 'https://registry.example/regtest.json',
  sourceType: 'registry' as const,
}
export const USD = `f1${'21'.repeat(31)}0000`
export const markets: DiscoveredMarket[] = [
  {
    ...card,
    pair: 'BTC/lightning:BTC',
    quote_asset: card.base_asset,
    base_corridor: 'arkade',
    quote_corridor: 'lightning',
  },
  {
    ...card,
    pair: 'BTC/USD',
    quote_asset: { id: USD, name: 'US Dollar', ticker: 'USD', decimals: 2 },
    price_feed: 'https://feed.example/btc-usd',
    price_feed_schema: { type: 'json', price_path: '/price' },
    price_decimals: 6,
  },
]

const words = (value: number, count: number) =>
  Array.from({ length: count }, (_, i) => Math.floor(value / 32 ** (count - 1 - i)) % 32)
const field = (tag: number, data: number[]) => [tag, ...words(data.length, 2), ...data]

/** 5000 sat, valid for one hour. The signature is filler, which the decoder does not check. */
export const invoiceFor = (paymentHash: Uint8Array): string =>
  bech32.encode(
    'lnbcrt50u',
    [
      ...words(now() - 60, 7),
      ...field(1, bech32.toWords(paymentHash)),
      ...field(13, bech32.toWords(new TextEncoder().encode('test'))),
      ...field(6, words(HOUR, 3)),
      ...new Array<number>(104).fill(0),
    ],
    2000,
  )

type Lockup = { script: InstanceType<typeof arkade.ArkadeProgramScript>; paymentHash: string; amount: number }
type SubmitAnswer = Awaited<ReturnType<RestOperatorProvider['submitTx']>>
type Update = { scripts: string[]; newVtxos: VirtualCoin[]; spentVtxos: VirtualCoin[]; sweptVtxos: VirtualCoin[] }

/** The operator, its indexer, the chain and a solver, in memory, behind the providers that the wallet app opens. */
export class ArkadeWorld {
  readonly coins: VirtualCoin[] = []
  readonly storage = {
    walletRepository: new InMemoryWalletRepository(),
    contractRepository: new InMemoryContractRepository(),
  }
  /** Everything the operator was asked to do with money, in order. */
  readonly calls: string[] = []
  offline = false
  /** The operator takes the next transaction, but its answer gets lost and the transaction stays pending. */
  losesAnswer = false
  /** Seconds that the time of the chain is behind the clock on the wall. */
  chainLag = HOUR
  quoteLife = 600
  info = operatorInfo()
  readonly lockups: Lockup[] = []
  private readonly pending = new Map<string, { answer: SubmitAnswer; outputs: () => void }>()
  private readonly txs = new Map<string, string>()
  private readonly listeners = new Set<(update: Update) => void>()
  private readonly operatorKey = SingleKey.fromPrivateKey(secret(3))

  constructor() {
    const answer = <T>(value: () => T | Promise<T>) => {
      if (this.offline) throw new ProviderUnavailableError('arkade request failed')
      return value()
    }
    const replace = <T extends object>(target: T, methods: Partial<Record<keyof T, (...args: never[]) => unknown>>) => {
      for (const [name, method] of Object.entries(methods) as [string, (...args: never[]) => unknown][])
        vi.spyOn(target as Record<string, () => unknown>, name).mockImplementation(async (...args) =>
          answer(() => method(...(args as never[]))),
        )
    }
    replace(RestOperatorProvider.prototype, {
      getInfo: () => this.info,
      submitTx: (tx: string, checkpoints: string[]) => this.submitTx(tx, checkpoints),
      finalizeTx: (arkTxid: string) => this.finalizeTx(arkTxid),
      getPendingTxs: () => [...this.pending.values()].map(({ answer }) => answer),
    })
    replace(RestIndexerProvider.prototype, {
      getVtxos: ({ scripts, outpoints, pendingOnly }: GetVtxosOptions) => ({
        vtxos: this.coins
          .filter((coin) => scripts?.includes(coin.script) ?? outpoints?.some((o) => outpoint(o) === outpoint(coin)))
          .filter((coin) => !pendingOnly || this.pending.has(coin.arkTxId ?? ''))
          .map((coin) => ({ ...coin })),
      }),
      getVirtualTxs: (ids: string[]) => ({ txs: ids.flatMap((id) => this.txs.get(id) ?? []) }),
      subscribeForScripts: () => 'subscription',
      unsubscribeForScripts: () => undefined,
    })
    vi.spyOn(RestIndexerProvider.prototype, 'getSubscription').mockImplementation((_id, signal) =>
      this.subscription(signal),
    )
    replace(EsploraProvider.prototype, {
      getChainTip: () => ({ height: 1000, time: now() - this.chainLag, hash: '00'.repeat(32) }),
      getCoins: () => [],
      getTransactions: () => [],
      getTxOutspends: () => [],
      getFeeRate: () => 1,
      watchAddresses: () => () => undefined,
    })
  }

  private async *subscription(signal: AbortSignal): AsyncIterableIterator<Update> {
    const waiting: Update[] = []
    let wake = () => {}
    const listener = (update: Update) => {
      waiting.push(update)
      wake()
    }
    this.listeners.add(listener)
    signal.addEventListener('abort', () => wake())
    while (!signal.aborted) {
      const update = waiting.shift()
      if (update) yield update
      else await new Promise<void>((resolve) => (wake = resolve))
    }
    this.listeners.delete(listener)
  }

  private publish(newVtxos: VirtualCoin[], spentVtxos: VirtualCoin[] = []) {
    const scripts = [...newVtxos, ...spentVtxos].map((coin) => coin.script)
    for (const listener of this.listeners) listener({ scripts, newVtxos, spentVtxos, sweptVtxos: [] })
  }

  fund(script: string, value: number, coin: Partial<VirtualCoin> = {}): VirtualCoin {
    const created: VirtualCoin = {
      txid: hex.encode(sha256(Uint8Array.of(this.coins.length))),
      vout: 0,
      value,
      status: { confirmed: true },
      createdAt: new Date(),
      script,
      isUnrolled: false,
      isSpent: false,
      isSwept: false,
      isPreconfirmed: false,
      spentBy: '',
      settledBy: '',
      arkTxId: '',
      commitmentTxIds: ['cc'.repeat(32)],
      expiresAt: new Date(Date.now() + 28 * 24 * HOUR * 1000),
      ...coin,
    }
    this.coins.push(created)
    this.publish([created])
    return created
  }

  private async submitTx(encoded: string, encodedCheckpoints: string[]) {
    const tx = fromPsbt(encoded)
    const checkpoints = encodedCheckpoints.map(fromPsbt)
    this.calls.push('submit')
    const spent = checkpoints.map((checkpoint) => {
      const input = checkpoint.getInput(0)
      const coin = this.coins.find((coin) => outpoint(coin) === `${hex.encode(input.txid!)}:${input.index}`)
      if (!input.tapScriptSig?.length) throw new Error('the operator got a checkpoint without a signature')
      if (!coin) throw new ArkError(1, 'vtxo not found', 'VTXO_NOT_FOUND')
      if (coin.isSpent) throw new ArkError(5, 'vtxo already spent', 'VTXO_ALREADY_SPENT')
      if (checkpoint.lockTime > now() - this.chainLag)
        throw new ArkError(24, 'closure is locked', 'FORFEIT_CLOSURE_LOCKED')
      return coin
    })
    const signed = await this.operatorKey.sign(tx)
    const signedCheckpoints = await Promise.all(checkpoints.map((checkpoint) => this.operatorKey.sign(checkpoint, [0])))
    const answer = { arkTxid: tx.id, finalArkTx: psbt(signed), signedCheckpointTxs: signedCheckpoints.map(psbt) }
    this.spend(signed, signedCheckpoints, spent)
    this.pending.set(tx.id, { answer, outputs: () => this.createOutputs(signed) })
    if (this.losesAnswer) {
      this.losesAnswer = false
      throw new ProviderUnavailableError('arkade request timed out')
    }
    this.finalizeTx(tx.id)
    return answer
  }

  /** The operator finishes what it took without an answer. */
  finishPending = () => [...this.pending.keys()].forEach((arkTxid) => this.finalizeTx(arkTxid))

  private finalizeTx(arkTxid: string) {
    this.pending.get(arkTxid)?.outputs()
    this.pending.delete(arkTxid)
  }

  private spend(tx: Transaction, checkpoints: Transaction[], spent: VirtualCoin[]) {
    this.txs.set(tx.id, psbt(tx))
    spent.forEach((coin, i) => {
      Object.assign(coin, { isSpent: true, spentBy: checkpoints[i].id, arkTxId: tx.id })
      this.txs.set(checkpoints[i].id, psbt(checkpoints[i]))
    })
    this.publish([], spent)
  }

  private createOutputs(tx: Transaction) {
    for (let vout = 0; vout < tx.outputsLength; vout++) {
      const { script, amount } = tx.getOutput(vout)
      if (script?.[0] !== 0x51 || hex.encode(script) === hex.encode(P2A.script)) continue
      this.fund(hex.encode(script), Number(amount), { txid: tx.id, vout, isPreconfirmed: true })
    }
  }

  /** What the solver of a Lightning payment does once the lockup is funded: it takes it with the preimage. */
  payInvoice(preimage = PREIMAGE) {
    const { script } = this.lockups.find(({ paymentHash }) => paymentHash === hex.encode(sha256(preimage)))!
    const coin = this.coinsAt(script.pkScript).find((coin) => !coin.isSpent)!
    const { arkTx, checkpoints } = buildOffchainTx(
      [{ ...coin, tapLeafScript: script.functionByName('claim')!.tapLeafScript, tapTree: script.encode() }],
      [{ script: p2tr(key.payout), amount: BigInt(coin.value) }],
      unroll,
    )
    setArkPsbtField(checkpoints[0], 0, ConditionWitness, [preimage])
    this.spend(arkTx, checkpoints, [coin])
    this.createOutputs(arkTx)
  }

  /** What the solver does once somebody paid its Lightning invoice. */
  fundReceive() {
    const { script, amount } = this.lockups.at(-1)!
    return this.fund(hex.encode(script.pkScript), amount)
  }

  coinsAt = (script: Uint8Array) => this.coins.filter((coin) => coin.script === hex.encode(script))

  readonly solver: Pick<SwapClientConfig, 'transportFor' | 'fetchImpl' | 'emulatorPubkey'> = {
    emulatorPubkey: undefined,
    fetchImpl: async () => Response.json({ price: 100_000 }),
    transportFor: () =>
      ({
        attestedResponder: hex.encode(key.discovery),
        requestQuote: async (payload: Record<string, unknown>) =>
          payload.pair === LIGHTNING_SEND_PAIR || payload.pair === LIGHTNING_RECEIVE_PAIR
            ? this.lightningQuote(payload)
            : this.dollarQuote(payload),
        status: async () => null,
        close: async () => undefined,
      }) as never,
  }

  /** Dollars for sats, from an offer that only this solver can take, and only until the quote runs out. */
  private dollarQuote(payload: Record<string, unknown>): RfqQuote {
    const profile = payload.profile as Record<string, string>
    const giveAmount = BigInt(payload.amount as string)
    const plan = planOffer({ market: markets[1], give: 'base', giveAmount, feedValue: 100_000, safetyBps: 0 })
    const script = offerContract(
      {
        wantAmount: plan.receive.atomic,
        wantAsset: asset.AssetId.fromString(USD),
        makerPkScript: hex.decode(profile.maker_pk_script),
        makerPublicKey: hex.decode(profile.maker_public_key),
        emulatorPubkey: key.operator,
        exitDelay: seconds(4096),
        taker: key.discovery,
        nonce: assetRfqNonce(payload.rfq_id as string),
      },
      key.operator,
      ASSET_SWAP_DIRECTED_NONCE_V2,
    )
    return {
      v: 1,
      type: 'rfq_quote',
      rfq_id: payload.rfq_id,
      pair: payload.pair,
      from_amount: String(giveAmount),
      to_amount: String(plan.receive.atomic),
      solver_pubkey: hex.encode(key.discovery),
      valid_until: now() + this.quoteLife,
      contract_version: ASSET_SWAP_DIRECTED_NONCE_V2,
      profile: {
        offer_address: script.address('tark', key.operator).encode(),
        offer_pk_script: hex.encode(script.pkScript),
      },
    } as unknown as RfqQuote
  }

  private lightningQuote(payload: Record<string, unknown>): RfqQuote {
    const profile = payload.profile as Record<string, string>
    const sends = payload.pair === LIGHTNING_SEND_PAIR
    const refundLocktime = now() + REFUND_AFTER
    const claimDelay = unilateralClaimDelay(4096)
    const soloRefundDelay = Math.ceil(REFUND_AFTER / 512) * 512
    const paymentHash = sends ? toInvoiceFacts(profile.invoice, 'regtest').paymentHash : profile.payment_hash
    const amount = sends ? 5050 : 4950
    const script = UnifiedHTLC.script({
      rail: 'arkade',
      sender: sends ? hex.decode(profile.client_refund_pubkey) : key.solver,
      receiver: sends ? key.solver : hex.decode(profile.payout_pubkey),
      operatorKey: key.operator,
      preimageHash: ripemd160(hex.decode(paymentHash)),
      refundLocktime: BigInt(refundLocktime),
      claimDelay: seconds(claimDelay),
      jointRefundDelay: seconds(claimDelay),
      soloRefundDelay: seconds(soloRefundDelay),
      receiverScript: sends ? key.payout : ArkAddress.decode(profile.payout_address).pkScript.slice(2),
      senderScript: sends ? ArkAddress.decode(profile.refund_address).pkScript.slice(2) : key.solverRefund,
      minClaimSat: BigInt(amount),
      claimFeeCapSat: 0n,
    })
    this.lockups.push({ script, paymentHash, amount })
    return {
      v: 1,
      type: 'rfq_quote',
      rfq_id: payload.rfq_id as string,
      pair: payload.pair,
      from_amount: sends ? 5050 : 5000,
      to_amount: sends ? 5000 : 4950,
      solver_pubkey: hex.encode(key.solver),
      valid_until: now() + this.quoteLife,
      refund_locktime: refundLocktime,
      contract_version: 'unified-htlc-v1',
      profile: {
        lockup_address: script.address('tark', key.operator).encode(),
        refund_without_receiver_delay: soloRefundDelay,
        amount: String(amount),
        ...(sends
          ? { receiver_pk_script: hex.encode(p2tr(key.payout)) }
          : {
              payment_hash: paymentHash,
              invoice: invoiceFor(hex.decode(paymentHash)),
              solver_refund_pk_script: hex.encode(p2tr(key.solverRefund)),
            }),
      },
    } as unknown as RfqQuote
  }
}

/** A hardware wallet: one key, and somebody who can say no at any signature. */
export class Card {
  private readonly key = SingleKey.fromPrivateKey(secret(13))
  signatures = 0
  /** Asked before each transaction, with the number of signatures so far. The error comes instead of the next ones. */
  refuse: (nth: number, by: SignerUser) => SignerError | undefined | Promise<SignerError> = () => undefined

  identity(by: SignerUser, inOneGo = true): Identity {
    const sign = async (tx: Transaction, inputs?: number[]) => {
      const refusal = await this.refuse(this.signatures, by)
      if (refusal) throw refusal
      this.signatures += inputs?.length ?? tx.inputsLength
      return this.key.sign(tx, inputs)
    }
    const identity: Identity & { signMultiple?: (requests: SignRequest[]) => Promise<Transaction[]> } = {
      xOnlyPublicKey: () => this.key.xOnlyPublicKey(),
      compressedPublicKey: () => this.key.compressedPublicKey(),
      signerSession: () => this.key.signerSession(),
      signMessage: (message, type) => this.key.signMessage(message, type),
      sign,
    }
    if (inOneGo)
      identity.signMultiple = async (requests) => {
        const signed: Transaction[] = []
        for (const { tx, inputIndexes } of requests) signed.push(await sign(tx, inputIndexes))
        return signed
      }
    return identity
  }
}

/** Lets the clock and every timer run. */
export const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000)
