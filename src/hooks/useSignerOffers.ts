import type { NetworkName } from '@arkade-os/sdk'
import { useCallback, useEffect, useRef, useState } from 'react'
import { signerDrivers } from '../lib/signers/drivers'
import type { SignerDriver, SignerTransport } from '../lib/signers/types'

/** A hardware wallet that this host and this network can use. Its transport can be switched off. */
export type SignerOffer = { driver: SignerDriver; transport: SignerTransport }

/** `offers` is undefined until the first answer. It is read again when the app comes back to the front. */
export function useSignerOffers(network: NetworkName) {
  const [offers, setOffers] = useState<SignerOffer[]>()
  const latest = useRef(0)

  const readOffers = useCallback(async () => {
    const turn = ++latest.current
    const found = await Promise.all(
      signerDrivers
        .filter((driver) => driver.networks.includes(network))
        .map(async (driver) => {
          const transports = await driver.transports().catch(() => [])
          return { driver, transport: transports.find(({ enabled }) => enabled) ?? transports[0] }
        }),
    )
    if (turn === latest.current) setOffers(found.filter(({ transport }) => transport))
  }, [network])

  useEffect(() => {
    const read = () => void readOffers()
    read()
    // The first one is the phone, the second one the desktop.
    window.addEventListener('arkade-native-resumed', read)
    window.addEventListener('focus', read)
    return () => {
      latest.current++
      window.removeEventListener('arkade-native-resumed', read)
      window.removeEventListener('focus', read)
    }
  }, [readOffers])

  return { offers, readOffers }
}
