import {
  decodeBoardingExit,
  Estimator,
  isCooperativelyMigratable,
  OnchainWallet,
  TxWeightEstimator,
} from '@arkade-os/sdk'
import { quoteIdOfSwapId, type SwapClient } from '@arkade-os/swap'
import { readableRecord, splitRecords } from '@arkade-os/swap/advanced'
import { findLockupVtxos } from '@arkade-os/swap/protocol'
import { hex } from '@scure/base'
import { consoleError } from '../logs'
import { exitCandidates, outputAfterItsFee } from '../operator'
import { sleep } from '../sleep'
import { loadRecords } from '../swapRecords'
import { assetSwapRepository } from '../swapRepository'
import type { ForegroundWallet } from '../walletRuntime'
import { assertNoInterruptedSend, runSwapWork, syncedContracts } from './swaps'
import { SignerError, type SignerTask } from './types'

const SWAP_TRIES = 20
const COINS_IN_PROOF = 20
/** Each one takes two signatures, and somebody may have to hold a card all the time. */
const COINS_AT_ONCE = 10

type Found = Promise<SignerTask | undefined>
type WaitingSwap = { id: string; script: string; updatedAt: number; reason?: string; deadline?: number }

/** The SDK often keeps only the text of an error. A cancel has to stay a cancel, because nobody shows it. */
const errorOf = (text: string): Error => {
  const cancelled = new SignerError('cancelled')
  return text === cancelled.message ? cancelled : new Error(text)
}

/** Work stays on the list when its coins cannot be counted now. */
async function countSignatures(count: () => Promise<number>): Promise<number | undefined> {
  try {
    return await count()
  } catch (error) {
    consoleError(error, 'Unable to count the signatures that the hardware wallet has to make')
  }
}

/**
 * To ask the operator for an interrupted payment, the wallet proves that it owns every coin it ever had. The coins of
 * the payment itself may need one more signature each, but nobody knows them before.
 */
async function signaturesOfProof(wallet: ForegroundWallet): Promise<number> {
  const script = [...(await wallet.getScriptMap()).keys()]
  const contracts = await (await wallet.getContractManager()).getContractsWithVtxos({ script })
  const coins = contracts
    .flatMap(({ vtxos }) => vtxos)
    .filter(({ isUnrolled, value }) => !isUnrolled && value >= wallet.dustAmount).length
  return coins + Math.ceil(coins / COINS_IN_PROOF)
}

async function findInterruptedSend(wallet: ForegroundWallet): Found {
  if (!(await wallet.deferPendingTxRecovery())) return
  const run = async () => {
    try {
      await wallet.resumeDeferredPendingTxs(() => !wallet.closing)
    } finally {
      // The SDK allows new payments after one try, even if a signature was refused in it.
      await wallet.deferPendingTxRecovery()
    }
    if (wallet.hasDeferredPendingTxRecovery) throw new SignerError('failed')
  }
  const signatures = await countSignatures(() => signaturesOfProof(wallet))
  return { kind: 'interrupted-send', swaps: false, signatures, run }
}

/** Swaps that need a signature to go on. The time of the chain decides about a refund, and it is behind the clock. */
async function waitingSwaps(wallet: ForegroundWallet, receiveId?: string): Promise<WaitingSwap[]> {
  // Receive checks one invoice frequently. Avoid scanning the wallet history or polling the chain for unrelated refunds.
  const record = receiveId && (await assetSwapRepository.getSwapRecord(quoteIdOfSwapId(receiveId)))
  const { corridor, offer } = splitRecords(
    receiveId ? (record && readableRecord(record) ? [record] : []) : await loadRecords(),
  )
  const arrived = corridor.filter(({ state, claimFailure }) => state === 'claimable' && claimFailure)
  const refused = corridor.filter(({ kind, state }) => kind !== 'lightning_receive' && state === 'needs_counterparty')
  let chainTime = 0
  try {
    if (refused.length) chainTime = (await wallet.onchainProvider.getChainTip()).time
  } catch (error) {
    consoleError(error, 'Unable to read the time of the chain')
  }
  const due = refused.filter(({ refundLocktime }) => refundLocktime < chainTime)
  const cancelling = offer.filter(({ status }) => status === 'cancelling')
  return [
    ...arrived.map(({ id, updatedAt, lockupPkScript: script, claimFailure: reason, refundLocktime: deadline }) => {
      return { id, updatedAt, script, reason, deadline }
    }),
    ...due.map(({ id, updatedAt, lockupPkScript: script, blockedReason: reason }) => {
      return { id, updatedAt, script, reason }
    }),
    ...cancelling.map(({ id, updatedAt, swapPkScript: script }) => ({ id, updatedAt, script })),
  ]
}

