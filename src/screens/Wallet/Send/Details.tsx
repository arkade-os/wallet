import {
  decision,
  payLnurlRequest,
  payRequest,
  requestDeadline,
  RequestChangeError,
  RequestHistoryError,
  RequestUnavailableError,
} from '../../../lib/contactRequests'
import { isContactAddress } from '../../../lib/contactDiscovery'
import { withSendLock } from '../../../lib/sendLock'
import { sameContactGeneration, trackContactPayment } from '../../../lib/contactLock'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Button from '../../../components/Button'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { FlowContext } from '../../../providers/flow'
import Padded from '../../../components/Padded'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Details, { DetailsProps } from '../../../components/Details'
import ErrorMessage from '../../../components/Error'
import { WalletContext } from '../../../providers/wallet'
import { OperatorContext } from '../../../providers/operator'
import { SwapsContext } from '../../../providers/swaps'
import Header from '../../../components/Header'
import { defaultFee } from '../../../lib/constants'
import { prettyNumber } from '../../../lib/format'
import Content from '../../../components/Content'
import FlexCol from '../../../components/FlexCol'
import Text from '../../../components/Text'
import { operatorErrorText, InsufficientFundsError, maxCollaborativeExit, sendOffChain } from '../../../lib/operator'
import {
  ASSET_RAIL,
  LIGHTNING_RAIL,
  LNURL_ARKADE_RAIL,
  ONCHAIN_ROUTE_LOG,
  ONCHAIN_SWAP_RAIL,
  WALLET_EXIT_RAIL,
  fundedResult,
  isLnurlRail,
  previewOnchainCost,
  quoteIsForThisInvoice,
  quoteIsForThisSend,
  withinPricingBudget,
} from '../../../lib/sendRouter'
import { extractError } from '../../../lib/error'
import LoadingLogo from '../../../components/LoadingLogo'
import { consoleError, consoleLog } from '../../../lib/logs'
import type { RouteQuote } from '@arkade-os/sdk'
import { lnurlQuoteMeta } from '@arkade-os/lnurl-client/arkade'
import { LimitsContext } from '../../../providers/limits'
import { FeesContext } from '../../../providers/fees'
import { buildTransactionAmountDisplay } from '../../../lib/transactionAmountDisplay'
import { useAmountDisplayContext } from '../../../hooks/useTransactionAmountDisplay'
import TransactionAmountSummary from '../../../components/TransactionAmountSummary'
import { readWalletFromStorage, saveTransactionActivityMetadata } from '../../../lib/storage'
import { lnurlSends, recordLnurlSend, watchLnurlConfirmation } from '../../../lib/lnurlSends'
import { useTranslation } from '../../../providers/language'
import {
  contactForAddress,
  readContacts,
  rememberSentDestination,
  saveNewContact,
  sendDestination,
} from '../../../lib/contacts'
import { BackupContext } from '../../../providers/backup'

type Review = DetailsProps & { railId?: string }

function matchesRequestQuote(quote: RouteQuote, details: Review, target: string) {
  const meta = lnurlQuoteMeta(quote)
  return (
    !quote.assets &&
    isLnurlRail(quote.railId) &&
    quote.railId === details.railId &&
    meta?.target === target &&
    meta.via === (quote.railId === LNURL_ARKADE_RAIL ? 'ark' : LIGHTNING_RAIL) &&
    quote.amount === details.satoshis &&
    quote.fee === details.fees &&
    Number.isSafeInteger(quote.total) &&
    quote.total === details.total &&
    quote.total === quote.amount + quote.fee &&
    [quote.validUntil, quote.meta?.expiresAt].every(
      (expiry) =>
        expiry === undefined ||
        (typeof expiry === 'number' && Number.isSafeInteger(expiry) && expiry > Date.now() / 1000),
    )
  )
}

