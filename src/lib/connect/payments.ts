import {
  ArkAddress,
  isVtxoSpent,
  selectVirtualCoins,
  type ExtendedVirtualCoin,
  type IndexerProvider,
  type IWallet,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { OperatorInfo } from '../../providers/operator'
import { consoleError } from '../logs'
import { isOpen, type ConnectStore } from './store'
import type { AppPayment } from './types'

const REPEAT_MS = 10 * 60_000
/** For a submission that was on its way when the deadline passed. The SDK sets no time limit for it, so a slow one can
 * arrive minutes later. */
const MARGIN_MS = 15 * 60_000
/** The operator refuses an Arkade transaction above 40,000 weight units. 92 coins fit, or 80 with 20 kinds of assets. */
const MAX_COINS = 80
/** The SDK throws these before the operator sees anything. Only the name survives the service worker. */
const NOT_SENT = ['SendDeadlineExceededError', 'VtxoReservedError']

export interface PaymentPlan {
  coins: ExtendedVirtualCoin[]
  /** Change that is too small to be a coin. It is lost, so the user has to see it. */
  fee: number
}

/** The app's order with the identity and deadline of its request. */
export interface PaymentOrder extends Pick<AppPayment, 'id' | 'app' | 'address' | 'amount' | 'label'> {
  /** End of the request, Unix milliseconds. */
  expiresAt: number
}

const isSame =
  ({ app, id }: Pick<AppPayment, 'app' | 'id'>) =>
  (payment: AppPayment): boolean =>
    payment.app === app && payment.id === id

/** `consoleError` writes to the storage too. If that is full, it must not change what the app is told. */
const report = (err: unknown, msg: string) => {
  try {
    consoleError(err, msg)
  } catch {
    console.error(msg, err)
  }
}

const select = (coins: ExtendedVirtualCoin[], target: number) => {
  const largest = [...coins].sort((a, b) => b.value - a.value).slice(0, MAX_COINS)
  if (largest.reduce((sum, { value }) => sum + value, 0) < target) return undefined
  const selected = selectVirtualCoins(coins, target)
  const { inputs, changeAmount } = selected.inputs.length > MAX_COINS ? selectVirtualCoins(largest, target) : selected
  return { coins: inputs, change: Number(changeAmount) }
}

/** Chooses coins that the SDK will accept as they are. Undefined: the money is not there, or in too many coins.
 * The amount must be above 0, because the SDK pays dust for 0. */
export const planPayment = async (
  wallet: Pick<IWallet, 'getSpendableVtxos'>,
  amount: number,
  { dust, vtxoMinAmount }: Pick<OperatorInfo, 'dust' | 'vtxoMinAmount'>,
): Promise<PaymentPlan | undefined> => {
  const all = await wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true })
  const plain = all.filter(({ assets }) => !assets?.length)
  const minChange = Number(vtxoMinAmount)
  const first = select(plain, amount)
  if (first?.change === 0) return { coins: first.coins, fee: 0 }
  // The change carries the assets of the coins, and it needs at least dust for that.
  const withChange = select(plain, amount + minChange) ?? select(all, amount + Math.max(Number(dust), minChange))
  if (withChange) return { coins: withChange.coins, fee: 0 }
  return first && { coins: first.coins, fee: first.change }
}

const recordOrder = (store: ConnectStore, payment: AppPayment): AppPayment | undefined => {
  let known: AppPayment | undefined
  store.update((state) => {
    known = state.payments.find(isSame(payment))
    return known ? state : { ...state, payments: [...state.payments, payment] }
  })
  return known
}

const checkOrder = (known: AppPayment, order: Pick<AppPayment, 'address' | 'amount'>): AppPayment => {
  if (known.address !== order.address || known.amount !== order.amount) throw new Error('Payment details changed')
  return known
}

