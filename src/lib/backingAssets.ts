import {
  MAINNET_DEPIX_ASSET_ID,
  MAINNET_USDT_ASSET_ID,
  MUTINYNET_DEPIX_ASSET_ID,
  MUTINYNET_USDT_ASSET_ID,
} from './accountAssets'
import { prettyAssetAmount } from './assets'

/** How the backing asset came to exist. A wrap is issued by the bridge, not by
 * the underlying asset's issuer. */
export type BackingKind = 'issued' | 'wrap'

/** i18n key under `accounts.` for this profile's history. Each profile owns
 * its copy: a second wrap must not inherit the USDT paragraph. */
export type BackingDescriptionKey = 'backingDepix' | 'backingUsdt'

export interface BackingAssetProfile {
  /** Pinned asset ids. A lookalike ticker never matches. */
  assetIds: readonly string[]
  /** Account this asset denominates. */
  account: 'BRL' | 'USD'
  /** Name shown as who backs the account. */
  name: string
  ticker: string
  /** Who stands behind this representation of the asset. */
  issuer: string
  kind: BackingKind
  descriptionKey: BackingDescriptionKey
  docsUrl?: string
}

// ponytail: hand-pinned, same as the account designations in accountAssets.ts.
// USDT-CX is Typhoon's Arkade asset (https://docs.arkadewrap.com), backed by
// USDT on Ethereum. DePix is Eulen's real-pegged token.
const PROFILES: readonly BackingAssetProfile[] = [
  {
    assetIds: [MAINNET_DEPIX_ASSET_ID, MUTINYNET_DEPIX_ASSET_ID],
    account: 'BRL',
    name: 'DePix',
    ticker: 'DEPIX',
    issuer: 'Eulen',
    kind: 'issued',
    descriptionKey: 'backingDepix',
  },
  {
    assetIds: [MAINNET_USDT_ASSET_ID, MUTINYNET_USDT_ASSET_ID],
    account: 'USD',
    name: 'USDT-CX',
    ticker: 'USDT-CX',
    issuer: 'Typhoon',
    kind: 'wrap',
    descriptionKey: 'backingUsdt',
    docsUrl: 'https://docs.arkadewrap.com',
  },
]

const BY_ID = new Map<string, BackingAssetProfile>(
  PROFILES.flatMap((profile) => profile.assetIds.map((assetId) => [assetId, profile] as const)),
)

export function backingProfileForAsset(assetId: string | undefined): BackingAssetProfile | undefined {
  return assetId ? BY_ID.get(assetId) : undefined
}

/** Full grouped supply, trailing zeros dropped. Revolut shows this figure
 * beside the description rather than a rounded marketing abbreviation. */
export function formatCirculatingSupply(supply: bigint, decimals: number, ticker: string): string {
  const amount = prettyAssetAmount(supply, decimals)
  return ticker ? `${amount} ${ticker}` : amount
}
