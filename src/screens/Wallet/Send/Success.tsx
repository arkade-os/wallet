import { useContext, useEffect, useRef } from 'react'
import { FlowContext } from '../../../providers/flow'
import { NotificationsContext } from '../../../providers/notifications'
import { NavigationContext, Pages } from '../../../providers/navigation'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import FlexCol from '../../../components/FlexCol'
import Padded from '../../../components/Padded'
import Text from '../../../components/Text'
import WalletSuccessSplash from '../../../components/WalletSuccessSplash'
import SuccessIcon from '../../../icons/Success'
import { prettyAmount, prettyCurrencyAssetAmount, prettyFiatAmount } from '../../../lib/format'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { WalletContext } from '../../../providers/wallet'
import AssetCard from '../../../components/AssetCard'
import { accountAssetLabel, rawAssetPresentation, verifiedDesignatedCurrency } from '../../../lib/accountAssets'
import {
  appSendNeedsDriver,
  ASSET_SWAP_PAYMENT_RAIL,
  LIGHTNING_RAIL,
  LNURL_ARKADE_RAIL,
  LNURL_LIGHTNING_RAIL,
  ONCHAIN_SWAP_RAIL,
  onchainSendNeedsDriver,
  paymentEndedWithoutDelivery,
  paymentWasDelivered,
  trackedAppSwapPayment,
  trackedSwapPayment,
  WALLET_EXIT_RAIL,
} from '../../../lib/sendRouter'
import { SwapsContext } from '../../../providers/swaps'
import { OperatorContext } from '../../../providers/operator'
import { useTranslation } from '../../../providers/language'
import { appIntentHandoff, callbackHost, redirectToCallback } from '../../../lib/appIntent'
import PaymentReceipt from './PaymentReceipt'

