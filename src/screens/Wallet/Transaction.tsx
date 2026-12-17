import { useContext, useEffect, useState, useSyncExternalStore } from 'react'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Padded from '../../components/Padded'
import { WalletContext } from '../../providers/wallet'
import { FlowContext } from '../../providers/flow'
import { isBurn, isIssuance, prettyDate } from '../../lib/format'
import { defaultFee } from '../../lib/constants'
import ErrorMessage from '../../components/Error'
import { extractError } from '../../lib/error'
import Header from '../../components/Header'
import Content from '../../components/Content'
import Info from '../../components/Info'
import FlexCol from '../../components/FlexCol'
import WaitingForRound from '../../components/WaitingForRound'
import { sleep } from '../../lib/sleep'
import Text, { TextSecondary } from '../../components/Text'
import Details, { DetailsProps } from '../../components/Details'
import InputContainer from '../../components/InputContainer'
import SheetModal from '../../components/SheetModal'
import VtxosIcon from '../../icons/Vtxos'
import CheckMarkIcon from '../../icons/CheckMark'
import { OperatorContext } from '../../providers/operator'
import Reminder from '../../components/Reminder'
import { LimitsContext } from '../../providers/limits'
import { getInputsToSettle } from '../../lib/operator'
import SwapTransactionSummary from '../../components/SwapTransactionSummary'
import {
  carrierDetails,
  formatSwapAssetAmount,
  swapAmountBeforeFee,
  swapFeeAmount,
  swapPriceRateLabel,
  swapStatusLabel,
  type SwapStatus,
} from '../../lib/swapDisplay'
import { SwapsContext } from '../../providers/swaps'
import { hapticTap } from '../../lib/haptics'
import { useTransactionAmountDisplay } from '../../hooks/useTransactionAmountDisplay'
import { useCorridorSendReceipt } from '../../hooks/useCorridorSendReceipt'
import { lnurlSends, subscribeLnurlSends } from '../../lib/lnurlSends'
import TransactionAmountSummary from '../../components/TransactionAmountSummary'
import { ClientErrorCode, TaxiError } from '@arkade-taxi/client'
import { isFreeHeld } from '@arkade-taxi/client/wallet'
import { ReceiverClaimsContext } from '../../providers/receiverClaims'
import { claimKey } from '../../lib/receiverClaims'
import { PendingDirectTaxi, ReturnedDirectTaxi, checkTaxiPayment, getPendingDirectTaxi } from '../../lib/directTaxiSend'
import {
  heldFareText,
  isTaxiOnlyTx,
  taxiActivityKey,
  taxiActivityTxids,
  taxiActivityView,
  taxiCarrierRows,
  type TaxiTone,
} from '../../lib/taxiActivity'
import { pluralSats } from '../../lib/carrierActivity'
import { consoleError } from '../../lib/logs'
import { useTranslation } from '../../providers/language'
import { truncatedAssetId } from '../../lib/assets'
import { contactForAddress, readContacts, savableActivityAddress, saveContact } from '../../lib/contacts'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/alert-dialog'
import { BackupContext } from '@/providers/backup'

const TAXI_INFO_COLOR: Record<TaxiTone, string> = {
  pending: 'orange',
  failed: 'red',
  done: 'green',
  void: 'neutral-500',
}
const TAXI_MODE_KEY = {
  recycle: 'transaction.taxiModeRecycle',
  purchase: 'transaction.taxiModePurchase',
  sponsored: 'transaction.taxiModeSponsored',
} as const