export default function SendDetails() {
  const displayContext = useAmountDisplayContext()
  const { navigate, replace } = useContext(NavigationContext)
  const { appIntent, sendInfo, setAppIntent, setSendInfo } = useContext(FlowContext)
  const { calcOnchainOutputFee, intentFee } = useContext(FeesContext)
  const isAssetSend = Boolean(sendInfo.account || sendInfo.assets?.length)
  const { utxoTxsAllowed, vtxoTxsAllowed } = useContext(LimitsContext)
  const {
    assetMetadataCache,
    availableBalance,
    contactSession,
    balance,
    reloadWallet,
    svcWallet,
    revalidatingOperator,
    operatorRevalidationFailed,
  } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { sendRouter } = useContext(SwapsContext)
  const { backupContacts } = useContext(BackupContext)
  const { t } = useTranslation()
  const operatorError = operatorInfo.unreachable
    ? operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
    : revalidatingOperator
      ? t(operatorRevalidationFailed ? 'wallet.operatorSignerUnverified' : 'wallet.syncing')
      : ''

  const assetId = sendInfo.account?.assetId ?? sendInfo.assets?.[0]?.assetId
  const assetMeta = assetId ? assetMetadataCache.get(assetId) : undefined
  const assetDecimals = sendInfo.account?.decimals ?? assetMeta?.metadata?.decimals ?? 0
  const assetAmountValue = sendInfo.account?.amount ?? sendInfo.assets?.[0]?.amount ?? BigInt(0)

  const [buttonLabel, setButtonLabel] = useState('')
  const [details, setDetails] = useState<Review>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pricing, setPricing] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendDone, setSendDone] = useState(false)
  const [afterPayment, setAfterPayment] = useState<'accepted' | 'unsaved' | 'retrying' | 'skipped' | 'walletChanged'>()
  const paymentWallet = useRef<{ isCurrent: () => boolean; ownsReceipt: () => boolean; canSave: boolean }>()
  const saveAsContact =
    sendInfo.saveAsContact && sendInfo.saveAsContact.address === sendDestination(sendInfo)
      ? sendInfo.saveAsContact
      : undefined
  const paid = Boolean(afterPayment)

  useLayoutEffect(() => {
    // Drop the signing form from browser history while an optional save is pending.
    if (paid) replace(Pages.SendDetails, Pages.Wallet)
  }, [paid, replace])

  const { address, arkAddress, invoice, lnUrl, pendingLnSend, satoshis } = sendInfo
  const reviewing = useRef<typeof sendInfo>()
  useLayoutEffect(() => {
    reviewing.current = sendInfo
    return () => {
      reviewing.current = undefined
    }
  }, [sendInfo])
  const lnurlRoute = Boolean(lnUrl && pendingLnSend && isLnurlRail(pendingLnSend.railId))
  const amountDisplay = buildTransactionAmountDisplay({
    ...displayContext,
    assets: sendInfo.account
      ? [{ assetId: sendInfo.account.assetId, amount: sendInfo.account.amount }]
      : sendInfo.assets,
    metadataForAsset: (id) => {
      const metadata = assetMetadataCache.get(id)?.metadata
      return id === assetId ? { ...metadata, decimals: assetDecimals } : metadata
    },
    satoshis: details?.satoshis ?? satoshis ?? 0,
  })

  const offerToSign = (total: number) => {
    if (balance < total) {
      setButtonLabel(t('send.insufficientFunds'))
      setError(t('send.insufficientFundsDetail', { balance: prettyNumber(balance) }))
    } else {
      setButtonLabel(t('send.tapToSign'))
    }
  }

  useEffect(() => {
    if (!address && !arkAddress && !invoice && !lnurlRoute) return setError(t('send.missingAddress'))
    if (isAssetSend) {
      if (!assetAmountValue) return setError(t('send.missingAssetAmount'))
      const destination = arkAddress ?? ''
      const feeInSats = defaultFee
      setDetails({
        assetId,
        destination,
        direction: t('send.directionSendingAssets'),
        fees: feeInSats,
        satoshis: 0,
        total: feeInSats,
      })
      setButtonLabel(t('send.tapToSign'))
      setError('')
      return
    }
    if (!satoshis) return setError(t('send.missingAmount'))
    const destination =
      lnurlRoute && vtxoTxsAllowed()
        ? lnUrl!
        : arkAddress && vtxoTxsAllowed()
          ? arkAddress
          : invoice && pendingLnSend && vtxoTxsAllowed()
            ? invoice
            : address && utxoTxsAllowed()
              ? address
              : ''
    // Routing is a protocol decision; it must never depend on a localized string,
    // otherwise fee math and labels drift when the language changes.
    const destinationType =
      lnurlRoute && destination === lnUrl
        ? pendingLnSend?.railId === LNURL_ARKADE_RAIL
          ? 'arkade'
          : 'lightning'
        : destination === arkAddress
          ? 'arkade'
          : destination === invoice
            ? 'lightning'
            : destination === address
              ? 'mainnet'
              : 'none'
    // `direction` is display-only; keep logic keyed on `destinationType`.
    const direction =
      destinationType === 'arkade'
        ? t('send.payingInsideArkade')
        : destinationType === 'lightning'
          ? t('send.payingToLightning')
          : destinationType === 'mainnet'
            ? t('send.payingToMainnet')
            : ''

    // The RFQ lockup carries exactly the invoice amount (exact-out, fee_bps
    // from the card; 0 today), so total == satoshis on the Lightning path.
    // Onchain, the amount typed arrives and the output fee goes on top; send-max pays it out of the amount.
    // Both are provisional until the router prices the send below.
    const outputFee = destinationType === 'mainnet' ? calcOnchainOutputFee() : 0
    const sendMax = satoshis === availableBalance
    const total = pendingLnSend ? pendingLnSend.total : satoshis + (sendMax ? 0 : outputFee)
    const amount = sendMax ? satoshis - outputFee : satoshis
    const fees = total - amount > 0 ? total - amount : 0
    setDetails({
      destination,
      direction,
      fees,
      railId: pendingLnSend?.railId,
      satoshis: amount,
      total,
    })
    // Provisional on this path until the router settles it below.
    if (destinationType === 'mainnet' && amount > 0) {
      setButtonLabel(t('send.gettingQuote'))
      return setPricing(true)
    }
    offerToSign(total)
  }, [sendInfo])

  useEffect(() => {
    if (!pricing || !details?.destination || !details.satoshis) return
    let live = true
    const asked = details.satoshis
    type Priced = { cost: Pick<RouteQuote, 'amount' | 'fee' | 'total'>; most?: number }
    const settle = (priced?: Priced) => {
      if (!live) return
      const cost = priced?.cost
      if (cost)
        setDetails((prev) => (prev ? { ...prev, satoshis: cost.amount, fees: cost.fee, total: cost.total } : prev))
      if (cost && cost.amount < asked) setNotice(t('send.feesDeductedFromAmount'))
      setPricing(false)
      if (priced?.most === undefined) return offerToSign(cost?.total ?? details.total ?? 0)
      setButtonLabel(t('send.insufficientFunds'))
      setError(t('send.insufficientFundsMax', { max: prettyNumber(priced.most) }))
    }
    const priced = sendRouter({ outputFee: calcOnchainOutputFee, intentFee })
      .then(async (router): Promise<Priced | undefined> => {
        // Send-max is priced on the exit alone: a solver charging more than the balance must not block it.
        const rail = satoshis === availableBalance ? WALLET_EXIT_RAIL : undefined
        const cost = await previewOnchainCost(router, details.destination!, asked, rail)
        if (cost || !svcWallet) return cost && { cost }
        const most =
          (await maxCollaborativeExit(svcWallet, intentFee(), Number(operatorInfo.dust))) - calcOnchainOutputFee()
        // `most` is what the exit can deliver, so the exit prices it.
        const atMost =
          most > 0 && most < asked
            ? await previewOnchainCost(router, details.destination!, most, WALLET_EXIT_RAIL)
            : undefined
        if (!atMost) return undefined
        // Max asks for the whole balance, so the fees can only come out of the amount, as the exit fee does.
        if (satoshis === availableBalance) return { cost: atMost }
        // Any other amount stays as asked, at the fee of spending every coin: more than they hold.
        return { cost: { amount: asked, fee: atMost.fee, total: asked + atMost.fee }, most }
      })
      .catch((err) => {
        // The exit rail's own figures stay on screen, and it is what will pay.
        consoleError(err, `${ONCHAIN_ROUTE_LOG} could not price the send`)
        return undefined
      })
    withinPricingBudget(priced)
      .then(settle)
      .catch((err) => consoleError(err, `${ONCHAIN_ROUTE_LOG} could not price the send`))
    return () => {
      live = false
    }
  }, [pricing, details?.destination, details?.satoshis])

  const stillCurrent = () => {
    if (!paymentWallet.current || paymentWallet.current.isCurrent()) return true
    setAfterPayment('walletChanged')
    setSending(false)
    return false
  }

  const handleTxid = (txid: string) => {
    if (!stillCurrent()) return
    if (!txid) return handleError(t('send.errorSendingTransaction'))
    setSendInfo({ ...sendInfo, total: details?.total, txid })
    void recordPayment(txid, details?.fees)
  }

  const backUpSavedContact = () =>
    backupContacts(readContacts()).catch(() => console.error('Failed to back up contacts'))

  const recordPayment = async (txid?: string, networkFee?: number) => {
    const skipSave = paymentWallet.current?.canSave === false
    try {
      if (txid) saveTransactionActivityMetadata(txid, { destination: details?.destination, networkFee })
    } catch {
      // The payment is final and the wallet logger needs the same storage.
      console.error('Failed to save transaction activity metadata')
    }
    // Refresh now instead of waiting on the worker's VTXO_UPDATE broadcast:
    // that message rides on the indexer subscription, and for a transaction
    // this wallet submitted itself it can arrive late or not at all, leaving
    // the balance and the history a payment behind until a manual refresh.
    // The worker persists the spent inputs and the change VTXO before it hands
    // back the txid, so its cache is already current — and the metadata saved
    // just above is what the refreshed history grafts onto this row.
    reloadWallet().catch(() => console.error('Failed to refresh wallet after payment'))
    if (skipSave) return setAfterPayment('skipped')
    if (paymentWallet.current) setAfterPayment('accepted')
    if (!saveAsContact) setSendDone(true)
    const saved = await rememberSentDestination(sendInfo, Date.now(), contactSession?.signal)
    if (!saveAsContact || !stillCurrent()) return
    if (!saved && !contactForAddress(saveAsContact.address)) return setAfterPayment('unsaved')
    if (saved) void backUpSavedContact()
    setSendDone(true)
  }

  const retryContact = async () => {
    if (!saveAsContact || afterPayment !== 'unsaved' || !stillCurrent()) return
    setAfterPayment('retrying')
    const saved = await saveNewContact(saveAsContact.address, saveAsContact.name, contactSession?.signal)
    if (!stillCurrent()) return
    if (saved) void backUpSavedContact()
    if (saved || contactForAddress(saveAsContact.address)) replace(Pages.SendSuccess, Pages.Wallet)
    else setAfterPayment('unsaved')
  }

  /** Unlike {@link handleTxid} a missing txid is not an error: the solver rail
   *  commits by funding. The fee comes off the QUOTE, not the screen — a rail
   *  may charge less than was displayed.
   *
   *  No fallback key: the store and every row builder are keyed BY the funding
   *  txid, so anything else would never be looked up. What made this miss was
   *  WHEN it ran — on the terminal outcome, minutes after the user had gone. */
  const handleSent = (txid: string | undefined, total: number, fee: number, railId: string, swapId?: string) => {
    if (!stillCurrent()) return
    if (
      railId === ONCHAIN_SWAP_RAIL &&
      appIntent?.status === 'send' &&
      appIntent.callback &&
      sendInfo.recipient === appIntent.request &&
      !appIntent.committedOnchain
    ) {
      setAppIntent({ ...appIntent, committedOnchain: { swapId, fundingTxid: txid } })
    }
    setSendInfo({ ...sendInfo, total, txid, railId, swapId })
    void recordPayment(txid, fee)
  }

  const handleExitComplete = () => {
    if (paid) {
      if (stillCurrent()) replace(Pages.SendSuccess, Pages.Wallet)
      return
    }
    if (error) return setSending(false)
    navigate(Pages.SendSuccess)
  }

  const handleError = (err: any) => {
    consoleError(err, 'error sending payment')
    setError(extractError(err))
    setSendDone(true)
  }

  /** Fund the covenant, then return; both swap rails end here. Funding IS
   *  acceptance, so waiting for the TERMINAL outcome only made the user watch
   *  the counterparty's pipeline — the swaps provider observes that and
   *  outlives this screen. An on-chain send must still claim its L1 HTLC, which
   *  is why the success copy says "on the way" for both rails. The invoice is
   *  re-checked because the quote came from the previous screen. */
  const payLightning = async (quote: RouteQuote, shownInvoice: string) => {
    if (!quoteIsForThisInvoice(quote, shownInvoice)) return handleError(t('send.quoteForDifferentInvoice'))
    const result = await fundedResult(await quote.send())
    handleSent(result?.txid, quote.total, quote.fee, quote.railId, result?.swapId)
  }

  /** The quote came from the previous screen, so it is held to what this one shows. */
  const payLnurl = async (quote: RouteQuote, target: string) => {
    const lnurlMeta = lnurlQuoteMeta(quote)
    if (lnurlMeta?.target !== target || quote.amount !== satoshis)
      return handleError(t('send.quoteForDifferentPayment'))
    const ownsReceipt = sendInfo.contactRequest ? paymentWallet.current?.ownsReceipt : undefined
    const handle = await quote.send()
    recordLnurlSend(handle, quote, target, ownsReceipt)
    const result = await fundedResult(handle)
    const txid = !ownsReceipt || ownsReceipt() ? result?.txid : undefined
    // A rail whose destination cannot identify the payment supplies no verify
    // URL, and absence is "no answer available" rather than a failure.
    if (txid && lnurlMeta.verify)
      watchLnurlConfirmation(
        txid,
        lnurlMeta.verify,
        lnurlMeta.verifyBatch,
        lnurlSends().find((sent) => sent.txid === txid)?.createdAt,
        lnurlMeta.expect,
      )
    if (!sendInfo.contactRequest || reviewing.current === sendInfo)
      handleSent(txid, quote.total, quote.fee, quote.railId)
    return txid
  }

  /** One rail and no counterparty; routed so every branch here has one shape. */
  const payAssets = async (arkAddress: string, assets: NonNullable<typeof sendInfo.assets>) => {
    const router = await sendRouter({ assets })
    const options = await router.options({ raw: arkAddress })
    const route = options.find((option) => option.railId === ASSET_RAIL)
    if (!route) throw new Error('No route for this payment')
    const quote = await route.quote()
    const result = await (await quote.send()).settled()
    handleTxid(result.txid ?? '')
  }

  /** Pay an L1 address through the router. The request is built from `address` —
   *  what THIS screen is showing — at the moment of the spend, so no carried
   *  quote exists to go stale. A rail that cannot quote is skipped. */
  const payOnchain = async (address: string, shown: DetailsProps): Promise<void> => {
    const router = await sendRouter({ outputFee: calcOnchainOutputFee, intentFee })
    // Receiver-exact: `details` shows what arrives.
    const options = await router.options({ raw: address, amount: shown.satoshis! })
    let repriced: RouteQuote | undefined
    let insufficient = false
    let otherwiseRefused = false

    for (const option of options) {
      let quote
      try {
        quote = await option.quote()
      } catch (err) {
        consoleError(err, `${ONCHAIN_ROUTE_LOG} ${option.railId} could not quote`)
        if (err instanceof InsufficientFundsError) insufficient = true
        else otherwiseRefused = true
        continue
      }
      if (!quoteIsForThisSend(quote, shown, address)) {
        if (quoteIsForThisSend({ ...quote, total: shown.total ?? 0 }, shown, address)) repriced ??= quote
        else otherwiseRefused = true
        consoleLog(
          `${ONCHAIN_ROUTE_LOG} ${option.railId} refused: quote pays ${quote.amount} for ${quote.total}, ` +
            `screen shows ${shown.satoshis} for ${shown.total} to ${shown.destination}`,
        )
        continue
      }
      consoleLog(`${ONCHAIN_ROUTE_LOG} paying via ${option.railId}`)
      // Deliberately NOT caught, and the funding is why: this reaches
      // `ServiceWorkerWallet.send`, whose worker submits the Ark tx and only
      // then replies (#949), so a rejection here can mean a covenant that IS
      // funded. Trying the exit rail next would pay the recipient twice.
      const result = await fundedResult(await quote.send())
      return handleSent(result?.txid, quote.total, quote.fee, option.railId, result?.swapId)
    }
    if (repriced) return askToSignAgain(repriced)
    if (insufficient && !otherwiseRefused) throw new Error(t('send.insufficientFunds'))
    throw new Error('No route for this payment')
  }

  /** A rail that now costs more is shown, never paid: the new total needs its own tap. */
  const askToSignAgain = ({ fee, total }: Pick<RouteQuote, 'fee' | 'total'>) => {
    setDetails((prev) => (prev ? { ...prev, fees: fee, total } : prev))
    setNotice(t('send.feeChanged'))
    offerToSign(total)
    setSending(false)
  }

  const handleContinue = async () => {
    if (!details || !svcWallet || sending || paid || pricing || operatorError) return
    if (!isAssetSend && (!details.total || !details.satoshis)) return
    if (isAssetSend && !arkAddress) {
      setError(t('send.assetsOnlyToArkade'))
      return
    }

    setNotice('')
    setSending(true)

    try {
      const mode = sendInfo.contactRequest ? 'exclusive' : 'shared'
      await withSendLock(
        mode,
        () => submit(details, svcWallet),
        (reason) => {
          setNotice(reason === 'busy' ? t('send.paymentInProgress') : t('requests.unavailable'))
          setSending(false)
        },
      )
    } catch (error) {
      handleError(error)
    }
  }

  const submit = async (details: Review, wallet: NonNullable<typeof svcWallet>) => {
    const request = sendInfo.contactRequest
    if (request || saveAsContact) {
      const owner = readWalletFromStorage()?.pubkey
      const current = await trackContactPayment()
      if (!current && request) {
        setNotice(t('requests.historyUnavailable'))
        return setSending(false)
      }
      const ownsReceipt = () =>
        owner === readWalletFromStorage()?.pubkey && (current ? current() : sameContactGeneration(null))
      paymentWallet.current = {
        canSave: false,
        ownsReceipt,
        isCurrent: () => !contactSession?.signal.aborted && ownsReceipt(),
      }
      if (!stillCurrent()) return
      paymentWallet.current.canSave = Boolean(current)
    }
    if (request) {
      try {
        if (
          !contactSession ||
          contactSession.network !== operatorInfo.network ||
          appIntent ||
          isAssetSend ||
          address ||
          invoice ||
          request.from.address !== details.destination ||
          request.amount !== details.satoshis ||
          request.amount !== satoshis
        )
          throw new RequestUnavailableError()
        if (isContactAddress(request.from.address)) {
          if (
            !pendingLnSend ||
            arkAddress ||
            !lnUrl ||
            request.from.address !== lnUrl ||
            sendInfo.recipient !== lnUrl ||
            !isContactAddress(request.to.address) ||
            !vtxoTxsAllowed()
          )
            throw new RequestUnavailableError()
          const arkade = pendingLnSend.railId === LNURL_ARKADE_RAIL
          const valid = () =>
            reviewing.current === sendInfo &&
            paymentWallet.current?.isCurrent() === true &&
            (!arkade || (pendingLnSend.validUntil === requestDeadline(request) && pendingLnSend.fee === 0)) &&
            matchesRequestQuote(pendingLnSend, details, lnUrl)
          if (!valid()) throw new RequestUnavailableError()
          return await payLnurlRequest(
            request,
            contactSession,
            () => payLnurl(pendingLnSend, lnUrl),
            valid,
            arkade ? { wallet, limits: operatorInfo } : undefined,
          )
        }
        if (lnUrl || pendingLnSend || request.from.address !== arkAddress || request.amount !== details.total)
          throw new RequestUnavailableError()
        const txid = await payRequest(request, contactSession, wallet, operatorInfo)
        if (!txid) {
          if (stillCurrent()) handleError(t('requests.submitted'))
          return
        }
        return handleTxid(txid)
      } catch (error) {
        const state = decision(request)
        if (state === 'historyUnavailable' || error instanceof RequestHistoryError) {
          setNotice(t('requests.historyUnavailable'))
          return setSending(false)
        }
        if (error instanceof RequestChangeError) return handleError(t('requests.change'))
        if (error instanceof RequestUnavailableError) return handleError(t(error.reason))
        return handleError(state === 'submitted' ? t('requests.submitted') : error)
      }
    }

    if (isAssetSend && arkAddress) {
      if (!sendInfo.assets || sendInfo.assets.length === 0) return handleError('Missing assets list')
      return payAssets(arkAddress, sendInfo.assets)
    } else if (lnurlRoute && details.destination === lnUrl) {
      return payLnurl(pendingLnSend!, lnUrl!)
    } else if (lnurlRoute && !address) {
      return handleError(t('send.sendingOffchainNotAllowed'))
    } else if (arkAddress) {
      if (!details.total) return handleError(t('send.missingTotalAmount'))
      return sendOffChain(wallet, details.total, arkAddress).then(handleTxid)
    } else if (invoice && pendingLnSend) {
      // RFQ Lightning send. The address the rail funds is the wallet's OWN
      // derivation of the lockup covenant (the client refuses a mismatched
      // quote), so funding it IS the acceptance — no further message exists.
      return payLightning(pendingLnSend, invoice)
    } else if (address) {
      if (!details.total) return handleError(t('send.missingTotalAmount'))
      if (!details.satoshis) return handleError(t('send.missingSatoshisAmount'))
      // Blanked by the limit, not by routing: every rail fails `quoteIsForThisSend`.
      if (!details.destination) return handleError('On-chain sends are not permitted on this account')
      return payOnchain(address, details)
    }
  }

  if (afterPayment && afterPayment !== 'accepted') {
    const changed = afterPayment === 'walletChanged'
    const retrying = afterPayment === 'retrying'
    const skipped = afterPayment === 'skipped'
    return (
      <>
        <Header text={changed ? t('send.title') : t('transaction.success')} />
        <Content>
          <Padded>
            <div role='status'>
              <Text centered wrap>
                {changed
                  ? t('requests.walletChanged')
                  : skipped
                    ? t('send.contactSaveUnavailable')
                    : t('send.contactNotSaved')}
              </Text>
            </div>
          </Padded>
        </Content>
        <ButtonsOnBottom>
          {changed ? (
            <Button label={t('requests.done')} onClick={() => navigate(Pages.Wallet)} />
          ) : (
            <>
              {!skipped && <Button label={t('send.retryContact')} onClick={retryContact} loading={retrying} />}
              <Button
                label={t('common.continue')}
                secondary={!skipped}
                disabled={retrying}
                onClick={handleExitComplete}
              />
            </>
          )}
        </ButtonsOnBottom>
      </>
    )
  }

  return (
    <>
      <Header text={t('send.signTransaction')} back={!sending || !(saveAsContact || sendInfo.contactRequest)} />
      <Content>
        {sending ? (
          <LoadingLogo
            text={
              lnurlRoute && details?.destination === lnUrl
                ? details?.direction || 'Paying'
                : details?.destination === invoice
                  ? t('send.payingToLightning')
                  : details?.destination === arkAddress
                    ? t('send.payingInsideArkade')
                    : t('send.payingToMainnet')
            }
            done={sendDone}
            exitMode='fly-up'
            onExitComplete={handleExitComplete}
          />
        ) : (
          <Padded>
            <FlexCol>
              <div role='status'>
                <ErrorMessage
                  error={Boolean(operatorError || error || notice)}
                  text={operatorError || error || notice}
                />
              </div>
              {details && amountDisplay ? (
                <TransactionAmountSummary amount={amountDisplay} label={t('send.amountToSend')} />
              ) : null}
              <Details
                details={
                  details ? { ...details, amountDisplay, total: isAssetSend ? undefined : details.total } : undefined
                }
              />
            </FlexCol>
          </Padded>
        )}
      </Content>
      <ButtonsOnBottom>
        {sending ? null : (
          <Button onClick={handleContinue} label={buttonLabel} disabled={Boolean(operatorError || error) || pricing} />
        )}
      </ButtonsOnBottom>
    </>
  )
}
