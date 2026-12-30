import type { NetworkName } from '@arkade-os/sdk'
import { createTaxiWallet, type ProbeRefusal } from '@arkade-taxi/client/wallet'
import { getReceiverTaxiUrlForNetwork } from './constants'
import { electrumProvider } from './electrum'
import { consoleError } from './logs'
import { browserStorage, readWalletFromStorage } from './storage'

export const taxiWallet = createTaxiWallet({
  storage: browserStorage,
  getWalletId: () => {
    const wallet = readWalletFromStorage()
    return wallet?.pubkey && `${wallet.pubkey}:${wallet.instanceId ?? ''}`
  },
  urlForNetwork: (network) => getReceiverTaxiUrlForNetwork(network as NetworkName),
  tipHeight: async (network) => (await electrumProvider(network as NetworkName).getChainTip()).height,
  onError: (error, message) => consoleError(error, message),
})

export const TAXI_REFUSAL_TEXT: Record<ProbeRefusal | 'no-receiver-fare' | 'unverifiable', string> = {
  unreachable: "it can't be reached",
  'operator-key-mismatch': 'it reported inconsistent keys',
  'server-key-mismatch': 'it serves a different Arkade server',
  'network-mismatch': 'it serves a different network',
  paused: 'it is paused',
  'asset-not-served': "it doesn't carry this asset",
  'unsupported-unclaimed-mode': "its terms for unclaimed deliveries aren't supported",
  'recycle-not-allowed': "it doesn't let you claim by merging the delivery into a coin",
  'loan-cap-below-dust': "it won't lend enough to carry a delivery",
  'fare-unavailable': 'it offers no fare a receiver can pay',
  'no-receiver-fare': 'it offers no fare a receiver can pay',
  unverifiable: "it can't be checked against this wallet's server",
  'carrier-limits-mismatch': 'it uses different dust limits',
  'bitcoin-not-served': "it doesn't carry sub-dust bitcoin",
  'amount-outside-carrier': "it can't carry this amount",
  'loan-cap-below-shortfall': 'this amount needs a bigger top-up than it lends',
  'no-sats-fare': 'it offers no fare this payment can use',
}
