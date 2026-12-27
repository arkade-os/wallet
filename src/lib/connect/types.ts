import type { Outpoint } from '@arkade-os/sdk'

/** What an app may ask for. `get_info` is part of every connection. */
export type ConnectMethod = 'get_info' | 'get_balance' | 'ark_pay' | 'ark_sign_message'

/** An app that the user connected. Times are Unix milliseconds unless a comment says otherwise. */
export interface AppConnection {
  /** The app's key for this connection, hex. */
  id: string
  /** This wallet's key for this connection, hex. Removed when the connection ends. */
  secret?: string
  /** What the user approved. The app refuses a wallet that answers with another key or address. */
  binding: { link: string; key: string; payoutAddress: string }
  /** Name and site are claims of the app. Nobody checked them. */
  name: string
  site?: string
  methods: ConnectMethod[]
  /** The app's prefix for message signatures. Ended connections keep it, so a second user of the name is noticed. */
  signingName?: string
  createdAt: number
  expiresAt?: number
  /** A relay has accepted the answer to the pairing. Until then every start sends it again. */
  announced: boolean
  /** Missing until the app has asked for something, which proves that it is there. */
  lastRequestAt?: number
  mutedUntil?: number
  /** `wallet`: the key, the operator or the network of this wallet changed. */
  ended?: { at: number; by: 'user' | 'app' | 'time' | 'wallet' }
}

/** `unknown` is a result of its own: the money may have left. It never leads to a second attempt. */
export type PaymentState = 'sending' | 'sent' | 'not-sent' | 'unknown'

export interface AppPayment {
  /** Chosen by the app. For one app, one id is one payment, however often the app asks. */
  id: string
  app: string
  address: string
  amount: number
  fee: number
  /** The app's words. */
  label?: string
  state: PaymentState
  refusal?: 'USER_REJECTED' | 'INSUFFICIENT_BALANCE' | 'PAYMENT_FAILED'
  /** The coins it spends. Their fate tells what became of a payment whose answer got lost. */
  coins: Outpoint[]
  /** Unix seconds. The SDK submits nothing from then on. */
  validUntil: number
  txid?: string
  createdAt: number
}

/** Only a request without an answer is `ended`. After a yes it is `paid`, `signed`, `not-sent` or `unknown`. */
export type RequestPhase = 'asking' | 'working' | 'paid' | 'signed' | 'not-sent' | 'unknown' | 'ended'

interface RequestBase {
  /** Never used twice, also not when an app asks for the same payment again: the screens remember answers by it. */
  id: string
  app: AppConnection
  expiresAt: number
  phase: RequestPhase
}

export interface PaymentRequest extends RequestBase {
  kind: 'payment'
  address: string
  amount: number
  fee: number
  label?: string
  available: number
  /** What this wallet knows about the address. */
  recipient: { is: 'contact'; name: string } | { is: 'own' } | { is: 'paid-before' } | { is: 'new' }
  /** The wallet cannot pay this. The user still sees it: a silent refusal would let an app probe the balance. */
  problem?: 'balance' | 'limit' | 'operator'
  /** An earlier payment that this one may repeat by mistake. */
  earlier?: AppPayment
}

export interface SignatureField {
  /** Name and label are claims of the app. */
  name: string
  label?: string
  format: 'int' | 'sats' | 'time' | 'bytes' | 'key' | 'program'
  /** Decimal digits, or hex for `bytes`, `key` and `program`. */
  value: string
  /** The wallet compared it: this is its own key or address. */
  own?: boolean
}

export interface SignatureRequest extends RequestBase {
  kind: 'signature'
  signingName: string
  /** Names of other connections that may sign with the same name. */
  sharedWith: string[]
  label?: string
  fields: SignatureField[]
  /** Everything the signature covers, hex, and its SHA-256. */
  preimage: string
  digest: string
}

export type AppRequest = PaymentRequest | SignatureRequest

export type PairingProblem =
  | 'off'
  | 'host'
  | 'other-tab'
  | 'storage'
  | 'broken'
  | 'expired'
  | 'used'
  | 'spending-limit'
  | 'method'
  | 'signing-name'
  | 'network'
  | 'operator'

export interface PairingApp
  extends Pick<AppConnection, 'id' | 'name' | 'site' | 'methods' | 'signingName' | 'expiresAt'> {
  relays: string[]
}

/** The connect page, step by step. */
export type Pairing =
  | { step: 'refused'; problem: PairingProblem }
  | { step: 'asking'; app: PairingApp; sameName: AppConnection[]; sameSigningName: AppConnection[] }
  | { step: 'connecting'; app: PairingApp }
  /** No relay took the answer. Another attempt uses the same key, because a second key makes the app stop. */
  | { step: 'failed'; app: PairingApp }
  | { step: 'connected'; connection: AppConnection }