/** Coins that the operator swept do not count, because no signature gets them back. */
async function signaturesOfSwap(wallet: ForegroundWallet, { script }: WaitingSwap): Promise<number> {
  const coins = await findLockupVtxos(await syncedContracts(wallet), hex.decode(script))
  return 2 * coins.filter(({ recoverable }) => !recoverable).length
}

export async function findSwapWork(wallet: ForegroundWallet, client: SwapClient, receiveId?: string): Found {
  const swaps = (await waitingSwaps(wallet, receiveId)).filter((swap) => !receiveId || swap.deadline !== undefined)
  const counts = await Promise.all(swaps.map((swap) => countSignatures(() => signaturesOfSwap(wallet, swap))))
  const waiting = swaps.filter((_swap, index) => counts[index] !== 0)
  if (!waiting.length) return
  const deadlines = waiting.flatMap(({ deadline }) => deadline ?? [])
  const run = async () => {
    await assertNoInterruptedSend(wallet)
    const stateOf = ({ id, updatedAt, reason }: WaitingSwap) => `${id} ${updatedAt} ${reason}`
    const before = (await waitingSwaps(wallet, receiveId)).map(stateOf)
    const refused = new SignerError('refused').message
    for (let tries = 0; tries < SWAP_TRIES; tries++) {
      const failure: unknown = await runSwapWork(client).catch((error: unknown) => error)
      const left = (await waitingSwaps(wallet, receiveId)).filter((swap) => waiting.some(({ id }) => id === swap.id))
      if (!left.length) return
      if (failure) throw failure
      const reasons = left.filter((swap) => !before.includes(stateOf(swap))).map(({ reason }) => reason)
      const reason = reasons.find((reason) => reason && reason !== refused)
      if (reason) throw errorOf(reason)
      // The swap client was in the middle of a try that began before this action, so it did not start another one.
      await sleep(1000)
    }
    throw new SignerError('failed')
  }
  return {
    kind: 'swaps',
    swaps: true,
    signatures: counts.includes(undefined) ? undefined : counts.reduce<number>((sum, count) => sum + (count ?? 0), 0),
    deadline: deadlines.length ? Math.min(...deadlines) : undefined,
    run,
  }
}

/** This also works with a card that somebody holds: all signatures are made before the batch swap starts. */
async function findSweptCoins(wallet: ForegroundWallet): Found {
  const { fees, vtxoMaxAmount } = await wallet.getOperatorInfo()
  const estimator = new Estimator(fees.intentFee)
  const swept = (await exitCandidates(wallet, estimator)).filter(({ vtxo }) => vtxo.isSwept)
  const inputs: typeof swept = []
  let total = 0n
  for (const coin of swept.sort((a, b) => b.vtxo.value - a.vtxo.value)) {
    const next = total + BigInt(coin.vtxo.value)
    if (inputs.length === COINS_AT_ONCE || (vtxoMaxAmount >= 0n && next > vtxoMaxAmount)) continue
    inputs.push(coin)
    total = next
  }
  const address = await wallet.getAddress()
  const net = inputs.reduce((sum, { vtxo, inputFee }) => sum + vtxo.value - inputFee, 0)
  const amount = BigInt(outputAfterItsFee(estimator, address, net))
  if (amount < wallet.dustAmount) return
  const run = async () => {
    await wallet.settle({ inputs: inputs.map(({ vtxo }) => vtxo), outputs: [{ address, amount }] })
  }
  return { kind: 'recover-coins', swaps: false, signatures: 2 * (inputs.length + 1), run }
}

