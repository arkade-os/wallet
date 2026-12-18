// https://github.com/bitcoin/bips/blob/master/bip-0021.mediawiki
// bitcoin:<address>[?amount=<amount>][?label=<label>][?message=<message>]

import { fromSatoshis, prettyNumber, toSatoshis } from './format'
import { isValidArkAddress } from '@arkade-os/sdk'
import { isValidLnUrl } from '@arkade-os/lnurl-client'
import { atomicToUnits } from './assets'

import { decodeTaxiParams, encodeTaxiParams, type TaxiParams } from '@arkade-taxi/client/wallet'
export type { Bip21Taxi, TaxiParams } from '@arkade-taxi/client/wallet'

export interface Bip21Decoded {
  address?: string
  arkAddress?: string
  satoshis?: number
  /** Raw amount in asset units when assetId is present (not converted to satoshis) */
  assetAmount?: string
  invoice?: string
  lnUrl?: string
  assetId?: string
  taxi?: TaxiParams
}

/** decode a bip21 uri */
export const decodeBip21 = (uri: string): Bip21Decoded => {
  const result: Bip21Decoded = {
    address: undefined,
    satoshis: undefined,
    invoice: undefined,
    lnUrl: undefined,
    assetId: undefined,
    assetAmount: undefined,
    arkAddress: undefined,
    taxi: undefined,
  }

  const bip21Url = uri.trim()

  if (!bip21Url.toLowerCase().startsWith('bitcoin:')) {
    throw new Error('Invalid BIP21 URI')
  }

  // remove 'bitcoin:' prefix
  const urlWithoutPrefix = bip21Url.slice(8)

  // split address and query parameters
  const [address, queryString] = urlWithoutPrefix.split('?')

  if (address) result.address = address

  if (queryString) {
    const params = new URLSearchParams(queryString)

    // BIP21 query keys are case-insensitive — match them regardless of case
    // (e.g. 'ark', 'ARK', 'Ark'), so QR codes and mixed-case URIs all parse.
    const getParam = (name: string): string | null => {
      for (const [key, value] of params) {
        if (key.toLowerCase() === name) return value
      }
      return null
    }

    const arkAddress = getParam('ark')
    if (arkAddress && isValidArkAddress(arkAddress)) result.arkAddress = arkAddress

    const assetId = getParam('assetid')
    if (assetId) result.assetId = assetId

    const amountParam = getParam('amount')
    if (amountParam != null) {
      if (result.assetId != null) {
        if (!amountParam.match(/^\d+(\.\d+)?$/)) throw new Error('Invalid asset amount')
        result.assetAmount = amountParam
      } else {
        const amount = Number(amountParam)
        if (isNaN(amount) || amount < 0 || !isFinite(amount)) throw new Error('Invalid amount')
        result.satoshis = toSatoshis(Number(amount))
      }
    }

    const lightning = getParam('lightning')
    if (lightning) {
      // Not BIP321 (BOLT11 only), but encodeBitcoinLink emits addresses here; isValidLnUrl takes user@domain. No '@' in bech32.
      if (lightning.includes('@')) {
        if (isValidLnUrl(lightning)) result.lnUrl = lightning
      } else if (lightning.toLowerCase().startsWith('lnurl')) {
        result.lnUrl = lightning
      } else if (lightning.toLowerCase().startsWith('ln')) {
        result.invoice = lightning
      }
    }

    const taxi = decodeTaxiParams(params)
    const url = taxi?.url?.trim()
    // URLSearchParams reads '+' as a space: padded, a URL names a known Taxi again; a claim key ends its URL at a space.
    result.taxi = taxi && url !== undefined ? (/\s/.test(url) ? undefined : { ...taxi, url }) : taxi
  }

  return result
}

export const encodeBip21 = (address: string, arkAddress: string, invoice: string, sats: number, lnurl?: string) => {
  const bip21 =
    `bitcoin:${address}?` +
    (arkAddress ? `ark=${arkAddress}&` : '') +
    (invoice ? `lightning=${invoice}&` : lnurl ? `lightning=${lnurl}&` : '') +
    // useGrouping=false: BIP21 amounts must be plain decimals, never '1,000'
    (sats ? `amount=${prettyNumber(fromSatoshis(sats), 8, false)}` : '')
  return bip21.endsWith('&') || bip21.endsWith('?') ? bip21.slice(0, -1) : bip21
}

// Escapes only what would end or split a query value: a server-supplied Lightning address must not add amount=.
const queryValue = (value: string) => value.replace(/[%&=#+?\s]/g, encodeURIComponent)

// BIP21 amount= only sizes on-chain and Arkade parts; an invoice already carries its own.
export const encodeBitcoinLink = ({
  address = '',
  ark = '',
  lightning = '',
  sats = 0,
  taxi,
}: {
  address?: string
  ark?: string
  lightning?: string
  sats?: number
  taxi?: TaxiParams
}): string => {
  const params = [
    ark ? `ark=${queryValue(ark)}` : '',
    lightning ? `lightning=${queryValue(lightning)}` : '',
    sats && (address || ark) ? `amount=${prettyNumber(fromSatoshis(sats), 8, false)}` : '',
  ].filter(Boolean)
  // A Taxi delivers to the Arkade address, so it rides only beside ark=.
  const taxiParams = ark ? encodeTaxiParams(taxi) : ''
  return `bitcoin:${address}${params.length ? `?${params.join('&')}` : ''}${taxiParams}`
}

export const encodeBip21Asset = (
  arkAddress: string,
  assetId: string,
  cents: bigint,
  decimals?: number,
  taxi?: TaxiParams,
) => `bitcoin:?ark=${arkAddress}&assetid=${assetId}&amount=${atomicToUnits(cents, decimals)}${encodeTaxiParams(taxi)}`

export const isBip21 = (data: string): boolean => {
  try {
    decodeBip21(data)
    return true
  } catch {
    return false
  }
}
