import { UnreadableAssetPayment, type PendingAssetPayment } from '../../../lib/pendingAssetPayment'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BrantaEnvironment, BrantaService, VerifyStatus, type Payment, type VerifyResult } from '@branta-ops/branta'
import Button from '../../../components/Button'
import TaxiDeliveryOptions from '../../../components/TaxiDeliveryOptions'
import ErrorMessage from '../../../components/Error'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { FlowContext, type SendInfo } from '../../../providers/flow'
import Padded from '../../../components/Padded'
import {
  isBTCAddress,
  isLightningInvoice,
  isURLWithLightningQueryString,
  haveSameServerPubKey,
} from '../../../lib/address'
import { OperatorContext } from '../../../providers/operator'
import { isArkNote } from '../../../lib/arknote'
import InputAmount, { type InputAmountMode } from '../../../components/InputAmount'
import InputAddress from '../../../components/InputAddress'
import Header from '../../../components/Header'
import { WalletContext } from '../../../providers/wallet'
import {
  canConvertCurrency,
  fromSatoshis,
  prettyAmount,
  prettyFiatAmount,
  prettyNumber,
  satsFromEntry,
  textFromSats,
  toSatoshis,
} from '../../../lib/format'
import Content from '../../../components/Content'
import FlexCol from '../../../components/FlexCol'
import FlexRow from '../../../components/FlexRow'
import Keyboard, { KeyboardInputMode } from '../../../components/Keyboard'
import Text, { TextSecondary } from '../../../components/Text'
import Shadow from '../../../components/Shadow'
import Scanner from '../../../components/Scanner'
import LoadingLogo from '../../../components/LoadingLogo'
import { consoleError } from '../../../lib/logs'
import { Addresses, AssetOption, Themes, Unit } from '../../../lib/types'
import { operatorErrorText, getReceivingAddresses } from '../../../lib/operator'
import { isMobileBrowser } from '../../../lib/browser'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { ArkNote, AssetDetails, isValidArkAddress, type NetworkName } from '@arkade-os/sdk'
import { LimitsContext } from '../../../providers/limits'
import { createLnurlClient, isValidLnUrl, LnurlError, type PayRequest } from '@arkade-os/lnurl-client'
import { lnurlPayableRanges } from '@arkade-os/lnurl-client/arkade'
import { fetchArkAddress } from '../../../lib/lnurl'
import { extractError } from '../../../lib/error'
import { decodeInvoice } from '../../../lib/bolt11'
import { appSendNeedsDriver, LIGHTNING_RAIL, lnSendRefusal, lnSendRequest, quoteLnurl } from '../../../lib/sendRouter'
import { marketCorridor } from '@arkade-os/solver-discovery'
import { isSolverEnabled } from '../../../lib/solverRouting'
import { SwapsContext } from '../../../providers/swaps'
import { discoverMarkets } from '../../../lib/swapMarkets'
import { decodeBip21, isBip21, type Bip21Taxi } from '../../../lib/bip21'
import {
  PaymentDeclined,
  hasSatsForReceiverTaxi,
  payAssetRequest,
  routesToReceiverTaxi,
  walletAssetRfqDeps,
  type AssetPaymentTerms,
  type PayRailUi,
} from '../../../lib/assetRfqSend'
import { appIntentHandoff, redirectToCallback } from '../../../lib/appIntent'
import OpenInApp from '../../AppIntent/OpenInApp'
import { InfoLine } from '../../../components/Info'
import { atomicToUnits, prettyAssetAmount, truncatedAssetId, unitsToAtomic } from '../../../lib/assets'
import SheetModal from '../../../components/SheetModal'
import { AnimatePresence, motion } from 'framer-motion'
import { overlaySlideUp, overlayStyle } from '../../../lib/animations'
import { useReducedMotion } from '../../../hooks/useReducedMotion'
import TokenLogo, { tokenLogoTickerForTicker } from '../../../components/TokenLogo'
import {
  designatedAccountCurrency,
  normalizeAssetMinorUnits,
  rawAssetPresentation,
  verifiedDesignatedCurrency,
} from '../../../lib/accountAssets'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu'
import { hapticLight } from '../../../lib/haptics'
import { getDefaultTaxiUrlForNetwork, getReceiverTaxiUrlForNetwork, testDomains } from '../../../lib/constants'
import { taxiTargetFor } from '../../../lib/taxiPlan'
import UnverifiedBadge from '../../../components/UnverifiedBadge'
import { useTranslation } from '../../../providers/language'
import {
  getPendingAssetPayment,
  getPendingDirectTaxi,
  PendingDirectTaxi,
  resumePendingDirectTaxi,
  ReturnedDirectTaxi,
  sendDirectTaxi,
  UnreadableTaxiPayment,
  withTaxiPaymentLock,
  type DirectTaxiMode,
  type DirectTaxiTerms,
} from '../../../lib/directTaxiSend'
import { useTaxiPaymentGuard } from '../../../hooks/useTaxiPaymentGuard'
import { arkadeContextOf, boundedFetch, probeBitcoinTaxi, TAXI_REFUSAL_TEXT } from '../../../lib/receiverTaxi'
import ContactPicker from '../../../components/ContactPicker'
import Checkbox from '../../../components/Checkbox'
import InputContainer from '../../../components/InputContainer'
import { contactForAddress, isReusableContact, sendDestination } from '../../../lib/contacts'

const isProductionEnv = !testDomains.some((d) => window.location.hostname.includes(d))

const brantaClient = new BrantaService({
  environment: isProductionEnv ? BrantaEnvironment.Production : BrantaEnvironment.Staging,
})

const lnurlClient = createLnurlClient()

// resolve() spreads the raw server body, so transferAmounts survives at runtime though PayRequest omits it
type LnUrlConditions = PayRequest & {
  sendRanges: { min: number; max: number }[]
  transferAmounts?: { method: string; available: boolean }[]
}

/** Spread before the one target a recipient sets, so the previous one cannot be paid instead. */
const noTarget = {
  address: undefined,
  arkAddress: undefined,
  invoice: undefined,
  lnUrl: undefined,
  pendingLnSend: undefined,
}

// decodeBip21 ignores these, but the SDK can verify an on-chain URI that carries both;
// it matches decoded, lowercased names, so this must too
const hasBrantaParams = (value: string): boolean => {
  const query = value.includes('?') ? value.slice(value.indexOf('?') + 1) : ''
  const names = new Set([...new URLSearchParams(query).keys()].map((name) => name.toLowerCase()))
  return names.has('branta_id') && names.has('branta_secret')
}

export const isPlainOnchainTypedRecipient = (value: string): boolean => {
  if (isBTCAddress(value)) return true
  if (!isBip21(value.toLowerCase())) return false

  try {
    const decoded = decodeBip21(value)
    return Boolean(
      decoded.address &&
        isBTCAddress(decoded.address) &&
        !decoded.arkAddress &&
        !decoded.invoice &&
        !decoded.lnUrl &&
        !decoded.assetId &&
        !hasBrantaParams(value),
    )
  } catch {
    return false
  }
}

const isHttpsUrl = (val: unknown): boolean => typeof val === 'string' && val.startsWith('https://')

// only a match earns the card; unknown, tampered and incomplete all show nothing
export const brantaCard = (result: VerifyResult): { payment: Payment; verifyUrl?: string } | null => {
  const payment = result.status === VerifyStatus.Match ? result.payments[0] : undefined
  if (!payment) return null
  return {
    payment: {
      ...payment,
      platformLogoUrl: isHttpsUrl(payment.platformLogoUrl) ? payment.platformLogoUrl : undefined,
      platformLogoLightUrl: isHttpsUrl(payment.platformLogoLightUrl) ? payment.platformLogoLightUrl : undefined,
    },
    verifyUrl: isHttpsUrl(result.verifyUrl) ? result.verifyUrl : undefined,
  }
}

function AssetIcon({ asset }: { asset: AssetOption | null }) {
  const { operatorInfo } = useContext(OperatorContext)
  const { isVerifiedAsset } = useContext(WalletContext)
  // official token logos are pinned to verified asset IDs, not self-reported
  // tickers; designated assets wear their currency account's flag
  const verified = Boolean(asset) && isVerifiedAsset(asset!.assetId)
  const currency = verified ? designatedAccountCurrency(operatorInfo.network, asset!.assetId) : undefined
  const tokenTicker = !asset
    ? 'BTC'
    : currency
      ? tokenLogoTickerForTicker(currency)
      : verified
        ? tokenLogoTickerForTicker(asset.ticker)
        : null

  if (tokenTicker) {
    return (
      <span className='send-asset-icon' aria-hidden='true'>
        <TokenLogo ticker={tokenTicker} />
      </span>
    )
  }

  if (asset?.icon) {
    return <img className='send-asset-icon' src={asset.icon} alt='' />
  }

  return (
    <span className='send-asset-icon send-asset-icon--fallback' aria-hidden='true'>
      {asset?.ticker?.[0] ?? 'A'}
    </span>
  )
}

const TAXI_SEND_MODES = {
  normal: 'Sender pays sats',
  recycle: 'Receiver uses own sats',
  purchase: 'Sender pays asset fare',
  sponsored: 'Sender sponsors carrier',
} as const

const BITCOIN_TAXI_MODES = {
  normal: 'No Taxi: sub-dust coin',
  recycle: 'Receiver uses own sats',
  purchase: 'Receiver needs no sats',
  sponsored: 'Direct delivery, no claim',
} as const

type SubdustOffer =
  | { status: 'checking' }
  | { status: 'unavailable'; reason: string }
  | { status: 'available'; modes: DirectTaxiMode[]; requestId: string; fareUnits: bigint }

const bitcoinTaxiTerms = ({ mode, assetAmount: sent, fareUnits, carrierSats: topup }: DirectTaxiTerms): string => {
  const coin = sent + topup
  const unclaimed = ` If it isn't claimed, your ${sent} sats come back to you.`
  return (
    `Send ${sent} sats. Service fee: ${fareUnits === 0n ? 'Free' : `${fareUnits} sats`}. Taxi adds ${topup} sats so it arrives as a full ${coin}-sat coin. ` +
    (mode === 'recycle'
      ? `The receiver claims it with a coin of at least ${topup - sent} sats of their own, repaying Taxi.${unclaimed}`
      : mode === 'purchase'
        ? `The receiver claims the whole ${coin}-sat coin without sats of their own.${unclaimed}`
        : `The receiver gets the ${coin}-sat coin directly, with no claim needed.`)
  )
}

