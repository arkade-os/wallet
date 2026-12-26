import { readInitialAppIntent, type AppIntentState } from '../lib/appIntent'
import { ReactNode, SetStateAction, createContext, useContext, useEffect, useState } from 'react'
import type { Asset, AssetDetails, RouteQuote, ServiceWorkerWalletMode } from '@arkade-os/sdk'
import { Tx, Wallet } from '../lib/types'
import type { FiatAccountSend } from '../lib/accountAssets'

export interface InitInfo {
  password?: string
  privateKey?: Uint8Array
  mnemonic?: string
  restoring?: boolean
  walletMode?: ServiceWorkerWalletMode
  /** The words come from a passkey and are derived again on each unlock, so they are never stored. */
  passkeyPrf?: boolean
  /** How this wallet unlocks, saved with its pubkey only once init succeeds, so a failed attempt leaves nothing. */
  passkeyUnlock?: Pick<Wallet, 'lockedByBiometrics' | 'passkeyId' | 'passkeyPrf' | 'passkeyRpId'>
  /** The native boot found this secret in the vault, so the restore starts without asking for it. */
  fromVault?: boolean
}

export interface NoteInfo {
  note: string
  error?: string
  satoshis: number
}

export interface DeepLinkInfo {
  appId: string
  query?: string
}

/**
 * What the receive screen renders about a negotiated Lightning receive — and
 * nothing more.
 *
 * The covenant, the claim secrets and the expected amount live with the swap
 * client, which is what claims the lockup. Keeping the whole negotiation here
 * once invited a second claim path written against flow state.
 */
export interface PendingLnReceive {
  /** The swap's tagged public id (`rfq:<QuoteId>`), for status lookups. */
  id: string
  invoice: string
  /** What the payer is asked for, sats — larger than the amount received. */
  payAmount: number
  /** Last moment the invoice can be paid, unix seconds. */
  invoiceExpiresAt: number
}

export interface RecvInfo {
  boardingAddr: string
  /** The Ark address shown on Receive: the Executor renewal contract on a registered static wallet. */
  offchainAddr: string
  onchainAddr?: string
  /** The solver's hold invoice, once an RFQ receive has been negotiated. */
  invoice?: string
  pendingLnReceive?: PendingLnReceive
  satoshis: number
  txid?: string
  addressError?: string
  assetId?: string
  assetAmount?: bigint
  receivedAssets?: Asset[]
  received: boolean
}

export type SendInfo = {
  account?: FiatAccountSend
  address?: string
  assets?: Asset[]
  arkAddress?: string
  invoice?: string
  lnUrl?: string
  /** The negotiated Lightning route: quoted on the form so the fee is on screen
   *  before the user signs, and `send()` is what the sign screen calls. */
  pendingLnSend?: RouteQuote
  /** Which rail actually paid; only a swap rail still owes a claim. */
  railId?: string
  swapId?: string
  recipient?: string
  satoshis?: number
  /** Opt-in tick from the send form, bound to the destination it was ticked for. */
  saveAsContact?: { address: string; name: string }
  scan?: boolean
  total?: number
  text?: string
  txid?: string
}

export type TxInfo = Tx | undefined

interface FlowContextProps {
  initInfo: InitInfo
  noteInfo: NoteInfo
  deepLinkInfo: DeepLinkInfo | undefined
  appIntent: AppIntentState | undefined
  recvInfo: RecvInfo
  sendInfo: SendInfo
  swapFromAssetId: string | undefined
  txInfo: TxInfo
  setInitInfo: (arg0: InitInfo) => void
  setNoteInfo: (arg0: NoteInfo) => void
  setDeepLinkInfo: (arg0: DeepLinkInfo) => void
  setAppIntent: (arg0: SetStateAction<AppIntentState | undefined>) => void
  setRecvInfo: (arg0: SetStateAction<RecvInfo>) => void
  setSendInfo: (arg0: SetStateAction<SendInfo>) => void
  setSwapFromAssetId: (arg0: string | undefined) => void
  setTxInfo: (arg0: TxInfo) => void
  assetInfo: AssetDetails
  setAssetInfo: (arg0: AssetDetails) => void
  resetFlow: () => void
}

export const emptyInitInfo: InitInfo = {
  password: undefined,
  privateKey: undefined,
}

export const emptyNoteInfo: NoteInfo = {
  note: '',
  satoshis: 0,
}

export const emptyRecvInfo: RecvInfo = {
  boardingAddr: '',
  offchainAddr: '',
  received: false,
  satoshis: 0,
}

export const emptyAssetInfo: AssetDetails = { assetId: '', supply: BigInt(0) }

export const emptySendInfo: SendInfo = {
  address: '',
  arkAddress: '',
  recipient: '',
  satoshis: 0,
  total: 0,
  txid: '',
}

export const FlowContext = createContext<FlowContextProps>({
  initInfo: emptyInitInfo,
  noteInfo: emptyNoteInfo,
  deepLinkInfo: undefined,
  appIntent: undefined,
  recvInfo: emptyRecvInfo,
  sendInfo: emptySendInfo,
  swapFromAssetId: undefined,
  txInfo: undefined,
  setInitInfo: () => {},
  setNoteInfo: () => {},
  setDeepLinkInfo: () => {},
  setAppIntent: () => {},
  setRecvInfo: () => {},
  setSendInfo: () => {},
  setSwapFromAssetId: () => {},
  setTxInfo: () => {},
  assetInfo: emptyAssetInfo,
  setAssetInfo: () => {},
  resetFlow: () => {},
})

export const VaultRestoreContext = createContext<{ current?: InitInfo } | null>(null)

export const FlowProvider = ({ children }: { children: ReactNode }) => {
  const vault = useContext(VaultRestoreContext)
  const [initInfo, setInitInfo] = useState<InitInfo>(() => vault?.current ?? emptyInitInfo)
  useEffect(() => {
    if (vault) vault.current = undefined
  }, [vault])
  const [noteInfo, setNoteInfo] = useState(emptyNoteInfo)
  const [deepLinkInfo, setDeepLinkInfo] = useState<DeepLinkInfo | undefined>()
  // Captured during the first render, before any navigation pushState clears the query.
  const [appIntent, setAppIntent] = useState<AppIntentState | undefined>(readInitialAppIntent)
  const [recvInfo, setRecvInfo] = useState(emptyRecvInfo)
  const [sendInfo, setSendInfo] = useState(emptySendInfo)
  const [swapFromAssetId, setSwapFromAssetId] = useState<string | undefined>()
  const [txInfo, setTxInfo] = useState<TxInfo>()
  const [assetInfo, setAssetInfo] = useState<AssetDetails>(emptyAssetInfo)

  const resetFlow = () => {
    setAppIntent(undefined)
    setAssetInfo(emptyAssetInfo)
    setDeepLinkInfo(undefined)
    setInitInfo(emptyInitInfo)
    setNoteInfo(emptyNoteInfo)
    setRecvInfo(emptyRecvInfo)
    setSendInfo(emptySendInfo)
    setSwapFromAssetId(undefined)
    setTxInfo(undefined)
  }

  return (
    <FlowContext.Provider
      value={{
        initInfo,
        noteInfo,
        deepLinkInfo,
        appIntent,
        recvInfo,
        sendInfo,
        swapFromAssetId,
        txInfo,
        setInitInfo,
        setNoteInfo,
        setDeepLinkInfo,
        setAppIntent,
        setRecvInfo,
        setSendInfo,
        setSwapFromAssetId,
        setTxInfo,
        assetInfo,
        setAssetInfo,
        resetFlow,
      }}
    >
      {children}
    </FlowContext.Provider>
  )
}
