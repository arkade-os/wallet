import { ELECTRUM_WS_URL, ElectrumOnchainProvider, getNetwork, type NetworkName } from '@arkade-os/sdk'
import { ElectrumWS } from 'ws-electrumx-client'
import { isNativeHost } from './nativeBridge'
import { NativeElectrumProvider } from './nativeElectrum'

const providers = new Map<NetworkName, ElectrumOnchainProvider>()

// One connection per network, never closed: every `ElectrumWS` shares one options object,
// so closing any of them turns reconnection off for all the others.
export const electrumProvider = (network: NetworkName): ElectrumOnchainProvider => {
  let provider = providers.get(network)
  if (!provider) {
    const url = ELECTRUM_WS_URL[network]
    provider =
      typeof window !== 'undefined' && isNativeHost()
        ? new NativeElectrumProvider(url, getNetwork(network))
        : new ElectrumOnchainProvider(new ElectrumWS(url), getNetwork(network))
    providers.set(network, provider)
  }
  return provider
}