export default function SendForm() {
  const { operatorInfo } = useContext(OperatorContext)
  const { config, effectiveTheme, useFiat } = useContext(ConfigContext)
  const { toFiat, fromFiat, fiatDecimals } = useContext(FiatContext)
  const { appIntent, sendInfo, resetFlow, setNoteInfo, setSendInfo } = useContext(FlowContext)
  const { amountIsAboveMaxLimit, amountIsBelowMinLimit, utxoTxsAllowed, vtxoTxsAllowed } = useContext(LimitsContext)
  const { navigate } = useContext(NavigationContext)
  const { outcomeOf, sendRouter, quoteAssetPayment, acceptAssetPayment, checkAssetPayment } = useContext(SwapsContext)
  const { t } = useTranslation()
  const {
    assetBalances,
    availableAssetBalances,
    assetMetadataCache,
    availableBalance,
    balance,
    isVerifiedAsset,
    setCacheEntry,
    svcWallet,
    reloadWallet,
  } = useContext(WalletContext)

  const [amount, setAmount] = useState<number>()
  const [amountTextValue, setAmountTextValue] = useState('')
  const [amountIsReadOnly, setAmountIsReadOnly] = useState(false)
  const [assetOptions, setAssetOptions] = useState<AssetOption[]>([])
  const [deductFromAmount, setDeductFromAmount] = useState(false)
  const [error, setError] = useState('')
  const [focus, setFocus] = useState('recipient')
  const [label, setLabel] = useState('')
  const [lnUrlResponse, setLnUrlResponse] = useState<LnUrlConditions>()
  const [keys, setKeys] = useState(false)
  const [proceed, setProceed] = useState(false)
  const [processing, setProcessing] = useState(false)
  // sendInfo.recipient survives a remount when the user comes back from details.
  const [readyToParse, setReadyToParse] = useState(Boolean(sendInfo.recipient))
  const [parsingRecipient, setParsingRecipient] = useState(false)
  const [recipient, setRecipient] = useState(sendInfo.recipient ?? '')
  const [recipientError, setRecipientError] = useState('')
  const [receivingAddresses, setReceivingAddresses] = useState<Addresses>()
  const [scan, setScan] = useState(false)
  const [rawScanData, setRawScanData] = useState('')
  const [brantaPayment, setBrantaPayment] = useState<Payment | null>(null)
  const [brantaVerifyUrl, setBrantaVerifyUrl] = useState<string | undefined>(undefined)
  const [brantaLoading, setBrantaLoading] = useState(false)
  const [selectedAsset, setSelectedAsset] = useState<AssetOption | null>(null)
  const [showAssetSelector, setShowAssetSelector] = useState(false)
  const [showReserveModal, setShowReserveModal] = useState(false)
  const [contactSheetFor, setContactSheetFor] = useState<string>()
  const [contactName, setContactName] = useState('')
  const [valueSats, setValueSats] = useState<number | undefined>(undefined)
  const [sendAll, setSendAll] = useState(false)
  const [receiverTaxi, setReceiverTaxi] = useState<{ taxi: Bip21Taxi; assetId: string }>()
  // Apart from receiverTaxi, which routesToReceiverTaxi reads as an asset request.
  const [bitcoinTaxi, setBitcoinTaxi] = useState<Bip21Taxi>()
  const [subdustOffer, setSubdustOffer] = useState<SubdustOffer>()
  const [approval, setApproval] = useState<{
    terms: AssetPaymentTerms | DirectTaxiTerms
    asset?: Pick<AssetOption, 'decimals' | 'ticker'>
  }>()
  const approvalMounted = useRef(true)
  const approvalAnswer = useRef<(ok: boolean) => void>()
  useEffect(() => {
    approvalMounted.current = true
    return () => {
      approvalMounted.current = false
      approvalAnswer.current?.(false)
      approvalAnswer.current = undefined
    }
  }, [])
  const directTaxiUserChoice = useRef(false)
  const [directTaxiMode, setDirectTaxiMode] = useState<'normal' | DirectTaxiMode>('normal')
  const pendingDirectTaxi = useRef<{ payment: PendingDirectTaxi; send: SendInfo }>()
  const [pendingAssetPayment, setPendingAssetPayment] = useState<PendingAssetPayment>()
  const assetPaymentAttempt = useRef<{ quoteId: string; appIntent: typeof appIntent }>()
  const assetPaymentScope = useRef<{ wallet: typeof svcWallet; network: typeof operatorInfo.network }>()
  const [returnedTaxiNotice, setReturnedTaxiNotice] = useState('')
  const [discardingRecord, setDiscardingRecord] = useState(false)
  // Read during render so the guard is paused on the very render the wallet changes, and never
  // reads a journal it cannot own.
  const walletChanged = Boolean(
    assetPaymentScope.current &&
      (assetPaymentScope.current.wallet !== svcWallet || assetPaymentScope.current.network !== operatorInfo.network),
  )
  const taxiGuard = useTaxiPaymentGuard({
    wallet: svcWallet,
    network: operatorInfo.network,
    serverUrl: operatorInfo.url,
    paused: walletChanged,
  })

  const pendingSendInfo = ({ record }: PendingDirectTaxi | ReturnedDirectTaxi): SendInfo =>
    record.assetId === undefined
      ? { arkAddress: record.receiverAddress, satoshis: Number(record.assetAmount) }
      : {
          arkAddress: record.receiverAddress,
          assets: [{ assetId: record.assetId, amount: BigInt(record.assetAmount) }],
          satoshis: 0,
        }

  useEffect(() => {
    if (!walletChanged) return
    setPendingAssetPayment(undefined)
    assetPaymentAttempt.current = undefined
    setError('Wallet changed. Start a new send from your wallet.')
  }, [walletChanged])

  // Before paint: a passive effect would leave one frame where the check has found a payment but
  // this screen has not recorded it yet, with Continue live.
  useLayoutEffect(() => {
    const found = taxiGuard.found
    if (!found) return
    if (found.assetPayment) {
      if (appIntent?.status === 'send') return leaveAppSend()
      restorePendingAssetPayment(found.assetPayment)
      setError('Check asset payment: its funding is still unresolved')
    }
    if (found.payment && !pendingDirectTaxi.current) {
      if (appIntent?.status === 'send') return leaveAppSend()
      pendingDirectTaxi.current = { payment: found.payment, send: pendingSendInfo(found.payment) }
      setError(found.payment.message)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taxiGuard.found])

  const timeoutRef = useRef<NodeJS.Timeout>()
  const sendInfoRef = useRef(sendInfo)
  sendInfoRef.current = sendInfo

  const leaveAppSend = () => {
    if (
      (pendingAssetPayment &&
        assetPaymentAttempt.current?.quoteId === pendingAssetPayment.quoteId &&
        assetPaymentAttempt.current.appIntent === appIntent) ||
      appSendNeedsDriver(appIntent, sendInfo, outcomeOf)
    ) {
      navigate(Pages.Wallet)
      return
    }
    const committed = appIntent?.status === 'send' && appIntent.committedOnchain
    const handoff = appIntentHandoff(appIntent, committed ? 'sent' : 'denied')
    resetFlow()
    if (handoff) redirectToCallback(handoff.callback, handoff.params)
    else navigate(Pages.Wallet)
  }

  const prefersReducedMotion = useReducedMotion()
  const accountAsset = useMemo<AssetOption | null>(
    () =>
      sendInfo.account
        ? {
            assetId: sendInfo.account.assetId,
            balance: sendInfo.account.balance,
            decimals: sendInfo.account.decimals,
            name: sendInfo.account.ticker,
            ticker: sendInfo.account.ticker,
            // currency accounts only exist for id-verified designated assets
            trusted: true,
          }
        : null,
    [sendInfo.account],
  )
  const activeAsset = accountAsset ?? selectedAsset
  const isAssetSend = activeAsset !== null
  // Only when her asset balance can't cover it; she then pays in bitcoin, so that balance stops gating Continue.
  const payViaReceiverTaxi = routesToReceiverTaxi(sendInfo, receiverTaxi, activeAsset?.balance ?? BigInt(0))
  const directRequestTaxi = receiverTaxi?.assetId === activeAsset?.assetId ? receiverTaxi?.taxi : undefined
  const directTaxiUrl = directRequestTaxi?.url ?? getReceiverTaxiUrlForNetwork(operatorInfo.network as NetworkName)
  const canUseDirectTaxi = Boolean(
    !sendInfo.account &&
      isAssetSend &&
      sendInfo.assets?.length === 1 &&
      !payViaReceiverTaxi &&
      sendInfo.arkAddress &&
      directTaxiUrl,
  )
  // A Taxi the request names is used or refused, never swapped for the network's.
  const subdustTaxiUrl = bitcoinTaxi?.url ?? getReceiverTaxiUrlForNetwork(operatorInfo.network as NetworkName)
  const sendSats = sendInfo.satoshis ?? 0
  const wantsSubdustTaxi = Boolean(
    !isAssetSend &&
      sendInfo.arkAddress &&
      sendSats >= Number(operatorInfo.vtxoMinAmount) &&
      sendSats < Number(operatorInfo.dust) &&
      subdustTaxiUrl,
  )
  const subdustRequestId = `${operatorInfo.url}:${operatorInfo.signerPubkey}:${sendInfo.arkAddress}:${sendSats}:${subdustTaxiUrl}:${bitcoinTaxi?.operatorKey}:${bitcoinTaxi?.fareId}:${bitcoinTaxi?.payer}`
  const subdustModes =
    wantsSubdustTaxi && subdustOffer?.status === 'available' && subdustOffer.requestId === subdustRequestId
      ? subdustOffer.modes
      : undefined
  const payViaDirectTaxi = (canUseDirectTaxi || Boolean(subdustModes)) && directTaxiMode !== 'normal'

  useEffect(() => {
    directTaxiUserChoice.current = false
    setDirectTaxiMode('normal')
  }, [
    sendInfo.arkAddress,
    sendInfo.assets?.[0]?.assetId,
    sendSats,
    subdustTaxiUrl,
    bitcoinTaxi?.operatorKey,
    bitcoinTaxi?.fareId,
    bitcoinTaxi?.payer,
    directRequestTaxi?.payer,
    directRequestTaxi?.operatorKey,
    directTaxiUrl,
  ])

  useEffect(() => {
    setSubdustOffer(undefined)
    if (!wantsSubdustTaxi) return
    if (bitcoinTaxi?.payer === 'sender') {
      setSubdustOffer({
        status: 'unavailable',
        reason:
          'Sender-covered delivery cannot preserve this exact sub-dust amount. Ask the receiver to request at least the dust amount or use their own sats.',
      })
      return
    }
    let cancelled = false
    setSubdustOffer({ status: 'checking' })
    const check = async (): Promise<SubdustOffer> => {
      const ctx = {
        ...arkadeContextOf(operatorInfo, () => Promise.reject(new Error('offering a Taxi reads no chain tip'))),
        fetch: boundedFetch,
        pageProtocol: window.location.protocol,
      }
      // ponytail: one /v1/info per amount edit; cache per URL if volume matters
      const offer = await probeBitcoinTaxi(
        { url: subdustTaxiUrl!, operatorKey: bitcoinTaxi?.operatorKey, fareId: bitcoinTaxi?.fareId },
        ctx,
        sendInfo.arkAddress!,
        BigInt(sendSats),
      )
      if (!offer.ok) return { status: 'unavailable', reason: TAXI_REFUSAL_TEXT[offer.reason] }
      const modes = offer.modes.filter((mode) => mode === 'recycle')
      return modes.length
        ? { status: 'available', modes, requestId: subdustRequestId, fareUnits: offer.fareUnits }
        : { status: 'unavailable', reason: 'it cannot deliver this exact amount' }
    }
    check()
      .catch((error): SubdustOffer => {
        consoleError(error, 'cannot check the Taxi against this wallet')
        return { status: 'unavailable', reason: TAXI_REFUSAL_TEXT.unverifiable }
      })
      .then((next) => {
        if (cancelled) return
        setSubdustOffer(next)
        if (next.status === 'available' && !directTaxiUserChoice.current) {
          setDirectTaxiMode(next.modes.includes('recycle') ? 'recycle' : next.modes[0])
        }
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wantsSubdustTaxi,
    subdustTaxiUrl,
    bitcoinTaxi,
    sendInfo.arkAddress,
    sendSats,
    operatorInfo.url,
    operatorInfo.signerPubkey,
  ])

  const RECIPIENT_DEBOUNCE_MS = 800
  const hasAssets = assetBalances.length > 0
  const reserveApplied = !isAssetSend && hasAssets
  const liquidBalance = availableBalance
  const taxiLacksSats = payViaReceiverTaxi && !hasSatsForReceiverTaxi(liquidBalance, operatorInfo.dust)

  // Also used directly as a promise rejection handler, so it can receive an
  // Error; the banner renders its text as a child and cannot take the object.
  const smartSetError = (input: string | Error | unknown) => {
    const str = typeof input === 'string' ? input : extractError(input)
    setError(
      str === ''
        ? operatorInfo.unreachable
          ? operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
          : ''
        : str,
    )
  }

  // Prefer display-currency entry when conversion is available; otherwise
  // fall back to the wallet's bitcoin unit without reinterpreting the text.
  const currencyConversionUseful = canConvertCurrency(config.currency, toFiat, fromFiat)
  const [entryMode, setEntryMode] = useState<InputAmountMode>(useFiat && currencyConversionUseful ? 'fiat' : 'unit')
  const fiatEntry = entryMode === 'fiat' && useFiat && currencyConversionUseful

  useEffect(() => {
    if (currencyConversionUseful || entryMode !== 'fiat') return
    setEntryMode('unit')
    setAmountTextValue(sendInfo.satoshis ? getTextValue(sendInfo.satoshis, false) : '')
  }, [config.unit, currencyConversionUseful, entryMode, sendInfo.satoshis])

  const getTextValue = (sats: number, fiat = fiatEntry) => textFromSats(sats, fiat, config.unit, toFiat, fiatDecimals)

  const handleEntryModeChange = (mode: InputAmountMode) => {
    setEntryMode(mode)
    // re-express the field text from the authoritative sats, which the toggle
    // never changes — parsing re-expressed text with the previous mode's
    // closure once stored a fiat string as raw sats (a wrong-amount send)
    const sats = sendInfo.satoshis
    if (!sats) return
    setAmountTextValue(getTextValue(sats, mode === 'fiat' && useFiat && currencyConversionUseful))
    setValueSats(sats)
  }

  const prettyUnitBalance = (sats: number) =>
    config.unit === Unit.BTC ? prettyAmount(fromSatoshis(sats), config.unit, 8) : prettyAmount(sats)

  useEffect(() => {
    if (!sendInfo.scan) return
    const nextSendInfo = { ...sendInfo }
    delete nextSendInfo.scan
    setKeys(false)
    setScan(true)
    setSendInfo(nextSendInfo)
  }, [sendInfo.scan])

  // cleanup debounce timeout on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
    }
  }, [])

  // get receiving addresses
  useEffect(() => {
    if (!svcWallet) return
    getReceivingAddresses(svcWallet)
      .then(({ boardingAddr, offchainAddr }) => {
        if (!boardingAddr || !offchainAddr) {
          throw new Error(t('send.unableToGetReceivingAddresses'))
        }
        setReceivingAddresses({ boardingAddr, offchainAddr })
      })
      .catch(smartSetError)
  }, [])

  // build asset options from balances + metadata
  useEffect(() => {
    if (!config.apps.assets.enabled) return
    const loadOptions = async () => {
      if (!svcWallet) return
      const options: AssetOption[] = []
      for (const ab of assetBalances) {
        let meta: AssetDetails | undefined = assetMetadataCache.get(ab.assetId)
        if (!meta) {
          try {
            const fetched = await svcWallet.assetManager.getAssetDetails(ab.assetId)
            if (fetched) meta = setCacheEntry(ab.assetId, fetched)
          } catch (err) {
            consoleError(err, `error fetching metadata for ${ab.assetId}`)
          }
        }
        const presentation = rawAssetPresentation(meta?.metadata, `${ab.assetId.slice(0, 8)}...`)
        options.push({
          assetId: ab.assetId,
          // list membership follows owned assets so one fully in escrow still
          // appears, but the amount offered is only ever the spendable part
          balance: availableAssetBalances.find((a) => a.assetId === ab.assetId)?.amount ?? BigInt(0),
          name: presentation.name,
          ticker: presentation.ticker,
          icon: presentation.icon,
          decimals: meta?.metadata?.decimals ?? 0,
          trusted: isVerifiedAsset(ab.assetId),
        })
      }
      setAssetOptions(options)
    }
    loadOptions()
  }, [svcWallet, assetBalances, availableAssetBalances, config.apps.assets.enabled])

  // initialize selected asset from pre-set sendInfo.assets (e.g. from Asset Detail page)
  useEffect(() => {
    if (sendInfo.account) {
      setSelectedAsset(null)
      return
    }
    setSelectedAsset((current) => {
      const assetId = current?.assetId ?? sendInfo.assets?.[0]?.assetId
      return (
        assetOptions.find((option) => option.assetId === assetId) ??
        (current ? { ...current, balance: BigInt(0) } : null)
      )
    })
  }, [assetOptions, sendInfo.account, sendInfo.assets])

  // parse recipient data
  // repeat when asset changes to re-validate addresses (e.g. if user
  // selects an asset and the address is not compatible with it)
  // every branch stores `recipient`: sendDestination trusts a payment URI there,
  // so one left over from an earlier parse would name the wrong payee
  useEffect(() => {
    if (!readyToParse) return
    setRecipientError('')
    setParsingRecipient(true)
    let cancelled = false
    const parseRecipient = async () => {
      setReceiverTaxi(undefined)
      setBitcoinTaxi(undefined)
      if (!recipient) return setRecipientError(t('send.invalidRecipient'))
      const lowerCaseData = recipient.toLowerCase().replace(/^lightning:/, '')
      if (isURLWithLightningQueryString(recipient)) {
        const url = new URL(recipient)
        return setRecipient(url.searchParams.get('lightning')!)
      }
      if (lowerCaseData.trim().startsWith('bitcoin:')) {
        const decoded = decodeBip21(recipient.trim())
        const { address, arkAddress, invoice, lnUrl, satoshis, assetId, assetAmount } = decoded
        const taxi = taxiTargetFor(decoded.taxi, getDefaultTaxiUrlForNetwork(operatorInfo.network as NetworkName))
        if (!address && !arkAddress && !invoice && !lnUrl) return setRecipientError(t('send.unableToParseBip21'))
        if (assetId) {
          setReceiverTaxi(taxi ? { taxi, assetId } : undefined)
          let found = assetOptions.find((a) => a.assetId === assetId)
          if (!found) {
            let meta: AssetDetails | undefined = assetMetadataCache.get(assetId)
            if (!meta && svcWallet) {
              try {
                const fetched = await svcWallet.assetManager.getAssetDetails(assetId)
                if (fetched) meta = setCacheEntry(assetId, fetched)
              } catch (err) {
                consoleError(err, `error fetching metadata for ${assetId}`)
              }
            }
            const presentation = rawAssetPresentation(meta?.metadata, `${assetId.slice(0, 8)}...`)
            found = {
              assetId,
              balance: BigInt(0),
              name: presentation.name,
              ticker: presentation.ticker,
              icon: presentation.icon,
              decimals: meta?.metadata?.decimals ?? 0,
              trusted: isVerifiedAsset(assetId),
            }
          }
          if (cancelled) return
          setSelectedAsset(found)
          const rawAmount = assetAmount ? unitsToAtomic(assetAmount, found.decimals) : BigInt(0)
          if (assetAmount) setAmountTextValue(assetAmount)
          return setSendInfo((prev) => ({
            ...prev,
            address,
            arkAddress,
            invoice,
            lnUrl: undefined,
            recipient,
            satoshis: 0,
            assets: [{ assetId, amount: rawAmount }],
            pendingLnSend: invoice === prev.invoice ? prev.pendingLnSend : undefined,
          }))
        }
        setBitcoinTaxi(taxi)
        setSendInfo((prev) => ({
          ...prev,
          account: prev.account,
          address,
          arkAddress,
          assets: prev.assets,
          invoice,
          lnUrl,
          recipient,
          satoshis: satoshis ?? prev.satoshis,
          pendingLnSend: invoice && invoice === prev.invoice ? prev.pendingLnSend : undefined,
        }))
        if (satoshis) setAmountTextValue(getTextValue(satoshis))
        return
      }
      if (isValidArkAddress(lowerCaseData)) {
        return setSendInfo((prev) => ({ ...prev, ...noTarget, recipient, arkAddress: lowerCaseData }))
      }
      if (isLightningInvoice(lowerCaseData)) {
        if (isAssetSend) {
          return setRecipientError(t('send.assetsOnlyToArkade'))
        }
        // Amount from the wallet's own decoder; expiry and chain are re-checked
        // by the RFQ client before any solver sees the invoice.
        let satoshis = 0
        try {
          satoshis = decodeInvoice(lowerCaseData).amountSats
        } catch {
          return setRecipientError(t('send.unableToDecodeInvoice'))
        }
        if (!satoshis) return setRecipientError(t('send.invoiceMustHaveAmount'))
        setSendInfo((prev) => ({
          ...prev,
          ...noTarget,
          recipient,
          invoice: lowerCaseData,
          satoshis,
          pendingLnSend: lowerCaseData === prev.invoice ? prev.pendingLnSend : undefined,
        }))
        setAmountTextValue(getTextValue(satoshis))
        setValueSats(satoshis)
        setAmountIsReadOnly(true)
        return
      }
      if (isBTCAddress(recipient)) {
        if (isAssetSend) {
          return setRecipientError(t('send.assetsOnlyToArkade'))
        }
        return setSendInfo((prev) => ({ ...prev, ...noTarget, recipient, address: recipient }))
      }
      if (isArkNote(lowerCaseData)) {
        try {
          const { value } = ArkNote.fromString(recipient)
          setNoteInfo({ note: recipient, satoshis: value })
          return navigate(Pages.NotesRedeem)
        } catch (err) {
          consoleError(err, 'error parsing ark note')
        }
      }
      if (isValidLnUrl(lowerCaseData)) {
        return setSendInfo((prev) => ({ ...prev, ...noTarget, recipient, lnUrl: lowerCaseData }))
      }
      setRecipientError(t('send.invalidRecipient'))
      setReadyToParse(false)
    }
    parseRecipient()
      .catch((error) => {
        if (!cancelled) setRecipientError(extractError(error))
      })
      .finally(() => {
        if (!cancelled) setParsingRecipient(false)
      })
    return () => {
      cancelled = true
    }
  }, [recipient, isAssetSend, readyToParse])

  // verify the current recipient with branta (the SDK only looks up destinations it can encrypt)
  useEffect(() => {
    const typed = recipient.trim()
    if (!rawScanData && !typed) {
      setBrantaPayment(null)
      setBrantaVerifyUrl(undefined)
      setBrantaLoading(false)
      return
    }

    setBrantaPayment(null)
    setBrantaVerifyUrl(undefined)

    if (!rawScanData && isPlainOnchainTypedRecipient(typed)) {
      setBrantaLoading(false)
      return
    }

    if (isArkNote(rawScanData || typed)) {
      setBrantaLoading(false)
      return
    }

    let cancelled = false

    const runLookup = () => {
      if (cancelled) return
      setBrantaLoading(true)
      const lookup = brantaClient.verify(rawScanData || typed)

      lookup
        .then((result) => {
          if (cancelled) return
          const card = brantaCard(result)
          setBrantaPayment(card?.payment ?? null)
          setBrantaVerifyUrl(card?.verifyUrl)
        })
        .catch((err) => {
          if (cancelled) return
          consoleError('Branta API error', err)
          setBrantaPayment(null)
          setBrantaVerifyUrl(undefined)
        })
        .finally(() => {
          if (cancelled) return
          setBrantaLoading(false)
        })
    }

    // QR scans verify immediately; typed input is debounced to avoid one request per keystroke
    const timer = rawScanData ? null : setTimeout(runLookup, 400)
    if (rawScanData) runLookup()

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [rawScanData, recipient])

  // check lnurl limits
  useEffect(() => {
    if (!lnUrlResponse) return
    const { minSendable: min, maxSendable: max } = lnUrlResponse
    if (!min || !max) return
    if (min > balance) return setError(t('send.insufficientFundsForLnurl'))
    if (min === max) {
      setAmountIsReadOnly(true)
    } else {
      setAmountIsReadOnly(false)
    }
  }, [lnUrlResponse])

  // check lnurl conditions
  useEffect(() => {
    // Keyed on the target, not the keystroke: re-entering the same LNURL keeps its conditions.
    if (!sendInfo.lnUrl || sendInfo.arkAddress) return setLnUrlResponse(undefined)
    if (sendInfo.invoice && lnUrlResponse) return
    setLnUrlResponse(undefined)
    // A BIP21 carrying an address or invoice beside the LNURL still pays that when the LNURL fails.
    const hasFallback = Boolean(sendInfo.address || sendInfo.invoice)
    const lnurlFailed = (message: string) => (hasFallback ? undefined : setRecipientError(message))
    let live = true
    lnurlClient
      .resolve(sendInfo.lnUrl)
      .then((conditions) => {
        if (!live) return
        const legacyArk = (conditions as LnUrlConditions).transferAmounts?.some(
          (method) => method.method === 'Ark' && method.available,
        )
        // The top-level pair belongs to default Lightning; Arkade can offer a wider range.
        const {
          ranges: sendRanges,
          min,
          max,
          fixed,
        } = lnurlPayableRanges(legacyArk ? { ...conditions, paymentOptions: undefined } : conditions)
        setAmountIsReadOnly(fixed)
        if (fixed) {
          setSendInfo((prev) => ({ ...prev, satoshis: min }))
          setAmountTextValue(getTextValue(min))
          setValueSats(min)
          setAmountIsReadOnly(true)
        }
        return setLnUrlResponse({ ...conditions, sendRanges, minSendable: min, maxSendable: max })
      })
      .catch((e) => {
        if (!live) return
        if (e instanceof LnurlError && e.httpStatus === 404) {
          consoleError(e, 'LNURL not found')
          lnurlFailed(t('send.lnurlNotFound'))
          return
        }
        consoleError(e, 'Error checking LNURL conditions')
        lnurlFailed(extractError(e))
      })
    return () => {
      live = false
    }
  }, [sendInfo.arkAddress, sendInfo.lnUrl])

  // check if user wants to send all funds
  useEffect(() => {
    if (sendInfo.lnUrl && sendInfo.satoshis === balance) handleSendAll()
  }, [sendInfo.lnUrl])

  // validate recipient addresses
  useEffect(() => {
    if (!receivingAddresses) return
    const { offchainAddr } = receivingAddresses
    const { address, arkAddress, invoice, lnUrl, satoshis } = sendInfo
    // check server limits for onchain transactions
    if (address && !arkAddress && !invoice && !lnUrl && !utxoTxsAllowed()) {
      return setRecipientError(t('send.sendingOnchainNotAllowed'))
    }
    // check server limits for offchain transactions
    if (!address && (arkAddress || invoice || lnUrl) && !vtxoTxsAllowed()) {
      return setRecipientError(t('send.sendingOffchainNotAllowed'))
    }
    // check if server key is valid
    if (arkAddress && arkAddress.length > 0) {
      if (!haveSameServerPubKey(arkAddress, offchainAddr)) {
        // if there's no other way to pay, show error
        if (!address && !invoice) return setRecipientError(t('send.operatorKeyMismatch'))
        // remove ark address from possibilities to send and continue
        // we will try to pay to lightning or mainnet instead
        setSendInfo((prev) => ({ ...prev, arkAddress: '' }))
      }
    }
    // avoid mixed amounts between invoice amount and bip21 amount field
    if (!arkAddress && invoice) {
      let sats: number | undefined = satoshis
      let invo: string | undefined = invoice
      try {
        const { amountSats } = decodeInvoice(invoice)
        if (amountSats > 0) {
          sats = amountSats
          setAmountTextValue(getTextValue(amountSats))
          setValueSats(amountSats)
          setAmountIsReadOnly(true)
        }
      } catch {
        invo = undefined
        if (!address && !lnUrl) return setRecipientError(t('send.unableToDecodeInvoice'))
      }
      setSendInfo((prev) => ({ ...prev, satoshis: sats, invoice: invo }))
    }
    // everything is ok, clean error
    setRecipientError('')
  }, [receivingAddresses, sendInfo.address, sendInfo.arkAddress, sendInfo.invoice, sendInfo.lnUrl, sendInfo.recipient])

  const lnurlAmountUnavailable = Boolean(
    lnUrlResponse &&
      !lnUrlResponse.sendRanges.some(
        ({ min, max }) => (sendInfo.satoshis ?? 0) >= min && (sendInfo.satoshis ?? 0) <= max,
      ),
  )

  // manage button label and errors
  useEffect(() => {
    if (isAssetSend && activeAsset) {
      const assetAmount = sendInfo.account?.amount ?? sendInfo.assets?.[0]?.amount ?? BigInt(0)
      setLabel(
        taxiLacksSats
          ? t('send.insufficientFunds')
          : assetAmount > activeAsset.balance && !payViaReceiverTaxi
            ? t('send.insufficientAssetBalance')
            : t('send.continue'),
      )
      return
    }
    const satoshis = sendInfo.satoshis ?? 0
    setLabel(
      satoshis > liquidBalance
        ? t('send.insufficientFunds')
        : lnUrlResponse?.minSendable && satoshis < lnUrlResponse.minSendable
          ? t('send.amountBelowLnurlMin')
          : lnUrlResponse?.maxSendable && satoshis > lnUrlResponse.maxSendable
            ? t('send.amountAboveLnurlMax')
            : lnurlAmountUnavailable
              ? t('send.invalidAmount')
              : satoshis && satoshis < 1
                ? t('send.amountBelowOneSat')
                : amountIsAboveMaxLimit(satoshis)
                  ? t('send.amountAboveMax')
                  : satoshis && amountIsBelowMinLimit(satoshis)
                    ? t('send.amountBelowMin')
                    : t('send.continue'),
    )
  }, [
    sendInfo.satoshis,
    sendInfo.assets,
    sendInfo.account,
    liquidBalance,
    activeAsset,
    lnUrlResponse,
    lnurlAmountUnavailable,
    payViaReceiverTaxi,
    taxiLacksSats,
  ])

  // manage operator unreachable error
  useEffect(() => {
    const errTxt = operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
    if (!operatorInfo.unreachable) {
      // Operator reachable again: clear either unavailable variant we may have
      // shown (generic unreachable or the outdated-client message) without
      // clobbering unrelated errors.
      const outdatedTxt = operatorErrorText({ ...operatorInfo, outdated: true }, errTxt, t('errors.outdatedWallet'))
      setError((prev) => (prev === errTxt || prev === outdatedTxt ? '' : prev))
      return
    }
    setError(errTxt)
    setLabel(t('init.operatorUnreachable'))
  }, [operatorInfo.unreachable, operatorInfo.outdated, t])

  // proceed to next step
  useEffect(() => {
    if (!proceed) return
    if (!sendInfo.address && !sendInfo.arkAddress && !sendInfo.invoice && !sendInfo.pendingLnSend) return
    // Everything except an un-negotiated invoice goes straight through: an ark
    // address, an on-chain address, and an invoice whose quote is already in
    // hand all have all they need to be signed on the next screen.
    if (!sendInfo.invoice || sendInfo.pendingLnSend || sendInfo.arkAddress) return navigate(Pages.SendDetails)
    // RFQ Lightning send: negotiate a quote over Nostr, derive the covenant
    // locally, verify, and carry the address+amount to the pay screen. The
    // negotiation is the only interactive step — funding IS acceptance.
    const negotiate = async () => {
      if (!svcWallet) return handleError('Wallet not ready')
      // For the refusal message only — the rail ranks off the client's own
      // snapshot; a second read let a cold cache throw on the error path.
      const markets = await discoverMarkets(operatorInfo.network as NetworkName)
      const router = await sendRouter()
      const options = await router.options(lnSendRequest(sendInfo.invoice!, sendInfo.satoshis))
      const route = options.find((option) => option.railId === LIGHTNING_RAIL)
      if (!route)
        return handleError(
          lnSendRefusal(
            markets.filter((market) =>
              isSolverEnabled(
                market,
                marketCorridor(market, 'base') === 'arkade' ? 'base' : 'quote',
                operatorInfo.network,
              ),
            ),
            sendInfo.satoshis,
          ),
        )
      // Unguarded: a quote that throws names an unpayable invoice or a
      // covenant that did not match, and neither reads as "no route".
      const pendingLnSend = await route.quote()
      setSendInfo((prev) => ({ ...prev, pendingLnSend }))
    }
    negotiate().catch(handleError)
  }, [proceed, sendInfo.address, sendInfo.arkAddress, sendInfo.invoice, sendInfo.pendingLnSend])

  // deal with fees deduction from amount
  useEffect(() => {
    const satoshis = sendInfo.satoshis ?? 0
    const onlyBtcAddress = sendInfo.address && !sendInfo.arkAddress && !sendInfo.invoice
    if (sendInfo.arkAddress) {
      setDeductFromAmount(false)
    } else if (onlyBtcAddress) {
      // Only send-max pays its fees out of the amount; any other amount arrives in full.
      setDeductFromAmount(satoshis > 0 && satoshis === liquidBalance)
    } else {
      setDeductFromAmount(false)
    }
  }, [liquidBalance, sendInfo.satoshis, sendInfo.address, sendInfo.arkAddress, sendInfo.invoice, sendInfo.lnUrl])

  // The same destination rememberSentDestination will save, so the tick can be checked against it.
  const destination = sendDestination(sendInfo)

  // Another payee drops the tick, so coming back to the first one asks again.
  useEffect(() => {
    if (sendInfo.saveAsContact && sendInfo.saveAsContact.address !== destination) {
      setSendInfo((prev) => ({ ...prev, saveAsContact: undefined }))
    }
  }, [destination])

  if (!svcWallet) return <LoadingLogo text={t('common.loading')} />

  const handleError = (err: any) => {
    consoleError(err, 'error sending payment')
    setError(extractError(err))
    setProcessing(false)
  }

  const handleAmountChange = (value: string) => {
    setValueSats(undefined)
    setSendAll(false)
    setAmountTextValue(value)
    if (isAssetSend) {
      if (sendInfo.account) {
        const accountAmount = unitsToAtomic(value, sendInfo.account.decimals)
        setSendInfo({
          ...sendInfo,
          account: { ...sendInfo.account, amount: accountAmount },
          assets: [
            {
              assetId: sendInfo.account.source.assetId,
              amount: normalizeAssetMinorUnits(
                accountAmount,
                sendInfo.account.decimals,
                sendInfo.account.source.decimals,
              ),
            },
          ],
          satoshis: 0,
        })
      } else if (selectedAsset) {
        const decimals = selectedAsset?.decimals
        const cents = unitsToAtomic(value, decimals)
        setSendInfo({
          ...sendInfo,
          assets: [{ assetId: selectedAsset.assetId, amount: cents }],
          satoshis: 0,
        })
      }
    } else {
      const num = Number(value)
      if (Number.isNaN(num) || !Number.isFinite(num)) return setError(t('send.invalidAmount'))
      const sats = satsFromEntry(num, fiatEntry, config.unit, fromFiat)
      setSendInfo({ ...sendInfo, satoshis: sats })
    }
  }

  const handleKeyboardAmountSave = (value: string, inputMode: KeyboardInputMode) => {
    setKeys(false)
    if (inputMode === 'asset') return handleAmountChange(value)
    // the form field adopts whichever denomination the keyboard was last in,
    // so the saved text needs no re-expression — just its sats equivalent
    const sats =
      inputMode === 'fiat' ? fromFiat(Number(value)) : inputMode === 'btc' ? toSatoshis(Number(value)) : Number(value)
    setEntryMode(inputMode === 'fiat' ? 'fiat' : 'unit')
    setAmountTextValue(value)
    setValueSats(sats)
    setSendInfo({ ...sendInfo, satoshis: sats })
  }

  const handleSelectAsset = (asset: AssetOption | null) => {
    setShowAssetSelector(false)
    setSelectedAsset(asset)
    if (asset) {
      if (isBTCAddress(recipient)) {
        return setError(t('send.assetsOnlyToArkade'))
      }
      setSendInfo({
        ...sendInfo,
        account: undefined,
        address: '',
        assets: [{ assetId: asset.assetId, amount: BigInt(0) }],
        satoshis: 0,
      })
    } else {
      setSendInfo({ ...sendInfo, account: undefined, assets: undefined, satoshis: 0 })
    }
    setAmountTextValue('')
  }

  const handleRecipientChange = (recipient: string) => {
    if (pendingAssetPayment) return
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
    setRecipient(recipient)
    setValueSats(undefined)
    setAmountIsReadOnly(false)
    setParsingRecipient(true)
    setReadyToParse(false)
    setRawScanData('')
    timeoutRef.current = setTimeout(() => setReadyToParse(true), RECIPIENT_DEBOUNCE_MS)
  }

  const handleSelectContact = (address: string) => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
    setRecipient(address)
    setValueSats(undefined)
    setAmountIsReadOnly(false)
    setRawScanData('')
    setReadyToParse(true)
  }

  // Until the field's text is parsed, sendInfo still describes the previous recipient.
  const canSaveRecipient = Boolean(
    sendInfo.recipient === recipient &&
      destination &&
      isReusableContact(destination) &&
      !contactForAddress(destination),
  )
  const savingAsContact = canSaveRecipient && sendInfo.saveAsContact?.address === destination

  const toggleSaveAsContact = () => {
    if (!canSaveRecipient) return
    if (savingAsContact) return setSendInfo((prev) => ({ ...prev, saveAsContact: undefined }))
    setContactName('')
    setContactSheetFor(destination)
  }

  const confirmSaveAsContact = () => {
    if (!contactSheetFor) return
    setSendInfo((prev) => ({ ...prev, saveAsContact: { address: contactSheetFor, name: contactName } }))
    setContactSheetFor(undefined)
  }
  const lnUrlArkMethodAvailable = Boolean(
    lnUrlResponse?.transferAmounts?.some((method) => method.method === 'Ark' && method.available),
  )

  const confirmPayment = (terms: AssetPaymentTerms | DirectTaxiTerms) =>
    new Promise<boolean>((answer) => {
      if (!approvalMounted.current) return answer(false)
      approvalAnswer.current?.(false)
      approvalAnswer.current = answer
      const assetId = terms.assetId
      const asset = activeAsset?.assetId === assetId ? activeAsset : undefined
      const metadata = assetId ? assetMetadataCache.get(assetId)?.metadata : undefined
      setApproval({
        terms,
        asset: assetId
          ? {
              decimals: asset?.decimals ?? metadata?.decimals ?? 0,
              ticker: asset?.ticker || rawAssetPresentation(metadata).ticker || truncatedAssetId(assetId),
            }
          : undefined,
      })
    })
  const approvalUi: PayRailUi = { confirmPayment }

  const answerApproval = (ok: boolean) => {
    approvalAnswer.current?.(ok)
    approvalAnswer.current = undefined
    setApproval(undefined)
  }

  const assetPaymentSend = (payment: PendingAssetPayment): SendInfo => ({
    arkAddress: payment.arkAddress,
    assets: [{ assetId: payment.assetId, amount: BigInt(payment.amount) }],
    satoshis: 0,
  })

  const restorePendingAssetPayment = (payment: PendingAssetPayment) => {
    setPendingAssetPayment(payment)
    assetPaymentScope.current = { wallet: svcWallet, network: operatorInfo.network }
    restoreTaxiSend(assetPaymentSend(payment))
  }

  const checkPendingAssetPayment = async (payment: PendingAssetPayment) => {
    const swap = await checkAssetPayment()
    setPendingAssetPayment(undefined)
    setSendInfo({ ...assetPaymentSend(payment), txid: swap.fundingTxid, swapId: swap.id })
    navigate(Pages.SendSuccess)
  }

  const payWithReceiverTaxi = async () => {
    const [{ assetId, amount }] = sendInfo.assets!
    const swap = await payAssetRequest(
      { arkAddress: sendInfo.arkAddress!, assetId, amount, taxi: receiverTaxi!.taxi },
      walletAssetRfqDeps({
        operatorInfo,
        wallet: svcWallet,
        ui: approvalUi,
        quoteAssetPayment: async (request, payment) => {
          const quote = await quoteAssetPayment(request, payment)
          assetPaymentAttempt.current = { quoteId: quote.id, appIntent }
          assetPaymentScope.current = { wallet: svcWallet, network: operatorInfo.network }
          return quote
        },
        acceptAssetPayment,
      }),
    )
    setSendInfo({ ...sendInfo, txid: swap.fundingTxid, swapId: swap.id })
    navigate(Pages.SendSuccess)
  }

  const restoreTaxiSend = (send: SendInfo) => {
    setSendInfo(send)
    setRecipient(send.arkAddress!)
    const [asset] = send.assets ?? []
    if (asset) {
      const metadata = assetMetadataCache.get(asset.assetId)?.metadata
      const presentation = rawAssetPresentation(metadata, `${asset.assetId.slice(0, 8)}...`)
      const option = assetOptions.find((other) => other.assetId === asset.assetId) ?? {
        assetId: asset.assetId,
        balance: availableAssetBalances.find((other) => other.assetId === asset.assetId)?.amount ?? 0n,
        ...presentation,
        decimals: metadata?.decimals ?? 0,
        trusted: isVerifiedAsset(asset.assetId),
      }
      setSelectedAsset(option)
      setEntryMode('unit')
      setAmountTextValue(atomicToUnits(asset.amount, option.decimals))
      setValueSats(undefined)
    } else {
      setSelectedAsset(null)
      const sats = send.satoshis ?? 0
      setAmountTextValue(sats ? getTextValue(sats) : '')
      setValueSats(sats || undefined)
    }
  }

  const payWithDirectTaxi = async () => {
    const originalSend = pendingDirectTaxi.current?.send ?? sendInfo
    try {
      let txid: string
      const pending = pendingDirectTaxi.current?.payment
      if (pending) {
        if (!svcWallet) throw new Error('Taxi payment is unavailable')
        // Through the lib, so the resume takes the same Web Lock a new send takes.
        const resumed = await resumePendingDirectTaxi(
          svcWallet,
          operatorInfo.network,
          pending.record.transferId,
          operatorInfo.url,
        )
        // The journal no longer names this transfer: replay the attempt still held here rather than
        // free the screen, since a dropped journal write leaves a payment in flight with no record.
        txid = resumed ?? (await withTaxiPaymentLock(svcWallet, operatorInfo.network, () => pending.resume()))
      } else {
        const [asset] = canUseDirectTaxi ? originalSend.assets! : []
        const url = asset ? directTaxiUrl : subdustTaxiUrl
        if (!svcWallet || !url || directTaxiMode === 'normal') throw new Error('Taxi payment is unavailable')
        txid = await sendDirectTaxi({
          wallet: svcWallet,
          operatorInfo,
          taxi: asset
            ? { url, operatorKey: directRequestTaxi?.operatorKey, payer: directRequestTaxi?.payer }
            : { url, operatorKey: bitcoinTaxi?.operatorKey, fareId: bitcoinTaxi?.fareId, payer: bitcoinTaxi?.payer },
          receiverAddress: originalSend.arkAddress!,
          assetId: asset?.assetId,
          amount: asset ? asset.amount : BigInt(originalSend.satoshis ?? 0),
          mode: directTaxiMode,
          confirmPayment,
        })
      }
      pendingDirectTaxi.current = undefined
      reloadWallet().catch(consoleError)
      setSendInfo({ ...originalSend, txid })
      navigate(Pages.SendSuccess)
    } catch (error) {
      if (error instanceof ReturnedDirectTaxi) {
        pendingDirectTaxi.current = undefined
        restoreTaxiSend(pendingSendInfo(error))
        setReturnedTaxiNotice(error.message)
        setError('')
        setProcessing(false)
        reloadWallet().catch(consoleError)
        return
      }
      if (error instanceof PendingDirectTaxi)
        pendingDirectTaxi.current = { payment: error, send: pendingSendInfo(error) }
      throw error
    }
  }

  const handleContinue = async () => {
    if (walletChanged) return handleError('Wallet changed. Start a new send from your wallet.')
    setProcessing(true)
    setReturnedTaxiNotice('')
    const satoshis = sendInfo.satoshis ?? 0
    // The recipient and amount stay editable during the awaits below; a result for either's old value is dropped.
    const target = sendInfo.lnUrl
    const stale = () => sendInfoRef.current.lnUrl !== target || (sendInfoRef.current.satoshis ?? 0) !== satoshis
    try {
      const assetPayment = await getPendingAssetPayment(svcWallet, operatorInfo.network)
      if (assetPayment) {
        if (
          appIntent?.status === 'send' &&
          (assetPaymentAttempt.current?.quoteId !== assetPayment.quoteId ||
            assetPaymentAttempt.current.appIntent !== appIntent)
        )
          return leaveAppSend()
        restorePendingAssetPayment(assetPayment)
        return await checkPendingAssetPayment(assetPayment)
      }
      // A journal found unreadable here blocks every send, not only this one.
      const recorded = await getPendingDirectTaxi(svcWallet, operatorInfo.network, operatorInfo.url).catch((error) => {
        taxiGuard.retry()
        throw error
      })
      if (recorded && !pendingDirectTaxi.current) {
        if (appIntent?.status === 'send') return leaveAppSend()
        pendingDirectTaxi.current = { payment: recorded, send: pendingSendInfo(recorded) }
      }
      if (pendingDirectTaxi.current) return await payWithDirectTaxi()
      if (payViaReceiverTaxi && sendInfo.arkAddress) return await payWithReceiverTaxi()
      if (payViaDirectTaxi) return await payWithDirectTaxi()
      if (sendInfo.lnUrl && lnUrlResponse) {
        // ?method=ark wins over the router's rails; it pays a plain Arkade send, so no receiver confirmation.
        if (lnUrlArkMethodAvailable) {
          if (!receivingAddresses?.offchainAddr) return setProcessing(false)
          // Fetch Ark address instead of Lightning invoice
          const { address: arkAddress } = await fetchArkAddress(sendInfo.lnUrl)
          if (stale()) return setProcessing(false)
          if (!isValidArkAddress(arkAddress)) {
            handleError(t('send.invalidArkadeAddressFromLnurl'))
            return
          }
          if (!haveSameServerPubKey(arkAddress, receivingAddresses.offchainAddr)) {
            setRecipientError(t('send.operatorKeyMismatch'))
            setProcessing(false)
            return
          }
          setSendInfo((prev) => ({
            ...prev,
            arkAddress,
            invoice: undefined,
            pendingLnSend: undefined,
          }))
        } else {
          // The client refuses an invoice for any other amount before a solver is asked.
          if (satoshis < 1) return handleError(t('send.amountTooLow'))
          const router = await sendRouter({ swapsOptional: true })
          let pendingLnSend = await quoteLnurl(router, sendInfo.lnUrl, Number(satoshis))
          // Max means everything leaves the wallet, so a rail's fee comes out of the amount, not on top.
          for (let tries = 0; sendAll && satoshis === liquidBalance && tries < 2; tries++) {
            if (pendingLnSend.total <= liquidBalance) break
            pendingLnSend = await quoteLnurl(router, sendInfo.lnUrl, liquidBalance - pendingLnSend.fee)
          }
          if (stale()) return setProcessing(false)
          const sent = pendingLnSend.amount
          if (sent !== satoshis) {
            setAmount(sent)
            setValueSats(sent)
            setAmountTextValue(getTextValue(sent))
          }
          setSendInfo((prev) => ({ ...prev, arkAddress: undefined, invoice: undefined, satoshis: sent, pendingLnSend }))
        }
      } else {
        setSendInfo({ ...sendInfo, satoshis })
      }
      setProceed(true)
    } catch (error) {
      if (error instanceof UnreadableTaxiPayment || error instanceof UnreadableAssetPayment) taxiGuard.retry()
      if (stale()) return setProcessing(false)
      if (error instanceof PaymentDeclined) return setProcessing(false)
      try {
        const pending = await getPendingAssetPayment(svcWallet, operatorInfo.network)
        if (pending) {
          if (
            appIntent?.status === 'send' &&
            (assetPaymentAttempt.current?.quoteId !== pending.quoteId ||
              assetPaymentAttempt.current.appIntent !== appIntent)
          )
            return leaveAppSend()
          restorePendingAssetPayment(pending)
        } else setPendingAssetPayment(undefined)
      } catch (storageError) {
        taxiGuard.retry()
        return handleError(storageError)
      }
      handleError(error)
    }
  }

  const handleEnter = () => {
    if (!buttonDisabled) return handleContinue()
    if (!amount && focus === 'recipient') setFocus('amount')
    if (!recipient && focus === 'amount') setFocus('recipient')
  }

  const handleFocus = () => {
    if (isMobileBrowser) setKeys(true)
  }

  const applySendAll = () => {
    if (sendInfo.account) {
      setSendInfo({
        ...sendInfo,
        account: { ...sendInfo.account, amount: sendInfo.account.balance },
        assets: [{ assetId: sendInfo.account.source.assetId, amount: sendInfo.account.source.balance }],
        satoshis: 0,
      })
      setAmountTextValue(atomicToUnits(sendInfo.account.balance, sendInfo.account.decimals))
    } else if (isAssetSend && selectedAsset) {
      const { assetId, balance, decimals } = selectedAsset
      const assets = [{ assetId, amount: balance }]
      setSendInfo({ ...sendInfo, assets, satoshis: 0 })
      setAmountTextValue(atomicToUnits(balance, decimals))
    } else {
      setAmount(liquidBalance)
      setValueSats(liquidBalance)
      setSendAll(true)
      setSendInfo({ ...sendInfo, satoshis: liquidBalance })
      setAmountTextValue(getTextValue(liquidBalance))
    }
  }

  const handleSendAll = () => {
    if (reserveApplied) setShowReserveModal(true)
    else applySendAll()
  }

  const confirmSendAll = () => {
    setShowReserveModal(false)
    applySendAll()
  }

  const Available = () => {
    if (isAssetSend && activeAsset) {
      return (
        <div onClick={handleSendAll} style={{ cursor: 'pointer' }}>
          <Text color='neutral-500' smaller>
            {t('send.available', {
              amount: `${prettyAssetAmount(activeAsset.balance, activeAsset.decimals)} ${activeAsset.ticker}`,
            })}
          </Text>
        </div>
      )
    }

    const amount = fiatEntry
      ? prettyFiatAmount(liquidBalance ? toFiat(liquidBalance) : 0, config.currency)
      : prettyUnitBalance(liquidBalance)

    const label = (
      <Text color='neutral-500' smaller>
        {t('send.available', { amount })}
      </Text>
    )
    if (amountIsReadOnly) return label

    return (
      <div onClick={handleSendAll} style={{ cursor: 'pointer' }}>
        {label}
      </div>
    )
  }

  const { address, arkAddress, lnUrl, invoice, satoshis } = sendInfo

  const assetAmt = sendInfo.account?.amount ?? sendInfo.assets?.[0]?.amount ?? BigInt(0)

  // a partial asset send leaves asset change, and that change needs a second
  // dust carrier; without one the SDK fails with a bare "Insufficient funds".
  // Derived, not stored: the server-status effect owns `error` and would
  // clear this on recovery.
  const carrierError =
    !processing &&
    !payViaReceiverTaxi &&
    !payViaDirectTaxi &&
    activeAsset &&
    assetAmt > BigInt(0) &&
    assetAmt < activeAsset.balance &&
    availableBalance < 2 * Number(operatorInfo.dust)
      ? t('send.partialSendError')
      : ''

  const carrierModes: Partial<Record<keyof typeof TAXI_SEND_MODES, string>> | undefined = canUseDirectTaxi
    ? directRequestTaxi?.payer === 'sender'
      ? { normal: TAXI_SEND_MODES.normal, purchase: TAXI_SEND_MODES.purchase, sponsored: TAXI_SEND_MODES.sponsored }
      : TAXI_SEND_MODES
    : subdustModes
      ? Object.fromEntries((['normal', ...subdustModes] as const).map((mode) => [mode, BITCOIN_TAXI_MODES[mode]]))
      : undefined
  const buttonDisabled =
    // 'pending' is the last check's finding, so the records this screen still holds decide, not the state.
    walletChanged || (taxiGuard.state !== 'clear' && taxiGuard.state !== 'pending')
      ? true
      : pendingAssetPayment || pendingDirectTaxi.current
        ? processing
        : parsingRecipient || Boolean(recipientError)
          ? true
          : isAssetSend
            ? !(arkAddress && assetAmt > 0) ||
              (activeAsset ? assetAmt > activeAsset.balance && !payViaReceiverTaxi : true) ||
              taxiLacksSats ||
              Boolean(carrierError) ||
              operatorInfo.unreachable ||
              Boolean(error) ||
              processing
            : (wantsSubdustTaxi && bitcoinTaxi?.payer === 'sender') ||
              !((address || arkAddress || lnUrl || invoice) && satoshis && satoshis > 0) ||
              (lnUrl && !arkAddress && !address && !invoice && !lnUrlResponse) ||
              (lnUrlArkMethodAvailable && !receivingAddresses?.offchainAddr) ||
              lnurlAmountUnavailable ||
              amountIsAboveMaxLimit(satoshis) ||
              amountIsBelowMinLimit(satoshis) ||
              satoshis > liquidBalance ||
              operatorInfo.unreachable ||
              Boolean(error) ||
              satoshis < 1 ||
              processing

  // unverified assets are never offered in the picker; they can still arrive
  // preselected via sendInfo.assets from the Assets app detail screen
  const verifiedAssetOptions = assetOptions.filter((asset) => isVerifiedAsset(asset.assetId))

  // currency designation only (ticker fallback) — the ticker already rides
  // with the amounts on the right, and long asset names collide with the
  // balance column on narrow screens
  const assetLabelFor = (asset: AssetOption) =>
    verifiedDesignatedCurrency(operatorInfo.network, asset.assetId, isVerifiedAsset) ?? asset.ticker
  const selectedAssetLabel = activeAsset ? assetLabelFor(activeAsset) : t('send.bitcoin')
  const selectedAssetBalance = activeAsset
    ? t('send.available', {
        amount: `${prettyAssetAmount(activeAsset.balance, activeAsset.decimals)} ${activeAsset.ticker}`,
      })
    : t('send.available', { amount: prettyUnitBalance(liquidBalance) })

  const overlayOpen = scan || (keys && !amountIsReadOnly)
  const sendOverlayStyle = { ...overlayStyle, position: 'fixed' as const, zIndex: 20 }

  const keyboard = (
    <Keyboard
      asset={activeAsset ?? undefined}
      back={() => setKeys(false)}
      defaultMode={fiatEntry ? 'fiat' : config.unit === Unit.BTC ? 'btc' : 'sats'}
      onSave={handleKeyboardAmountSave}
    />
  )

  if (keys && !amountIsReadOnly) {
    return prefersReducedMotion ? (
      <div style={sendOverlayStyle}>{keyboard}</div>
    ) : (
      <AnimatePresence>
        <motion.div
          key='keyboard'
          variants={overlaySlideUp}
          initial='initial'
          animate='animate'
          exit='exit'
          style={sendOverlayStyle}
        >
          {keyboard}
        </motion.div>
      </AnimatePresence>
    )
  }

  if (scan) {
    // an element, never a component defined here: a fresh component type on
    // every render remounts the scanner, and each remount asks for the camera
    const scanner = (
      <Scanner
        close={() => setScan(false)}
        label={t('send.recipientAddress')}
        onData={(data) => {
          setScan(false)
          setRecipient(data)
          setParsingRecipient(true)
          setRawScanData(data)
          setReadyToParse(true)
        }}
        onError={smartSetError}
      />
    )
    return prefersReducedMotion ? (
      <div style={sendOverlayStyle}>{scanner}</div>
    ) : (
      <AnimatePresence>
        <motion.div
          key='scanner'
          variants={overlaySlideUp}
          initial='initial'
          animate='animate'
          exit='exit'
          style={sendOverlayStyle}
        >
          {scanner}
        </motion.div>{' '}
      </AnimatePresence>
    )
  }

  return (
    <>
      <div
        /* @ts-expect-error inert is valid HTML but React types lag behind */
        inert={overlayOpen || undefined}
        className='send-form'
        style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
      >
        <Header text={t('send.title')} back={appIntent?.status === 'send' ? leaveAppSend : true} />
        <Content>
          <Padded>
            <FlexCol gap='1.25rem' className='send-form-stack'>
              <ErrorMessage
                error={Boolean(error || carrierError || returnedTaxiNotice)}
                text={error || carrierError || returnedTaxiNotice}
              />
              {taxiGuard.state === 'failed' ? (
                <FlexCol gap='0.5rem'>
                  <InfoLine color='orange' text={t('send.taxiCheckFailed')} />
                  <Button onClick={taxiGuard.retry} label={t('send.retry')} secondary />
                </FlexCol>
              ) : null}
              {taxiGuard.state === 'unreadable' ? (
                <FlexCol gap='0.5rem'>
                  <InfoLine color='orange' text={t('send.taxiRecordUnreadable')} />
                  <Button onClick={() => setDiscardingRecord(true)} label={t('send.discardRecord')} secondary />
                </FlexCol>
              ) : null}
              <OpenInApp />
              <InputAddress
                disabled={processing}
                error={recipientError}
                focus={focus === 'recipient'}
                label={t('send.recipientAddress')}
                name='send-address'
                onChange={handleRecipientChange}
                onEnter={handleEnter}
                openScan={() => {
                  if (pendingAssetPayment) return
                  setKeys(false)
                  setScan(true)
                }}
                value={recipient}
              />
              <ContactPicker disabled={processing} onSelect={handleSelectContact} />
              {canSaveRecipient ? (
                <Checkbox checked={savingAsContact} onChange={toggleSaveAsContact} text={t('contacts.saveAsContact')} />
              ) : null}
              {brantaLoading ? (
                <Text color='neutral-500' smaller>
                  {t('send.verifyingAddress')}
                </Text>
              ) : null}
              {brantaPayment
                ? (() => {
                    const card = (
                      <Shadow>
                        <FlexRow between padding='0.75rem'>
                          <FlexCol gap='0.1rem'>
                            <Text smaller>{brantaPayment.platform}</Text>
                            {brantaPayment.description ? (
                              <Text smaller color='neutral-500'>
                                {brantaPayment.description}
                              </Text>
                            ) : null}
                            <Text smaller color='neutral-500'>
                              {t('send.verifiedByBranta')}
                            </Text>
                          </FlexCol>
                          {(() => {
                            const logoUrl =
                              effectiveTheme === Themes.Light
                                ? (brantaPayment.platformLogoLightUrl ?? brantaPayment.platformLogoUrl)
                                : brantaPayment.platformLogoUrl
                            return logoUrl ? (
                              <img src={logoUrl} alt={brantaPayment.platform} width={48} height={48} />
                            ) : null
                          })()}
                        </FlexRow>
                      </Shadow>
                    )
                    // Only wrap in an anchor when there's a real verify URL; an <a> without href is a
                    // placeholder link that screen readers may still announce.
                    return brantaVerifyUrl ? (
                      <a
                        href={brantaVerifyUrl}
                        target='_blank'
                        rel='noreferrer'
                        style={{ textDecoration: 'none', display: 'block', cursor: 'pointer' }}
                      >
                        {card}
                      </a>
                    ) : (
                      card
                    )
                  })()
                : null}
              {verifiedAssetOptions.length > 0 || selectedAsset ? (
                <FlexCol gap='0.5rem' className='send-asset-field'>
                  <Text smaller color='neutral-500'>
                    {t('send.asset')}
                  </Text>
                  <DropdownMenu
                    open={showAssetSelector}
                    onOpenChange={(open: any) => {
                      if (open) hapticLight()
                      setShowAssetSelector(open)
                    }}
                    modal={false}
                  >
                    <DropdownMenuTrigger
                      aria-expanded={showAssetSelector}
                      className='send-asset-trigger'
                      data-testid='asset-selector'
                    >
                      <span className='send-asset-trigger__main'>
                        <AssetIcon asset={activeAsset} />
                        <span className='send-asset-trigger__copy'>
                          <span className='send-asset-trigger__name'>
                            {selectedAssetLabel}
                            {activeAsset && !isVerifiedAsset(activeAsset.assetId) ? <UnverifiedBadge /> : null}
                          </span>
                          <span className='send-asset-trigger__balance'>{selectedAssetBalance}</span>
                        </span>
                      </span>
                      <span className='send-asset-trigger__chevron' aria-hidden='true'>
                        {showAssetSelector ? '▲' : '▼'}
                      </span>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className='send-asset-menu' align='start' side='bottom' sideOffset={8}>
                      <FlexCol gap='0.25rem'>
                        {activeAsset ? (
                          <DropdownMenuItem className='send-asset-option' onClick={() => handleSelectAsset(null)}>
                            <span className='send-asset-option__main'>
                              <AssetIcon asset={null} />
                              <span>
                                <span className='send-asset-option__name'>{t('send.bitcoin')}</span>
                              </span>
                            </span>
                            <span className='send-asset-option__amount'>{prettyUnitBalance(liquidBalance)}</span>
                          </DropdownMenuItem>
                        ) : null}
                        {verifiedAssetOptions
                          .filter(
                            (asset) =>
                              asset.assetId !== activeAsset?.assetId &&
                              asset.assetId !== sendInfo.account?.source.assetId,
                          )
                          .map((asset) => (
                            <DropdownMenuItem
                              key={asset.assetId}
                              className='send-asset-option'
                              onClick={() => handleSelectAsset(asset)}
                              data-testid={`asset-${asset.ticker.toLowerCase()}-option`}
                            >
                              <span className='send-asset-option__main'>
                                <AssetIcon asset={asset} />
                                <span>
                                  <span className='send-asset-option__name'>{assetLabelFor(asset)}</span>
                                </span>
                              </span>
                              <span className='send-asset-option__amount'>
                                {prettyAssetAmount(asset.balance, asset.decimals)} {asset.ticker}
                              </span>
                            </DropdownMenuItem>
                          ))}
                      </FlexCol>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </FlexCol>
              ) : null}
              <FlexCol gap='0.5rem'>
                <InputAmount
                  label={t('common.amount')}
                  name='send-amount'
                  valueSats={valueSats}
                  right={<Available />}
                  onEnter={handleEnter}
                  onFocus={handleFocus}
                  onMax={handleSendAll}
                  value={amountTextValue}
                  readOnly={amountIsReadOnly || Boolean(pendingAssetPayment || pendingDirectTaxi.current)}
                  onChange={handleAmountChange}
                  onModeChange={handleEntryModeChange}
                  mode={entryMode}
                  switchable
                  min={lnUrlResponse?.minSendable}
                  max={lnUrlResponse?.maxSendable}
                  asset={activeAsset ?? undefined}
                  focus={focus === 'amount' && !isMobileBrowser}
                />
              </FlexCol>
              {subdustOffer && subdustOffer.status !== 'available' ? (
                <TextSecondary>
                  {subdustOffer.status === 'checking' ? 'Checking Taxi…' : `Taxi unavailable: ${subdustOffer.reason}`}
                </TextSecondary>
              ) : null}
              {carrierModes ? (
                <TaxiDeliveryOptions
                  testId='taxi-send-mode'
                  value={directTaxiMode}
                  disabled={Boolean(pendingDirectTaxi.current)}
                  onChange={(mode) => {
                    directTaxiUserChoice.current = true
                    // A refusal belongs to the mode it was asked for; left in place it would keep Continue disabled.
                    smartSetError('')
                    setDirectTaxiMode(mode as keyof typeof TAXI_SEND_MODES)
                  }}
                  description={
                    directTaxiMode === 'normal'
                      ? isAssetSend
                        ? 'Use sats from your wallet to carry the asset.'
                        : 'This amount arrives as a sub-dust coin and cannot be spent directly.'
                      : directTaxiMode === 'recycle'
                        ? isAssetSend
                          ? 'The receiver claims the asset using their own sats to repay Taxi.'
                          : `Taxi adds ${operatorInfo.dust} sats. The receiver needs a coin of at least ${Number(operatorInfo.dust) - sendSats} sats to claim your ${sendSats} sats and repay Taxi.`
                        : directTaxiMode === 'purchase'
                          ? 'The receiver claims the delivery without using sats from their wallet.'
                          : 'The receiver gets a spendable delivery with no claim needed. You pay for the carrier.'
                  }
                  options={(Object.keys(carrierModes) as (keyof typeof TAXI_SEND_MODES)[]).map((mode) => ({
                    value: mode,
                    label: carrierModes[mode]!,
                    cost:
                      subdustOffer?.status === 'available' && mode === 'recycle' && subdustOffer.fareUnits === 0n
                        ? 'Free'
                        : undefined,
                    description:
                      mode === 'normal'
                        ? isAssetSend
                          ? 'Use your own sats for the carrier.'
                          : 'Receive a sub-dust coin that cannot be spent directly.'
                        : mode === 'recycle'
                          ? 'The receiver uses their own sats to repay Taxi when claiming.'
                          : mode === 'purchase'
                            ? 'Buy the carrier so the receiver needs no sats to claim.'
                            : 'Pay for the carrier and deliver directly, without a claim.',
                  }))}
                />
              ) : null}
              {deductFromAmount ? <InfoLine color='orange' text={t('send.feesDeductedFromAmount')} /> : null}
            </FlexCol>
          </Padded>
        </Content>
        <ButtonsOnBottom>
          <Button
            onClick={handleContinue}
            label={
              pendingAssetPayment ? 'Check asset payment' : pendingDirectTaxi.current ? 'Check Taxi payment' : label
            }
            disabled={buttonDisabled}
          />
        </ButtonsOnBottom>
      </div>
      <SheetModal isOpen={discardingRecord} onClose={() => setDiscardingRecord(false)}>
        <FlexCol gap='1rem'>
          <Text bold>{t('send.taxiRecordUnreadable')}</Text>
          <Text color='neutral-500' small wrap>
            {t('send.discardRecordWarning')}
          </Text>
          <FlexCol gap='0.5rem'>
            <Button
              onClick={() => {
                setDiscardingRecord(false)
                taxiGuard.discard()
              }}
              label={t('send.discardRecord')}
            />
            <Button onClick={() => setDiscardingRecord(false)} label={t('common.cancel')} secondary />
          </FlexCol>
        </FlexCol>
      </SheetModal>
      <SheetModal isOpen={showReserveModal} onClose={() => setShowReserveModal(false)}>
        <FlexCol gap='1rem'>
          <Text bold>{t('send.balanceReserve')}</Text>
          <Text color='neutral-500' small wrap>
            {t('send.balanceReserveText', { dust: operatorInfo.dust.toString(), max: prettyNumber(liquidBalance) })}
          </Text>
          <FlexCol gap='0.5rem'>
            <Button onClick={confirmSendAll} label={t('send.sendMax')} />
            <Button onClick={() => setShowReserveModal(false)} label={t('common.cancel')} secondary />
          </FlexCol>
        </FlexCol>
      </SheetModal>
      <SheetModal isOpen={Boolean(approval)} onClose={() => answerApproval(false)}>
        <FlexCol gap='1rem'>
          <Text bold>Confirm payment</Text>
          {approval && 'refreshed' in approval.terms && approval.terms.refreshed ? (
            <Text color='neutral-500' small wrap>
              The last price expired before you confirmed it, so this is a new one.
            </Text>
          ) : null}
          <Text
            color='neutral-500'
            small
            wrap
            testId={approval && 'mode' in approval.terms ? 'taxi-confirm-costs' : undefined}
          >
            {approval
              ? 'mode' in approval.terms
                ? approval.terms.assetId === undefined
                  ? bitcoinTaxiTerms(approval.terms)
                  : `Send ${prettyAssetAmount(approval.terms.assetAmount, approval.asset?.decimals ?? 0)} ${approval.asset?.ticker ?? ''}. Service fee: ${approval.terms.fareUnits === 0n ? 'Free' : approval.terms.fareCurrency === 'sats' ? `${approval.terms.fareUnits} sats` : `${prettyAssetAmount(approval.terms.fareUnits, approval.asset?.decimals ?? 0)} ${approval.asset?.ticker ?? ''}`}. Taxi carrier: ${approval.terms.carrierSats} sats. ${approval.terms.mode === 'recycle' ? 'The receiver uses their own sats to repay the carrier.' : approval.terms.mode === 'purchase' ? 'The receiver claims the purchased carrier without their own sats.' : 'The receiver gets a direct delivery with no claim needed.'}`
                : `Pay ${prettyNumber(Number(approval.terms.payAmountSats))} sats to send ${prettyAssetAmount(approval.terms.assetAmount, approval.asset?.decimals ?? 0)} ${approval.asset?.ticker ?? ''}`
              : ''}
          </Text>
          <FlexCol gap='0.5rem'>
            <Button onClick={() => answerApproval(true)} label='Pay' />
            <Button onClick={() => answerApproval(false)} label='Cancel' secondary />
          </FlexCol>
        </FlexCol>
      </SheetModal>
      <SheetModal
        ariaLabel={t('contacts.save')}
        isOpen={Boolean(contactSheetFor)}
        onClose={() => setContactSheetFor(undefined)}
      >
        <div className='contact-form'>
          <p className='settings-section-label'>{t('contacts.save')}</p>
          <InputContainer label={t('contacts.name')}>
            <input
              id='send-contact-name'
              className='input'
              aria-label={t('contacts.name')}
              value={contactName}
              onChange={(e) => setContactName(e.target.value)}
            />
          </InputContainer>
          <Button label={t('contacts.save')} onClick={confirmSaveAsContact} />
          <Button label={t('common.cancel')} secondary onClick={() => setContactSheetFor(undefined)} />
        </div>
      </SheetModal>
    </>
  )
}
