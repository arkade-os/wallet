import type { SignerDriver } from '../types'
import { smartcardDriver } from './smartcard'

export const signerDrivers: readonly SignerDriver[] = [
  smartcardDriver({
    id: 'satochip',
    label: 'Satochip',
    // The path is one for test networks, so there is no wallet on mainnet yet.
    networks: ['testnet', 'signet', 'mutinynet', 'regtest'],
    path: "m/86'/1'/0'/0/0",
    pin: { min: 4, max: 16, digits: false },
    newPin: { min: 6, max: 16, digits: true },
  }),
]

export const findDriver = (id: string): SignerDriver | undefined => signerDrivers.find((driver) => driver.id === id)