async function findExpiredDeposit(wallet: ForegroundWallet): Found {
  const manager = await wallet.getVtxoManager()
  const deposits = await manager.getExpiredBoardingUtxos()
  if (!deposits.length) return
  const weight = TxWeightEstimator.create()
  for (const deposit of deposits) {
    const { leaf } = decodeBoardingExit(deposit)!
    weight.addTapscriptInput(64, leaf[1].length - 1, leaf[0].merklePath.length * 32)
  }
  weight.addOutputAddress(await wallet.getBoardingAddress(), wallet.network)
  const feeRate = Math.max((await wallet.onchainProvider.getFeeRate()) ?? 0, OnchainWallet.MIN_FEE_RATE)
  const value = deposits.reduce((sum, deposit) => sum + deposit.value, 0)
  if (value - Math.ceil(Number(weight.vsize().value) * feeRate) < wallet.dustAmount) return
  const run = async () => {
    // Without automatic settlement the SDK refuses this to everybody.
    const settlementConfig = { value: { boardingUtxoSweep: true } }
    await (Object.create(manager, { settlementConfig }) as typeof manager).sweepExpiredBoardingUtxos()
  }
  return { kind: 'expired-deposit', swaps: false, signatures: deposits.length, run }
}

/** Deposits that a batch swap can still take. The SDK also reports the expired ones, but never moves them. */
async function depositsUnder(wallet: ForegroundWallet, keys: Set<string>) {
  const groups = await wallet.getBoardingUtxosForSigners(keys)
  const deposits = groups.filter(({ serverPubKey }) => keys.has(serverPubKey)).flatMap(({ coins }) => coins)
  const expired = await (await wallet.getVtxoManager()).getExpiredBoardingUtxos(deposits)
  return deposits.filter((deposit) => deposit.status.confirmed && !expired.includes(deposit))
}

async function findOldOperatorKey(wallet: ForegroundWallet, joinsBatchSwap: boolean): Found {
  if (!(await wallet.getOperatorInfo()).deprecatedSigners.length) return
  const manager = await wallet.getVtxoManager()
  const reports = (await manager.getDeprecatedSignerStatus()).filter(({ status }) => isCooperativelyMigratable(status))
  if (!reports.length) return
  const keys = new Set(reports.map(({ signerPubKey }) => signerPubKey))
  const deposits = await depositsUnder(wallet, keys)
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  const inCoins = sum(reports.map(({ totalValue }) => totalValue))
  if (inCoins < wallet.dustAmount && sum(deposits.map(({ value }) => value)) < wallet.dustAmount) return
  // The SDK moves a deposit with a batch swap, which asks for its signature while a clock runs.
  if (deposits.length && !joinsBatchSwap) return
  const run = async () => {
    await assertNoInterruptedSend(wallet)
    // One may have arrived since this was offered.
    if (!joinsBatchSwap && (await depositsUnder(wallet, keys)).length) throw new SignerError('failed')
    const { vtxos, boarding } = await manager.migrateDeprecatedSignerVtxos()
    const error = vtxos?.error ?? boarding?.error
    if (error) throw errorOf(error)
    if (!vtxos?.txid && !boarding?.txid) throw new SignerError('failed')
  }
  const signatures = deposits.length ? undefined : 2 * sum(reports.map(({ vtxoCount }) => vtxoCount))
  return { kind: 'operator-key', swaps: false, signatures, run }
}

/**
 * Work that waits for the hardware wallet, in the order in which it should be done. This never asks for the device.
 * `joinsBatchSwap` is the answer of `canJoinBatchSwap`.
 */
export async function listSignerTasks(
  wallet: ForegroundWallet,
  client: SwapClient | undefined,
  joinsBatchSwap: boolean,
): Promise<SignerTask[]> {
  const results = await Promise.allSettled([
    findInterruptedSend(wallet),
    client && findSwapWork(wallet, client),
    findSweptCoins(wallet),
    findExpiredDeposit(wallet),
    findOldOperatorKey(wallet, joinsBatchSwap),
  ])
  return results.flatMap((result) => {
    if (result.status === 'fulfilled') return result.value ?? []
    consoleError(result.reason, 'Unable to look for work that waits for the hardware wallet')
    return []
  })
}
