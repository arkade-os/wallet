import type { RecordedAssetPayment } from '@arkade-os/swap'
import type { TaxiActivity } from './taxiActivity'
import { Asset, NetworkName, type ExtendedVirtualCoin, type ServiceWorkerWalletMode } from '@arkade-os/sdk'

export type Addresses = {
  boardingAddr: string
  offchainAddr: string
}

export type Config = {
  announcementsSeen: string[]
  apps: {
    assets: {
      enabled: boolean
    }
  }
  autoClaimFreeTaxi?: boolean
  operatorUrl: string
  currency: Currencies
  /** Board deposits and renew them through the network's Executor while the wallet is offline. Not exposed in the UI: VITE_EXECUTOR_ENABLED sets it. */
  executor: boolean
  importedAssets: string[]
  language?: Language
  haptics: boolean
  nostrBackup: boolean
  notifications: boolean
  pubkey: string
  receiveViaTokens: boolean
  /** Handle of the lightning address the wallet receives on, when it owns several; empty for the server default. */
  lnurlPrimary: string
  showBalance: boolean
  dismissedBanners: string[]
  theme: Themes
  unit: Unit
  walletMode: ServiceWorkerWalletMode
  // deprecated
  currencyDisplay?: string
  fiat?: Currencies
}

export enum Currencies {
  USD = 'USD',
  EUR = 'EUR',
  CHF = 'CHF',
  GBP = 'GBP',
  JPY = 'JPY',
  CNY = 'CNY',
  BRL = 'BRL',
  BTC = 'BTC',
}

export enum Language {
  English = 'en',
  Spanish = 'es',
  Portuguese = 'pt',
}

export enum SettingsSections {
  Advanced = 'Advanced',
  General = 'General',
  Security = 'Security',
  Display = 'Display',
}

export enum SettingsOptions {
  Menu = 'menu',
  Contacts = 'contacts',
  About = 'about',
  Advanced = 'advanced',
  ArkadeMint = 'Arkade Mint',
  Backup = 'backup',
  Cash = 'vouchers',
  BitcoinUnit = 'bitcoin unit',
  Contracts = 'contracts',
  Currency = 'Currency',
  Display = 'display',
  General = 'general',
  Haptics = 'haptic feedback',
  Lock = 'lock wallet',
  Logs = 'logs',
  Language = 'language',
  Lnurl = 'lightning address',
  Notifications = 'notifications',
  Notes = 'notes',
  Password = 'change password',
  Reset = 'reset wallet',
  Operator = 'operator',
  Solvers = 'solvers',
  Support = 'support',
  Theme = 'theme',
  Vtxos = 'coin control',
}

export enum Themes {
  Auto = 'Auto',
  Dark = 'Dark',
  Light = 'Light',
}

/**
 * The lockup leg of a Lightning send, recorded against its funding txid.
 *
 * A Lightning send is two transactions, not one: the tx the wallet signs funds
 * the lockup covenant, and a second tx spends it — the solver's claim once it
 * has paid the invoice, or the refund back to us when it could not. Only the
 * first is the wallet's own, so nothing in tx history can name the second; the
 * covenant's script is what lets the receipt find it.
 */
export type LnSendActivity = {
  /** Hex pkScript of the lockup covenant — the indexer's watch key. */
  swapPkScript: string
  /** The tx that ended the swap, absent until one exists. */
  spend?: LnSendSpend
}

/** The tx that spent a lockup, and which of the two spends it was. One type
 * because neither half means anything alone. */
export type LnSendSpend = {
  spentTxid: string
  outcome: 'completed' | 'refunded'
}

/** The kinds of history row the wallet builds, and the only ones anything
 * branches on. `'exit'` is the unilateral-exit row synthesised from unrolled
 * VTXOs; the other three come from an activity, an `ArkTransaction`, or the
 * swap resolver.
 *
 * The `(string & {})` arm keeps the union open, mirroring the SDK's own `TxTag`:
 * `arkTransactionToTx` lowercases whatever `TxType` the SDK hands it, so a new
 * direction there must widen this type rather than break the build. Open means
 * a mistyped literal still compiles — what the union buys is that the four we
 * do branch on are named in one place and autocomplete everywhere. */
export type TxKind = 'received' | 'sent' | 'exit' | 'swap' | (string & {})

export type Tx = {
  cash?: { id: string; direction: 'issued' | 'claimed'; status?: string }
  amount: number
  assetAction?: 'issued' | 'reissued' | 'burned'
  assets?: Asset[]
  boardingTxid: string
  createdAt: number
  destination?: string
  explorable: string | undefined
  /** Stable identity for this history row, from the activity that produced it.
   *  Not a txid — never render it, never build an explorer link from it. */
  historyKey?: string
  /** Present only on a Lightning send: its lockup covenant and that
   * covenant's spender, which is a second tx the wallet never signed. */
  lnSend?: LnSendActivity
  /** Present on a row an lnurl resolver tagged: the address — ours on a receive, never the payer — and the
   * rail it went over. Kept separate from `lnSwap` — that field is corridor-swap
   * specific (outcome-driven status, receipt lookups) and must keep its own meaning. */
  lnurl?: {
    address?: string
    rail?: string
  }
  /** Present on a row the swap activity resolver grouped. `label` and
   * `outcome` are the resolver's own — opaque tokens, not display text, which
   * `lnSwapLabel` turns into copy; the two txids are the receipt's rows. */
  lnSwap?: {
    label?: string
    outcome?: string
    fundingTxid?: string
    spendTxid?: string
    /** The record's own facts, which no transaction in history carries. */
    corridor?: string
    takeAmount?: number
    feeAmount?: number
    solver?: string
    /** The L1 claim on `arkade -> onchain`: the tx that pays the destination. */
    claimTxid?: string
    htlcAddress?: string
    refundLocktime?: number
  }
  networkFee?: number
  preconfirmed: boolean
  redeemTxid: string
  roundTxid: string
  settled: boolean
  taxi?: TaxiActivity
  assetPayment?: RecordedAssetPayment
  type: TxKind
  assetSwap?: {
    fromAssetId?: string
    fromTicker: string
    fromDecimals?: number
    fromAmount?: bigint
    toAssetId?: string
    toTicker: string
    toDecimals?: number
    toAmount?: bigint
    fiatAmount?: number
    status?: 'pending' | 'failed' | 'completed' | 'cancelled' | 'recoverable'
    feeBps?: number
    fiatCurrency?: string
    fundingTxid?: string
    fillTxid?: string
  }
}

export enum Unit {
  BTC = 'BTC',
  SATS = 'sats',
  BIP177 = '₿',
}

export type Vtxo = ExtendedVirtualCoin

export type Wallet = {
  thresholdMs?: number
  lockedByBiometrics?: boolean
  network?: NetworkName | ''
  operatorUrl?: string
  nextRollover: number
  passkeyId?: string
  /** Words derived from the passkey's PRF on each unlock; nothing secret is stored. */
  passkeyPrf?: boolean
  /** The site the passkey belongs to; the biometrics screens store none, and unlock falls back to the page's host. */
  passkeyRpId?: string
  pubkey?: string
}

export interface AssetOption {
  assetId: string
  name: string
  ticker: string
  balance: bigint
  decimals: number
  icon?: string
  /** id-verified via the asset registry; a self-reported ticker must never
   * earn currency treatment (pricing, fiat formatting) without this */
  trusted?: boolean
}
