import { useContext, useEffect, useState } from 'react'
import AssetCard from '../../../components/AssetCard'
import Button from '../../../components/Button'
import ErrorMessage from '../../../components/Error'
import FlexCol from '../../../components/FlexCol'
import Text from '../../../components/Text'
import { accountAssetLabel, rawAssetPresentation, verifiedDesignatedCurrency } from '../../../lib/accountAssets'
import { prettyCurrencyAssetAmount, prettyNumber } from '../../../lib/format'
import { truncatedAssetId } from '../../../lib/assets'
import { getLocale } from '../../../lib/language'
import { consoleError } from '../../../lib/logs'
import { deliveredAssetId, receiverFareOf, type ClaimPlan, type ReceiverClaim } from '../../../lib/receiverClaims'
import { OperatorContext } from '../../../providers/operator'
import { useTranslation, type LanguageContextProps } from '../../../providers/language'
import { WalletContext } from '../../../providers/wallet'
import type { AssetDetails } from '@arkade-os/sdk'

interface ClaimSheetProps {
  claim: ReceiverClaim
  plan?: ClaimPlan
  claiming?: boolean
  /** A claim was attempted and failed; this page cannot attempt it again. */
  spent?: boolean
  error?: string
  onClaim?: () => void
  onDismiss?: () => void
}

const sats = (value: bigint, t: LanguageContextProps['t']) => `${prettyNumber(Number(value))} ${t('common.sats')}`

const planLine = (
  plan: ClaimPlan,
  units: (value: bigint) => string,
  isAsset: boolean,
  t: LanguageContextProps['t'],
): string => {
  if (plan.kind === 'purchase') return t('receive.claimNoSatsNeeded')
  if (plan.kind === 'recycle') {
    const change = plan.mergedSats - BigInt(plan.coin.value)
    const balance =
      change === 0n
        ? t('receive.claimBalanceUnchanged')
        : change > 0n
          ? t('receive.claimBalanceIncreases', { amount: sats(change, t) })
          : t('receive.claimBalanceDecreases', { amount: sats(-change, t) })
    if (isAsset && 'deliveredUnits' in plan) {
      return t('receive.claimRetainedAsset', { amount: units(plan.deliveredUnits), balance })
    }
    return balance
  }
  return plan.reason === 'fare-exceeds-delivery'
    ? t('receive.claimFareExceedsDelivery')
    : t('receive.claimNeedsCoin', { amount: sats(plan.neededSats, t) })
}

/** What claiming a Taxi delivery costs the receiver, shown before he signs anything. */
export default function ClaimSheet({ claim, plan, claiming, spent, error, onClaim, onDismiss }: ClaimSheetProps) {
  const { language, t } = useTranslation()
  const { assetMetadataCache, svcWallet, setCacheEntry, isVerifiedAsset } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)
  const assetId = deliveredAssetId(claim)
  const [loadedAsset, setLoadedAsset] = useState<{ id: string; details: AssetDetails }>()
  useEffect(() => {
    if (!assetId || assetMetadataCache.get(assetId)?.metadata || !svcWallet?.assetManager) return
    let cancelled = false
    svcWallet.assetManager
      .getAssetDetails(assetId)
      .then((details) => {
        if (!cancelled && details) setLoadedAsset({ id: assetId, details: setCacheEntry(assetId, details) })
      })
      .catch((err) => consoleError(err, 'error fetching Taxi delivery asset details'))
    return () => {
      cancelled = true
    }
  }, [assetId, svcWallet])

  const descriptor = claim.claim
  const fare = receiverFareOf(claim)
  if (!descriptor) return null

  const metadata =
    (assetId && assetMetadataCache.get(assetId)?.metadata) ||
    (loadedAsset?.id === assetId ? loadedAsset?.details.metadata : undefined)
  const hasDecimals =
    metadata?.decimals !== undefined &&
    Number.isInteger(metadata.decimals) &&
    metadata.decimals >= 0 &&
    metadata.decimals <= 18
  const decimals = hasDecimals ? metadata!.decimals! : 0
  const purchase = descriptor.params.claimMode === 'purchase' || Boolean(assetId && plan?.kind === 'purchase')
  const presentation = rawAssetPresentation(metadata, assetId ? truncatedAssetId(assetId) : 'Asset')
  const designatedCurrency = verifiedDesignatedCurrency(operatorInfo.network, assetId, isVerifiedAsset)
  const trustedTicker = assetId && hasDecimals && isVerifiedAsset(assetId) ? presentation.ticker : undefined
  const ticker = hasDecimals && assetId ? trustedTicker || truncatedAssetId(assetId) : t('receive.claimAtomicUnits')
  const units = (value: bigint) => `${prettyCurrencyAssetAmount(value, decimals, trustedTicker)} ${ticker}`
  const { kind, value } = descriptor.recoveryLocktime
  const locktime =
    kind === 'height'
      ? t('receive.claimBlock', { height: value })
      : new Date(Number(value) * 1000).toLocaleString(getLocale(language))
  const delivery = assetId
    ? units(BigInt(descriptor.assetUnits ?? 0))
    : sats(
        BigInt(descriptor.params.dust) + BigInt(descriptor.params.paymentSats ?? 0) - BigInt(descriptor.params.topup),
        t,
      )

  return (
    <FlexCol gap='1rem'>
      <Text big bold>
        {t('receive.claimTitle')}
      </Text>
      {assetId ? (
        <AssetCard
          assetId={assetId}
          balance={BigInt(descriptor.assetUnits ?? 0)}
          decimals={decimals}
          name={accountAssetLabel(designatedCurrency, { name: presentation.name, ticker: '' })}
          ticker={ticker}
          icon={presentation.icon}
          logoTicker={designatedCurrency}
        />
      ) : (
        <Text wrap>{t('receive.claimDeliveryReceived', { amount: delivery })}</Text>
      )}
      <Text wrap testId='claim-fare'>
        {!fare || fare.units === 0n
          ? purchase
            ? t('receive.claimFeePaidBySender')
            : t('receive.claimFeeFree')
          : fare.currency === 'sats'
            ? t('receive.claimFeeFromBalance', { amount: sats(fare.units, t) })
            : t('receive.claimFeeFromPayment', { amount: units(fare.units) })}
      </Text>
      {plan ? (
        <Text wrap small color='neutral-500' testId='claim-plan'>
          {planLine(plan, units, Boolean(assetId), t)}
        </Text>
      ) : null}
      {descriptor.unclaimedMode === 'reclaim' || descriptor.params.recoveryRecipient !== 'receiver' ? (
        <Text wrap small color='neutral-500' testId='unclaimed-note'>
          {descriptor.params.recoveryRecipient === 'receiver'
            ? t('receive.claimUnclaimedForReceiver', { locktime })
            : t('receive.claimUnclaimedForSender', { locktime })}
        </Text>
      ) : null}
      {error ? <ErrorMessage error text={error} /> : null}
      {spent ? (
        <Text wrap small testId='claim-spent'>
          {t('receive.claimSpent')}
        </Text>
      ) : null}
      <FlexCol gap='0.5rem'>
        <Button
          label={t('receive.claimAction')}
          onClick={() => onClaim?.()}
          disabled={!plan || plan.kind === 'wait-for-reclaim' || claiming || spent}
          loading={claiming}
        />
        <Button label={t('receive.claimNotNow')} onClick={() => onDismiss?.()} secondary />
      </FlexCol>
    </FlexCol>
  )
}
