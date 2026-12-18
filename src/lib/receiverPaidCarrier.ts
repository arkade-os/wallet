import { verifyReceiveQuote } from '@arkade-taxi/client'
import {
  receiverFareUnits,
  ruleFor,
  taxiClient,
  taxiAssetId,
  type Bip21Taxi,
  type TaxiInfo,
  type TaxiProbeContext,
  type LocktimeDomain,
} from '@arkade-taxi/client/wallet'
import type { ArkadeCarrierChoice } from '@arkade-os/swap'
export interface ReceiverPaidCarrier {
  choice: Omit<Extract<ArkadeCarrierChoice, { mode: 'recycleReceiver' }>, 'inputExpiryFloor'>
  inputExpiryFloor: { kind: LocktimeDomain; value: bigint }
}
export const receiverPaidCarrier = async (
  taxi: Bip21Taxi,
  info: TaxiInfo,
  ctx: TaxiProbeContext,
  payer: {
    senderKey: Uint8Array

    fundingExpiry: bigint

    minimum: bigint
  },
): Promise<ReceiverPaidCarrier> => {
  if (taxi.payer === 'sender') throw new Error('This request requires sender-covered delivery')
  const { senderKey } = payer
  const assetId = taxiAssetId(ctx.assetId)
  // A request names no fare: ask for the free one, the only one the verification below accepts.
  const fareId =
    taxi.fareId ??
    ruleFor(info, ctx.assetId)?.fares.find((f) => f.currency === 'sats' && receiverFareUnits(f, ctx.dust) === 0n)?.id
  const fare = fareId ? { fareId } : {}
  const fundingExpiry = { kind: ctx.locktimeDomain, value: payer.fundingExpiry }
  const minimum = { kind: ctx.locktimeDomain, value: payer.minimum }
  const quote = await taxiClient(taxi.url, ctx.fetch).requestReceiveQuote({
    receiverAddress: ctx.receiverAddress,
    senderKey,
    assetId,
    payer: 'receiver',
    fundingExpiry,
    ...fare,
  })
  const verified = verifyReceiveQuote({
    quote,
    info,
    trustedServerKey: ctx.serverKey,
    dust: ctx.dust,
    vtxoMinAmount: ctx.vtxoMinAmount,
    hrp: ctx.hrp,
    expect: {
      receiverAddress: ctx.receiverAddress,
      senderKey,
      assetId,
      payer: 'receiver',
      fundingExpiry,
      ...fare,
      maxServiceFareSats: 0n,
      minRecoveryLocktime: minimum,
      minInputExpiryFloor: minimum,
    },
  })
  const { quoteId, receiveAddress, assetId: sdkAssetId, physicalSats, loanSats, expiresAt } = verified.descriptor
  const floor = verified.quote.inputExpiryFloor
  return {
    choice: {
      mode: 'recycleReceiver',
      quote: {
        quoteId,
        receiveAddress,
        senderKey: verified.descriptor.senderKey,
        assetId: sdkAssetId,
        physicalSats,
        loanSats,
        expiresAt,
      },
      taxi: { url: taxi.url, operatorKey: info.operatorKey },
    },
    inputExpiryFloor: { kind: floor.kind, value: BigInt(floor.value) },
  }
}
