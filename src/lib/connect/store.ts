import { awaitTransaction, closeDatabase, openDatabase, promisifyRequest } from '@arkade-os/sdk'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { cashSecretCipher } from '../arkadeCashSecret'
import { consoleError } from '../logs'
import type { AppConnection, AppPayment } from './types'

const STORAGE_KEY = 'arkade-connect'
const MAX_PAYMENTS = 500

export interface ConnectState {
  apps: AppConnection[]
  /** Oldest first. */
  payments: AppPayment[]
  /** Ids of requests, each with the time in Unix milliseconds from which it cannot come again. */
  handled: Record<string, number>
}

export interface ConnectStore {
  /** The same object until something changed. */
  read: () => ConnectState
  subscribe: (listener: () => void) => () => void
  /** Saved when it returns. If the browser refuses the write it throws, and nothing has changed. Only one tab at a time
   * may call this: when two tabs write at the same moment, the browser loses some of the writes. */
  update: (change: (state: ConnectState) => ConnectState) => void
  /** Brings the payments to the disk. localStorage can stay in memory for a minute, and is lost if the browser dies. */
  flush: () => Promise<void>
  /** The payments of the last `flush`. */
  flushed: () => Promise<AppPayment[]>
  close: () => void
}

const EMPTY: ConnectState = { apps: [], payments: [], handled: {} }

/** Nobody knows yet whether this payment left the wallet. */
export const isOpen = ({ state }: AppPayment): boolean => state === 'sending' || state === 'unknown'

const isPayments = (value: unknown): value is AppPayment[] =>
  Array.isArray(value) &&
  value.every(
    (it) =>
      typeof it?.id === 'string' &&
      typeof it.app === 'string' &&
      typeof it.address === 'string' &&
      Number.isSafeInteger(it.amount) &&
      Number.isSafeInteger(it.fee) &&
      Number.isSafeInteger(it.createdAt) &&
      Number.isSafeInteger(it.validUntil) &&
      ['sending', 'sent', 'not-sent', 'unknown'].includes(it.state) &&
      (it.refusal === undefined ||
        (it.state === 'not-sent' &&
          ['USER_REJECTED', 'INSUFFICIENT_BALANCE', 'PAYMENT_FAILED'].includes(it.refusal))) &&
      Array.isArray(it.coins) &&
      it.coins.every(
        (coin: AppPayment['coins'][number]) => typeof coin?.txid === 'string' && Number.isSafeInteger(coin.vout),
      ),
  )

const isState = (value: unknown): value is ConnectState =>
  typeof value === 'object' &&
  value !== null &&
  'apps' in value &&
  Array.isArray(value.apps) &&
  value.apps.every((app) => typeof app?.id === 'string') &&
  'payments' in value &&
  isPayments(value.payments) &&
  'handled' in value &&
  typeof value.handled === 'object' &&
  value.handled !== null &&
  !Array.isArray(value.handled)

const tidy = (state: ConnectState): ConnectState => {
  const active = new Set(state.apps.filter((app) => !app.ended).map((app) => app.id))
  return {
    ...state,
    payments: state.payments.filter(
      (payment, i, { length }) => i >= length - MAX_PAYMENTS || isOpen(payment) || active.has(payment.app),
    ),
    handled: Object.fromEntries(Object.entries(state.handled).filter(([, until]) => until > Date.now())),
  }
}

const withCopy = async <T>(use: (db: IDBDatabase) => Promise<T>): Promise<T> => {
  const db = await openDatabase(STORAGE_KEY, 1, (db) => void db.createObjectStore('payments'))
  try {
    return await use(db)
  } finally {
    await closeDatabase(STORAGE_KEY)
  }
}

const writeCopy = (change: (payments: IDBObjectStore) => void) =>
  withCopy(async (db) => {
    const transaction = db.transaction('payments', 'readwrite', { durability: 'strict' })
    change(transaction.objectStore('payments'))
    await awaitTransaction(transaction)
  })

/** For a reset of the wallet, which empties localStorage itself. */
export const clearAppPayments = (): Promise<void> => writeCopy((payments) => payments.clear())

/** Throws if the saved value cannot be read. It is never overwritten then: it can hold the only trace of a payment. */
export const openConnectStore = (secret: Uint8Array): ConnectStore => {
  const cipher = cashSecretCipher(secret)
  // An earlier wallet's copy is unrelated. A damaged copy of this wallet must stop it serving payments.
  const copyKey = hex.encode(hmac(sha256, secret, new TextEncoder().encode(STORAGE_KEY)))
  const listeners = new Set<() => void>()
  let saved: string | null = null
  let state = EMPTY
  let closed = false

  const notify = () => listeners.forEach((listener) => listener())

  const refresh = () => {
    const found = localStorage.getItem(STORAGE_KEY)
    if (found === saved) return
    const next: unknown = found === null ? EMPTY : JSON.parse(cipher.decrypt(found))
    if (!isState(next)) throw new Error('The saved Connect data has another shape')
    // Another tab has reset the wallet, and the next wallet could not read what this key writes.
    if (found === null) closed = true
    saved = found
    state = next
    notify()
  }

  const checkOpen = () => {
    // The event of another tab's write can still be on its way.
    if (!closed) refresh()
    if (closed) throw new Error('The Connect store is closed')
  }

  const onStorage = ({ key }: StorageEvent) => {
    if (key !== null && key !== STORAGE_KEY) return
    try {
      refresh()
    } catch (err) {
      consoleError(err, 'Cannot read the Connect data of another tab')
    }
  }

  refresh()
  window.addEventListener('storage', onStorage)

  return {
    read: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    update: (change) => {
      checkOpen()
      const changed = change(state)
      if (changed === state) return
      const next = tidy(changed)
      const value = cipher.encrypt(JSON.stringify(next))
      localStorage.setItem(STORAGE_KEY, value)
      saved = value
      state = next
      notify()
    },
    flush: async () => {
      await writeCopy((payments) => {
        checkOpen()
        payments.put(cipher.encrypt(JSON.stringify(state.payments)), copyKey)
      })
      checkOpen()
    },
    flushed: async () => {
      checkOpen()
      const copy = await withCopy((db) =>
        promisifyRequest(db.transaction('payments').objectStore('payments').get(copyKey)),
      )
      checkOpen()
      if (copy === undefined) return []
      const payments: unknown = JSON.parse(cipher.decrypt(copy))
      if (!isPayments(payments)) throw new Error('The saved payments have another shape')
      return payments
    },
    close: () => {
      closed = true
      window.removeEventListener('storage', onStorage)
    },
  }
}

/** The connection stays in the list, without its key. Who ended it first is what counts. */
export const endConnection = (
  state: ConnectState,
  id: string,
  by: NonNullable<AppConnection['ended']>['by'],
  at: number,
): ConnectState => {
  const app = state.apps.find((it) => it.id === id && !it.ended)
  if (!app) return state
  return { ...state, apps: state.apps.map((it) => (it === app ? { ...it, secret: undefined, ended: { at, by } } : it)) }
}