/** A refusal is final for this connection and id, even if an older request arrives after a restart. */
export const refusePayment = async (
  store: ConnectStore,
  { id, app, address, amount, label, expiresAt }: PaymentOrder,
  refusal: NonNullable<AppPayment['refusal']>,
): Promise<AppPayment> => {
  const payment: AppPayment = {
    id,
    app,
    address,
    amount,
    label,
    fee: 0,
    coins: [],
    state: 'not-sent',
    refusal,
    validUntil: Math.floor(expiresAt / 1000),
    createdAt: Date.now(),
  }
  const known = recordOrder(store, payment)
  if (known) checkOrder(known, payment)
  if (!known || known.state === 'not-sent') await store.flush()
  return known ?? payment
}

/** Returns what the journal says then: a payment that was sent or refused stays that way. */
const write = (store: ConnectStore, payment: AppPayment): AppPayment => {
  let saved = payment
  store.update((state) => {
    const before = state.payments.find(isSame(payment))
    if (before?.state === 'sent' || before?.refusal) saved = before
    if (before?.state === saved.state) return state
    const others = state.payments
    return { ...state, payments: before ? others.map((it) => (it === before ? saved : it)) : [...others, saved] }
  })
  return saved
}

/** Sends once, and never again by itself. The page stops waiting after a minute while the service worker goes on, so
 * an error proves nothing: `unknown` is for `checkPayment`. Without an entry on the disk nothing is sent. */
export const sendPayment = async (
  store: ConnectStore,
  wallet: Pick<IWallet, 'send'>,
  { id, app, address, amount, label, expiresAt }: PaymentOrder,
  { coins, fee }: PaymentPlan,
  signal?: AbortSignal,
): Promise<AppPayment> => {
  const payment: AppPayment = {
    id,
    app,
    address,
    amount,
    fee,
    label,
    state: 'sending',
    coins: coins.map(({ txid, vout }) => ({ txid, vout })),
    validUntil: Math.floor(expiresAt / 1000),
    createdAt: Date.now(),
  }
  let known: AppPayment | undefined
  try {
    known = recordOrder(store, payment)
  } catch (err) {
    report(err, 'An app payment was not sent, because it cannot be written down')
    return { ...payment, state: 'not-sent' }
  }
  if (known) return checkOrder(known, payment)

  let result: AppPayment = { ...payment, state: 'not-sent' }
  try {
    await store.flush()
    if (!signal?.aborted && Date.now() < payment.validUntil * 1000) {
      result = { ...payment, state: 'unknown' }
      const txid = await wallet.send({
        recipients: [{ address, amount }],
        selectedVtxos: coins,
        validUntil: payment.validUntil,
        maxChangeFee: fee,
      })
      result = { ...payment, state: 'sent', txid }
    }
  } catch (err) {
    report(err, 'An app payment failed')
    if (err instanceof Error && NOT_SENT.includes(err.name)) result = { ...payment, state: 'not-sent' }
  }
  try {
    result = write(store, result)
    if (!isOpen(result)) await store.flush()
  } catch (err) {
    report(err, 'The end of an app payment cannot be written down')
  }
  return result
}

/** Asks the coins of a payment what became of it. It spends all of them or none. */
export const checkPayment = async (
  indexer: Pick<IndexerProvider, 'getVtxos'>,
  payment: AppPayment,
  now: number,
): Promise<AppPayment> => {
  if (!isOpen(payment)) return payment
  const unknown: AppPayment = { ...payment, state: 'unknown' }
  const notSent: AppPayment = { ...payment, state: 'not-sent' }
  try {
    // They travel in a URL, and a part of them tells as much.
    const coins = payment.coins.slice(0, 64)
    const { vtxos } = await indexer.getVtxos({ outpoints: coins })
    const spent = vtxos.filter(isVtxoSpent)
    if (!spent.length) {
      const complete = coins.every(({ txid, vout }) => vtxos.some((coin) => coin.txid === txid && coin.vout === vout))
      return complete && now > payment.validUntil * 1000 + MARGIN_MS ? notSent : unknown
    }
    // Taken by a batch swap.
    if (spent.some(({ arkTxId, settledBy }) => settledBy && !arkTxId)) return notSent
    const txids = [...new Set(spent.flatMap(({ arkTxId }) => arkTxId || []))]
    if (!txids.length) return unknown
    // The payment and its change, in whatever order. They appear when the operator has finished the transaction.
    const outpoints = txids.flatMap((txid) => [0, 1].map((vout) => ({ txid, vout })))
    const { vtxos: outputs } = await indexer.getVtxos({ outpoints })
    // Below dust the script has another start, but the same key.
    const key = hex.encode(ArkAddress.decode(payment.address).vtxoTaprootKey)
    const paid = outputs.find(({ script, value }) => value === payment.amount && script.endsWith(key))
    if (paid) return { ...payment, state: 'sent', txid: paid.txid }
    return outputs.length ? notSent : unknown
  } catch (err) {
    console.error('Cannot check an app payment', err)
    return unknown
  }
}