export default function SendSuccess() {
  const { config, useFiat } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const { appIntent, sendInfo, setAppIntent } = useContext(FlowContext)
  const { notifyPaymentSent } = useContext(NotificationsContext)
  const { assetMetadataCache, isVerifiedAsset } = useContext(WalletContext)
  const { navigate } = useContext(NavigationContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { t } = useTranslation()
  const { outcomeOf } = useContext(SwapsContext)
  const handedOff = useRef(false)
  const notified = useRef(false)
  const needsDriver = onchainSendNeedsDriver(sendInfo, outcomeOf)
  const appNeedsDriver = appSendNeedsDriver(appIntent, sendInfo, outcomeOf)
  const tracked = trackedSwapPayment(sendInfo)
  const outcome = tracked && outcomeOf(tracked.swapId)
  const delivered = Boolean(tracked && paymentWasDelivered(tracked.railId, outcome))
  const committedSwap = appIntent?.status === 'send' ? appIntent.committedSwap : undefined
  const pendingWarning = t(
    committedSwap && committedSwap.railId !== ONCHAIN_SWAP_RAIL ? 'send.paymentProcessing' : 'send.pendingOnchain',
  )

  const isAssetSend = Boolean(sendInfo.assetPayment || sendInfo.account || sendInfo.assets?.length)
  const assetId = sendInfo.assetPayment?.assetId ?? sendInfo.account?.assetId ?? sendInfo.assets?.[0]?.assetId
  const assetMeta = assetId ? assetMetadataCache.get(assetId) : undefined
  const assetPresentation = sendInfo.account
    ? { name: sendInfo.account.ticker, ticker: sendInfo.account.ticker }
    : rawAssetPresentation(assetMeta?.metadata, t('send.unknownAsset'))
  const designatedCurrency = sendInfo.account
    ? undefined
    : verifiedDesignatedCurrency(operatorInfo.network, assetId, isVerifiedAsset)
  // name only — the ticker already rides with the balance on AssetCard's left column
  const assetName = accountAssetLabel(designatedCurrency, { name: assetPresentation.name, ticker: '' })
  const assetTicker = assetPresentation.ticker
  const assetIcon = assetPresentation.icon
  const assetAmountValue =
    sendInfo.assetPayment?.amount ?? sendInfo.account?.amount ?? sendInfo.assets?.[0]?.amount ?? 0n
  const assetDecimals = sendInfo.account?.decimals ?? assetMeta?.metadata?.decimals ?? 0

  const paymentConfirmed = !tracked || delivered
  useEffect(() => {
    if (!notified.current && sendInfo.total && paymentConfirmed) {
      notified.current = true
      notifyPaymentSent(sendInfo.total)
    }
  }, [notifyPaymentSent, paymentConfirmed, sendInfo.total])

  const totalSats = (tracked ? sendInfo.satoshis : undefined) ?? sendInfo.total ?? 0
  // currency formatting keys on the ticker string; a spoofed "USD" mint must
  // not earn it (account sends are designated, hence verified by id)
  const trustedTicker = sendInfo.account || (assetId && isVerifiedAsset(assetId)) ? assetTicker : undefined
  const displayAmount = isAssetSend
    ? `${prettyCurrencyAssetAmount(assetAmountValue, assetDecimals, trustedTicker)} ${assetTicker}`
    : useFiat
      ? prettyFiatAmount(toFiat(totalSats), config.currency, { bitcoinUnit: config.unit })
      : prettyAmount(totalSats)

  // Reached ON the funding now, so "sent" would be false as it is read: the
  // on-chain corridor still owes an L1 confirmation. An Arkade send does not.
  // Which rail paid decides that, not the destination's shape: the exit owes no
  // claim at all. An unknown rail keeps the cautious wording.
  const paidOutright = sendInfo.railId === WALLET_EXIT_RAIL || sendInfo.railId === LNURL_ARKADE_RAIL
  const lnurlSwap = sendInfo.railId === LNURL_LIGHTNING_RAIL
  const isOnchainSend =
    Boolean(sendInfo.address) && !sendInfo.arkAddress && !sendInfo.invoice && !paidOutright && !lnurlSwap
  const isSwapSend = Boolean(sendInfo.invoice) || lnurlSwap || isOnchainSend
  const returnHost = appIntent?.status === 'send' && appIntent.callback ? callbackHost(appIntent.callback) : ''
  const headline = isSwapSend ? t('send.paymentOnTheWay') : t('send.paymentSent')
  // Only on-chain, and not a hedge: THIS wallet holds the L1 claim key and the
  // drive spending it runs in the page, so a closed tab forfeits the fill.
  const detail =
    appNeedsDriver &&
    appIntent?.status === 'send' &&
    (committedSwap ?? appIntent.committedOnchain)?.swapId !== sendInfo.swapId
      ? pendingWarning
      : isOnchainSend && (!appIntent || needsDriver)
        ? t('send.onTheWayKeepOpen', { amount: displayAmount })
        : returnHost
          ? t('appIntent.sentReturn', { amount: displayAmount, host: returnHost })
          : isSwapSend
            ? t('send.onTheWay', { amount: displayAmount })
            : t('send.sentSuccessfully', { amount: displayAmount })

  const finish = () => {
    if (appNeedsDriver || (tracked && !delivered)) {
      const commitment = trackedAppSwapPayment(appIntent, sendInfo)
      if (
        appIntent?.status === 'send' &&
        (!appIntent.callback || (commitment && paymentEndedWithoutDelivery(outcomeOf(commitment.swapId))))
      ) {
        setAppIntent(undefined)
      }
      navigate(Pages.Wallet)
      return
    }
    if (handedOff.current) return
    handedOff.current = true
    const handoff = appIntentHandoff(appIntent, 'sent', sendInfo.txid)
    if (appIntent?.status === 'send') setAppIntent(undefined)
    if (handoff) {
      redirectToCallback(handoff.callback, handoff.params)
      return
    }
    navigate(Pages.Wallet)
  }

  if (tracked) {
    const onchain = tracked.railId === ONCHAIN_SWAP_RAIL
    const lnurlTarget =
      sendInfo.lnurlInvoice && sendInfo.lnurlInvoice.pr === sendInfo.invoice ? sendInfo.lnUrl : undefined
    const destination = onchain
      ? sendInfo.address
      : tracked.railId === ASSET_SWAP_PAYMENT_RAIL
        ? sendInfo.assetPayment?.address
        : lnurlTarget
    return (
      <PaymentReceipt
        amount={displayAmount}
        unverifiedAsset={isAssetSend ? trustedTicker === undefined : false}
        destination={destination}
        invoice={tracked.railId === LIGHTNING_RAIL && !destination ? sendInfo.invoice : undefined}
        onchain={onchain}
        delivered={delivered}
        outcome={outcome}
        offer={sendInfo.openOffer}
        network={operatorInfo.network}
        returnHost={appNeedsDriver ? '' : returnHost}
        onActivity={() => navigate(Pages.Activity)}
        onDone={finish}
      />
    )
  }

  if (isAssetSend && assetId) {
    return (
      <>
        <Header text={t('transaction.success')} />
        <Content>
          <Padded>
            <FlexCol gap='1.5rem' centered padding='1rem 0 0 0'>
              <SuccessIcon small />
              <Text centered big bold>
                {t('send.paymentSent')}!
              </Text>
              <AssetCard
                assetId={assetId}
                balance={assetAmountValue}
                exactAmount
                decimals={assetDecimals}
                icon={assetIcon}
                name={assetName}
                ticker={assetTicker}
                logoTicker={designatedCurrency}
              />
              <Text centered color='neutral-700' thin small wrap>
                {appNeedsDriver ? pendingWarning : t('send.sentSuccessfully', { amount: displayAmount })}
              </Text>
            </FlexCol>
          </Padded>
        </Content>
        <ButtonsOnBottom>
          <Button
            label={returnHost ? t('appIntent.returnTo', { host: returnHost }) : t('transaction.soundsGood')}
            onClick={finish}
          />
        </ButtonsOnBottom>
      </>
    )
  }

  return (
    <WalletSuccessSplash
      headline={headline}
      text={detail}
      ariaLabel={`${headline}. ${t('wallet.tapToGoHome')}`}
      onDone={finish}
    />
  )
}
