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
  /** On disk when it returns. If the browser refuses the write it throws, and nothing has changed. Only one tab at a
   * time may call this: when two tabs write at the same moment, the browser loses some of the writes. */
  update: (change: (state: ConnectState) => ConnectState) => void
  close: () => void
}

const EMPTY: ConnectState = { apps: [], payments: [], handled: {} }

/** Nobody knows yet whether this payment left the wallet. */
export const isOpen = ({ state }: AppPayment): boolean => state === 'sending' || state === 'unknown'

const isState = (value: any): value is ConnectState =>
  Array.isArray(value?.apps) &&
  Array.isArray(value.payments) &&
  typeof value.handled === 'object' &&
  value.handled !== null

const tidy = (state: ConnectState): ConnectState => ({
  ...state,
  payments: state.payments.filter((payment, i, { length }) => i >= length - MAX_PAYMENTS || isOpen(payment)),
  handled: Object.fromEntries(Object.entries(state.handled).filter(([, until]) => until > Date.now())),
})

/** Throws if the saved value cannot be read. It is never overwritten then: it can hold the only trace of a payment. */
export const openConnectStore = (secret: Uint8Array): ConnectStore => {
  const cipher = cashSecretCipher(secret)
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
      // The event of another tab's write can still be on its way.
      if (!closed) refresh()
      if (closed) throw new Error('The Connect store is closed')
      const changed = change(state)
      if (changed === state) return
      const next = tidy(changed)
      const value = cipher.encrypt(JSON.stringify(next))
      localStorage.setItem(STORAGE_KEY, value)
      saved = value
      state = next
      notify()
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