/** Writes down what `checkPayment` has found, and returns what the journal says then. One transaction counts for one
 * payment: a second attempt spends the same coins, so both would find it. */
export const savePayment = (store: ConnectStore, checked: AppPayment): AppPayment => {
  const { address, amount, txid } = checked
  const { payments } = store.read()
  const twins = payments.filter((it) => !isSame(checked)(it) && it.address === address && it.amount === amount)
  const taken = twins.some((it) => it.txid === txid)
  // The answer to one that is being sent will tell whose transaction this is.
  const disputed = twins.some((it) => it.state === 'sending')
  if (!txid || !(taken || disputed)) return write(store, checked)
  return write(store, { ...checked, state: taken ? 'not-sent' : 'unknown', txid: undefined })
}

/** At start, before the first request is answered: the payments whose end nobody knows. What an earlier page was
 * sending is one of them now. If the browser died, only the flushed payments may be left. */
export const openPayments = async (store: ConnectStore): Promise<AppPayment[]> => {
  const flushed = await store.flushed()
  store.update((state) => {
    const key = ({ app, id }: AppPayment) => `${app}:${id}`
    const journal = new Map(state.payments.map((payment) => [key(payment), payment]))
    let changed = false
    for (const copy of flushed) {
      const local = journal.get(key(copy))
      if (local) checkOrder(local, copy)
      if (!local || (isOpen(local) && !isOpen(copy))) {
        journal.set(key(copy), copy)
        changed = true
      }
    }
    if (!changed && !state.payments.some((payment) => payment.state === 'sending')) return state
    const payments = [...journal.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((payment): AppPayment => (payment.state === 'sending' ? { ...payment, state: 'unknown' } : payment))
    return { ...state, payments }
  })
  return store.read().payments.filter(isOpen)
}

/** The payment that the user must hear about before approving another one. The same order can come from another `app`,
 * because a shop has a new key after it was connected again. */
export const earlierPayment = (
  payments: AppPayment[],
  { id, app, address, amount }: Pick<AppPayment, 'id' | 'app' | 'address' | 'amount'>,
  now: number,
): AppPayment | undefined => {
  const possible = payments.filter((it) => it.state !== 'not-sent')
  const same = possible.filter((it) => it.address === address && it.amount === amount)
  return (
    possible.filter((it) => it.id === id).pop() ??
    same.filter((it) => isOpen(it) || now - it.createdAt < REPEAT_MS).pop() ??
    possible.filter((it) => it.app === app && isOpen(it)).pop()
  )
}

/** One id of an app is one payment. The app may ask again, but not for something else. */
export const knownPayment = (
  payments: AppPayment[],
  request: Pick<AppPayment, 'app' | 'id' | 'address' | 'amount'>,
): { is: 'new' } | { is: 'same'; payment: AppPayment } | { is: 'changed' } => {
  const payment = payments.find(isSame(request))
  if (!payment) return { is: 'new' }
  const same = payment.address === request.address && payment.amount === request.amount
  return same ? { is: 'same', payment } : { is: 'changed' }
}