export default function Transaction() {
  const { backupContacts } = useContext(BackupContext)
  const { utxoTxsAllowed, vtxoTxsAllowed } = useContext(LimitsContext)
  const { txInfo } = useContext(FlowContext)
  const { cancelSwap, recoverSwap, swaps } = useContext(SwapsContext)
  const { operatorInfo, calcBestMarketHour } = useContext(OperatorContext)
  const {
    assetMetadataCache,
    isVerifiedAsset,
    reloadWallet,
    txs,
    settlePreconfirmed,
    vtxos,
    vtxoManager,
    wallet,
    svcWallet,
  } = useContext(WalletContext)
  const { claimable, openClaim, held, collect } = useContext(ReceiverClaimsContext)
  const { language, t } = useTranslation()

  // By record key, not historyKey: the record survives its Taxi-only row giving way to the SDK row.
  const taxiKey = txInfo?.taxi && taxiActivityKey(txInfo.taxi)
  const taxi = txs.find((row) => row.taxi && taxiActivityKey(row.taxi) === taxiKey)?.taxi ?? txInfo?.taxi
  const [pendingTransfer, setPendingTransfer] = useState<string>()
  const [checkingTaxi, setCheckingTaxi] = useState(false)
  const taxiView =
    taxi &&
    taxiActivityView(taxi, {
      claimable: claimable.has(claimKey(taxi.taxiUrl, taxi.transferId)),
      pending: pendingTransfer === taxi.transferId,
    })
  const taxiSender = taxi?.role === 'sender'
  const heldKey = taxi && claimKey(taxi.taxiUrl, taxi.transferId)
  const heldView = heldKey ? held.get(heldKey) : undefined
  const heldOpen =
    heldView?.entry.owner === taxi?.role && heldView?.entry.state === 'held' && heldView.entry.collectable
  const canCollect = Boolean(heldOpen && heldView?.coin && !isFreeHeld(heldView.entry))

  useEffect(() => {
    if (!taxiSender || !svcWallet || checkingTaxi) return
    let active = true
    getPendingDirectTaxi(svcWallet, operatorInfo.network, operatorInfo.url)
      .then((payment) => {
        if (active) setPendingTransfer(payment?.record.transferId)
      })
      .catch((err) => consoleError(err, 'could not read the pending Taxi payment'))
    return () => {
      active = false
    }
  }, [taxiSender, svcWallet, operatorInfo.network, operatorInfo.url, checkingTaxi])

  const liveSwap = txInfo?.assetSwap?.fundingTxid
    ? swaps.find((swap) => swap.fundingTxid === txInfo.assetSwap?.fundingTxid)
    : undefined
  const liveSwapStatus: SwapStatus | undefined = liveSwap
    ? liveSwap.status === 'fulfilled'
      ? 'completed'
      : liveSwap.status === 'cancelled'
        ? 'cancelled'
        : liveSwap.status === 'recoverable'
          ? 'recoverable'
          : 'pending'
    : undefined
  const tx =
    txInfo && txInfo.assetSwap && liveSwap && liveSwapStatus
      ? {
          ...txInfo,
          preconfirmed: liveSwapStatus === 'pending',
          settled: liveSwapStatus === 'completed' || liveSwapStatus === 'cancelled',
          redeemTxid: liveSwap.spentTxid ?? txInfo.redeemTxid,
          assetSwap: {
            ...txInfo.assetSwap,
            status: liveSwapStatus,
            fillTxid: liveSwap.spentTxid,
          },
        }
      : txInfo
  const swapTx = tx?.type === 'swap'
  const amountDisplay = useTransactionAmountDisplay(tx)
  const corridorReceipt = useCorridorSendReceipt(tx)
  const issuanceTx = tx
    ? tx.assetAction === 'issued' || tx.assetAction === 'reissued' || (!tx.assetAction && isIssuance(tx))
    : false
  const burnTx = tx ? tx.assetAction === 'burned' || (!tx.assetAction && isBurn(tx)) : false
  const exitTx = tx?.type === 'exit'
  const boardingTx = Boolean(tx?.boardingTxid)
  const defaultButtonLabel = boardingTx ? t('transaction.completeBoarding') : t('transaction.settleTransaction')
  const boardingExitDelay = Number(operatorInfo?.boardingExitDelay || 0)
  const unconfirmedBoardingTx = boardingTx && !tx?.createdAt
  const expiredBoardingTx =
    !tx?.settled && boardingTx && tx?.createdAt && Date.now() / 1000 - tx?.createdAt > boardingExitDelay

  const [buttonLabel, setButtonLabel] = useState(defaultButtonLabel)
  const [amountAboveDust, setAmountAboveDust] = useState(false)
  const [duration, setDuration] = useState(0)
  const [error, setError] = useState('')
  const [hasInputsToSettle, setHasInputsToSettle] = useState(false)
  const [reminderIsOpen, setReminderIsOpen] = useState(false)
  const [settleSuccess, setSettleSuccess] = useState(false)
  const [settling, setSettling] = useState(false)
  const [startTime, setStartTime] = useState(0)
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)
  const [cancelFailed, setCancelFailed] = useState(false)
  const [cancellingSwap, setCancellingSwap] = useState(false)
  const [recoverConfirmOpen, setRecoverConfirmOpen] = useState(false)
  const [recoverFailed, setRecoverFailed] = useState(false)
  const [recoveringSwap, setRecoveringSwap] = useState(false)
  const [savedContact, setSavedContact] = useState(false)
  const [saveContactOpen, setSaveContactOpen] = useState(false)
  const [saveContactName, setSaveContactName] = useState('')
  const txid = tx?.boardingTxid || tx?.redeemTxid || tx?.roundTxid || ''
  const receiverConfirmed = useSyncExternalStore(
    subscribeLnurlSends,
    () => lnurlSends().find((s) => s.txid === txid)?.receiverConfirmed,
  )

  useEffect(() => {
    setButtonLabel(settling ? t('transaction.settling') : defaultButtonLabel)
  }, [settling, defaultButtonLabel])

  useEffect(() => {
    if (!tx) return
    const bestMarketHour = calcBestMarketHour(wallet.nextRollover)
    if (bestMarketHour) {
      setStartTime(Number(bestMarketHour.nextStartTime))
      setDuration(Number(bestMarketHour.duration))
    } else {
      setStartTime(wallet.nextRollover)
      setDuration(0)
    }
  }, [wallet.nextRollover])

  useEffect(() => {
    if (!operatorInfo || !svcWallet || !vtxoManager) return
    getInputsToSettle(svcWallet, vtxoManager, wallet.thresholdMs).then(({ inputs }) => {
      setHasInputsToSettle(inputs.length > 0)
      const totalAmount = inputs.reduce((a, v) => a + v.value, 0) || 0
      setAmountAboveDust(totalAmount > operatorInfo.dust)
    })
  }, [operatorInfo, vtxos, svcWallet, vtxoManager, wallet.thresholdMs])

  const handleSettle = async () => {
    setError('')
    setSettling(true)
    try {
      await settlePreconfirmed()
      await sleep(2000) // give time to read last message
      setSettleSuccess(true)
    } catch (err) {
      setError(extractError(err))
    }
    setSettling(false)
  }

  const handleCancelSwap = async () => {
    if (!liveSwap || cancellingSwap) return
    hapticTap()
    setCancelConfirmOpen(false)
    setCancelFailed(false)
    setError('')
    setCancellingSwap(true)
    try {
      await cancelSwap(liveSwap.id)
    } catch (err) {
      setError(extractError(err))
      setCancelFailed(true)
    } finally {
      setCancellingSwap(false)
    }
  }

  /** By `name` and `reason`, not `instanceof`: a refusal from the driving tab
   * crosses the channel as a plain Error carrying both. */
  const recoverErrorText = (err: unknown): string => {
    const { name, reason } = err as { name?: string; reason?: string }
    if (name === 'DriverTimedOut') return t('transaction.recoverInProgress')
    if (name === 'SwapDriveRefusedError') {
      if (reason === 'nothing-swept' || reason === 'unknown-swap') return t('transaction.recoverNothing')
      if (reason === 'no-recovery-support' || reason === 'readonly') return t('transaction.recoverUnsupported')
    }
    return extractError(err)
  }

  const handleRecoverSwap = async () => {
    if (!liveSwap || recoveringSwap) return
    hapticTap()
    setRecoverConfirmOpen(false)
    setRecoverFailed(false)
    setError('')
    setRecoveringSwap(true)
    try {
      // A recovered deposit is written `cancelled` and announced from there,
      // which also takes this screen off the recover branch.
      if (!(await recoverSwap(liveSwap.id))) {
        setError(t('transaction.recoverNotIncluded'))
        setRecoverFailed(true)
      }
    } catch (err) {
      setError(recoverErrorText(err))
      setRecoverFailed(true)
    } finally {
      setRecoveringSwap(false)
    }
  }

  if (!tx) return <></>

  // Only a reusable destination that is not already a contact earns the action;
  // an invoice or a Lightning-only send has nothing stable to name.
  const destinationAddress = tx.type === 'sent' && !tx.boardingTxid ? savableActivityAddress(tx) : undefined
  const destinationContact = contactForAddress(destinationAddress)
  const canSaveContact = Boolean(destinationAddress && !destinationContact && !savedContact)
  const contactBadge = destinationContact ? destinationContact.name?.trim() || t('contacts.badge') : undefined

  const handleSaveContact = () => {
    if (!destinationAddress) return
    if (!saveContact(destinationAddress, saveContactName)) return setError(t('contacts.saveFailed'))
    backupContacts(readContacts()).catch((err) => consoleError(err, 'failed to backup contacts'))
    setSavedContact(true)
    setSaveContactOpen(false)
    setSaveContactName('')
  }

  // Status booleans mirror the state machine; the translated `status` string is
  // display-only so control flow never depends on the active locale.
  const statusExpired = Boolean(expiredBoardingTx)
  const statusUnconfirmed = Boolean(unconfirmedBoardingTx)
  const statusPendingBoarding = Boolean(boardingTx && tx.preconfirmed)
  const statusSettled = Boolean(settleSuccess || tx.settled)
  const statusPreconfirmed = !statusExpired && !statusUnconfirmed && !statusPendingBoarding && !statusSettled

  const status = statusExpired
    ? t('transaction.expired')
    : statusUnconfirmed
      ? t('transaction.unconfirmed')
      : statusPendingBoarding
        ? t('transaction.pendingBoarding')
        : statusSettled
          ? t('transaction.settled')
          : t('transaction.preconfirmed')

  const taxiCheckError = (err: unknown): string => {
    if (err instanceof ReturnedDirectTaxi) return ''
    const cause = err instanceof PendingDirectTaxi ? err.cause : err
    return cause instanceof TaxiError && (cause.code === ClientErrorCode.Network || cause.code === ClientErrorCode.Http)
      ? t('transaction.taxiUnreachable')
      : extractError(cause)
  }

  const handleTaxiCheck = async () => {
    if (!taxi || checkingTaxi) return
    hapticTap()
    setError('')
    setCheckingTaxi(true)
    try {
      await checkTaxiPayment(taxi, svcWallet, operatorInfo.url)
    } catch (err) {
      setError(taxiCheckError(err))
    } finally {
      setCheckingTaxi(false)
    }
    reloadWallet().catch(consoleError)
  }

  const fees = tx.networkFee ?? (tx.type === 'sent' ? defaultFee : 0)
  // On asset transfers tx.amount is only the data carrier, not the asset value.
  // The asset-aware rows below replace the legacy Amount/Total rows.
  const assetTransfer = Boolean(tx.assets?.length)
  const summaryLabel =
    tx.assetAction === 'reissued'
      ? t('transaction.amountReissued')
      : issuanceTx
        ? t('transaction.amountIssued')
        : burnTx
          ? t('transaction.amountBurned')
          : exitTx
            ? t('transaction.amountExited')
            : tx.type === 'sent'
              ? t('transaction.amountSent')
              : t('transaction.amountReceived')
  const date = tx.createdAt
    ? prettyDate(tx.createdAt, language)
    : !unconfirmedBoardingTx
      ? t('common.unknown')
      : t('transaction.unconfirmed')
  const displayedAssets = amountDisplay?.raw.filter((amount) => amount.assetId) ?? []
  const assetIds = displayedAssets.map((amount) => ({
    assetId: amount.assetId!,
    label:
      displayedAssets.length === 1
        ? amount.unverified
          ? t('transaction.assetIdUnverified')
          : t('transaction.assetId')
        : amount.unverified
          ? t('transaction.assetIdTickerUnverified', { ticker: amount.ticker })
          : t('transaction.assetIdTicker', { ticker: amount.ticker }),
  }))
  const assetTotals = assetTransfer
    ? amountDisplay?.raw.map((amount) => ({
        ...amount,
        label:
          amountDisplay.raw.length === 1 ? t('common.total') : t('transaction.totalTicker', { ticker: amount.ticker }),
      }))
    : undefined
  const swapAssetIds = [
    tx.assetSwap?.fromAssetId && tx.assetSwap.fromAssetId !== 'btc'
      ? {
          assetId: tx.assetSwap.fromAssetId,
          label: isVerifiedAsset(tx.assetSwap.fromAssetId)
            ? t('transaction.fromAssetId')
            : t('transaction.fromAssetIdUnverified'),
        }
      : undefined,
    tx.assetSwap?.toAssetId && tx.assetSwap.toAssetId !== 'btc'
      ? {
          assetId: tx.assetSwap.toAssetId,
          label: isVerifiedAsset(tx.assetSwap.toAssetId)
            ? t('transaction.toAssetId')
            : t('transaction.toAssetIdUnverified'),
        }
      : undefined,
  ].filter((entry): entry is { assetId: string; label: string } => Boolean(entry))
  const swapReceived = swapTx ? formatSwapAssetAmount(tx, 'to') : undefined

  const taxiOnly = isTaxiOnlyTx(tx)
  const taxiUnsettled = taxiOnly && taxiView?.tone !== 'done'
  const taxiAssetMetadata = taxi?.assetId ? assetMetadataCache.get(taxi.assetId)?.metadata : undefined
  const taxiAsset = taxi?.assetId
    ? {
        decimals: taxiAssetMetadata?.decimals,
        ticker: isVerifiedAsset(taxi.assetId)
          ? (taxiAssetMetadata?.ticker ?? truncatedAssetId(taxi.assetId))
          : truncatedAssetId(taxi.assetId),
      }
    : undefined
  const carrier = taxi ? taxiCarrierRows(taxi, language, taxiAsset) : carrierDetails(tx.assetPayment, language)
  const taxiDetails = taxi
    ? {
        url: taxi.taxiUrl.replace(/^https?:\/\//, ''),
        transferId: taxi.transferId,
        mode: taxi.mode && t(TAXI_MODE_KEY[taxi.mode]),
        updated: prettyDate(taxi.updatedAt, language),
      }
    : undefined
  const relatedTxids = taxi ? taxiActivityTxids(taxi) : []
  const details: DetailsProps = swapTx
    ? {
        assetIds: swapAssetIds,
        assetTotals: swapReceived ? [{ ...swapReceived, label: t('transaction.totalReceived') }] : undefined,
        carrier,
        taxi: taxiDetails,
        relatedTxids,
        date,
        fees: 0,
        destination: tx.destination,
        fundedTxid: tx.assetSwap?.fundingTxid,
        priceRate: swapPriceRateLabel(tx),
        spendLabel: tx.assetSwap?.status === 'cancelled' ? t('transaction.cancelled') : t('transaction.completed'),
        spendTxid: tx.assetSwap?.fillTxid,
        status: swapStatusLabel(tx, t),
        swapFees: swapFeeAmount(tx),
        swapFrom: formatSwapAssetAmount(tx, 'from'),
        // restored swaps may lack feeBps (market card unreachable during the
        // scan): show the net received amount rather than dropping the row
        swapTo: swapAmountBeforeFee(tx) ?? swapReceived,
        wallet,
      }
    : {
        amountDisplay,
        assetIds,
        assetTotals: taxiUnsettled ? undefined : assetTotals,
        carrier,
        taxi: taxiDetails,
        relatedTxids,
        date,
        destination: tx.type === 'sent' && !boardingTx && !issuanceTx && !burnTx ? tx.destination : undefined,
        contactBadge,
        saveContactAction: canSaveContact
          ? {
              label: t('contacts.convert'),
              onClick: () => {
                setSaveContactName('')
                setError('')
                setSaveContactOpen(true)
              },
            }
          : undefined,
        fees,
        // Sends already carry their target as `destination`, saved at send time;
        // the resolver's address/rail is the only source for a receive.
        receivedAt: tx.type !== 'sent' ? tx.lnurl?.address : undefined,
        rail: tx.type !== 'sent' ? tx.lnurl?.rail : undefined,
        // An exit is the one row whose txid is genuinely onchain, so it links
        // to the block explorer rather than to Arkade's. Without the guard its
        // `redeemTxid` alone would class it offchain and send the link to the
        // vmempool explorer, which has never heard of the transaction.
        isOffchainTx: !tx.boardingTxid && !exitTx && (Boolean(tx.redeemTxid) || Boolean(tx.roundTxid)),
        // Details' fallback row only (amountDisplay owns the rendered rows):
        // gross, matching the hook's convention
        satoshis: assetTransfer || taxiUnsettled ? undefined : tx.amount,
        status: taxiOnly ? undefined : status,
        total: assetTransfer || taxiUnsettled ? undefined : tx.amount,
        // An ordinary payment PLUS swap facts, so it spreads here rather than
        // getting a third branch that would restate ten rows to add six.
        ...corridorReceipt,
        refundDeadline:
          corridorReceipt?.refundLocktime === undefined ? undefined : prettyDate(corridorReceipt.refundLocktime),
        txid: corridorReceipt ? undefined : txid,
        type: boardingTx ? 'Boarding' : undefined,
        wallet,
      }

  const swapFromIcon = tx.assetSwap?.fromAssetId
    ? assetMetadataCache.get(tx.assetSwap.fromAssetId)?.metadata?.icon
    : undefined
  const swapToIcon = tx.assetSwap?.toAssetId
    ? assetMetadataCache.get(tx.assetSwap.toAssetId)?.metadata?.icon
    : undefined
  const showCancelSwap = swapTx && liveSwap && (liveSwap.status === 'pending' || liveSwap.status === 'cancelling')
  const showRecoverSwap = swapTx && liveSwap?.status === 'recoverable'
  const visibleError = (cancelFailed && !showCancelSwap) || (recoverFailed && !showRecoverSwap) ? '' : error

  // Kept as an element, not an inline component: a new `<Body />` type on each
  // render would remount the whole subtree and make the save-contact sheet
  // close and reopen on every keystroke.
  const body = (
    <>
      <Content>
        <Padded>
          <FlexCol>
            <ErrorMessage error={Boolean(visibleError)} text={visibleError} />
            {expiredBoardingTx ? (
              <Info color='red' icon={<VtxosIcon />} title={t('transaction.expired')}>
                <Text wrap>{t('transaction.boardingExpired')}</Text>
              </Info>
            ) : unconfirmedBoardingTx ? (
              <Info color='orange' icon={<VtxosIcon />} title={t('transaction.unconfirmed')}>
                <Text wrap>{t('transaction.unconfirmedText')}</Text>
              </Info>
            ) : showRecoverSwap ? (
              <Info color='orange' icon={<VtxosIcon />} title={t('transaction.recoverable')}>
                <Text wrap>{t('transaction.recoverableText')}</Text>
              </Info>
            ) : tx.preconfirmed && tx.boardingTxid ? (
              <Info color='orange' icon={<VtxosIcon />} title={t('transaction.pendingBoarding')}>
                <Text wrap>{t('transaction.pendingBoardingText')}</Text>
              </Info>
            ) : null}
            {settleSuccess ? (
              <Info color='green' icon={<CheckMarkIcon small />} title={t('transaction.success')}>
                <TextSecondary>{t('transaction.settledSuccessfully')}</TextSecondary>
              </Info>
            ) : null}
            {taxiView ? (
              <Info color={TAXI_INFO_COLOR[taxiView.tone]} icon={<VtxosIcon />} title={t(taxiView.label)}>
                <Text wrap>{t(taxiView.explanation)}</Text>
                {taxi?.failureDetail ? <Text wrap>{taxi.failureDetail}</Text> : null}
                {taxi?.failureCode ? (
                  <TextSecondary>{t('transaction.taxiFailureCode', { code: taxi.failureCode })}</TextSecondary>
                ) : null}
                {heldOpen && heldView?.coin === false ? (
                  <TextSecondary>
                    {t('transaction.taxiCollectNeedsCoin', { amount: pluralSats(heldView.entry.neededSats, language) })}
                  </TextSecondary>
                ) : canCollect && heldView ? (
                  <TextSecondary>
                    {t('transaction.taxiCollectFare', { fare: heldFareText(heldView.entry, language, taxiAsset) })}
                  </TextSecondary>
                ) : null}
              </Info>
            ) : null}
            {swapTx && tx.assetSwap ? (
              <SwapTransactionSummary fromIcon={swapFromIcon} toIcon={swapToIcon} tx={tx} />
            ) : null}
            {receiverConfirmed === true ? (
              <Info color='green' icon={<CheckMarkIcon small />} title={t('transaction.receiverConfirmed')}>
                <TextSecondary>{t('transaction.receiverConfirmedText')}</TextSecondary>
              </Info>
            ) : receiverConfirmed === false ? (
              <Info color='orange' icon={<VtxosIcon />} title={t('transaction.receiverNotConfirmed')}>
                <TextSecondary>{t('transaction.receiverNotConfirmedText')}</TextSecondary>
              </Info>
            ) : null}
            {amountDisplay ? <TransactionAmountSummary amount={amountDisplay} label={summaryLabel} /> : null}
            <Details details={details} variant='receipt' />
          </FlexCol>
        </Padded>
      </Content>
      <SheetModal isOpen={saveContactOpen} onClose={() => setSaveContactOpen(false)}>
        <div className='contact-form'>
          <p className='settings-section-label'>{t('contacts.save')}</p>
          <ErrorMessage error={Boolean(error)} text={error} />
          <InputContainer label={t('contacts.name')}>
            <input
              id='save-contact-name'
              className='input'
              aria-label={t('contacts.name')}
              value={saveContactName}
              onChange={(e) => setSaveContactName(e.target.value)}
            />
          </InputContainer>
          <Button label={t('contacts.save')} onClick={handleSaveContact} />
          <Button label={t('common.cancel')} secondary onClick={() => setSaveContactOpen(false)} />
        </div>
      </SheetModal>
    </>
  )

  const showCompleteBoarding =
    statusPendingBoarding && utxoTxsAllowed() && vtxoTxsAllowed() && !settleSuccess && !settling

  // if server defines that UTXO transactions are not allowed,
  // don't allow settlement since it is a UTXO transaction.
  const showSettleButtons =
    statusPreconfirmed &&
    hasInputsToSettle &&
    utxoTxsAllowed() &&
    vtxoTxsAllowed() &&
    !unconfirmedBoardingTx &&
    !expiredBoardingTx &&
    amountAboveDust &&
    !settling

  const showSettleActions = showCompleteBoarding || showSettleButtons

  const Buttons = () =>
    canCollect && heldKey && heldView ? (
      <ButtonsOnBottom>
        <Button
          label={heldView.busy ? t('transaction.taxiCollecting') : t('transaction.taxiCollect')}
          disabled={heldView.busy}
          onClick={() => collect(heldKey, heldView.entry)}
        />
      </ButtonsOnBottom>
    ) : taxiView?.action === 'claim' ? (
      <ButtonsOnBottom>
        <Button
          label={t('transaction.taxiClaim')}
          onClick={() => taxi && openClaim(claimKey(taxi.taxiUrl, taxi.transferId))}
        />
      </ButtonsOnBottom>
    ) : taxiView?.action === 'check' ? (
      <ButtonsOnBottom>
        <Button
          label={checkingTaxi ? t('transaction.taxiChecking') : t('transaction.taxiCheckAgain')}
          disabled={checkingTaxi}
          onClick={handleTaxiCheck}
        />
      </ButtonsOnBottom>
    ) : showCancelSwap ? (
      <>
        <ButtonsOnBottom>
          <Button
            variant='destructive'
            label={
              cancellingSwap
                ? t('transaction.cancelling')
                : cancelFailed || liveSwap.status === 'cancelling'
                  ? t('transaction.retryCancel')
                  : t('transaction.cancelSwap')
            }
            disabled={cancellingSwap}
            onClick={() => setCancelConfirmOpen(true)}
          />
        </ButtonsOnBottom>
        <AlertDialog open={cancelConfirmOpen} onOpenChange={setCancelConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('transaction.cancelSwapTitle')}</AlertDialogTitle>
              <AlertDialogDescription>{t('transaction.cancelSwapBody')}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className='min-h-11'>{t('transaction.keepSwap')}</AlertDialogCancel>
              <AlertDialogAction className='min-h-11' variant='destructive' onClick={handleCancelSwap}>
                {t('transaction.cancelSwap')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    ) : showRecoverSwap ? (
      <>
        <ButtonsOnBottom>
          <Button
            label={
              recoveringSwap
                ? t('transaction.recovering')
                : recoverFailed
                  ? t('transaction.retryRecover')
                  : t('transaction.recoverSwap')
            }
            disabled={recoveringSwap}
            onClick={() => setRecoverConfirmOpen(true)}
          />
        </ButtonsOnBottom>
        <AlertDialog open={recoverConfirmOpen} onOpenChange={setRecoverConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('transaction.recoverSwapTitle')}</AlertDialogTitle>
              <AlertDialogDescription>{t('transaction.recoverSwapBody')}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className='min-h-11'>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction className='min-h-11' onClick={handleRecoverSwap}>
                {t('transaction.recoverSwap')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    ) : showSettleActions ? (
      <>
        <ButtonsOnBottom>
          <Button onClick={handleSettle} label={buttonLabel} disabled={settling} />
          <Button onClick={() => setReminderIsOpen(true)} label={t('transaction.addReminder')} secondary />
        </ButtonsOnBottom>
        <Reminder
          isOpen={reminderIsOpen}
          callback={() => setReminderIsOpen(false)}
          duration={duration}
          name={boardingTx ? t('transaction.completeBoarding') : t('transaction.settleTransaction')}
          startTime={startTime}
        />
      </>
    ) : null

  return (
    <>
      <Header text={t('wallet.transaction')} back />
      {settling ? <WaitingForRound settle /> : body}
      <Buttons />
    </>
  )
}
