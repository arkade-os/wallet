import {
  MAINNET_DEPIX_ASSET_ID,
  MAINNET_USDT_ASSET_ID,
  MUTINYNET_DEPIX_ASSET_ID,
  MUTINYNET_USDT_ASSET_ID,
} from './accountAssets'

/** i18n key under `accounts.`. Each profile owns its paragraph. */
export type BackingDescriptionKey = 'backingDepix' | 'backingUsdt'

export interface BackingAssetProfile {
  name: string
  ticker: string
  issuer: string
  descriptionKey: BackingDescriptionKey
  docsUrl?: string
}

// ponytail: hand-pinned, same as the account designations in accountAssets.ts.
// USDT-CX is Typhoon's Arkade asset (https://docs.arkadewrap.com), backed by USDT on Ethereum.
const PROFILES: readonly (BackingAssetProfile & { assetIds: readonly string[] })[] = [
  {
    assetIds: [MAINNET_DEPIX_ASSET_ID, MUTINYNET_DEPIX_ASSET_ID],
    name: 'DePix',
    ticker: 'DEPIX',
    issuer: 'Eulen',
    descriptionKey: 'backingDepix',
  },
  {
    assetIds: [MAINNET_USDT_ASSET_ID, MUTINYNET_USDT_ASSET_ID],
    name: 'USDT-CX',
    ticker: 'USDT-CX',
    issuer: 'Typhoon',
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
